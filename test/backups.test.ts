import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { getMeta, openDatabase, setMeta } from "../src/server/db/database.ts";
import { DEFAULT_BACKUP_POLICY, backupDirOf, backupRootDb, listBackups } from "../src/server/db/backups.ts";
import { WorkingCopy, readRootMeta, rootDbPath } from "../src/server/db/workingCopy.ts";
import { parseConfig } from "../src/server/config.ts";
import { makeTempDir } from "./helpers/tmp.ts";

function setup() {
  const base = makeTempDir();
  const root = path.join(base, "root");
  const work = path.join(base, "data", "work");
  fs.mkdirSync(root);
  return { base, root, work, backups: backupDirOf(work) };
}

test("予備: 置き換える前の版を写す。間隔を空け、新しいものから keep 個を残す", async (t) => {
  const s = setup();
  WorkingCopy.backupPolicy = { keep: 2, minIntervalMs: 0 };
  t.after(() => (WorkingCopy.backupPolicy = DEFAULT_BACKUP_POLICY));
  const wc = await WorkingCopy.create(s.work, s.root, { locationId: "loc", groupId: "g" });
  assert.equal(listBackups(s.backups, "loc").length, 0); // 新しく作ったときは、置き換える前の版がない
  for (let i = 1; i <= 3; i++) {
    setMeta(wc.db, "probe", String(i));
    wc.markDirty();
    await wc.commit();
    await new Promise((r) => setTimeout(r, 2)); // 名前の時刻が重ならないように
  }
  const list = listBackups(s.backups, "loc");
  assert.deepEqual(list.map((b) => b.generation), [3, 2]); // 世代 1〜3 を置き換える前に写し、古い 1 を消した
  const db = openDatabase(list[0]!.file, { readOnly: true });
  assert.equal(getMeta(db, "probe"), "2"); // 世代 3 は probe=2 を書き戻したもの
  db.close();
  await wc.close();

  // 間隔の中なら取らない
  WorkingCopy.backupPolicy = { keep: 5, minIntervalMs: 60_000 };
  const wc2 = await WorkingCopy.checkout(s.work, s.root, "loc");
  wc2.markDirty();
  await wc2.close();
  assert.equal(listBackups(s.backups, "loc").length, 2);
});

test("予備: 壊れた DB（meta がない）は予備に残さない。keep 0 なら取らない", () => {
  const s = setup();
  const file = path.join(s.base, "broken.sqlite");
  const db = openDatabase(file);
  setMeta(db, "db_generation", 65);
  db.close();
  const orig = console.warn;
  console.warn = () => {};
  try {
    assert.equal(backupRootDb({ keep: 3, minIntervalMs: 0 }, s.backups, "loc", file, 65), false);
  } finally {
    console.warn = orig;
  }
  assert.equal(listBackups(s.backups, "loc").length, 0);
  assert.equal(backupRootDb({ keep: 0, minIntervalMs: 0 }, s.backups, "loc", file, 65), false);
});

test("設定: backups", () => {
  assert.deepEqual(parseConfig({ backups: {} }).backups, { keep: 5, intervalMinutes: 60 });
  assert.deepEqual(parseConfig({ backups: { keep: 0, intervalMinutes: 10 } }).backups, { keep: 0, intervalMinutes: 10 });
  assert.throws(() => parseConfig({ backups: { keep: -1 } }), /keep/);
});

test("restore-db: 一覧を出し、選んだ版に戻す。今の DB と作業用のコピーは data/repair に残す", async (t) => {
  const s = setup();
  const home = s.base;
  WorkingCopy.backupPolicy = { keep: 5, minIntervalMs: 0 };
  t.after(() => (WorkingCopy.backupPolicy = DEFAULT_BACKUP_POLICY));
  fs.writeFileSync(
    path.join(home, "config.json"),
    JSON.stringify({ groups: [{ id: "g", name: "G", locations: [{ id: "loc", name: "L", path: s.root, hashing: "on-scan" }] }] }),
  );
  const wc = await WorkingCopy.create(s.work, s.root, { locationId: "loc", groupId: "g" });
  setMeta(wc.db, "probe", "good");
  wc.markDirty();
  await wc.commit(); // 世代 1 → 2（世代 1 を予備に）
  setMeta(wc.db, "probe", "later");
  wc.markDirty();
  await wc.commit(); // 世代 2 → 3（世代 2 = probe good を予備に）
  wc.closeKeepingCopy();
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [path.resolve(import.meta.dirname, "../scripts/restore-db.ts"), ...args], {
      env: { ...process.env, FILEMANAGER_HOME: home },
      encoding: "utf8",
    });
  assert.match(run("loc"), /1\. generation 2[\s\S]*2\. generation 1/);
  assert.match(run("loc", "1"), /restored/);
  const db = openDatabase(rootDbPath(s.root), { readOnly: true });
  assert.equal(getMeta(db, "probe"), "good");
  db.close();
  assert.equal(readRootMeta(s.root).generation, 2);
  assert.ok(!fs.existsSync(WorkingCopy.infoFile(s.work, "loc")));
  assert.ok(fs.readdirSync(path.join(home, "data", "repair")).some((n) => n.startsWith("loc-")));
});

test("restore-db new: 予備がなくても、同じ同期先 ID で空の DB を作り直す", async () => {
  const s = setup();
  const home = s.base;
  const other = path.join(home, "other");
  fs.mkdirSync(other);
  fs.writeFileSync(
    path.join(home, "config.json"),
    JSON.stringify({
      groups: [
        {
          id: "photo",
          name: "G",
          locations: [
            { id: "loc", name: "L", path: s.root, hashing: "on-scan" },
            { id: "loc2", name: "O", path: other, hashing: "on-scan" },
          ],
        },
      ],
    }),
  );
  (await WorkingCopy.create(s.work, other, { locationId: "loc2", groupId: "old-uuid" })).closeKeepingCopy();
  WorkingCopy.discard(s.work, "loc2");
  // 壊れた DB（meta が世代番号だけ）
  const db = openDatabase(rootDbPath(s.root));
  setMeta(db, "db_generation", 65);
  db.close();
  const out = execFileSync(process.execPath, [path.resolve(import.meta.dirname, "../scripts/restore-db.ts"), "loc", "new"], {
    env: { ...process.env, FILEMANAGER_HOME: home },
    encoding: "utf8",
  });
  assert.match(out, /recreated an empty database/);
  assert.deepEqual(readRootMeta(s.root), { locationId: "loc", groupId: "old-uuid", generation: 1 });
  assert.ok(fs.readdirSync(path.join(home, "data", "repair")).some((n) => n.startsWith("loc-")));
});
