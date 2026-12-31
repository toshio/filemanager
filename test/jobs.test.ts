import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConfigStore } from "../src/server/config.ts";
import { openDatabase } from "../src/server/db/database.ts";
import { rootDbPath } from "../src/server/db/workingCopy.ts";
import { UserError } from "../src/server/errors.ts";
import { JobManager } from "../src/server/jobs.ts";
import { LocationManager } from "../src/server/locations.ts";
import type { ScanJobInfo } from "../src/shared/types.ts";
import { makeTempDir, writeFile } from "./helpers/tmp.ts";

async function setup() {
  const base = makeTempDir();
  const home = path.join(base, "home");
  fs.mkdirSync(home);
  const config = new ConfigStore(path.join(home, "config.json"));
  const mgr = new LocationManager(config, path.join(home, "data", "work"));
  const jobs = new JobManager(mgr);
  const g = mgr.createGroup("Photos");
  const a = path.join(base, "a");
  const b = path.join(base, "b");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  const locA = await mgr.addLocation(g.id, { name: "A", path: a });
  const locB = await mgr.addLocation(g.id, { name: "B", path: b });
  return { base, mgr, jobs, g, a, b, locA, locB };
}

function rootFileCount(root: string): number {
  const db = openDatabase(rootDbPath(root), { readOnly: true });
  try {
    return Number(db.prepare("SELECT COUNT(*) AS n FROM files").get()!.n);
  } finally {
    db.close();
  }
}

test("スキャンの実行: 終わると同期先の DB に書き戻し、集計を控えに残す", async () => {
  const { mgr, jobs, g, a, locA } = await setup();
  writeFile(a, "x.jpg", "xx");
  writeFile(a, "y/z.jpg", "zzz");
  const job = jobs.startScan(locA.id);
  assert.equal(job.state, "running");
  assert.equal(mgr.groupStatus(g.id).locations[0]!.busy, "scan");

  const done = (await jobs.wait(job.id)) as ScanJobInfo;
  assert.equal(done.state, "completed", done.message ?? "");
  assert.equal(done.progress.filesFound, 2);
  assert.equal(done.progress.filesHashed, 2);
  assert.equal(rootFileCount(a), 2);
  assert.equal(mgr.openSession(locA.id), undefined, "終わったら作業用のコピーを閉じる");

  const st = mgr.groupStatus(g.id).locations[0]!;
  assert.equal(st.busy, undefined);
  assert.equal(st.stats?.fileCount, 2);
  assert.equal(st.stats?.totalSize, 5);
  assert.equal(st.stats?.lastCompletedScan?.status, "completed");
});

test("同じ同期先は同時にスキャンしない。スキャン中は登録解除もできない", async () => {
  const { mgr, jobs, g, locA } = await setup();
  const job = jobs.startScan(locA.id);
  assert.throws(() => jobs.startScan(locA.id), (e) => e instanceof UserError && e.status === 409);
  await assert.rejects(mgr.removeLocation(g.id, locA.id), (e) => e instanceof UserError && e.status === 409);
  await jobs.wait(job.id);
  jobs.startScan(locA.id); // 終われば、また始められる
  await jobs.cancelAll();
});

test("Scan all: 接続中の同期先だけを始め、接続されていないものは飛ばす", async () => {
  const { jobs, g, b, locA, locB } = await setup();
  fs.rmSync(rootDbPath(b)); // 未マウントのドライブを再現
  const r = jobs.scanGroup(g.id);
  assert.deepEqual(r.started.map((j) => j.locationId), [locA.id]);
  assert.deepEqual(r.skipped.map((s) => [s.locationId, s.reason]), [[locB.id, "Not connected"]]);
  await jobs.cancelAll();
});

test("Cancel: 止めても、そこまでの結果は書き戻す", async () => {
  const { jobs, a, locA } = await setup();
  for (let i = 0; i < 50; i++) writeFile(a, `d${i % 5}/f${i}.jpg`, "x".repeat(100));
  const job = jobs.startScan(locA.id);
  jobs.cancel(job.id);
  const done = await jobs.wait(job.id);
  assert.equal(done.state, "cancelled");
  // 同期先の DB は書き戻されていて、次のスキャンも始められる
  const again = await jobs.wait(jobs.startScan(locA.id).id);
  assert.equal(again.state, "completed");
  assert.equal(rootFileCount(a), 50);
});

test("接続されていない同期先はスキャンできない", async () => {
  const { jobs, b, locB } = await setup();
  fs.rmSync(rootDbPath(b));
  assert.throws(() => jobs.startScan(locB.id), (e) => e instanceof UserError && e.status === 409);
});

test("フォルダー単位のスキャン: 指定したフォルダーだけを記録し、ないフォルダーは 404", async () => {
  const { jobs, a, locA } = await setup();
  writeFile(a, "2024/x.jpg", "x");
  writeFile(a, "2025/y.jpg", "y");
  const done = (await jobs.wait(jobs.startScan(locA.id, "2024").id)) as ScanJobInfo;
  assert.equal(done.state, "completed", done.message ?? "");
  assert.equal(done.folder, "2024");
  assert.equal(rootFileCount(a), 1);
  assert.throws(() => jobs.startScan(locA.id, "nope"), (e) => e instanceof UserError && e.status === 404);
  assert.throws(() => jobs.startScan(locA.id, "../x"), (e) => e instanceof UserError && e.status === 400);
});
