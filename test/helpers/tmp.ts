// テスト用の一時ディレクトリ。テストが終わったら消す。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

export function makeTempDir(prefix = "fm-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** ファイルを作る（親ディレクトリも作る）。mtime を指定できる */
export function writeFile(root: string, rel: string, content: string | Buffer, mtimeMs?: number): string {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  if (mtimeMs !== undefined) fs.utimesSync(abs, mtimeMs / 1000, mtimeMs / 1000);
  return abs;
}
