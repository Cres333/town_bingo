---
name: town-bingo-area-creator
description: >-
  街のパーツ収集・宝探しビンゴ（town_bingo）に新しいエリア（コース）を追加するときに使用するスキル。
  巨大な data.js を直接編集せず、ひな形JSON生成・最小限の低負荷調査・自動バリデーション・安全追記スクリプトの
  4ステップだけで、軽量モデルでもミスなく新規コースを追加できるように最適化されている。
---

# ビンゴエリア新規追加スキル（軽量・定型ワークフロー）

このスキルは、**2万行を超える `data.js` を直接読んだり手動編集したりせず**、専用スクリプトを組み合わせて安全・確実に新規エリア（9スポット）を追加するための手順書です。

> **重要ルール**:
> - `data.js` を直接 `edit_file` しないこと（必ず `update_data.mjs` を使う）。
> - 許可値や記入ルールに迷ったら [schema_cheatsheet.md](./references/schema_cheatsheet.md) を参照する。

---

## 4ステップ実行手順

### ステップ 1: ひな形JSONを生成する（重複チェック自動実行）

まず以下のコマンドで、未使用の `id` と `specimen_prefix`（3文字英大文字）を確認しつつ、9マス分のひな形JSONを一時ディレクトリに生成する。

```powershell
node .agents/skills/town-bingo-area-creator/scripts/scaffold_area.mjs `
  --id <town_id> --prefix <ABC> --region <地域> --pref <都道府県> --type <walk|wide>
```

※既存コースと被りそうな有名スポットがある場合は、事前にオフライン検索で `spot_key` を確認する（API負荷ゼロ）：
```powershell
node .agents/skills/town-bingo-area-reviewer/scripts/validate_area.mjs --search "<スポット名>"
```

### ステップ 2: 9スポットを選定・調査してひな形JSONを埋める

1. **単一都道府県内に収まる9スポット**を選定する（`walk` は最大直線距離 10km 以下目安、`wide` は 5km 以上）。
2. 実在性・閉館/解体・長期工事・座標・竣工年・外観ディテールの裏取りを行う（**Wikipedia（日本語版）と公式ページ（施設公式・自治体・文化庁等）をベースにする**）。
   - 建築・歴史ファクトは **Wikipedia と公式ページ** で確認し、最新の営業状況や保存修理工事（素屋根養生等）は **公式ページ** で必ず確認する。個人ブログのみを根拠に外観詳細を断定しない。
   - 外部APIを使う場合は、**低負荷設計の専用スクリプト**を使う（1.5秒+ジッター間隔、180日キャッシュ、1実行上限25回、429即撤退）：
     ```powershell
     # 1スポットだけ調べる場合（最小通信）
     node .agents/skills/town-bingo-area-reviewer/scripts/verify_geo_wiki.mjs --spot "<施設名>"
     ```
   - まとめて調べる場合は、まず全9スポットの仮JSONを埋めてからステップ3で `--json` 実行する（同じスポットへの重複通信を防ぐため、1スポットずつ連打しない）。
   - Wikipedia・公式ページで裏取りができないスポットは採用せず、同県内の確実な代替スポットを選ぶ。
3. [schema_cheatsheet.md](./references/schema_cheatsheet.md) に従い、ひな形JSONの全項目を埋める。
   - **ネタバレ禁止**: `title`・`crop_target`・`hint_level_1` に `spot_name` や URL を入れない。
   - **代表リンク紐づけ（ネタバレ防止）**: 各スポットに優先度 **`official`（公式ページ） > `primary`（一次ソース：自治体・文化庁等） > `wikipedia`** で1件だけ `source_url` / `source_type` を設定する（UIではヒント2開放・採集後のみ表示）。
   - **複数ページキャッシュ**: 公式ページ・一次ソース・Wikipedia の複数ページを `.cache/spot_sources/` へキャッシュしておくと、以後の検証で優先利用される（1コース最大9スポット単位・同一ドメイン3.0秒+間隔・Wikipedia上限9回・429時15分クールダウン・一括バッチ禁止）：
     ```powershell
     # 候補JSONの複数ページを低負荷取得・キャッシュ
     node .agents/skills/town-bingo-area-reviewer/scripts/manage_spot_sources.mjs --fetch-json <ひな形JSONのパス>
     # 公式ページ等を手動で追加キャッシュ（複数回実行可）
     node .agents/skills/town-bingo-area-reviewer/scripts/manage_spot_sources.mjs --add --spot "<spot_keyまたは施設名>" --url "<URL>" --type <official|primary|wikipedia>
     ```
   - **外観ディテール厳格ルール**: 外壁素材・色・屋根形状・層数・設計者・文化財区分は、**Wikipedia や公式ページで確認できた事実のみ**を書き、推測で建築用語を足さない。

### ステップ 3: 静的検証＋低負荷API裏取りでエラー・警告をゼロにする

1. **オフライン静的検証**（必須・何度でも実行OK・API負荷ゼロ）：
   ```powershell
   node .agents/skills/town-bingo-area-reviewer/scripts/validate_area.mjs --json <ひな形JSONのパス>
   ```
   - エラー・警告（ネタバレ、距離、`tour_type`、`icon_type`、重複）が **すべて 0件** になるまでJSONを修正する。
2. **低負荷API裏取り**（ネットワーク許可がある場合・1回だけ実行）：
   ```powershell
   node .agents/skills/town-bingo-area-reviewer/scripts/verify_geo_wiki.mjs --json <ひな形JSONのパス>
   ```
   - 座標の500m以上乖離や、Wikipediaの「閉館・解体・移転」警告が出たスポットは差し替えまたは修正する。

### ステップ 4: ユーザー承認後に `data.js` へ安全追記する

1. 作成したコース概要と9スポット一覧をユーザーに提示し、追加の承認を得る。
2. 承認後、安全更新スクリプトで `data.js` に追記する（`--dry-run` で確認してから反映）：
   ```powershell
   node .agents/skills/town-bingo-area-reviewer/scripts/update_data.mjs --json <ひな形JSONのパス> --dry-run
   node .agents/skills/town-bingo-area-reviewer/scripts/update_data.mjs --json <ひな形JSONのパス>
   ```
3. 最後に全件チェックを実行してエラー0・警告0を確認し、`python build_single_html.py` の実行を案内する：
   ```powershell
   node .agents/skills/town-bingo-area-reviewer/scripts/validate_area.mjs
   ```
