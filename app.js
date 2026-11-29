// ============================================================================
// 街のパーツ収集・宝探しビンゴ — アプリケーションロジック (app.js)
// ============================================================================

(function () {
  "use strict";

  const STORAGE_KEY = "town_bingo_archive_v1";

  // 8本のビンゴライン定義（0-indexed インデックス）
  const BINGO_LINES = [
    { id: "row_1", label: "横・上段 (1-2-3)", indices: [0, 1, 2] },
    { id: "row_2", label: "横・中段 (4-5-6)", indices: [3, 4, 5] },
    { id: "row_3", label: "横・下段 (7-8-9)", indices: [6, 7, 8] },
    { id: "col_1", label: "縦・左列 (1-4-7)", indices: [0, 3, 6] },
    { id: "col_2", label: "縦・中列 (2-5-8)", indices: [1, 4, 7] },
    { id: "col_3", label: "縦・右列 (3-6-9)", indices: [2, 5, 8] },
    { id: "diag_1", label: "斜め・右下がり (1-5-9)", indices: [0, 4, 8] },
    { id: "diag_2", label: "斜め・右上がり (3-5-7)", indices: [2, 4, 6] }
  ];

  // アプリケーション状態
  let state = loadState();
  let activeModalCellId = null;
  let lastAnimatedCellId = null;
  let activeTourTypeFilter = "すべて"; // "すべて" | "walk" | "wide"
  let activeRegionFilter = "すべて";
  let activeSubRegionFilter = "すべて";
  let activeStatusFilter = "すべて"; // "すべて" | "active" | "untouched" | "complete"
  let homeSearchQuery = "";
  let homeSortMode = "default"; // "default" | "updated" | "nearby"
  let userLocation = null; // { lat, lng }
  let activePartsCategory = "すべて";
  let inlineMapVisible = false;
  let inlineMapPinMode = "coords"; // "coords" (座標ピン) | "spot" (スポット名ピン)
  let activeAreaMapTownId = null;
  let areaMapInstance = null;
  let areaMapMarkersLayer = null;
  let areaMapUserMarker = null;
  let areaMapBounds = null;
  let areaMapMarkerByCellId = new Map();
  let areaMapUnclearedOnly = false;
  let homeFiltersExpanded = false;
  let nationalMapOpen = false;
  let nationalMapInstance = null;
  let nationalMapMarkersLayer = null;
  let nationalMapUserMarker = null;
  let nationalMapBounds = null;
  let nationalMapFilter = "all";
  let cropModalState = null;
  let batchGpsOpen = false;
  let batchGpsItems = [];
  let batchGpsSessionId = 0;
  let batchGpsRegistering = false;
  let unreadCompendiumCount = 0; // 図鑑タブを開くと消える新着バッジ件数
  let confettiAnimId = null;

  // 分割読み込み（ページング）用の表示件数管理
  const PAGE_SIZE_HOME = 12;
  const PAGE_SIZE_PLATES = 8;
  const PAGE_SIZE_PARTS = 18;
  let homeVisibleLimit = PAGE_SIZE_HOME;
  let platesVisibleLimit = PAGE_SIZE_PLATES;
  let partsVisibleLimit = PAGE_SIZE_PARTS;

  // 画像メモリ節約用 LRU キャッシュ（最大60枚までメモリ保持し、超過分は自動解放）
  const MAX_PHOTO_MEMORY_CACHE = 60;
  const photoMemoryCache = new Map();
  let lazyImageObserver = null;
  let loadMoreObserver = null;

  // スマホの戻るボタン（History API）管理用の状態
  let currentViewId = "view-home";
  let viewHistoryStack = []; // 遷移元のビューID履歴（トップでは空）
  let hasHistoryGuard = false;

  // ==========================================================================
  // 1. 状態管理（IndexedDB 大容量写真保存 ＋ localStorage メタデータ永続化）
  // ==========================================================================
  const IDB_NAME = "town_bingo_photo_db_v1";
  const IDB_STORE = "cell_photos";
  let photoDbPromise = null;
  let idbSupported = typeof indexedDB !== "undefined";
  let idbVerified = false;

  function openPhotoDB() {
    if (!idbSupported) return Promise.resolve(null);
    if (photoDbPromise) return photoDbPromise;
    photoDbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = function (e) {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE);
          }
        };
        req.onsuccess = function (e) {
          idbVerified = true;
          resolve(e.target.result);
        };
        req.onerror = function () {
          idbSupported = false;
          idbVerified = false;
          resolve(null);
        };
      } catch (err) {
        idbSupported = false;
        idbVerified = false;
        resolve(null);
      }
    });
    return photoDbPromise;
  }

  function idbPutPhoto(cellId, photoDataUrl) {
    return openPhotoDB().then((db) => {
      if (!db || !photoDataUrl) return false;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE, "readwrite");
          tx.objectStore(IDB_STORE).put(photoDataUrl, cellId);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch (err) {
          resolve(false);
        }
      });
    });
  }

  function idbDeletePhoto(cellId) {
    return openPhotoDB().then((db) => {
      if (!db) return false;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE, "readwrite");
          tx.objectStore(IDB_STORE).delete(cellId);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch (err) {
          resolve(false);
        }
      });
    });
  }

  function idbGetAllPhotos() {
    return openPhotoDB().then((db) => {
      if (!db) return {};
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE, "readonly");
          const store = tx.objectStore(IDB_STORE);
          const result = {};
          const cursorReq = store.openCursor();
          cursorReq.onsuccess = function (e) {
            const cursor = e.target.result;
            if (cursor) {
              result[cursor.key] = cursor.value;
              cursor.continue();
            } else {
              resolve(result);
            }
          };
          cursorReq.onerror = () => resolve(result);
        } catch (err) {
          resolve({});
        }
      });
    });
  }

  function idbGetPhoto(cellId) {
    return openPhotoDB().then((db) => {
      if (!db || !cellId) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE, "readonly");
          const req = tx.objectStore(IDB_STORE).get(cellId);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => resolve(null);
        } catch (err) {
          resolve(null);
        }
      });
    });
  }

  function setCachedPhoto(cellId, dataUrl) {
    if (!cellId || !dataUrl) return;
    if (photoMemoryCache.has(cellId)) {
      photoMemoryCache.delete(cellId);
    } else if (photoMemoryCache.size >= MAX_PHOTO_MEMORY_CACHE) {
      const oldestKey = photoMemoryCache.keys().next().value;
      if (oldestKey !== undefined) {
        photoMemoryCache.delete(oldestKey);
      }
    }
    photoMemoryCache.set(cellId, dataUrl);
  }

  function getCachedPhoto(cellId) {
    if (!cellId) return null;
    if (photoMemoryCache.has(cellId)) {
      const val = photoMemoryCache.get(cellId);
      photoMemoryCache.delete(cellId);
      photoMemoryCache.set(cellId, val);
      return val;
    }
    const rec = state.collectedCells[cellId];
    if (rec && rec.photoDataUrl) {
      return rec.photoDataUrl;
    }
    return null;
  }

  function deleteCachedPhoto(cellId) {
    if (!cellId) return;
    photoMemoryCache.delete(cellId);
  }

  async function resolveCellImageUrl(cellId) {
    const cached = getCachedPhoto(cellId);
    if (cached) return cached;

    const rec = state.collectedCells[cellId];
    if (!rec) return null;

    const isSketchOrDummy = Boolean(
      rec.isSketch || rec.mode === "sketch" || rec.isDummy || rec.mode === "dummy"
    );
    if (isSketchOrDummy) {
      const found = findCellAndTown(cellId);
      if (!found) return null;
      const generated = generateFieldSketchSpecimen(found.cell, found.town);
      setCachedPhoto(cellId, generated);
      return generated;
    }

    const dbPhoto = await idbGetPhoto(cellId);
    if (dbPhoto) {
      setCachedPhoto(cellId, dbPhoto);
      return dbPhoto;
    }
    return null;
  }

  function applyLazyImageToElement(imgEl) {
    if (!imgEl || !imgEl.isConnected) return;
    const cellId = imgEl.getAttribute("data-lazy-cell-img");
    if (!cellId || imgEl.getAttribute("data-lazy-loaded") === "1") return;

    const cached = getCachedPhoto(cellId);
    if (cached) {
      imgEl.src = cached;
      imgEl.setAttribute("data-lazy-loaded", "1");
      return;
    }

    imgEl.setAttribute("data-lazy-loaded", "loading");
    resolveCellImageUrl(cellId).then((url) => {
      if (!imgEl.isConnected) return;
      if (imgEl.getAttribute("data-lazy-cell-img") !== cellId) return;
      if (url) {
        imgEl.src = url;
        imgEl.setAttribute("data-lazy-loaded", "1");
      } else {
        imgEl.removeAttribute("data-lazy-loaded");
      }
    });
  }

  function observeLazyImages(rootElement) {
    if (!rootElement) return;
    const imgs = rootElement.querySelectorAll("img[data-lazy-cell-img]");
    if (imgs.length === 0) return;

    if (typeof IntersectionObserver === "undefined") {
      imgs.forEach((img) => applyLazyImageToElement(img));
      return;
    }

    if (!lazyImageObserver) {
      lazyImageObserver = new IntersectionObserver(
        (entries, observer) => {
          entries.forEach((entry) => {
            if (!entry.isIntersecting) return;
            const imgEl = entry.target;
            observer.unobserve(imgEl);
            applyLazyImageToElement(imgEl);
          });
        },
        { rootMargin: "240px 0px" }
      );
    }

    imgs.forEach((img) => {
      const cellId = img.getAttribute("data-lazy-cell-img");
      const cached = getCachedPhoto(cellId);
      if (cached) {
        img.src = cached;
        img.setAttribute("data-lazy-loaded", "1");
      } else {
        lazyImageObserver.observe(img);
      }
    });
  }

  function formatDateObj(dateObj) {
    if (!(dateObj instanceof Date) || isNaN(dateObj.getTime())) return null;
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, "0");
    const d = String(dateObj.getDate()).padStart(2, "0");
    return `${y}.${m}.${d}`;
  }

  function formatDateOnly(dateStr) {
    if (!dateStr || typeof dateStr !== "string") {
      return formatDateObj(new Date());
    }
    // 既存データの "YYYY.MM.DD HH:MM" などから時間部分を除いて日付のみ返す
    return dateStr.trim().split(/\s+/)[0];
  }

  // 写真が実際に登録されたレコードかどうか判定（写真なしスタンプやテスト用ダミーを除外）
  function isPhotoRegistered(record) {
    if (!record) return false;
    if (record.isSketch || record.mode === "sketch") return false;
    if (record.isDummy || record.mode === "dummy") return false;
    return Boolean(record.photoDataUrl || record.hasPhoto);
  }

  function getDefaultState() {
    return {
      selectedTownId: INITIAL_TOWNS[0].id,
      pinnedTownIds: [], // ピン留めされたコースID一覧
      unlockedHints: {}, // { [cellId]: true }
      collectedCells: {}, // { [cellId]: { photoDataUrl, capturedAt, updatedAt, mode, isSketch, isDummy } }
      achievedBingos: {}, // { [townId]: ["row_1", ...] }
      townUpdatedAt: {} // { [townId]: epochMs }
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return getDefaultState();
      const parsed = JSON.parse(raw);
      const rawCells = parsed.collectedCells || {};
      const normalizedCells = {};
      Object.keys(rawCells).forEach((cid) => {
        const rec = rawCells[cid];
        if (rec && typeof rec === "object") {
          normalizedCells[cid] = Object.assign({}, rec, {
            capturedAt: formatDateOnly(rec.capturedAt)
          });
        }
      });
      return {
        selectedTownId: parsed.selectedTownId || INITIAL_TOWNS[0].id,
        pinnedTownIds: Array.isArray(parsed.pinnedTownIds) ? parsed.pinnedTownIds : [],
        unlockedHints: parsed.unlockedHints || {},
        collectedCells: normalizedCells,
        achievedBingos: parsed.achievedBingos || {},
        townUpdatedAt:
          parsed.townUpdatedAt && typeof parsed.townUpdatedAt === "object"
            ? parsed.townUpdatedAt
            : {}
      };
    } catch (err) {
      console.warn("localStorageの読み込みに失敗したため初期状態を使用します:", err);
      return getDefaultState();
    }
  }

  // localStorage には画像データ（巨大なBase64）を含めない軽量メタデータのみを保存し、5MB上限到達を防止する
  function buildSlimStateForLocalStorage(includePhotosFallback = false) {
    const slimCells = {};
    Object.keys(state.collectedCells).forEach((cid) => {
      const rec = state.collectedCells[cid];
      if (!rec) return;
      const isSketch = Boolean(rec.isSketch || rec.mode === "sketch");
      const isDummy = Boolean(rec.isDummy || rec.mode === "dummy");
      const hasPhoto = !isSketch && !isDummy && Boolean(rec.photoDataUrl || rec.hasPhoto);
      slimCells[cid] = {
        capturedAt: formatDateOnly(rec.capturedAt),
        mode: rec.mode || (isSketch ? "sketch" : isDummy ? "dummy" : "photo"),
        isSketch: isSketch,
        isDummy: isDummy,
        hasPhoto: hasPhoto
      };
      if (typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt)) {
        slimCells[cid].updatedAt = rec.updatedAt;
      }
      if (includePhotosFallback && hasPhoto && rec.photoDataUrl) {
        slimCells[cid].photoDataUrl = rec.photoDataUrl;
      }
    });
    return {
      selectedTownId: state.selectedTownId,
      pinnedTownIds: state.pinnedTownIds || [],
      unlockedHints: state.unlockedHints,
      collectedCells: slimCells,
      achievedBingos: state.achievedBingos,
      townUpdatedAt: state.townUpdatedAt || {}
    };
  }

  function saveState() {
    try {
      // IndexedDBが利用可能な場合はlocalStorageから巨大な写真Base64を除外して保存
      const slim = buildSlimStateForLocalStorage(!idbSupported);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(slim));
    } catch (err) {
      // 万一フォールバック時に容量上限に達した場合でも、クリア記録や日付メタデータは確実に保存する
      try {
        const metaOnly = buildSlimStateForLocalStorage(false);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(metaOnly));
      } catch (e2) {
        console.error("localStorageへの保存に失敗しました:", e2);
      }
    }
  }

  function encodeCanvasHighQuality(canvas, quality = 0.86) {
    try {
      const webp = canvas.toDataURL("image/webp", quality);
      if (webp && webp.startsWith("data:image/webp")) {
        return webp;
      }
    } catch (e) {
      // ignore
    }
    return canvas.toDataURL("image/jpeg", quality);
  }

  // すでに登録済みのスポットと同一(spot_key/spot_name)の未登録マスを自動同期して開く
  async function syncCollectedSpotDuplicates() {
    const spotGroups = new Map();
    INITIAL_TOWNS.forEach((town) => {
      town.cells.forEach((cell) => {
        const key = getCellSpotKey(cell);
        if (!key) return;
        if (!spotGroups.has(key)) {
          spotGroups.set(key, []);
        }
        spotGroups.get(key).push({ cell, town });
      });
    });

    let changed = false;
    const affectedTowns = new Map();

    for (const entries of spotGroups.values()) {
      if (entries.length < 2) continue;

      let sourceEntry = null;
      let sourceRec = null;

      for (const entry of entries) {
        const rec = state.collectedCells[entry.cell.id];
        if (!rec) continue;
        if (!sourceRec || (!isPhotoRegistered(sourceRec) && isPhotoRegistered(rec))) {
          sourceEntry = entry;
          sourceRec = rec;
        }
      }

      if (!sourceRec || !sourceEntry) continue;

      const missingEntries = entries.filter((entry) => !state.collectedCells[entry.cell.id]);
      if (missingEntries.length === 0) continue;

      const isSketch = Boolean(sourceRec.isSketch || sourceRec.mode === "sketch");
      const isDummy = Boolean(sourceRec.isDummy || sourceRec.mode === "dummy");
      const hasPhoto = !isSketch && !isDummy && Boolean(sourceRec.hasPhoto || sourceRec.photoDataUrl);
      let sharedPhotoUrl = null;

      if (hasPhoto) {
        sharedPhotoUrl = sourceRec.photoDataUrl || (await resolveCellImageUrl(sourceEntry.cell.id));
      }

      for (const target of missingEntries) {
        const clonedRec = {
          capturedAt: formatDateOnly(sourceRec.capturedAt),
          mode: sourceRec.mode || (isSketch ? "sketch" : isDummy ? "dummy" : "photo"),
          isSketch: isSketch,
          isDummy: isDummy,
          hasPhoto: Boolean(hasPhoto && (sharedPhotoUrl || sourceRec.hasPhoto))
        };
        if (typeof sourceRec.updatedAt === "number" && Number.isFinite(sourceRec.updatedAt)) {
          clonedRec.updatedAt = sourceRec.updatedAt;
        }
        if (!idbSupported && sharedPhotoUrl) {
          clonedRec.photoDataUrl = sharedPhotoUrl;
        }
        state.collectedCells[target.cell.id] = clonedRec;
        state.unlockedHints[target.cell.id] = true;

        if (hasPhoto && sharedPhotoUrl && idbSupported) {
          await idbPutPhoto(target.cell.id, sharedPhotoUrl);
        }

        affectedTowns.set(target.town.id, target.town);
        changed = true;
      }
    }

    if (changed) {
      affectedTowns.forEach((town) => {
        const prog = getTownProgress(town);
        state.achievedBingos[town.id] = prog.activeLines.map((l) => l.id);
      });
    }

    return changed;
  }

  // IndexedDBとの軽量マイグレーション（一括メモリ展開せず、必要時のみオンデマンド読み込み）＋重複スポット同期
  async function hydrateCellsAndMigrateStorage() {
    const db = await openPhotoDB();
    const migrationPromises = [];
    let migrated = false;

    Object.keys(state.collectedCells).forEach((cid) => {
      const rec = state.collectedCells[cid];
      if (!rec) return;
      const isSketch = Boolean(rec.isSketch || rec.mode === "sketch");
      const isDummy = Boolean(rec.isDummy || rec.mode === "dummy");

      if (!isSketch && !isDummy) {
        if (rec.photoDataUrl && db && idbSupported) {
          setCachedPhoto(cid, rec.photoDataUrl);
          migrationPromises.push(idbPutPhoto(cid, rec.photoDataUrl));
          delete rec.photoDataUrl;
          rec.hasPhoto = true;
          migrated = true;
        } else if (rec.photoDataUrl) {
          rec.hasPhoto = true;
        }
      } else if (rec.photoDataUrl) {
        // スケッチ・ダミーも表示時に生成するためメモリから解放
        delete rec.photoDataUrl;
        migrated = true;
      }
    });

    if (migrationPromises.length > 0) {
      await Promise.all(migrationPromises);
    }

    const synced = await syncCollectedSpotDuplicates();

    if (migrated || synced) {
      saveState();
    }
    renderAll();
  }

  // ==========================================================================
  // 2. ヘルパー：街データ・ビンゴ判定計算
  // ==========================================================================
  function getTownById(townId) {
    return INITIAL_TOWNS.find((t) => t.id === townId) || INITIAL_TOWNS[0];
  }

  function isTownPinned(townId) {
    return Array.isArray(state.pinnedTownIds) && state.pinnedTownIds.includes(townId);
  }

  function togglePinTown(townId) {
    if (!Array.isArray(state.pinnedTownIds)) {
      state.pinnedTownIds = [];
    }
    const idx = state.pinnedTownIds.indexOf(townId);
    if (idx >= 0) {
      state.pinnedTownIds.splice(idx, 1);
    } else {
      state.pinnedTownIds.push(townId);
    }
    saveState();
    renderAll();
  }

  function findCellAndTown(cellId) {
    for (const town of INITIAL_TOWNS) {
      const cell = town.cells.find((c) => c.id === cellId);
      if (cell) return { cell, town };
    }
    return null;
  }

  function getCellSpotKey(cell) {
    if (!cell) return "";
    return cell.spot_key || cell.spot_name || cell.id;
  }

  function findMatchingCellsAndTowns(targetCell) {
    const key = getCellSpotKey(targetCell);
    if (!key) return [];
    const results = [];
    for (const town of INITIAL_TOWNS) {
      for (const cell of town.cells) {
        if (getCellSpotKey(cell) === key) {
          results.push({ cell, town });
        }
      }
    }
    return results;
  }

  function getTownProgress(town) {
    const clearedMap = town.cells.map((cell) => Boolean(state.collectedCells[cell.id]));
    const clearedCount = clearedMap.filter(Boolean).length;

    const activeLines = [];
    const cellsInBingoLines = new Set();
    const reachCellIds = new Set();

    BINGO_LINES.forEach((line) => {
      const unclearedIndices = line.indices.filter((idx) => !clearedMap[idx]);
      if (unclearedIndices.length === 0) {
        activeLines.push(line);
        line.indices.forEach((idx) => cellsInBingoLines.add(town.cells[idx].id));
      } else if (unclearedIndices.length === 1) {
        const reachCell = town.cells[unclearedIndices[0]];
        if (reachCell) {
          reachCellIds.add(reachCell.id);
        }
      }
    });

    return {
      clearedCount,
      totalCells: town.cells.length,
      activeLines,
      bingoCount: activeLines.length,
      isComplete: clearedCount === town.cells.length,
      cellsInBingoLines,
      reachCellIds
    };
  }

  function calcDistanceKm(lat1, lng1, lat2, lng2) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function formatDistanceText(km) {
    if (typeof km !== "number" || !isFinite(km)) return "";
    if (km < 1) {
      return `${Math.max(10, Math.round(km * 1000 / 10) * 10)}m`;
    }
    if (km < 10) {
      return `${km.toFixed(1)}km`;
    }
    return `${Math.round(km)}km`;
  }

  function getTownMinDistanceKm(town, loc) {
    if (!loc || !town || !Array.isArray(town.cells)) return Infinity;
    let minDist = Infinity;
    town.cells.forEach((c) => {
      if (typeof c.lat === "number" && typeof c.lng === "number") {
        const d = calcDistanceKm(loc.lat, loc.lng, c.lat, c.lng);
        if (d < minDist) minDist = d;
      }
    });
    return minDist;
  }

  function parseDateOnlyToTimestamp(dateStr) {
    if (!dateStr || typeof dateStr !== "string") return 0;
    const m = dateStr.trim().match(/^(\d{4})[./-](\d{1,2})[./-](\d{1,2})/);
    if (!m) return 0;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
    return isNaN(d.getTime()) ? 0 : d.getTime();
  }

  function touchTownUpdatedAt(townId, ts = Date.now()) {
    if (!townId) return;
    if (!state.townUpdatedAt || typeof state.townUpdatedAt !== "object") {
      state.townUpdatedAt = {};
    }
    state.townUpdatedAt[townId] = ts;
  }

  function getTownLastUpdatedInfo(town) {
    if (!town) return { timestamp: 0, hasExactTime: false };
    let exactMax = 0;
    if (
      state.townUpdatedAt &&
      typeof state.townUpdatedAt[town.id] === "number" &&
      Number.isFinite(state.townUpdatedAt[town.id])
    ) {
      exactMax = Math.max(exactMax, state.townUpdatedAt[town.id]);
    }
    let fallbackMax = 0;
    if (Array.isArray(town.cells)) {
      town.cells.forEach((cell) => {
        const rec = state.collectedCells[cell.id];
        if (!rec) return;
        if (typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt)) {
          exactMax = Math.max(exactMax, rec.updatedAt);
        } else if (rec.capturedAt) {
          fallbackMax = Math.max(fallbackMax, parseDateOnlyToTimestamp(rec.capturedAt));
        }
      });
    }
    if (exactMax > 0) {
      return { timestamp: exactMax, hasExactTime: true };
    }
    if (fallbackMax > 0) {
      return { timestamp: fallbackMax, hasExactTime: false };
    }
    return { timestamp: 0, hasExactTime: false };
  }

  function formatUpdatedAtChipText(info) {
    if (!info || !info.timestamp) return "🕒 未更新";
    const d = new Date(info.timestamp);
    if (isNaN(d.getTime())) return "🕒 未更新";
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    if (!info.hasExactTime) {
      return `🕒 更新: ${y}.${m}.${day}`;
    }
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `🕒 更新: ${y}.${m}.${day} ${hh}:${mm}`;
  }

  function getOverallStats() {
    let totalCollected = 0;
    let totalCells = 0;
    let totalBingos = 0;
    let completedTowns = 0;

    INITIAL_TOWNS.forEach((town) => {
      const prog = getTownProgress(town);
      totalCollected += prog.clearedCount;
      totalCells += prog.totalCells;
      totalBingos += prog.bingoCount;
      if (prog.isComplete) completedTowns += 1;
    });

    return {
      totalCollected,
      totalCells,
      totalBingos,
      completedTowns,
      totalTowns: INITIAL_TOWNS.length
    };
  }

  // ==========================================================================
  // 3. 建築パーツシルエット SVG アイコン生成
  // ==========================================================================
  function getArchitecturalSilhouetteSVG(iconType, size = 28) {
    const common = `width="${size}" height="${size}" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`;
    switch (iconType) {
      case "clock_tower":
        return `<svg ${common}>
          <path d="M18 8L24 3L30 8" />
          <rect x="16" y="8" width="16" height="36" />
          <circle cx="24" cy="18" r="5" />
          <path d="M24 16v2.5l1.8 1.2" />
          <path d="M14 28h20M14 36h20M12 44h24" />
        </svg>`;
      case "crown_tower":
        return `<svg ${common}>
          <path d="M24 3v5M14 12h20l-3-4H17l-3 4z" />
          <path d="M12 18h24l-2-6H14l-2 6z" />
          <rect x="15" y="18" width="18" height="26" />
          <path d="M20 24v14M24 24v14M28 24v14M10 44h28" />
        </svg>`;
      case "dome":
        return `<svg ${common}>
          <path d="M24 4v4" />
          <path d="M12 22 C12 12, 36 12, 36 22" />
          <rect x="10" y="22" width="28" height="6" />
          <path d="M12 28v16M20 28v16M28 28v16M36 28v16M8 44h32" />
        </svg>`;
      case "columns":
        return `<svg ${common}>
          <path d="M6 12L24 4L42 12H6z" />
          <rect x="8" y="12" width="32" height="4" />
          <path d="M13 16v24M19 16v24M29 16v24M35 16v24" />
          <rect x="6" y="40" width="36" height="4" />
        </svg>`;
      case "capital":
        return `<svg ${common}>
          <rect x="6" y="8" width="36" height="4" />
          <circle cx="13" cy="17" r="5" />
          <circle cx="35" cy="17" r="5" />
          <circle cx="13" cy="17" r="2" />
          <circle cx="35" cy="17" r="2" />
          <path d="M18 14h12M16 22v22M21 24v20M27 24v20M32 22v22" />
        </svg>`;
      case "medallion":
        return `<svg ${common}>
          <path d="M6 18L24 6L42 18" />
          <circle cx="24" cy="24" r="9" />
          <circle cx="24" cy="24" r="5" />
          <path d="M10 38c4-3 9-3 14 0c5-3 10-3 14 0" />
          <path d="M8 44h32" />
        </svg>`;
      case "arch_brick":
        return `<svg ${common}>
          <rect x="6" y="8" width="36" height="36" />
          <path d="M14 44V26a10 10 0 0 1 20 0v18" />
          <path d="M6 14h36M18 8v6M30 8v6" />
        </svg>`;
      case "iron_door":
        return `<svg ${common}>
          <path d="M10 44V14a14 14 0 0 1 28 0v30" />
          <path d="M24 10v34M10 24h28M10 34h28" />
          <circle cx="20" cy="29" r="1.5" />
          <circle cx="28" cy="29" r="1.5" />
        </svg>`;
      case "torii":
        return `<svg ${common}>
          <path d="M5 10c8 3 30 3 38 0" stroke-width="2.5" />
          <path d="M8 17h32" />
          <path d="M14 11v33M34 11v33" stroke-width="2.4" />
          <path d="M24 11v6" />
          <path d="M10 44h8M30 44h8" />
        </svg>`;
      case "castle":
        return `<svg ${common}>
          <path d="M16 14l8-8 8 8H16z" />
          <path d="M11 25l4-5h18l4 5H11z" />
          <rect x="15" y="14" width="18" height="6" />
          <rect x="13" y="25" width="22" height="9" />
          <path d="M8 44l4-10h24l4 10H8z" />
        </svg>`;
      case "landscape":
        return `<svg ${common}>
          <circle cx="36" cy="12" r="5" />
          <path d="M4 36L17 16l9 12 6-7 12 15H4z" />
          <path d="M4 42c6-2 12 2 18 0s12-2 22 0" />
        </svg>`;
      case "tower":
        return `<svg ${common}>
          <path d="M24 3v7" />
          <path d="M21 10h6l3 22h-12l3-22z" />
          <rect x="17" y="20" width="14" height="4" />
          <path d="M18 32l-5 12M30 32l5 12" />
          <path d="M15 41a9 6 0 0 1 18 0" />
          <path d="M10 44h28" />
        </svg>`;
      case "bridge":
        return `<svg ${common}>
          <path d="M4 26c10-12 30-12 40 0" />
          <path d="M4 30h40" />
          <path d="M12 21v9M20 18v12M28 18v12M36 21v9" />
          <path d="M6 38c6-3 12 3 18 0s12-3 18 0" />
        </svg>`;
      case "iron_grille":
      default:
        return `<svg ${common}>
          <rect x="8" y="6" width="32" height="36" rx="16" />
          <path d="M24 6v36M8 24h32" />
          <circle cx="24" cy="24" r="7" />
          <path d="M17 15c3 4 11 4 14 0M17 33c3-4 11-4 14 0" />
        </svg>`;
    }
  }

  // ==========================================================================
  // 4. 『建築スケッチ標本画』ジェネレーター
  // ==========================================================================
  // 写真なしで「発見！採集スタンプ」を押した際の『建築スケッチ標本画』ジェネレーター
  function generateFieldSketchSpecimen(cell, town) {
    const canvas = document.createElement("canvas");
    const size = 520;
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");

    // 温かみのあるクラフト羊皮紙調背景
    const grad = ctx.createLinearGradient(0, 0, size, size);
    grad.addColorStop(0, "#F6F0E4");
    grad.addColorStop(1, "#E5DAC3");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    // 方眼ノート・設計図グリッド線
    ctx.strokeStyle = "rgba(138, 118, 88, 0.16)";
    ctx.lineWidth = 1;
    for (let x = 0; x < size; x += 24) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, size);
      ctx.stroke();
    }
    for (let y = 0; y < size; y += 24) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(size, y);
      ctx.stroke();
    }

    // ペン画風の建築モチーフ描画（ダークネイビー＆セピアインク）
    ctx.save();
    ctx.translate(size / 2, size * 0.43);
    ctx.fillStyle = "rgba(27, 38, 59, 0.08)";
    ctx.lineWidth = 3.5;
    drawArchitecturalMotifOnCanvas(ctx, cell.icon_type, "#1B263B");
    ctx.restore();

    // 手帳枠線
    ctx.strokeStyle = "#1B263B";
    ctx.lineWidth = 3;
    ctx.strokeRect(18, 18, size - 36, size - 36);

    ctx.strokeStyle = "#B5893E";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(25, 25, size - 50, size - 50);

    // 上部ヘッダー（FIELD SKETCH STAMP）
    ctx.fillStyle = "#1B263B";
    ctx.fillRect(25, 25, size - 50, 42);
    ctx.fillStyle = "#D9B66C";
    ctx.font = "bold 14px 'Courier New', monospace";
    ctx.textAlign = "left";
    ctx.fillText(
      `FIELD SKETCH // ${town.specimen_prefix}-${String(cell.position).padStart(2, "0")} [NO PHOTO]`,
      38,
      51
    );

    // 朱肉風の丸印スタンプ（現地確認印）
    ctx.save();
    ctx.translate(size - 86, 122);
    ctx.rotate(-0.14);
    ctx.strokeStyle = "rgba(158, 42, 43, 0.82)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(0, 0, 38, 0, Math.PI * 2);
    ctx.stroke();
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(0, 0, 33, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = "rgba(158, 42, 43, 0.85)";
    ctx.font = "bold 13px 'Shippori Mincho', serif";
    ctx.textAlign = "center";
    ctx.fillText("現地発見", 0, -4);
    ctx.fillText("採集之印", 0, 14);
    ctx.restore();

    // 下部キャプション帯
    ctx.fillStyle = "rgba(27, 38, 59, 0.92)";
    ctx.fillRect(25, size - 116, size - 50, 91);
    ctx.fillStyle = "#FAF6EE";
    ctx.font = "bold 20px 'Shippori Mincho', serif";
    ctx.textAlign = "center";
    ctx.fillText(cell.title, size / 2, size - 80);

    ctx.fillStyle = "#D9B66C";
    ctx.font = "14px sans-serif";
    ctx.fillText(`📍 ${cell.spot_name}`, size / 2, size - 52);

    ctx.fillStyle = "rgba(242, 236, 225, 0.78)";
    ctx.font = "12px sans-serif";
    ctx.fillText("✒️ 手帳スケッチ標本（後から写真を追加可能）", size / 2, size - 32);

    return canvas.toDataURL("image/jpeg", 0.86);
  }

  function drawArchitecturalMotifOnCanvas(ctx, iconType, strokeColor) {
    ctx.strokeStyle = strokeColor;
    switch (iconType) {
      case "clock_tower":
        // 時計塔
        ctx.strokeRect(-55, -70, 110, 160);
        ctx.beginPath();
        ctx.moveTo(-65, -70);
        ctx.lineTo(0, -125);
        ctx.lineTo(65, -70);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        // 白帯
        ctx.fillStyle = strokeColor;
        ctx.fillRect(-55, -35, 110, 10);
        ctx.fillRect(-55, 35, 110, 10);
        // 文字盤
        ctx.beginPath();
        ctx.arc(0, 0, 28, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, -18);
        ctx.moveTo(0, 0);
        ctx.lineTo(14, 8);
        ctx.stroke();
        break;

      case "crown_tower":
        // 帝冠・段状塔屋
        ctx.strokeRect(-70, -20, 140, 110);
        ctx.strokeRect(-52, -55, 104, 35);
        ctx.strokeRect(-34, -85, 68, 30);
        ctx.beginPath();
        ctx.moveTo(-45, -85);
        ctx.lineTo(0, -115);
        ctx.lineTo(45, -85);
        ctx.stroke();
        for (let x = -45; x <= 45; x += 30) {
          ctx.strokeRect(x - 8, -5, 16, 80);
        }
        break;

      case "dome":
        // ドーム屋根
        ctx.beginPath();
        ctx.arc(0, -15, 75, Math.PI, 0, false);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(0, -90);
        ctx.lineTo(0, -120);
        ctx.stroke();
        ctx.strokeRect(-85, -15, 170, 24);
        for (let x = -65; x <= 65; x += 32.5) {
          ctx.beginPath();
          ctx.moveTo(x, 9);
          ctx.lineTo(x, 90);
          ctx.stroke();
        }
        break;

      case "columns":
      case "capital":
        // イオニア・コリント列柱
        ctx.strokeRect(-95, -85, 190, 22);
        ctx.beginPath();
        ctx.arc(-55, -45, 22, 0, Math.PI * 2);
        ctx.arc(55, -45, 22, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(-55, -45, 10, 0, Math.PI * 2);
        ctx.arc(55, -45, 10, 0, Math.PI * 2);
        ctx.stroke();
        ctx.strokeRect(-42, -55, 84, 20);
        for (let x = -35; x <= 35; x += 17.5) {
          ctx.beginPath();
          ctx.moveTo(x, -35);
          ctx.lineTo(x, 95);
          ctx.stroke();
        }
        break;

      case "medallion":
        // バロックメダリオン
        ctx.beginPath();
        ctx.moveTo(-105, -20);
        ctx.lineTo(0, -95);
        ctx.lineTo(105, -20);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(0, 5, 52, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(0, 5, 34, 0, Math.PI * 2);
        ctx.stroke();
        break;

      case "torii":
        // 鳥居・社寺
        ctx.beginPath();
        ctx.moveTo(-105, -75);
        ctx.quadraticCurveTo(0, -55, 105, -75);
        ctx.stroke();
        ctx.strokeRect(-85, -45, 170, 12);
        ctx.strokeRect(-55, -65, 16, 155);
        ctx.strokeRect(39, -65, 16, 155);
        ctx.strokeRect(-10, -65, 20, 20);
        break;

      case "castle":
        // 城郭・天守
        ctx.beginPath();
        ctx.moveTo(-55, -65);
        ctx.lineTo(0, -110);
        ctx.lineTo(55, -65);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.strokeRect(-45, -65, 90, 32);
        ctx.beginPath();
        ctx.moveTo(-80, -10);
        ctx.lineTo(-55, -33);
        ctx.lineTo(55, -33);
        ctx.lineTo(80, -10);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.strokeRect(-62, -10, 124, 48);
        ctx.beginPath();
        ctx.moveTo(-85, 90);
        ctx.lineTo(-65, 38);
        ctx.lineTo(65, 38);
        ctx.lineTo(85, 90);
        ctx.closePath();
        ctx.stroke();
        break;

      case "landscape":
        // 風景・山岳・海
        ctx.beginPath();
        ctx.arc(65, -75, 22, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(-105, 55);
        ctx.lineTo(-20, -65);
        ctx.lineTo(35, 10);
        ctx.lineTo(65, -25);
        ctx.lineTo(105, 55);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(-105, 80);
        ctx.bezierCurveTo(-40, 65, 40, 95, 105, 75);
        ctx.stroke();
        break;

      case "tower":
        // ランドマークタワー
        ctx.beginPath();
        ctx.moveTo(0, -125);
        ctx.lineTo(0, -90);
        ctx.moveTo(-16, -90);
        ctx.lineTo(16, -90);
        ctx.lineTo(34, 35);
        ctx.lineTo(-34, 35);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.strokeRect(-32, -30, 64, 16);
        ctx.beginPath();
        ctx.moveTo(-34, 35);
        ctx.lineTo(-65, 92);
        ctx.moveTo(34, 35);
        ctx.lineTo(65, 92);
        ctx.arc(0, 92, 42, Math.PI, 0, false);
        ctx.stroke();
        break;

      case "bridge":
        // 名橋・水辺
        ctx.beginPath();
        ctx.moveTo(-105, 20);
        ctx.quadraticCurveTo(0, -55, 105, 20);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(-105, 35);
        ctx.lineTo(105, 35);
        ctx.stroke();
        for (let x = -70; x <= 70; x += 35) {
          ctx.beginPath();
          ctx.moveTo(x, -10);
          ctx.lineTo(x, 35);
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.moveTo(-95, 70);
        ctx.bezierCurveTo(-30, 55, 30, 85, 95, 65);
        ctx.stroke();
        break;

      case "arch_brick":
      case "iron_door":
      case "iron_grille":
      default:
        // アーチ＆鉄格子・煉瓦
        ctx.strokeRect(-90, -90, 180, 180);
        ctx.beginPath();
        ctx.arc(0, -10, 62, Math.PI, 0, false);
        ctx.lineTo(62, 90);
        ctx.lineTo(-62, 90);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(0, -72);
        ctx.lineTo(0, 90);
        ctx.moveTo(-62, 15);
        ctx.lineTo(62, 15);
        ctx.stroke();
        break;
    }
  }

  // ==========================================================================
  // 5. カメラ・画像ファイルの読み込み＆撮影日抽出・正方形中央トリミング圧縮
  // ==========================================================================
  function parseExifDateString(str) {
    if (!str || typeof str !== "string") return null;
    const match = str.trim().match(/^(\d{4})[:\-/.](\d{2})[:\-/.](\d{2})/);
    if (!match) return null;
    const year = parseInt(match[1], 10);
    const month = parseInt(match[2], 10);
    const day = parseInt(match[3], 10);
    if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
      return null;
    }
    return `${match[1]}.${match[2]}.${match[3]}`;
  }

  function parseTiffExifDate(view, tiffStart, maxEnd) {
    if (tiffStart + 8 > maxEnd) return null;
    const byteOrder = view.getUint16(tiffStart, false);
    let littleEndian;
    if (byteOrder === 0x4949) {
      littleEndian = true;
    } else if (byteOrder === 0x4d4d) {
      littleEndian = false;
    } else {
      return null;
    }

    if (view.getUint16(tiffStart + 2, littleEndian) !== 0x002a) return null;
    const ifd0Offset = view.getUint32(tiffStart + 4, littleEndian);
    const ifd0Pos = tiffStart + ifd0Offset;
    if (ifd0Pos + 2 > maxEnd) return null;

    const readAsciiTag = (valueOffset, count) => {
      const strPos = tiffStart + valueOffset;
      const len = Math.min(count, 20);
      if (strPos < 0 || strPos + len > maxEnd) return null;
      let s = "";
      for (let i = 0; i < len; i++) {
        const ch = view.getUint8(strPos + i);
        if (ch === 0) break;
        s += String.fromCharCode(ch);
      }
      return parseExifDateString(s);
    };

    const scanIfd = (ifdPos) => {
      if (ifdPos + 2 > maxEnd) return {};
      const numEntries = view.getUint16(ifdPos, littleEndian);
      const result = {};
      for (let i = 0; i < numEntries; i++) {
        const entryPos = ifdPos + 2 + i * 12;
        if (entryPos + 12 > maxEnd) break;
        const tag = view.getUint16(entryPos, littleEndian);
        const type = view.getUint16(entryPos + 2, littleEndian);
        const count = view.getUint32(entryPos + 4, littleEndian);
        const valOffset = view.getUint32(entryPos + 8, littleEndian);

        // ExifIFDPointer (0x8769)
        if (tag === 0x8769) {
          result.exifIfdOffset = valOffset;
        }
        // GPSInfoIFDPointer (0x8825)
        if (tag === 0x8825) {
          result.gpsIfdOffset = valOffset;
        }
        // ASCII日付タグ: 0x9003(DateTimeOriginal), 0x9004(DateTimeDigitized), 0x0132(DateTime)
        if (type === 2 && count >= 10 && (tag === 0x9003 || tag === 0x9004 || tag === 0x0132)) {
          const d = readAsciiTag(valOffset, count);
          if (d) {
            result[tag] = d;
          }
        }
      }
      return result;
    };

    const readGpsIfd = (gpsPos) => {
      if (gpsPos + 2 > maxEnd) return null;
      const numEntries = view.getUint16(gpsPos, littleEndian);
      let latRef = null;
      let lngRef = null;
      let latVals = null;
      let lngVals = null;

      const readRational3 = (offsetVal) => {
        const p = tiffStart + offsetVal;
        if (p < 0 || p + 24 > maxEnd) return null;
        const vals = [];
        for (let k = 0; k < 3; k++) {
          const num = view.getUint32(p + k * 8, littleEndian);
          const den = view.getUint32(p + k * 8 + 4, littleEndian);
          if (!den) return null;
          vals.push(num / den);
        }
        return vals;
      };

      for (let i = 0; i < numEntries; i++) {
        const entryPos = gpsPos + 2 + i * 12;
        if (entryPos + 12 > maxEnd) break;
        const tag = view.getUint16(entryPos, littleEndian);
        const type = view.getUint16(entryPos + 2, littleEndian);
        const count = view.getUint32(entryPos + 4, littleEndian);
        const valOffset = view.getUint32(entryPos + 8, littleEndian);

        if (tag === 0x0001 && type === 2) {
          const ch = view.getUint8(entryPos + 8);
          latRef = String.fromCharCode(ch).toUpperCase();
        } else if (tag === 0x0002 && type === 5 && count >= 3) {
          latVals = readRational3(valOffset);
        } else if (tag === 0x0003 && type === 2) {
          const ch = view.getUint8(entryPos + 8);
          lngRef = String.fromCharCode(ch).toUpperCase();
        } else if (tag === 0x0004 && type === 5 && count >= 3) {
          lngVals = readRational3(valOffset);
        }
      }

      if (!latVals || !lngVals) return null;
      let lat = latVals[0] + latVals[1] / 60 + latVals[2] / 3600;
      let lng = lngVals[0] + lngVals[1] / 60 + lngVals[2] / 3600;
      if (latRef === "S") lat = -lat;
      if (lngRef === "W") lng = -lng;
      if (!isFinite(lat) || !isFinite(lng) || (lat === 0 && lng === 0)) return null;
      if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
      return { lat, lng };
    };

    const ifd0 = scanIfd(ifd0Pos);
    let date = null;
    if (ifd0.exifIfdOffset) {
      const subIfd = scanIfd(tiffStart + ifd0.exifIfdOffset);
      if (subIfd[0x9003]) date = subIfd[0x9003];
      else if (subIfd[0x9004]) date = subIfd[0x9004];
    }
    if (!date && ifd0[0x9003]) date = ifd0[0x9003];
    if (!date && ifd0[0x0132]) date = ifd0[0x0132];

    let gps = null;
    if (ifd0.gpsIfdOffset) {
      gps = readGpsIfd(tiffStart + ifd0.gpsIfdOffset);
    }

    if (!date && !gps) return null;
    return { date, gps };
  }

  function parseExifMetadataFromBuffer(buffer) {
    if (!buffer || buffer.byteLength < 12) return { date: null, gps: null };
    const view = new DataView(buffer);
    let date = null;
    let gps = null;

    if (view.getUint16(0, false) === 0xffd8) {
      let offset = 2;
      const length = view.byteLength;

      while (offset + 4 <= length) {
        const marker = view.getUint16(offset, false);
        offset += 2;

        if (marker === 0xffda || marker === 0xffd9) break;
        if ((marker & 0xff00) !== 0xff00) break;

        const segLength = view.getUint16(offset, false);
        if (segLength < 2 || offset + segLength > length) break;

        if (
          marker === 0xffe1 &&
          segLength >= 14 &&
          view.getUint32(offset + 2, false) === 0x45786966 &&
          view.getUint16(offset + 6, false) === 0x0000
        ) {
          const tiffStart = offset + 8;
          const metaFromTiff = parseTiffExifDate(view, tiffStart, offset + segLength);
          if (metaFromTiff) {
            if (metaFromTiff.date && !date) date = metaFromTiff.date;
            if (metaFromTiff.gps && !gps) gps = metaFromTiff.gps;
          }
        }

        offset += segLength;
      }
    }

    if (!date && !gps) {
      // JPEG以外（HEIC/HEIF/WebP等）のコンテナ内に埋め込まれた Exif\0\0 + TIFFヘッダを探索
      try {
        const bytes = new Uint8Array(buffer);
        const searchLimit = Math.min(bytes.length - 14, 262144);
        for (let i = 0; i <= searchLimit; i++) {
          if (
            bytes[i] === 0x45 && // 'E'
            bytes[i + 1] === 0x78 && // 'x'
            bytes[i + 2] === 0x69 && // 'i'
            bytes[i + 3] === 0x66 && // 'f'
            bytes[i + 4] === 0x00 &&
            bytes[i + 5] === 0x00
          ) {
            const tiffStart = i + 6;
            const metaFromTiff = parseTiffExifDate(view, tiffStart, bytes.length);
            if (metaFromTiff) {
              if (metaFromTiff.date && !date) date = metaFromTiff.date;
              if (metaFromTiff.gps && !gps) gps = metaFromTiff.gps;
              if (date && gps) break;
            }
          }
        }
      } catch (e) {
        // 無視
      }
    }

    if (!date) {
      try {
        const bytes = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 65536));
        let ascii = "";
        for (let i = 0; i < bytes.length; i++) {
          const c = bytes[i];
          ascii += c >= 32 && c <= 126 ? String.fromCharCode(c) : " ";
        }
        const xmpMatch = ascii.match(/DateTimeOriginal[>"=\s]+(\d{4}[:\-]\d{2}[:\-]\d{2})/);
        if (xmpMatch) {
          const parsed = parseExifDateString(xmpMatch[1]);
          if (parsed) date = parsed;
        }
      } catch (e) {
        // 無視
      }
    }

    return { date, gps };
  }

  function parseExifDateFromBuffer(buffer) {
    const meta = parseExifMetadataFromBuffer(buffer);
    return meta.date;
  }

  function extractPhotoMetadataFromFile(file, callback) {
    let finished = false;
    const finishOnce = (result) => {
      if (finished) return;
      finished = true;
      callback(result);
    };

    const getFallbackDate = () => {
      if (file && typeof file.lastModified === "number" && file.lastModified > 0) {
        const d = formatDateObj(new Date(file.lastModified));
        if (d) return d;
      }
      return formatDateObj(new Date());
    };

    if (!file || typeof FileReader === "undefined") {
      return finishOnce({ date: getFallbackDate(), gps: null });
    }

    try {
      const slice = file.slice(0, 262144); // 先頭256KBからEXIF日時＋GPSを検査
      const reader = new FileReader();
      reader.onload = function (e) {
        try {
          const meta = parseExifMetadataFromBuffer(e.target.result);
          return finishOnce({
            date: meta.date || getFallbackDate(),
            gps: meta.gps || null
          });
        } catch (err) {
          console.warn("EXIFメタデータの解析をスキップしました:", err);
        }
        finishOnce({ date: getFallbackDate(), gps: null });
      };
      reader.onerror = function () {
        finishOnce({ date: getFallbackDate(), gps: null });
      };
      reader.onabort = function () {
        finishOnce({ date: getFallbackDate(), gps: null });
      };
      reader.readAsArrayBuffer(slice);
    } catch (err) {
      finishOnce({ date: getFallbackDate(), gps: null });
    }
  }

  function extractPhotoDateFromFile(file, callback) {
    const fallbackToLastModified = () => {
      if (file && typeof file.lastModified === "number" && file.lastModified > 0) {
        const d = formatDateObj(new Date(file.lastModified));
        if (d) return callback(d);
      }
      callback(formatDateObj(new Date()));
    };

    if (!file || typeof FileReader === "undefined") {
      return fallbackToLastModified();
    }

    try {
      const slice = file.slice(0, 131072); // 先頭128KBからEXIFを検査
      const reader = new FileReader();
      reader.onload = function (e) {
        try {
          const exifDate = parseExifDateFromBuffer(e.target.result);
          if (exifDate) {
            return callback(exifDate);
          }
        } catch (err) {
          console.warn("EXIF撮影日の解析をスキップしました:", err);
        }
        fallbackToLastModified();
      };
      reader.onerror = function () {
        fallbackToLastModified();
      };
      reader.readAsArrayBuffer(slice);
    } catch (err) {
      fallbackToLastModified();
    }
  }

  function processUploadedImageFile(file, callback, knownCapturedDate = null) {
    const runDecode = (capturedDate) => {
      let settled = false;
      let objectUrl = null;
      let timeoutId = null;

      const cleanup = () => {
        if (timeoutId) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        if (objectUrl) {
          try {
            URL.revokeObjectURL(objectUrl);
          } catch (e) {}
          objectUrl = null;
        }
      };

      const finish = (dataUrl, errorReason = null) => {
        if (settled) return;
        settled = true;
        cleanup();
        callback(dataUrl, capturedDate, errorReason);
      };

      if (!file) {
        return finish(null, "ファイルが見つかりません");
      }

      // ブラウザの画像デコードが応答しない場合の安全タイムアウト（15秒）
      timeoutId = setTimeout(() => {
        finish(null, "画像の読み込みがタイムアウトしました");
      }, 15000);

      const loadImageFromSrc = (src) => {
        const img = new Image();
        img.onload = function () {
          try {
            if (!img.width || !img.height) {
              return finish(null, "画像のサイズが取得できませんでした");
            }
            const canvas = document.createElement("canvas");
            const targetSize = 800;
            canvas.width = targetSize;
            canvas.height = targetSize;
            const ctx = canvas.getContext("2d");
            if (!ctx) {
              return finish(null, "画像変換コンテキストを取得できませんでした");
            }

            // 中央正方形トリミング計算（高精細800×800px）
            const minSide = Math.min(img.width, img.height);
            const sx = (img.width - minSide) / 2;
            const sy = (img.height - minSide) / 2;

            ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, targetSize, targetSize);
            const compressedDataUrl = encodeCanvasHighQuality(canvas, 0.86);
            if (!compressedDataUrl) {
              return finish(null, "画像の圧縮に失敗しました");
            }
            finish(compressedDataUrl, null);
          } catch (err) {
            console.warn("画像の変換処理に失敗しました:", err);
            finish(null, "画像の変換中にエラーが発生しました");
          }
        };
        img.onerror = function () {
          finish(null, "このブラウザで読み込めない画像形式（HEIC等）または破損ファイルです");
        };
        img.src = src;
      };

      // ObjectURL を優先利用（DataURL より省メモリ・高速）
      if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        try {
          objectUrl = URL.createObjectURL(file);
          loadImageFromSrc(objectUrl);
          return;
        } catch (err) {
          // フォールバックへ
        }
      }

      try {
        const reader = new FileReader();
        reader.onload = function (e) {
          loadImageFromSrc(e.target.result);
        };
        reader.onerror = function () {
          finish(null, "ファイルの読み込みに失敗しました");
        };
        reader.onabort = function () {
          finish(null, "ファイルの読み込みが中断されました");
        };
        reader.readAsDataURL(file);
      } catch (err) {
        finish(null, "ファイルの読み込みを開始できませんでした");
      }
    };

    if (knownCapturedDate) {
      runDecode(knownCapturedDate);
    } else {
      extractPhotoDateFromFile(file, runDecode);
    }
  }

  // ==========================================================================
  // 6. マス達成登録 ＆ ビンゴ／コンプリート判定
  // mode: "photo" (ユーザー写真) | "sketch" (写真なしスタンプ) | "dummy" (テスト画像)
  // ==========================================================================
  function registerCellPhoto(cellId, photoDataUrl, mode = "photo", customDate = null) {
    const found = findCellAndTown(cellId);
    if (!found) return;
    const { cell: targetCell, town } = found;

    const matchingEntries = findMatchingCellsAndTowns(targetCell);
    const entries = matchingEntries.length > 0 ? matchingEntries : [{ cell: targetCell, town }];

    // 影響を受けるすべてのコースの登録前ビンゴ状態を記録
    const prevTownStates = new Map();
    entries.forEach(({ town: t }) => {
      if (!prevTownStates.has(t.id)) {
        const prevProgress = getTownProgress(t);
        const prevAchievedIds = new Set(state.achievedBingos[t.id] || []);
        prevProgress.activeLines.forEach((l) => prevAchievedIds.add(l.id));
        prevTownStates.set(t.id, { town: t, prevProgress, prevAchievedIds });
      }
    });

    // 写真と採集日（時間なし・写真の撮影日があれば優先）を保存
    const formattedDate = customDate ? formatDateOnly(customDate) : formatDateObj(new Date());
    const nowTs = Date.now();
    const isSketch = mode === "sketch";
    const isDummy = mode === "dummy";
    const hasPhoto = !isSketch && !isDummy && Boolean(photoDataUrl);

    entries.forEach(({ cell: mCell, town: mTown }) => {
      const wasAlreadyCollected = Boolean(state.collectedCells[mCell.id]);

      const cellRecord = {
        capturedAt: formattedDate,
        updatedAt: nowTs,
        mode: mode,
        isSketch: isSketch,
        isDummy: isDummy,
        hasPhoto: hasPhoto
      };
      if (!idbSupported && photoDataUrl) {
        cellRecord.photoDataUrl = photoDataUrl;
      }
      state.collectedCells[mCell.id] = cellRecord;
      touchTownUpdatedAt(mTown.id, nowTs);

      if (photoDataUrl) {
        setCachedPhoto(mCell.id, photoDataUrl);
      } else {
        deleteCachedPhoto(mCell.id);
      }

      // ユーザー写真は大容量のIndexedDBへ保存、スケッチ・ダミーの場合は不要な写真データをIndexedDBから削除
      if (hasPhoto) {
        idbPutPhoto(mCell.id, photoDataUrl);
      } else {
        idbDeletePhoto(mCell.id);
      }

      if (!wasAlreadyCollected) {
        unreadCompendiumCount += 1;
      }
      // 採集時はスポット名も自動開放
      state.unlockedHints[mCell.id] = true;
    });

    // 影響を受けたすべてのコースで登録後のビンゴ状態を計算
    const achievements = [];
    prevTownStates.forEach(({ town: t, prevProgress, prevAchievedIds }) => {
      const newProgress = getTownProgress(t);
      const newlyFormedLines = newProgress.activeLines.filter((l) => !prevAchievedIds.has(l.id));
      state.achievedBingos[t.id] = newProgress.activeLines.map((l) => l.id);

      if (!prevProgress.isComplete && newProgress.isComplete) {
        achievements.push({ mode: "COMPLETE", town: t, lines: newProgress.activeLines });
      } else if (newlyFormedLines.length > 0) {
        achievements.push({ mode: "BINGO", town: t, lines: newlyFormedLines });
      }
    });

    lastAnimatedCellId = cellId;
    saveState();

    // UI全体を再描画
    renderAll();

    // モーダルを閉じる
    closeCellModal();

    // 達成したコースがあれば祝福演出を表示（現在のコースを優先し、他コースの同時達成も併記）
    if (achievements.length > 0) {
      const primaryIdx = achievements.findIndex((a) => a.town.id === town.id);
      const primary = primaryIdx >= 0 ? achievements[primaryIdx] : achievements[0];
      const extras = achievements.filter((a) => a !== primary);
      setTimeout(() => {
        showCelebrationOverlay(primary.mode, primary.town, primary.lines, extras);
      }, 320);
    }
  }

  function removeCellPhoto(cellId) {
    const found = findCellAndTown(cellId);
    if (!found) return;
    const { cell: targetCell, town } = found;

    const matchingEntries = findMatchingCellsAndTowns(targetCell);
    const entries = matchingEntries.length > 0 ? matchingEntries : [{ cell: targetCell, town }];
    const affectedTowns = new Map();

    entries.forEach(({ cell: mCell, town: t }) => {
      if (state.collectedCells[mCell.id]) {
        delete state.collectedCells[mCell.id];
        if (unreadCompendiumCount > 0) {
          unreadCompendiumCount -= 1;
        }
      }
      deleteCachedPhoto(mCell.id);
      idbDeletePhoto(mCell.id);
      affectedTowns.set(t.id, t);
    });

    const nowTs = Date.now();
    affectedTowns.forEach((t) => {
      const updatedProgress = getTownProgress(t);
      state.achievedBingos[t.id] = updatedProgress.activeLines.map((l) => l.id);
      touchTownUpdatedAt(t.id, nowTs);
    });

    saveState();
    renderAll();
    openCellModal(cellId);
  }

  // ==========================================================================
  // 7. 画面描画：ヘッダー・ホーム（街セレクト画面）
  // ==========================================================================
  function renderHeaderAndStats() {
    const stats = getOverallStats();
    document.getElementById("header-total-count").textContent = stats.totalCollected;
    document.getElementById("home-stat-parts").textContent = `${stats.totalCollected} / ${stats.totalCells}`;
    document.getElementById("home-stat-bingos").textContent = `${stats.totalBingos} 本`;
    document.getElementById("home-stat-completes").textContent = `${stats.completedTowns} / ${stats.totalTowns}`;

    const sectionTitle = document.getElementById("home-area-section-title");
    if (sectionTitle) {
      sectionTitle.textContent = `探索エリアを選択（全国全${INITIAL_TOWNS.length}コース）`;
    }

    const badge = document.getElementById("nav-compendium-badge");
    if (unreadCompendiumCount > 0) {
      badge.style.display = "inline-block";
      badge.textContent = unreadCompendiumCount;
    } else {
      badge.style.display = "none";
    }
  }

  const MACRO_REGIONS = ["すべて", "北海道", "東北", "関東", "甲信越", "東海", "北陸", "近畿", "中国・四国", "九州"];

  const TOUR_TYPE_OPTIONS = [
    { key: "すべて", label: "すべて" },
    { key: "walk", label: "🚶 散策（〜3時間・車不要）" },
    { key: "wide", label: "🚃 広域（半日〜週末探検）" }
  ];

  function getTourTypeBadgeHtml(town) {
    const isWalk = (town.tour_type || "walk") === "walk";
    return isWalk
      ? '<span class="tour-type-badge is-walk">🚶 散策〜3h</span>'
      : '<span class="tour-type-badge is-wide">🚃 広域</span>';
  }

  function getTownsByTourType() {
    if (activeTourTypeFilter === "すべて") return INITIAL_TOWNS;
    return INITIAL_TOWNS.filter((t) => (t.tour_type || "walk") === activeTourTypeFilter);
  }

  function getFilteredTowns() {
    let list = getTownsByTourType();
    if (activeRegionFilter !== "すべて") {
      list = list.filter((t) => (t.region_group || "関東") === activeRegionFilter);
      if (activeSubRegionFilter !== "すべて") {
        list = list.filter((t) => t.prefecture_group === activeSubRegionFilter);
      }
    }
    return list;
  }

  function renderTourTypeFilterBar(barElementId) {
    const bar = document.getElementById(barElementId);
    if (!bar) return;
    bar.innerHTML = "";

    TOUR_TYPE_OPTIONS.forEach((opt) => {
      const count =
        opt.key === "すべて"
          ? INITIAL_TOWNS.length
          : INITIAL_TOWNS.filter((t) => (t.tour_type || "walk") === opt.key).length;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `filter-chip tourtype-chip ${activeTourTypeFilter === opt.key ? "active" : ""}`;
      btn.textContent = `${opt.label} (${count})`;
      btn.addEventListener("click", () => {
        activeTourTypeFilter = opt.key;
        homeVisibleLimit = PAGE_SIZE_HOME;
        platesVisibleLimit = PAGE_SIZE_PLATES;
        renderHomeTownCards();
        renderTownSpecimenPlates();
      });
      bar.appendChild(btn);
    });
  }

  function renderRegionFilterBar(barElementId, subBarElementId) {
    const filterBar = document.getElementById(barElementId);
    if (!filterBar) return;

    filterBar.innerHTML = "";
    const baseList = getTownsByTourType();

    MACRO_REGIONS.forEach((reg) => {
      const count =
        reg === "すべて"
          ? baseList.length
          : baseList.filter((t) => (t.region_group || "関東") === reg).length;

      if (count === 0 && reg !== "すべて") return;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `filter-chip ${activeRegionFilter === reg ? "active" : ""}`;
      btn.textContent = `${reg} (${count})`;
      btn.addEventListener("click", () => {
        activeRegionFilter = reg;
        activeSubRegionFilter = "すべて";
        homeVisibleLimit = PAGE_SIZE_HOME;
        platesVisibleLimit = PAGE_SIZE_PLATES;
        renderHomeTownCards();
        renderTownSpecimenPlates();
      });
      filterBar.appendChild(btn);
    });

    // サブエリア（都道府県・エリア）フィルタの描画
    const subBar = subBarElementId ? document.getElementById(subBarElementId) : null;
    if (!subBar) return;

    if (activeRegionFilter === "すべて") {
      subBar.style.display = "none";
      subBar.innerHTML = "";
      return;
    }

    const townsInRegion = baseList.filter((t) => (t.region_group || "関東") === activeRegionFilter);
    const subGroups = [];
    townsInRegion.forEach((t) => {
      if (t.prefecture_group && !subGroups.includes(t.prefecture_group)) {
        subGroups.push(t.prefecture_group);
      }
    });

    if (subGroups.length <= 1) {
      subBar.style.display = "none";
      subBar.innerHTML = "";
      return;
    }

    subBar.style.display = "flex";
    subBar.innerHTML = "";

    const allSubOptions = ["すべて", ...subGroups];
    allSubOptions.forEach((sub) => {
      const count =
        sub === "すべて"
          ? townsInRegion.length
          : townsInRegion.filter((t) => t.prefecture_group === sub).length;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `filter-chip sub-chip ${activeSubRegionFilter === sub ? "active" : ""}`;
      btn.textContent = sub === "すべて" ? `${activeRegionFilter}すべて (${count})` : `${sub} (${count})`;
      btn.addEventListener("click", () => {
        activeSubRegionFilter = sub;
        homeVisibleLimit = PAGE_SIZE_HOME;
        platesVisibleLimit = PAGE_SIZE_PLATES;
        renderHomeTownCards();
        renderTownSpecimenPlates();
      });
      subBar.appendChild(btn);
    });
  }

  function appendLoadMoreSentinel(container, totalCount, visibleCount, batchSize, onLoadMore) {
    const remaining = totalCount - visibleCount;
    if (remaining <= 0) return;

    const wrap = document.createElement("div");
    wrap.className = "load-more-sentinel";

    const nextBatch = Math.min(batchSize, remaining);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-load-more";
    btn.textContent = `さらに読み込む（次の ${nextBatch} 件 ／ 残り ${remaining} 件）`;
    let triggered = false;
    const trigger = () => {
      if (triggered) return;
      triggered = true;
      onLoadMore();
    };
    btn.addEventListener("click", trigger);
    wrap.appendChild(btn);
    container.appendChild(wrap);

    if (typeof IntersectionObserver !== "undefined") {
      if (!loadMoreObserver) {
        loadMoreObserver = new IntersectionObserver(
          (entries, observer) => {
            entries.forEach((entry) => {
              if (!entry.isIntersecting) return;
              observer.unobserve(entry.target);
              const cb = entry.target._onLoadMoreTrigger;
              if (typeof cb === "function") cb();
            });
          },
          { rootMargin: "320px 0px" }
        );
      }
      wrap._onLoadMoreTrigger = trigger;
      loadMoreObserver.observe(wrap);
    }
  }

  const STATUS_FILTER_OPTIONS = [
    { key: "すべて", label: "すべて" },
    { key: "active", label: "🧭 探索中" },
    { key: "untouched", label: "🆕 未着手" },
    { key: "complete", label: "★ COMPLETE" }
  ];

  function matchesStatusFilter(town, statusKey) {
    if (statusKey === "すべて") return true;
    const prog = getTownProgress(town);
    if (statusKey === "active") return prog.clearedCount > 0 && !prog.isComplete;
    if (statusKey === "untouched") return prog.clearedCount === 0;
    if (statusKey === "complete") return prog.isComplete;
    return true;
  }

  function renderStatusFilterBar(barElementId) {
    const bar = document.getElementById(barElementId);
    if (!bar) return;
    bar.innerHTML = "";

    const baseList = getFilteredTowns();
    STATUS_FILTER_OPTIONS.forEach((opt) => {
      const count = baseList.filter((t) => matchesStatusFilter(t, opt.key)).length;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `filter-chip status-chip ${activeStatusFilter === opt.key ? "active" : ""}`;
      btn.textContent = `${opt.label} (${count})`;
      btn.addEventListener("click", () => {
        activeStatusFilter = opt.key;
        homeVisibleLimit = PAGE_SIZE_HOME;
        renderHomeTownCards();
      });
      bar.appendChild(btn);
    });
  }

  function getHomeFilteredTowns() {
    let list = getFilteredTowns().filter((t) => matchesStatusFilter(t, activeStatusFilter));
    const q = homeSearchQuery.trim().toLowerCase();
    if (q) {
      list = list.filter((town) => {
        const townHaystack = [
          town.title,
          town.subtitle,
          town.region,
          town.region_group,
          town.prefecture_group,
          town.era_focus,
          town.description
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (townHaystack.includes(q)) return true;
        return town.cells.some((c) => {
          const cellText = [c.title, c.spot_name, c.category, c.sub_category].filter(Boolean).join(" ").toLowerCase();
          return cellText.includes(q);
        });
      });
    }

    if (homeSortMode === "updated") {
      list = list
        .map((town) => ({ town, updatedTs: getTownLastUpdatedInfo(town).timestamp }))
        .sort((a, b) => b.updatedTs - a.updatedTs)
        .map((item) => item.town);
    } else if (homeSortMode === "nearby" && userLocation) {
      list = list
        .map((town) => ({ town, dist: getTownMinDistanceKm(town, userLocation) }))
        .sort((a, b) => a.dist - b.dist)
        .map((item) => item.town);
    }

    return list;
  }

  function updateHomeSortButtonsUI() {
    const defaultBtn = document.getElementById("btn-sort-default");
    const updatedBtn = document.getElementById("btn-sort-updated");
    const nearbyBtn = document.getElementById("btn-sort-nearby");
    if (defaultBtn) defaultBtn.classList.toggle("is-active", homeSortMode === "default");
    if (updatedBtn) updatedBtn.classList.toggle("is-active", homeSortMode === "updated");
    if (nearbyBtn) {
      nearbyBtn.classList.toggle("is-active", homeSortMode === "nearby");
      if (!nearbyBtn.disabled) {
        nearbyBtn.innerHTML =
          homeSortMode === "nearby" ? "<span>📍 近い順 ON</span>" : "<span>📍 近い順</span>";
      }
    }
  }

  function getAreaGoogleMapUrl(town) {
    const query = town.area_map_query || `${town.region} ${town.title}`;
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
  }

  function updateHomeFilterToggleUI() {
    const panel = document.getElementById("home-filters-collapsible");
    const toggleBtn = document.getElementById("btn-toggle-home-filters");
    const badgeEl = document.getElementById("home-filter-active-badge");
    const resetBtn = document.getElementById("btn-reset-home-filters");

    if (panel) {
      panel.classList.toggle("is-collapsed", !homeFiltersExpanded);
    }
    if (toggleBtn) {
      toggleBtn.setAttribute("aria-expanded", homeFiltersExpanded ? "true" : "false");
    }

    let activeCount = 0;
    if (activeStatusFilter !== "すべて") activeCount++;
    if (activeTourTypeFilter !== "すべて") activeCount++;
    if (activeRegionFilter !== "すべて") activeCount++;
    if (activeSubRegionFilter !== "すべて") activeCount++;

    const hasAnyCondition = activeCount > 0 || homeSearchQuery.trim().length > 0 || homeSortMode !== "default";

    if (badgeEl) {
      if (activeCount > 0) {
        badgeEl.style.display = "inline-flex";
        badgeEl.textContent = String(activeCount);
      } else {
        badgeEl.style.display = "none";
      }
    }
    if (resetBtn) {
      resetBtn.style.display = hasAnyCondition ? "inline-flex" : "none";
    }
  }

  function resetHomeFilters() {
    activeStatusFilter = "すべて";
    activeTourTypeFilter = "すべて";
    activeRegionFilter = "すべて";
    activeSubRegionFilter = "すべて";
    homeSearchQuery = "";
    homeSortMode = "default";
    const searchInput = document.getElementById("home-search-input");
    const searchClearBtn = document.getElementById("home-search-clear");
    if (searchInput) searchInput.value = "";
    if (searchClearBtn) searchClearBtn.style.display = "none";
    updateHomeSortButtonsUI();
    homeVisibleLimit = PAGE_SIZE_HOME;
    renderHomeTownCards();
  }

  function renderHomeTownCards() {
    renderStatusFilterBar("home-status-filters");
    renderTourTypeFilterBar("home-tourtype-filters");
    renderRegionFilterBar("home-region-filters", "home-subregion-filters");
    updateHomeFilterToggleUI();
    const container = document.getElementById("town-cards-container");
    container.innerHTML = "";

    const filteredTowns = getHomeFilteredTowns();
    if (filteredTowns.length === 0) {
      container.innerHTML = `
        <div class="empty-catalog-state">
          <div style="font-size: 1.8rem; margin-bottom: 8px;">🔍</div>
          <h3 style="font-family: var(--font-serif); color: var(--navy-base); margin-bottom: 6px;">
            条件に一致する探索エリアがありません
          </h3>
          <p style="font-size: 0.8rem; line-height: 1.6; margin-bottom: 14px;">
            検索キーワードや進捗・エリアの絞り込み条件を変更するか、リセットしてお試しください。
          </p>
          <button type="button" class="btn-primary-expedition" id="btn-reset-home-filters" style="max-width: 240px; margin: 0 auto;">
            <span>🔄 絞り込みをすべて解除</span>
          </button>
        </div>
      `;
      const resetBtn = document.getElementById("btn-reset-home-filters");
      if (resetBtn) {
        resetBtn.addEventListener("click", () => {
          activeStatusFilter = "すべて";
          activeTourTypeFilter = "すべて";
          activeRegionFilter = "すべて";
          activeSubRegionFilter = "すべて";
          homeSearchQuery = "";
          const searchInput = document.getElementById("home-search-input");
          const clearBtn = document.getElementById("home-search-clear");
          if (searchInput) searchInput.value = "";
          if (clearBtn) clearBtn.style.display = "none";
          homeVisibleLimit = PAGE_SIZE_HOME;
          renderHomeTownCards();
        });
      }
      return;
    }

    const visibleTowns = filteredTowns.slice(0, homeVisibleLimit);

    visibleTowns.forEach((town) => {
      const prog = getTownProgress(town);
      const percent = Math.round((prog.clearedCount / prog.totalCells) * 100);
      const isSelected = town.id === state.selectedTownId;

      let statusLabel = "未着手";
      let statusClass = "";
      if (prog.isComplete) {
        statusLabel = "★ COMPLETE!";
        statusClass = "status-complete";
      } else if (prog.clearedCount > 0) {
        statusLabel = `探索中 (${prog.clearedCount}/9)`;
        statusClass = "status-active";
      }

      const regionTag = town.region_group
        ? `${town.region_group}・${town.prefecture_group}`
        : town.prefecture_group || "関東";
      const tourTypeBadge = getTourTypeBadgeHtml(town);
      let distanceChipHtml = "";
      if (homeSortMode === "nearby" && userLocation) {
        const distKm = getTownMinDistanceKm(town, userLocation);
        if (Number.isFinite(distKm)) {
          const distLabel =
            distKm < 1
              ? `${Math.round(distKm * 1000)}m`
              : distKm < 10
                ? `${distKm.toFixed(1)}km`
                : `${Math.round(distKm)}km`;
          distanceChipHtml = `<span class="town-meta-chip distance-chip">🧭 現在地から約 ${distLabel}</span>`;
        }
      }
      let updatedChipHtml = "";
      if (homeSortMode === "updated") {
        const updatedInfo = getTownLastUpdatedInfo(town);
        updatedChipHtml = `<span class="town-meta-chip updated-chip">${formatUpdatedAtChipText(updatedInfo)}</span>`;
      }

      const card = document.createElement("article");
      card.className = `town-card ${isSelected ? "selected-town" : ""}`;
      card.setAttribute("data-town-id", town.id);
      card.innerHTML = `
        <div class="town-card-banner" style="background: ${town.theme_color || "var(--navy-base)"};">
          <div>
            <div class="town-banner-kicker">[${regionTag}] ${town.subtitle} ${tourTypeBadge}</div>
            <h3 class="town-banner-title">${town.title}</h3>
          </div>
          <span class="town-status-stamp ${statusClass}">${statusLabel}</span>
        </div>
        <div class="town-card-body">
          <div class="town-meta-row">
            ${updatedChipHtml}
            ${distanceChipHtml}
            <span class="town-meta-chip">📍 ${town.region}</span>
            <span class="town-meta-chip">🏛️ ${town.era_focus}</span>
            <span class="town-meta-chip">⏱️ ${town.difficulty}</span>
          </div>
          <p class="town-description">${town.description}</p>
          <div class="town-progress-panel">
            <div class="town-progress-stats">
              <span>現在の達成状況</span>
              <div class="town-progress-Right">
                <span class="stat-pill-inline">クリアマス: <strong>${prog.clearedCount}</strong> / 9</span>
                <span class="stat-pill-inline">ビンゴ: <strong>${prog.bingoCount}</strong> 本</span>
              </div>
            </div>
            <div class="progress-bar-track">
              <div class="progress-bar-fill" style="width: ${percent}%;"></div>
            </div>
          </div>
          <div class="town-card-actions">
            <button type="button" class="btn-primary-expedition" data-start-town="${town.id}">
              <span>🧭 ${prog.clearedCount > 0 ? "この街の探索を再開する" : "この街でビンゴを始める"}</span>
              <span>▶</span>
            </button>
            <button
              type="button"
              class="btn-card-pin ${isTownPinned(town.id) ? "is-pinned" : ""}"
              data-pin-town="${town.id}"
              title="${isTownPinned(town.id) ? "ピン留めを解除" : "このビンゴをピン留めしてどこからでもすぐ開く"}"
            >
              <span>${isTownPinned(town.id) ? "📌 ピン中" : "📌"}</span>
            </button>
            <button
              type="button"
              class="btn-card-map-link"
              data-open-area-map="${town.id}"
              title="この街の全9スポットにピンを立てたエリア地図を開く"
            >
              <span>🗺️ 地図</span>
            </button>
          </div>
        </div>
      `;

      card.querySelector("[data-start-town]").addEventListener("click", () => {
        state.selectedTownId = town.id;
        saveState();
        renderAll();
        switchMainView("view-bingo");
      });

      card.querySelector("[data-pin-town]").addEventListener("click", () => {
        togglePinTown(town.id);
      });

      card.querySelector("[data-open-area-map]").addEventListener("click", () => {
        openAreaMapModal(town.id);
      });

      container.appendChild(card);
    });

    appendLoadMoreSentinel(container, filteredTowns.length, visibleTowns.length, PAGE_SIZE_HOME, () => {
      homeVisibleLimit += PAGE_SIZE_HOME;
      renderHomeTownCards();
    });
  }

  // ==========================================================================
  // 8. 画面描画：3×3 宝探しビンゴ画面（メイン画面）
  // ==========================================================================
  function renderBingoBoard() {
    const town = getTownById(state.selectedTownId);
    const prog = getTownProgress(town);

    document.getElementById("bingo-specimen-code").textContent = town.specimen_prefix;
    document.getElementById("bingo-town-title").textContent = town.title;
    document.getElementById("bingo-cleared-counter").textContent = `${prog.clearedCount} / ${prog.totalCells} マス`;
    document.getElementById("bingo-lines-counter").textContent = `${prog.bingoCount} 本 ${
      prog.isComplete ? "(COMPLETE!)" : ""
    }`;
    document.getElementById("bingo-status-summary-text").textContent = `${prog.bingoCount} / 8 LINES`;

    const pinBtn = document.getElementById("btn-toggle-pin-town");
    if (pinBtn) {
      const pinned = isTownPinned(town.id);
      pinBtn.classList.toggle("is-pinned", pinned);
      pinBtn.innerHTML = pinned ? "<span>📌 ピン留め中</span>" : "<span>📌 ピン留め</span>";
    }

    const distBtn = document.getElementById("btn-stage-locate-dist");
    if (distBtn && !distBtn.disabled) {
      distBtn.classList.toggle("is-active", Boolean(userLocation));
      distBtn.innerHTML = userLocation ? "<span>📍 距離 ON</span>" : "<span>📍 距離表示</span>";
    }

    const gridEl = document.getElementById("bingo-grid");
    gridEl.innerHTML = "";

    town.cells.forEach((cell) => {
      const collected = state.collectedCells[cell.id];
      const inBingoLine = prog.cellsInBingoLines.has(cell.id);
      const isReach = !collected && prog.reachCellIds && prog.reachCellIds.has(cell.id);
      const isJustCleared = lastAnimatedCellId === cell.id;
      const distBadgeHtml =
        userLocation && typeof cell.lat === "number" && typeof cell.lng === "number"
          ? `<span class="cell-distance-badge">📍 ${formatDistanceText(
              calcDistanceKm(userLocation.lat, userLocation.lng, cell.lat, cell.lng)
            )}</span>`
          : "";

      const cellEl = document.createElement("div");
      cellEl.className = [
        "bingo-cell",
        collected ? "cleared" : "uncleared",
        inBingoLine ? "in-bingo-line" : "",
        isReach ? "is-reach" : "",
        isJustCleared ? "just-cleared" : ""
      ]
        .filter(Boolean)
        .join(" ");
      cellEl.setAttribute("role", "gridcell");
      cellEl.setAttribute("tabindex", "0");
      cellEl.setAttribute("aria-label", `マス${cell.position}: ${cell.title}`);

      const numCode = `#0${cell.position}`;

      if (collected) {
        const isSketch = Boolean(collected.isSketch || collected.mode === "sketch");
        const stampText = isSketch ? "✒️ 発見済" : "📷 採集済";
        const stampExtraClass = isSketch ? "sketch-stamp" : "";

        // 達成マス：登録写真またはスケッチ標本画を遅延読み込みで表示＋クリア済みスタンプ演出
        cellEl.innerHTML = `
          <img class="cell-captured-photo" data-lazy-cell-img="${cell.id}" alt="${cell.title}" />
          ${distBadgeHtml}
          <div class="cell-cleared-overlay">
            <span class="cell-cleared-number">${numCode}</span>
            <div class="cell-cleared-title">${cell.title}</div>
          </div>
          <div class="collected-wax-stamp ${stampExtraClass}">${stampText}</div>
        `;
      } else {
        // 未達成マス：マスのタイトル＋切り抜き風プレビュー枠（建築パーツシルエット＋crop_targetバッジ）
        const reachBadgeHtml = isReach ? '<span class="cell-reach-badge">🔥 リーチ</span>' : "";
        cellEl.innerHTML = `
          ${reachBadgeHtml}
          ${distBadgeHtml}
          <div class="cell-top-meta">
            <span class="cell-number">${numCode}</span>
            <span class="cell-era-dot">${cell.category}</span>
          </div>
          <div class="cell-crop-viewfinder">
            <div class="cell-silhouette-icon">
              ${getArchitecturalSilhouetteSVG(cell.icon_type, 26)}
            </div>
            <div class="cell-crop-badge" title="${cell.crop_target}">
              🎯 ${cell.crop_target}
            </div>
          </div>
          <div class="cell-title-bar">${cell.title}</div>
        `;
      }

      cellEl.addEventListener("click", () => {
        openCellModal(cell.id);
      });

      gridEl.appendChild(cellEl);
    });

    observeLazyImages(gridEl);

    // アニメーションフラグをクリア
    lastAnimatedCellId = null;

    // 8ラインバッジ一覧の描画
    const badgesWrap = document.getElementById("bingo-badges-container");
    badgesWrap.innerHTML = "";
    const activeIds = new Set(prog.activeLines.map((l) => l.id));

    BINGO_LINES.forEach((line) => {
      const achieved = activeIds.has(line.id);
      const badge = document.createElement("span");
      badge.className = `bingo-line-badge ${achieved ? "achieved" : ""}`;
      badge.innerHTML = `${achieved ? "★" : "○"} ${line.label}`;
      badgesWrap.appendChild(badge);
    });
  }

  // ==========================================================================
  // 9. マス詳細モーダル（段階的ヒント・Google Map ポイント表示・カメラ起動）
  // ==========================================================================
  function getCellGoogleMapExternalUrl(cell, useSpotQuery) {
    if (useSpotQuery || typeof cell.lat !== "number" || typeof cell.lng !== "number") {
      const q = cell.map_query || cell.spot_name;
      return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
    }
    return `https://www.google.com/maps/search/?api=1&query=${cell.lat},${cell.lng}`;
  }

  function getCellGoogleMapEmbedUrl(cell, mode) {
    if (mode === "spot" || typeof cell.lat !== "number" || typeof cell.lng !== "number") {
      const q = cell.map_query || cell.spot_name;
      return `https://maps.google.com/maps?q=${encodeURIComponent(q)}&hl=ja&z=17&output=embed`;
    }
    return `https://maps.google.com/maps?q=${cell.lat},${cell.lng}&ll=${cell.lat},${cell.lng}&hl=ja&z=17&output=embed`;
  }

  function updateModalMapUI(cell, hintUnlocked) {
    const coordsEl = document.getElementById("modal-cell-coords");
    if (coordsEl) {
      if (typeof cell.lat === "number" && typeof cell.lng === "number") {
        let txt = `${cell.lat.toFixed(4)}°N, ${cell.lng.toFixed(4)}°E`;
        if (userLocation) {
          const dist = calcDistanceKm(userLocation.lat, userLocation.lng, cell.lat, cell.lng);
          txt += `（現在地から約 ${formatDistanceText(dist)}）`;
        }
        coordsEl.textContent = txt;
      } else {
        coordsEl.textContent = "MAP POINT";
      }
    }

    const hintMapLink = document.getElementById("link-hint-google-map");
    if (hintMapLink) {
      hintMapLink.href = getCellGoogleMapExternalUrl(cell, hintUnlocked || inlineMapPinMode === "spot");
    }

    const spotMapLink = document.getElementById("link-spot-google-map");
    if (spotMapLink) {
      spotMapLink.href = getCellGoogleMapExternalUrl(cell, true);
      spotMapLink.innerHTML = `<span>🗺️ Google マップで「${cell.spot_name}」の詳細・経路を見る ↗</span>`;
    }

    // Web検索ボタンはヒント2開放または採集後のみ設定・表示（ネタバレ防止）
    const spotWebSearchLink = document.getElementById("link-spot-web-search");
    if (spotWebSearchLink) {
      if (hintUnlocked && cell.spot_name) {
        const searchQuery = cell.map_query || cell.spot_name;
        spotWebSearchLink.href = `https://www.google.com/search?q=${encodeURIComponent(searchQuery)}`;
        spotWebSearchLink.innerHTML = `<span>🔍 「${escapeHtml(cell.spot_name)}」をWebで検索 ↗</span>`;
        spotWebSearchLink.style.display = "flex";
      } else {
        spotWebSearchLink.href = "#";
        spotWebSearchLink.style.display = "none";
      }
    }

    const toggleLabel = document.getElementById("btn-toggle-inline-map-label");
    const mapWrap = document.getElementById("modal-inline-map-wrap");
    const frameBox = document.getElementById("modal-inline-map-frame-box");
    const captionEl = document.getElementById("inline-map-caption");
    const modeSwitchBtn = document.getElementById("btn-switch-map-pin-mode");

    if (!mapWrap || !frameBox) return;

    if (inlineMapVisible) {
      mapWrap.style.display = "block";
      if (toggleLabel) toggleLabel.textContent = "🗺️ マップ表示を閉じる ▲";
      const embedUrl = getCellGoogleMapEmbedUrl(cell, inlineMapPinMode);
      const currentIframe = frameBox.querySelector("iframe");
      if (!currentIframe || currentIframe.getAttribute("data-src") !== embedUrl) {
        frameBox.innerHTML = `<iframe src="${embedUrl}" data-src="${embedUrl}" loading="lazy" referrerpolicy="no-referrer-when-downgrade" title="${cell.title} 地図"></iframe>`;
      }
      if (captionEl) {
        captionEl.textContent =
          inlineMapPinMode === "spot"
            ? `🏛️ 対象スポット: ${cell.spot_name}`
            : `📍 ヒント地点 (${cell.lat ? cell.lat.toFixed(4) : ""}, ${cell.lng ? cell.lng.toFixed(4) : ""})`;
      }
      if (modeSwitchBtn) {
        modeSwitchBtn.innerHTML =
          inlineMapPinMode === "spot"
            ? "<span>📍 座標ピンに切替</span>"
            : "<span>🏛️ 建物名ピンに切替</span>";
      }
    } else {
      mapWrap.style.display = "none";
      if (toggleLabel) toggleLabel.textContent = "🗺️ この場でマップポイントを見る ▼";
      frameBox.innerHTML = "";
    }
  }

  function openCellModal(cellId) {
    const found = findCellAndTown(cellId);
    if (!found) return;
    const { cell, town } = found;
    const wasModalOpen = Boolean(activeModalCellId);
    activeModalCellId = cellId;

    const collected = state.collectedCells[cell.id];
    const hintUnlocked = Boolean(state.unlockedHints[cell.id]) || Boolean(collected);

    // モーダルを開いた時は、すでにヒント2開放済みならスポット名ピン、未開放なら座標ピンを初期モードにする
    inlineMapVisible = false;
    inlineMapPinMode = hintUnlocked ? "spot" : "coords";

    document.getElementById("modal-cell-code").textContent = `${town.specimen_prefix}-0${cell.position}`;
    document.getElementById("modal-cell-category").textContent = cell.category;
    document.getElementById("modal-cell-subcategory").textContent = cell.sub_category;
    document.getElementById("modal-cell-title").textContent = cell.title;
    document.getElementById("modal-crop-target").textContent = cell.crop_target;

    // 複数ビンゴ連動スポット表示
    const sharedBox = document.getElementById("modal-shared-courses-box");
    if (sharedBox) {
      const otherCourses = findMatchingCellsAndTowns(cell)
        .filter((item) => item.town.id !== town.id)
        .map((item) => item.town.title);
      if (otherCourses.length > 0) {
        sharedBox.style.display = "block";
        sharedBox.innerHTML = `
          <div class="modal-shared-courses-title">🔗 複数ビンゴ連動スポット（他 ${otherCourses.length} コースにも収録）</div>
          <div class="modal-shared-courses-list">この場所を採集すると「${otherCourses.join("」「")}」の対応マスも同時に開きます。</div>
        `;
      } else {
        sharedBox.style.display = "none";
        sharedBox.innerHTML = "";
      }
    }

    // プレビュー枠
    const frameEl = document.getElementById("modal-photo-frame");
    const isSketch = Boolean(collected && (collected.isSketch || collected.mode === "sketch"));

    if (collected) {
      const dateStr = formatDateOnly(collected.capturedAt);
      const badgeLabel = isSketch
        ? `✒️ 現地発見スタンプ済 (${dateStr})`
        : `📷 写真採集済 (${dateStr})`;
      const badgeExtraClass = isSketch ? "sketch-stamp" : "";

      frameEl.innerHTML = `
        <img data-lazy-cell-img="${cell.id}" alt="${cell.title}" />
        <div class="collected-wax-stamp ${badgeExtraClass}" style="top: 12px; right: 12px; font-size: 0.75rem; padding: 4px 10px;">
          ${badgeLabel}
        </div>
      `;
      const modalImg = frameEl.querySelector("img[data-lazy-cell-img]");
      if (modalImg) applyLazyImageToElement(modalImg);
    } else {
      frameEl.innerHTML = `
        <div style="color: var(--navy-base); opacity: 0.85; margin-bottom: 8px;">
          ${getArchitecturalSilhouetteSVG(cell.icon_type, 64)}
        </div>
        <div style="font-family: var(--font-serif); font-size: 0.85rem; font-weight: 700; color: var(--navy-base);">
          【未採集パーツ】現地で実物を探そう（写真は任意）
        </div>
        <div style="font-size: 0.74rem; color: var(--ink-muted); margin-top: 4px; text-align: center; padding: 0 12px;">
          撮影できない場所でも「写真なしで採集スタンプ」でクリアできます
        </div>
      `;
    }

    // 段階的ヒント設定
    document.getElementById("modal-hint-1").textContent = cell.hint_level_1;
    document.getElementById("modal-hint-2").textContent = cell.hint_level_2;
    document.getElementById("modal-spot-name").textContent = `${cell.spot_name}（${cell.built_year}）`;
    document.getElementById("modal-architect-note").textContent = cell.architect_note;

    const unlockBtn = document.getElementById("btn-unlock-hint-2");
    const unlockedSection = document.getElementById("modal-unlocked-section");

    if (hintUnlocked) {
      unlockBtn.style.display = "none";
      unlockedSection.style.display = "block";
    } else {
      unlockBtn.style.display = "flex";
      unlockedSection.style.display = "none";
    }

    // Google マップ連携パネルを更新
    updateModalMapUI(cell, hintUnlocked);

    // モーダル内の前後マス切り替え（連続操作）を更新
    const navIndicator = document.getElementById("modal-nav-indicator");
    const prevCellBtn = document.getElementById("btn-modal-prev-cell");
    const nextCellBtn = document.getElementById("btn-modal-next-cell");
    const cellIdx = town.cells.findIndex((c) => c.id === cell.id);
    if (navIndicator && prevCellBtn && nextCellBtn && cellIdx >= 0) {
      const total = town.cells.length;
      navIndicator.textContent = `#0${cell.position} / 0${total}`;
      const prevCell = town.cells[(cellIdx - 1 + total) % total];
      const nextCell = town.cells[(cellIdx + 1) % total];
      prevCellBtn.onclick = () => openCellModal(prevCell.id);
      nextCellBtn.onclick = () => openCellModal(nextCell.id);
    }

    // ボタンラベル調整（写真なしスタンプボタン ／ 保存済み写真ボタン ／ カメラ撮影ボタン）
    const stampOnlyBtn = document.getElementById("btn-stamp-only-clear");
    const stampOnlyLabel = document.getElementById("btn-stamp-only-label");
    const albumLabel = document.getElementById("btn-trigger-album-label");
    const cameraLabel = document.getElementById("btn-trigger-camera-label");
    const resetBtn = document.getElementById("btn-reset-cell");

    if (!collected) {
      stampOnlyBtn.style.display = "flex";
      stampOnlyLabel.textContent = "✒️ 発見！写真なしで採集スタンプを押す";
      if (albumLabel) albumLabel.textContent = "保存済み写真・アルバムから選ぶ";
      cameraLabel.textContent = "カメラで今すぐ撮影する";
      resetBtn.style.display = "none";
    } else if (isSketch) {
      stampOnlyBtn.style.display = "none";
      if (albumLabel) albumLabel.textContent = "保存済み写真・アルバムから追加";
      cameraLabel.textContent = "カメラで撮影して追加";
      resetBtn.style.display = "inline-block";
    } else {
      stampOnlyBtn.style.display = "flex";
      stampOnlyLabel.textContent = "✒️ 写真なしのスケッチ標本に切り替える";
      if (albumLabel) albumLabel.textContent = "別の保存済み写真に変更";
      cameraLabel.textContent = "カメラで撮り直す";
      resetBtn.style.display = "inline-block";
    }

    // アプリ内で過去に保存・登録した写真履歴一覧を描画（同じ街・同じ地方を優先表示＋重複スポット除外＋遅延・分割読み込み）
    const historyBox = document.getElementById("modal-photo-history-box");
    const historyList = document.getElementById("modal-photo-history-list");
    if (historyBox && historyList) {
      const savedPhotos = [];
      const seenKeys = new Set();
      Object.entries(state.collectedCells).forEach(([cid, rec]) => {
        if (isPhotoRegistered(rec)) {
          const info = findCellAndTown(cid);
          const dedupKey = info ? getCellSpotKey(info.cell) : cid;
          if (!seenKeys.has(dedupKey)) {
            seenKeys.add(dedupKey);
            let priority = 2;
            if (info) {
              if (info.town.id === town.id) priority = 0;
              else if (info.town.region_group === town.region_group) priority = 1;
            }
            const spotLabel = info ? info.cell.spot_name || info.cell.title : cid;
            savedPhotos.push({
              cellId: cid,
              capturedAt: formatDateOnly(rec.capturedAt),
              label: info ? info.cell.title : cid,
              spotLabel: spotLabel,
              priority: priority
            });
          }
        }
      });

      savedPhotos.sort((a, b) => a.priority - b.priority);

      if (savedPhotos.length > 0) {
        historyBox.style.display = "block";
        historyList.innerHTML = "";
        let historyLimit = 20;

        const renderHistoryThumbs = () => {
          historyList.innerHTML = "";
          const slice = savedPhotos.slice(0, historyLimit);
          slice.forEach((item) => {
            const thumbBtn = document.createElement("button");
            thumbBtn.type = "button";
            thumbBtn.className = "photo-history-thumb";
            thumbBtn.title = `「${item.spotLabel}」の保存済み写真をこのマスに設定`;
            thumbBtn.innerHTML = `
              <img data-lazy-cell-img="${item.cellId}" alt="${item.label}" />
              <span class="photo-history-caption">${item.spotLabel}</span>
            `;
            thumbBtn.addEventListener("click", async () => {
              const photoUrl = await resolveCellImageUrl(item.cellId);
              if (photoUrl) {
                registerCellPhoto(cell.id, photoUrl, "photo", item.capturedAt);
              }
            });
            historyList.appendChild(thumbBtn);
          });

          if (savedPhotos.length > historyLimit) {
            const moreBtn = document.createElement("button");
            moreBtn.type = "button";
            moreBtn.className = "photo-history-more-btn";
            moreBtn.textContent = `+${savedPhotos.length - historyLimit}件`;
            moreBtn.title = "さらに過去の写真を読み込む";
            moreBtn.addEventListener("click", () => {
              historyLimit += 20;
              renderHistoryThumbs();
            });
            historyList.appendChild(moreBtn);
          }

          observeLazyImages(historyList);
        };

        renderHistoryThumbs();
      } else {
        historyBox.style.display = "none";
      }
    }

    document.getElementById("cell-modal-backdrop").classList.add("open");
    if (!wasModalOpen) {
      pushBrowserHistoryEntry({ view: currentViewId, modal: cellId });
    }
  }

  function closeCellModal() {
    document.getElementById("cell-modal-backdrop").classList.remove("open");
    const frameBox = document.getElementById("modal-inline-map-frame-box");
    if (frameBox) frameBox.innerHTML = "";
    inlineMapVisible = false;
    activeModalCellId = null;
  }

  // ==========================================================================
  // 9-B. エリア全体マップモーダル（コースの全9スポットにピンを立てて表示）
  // ==========================================================================
  function escapeHtml(str) {
    if (str == null) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function openCellFromAreaMap(townId, cellId) {
    closeAreaMapModal();
    if (townId && state.selectedTownId !== townId) {
      state.selectedTownId = townId;
      saveState();
      renderAll();
    }
    openCellModal(cellId);
  }

  function fitAreaMapBounds() {
    if (areaMapInstance && areaMapBounds && areaMapBounds.isValid()) {
      areaMapInstance.fitBounds(areaMapBounds, { padding: [36, 36], maxZoom: 16 });
    }
  }

  function locateUserOnAreaMap() {
    const locateBtn = document.getElementById("btn-area-map-locate");
    if (!navigator.geolocation) {
      alert("お使いのブラウザは現在地取得に対応していません。");
      return;
    }
    if (locateBtn) {
      locateBtn.disabled = true;
      locateBtn.innerHTML = "<span>⏳ 取得中</span>";
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        userLocation = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        if (locateBtn) {
          locateBtn.disabled = false;
          locateBtn.innerHTML = "<span>📍 現在地</span>";
        }
        if (areaMapInstance && typeof window.L !== "undefined") {
          const L = window.L;
          if (areaMapUserMarker) {
            areaMapInstance.removeLayer(areaMapUserMarker);
          }
          const userIcon = L.divIcon({
            className: "bingo-map-pin-icon",
            html: '<div class="bingo-map-user-dot"></div>',
            iconSize: [16, 16],
            iconAnchor: [8, 8]
          });
          areaMapUserMarker = L.marker([userLocation.lat, userLocation.lng], {
            icon: userIcon,
            zIndexOffset: 1000
          })
            .addTo(areaMapInstance)
            .bindPopup("<strong>📍 現在地</strong>");
          areaMapInstance.setView(
            [userLocation.lat, userLocation.lng],
            Math.max(areaMapInstance.getZoom(), 14),
            { animate: true }
          );
        }
        renderBingoBoard();
        if (activeAreaMapTownId) {
          openAreaMapModal(activeAreaMapTownId);
        }
      },
      () => {
        if (locateBtn) {
          locateBtn.disabled = false;
          locateBtn.innerHTML = "<span>📍 現在地</span>";
        }
        alert("現在地を取得できませんでした。ブラウザの位置情報許可をご確認ください。");
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 }
    );
  }

  function openAreaMapModal(townId) {
    const town = getTownById(townId || state.selectedTownId);
    if (!town) return;
    const wasOpen = Boolean(activeAreaMapTownId);
    activeAreaMapTownId = town.id;

    const prog = getTownProgress(town);
    const codeEl = document.getElementById("area-map-modal-code");
    const countEl = document.getElementById("area-map-modal-count");
    const titleEl = document.getElementById("area-map-modal-title");
    const googleLink = document.getElementById("link-area-map-google");
    const mapCanvas = document.getElementById("area-map-canvas");
    const fallbackEl = document.getElementById("area-map-fallback");
    const spotListEl = document.getElementById("area-map-spot-list");
    const backdrop = document.getElementById("area-map-modal-backdrop");

    if (codeEl) codeEl.textContent = `AREA MAP // ${town.specimen_prefix}`;
    if (countEl) countEl.textContent = `全${town.cells.length}スポット（採集 ${prog.clearedCount}/${town.cells.length}）`;
    if (titleEl) titleEl.textContent = town.title;
    if (googleLink) googleLink.href = getAreaGoogleMapUrl(town);

    areaMapMarkerByCellId.clear();
    areaMapBounds = null;

    // モーダルを表示してから地図を描画（Leafletのコンテナサイズ取得のため）
    if (backdrop) {
      backdrop.classList.add("open");
    }
    if (!wasOpen) {
      pushBrowserHistoryEntry({ view: currentViewId, areaMap: town.id });
    }

    const unclearedToggleBtn = document.getElementById("btn-area-map-uncleared-only");
    if (unclearedToggleBtn) {
      unclearedToggleBtn.classList.toggle("is-active", areaMapUnclearedOnly);
      unclearedToggleBtn.innerHTML = areaMapUnclearedOnly
        ? "<span>🎯 未採集のみ ON</span>"
        : "<span>🎯 未採集のみ</span>";
    }

    const displayCells = areaMapUnclearedOnly
      ? town.cells.filter((c) => !state.collectedCells[c.id])
      : town.cells;

    const validCells = displayCells.filter(
      (c) => typeof c.lat === "number" && typeof c.lng === "number"
    );

    if (typeof window.L !== "undefined" && mapCanvas && validCells.length > 0) {
      const L = window.L;
      mapCanvas.style.display = "block";
      if (fallbackEl) fallbackEl.style.display = "none";

      if (!areaMapInstance) {
        areaMapInstance = L.map(mapCanvas, {
          zoomControl: true,
          attributionControl: true
        });
        L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
          maxZoom: 19,
          attribution: "&copy; OpenStreetMap contributors"
        }).addTo(areaMapInstance);
        areaMapMarkersLayer = L.layerGroup().addTo(areaMapInstance);
      } else {
        areaMapMarkersLayer.clearLayers();
      }

      if (areaMapUserMarker) {
        areaMapInstance.removeLayer(areaMapUserMarker);
        areaMapUserMarker = null;
      }

      const latLngs = [];

      validCells.forEach((cell) => {
        const collected = Boolean(state.collectedCells[cell.id]);
        const isReach = !collected && prog.reachCellIds && prog.reachCellIds.has(cell.id);
        const hintUnlocked = Boolean(state.unlockedHints[cell.id]) || collected;
        const statusClass = collected ? "is-cleared" : isReach ? "is-reach" : "is-uncleared";
        const statusText = collected ? "✓ 採集済" : isReach ? "🔥 リーチ" : "未採集";
        const pinLabel = collected ? "✓" : String(cell.position);

        const icon = L.divIcon({
          className: "bingo-map-pin-icon",
          html: `<div class="bingo-map-pin ${statusClass}"><span class="bingo-map-pin-num">${pinLabel}</span></div>`,
          iconSize: [30, 30],
          iconAnchor: [15, 30],
          popupAnchor: [0, -28]
        });

        const gmapUrl = getCellGoogleMapExternalUrl(cell, hintUnlocked);
        const distPopupHtml =
          userLocation && typeof cell.lat === "number" && typeof cell.lng === "number"
            ? `<span class="area-map-dist-pill">📍 ${formatDistanceText(
                calcDistanceKm(userLocation.lat, userLocation.lng, cell.lat, cell.lng)
              )}</span>`
            : "";
        const subText = hintUnlocked
          ? `📍 ${escapeHtml(cell.spot_name)}`
          : `🧭 ${escapeHtml(cell.hint_level_1)}`;

        const popupHtml = `
          <div class="area-map-popup">
            <div class="area-map-popup-meta">
              <span class="area-map-popup-num">#0${cell.position}</span>
              <span class="area-map-popup-status ${statusClass}">${statusText}</span>
              ${distPopupHtml}
            </div>
            <div class="area-map-popup-title">${escapeHtml(cell.title)}</div>
            <div class="area-map-popup-sub">${subText}</div>
            <div class="area-map-popup-actions">
              <button type="button" class="btn-area-popup-open" data-area-popup-cell="${cell.id}" data-area-popup-town="${town.id}">🔍 マスを開く</button>
              <a href="${gmapUrl}" target="_blank" rel="noopener noreferrer" class="btn-area-popup-gmap">🗺️ Googleマップ ↗</a>
            </div>
          </div>
        `;

        const marker = L.marker([cell.lat, cell.lng], {
          icon: icon,
          zIndexOffset: collected ? 100 : isReach ? 300 : 200
        }).bindPopup(popupHtml, { maxWidth: 250 });

        marker.addTo(areaMapMarkersLayer);
        areaMapMarkerByCellId.set(cell.id, marker);
        latLngs.push([cell.lat, cell.lng]);
      });

      if (userLocation) {
        const userIcon = L.divIcon({
          className: "bingo-map-pin-icon",
          html: '<div class="bingo-map-user-dot"></div>',
          iconSize: [16, 16],
          iconAnchor: [8, 8]
        });
        areaMapUserMarker = L.marker([userLocation.lat, userLocation.lng], {
          icon: userIcon,
          zIndexOffset: 1000
        })
          .addTo(areaMapInstance)
          .bindPopup("<strong>📍 現在地</strong>");
      }

      areaMapBounds = L.latLngBounds(latLngs);
      requestAnimationFrame(() => {
        if (!areaMapInstance) return;
        areaMapInstance.invalidateSize();
        fitAreaMapBounds();
        setTimeout(() => {
          if (areaMapInstance && activeAreaMapTownId === town.id) {
            areaMapInstance.invalidateSize();
            fitAreaMapBounds();
          }
        }, 220);
      });
    } else {
      if (mapCanvas) mapCanvas.style.display = "none";
      if (fallbackEl) {
        fallbackEl.style.display = "block";
        fallbackEl.innerHTML =
          "オフラインまたは地図ライブラリの読み込み待ちのため、インタラクティブ地図を表示できませんでした。<br />下のスポット一覧から各スポットのヒントやGoogleマップを開けます。";
      }
    }

    // 全スポット一覧を描画（未採集のみフィルタ＆現在地距離表示に対応）
    if (spotListEl) {
      spotListEl.innerHTML = "";
      if (displayCells.length === 0) {
        spotListEl.innerHTML =
          '<div style="padding: 12px; text-align: center; font-size: 0.78rem; color: var(--ink-muted);">未採集のスポットはありません（全マス達成済！）</div>';
      }
      displayCells.forEach((cell) => {
        const collected = Boolean(state.collectedCells[cell.id]);
        const isReach = !collected && prog.reachCellIds && prog.reachCellIds.has(cell.id);
        const hintUnlocked = Boolean(state.unlockedHints[cell.id]) || collected;
        const statusClass = collected ? "is-cleared" : isReach ? "is-reach" : "";
        const badgeText = collected ? "✓" : String(cell.position);
        const subLine = hintUnlocked
          ? `📍 ${cell.spot_name}`
          : `🧭 ヒント未開放（タップでピン位置を確認）`;
        const distBadge =
          userLocation && typeof cell.lat === "number" && typeof cell.lng === "number"
            ? `<span class="area-map-dist-pill">📍 ${formatDistanceText(
                calcDistanceKm(userLocation.lat, userLocation.lng, cell.lat, cell.lng)
              )}</span>`
            : "";

        const row = document.createElement("div");
        row.className = `area-map-spot-item ${statusClass}`;
        row.innerHTML = `
          <span class="area-map-spot-badge">${badgeText}</span>
          <div class="area-map-spot-info">
            <div class="area-map-spot-title">#0${cell.position} ${escapeHtml(cell.title)}${distBadge}</div>
            <div class="area-map-spot-meta">${escapeHtml(subLine)}</div>
          </div>
          <button type="button" class="btn-area-spot-detail" data-spot-detail="${cell.id}">詳細</button>
        `;

        row.addEventListener("click", (e) => {
          if (e.target.closest("[data-spot-detail]")) return;
          const marker = areaMapMarkerByCellId.get(cell.id);
          if (marker && areaMapInstance) {
            areaMapInstance.setView(marker.getLatLng(), Math.max(areaMapInstance.getZoom(), 15), {
              animate: true
            });
            marker.openPopup();
            const modalBody = document.querySelector("#area-map-modal-backdrop .area-map-body");
            if (modalBody) modalBody.scrollTo({ top: 0, behavior: "smooth" });
          } else {
            openCellFromAreaMap(town.id, cell.id);
          }
        });

        row.querySelector("[data-spot-detail]").addEventListener("click", (e) => {
          e.stopPropagation();
          openCellFromAreaMap(town.id, cell.id);
        });

        spotListEl.appendChild(row);
      });
    }
  }

  function closeAreaMapModal() {
    const backdrop = document.getElementById("area-map-modal-backdrop");
    if (backdrop) backdrop.classList.remove("open");
    activeAreaMapTownId = null;
  }

  // ==========================================================================
  // 9-C. 全国マップモーダル（全コースの代表地点ピンを日本地図に表示）
  // ==========================================================================
  function getTownCenterCoords(town) {
    if (!town || !Array.isArray(town.cells)) return null;
    const pts = town.cells.filter((c) => typeof c.lat === "number" && typeof c.lng === "number");
    if (pts.length === 0) return null;
    const sumLat = pts.reduce((acc, c) => acc + c.lat, 0);
    const sumLng = pts.reduce((acc, c) => acc + c.lng, 0);
    return { lat: sumLat / pts.length, lng: sumLng / pts.length };
  }

  function fitNationalMapBounds() {
    if (nationalMapInstance && nationalMapBounds && nationalMapBounds.isValid()) {
      nationalMapInstance.fitBounds(nationalMapBounds, { padding: [24, 24], maxZoom: 12 });
    }
  }

  function renderNationalMapMarkers() {
    const countEl = document.getElementById("national-map-modal-count");
    const chips = document.querySelectorAll("#national-map-filter-chips [data-nmap-filter]");
    chips.forEach((btn) => {
      btn.classList.toggle("is-active", btn.getAttribute("data-nmap-filter") === nationalMapFilter);
    });

    const filtered = INITIAL_TOWNS.filter((town) => {
      if (nationalMapFilter === "walk") return (town.tour_type || "walk") === "walk";
      if (nationalMapFilter === "wide") return (town.tour_type || "walk") === "wide";
      if (nationalMapFilter === "untouched") return getTownProgress(town).clearedCount === 0;
      return true;
    });

    if (countEl) {
      countEl.textContent = `${filtered.length} / ${INITIAL_TOWNS.length}コース`;
    }

    if (!nationalMapInstance || !nationalMapMarkersLayer || typeof window.L === "undefined") return;
    const L = window.L;
    nationalMapMarkersLayer.clearLayers();
    const latLngs = [];

    filtered.forEach((town) => {
      const center = getTownCenterCoords(town);
      if (!center) return;
      const prog = getTownProgress(town);
      const isWalk = (town.tour_type || "walk") === "walk";
      const pinClass = prog.isComplete ? "is-cleared" : isWalk ? "is-walk" : "is-wide";
      const pinText = prog.isComplete ? "✓" : String(prog.clearedCount);

      const icon = L.divIcon({
        className: "bingo-map-pin-icon",
        html: `<div class="national-map-pin ${pinClass}"><span class="national-map-pin-inner">${pinText}</span></div>`,
        iconSize: [24, 24],
        iconAnchor: [12, 24],
        popupAnchor: [0, -22]
      });

      const typeLabel = isWalk ? "🚶 散策" : "🚃 広域";
      const popupHtml = `
        <div class="area-map-popup">
          <div class="area-map-popup-meta">
            <span class="area-map-popup-num">${escapeHtml(town.region_group || "")}・${escapeHtml(town.prefecture_group || "")}</span>
            <span class="area-map-popup-status ${prog.isComplete ? "is-cleared" : "is-uncleared"}">${typeLabel} (${prog.clearedCount}/${prog.totalCells})</span>
          </div>
          <div class="area-map-popup-title">${escapeHtml(town.title)}</div>
          <div class="area-map-popup-actions">
            <button type="button" class="btn-area-popup-open" data-nmap-open-town="${town.id}">🎯 このコースを開く</button>
          </div>
        </div>
      `;

      L.marker([center.lat, center.lng], {
        icon: icon,
        zIndexOffset: prog.isComplete ? 100 : isWalk ? 200 : 250
      })
        .bindPopup(popupHtml, { maxWidth: 240 })
        .addTo(nationalMapMarkersLayer);

      latLngs.push([center.lat, center.lng]);
    });

    if (latLngs.length > 0) {
      nationalMapBounds = L.latLngBounds(latLngs);
    }
  }

  function openNationalMapModal() {
    const backdrop = document.getElementById("national-map-modal-backdrop");
    const mapCanvas = document.getElementById("national-map-canvas");
    const fallbackEl = document.getElementById("national-map-fallback");
    const wasOpen = nationalMapOpen;
    nationalMapOpen = true;

    if (backdrop) backdrop.classList.add("open");
    if (!wasOpen) {
      pushBrowserHistoryEntry({ view: currentViewId, nationalMap: true });
    }

    if (typeof window.L !== "undefined" && mapCanvas) {
      const L = window.L;
      mapCanvas.style.display = "block";
      if (fallbackEl) fallbackEl.style.display = "none";

      if (!nationalMapInstance) {
        nationalMapInstance = L.map(mapCanvas, {
          zoomControl: true,
          attributionControl: true
        });
        L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
          maxZoom: 18,
          attribution: "&copy; OpenStreetMap contributors"
        }).addTo(nationalMapInstance);
        nationalMapMarkersLayer = L.layerGroup().addTo(nationalMapInstance);
      }

      renderNationalMapMarkers();

      if (userLocation) {
        if (nationalMapUserMarker) nationalMapInstance.removeLayer(nationalMapUserMarker);
        const userIcon = L.divIcon({
          className: "bingo-map-pin-icon",
          html: '<div class="bingo-map-user-dot"></div>',
          iconSize: [16, 16],
          iconAnchor: [8, 8]
        });
        nationalMapUserMarker = L.marker([userLocation.lat, userLocation.lng], {
          icon: userIcon,
          zIndexOffset: 1000
        })
          .addTo(nationalMapInstance)
          .bindPopup("<strong>📍 現在地</strong>");
      }

      requestAnimationFrame(() => {
        if (!nationalMapInstance) return;
        nationalMapInstance.invalidateSize();
        fitNationalMapBounds();
        setTimeout(() => {
          if (nationalMapInstance && nationalMapOpen) {
            nationalMapInstance.invalidateSize();
            fitNationalMapBounds();
          }
        }, 220);
      });
    } else {
      if (mapCanvas) mapCanvas.style.display = "none";
      if (fallbackEl) {
        fallbackEl.style.display = "block";
        fallbackEl.innerHTML =
          "オフラインまたは地図ライブラリの読み込み待ちのため、全国マップを表示できませんでした。";
      }
    }
  }

  function closeNationalMapModal() {
    const backdrop = document.getElementById("national-map-modal-backdrop");
    if (backdrop) backdrop.classList.remove("open");
    nationalMapOpen = false;
  }

  function locateUserOnNationalMap() {
    const btn = document.getElementById("btn-national-map-locate");
    if (!navigator.geolocation) {
      alert("お使いのブラウザは現在地取得に対応していません。");
      return;
    }
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = "<span>⏳ 取得中</span>";
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        userLocation = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = "<span>📍 現在地</span>";
        }
        if (nationalMapInstance && typeof window.L !== "undefined") {
          const L = window.L;
          if (nationalMapUserMarker) nationalMapInstance.removeLayer(nationalMapUserMarker);
          const userIcon = L.divIcon({
            className: "bingo-map-pin-icon",
            html: '<div class="bingo-map-user-dot"></div>',
            iconSize: [16, 16],
            iconAnchor: [8, 8]
          });
          nationalMapUserMarker = L.marker([userLocation.lat, userLocation.lng], {
            icon: userIcon,
            zIndexOffset: 1000
          })
            .addTo(nationalMapInstance)
            .bindPopup("<strong>📍 現在地</strong>");
          nationalMapInstance.setView([userLocation.lat, userLocation.lng], 10, { animate: true });
        }
        renderBingoBoard();
      },
      () => {
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = "<span>📍 現在地</span>";
        }
        alert("現在地を取得できませんでした。ブラウザの位置情報許可をご確認ください。");
      },
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 }
    );
  }

  // ==========================================================================
  // 9-D. 写真トリミング＆90度回転モーダル
  // ==========================================================================
  function renderCropCanvas() {
    if (!cropModalState) return;
    const canvas = document.getElementById("crop-preview-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const size = canvas.width;
    const { img, rotation, zoom, offsetX, offsetY } = cropModalState;

    ctx.clearRect(0, 0, size, size);
    ctx.fillStyle = "#111927";
    ctx.fillRect(0, 0, size, size);

    const isSwapped = rotation % 180 !== 0;
    const effW = isSwapped ? img.height : img.width;
    const effH = isSwapped ? img.width : img.height;
    const baseScale = Math.max(size / effW, size / effH);
    const drawScale = baseScale * zoom;

    const maxOffsetX = Math.max(0, (effW * drawScale - size) / 2);
    const maxOffsetY = Math.max(0, (effH * drawScale - size) / 2);
    cropModalState.offsetX = Math.max(-maxOffsetX, Math.min(maxOffsetX, offsetX));
    cropModalState.offsetY = Math.max(-maxOffsetY, Math.min(maxOffsetY, offsetY));

    ctx.save();
    ctx.translate(size / 2 + cropModalState.offsetX, size / 2 + cropModalState.offsetY);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.scale(drawScale, drawScale);
    ctx.drawImage(img, -img.width / 2, -img.height / 2);
    ctx.restore();

    const zoomValEl = document.getElementById("crop-zoom-val");
    if (zoomValEl) zoomValEl.textContent = `${zoom.toFixed(1)}x`;
  }

  function openCropModal(cellId, file) {
    extractPhotoMetadataFromFile(file, (meta) => {
      const reader = new FileReader();
      reader.onload = function (e) {
        const img = new Image();
        img.onload = function () {
          cropModalState = {
            cellId: cellId,
            img: img,
            capturedDate: meta.date,
            rotation: 0,
            zoom: 1,
            offsetX: 0,
            offsetY: 0,
            dragging: false,
            lastX: 0,
            lastY: 0
          };
          const dateBadge = document.getElementById("crop-modal-date-badge");
          if (dateBadge) dateBadge.textContent = `撮影日: ${meta.date}`;
          const slider = document.getElementById("crop-zoom-slider");
          if (slider) slider.value = "1";

          const backdrop = document.getElementById("crop-modal-backdrop");
          if (backdrop) backdrop.classList.add("open");
          pushBrowserHistoryEntry({ view: currentViewId, crop: true });
          renderCropCanvas();
        };
        img.src = e.target.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function closeCropModal() {
    const backdrop = document.getElementById("crop-modal-backdrop");
    if (backdrop) backdrop.classList.remove("open");
    cropModalState = null;
  }

  function confirmCropModal() {
    if (!cropModalState) return;
    const { cellId, img, capturedDate, rotation, zoom, offsetX, offsetY } = cropModalState;
    const previewCanvas = document.getElementById("crop-preview-canvas");
    const previewSize = previewCanvas ? previewCanvas.width : 320;
    const targetSize = 800;
    const ratio = targetSize / previewSize;

    const outCanvas = document.createElement("canvas");
    outCanvas.width = targetSize;
    outCanvas.height = targetSize;
    const ctx = outCanvas.getContext("2d");

    ctx.fillStyle = "#111927";
    ctx.fillRect(0, 0, targetSize, targetSize);

    const isSwapped = rotation % 180 !== 0;
    const effW = isSwapped ? img.height : img.width;
    const effH = isSwapped ? img.width : img.height;
    const baseScale = Math.max(targetSize / effW, targetSize / effH);
    const drawScale = baseScale * zoom;

    ctx.save();
    ctx.translate(targetSize / 2 + offsetX * ratio, targetSize / 2 + offsetY * ratio);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.scale(drawScale, drawScale);
    ctx.drawImage(img, -img.width / 2, -img.height / 2);
    ctx.restore();

    const compressedDataUrl = encodeCanvasHighQuality(outCanvas, 0.86);
    closeCropModal();
    registerCellPhoto(cellId, compressedDataUrl, "photo", capturedDate);
  }

  // ==========================================================================
  // 9-E. 複数写真 EXIF GPS 自動マッチング＆一括登録モーダル
  // ==========================================================================
  function findNearestSpotForGps(gps, preferredTownId) {
    if (!gps || typeof gps.lat !== "number" || typeof gps.lng !== "number") return null;
    let best = null;
    let bestInPreferred = null;

    INITIAL_TOWNS.forEach((town) => {
      town.cells.forEach((cell) => {
        if (typeof cell.lat !== "number" || typeof cell.lng !== "number") return;
        const dist = calcDistanceKm(gps.lat, gps.lng, cell.lat, cell.lng);
        if (!best || dist < best.dist) {
          best = { town, cell, dist };
        }
        if (town.id === preferredTownId && (!bestInPreferred || dist < bestInPreferred.dist)) {
          bestInPreferred = { town, cell, dist };
        }
      });
    });

    // 現在表示中のコースに500m以内の候補があれば優先
    if (bestInPreferred && bestInPreferred.dist <= 0.5) {
      return bestInPreferred;
    }
    return best;
  }

  function resetBatchGpsRegisterButton() {
    const regBtn = document.getElementById("btn-batch-gps-register");
    if (regBtn) {
      regBtn.disabled = false;
      regBtn.innerHTML = "<span>✓ 選択した写真をまとめて採集登録</span>";
    }
  }

  function isSupportedImageFile(file) {
    if (!file) return false;
    if (file.type && file.type.startsWith("image/")) return true;
    const name = (file.name || "").toLowerCase();
    return /\.(jpe?g|png|webp|gif|bmp|avif|heic|heif)$/i.test(name);
  }

  function openBatchGpsModal() {
    batchGpsSessionId++;
    batchGpsRegistering = false;
    const town = getTownById(state.selectedTownId);
    const badge = document.getElementById("batch-gps-course-badge");
    if (badge && town) {
      badge.textContent = `優先: ${town.prefecture_group || town.specimen_prefix}（全国照合対応）`;
    }
    batchGpsItems.forEach((item) => {
      if (item.thumbUrl) {
        try {
          URL.revokeObjectURL(item.thumbUrl);
        } catch (e) {}
      }
    });
    batchGpsItems = [];
    const listEl = document.getElementById("batch-gps-list");
    const statusEl = document.getElementById("batch-gps-status");
    const footerEl = document.getElementById("batch-gps-footer");
    if (listEl) listEl.innerHTML = "";
    if (statusEl) statusEl.style.display = "none";
    if (footerEl) footerEl.style.display = "none";
    resetBatchGpsRegisterButton();

    const backdrop = document.getElementById("batch-gps-modal-backdrop");
    if (backdrop) backdrop.classList.add("open");
    if (!batchGpsOpen) {
      pushBrowserHistoryEntry({ view: currentViewId, batchGps: true });
    }
    batchGpsOpen = true;
  }

  function closeBatchGpsModal() {
    batchGpsSessionId++;
    batchGpsRegistering = false;
    const backdrop = document.getElementById("batch-gps-modal-backdrop");
    if (backdrop) backdrop.classList.remove("open");
    batchGpsItems.forEach((item) => {
      if (item.thumbUrl) {
        try {
          URL.revokeObjectURL(item.thumbUrl);
        } catch (e) {}
      }
    });
    batchGpsItems = [];
    batchGpsOpen = false;
    resetBatchGpsRegisterButton();
  }

  function renderBatchGpsList() {
    const listEl = document.getElementById("batch-gps-list");
    const statusEl = document.getElementById("batch-gps-status");
    const footerEl = document.getElementById("batch-gps-footer");
    if (!listEl) return;
    listEl.innerHTML = "";

    const currentTown = getTownById(state.selectedTownId);
    const matchedCount = batchGpsItems.filter((it) => it.selected && it.targetCellId).length;

    if (statusEl) {
      statusEl.style.display = "block";
      statusEl.textContent = `${batchGpsItems.length}枚の写真を解析完了（自動照合・選択中: ${matchedCount}件）`;
    }
    if (footerEl) {
      footerEl.style.display = batchGpsItems.length > 0 ? "block" : "none";
    }

    batchGpsItems.forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = `batch-gps-item ${item.autoMatched ? "is-matched" : ""}`;

      const optionsHtml = [];
      optionsHtml.push('<option value="">-- 登録先マスを選択しない --</option>');

      if (item.bestMatch && (!currentTown || item.bestMatch.town.id !== currentTown.id)) {
        const bm = item.bestMatch;
        const selectedAttr = item.targetCellId === bm.cell.id ? "selected" : "";
        optionsHtml.push(
          `<option value="${bm.cell.id}" ${selectedAttr}>📍 最寄り(${formatDistanceText(bm.dist)}): [${escapeHtml(
            bm.town.prefecture_group || bm.town.specimen_prefix
          )}] #0${bm.cell.position} ${escapeHtml(bm.cell.spot_name)}</option>`
        );
      }

      if (currentTown) {
        optionsHtml.push(`<optgroup label="現在のコース: ${escapeHtml(currentTown.title)}">`);
        currentTown.cells.forEach((c) => {
          const selectedAttr = item.targetCellId === c.id ? "selected" : "";
          const distNote =
            item.gps && typeof c.lat === "number" && typeof c.lng === "number"
              ? ` (${formatDistanceText(calcDistanceKm(item.gps.lat, item.gps.lng, c.lat, c.lng))})`
              : "";
          optionsHtml.push(
            `<option value="${c.id}" ${selectedAttr}>#0${c.position} ${escapeHtml(c.spot_name)}${distNote}</option>`
          );
        });
        optionsHtml.push("</optgroup>");
      }

      const gpsText = item.gps
        ? item.bestMatch
          ? `📍 GPS検出（最寄りまで ${formatDistanceText(item.bestMatch.dist)}） / ${item.capturedDate}`
          : `📍 GPS検出 / ${item.capturedDate}`
        : `⚠️ GPS情報なし（手動でマスを選択可） / ${item.capturedDate}`;

      row.innerHTML = `
        <input type="checkbox" class="batch-gps-check" data-batch-check="${idx}" ${item.selected ? "checked" : ""} />
        <img class="batch-gps-thumb" src="${item.thumbUrl}" alt="${escapeHtml(item.file.name)}" />
        <div class="batch-gps-info">
          <div class="batch-gps-filename">${escapeHtml(item.file.name)}</div>
          <div class="batch-gps-meta">${escapeHtml(gpsText)}</div>
          <select class="batch-gps-select" data-batch-select="${idx}">
            ${optionsHtml.join("")}
          </select>
        </div>
      `;

      row.querySelector(`[data-batch-check="${idx}"]`).addEventListener("change", (e) => {
        item.selected = e.target.checked;
        const c = batchGpsItems.filter((it) => it.selected && it.targetCellId).length;
        if (statusEl) {
          statusEl.textContent = `${batchGpsItems.length}枚の写真を解析完了（自動照合・選択中: ${c}件）`;
        }
      });

      row.querySelector(`[data-batch-select="${idx}"]`).addEventListener("change", (e) => {
        item.targetCellId = e.target.value;
        item.selected = Boolean(item.targetCellId);
        const cb = row.querySelector(`[data-batch-check="${idx}"]`);
        if (cb) cb.checked = item.selected;
        const c = batchGpsItems.filter((it) => it.selected && it.targetCellId).length;
        if (statusEl) {
          statusEl.textContent = `${batchGpsItems.length}枚の写真を解析完了（自動照合・選択中: ${c}件）`;
        }
      });

      listEl.appendChild(row);
    });
  }

  function handleBatchGpsFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => isSupportedImageFile(f));
    const statusEl = document.getElementById("batch-gps-status");
    const listEl = document.getElementById("batch-gps-list");
    const footerEl = document.getElementById("batch-gps-footer");

    if (files.length === 0) {
      if (statusEl) {
        statusEl.style.display = "block";
        statusEl.textContent = "対応する画像ファイルが見つかりませんでした（JPEG / PNG / WebP 等を選択してください）。";
      }
      return;
    }

    const sessionId = ++batchGpsSessionId;
    batchGpsRegistering = false;
    resetBatchGpsRegisterButton();

    if (listEl) listEl.innerHTML = "";
    if (footerEl) footerEl.style.display = "none";
    if (statusEl) {
      statusEl.style.display = "block";
      statusEl.textContent = `写真を解析中... (0 / ${files.length}枚)`;
    }

    batchGpsItems.forEach((it) => {
      if (it.thumbUrl) {
        try {
          URL.revokeObjectURL(it.thumbUrl);
        } catch (e) {}
      }
    });
    batchGpsItems = new Array(files.length);

    let nextIndex = 0;
    let completed = 0;
    const concurrency = Math.min(4, files.length);

    const runWorker = () => {
      if (sessionId !== batchGpsSessionId) return;
      if (nextIndex >= files.length) return;

      const currentIdx = nextIndex++;
      const file = files[currentIdx];

      extractPhotoMetadataFromFile(file, (meta) => {
        if (sessionId !== batchGpsSessionId) return;
        try {
          const bestMatch = meta && meta.gps ? findNearestSpotForGps(meta.gps, state.selectedTownId) : null;
          const isClose = Boolean(bestMatch && bestMatch.dist <= 0.5); // 500m以内は自動選択
          const isCandidate = Boolean(bestMatch && bestMatch.dist <= 3.0); // 3km以内は候補セット
          let thumbUrl = "";
          try {
            thumbUrl = URL.createObjectURL(file);
          } catch (e) {
            thumbUrl = "";
          }
          batchGpsItems[currentIdx] = {
            file: file,
            thumbUrl: thumbUrl,
            capturedDate: (meta && meta.date) || formatDateObj(new Date()),
            gps: (meta && meta.gps) || null,
            bestMatch: bestMatch,
            targetCellId: isCandidate ? bestMatch.cell.id : "",
            selected: isClose,
            autoMatched: isClose
          };
        } catch (err) {
          console.warn("写真のGPS解析処理でエラー:", err);
          batchGpsItems[currentIdx] = {
            file: file,
            thumbUrl: "",
            capturedDate: formatDateObj(new Date()),
            gps: null,
            bestMatch: null,
            targetCellId: "",
            selected: false,
            autoMatched: false
          };
        } finally {
          completed++;
          if (sessionId !== batchGpsSessionId) return;
          if (statusEl) {
            statusEl.textContent = `写真を解析中... (${completed} / ${files.length}枚)`;
          }
          if (completed === files.length) {
            batchGpsItems = batchGpsItems.filter(Boolean);
            renderBatchGpsList();
          } else {
            runWorker();
          }
        }
      });
    };

    for (let i = 0; i < concurrency; i++) {
      runWorker();
    }
  }

  function confirmBatchGpsRegistration() {
    if (batchGpsRegistering) return;
    const targets = batchGpsItems.filter((it) => it.selected && it.targetCellId);
    if (targets.length === 0) {
      alert("登録する写真と対応マスを選択してください。");
      return;
    }

    const sessionId = batchGpsSessionId;
    batchGpsRegistering = true;
    const regBtn = document.getElementById("btn-batch-gps-register");
    const updateProgressLabel = (doneCount) => {
      if (regBtn) {
        regBtn.disabled = true;
        regBtn.innerHTML = `<span>⏳ 登録中... (${doneCount} / ${targets.length}件)</span>`;
      }
    };
    updateProgressLabel(0);

    let index = 0;
    let successCount = 0;
    const failedItems = [];

    const finishAll = () => {
      batchGpsRegistering = false;
      resetBatchGpsRegisterButton();
      if (sessionId !== batchGpsSessionId) return;
      closeBatchGpsModal();
      if (failedItems.length === 0) {
        alert(`${successCount}件の写真を採集登録しました！`);
      } else {
        const failedPreview = failedItems
          .slice(0, 3)
          .map((f) => `・${f.name}: ${f.reason}`)
          .join("\n");
        const moreText = failedItems.length > 3 ? `\n（ほか ${failedItems.length - 3}件）` : "";
        alert(
          `${successCount}件の写真を採集登録しました。\n\n以下の${failedItems.length}件は取り込めませんでした：\n${failedPreview}${moreText}`
        );
      }
    };

    const processNext = () => {
      if (sessionId !== batchGpsSessionId) {
        batchGpsRegistering = false;
        resetBatchGpsRegisterButton();
        return;
      }
      if (index >= targets.length) {
        finishAll();
        return;
      }
      const currentNum = index + 1;
      const item = targets[index++];
      updateProgressLabel(currentNum);

      processUploadedImageFile(
        item.file,
        (dataUrl, capturedDate, errorReason) => {
          if (sessionId !== batchGpsSessionId) {
            batchGpsRegistering = false;
            resetBatchGpsRegisterButton();
            return;
          }
          if (dataUrl) {
            try {
              registerCellPhoto(item.targetCellId, dataUrl, "photo", item.capturedDate || capturedDate);
              successCount++;
            } catch (err) {
              console.warn("一括採集登録でエラー:", err);
              failedItems.push({
                name: (item.file && item.file.name) || "不明なファイル",
                reason: "保存処理に失敗しました"
              });
            }
          } else {
            failedItems.push({
              name: (item.file && item.file.name) || "不明なファイル",
              reason: errorReason || "画像を読み込めませんでした"
            });
          }
          setTimeout(processNext, 0);
        },
        item.capturedDate
      );
    };
    processNext();
  }

  // ==========================================================================
  // 10. コレクション図鑑画面（街タイル図鑑 ＆ ディテールパーツ図鑑）
  // ==========================================================================
  function renderCompendium() {
    renderTownSpecimenPlates();
    renderDetailPartsCatalog();
  }

  // 10-A. 街タイル図鑑（1マス以上開いている収集済みの街標本カードのみ表示＋分割読み込み）
  function renderTownSpecimenPlates() {
    renderTourTypeFilterBar("tiles-tourtype-filters");
    renderRegionFilterBar("tiles-region-filters", "tiles-subregion-filters");
    const container = document.getElementById("specimen-plates-container");
    container.innerHTML = "";

    const filteredTowns = getFilteredTowns().filter(
      (town) => getTownProgress(town).clearedCount >= 1
    );

    if (filteredTowns.length === 0) {
      container.innerHTML = `
        <div class="empty-catalog-state">
          <div style="font-size: 2rem; margin-bottom: 8px;">📖</div>
          <h3 style="font-family: var(--font-serif); color: var(--navy-base); margin-bottom: 6px;">
            開いているビンゴがまだありません
          </h3>
          <p style="font-size: 0.8rem; line-height: 1.6; margin-bottom: 14px;">
            「探索エリア」から街を選び、1マス以上ビンゴを開くと（写真登録またはスタンプ）、ここにコレクション標本カードが並びます。
          </p>
          <button type="button" class="btn-primary-expedition" id="btn-empty-plates-goto-home" style="max-width: 240px; margin: 0 auto;">
            <span>🗺️ 探索エリアを選ぶ</span>
          </button>
        </div>
      `;
      const gotoHomeBtn = document.getElementById("btn-empty-plates-goto-home");
      if (gotoHomeBtn) {
        gotoHomeBtn.addEventListener("click", () => switchMainView("view-home", { scrollToAreaList: true }));
      }
      return;
    }

    const visibleTowns = filteredTowns.slice(0, platesVisibleLimit);

    visibleTowns.forEach((town) => {
      const prog = getTownProgress(town);
      const plate = document.createElement("article");
      plate.className = `specimen-plate-card ${prog.isComplete ? "is-complete" : ""}`;

      const mosaicCellsHtml = town.cells
        .map((cell) => {
          const item = state.collectedCells[cell.id];
          if (item) {
            return `<div class="plate-mosaic-cell" data-open-cell="${cell.id}" style="cursor:pointer;" title="${cell.title}">
              <img data-lazy-cell-img="${cell.id}" alt="${cell.title}" />
            </div>`;
          }
          return `<div class="plate-mosaic-cell" data-open-cell="${cell.id}" style="cursor:pointer;" title="未採集: ${cell.title}">
            <span class="plate-mosaic-empty">#0${cell.position}</span>
          </div>`;
        })
        .join("");

      plate.innerHTML = `
        <div class="plate-header">
          <div>
            <div class="plate-code">ARCHIVE PLATE // ${town.specimen_prefix}</div>
            <h3 class="plate-title">${town.title}</h3>
          </div>
          <span class="town-status-stamp ${prog.isComplete ? "status-complete" : "status-active"}">
            ${prog.isComplete ? "★ COMPLETE 標本完成" : `収集率 ${prog.clearedCount} / 9`}
          </span>
        </div>

        <div class="plate-mosaic-grid">
          ${mosaicCellsHtml}
        </div>

        <div class="plate-footer">
          <span>達成ビンゴライン: <strong style="color: var(--brass-light);">${prog.bingoCount} 本</strong></span>
          <span>エリア: ${town.region}</span>
          <div class="plate-actions">
            <button type="button" class="btn-plate-action" data-goto-town="${town.id}">
              <span>🧭 ビンゴ盤面を開く</span>
            </button>
            <button type="button" class="btn-plate-action primary" data-download-plate="${town.id}">
              <span>🖼️ 記念標本シートを保存</span>
            </button>
          </div>
        </div>
      `;

      plate.querySelectorAll("[data-open-cell]").forEach((el) => {
        el.addEventListener("click", () => {
          openCellModal(el.getAttribute("data-open-cell"));
        });
      });

      plate.querySelector("[data-goto-town]").addEventListener("click", () => {
        state.selectedTownId = town.id;
        saveState();
        renderAll();
        switchMainView("view-bingo");
      });

      plate.querySelector("[data-download-plate]").addEventListener("click", () => {
        exportCommemorativeSheet(town);
      });

      container.appendChild(plate);
    });

    observeLazyImages(container);

    appendLoadMoreSentinel(container, filteredTowns.length, visibleTowns.length, PAGE_SIZE_PLATES, () => {
      platesVisibleLimit += PAGE_SIZE_PLATES;
      renderTownSpecimenPlates();
    });
  }

  // 街タイル1枚の記念標本シート画像をCanvasで合成してダウンロード
  function exportCommemorativeSheet(town) {
    const canvas = document.createElement("canvas");
    const W = 900;
    const H = 1120;
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");

    // 背景（ダークネイビー×ゴールドフレーム）
    ctx.fillStyle = "#111927";
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = "#B5893E";
    ctx.lineWidth = 4;
    ctx.strokeRect(24, 24, W - 48, H - 48);

    ctx.strokeStyle = "rgba(217, 182, 108, 0.4)";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(34, 34, W - 68, H - 68);

    // タイトルヘッダー
    ctx.fillStyle = "#D9B66C";
    ctx.font = "bold 18px 'Courier New', monospace";
    ctx.textAlign = "center";
    ctx.fillText(`ARCHITECTURAL SPECIMEN CARD // ${town.subtitle}`, W / 2, 78);

    ctx.fillStyle = "#FAF6EE";
    ctx.font = "bold 34px 'Shippori Mincho', serif";
    ctx.fillText(town.title, W / 2, 124);

    const prog = getTownProgress(town);
    ctx.fillStyle = "#C2B295";
    ctx.font = "18px sans-serif";
    ctx.fillText(
      `${town.region} ｜ 採集数: ${prog.clearedCount}/9 ｜ ビンゴ: ${prog.bingoCount}ライン`,
      W / 2,
      160
    );

    // 3x3 グリッド描画処理（非同期画像ロード）
    const gridStartX = 75;
    const gridStartY = 195;
    const cellSize = 238;
    const gap = 18;

    const loadPromises = town.cells.map((cell, idx) => {
      return new Promise(async (resolve) => {
        const col = idx % 3;
        const row = Math.floor(idx / 3);
        const x = gridStartX + col * (cellSize + gap);
        const y = gridStartY + row * (cellSize + gap);

        const item = state.collectedCells[cell.id];
        const photoUrl = item ? await resolveCellImageUrl(cell.id) : null;
        if (item && photoUrl) {
          const img = new Image();
          img.onload = () => {
            ctx.drawImage(img, x, y, cellSize, cellSize);
            ctx.fillStyle = "rgba(17, 25, 39, 0.78)";
            ctx.fillRect(x, y + cellSize - 36, cellSize, 36);
            ctx.fillStyle = "#FAF6EE";
            ctx.font = "bold 14px serif";
            ctx.textAlign = "center";
            ctx.fillText(cell.title, x + cellSize / 2, y + cellSize - 13);
            ctx.strokeStyle = "#B5893E";
            ctx.lineWidth = 2;
            ctx.strokeRect(x, y, cellSize, cellSize);
            resolve();
          };
          img.onerror = () => resolve();
          img.src = photoUrl;
        } else {
          ctx.fillStyle = "#1B263B";
          ctx.fillRect(x, y, cellSize, cellSize);
          ctx.strokeStyle = "rgba(181, 137, 62, 0.5)";
          ctx.lineWidth = 2;
          ctx.strokeRect(x, y, cellSize, cellSize);
          ctx.fillStyle = "#D9B66C";
          ctx.font = "bold 18px monospace";
          ctx.textAlign = "center";
          ctx.fillText(`#0${cell.position} UNCOLLECTED`, x + cellSize / 2, y + cellSize / 2 - 8);
          ctx.fillStyle = "#C2B295";
          ctx.font = "14px serif";
          ctx.fillText(cell.title, x + cellSize / 2, y + cellSize / 2 + 20);
          resolve();
        }
      });
    });

    Promise.all(loadPromises).then(() => {
      // フッター署名
      ctx.fillStyle = "#D9B66C";
      ctx.font = "16px 'Courier New', monospace";
      ctx.textAlign = "center";
      ctx.fillText("TOWN ARCHITECTURE BINGO — FIELD EXPEDITION ARCHIVE", W / 2, H - 58);

      const link = document.createElement("a");
      link.download = `specimen_${town.id}.jpg`;
      link.href = canvas.toDataURL("image/jpeg", 0.9);
      link.click();
    });
  }

  // 10-B. ディテールパーツ図鑑（写真登録した個別パーツ一覧）
  function renderDetailPartsCatalog() {
    const filterBar = document.getElementById("parts-category-filters");
    const catalogContainer = document.getElementById("parts-catalog-container");

    // 写真登録済みパーツのみ抽出（写真なしスタンプやテスト用ダミーは表示しない）
    const collectedEntries = [];
    INITIAL_TOWNS.forEach((town) => {
      town.cells.forEach((cell) => {
        const record = state.collectedCells[cell.id];
        if (isPhotoRegistered(record)) {
          collectedEntries.push({
            cell,
            town,
            record
          });
        }
      });
    });

    // カテゴリ一覧
    const categories = ["すべて"];
    INITIAL_TOWNS.forEach((town) => {
      town.cells.forEach((cell) => {
        if (!categories.includes(cell.category)) {
          categories.push(cell.category);
        }
      });
    });

    filterBar.innerHTML = "";
    categories.forEach((cat) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `filter-chip ${activePartsCategory === cat ? "active" : ""}`;
      chip.textContent = cat;
      chip.addEventListener("click", () => {
        activePartsCategory = cat;
        partsVisibleLimit = PAGE_SIZE_PARTS;
        renderDetailPartsCatalog();
      });
      filterBar.appendChild(chip);
    });

    const filtered =
      activePartsCategory === "すべて"
        ? collectedEntries
        : collectedEntries.filter((item) => item.cell.category === activePartsCategory);

    if (filtered.length === 0) {
      catalogContainer.innerHTML = `
        <div class="empty-catalog-state">
          <div style="font-size: 2rem; margin-bottom: 8px;">🔍</div>
          <h3 style="font-family: var(--font-serif); color: var(--navy-base); margin-bottom: 6px;">
            ${
              collectedEntries.length === 0
                ? "まだ写真登録された建築パーツがありません"
                : `「${activePartsCategory}」の写真登録パーツはまだありません`
            }
          </h3>
          <p style="font-size: 0.8rem; line-height: 1.6; margin-bottom: 14px;">
            「3×3 ビンゴ探索」画面でマスをタップし、カメラで撮影した写真やアルバムの写真を登録すると、ここにディテール標本が並びます（※写真なしのスタンプのみのマスは表示されません）。
          </p>
          <button type="button" class="btn-primary-expedition" id="btn-empty-goto-bingo" style="max-width: 240px; margin: 0 auto;">
            <span>🧭 3×3 ビンゴ探索へ行く</span>
          </button>
        </div>
      `;
      const gotoBtn = document.getElementById("btn-empty-goto-bingo");
      if (gotoBtn) {
        gotoBtn.addEventListener("click", () => switchMainView("view-bingo"));
      }
      return;
    }

    const grid = document.createElement("div");
    grid.className = "parts-catalog-grid";
    const visibleEntries = filtered.slice(0, partsVisibleLimit);

    visibleEntries.forEach(({ cell, town, record }) => {
      const card = document.createElement("article");
      card.className = "part-specimen-card";
      card.innerHTML = `
        <div class="part-photo-wrap">
          <img data-lazy-cell-img="${cell.id}" alt="${cell.title}" />
          <span class="part-category-ribbon">${cell.category}</span>
        </div>
        <div class="part-card-body">
          <div>
            <div style="font-family: var(--font-mono); font-size: 0.62rem; color: var(--brass-dark); margin-bottom: 2px;">
              ${town.specimen_prefix}-0${cell.position} ｜ 📷 写真標本
            </div>
            <h4 class="part-card-title">${cell.title}</h4>
            <p class="part-card-spot">📍 ${cell.spot_name}</p>
          </div>
          <div class="part-card-date">
            <span>採集日</span>
            <span>${formatDateOnly(record.capturedAt)}</span>
          </div>
        </div>
      `;
      card.addEventListener("click", () => {
        openCellModal(cell.id);
      });
      grid.appendChild(card);
    });

    catalogContainer.innerHTML = "";
    catalogContainer.appendChild(grid);
    observeLazyImages(catalogContainer);

    appendLoadMoreSentinel(catalogContainer, filtered.length, visibleEntries.length, PAGE_SIZE_PARTS, () => {
      partsVisibleLimit += PAGE_SIZE_PARTS;
      renderDetailPartsCatalog();
    });
  }

  // ==========================================================================
  // 11. BINGO! & COMPLETE! 祝福演出オーバーレイと紙吹雪アニメーション
  // ==========================================================================
  function showCelebrationOverlay(mode, town, lines, extras = []) {
    const overlay = document.getElementById("celebration-overlay");
    const medallion = document.getElementById("celebration-medallion");
    const kicker = document.getElementById("celebration-kicker");
    const headline = document.getElementById("celebration-headline");
    const desc = document.getElementById("celebration-desc");
    const pillsWrap = document.getElementById("celebration-pills");

    pillsWrap.innerHTML = "";

    if (mode === "COMPLETE") {
      medallion.textContent = "完";
      kicker.textContent = "GRAND ARCHITECTURAL ARCHIVE";
      headline.textContent = "COMPLETE!";
      desc.textContent = `おめでとうございます！「${town.title}」の全9マスを採集し、街標本カードが完全コンプリートしました！`;
      const pill = document.createElement("span");
      pill.className = "celebration-pill";
      pill.textContent = "👑 全9パーツ＆全8ライン完全制覇";
      pillsWrap.appendChild(pill);
    } else {
      medallion.textContent = "祝";
      kicker.textContent = "LINE ACHIEVED";
      headline.textContent = "BINGO!";
      desc.textContent = `「${town.title}」で新たなビンゴラインが成立しました！この調子で残りの建築パーツも採集しましょう。`;
      lines.forEach((line) => {
        const pill = document.createElement("span");
        pill.className = "celebration-pill";
        pill.textContent = `★ ${line.label}`;
        pillsWrap.appendChild(pill);
      });
    }

    if (Array.isArray(extras) && extras.length > 0) {
      const extraBox = document.createElement("div");
      extraBox.className = "celebration-extra-box";
      const summaryText = extras
        .map((ex) => `「${ex.town.title}」(${ex.mode === "COMPLETE" ? "COMPLETE!" : `BINGO ${ex.lines.length}本`})`)
        .join(" / ");
      extraBox.textContent = `🔗 連動オープンにより他コースでも同時達成！: ${summaryText}`;
      pillsWrap.appendChild(extraBox);
    }

    overlay.classList.add("active");
    pushBrowserHistoryEntry({ view: currentViewId, celebration: true });
    startConfettiAnimation();
  }

  function closeCelebrationOverlay() {
    const overlay = document.getElementById("celebration-overlay");
    overlay.classList.remove("active");
    stopConfettiAnimation();
  }

  function startConfettiAnimation() {
    stopConfettiAnimation();
    const canvas = document.getElementById("confetti-canvas");
    const ctx = canvas.getContext("2d");
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;

    const colors = ["#D9B66C", "#B5893E", "#9E2A2B", "#FAF6EE", "#5C80BC"];
    const particles = Array.from({ length: 85 }, () => ({
      x: Math.random() * canvas.width,
      y: Math.random() * canvas.height - canvas.height,
      w: 7 + Math.random() * 6,
      h: 10 + Math.random() * 8,
      color: colors[Math.floor(Math.random() * colors.length)],
      vy: 2.2 + Math.random() * 3.5,
      vx: (Math.random() - 0.5) * 2.2,
      angle: Math.random() * Math.PI * 2,
      spin: (Math.random() - 0.5) * 0.14
    }));

    function frame() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      particles.forEach((p) => {
        p.x += p.vx;
        p.y += p.vy;
        p.angle += p.spin;
        if (p.y > canvas.height + 20) {
          p.y = -20;
          p.x = Math.random() * canvas.width;
        }
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.angle);
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
        ctx.restore();
      });
      confettiAnimId = requestAnimationFrame(frame);
    }

    confettiAnimId = requestAnimationFrame(frame);
  }

  function stopConfettiAnimation() {
    if (confettiAnimId) {
      cancelAnimationFrame(confettiAnimId);
      confettiAnimId = null;
    }
  }

  // ==========================================================================
  // 12. ビュー切り替え・スマホのバックボタン（History API）対応・イベント設定
  // ==========================================================================
  function pushBrowserHistoryEntry(meta) {
    if (typeof history === "undefined" || typeof history.pushState !== "function") return;
    try {
      history.pushState(Object.assign({ app: "town_bingo" }, meta || {}), "");
      hasHistoryGuard = true;
    } catch (err) {
      // ローカル環境等で制限される場合は無視
    }
  }

  function initHistoryNavigation() {
    if (typeof history === "undefined" || typeof history.replaceState !== "function") return;
    try {
      history.replaceState({ app: "town_bingo", root: true, view: "view-home" }, "");
    } catch (err) {
      // 無視
    }

    // ユーザーの初回操作時にトップ画面用の履歴ガードを1件積む（スマホブラウザのUser Activation要件対応）
    const ensureInitialGuard = () => {
      if (!hasHistoryGuard) {
        pushBrowserHistoryEntry({ view: currentViewId, guard: true });
      }
    };
    window.addEventListener("pointerdown", ensureInitialGuard, { once: true, passive: true });
    window.addEventListener("touchstart", ensureInitialGuard, { once: true, passive: true });

    window.addEventListener("popstate", () => {
      // 1. 祝福オーバーレイ表示中ならオーバーレイを閉じる
      const celebrationOverlay = document.getElementById("celebration-overlay");
      if (celebrationOverlay && celebrationOverlay.classList.contains("active")) {
        closeCelebrationOverlay();
        pushBrowserHistoryEntry({ view: currentViewId, guard: true });
        return;
      }

      // 2. マス詳細モーダル・トリミング・GPS一括・全国マップが開いていれば閉じる
      if (cropModalState) {
        closeCropModal();
        pushBrowserHistoryEntry({ view: currentViewId, guard: true });
        return;
      }

      if (batchGpsOpen) {
        closeBatchGpsModal();
        pushBrowserHistoryEntry({ view: currentViewId, guard: true });
        return;
      }

      if (nationalMapOpen) {
        closeNationalMapModal();
        pushBrowserHistoryEntry({ view: currentViewId, guard: true });
        return;
      }

      if (activeModalCellId) {
        closeCellModal();
        pushBrowserHistoryEntry({ view: currentViewId, guard: true });
        return;
      }

      // 2.5. エリア地図モーダルが開いていればモーダルを閉じる
      if (activeAreaMapTownId) {
        closeAreaMapModal();
        pushBrowserHistoryEntry({ view: currentViewId, guard: true });
        return;
      }

      // 3. トップ（ホーム・街選択画面）ならページ遷移はしない
      if (currentViewId === "view-home") {
        pushBrowserHistoryEntry({ view: "view-home", guard: true });
        return;
      }

      // 4. サブ画面（ビンゴ探索・コレクション図鑑）ならエリア一覧（または直前の画面）へ戻る
      if (currentViewId === "view-bingo") {
        switchMainView("view-home", { fromHistory: true, scrollToAreaList: true });
        pushBrowserHistoryEntry({ view: currentViewId, guard: true });
        return;
      }
      const prevView = viewHistoryStack.length > 0 ? viewHistoryStack.pop() : "view-home";
      switchMainView(prevView, { fromHistory: true, scrollToAreaList: prevView === "view-home" });
      pushBrowserHistoryEntry({ view: currentViewId, guard: true });
    });
  }

  function ensureSelectedTownVisibleAndScroll() {
    const targetTown = getTownById(state.selectedTownId);
    if (!targetTown) return false;

    let filterChanged = false;
    const townTourType = targetTown.tour_type || "walk";
    const townRegion = targetTown.region_group || "関東";
    const townPref = targetTown.prefecture_group || "すべて";

    if (activeTourTypeFilter !== "すべて" && activeTourTypeFilter !== townTourType) {
      activeTourTypeFilter = "すべて";
      filterChanged = true;
    }
    if (activeRegionFilter !== "すべて" && activeRegionFilter !== townRegion) {
      activeRegionFilter = townRegion;
      activeSubRegionFilter = townPref;
      filterChanged = true;
    } else if (
      activeRegionFilter === townRegion &&
      activeSubRegionFilter !== "すべて" &&
      activeSubRegionFilter !== townPref
    ) {
      activeSubRegionFilter = townPref;
      filterChanged = true;
    }

    if (activeStatusFilter !== "すべて" && !matchesStatusFilter(targetTown, activeStatusFilter)) {
      activeStatusFilter = "すべて";
      filterChanged = true;
    }
    if (homeSearchQuery.trim() !== "") {
      const preList = getHomeFilteredTowns();
      if (!preList.some((t) => t.id === targetTown.id)) {
        homeSearchQuery = "";
        const searchInput = document.getElementById("home-search-input");
        const clearBtn = document.getElementById("home-search-clear");
        if (searchInput) searchInput.value = "";
        if (clearBtn) clearBtn.style.display = "none";
        filterChanged = true;
      }
    }

    const filteredTowns = getHomeFilteredTowns();
    const targetIdx = filteredTowns.findIndex((t) => t.id === targetTown.id);
    if (targetIdx >= 0 && targetIdx + 1 > homeVisibleLimit) {
      homeVisibleLimit = Math.ceil((targetIdx + 1) / PAGE_SIZE_HOME) * PAGE_SIZE_HOME;
      filterChanged = true;
    }

    if (filterChanged) {
      renderHomeTownCards();
    }

    requestAnimationFrame(() => {
      const card = document.querySelector(`#town-cards-container [data-town-id="${targetTown.id}"]`);
      if (card) {
        card.scrollIntoView({ behavior: "smooth", block: "center" });
      } else {
        const areaHeader = document.getElementById("home-area-section-title");
        if (areaHeader) areaHeader.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
    return true;
  }

  function switchMainView(targetViewId, options = {}) {
    if (targetViewId === "view-compendium") {
      unreadCompendiumCount = 0;
      const badge = document.getElementById("nav-compendium-badge");
      if (badge) badge.style.display = "none";
    }

    if (targetViewId === "view-home") {
      // トップに戻った場合は履歴スタックをクリアし、トップからさらに戻る遷移が起きないようにする
      viewHistoryStack = [];
    } else if (!options.fromHistory && targetViewId !== currentViewId) {
      viewHistoryStack.push(currentViewId);
      pushBrowserHistoryEntry({ view: targetViewId });
    }

    currentViewId = targetViewId;

    document.querySelectorAll(".view-section").forEach((sec) => {
      sec.classList.toggle("active", sec.id === targetViewId);
    });
    document.querySelectorAll(".nav-tab-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-target") === targetViewId);
    });
    renderPinnedQuickBar();

    if (targetViewId === "view-home" && options.scrollToAreaList) {
      if (ensureSelectedTownVisibleAndScroll()) {
        return;
      }
      const areaHeader = document.getElementById("home-area-section-title");
      if (areaHeader) {
        requestAnimationFrame(() => {
          areaHeader.scrollIntoView({ behavior: "smooth", block: "start" });
        });
        return;
      }
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function renderPinnedQuickBar() {
    const bar = document.getElementById("pinned-quick-bar");
    if (!bar) return;

    const pinnedIds = Array.isArray(state.pinnedTownIds) ? state.pinnedTownIds : [];
    const pinnedTowns = pinnedIds
      .map((id) => INITIAL_TOWNS.find((t) => t.id === id))
      .filter(Boolean);

    if (pinnedTowns.length === 0) {
      bar.style.display = "none";
      bar.innerHTML = "";
      return;
    }

    bar.style.display = "flex";
    bar.innerHTML = '<span class="pinned-quick-label">📌 ピン留め:</span>';

    pinnedTowns.forEach((town) => {
      const prog = getTownProgress(town);
      const isCurrentActive = currentViewId === "view-bingo" && state.selectedTownId === town.id;
      const chip = document.createElement("div");
      chip.className = `pinned-quick-chip ${isCurrentActive ? "is-active" : ""}`;
      chip.setAttribute("role", "button");
      chip.setAttribute("tabindex", "0");
      chip.title = `${town.title} を開く`;

      const shortTitle = town.title.split(" ")[0];
      chip.innerHTML = `
        <span>${shortTitle}</span>
        <span class="pinned-quick-progress">${prog.clearedCount}/9</span>
        <button type="button" class="pinned-quick-unpin" aria-label="${town.title}のピン留めを解除" title="ピン留め解除">✕</button>
      `;

      chip.addEventListener("click", (e) => {
        if (e.target.closest(".pinned-quick-unpin")) return;
        state.selectedTownId = town.id;
        saveState();
        renderAll();
        switchMainView("view-bingo");
      });

      chip.querySelector(".pinned-quick-unpin").addEventListener("click", (e) => {
        e.stopPropagation();
        togglePinTown(town.id);
      });

      bar.appendChild(chip);
    });
  }

  function switchCompendiumSubtab(subtab) {
    const isTiles = subtab === "tiles";
    document.getElementById("subtab-btn-tiles").classList.toggle("active", isTiles);
    document.getElementById("subtab-btn-parts").classList.toggle("active", !isTiles);
    document.getElementById("compendium-tiles-panel").style.display = isTiles ? "block" : "none";
    document.getElementById("compendium-parts-panel").style.display = isTiles ? "none" : "block";
  }

  function renderAll() {
    renderHeaderAndStats();
    renderPinnedQuickBar();
    renderHomeTownCards();
    renderBingoBoard();
    renderCompendium();
  }

  function initEvents() {
    initHistoryNavigation();

    // ホーム：キーワード検索
    const searchInput = document.getElementById("home-search-input");
    const searchClearBtn = document.getElementById("home-search-clear");
    if (searchInput) {
      searchInput.addEventListener("input", () => {
        homeSearchQuery = searchInput.value || "";
        if (searchClearBtn) {
          searchClearBtn.style.display = homeSearchQuery.length > 0 ? "inline-flex" : "none";
        }
        homeVisibleLimit = PAGE_SIZE_HOME;
        renderHomeTownCards();
      });
    }
    if (searchClearBtn && searchInput) {
      searchClearBtn.addEventListener("click", () => {
        searchInput.value = "";
        homeSearchQuery = "";
        searchClearBtn.style.display = "none";
        homeVisibleLimit = PAGE_SIZE_HOME;
        renderHomeTownCards();
        searchInput.focus();
      });
    }

    // ホーム：並び替え（標準 / 更新日時順 / 現在地から近い順）
    const defaultSortBtn = document.getElementById("btn-sort-default");
    if (defaultSortBtn) {
      defaultSortBtn.addEventListener("click", () => {
        homeSortMode = "default";
        updateHomeSortButtonsUI();
        homeVisibleLimit = PAGE_SIZE_HOME;
        renderHomeTownCards();
      });
    }

    const updatedSortBtn = document.getElementById("btn-sort-updated");
    if (updatedSortBtn) {
      updatedSortBtn.addEventListener("click", () => {
        homeSortMode = homeSortMode === "updated" ? "default" : "updated";
        updateHomeSortButtonsUI();
        homeVisibleLimit = PAGE_SIZE_HOME;
        renderHomeTownCards();
      });
    }

    const nearbyBtn = document.getElementById("btn-sort-nearby");
    if (nearbyBtn) {
      nearbyBtn.addEventListener("click", () => {
        if (homeSortMode === "nearby") {
          homeSortMode = "default";
          updateHomeSortButtonsUI();
          homeVisibleLimit = PAGE_SIZE_HOME;
          renderHomeTownCards();
          return;
        }

        if (userLocation) {
          homeSortMode = "nearby";
          updateHomeSortButtonsUI();
          homeVisibleLimit = PAGE_SIZE_HOME;
          renderHomeTownCards();
          return;
        }

        if (!navigator.geolocation) {
          alert("お使いのブラウザは現在地取得に対応していません。");
          return;
        }

        nearbyBtn.disabled = true;
        nearbyBtn.innerHTML = "<span>⏳ 取得中...</span>";

        navigator.geolocation.getCurrentPosition(
          (pos) => {
            userLocation = {
              lat: pos.coords.latitude,
              lng: pos.coords.longitude
            };
            homeSortMode = "nearby";
            nearbyBtn.disabled = false;
            updateHomeSortButtonsUI();
            homeVisibleLimit = PAGE_SIZE_HOME;
            renderHomeTownCards();
          },
          () => {
            nearbyBtn.disabled = false;
            updateHomeSortButtonsUI();
            alert("現在地を取得できませんでした。ブラウザの位置情報許可をご確認ください。");
          },
          { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 }
        );
      });
    }

    updateHomeSortButtonsUI();
    updateHomeFilterToggleUI();

    // ホーム：絞り込みフィルタ折りたたみ＆リセット
    const toggleHomeFiltersBtn = document.getElementById("btn-toggle-home-filters");
    if (toggleHomeFiltersBtn) {
      toggleHomeFiltersBtn.addEventListener("click", () => {
        homeFiltersExpanded = !homeFiltersExpanded;
        updateHomeFilterToggleUI();
      });
    }
    const resetHomeFiltersBtn = document.getElementById("btn-reset-home-filters");
    if (resetHomeFiltersBtn) {
      resetHomeFiltersBtn.addEventListener("click", resetHomeFilters);
    }

    // ホーム：全国マップモーダルを開く
    const openNationalMapBtn = document.getElementById("btn-open-national-map");
    if (openNationalMapBtn) {
      openNationalMapBtn.addEventListener("click", openNationalMapModal);
    }
    const closeNationalMapBtn = document.getElementById("btn-close-national-map-modal");
    if (closeNationalMapBtn) {
      closeNationalMapBtn.addEventListener("click", closeNationalMapModal);
    }
    const nationalMapBackdrop = document.getElementById("national-map-modal-backdrop");
    if (nationalMapBackdrop) {
      nationalMapBackdrop.addEventListener("click", (e) => {
        if (e.target.id === "national-map-modal-backdrop") {
          closeNationalMapModal();
          return;
        }
        const openTownBtn = e.target.closest("[data-nmap-open-town]");
        if (openTownBtn) {
          const tid = openTownBtn.getAttribute("data-nmap-open-town");
          closeNationalMapModal();
          if (tid) {
            state.selectedTownId = tid;
            saveState();
            renderAll();
            switchMainView("view-bingo");
          }
        }
      });
    }
    document.querySelectorAll("#national-map-filter-chips [data-nmap-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        nationalMapFilter = btn.getAttribute("data-nmap-filter") || "all";
        renderNationalMapMarkers();
        fitNationalMapBounds();
      });
    });
    const nationalMapFitBtn = document.getElementById("btn-national-map-fit");
    if (nationalMapFitBtn) {
      nationalMapFitBtn.addEventListener("click", fitNationalMapBounds);
    }
    const nationalMapLocateBtn = document.getElementById("btn-national-map-locate");
    if (nationalMapLocateBtn) {
      nationalMapLocateBtn.addEventListener("click", locateUserOnNationalMap);
    }

    // ボトムナビゲーション切り替え
    document.querySelectorAll(".nav-tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchMainView(btn.getAttribute("data-target"));
      });
    });

    // ヘッダーロゴでホームへ
    document.getElementById("header-brand-home").addEventListener("click", () => {
      switchMainView("view-home");
    });

    // ビンゴ画面からエリア一覧へ戻る
    document.getElementById("btn-back-to-home").addEventListener("click", () => {
      switchMainView("view-home", { scrollToAreaList: true });
    });

    // ビンゴ画面から現在のビンゴをピン留め／解除
    const pinTownBtn = document.getElementById("btn-toggle-pin-town");
    if (pinTownBtn) {
      pinTownBtn.addEventListener("click", () => {
        togglePinTown(state.selectedTownId);
      });
    }

    // ビンゴ画面から全9スポットピン表示のエリア地図を開く
    const stageAreaMapBtn = document.getElementById("btn-stage-area-map");
    if (stageAreaMapBtn) {
      stageAreaMapBtn.addEventListener("click", () => {
        openAreaMapModal(state.selectedTownId);
      });
    }

    // ビンゴ画面：現在地から各マスまでの距離表示
    const stageLocateDistBtn = document.getElementById("btn-stage-locate-dist");
    if (stageLocateDistBtn) {
      stageLocateDistBtn.addEventListener("click", () => {
        if (!navigator.geolocation) {
          alert("お使いのブラウザは現在地取得に対応していません。");
          return;
        }
        stageLocateDistBtn.disabled = true;
        stageLocateDistBtn.innerHTML = "<span>⏳ 取得中</span>";
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            userLocation = { lat: pos.coords.latitude, lng: pos.coords.longitude };
            stageLocateDistBtn.disabled = false;
            renderBingoBoard();
          },
          () => {
            stageLocateDistBtn.disabled = false;
            renderBingoBoard();
            alert("現在地を取得できませんでした。ブラウザの位置情報許可をご確認ください。");
          },
          { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 }
        );
      });
    }

    // ビンゴ画面：複数写真 EXIF GPS 自動照合モーダル
    const stageBatchGpsBtn = document.getElementById("btn-stage-batch-gps");
    if (stageBatchGpsBtn) {
      stageBatchGpsBtn.addEventListener("click", openBatchGpsModal);
    }
    const closeBatchGpsBtn = document.getElementById("btn-close-batch-gps-modal");
    if (closeBatchGpsBtn) {
      closeBatchGpsBtn.addEventListener("click", closeBatchGpsModal);
    }
    const batchGpsBackdrop = document.getElementById("batch-gps-modal-backdrop");
    if (batchGpsBackdrop) {
      batchGpsBackdrop.addEventListener("click", (e) => {
        if (e.target.id === "batch-gps-modal-backdrop") closeBatchGpsModal();
      });
    }
    const batchSelectBtn = document.getElementById("btn-batch-select-files");
    const batchFileInput = document.getElementById("batch-gps-file-input");
    if (batchSelectBtn && batchFileInput) {
      batchSelectBtn.addEventListener("click", () => {
        batchFileInput.value = "";
        batchFileInput.click();
      });
      batchFileInput.addEventListener("change", (e) => {
        if (e.target.files && e.target.files.length > 0) {
          handleBatchGpsFiles(e.target.files);
        }
      });
    }
    const batchRegisterBtn = document.getElementById("btn-batch-gps-register");
    if (batchRegisterBtn) {
      batchRegisterBtn.addEventListener("click", confirmBatchGpsRegistration);
    }

    // エリア地図モーダルの操作イベント
    const closeAreaMapBtn = document.getElementById("btn-close-area-map-modal");
    if (closeAreaMapBtn) {
      closeAreaMapBtn.addEventListener("click", closeAreaMapModal);
    }
    const areaMapBackdrop = document.getElementById("area-map-modal-backdrop");
    if (areaMapBackdrop) {
      areaMapBackdrop.addEventListener("click", (e) => {
        if (e.target.id === "area-map-modal-backdrop") {
          closeAreaMapModal();
          return;
        }
        const popupOpenBtn = e.target.closest("[data-area-popup-cell]");
        if (popupOpenBtn) {
          const cId = popupOpenBtn.getAttribute("data-area-popup-cell");
          const tId = popupOpenBtn.getAttribute("data-area-popup-town");
          openCellFromAreaMap(tId, cId);
        }
      });
    }
    const areaMapUnclearedBtn = document.getElementById("btn-area-map-uncleared-only");
    if (areaMapUnclearedBtn) {
      areaMapUnclearedBtn.addEventListener("click", () => {
        areaMapUnclearedOnly = !areaMapUnclearedOnly;
        if (activeAreaMapTownId) {
          openAreaMapModal(activeAreaMapTownId);
        }
      });
    }
    const areaMapFitBtn = document.getElementById("btn-area-map-fit");
    if (areaMapFitBtn) {
      areaMapFitBtn.addEventListener("click", fitAreaMapBounds);
    }
    const areaMapLocateBtn = document.getElementById("btn-area-map-locate");
    if (areaMapLocateBtn) {
      areaMapLocateBtn.addEventListener("click", locateUserOnAreaMap);
    }

    // ビンゴ画面から標本図鑑へ
    document.getElementById("btn-view-in-compendium").addEventListener("click", () => {
      switchMainView("view-compendium");
    });

    // 図鑑サブタブ切り替え
    document.querySelectorAll(".compendium-subtab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchCompendiumSubtab(btn.getAttribute("data-subtab"));
      });
    });

    // モーダル閉じる
    document.getElementById("btn-close-cell-modal").addEventListener("click", closeCellModal);
    document.getElementById("cell-modal-backdrop").addEventListener("click", (e) => {
      if (e.target.id === "cell-modal-backdrop") closeCellModal();
    });

    // セルモーダル内の左右スワイプで前後マスへ移動
    const cellModalEl = document.querySelector("#cell-modal-backdrop .specimen-modal");
    if (cellModalEl) {
      let swipeStartX = 0;
      let swipeStartY = 0;
      let swipeIgnored = false;
      cellModalEl.addEventListener(
        "touchstart",
        (e) => {
          if (!activeModalCellId || e.touches.length !== 1) return;
          swipeIgnored = Boolean(
            e.target.closest(".inline-map-container, .photo-history-list, input, button, a, select")
          );
          swipeStartX = e.touches[0].clientX;
          swipeStartY = e.touches[0].clientY;
        },
        { passive: true }
      );
      cellModalEl.addEventListener(
        "touchend",
        (e) => {
          if (!activeModalCellId || swipeIgnored || !e.changedTouches || e.changedTouches.length === 0) return;
          const dx = e.changedTouches[0].clientX - swipeStartX;
          const dy = e.changedTouches[0].clientY - swipeStartY;
          if (Math.abs(dx) > 65 && Math.abs(dy) < 48) {
            const btn =
              dx < 0
                ? document.getElementById("btn-modal-next-cell")
                : document.getElementById("btn-modal-prev-cell");
            if (btn) btn.click();
          }
        },
        { passive: true }
      );
    }

    // キーボード操作（モーダル表示中の左右矢印で前後マス移動・Escapeで閉じる）
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (cropModalState) return closeCropModal();
        if (batchGpsOpen) return closeBatchGpsModal();
        if (nationalMapOpen) return closeNationalMapModal();
        if (activeModalCellId) return closeCellModal();
        if (activeAreaMapTownId) return closeAreaMapModal();
        return;
      }
      if (activeModalCellId && !cropModalState && !batchGpsOpen) {
        if (e.key === "ArrowLeft") {
          const prevBtn = document.getElementById("btn-modal-prev-cell");
          if (prevBtn) prevBtn.click();
        } else if (e.key === "ArrowRight") {
          const nextBtn = document.getElementById("btn-modal-next-cell");
          if (nextBtn) nextBtn.click();
        }
      }
    });

    // 段階的ヒント開放ボタン（Hint Level 2 & Spot Name 開放）
    document.getElementById("btn-unlock-hint-2").addEventListener("click", () => {
      if (!activeModalCellId) return;
      state.unlockedHints[activeModalCellId] = true;
      const found = findCellAndTown(activeModalCellId);
      if (found) {
        touchTownUpdatedAt(found.town.id, Date.now());
      }
      saveState();
      document.getElementById("btn-unlock-hint-2").style.display = "none";
      document.getElementById("modal-unlocked-section").style.display = "block";
      if (found) {
        inlineMapPinMode = "spot";
        updateModalMapUI(found.cell, true);
      }
    });

    // ヒント地点のGoogleマップをモーダル内で開閉するボタン
    const toggleMapBtn = document.getElementById("btn-toggle-inline-map");
    if (toggleMapBtn) {
      toggleMapBtn.addEventListener("click", () => {
        if (!activeModalCellId) return;
        const found = findCellAndTown(activeModalCellId);
        if (!found) return;
        inlineMapVisible = !inlineMapVisible;
        const hintUnlocked = Boolean(state.unlockedHints[activeModalCellId]) || Boolean(state.collectedCells[activeModalCellId]);
        updateModalMapUI(found.cell, hintUnlocked);
      });
    }

    // マップピン表示モード切替（座標ピン ⇔ 建物名ピン）
    const switchMapModeBtn = document.getElementById("btn-switch-map-pin-mode");
    if (switchMapModeBtn) {
      switchMapModeBtn.addEventListener("click", () => {
        if (!activeModalCellId) return;
        const found = findCellAndTown(activeModalCellId);
        if (!found) return;
        inlineMapPinMode = inlineMapPinMode === "coords" ? "spot" : "coords";
        const hintUnlocked = Boolean(state.unlockedHints[activeModalCellId]) || Boolean(state.collectedCells[activeModalCellId]);
        updateModalMapUI(found.cell, hintUnlocked);
      });
    }

    // 写真なしで発見・採集スタンプを押すボタン
    document.getElementById("btn-stamp-only-clear").addEventListener("click", () => {
      if (!activeModalCellId) return;
      const found = findCellAndTown(activeModalCellId);
      if (!found) return;
      const sketchUrl = generateFieldSketchSpecimen(found.cell, found.town);
      registerCellPhoto(activeModalCellId, sketchUrl, "sketch");
    });

    // 端末の保存済み写真・アルバム選択ボタン（capture属性なし）
    const albumInput = document.getElementById("album-file-input");
    const triggerAlbumBtn = document.getElementById("btn-trigger-album");
    if (triggerAlbumBtn && albumInput) {
      triggerAlbumBtn.addEventListener("click", () => {
        albumInput.value = "";
        albumInput.click();
      });

      albumInput.addEventListener("change", (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file || !activeModalCellId) return;
        openCropModal(activeModalCellId, file);
      });
    }

    // カメラ直接起動ボタン（capture="environment"）
    const fileInput = document.getElementById("camera-file-input");
    document.getElementById("btn-trigger-camera").addEventListener("click", () => {
      fileInput.value = "";
      fileInput.click();
    });

    fileInput.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file || !activeModalCellId) return;
      openCropModal(activeModalCellId, file);
    });

    // 写真トリミング＆90度回転モーダルの操作イベント
    const closeCropBtn = document.getElementById("btn-close-crop-modal");
    const cancelCropBtn = document.getElementById("btn-crop-cancel");
    const confirmCropBtn = document.getElementById("btn-crop-confirm");
    const cropBackdrop = document.getElementById("crop-modal-backdrop");
    const cropZoomSlider = document.getElementById("crop-zoom-slider");
    const cropRotateLeftBtn = document.getElementById("btn-crop-rotate-left");
    const cropRotateRightBtn = document.getElementById("btn-crop-rotate-right");
    const cropResetBtn = document.getElementById("btn-crop-reset");
    const cropStage = document.getElementById("crop-stage");

    if (closeCropBtn) closeCropBtn.addEventListener("click", closeCropModal);
    if (cancelCropBtn) cancelCropBtn.addEventListener("click", closeCropModal);
    if (confirmCropBtn) confirmCropBtn.addEventListener("click", confirmCropModal);
    if (cropBackdrop) {
      cropBackdrop.addEventListener("click", (e) => {
        if (e.target.id === "crop-modal-backdrop") closeCropModal();
      });
    }
    if (cropZoomSlider) {
      cropZoomSlider.addEventListener("input", () => {
        if (!cropModalState) return;
        cropModalState.zoom = parseFloat(cropZoomSlider.value) || 1;
        renderCropCanvas();
      });
    }
    if (cropRotateLeftBtn) {
      cropRotateLeftBtn.addEventListener("click", () => {
        if (!cropModalState) return;
        cropModalState.rotation = (cropModalState.rotation + 270) % 360;
        cropModalState.offsetX = 0;
        cropModalState.offsetY = 0;
        renderCropCanvas();
      });
    }
    if (cropRotateRightBtn) {
      cropRotateRightBtn.addEventListener("click", () => {
        if (!cropModalState) return;
        cropModalState.rotation = (cropModalState.rotation + 90) % 360;
        cropModalState.offsetX = 0;
        cropModalState.offsetY = 0;
        renderCropCanvas();
      });
    }
    if (cropResetBtn) {
      cropResetBtn.addEventListener("click", () => {
        if (!cropModalState) return;
        cropModalState.rotation = 0;
        cropModalState.zoom = 1;
        cropModalState.offsetX = 0;
        cropModalState.offsetY = 0;
        if (cropZoomSlider) cropZoomSlider.value = "1";
        renderCropCanvas();
      });
    }
    if (cropStage) {
      const startDrag = (clientX, clientY) => {
        if (!cropModalState) return;
        cropModalState.dragging = true;
        cropModalState.lastX = clientX;
        cropModalState.lastY = clientY;
      };
      const moveDrag = (clientX, clientY) => {
        if (!cropModalState || !cropModalState.dragging) return;
        const rect = cropStage.getBoundingClientRect();
        const canvas = document.getElementById("crop-preview-canvas");
        const scaleRatio = canvas && rect.width > 0 ? canvas.width / rect.width : 1;
        cropModalState.offsetX += (clientX - cropModalState.lastX) * scaleRatio;
        cropModalState.offsetY += (clientY - cropModalState.lastY) * scaleRatio;
        cropModalState.lastX = clientX;
        cropModalState.lastY = clientY;
        renderCropCanvas();
      };
      const endDrag = () => {
        if (cropModalState) cropModalState.dragging = false;
      };

      cropStage.addEventListener("mousedown", (e) => {
        e.preventDefault();
        startDrag(e.clientX, e.clientY);
      });
      window.addEventListener("mousemove", (e) => {
        if (cropModalState && cropModalState.dragging) {
          moveDrag(e.clientX, e.clientY);
        }
      });
      window.addEventListener("mouseup", endDrag);

      cropStage.addEventListener(
        "touchstart",
        (e) => {
          if (e.touches.length === 1) {
            startDrag(e.touches[0].clientX, e.touches[0].clientY);
          }
        },
        { passive: true }
      );
      cropStage.addEventListener(
        "touchmove",
        (e) => {
          if (cropModalState && cropModalState.dragging && e.touches.length === 1) {
            e.preventDefault();
            moveDrag(e.touches[0].clientX, e.touches[0].clientY);
          }
        },
        { passive: false }
      );
      cropStage.addEventListener("touchend", endDrag, { passive: true });
    }

    // 登録写真の削除ボタン
    document.getElementById("btn-reset-cell").addEventListener("click", () => {
      if (!activeModalCellId) return;
      removeCellPhoto(activeModalCellId);
    });

    // 祝福オーバーレイのボタン
    document.getElementById("btn-celebration-continue").addEventListener("click", () => {
      closeCelebrationOverlay();
    });

    document.getElementById("btn-celebration-compendium").addEventListener("click", () => {
      closeCelebrationOverlay();
      switchMainView("view-compendium");
    });

    // バックアップ書き出し（JSONファイルダウンロード・IndexedDB内の写真も含めて書き出し）
    const exportBtn = document.getElementById("btn-export-backup");
    if (exportBtn) {
      exportBtn.addEventListener("click", async () => {
        const dbPhotos = await idbGetAllPhotos();
        const exportCells = {};
        Object.keys(state.collectedCells).forEach((cid) => {
          const rec = state.collectedCells[cid];
          if (!rec) return;
          const copied = Object.assign({}, rec);
          if (dbPhotos[cid]) {
            copied.photoDataUrl = dbPhotos[cid];
          }
          exportCells[cid] = copied;
        });

        const backupPayload = {
          version: 1,
          exportedAt: new Date().toISOString(),
          data: {
            selectedTownId: state.selectedTownId,
            pinnedTownIds: state.pinnedTownIds || [],
            unlockedHints: state.unlockedHints,
            collectedCells: exportCells,
            achievedBingos: state.achievedBingos,
            townUpdatedAt: state.townUpdatedAt || {}
          }
        };
        const blob = new Blob([JSON.stringify(backupPayload)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, "");
        a.href = url;
        a.download = `town_bingo_backup_${dateStr}.json`;
        a.click();
        URL.revokeObjectURL(url);
      });
    }

    // バックアップ復元（JSONファイル読み込み・既存データとマージ）
    const importBtn = document.getElementById("btn-import-backup");
    const backupInput = document.getElementById("backup-file-input");
    if (importBtn && backupInput) {
      importBtn.addEventListener("click", () => {
        backupInput.value = "";
        backupInput.click();
      });

      backupInput.addEventListener("change", (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (ev) => {
          try {
            const parsed = JSON.parse(ev.target.result);
            const incoming = parsed.data || parsed;
            if (!incoming || typeof incoming !== "object") {
              throw new Error("Invalid format");
            }
            const incomingCells = {};
            if (incoming.collectedCells && typeof incoming.collectedCells === "object") {
              Object.keys(incoming.collectedCells).forEach((cid) => {
                const rec = incoming.collectedCells[cid];
                if (rec && typeof rec === "object") {
                  incomingCells[cid] = Object.assign({}, rec, {
                    capturedAt: formatDateOnly(rec.capturedAt)
                  });
                }
              });
            }
            // 既存の採集記録を保ちつつバックアップデータを統合（写真データはIndexedDBへも移行）
            state.unlockedHints = Object.assign({}, state.unlockedHints, incoming.unlockedHints || {});
            state.collectedCells = Object.assign({}, state.collectedCells, incomingCells);
            state.achievedBingos = Object.assign({}, state.achievedBingos, incoming.achievedBingos || {});
            if (incoming.townUpdatedAt && typeof incoming.townUpdatedAt === "object") {
              const mergedUpdatedAt = Object.assign({}, state.townUpdatedAt || {});
              Object.keys(incoming.townUpdatedAt).forEach((tid) => {
                const incVal = Number(incoming.townUpdatedAt[tid]) || 0;
                const curVal = Number(mergedUpdatedAt[tid]) || 0;
                if (incVal > curVal) {
                  mergedUpdatedAt[tid] = incVal;
                }
              });
              state.townUpdatedAt = mergedUpdatedAt;
            }
            if (incoming.selectedTownId) {
              state.selectedTownId = incoming.selectedTownId;
            }
            hydrateCellsAndMigrateStorage();
            alert("バックアップデータを復元・統合しました！");
          } catch (err) {
            alert("バックアップファイルの読み込みに失敗しました。正しいJSONファイルを選択してください。");
          }
        };
        reader.readAsText(file);
      });
    }

    // アプリの最新プログラムを取得（Service Worker キャッシュ更新＆リロード）
    const updateBtn = document.getElementById("btn-check-app-update");
    if (updateBtn) {
      updateBtn.addEventListener("click", async () => {
        try {
          if ("serviceWorker" in navigator) {
            const reg = await navigator.serviceWorker.getRegistration();
            if (reg) {
              await reg.update();
            }
          }
          window.location.reload();
        } catch (err) {
          window.location.reload();
        }
      });
    }
  }

  // Service Worker 登録（オフライン動作＆アップデート両立）
  function registerServiceWorker() {
    if ("serviceWorker" in navigator && (location.protocol === "http:" || location.protocol === "https:")) {
      navigator.serviceWorker.register("./sw.js").catch((err) => {
        console.warn("Service Worker registration skipped:", err);
      });
    }
  }

  // 初期化実行
  document.addEventListener("DOMContentLoaded", () => {
    initEvents();
    hydrateCellsAndMigrateStorage();
    renderAll();
    registerServiceWorker();
  });
})();
