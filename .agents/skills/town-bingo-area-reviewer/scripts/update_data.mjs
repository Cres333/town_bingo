#!/usr/bin/env node
// ============================================================================
// 街のパーツ収集・宝探しビンゴ — data.js 安全更新スクリプト
//
// 機能:
//   - 指定されたコースJSONを事前バリデーション（エラーがあれば書き込みを中止）
//   - 既存 id と一致すれば置換（更新）、なければ末尾（または --after 指定位置）へ挿入
//   - data.js 先頭のコメントヘッダを保持したまま綺麗にフォーマットして書き出し
//   - 書き出し後に JS 構文として正常に読み込めるか再検証
//
// 使い方:
//   node .agents/skills/town-bingo-area-reviewer/scripts/update_data.mjs --json <course.json> [--dry-run] [--after <town_id>]
// ============================================================================

import fs from "node:fs";
import path from "node:path";
import { loadTowns, validateSingleTown } from "./common.mjs";

function parseArgs(args) {
  const opts = { jsonPath: null, dryRun: false, afterId: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--json" && args[i + 1]) opts.jsonPath = args[++i];
    else if (args[i] === "--dry-run") opts.dryRun = true;
    else if (args[i] === "--after" && args[i + 1]) opts.afterId = args[++i];
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.jsonPath) {
    console.error("使い方: --json <course.json> [--dry-run] [--after <town_id>]");
    process.exit(1);
  }

  const dataJsPath = path.resolve(process.cwd(), "data.js");
  if (!fs.existsSync(dataJsPath)) {
    console.error("エラー: カレントディレクトリに data.js が見つかりません。");
    process.exit(1);
  }

  const candidate = JSON.parse(fs.readFileSync(opts.jsonPath, "utf8"));
  const rawContent = fs.readFileSync(dataJsPath, "utf8");
  const marker = "const INITIAL_TOWNS =";
  const markerIdx = rawContent.indexOf(marker);
  if (markerIdx === -1) {
    console.error("エラー: data.js 内に 'const INITIAL_TOWNS =' が見つかりません。");
    process.exit(1);
  }

  const header = rawContent.slice(0, markerIdx);
  const towns = loadTowns(dataJsPath);
  const existingIdx = towns.findIndex((t) => t.id === candidate.id);
  const isNew = existingIdx === -1;

  // 事前バリデーション
  const res = validateSingleTown(candidate, towns, isNew);
  if (res.errors.length > 0) {
    console.error("エラー: 候補データに不備があるため更新を中止しました:");
    res.errors.forEach((e) => console.error(`  [NG] ${e}`));
    process.exit(1);
  }
  if (res.warnings.length > 0) {
    console.log("警告があります（更新は続行可能）:");
    res.warnings.forEach((w) => console.log(`  [WARN] ${w}`));
  }

  if (isNew) {
    if (opts.afterId) {
      const afterIdx = towns.findIndex((t) => t.id === opts.afterId);
      if (afterIdx === -1) {
        console.error(`エラー: --after で指定されたコース "${opts.afterId}" が見つかりません。`);
        process.exit(1);
      }
      towns.splice(afterIdx + 1, 0, candidate);
    } else {
      towns.push(candidate);
    }
  } else {
    towns[existingIdx] = candidate;
  }

  const newContent = `${header}const INITIAL_TOWNS = ${JSON.stringify(towns, null, 2)};\n`;

  if (opts.dryRun) {
    console.log(`[DRY-RUN] ${isNew ? "新規追加" : "既存更新"}対象: ${candidate.id} (${candidate.title})`);
    console.log(`[DRY-RUN] 更新後コース数: ${towns.length}件 / 出力サイズ: ${(Buffer.byteLength(newContent, "utf8") / 1024).toFixed(1)} KB`);
    return;
  }

  fs.writeFileSync(dataJsPath, newContent, "utf8");

  // 書き出し後の構文・再読み込みチェック
  const reloaded = loadTowns(dataJsPath);
  console.log(`[OK] data.js を安全に${isNew ? "追記" : "更新"}しました: ${candidate.id} (総コース数: ${reloaded.length}件)`);
  console.log("次のコマンドで単一HTMLファイルを再生成できます: python build_single_html.py");
}

main();
