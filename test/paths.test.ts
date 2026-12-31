import { test } from "node:test";
import assert from "node:assert/strict";
import {
  InvalidPathError,
  isAlwaysExcluded,
  normalizeRelPath,
  pathKey,
  resolveInRoot,
} from "../src/server/paths.ts";

test("normalizeRelPath: 区切りと Unicode をそろえる", () => {
  assert.equal(normalizeRelPath("a\\b\\c.jpg"), "a/b/c.jpg");
  // NFD の「が」→ NFC
  assert.equal(normalizeRelPath("か\u3099.jpg"), "が.jpg");
});

test("normalizeRelPath: ルートの外や不正な形を拒否する", () => {
  for (const bad of ["", "/etc/passwd", "C:/x", "c:\\x", "../x", "a/../../x", "a//b", "a/./b", "a/", "a\u0000b"]) {
    assert.throws(() => normalizeRelPath(bad), InvalidPathError, bad);
  }
});

test("resolveInRoot: ルートの外を指すパスは使えない", () => {
  assert.equal(resolveInRoot("/data/root", "a/b.jpg"), "/data/root/a/b.jpg");
  assert.throws(() => resolveInRoot("/data/root", "../root2/x"), InvalidPathError);
  assert.throws(() => resolveInRoot("/data/root", "a/../../x"), InvalidPathError);
});

test("pathKey: 大文字・小文字を区別しない", () => {
  assert.equal(pathKey("DCIM/IMG_0001.JPG"), pathKey("dcim/img_0001.jpg"));
});

test("isAlwaysExcluded: DB・退避フォルダー・一時ファイルを外す", () => {
  assert.equal(isAlwaysExcluded(".filemanager.sqlite"), true);
  assert.equal(isAlwaysExcluded(".filemanager.sqlite-journal"), true);
  assert.equal(isAlwaysExcluded(".FileManager.sqlite"), true);
  assert.equal(isAlwaysExcluded(".filemanager-trash"), true);
  assert.equal(isAlwaysExcluded(".filemanager-trash/2026/a.jpg"), true);
  assert.equal(isAlwaysExcluded("deep/dir/.filemanager-tmp-abc"), true);
  // ルート直下以外にある同名の DB は、ふつうのファイルとして扱う
  assert.equal(isAlwaysExcluded("sub/.filemanager.sqlite"), false);
  assert.equal(isAlwaysExcluded("photos/a.jpg"), false);
});
