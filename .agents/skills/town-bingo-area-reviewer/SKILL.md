---
name: town-bingo-area-reviewer
description: >-
  街のパーツ収集・宝探しビンゴ（town_bingo）において、エリア（コース）やスポットの新規追加・更新案を精査するときに使用するスキル。
  実在性・最新状況（閉館・解体・移転）、緯度経度やルート妥当性、歴史・建築ファクト、ビンゴのゲーム性（ネタバレ防止・撮影可否）、
  および data.js とのデータ整合性を検証し、精査レポートと代替案の提示、ユーザー承認後の data.js 更新までを担当する。
---

# ビンゴエリア・スポット精査スキル

このスキルは、`data.js` に収録されているビンゴのエリア（コース）やスポットについて、新規追加・既存更新の案を受け取り、公開品質に耐えうるかを徹底的に精査・修正支援するための手順書です。

## 精査の基本方針

1. **5大観点をすべて検証する**:
   - 実在性・最新状況
   - 位置情報・ルート妥当性
   - 歴史・建築ファクトと記述品質
   - ビンゴのゲーム性（ネタバレ防止・現地での撮影可否）
   - データ構造・既存データとの整合性
2. **情報源は Wikipedia と公式ページをベースにする**:
   - 歴史・建築ファクト（設計者・竣工年・様式・外壁素材・色・屋根材・層数・文化財区分）は、**Wikipedia（日本語版）** および **公式ページ（施設公式サイト・自治体公式・文化庁「国指定文化財等データベース」等）** を一次ベースとして照合する。
   - 休館・閉館・移転・長期保存修理工事（素屋根養生中など）の最新状況は、Wikipedia の更新が遅れる場合があるため **必ず公式ページ** で確認する。
   - 個人ブログ・旅行記・まとめサイトのみを根拠に外観ディテールや建築用語を断定しない。
3. **裏取り不十分なスポットは NG 判定とする**:
   - Wikipedia・公式ページで実在性・最新状況・位置・撮影可否の十分な裏取りができないスポットは、推測で通さず **NG** と判定する。
   - NG とした場合は、必ず **近隣の別スポット（代替案）** をセットで提案する。
4. **既存コースとの重複（`spot_key`）ルール**:
   - 原則として未収録スポットを優先する。
   - ただし、コースの文脈上自然なランドマークであれば、既存コースと同一の `spot_key` を設定して同時開放（連動）させることを許容する。
5. **編集とビルドの境界**:
   - 精査レポートを提示し、ユーザーの承認を得たあとに `data.js` を更新する。
   - `build_single_html.py` による単一HTMLの再生成は実行せず、更新完了後に実行コマンドをユーザーへ案内する。

---

## 精査ワークフロー

### ステップ 1: 対象データの把握と静的チェック

1. ユーザーから提示された新規コース案、更新案、または既存コース ID（例: `hokkaido_sapporo_otaru`）を確認する。
2. 同梱の検証スクリプトを実行し、データ構造・重複・距離・ネタバレの機械的チェックを行う。
   - 既存コースを精査する場合:
     ```powershell
     node .agents/skills/town-bingo-area-reviewer/scripts/validate_area.mjs --town <town_id>
     ```
   - 既存スポットとの重複や `spot_key` を検索する場合:
     ```powershell
     node .agents/skills/town-bingo-area-reviewer/scripts/validate_area.mjs --search <スポット名またはキーワード>
     ```
   - 新規・更新案をJSONで検証する場合（一時ファイルをチェック）:
     ```powershell
     node .agents/skills/town-bingo-area-reviewer/scripts/validate_area.mjs --json <candidate.json>
     ```

### ステップ 2: ローカル複数ページキャッシュ優先＋無料APIによる自動裏取り

ネットワーク環境がある場合、まずワークスペース内の複数ページキャッシュ（`.cache/spot_sources/`）を優先利用する。
未キャッシュのコースや追加の公式・一次ソースページを保存する場合は、`manage_spot_sources.mjs` を使って**1コース単位（最大9スポット・同一ドメイン3.0秒+間隔・総通信上限20回・Wikipedia上限9回・429/503受信時は15分間クールダウン・一括バッチ禁止）**で取得・キャッシュし、優先度 **`official`（公式ページ） > `primary`（一次ソース） > `wikipedia`** に基づいて代表リンク1件（`source_url` / `source_type`）を紐づける：
```powershell
# キャッシュ状況確認（通信ゼロ）
node .agents/skills/town-bingo-area-reviewer/scripts/manage_spot_sources.mjs --status
# コースの複数ページを低負荷取得・キャッシュ（--apply で data.js へ代表リンク反映も可）
node .agents/skills/town-bingo-area-reviewer/scripts/manage_spot_sources.mjs --fetch-town <town_id>
# 公式ページ・一次ソースを手動で追加キャッシュ（複数URL登録可）
node .agents/skills/town-bingo-area-reviewer/scripts/manage_spot_sources.mjs --add --spot "<spot_keyまたは施設名>" --url "<URL>" --type <official|primary|wikipedia>
```

次に、低負荷設計の補助スクリプト（`.cache/spot_sources/` のローカル複数ページキャッシュを最優先で参照し、未キャッシュ分のみ国土地理院・OpenStreetMap Nominatim・Wikipedia API を 1.5秒+ジッター間隔・180日キャッシュ・1実行上限25回・429/503即撤退で照会）を実行し、座標所在地・座標ズレ・巡回総距離・閉館/解体キーワード・代表リンク優先度を自動確認する。
- 既存コースを裏取りする場合:
  ```powershell
  node .agents/skills/town-bingo-area-reviewer/scripts/verify_geo_wiki.mjs --town <town_id>
  ```
- 新規・更新案を裏取りする場合:
  ```powershell
  node .agents/skills/town-bingo-area-reviewer/scripts/verify_geo_wiki.mjs --json <candidate.json>
  ```
- 1スポットだけ軽量照会する場合（オプションで `--no-nominatim` / `--no-wiki` も指定可）:
  ```powershell
  node .agents/skills/town-bingo-area-reviewer/scripts/verify_geo_wiki.mjs --spot "<施設名>"
  ```

さらに、APIで拾えない最新状況（長期工事中・外観の撮影可否・建築詳細）は、`search_web` を使って **Wikipedia（`ja.wikipedia.org`）と公式ページ（施設公式・自治体・文化庁等）** を優先的に参照して補完する。

1. **実在性・最新状況（公式ページ優先）**:
   - 施設・建造物・モニュメントが現在も存在しているか。
   - 閉館、解体、移転、長期改修工事（シートや素屋根で覆われて外観が見えない等）、名称変更がないか。
2. **位置情報・地図検索性**:
   - `lat` / `lng` が実際の所在地と大きくズレていないか（住所や地図情報と照合）。
   - `map_query` / `area_map_query` で地図検索した際に、意図した場所が一意にヒットするか。
   - コース全体の移動距離・所要時間が `difficulty`（散策：〜3時間・車不要 ／ 広域：半日〜週末探検）と矛盾していないか。
3. **歴史・建築ファクト（Wikipedia＋公式ページ厳格ルール）**:
   - `built_year`（竣工年・和暦）、`architect_note`（設計者、建築様式、文化財指定区分など）、`sub_category` に事実誤認がないか。
   - **外観素材（スクラッチタイル・煉瓦・漆喰・スレート等）・色・屋根形状・層数・設計者名は、Wikipedia や公式ページ（施設公式・自治体・文化庁データベース等）に明記されている事実のみを記述し、推測や個人ブログ由来の情報で専門用語を足さないこと**。

> **重要**: 上記 1〜3 のいずれかで十分な確証が得られない場合や、解体・立入禁止等が判明した場合は **NG** と判定し、同エリア内で条件を満たす **代替スポット案** を調査して提示する。

### ステップ 3: ビンゴのゲーム性・記述品質の精査

1. **ネタバレ防止**:
   - `title`、`crop_target`、`hint_level_1` に `spot_name`（答えの固有名詞）や直接的すぎる名称が漏れていないか。
   - 逆に `hint_level_2` には正式名称（『〜』です）が含まれ、プレイヤーが答えを特定できるようになっているか。
2. **現地での撮影可否（`crop_target`）**:
   - `crop_target` で指定している建築パーツ（レリーフ、ドーム、柱頭、扉、ステンドグラス等）が、**外から・公道や公開エリアから実際に目視・撮影可能** か。
   - 有料施設内部や撮影禁止エリアの奥にあるパーツを、断りなくターゲットにしていないか。
3. **文体・トーンの統一**:
   - 既存コース（`data.js` 冒頭等）の叙情的かつ知的なガイド文体とトーンが合っているか、誤字脱字がないか。

### ステップ 4: スキーマ・`app.js` 仕様との整合性確認

- すべてのスポットが**単一都道府県内**に収まっており、都道府県をまたいでいないこと。
- 別コースの別スポットと 50m 以内に隣接していないこと（同一ランドマークの連動であれば `spot_key` を一致させる）。
- `tour_type` が `"walk"`（散策：〜3時間・車不要）または `"wide"`（広域：半日〜週末探検）のいずれかであり、コースの距離規模と整合していること。
- `region_group` が許可値（`北海道`, `東北`, `関東`, `東海`, `北陸`, `近畿`, `中国・四国`, `九州`, `甲信越`）のいずれかであること。
- `icon_type` が `app.js` で定義された 17種類のいずれかであること：
  `clock_tower`, `dome`, `columns`, `arch_brick`, `medallion`, `iron_door`, `capital`, `iron_grille`, `gable`, `tower`, `crown_tower`, `landscape`, `torii`, `castle`, `bridge`, `spiral`, `stained_glass`
- `id`、`specimen_prefix`（英大文字3文字程度）、`position`（1〜9）に重複がないこと。
- `spot_key` が既存コースと一致する場合、その連動が意図的かつ妥当であること。

### ステップ 5: 精査レポートの提示

精査結果を以下の形式でユーザーにわかりやすく報告する。

- **総合判定**: OK / 要修正 / NG（差し替え推奨）
- **コース全体の評価**: ルート妥当性、所要時間・`difficulty` との整合性、`area_map_query` 確認結果
- **スポット別精査表**: 各マス（1〜9）の判定（OK / 要修正 / NG）、指摘事項（実在性・座標・ファクト・ネタバレ・撮影可否・`spot_key`連動）、修正案または **代替スポット案**
- **次のアクション確認**: 「この修正案で `data.js` を更新してよろしいですか？」と確認を取る。

### ステップ 6: 承認後の `data.js` 更新と検証

1. ユーザーから承認を得たら、確定したコースJSONを用意し、安全更新スクリプトを使って `data.js` を更新する（2万行超のファイルを手動編集して構文破壊するリスクを防ぐため）：
   ```powershell
   # まずは --dry-run で事前チェック
   node .agents/skills/town-bingo-area-reviewer/scripts/update_data.mjs --json <course.json> --dry-run
   # 問題なければ反映
   node .agents/skills/town-bingo-area-reviewer/scripts/update_data.mjs --json <course.json>
   ```
2. 編集後、必ず検証スクリプトを再実行し、エラーが 0 件であることを確認する：
   ```powershell
   node .agents/skills/town-bingo-area-reviewer/scripts/validate_area.mjs
   ```
   （全コースの潜在リスクを棚卸ししたい場合は `audit_all.mjs` を実行する）
3. 完了報告とともに、単一HTMLファイルを更新するためのビルドコマンドをユーザーに案内する（スキル側では実行しない）：
   ```powershell
   python build_single_html.py
   ```
