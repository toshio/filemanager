# filemanager

写真・動画などのフォルダーが複数の保存場所（ローカル、OneDrive、Google ドライブ、外付け HDD）にあるとき、Web 画面で差分を確かめながら同じ内容に揃えるツール。WSL (Ubuntu) で動かし、ファイルを見て回って★・説明・タグを付ける機能（Files）もある。

## 構成

- `docs/requirements.md` : 要件定義（仕様の正本。実装前に確認する）
- `docs/ui.md` : 画面設計と、UI の用語の対訳表
- `src/server/` : サーバー（Node.js が TypeScript を直接実行。型の除去だけなので enum、namespace、引数プロパティなどは使えない）
- `src/web/` : 画面（React、esbuild でビルド）
- `src/shared/` : サーバーと画面で共有する型
- `scripts/` : 画面のビルド、パスワードのハッシュ、DB の戻し（restore-db）
- `test/` : テスト（node:test）
- `.claude/` : このプロジェクト専用の Claude Code の設定（権限など）
- `.container/web.json` : 開発用コンテナ（`/workspace`）の一覧ページ（http://localhost:8000/）に、このアプリへのリンクを載せる設定。ポートを変えたら直して `workspace-sync` を実行する

## よく使うコマンド

- 型チェック: `npm run typecheck`
- テスト: `npm test`
- 画面のビルド: `npm run build`（開発中は `npm run dev:web`）
- 起動: `npm start`（`FILEMANAGER_HOME` で config.json と data/ の場所を変えられる）
- 同期先の DB を予備から戻す: `npm run restore-db`（サーバーを止めてから。予備は `data/backups/`）

変更したら `npm run typecheck` と `npm test` を通す。

## 開発環境

- 開発は `/workspace` の開発用コンテナの中で行う。外部への通信は squid の許可リストにあるドメインだけ通る。403 になったら、勝手に回避しようとせずユーザーに許可リストへの追加を相談する
- 実行はコンテナ外（WSL (Ubuntu) の実機。systemd のサービス）で行う。コンテナ内は開発用で、定期実行や常駐サービスの仕組みは使わない

## ルール

- 言語は Node.js + TypeScript。画面は React
- 画面の表示（UI の文言）は英語。用語は `docs/ui.md` の対訳表に揃える。ドキュメント、ソース内のコメント、やりとりは日本語
- 仕様を変えたら `docs/requirements.md` と `docs/ui.md` も直す。使い方が変わるなら README.md も
- パッケージは `npm` で管理し、`package-lock.json` をコミットする（`npm install -g` は使わない）
- npm パッケージは必要最小限にする。今使っているのは react、react-dom、esbuild、typescript、@types/node、@types/react、@types/react-dom の 7 つだけ。Node.js の標準機能（node:sqlite、node:http、node:test など）で済むものは足さない。追加するときはユーザーに相談する
- インストール時スクリプトは許可しない（`package.json` の `allowScripts`）
- 秘密の値（API キーなど）はコードや CLAUDE.md に書かない。`config.json` と `.env` は Git の管理外
- 同期対象は `/mnt/c/...` などの Windows 側のドライブ（drvfs）になる前提で作る
  - 同期先へのコピーは `copyFileSync` ではなく `copyFileContents`（`src/server/fsutil.ts`）を使う（Google ドライブで EPERM になるため）
  - 元のファイル（写真など）の中身やメタデータ（Exif など）は書き換えない。説明などは各同期先の DB に置く
