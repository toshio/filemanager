import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConfigStore } from "../src/server/config.ts";
import { openDatabase } from "../src/server/db/database.ts";
import { rootDbPath } from "../src/server/db/workingCopy.ts";
import { DiffService } from "../src/server/diff/load.ts";
import { UserError } from "../src/server/errors.ts";
import { JobManager } from "../src/server/jobs.ts";
import { LocationManager } from "../src/server/locations.ts";
import type { SyncJobInfo, SyncSelection } from "../src/shared/types.ts";
import { makeTempDir, writeFile } from "./helpers/tmp.ts";

const T0 = 1_700_000_000_000;

async function setup() {
  const base = makeTempDir();
  const config = new ConfigStore(path.join(base, "config.json"));
  const mgr = new LocationManager(config, path.join(base, "data", "work"));
  const diffs = new DiffService(mgr);
  const jobs = new JobManager(mgr, { diffs });
  const g = mgr.createGroup("Photos");
  const mk = async (name: string) => {
    const p = path.join(base, name);
    fs.mkdirSync(p);
    return { root: p, id: (await mgr.addLocation(g.id, { name, path: p })).id };
  };
  const local = await mk("Local");
  const cloud = await mk("Cloud");
  const scan = async (id: string) => {
    const done = await jobs.wait(jobs.startScan(id).id);
    assert.equal(done.state, "completed", done.message ?? "");
  };
  const scanAll = async () => {
    await scan(local.id);
    await scan(cloud.id);
  };
  const diff = () => diffs.compute(g.id);
  /** 行ごとに既定の揃え方を選ぶ（keys を指定すればその行だけ） */
  const defaults = (keys?: string[]): SyncSelection[] =>
    diff()
      .rows.filter((r) => r.status !== "identical" && (!keys || keys.includes(r.key)))
      .map((r) => ({ key: r.key, actionId: r.defaultAction }));
  const sync = async (sel: SyncSelection[], opts = {}) =>
    (await jobs.wait(jobs.startSync(g.id, sel, opts).id)) as SyncJobInfo;
  const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
  return { mgr, jobs, diffs, g, local, cloud, scan, scanAll, diff, defaults, sync, read };
}

test("初回の同期: New を配り、Conflict は上書き（古い版は退避）。終わると一致になり、前回の同期状態ができる", async () => {
  const t = await setup();
  writeFile(t.local.root, "2024/new.jpg", "new-photo", T0);
  writeFile(t.local.root, "edit.txt", "v1", T0);
  writeFile(t.cloud.root, "edit.txt", "v2-longer", T0 + 60_000);
  writeFile(t.local.root, "same.jpg", "same", T0);
  writeFile(t.cloud.root, "same.jpg", "same", T0);
  await t.scanAll();

  const sel = t.defaults();
  assert.deepEqual(sel.map((s) => s.actionId), [`copy:${t.local.id}`, `copy:${t.cloud.id}`]);
  const p = t.jobs.previewSync(t.g.id, sel);
  assert.equal(p.items, 2);
  const [pl, pc] = p.locations;
  assert.equal(pc!.receiveFiles, 1);
  assert.equal(pl!.receiveFiles, 1);
  assert.equal(pl!.trashOverwritten, 1);
  assert.deepEqual(p.trash.map((x) => [x.location, x.path, x.reason]), [["Local", "edit.txt", "overwritten"]]);

  const done = await t.sync(sel, { confirmLargeTrash: true }); // 3 件中 1 件の上書きは 1 割以上
  assert.equal(done.state, "completed", done.message ?? "");
  assert.deepEqual(done.results!.map((r) => r.result), ["succeeded", "succeeded"]);
  assert.equal(t.read(t.cloud.root, "2024/new.jpg"), "new-photo");
  assert.equal(t.read(t.local.root, "edit.txt"), "v2-longer");
  // コピー先の更新日時はコピー元に合わせる
  assert.equal(Math.floor(fs.statSync(path.join(t.local.root, "edit.txt")).mtimeMs), T0 + 60_000);
  // 上書きされた版は退避フォルダーにある
  const trashDir = path.join(t.local.root, ".filemanager-trash");
  const stamp = fs.readdirSync(trashDir)[0]!;
  assert.equal(fs.readFileSync(path.join(trashDir, stamp, "edit.txt"), "utf8"), "v1");
  // 一時ファイルは残らない
  assert.equal(fs.readdirSync(t.cloud.root).filter((n) => n.startsWith(".filemanager-tmp-")).length, 0);

  // スキャンし直さなくても、DB に反映されているので一致になる
  const after = t.diff();
  assert.equal(after.hasBaseline, true);
  assert.equal(after.rows.filter((r) => r.status !== "identical").length, 0);
  assert.equal(after.counts.identical, 3);

  // 実行ログと退避の記録が同期先の DB に残る
  const db = openDatabase(rootDbPath(t.local.root), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT status FROM runs").get()!.status, "completed");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM run_items").get()!.n, 2);
    assert.equal(db.prepare("SELECT reason FROM trash").get()!.reason, "overwritten");
  } finally {
    db.close();
  }
});

test("個別に実行: 選んだ行だけを処理し、ほかの行は残る", async () => {
  const t = await setup();
  writeFile(t.local.root, "a.jpg", "a", T0);
  writeFile(t.local.root, "b.jpg", "b", T0);
  await t.scanAll();
  const done = await t.sync(t.defaults(["a.jpg"]));
  assert.equal(done.state, "completed");
  assert.ok(fs.existsSync(path.join(t.cloud.root, "a.jpg")));
  assert.ok(!fs.existsSync(path.join(t.cloud.root, "b.jpg")));
  assert.deepEqual(t.diff().rows.filter((r) => r.status !== "identical").map((r) => [r.key, r.status]), [["b.jpg", "new"]]);
});

test("Skip を選んだ行は実行しない。何もなければ始められない", async () => {
  const t = await setup();
  writeFile(t.local.root, "a.jpg", "a", T0);
  await t.scanAll();
  assert.throws(() => t.jobs.startSync(t.g.id, [{ key: "a.jpg", actionId: "skip" }]), UserError);
});

test("スキャン後に変わったファイルは処理せず Needs rescan にする", async () => {
  const t = await setup();
  writeFile(t.local.root, "a.jpg", "a", T0);
  await t.scanAll();
  writeFile(t.local.root, "a.jpg", "changed", T0 + 5000);
  const done = await t.sync(t.defaults());
  assert.equal(done.results![0]!.result, "needs-rescan");
  assert.match(done.results![0]!.message!, /modified on Local after the scan/);
  assert.ok(!fs.existsSync(path.join(t.cloud.root, "a.jpg")));
});

test("今の差分と合わない選択（画面が古い）は実行しない", async () => {
  const t = await setup();
  writeFile(t.local.root, "a.jpg", "a", T0);
  await t.scanAll();
  const p = t.jobs.previewSync(t.g.id, [
    { key: "nope.jpg", actionId: "skip" },
    { key: "a.jpg", actionId: "copy:unknown-location" },
  ]);
  assert.equal(p.items, 0);
  assert.equal(p.rejected.length, 2);
});

test("2 回目以降: 削除を反映する（残っている同期先からも退避）", async () => {
  const t = await setup();
  for (const n of ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"]) {
    writeFile(t.local.root, `${n}.jpg`, n, T0);
    writeFile(t.cloud.root, `${n}.jpg`, n, T0);
  }
  writeFile(t.local.root, "x.jpg", "x", T0);
  await t.scanAll();
  await t.sync(t.defaults()); // 前回の同期状態を作る

  fs.rmSync(path.join(t.local.root, "a.jpg"));
  await t.scan(t.local.id);
  const row = t.diff().rows.find((r) => r.key === "a.jpg")!;
  assert.equal(row.status, "deleted");
  const done = await t.sync([{ key: "a.jpg", actionId: "trash" }]);
  assert.equal(done.state, "completed", done.message ?? "");
  assert.ok(!fs.existsSync(path.join(t.cloud.root, "a.jpg")));
  assert.equal(t.diff().rows.filter((r) => r.status !== "identical").length, 0);
});

test("退避が多いときは確認がないと始められない（要件 6.5 の 7）", async () => {
  const t = await setup();
  for (const n of ["a", "b", "c"]) {
    writeFile(t.local.root, `${n}.jpg`, n, T0);
    writeFile(t.cloud.root, `${n}.jpg`, n, T0);
  }
  writeFile(t.local.root, "x.jpg", "x", T0);
  await t.scanAll();
  await t.sync(t.defaults());
  // 削除だと「急な減少」の検知が先に働くので、上書き（Local だけが変わった Conflict）で退避を起こす
  writeFile(t.local.root, "a.jpg", "a-edited", T0 + 60_000);
  await t.scan(t.local.id);
  const sel = t.defaults();
  assert.equal(t.diff().rows.find((r) => r.key === "a.jpg")?.status, "conflict");
  assert.equal(t.jobs.previewSync(t.g.id, sel).largeTrash, true); // 4 件中 1 件の上書き = 1 割以上
  assert.throws(() => t.jobs.startSync(t.g.id, sel), (e) => e instanceof UserError && e.status === 409);
  const done = await t.sync(sel, { confirmLargeTrash: true });
  assert.equal(done.state, "completed");
  assert.equal(t.read(t.cloud.root, "a.jpg"), "a-edited");
});

test("移動を反映する（Apply move）", async () => {
  const t = await setup();
  writeFile(t.local.root, "old/a.jpg", "photo", T0);
  writeFile(t.cloud.root, "old/a.jpg", "photo", T0);
  writeFile(t.local.root, "x.jpg", "x", T0);
  await t.scanAll();
  await t.sync(t.defaults());
  fs.mkdirSync(path.join(t.local.root, "new"));
  fs.renameSync(path.join(t.local.root, "old/a.jpg"), path.join(t.local.root, "new/a.jpg"));
  await t.scan(t.local.id);
  const row = t.diff().rows.find((r) => r.status === "moved")!;
  assert.equal(row.fromPath, "old/a.jpg");
  const done = await t.sync([{ key: row.key, actionId: "move" }]);
  assert.equal(done.state, "completed", done.message ?? "");
  assert.equal(t.read(t.cloud.root, "new/a.jpg"), "photo");
  assert.ok(!fs.existsSync(path.join(t.cloud.root, "old/a.jpg")));
  assert.equal(t.diff().rows.filter((r) => r.status !== "identical").length, 0);
});

test("名前の不一致: 優先順位の高い同期先の名前に揃える", async () => {
  const t = await setup();
  writeFile(t.local.root, "IMG.jpg", "p", T0);
  writeFile(t.cloud.root, "img.jpg", "p", T0);
  await t.scanAll();
  const row = t.diff().rows.find((r) => r.status === "case-mismatch")!;
  assert.equal(row.defaultAction, `rename:${t.local.id}`);
  const done = await t.sync([{ key: row.key, actionId: row.defaultAction }]);
  assert.equal(done.state, "completed", done.message ?? "");
  assert.deepEqual(fs.readdirSync(t.cloud.root).filter((n) => !n.startsWith(".")), ["IMG.jpg"]);
});

test("実行中は同じグループの同期先でスキャンもほかの実行もできない", async () => {
  const t = await setup();
  writeFile(t.local.root, "a.jpg", "a", T0);
  await t.scanAll();
  const job = t.jobs.startSync(t.g.id, t.defaults());
  assert.throws(() => t.jobs.startScan(t.cloud.id), (e) => e instanceof UserError && e.status === 409);
  await t.jobs.wait(job.id);
});

test("Needs hash でも Copy from を選べば、比べずにその版で揃える（上書きした版は退避）", async () => {
  const t = await setup();
  writeFile(t.local.root, "a.jpg", "same", T0);
  writeFile(t.cloud.root, "a.jpg", "same", T0);
  writeFile(t.local.root, "seed.jpg", "seed", T0);
  await t.scanAll();
  assert.equal((await t.sync(t.defaults(["seed.jpg"]))).state, "completed");
  // Cloud の版だけ中身を変える（サイズは同じ）。Cloud はハッシュを計算しない設定にする
  writeFile(t.cloud.root, "a.jpg", "SAME", T0 + 600_000);
  t.mgr.updateGroup(t.g.id, { locations: [{ id: t.cloud.id, hashing: "on-demand" }] });
  await t.scan(t.cloud.id);
  const row = t.diff().rows.find((r) => r.key === "a.jpg")!;
  assert.equal(row.status, "needs-hash");
  assert.equal(row.defaultAction, "skip");
  assert.deepEqual(row.options.map((o) => o.id), [`copy:${t.local.id}`, `copy:${t.cloud.id}`, "skip"]);

  const done = await t.sync([{ key: "a.jpg", actionId: `copy:${t.local.id}` }], { confirmLargeTrash: true });
  assert.equal(done.state, "completed", done.message ?? "");
  assert.equal(t.read(t.cloud.root, "a.jpg"), "same");
  const trashDir = path.join(t.cloud.root, ".filemanager-trash");
  const stamp = fs.readdirSync(trashDir)[0]!;
  assert.equal(fs.readFileSync(path.join(trashDir, stamp, "a.jpg"), "utf8"), "SAME");
  assert.equal(t.diff().rows.find((r) => r.key === "a.jpg")?.status, "identical");
});

test("中身が同じで更新日時だけが違う: 既定は最も古い日時に揃える。中身はコピーしない", async () => {
  const t = await setup();
  writeFile(t.local.root, "a.jpg", "same", T0 + 600_000);
  writeFile(t.cloud.root, "a.jpg", "same", T0);
  await t.scanAll();
  const d = t.diff();
  const row = d.rows.find((r) => r.key === "a.jpg")!;
  assert.equal(row.status, "identical");
  assert.equal(row.mtimeDrift, true);
  assert.equal(d.mtimeDrift, 1);
  assert.deepEqual(row.options.map((o) => o.id), [`touch:${t.local.id}`, `touch:${t.cloud.id}`, "skip"]);
  assert.equal(row.defaultAction, `touch:${t.cloud.id}`);

  const p = t.jobs.previewSync(t.g.id, [{ key: "a.jpg", actionId: row.defaultAction }]);
  assert.deepEqual(p.locations.map((l) => [l.name, l.touches, l.receiveFiles]), [["Local", 1, 0], ["Cloud", 0, 0]]);
  assert.equal(p.trash.length, 0);

  const inode = fs.statSync(path.join(t.local.root, "a.jpg")).ino;
  const done = await t.sync([{ key: "a.jpg", actionId: row.defaultAction }]);
  assert.equal(done.state, "completed", done.message ?? "");
  assert.equal(done.results![0]!.result, "succeeded");
  const st = fs.statSync(path.join(t.local.root, "a.jpg"));
  assert.equal(Math.floor(st.mtimeMs), T0);
  assert.equal(st.ino, inode); // 置き換えていない（コピーしていない）
  assert.ok(!fs.existsSync(path.join(t.local.root, ".filemanager-trash")));
  // スキャンし直さなくても揃っている
  const after = t.diff().rows.find((r) => r.key === "a.jpg")!;
  assert.equal(after.mtimeDrift, undefined);
  assert.equal(after.options.length, 0);
});

test("更新日時を揃える: スキャン後に変わっていたら処理しない", async () => {
  const t = await setup();
  writeFile(t.local.root, "a.jpg", "same", T0 + 600_000);
  writeFile(t.cloud.root, "a.jpg", "same", T0);
  await t.scanAll();
  fs.utimesSync(path.join(t.local.root, "a.jpg"), new Date(T0 + 900_000), new Date(T0 + 900_000));
  const done = await t.sync([{ key: "a.jpg", actionId: `touch:${t.cloud.id}` }]);
  assert.equal(done.results![0]!.result, "needs-rescan");
});

test("一部だけを持つ同期先: ドライブにしかないファイルは持ってこず、そこで消したファイルはドライブから消さない", async () => {
  const t = await setup();
  t.mgr.updateGroup(t.g.id, { locations: [{ id: t.local.id, partial: true }] });
  writeFile(t.local.root, "2026/new.mp4", "new", T0);
  writeFile(t.local.root, "2025/keep.mp4", "keep", T0);
  writeFile(t.cloud.root, "2025/keep.mp4", "keep", T0);
  writeFile(t.cloud.root, "2020/old.mp4", "old", T0);
  await t.scanAll();
  const sel = t.defaults();
  assert.deepEqual(sel, [{ key: "2026/new.mp4", actionId: `copy:${t.local.id}` }]);
  const done = await t.sync(sel, { confirmLargeTrash: true });
  assert.equal(done.state, "completed", done.message ?? "");
  assert.equal(t.read(t.cloud.root, "2026/new.mp4"), "new");
  assert.equal(fs.existsSync(path.join(t.local.root, "2020/old.mp4")), false);

  // 容量のために Local から消しても、ドライブには残す
  fs.rmSync(path.join(t.local.root, "2025/keep.mp4"));
  await t.scan(t.local.id);
  assert.equal(t.diff().counts.deleted, 0);
  assert.deepEqual(t.defaults(), []);
});

test("決まり: .picasa.ini は Local の版を配る。Local になければ何もしない", async () => {
  const t = await setup();
  t.mgr.updateGroup(t.g.id, { rules: [{ pattern: ".picasa.ini", source: t.local.id }] });
  writeFile(t.local.root, "2026/.picasa.ini", "[a.jpg]\nstar=yes\n", T0 + 60_000);
  writeFile(t.cloud.root, "2026/.picasa.ini", "[a.jpg]\nstar=no\n", T0 + 120_000); // 新しくても Local が元
  writeFile(t.cloud.root, "2020/.picasa.ini", "x", T0);
  await t.scanAll();
  const d = t.diff();
  assert.equal(d.ruleRows, 1);
  const sel = d.rows.filter((r) => r.rule && r.defaultAction.startsWith("copy:")).map((r) => ({ key: r.key, actionId: r.defaultAction }));
  const done = await t.sync(sel, { confirmLargeTrash: true });
  assert.equal(done.state, "completed", done.message ?? "");
  assert.equal(t.read(t.cloud.root, "2026/.picasa.ini"), "[a.jpg]\nstar=yes\n");
  assert.equal(fs.existsSync(path.join(t.local.root, "2020/.picasa.ini")), false);
  assert.equal(t.diff().ruleRows, 0);
});

test("決まり: 検査。元の同期先を外すと決まりも消える", async () => {
  const t = await setup();
  assert.throws(() => t.mgr.updateGroup(t.g.id, { rules: [{ pattern: "a/b", source: t.local.id }] }), UserError);
  assert.throws(() => t.mgr.updateGroup(t.g.id, { rules: [{ pattern: "x", source: "nope" }] }), UserError);
  t.mgr.updateGroup(t.g.id, { rules: [{ pattern: ".picasa.ini", source: t.local.id }] });
  assert.equal(t.mgr.groupStatus(t.g.id).rules.length, 1);
  await t.mgr.removeLocation(t.g.id, t.local.id);
  assert.deepEqual(t.mgr.groupStatus(t.g.id).rules, []);
  assert.equal(t.mgr.config.findGroup(t.g.id)?.rules, undefined);
});

test("マスタ: 設定・解除・検査。同期先を外すとマスタも外れる。差分の既定に効く", async () => {
  const t = await setup();
  writeFile(t.local.root, "a.jpg", "local", T0);
  writeFile(t.cloud.root, "a.jpg", "cloud!", T0 + 60_000);
  await t.scanAll();
  assert.equal(t.diff().rows.find((r) => r.key === "a.jpg")?.defaultAction, `copy:${t.cloud.id}`);
  assert.throws(() => t.mgr.updateGroup(t.g.id, { primary: "nope" }), UserError);
  t.mgr.updateGroup(t.g.id, { primary: t.local.id });
  assert.equal(t.mgr.groupStatus(t.g.id).primary, t.local.id);
  assert.equal(t.diff().rows.find((r) => r.key === "a.jpg")?.defaultAction, `copy:${t.local.id}`);
  t.mgr.updateGroup(t.g.id, { primary: null });
  assert.equal(t.mgr.groupStatus(t.g.id).primary, undefined);
  t.mgr.updateGroup(t.g.id, { primary: t.local.id });
  await t.mgr.removeLocation(t.g.id, t.local.id);
  assert.equal(t.mgr.config.findGroup(t.g.id)?.primary, undefined);
});

test("グループの ID: 作るときに指定できる。config.json で書き換えても、同期先の追加し直しで前回の同期状態を失わない", async () => {
  const t = await setup();
  assert.equal(t.mgr.createGroup("Videos", "videos").id, "videos");
  assert.throws(() => t.mgr.createGroup("Other", "Videos"), /ID already exists/);
  assert.throws(() => t.mgr.createGroup("Other", "a/b"), /Group ID can contain/);
  assert.match(t.mgr.createGroup("Auto").id, /^[0-9a-f-]{36}$/);

  writeFile(t.local.root, "a.jpg", "a", T0);
  await t.scanAll();
  assert.equal((await t.sync(t.defaults())).state, "completed"); // 前回の同期状態を作る
  // config.json のグループ ID を手で書き換えたのと同じ
  t.mgr.config.update((c) => {
    c.groups.find((g) => g.id === t.g.id)!.id = "photos";
  });
  assert.equal(t.diffs.compute("photos").hasBaseline, true);
  // 同じ同期先を追加し直す（パスの更新）。引き取り扱いにして前回の同期状態を消さない
  assert.equal(t.mgr.checkLocation("photos", t.local.root).kind, "path-update");
  await t.mgr.addLocation("photos", { name: "Local", path: t.local.root });
  assert.equal(t.diffs.compute("photos").hasBaseline, true);
});

test("同期先の追加: partial を指定できる。パスの更新では今の設定のまま", async () => {
  const t = await setup();
  const g = t.mgr.createGroup("Videos", "videos");
  const root = path.join(path.dirname(t.local.root), "VideoLocal");
  fs.mkdirSync(root);
  const l = await t.mgr.addLocation(g.id, { name: "Local", path: root, partial: true });
  assert.equal(l.partial, true);
  assert.equal(t.mgr.groupStatus(g.id).locations[0]!.partial, true);
  await t.mgr.addLocation(g.id, { name: "Local", path: root, partial: false });
  assert.equal(t.mgr.config.findGroup(g.id)!.locations[0]!.partial, true);
  const other = path.join(path.dirname(t.local.root), "VideoDrive");
  fs.mkdirSync(other);
  assert.equal((await t.mgr.addLocation(g.id, { name: "Drive", path: other })).partial, undefined);
});
