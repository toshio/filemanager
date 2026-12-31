import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SyncJobInfo } from "../src/shared/types.ts";
import { ConfigStore } from "../src/server/config.ts";
import { rootDbPath } from "../src/server/db/workingCopy.ts";
import { DiffService } from "../src/server/diff/load.ts";
import { JobManager } from "../src/server/jobs.ts";
import { LocationManager } from "../src/server/locations.ts";
import { NotesStore, normalizeNoteInput } from "../src/server/notes/store.ts";
import { ViewerService } from "../src/server/viewer/service.ts";
import { makeTempDir, writeFile } from "./helpers/tmp.ts";

const T0 = 1_700_000_000_000;

async function setup() {
  const base = makeTempDir();
  const config = new ConfigStore(path.join(base, "config.json"));
  const mgr = new LocationManager(config, path.join(base, "data", "work"));
  const diffs = new DiffService(mgr);
  const jobs = new JobManager(mgr, { diffs });
  const notes = new NotesStore(mgr, { flushDelayMs: 60_000 });
  const viewer = new ViewerService(diffs, notes, (id) => config.findGroup(id)?.primary);
  const g = mgr.createGroup("Photos", "photos");
  const mk = async (name: string) => {
    const root = path.join(base, name);
    fs.mkdirSync(root);
    return { root, id: (await mgr.addLocation(g.id, { name, path: root })).id };
  };
  const local = await mk("Local");
  const cloud = await mk("Cloud");
  const scanAll = async () => {
    for (const l of [local, cloud]) {
      const done = await jobs.wait(jobs.startScan(l.id).id);
      assert.equal(done.state, "completed", done.message ?? "");
    }
  };
  /** 同期先のルートの DB にある説明（書き戻したあとの状態） */
  const rootNotes = (root: string) => {
    const db = new DatabaseSync(rootDbPath(root), { readOnly: true });
    try {
      return db.prepare("SELECT path_key, description, favorite, deleted FROM notes ORDER BY path_key").all();
    } finally {
      db.close();
    }
  };
  return { base, config, mgr, diffs, jobs, notes, viewer, g, local, cloud, scanAll, rootNotes };
}

test("説明: すべての同期先に書き、書き戻す。★を外して空にすると消した記録を残す", async () => {
  const t = await setup();
  writeFile(t.local.root, "2026/a.jpg", "a", T0);
  writeFile(t.cloud.root, "2026/a.jpg", "a", T0);
  await t.scanAll();
  const r = await t.viewer.save(t.g.id, { key: "2026/a.jpg", favorite: false, description: "海辺で", tags: ["旅行", " 旅行 ", ""] });
  assert.deepEqual(r.savedTo, ["Local", "Cloud"]);
  assert.equal(r.note?.favorite, true); // 説明があれば★も付く
  assert.deepEqual(r.note?.tags, ["旅行"]);
  await t.notes.flush();
  for (const root of [t.local.root, t.cloud.root]) {
    assert.deepEqual(t.rootNotes(root).map((x) => [x.path_key, x.description, x.favorite, x.deleted]), [["2026/a.jpg", "海辺で", 1, 0]]);
  }
  const d = await t.viewer.detail(t.g.id, "2026/a.jpg");
  assert.equal(d.note?.description, "海辺で");
  assert.equal(d.contentChanged, false);

  const removed = await t.viewer.save(t.g.id, { key: "2026/a.jpg", favorite: false, description: "", tags: [] });
  assert.equal(removed.note, undefined);
  await t.notes.flush();
  assert.equal(t.rootNotes(t.local.root)[0]!.deleted, 1);
  assert.equal(t.notes.list(t.g.id).size, 0);
});

test("説明: 接続されていなかった同期先には、次に読んだときに書き足す。新しいほうが勝つ", async () => {
  const t = await setup();
  writeFile(t.local.root, "a.jpg", "a", T0);
  writeFile(t.cloud.root, "a.jpg", "a", T0);
  await t.scanAll();
  // Cloud が外れている間に書く
  const hidden = `${t.cloud.root}-away`;
  fs.renameSync(t.cloud.root, hidden);
  const r = await t.viewer.save(t.g.id, { key: "a.jpg", favorite: true, description: "v1", tags: [] });
  assert.deepEqual([r.savedTo, r.pending], [["Local"], ["Cloud"]]);
  await t.notes.flush();
  fs.renameSync(hidden, t.cloud.root);
  assert.equal(t.notes.list(t.g.id).get("a.jpg")?.description, "v1");
  await new Promise((res) => setTimeout(res, 50)); // 裏の書き足し
  await t.notes.flush();
  assert.deepEqual(t.rootNotes(t.cloud.root).map((x) => x.description), ["v1"]);
});

test("ファイルビューワ: 直下だけ、★だけ（下の階層も）、検索。表示に使う版は Primary を優先", async () => {
  const t = await setup();
  writeFile(t.local.root, "2026/a.jpg", "a", T0);
  writeFile(t.cloud.root, "2026/a.jpg", "a", T0);
  writeFile(t.cloud.root, "2026/05/b.jpg", "b", T0);
  writeFile(t.local.root, "top.txt", "t", T0);
  await t.scanAll();
  assert.deepEqual(t.viewer.list(t.g.id, { folder: "2026" }).files.map((f) => [f.path, f.locationName]), [["2026/a.jpg", "Local"]]);
  t.mgr.updateGroup(t.g.id, { primary: t.cloud.id });
  assert.equal(t.viewer.list(t.g.id, { folder: "2026" }).files[0]!.locationName, "Cloud");
  assert.deepEqual(t.viewer.list(t.g.id).files.map((f) => f.path), ["top.txt"]);

  await t.viewer.save(t.g.id, { key: "2026/05/b.jpg", favorite: true, description: "", tags: ["family"] });
  const fav = t.viewer.list(t.g.id, { favorites: true });
  assert.deepEqual(fav.files.map((f) => [f.path, f.favorite, f.hasDescription, f.tags]), [["2026/05/b.jpg", true, false, ["family"]]]);
  assert.deepEqual(t.viewer.list(t.g.id, { q: "FAMILY" }).files.map((f) => f.path), ["2026/05/b.jpg"]);
  assert.deepEqual(t.viewer.list(t.g.id, { folder: "2025", favorites: true }).files, []);
  await assert.rejects(t.viewer.detail(t.g.id, "nope.jpg"), /not found/);
});

test("説明: 同期で移動したファイルは説明も移る。中身が変わったら知らせる", async () => {
  const t = await setup();
  writeFile(t.local.root, "old/a.jpg", "a", T0);
  writeFile(t.cloud.root, "old/a.jpg", "a", T0);
  await t.scanAll();
  const sync = async () => {
    const sel = t.diffs
      .compute(t.g.id)
      .rows.filter((r) => r.status !== "identical")
      .map((r) => ({ key: r.key, actionId: r.defaultAction }));
    if (sel.length === 0) return;
    const done = (await t.jobs.wait(t.jobs.startSync(t.g.id, sel, { confirmLargeTrash: true }).id)) as SyncJobInfo;
    assert.equal(done.state, "completed", done.message ?? "");
  };
  // 前回の同期状態を作るため、一度同期する
  writeFile(t.local.root, "seed.jpg", "s", T0);
  await t.jobs.wait(t.jobs.startScan(t.local.id).id);
  await sync();
  await t.viewer.save(t.g.id, { key: "old/a.jpg", favorite: true, description: "移動前", tags: [] });
  await t.notes.flush();
  // Local で移動して、同期で Cloud にも移す
  fs.mkdirSync(path.join(t.local.root, "new"));
  fs.renameSync(path.join(t.local.root, "old/a.jpg"), path.join(t.local.root, "new/a.jpg"));
  await t.jobs.wait(t.jobs.startScan(t.local.id).id);
  assert.equal(t.diffs.compute(t.g.id).rows.find((r) => r.status === "moved")?.key, "new/a.jpg");
  await sync();
  const list = t.notes.list(t.g.id);
  assert.deepEqual([...list.keys()], ["new/a.jpg"]);
  assert.equal(list.get("new/a.jpg")?.description, "移動前");

  // 中身を変える
  writeFile(t.local.root, "new/a.jpg", "changed!", T0 + 60_000);
  await t.jobs.wait(t.jobs.startScan(t.local.id).id);
  assert.equal((await t.viewer.detail(t.g.id, "new/a.jpg")).contentChanged, true);
});

test("説明の入力の検査", () => {
  assert.throws(() => normalizeNoteInput({ key: "a", path: "a", favorite: true, description: "x".repeat(20_001), tags: [] }), /too long/);
  assert.throws(() => normalizeNoteInput({ key: "a", path: "a", favorite: true, description: "", tags: ["x".repeat(51)] }), /tag is too long/);
  assert.equal(normalizeNoteInput({ key: "a", path: "a", favorite: false, description: "a\r\nb", tags: [] }).description, "a\nb");
});

test("ファイルビューワの画像: オンラインのみの版はサムネイルだけ（縮小画像は中身を読むので作らない）", async () => {
  const t = await setup();
  writeFile(t.local.root, "a.heic", "a", T0);
  await t.scanAll();
  const src = t.viewer.imageSource(t.g.id, "a.heic", "large");
  assert.equal(src.abs, path.join(t.local.root, "a.heic"));
  assert.ok(src.hash);
  // 中身を書かずに大きさだけ決めたファイル（使用ブロック数 0）を、オンラインのみに見立てる
  const abs = path.join(t.local.root, "a.heic");
  fs.rmSync(abs);
  const fd = fs.openSync(abs, "w");
  fs.ftruncateSync(fd, 100_000);
  fs.closeSync(fd);
  if (fs.statSync(abs).blocks === 0) {
    assert.throws(() => t.viewer.imageSource(t.g.id, "a.heic", "large"), /online-only/);
    assert.equal(t.viewer.imageSource(t.g.id, "a.heic", "thumb").hash, undefined); // スキャンのあとに変わった
  }
  assert.throws(() => t.viewer.imageSource(t.g.id, "nope.jpg", "thumb"), /not found/);
});
