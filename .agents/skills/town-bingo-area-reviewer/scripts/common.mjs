// ============================================================================
// 街のパーツ収集・宝探しビンゴ — 共通検証・計算ユーティリティ
// ============================================================================

import fs from "node:fs";
import vm from "node:vm";

export const VALID_REGIONS = new Set([
  "北海道",
  "東北",
  "関東",
  "東海",
  "北陸",
  "近畿",
  "中国・四国",
  "九州",
  "甲信越",
]);

export const VALID_ICONS = new Set([
  "clock_tower",
  "dome",
  "columns",
  "arch_brick",
  "medallion",
  "iron_door",
  "capital",
  "iron_grille",
  "gable",
  "tower",
  "crown_tower",
  "landscape",
  "torii",
  "castle",
  "bridge",
  "spiral",
  "stained_glass",
]);

export const VALID_TOUR_TYPES = new Set(["walk", "wide"]);

export const VALID_SOURCE_TYPES = new Set(["official", "primary", "wikipedia"]);

export const TOWN_REQUIRED_FIELDS = [
  "id",
  "tour_type",
  "region_group",
  "prefecture_group",
  "title",
  "subtitle",
  "region",
  "difficulty",
  "era_focus",
  "description",
  "theme_color",
  "accent_color",
  "specimen_prefix",
  "area_map_query",
  "cells",
];

export const CELL_REQUIRED_FIELDS = [
  "id",
  "position",
  "title",
  "category",
  "sub_category",
  "crop_target",
  "hint_level_1",
  "hint_level_2",
  "spot_name",
  "built_year",
  "architect_note",
  "icon_type",
  "dummy_palette",
  "lat",
  "lng",
  "map_query",
];

/**
 * 2点間の直線距離（km）をハバーシン公式で算出する
 */
export function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * 9スポットを巡る近似最短ルート距離（km、始点→終点のオープンパス）を算出する
 */
export function estimateRouteKm(cells) {
  const pts = cells.filter(
    (c) => typeof c.lat === "number" && typeof c.lng === "number"
  );
  if (pts.length <= 1) return { totalKm: 0, order: pts };

  // 各始点から最近傍法で経路を作り、最も短いものを採用する（最大9点なので計算量は極小）
  let bestKm = Infinity;
  let bestOrder = pts;

  for (let start = 0; start < pts.length; start++) {
    const visited = new Set([start]);
    const order = [pts[start]];
    let current = pts[start];
    let sum = 0;

    while (visited.size < pts.length) {
      let nextIdx = -1;
      let minD = Infinity;
      for (let i = 0; i < pts.length; i++) {
        if (visited.has(i)) continue;
        const d = haversineKm(current.lat, current.lng, pts[i].lat, pts[i].lng);
        if (d < minD) {
          minD = d;
          nextIdx = i;
        }
      }
      visited.add(nextIdx);
      current = pts[nextIdx];
      order.push(current);
      sum += minD;
    }

    if (sum < bestKm) {
      bestKm = sum;
      bestOrder = order;
    }
  }

  return { totalKm: bestKm, order: bestOrder };
}

/**
 * data.js から INITIAL_TOWNS 配列を読み込む
 */
export function loadTowns(dataJsPath) {
  const code = fs.readFileSync(dataJsPath, "utf8");
  const context = {};
  vm.createContext(context);
  vm.runInContext(`${code}\nthis.__TOWNS__ = INITIAL_TOWNS;`, context);
  if (!Array.isArray(context.__TOWNS__)) {
    throw new Error("INITIAL_TOWNS の配列を読み込めませんでした。");
  }
  return context.__TOWNS__;
}

/**
 * スポット名からネタバレ判定用のコア名称を抽出する
 */
export function extractCoreNames(spotName) {
  if (!spotName) return [];
  const names = new Set();
  const trimmed = spotName.trim();
  names.add(trimmed);
  const withoutParens = trimmed.replace(/[（(][^）)]*[）)]/g, "").trim();
  if (withoutParens.length >= 2) names.add(withoutParens);
  return [...names];
}

/**
 * 単一コースのスキーマ・重複・距離・ネタバレを検証する
 */
export function validateSingleTown(town, allTowns, isNewCandidate = false) {
  const errors = [];
  const warnings = [];
  const infos = [];

  for (const field of TOWN_REQUIRED_FIELDS) {
    if (town[field] === undefined || town[field] === null || town[field] === "") {
      errors.push(`コース必須項目が不足しています: ${field}`);
    }
  }

  if (town.region_group && !VALID_REGIONS.has(town.region_group)) {
    errors.push(
      `region_group "${town.region_group}" が不正です。許可値: ${[...VALID_REGIONS].join(", ")}`
    );
  }

  if (town.tour_type && !VALID_TOUR_TYPES.has(town.tour_type)) {
    errors.push(
      `tour_type "${town.tour_type}" が不正です。許可値: walk, wide`
    );
  }

  const otherTowns = allTowns.filter(
    (t) => t !== town && (isNewCandidate || t.id !== town.id)
  );
  if (isNewCandidate && allTowns.some((t) => t.id === town.id)) {
    errors.push(`コース id "${town.id}" が既存コースと重複しています。`);
  }
  if (
    town.specimen_prefix &&
    otherTowns.some((t) => t.specimen_prefix === town.specimen_prefix)
  ) {
    errors.push(
      `specimen_prefix "${town.specimen_prefix}" が他コースと重複しています。`
    );
  }

  if (!Array.isArray(town.cells) || town.cells.length !== 9) {
    errors.push(
      `cells は9個である必要があります（現在: ${Array.isArray(town.cells) ? town.cells.length : "配列ではない"}個）。`
    );
    return { errors, warnings, infos };
  }

  const existingCellIds = new Set();
  for (const t of otherTowns) {
    for (const c of t.cells || []) existingCellIds.add(c.id);
  }

  const existingSpotKeyMap = new Map();
  for (const t of otherTowns) {
    for (const c of t.cells || []) {
      if (!c.spot_key) continue;
      if (!existingSpotKeyMap.has(c.spot_key)) existingSpotKeyMap.set(c.spot_key, []);
      existingSpotKeyMap.get(c.spot_key).push(`${t.id} (${t.title})`);
    }
  }

  const positions = new Set();
  const localCellIds = new Set();

  for (let i = 0; i < town.cells.length; i++) {
    const cell = town.cells[i];
    const label = `[マス${cell.position ?? i + 1}: ${cell.id || "IDなし"}]`;

    for (const field of CELL_REQUIRED_FIELDS) {
      if (cell[field] === undefined || cell[field] === null || cell[field] === "") {
        errors.push(`${label} 必須項目が不足しています: ${field}`);
      }
    }

    if (typeof cell.position !== "number" || cell.position < 1 || cell.position > 9) {
      errors.push(`${label} position は 1〜9 の数値である必要があります。`);
    } else if (positions.has(cell.position)) {
      errors.push(`${label} position ${cell.position} がコース内で重複しています。`);
    } else {
      positions.add(cell.position);
    }

    if (localCellIds.has(cell.id)) {
      errors.push(`${label} セル id がコース内で重複しています。`);
    } else if (existingCellIds.has(cell.id)) {
      errors.push(`${label} セル id が他コースと重複しています。`);
    }
    localCellIds.add(cell.id);

    if (cell.icon_type && !VALID_ICONS.has(cell.icon_type)) {
      errors.push(
        `${label} icon_type "${cell.icon_type}" が未定義です。許可値: ${[...VALID_ICONS].join(", ")}`
      );
    }

    if (
      typeof cell.lat !== "number" ||
      typeof cell.lng !== "number" ||
      cell.lat < 20 ||
      cell.lat > 46 ||
      cell.lng < 122 ||
      cell.lng > 154
    ) {
      errors.push(`${label} lat/lng (${cell.lat}, ${cell.lng}) が日本国内の有効範囲外です。`);
    }

    const coreNames = extractCoreNames(cell.spot_name);
    for (const name of coreNames) {
      if (cell.title && cell.title.includes(name)) {
        warnings.push(`${label} title にスポット名 "${name}" が含まれています（ネタバレの恐れ）。`);
      }
      if (cell.crop_target && cell.crop_target.includes(name)) {
        warnings.push(`${label} crop_target にスポット名 "${name}" が含まれています（ネタバレの恐れ）。`);
      }
      if (cell.hint_level_1 && cell.hint_level_1.includes(name)) {
        warnings.push(`${label} hint_level_1 にスポット名 "${name}" が含まれています（ネタバレの恐れ）。`);
      }
    }

    // 参考リンク（source_url / source_type）の整合性・ネタバレ検証
    if (cell.source_url || cell.source_type) {
      if (!cell.source_url || !cell.source_type) {
        errors.push(`${label} source_url と source_type は必ずセットで指定してください。`);
      } else {
        if (!/^https?:\/\/\S+$/i.test(cell.source_url)) {
          errors.push(`${label} source_url "${cell.source_url}" のURL形式が不正です。`);
        }
        if (!VALID_SOURCE_TYPES.has(cell.source_type)) {
          errors.push(
            `${label} source_type "${cell.source_type}" が不正です。許可値: official, primary, wikipedia`
          );
        }
      }
    }
    for (const fieldName of ["title", "crop_target", "hint_level_1"]) {
      if (typeof cell[fieldName] === "string" && /https?:\/\//i.test(cell[fieldName])) {
        warnings.push(`${label} ${fieldName} にURLが含まれています（ネタバレ防止のため source_url に格納してください）。`);
      }
    }

    if (!cell.spot_key) {
      infos.push(`${label} spot_key は未設定です（他コースと連動する場合は設定してください）。`);
    } else if (existingSpotKeyMap.has(cell.spot_key)) {
      infos.push(
        `${label} spot_key "${cell.spot_key}" は既存コースと連動します: ${existingSpotKeyMap.get(cell.spot_key).join(" / ")}`
      );
    }
  }

  let maxDistKm = 0;
  let maxPair = "";
  for (let i = 0; i < town.cells.length; i++) {
    for (let j = i + 1; j < town.cells.length; j++) {
      const a = town.cells[i];
      const b = town.cells[j];
      if (typeof a.lat === "number" && typeof b.lat === "number") {
        const d = haversineKm(a.lat, a.lng, b.lat, b.lng);
        if (d > maxDistKm) {
          maxDistKm = d;
          maxPair = `${a.spot_name || a.id} ↔ ${b.spot_name || b.id}`;
        }
      }
    }
  }
  const route = estimateRouteKm(town.cells);
  infos.push(`コース内スポット間の最大直線距離: ${maxDistKm.toFixed(2)} km (${maxPair})`);
  infos.push(`近似巡回ルート総距離: ${route.totalKm.toFixed(2)} km`);

  const tourType = town.tour_type || "walk";
  if (tourType === "walk" && (maxDistKm > 10 || route.totalKm > 16)) {
    warnings.push(
      `tour_type="walk"（散策）ですが、最大直線距離 ${maxDistKm.toFixed(2)} km / 近似巡回距離 ${route.totalKm.toFixed(2)} km と広域です。tour_type: "wide" への変更を検討してください。`
    );
  } else if (tourType === "wide" && maxDistKm < 5) {
    warnings.push(
      `tour_type="wide"（広域）ですが、最大直線距離が ${maxDistKm.toFixed(2)} km とコンパクトです。tour_type: "walk" への変更を検討してください。`
    );
  }
  if (maxDistKm > 200) {
    warnings.push(
      `最大直線距離が ${maxDistKm.toFixed(2)} km と極端に広域です。県またぎや座標ミスがないか確認してください。`
    );
  }

  return { errors, warnings, infos };
}
