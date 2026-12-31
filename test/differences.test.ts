import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConfigStore } from "../src/server/config.ts";
import { rootDbPath } from "../src/server/db/workingCopy.ts";
import { DiffService } from "../src/server/diff/load.ts";
import { JobManager } from "../src/server/jobs.ts";
import { LocationManager } from "../src/server/locations.ts";
import { makeTempDir, writeFile } from "./helpers/tmp.ts";

const T0 = 1_700_000_000_000;

async function setup() {
  const base = makeTempDir();
  const config = new ConfigStore(path.join(base, "config.json"));
  const mgr = new LocationManager(config, path.join(base, "data", "work"));
  const jobs = new JobManager(mgr);
  const diffs = new DiffService(mgr);
  const g = mgr.createGroup("Photos");
  const mk = async (name: string) => {
    const p = path.join(base, name);
    fs.mkdirSync(p);
    return { root: p, loc: await mgr.addLocation(g.id, { name, path: p }) };
  };
  const scan = async (id: string, folder?: string) => {
    const done = await jobs.wait(jobs.startScan(id, folder).id);
    assert.equal(done.state, "completed", done.message ?? "");
  };
  return { mgr, jobs, diffs, g, mk, scan };
}

test("差分: スキャン済みの同期先どうしを比べる。未スキャン・未接続の同期先は外す", async () => {
  const { diffs, g, mk, scan } = await setup();
  const a = await mk("Local");
  const b = await mk("Cloud");
  const c = await mk("HDD");
  writeFile(a.root, "same.jpg", "same", T0);
  writeFile(b.root, "same.jpg", "same", T0);
  writeFile(a.root, "2024/only-local.jpg", "x", T0);
  writeFile(a.root, "edit.psd", "v1", T0);
  writeFile(b.root, "edit.psd", "v2-longer", T0 + 60_000);
  await scan(a.loc.id);
  await scan(b.loc.id);

  const r = diffs.compute(g.id);
  assert.deepEqual(
    r.locations.map((l) => [l.name, l.state]),
    [["Local", "included"], ["Cloud", "included"], ["HDD", "not-scanned"]],
  );
  assert.equal(r.hasBaseline, false);
  assert.deepEqual(
    r.rows.map((x) => [x.path, x.status, x.action]),
    [
      ["2024/only-local.jpg", "new", "Copy from Local"],
      ["edit.psd", "conflict", "Copy from Cloud"],
      ["same.jpg", "identical", "─"],
    ],
  );

  // DB が変わっていなければ使い回す。スキャンし直したら作り直す
  assert.equal(diffs.compute(g.id), r);
  fs.rmSync(rootDbPath(c.root)); // HDD を未接続にする
  const r2 = diffs.compute(g.id);
  assert.notEqual(r2, r);
  assert.equal(r2.locations[2]!.state, "not-connected");
});

test("差分: 確認待ちの急な減少がある範囲では、ないことを削除の根拠にしない（警告を出す）", async () => {
  const { diffs, g, mk, scan } = await setup();
  const a = await mk("A");
  const b = await mk("B");
  for (let i = 0; i < 4; i++) {
    writeFile(a.root, `d/f${i}.jpg`, "x", T0);
    writeFile(b.root, `d/f${i}.jpg`, "x", T0);
  }
  await scan(a.loc.id);
  await scan(b.loc.id);
  fs.rmSync(path.join(a.root, "d"), { recursive: true });
  fs.mkdirSync(path.join(a.root, "d"));
  await scan(a.loc.id, "d");
  const r = diffs.compute(g.id);
  assert.ok(r.locations[0]!.warnings.some((w) => w.includes("A / d: files dropped")));
});

// ---- フォルダー単位のスキャン（差分の画面から。docs/ui.md S3） ----

test("フォルダーのスキャン: 下の階層も指定でき、名前の大文字・小文字はディスクにそろえる", async () => {
  const { jobs, diffs, g, mk, scan } = await setup();
  const a = await mk("Local");
  const b = await mk("Cloud");
  writeFile(a.root, "2026/Trip/a.jpg", "a", T0);
  writeFile(b.root, "2026/Trip/a.jpg", "a", T0);
  await scan(a.loc.id);
  await scan(b.loc.id);
  writeFile(a.root, "2026/Trip/new.jpg", "n", T0);
  writeFile(a.root, "2026/06/other.jpg", "o", T0);
  // 小文字で指定しても、記録されるパスはディスクの名前のまま
  const job = jobs.startScan(a.loc.id, "2026/trip");
  assert.equal(job.folder, "2026/Trip");
  const done = await jobs.wait(job.id);
  assert.equal(done.state, "completed", done.message ?? "");
  const r = diffs.compute(g.id);
  assert.deepEqual(r.rows.filter((x) => x.status !== "identical").map((x) => x.path), ["2026/Trip/new.jpg"]);
  assert.throws(() => jobs.startScan(a.loc.id, "2026/../x"), /Invalid folder name/);
  assert.throws(() => jobs.startScan(a.loc.id, "2026/07"), /Folder not found/);
});

test("グループのフォルダーのスキャン: すべての同期先。ないフォルダーは、記録があれば空としてスキャンする", async () => {
  const { jobs, diffs, g, mk, scan } = await setup();
  const a = await mk("Local");
  const b = await mk("Cloud");
  const c = await mk("HDD");
  writeFile(a.root, "2026/a.jpg", "a", T0);
  writeFile(b.root, "2026/a.jpg", "a", T0);
  writeFile(c.root, "2020/x.jpg", "x", T0);
  for (const l of [a, b, c]) await scan(l.loc.id);
  writeFile(a.root, "2026/b.jpg", "b", T0);
  fs.rmSync(path.join(b.root, "2026"), { recursive: true });
  const r = jobs.scanGroup(g.id, "2026");
  // HDD には 2026 も記録もないので、スキャンも知らせもしない
  assert.deepEqual(r.started.map((j) => [j.locationName, j.folder]), [["Local", "2026"], ["Cloud", "2026"]]);
  assert.deepEqual(r.skipped, []);
  for (const j of r.started) assert.equal((await jobs.wait(j.id)).state, "completed");
  const d = diffs.compute(g.id);
  const row = d.rows.find((x) => x.key === "2026/a.jpg")!;
  assert.equal(row.cells[1]!.state, "missing");
  assert.throws(() => jobs.scanGroup(g.id, "../x"), /Invalid folder name/);
});

test("差分の画面のフォルダーの階層: ディスクと記録を合わせ、記録にないものは scanned: false", async () => {
  const { diffs, g, mk, scan } = await setup();
  const { listGroupFolders } = await import("../src/server/diff/folders.ts");
  const a = await mk("Local");
  const b = await mk("Cloud");
  writeFile(a.root, "2025/a.jpg", "a", T0);
  writeFile(b.root, "2025/a.jpg", "a", T0);
  writeFile(b.root, "2024/Trip/c.jpg", "c", T0);
  await scan(a.loc.id);
  await scan(b.loc.id);
  fs.mkdirSync(path.join(a.root, "2026"));
  fs.mkdirSync(path.join(a.root, ".filemanager-trash"), { recursive: true });
  const ctx = diffs.context(g.id);
  assert.deepEqual(listGroupFolders(ctx, ""), [
    { name: "2024", path: "2024", scanned: true },
    { name: "2025", path: "2025", scanned: true },
    { name: "2026", path: "2026", scanned: false },
  ]);
  assert.deepEqual(listGroupFolders(ctx, "2024"), [{ name: "Trip", path: "2024/Trip", scanned: true }]);
  assert.throws(() => listGroupFolders(ctx, "../x"), /Invalid folder name/);
});
