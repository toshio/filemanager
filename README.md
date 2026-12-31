# filemanager

## 概要

写真・動画などの種類ごとに、複数の保存場所（ローカル PC、Google ドライブ、OneDrive、外付け HDD など）にあるディレクトリを、Web 画面で確認しながら同じ内容に揃えるツールです。

- 仕様: [docs/requirements.md](docs/requirements.md)
- 画面設計: [docs/ui.md](docs/ui.md)

## 必要なもの

- WSL（Ubuntu）
- Node.js 26 以上（`node --version` で確かめる）

## セットアップ

```sh
npm install
npm run build        # 画面をビルドする（dist/web に出力）
```

設定ファイル `config.json` は、初めて同期グループを作ったときに自動で作られます。待ち受けるポートを変えたいときは、`config.json` の `server.port` を変えてください（まだなければ `{"server": {"port": 3001}}` だけの `config.json` を作ってもかまいません）。

### 設定ファイルの例

[config.example.json](config.example.json) は、書き方の例です。同期グループと同期先は画面（Settings）から登録してください。画面から登録すると、同期先のルートに DB（`.filemanager.sqlite`）が作られ、ID が付きます。例をそのまま `config.json` にコピーしても、例の同期先には DB がないので「Not connected」になります。

| 項目 | 内容 |
| :--- | :--- |
| `server.host`、`server.port` | 待ち受けるアドレスとポート |
| `server.auth` | パスワードをかけるときのユーザー名とハッシュ（下の「パスワードをかける」）。例には入れていません |
| `groups[].id` | 同期グループの ID。画面の URL（`#/groups/<ID>`）に入ります。作るときに「ID (optional)」で指定でき、空なら UUID が付きます。英数字と `-` `_` だけ、64 文字まで。あとから config.json で書き換えても構いません（サーバーの再起動が要ります。古い URL のブックマークは開けなくなります） |
| `groups[].locations[]` | 同期先。並び順が優先順位です |
| `llm` | 説明の下書きに使う LLM。`baseUrl`（例: `http://localhost:1234/v1`）、`model`（空ならサーバーの既定）、`apiKey`（要らなければ書かない）、`temperature`（既定 0.3）、`timeoutSec`（既定 300）。画面では Settings の「LLM server」 |
| `groups[].prompts[]` | 説明の下書きのプロンプト。`name`、`system`（指示）、`extensions`（対象の拡張子。省けばすべて）。省けば既定の Photo・Document を使います。画面ではグループの編集の「Prompts」 |
| `backups` | 同期先の DB の予備（`data/backups/`）。`keep`（同期先ごとに残す数。既定 5。0 で取らない）、`intervalMinutes`（予備を取る間隔。既定 60）。書かなければ既定の値で取ります |
| `viewer.thumbnailDir` | サムネイルのキャッシュを置くフォルダー（絶対パス）。画面では Settings の「Thumbnail folder」。同期先の中は選べません。なければ作りません |
| `locations[].hashing` | ハッシュを計算するタイミング。`on-scan`（スキャン時）か `on-demand`（必要なときだけ。クラウド向け） |
| `locations[].partial` | `true` なら、一部だけを持つ（送るだけ）同期先です。例では Videos の Local。画面では「Keeps: Some files (send only)」 |
| `groups[].primary` | マスタの同期先の `id`。内容の不一致（conflict）では、どこで変わったかに関わらず、この同期先の版を既定にします。ほかの同期先で変わった版を上書きするときは Needs review の印が付きます。画面では「Primary location」 |
| `groups[].rules[]` | 元にする同期先の決まり。例では Photos の `.picasa.ini` をいつも Local から配ります。`source` は同期先の `id` です。画面では「Source rules」 |

`config.json` を手で直したときは、サーバーを起動し直してください。

## 起動

```sh
npm start
```

ブラウザー（Windows 側でもよい）で `http://localhost:3000/` を開きます。サーバーは `0.0.0.0`（すべてのアドレス）で待ち受けます。ほかの PC からの接続は Windows 側（ファイアウォールなど）で遮ってください。なお、画面は `localhost` で開く前提で、別の名前や IP アドレスで開くと拒否されます（悪意のあるサイトから操作されるのを防ぐため）。

止めるときは `Ctrl+C` を押します。止める前に、各同期先の DB（`.filemanager.sqlite`）を保存します。突然止まった場合も、次に起動したときに作業用のコピー（`data/work/`）から書き戻します。

## パスワードをかける（BASIC 認証）

第三者に画面を開かれないよう、ユーザー名とパスワードを 1 組だけ設定できます。

1. パスワードのハッシュを作ります。ユーザー名を引数に付けます（省くと `admin`）。パスワードは画面に出ないので、2 回入力します。

   ```sh
   npm run -s hash-password -- me
   ```

2. 出力された `"auth": {...}` を、`config.json` の `server` の中に足します。

   ```json
   {
     "server": {
       "host": "0.0.0.0",
       "port": 3000,
       "auth": {
         "user": "me",
         "passwordHash": "scrypt$16384$8$1$...$..."
       }
     },
     "groups": [...]
   }
   ```

3. サーバーを起動し直します。起動時のログに `Basic authentication: on` と出れば有効です。ブラウザーで開くと、ユーザー名とパスワードを聞かれます。

- `config.json` にはパスワードそのものではなく、ハッシュだけを書きます。パスワードを変えるときは、手順 1 からやり直します。やめるときは `auth` を消して起動し直します。
- 通信は HTTP のままなので、パスワードは暗号化されずに流れます。信頼できるネットワークの中で使ってください。
- ブラウザーは、一度入力したパスワードをブラウザーを閉じるまで覚えています。

## サービスとして動かす（systemd）

WSL の起動に合わせてサーバーを起動したいときは、[filemanager.service](filemanager.service) を systemd に登録します。サービスは起動のたびに画面をビルドし（`npm run build` と同じ）、そのあとでサーバーを起動します。

1. WSL で systemd が有効になっているか確かめます。`systemctl is-system-running` が `running` か `degraded` を返せば有効です。無効なら `/etc/wsl.conf` に次を書き、Windows 側で `wsl --shutdown` を実行してから WSL を開き直します。

   ```ini
   [boot]
   systemd=true
   ```

2. `npm install` を済ませたうえで、このリポジトリのディレクトリで次を実行します。ファイルの中の `@USER@`（ユーザー名）、`@DIR@`（このディレクトリ）、`@NODE@`（node の絶対パス）を置き換えて、`/etc/systemd/system/` に置きます。

   ```sh
   sed -e "s|@USER@|$(id -un)|g" -e "s|@DIR@|$PWD|g" -e "s|@NODE@|$(command -v node)|g" filemanager.service \
     | sudo tee /etc/systemd/system/filemanager.service
   ```

   node を nvm などで入れている場合は、node のパスにバージョンが入ります。node を入れ替えたら、この手順をやり直してください。

3. サービスを有効にして起動します。`npm start` で起動中のサーバーがあれば、先に止めておきます（2 つ同時には起動できません）。

   ```sh
   sudo systemctl daemon-reload
   sudo systemctl enable --now filemanager
   ```

よく使うコマンド:

| コマンド | 内容 |
| :--- | :--- |
| `systemctl status filemanager` | 動いているか確かめる |
| `journalctl -u filemanager -f` | ログを見る |
| `sudo systemctl restart filemanager` | 再起動する（`git pull` のあとなど。画面もビルドし直す） |
| `sudo systemctl stop filemanager` | 止める（DB を保存してから止まる） |
| `sudo systemctl disable --now filemanager` | 自動起動をやめて止める |
| `npm run restore-db` | 同期先の DB を予備から戻す（サーバーを止めてから。下の「同期先の DB の予備と戻し方」） |

補足:

- WSL を閉じると、しばらくして WSL ごと止まることがあります。そのときはサーバーも止まり（DB は保存されます）、次に WSL を開いたときにまた起動します。
- 「Drives」画面のマウント・解除は、サービスとして動かしても同じように使えます（`sudoers` に足した行のユーザーで動くため）。
- 差分の画面の 📂（Show in Explorer）を押しても Explorer が開かず、ログに `[explorer] ... still running after 5 s` と出るときは、WSL から Windows のプログラムを呼ぶ仕組み（interop）が止まっています。ターミナルで `/mnt/c/Windows/System32/cmd.exe /c echo hi` も返ってこなければ、Windows 側で `wsl --shutdown` を実行してから WSL を開き直してください。直後の 1 回目は 20 秒ほどかかることがあります。OneDrive をオンラインのみに戻す処理や、Drives 画面のドライブ名の表示も同じ仕組みを使っています。

## ファイルビューワ（Files）と説明

グループの状況・差分の画面の「Files」で、グループのファイルを見て回れます。写真はその場で表示され、★（お気に入り）・説明・タグを付けられます（F キーで★、← → で前後のファイル）。

- 説明は、接続中のすべての同期先の `.filemanager.sqlite` に同じものを書きます。どれか 1 か所が残っていれば失われません。つながっていなかった同期先には、次に開いたときに書き足します
- 元のファイル（Exif など）には書き込みません
- 同期先の DB への書き戻しは、編集が 10 秒止まってから行います
- 一覧のサムネイルは Windows の機能（エクスプローラーと同じもの）で作り、Settings の「Thumbnail folder」に保存します。OneDrive のオンラインのみのファイルも、ダウンロードせずにサムネイルになります。置き場所を決めていなければ、メモリーに少しだけ持ちます
- HEIC など、ブラウザーで表示できない画像は、Windows で JPEG に変換して大きく表示します

### AI による説明の下書き（Generate with AI）

ローカルの LLM（LM Studio や Ollama など、OpenAI と同じ形の API を持つもの）に、説明の下書きを作ってもらえます。画像を読めるモデル（Qwen2.5-VL、Gemma 3 など）を使ってください。

1. Settings の「LLM server」で Base URL（例: LM Studio なら `http://localhost:1234/v1`。WSL から Windows 側の LM Studio につなぐときは、LM Studio の「Serve on Local Network」を入れ、Windows の IP アドレスを使うことがあります）を入れて保存し、「Test connection」で確かめます
2. 必要ならグループの編集の「Prompts」でプロンプトを登録します（登録しなければ既定の Photo・Document を使います）
3. Files でファイルを選び、「Generate with AI...」→ Prompt を選び（Custom prompt にそのファイルだけの指示を足せます）→「Generate」
4. 出てきた文を「Use this draft」で説明の欄に入れ、直してから「Save」

すでに説明があるときは「Revise description」を選ぶと、説明の欄の文（保存前でも）を LLM に直してもらえます。Custom prompt に「もっと短く」「場所は鎌倉」のように直し方を書けます。書かなければ、画像と照らして誤りを直し、読みやすく整えます。

- LLM に送るのは、縮小した画像（長辺 1536 px。オンラインのみのファイルはサムネイル）、PDF などは 1 ページ目の画像、テキストは先頭の 16 KB と、パス・撮影日時・カメラ・位置・今の説明です。元のファイルは送らず、変えません
- API キーは config.json（Git の管理外）に保存し、画面には出しません

## 同期先の DB の予備と戻し方

各同期先の DB（`.filemanager.sqlite`。スキャンの記録、ハッシュ、前回の同期状態、説明など）は、アプリが置き換える前の版を自動で予備に残しています。DB が壊れたときは `restore-db` で予備の版に戻します。ファイル（写真など）そのものは予備の対象ではありません。

### 予備の取り方

- 置き場所: `data/backups/<同期先 ID>/`（Git の管理外）
- 同期先の DB を書き戻すときに、前の予備から 60 分以上経っていれば、置き換える前の版を写します。同期先ごとに新しいものから 5 個を残します
- 写したものは点検し（SQLite として壊れていないこと、同期先 ID とグループ ID があること）、だめなものは残しません
- 大きさは同期先の DB と同じです（写真が数万枚のグループで 1 個 60 MB ほど）。容量が気になるときは config.json の `backups` で変えます

```json
"backups": { "keep": 5, "intervalMinutes": 60 }
```

`keep` は同期先ごとに残す数（0 で取らない）、`intervalMinutes` は予備を取る間隔（分）です。変えたらサーバーを再起動します。

### 戻すとき

次のようなときに使います。

- Sync groups で同期先が「Database is missing required metadata」「failed the integrity check」などで接続されない
- 同期先の DB の中身がおかしい（スキャンしたはずの記録がない、など）

手順:

```sh
cd ~/claude/filemanager             # このリポジトリのディレクトリ
sudo systemctl stop filemanager      # 1. サーバーを止める（動いていると断ります）
npm run restore-db                   # 2. 同期先の ID と予備の数を確かめる
npm run restore-db -- <同期先 ID>    # 3. その同期先の予備の一覧（新しい順に番号が付く）
npm run restore-db -- <同期先 ID> 1  # 4. 番号を選んで戻す（1 がいちばん新しい）
sudo systemctl start filemanager     # 5. サーバーを起動する
```

6. 画面の Sync groups で、その同期先が Connected になっていることを確かめ、Scan します。予備を取ったあとに増えたり変わったりしたファイルを読み直すためです
7. Differences で、思わぬ差分（Deleted など）が出ていないか確かめてから同期します

予備が 1 つもないときは、`npm run restore-db -- <同期先 ID> new` で、同じ同期先 ID の空の DB を作り直せます。Scan すると記録が作り直され、前回の同期状態はほかの同期先の DB のものが使われます（ハッシュの計算はやり直しになります）。

### 補足

- 戻す前の DB と作業用のコピー（`data/work`）は `data/repair/` に移して残します。戻したあと問題なく使えていれば、`data/repair/` の中は消して構いません
- 戻すのは指定した同期先の DB だけです。ほかの同期先の DB と、ファイルはそのままです
- 説明（★・説明・タグ）は全同期先の DB に同じものを持たせているので、1 か所を古い版に戻しても、ほかの同期先にある新しい説明が書き足されます
- `npm start` で動かしているときは、そのターミナルで Ctrl+C で止めてから実行します。`FILEMANAGER_HOME` を付けて起動している場合は、`restore-db` にも同じものを付けます

## ドライブのマウント（Google ドライブ、外付け HDD）

画面の「Drives」で、Windows 側のドライブ（`G:` など）を WSL にマウント・解除できます。マウントには管理者権限が要りますが、アプリは管理者権限では動かしません。代わりに、決まったコマンドだけをパスワードなしで実行できるよう、`sudoers` に行を足しておきます。

1. マウント先のディレクトリを一度だけ作ります。

   ```sh
   sudo mkdir /mnt/g
   ```

2. `sudoers` に行を足します。足す行は「Drives」画面の「Setup」に、ドライブごとに表示されます。

   ```sh
   sudo visudo -f /etc/sudoers.d/filemanager
   ```

   例（ユーザー名 `me`、`uid`・`gid` が 1000、`G:` を `/mnt/g` にマウントする場合）:

   ```
   me ALL=(root) NOPASSWD: /usr/bin/mount -t drvfs G\: /mnt/g -o uid\=1000\,gid\=1000, /usr/bin/umount /mnt/g
   ```

   `sudoers` は、引数まで完全に一致するコマンドだけを許します。そのため、ほかのドライブ、ほかのオプション、ほかのマウント先では実行できません。`:`、`,`、`=` は `\` で打ち消して書きます。ドライブやマウント先を変えたときは、行も書き換えてください。

マウントするときは、ファイルの所有者がアプリを動かすユーザーになるよう、`uid` と `gid` を指定します。

## 開発

| コマンド | 内容 |
| :--- | :--- |
| `npm run dev:web` | 画面のソースの変更を見張り、ビルドし直す（ブラウザーは手動で再読み込み） |
| `npm run typecheck` | 型チェック |
| `npm test` | テスト |

## ファイル構成

```
.
├── src/
│   ├── server/          # サーバー（Node.js が TypeScript を直接実行する）
│   ├── web/             # 画面（React）
│   └── shared/          # サーバーと画面で共有する型
├── scripts/
│   ├── build-web.ts     # 画面のビルド（esbuild）
│   ├── restore-db.ts    # 同期先の DB を予備から戻す（npm run restore-db）
│   └── hash-password.ts # BASIC 認証のパスワードのハッシュを作る
├── test/                # テスト（node:test）
├── docs/                # 仕様と画面設計
├── config.example.json  # 設定ファイルのひな形
├── config.json          # 設定ファイル（Git の管理外）
├── LICENSE              # MIT License
└── data/                # Git の管理外
    ├── work/            # 同期先の DB の作業用のコピー
    ├── backups/         # 同期先の DB の予備（世代ごと）
    └── repair/          # restore-db で戻す前の DB
```

## ライセンス

[MIT License](LICENSE)
