#!/usr/bin/env node
// ============================================================================
// 街のパーツ収集・宝探しビンゴ — 新規エリアひな形JSON生成スクリプト
//
// 目的:
//   軽量モデル（低モード）でも巨大な data.js を直接読まずに、
//   スキーマ準拠・ID/prefix重複なしの新規コースJSONを1コマンドで用意できるようにする。
//
// 使い方:
//   node .agents/skills/town-bingo-area-creator/scripts/scaffold_area.mjs \
//     --id <town_id> --prefix <3文字英大文字> --region <地域> --pref <都道府県> --type <walk|wide> [--out <path.json>]
// ============================================================================

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadTowns,
  VALID_REGIONS,
  VALID_TOUR_TYPES,
} from "../../town-bingo-area-reviewer/scripts/common.mjs";

function parseArgs(args) {
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--") && args[i + 1]) {
      opts[args[i].slice(2)] = args[++i];
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.id || !opts.prefix || !opts.region || !opts.pref || !opts.type) {
    console.error(
      "使い方: --id <town_id> --prefix <ABC> --region <北海道|東北|関東|甲信越|北陸|東海|近畿|中国・四国|九州> --pref <都道府県> --type <walk|wide> [--out <path.json>]"
    );
    process.exit(1);
  }

  const dataJsPath = path.resolve(process.cwd(), "data.js");
  if (!fs.existsSync(dataJsPath)) {
    console.error("エラー: カレントディレクトリに data.js が見つかりません。");
    process.exit(1);
  }

  if (!VALID_REGIONS.has(opts.region)) {
    console.error(`エラー: --region "${opts.region}" は不正です。許可値: ${[...VALID_REGIONS].join(", ")}`);
    process.exit(1);
  }
  if (!VALID_TOUR_TYPES.has(opts.type)) {
    console.error('エラー: --type は "walk" または "wide" を指定してください。');
    process.exit(1);
  }

  const prefix = opts.prefix.toUpperCase();
  const towns = loadTowns(dataJsPath);
  if (towns.some((t) => t.id === opts.id)) {
    console.error(`エラー: コース id "${opts.id}" はすでに存在します。`);
    process.exit(1);
  }
  if (towns.some((t) => t.specimen_prefix === prefix)) {
    console.error(`エラー: specimen_prefix "${prefix}" はすでに他コースで使用されています。別の3文字を指定してください。`);
    process.exit(1);
  }

  const lowerPrefix = prefix.toLowerCase();
  const template = {
    id: opts.id,
    tour_type: opts.type,
    region_group: opts.region,
    prefecture_group: opts.pref,
    title: "（ここにコースタイトルを記入）",
    subtitle: "AREA SUBTITLE IN ENGLISH",
    region: `${opts.pref}・（対象エリア名を記入）`,
    difficulty:
      opts.type === "walk"
        ? "★☆☆（散策目安：約2〜2.5時間・徒歩）"
        : "★★★（JR・バス等で巡る県内周遊コース）",
    era_focus: "明治初期〜現代",
    description: "（コースの魅力を1〜2文で記入）",
    theme_color: "#1B3042",
    accent_color: "#C49A45",
    specimen_prefix: prefix,
    area_map_query: "（代表スポット名を2〜3個スペース区切りで記入）",
    cells: Array.from({ length: 9 }, (_, i) => ({
      id: `${lowerPrefix}_0${i + 1}`,
      position: i + 1,
      title: "（ネタバレなしの魅力的なタイトル）",
      category: "歴史建築・名所",
      sub_category: "（建築様式や文化財区分）",
      crop_target: "（外から撮影できる具体的なパーツ・ネタバレなし）",
      hint_level_1: "（スポット名を含めない場所・見た目のヒント）",
      hint_level_2: "（特徴の説明）『（正式なスポット名）』です。",
      spot_name: "（正式なスポット名）",
      built_year: "（竣工年・和暦）",
      architect_note: "（設計者や歴史的背景を1〜2文で記入）",
      icon_type: "gable",
      dummy_palette: { bg: "#2B4C65", accent: "#FAF6EE", detail: "#C49A45" },
      lat: 35.0,
      lng: 135.0,
      map_query: "（地図検索用キーワード）",
      spot_key: `${lowerPrefix}_spot_0${i + 1}`,
      source_url: "",
      source_type: "",
    })),
  };

  const outPath = opts.out || path.join(os.tmpdir(), `${opts.id}.json`);
  fs.writeFileSync(outPath, JSON.stringify(template, null, 2), "utf8");
  console.log(`[OK] ひな形JSONを生成しました: ${outPath}`);
  console.log(`確認済み: id "${opts.id}"・prefix "${prefix}" は未使用です。`);
}

main();
