import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../src/server/db/database.ts";
import { isValidScanFolder, isValidTopFolder, runScan } from "../src/server/scan/scanner.ts";
import { readFolders, readStats } from "../src/server/scan/stats.ts";
import type { HashingMode } from "../src/shared/types.ts";
import { makeTempDir, writeFile } from "./helpers/tmp.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function setup() {
  const base = makeTempDir();
  const root = path.join(base, "root");
  fs.mkdirSync(root);
  const db = openDatabase(path.join(base, "work.sqlite"));
  return { root, db };
}

function scan(
  db: DatabaseSync,
  root: string,
  hashing: HashingMode = "on-scan",
  signal = new AbortController().signal,
  folder?: string,
) {
  return runScan({ db, rootPath: root, hashing, detectOnlineOnly: false, signal, folder });
}
const scanFolder = (db: DatabaseSync, root: string, folder: string) =>
  scan(db, root, "on-scan", new AbortController().signal, folder);

function files(db: DatabaseSync): Record<string, { size: number; hash: string | null }> {
  const out: Record<string, { size: number; hash: string | null }> = {};
  for (const r of db.prepare("SELECT path, size, hash FROM files ORDER BY path").all()) {
    out[String(r.path)] = { size: Number(r.size), hash: r.hash === null ? null : String(r.hash) };
  }
  return out;
}

test("スキャン: ファイルを記録し、管理用のファイル・一時ファイル・シンボリックリンクは外す", async () => {
  const { root, db } = setup();
  writeFile(root, "a.jpg", "aaa");
  writeFile(root, "sub/b.jpg", "bb");
  writeFile(root, ".filemanager.sqlite", "x");
  writeFile(root, ".filemanager-trash/old.jpg", "x");
  writeFile(root, "sub/.filemanager-tmp-copy-1", "x");
  fs.symlinkSync(path.join(root, "a.jpg"), path.join(root, "link.jpg"));
  fs.symlinkSync(path.join(root, "sub"), path.join(root, "linkdir"));

  const r = await scan(db, root);
  assert.equal(r.status, "completed");
  assert.equal(r.fileCount, 2);
  assert.equal(r.totalSize, 5);
  assert.deepEqual(files(db), {
    "a.jpg": { size: 3, hash: sha("aaa") },
    "sub/b.jpg": { size: 2, hash: sha("bb") },
  });
  const st = readStats(db);
  assert.equal(st.fileCount, 2);
  assert.equal(st.hashedCount, 2);
  assert.equal(st.lastCompletedScan?.id, r.scanId);
});

test("スキャン: On demand ではハッシュを計算しない", async () => {
  const { root, db } = setup();
  writeFile(root, "a.jpg", "aaa");
  await scan(db, root, "on-demand");
  assert.deepEqual(files(db), { "a.jpg": { size: 3, hash: null } });
});

test("再スキャン: 変わっていないファイルはハッシュを使い回し、変わったものは計算し直し、消えたものは消す", async () => {
  const { root, db } = setup();
  writeFile(root, "same.jpg", "same", 1_700_000_000_000);
  writeFile(root, "changed.jpg", "v1", 1_700_000_000_000);
  writeFile(root, "gone.jpg", "gone");
  await scan(db, root);
  // 使い回されたことを確かめるため、DB のハッシュを目印の値に書き換えておく
  db.prepare("UPDATE files SET hash = 'marker' WHERE path = 'same.jpg'").run();

  writeFile(root, "changed.jpg", "v2-longer", 1_700_000_100_000);
  fs.rmSync(path.join(root, "gone.jpg"));
  writeFile(root, "new.jpg", "new");
  await scan(db, root);
  assert.deepEqual(files(db), {
    "changed.jpg": { size: 9, hash: sha("v2-longer") },
    "new.jpg": { size: 3, hash: sha("new") },
    "same.jpg": { size: 4, hash: "marker" },
  });

  // On demand の同期先でも、変わったファイルのハッシュは空にする
  writeFile(root, "changed.jpg", "v3", 1_700_000_200_000);
  await scan(db, root, "on-demand");
  assert.equal(files(db)["changed.jpg"]!.hash, null);
  assert.equal(files(db)["same.jpg"]!.hash, "marker");
});

test("急な減少: ファイル数が 1 割以上減ったら印を付ける", async () => {
  const { root, db } = setup();
  for (let i = 0; i < 10; i++) writeFile(root, `f${i}.jpg`, "x");
  assert.equal((await scan(db, root)).dropFlag, false);
  fs.rmSync(path.join(root, "f0.jpg"));
  assert.equal((await scan(db, root)).dropFlag, false); // 10 → 9 はちょうど 1 割（未満ではない）
  fs.rmSync(path.join(root, "f1.jpg"));
  fs.rmSync(path.join(root, "f2.jpg"));
  const r = await scan(db, root); // 9 → 7
  assert.equal(r.dropFlag, true);
  assert.equal(readStats(db).lastCompletedScan?.dropFlag, true);
  assert.equal(readStats(db).lastCompletedScan?.prevFileCount, 9);
});

test("中断: そこまでの結果は残し、見つからなかったファイルは消さない", async () => {
  const { root, db } = setup();
  writeFile(root, "a.jpg", "a");
  await scan(db, root);
  fs.rmSync(path.join(root, "a.jpg"));
  const ac = new AbortController();
  ac.abort();
  const r = await scan(db, root, "on-scan", ac.signal);
  assert.equal(r.status, "cancelled");
  assert.ok(files(db)["a.jpg"], "中断したスキャンでは消さない");
  assert.equal(readStats(db).lastScan?.status, "cancelled");
});

test("前回突然止まったスキャンは、次のスキャンで interrupted にする", async () => {
  const { root, db } = setup();
  db.prepare("INSERT INTO scans (started_at, status) VALUES (1, 'running')").run();
  await scan(db, root);
  const rows = db.prepare("SELECT status FROM scans ORDER BY id").all().map((r) => r.status);
  assert.deepEqual(rows, ["interrupted", "completed"]);
});

test("大文字・小文字だけが違うファイルは 1 つ目だけ記録し、2 つ目は読めないものとする", async () => {
  const { root, db } = setup();
  writeFile(root, "A.jpg", "1");
  writeFile(root, "a.jpg", "2");
  await scan(db, root);
  assert.equal(Object.keys(files(db)).length, 1);
  const u = db.prepare("SELECT path, error FROM unreadable").all();
  assert.equal(u.length, 1);
  assert.match(String(u[0]!.error), /different case/);
});

test("読めないディレクトリ: 中のファイルは消えたとは扱わず、前回の記録を残す", { skip: process.getuid?.() === 0 }, async () => {
  const { root, db } = setup();
  writeFile(root, "locked/a.jpg", "a");
  writeFile(root, "ok.jpg", "o");
  await scan(db, root);
  fs.chmodSync(path.join(root, "locked"), 0o000);
  try {
    const r = await scan(db, root);
    assert.equal(r.status, "completed");
    assert.ok(files(db)["locked/a.jpg"], "読めないディレクトリの中の記録は残す");
    const u = db.prepare("SELECT path, is_dir FROM unreadable").all();
    assert.deepEqual(u.map((x) => [x.path, x.is_dir]), [["locked", 1]]);
  } finally {
    fs.chmodSync(path.join(root, "locked"), 0o755);
  }
});

test("フォルダー単位のスキャン: そのフォルダーの中だけを更新し、ほかのフォルダーとルート直下には触らない", async () => {
  const { root, db } = setup();
  writeFile(root, "2023/a.jpg", "a");
  writeFile(root, "2024/b.jpg", "b");
  writeFile(root, "top.jpg", "t");
  await scan(db, root);

  fs.rmSync(path.join(root, "2023/a.jpg"));
  fs.rmSync(path.join(root, "top.jpg"));
  writeFile(root, "2024/b.jpg", "b-changed", 1_700_000_000_000);
  writeFile(root, "2024/sub/c.jpg", "c");
  const r = await scanFolder(db, root, "2024");
  assert.equal(r.status, "completed");
  assert.equal(r.fileCount, 2, "件数はフォルダーの中だけを数える");
  assert.deepEqual(files(db), {
    "2023/a.jpg": { size: 1, hash: sha("a") }, // ほかのフォルダーは前回のまま
    "2024/b.jpg": { size: 9, hash: sha("b-changed") },
    "2024/sub/c.jpg": { size: 1, hash: sha("c") },
    "top.jpg": { size: 1, hash: sha("t") }, // ルート直下はルート全体のスキャンでだけ更新する
  });

  await scanFolder(db, root, "2023");
  assert.equal(files(db)["2023/a.jpg"], undefined);

  // ルート全体のスキャンの「最後に済んだスキャン」は、フォルダー単位のスキャンでは変わらない
  const st = readStats(db);
  assert.equal(st.lastCompletedScan?.scope, undefined);
  assert.equal(st.lastScan?.scope, "2023");
});

test("フォルダー単位のスキャン: 読めないものの記録も、そのフォルダーの中だけを入れ替える", async () => {
  const { root, db } = setup();
  writeFile(root, "x/A.jpg", "1");
  writeFile(root, "x/a.jpg", "2");
  writeFile(root, "y/B.jpg", "1");
  writeFile(root, "y/b.jpg", "2");
  await scan(db, root);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM unreadable").get()!.n, 2);
  fs.rmSync(path.join(root, "y/b.jpg"));
  await scanFolder(db, root, "y");
  const u = db.prepare("SELECT path FROM unreadable").all().map((r) => String(r.path));
  assert.equal(u.length, 1);
  assert.match(u[0]!, /^x\//);
});

test("フォルダー単位のスキャン: 急な減少はフォルダーの中の件数で比べる", async () => {
  const { root, db } = setup();
  for (let i = 0; i < 20; i++) writeFile(root, `big/f${i}.jpg`, "x");
  for (let i = 0; i < 4; i++) writeFile(root, `small/f${i}.jpg`, "x");
  await scan(db, root);
  // 全体では 24 → 22（1 割未満）だが、small の中では 4 → 2
  fs.rmSync(path.join(root, "small/f0.jpg"));
  fs.rmSync(path.join(root, "small/f1.jpg"));
  const r = await scanFolder(db, root, "small");
  assert.equal(r.dropFlag, true);
  const st = readStats(db);
  assert.deepEqual(st.dropWarnings.map((w) => [w.scope, w.prevFileCount, w.fileCount]), [["small", 4, 2]]);
});

test("フォルダーの一覧: 件数と、フォルダーごとの最後のスキャン（ルート全体のスキャンも数える）", async () => {
  const { root, db } = setup();
  writeFile(root, "2023/a.jpg", "aa");
  writeFile(root, "2024/b.jpg", "b");
  writeFile(root, "top.jpg", "ttt");
  await scan(db, root);
  const full = readStats(db).lastCompletedScan!.finishedAt!;
  await new Promise((r) => setTimeout(r, 5));
  await scanFolder(db, root, "2024");
  const list = readFolders(db, ["2024", "2023", "empty", ".filemanager-trash"]);
  assert.deepEqual(
    list.folders.map((f) => [f.name, f.fileCount, f.totalSize]),
    [["2023", 1, 2], ["2024", 1, 1], ["empty", 0, 0]],
  );
  assert.equal(list.folders[0]!.lastScannedAt, full);
  assert.ok(list.folders[1]!.lastScannedAt! > full);
  assert.equal(list.rootFileCount, 1);
  assert.equal(list.rootTotalSize, 3);
});

test("フォルダー名の検査: ルート直下の 1 つの名前だけを受け付ける", () => {
  assert.equal(isValidTopFolder("2024"), true);
  for (const bad of ["", ".", "..", "a/b", "a\\b", ".filemanager-trash", ".filemanager-tmp-x"]) {
    assert.equal(isValidTopFolder(bad), false, bad);
  }
  assert.equal(isValidScanFolder("2026/05"), true);
  for (const bad of ["", "2026/", "/2026", "2026//05", "2026/../x", "a\\b", "2026/.filemanager-trash", ".filemanager-trash/x"]) {
    assert.equal(isValidScanFolder(bad), false, bad);
  }
});

test("同期の途中で残った書きかけのコピーはスキャンで片付ける（名前の変更の一時ファイルは残す）", async () => {
  const { root, db } = setup();
  writeFile(root, "sub/.filemanager-tmp-copy-abc", "partial");
  writeFile(root, "sub/.filemanager-tmp-rename-abc", "real content");
  writeFile(root, "sub/a.jpg", "a");
  await scan(db, root);
  assert.equal(fs.existsSync(path.join(root, "sub/.filemanager-tmp-copy-abc")), false);
  assert.equal(fs.existsSync(path.join(root, "sub/.filemanager-tmp-rename-abc")), true);
  assert.deepEqual(Object.keys(files(db)), ["sub/a.jpg"]);
});
