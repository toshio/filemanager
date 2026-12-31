// 同期先の DB の予備（世代ごとのバックアップ）。
// - 同期先の DB を書き戻しで置き換える前に、それまでの版を data/backups/<同期先 ID>/ に写す
// - 書き戻しはよく起きる（説明の保存、スキャン中の定期的な書き戻し）ので、前の予備から一定の時間が経ったときだけ取る
// - 写したものは点検し（同期先 ID が合い、SQLite として壊れていない）、だめなら残さない
// - 同期先ごとに新しいものから keep 個を残し、古いものは消す

import fs from "node:fs";
import path from "node:path";
import { copyFileContents } from "../fsutil.ts";
import { META, getMeta, openDatabase, quickCheck } from "./database.ts";

export interface BackupPolicy {
  /** 同期先ごとに残す数。0 なら取らない */
  keep: number;
  /** 前の予備からこの時間が経っていなければ取らない */
  minIntervalMs: number;
}

export const DEFAULT_BACKUP_POLICY: BackupPolicy = { keep: 5, minIntervalMs: 60 * 60_000 };

export interface BackupEntry {
  file: string;
  generation: number;
  createdAt: number;
  size: number;
}

/** data/work の隣の data/backups */
export function backupDirOf(workDir: string): string {
  return path.join(path.dirname(workDir), "backups");
}

const NAME = /^g(\d+)-(\d+)\.sqlite$/;

/** 新しい順 */
export function listBackups(backupDir: string, locationId: string): BackupEntry[] {
  const dir = path.join(backupDir, locationId);
  if (!fs.existsSync(dir)) return [];
  const out: BackupEntry[] = [];
  for (const name of fs.readdirSync(dir)) {
    const m = NAME.exec(name);
    if (!m) continue;
    const file = path.join(dir, name);
    out.push({ file, generation: Number(m[1]), createdAt: Number(m[2]), size: fs.statSync(file).size });
  }
  return out.sort((a, b) => b.createdAt - a.createdAt || b.generation - a.generation);
}

/** 写したものが、その同期先の DB として使えるか */
export function isUsableBackup(file: string, locationId: string): boolean {
  try {
    const db = openDatabase(file, { readOnly: true });
    try {
      return quickCheck(db) && getMeta(db, META.locationId) === locationId && !!getMeta(db, META.groupId);
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/**
 * 同期先のルートの DB（世代 generation）を予備に写す。前の予備が新しければ何もしない。
 * 取ったら true。失敗しても例外は投げない（書き戻しは止めない）
 */
export function backupRootDb(
  policy: BackupPolicy,
  backupDir: string,
  locationId: string,
  rootDb: string,
  generation: number,
  now = Date.now(),
): boolean {
  if (policy.keep <= 0) return false;
  const existing = listBackups(backupDir, locationId);
  if (existing[0] && now - existing[0].createdAt < policy.minIntervalMs) return false;
  if (existing.some((b) => b.generation === generation)) return false; // この世代はもう写してある
  const dir = path.join(backupDir, locationId);
  const file = path.join(dir, `g${String(generation).padStart(8, "0")}-${now}.sqlite`);
  const tmp = `${file}.copying`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    copyFileContents(rootDb, tmp);
    if (!isUsableBackup(tmp, locationId)) {
      console.warn(`[backup] ${locationId}: the database failed the check and was not backed up`);
      fs.rmSync(tmp, { force: true });
      return false;
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    console.warn(`[backup] ${locationId}: could not back up the database: ${(e as Error).message}`);
    return false;
  }
  for (const old of listBackups(backupDir, locationId).slice(policy.keep)) fs.rmSync(old.file, { force: true });
  return true;
}
