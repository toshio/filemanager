// 除外パターン（要件 4 の 6、6.6）。
// 当面は要件の初期値を固定で使う。同期グループごとに編集する画面と、同期先の DB（rules 表）への保存は、まだ作っていない。
//
// - パターンはファイル名（パスの最後の部分）に対して、大文字・小文字を区別せずに当てる。* は任意の文字列、? は任意の 1 文字
// - 除外は差分の判定で行う。スキャンでは記録するので、パターンを変えてもスキャンし直す必要はない
// - 除外したファイルは、どの同期先でも、差分の判定・配布・削除の反映に使わない。各同期先にあるものはそのまま残す

import { pathKey } from "./paths.ts";

export const DEFAULT_EXCLUDE_PATTERNS: readonly string[] = [
  // OS が作るファイル（Google ドライブでは各フォルダーに desktop.ini ができる）
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
  // Office の作業中のファイル
  "~$*",
  // Google ドキュメントなどのショートカット（本体はクラウドにあり、コピーしても意味がない）
  "*.gdoc",
  "*.gsheet",
  "*.gslides",
  "*.gdraw",
  "*.gform",
  "*.gsite",
  "*.gmap",
  "*.gtable",
  "*.gjam",
  "*.gscript",
];

function toRegExp(pattern: string): RegExp {
  const body = pathKey(pattern)
    .split("")
    .map((ch) => (ch === "*" ? ".*" : ch === "?" ? "." : ch.replace(/[\\^$.|+()[\]{}]/g, "\\$&")))
    .join("");
  return new RegExp(`^${body}$`, "s");
}

export class ExcludeMatcher {
  readonly patterns: readonly string[];
  readonly #res: RegExp[];

  constructor(patterns: readonly string[] = DEFAULT_EXCLUDE_PATTERNS) {
    this.patterns = patterns;
    this.#res = patterns.map(toRegExp);
  }

  /** 相対パス（またはキー）が除外の対象か */
  matches(relPath: string): boolean {
    const key = pathKey(relPath);
    const base = key.slice(key.lastIndexOf("/") + 1);
    return this.#res.some((re) => re.test(base));
  }
}

export const defaultExcludes = new ExcludeMatcher();
