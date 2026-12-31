import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { copyFileContents } from "../src/server/fsutil.ts";

test("copyFileContents はチャンクをまたぐ大きさのファイルも同じ内容でコピーし、既存のファイルは上書きする", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-fsutil-"));
  try {
    const src = path.join(dir, "src");
    const dest = path.join(dir, "dest");
    const data = Buffer.alloc(1024 * 1024 * 2 + 123);
    for (let i = 0; i < data.length; i++) data[i] = i % 251;
    fs.writeFileSync(src, data);
    fs.writeFileSync(dest, "old content that is longer than nothing");
    copyFileContents(src, dest);
    assert.deepEqual(fs.readFileSync(dest), data);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
