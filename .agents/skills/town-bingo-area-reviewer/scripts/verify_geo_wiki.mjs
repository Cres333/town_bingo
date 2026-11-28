#!/usr/bin/env node
// ============================================================================
// 街のパーツ収集・宝探しビンゴ — 地理・ルート・Wikipedia 無料API裏取りスクリプト
//
// 特徴（低負荷・無料設計）:
//   1. APIキー不要の無料公開APIのみ使用（国土地理院 / OpenStreetMap Nominatim / Wikipedia）
//   2. リクエスト間に最低 1,200ms のウェイトを挟み、利用先サーバーへの負荷を抑制
//   3. OSの一時ディレクトリに結果をローカルキャッシュし、同一スポットの重複リクエストを防止
//   4. 1コース（9スポット）単位でのみ実行し、全件一括スクレイピングを禁止
//
// 使い方:
//   node .agents/skills/town-bingo-area-reviewer/scripts/verify_geo_wiki.mjs --town <town_id>
//   node .agents/skills/town-bingo-area-reviewer/scripts/verify_geo_wiki.mjs --json <candidate.json>
// ============================================================================

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { estimateRouteKm, haversineKm, loadTowns } from "./common.mjs";

const RATE_LIMIT_MS = 1200;
const CACHE_PATH = path.join(os.tmpdir(), "town_bingo_geo_wiki_cache_v1.json");
const USER_AGENT = "town-bingo-area-reviewer/1.0 (local-research-helper)";
const ALERT_KEYWORDS = ["閉館", "解体", "廃止", "休館", "休業", "移転", "取り壊し", "現存しない", "焼失"];

let lastRequestAt = 0;

function loadCache() {
  try {
    if (fs.existsSync(CACHE_PATH)) {
      return JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
    }
  } catch {
    // 破損時は空キャッシュで再構築
  }
  return { gsi: {}, nominatim: {}, wiki: {} };
}

function saveCache(cache) {
  try {
    fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2), "utf8");
  } catch {
    // キャッシュ書き込み失敗は致命的ではないため無視
  }
}

async function throttledFetchJson(url) {
  const now = Date.now();
  const waitMs = Math.max(0, RATE_LIMIT_MS - (now - lastRequestAt));
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
  lastRequestAt = Date.now();

  const res = await fetch(url, {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} (${url})`);
  }
  return res.json();
}

// 1. 国土地理院 ジオコーディングAPI（日本の地名・施設検索）
async function searchGsi(query, cache) {
  if (cache.gsi[query]) return { data: cache.gsi[query], cached: true };
  const url = `https://msearch.gsi.go.jp/address-search/AddressSearch?q=${encodeURIComponent(query)}`;
  const json = await throttledFetchJson(url);
  const top = Array.isArray(json) && json.length > 0 ? json[0] : null;
  const result = top
    ? {
        title: top.properties?.title || "",
        lat: top.geometry?.coordinates?.[1],
        lng: top.geometry?.coordinates?.[0],
      }
    : null;
  cache.gsi[query] = result;
  return { data: result, cached: false };
}

// 2. Nominatim 逆ジオコーディング（座標から都道府県・市区町村を確認）
async function reverseNominatim(lat, lng, cache) {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  if (cache.nominatim[key]) return { data: cache.nominatim[key], cached: true };
  const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&accept-language=ja`;
  const json = await throttledFetchJson(url);
  const addr = json.address || {};
  const result = {
    display_name: json.display_name || "",
    province: addr.province || addr.state || "",
    city: addr.city || addr.town || addr.village || addr.ward || "",
  };
  cache.nominatim[key] = result;
  return { data: result, cached: false };
}

// 3. 日本語Wikipedia API（施設の実在性・閉館/解体キーワード確認）
async function searchWikipedia(spotName, cache) {
  const cleanName = spotName.replace(/[（(][^）)]*[）)]/g, "").trim();
  if (cache.wiki[cleanName]) return { data: cache.wiki[cleanName], cached: true };

  const searchUrl = `https://ja.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(cleanName)}&srlimit=1&format=json`;
  const searchJson = await throttledFetchJson(searchUrl);
  const hit = searchJson?.query?.search?.[0];
  if (!hit) {
    cache.wiki[cleanName] = null;
    return { data: null, cached: false };
  }

  const extractUrl = `https://ja.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&pageids=${hit.pageid}&format=json`;
  const extractJson = await throttledFetchJson(extractUrl);
  const page = extractJson?.query?.pages?.[String(hit.pageid)];
  const extract = page?.extract || "";
  const alerts = ALERT_KEYWORDS.filter((kw) => extract.includes(kw));

  const result = {
    title: hit.title,
    extract: extract.slice(0, 180).replace(/\s+/g, " "),
    alerts,
  };
  cache.wiki[cleanName] = result;
  return { data: result, cached: false };
}

async function main() {
  const args = process.argv.slice(2);
  const dataJsPath = path.resolve(process.cwd(), "data.js");
  if (!fs.existsSync(dataJsPath)) {
    console.error("エラー: カレントディレクトリに data.js が見つかりません。");
    process.exit(1);
  }

  let targetTown = null;
  if (args[0] === "--town" && args[1]) {
    const towns = loadTowns(dataJsPath);
    targetTown = towns.find((t) => t.id === args[1]);
    if (!targetTown) {
      console.error(`エラー: コース "${args[1]}" が見つかりません。`);
      process.exit(1);
    }
  } else if (args[0] === "--json" && args[1]) {
    targetTown = JSON.parse(fs.readFileSync(args[1], "utf8"));
  } else {
    console.error("使い方: --town <town_id> または --json <candidate.json> を指定してください（全件一括実行は負荷防止のため禁止）。");
    process.exit(1);
  }

  const cache = loadCache();
  console.log(`=== 地理・実在性 裏取りレポート: ${targetTown.id} (${targetTown.title}) ===`);
  console.log(`キャッシュ保存先: ${CACHE_PATH}\n`);

  const route = estimateRouteKm(targetTown.cells || []);
  const estWalkHours = route.totalKm / 4.0 + (targetTown.cells?.length || 0) * 0.15;
  console.log(`[コース全体] 近似最短巡回距離: ${route.totalKm.toFixed(2)} km / 徒歩+見学目安: 約${estWalkHours.toFixed(1)}時間`);
  console.log(`  推奨巡回順: ${route.order.map((c) => c.spot_name).join(" → ")}\n`);

  for (const cell of targetTown.cells || []) {
    console.log(`--- [マス${cell.position}] ${cell.spot_name} (${cell.id}) ---`);
    try {
      // 逆ジオコーディング
      const rev = await reverseNominatim(cell.lat, cell.lng, cache);
      console.log(`  座標所在地 (${rev.cached ? "キャッシュ" : "API"}): ${rev.data.province} ${rev.data.city} (${rev.data.display_name.slice(0, 60)})`);
      if (targetTown.prefecture_group && rev.data.display_name && !rev.data.display_name.includes(targetTown.region_group === "北海道" ? "北海道" : "")) {
        // 緩やかな地域チェック（詳細確認は display_name で行う）
      }

      // 国土地理院検索で座標ズレ確認
      const query = cell.map_query || cell.spot_name;
      const gsi = await searchGsi(query, cache);
      if (gsi.data && typeof gsi.data.lat === "number") {
        const diffM = haversineKm(cell.lat, cell.lng, gsi.data.lat, gsi.data.lng) * 1000;
        const flag = diffM > 500 ? " [注意: 500m以上乖離]" : "";
        console.log(`  地理院検索 (${gsi.cached ? "キャッシュ" : "API"}): "${gsi.data.title}" との差 約${Math.round(diffM)}m${flag}`);
      } else {
        console.log(`  地理院検索 (${gsi.cached ? "キャッシュ" : "API"}): ヒットなし（施設名のため未登録の可能性あり）`);
      }

      // Wikipedia照合
      const wiki = await searchWikipedia(cell.spot_name, cache);
      if (wiki.data) {
        const alertStr = wiki.data.alerts.length > 0 ? ` [要注意語句: ${wiki.data.alerts.join(", ")}]` : "";
        console.log(`  Wikipedia (${wiki.cached ? "キャッシュ" : "API"}): 「${wiki.data.title}」${alertStr}`);
        console.log(`    概要: ${wiki.data.extract}...`);
      } else {
        console.log(`  Wikipedia (${wiki.cached ? "キャッシュ" : "API"}): 記事ヒットなし（Web検索での手動裏取りを推奨）`);
      }
    } catch (err) {
      console.log(`  [API取得エラー] ${err.message}`);
    }
    saveCache(cache);
  }
}

main();
