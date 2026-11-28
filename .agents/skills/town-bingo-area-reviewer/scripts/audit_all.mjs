#!/usr/bin/env node
// ============================================================================
// 街のパーツ収集・宝探しビンゴ — 全コース潜在リスク一括抽出スクリプト
//
// 機能（すべてローカル処理・API負荷ゼロ）:
//   1. 名寄せ候補の検出（spot_key 未設定で他コースと名称一致または 50m 以内に近接するスポット）
//   2. 巡回ルート距離と難易度（散策/広域）のミスマッチ候補の抽出
//   3. ネタバレ警告（title / crop_target / hint_level_1 にスポット名混入）の一覧化
//
// 使い方:
//   node .agents/skills/town-bingo-area-reviewer/scripts/audit_all.mjs [--out report.md]
// ============================================================================

import fs from "node:fs";
import path from "node:path";
import {
  estimateRouteKm,
  extractCoreNames,
  haversineKm,
  loadTowns,
  validateSingleTown,
} from "./common.mjs";

function main() {
  const args = process.argv.slice(2);
  let outPath = null;
  if (args[0] === "--out" && args[1]) outPath = args[1];

  const dataJsPath = path.resolve(process.cwd(), "data.js");
  if (!fs.existsSync(dataJsPath)) {
    console.error("エラー: カレントディレクトリに data.js が見つかりません。");
    process.exit(1);
  }

  const towns = loadTowns(dataJsPath);
  const allCells = [];
  for (const t of towns) {
    for (const c of t.cells || []) {
      allCells.push({ town: t, cell: c });
    }
  }

  // 1. 名寄せ候補（spot_key 未設定または異なるが、座標50m以内 or コア名称完全一致）
  const mergeCandidates = [];
  for (let i = 0; i < allCells.length; i++) {
    for (let j = i + 1; j < allCells.length; j++) {
      const a = allCells[i];
      const b = allCells[j];
      if (a.town.id === b.town.id) continue;
      if (a.cell.spot_key && b.cell.spot_key && a.cell.spot_key === b.cell.spot_key) continue;

      const distM = haversineKm(a.cell.lat, a.cell.lng, b.cell.lat, b.cell.lng) * 1000;
      const namesA = extractCoreNames(a.cell.spot_name);
      const namesB = extractCoreNames(b.cell.spot_name);
      const sameName = namesA.some((n) => namesB.includes(n));

      if (sameName || distM <= 50) {
        mergeCandidates.push({
          a: `${a.town.id}/${a.cell.id} (${a.cell.spot_name})`,
          b: `${b.town.id}/${b.cell.id} (${b.cell.spot_name})`,
          reason: sameName ? "名称一致" : `近接 ${Math.round(distM)}m`,
          keys: `${a.cell.spot_key || "未設定"} / ${b.cell.spot_key || "未設定"}`,
        });
      }
    }
  }

  // 2. 距離・難易度ミスマッチ候補 & 3. ネタバレ警告
  const distanceWarnings = [];
  const spoilerWarnings = [];

  for (const t of towns) {
    const route = estimateRouteKm(t.cells || []);
    let maxDistKm = 0;
    for (let i = 0; i < (t.cells || []).length; i++) {
      for (let j = i + 1; j < (t.cells || []).length; j++) {
        const a = t.cells[i];
        const b = t.cells[j];
        if (typeof a.lat === "number" && typeof b.lat === "number") {
          maxDistKm = Math.max(maxDistKm, haversineKm(a.lat, a.lng, b.lat, b.lng));
        }
      }
    }
    const tourType = t.tour_type || "walk";
    if (
      (tourType === "walk" && (maxDistKm > 10 || route.totalKm > 16)) ||
      (tourType === "wide" && maxDistKm < 5) ||
      maxDistKm > 200
    ) {
      distanceWarnings.push({
        id: t.id,
        title: t.title,
        difficulty: `[${tourType}] ${t.difficulty}`,
        routeKm: `${maxDistKm.toFixed(1)} km / 巡回 ${route.totalKm.toFixed(1)} km`,
      });
    }

    const res = validateSingleTown(t, towns, false);
    for (const w of res.warnings) {
      if (w.includes("ネタバレ")) {
        spoilerWarnings.push({ id: t.id, detail: w });
      }
    }
  }

  const lines = [
    `# 全コース潜在リスク監査レポート`,
    `- 対象: ${towns.length}コース / ${allCells.length}スポット`,
    ``,
    `## 1. spot_key 名寄せ候補（${mergeCandidates.length}組）`,
    `| スポットA | スポットB | 検出理由 | 現在の spot_key |`,
    `| :--- | :--- | :--- | :--- |`,
    ...mergeCandidates.slice(0, 50).map((m) => `| ${m.a} | ${m.b} | ${m.reason} | ${m.keys} |`),
    mergeCandidates.length > 50 ? `\n*※他 ${mergeCandidates.length - 50}件を省略*` : "",
    ``,
    `## 2. 散策区分と巡回距離（10km超）のミスマッチ候補（${distanceWarnings.length}件）`,
    `| コースID | タイトル | 難易度表記 | 近似巡回距離 |`,
    `| :--- | :--- | :--- | :--- |`,
    ...distanceWarnings.map((d) => `| ${d.id} | ${d.title} | ${d.difficulty} | ${d.routeKm} km |`),
    ``,
    `## 3. ネタバレ警告（${spoilerWarnings.length}件）`,
    `| コースID | 警告内容 |`,
    `| :--- | :--- |`,
    ...spoilerWarnings.slice(0, 60).map((s) => `| ${s.id} | ${s.detail} |`),
    spoilerWarnings.length > 60 ? `\n*※他 ${spoilerWarnings.length - 60}件を省略*` : "",
  ];

  const report = lines.filter((l) => l !== undefined).join("\n");
  if (outPath) {
    fs.writeFileSync(outPath, report, "utf8");
    console.log(`[OK] 監査レポートを出力しました: ${outPath}`);
  } else {
    console.log(report);
  }
}

main();
