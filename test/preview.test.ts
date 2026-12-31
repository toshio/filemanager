import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { App } from "../src/server/app.ts";
import { registerPreviewRoutes } from "../src/server/api/preview.ts";
import { ConfigStore } from "../src/server/config.ts";
import { DiffService } from "../src/server/diff/load.ts";
import { Router, createAppServer } from "../src/server/http/server.ts";
import { JobManager } from "../src/server/jobs.ts";
import { LocationManager } from "../src/server/locations.ts";
import { PreviewDownloads } from "../src/server/preview/downloads.ts";
import { PreviewService } from "../src/server/preview/service.ts";
import { makeTempDir, writeFile } from "./helpers/tmp.ts";

const T0 = 1_700_000_000_000;

/** 中身を書かずに大きさだけを決めたファイル（使用ブロック数が 0 になる。OneDrive のオンラインのみに見立てる） */
function sparse(abs: string, size: number, mtimeMs: number): boolean {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const fd = fs.openSync(abs, "w");
  fs.ftruncateSync(fd, size);
  fs.closeSync(fd);
  fs.utimesSync(abs, mtimeMs / 1000, mtimeMs / 1000);
  return fs.statSync(abs).blocks === 0;
}

async function setup() {
  const base = makeTempDir();
  const mgr = new LocationManager(new ConfigStore(path.join(base, "config.json")), path.join(base, "data", "work"));
  const diffs = new DiffService(mgr);
  const jobs = new JobManager(mgr, { diffs });
  const freed: string[] = [];
  const downloads = new PreviewDownloads(path.join(base, "data", "preview-downloads.json"), async (abs) => {
    freed.push(path.basename(abs));
  });
  const preview = new PreviewService(diffs, downloads);
  const g = mgr.createGroup("Photos");
  const localRoot = path.join(base, "Local");
  const cloudRoot = path.join(base, "OneDrive");
  fs.mkdirSync(localRoot);
  fs.mkdirSync(cloudRoot);
  const local = (await mgr.addLocation(g.id, { name: "Local", path: localRoot })).id;
  const cloud = (await mgr.addLocation(g.id, { name: "OneDrive", path: cloudRoot, hashing: "on-demand" })).id;
  const scanAll = async () => {
    for (const id of [local, cloud]) {
      const done = await jobs.wait(jobs.startScan(id).id);
      assert.equal(done.state, "completed", done.message ?? "");
    }
  };
  return { base, mgr, diffs, preview, downloads, freed, g, local, cloud, localRoot, cloudRoot, scanAll };
}

test("版の情報: 同期先ごとのテキストとメタ情報。ないものは missing", async () => {
  const t = await setup();
  writeFile(t.localRoot, "2026/.picasa.ini", "[a.jpg]\nstar=yes\n", T0);
  writeFile(t.cloudRoot, "2026/.picasa.ini", "[a.jpg]\n", T0 + 60_000);
  writeFile(t.localRoot, "only.jpg", "x", T0);
  await t.scanAll();
  const p = await t.preview.describe(t.g.id, "2026/.picasa.ini");
  assert.deepEqual(p.versions.map((v) => [v.locationName, v.state, v.kind, v.text]), [
    ["Local", "available", "text", "[a.jpg]\nstar=yes\n"],
    ["OneDrive", "available", "text", "[a.jpg]\n"],
  ]);
  const only = await t.preview.describe(t.g.id, "only.jpg");
  assert.equal(only.versions[1]!.state, "missing");
  assert.match(only.versions[0]!.contentUrl!, /\/preview\/content\?location=.*&key=only\.jpg$/);
  await assert.rejects(t.preview.describe(t.g.id, "nope.jpg"), /not in the differences/);
});

test("オンラインのみのファイルは読まず、ダウンロードしたら覚えて、閉じたら戻す", async (ctx) => {
  const t = await setup();
  writeFile(t.localRoot, "v.mp4", "local-version", T0);
  if (!sparse(path.join(t.cloudRoot, "v.mp4"), 4096, T0 + 60_000)) {
    ctx.skip("この環境では使用ブロック数が 0 のファイルを作れない");
    return;
  }
  await t.scanAll();
  const p = await t.preview.describe(t.g.id, "v.mp4");
  assert.equal(p.versions[1]!.state, "online-only");
  assert.equal(p.versions[1]!.contentUrl, undefined);

  await t.preview.download(t.g.id, "v.mp4", t.cloud);
  assert.equal(t.downloads.pending, 1);
  assert.ok(fs.existsSync(path.join(t.base, "data", "preview-downloads.json")));
  // 本物の OneDrive ならここで使用ブロック数が増える。見立てでは増えないので、書いて同じ日時に戻す
  const abs = path.join(t.cloudRoot, "v.mp4");
  fs.writeFileSync(abs, Buffer.alloc(4096, 1));
  fs.utimesSync(abs, (T0 + 60_000) / 1000, (T0 + 60_000) / 1000);
  assert.equal((await t.preview.describe(t.g.id, "v.mp4")).versions[1]!.downloaded, true);

  assert.deepEqual(await t.downloads.releaseAll(), { freed: 1, failed: 0 });
  assert.deepEqual(t.freed, ["v.mp4"]);
  assert.equal(t.downloads.pending, 0);
  assert.equal(fs.existsSync(path.join(t.base, "data", "preview-downloads.json")), false);
});

test("戻す一覧はファイルに残り、次の起動で戻せる。ダウンロードのあとで変わったファイルは戻さない", async () => {
  const dir = makeTempDir();
  const file = path.join(dir, "list.json");
  const a = writeFile(dir, "a.jpg", "aaaa", T0);
  const b = writeFile(dir, "b.jpg", "bbbb", T0);
  const st = (p: string) => fs.statSync(p);
  fs.writeFileSync(
    file,
    JSON.stringify([
      { abs: a, size: st(a).size, mtimeMs: st(a).mtimeMs },
      { abs: b, size: st(b).size, mtimeMs: st(b).mtimeMs },
    ]),
  );
  writeFile(dir, "b.jpg", "edited", T0 + 1000); // 利用者が編集した
  const freed: string[] = [];
  const d = new PreviewDownloads(file, async (p) => {
    freed.push(path.basename(p));
  });
  assert.equal(d.pending, 2);
  assert.deepEqual(await d.releaseAll(), { freed: 1, failed: 0 });
  assert.deepEqual(freed, ["a.jpg"]);
});

test("中身の API: 画像を返し、Range に応じる。テキストや範囲外は断る", async () => {
  const t = await setup();
  writeFile(t.localRoot, "a.jpg", Buffer.from("0123456789"), T0);
  writeFile(t.cloudRoot, "a.jpg", Buffer.from("abcdefghijk"), T0 + 60_000);
  writeFile(t.localRoot, "n.ini", "x", T0);
  await t.scanAll();
  const router = new Router();
  registerPreviewRoutes(router, { preview: t.preview } as unknown as App);
  const server = createAppServer({ router, staticDir: t.base, port: 0 });
  await new Promise((r) => server.once("listening", r));
  after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const get = (p: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path: p, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
        })
        .on("error", reject);
    });
  const url = (loc: string, key: string) =>
    `/api/groups/${t.g.id}/preview/content?location=${encodeURIComponent(loc)}&key=${encodeURIComponent(key)}`;

  const full = await get(url(t.cloud, "a.jpg"));
  assert.equal(full.status, 200);
  assert.equal(full.body, "abcdefghijk");
  assert.equal(full.headers["content-type"], "image/jpeg");
  const part = await get(url(t.local, "a.jpg"), { range: "bytes=2-4" });
  assert.equal(part.status, 206);
  assert.equal(part.body, "234");
  assert.equal(part.headers["content-range"], "bytes 2-4/10");
  assert.equal((await get(url(t.local, "a.jpg"), { range: "bytes=50-" })).status, 416);
  assert.equal((await get(url(t.local, "n.ini"))).status, 415);
  assert.equal((await get(url(t.cloud, "n.ini"))).status, 404);
  assert.equal((await get(url(t.local, "../config.json"))).status, 404);
});

test("エクスプローラー: ファイルがあれば選び、なければ実在するいちばん近いフォルダー。ルートの外は開かない", async () => {
  const t = await setup();
  writeFile(t.localRoot, "2026/05/a.jpg", "a", T0);
  writeFile(t.localRoot, "2026/b.jpg", "b", T0);
  fs.mkdirSync(path.join(t.cloudRoot, "2026"));
  await t.scanAll();
  assert.deepEqual(t.preview.explorerTarget(t.g.id, "2026/05/a.jpg", t.local), {
    abs: path.join(t.localRoot, "2026/05/a.jpg"),
    select: true,
  });
  // OneDrive には 2026/ はあるが 2026/05/ はない
  assert.deepEqual(t.preview.explorerTarget(t.g.id, "2026/05/a.jpg", t.cloud), { abs: path.join(t.cloudRoot, "2026"), select: false });
  assert.deepEqual(t.preview.explorerTarget(t.g.id, "2026/b.jpg", t.cloud), { abs: path.join(t.cloudRoot, "2026"), select: false });
  const { explorerTarget } = await import("../src/server/explorer.ts");
  assert.throws(() => explorerTarget(t.localRoot, "../x"), /Invalid path/);
  assert.throws(() => explorerTarget(path.join(t.base, "nope"), "a.jpg"), /not available/);
});

test("エクスプローラー: explorer.exe に渡す引数（/select, とパスを分ける）", async () => {
  const { systemExplorer } = await import("../src/server/explorer.ts");
  const dir = makeTempDir();
  const exe = path.join(dir, "explorer.exe");
  const out = path.join(dir, "args.txt");
  fs.writeFileSync(exe, `#!/bin/sh\nprintf '%s\\n' "$@" > '${out}'\n`, { mode: 0o755 });
  const open = systemExplorer(exe)!;
  await open({ abs: "/mnt/g/My Drive/Photo/a b.jpg", select: true });
  assert.equal(fs.readFileSync(out, "utf8"), "/select,\nG:\\My Drive\\Photo\\a b.jpg\n");
  await assert.rejects(open({ abs: "/home/x/a.jpg", select: true }), /not on a Windows drive/);
  // 起動できない（実行できない形式など）ときは失敗にする
  const bad = path.join(dir, "bad.exe");
  fs.writeFileSync(bad, "MZ not really", { mode: 0o755 });
  await assert.rejects(systemExplorer(bad)!({ abs: "/mnt/c/a.jpg", select: true }), /Could not start Explorer/);
  assert.equal(systemExplorer(path.join(dir, "none.exe")), undefined);
});
