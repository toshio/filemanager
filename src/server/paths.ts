// 同期先の中の相対パスの扱い。
// - 相対パスは常に "/" 区切り、Unicode は NFC にそろえる
// - Windows 側のドライブは大文字・小文字を区別しないため、突き合わせには小文字にしたキーを使う（要件 5 の 8）
// - 画面や DB から来た相対パスは、同期先のルートの外を指さないことを必ず確かめる（旧版の問題点への対策）

import path from "node:path";

/** 同期先のルートに置く DB のファイル名（要件 8.1） */
export const DB_FILENAME = ".filemanager.sqlite";
/** SQLite が書き込み中に作る作業用ファイル */
export const DB_JOURNAL_FILENAME = ".filemanager.sqlite-journal";
/** 退避フォルダー（要件 7.3） */
export const TRASH_DIRNAME = ".filemanager-trash";
/** 一時ファイルの名前の頭（要件 8.1）。どの階層にあってもスキャンから外す */
export const TEMP_PREFIX = ".filemanager-tmp-";

export class InvalidPathError extends Error {
  override name = "InvalidPathError";
}

/**
 * 相対パスを正規化する。不正なもの（絶対パス、".." を含む、空の要素、制御文字）は例外にする。
 * 戻り値は "/" 区切り・NFC で、先頭と末尾に "/" を付けない。
 */
export function normalizeRelPath(input: string): string {
  if (typeof input !== "string" || input.length === 0) {
    throw new InvalidPathError("Path is empty");
  }
  // NUL や制御文字はファイル名として扱わない
  if (/[\u0000-\u001f]/.test(input)) {
    throw new InvalidPathError("Path contains control characters");
  }
  const unified = input.replaceAll("\\", "/").normalize("NFC");
  if (unified.startsWith("/") || /^[A-Za-z]:/.test(unified)) {
    throw new InvalidPathError("Path must be relative");
  }
  const parts = unified.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") {
      throw new InvalidPathError(`Invalid path segment: "${part}"`);
    }
  }
  return parts.join("/");
}

/** 突き合わせ用のキー（NFC＋小文字） */
export function pathKey(relPath: string): string {
  return relPath.normalize("NFC").toLowerCase();
}

/**
 * 同期先のルートと相対パスから絶対パスを作る。ルートの外を指す場合は例外にする。
 * relPath は normalizeRelPath を通したものでなくてもよい（ここでも検査する）。
 */
export function resolveInRoot(root: string, relPath: string): string {
  const rel = normalizeRelPath(relPath);
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, rel);
  if (abs !== absRoot && !abs.startsWith(absRoot + path.sep)) {
    throw new InvalidPathError("Path points outside the location");
  }
  return abs;
}

/**
 * スキャンや同期の対象から常に外すもの（要件 4 の 6、8.1）。
 * DB・作業用ファイル・退避フォルダーはルート直下のものだけ、一時ファイルはどの階層でも外す。
 */
export function isAlwaysExcluded(relPath: string): boolean {
  const key = pathKey(relPath);
  if (key === DB_FILENAME || key === DB_JOURNAL_FILENAME) return true;
  if (key === TRASH_DIRNAME || key.startsWith(TRASH_DIRNAME + "/")) return true;
  const base = key.slice(key.lastIndexOf("/") + 1);
  return base.startsWith(TEMP_PREFIX);
}

/** 絶対パスとして使える形か（同期先の登録時の検査） */
export function isAbsolutePosixPath(p: string): boolean {
  return typeof p === "string" && p.startsWith("/") && !/[\u0000-\u001f]/.test(p);
}
