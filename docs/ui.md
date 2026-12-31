# 画面設計（ドラフト）

- 状態: たたき台（2026-11-22 作成、2026-11-23 画面の表示を英語に変更）
- 要件は `docs/requirements.md` を正とする。本書は、その第 9 節「画面」を詳しくしたもの
- 本文中の「要件 6.5」などは `docs/requirements.md` の節番号を指す
- 図は Mermaid 形式で書く。画面の図は配置を示すための略図で、見た目（色・大きさ）は実装時に決める。表示内容の例は、図の下に表で示す
- 画面に出る文字（図の中の文字、表の見出しや表示例、「」で囲んだボタン名など）は英語で書く。説明は日本語で書く

## 1. 画面づくりの方針

1. **PC のブラウザーで使う**: 同じ PC の WSL で動くサーバーに、Windows 側のブラウザーからつなぐ。スマートフォン向けのレイアウトは作らない。横幅 1280px 以上を基本とする
2. **画面の表示は英語**: ボタン、見出し、メッセージなど、画面に出る文字はすべて英語にする。用語は第 2 節の対訳表に揃える。日付は `2026-11-22 21:05` の形、数値は `52,310` のように 3 桁区切りで表示する
3. **ライトとダークの両方に対応**: OS の設定に合わせて切り替える
4. **状態は色だけで示さない**: 「Identical」「Missing」「Different」などは、必ず記号か文字も添える
5. **危険な操作ほど手前で止める**: 削除（退避）や上書きを含む実行は、確認画面を必ず通す。件数が多いときは追加の確認を求める（要件 6.5 の 7）
6. **時間のかかる処理は裏で動かす**: スキャン、ハッシュの計算、同期の実行は、画面を移っても続く。進み具合は画面上部に常に表示する
7. **数万件でも重くしない**: 長い一覧は、見えている行だけを描く

## 2. 用語の対訳

要件定義の用語と、画面での英語表記の対応。画面の文言はこの表に揃える。

| 要件定義の用語 | 画面の表記 | 補足 |
| :--- | :--- | :--- |
| 同期グループ | Sync group | |
| 同期先 | Location | |
| 優先順位 | Priority | |
| 接続中／接続されていない | Connected / Not connected | |
| スキャン | Scan | |
| 検証 | Verify | ハッシュを計算し直して照合する |
| 差分 | Differences | |
| 揃え方 | Action | |
| 一致 | Identical | |
| 推定一致 | Likely identical | ハッシュでは確かめていない |
| 未配布 | New | 一部の同期先にだけある |
| 削除 | Deleted | |
| 移動・名前変更 | Moved | |
| 内容の不一致 | Conflict | |
| 名前の不一致 | Case mismatch | 大文字・小文字だけが違う |
| 未確認 | Needs hash | ハッシュを計算しないと判定できない |
| 要確認 | Needs review | |
| 未ダウンロード | Online-only | OneDrive の表記に合わせる |
| ハッシュの計算 | Compute hashes | |
| オンラインのみに戻す | Free up space | OneDrive の表記に合わせる |
| ハッシュ未計算 | Not hashed | |
| 読めない | Unreadable | |
| ハッシュ計算: スキャン時／必要なときだけ | Hashing: On scan / On demand | |
| 前回の同期状態 | Last synced | |
| 保留（今回は何もしない） | Skip | |
| 保留の記憶 | Snoozed（操作は「Snooze until changed」） | 状態が変わるまで差分に出さない |
| 同期対象外 | Excluded（操作は「Exclude」） | |
| 除外パターン | Exclude patterns | |
| 退避フォルダー | Trash | |
| 退避（削除・上書き） | Move to trash（理由は Deleted / Overwritten） | |
| 元に戻す | Restore | |
| 完全に消す | Delete permanently | |
| 実行ログ | History | |
| 実行の確認 | Review | |
| ドライブ／マウント／解除 | Drives / Mount / Unmount | |
| 設定 | Settings | |
| 一部だけを持つ（送るだけ） | Keeps: Some files (send only)。差分の列の見出しは「(Partial)」 | 通常は「All files」 |
| 持っていない | Not kept here | 一部だけを持つ同期先にないファイル |
| マスタの同期先 | Primary location（なしは「None (newest version)」） | |
| 元にする同期先の決まり | Source rules（Pattern・Always from） | |
| 決まりのとおりに揃える | Apply rules | |
| 版の見比べ | Compare versions | |
| エクスプローラーで開く | Show in Explorer（📂） | |
| 見比べるためにダウンロードする | Download to preview | |
| ファイルビューワ | Files | |
| お気に入り | Favorite（★）。絞り込みは「Favorites only」 | |
| 説明 | Description | |
| タグ | Tags | |
| 説明あり | Has description | |
| AI で下書きを作る | Generate with AI | |
| サムネイルの置き場所 | Thumbnail folder | |
| プロンプト | Prompt（一覧は「Prompts」） | |
| ファイルごとの指示 | Custom prompt | |
| 生成する・止める | Generate / Stop | |
| 下書きを使う | Use this draft（直したときは「Use this revision」） | 説明の欄に入れるだけ。保存は「Save」 |
| 新しく書く・今の説明を直す | New draft / Revise description（ボタンは「Generate」「Revise」） | |
| LLM の接続先 | LLM server（確認は「Test connection」） | |

## 3. 画面の一覧と移り方

```mermaid
flowchart LR
  S1["S1 Sync groups<br/>（起動時の画面）"]
  S2["S2 Group status"]
  S3["S3 Differences"]
  S4["S4 File details"]
  S5["S5 Review"]
  S6["S6 Progress / Result"]
  BG(("裏で実行<br/>Scan・Verify"))

  S1 -->|グループを選ぶ| S2
  S1 -->|View differences| S3
  S2 -->|Scan・Verify| BG
  S2 -->|View differences| S3
  S3 -->|行を選ぶ| S4
  S3 -->|Review| S5
  S5 -->|Back| S3
  S5 -->|Run| S6
  S6 -->|Rescan and view differences| S3
  S2 -->|Files| S12["S12 Files"]
  S3 -->|Files| S12

  subgraph MENU["左のメニューからいつでも開ける画面"]
    direction TB
    S7["S7 Trash"]
    S8["S8 History"]
    S9["S9 Exclusions"]
    S10["S10 Drives"]
    S11["S11 Settings"]
  end
```

| 番号 | 画面（表記） | 主な役割 | 要件 |
| :--- | :--- | :--- | :--- |
| S1 | Sync groups | 全グループの状態をひと目で見る | 9 の 1 |
| S2 | Group status | 同期先ごとの接続・スキャンの状態を見て、スキャンを始める | 4、5、6.5 |
| S3 | Differences | ファイルごとの差分を見て、揃え方を選ぶ | 6、7.1 |
| S4 | File details | 1 ファイルの同期先ごとの情報とプレビュー（S3 の右側に開く） | 7.1 の 4 |
| S5 | Review | 何がどこで起きるかを確かめて実行する | 7.2 |
| S6 | Progress / Result | 進み具合と、失敗の一覧 | 7.2 |
| S7 | Trash | 退避したファイルを元に戻す・完全に消す | 7.3 |
| S8 | History | 過去の実行の内容 | 7.2 の 11 |
| S9 | Exclusions | 同期対象外と保留の記憶の確認と解除 | 6.6 |
| S10 | Drives | Windows 側のドライブのマウントと解除 | 4.1 |
| S11 | Settings | 同期グループと同期先の登録・編集 | 4 |
| S12 | Files | ファイルを見て回り、★・説明・タグを付ける | 13 |

## 4. 共通のレイアウト

```mermaid
block-beta
  columns 5
  logo["filemanager"] space:2 task["Activity<br/>e.g. Scanning Photos / OneDrive 42%"]:2
  menu["Files<br/>　Photos<br/>　Videos<br/>Sync groups<br/>Trash<br/>History<br/>Exclusions<br/>Drives<br/>Settings"] main["各画面の内容"]:4
```

- **左のメニュー**: いちばん上に「Files」を置き（Sync groups などと同じ段）、その下に字下げして同期グループの名前を並べる。押すとそのグループの S12 Files を開く（ふだんはファイルを見ることが多いため）。「Files」を押すと、グループの一覧を畳む・開く（右端の ▾/▸。文字の始まりはほかの項目と揃える。状態はブラウザに覚えておく）。畳んでいる間に Files を開いていれば、「Files」を選ばれた色にする。グループの一覧は、Sync groups か Settings を開いたときに読み直す

- **処理中の表示（Activity）**: 実行中の処理（スキャン、ハッシュの計算、同期、マウント）を画面上部に出す。押すと一覧が開き、それぞれの進み具合と「Cancel」ボタンを見られる
- **通知**: 処理が終わったら、画面の右下に短く知らせる（例: 「Scan completed: Photos / OneDrive」）。失敗したときは、閉じるまで残す

## 5. 各画面

### S1. Sync groups

```mermaid
block-beta
  columns 4
  title["Sync groups"]:3 add["+ New group"]
  block:g1:4
    columns 4
    g1name["Photos"] g1diff["128 differences"] g1sync["Last synced 2026-11-20 21:05"]:2
    g1list["Locations<br/>Location・Status・Last scan・Files・Size"]:4
    space:2 g1scan["Scan all"] g1show["View differences"]
  end
  block:g2:4
    columns 4
    g2name["Videos"] g2rest["（Photos と同じ構成）"]:3
  end
```

同期先の一覧の表示例:

| Location | Status | Last scan | Files | Size |
| :--- | :--- | :--- | ---: | ---: |
| Local | ● Connected | 2026-11-22 09:10 | 52,310 | 412 GB |
| OneDrive | ● Connected | 2026-11-22 09:12 | 52,301 | 411 GB |
| Google Drive | ● Connected | 2026-11-21 22:40 ⚠ Outdated | 52,288 | 410 GB |
| External HDD | ○ Not connected | 2026-11-15 20:00 | 52,100 | 409 GB |

- 「⚠ Outdated」: 前回の同期より後にスキャンしていない（要件 6.1 の注記）
- 「Not connected」の判定は要件 6.5 の 1 に従う
- グループの名前を押すと S2 へ、「View differences」で S3 へ移る
- 「Scan all」は、接続中の同期先だけをスキャンする
- 各行の「Scan」で、その同期先だけをスキャンする。実行中は「Cancel」に変わる。接続されていない同期先では押せない（2026-11-23 追加）

### S2. Group status

S1 の 1 グループ分を詳しくした画面。

```mermaid
block-beta
  columns 4
  title["Photos"]:2 settings["Settings"] show["View differences"]
  members["Locations<br/>Priority・Name・Path・Status・Hashing"]:4
  warn["急な減少の警告（該当するときだけ）"]:4
  detail["選んだ同期先の状態<br/>Last scan・Files・Size・Online-only<br/>Hashed・Likely identical・Unreadable・Trash"]:4
  space:2 scan["Scan"] verify["Verify..."]
```

同期先の一覧の表示例:

| Priority | Name | Path | Status | Hashing |
| :---: | :--- | :--- | :--- | :--- |
| 1 | Local | `/mnt/c/Users/<ユーザー名>/Pictures` | ● Connected | On scan |
| 2 | OneDrive | `/mnt/c/Users/<ユーザー名>/OneDrive/Photos` | ● Connected | On demand |
| 3 | Google Drive | `/mnt/g/My Drive/Photos` | ● Connected | On demand |
| 4 | External HDD | `/mnt/e/Photos` | ○ Not connected → [Open Drives] | On scan |

選んだ同期先の状態の表示例（OneDrive）:

| Item | Value |
| :--- | :--- |
| Last scan | 2026-11-22 09:12 (took 4 min) |
| Files | 52,301 (−3 since last scan) |
| Size | 411 GB |
| Online-only | 31,200 files / 250 GB |
| Hashed | 88,851 / 120,301 files (74%) [Compute remaining hashes] |
| Likely identical | 30,980 files |
| Unreadable | 2 files [View] |
| Trash | 1.2 GB [Open] |

- 未接続の同期先には、原因の候補と次の操作を示す。外付け HDD や Google ドライブなら「Open Drives」（S10）、パスが変わった可能性があるなら「Find location」
- **急な減少の警告**（要件 6.5 の 4）: スキャン後にファイル数か容量が 1 割以上減っていたら、次のように表示する
  - 文言の例: 「⚠ 6,200 files (12%) fewer than the last scan. Check for unreadable folders or mount problems. Deletions will not be detected from this location until you confirm.」
  - ボタン: 「View missing files」「Confirm, this is expected」
- **フォルダー単位のスキャン**（要件 5 の 1）: 選んだ同期先の状態の下に「Folders」を置く。「Show folders」を押すと、ルート直下のフォルダーの一覧を出す。各行に「Scan」を置き、そのフォルダーだけをスキャンする
  - ルート直下のファイルは、ルート全体のスキャンでだけ更新されることを一覧の下に示す（例: 「12 files directly in the root are updated only by a full scan.」）

  | Folder | Files | Size | Last scan | |
  | :--- | ---: | ---: | :--- | :--- |
  | 2023 | 18,204 | 140 GB | 2026-11-01 10:00 | [Scan] |
  | 2024 | 20,310 | 160 GB | 2026-11-01 10:00 | [Scan] |
  | 2025 | 13,780 | 110 GB | 2026-11-24 09:30 | [Scan] |

- **Verify**: フォルダーを選んで、ハッシュを計算し直して DB と照合する（要件 5 の 4）。始める前に件数と合計容量、ダウンロードが要りそうな量を示す

### S3. Differences

この画面が中心となる。

```mermaid
block-beta
  columns 4
  title["Photos / Differences"]:2 offline["⚠ 未接続の同期先の案内<br/>e.g. External HDD is not connected and is excluded from comparison"]:2
  hash["ⓘ ハッシュ計算の案内<br/>e.g. 12 files (3.4 GB) need hashing to compare → Compute hashes"]:4
  filter["状態ごとの件数と絞り込み<br/>All・New・Deleted・Moved・Conflict・Case mismatch・Needs hash<br/>Show identical・Show excluded and snoozed・Not hashed only・Filter by path"]:4
  tree["Folders<br/>フォルダーごとの<br/>未解決の件数"] list["差分の一覧<br/>Status・Path・同期先ごとのセル・Action<br/>（行を押すと右側に S4 が開く）"]:3
  selected["3 selected<br/>Change action"]:2 total["Copy 80 / Trash 21 / Move 6"] go["Review"]
```

差分の一覧の表示例:

| Status | Path | Local | OneDrive | Google Drive | Action |
| :--- | :--- | :--- | :--- | :--- | :--- |
| New | `2026/11/IMG_0012.jpg` | ● 3.1 MB | ✕ | ✕ | Copy from Local ▾ |
| Deleted | `2026/10/IMG_0890.jpg` | ✕ | ● | ● | Move to trash ▾ |
| Conflict | `2026/09/edit.psd` | ▲ 11-20 ★ | ▲ 11-02 | ▲ 11-02 | Copy from Local ▾ |
| 　 | Reason: Only Local has changed since the last sync | | | | |
| Moved | `Travel/a.jpg` → `2025/a.jpg` | → Moved | ● | ● | Apply move ▾ |

#### 一覧の行

- 1 行が 1 ファイル（移動は移動前と移動後を 1 行にまとめる）
- 列は、Status、Path、同期先ごとのセル、Action
- 同期先の列は優先順位の順に並べる。未接続の同期先は、列を薄くして「Not connected」とだけ表示する
- 既定の揃え方の理由（要件 7.1 の 3）は、行の下に小さく表示する（例: 「Reason: Deleted on OneDrive only」「Reason: Google Drive has the newest version」）。表示するかどうかは切り替えられる
- 行を押すと、右側に S4（File details）が開く

#### 同期先のセルの記号

| 記号 | 表記（ツールチップ） | 意味 |
| :--- | :--- | :--- |
| ● | Present | ある（ほかと同じ中身） |
| ◐ | Likely identical | ある（推定一致。ハッシュでは確かめていない） |
| ▲ | Different | ある（ほかと中身が違う）。最も新しい版に ★（Newest）を付ける |
| ✕ | Missing | ない |
| ☁ | Online-only | ある（未ダウンロード。OneDrive のみ判別できる） |
| ? | Unreadable | 読めない、または状態が不明 |
| ─ | Not connected | 未接続のため判定外 |
| ○ | Not kept here | 一部だけを持つ同期先にない。配らず、削除の根拠にもしない（要件 4 の 7） |

- セルにはサイズと最終更新日時を短く表示する。ほかの同期先と値が違うところは強調する
- ハッシュを計算していないファイルは、セルに小さな灰色の文字「unhashed」を添える（ツールチップ: 「Hash not computed yet」）。● と ◐ のどちらにも付きうる
- 「更新日時のずれ」（要件 6.2）は、● に小さな印を付けて示す（ツールチップ: 「Same content, different modified time」）。セルには日時も出す
- 更新日時だけが違う一致の行があるときは、一覧の上に件数と「Show them」を出す。押すと「Show identical」と「Modified time differs only」で、その行だけに絞る
- 元にする同期先の決まり（要件 6.7）でコピーすると決めた行があるときは、一覧の上に件数とパターンと「Apply rules (N)...」を出す。押すと、その行だけにチェックを付け（変えた揃え方は既定に戻す）、S5 を開く。決まりで決めた行の理由は「Rule: .picasa.ini comes from Local」とする

#### 状態の絞り込み

- 状態ごとの件数を常に表示する。押すとその状態だけに絞る
- 「Identical」「Excluded」「Snoozed」は、既定では表示しない（要件 6.6 の 3）
- 「Not hashed only」を選ぶと、どこかの同期先でハッシュを計算していないファイルだけに絞る
- 左のフォルダーの階層は、フォルダーごとの未解決の件数を表示する。フォルダーを押すと、その配下に絞る
  - 差分のないフォルダーもグレーで出す。開いた階層ごとに、接続中の同期先のディスクと記録を合わせた一覧を読む。記録にないフォルダー（まだスキャンしていない）は斜体で「Not scanned」と出す（2026-12-23 追加）
  - 行にマウスを乗せると「⟳」が出る。押すと、そのフォルダーの中を、接続中の同期先すべてでスキャンする（要件 5 の 1）。スキャン中はくるくる回る印を出し、終わると差分を読み直す
  - 画面上部の「Scan <フォルダー名>」も同じ。フォルダーを選んでいないときは「Scan all」（すべての同期先の全体のスキャン）

#### 揃え方の選び方

行ごとの「Action」から選ぶ。状態ごとに選べるものは次のとおり。

| Status | 選べる Action（太字が既定） |
| :--- | :--- |
| New | **Copy from ...**（複数にあるときはどこから配るかも選ぶ）、Move to trash everywhere、Skip、Snooze until changed、Exclude |
| Deleted | **Move to trash**、Restore from ...（残っている同期先から配り直す）、Skip、Snooze until changed、Exclude |
| Moved | **Apply move**、Keep both（移動前のパスにも配る）、Skip、Snooze until changed |
| Conflict | **Copy from ...**（既定の版。どの同期先の版かを選べる）、Skip、Snooze until changed、Exclude |
| Case mismatch | **Rename to match ...**（優先順位が最も高い同期先の名前）、Choose name...、Skip、Snooze until changed |
| Identical（更新日時だけが違う） | **Set modified time from ...**（最も古い日時の同期先）、Skip。中身はコピーせず、更新日時だけを書き換える（2026-12-06 追加） |
| Needs hash | **Skip**（ハッシュを計算すると、ほかの状態に変わる）、Copy from ...（比べずに、選んだ同期先の版で揃える。中身が同じか分からない版は上書きし、元の版は退避する。2026-11-28 追加） |

- 各行の先頭にチェックを置く。「Review」で実行するのは、チェックを付けた行だけ（一部の行だけを個別に同期できる）。Action のプルダウンの既定は判定した揃え方で、変えるとその行にチェックが付く（2026-11-27 追加）
- 複数の行を選び、「Change action」で一度に変えられる。選んだ行に合わない揃え方は、その行だけ変えない（未実装。フォルダー単位でまとめて選ぶ方法と合わせて検討中）
- フォルダーの階層で右クリックすると、「Exclude this folder」を選べる
- 既定から変えた行には印を付ける。「Reset to default」も選べる

#### 画面の下の帯

- 選んだ揃え方を合計した件数（Copy / Trash / Move）を常に表示する
- 「Review」で S5 へ移る（S5 は S3 の上に重ねて開く）。チェックを付けた行に「Skip」以外が 1 件もなければ押せない
- 「Snooze until changed」「Exclude」だけを選んだ場合は、ファイルの操作がないので S5 を通さずに登録する

```mermaid
flowchart TD
  A["Review を押す"] --> B{"Copy・Trash・Move が<br/>1 件以上あるか"}
  B -->|ある| C["S5 Review へ"]
  B -->|ない| D{"Snooze・Exclude が<br/>1 件以上あるか"}
  D -->|ある| E["その場で登録する<br/>（ファイルは操作しない）"]
  D -->|ない| F["ボタンは押せない"]
```

#### 除外したファイル

- 一覧の上の件数の横に「N excluded on <同期先>」と出す。マウスを重ねると、使った除外パターンが出る（要件 4 の 6）

#### ハッシュ計算の案内

- ハッシュを計算しないと判定できないファイルがあるときは、一覧の上に件数と合計容量を表示する（要件 6.2）
- 案内の「Compute hashes...」で Needs hash の行すべてを、画面の下の帯の「Compute hashes (N)」でチェックを付けた行のうちハッシュ未計算のファイルを計算する
- 始める前に確認のダイアログを出す: 同期先ごとの読む件数と容量、ダウンロードの見込み（OneDrive は未ダウンロードの件数と容量、Google ドライブは「Unknown (up to ...)」）
- OneDrive の未ダウンロードのファイルがあるときは「Free up space afterwards (OneDrive)」のチェックを出す（初期値はオン）。計算のあとで、元がオンラインのみだったファイルだけをオンラインのみに戻す。Windows の attrib.exe を呼べない環境では押せない
- 「Compute hashes」を押すと裏で計算を始め（Activity に「Hashing」と出る）、終わったら一覧を作り直す。読めなかった件数、スキャン後に変わっていた件数、オンラインのみに戻した件数を知らせる

### S4. File details

S3 の右側に開く。

```mermaid
block-beta
  columns 3
  list["S3 の差分の一覧<br/>（狭くなって左に残る）"]:2
  block:panel:1
    columns 1
    head["File name・Status・Reason"]
    values["同期先ごとの値<br/>Size・Modified・Hash・State"]
    base["Last synced の値"]
    preview["Preview<br/>同期先を選んで表示"]
    action["Action"]
  end
```

同期先ごとの値の表示例（`2026/09/edit.psd`、Status: Conflict、Needs review）:

| | Local ★ | OneDrive | Google Drive | Last synced |
| :--- | :--- | :--- | :--- | :--- |
| Size | **12,480,512** | 12,402,110 | 12,402,110 | 12,402,110 |
| Modified | **2026-11-20 21:04** | 2026-11-02 08:10 | 2026-11-02 08:10 | 2026-11-02 08:10 |
| Hash | **9f3a…c21e** | 41bd…7a09 | ─ (not hashed) | 41bd…7a09 |
| State | Present | Present (downloaded) | Likely identical | ─ |

- 値が違う箇所を強調する（要件 7.1 の 4）。ハッシュは押すと全体をコピーできる
- 前回の同期時点（Last synced）の値も並べ、どこが変わったかがわかるようにする
- **📂（Show in Explorer）**: 差分の一覧の各セルと、ファイルの詳細の同期先ごとに置く。押すと、サーバーが Windows の explorer.exe を起動し、ファイルがあればそれを選んだ状態でフォルダーを開く。その同期先にファイルがなければ、同じ相対パスのフォルダー（なければ、実在するところまで親をたどったフォルダー）を開く。開くのはサーバーを動かしている PC の画面（2026-12-13 追加）
- **Compare versions...**: 押すと、同期先ごとの版を横に並べたダイアログを開く（要件 6.8。2026-12-13 追加）
  - 上段に中身を出す。画像（JPEG、PNG、GIF、WebP、BMP、AVIF）は表示し、動画（MP4、MOV、WebM）は再生できる（途中へも飛べる）。`.picasa.ini` などのテキストは中身を並べ、ほかの版のどれかにない行を強調する
  - HEIC、RAW、AVI、MTS などブラウザーで表示できない形式は「This format cannot be shown in the browser. See the metadata below.」と出し、メタ情報だけを見せる。HEVC（H.265）の動画には「may not play in some browsers」と添える
  - 下段に主なメタ情報を表で並べる（Taken、Created、Camera、Lens、Dimensions、Orientation、Rotation、Duration、Codec、Exposure、Aperture、ISO、Focal length、GPS、Software、Format）。どこかの版にある項目だけを出し、版によって値が違う行を強調する
  - 中身が違う版には「version A」「version B」と添える（同じ文字の版は同じ中身）
  - OneDrive のオンラインのみのファイルは読まない。「☁ Online-only」と「Download to preview (12.3 MB)」を出し、押したときだけダウンロードする。ダウンロードしたものには「Downloaded for preview. It is set back to online-only when you close this.」と添える
  - ダイアログを閉じたとき（× か Esc、外側を押す）、またはページを閉じたときに、ダウンロードしたファイルをオンラインのみに戻す

### S5. Review

```mermaid
block-beta
  columns 4
  title["Review: Photos"]:4
  table["同期先ごとの操作<br/>Receive・Trash (deleted)・Trash (overwritten)・Move・Download"]:4
  warn["⚠ 大量の退避の警告（該当するときだけ）<br/>View files to be trashed<br/>□ I have reviewed the files to be trashed"]:4
  info["ⓘ 未接続の同期先の案内"]:4
  space:2 back["Back"] run["Run"]
```

同期先ごとの操作の表示例:

| Location | Receive | Trash (deleted) | Trash (overwritten) | Move | Download |
| :--- | :--- | ---: | ---: | ---: | :--- |
| Local | 12 files / 40 MB | 3 | 0 | 6 | ─ |
| OneDrive | 80 files / 310 MB | 21 | 9 | 6 | None |
| Google Drive | 80 files / 310 MB | 21 | 9 | 6 | Unknown (up to 120 MB) |
| External HDD | Not connected, skipped | | | | |

- 同期先ごとに、受け取るコピー（Receive）、退避（削除と上書きを分ける）、移動の件数と容量を示す（要件 7.2 の 1）
- **Download**: クラウドの版を配るときに、ダウンロードが要りそうな量を示す
  - OneDrive は未ダウンロードかどうかがわかるので、件数と容量で示す
  - Google ドライブはわからないので、「Unknown (up to ...)」とする
- 未接続の同期先は、次に接続したときに差分として出てくることを案内する（例: 「External HDD will be compared again when it is connected.」）

「Run」を押せる条件と、押したあとの確認は次のとおり（要件 6.5 の 7、7.2 の 2）。

```mermaid
flowchart TD
  A["S5 を開く"] --> B{"退避が 100 件以上<br/>または全体の 1 割以上か"}
  B -->|はい| C["警告を表示<br/>チェックを入れるまで<br/>Run を押せない"]
  B -->|いいえ| D["Run を押せる"]
  C -->|チェックを入れる| D
  D -->|Run| E{"関係する同期先が<br/>すべて接続中か"}
  E -->|はい| F["S6 Progress / Result へ"]
  E -->|いいえ| G["実行せず S5 で知らせる"]
```

### S6. Progress / Result

```mermaid
block-beta
  columns 4
  title["Syncing: Photos"]:3 stop["Cancel"]
  progress["全体の進み具合<br/>e.g. 58%　62 / 107 files　180 MB / 310 MB"]:4
  current["今の処理<br/>e.g. Copying to OneDrive: 2026/11/IMG_0040.jpg"]:3 failed["2 failed"]
  result["結果（終わったあと）<br/>Succeeded・Failed・Needs rescan の件数と一覧"]:4
  retry["Retry failed"]:2 rescan["Rescan and view differences"] log["View history"]
```

結果の表示例:

| Result | Path | Details |
| :--- | :--- | :--- |
| Failed | `2026/10/IMG_0101.jpg` | Cannot read from Google Drive (possibly offline) |
| Failed | `2026/10/IMG_0102.jpg` | Cannot read from Google Drive (possibly offline) |
| Needs rescan | `2026/11/memo.txt` | Skipped: modified on Local after the scan |

- 「Cancel」は、処理中のファイルが終わった時点で止める（要件 7.2 の 9）
- 画面を移っても処理は続き、上部の「Activity」から戻ってこられる

### S7. Trash

```mermaid
block-beta
  columns 4
  title["Trash"] group["Sync group ▾"] member["Location ▾"] reason["Reason ▾"]
  list["退避したファイルの一覧<br/>Trashed at・Location・Original path・Reason・Size"]:4
  total["同期先ごとの合計容量"]:4
  restore["Restore"] purge["Delete permanently"] old["Delete items older than..."]:2
```

退避したファイルの一覧の表示例:

| Trashed at | Location | Original path | Reason | Size |
| :--- | :--- | :--- | :--- | ---: |
| 2026-11-22 10:05 | OneDrive | `2026/10/IMG_0890.jpg` | Deleted | 3.0 MB |
| 2026-11-22 10:05 | OneDrive | `2026/09/edit.psd` | Overwritten | 12 MB |

- 「Restore」で元のパスに別のファイルがあるときは、どうするかを確認する（要件 7.3 の 2）

  ```mermaid
  flowchart TD
    A["Restore を押す"] --> B{"元のパスに<br/>別のファイルがあるか"}
    B -->|ない| C["元のパスへ戻す"]
    B -->|ある| D{"どうするか選ぶ"}
    D -->|Trash current file and restore| E["今のファイルを退避し<br/>元のパスへ戻す"]
    D -->|Restore with a new name| F["名前を変えて戻す"]
    D -->|Cancel| G["何もしない"]
    C --> H["次の差分の判定で<br/>New として出てくる"]
    E --> H
    F --> H
  ```

- 「Delete permanently」は、件数と合計容量を示して確認する。消したファイルは戻せないことを明記する（例: 「This cannot be undone.」）（要件 7.3 の 3）

### S8. History

- 実行の一覧（日時、同期グループ、成功・失敗の件数、かかった時間）
- 1 件を開くと、ファイルごとの操作と結果を表示する。状態と同期先で絞り込める

### S9. Exclusions

```mermaid
block-beta
  columns 4
  title["Exclusions"] group["Sync group ▾"] kind["Type ▾"] showOff["□ Show removed"]
  list["登録の一覧<br/>Type・Target・Added・Details"]:4
  add["Add exclude pattern"] space:2 off["Remove selected"]
```

登録の一覧の表示例:

| Type | Target | Added | Details |
| :--- | :--- | :--- | :--- |
| Exclude pattern | `*.gdoc` | (default) | ─ |
| Excluded | `Work in progress/` | 2026-11-20 21:00 | Folder |
| Snoozed | `2026/09/edit.psd` | 2026-11-22 10:00 | At snooze: Local 12.4 MB, OneDrive 12.4 MB ...<br/>⚠ Changed since snoozed (shown in Differences again) |

- 保留の記憶（Snoozed）は、登録した時点の状態を表示する。その後に変化があって差分に戻ったものは、その旨を表示する
- 解除すると、次の差分の判定から通常どおり扱う

### S10. Drives

```mermaid
block-beta
  columns 4
  title["Drives (Windows)"]:3 refresh["Refresh"]
  list["ドライブの一覧<br/>Drive・Volume label・Mount point・Status・Action"]:4
  drive["Drive ▾"] path["Mount point /mnt/e"]:2 mount["Mount"]
```

ドライブの一覧の表示例:

| Drive | Volume label | Mount point | Status | Action |
| :--- | :--- | :--- | :--- | :--- |
| C: | Windows | `/mnt/c` | ● Mounted | ─ |
| E: | BACKUP_HDD | ─ | ○ Not mounted | [Mount] |
| G: | Google Drive | `/mnt/g` | ● Mounted | [Unmount] |

- マウント先の初期値は `/mnt/<小文字のドライブ文字>`。入力は `/mnt/` の直下だけを受け付ける（要件 4.1 の 5）
- `sudoers` が未設定でマウントできないときは、エラーとともに加える行を示す。画面の下の「Setup: allow Mount and Unmount without a password」を開くと、ドライブごとの `sudoers` の行と手順（`sudo mkdir`、`sudo visudo -f /etc/sudoers.d/filemanager`）を示す
- 「Locations」の列に、そのドライブの上にある同期先を示す。処理中の同期先があるときは解除できない
- C: など、WSL が自動でマウントしているドライブには「Unmount」ボタンを出さない
- スキャンや同期を実行中のドライブは解除できない（要件 4.1 の 3）

### S11. Settings

#### 同期グループの編集

```mermaid
block-beta
  columns 4
  title["Edit sync group: Photos"]:4
  name["Name"] nameInput["Photos"]:3
  members["Locations（上ほど優先、≡ をつかんで並べ替え）<br/>Name・Path・Hashing ▾・Keeps ▾・Remove<br/>Primary location ▾"]:4
  rules["Source rules<br/>Pattern・Always from ▾・Remove、+ Add"]:4
  prompts["Prompts<br/>Name・File types・Prompt・↑ ↓・Edit・Remove、+ Add prompt"]:4
  addMember["+ Add location"] patterns["Exclude patterns are edited<br/>on the Exclusions page"]:3
  space:2 delete["Delete group"] save["Save"]
```

- 「≡」をつかんで並べ替え、優先順位を変える
- 「Remove」「Delete group」は登録の解除だけで、ファイルや DB は消さないことを確認画面に明記する（例: 「Files and the database in this location will not be deleted.」）（要件 4 の 5）
- 「Keeps」は「All files」か「Some files (send only)」を選ぶ（要件 4 の 7）。見出しのツールチップで動きを説明する。同期先を追加するフォームでも、「Check」のあとに Hashing と並べて選べる（パスの更新のときは出さない。2026-12-23 追加）
- 同期先の表の下の「Primary location ▾」で、内容の不一致の既定にする同期先を選ぶ（要件 6.3 の 3）
- 「Source rules」で、ファイル名のパターン（例: `.picasa.ini`）と元にする同期先を登録する（要件 6.7）。パターンに `/` は使えない

#### 同期先の追加

```mermaid
block-beta
  columns 4
  title["Add location"]:4
  label["Name"] labelInput["OneDrive"]:3
  pathLabel["Path"] pathInput["/mnt/c/Users/user/OneDrive/Photos"]:2 check["Check"]
  result["確かめた結果<br/>✓ Directory exists and is writable<br/>✓ No .filemanager.sqlite found. A new location will be created.<br/>ⓘ This looks like a OneDrive folder. Hashing is set to On demand."]:4
  space:2 cancel["Cancel"] ok["Add"]
```

「Check」を押したときの判定は次のとおり（要件 4 の 4、5 の 4）。

```mermaid
flowchart TD
  A["Check を押す"] --> B{"ディレクトリがあり<br/>読み書きできるか"}
  B -->|いいえ| X["追加できない<br/>理由を示す"]
  B -->|はい| C{".filemanager.sqlite が<br/>あるか"}
  C -->|ない| D["新しい同期先として作る"]
  C -->|あり、このグループの同期先| E["パスの更新として扱う"]
  C -->|あり、別のグループの同期先| X
  D --> F{"OneDrive や<br/>Google ドライブの中か"}
  E --> F
  F -->|はい| G["Hashing の初期値を<br/>On demand にする"]
  F -->|いいえ| H["Hashing の初期値を<br/>On scan にする"]
```

#### アプリの設定

- 「Viewer」の「Thumbnail folder」で、サムネイルのキャッシュを置くフォルダーを決める（要件 13.4）。空ならサムネイルを作らない。同期先の中は選べない
- 「LLM server」で、ローカルの LLM の接続先（Base URL）・Model・API key・Temperature・Timeout を決める（要件 13.5）。API key は画面に出さず、保存済みなら「(saved)」と出す。「Test connection」は保存した設定で `/models` を読み、モデルの一覧を出す。Base URL を空にして保存すると LLM の設定を消す

#### プロンプト（グループの編集）

- グループの編集の「Prompts」で、説明の下書きのプロンプトを登録する（要件 13.5）。1 件は Name・File types（拡張子。空ならすべて）・Prompt（指示）
- 登録していなければ既定の「Photo」「Document」を出す。どれかを直すと、そのグループ用の一覧として保存する。「Use built-in prompts」で既定に戻す
- ↑ ↓ で並び順を変える。ファイルの詳細では、File types が合うもの、すべてが対象のもの、その他の順に出す

### S12. Files

```mermaid
block-beta
  columns 6
  title["Photos / Files　　[Scan 05] [Differences] [Group status]<br/>[Favorites only] [Search…]"]:6
  tree["フォルダーの階層<br/>All folders<br/>▸ 2025<br/>▾ 2026<br/>　 05"]:1
  grid["一覧（サムネイル）<br/>★ 説明あり ✎ の印<br/>□ □ □ □<br/>□ □ □ □"]:3
  detail["詳細<br/>大きな表示<br/>撮影日時・カメラ・大きさ<br/>☆ Favorite<br/>Description（複数行）<br/>Tags<br/>Generate with AI…<br/>Save"]:2
```

- 左のメニューの「Files」の下のグループ名か、グループの状況（S2）と差分（S3）の画面上部の「Files」から開く。URL は `#/groups/<ID>/files`
- スキャンは差分の画面と同じ操作でできる（要件 5 の 1）。画面上部のボタンは、フォルダーを選んでいれば「Scan <フォルダー名>」（そのフォルダーを接続中の同期先すべてで）、選んでいなければ「Scan all」。フォルダーの階層の行にマウスを乗せると「⟳」が出て、そのフォルダーをスキャンする。スキャン中はくるくる回る印を出し、終わると一覧とフォルダーの階層を読み直す。まだスキャンしていないフォルダーは斜体で「Not scanned」と出す
- 左のフォルダーの階層は、差分の画面と同じ一覧（ディスクと記録を合わせたもの）。フォルダーを選ぶと、その直下のファイルを出す。「Favorites only」では、選んだフォルダーの下のすべての階層から★の付いたものを出す
- 一覧は、写真や PDF はサムネイル（要件 13.4。オンラインのみのファイルもダウンロードせずに作る）、作れなければ、ブラウザーで表示できる画像は元の画像、それ以外は種類の印。★ と、説明があることを示す ✎ を重ねて出す。表示に使う版は Primary を優先し、なければ中身が手元にある同期先の版（要件 13.3）
- 詳細の大きな表示: ブラウザーで表示できる画像は元の画像、HEIC などは Windows で縮小した JPEG、オンラインのみの画像はサムネイル（ダウンロードしない）。押すと別のタブで開く
- 詳細で ★ を押すとすぐ保存する。説明とタグは「Save」で保存する。保存すると、接続中のすべての同期先の DB に書く（要件 13.2）。保存していない変更があるまま別のファイルを選ぶと確かめる
- 説明のあとに中身が変わったファイルは「The file changed after this description was written」と出す
- キーボード: ← → で前後のファイル、F で ★ の付け外し
- 「Generate with AI…」で、下書きの欄を開く（要件 13.5。動画は押せない）
  - 「New draft」（新しく書く）か「Revise description」（説明の欄の文を直す）を選ぶ。説明があれば、はじめは Revise。直すときは Custom prompt に直し方（「短く」など）を書く
  - Prompt を選び（前に使ったもの、なければ File types が合うもの）、必要なら Custom prompt にこのファイルだけの指示を書く。Prompt を「(Custom prompt only)」にすると指示だけで頼む
  - 「Generate」で LLM に頼み、返ってくる文字を少しずつ出す。考えている途中は「Thinking...」。「Stop」で止める
  - 終わったら「Use this draft」で説明の欄に入れ、★を付ける。直してから「Save」で保存する。説明の下に「Written by AI」「AI draft, edited」「Written by you」と出どころを出す
  - LLM を設定していなければ、Settings へのリンクを出す

## 6. 初めて使うときの流れ

```mermaid
flowchart TD
  A["S1 で + New group<br/>名前を入れる（例: Photos）"] --> B{"使う同期先が<br/>WSL から見えているか"}
  B -->|見えない<br/>外付け HDD や Google ドライブ| C["S10 Drives でマウントする"]
  C --> D
  B -->|見えている| D["S11 で同期先を 2 か所以上追加する"]
  D --> E["Scan all<br/>初回は時間がかかる"]
  E --> F["S3 で差分を見る<br/>初回は Deleted と Moved は出ず<br/>片方にしかないものは New になる"]
  F --> G["揃え方を確かめて実行する<br/>S5 → S6"]
```

- 初回は前回の同期状態がないため、「Deleted」と「Moved」は判定できない（要件 6.1）

## 7. 未決事項

1. **プレビューの対象**: 画像と動画以外（PDF など）もプレビューするか
2. **差分の一覧の並び順**: 初期値をパスの順にするか、状態の順（Conflict など要確認のものを上）にするか
3. **キーボード操作**: 一覧の移動や揃え方の変更をキーボードでできるようにするか
