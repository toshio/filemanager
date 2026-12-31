// SQLite の開き方と、meta 表の読み書き。

import { DatabaseSync } from "node:sqlite";
import { migrate } from "./schema.ts";

export interface OpenOptions {
  readOnly?: boolean;
}

/**
 * DB を開く。書き込み用に開くときはスキーマを最新にする。
 * WAL は使わない（Windows 側のドライブとの相性。要件 8.1）。
 */
export function openDatabase(file: string, opts: OpenOptions = {}): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly: opts.readOnly ?? false, timeout: 5000 });
  try {
    if (!opts.readOnly) {
      db.exec("PRAGMA journal_mode = DELETE");
      db.exec("PRAGMA synchronous = FULL");
      migrate(db);
    }
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

/** SQLite の簡易な点検（要件 8.3 の 5）。問題がなければ true */
export function quickCheck(db: DatabaseSync): boolean {
  const rows = db.prepare("PRAGMA quick_check").all();
  return rows.length === 1 && rows[0]?.quick_check === "ok";
}

export function getMeta(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? String(row.value) : undefined;
}

export function setMeta(db: DatabaseSync, key: string, value: string | number): void {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, String(value));
}

/** まとめて書き込む。途中で例外が出たら元に戻す */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** meta 表のキー */
export const META = {
  locationId: "location_id",
  groupId: "group_id",
  /** 同期先のルートへ書き戻すたびに 1 増える（要件 8.3 の 4） */
  dbGeneration: "db_generation",
  createdAt: "created_at",
  /** 前回の同期状態の世代番号（要件 8.1） */
  baselineGeneration: "baseline_generation",
} as const;
