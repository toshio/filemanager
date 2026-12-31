import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConfigStore } from "../src/server/config.ts";
import { META, getMeta, openDatabase, setMeta } from "../src/server/db/database.ts";
import { WorkingCopy, readRootMeta, rootDbPath } from "../src/server/db/workingCopy.ts";
import { UserError } from "../src/server/errors.ts";
import { LocationManager, checkConnection, detectCloudFolder } from "../src/server/locations.ts";
import { makeTempDir } from "./helpers/tmp.ts";

function setup() {
  const base = makeTempDir();
  const home = path.join(base, "home");
  fs.mkdirSync(home);
  const mk = (name: string) => {
    const p = path.join(base, name);
    fs.mkdirSync(p, { recursive: true });
    return p;
  };
  const config = new ConfigStore(path.join(home, "config.json"));
  const mgr = new LocationManager(config, path.join(home, "data", "work"));
  return { base, home, mk, config, mgr };
}

test("追加 → 接続中。DB がない・別の ID・ディレクトリがない場合は接続されていない", async () => {
  const { mk, mgr } = setup();
  const g = mgr.createGroup("Photos");
  const a = mk("a");
  const loc = await mgr.addLocation(g.id, { name: "A", path: a });
  assert.equal(checkConnection(loc).state, "connected");

  // 未マウントのドライブを再現: ディレクトリはあるが DB がない
  const empty = mk("empty");
  assert.equal(checkConnection({ id: loc.id, path: empty }).state, "no-db");
  // 別の同期先の DB
  assert.equal(checkConnection({ id: "other", path: a }).state, "id-mismatch");
  // ディレクトリがない
  assert.equal(checkConnection({ id: loc.id, path: path.join(a, "nope") }).state, "missing");
});

test("Check: 新規・パスの更新・重なり・ほかのグループ・引き取り", async () => {
  const { mk, mgr } = setup();
  const g1 = mgr.createGroup("Photos");
  const g2 = mgr.createGroup("Videos");
  const a = mk("a");
  assert.equal(mgr.checkLocation(g1.id, a).kind, "new");
  const locA = await mgr.addLocation(g1.id, { name: "A", path: a });

  // 同じ同期先がドライブ文字の変更などで別のパスに移った
  const moved = mk("moved");
  fs.renameSync(rootDbPath(a), rootDbPath(moved));
  const r1 = mgr.checkLocation(g1.id, moved);
  assert.equal(r1.kind, "path-update");
  await mgr.addLocation(g1.id, { name: "A", path: moved });
  assert.equal(mgr.config.findLocation(locA.id)!.location.path, moved);

  // ほかの同期先と重なるパス（入れ子）は登録できない
  const nested = mk("moved/sub");
  const r2 = mgr.checkLocation(g1.id, nested);
  assert.equal(r2.kind, "blocked");

  // ほかのグループの同期先は追加できない
  const r3 = mgr.checkLocation(g2.id, moved);
  assert.equal(r3.kind, "blocked");

  // グループを削除したあとは、別のグループに引き取れる。前回の同期状態と決まりは消す
  const wc = await WorkingCopy.checkout(mgr.workDir, moved, locA.id);
  wc.db.prepare("INSERT INTO baseline (path_key, path, size, mtime_ms) VALUES ('x', 'x', 1, 1)").run();
  wc.markDirty();
  await wc.close();
  await mgr.deleteGroup(g1.id);
  assert.ok(fs.existsSync(rootDbPath(moved)), "グループを削除しても DB は消さない");
  const r4 = mgr.checkLocation(g2.id, moved);
  assert.equal(r4.kind, "adopt");
  await mgr.addLocation(g2.id, { name: "A", path: moved });
  assert.equal(readRootMeta(moved).groupId, g2.id);
  const db = openDatabase(rootDbPath(moved), { readOnly: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM baseline").get()!.n, 0);
  db.close();
});

test("Check: 絶対パスでない・存在しない", () => {
  const { mgr } = setup();
  const g = mgr.createGroup("Photos");
  assert.equal(mgr.checkLocation(g.id, "relative/path").kind, "blocked");
  assert.equal(mgr.checkLocation(g.id, "/definitely/not/here").kind, "blocked");
});

test("クラウドの同期フォルダーなら、ハッシュ計算の初期値は On demand", async () => {
  assert.equal(detectCloudFolder("/mnt/c/Users/me/OneDrive/Photos"), "onedrive");
  assert.equal(detectCloudFolder("/mnt/c/Users/me/OneDrive - Contoso/Photos"), "onedrive");
  assert.equal(detectCloudFolder("/mnt/g/My Drive/Photos"), "google-drive");
  assert.equal(detectCloudFolder("/mnt/c/Users/me/Pictures"), undefined);
  const { mk, mgr } = setup();
  const g = mgr.createGroup("Photos");
  const od = mk("OneDrive/Photos");
  const r = mgr.checkLocation(g.id, od);
  assert.equal(r.kind, "new");
  assert.equal(r.kind === "new" && r.suggestedHashing, "on-demand");
});

test("登録解除しても DB とファイルは残る", async () => {
  const { mk, mgr } = setup();
  const g = mgr.createGroup("Photos");
  const a = mk("a");
  fs.writeFileSync(path.join(a, "photo.jpg"), "x");
  const loc = await mgr.addLocation(g.id, { name: "A", path: a });
  await mgr.session(loc.id);
  await mgr.removeLocation(g.id, loc.id);
  assert.deepEqual(fs.readdirSync(a).sort(), [".filemanager.sqlite", "photo.jpg"]);
  assert.equal(mgr.config.findGroup(g.id)!.locations.length, 0);
});

test("並べ替え: すべての同期先をちょうど 1 回ずつ並べる必要がある", async () => {
  const { mk, mgr } = setup();
  const g = mgr.createGroup("Photos");
  const a = await mgr.addLocation(g.id, { name: "A", path: mk("a") });
  const b = await mgr.addLocation(g.id, { name: "B", path: mk("b") });
  mgr.updateGroup(g.id, { locationOrder: [b.id, a.id] });
  assert.deepEqual(mgr.config.findGroup(g.id)!.locations.map((l) => l.name), ["B", "A"]);
  assert.throws(() => mgr.updateGroup(g.id, { locationOrder: [a.id] }), UserError);
});

test("起動時の片付け: 残っていた作業用のコピーを書き戻し、中断された処理を知らせる", async () => {
  const { mk, config, mgr, home } = setup();
  const g = mgr.createGroup("Photos");
  const a = mk("a");
  const loc = await mgr.addLocation(g.id, { name: "A", path: a });
  const wc = await mgr.session(loc.id);
  wc.setOperation({ kind: "scan", startedAt: 123 });
  setMeta(wc.db, "progress", "half");
  wc.markDirty();
  // 突然止まったことにする（書き戻さず、コピーを残す）
  wc.closeKeepingCopy();

  const mgr2 = new LocationManager(config, path.join(home, "data", "work"));
  await mgr2.recoverLeftovers();
  assert.deepEqual(mgr2.interrupted.map((x) => x.kind), ["scan"]);
  const db = openDatabase(rootDbPath(a), { readOnly: true });
  assert.equal(getMeta(db, "progress"), "half");
  db.close();
  assert.deepEqual(WorkingCopy.listLeftovers(mgr2.workDir), []);
});

test("起動時の片付け: 同期先の DB が変わっていたらコピーを捨てて知らせる", async () => {
  const { mk, config, mgr, home } = setup();
  const g = mgr.createGroup("Photos");
  const a = mk("a");
  const loc = await mgr.addLocation(g.id, { name: "A", path: a });
  const wc = await mgr.session(loc.id);
  wc.closeKeepingCopy();
  const other = openDatabase(rootDbPath(a));
  setMeta(other, META.dbGeneration, 99);
  other.close();

  const mgr2 = new LocationManager(config, path.join(home, "data", "work"));
  await mgr2.recoverLeftovers();
  assert.equal(mgr2.notices.length, 1);
  assert.deepEqual(WorkingCopy.listLeftovers(mgr2.workDir), []);
});

test("起動時の片付け: 接続されていない同期先のコピーは残しておく", async () => {
  const { mk, config, mgr, home } = setup();
  const g = mgr.createGroup("Photos");
  const a = mk("a");
  const loc = await mgr.addLocation(g.id, { name: "A", path: a });
  (await mgr.session(loc.id)).closeKeepingCopy();
  const hidden = a + "-unplugged";
  fs.renameSync(a, hidden); // 外付け HDD を外したことにする

  const mgr2 = new LocationManager(config, path.join(home, "data", "work"));
  await mgr2.recoverLeftovers();
  assert.equal(WorkingCopy.listLeftovers(mgr2.workDir).length, 1);

  fs.renameSync(hidden, a); // つなぎ直す
  const wc = await mgr2.session(loc.id);
  assert.equal(wc.locationId, loc.id);
  await mgr2.closeAll();
  assert.deepEqual(WorkingCopy.listLeftovers(mgr2.workDir), []);
});

test("閉じている途中に同じ同期先を開いても、作業用のコピーを失わず、再起動後に同期先の DB を壊さない", async () => {
  const t = setup();
  const g = t.mgr.createGroup("P", "p");
  const root = t.mk("L");
  const id = (await t.mgr.addLocation(g.id, { name: "L", path: root })).id;
  const work = path.join(t.home, "data", "work");
  const wc = await t.mgr.session(id);
  setMeta(wc.db, "probe", "1");
  wc.markDirty();
  const closing = t.mgr.closeSession(id);
  const wc2 = await t.mgr.session(id); // 説明の保存やスキャンが、書き戻しの途中に開く
  await closing;
  assert.notEqual(wc2, wc);
  assert.equal(getMeta(wc2.db, "probe"), "1");
  assert.ok(fs.existsSync(WorkingCopy.dbFile(work, id)), "the working copy of the new session must remain");
  setMeta(wc2.db, "probe", "2");
  wc2.markDirty();
  // 閉じずに止まった（再起動）
  wc2.closeKeepingCopy();
  const mgr2 = new LocationManager(t.config, work);
  await mgr2.recoverLeftovers();
  assert.equal(readRootMeta(root).locationId, id);
  const db = openDatabase(rootDbPath(root), { readOnly: true });
  try {
    assert.equal(getMeta(db, "probe"), "2");
    assert.ok(getMeta(db, META.groupId));
  } finally {
    db.close();
  }
});
