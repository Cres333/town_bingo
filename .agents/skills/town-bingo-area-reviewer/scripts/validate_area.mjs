#!/usr/bin/env node
// ============================================================================
// 街のパーツ収集・宝探しビンゴ — エリア／スポット静的精査スクリプト
// 使い方:
//   node .agents/skills/town-bingo-area-reviewer/scripts/validate_area.mjs
//   node .agents/skills/town-bingo-area-reviewer/scripts/validate_area.mjs --town <town_id>
//   node .agents/skills/town-bingo-area-reviewer/scripts/validate_area.mjs --json <candidate.json>
//   node .agents/skills/town-bingo-area-reviewer/scripts/validate_area.mjs --search <キーワード>
// ============================================================================

import fs from "node:fs";
import path from "node:path";
import { loadTowns, validateSingleTown } from "./common.mjs";

function main() {
  const args = process.argv.slice(2);
  const dataJsPath = path.resolve(process.cwd(), "data.js");
  if (!fs.existsSync(dataJsPath)) {
    console.error("エラー: カレントディレクトリに data.js が見つかりません。");
    process.exit(1);
  }

  const towns = loadTowns(dataJsPath);

  if (args[0] === "--search" && args[1]) {
    const q = args[1].toLowerCase();
    const hits = [];
    for (const t of towns) {
      for (const c of t.cells || []) {
        const target = [c.spot_name, c.spot_key, c.id, t.id, t.title]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (target.includes(q)) {
          hits.push({
            town_id: t.id,
            town_title: t.title,
            cell_id: c.id,
            spot_name: c.spot_name,
            spot_key: c.spot_key,
          });
        }
      }
    }
    console.log(`検索キーワード "${args[1]}" のヒット件数: ${hits.length}`);
    for (const h of hits) {
      console.log(`- [${h.town_id}] ${h.cell_id}: ${h.spot_name} (spot_key: ${h.spot_key || "未設定"})`);
    }
    return;
  }

  if (args[0] === "--town" && args[1]) {
    const town = towns.find((t) => t.id === args[1]);
    if (!town) {
      console.error(`エラー: コース "${args[1]}" が見つかりません。`);
      process.exit(1);
    }
    const res = validateSingleTown(town, towns, false);
    console.log(`=== コース精査結果: ${town.id} (${town.title}) ===`);
    console.log(`エラー (${res.errors.length}):`);
    res.errors.forEach((e) => console.log(`  [NG] ${e}`));
    console.log(`警告 (${res.warnings.length}):`);
    res.warnings.forEach((w) => console.log(`  [WARN] ${w}`));
    console.log(`情報 (${res.infos.length}):`);
    res.infos.forEach((inf) => console.log(`  [INFO] ${inf}`));
    process.exit(res.errors.length > 0 ? 1 : 0);
  }

  if (args[0] === "--json" && args[1]) {
    const candidate = JSON.parse(fs.readFileSync(args[1], "utf8"));
    const isNew = !towns.some((t) => t.id === candidate.id);
    const res = validateSingleTown(candidate, towns, isNew);
    console.log(
      `=== 候補データ精査結果: ${candidate.id || "(ID未設定)"} (${isNew ? "新規" : "更新"}) ===`
    );
    console.log(`エラー (${res.errors.length}):`);
    res.errors.forEach((e) => console.log(`  [NG] ${e}`));
    console.log(`警告 (${res.warnings.length}):`);
    res.warnings.forEach((w) => console.log(`  [WARN] ${w}`));
    console.log(`情報 (${res.infos.length}):`);
    res.infos.forEach((inf) => console.log(`  [INFO] ${inf}`));
    process.exit(res.errors.length > 0 ? 1 : 0);
  }

  let totalErrors = 0;
  let totalWarnings = 0;
  const seenIds = new Set();
  for (const t of towns) {
    if (seenIds.has(t.id)) {
      console.log(`[NG] コース id 重複: ${t.id}`);
      totalErrors++;
    }
    seenIds.add(t.id);
    const res = validateSingleTown(t, towns, false);
    if (res.errors.length > 0) {
      console.log(`\n[${t.id}] エラー ${res.errors.length}件:`);
      res.errors.forEach((e) => console.log(`  [NG] ${e}`));
      totalErrors += res.errors.length;
    }
    totalWarnings += res.warnings.length;
  }
  console.log(
    `\n=== 全データ静的チェック完了: ${towns.length}コース / エラー ${totalErrors}件 / 警告 ${totalWarnings}件 ===`
  );
  process.exit(totalErrors > 0 ? 1 : 0);
}

main();
