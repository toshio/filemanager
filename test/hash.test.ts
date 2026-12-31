import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConfigStore } from "../src/server/config.ts";
import { openDatabase } from "../src/server/db/database.ts";
import { rootDbPath } from "../src/server/db/workingCopy.ts";
import { DiffService } from "../src/server/diff/load.ts";
import { UserError } from "../src/server/errors.ts";
import { toWindowsPath } from "../src/server/hash/freeUpSpace.ts";
import { JobManager } from "../src/server/jobs.ts";
import { LocationManager } from "../src/server/locations.ts";
import type { HashJobInfo, SyncJobInfo } from "../src/shared/types.ts";
import { makeTempDir, writeFile } from "./helpers/tmp.ts";

const T0 = 1_700_000_000_000;

/**
 * Local（スキャン時に計算）と OneDrive（必要になるまで計算しない）。
 * OneDrive の判定はパスの名前で行うので、フォルダー名を "OneDrive" にする
 */
async function setup(freed: string[] = [], failFreeUp = false) {
  const base = makeTempDir();
  const config = new ConfigStore(path.join(base, "config.json"));
  const mgr = new LocationManager(config, path.join(base, "data", "work"));
  const diffs = new DiffService(mgr);
  const jobs = new JobManager(mgr, {
    diffs,
    freeUpSpace: async (abs) => {
      if (failFreeUp) throw new Error("denied");
      freed.push(path.basename(abs));
    },
  });
  const g = mgr.createGroup("Photos");
  const localRoot = path.join(base, "Local");
  const cloudRoot = path.join(base, "OneDrive");
  fs.mkdirSync(localRoot);
  fs.mkdirSync(cloudRoot);
  const local = (await mgr.addLocation(g.id, { name: "Local", path: localRoot })).id;
  const cloud = (await mgr.addLocation(g.id, { name: "OneDrive", path: cloudRoot, hashing: "on-demand" })).id;
  const scan = async (id: string) => {
    const done = await jobs.wait(jobs.startScan(id).id);
    assert.equal(done.state, "completed", done.message ?? "");
  };
  const diff = () => diffs.compute(g.id);
  const hash = async (keys?: string[], freeUpSpace = true) =>
    (await jobs.wait(jobs.startHash(g.id, keys, { freeUpSpace }).id)) as HashJobInfo;
  const cloudFile = (key: string) => {
    const db = openDatabase(rootDbPath(cloudRoot), { readOnly: true });
    try {
      return db.prepare("SELECT hash, online_only FROM files WHERE path_key = ?").get(key)!;
    } finally {
      db.close();
    }
  };
  const setOnlineOnly = (key: string) => {
    const db = openDatabase(rootDbPath(cloudRoot));
    try {
      db.prepare("UPDATE files SET online_only = 1 WHERE path_key = ?").run(key);
    } finally {
      db.close();
    }
  };

  // 前回の同期状態を作る（Needs hash は前回の同期状態があるときだけ出る）
  writeFile(localRoot, "a.jpg", "same", T0);
  writeFile(cloudRoot, "a.jpg", "same", T0);
  writeFile(localRoot, "seed.jpg", "seed", T0);
  await scan(local);
  await scan(cloud);
  const seed = diff().rows.filter((r) => r.key === "seed.jpg").map((r) => ({ key: r.key, actionId: r.defaultAction }));
  const s = (await jobs.wait(jobs.startSync(g.id, seed).id)) as SyncJobInfo;
  assert.equal(s.state, "completed", s.message ?? "");
  assert.equal(diff().hasBaseline, true);

  // OneDrive 側の更新日時だけを変える（中身は同じ）→ Needs hash
  fs.utimesSync(path.join(cloudRoot, "a.jpg"), new Date(T0 + 600_000), new Date(T0 + 600_000));
  await scan(cloud);
  assert.equal(diff().rows.find((r) => r.key === "a.jpg")?.status, "needs-hash");
  return { mgr, jobs, g, local, cloud, localRoot, cloudRoot, scan, diff, hash, cloudFile, setOnlineOnly };
}

test("Needs hash: ハッシュを計算すると判定できるようになる（中身が同じなら一致）", async () => {
  const t = await setup();
  const p = t.jobs.previewHash(t.g.id);
  assert.equal(p.files, 1);
  assert.deepEqual(p.locations.map((l) => [l.name, l.files, l.downloadFiles]), [["OneDrive", 1, 0]]);

  const done = await t.hash();
  assert.equal(done.state, "completed", done.message ?? "");
  assert.equal(done.progress.hashed, 1);
  assert.ok(t.cloudFile("a.jpg").hash);
  const row = t.diff().rows.find((r) => r.key === "a.jpg");
  assert.equal(row?.status, "identical");
  assert.equal(row?.mtimeDrift, true);
  assert.equal(t.diff().needsHash.files, 0);
  assert.throws(() => t.jobs.startHash(t.g.id, undefined), UserError);
});

test("Needs hash: 中身が違えば、ハッシュの計算のあとは Conflict などほかの状態になる", async () => {
  const t = await setup();
  writeFile(t.cloudRoot, "a.jpg", "SAME", T0 + 600_000); // 同じサイズで中身が違う
  await t.scan(t.cloud);
  assert.equal(t.diff().rows.find((r) => r.key === "a.jpg")?.status, "needs-hash");
  await t.hash();
  const st = t.diff().rows.find((r) => r.key === "a.jpg")?.status;
  assert.notEqual(st, "needs-hash");
  assert.notEqual(st, "identical");
});

test("元がオンラインのみだったファイルは、計算のあとでオンラインのみに戻す", async () => {
  const freed: string[] = [];
  const t = await setup(freed);
  t.setOnlineOnly("a.jpg");
  const p = t.jobs.previewHash(t.g.id);
  assert.equal(p.locations[0]!.downloadFiles, 1);
  assert.equal(p.freeUpSpaceAvailable, true);

  const done = await t.hash();
  assert.equal(done.progress.freed, 1);
  assert.deepEqual(freed, ["a.jpg"]);
  // オンラインのみの印は残す
  assert.equal(Number(t.cloudFile("a.jpg").online_only), 1);
  assert.ok(t.cloudFile("a.jpg").hash);
});

test("戻さない設定、または戻せなかったときは、オンラインのみの印を外す", async () => {
  const freed: string[] = [];
  const t = await setup(freed);
  t.setOnlineOnly("a.jpg");
  const done = await t.hash(undefined, false);
  assert.equal(done.freeUpSpace, false);
  assert.deepEqual(freed, []);
  assert.equal(Number(t.cloudFile("a.jpg").online_only), 0);

  const t2 = await setup([], true);
  t2.setOnlineOnly("a.jpg");
  const done2 = await t2.hash();
  assert.equal(done2.state, "completed");
  assert.equal(done2.progress.freeFailed, 1);
  assert.equal(Number(t2.cloudFile("a.jpg").online_only), 0);
  assert.ok(t2.cloudFile("a.jpg").hash); // ハッシュは記録する
});

test("もともとダウンロード済みのファイルには触らない", async () => {
  const freed: string[] = [];
  const t = await setup(freed);
  await t.hash();
  assert.deepEqual(freed, []);
});

test("スキャンのあとで変わったファイルは記録しない", async () => {
  const t = await setup();
  fs.utimesSync(path.join(t.cloudRoot, "a.jpg"), new Date(T0 + 900_000), new Date(T0 + 900_000));
  const done = await t.hash();
  assert.equal(done.progress.changed, 1);
  assert.equal(done.progress.hashed, 0);
  assert.equal(t.cloudFile("a.jpg").hash, null);
});

test("読めないファイルは失敗として数え、ハッシュは未計算のまま", async () => {
  const t = await setup();
  fs.rmSync(path.join(t.cloudRoot, "a.jpg"));
  fs.mkdirSync(path.join(t.cloudRoot, "a.jpg")); // ファイルでなくなった
  const done = await t.hash();
  assert.equal(done.state, "completed");
  assert.equal(done.progress.hashed, 0);
  assert.equal(done.progress.changed + done.progress.failed, 1);
});

test("keys を指定すると、その行だけを計算する", async () => {
  const t = await setup();
  assert.equal(t.jobs.previewHash(t.g.id, ["other.jpg"]).files, 0);
  assert.equal(t.jobs.previewHash(t.g.id, ["a.jpg"]).files, 1);
});

test("Windows のパスに変える", () => {
  assert.equal(toWindowsPath("/mnt/c/Users/me/OneDrive/a b.jpg"), "C:\\Users\\me\\OneDrive\\a b.jpg");
  assert.equal(toWindowsPath("/mnt/g"), "G:\\");
  assert.equal(toWindowsPath("/home/me/a.jpg"), undefined);
});
