#!/usr/bin/env node
// ============================================================================
// 街のパーツ収集・宝探しビンゴ — スポット複数ページキャッシュ取得・管理・反映CLI
//
// 機能:
//   1. 各スポットの複数ソース（公式ページ > 一次ソース > Wikipedia）を
//      低負荷（ドメイン別2秒+ジッター間隔・Wikidataバッチ照会・429/503即撤退・上限キャップ）で
//      `.cache/spot_sources/` にキャッシュする。
//   2. 手動で任意の公式ページ・一次ソースURLを追加キャッシュできる（--add）。
//   3. キャッシュ内の優先度（official > primary > wikipedia）に基づき、
//      `data.js` の各セルへ代表リンク1件（source_url / source_type）を安全に反映する（--apply）。
//
// 使い方:
//   # 現在のキャッシュ・リンク紐づけ状況を確認（通信ゼロ）
//   node .agents/skills/town-bingo-area-reviewer/scripts/manage_spot_sources.mjs --status
//
//   # 指定コース（最大9スポット）の複数ページを低負荷取得・キャッシュ
//   node .agents/skills/town-bingo-area-reviewer/scripts/manage_spot_sources.mjs --fetch-town <town_id> [--apply]
//
//   # 候補JSON（最大9スポット）の複数ページを低負荷取得・キャッシュ
//   node .agents/skills/town-bingo-area-reviewer/scripts/manage_spot_sources.mjs --fetch-json <candidate.json>
//
//   # 手動で公式ページや一次ソースURLをキャッシュへ追加（Wikipedia通信なし・複数回実行で複数ページ保持）
//   node .agents/skills/town-bingo-area-reviewer/scripts/manage_spot_sources.mjs --add --spot "<spot_keyまたはスポット名>" --url "<URL>" --type <official|primary|wikipedia>
//
//   # キャッシュの優先度に基づき data.js へ source_url / source_type を反映
//   node .agents/skills/town-bingo-area-reviewer/scripts/manage_spot_sources.mjs --apply [--town <town_id>] [--dry-run]
//
// 安全制限（相手先サーバー保護）:
//   - 一括バッチ取得（--fetch-batch）は禁止（1コース最大9スポット単位または手動 --add のみ）
//   - 同一ドメイン最低 3.0秒＋ジッター間隔 / 総通信上限 20回 / Wikipedia上限 9回
//   - HTTP 429 / 503 受信時は即座に中断し、対象ドメインを15分間クールダウン
// ============================================================================

import fs from "node:fs";
import path from "node:path";
import { loadTowns } from "./common.mjs";
import {
  CACHE_ROOT_DIR,
  HARD_MAX_REQUESTS_PER_RUN,
  HARD_MAX_SPOTS_PER_RUN,
  HARD_MAX_WIKI_REQUESTS_PER_RUN,
  PoliteFetcher,
  VALID_SOURCE_TYPES,
  classifySourceType,
  cleanSpotName,
  getSpotCacheKey,
  isExcludedUrl,
  isSourceFresh,
  isSpotRecentlyChecked,
  isValidHttpUrl,
  loadCacheIndex,
  loadSpotCache,
  markSpotChecked,
  saveCacheIndex,
  selectBestSource,
  upsertSpotSource,
} from "./source_cache.mjs";

function parseArgs(args) {
  const opts = {
    status: false,
    add: false,
    apply: false,
    dryRun: false,
    force: false,
    fetchBatch: false,
    fetchTown: null,
    fetchJson: null,
    town: null,
    spot: null,
    url: null,
    type: null,
    limit: 10,
    maxRequests: 35,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--status") opts.status = true;
    else if (a === "--add") opts.add = true;
    else if (a === "--apply") opts.apply = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--fetch-batch") opts.fetchBatch = true;
    else if (a === "--fetch-town" && args[i + 1]) opts.fetchTown = args[++i];
    else if (a === "--fetch-json" && args[i + 1]) opts.fetchJson = args[++i];
    else if (a === "--town" && args[i + 1]) opts.town = args[++i];
    else if (a === "--spot" && args[i + 1]) opts.spot = args[++i];
    else if (a === "--url" && args[i + 1]) opts.url = args[++i];
    else if (a === "--type" && args[i + 1]) opts.type = args[++i];
    else if (a === "--limit" && args[i + 1]) opts.limit = Math.max(1, parseInt(args[++i], 10) || 10);
    else if (a === "--max-requests" && args[i + 1]) opts.maxRequests = Math.max(1, parseInt(args[++i], 10) || 35);
  }
  return opts;
}

/**
 * スポット名とWikipedia記事タイトルの関連度を判定し、自治体名や無関係記事への誤爆を防ぐ
 */
function scoreWikiTitleMatch(spotName, wikiTitle) {
  if (!spotName || !wikiTitle) return 0;
  const normalize = (s) =>
    String(s)
      .replace(/[（(][^）)]*[）)]/g, "")
      .replace(/[\s・　\-－―〜～/／]+/g, "")
      .toLowerCase();

  const fullSpot = String(spotName);
  const parenMatches = [...fullSpot.matchAll(/[（(]([^）)]+)[）)]/g)].map((m) => m[1]);
  const candidates = [
    cleanSpotName(fullSpot),
    ...cleanSpotName(fullSpot).split(/[\s・　]+/).filter((w) => w.length >= 3),
    ...parenMatches.map((p) => p.replace(/^現[・\s]?|ほか$/g, "").trim()).filter((w) => w.length >= 2),
  ];

  const normTitle = normalize(wikiTitle);
  // 自治体ページ単体（「小樽市」「札幌市」等）はスポット名が自治体名そのものでない限り除外
  if (/^.{1,6}(都|道|府|県|市|区|町|村)$/.test(wikiTitle) && !candidates.some((c) => normalize(c) === normTitle)) {
    return 0;
  }

  let bestScore = 0;
  for (const cand of candidates) {
    const nc = normalize(cand);
    if (nc.length < 2) continue;
    if (nc === normTitle) return 100;
    if (normTitle.includes(nc) && nc.length >= 3) {
      bestScore = Math.max(bestScore, 80 + Math.min(15, nc.length));
    } else if (nc.includes(normTitle) && normTitle.length >= 4) {
      // 例: 「旧日本郵船小樽支店」に対して「日本郵船」だけは会社本体なので低スコアにする
      const ratio = normTitle.length / nc.length;
      if (ratio >= 0.65) {
        bestScore = Math.max(bestScore, Math.round(75 * ratio));
      }
    }
  }
  return bestScore;
}

/**
 * Wikipedia API 1リクエストで最大5候補を取得し、誤爆を除外した最適記事のURL・抜粋・Wikidata IDを返す
 */
async function queryWikipediaWithWikidataId(spotName, fetcher) {
  const clean = cleanSpotName(spotName);
  if (!clean) return null;

  const url =
    `https://ja.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(clean)}` +
    `&gsrlimit=5&prop=extracts|info|pageprops&inprop=url&ppprop=wikibase_item` +
    `&exintro=1&explaintext=1&exchars=1200&format=json`;
  const json = await fetcher.fetchJson(url);
  const pages = json?.query?.pages ? Object.values(json.query.pages) : [];
  if (pages.length === 0) return null;

  const scored = pages
    .filter((p) => p && p.fullurl && p.title)
    .map((p) => ({ page: p, score: scoreWikiTitleMatch(spotName, p.title) }))
    .filter((x) => x.score >= 50)
    .sort((a, b) => b.score - a.score || (a.page.index ?? 99) - (b.page.index ?? 99));

  if (scored.length === 0) return null;
  const page = scored[0].page;

  return {
    title: page.title || clean,
    url: page.fullurl,
    extract: (page.extract || "").replace(/\s+/g, " ").trim(),
    wikidataId: page.pageprops?.wikibase_item || null,
  };
}

/**
 * URLが外国語専用ページ（/en/, /english/ 等）かどうかを簡易判定
 */
function isForeignLanguageUrl(url) {
  return /\/(en|english|zh|ko|cn|kr|fr|de)(\/|$|\?)/i.test(String(url || ""));
}

/**
 * Wikidata API 1リクエストで複数エンティティ（最大40件）の公式ウェブサイト（P856・日本語優先）をバッチ取得する
 */
async function batchQueryWikidataOfficialUrls(wikidataIds, fetcher) {
  const uniqueIds = [...new Set(wikidataIds.filter(Boolean))];
  const resultMap = new Map();
  if (uniqueIds.length === 0) return resultMap;

  for (let i = 0; i < uniqueIds.length; i += 40) {
    const chunk = uniqueIds.slice(i, i + 40);
    const url =
      `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(chunk.join("|"))}` +
      `&props=claims&format=json`;
    const json = await fetcher.fetchJson(url);
    const entities = json?.entities || {};
    for (const qid of chunk) {
      const claims = entities[qid]?.claims?.P856 || [];
      const urls = [];
      for (const claim of claims) {
        const val = claim?.mainsnak?.datavalue?.value;
        if (typeof val !== "string" || !isValidHttpUrl(val) || isExcludedUrl(val)) continue;
        const rank = claim.rank === "preferred" ? 0 : claim.rank === "normal" ? 1 : 2;
        if (rank >= 2) continue;

        // 言語修飾子（P407）: Q5287 = 日本語 を最優先、英語(Q1860)等の外国語は優先度下げ
        const langClaims = claim?.qualifiers?.P407 || [];
        const langIds = langClaims.map((lc) => lc?.datavalue?.value?.id).filter(Boolean);
        let langPriority = 1;
        if (langIds.includes("Q5287")) langPriority = 0;
        else if (langIds.length > 0 || isForeignLanguageUrl(val)) langPriority = 2;

        urls.push({ url: val, rank, langPriority });
      }
      urls.sort((a, b) => a.langPriority - b.langPriority || a.rank - b.rank);
      // 日本語または言語未指定のURLが1つでもあれば、外国語URLは除外して通信回数を削減
      const hasJaOrNeutral = urls.some((u) => u.langPriority <= 1);
      const filtered = hasJaOrNeutral ? urls.filter((u) => u.langPriority <= 1) : urls;
      const deduped = [...new Set(filtered.map((u) => u.url))];
      if (deduped.length > 0) {
        resultMap.set(qid, deduped.slice(0, 1));
      }
    }
  }
  return resultMap;
}

/**
 * 指定スポット群について複数ページ（Wikipedia + Wikidata公式/一次ソース）を低負荷取得しキャッシュする
 */
async function fetchAndCacheSpots(spots, opts) {
  if (spots.length > HARD_MAX_SPOTS_PER_RUN) {
    throw new Error(
      `相手先サーバー保護のため、1回の実行で取得できるのは最大${HARD_MAX_SPOTS_PER_RUN}スポット（1コース分）までです。`
    );
  }
  const cappedMaxReq = Math.min(HARD_MAX_REQUESTS_PER_RUN, opts.maxRequests || HARD_MAX_REQUESTS_PER_RUN);
  const fetcher = new PoliteFetcher({
    domainMinIntervalMs: 3000,
    jitterMs: 600,
    maxRequests: cappedMaxReq,
    maxWikiRequests: HARD_MAX_WIKI_REQUESTS_PER_RUN,
  });
  const index = loadCacheIndex();

  // キャッシュキー単位で重複排除
  const targetMap = new Map();
  for (const s of spots) {
    const key = getSpotCacheKey(s);
    if (!key) continue;
    if (!targetMap.has(key)) targetMap.set(key, s);
  }

  const targets = [...targetMap.entries()];
  const pendingWiki = [];

  for (const [key, cell] of targets) {
    const existing = loadSpotCache(key);
    const hasFreshWiki = existing?.sources?.some((src) => src.type === "wikipedia" && isSourceFresh(src));
    const hasFreshOfficialOrPrimary = existing?.sources?.some(
      (src) => (src.type === "official" || src.type === "primary") && isSourceFresh(src)
    );
    if (!opts.force && hasFreshWiki && hasFreshOfficialOrPrimary) {
      console.log(`  [キャッシュ済] ${cell.spot_name} (${key}) -> ${existing.selected?.type}: ${existing.selected?.url}`);
      continue;
    }
    pendingWiki.push({ key, cell, existing });
  }

  if (pendingWiki.length === 0) {
    console.log("全対象スポットが新鮮なキャッシュを保持しているため、外部通信は不要でした。");
    return;
  }

  console.log(
    `対象スポット: ${pendingWiki.length}件（総通信上限: ${cappedMaxReq}回 / Wiki上限: ${HARD_MAX_WIKI_REQUESTS_PER_RUN}回 / ドメイン間隔 3.0秒+）\n`
  );

  // フェーズ1: Wikipedia 検索＋抜粋＋Wikidata ID 取得
  const wikidataQueue = [];
  for (const item of pendingWiki) {
    if (fetcher.aborted) break;
    const { key, cell, existing } = item;
    const hasFreshWiki = !opts.force && existing?.sources?.some((s) => s.type === "wikipedia" && isSourceFresh(s));
    if (hasFreshWiki) {
      continue;
    }
    try {
      const wiki = await queryWikipediaWithWikidataId(cell.spot_name, fetcher);
      if (wiki) {
        upsertSpotSource(
          key,
          cell.spot_name,
          {
            type: "wikipedia",
            url: wiki.url,
            title: wiki.title,
            http_status: 200,
            content_text: wiki.extract,
            excerpt: wiki.extract.slice(0, 500),
          },
          index
        );
        console.log(`  [Wiki保存] ${cell.spot_name} -> 「${wiki.title}」 (${wiki.wikidataId || "Wikidataなし"})`);
        if (wiki.wikidataId) {
          wikidataQueue.push({ key, cell, wikidataId: wiki.wikidataId });
        }
      } else {
        markSpotChecked(key, cell.spot_name, index);
        console.log(`  [Wikiなし] ${cell.spot_name}`);
      }
      saveCacheIndex(index);
    } catch (err) {
      console.log(`  [Wikiエラー] ${cell.spot_name}: ${err.message}`);
      if (fetcher.aborted) break;
    }
  }

  // フェーズ2: Wikidata バッチ照会（1リクエストで最大40件の公式URLを一括取得）
  if (!fetcher.aborted && wikidataQueue.length > 0) {
    try {
      const officialMap = await batchQueryWikidataOfficialUrls(
        wikidataQueue.map((q) => q.wikidataId),
        fetcher
      );
      console.log(`\n[Wikidataバッチ照会] ${wikidataQueue.length}件中 ${officialMap.size}件で公式/一次URL候補を発見`);

      // フェーズ3: 発見した公式/一次ページをドメイン別レート制限を守って取得・キャッシュ
      for (const item of wikidataQueue) {
        if (fetcher.aborted) break;
        const urls = officialMap.get(item.wikidataId) || [];
        // 最大2件まで（公式＋自治体等の一次ソースを複数キャッシュ可能）
        for (const candidateUrl of urls.slice(0, 2)) {
          if (fetcher.aborted) break;
          const existing = loadSpotCache(item.key);
          const alreadyFresh = !opts.force && existing?.sources?.some((s) => s.url === candidateUrl && isSourceFresh(s));
          if (alreadyFresh) continue;

          const inferredType = classifySourceType(candidateUrl, "official");
          try {
            const page = await fetcher.fetchWebPage(candidateUrl);
            if (page.ok) {
              const finalType = classifySourceType(page.final_url, inferredType);
              upsertSpotSource(
                item.key,
                item.cell.spot_name,
                {
                  type: finalType,
                  url: page.final_url,
                  title: page.title || item.cell.spot_name,
                  http_status: page.http_status,
                  content_text: page.content_text,
                  excerpt: page.excerpt,
                },
                index
              );
              console.log(`  [${finalType}保存] ${item.cell.spot_name} -> ${page.final_url} (${page.title.slice(0, 40)})`);
            } else {
              console.log(`  [HTTP ${page.http_status}] ${item.cell.spot_name} -> ${candidateUrl}（代表リンクには採用せず）`);
            }
            saveCacheIndex(index);
          } catch (err) {
            console.log(`  [取得スキップ] ${item.cell.spot_name} (${candidateUrl}): ${err.message}`);
            if (fetcher.aborted) break;
          }
        }
      }
    } catch (err) {
      console.log(`[Wikidataエラー] ${err.message}`);
    }
  }

  saveCacheIndex(index);
  console.log(`\n完了（今回通信回数: ${fetcher.requestCount}回 / 上限: ${opts.maxRequests}回）`);
  console.log(`キャッシュ保存先: ${CACHE_ROOT_DIR}`);
}

/**
 * 手動で1URLを取得・キャッシュへ追加する
 */
async function handleAddSource(opts) {
  if (!opts.spot || !opts.url) {
    console.error('使い方: --add --spot "<spot_keyまたはスポット名>" --url "<URL>" [--type official|primary|wikipedia]');
    process.exit(1);
  }
  if (!isValidHttpUrl(opts.url)) {
    console.error(`エラー: 無効なURLです: ${opts.url}`);
    process.exit(1);
  }
  const type = opts.type || classifySourceType(opts.url, "official");
  if (!VALID_SOURCE_TYPES.has(type)) {
    console.error("エラー: --type は official / primary / wikipedia のいずれかを指定してください。");
    process.exit(1);
  }

  const fetcher = new PoliteFetcher({ maxRequests: 3 });
  const key = getSpotCacheKey(opts.spot);
  console.log(`ページ取得中: [${type}] ${opts.url} (cache_key: ${key})`);
  const page = await fetcher.fetchWebPage(opts.url);
  if (!page.ok) {
    console.error(`エラー: ページ取得に失敗しました (HTTP ${page.http_status})`);
    process.exit(1);
  }

  const saved = upsertSpotSource(key, opts.spot, {
    type,
    url: page.final_url,
    title: page.title || opts.spot,
    http_status: page.http_status,
    content_text: page.content_text,
    excerpt: page.excerpt,
  });

  console.log(`[OK] キャッシュへ保存しました: ${saved.cache_key}（保持ページ数: ${saved.sources.length}件）`);
  console.log(`  タイトル: ${page.title}`);
  console.log(`  現在の最優先代表リンク: [${saved.selected?.type}] ${saved.selected?.url}`);
}

/**
 * キャッシュの優先度（official > primary > wikipedia）に従って data.js へ反映する
 */
function handleApply(opts, dataJsPath) {
  const rawContent = fs.readFileSync(dataJsPath, "utf8");
  const marker = "const INITIAL_TOWNS =";
  const markerIdx = rawContent.indexOf(marker);
  if (markerIdx === -1) {
    console.error("エラー: data.js 内に 'const INITIAL_TOWNS =' が見つかりません。");
    process.exit(1);
  }
  const header = rawContent.slice(0, markerIdx);
  const towns = loadTowns(dataJsPath);

  let updatedCells = 0;
  let unchangedCells = 0;
  let uncachedCells = 0;
  const typeCounts = { official: 0, primary: 0, wikipedia: 0 };

  for (const town of towns) {
    if (opts.town && town.id !== opts.town) continue;
    for (const cell of town.cells || []) {
      const cache = loadSpotCache(cell);
      const best = cache ? selectBestSource(cache.sources) : null;
      if (!best) {
        uncachedCells++;
        continue;
      }
      typeCounts[best.type] = (typeCounts[best.type] || 0) + 1;
      if (cell.source_url !== best.url || cell.source_type !== best.type) {
        cell.source_url = best.url;
        cell.source_type = best.type;
        updatedCells++;
      } else {
        unchangedCells++;
      }
    }
  }

  console.log(`=== data.js リンク反映サマリー (${opts.town || "全コース"}) ===`);
  console.log(`  更新セル: ${updatedCells}件 / 変更なし: ${unchangedCells}件 / キャッシュ未取得: ${uncachedCells}件`);
  console.log(`  選定内訳: official=${typeCounts.official} / primary=${typeCounts.primary} / wikipedia=${typeCounts.wikipedia}`);

  if (opts.dryRun) {
    console.log("[DRY-RUN] data.js への書き込みはスキップしました。");
    return;
  }
  if (updatedCells === 0) {
    console.log("変更がないため data.js はそのまま保持しました。");
    return;
  }

  const newContent = `${header}const INITIAL_TOWNS = ${JSON.stringify(towns, null, 2)};\n`;
  fs.writeFileSync(dataJsPath, newContent, "utf8");
  const reloaded = loadTowns(dataJsPath);
  console.log(`[OK] data.js を安全に更新しました（総コース数: ${reloaded.length}件）。`);
}

/**
 * 全スポットのキャッシュ＆リンク紐づけ状況を表示する
 */
function handleStatus(dataJsPath) {
  const towns = loadTowns(dataJsPath);
  let totalCells = 0;
  let linkedCells = 0;
  let cachedCells = 0;
  let multiSourceCells = 0;
  const linkedByType = { official: 0, primary: 0, wikipedia: 0 };
  const uniqueKeys = new Set();
  const cachedUniqueKeys = new Set();

  for (const town of towns) {
    for (const cell of town.cells || []) {
      totalCells++;
      const key = getSpotCacheKey(cell);
      uniqueKeys.add(key);
      if (cell.source_url && cell.source_type) {
        linkedCells++;
        linkedByType[cell.source_type] = (linkedByType[cell.source_type] || 0) + 1;
      }
      const cache = loadSpotCache(cell);
      if (cache && Array.isArray(cache.sources) && cache.sources.length > 0) {
        cachedCells++;
        cachedUniqueKeys.add(key);
        if (cache.sources.length >= 2) multiSourceCells++;
      }
    }
  }

  console.log(`=== スポットリンク・キャッシュ状況 ===`);
  console.log(`全セル数: ${totalCells}件（ユニークスポット: ${uniqueKeys.size}件）`);
  console.log(`ローカルキャッシュ済: ${cachedCells}/${totalCells}セル（ユニーク: ${cachedUniqueKeys.size}/${uniqueKeys.size}件 / 複数ページ保持: ${multiSourceCells}セル）`);
  console.log(`data.js リンク紐づけ済: ${linkedCells}/${totalCells}セル`);
  console.log(`  内訳: official=${linkedByType.official} / primary=${linkedByType.primary} / wikipedia=${linkedByType.wikipedia}`);
  console.log(`キャッシュ保存先: ${CACHE_ROOT_DIR}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dataJsPath = path.resolve(process.cwd(), "data.js");

  if (opts.add) {
    await handleAddSource(opts);
    return;
  }

  if (!fs.existsSync(dataJsPath)) {
    console.error("エラー: カレントディレクトリに data.js が見つかりません。");
    process.exit(1);
  }

  if (opts.status) {
    handleStatus(dataJsPath);
    return;
  }

  if (opts.fetchTown) {
    const towns = loadTowns(dataJsPath);
    const town = towns.find((t) => t.id === opts.fetchTown);
    if (!town) {
      console.error(`エラー: コース "${opts.fetchTown}" が見つかりません。`);
      process.exit(1);
    }
    console.log(`=== コース複数ページ低負荷取得: ${town.id} (${town.title}) ===`);
    await fetchAndCacheSpots(town.cells || [], opts);
    if (opts.apply) handleApply({ ...opts, town: town.id }, dataJsPath);
    return;
  }

  if (opts.fetchJson) {
    const candidate = JSON.parse(fs.readFileSync(opts.fetchJson, "utf8"));
    console.log(`=== 候補JSON複数ページ低負荷取得: ${candidate.id || opts.fetchJson} ===`);
    await fetchAndCacheSpots(candidate.cells || [], opts);
    return;
  }

  if (opts.fetchBatch) {
    console.error(
      "エラー: 相手先サーバー（特にWikipedia）への負荷防止のため、一括バッチ取得（--fetch-batch）は禁止されています。"
    );
    console.error(
      "1コース単位（--fetch-town <town_id> / --fetch-json <path>）または手動URL登録（--add）をご利用ください。"
    );
    process.exit(1);
  }

  if (opts.apply) {
    handleApply(opts, dataJsPath);
    return;
  }

  console.log("使い方:");
  console.log("  --status                                            キャッシュとリンク紐づけ状況を表示");
  console.log("  --fetch-town <town_id> [--apply]                    指定コース（最大9スポット）を低負荷取得");
  console.log("  --fetch-json <candidate.json>                       候補JSON（最大9スポット）を低負荷取得");
  console.log('  --add --spot "<key/名>" --url "<URL>" --type <種別> 任意URLを手動キャッシュ追加（Wiki通信なし）');
  console.log("  --apply [--town <town_id>] [--dry-run]              キャッシュから data.js へ代表リンクを反映");
}

main().catch((err) => {
  console.error(`エラー: ${err.message}`);
  process.exit(1);
});
