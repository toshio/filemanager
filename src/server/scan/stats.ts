// 同期先の状態の集計（docs/ui.md S1、S2）と、その控え（data/stats.json）。
//
// 同期先の DB はクラウドの同期フォルダーにあることもあり、一覧を開くたびに集計すると読み込みが重い。
// そのため、スキャンが終わったときなどに集計して控えに残し、画面にはその控えを出す。
// 接続されていない同期先も、最後に見たときの状態を出せる。

import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  FolderList,
  LocationStats,
  ScanRecord,
  ScanStatus,
  UnreadableEntry,
} from "../../shared/types.ts";
import { isAlwaysExcluded, pathKey } from "../paths.ts";

function num(v: unknown): number | undefined {
  return v === null || v === undefined ? undefined : Number(v);
}

function toScanRecord(row: Record<string, unknown>): ScanRecord {
  const r: ScanRecord = {
    id: Number(row.id),
    startedAt: Number(row.started_at),
    status: String(row.status) as ScanStatus,
    dropFlag: Number(row.drop_flag) === 1,
  };
  const set = <K extends keyof ScanRecord>(k: K, v: ScanRecord[K] | undefined) => {
    if (v !== undefined) r[k] = v;
  };
  set("finishedAt", num(row.finished_at));
  set("fileCount", num(row.file_count));
  set("totalSize", num(row.total_size));
  set("prevFileCount", num(row.prev_file_count));
  set("prevTotalSize", num(row.prev_total_size));
  set("dropConfirmedAt", num(row.drop_confirmed_at));
  if (row.error !== null && row.error !== undefined) r.error = String(row.error);
  if (row.scope !== null && row.scope !== undefined) r.scope = String(row.scope);
  return r;
}

/**
 * scans 表に scope 列があるか。ルートの DB を読み取り専用で開いたときは、
 * 古いスキーマのまま（スキャンしたことがない同期先など）のことがある
 */
function hasScope(db: DatabaseSync): boolean {
  return db.prepare("PRAGMA table_info(scans)").all().some((c) => c.name === "scope");
}

/** 同期先の DB（作業用のコピーでもルートのものでもよい）から集計する */
export function readStats(db: DatabaseSync): LocationStats {
  const f = db
    .prepare(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(size), 0) AS s,
              COALESCE(SUM(hash IS NOT NULL), 0) AS hn,
              COALESCE(SUM(CASE WHEN hash IS NOT NULL THEN size ELSE 0 END), 0) AS hs,
              COALESCE(SUM(online_only), 0) AS on_n,
              COALESCE(SUM(CASE WHEN online_only = 1 THEN size ELSE 0 END), 0) AS on_s
       FROM files`,
    )
    .get()!;
  const u = db.prepare("SELECT COUNT(*) AS n FROM unreadable").get()!;
  const full = hasScope(db) ? "scope IS NULL" : "1";
  const last = db.prepare("SELECT * FROM scans ORDER BY id DESC LIMIT 1").get();
  const done = db.prepare(`SELECT * FROM scans WHERE status = 'completed' AND ${full} ORDER BY id DESC LIMIT 1`).get();
  // 確認待ちの警告: 最後のルート全体のスキャン以降の、確認していない急な減少
  const drops = db
    .prepare(
      `SELECT * FROM scans WHERE status = 'completed' AND drop_flag = 1 AND drop_confirmed_at IS NULL AND id >= ?
       ORDER BY id`,
    )
    .all(done ? Number(done.id) : 0);
  const stats: LocationStats = {
    fileCount: Number(f.n),
    totalSize: Number(f.s),
    hashedCount: Number(f.hn),
    hashedSize: Number(f.hs),
    onlineOnlyCount: Number(f.on_n),
    onlineOnlySize: Number(f.on_s),
    unreadableCount: Number(u.n),
    dropWarnings: drops.map(toScanRecord),
    updatedAt: Date.now(),
  };
  if (last) stats.lastScan = toScanRecord(last);
  if (done) stats.lastCompletedScan = toScanRecord(done);
  return stats;
}

/**
 * ルート直下のフォルダーの一覧（フォルダー単位のスキャン。要件 5 の 1）。
 * names はディスク上のフォルダー名（呼び出し側でルートを読んで渡す）。件数と日時は DB から集計する。
 */
export function readFolders(db: DatabaseSync, names: string[]): FolderList {
  const counts = new Map<string, { n: number; s: number }>();
  for (const r of db
    .prepare(
      `SELECT substr(path_key, 1, instr(path_key, '/') - 1) AS top, COUNT(*) AS n, COALESCE(SUM(size), 0) AS s
       FROM files WHERE instr(path_key, '/') > 0 GROUP BY top`,
    )
    .all()) {
    counts.set(String(r.top), { n: Number(r.n), s: Number(r.s) });
  }
  const root = db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS s FROM files WHERE instr(path_key, '/') = 0")
    .get()!;
  // フォルダーごとの最後のスキャン（ルート全体のスキャンは、すべてのフォルダーをスキャンしたものとして数える）
  let lastFull: number | undefined;
  const lastByFolder = new Map<string, number>();
  if (hasScope(db)) {
    const f = db.prepare("SELECT MAX(finished_at) AS t FROM scans WHERE status = 'completed' AND scope IS NULL").get();
    lastFull = num(f?.t);
    for (const r of db
      .prepare(
        "SELECT scope, MAX(finished_at) AS t FROM scans WHERE status = 'completed' AND scope IS NOT NULL GROUP BY scope",
      )
      .all()) {
      const key = pathKey(String(r.scope));
      lastByFolder.set(key, Math.max(lastByFolder.get(key) ?? 0, Number(r.t)));
    }
  } else {
    lastFull = num(db.prepare("SELECT MAX(finished_at) AS t FROM scans WHERE status = 'completed'").get()?.t);
  }
  const folders = names
    .filter((n) => !isAlwaysExcluded(n))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const key = pathKey(name);
      const c = counts.get(key);
      const t = Math.max(lastFull ?? 0, lastByFolder.get(key) ?? 0);
      return { name, fileCount: c?.n ?? 0, totalSize: c?.s ?? 0, ...(t > 0 ? { lastScannedAt: t } : {}) };
    });
  return { folders, rootFileCount: Number(root.n), rootTotalSize: Number(root.s) };
}

export function readUnreadable(db: DatabaseSync, limit: number): { total: number; items: UnreadableEntry[] } {
  const total = Number(db.prepare("SELECT COUNT(*) AS n FROM unreadable").get()!.n);
  const items = db
    .prepare("SELECT path, is_dir, error FROM unreadable ORDER BY path LIMIT ?")
    .all(limit)
    .map((r) => ({ path: String(r.path), isDir: Number(r.is_dir) === 1, error: String(r.error) }));
  return { total, items };
}

/** 同期先ごとの集計の控え（data/stats.json） */
export class StatsStore {
  readonly file: string;
  #data: Record<string, LocationStats>;

  constructor(file: string) {
    this.file = file;
    this.#data = {};
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (raw && typeof raw === "object" && !Array.isArray(raw)) this.#data = raw as Record<string, LocationStats>;
    } catch {
      // ない・壊れている場合は空から始める（控えなので、次の集計で作り直せる）
    }
  }

  get(locationId: string): LocationStats | undefined {
    return this.#data[locationId];
  }

  set(locationId: string, stats: LocationStats): void {
    this.#data[locationId] = stats;
    this.#save();
  }

  delete(locationId: string): void {
    if (!(locationId in this.#data)) return;
    delete this.#data[locationId];
    this.#save();
  }

  #save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.#data));
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.warn(`[warn] cannot save ${this.file}: ${(e as Error).message}`);
    }
  }
}
