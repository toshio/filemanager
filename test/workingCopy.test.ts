import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { META, getMeta, openDatabase, setMeta } from "../src/server/db/database.ts";
import {
  DbConflictError,
  DbCorruptError,
  DbNotFoundError,
  WorkingCopy,
  readRootMeta,
  rootDbPath,
} from "../src/server/db/workingCopy.ts";
import { makeTempDir } from "./helpers/tmp.ts";

function setup() {
  const base = makeTempDir();
  const root = path.join(base, "root");
  const work = path.join(base, "work");
  fs.mkdirSync(root);
  return { root, work };
}

test("create: ルートに DB を置き、世代 1 になる", async () => {
  const { root, work } = setup();
  const wc = await WorkingCopy.create(work, root, { locationId: "L1", groupId: "G1" });
  assert.deepEqual(readRootMeta(root), { locationId: "L1", groupId: "G1", generation: 1 });
  await wc.close();
  // 閉じたら作業用のコピーは消える
  assert.deepEqual(fs.readdirSync(work), []);
  // ルートには DB だけが残り、一時ファイルは残らない
  assert.deepEqual(fs.readdirSync(root), [".filemanager.sqlite"]);
});

test("checkout → 変更 → commit で世代が進み、ルートに反映される", async () => {
  const { root, work } = setup();
  await (await WorkingCopy.create(work, root, { locationId: "L1", groupId: "G1" })).close();
  const wc = await WorkingCopy.checkout(work, root, "L1");
  setMeta(wc.db, "note", "hello");
  wc.markDirty();
  // 書き戻すまでルートは変わらない
  assert.equal(readRootMeta(root).generation, 1);
  await wc.commit();
  assert.equal(readRootMeta(root).generation, 2);
  await wc.close();
  const db = openDatabase(rootDbPath(root), { readOnly: true });
  assert.equal(getMeta(db, "note"), "hello");
  db.close();
});

test("ルートの DB が別の場所で書き換えられていたら書き戻さない", async () => {
  const { root, work } = setup();
  await (await WorkingCopy.create(work, root, { locationId: "L1", groupId: "G1" })).close();
  const wc = await WorkingCopy.checkout(work, root, "L1");
  // 別の PC で使われたことを再現: ルートの DB の世代を進める
  const other = openDatabase(rootDbPath(root));
  setMeta(other, META.dbGeneration, 5);
  other.close();
  wc.markDirty();
  await assert.rejects(wc.commit(), DbConflictError);
  wc.closeKeepingCopy();
});

test("突然止まったあと: 世代が同じなら開き直して書き戻せる", async () => {
  const { root, work } = setup();
  await (await WorkingCopy.create(work, root, { locationId: "L1", groupId: "G1" })).close();
  const wc = await WorkingCopy.checkout(work, root, "L1");
  wc.setOperation({ kind: "scan", startedAt: 1 });
  setMeta(wc.db, "progress", "half");
  // 書き戻さずに止まったことにする
  wc.closeKeepingCopy();

  const leftovers = WorkingCopy.listLeftovers(work);
  assert.equal(leftovers.length, 1);
  assert.equal(leftovers[0]!.operation?.kind, "scan");
  const reopened = WorkingCopy.reopen(work, leftovers[0]!);
  assert.equal(reopened.dirty, true);
  await reopened.close();
  const db = openDatabase(rootDbPath(root), { readOnly: true });
  assert.equal(getMeta(db, "progress"), "half");
  db.close();
});

test("突然止まったあと: 世代が変わっていたら開き直さない", async () => {
  const { root, work } = setup();
  await (await WorkingCopy.create(work, root, { locationId: "L1", groupId: "G1" })).close();
  const wc = await WorkingCopy.checkout(work, root, "L1");
  wc.closeKeepingCopy();
  const other = openDatabase(rootDbPath(root));
  setMeta(other, META.dbGeneration, 9);
  other.close();
  const [info] = WorkingCopy.listLeftovers(work);
  assert.throws(() => WorkingCopy.reopen(work, info!), DbConflictError);
});

test("DB がない・壊れている・別の同期先のもの", async () => {
  const { root, work } = setup();
  assert.throws(() => readRootMeta(root), DbNotFoundError);
  fs.writeFileSync(rootDbPath(root), "this is not a sqlite file");
  assert.throws(() => readRootMeta(root), DbCorruptError);
  fs.rmSync(rootDbPath(root));
  await (await WorkingCopy.create(work, root, { locationId: "L1", groupId: "G1" })).close();
  await assert.rejects(WorkingCopy.checkout(work, root, "OTHER"), DbConflictError);
});

test("ルートにすでに DB があるところへ create しない", async () => {
  const { root, work } = setup();
  await (await WorkingCopy.create(work, root, { locationId: "L1", groupId: "G1" })).close();
  await assert.rejects(WorkingCopy.create(work, root, { locationId: "L2", groupId: "G1" }), DbConflictError);
  assert.equal(readRootMeta(root).locationId, "L1");
});

test("突然止まったあと: コピーの本体がなければ開き直さない（空の DB を書き戻さない）", async () => {
  const { root, work } = setup();
  const wc = await WorkingCopy.create(work, root, { locationId: "loc-1", groupId: "g" });
  wc.closeKeepingCopy();
  fs.rmSync(WorkingCopy.dbFile(work, "loc-1"));
  const info = WorkingCopy.listLeftovers(work)[0]!;
  assert.throws(() => WorkingCopy.reopen(work, info), DbCorruptError);
  // 中身のない空のファイルも同じ
  fs.writeFileSync(WorkingCopy.dbFile(work, "loc-1"), "");
  assert.throws(() => WorkingCopy.reopen(work, info), DbCorruptError);
  assert.equal(readRootMeta(root).locationId, "loc-1");
});

test("書き戻し: meta のないコピーでは同期先の DB を上書きしない", async () => {
  const { root, work } = setup();
  const wc = await WorkingCopy.create(work, root, { locationId: "loc-1", groupId: "g" });
  wc.db.exec("DELETE FROM meta WHERE key IN ('location_id', 'group_id')");
  wc.markDirty();
  await assert.rejects(() => wc.commit(), DbCorruptError);
  assert.deepEqual(readRootMeta(root), { locationId: "loc-1", groupId: "g", generation: 1 });
  wc.closeKeepingCopy();
});
