// ============================================================================
// 街のパーツ収集・宝探しビンゴ — スポット複数ページキャッシュ共通モジュール
//
// 目的:
//   - 各スポットごとに複数ページ（公式ページ / 一次ソース / Wikipedia）を
//     ワークスペース内 `.cache/spot_sources/` に保存し、検証時に最優先で利用する。
//   - 優先度（official > primary > wikipedia）に従い、アプリへ紐づける
//     代表リンク1件（source_url / source_type）を自動選定する。
//   - 相手先サーバーへの負荷を抑えるため、ドメイン別レート制限・429/503即撤退・
//     1実行上限キャップを提供する。
// ============================================================================

import fs from "node:fs";
import path from "node:path";

export const CACHE_ROOT_DIR = path.resolve(process.cwd(), ".cache", "spot_sources");
export const CACHE_PAGES_DIR = path.join(CACHE_ROOT_DIR, "pages");
export const CACHE_INDEX_PATH = path.join(CACHE_ROOT_DIR, "index.json");
export const RATE_LIMIT_STATE_PATH = path.join(CACHE_ROOT_DIR, "rate_limit_state.json");

export const HARD_MAX_REQUESTS_PER_RUN = 20;
export const HARD_MAX_WIKI_REQUESTS_PER_RUN = 9;
export const HARD_MAX_SPOTS_PER_RUN = 9;
export const COOLDOWN_ON_429_MS = 15 * 60 * 1000; // 429/503受信時は15分間クールダウン

export const SOURCE_PRIORITY = {
  official: 1,
  primary: 2,
  wikipedia: 3,
};

export const VALID_SOURCE_TYPES = new Set(["official", "primary", "wikipedia"]);

export const CACHE_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180日
export const MAX_CONTENT_TEXT_LENGTH = 8000;
export const USER_AGENT = "town-bingo-area-helper/1.2 (low-rate-local-verifier)";

export const ALERT_KEYWORDS = [
  "閉館",
  "解体",
  "廃止",
  "休館",
  "休業",
  "移転",
  "取り壊し",
  "現存しない",
  "焼失",
  "保存修理工事",
  "素屋根",
  "改修工事",
  "立入禁止",
];

export const HERITAGE_KEYWORDS = [
  "世界遺産",
  "世界文化遺産",
  "世界自然遺産",
  "国宝",
  "重要文化財",
  "登録有形文化財",
  "特別名勝",
  "特別史跡",
];

// 一次ソース（公的機関・自治体・文化財DB・公式観光協会等）とみなすドメインパターン
const PRIMARY_DOMAIN_PATTERNS = [
  /\.lg\.jp$/i,
  /\.go\.jp$/i,
  /\.ac\.jp$/i,
  /\.ed\.jp$/i,
  /bunka\.go\.jp$/i,
  /kanko/i,
  /tourism/i,
  /visit[-.]/i,
  /travel/i,
  /pref\./i,
  /city\./i,
  /town\./i,
  /vill\./i,
];

// 明確に公式・一次ソースとして不適切なSNS・まとめ・地図・動画サイト等
const EXCLUDED_DOMAINS = [
  "twitter.com",
  "x.com",
  "instagram.com",
  "facebook.com",
  "youtube.com",
  "youtu.be",
  "tiktok.com",
  "tabelog.com",
  "tripadvisor.jp",
  "tripadvisor.com",
  "jalan.net",
  "rakuten.co.jp",
  "amazon.co.jp",
  "google.com",
  "google.co.jp",
  "maps.google.com",
  "bing.com",
  "yahoo.co.jp",
  "ameblo.jp",
  "hatenablog.com",
  "note.com",
  "fc2.com",
  "livedoor.jp",
  "goo.ne.jp",
];

export function ensureCacheDirs() {
  fs.mkdirSync(CACHE_PAGES_DIR, { recursive: true });
}

/**
 * スポットを一意に識別するキャッシュキーを返す（spot_key優先、なければ正規化スポット名）
 */
export function getSpotCacheKey(cellOrName) {
  if (!cellOrName) return "";
  if (typeof cellOrName === "object") {
    if (cellOrName.spot_key && typeof cellOrName.spot_key === "string") {
      return sanitizeCacheKey(cellOrName.spot_key);
    }
    return sanitizeCacheKey(cleanSpotName(cellOrName.spot_name || cellOrName.id || ""));
  }
  return sanitizeCacheKey(cleanSpotName(String(cellOrName)));
}

export function cleanSpotName(name) {
  return String(name || "")
    .replace(/[（(][^）)]*[）)]/g, "")
    .trim();
}

function sanitizeCacheKey(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[\\/:*?"<>|\s]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120);
}

export function getSpotCacheFilePath(cacheKey) {
  return path.join(CACHE_PAGES_DIR, `${sanitizeCacheKey(cacheKey)}.json`);
}

export function loadCacheIndex() {
  try {
    if (fs.existsSync(CACHE_INDEX_PATH)) {
      return JSON.parse(fs.readFileSync(CACHE_INDEX_PATH, "utf8"));
    }
  } catch {
    // 破損時は新規作成
  }
  return { version: 1, updated_at: null, spots: {} };
}

export function saveCacheIndex(indexData) {
  ensureCacheDirs();
  indexData.updated_at = new Date().toISOString();
  fs.writeFileSync(CACHE_INDEX_PATH, JSON.stringify(indexData, null, 2), "utf8");
}

export function loadSpotCache(cellOrKey) {
  const key = getSpotCacheKey(cellOrKey);
  if (!key) return null;
  const filePath = getSpotCacheFilePath(key);
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch {
    // 破損時はnull
  }
  return null;
}

export function isSourceFresh(source, ttlMs = CACHE_TTL_MS) {
  if (!source || !source.fetched_at) return false;
  const ts = Date.parse(source.fetched_at);
  if (Number.isNaN(ts)) return false;
  return Date.now() - ts <= ttlMs;
}

export function isSpotRecentlyChecked(cacheData, ttlMs = CACHE_TTL_MS) {
  if (!cacheData) return false;
  if (Array.isArray(cacheData.sources) && cacheData.sources.some((s) => isSourceFresh(s, ttlMs))) {
    return true;
  }
  if (cacheData.checked_at) {
    const ts = Date.parse(cacheData.checked_at);
    if (!Number.isNaN(ts) && Date.now() - ts <= ttlMs) return true;
  }
  return false;
}

/**
 * 照会したが記事未ヒットだったスポットにもチェック済み日時を記録し、バッチ再実行時の無駄な再通信を防ぐ
 */
export function markSpotChecked(cellOrKey, spotName, indexData = null) {
  ensureCacheDirs();
  const cacheKey = getSpotCacheKey(cellOrKey);
  if (!cacheKey) return null;
  const existing = loadSpotCache(cacheKey) || {
    cache_key: cacheKey,
    spot_name: spotName || "",
    updated_at: null,
    checked_at: null,
    selected: null,
    sources: [],
  };
  if (spotName) existing.spot_name = spotName;
  existing.checked_at = new Date().toISOString();
  existing.updated_at = existing.checked_at;
  fs.writeFileSync(getSpotCacheFilePath(cacheKey), JSON.stringify(existing, null, 2), "utf8");

  const index = indexData || loadCacheIndex();
  index.spots[cacheKey] = {
    spot_name: existing.spot_name,
    selected: existing.selected,
    source_count: existing.sources.length,
    types: [...new Set(existing.sources.map((s) => s.type))],
    checked_at: existing.checked_at,
    updated_at: existing.updated_at,
  };
  if (!indexData) saveCacheIndex(index);
  return existing;
}

export function isValidHttpUrl(url) {
  if (!url || typeof url !== "string") return false;
  try {
    const u = new URL(url.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function isExcludedUrl(url) {
  if (!isValidHttpUrl(url)) return true;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return EXCLUDED_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return true;
  }
}

/**
 * URLのドメインからソース種別を推定する（official / primary / wikipedia）
 */
export function classifySourceType(url, defaultType = "official") {
  if (!isValidHttpUrl(url)) return defaultType;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.endsWith("wikipedia.org")) return "wikipedia";
    if (PRIMARY_DOMAIN_PATTERNS.some((re) => re.test(host))) return "primary";
    return defaultType;
  } catch {
    return defaultType;
  }
}

/**
 * キャッシュ内の複数ソースから優先度（official > primary > wikipedia）に従って代表1件を選定する
 */
export function selectBestSource(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return null;
  const valid = sources.filter((s) => {
    if (!s || !isValidHttpUrl(s.url) || !VALID_SOURCE_TYPES.has(s.type)) return false;
    // 明らかな4xx/5xxエラーページは代表リンクにしない（status未設定の手動登録は許可）
    if (typeof s.http_status === "number" && (s.http_status < 200 || s.http_status >= 400)) {
      return false;
    }
    return true;
  });
  if (valid.length === 0) return null;

  valid.sort((a, b) => {
    const pa = SOURCE_PRIORITY[a.type] ?? 99;
    const pb = SOURCE_PRIORITY[b.type] ?? 99;
    if (pa !== pb) return pa - pb;
    // 同優先度なら新しい取得日時を優先
    const ta = Date.parse(a.fetched_at || 0) || 0;
    const tb = Date.parse(b.fetched_at || 0) || 0;
    return tb - ta;
  });

  return {
    url: valid[0].url,
    type: valid[0].type,
    title: valid[0].title || "",
  };
}

export function extractYears(text) {
  if (!text) return [];
  const matches = String(text).match(/(1[0-9]{3}|20[0-2][0-9])年/g) || [];
  return [...new Set(matches.map((m) => m.replace("年", "")))];
}

export function extractAlerts(text) {
  if (!text) return [];
  const s = String(text);
  return ALERT_KEYWORDS.filter((kw) => s.includes(kw));
}

export function extractHeritages(text) {
  if (!text) return [];
  const s = String(text);
  return HERITAGE_KEYWORDS.filter((kw) => s.includes(kw));
}

/**
 * HTMLからタイトルと本文テキストを抽出する（依存パッケージなし・軽量処理）
 */
export function parseHtmlContent(html) {
  const raw = String(html || "");
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = decodeHtmlEntities((titleMatch ? titleMatch[1] : "").replace(/\s+/g, " ").trim());

  // script / style / noscript / svg / nav / footer / header 等のノイズ要素を除去
  let body = raw;
  const bodyMatch = raw.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) body = bodyMatch[1];

  body = body
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|iframe|template)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ");

  const text = decodeHtmlEntities(body).replace(/\s+/g, " ").trim();
  return {
    title,
    content_text: text.slice(0, MAX_CONTENT_TEXT_LENGTH),
    excerpt: text.slice(0, 500),
  };
}

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

/**
 * スポットのキャッシュにソースを追加・更新し、index.json も同期更新する
 */
export function upsertSpotSource(cellOrKey, spotName, sourceEntry, indexData = null) {
  ensureCacheDirs();
  const cacheKey = getSpotCacheKey(cellOrKey);
  if (!cacheKey) throw new Error("キャッシュキーを生成できません。");

  const existing = loadSpotCache(cacheKey) || {
    cache_key: cacheKey,
    spot_name: spotName || "",
    updated_at: null,
    selected: null,
    sources: [],
  };

  if (spotName) existing.spot_name = spotName;
  if (!Array.isArray(existing.sources)) existing.sources = [];

  const normalizedEntry = {
    type: VALID_SOURCE_TYPES.has(sourceEntry.type) ? sourceEntry.type : "official",
    url: sourceEntry.url,
    title: sourceEntry.title || "",
    fetched_at: sourceEntry.fetched_at || new Date().toISOString(),
    http_status: typeof sourceEntry.http_status === "number" ? sourceEntry.http_status : null,
    content_text: (sourceEntry.content_text || "").slice(0, MAX_CONTENT_TEXT_LENGTH),
    excerpt: (sourceEntry.excerpt || sourceEntry.content_text || "").slice(0, 500),
    alerts: Array.isArray(sourceEntry.alerts)
      ? sourceEntry.alerts
      : extractAlerts(sourceEntry.content_text || sourceEntry.excerpt || ""),
    years: Array.isArray(sourceEntry.years)
      ? sourceEntry.years
      : extractYears(sourceEntry.content_text || sourceEntry.excerpt || ""),
    heritages: Array.isArray(sourceEntry.heritages)
      ? sourceEntry.heritages
      : extractHeritages(sourceEntry.content_text || sourceEntry.excerpt || ""),
  };

  const idx = existing.sources.findIndex((s) => s.url === normalizedEntry.url);
  if (idx >= 0) {
    existing.sources[idx] = normalizedEntry;
  } else {
    existing.sources.push(normalizedEntry);
  }

  // 優先度順に整列して保存
  existing.sources.sort((a, b) => (SOURCE_PRIORITY[a.type] ?? 99) - (SOURCE_PRIORITY[b.type] ?? 99));
  existing.selected = selectBestSource(existing.sources);
  existing.updated_at = new Date().toISOString();

  const filePath = getSpotCacheFilePath(cacheKey);
  fs.writeFileSync(filePath, JSON.stringify(existing, null, 2), "utf8");

  const index = indexData || loadCacheIndex();
  index.spots[cacheKey] = {
    spot_name: existing.spot_name,
    selected: existing.selected,
    source_count: existing.sources.length,
    types: [...new Set(existing.sources.map((s) => s.type))],
    updated_at: existing.updated_at,
  };
  if (!indexData) {
    saveCacheIndex(index);
  }

  return existing;
}

function loadRateLimitState() {
  try {
    if (fs.existsSync(RATE_LIMIT_STATE_PATH)) {
      return JSON.parse(fs.readFileSync(RATE_LIMIT_STATE_PATH, "utf8"));
    }
  } catch {
    // 無視
  }
  return { cooldowns: {} };
}

function saveRateLimitState(state) {
  try {
    ensureCacheDirs();
    fs.writeFileSync(RATE_LIMIT_STATE_PATH, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // 無視
  }
}

/**
 * ドメイン別レートリミッター付き低負荷フェッチャー
 *   - 1実行上限キャップ（総リクエスト最大20回 / Wikipedia最大9回）
 *   - 同一ドメイン最低 3.0秒＋ジッター間隔
 *   - 429/503 受信時は即座に中断し、対象ドメインを15分間クールダウン記録
 */
export class PoliteFetcher {
  constructor(options = {}) {
    this.domainMinIntervalMs = Math.max(3000, options.domainMinIntervalMs ?? 3000);
    this.jitterMs = options.jitterMs ?? 600;
    this.maxRequests = Math.min(HARD_MAX_REQUESTS_PER_RUN, options.maxRequests ?? HARD_MAX_REQUESTS_PER_RUN);
    this.maxWikiRequests = Math.min(
      HARD_MAX_WIKI_REQUESTS_PER_RUN,
      options.maxWikiRequests ?? HARD_MAX_WIKI_REQUESTS_PER_RUN
    );
    this.timeoutMs = options.timeoutMs ?? 12000;
    this.lastByDomain = new Map();
    this.requestCount = 0;
    this.wikiRequestCount = 0;
    this.aborted = false;
    this.abortReason = "";
  }

  checkCooldown(host) {
    const state = loadRateLimitState();
    const until = state.cooldowns?.[host];
    if (typeof until === "number" && until > Date.now()) {
      const remainMin = Math.ceil((until - Date.now()) / 60000);
      this.aborted = true;
      this.abortReason = `${host} は前回の 429/503 応答によりクールダウン中です（残り約${remainMin}分）。時間を空けて再実行してください。`;
      throw new Error(this.abortReason);
    }
  }

  recordCooldown(host) {
    const state = loadRateLimitState();
    if (!state.cooldowns) state.cooldowns = {};
    state.cooldowns[host] = Date.now() + COOLDOWN_ON_429_MS;
    saveRateLimitState(state);
  }

  async waitForDomain(url) {
    const host = new URL(url).hostname.toLowerCase();
    const last = this.lastByDomain.get(host) || 0;
    const now = Date.now();
    const jitter = Math.floor(Math.random() * this.jitterMs);
    const waitMs = Math.max(0, this.domainMinIntervalMs + jitter - (now - last));
    if (waitMs > 0 && last > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    this.lastByDomain.set(host, Date.now());
  }

  async fetchResponse(url, accept = "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8") {
    if (this.aborted) {
      throw new Error(this.abortReason || "レート制限保護のため通信を中断しました");
    }
    const host = new URL(url).hostname.toLowerCase();
    this.checkCooldown(host);

    if (this.requestCount >= this.maxRequests) {
      this.aborted = true;
      this.abortReason = `1実行あたりの通信上限（${this.maxRequests}回）に達したため安全停止しました`;
      throw new Error(this.abortReason);
    }
    const isWiki = host.endsWith("wikipedia.org");
    if (isWiki && this.wikiRequestCount >= this.maxWikiRequests) {
      this.aborted = true;
      this.abortReason = `Wikipediaへの1実行あたり通信上限（${this.maxWikiRequests}回）に達したため安全停止しました`;
      throw new Error(this.abortReason);
    }

    await this.waitForDomain(url);
    this.requestCount++;
    if (isWiki) this.wikiRequestCount++;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": USER_AGENT,
          Accept: accept,
          "Accept-Language": "ja,en;q=0.5",
        },
        redirect: "follow",
        signal: controller.signal,
      });

      if (res.status === 429 || res.status === 503) {
        this.recordCooldown(host);
        this.aborted = true;
        this.abortReason = `HTTP ${res.status}（アクセス制限/高負荷応答）を受信したため即座に中断し、${host} を15分間クールダウンに設定しました`;
        throw new Error(this.abortReason);
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async fetchJson(url) {
    const res = await this.fetchResponse(url, "application/json");
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
  }

  async fetchWebPage(url) {
    const res = await this.fetchResponse(url);
    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const finalUrl = res.url || url;
    if (!res.ok) {
      return {
        ok: false,
        http_status: res.status,
        final_url: finalUrl,
        title: "",
        content_text: "",
        excerpt: "",
      };
    }
    if (contentType && !contentType.includes("text/") && !contentType.includes("html") && !contentType.includes("xml")) {
      return {
        ok: true,
        http_status: res.status,
        final_url: finalUrl,
        title: "",
        content_text: "",
        excerpt: `(${contentType})`,
      };
    }
    const html = await res.text();
    const parsed = parseHtmlContent(html);
    return {
      ok: true,
      http_status: res.status,
      final_url: finalUrl,
      ...parsed,
    };
  }
}
