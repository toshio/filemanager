import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ThumbnailCache, ThumbnailUnavailableError, type ImageSource } from "../src/server/thumbs/cache.ts";
import type { ImageResult, Imaging } from "../src/server/thumbs/windows.ts";
import { makeTempDir } from "./helpers/tmp.ts";

/** 呼ばれた回数を数える、作り物の画像の作り方 */
function fakeImaging(opts: { fail?: (abs: string) => boolean; delayMs?: number } = {}) {
  const calls: string[] = [];
  const make = async (op: string, abs: string, size: number): Promise<ImageResult> => {
    calls.push(`${op}:${path.basename(abs)}`);
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (opts.fail?.(abs)) throw new Error("GetImage failed (0x8004B200)");
    return { jpeg: Buffer.from(`${op}-${path.basename(abs)}-${size}`), width: size, height: size };
  };
  const imaging: Imaging = {
    thumbnail: (abs, size) => make("thumb", abs, size),
    resize: (abs, size) => make("resize", abs, size),
    close: () => undefined,
  };
  return { imaging, calls };
}

const src = (name: string, extra: Partial<ImageSource> = {}): ImageSource => ({
  abs: `/mnt/c/Photo/${name}`,
  groupId: "photos",
  key: name.toLowerCase(),
  size: 10,
  mtimeMs: 1000,
  ...extra,
});

test("サムネイル: 置き場所に保存して使い回す。ハッシュが同じなら別のパスでも同じもの", async () => {
  const dir = makeTempDir();
  const { imaging, calls } = fakeImaging();
  const cache = new ThumbnailCache(imaging, () => dir);
  const a = await cache.get(src("a.jpg", { hash: "abcd1234" }), "thumb");
  assert.equal(a.jpeg.toString(), "thumb-a.jpg-320");
  assert.equal(a.etag, "habcd1234-320");
  assert.ok(fs.existsSync(path.join(dir, "ab", "habcd1234-320.jpg")));
  await cache.get(src("copy-of-a.jpg", { hash: "abcd1234" }), "thumb");
  // 別の ThumbnailCache（再起動のあと）でも、置き場所から読む
  await new ThumbnailCache(imaging, () => dir).get(src("a.jpg", { hash: "abcd1234" }), "thumb");
  assert.deepEqual(calls, ["thumb:a.jpg"]);
  // 縮小画像は別のもの
  const large = await cache.get(src("a.jpg", { hash: "abcd1234" }), "large");
  assert.equal(large.jpeg.toString(), "resize-a.jpg-1536");
  // ハッシュがなければ、更新日時が変われば作り直す
  await cache.get(src("b.jpg"), "thumb");
  await cache.get(src("b.jpg", { mtimeMs: 2000 }), "thumb");
  assert.deepEqual(calls.slice(2), ["thumb:b.jpg", "thumb:b.jpg"]);
});

test("サムネイル: 同時に頼まれても 1 回だけ作る。作れなかったものはしばらく作り直さない", async () => {
  const { imaging, calls } = fakeImaging({ fail: (abs) => abs.endsWith(".txt"), delayMs: 10 });
  const cache = new ThumbnailCache(imaging, () => undefined); // 置き場所なし: メモリーに持つ
  const [x, y] = await Promise.all([cache.get(src("a.jpg"), "thumb"), cache.get(src("a.jpg"), "thumb")]);
  assert.equal(x.jpeg.toString(), y.jpeg.toString());
  await cache.get(src("a.jpg"), "thumb");
  assert.deepEqual(calls, ["thumb:a.jpg"]);
  await assert.rejects(cache.get(src("n.txt"), "thumb"), ThumbnailUnavailableError);
  await assert.rejects(cache.get(src("n.txt"), "thumb"), /8004B200/);
  assert.deepEqual(calls, ["thumb:a.jpg", "thumb:n.txt"]);
});

test("サムネイル: 頼んだ画面が要らなくなったものは作らない。Windows がなければ作れない", async () => {
  const { imaging, calls } = fakeImaging({ delayMs: 30 });
  const cache = new ThumbnailCache(imaging, () => undefined);
  const first = cache.get(src("1.jpg"), "thumb");
  const stop = new AbortController();
  const second = cache.get(src("2.jpg"), "thumb", stop.signal);
  stop.abort(); // 1.jpg を作っている間に、2.jpg は要らなくなった
  await first;
  await assert.rejects(second, /Cancelled/);
  assert.deepEqual(calls, ["thumb:1.jpg"]);
  await assert.rejects(new ThumbnailCache(undefined, () => undefined).get(src("a.jpg"), "thumb"), /only on Windows/);
});

test("サムネイル: 上限を超えたら古いものから消す", async () => {
  const dir = makeTempDir();
  const { imaging } = fakeImaging();
  const cache = new ThumbnailCache(imaging, () => dir, { limitBytes: 60 });
  for (let i = 0; i < 6; i++) {
    await cache.get(src(`${i}.jpg`, { hash: `ff${i}` }), "thumb");
    const f = path.join(dir, "ff", `hff${i}-320.jpg`);
    fs.utimesSync(f, 1000 + i, 1000 + i);
  }
  const r = cache.prune();
  assert.ok(r.bytes <= 54, String(r.bytes));
  assert.ok(r.removed > 0);
  // 新しいものは残る
  assert.ok(fs.existsSync(path.join(dir, "ff", "hff5-320.jpg")));
  assert.equal(fs.existsSync(path.join(dir, "ff", "hff0-320.jpg")), false);
});

test("PowerShell とのやりとり: 1 行ずつ頼み、@@ の行で受け取る。失敗は例外", async () => {
  const { windowsImaging } = await import("../src/server/thumbs/windows.ts");
  const dir = makeTempDir();
  const exe = path.join(dir, "powershell.exe");
  // 本物の代わり: 頼まれた id に、パスに fail が入っていれば失敗を、それ以外は "hi" の画像を返す
  fs.writeFileSync(
    exe,
    `#!/bin/sh
echo '@@ready'
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9]*\\).*/\\1/p')
  p=$(printf '%s' "$line" | sed -n 's/.*"path":"\\([^"]*\\)".*/\\1/p' | base64 -d)
  case "$p" in
    *fail*) echo "@@{\\"id\\":$id,\\"ok\\":false,\\"error\\":\\"GetImage failed\\"}" ;;
    *) echo "@@{\\"id\\":$id,\\"ok\\":true,\\"w\\":2,\\"h\\":1,\\"jpeg\\":\\"aGk=\\"}" ;;
  esac
done
`,
    { mode: 0o755 },
  );
  const im = windowsImaging(exe)!;
  try {
    const [a, b] = await Promise.all([im.thumbnail("/mnt/c/a.jpg", 320), im.resize("/mnt/c/写真/b.heic", 1536)]);
    assert.equal(a.jpeg.toString(), "hi");
    assert.deepEqual([b.width, b.height], [2, 1]);
    await assert.rejects(im.thumbnail("/mnt/c/fail.jpg", 320), /GetImage failed/);
    await assert.rejects(im.thumbnail("/home/x.jpg", 320), /Not on a Windows drive/);
    assert.equal((await im.thumbnail("/mnt/c/c.jpg", 320)).jpeg.toString(), "hi");
  } finally {
    im.close();
  }
  assert.equal(windowsImaging(path.join(dir, "none.exe")), undefined);
});
