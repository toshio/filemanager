// 同期先の DB を予備（data/backups）から戻す。予備がなければ、同じ同期先 ID で空の DB を作り直す。
// - 引数がなければ、同期先の ID と予備の数の一覧を出す
// - 引数が同期先 ID だけなら、予備の一覧を出す
// - 予備のファイル（一覧の番号でもよい）を付けると、その版に戻す
// - "new" を付けると、同じ同期先 ID で空の DB を置く（予備がないとき。記録はスキャンで作り直す）
// - サーバーを止めてから実行する。今の DB と作業用のコピー（data/work）は data/repair/ に移して残す
// - 戻したら、その同期先を Scan する（前回の同期状態は、ほかの同期先の DB のものが使われる）
// 使い方: npm run restore-db [-- <同期先 ID> [<番号 | ファイル | new>]]

import fs from "node:fs";
import path from "node:path";
import { backupDirOf, isUsableBackup, listBackups } from "../src/server/db/backups.ts";
import { WorkingCopy, readRootMeta, rootDbPath } from "../src/server/db/workingCopy.ts";
import { copyFileContents, renameWithRetry } from "../src/server/fsutil.ts";
import { TEMP_PREFIX } from "../src/server/paths.ts";

const home = process.env.FILEMANAGER_HOME ?? path.resolve(import.meta.dirname, "..");
const dataDir = path.join(home, "data");
const workDir = path.join(dataDir, "work");
const [id, pick] = process.argv.slice(2);
const cfg = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")) as {
  groups: { id: string; name: string; locations: { id: string; name: string; path: string }[] }[];
};
if (!id) {
  console.log("Locations (number of backups):");
  for (const g of cfg.groups) {
    for (const l of g.locations) {
      const n = listBackups(backupDirOf(workDir), l.id).length;
      console.log(`  ${g.name} / ${l.name}  ${l.id}  (${n})`);
    }
  }
  console.log("\nUsage: npm run restore-db -- <location ID> [<number | file | new>]");
  process.exit(0);
}
const group = cfg.groups.find((g) => g.locations.some((l) => l.id === id));
const loc = group?.locations.find((l) => l.id === id);
if (!group || !loc) {
  console.error(`${id}: not found in config.json`);
  process.exit(1);
}
const label = `${group.name} / ${loc.name}`;
const backups = listBackups(backupDirOf(workDir), id);

if (pick === undefined) {
  if (backups.length === 0) {
    console.log(`${label}: no backups in ${path.join(backupDirOf(workDir), id)}`);
    console.log(`To recreate an empty database: npm run restore-db -- ${id} new`);
    process.exit(0);
  }
  console.log(`${label}: backups (newest first)`);
  backups.forEach((b, i) => {
    console.log(`  ${i + 1}. generation ${b.generation}, ${new Date(b.createdAt).toLocaleString()}, ${(b.size / 1024 / 1024).toFixed(1)} MB  ${b.file}`);
  });
  console.log(`\nTo restore: npm run restore-db -- ${id} <number>`);
  process.exit(0);
}

const lock = path.join(dataDir, "server.lock");
if (fs.existsSync(lock)) {
  const pid = Number(fs.readFileSync(lock, "utf8"));
  let alive = false;
  try {
    if (pid > 0) process.kill(pid, 0);
    alive = pid > 0;
  } catch {
    alive = false;
  }
  if (alive) {
    console.error(`filemanager is running (pid ${pid}). Stop it first: sudo systemctl stop filemanager`);
    process.exit(1);
  }
}

const empty = pick === "new";
let source = "";
if (!empty) {
  const n = Number(pick);
  source = Number.isInteger(n) && n >= 1 && n <= backups.length ? backups[n - 1]!.file : path.resolve(pick);
  if (!fs.existsSync(source) || !isUsableBackup(source, id)) {
    console.error(`${source}: not a usable backup of ${label}`);
    process.exit(1);
  }
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const repairDir = path.join(dataDir, "repair");
fs.mkdirSync(repairDir, { recursive: true });
const file = rootDbPath(loc.path);
if (fs.existsSync(file)) copyFileContents(file, path.join(repairDir, `${id}-${stamp}.sqlite`));
for (const p of [WorkingCopy.dbFile(workDir, id), WorkingCopy.infoFile(workDir, id)]) {
  if (fs.existsSync(p)) fs.renameSync(p, path.join(repairDir, `${path.basename(p)}-${stamp}`));
}
fs.rmSync(`${WorkingCopy.dbFile(workDir, id)}-journal`, { force: true });
if (empty) {
  // グループ ID は、同じグループのほかの同期先の DB に合わせる（なければ config.json のもの）
  let groupId = group.id;
  for (const other of group.locations) {
    if (other.id === id) continue;
    try {
      groupId = readRootMeta(other.path).groupId;
      break;
    } catch {
      // 読めなければ次へ
    }
  }
  fs.rmSync(file, { force: true });
  const wc = await WorkingCopy.create(workDir, loc.path, { locationId: id, groupId });
  await wc.close();
  console.log(`${label}: recreated an empty database. The previous database was saved to ${repairDir}. Start the server and run Scan for this location.`);
} else {
  const tmp = path.join(loc.path, `${TEMP_PREFIX}restore-${stamp}`);
  copyFileContents(source, tmp);
  await renameWithRetry(tmp, file);
  console.log(`${label}: restored from ${source}. The previous database was saved to ${repairDir}. Start the server and run Scan for this location.`);
}
