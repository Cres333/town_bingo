#!/usr/bin/env node
// ============================================================================
// 街のパーツ収集・宝探しビンゴ — 地理・ルート・Wikipedia 低負荷・無料API裏取りスクリプト
//
// 相手サーバーへの負荷防止設計:
//   1. APIキー不要の無料公開APIのみ使用（国土地理院 / OpenStreetMap Nominatim / Wikipedia）
//   2. 完全直列実行＋リクエスト間隔 1,500ms 以上（＋ランダムジッター 0〜300ms）を強制
//   3. OS一時ディレクトリに180日間（約半年）ローカルキャッシュし、同一クエリ・座標の再通信を防止
//   4. 1回の実行あたり外部API呼び出し上限（最大25リクエスト）のハードキャップを搭載
//   5. HTTP 429 / 503 を受けた場合はリトライ連打せず即座に通信を中断して安全撤退
//   6. 全件一括実行を禁止し、1コース（最大9スポット）または1スポット単体のみ対応
//
// 使い方:
//   node .agents/skills/town-bingo-area-reviewer/scripts/verify_geo_wiki.mjs --town <town_id>
//   node .agents/skills/town-bingo-area-reviewer/scripts/verify_geo_wiki.mjs --json <candidate.json>
//   node .agents/skills/town-bingo-area-reviewer/scripts/verify_geo_wiki.mjs --spot "<施設名>"
//   オプション: --no-nominatim（逆ジオ省略） / --no-wiki（Wikipedia省略）
// ============================================================================

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { estimateRouteKm, haversineKm, loadTowns } from "./common.mjs";
import {
  CACHE_ROOT_DIR,
  isSourceFresh,
  loadSpotCache,
  selectBestSource,
} from "./source_cache.mjs";

const RATE_LIMIT_BASE_MS = 1500;
const RATE_LIMIT_JITTER_MS = 300;
const MAX_REQUESTS_PER_RUN = 25;
const CACHE_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180日（約半年）
const CACHE_PATH = path.join(os.tmpdir(), "town_bingo_geo_wiki_cache_v2.json");
const USER_AGENT = "town-bingo-area-helper/1.1 (low-rate-local-tool)";
const ALERT_KEYWORDS = ["閉館", "解体", "廃止", "休館", "休業", "移転", "取り壊し", "現存しない", "焼失"];
const HERITAGE_KEYWORDS = ["世界遺産", "世界文化遺産", "世界自然遺産", "国宝", "重要文化財", "登録有形文化財", "特別名勝", "特別史跡"];

function extractYears(text) {
  if (!text) return [];
  const matches = text.match(/(1[0-9]{3}|20[0-2][0-9])年/g) || [];
  return [...new Set(matches.map((m) => m.replace("年", "")))];
}

function compareArchitectureFacts(cell, wikiExtract) {
  const issues = [];
  if (!wikiExtract) return issues;

  // 1. 西暦年の突合（built_year に西暦があり、Wikipedia 冒頭にも西暦があるのに1つも一致しない場合）
  const cellYears = extractYears(cell.built_year);
  const wikiYears = extractYears(wikiExtract);
  if (cellYears.length > 0 && wikiYears.length > 0) {
    const overlap = cellYears.some((y) => wikiYears.includes(y));
    if (!overlap) {
      issues.push(`年号不一致の可能性（データ: ${cellYears.join("/")}年 vs Wiki冒頭: ${wikiYears.join("/")}年）`);
    }
  }

  // 2. 文化財区分の突合（データ側で「国宝」「世界遺産」等を主張しているが Wiki 冒頭に言及がない場合）
  const cellMeta = `${cell.category || ""} ${cell.sub_category || ""} ${cell.architect_note || ""}`;
  for (const kw of ["国宝", "重要文化財", "登録有形文化財"]) {
    if (cellMeta.includes(kw) && !wikiExtract.includes(kw)) {
      issues.push(`文化財区分「${kw}」がWiki冒頭に未記載（要確認）`);
    }
  }
  return issues;
}

let lastRequestAt = 0;
let requestCount = 0;
let abortedByRateLimit = false;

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
    // キャッシュ書き込み失敗は無視
  }
}

function getCached(bucket, key) {
  const entry = bucket[key];
  if (!entry || typeof entry !== "object" || !("ts" in entry)) return undefined;
  if (Date.now() - entry.ts > CACHE_TTL_MS) {
    delete bucket[key];
    return undefined;
  }
  return entry.value;
}

function setCached(bucket, key, value) {
  bucket[key] = { ts: Date.now(), value };
}

async function throttledFetchJson(url) {
  if (abortedByRateLimit) {
    throw new Error("相手サーバーの負荷保護のため通信を中断しました");
  }
  if (requestCount >= MAX_REQUESTS_PER_RUN) {
    abortedByRateLimit = true;
    throw new Error(`1実行あたりのAPI上限（${MAX_REQUESTS_PER_RUN}回）に達したため通信を停止しました`);
  }

  const now = Date.now();
  const jitter = Math.floor(Math.random() * RATE_LIMIT_JITTER_MS);
  const waitMs = Math.max(0, RATE_LIMIT_BASE_MS + jitter - (now - lastRequestAt));
  if (waitMs > 0 && lastRequestAt > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
  lastRequestAt = Date.now();
  requestCount++;

  const res = await fetch(url, {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "application/json",
    },
  });

  if (res.status === 429 || res.status === 503) {
    abortedByRateLimit = true;
    throw new Error(`HTTP ${res.status}（アクセス制限/高負荷応答）を受信したため即座に中断しました`);
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

async function searchGsi(query, cache) {
  const hit = getCached(cache.gsi, query);
  if (hit !== undefined) return { data: hit, cached: true };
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
  setCached(cache.gsi, query, result);
  return { data: result, cached: false };
}

async function reverseNominatim(lat, lng, cache) {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  const hit = getCached(cache.nominatim, key);
  if (hit !== undefined) return { data: hit, cached: true };
  const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&accept-language=ja`;
  const json = await throttledFetchJson(url);
  const addr = json.address || {};
  const result = {
    display_name: json.display_name || "",
    province: addr.province || addr.state || "",
    city: addr.city || addr.town || addr.village || addr.ward || "",
  };
  setCached(cache.nominatim, key, result);
  return { data: result, cached: false };
}

async function searchWikipedia(spotName, cache) {
  const cleanName = spotName.replace(/[（(][^）)]*[）)]/g, "").trim();
  const hit = getCached(cache.wiki, cleanName);
  if (hit !== undefined) return { data: hit, cached: true };

  // 1回のAPI呼び出しで検索＋冒頭抜粋をまとめて取得（generator=search で通信回数を半減・建築ファクト突合用に500文字取得）
  const url =
    `https://ja.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(cleanName)}` +
    `&gsrlimit=1&prop=extracts&exintro=1&explaintext=1&exchars=500&format=json`;
  const json = await throttledFetchJson(url);
  const pages = json?.query?.pages ? Object.values(json.query.pages) : [];
  const page = pages[0];
  if (!page) {
    setCached(cache.wiki, cleanName, null);
    return { data: null, cached: false };
  }

  const extract = (page.extract || "").replace(/\s+/g, " ");
  const alerts = ALERT_KEYWORDS.filter((kw) => extract.includes(kw));
  const result = {
    title: page.title,
    extract: extract.slice(0, 480),
    alerts,
  };
  setCached(cache.wiki, cleanName, result);
  return { data: result, cached: false };
}

async function main() {
  const args = process.argv.slice(2);
  const noNominatim = args.includes("--no-nominatim");
  const noWiki = args.includes("--no-wiki");
  const cache = loadCache();

  // 単一スポット調査モード（新規追加時の軽量照会用）
  const spotIdx = args.indexOf("--spot");
  if (spotIdx !== -1 && args[spotIdx + 1]) {
    const spotQuery = args[spotIdx + 1];
    console.log(`=== 単体スポット低負荷照会: "${spotQuery}" ===`);
    const localSourceCache = loadSpotCache(spotQuery);
    if (localSourceCache && Array.isArray(localSourceCache.sources) && localSourceCache.sources.length > 0) {
      console.log(`  [ローカルページキャッシュ優先利用] 保持ページ数: ${localSourceCache.sources.length}件`);
      for (const src of localSourceCache.sources) {
        const alertStr = src.alerts?.length ? ` [要注意: ${src.alerts.join(", ")}]` : "";
        console.log(`    - [${src.type}] ${src.title || "(無題)"} (${src.url})${alertStr}`);
      }
      if (localSourceCache.selected) {
        console.log(`    -> 代表リンク選定: [${localSourceCache.selected.type}] ${localSourceCache.selected.url}`);
      }
    }
    try {
      const gsi = await searchGsi(spotQuery, cache);
      if (gsi.data) {
        console.log(`  地理院 (${gsi.cached ? "キャッシュ" : "API"}): ${gsi.data.title} -> lat: ${gsi.data.lat}, lng: ${gsi.data.lng}`);
      } else {
        console.log(`  地理院 (${gsi.cached ? "キャッシュ" : "API"}): ヒットなし`);
      }
      const freshLocalWiki = localSourceCache?.sources?.find((s) => s.type === "wikipedia" && isSourceFresh(s));
      if (!noWiki && freshLocalWiki) {
        console.log(`  Wikipedia (ローカルページキャッシュ優先・API省略): 「${freshLocalWiki.title}」`);
        console.log(`    概要: ${(freshLocalWiki.excerpt || "").slice(0, 220)}`);
      } else if (!noWiki) {
        const wiki = await searchWikipedia(spotQuery, cache);
        if (wiki.data) {
          const alertStr = wiki.data.alerts.length > 0 ? ` [要注意: ${wiki.data.alerts.join(", ")}]` : "";
          console.log(`  Wikipedia (${wiki.cached ? "キャッシュ" : "API"}): 「${wiki.data.title}」${alertStr}`);
          console.log(`    概要: ${wiki.data.extract}`);
        } else {
          console.log(`  Wikipedia (${wiki.cached ? "キャッシュ" : "API"}): ヒットなし`);
        }
      }
    } catch (err) {
      console.log(`  [通信エラー] ${err.message}`);
    }
    saveCache(cache);
    console.log(`完了（今回API通信回数: ${requestCount}回 / 上限: ${MAX_REQUESTS_PER_RUN}回）`);
    return;
  }

  const dataJsPath = path.resolve(process.cwd(), "data.js");
  if (!fs.existsSync(dataJsPath)) {
    console.error("エラー: カレントディレクトリに data.js が見つかりません。");
    process.exit(1);
  }

  let targetTown = null;
  const townIdx = args.indexOf("--town");
  const jsonIdx = args.indexOf("--json");
  if (townIdx !== -1 && args[townIdx + 1]) {
    const towns = loadTowns(dataJsPath);
    targetTown = towns.find((t) => t.id === args[townIdx + 1]);
    if (!targetTown) {
      console.error(`エラー: コース "${args[townIdx + 1]}" が見つかりません。`);
      process.exit(1);
    }
  } else if (jsonIdx !== -1 && args[jsonIdx + 1]) {
    targetTown = JSON.parse(fs.readFileSync(args[jsonIdx + 1], "utf8"));
  } else {
    console.error("使い方: --town <town_id> / --json <candidate.json> / --spot \"<施設名>\" を指定してください。");
    process.exit(1);
  }

  console.log(`=== 地理・実在性 低負荷裏取りレポート: ${targetTown.id} (${targetTown.title}) ===`);
  console.log(`ローカルページキャッシュ(最優先): ${CACHE_ROOT_DIR}`);
  console.log(`地理APIキャッシュ: ${CACHE_PATH}（TTL 180日 / 間隔 ${RATE_LIMIT_BASE_MS}ms+ / 上限 ${MAX_REQUESTS_PER_RUN}回）\n`);

  const route = estimateRouteKm(targetTown.cells || []);
  const estWalkHours = route.totalKm / 4.0 + (targetTown.cells?.length || 0) * 0.15;
  console.log(`[コース全体] 近似最短巡回距離: ${route.totalKm.toFixed(2)} km / 徒歩+見学目安: 約${estWalkHours.toFixed(1)}時間`);
  console.log(`  推奨巡回順: ${route.order.map((c) => c.spot_name).join(" → ")}\n`);

  for (const cell of targetTown.cells || []) {
    console.log(`--- [マス${cell.position}] ${cell.spot_name} (${cell.id}) ---`);

    // 1. ローカル複数ページキャッシュ（公式 > 一次ソース > Wikipedia）を最優先で照会
    const localCache = loadSpotCache(cell);
    let usedLocalWiki = false;
    if (localCache && Array.isArray(localCache.sources) && localCache.sources.length > 0) {
      const best = selectBestSource(localCache.sources);
      console.log(`  [ページキャッシュ優先] 保持ソース ${localCache.sources.length}件:`);
      for (const src of localCache.sources) {
        const freshTag = isSourceFresh(src) ? "新鮮" : "期限切れ";
        const alertStr = src.alerts?.length ? ` [要注意語句: ${src.alerts.join(", ")}]` : "";
        console.log(`    - [${src.type}/${freshTag}] ${src.title || "(無題)"} -> ${src.url}${alertStr}`);
        if (src.type === "wikipedia" && isSourceFresh(src)) {
          usedLocalWiki = true;
        }
      }
      if (best) {
        if (!cell.source_url) {
          console.log(`    [リンク未反映] 代表リンク候補あり: [${best.type}] ${best.url}`);
        } else if (cell.source_url !== best.url || cell.source_type !== best.type) {
          console.log(`    [リンク優先度確認] 現在: [${cell.source_type}] ${cell.source_url} / 推奨: [${best.type}] ${best.url}`);
        } else {
          console.log(`    [リンクOK] [${cell.source_type}] ${cell.source_url}`);
        }
      }
      const combinedText = localCache.sources.map((s) => s.content_text || s.excerpt || "").join("\n");
      const factIssues = compareArchitectureFacts(cell, combinedText);
      for (const fi of factIssues) {
        console.log(`    [要ファクト確認(キャッシュ照合)] ${fi}`);
      }
    } else if (cell.source_url) {
      console.log(`  [リンク設定済・未キャッシュ] [${cell.source_type || "未指定"}] ${cell.source_url}`);
    } else {
      console.log(`  [ページキャッシュなし] manage_spot_sources.mjs --fetch-town ${targetTown.id} でキャッシュ可能`);
    }

    try {
      if (!noNominatim && typeof cell.lat === "number" && typeof cell.lng === "number") {
        const rev = await reverseNominatim(cell.lat, cell.lng, cache);
        console.log(`  座標所在地 (${rev.cached ? "キャッシュ" : "API"}): ${rev.data.province} ${rev.data.city} (${rev.data.display_name.slice(0, 60)})`);
      }

      const query = cell.map_query || cell.spot_name;
      const gsi = await searchGsi(query, cache);
      if (gsi.data && typeof gsi.data.lat === "number") {
        const diffM = haversineKm(cell.lat, cell.lng, gsi.data.lat, gsi.data.lng) * 1000;
        const flag = diffM > 500 ? " [注意: 500m以上乖離]" : "";
        console.log(`  地理院検索 (${gsi.cached ? "キャッシュ" : "API"}): "${gsi.data.title}" との差 約${Math.round(diffM)}m${flag}`);
      } else {
        console.log(`  地理院検索 (${gsi.cached ? "キャッシュ" : "API"}): ヒットなし`);
      }

      if (!noWiki && !usedLocalWiki) {
        const wiki = await searchWikipedia(cell.spot_name, cache);
        if (wiki.data) {
          const alertStr = wiki.data.alerts.length > 0 ? ` [要注意語句: ${wiki.data.alerts.join(", ")}]` : "";
          console.log(`  Wikipedia (${wiki.cached ? "キャッシュ" : "API"}): 「${wiki.data.title}」${alertStr}`);
          console.log(`    概要: ${wiki.data.extract.slice(0, 180)}...`);
          const factIssues = compareArchitectureFacts(cell, wiki.data.extract);
          for (const fi of factIssues) {
            console.log(`    [要ファクト確認] ${fi}`);
          }
        } else {
          console.log(`  Wikipedia (${wiki.cached ? "キャッシュ" : "API"}): 記事ヒットなし`);
        }
      }
    } catch (err) {
      console.log(`  [通信エラー] ${err.message}`);
      if (abortedByRateLimit) break;
    }
    saveCache(cache);
  }
  console.log(`\n完了（今回API通信回数: ${requestCount}回 / 上限: ${MAX_REQUESTS_PER_RUN}回）`);
}

main();
