// スキャン（要件 5）。同期先の作業用のコピーの DB に、ファイルの一覧を記録する。
//
// 1. 一覧を取る（listing）: ルートから再帰的にたどり、パス・サイズ・更新日時を記録する。中身は読まない
//    - サイズと更新日時が DB と同じファイルは「変更なし」とし、DB のハッシュをそのまま使う（要件 5 の 3）
//    - 新しいファイル、変わったファイルはハッシュを空（未計算）にする
//    - 読めなかったディレクトリの中にあったファイルは、消えたとは扱わず DB に残す（要件 6.5 の 3）
// 2. ハッシュを計算する（hashing）: 同期先の設定が「On scan」のときだけ。未ダウンロードのファイルは読まない
//
// 中断（Cancel）しても、そこまでの結果は DB に残る（要件 5 の 7）。
//
// folder を指定すると、そのフォルダー（下の階層も可）の中だけをスキャンする（要件 5 の 1）。
// 消えたファイルの判定・読めないものの一覧・急な減少の検知・ハッシュの計算も、そのフォルダーの中だけで行う。

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { HashingMode, ScanProgress } from "../../shared/types.ts";
import { transaction } from "../db/database.ts";
import { TEMP_PREFIX, isAlwaysExcluded, pathKey } from "../paths.ts";

/** 急な減少とみなす割合（要件 6.5 の 4） */
export const DROP_RATIO = 0.9;
/** ハッシュの計算で、この時間読み込みが進まなければ「読めない」とする */
export const DEFAULT_READ_TIMEOUT_MS = 60_000;
const HASH_CHUNK = 1024 * 1024;
const FLUSH_ENTRIES = 500;
const FLUSH_INTERVAL_MS = 1000;
/** ファイルの情報（lstat）を同時に取る数。Windows 側のドライブでは 1 件ずつ待つと遅いため */
const STAT_CONCURRENCY = 16;

export class ScanCancelledError extends Error {
  override name = "ScanCancelledError";
}

export interface ScanOptions {
  db: DatabaseSync;
  rootPath: string;
  hashing: HashingMode;
  /** OneDrive の未ダウンロード（使用ブロック数 0）を見分けるか（要件 5 の 4） */
  detectOnlineOnly: boolean;
  signal: AbortSignal;
  /** フォルダー（"2026" や "2026/05"）。指定すると、その中だけをスキャンする */
  folder?: string | undefined;
  /**
   * フォルダーがなければ、中身が空のフォルダーとしてスキャンする（前回の記録を消す）。
   * 親のフォルダーが読めることは呼び出し側で確かめる
   */
  allowMissingFolder?: boolean;
  /** 進み具合。同じオブジェクトを書き換えていくので、呼び出し側は参照を持っておけばよい */
  progress?: ScanProgress;
  readTimeoutMs?: number;
}

export interface ScanResult {
  scanId: number;
  status: "completed" | "cancelled";
  fileCount: number;
  totalSize: number;
  dropFlag: boolean;
}

export function newProgress(): ScanProgress {
  return {
    phase: "starting",
    filesFound: 0,
    bytesFound: 0,
    filesToHash: 0,
    bytesToHash: 0,
    filesHashed: 0,
    bytesHashed: 0,
    unreadable: 0,
  };
}

interface FoundFile {
  key: string;
  /** ディスク上の実際の名前（NFD のままのこともある。ファイルを開くときにそのまま使う） */
  path: string;
  size: number;
  mtimeMs: number;
  onlineOnly: boolean;
}

function errorText(e: unknown): string {
  const err = e as NodeJS.ErrnoException;
  return err.code ? `${err.code}: ${err.message}` : String(err.message ?? e);
}

/** 1 回分のスキャンを実行する。失敗したら scans 表に記録して例外を投げ直す */
export async function runScan(opts: ScanOptions): Promise<ScanResult> {
  const { db, signal } = opts;
  const progress = opts.progress ?? newProgress();
  const scanner = new Scanner(opts, progress);
  try {
    return await scanner.run();
  } catch (e) {
    if (e instanceof ScanCancelledError || signal.aborted) {
      // 一覧の途中で止めた場合は、見つからなかったファイルを消さない（全体を見ていないため）
      scanner.flush();
      db.prepare("UPDATE scans SET status = 'cancelled', finished_at = ? WHERE id = ?").run(Date.now(), scanner.scanId);
      return { scanId: scanner.scanId, status: "cancelled", ...countFiles(db, scanner.prefix), dropFlag: false };
    }
    try {
      scanner.flush();
    } catch {
      // 記録できなくても、元の例外を優先する
    }
    if (scanner.scanId > 0) {
      db.prepare("UPDATE scans SET status = 'failed', finished_at = ?, error = ? WHERE id = ?").run(
        Date.now(),
        errorText(e),
        scanner.scanId,
      );
    }
    throw e;
  }
}

/** ファイル数と合計容量。prefix（"フォルダー/" のキー）を指定すると、その中だけを数える */
function countFiles(db: DatabaseSync, prefix = ""): { fileCount: number; totalSize: number } {
  const row = db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS s FROM files WHERE substr(path_key, 1, ?) = ?")
    .get(prefix.length, prefix);
  return { fileCount: Number(row?.n ?? 0), totalSize: Number(row?.s ?? 0) };
}

/**
 * スキャンする範囲のフォルダー（"2026" や "2026/05" のような相対パス）として正しいか。
 * どの階層も ".." や空でなく、常に除外するもの（退避フォルダーなど）の中でない
 */
export function isValidScanFolder(rel: string): boolean {
  if (typeof rel !== "string" || rel === "" || rel.includes("\\")) return false;
  const parts = rel.split("/");
  return parts.every((p) => isValidTopFolder(p)) && !isAlwaysExcluded(rel);
}

/** ルート直下のフォルダー名として正しいか（"/" や ".." を含まない、常に除外するものではない） */
export function isValidTopFolder(name: string): boolean {
  return (
    typeof name === "string" &&
    name !== "" &&
    name !== "." &&
    name !== ".." &&
    !/[\/\\\u0000-\u001f]/.test(name) &&
    !isAlwaysExcluded(name)
  );
}

class Scanner {
  readonly #opts: ScanOptions;
  readonly #progress: ScanProgress;
  readonly #db: DatabaseSync;
  scanId = 0;
  /** このスキャンで見つけたキー（大文字・小文字だけが違うファイルの検出用） */
  readonly #seen = new Set<string>();
  #pending: FoundFile[] = [];
  #pendingUnreadable: { path: string; isDir: boolean; error: string }[] = [];
  #pendingKeep: string[] = [];
  #lastFlush = Date.now();
  readonly #unreadableDirs: string[] = [];
  #upsert!: StatementSync;
  #addUnreadable!: StatementSync;
  #keep!: StatementSync;
  /** スキャンする範囲の始まり（"" はルート全体、フォルダー単位ならフォルダー名） */
  readonly #start: string;
  /** 範囲の中のキーの頭（"" はルート全体、フォルダー単位なら "フォルダー/" のキー） */
  readonly prefix: string;

  constructor(opts: ScanOptions, progress: ScanProgress) {
    this.#opts = opts;
    this.#db = opts.db;
    this.#progress = progress;
    if (opts.folder !== undefined && !isValidScanFolder(opts.folder)) throw new Error(`Invalid folder name: ${opts.folder}`);
    this.#start = opts.folder ?? "";
    this.prefix = opts.folder === undefined ? "" : `${pathKey(opts.folder)}/`;
  }

  #checkCancel(): void {
    if (this.#opts.signal.aborted) throw new ScanCancelledError("Scan cancelled");
  }

  async run(): Promise<ScanResult> {
    const db = this.#db;
    const now = Date.now();
    // 急な減少の検知は、スキャンの前の（範囲の中の）件数と容量で比べる。何もなければ比べない
    const before = countFiles(db, this.prefix);
    const prev = before.fileCount > 0 ? before : undefined;
    transaction(db, () => {
      // 前回突然止まったスキャンは「中断」として閉じる
      db.prepare("UPDATE scans SET status = 'interrupted' WHERE status = 'running'").run();
      this.#clearUnreadable();
      const r = db
        .prepare(
          "INSERT INTO scans (started_at, status, prev_file_count, prev_total_size, scope) VALUES (?, 'running', ?, ?, ?)",
        )
        .run(now, prev?.fileCount ?? null, prev?.totalSize ?? null, this.#opts.folder ?? null);
      this.scanId = Number(r.lastInsertRowid);
    });
    if (prev) this.#progress.expectedFiles = prev.fileCount;

    this.#upsert = db.prepare(`
      INSERT INTO files (path_key, path, size, mtime_ms, hash, online_only, seen_scan_id)
      VALUES (?, ?, ?, ?, NULL, ?, ?)
      ON CONFLICT(path_key) DO UPDATE SET
        hash = CASE WHEN files.size = excluded.size AND files.mtime_ms = excluded.mtime_ms THEN files.hash ELSE NULL END,
        path = excluded.path,
        size = excluded.size,
        mtime_ms = excluded.mtime_ms,
        online_only = excluded.online_only,
        seen_scan_id = excluded.seen_scan_id`);
    this.#addUnreadable = db.prepare(
      "INSERT OR REPLACE INTO unreadable (path, is_dir, error, scan_id) VALUES (?, ?, ?, ?)",
    );
    this.#keep = db.prepare("UPDATE files SET seen_scan_id = ? WHERE path_key = ?");

    // 1. 一覧を取る
    this.#progress.phase = "listing";
    await this.#walk();
    this.flush();
    const { fileCount, totalSize, dropFlag } = this.#finishListing(prev);

    // 2. ハッシュを計算する
    if (this.#opts.hashing === "on-scan") {
      this.#progress.phase = "hashing";
      await this.#hashAll();
    }
    this.#progress.currentPath = undefined;

    db.prepare("UPDATE scans SET status = 'completed', finished_at = ? WHERE id = ?").run(Date.now(), this.scanId);
    return { scanId: this.scanId, status: "completed", fileCount, totalSize, dropFlag };
  }

  /** 範囲の中の「読めないもの」の記録を消す（ほかのフォルダーの記録は残す） */
  #clearUnreadable(): void {
    const db = this.#db;
    if (this.prefix === "") {
      db.exec("DELETE FROM unreadable");
      return;
    }
    const del = db.prepare("DELETE FROM unreadable WHERE path = ?");
    const folderKey = this.prefix.slice(0, -1);
    for (const r of db.prepare("SELECT path FROM unreadable").all()) {
      const key = pathKey(String(r.path));
      if (key === folderKey || key.startsWith(this.prefix)) del.run(String(r.path));
    }
  }

  async #walk(): Promise<void> {
    const root = this.#opts.rootPath;
    const start = this.#start;
    // ルート（フォルダー単位なら、そのフォルダー）が読めないときはスキャン全体を失敗にする
    // （「すべて消えた」と扱わないため）
    await fs.promises.access(root, fs.constants.R_OK);
    if (start !== "") {
      let st: fs.Stats | undefined;
      try {
        st = await fs.promises.lstat(path.join(root, start));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT" || !this.#opts.allowMissingFolder) throw e;
      }
      if (!st) return; // なくなったフォルダー: 中身が空として扱う
      if (!st.isDirectory()) throw new Error(`${start} is not a folder`);
    }
    const stack: string[] = [start];
    while (stack.length > 0) {
      this.#checkCancel();
      const rel = stack.pop()!;
      const abs = rel === "" ? root : path.join(root, rel);
      let dir: fs.Dir;
      try {
        dir = await fs.promises.opendir(abs);
      } catch (e) {
        if (rel === start) throw e;
        this.#unreadable(rel, true, e);
        continue;
      }
      // ファイルの情報は、まとめて並行に取る
      let batch: [string, string][] = [];
      const runBatch = async () => {
        const items = batch;
        batch = [];
        await Promise.all(items.map(([r, a]) => this.#file(r, a)));
      };
      try {
        for await (const ent of dir) {
          this.#checkCancel();
          const childRel = rel === "" ? ent.name : `${rel}/${ent.name}`;
          if (isAlwaysExcluded(childRel)) {
            // 同期の途中で止まって残った、書きかけのコピーを片付ける（要件 8.1）。
            // スキャンと同期は同じ同期先で同時に動かないので、使用中のものではない。
            // 名前の変更の一時ファイル（-rename-）は中身が本物なので消さない
            if (ent.isFile() && ent.name.startsWith(`${TEMP_PREFIX}copy-`)) {
              await fs.promises.rm(path.join(abs, ent.name), { force: true }).catch(() => undefined);
            }
            continue;
          }
          // シンボリックリンクはたどらない（要件 5 の 11）
          if (ent.isSymbolicLink()) continue;
          if (ent.isDirectory()) {
            stack.push(childRel);
            continue;
          }
          batch.push([childRel, path.join(abs, ent.name)]);
          if (batch.length >= STAT_CONCURRENCY) await runBatch();
        }
        await runBatch();
      } catch (e) {
        if (e instanceof ScanCancelledError) throw e;
        // 一覧の途中で読めなくなった（ドライブが外れた、など）
        if (rel === start) throw e;
        await runBatch().catch(() => undefined);
        this.#unreadable(rel, true, e);
      }
    }
  }

  async #file(rel: string, abs: string): Promise<void> {
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(abs);
    } catch (e) {
      this.#unreadable(rel, false, e);
      // 情報が取れなくても、ファイルはあるので DB の記録は残す
      this.#pendingKeep.push(pathKey(rel));
      return;
    }
    if (st.isDirectory()) {
      // 種類がわからなかった項目がディレクトリだった場合は、たどらずに読めないものとする（まれ）
      this.#unreadable(rel, true, new Error("Unexpected directory entry type"));
      return;
    }
    if (!st.isFile()) return; // デバイスファイルなどは扱わない
    const key = pathKey(rel);
    if (this.#seen.has(key)) {
      this.#unreadable(rel, false, new Error("Another file with the same name in different case exists"));
      return;
    }
    this.#seen.add(key);
    const onlineOnly = this.#opts.detectOnlineOnly && st.blocks === 0 && st.size > 0;
    this.#pending.push({ key, path: rel, size: st.size, mtimeMs: Math.floor(st.mtimeMs), onlineOnly });
    this.#progress.filesFound++;
    this.#progress.bytesFound += st.size;
    this.#progress.currentPath = rel;
    this.#maybeFlush();
  }

  #unreadable(rel: string, isDir: boolean, e: unknown): void {
    this.#pendingUnreadable.push({ path: rel, isDir, error: errorText(e) });
    if (isDir) this.#unreadableDirs.push(pathKey(rel));
    this.#progress.unreadable++;
    this.#maybeFlush();
  }

  #maybeFlush(): void {
    const n = this.#pending.length + this.#pendingUnreadable.length + this.#pendingKeep.length;
    if (n >= FLUSH_ENTRIES || Date.now() - this.#lastFlush >= FLUSH_INTERVAL_MS) this.flush();
  }

  /** たまった記録を DB に書く（まとめて 1 回のトランザクションで） */
  flush(): void {
    if (this.scanId === 0) return;
    const files = this.#pending;
    const unreadable = this.#pendingUnreadable;
    const keep = this.#pendingKeep;
    this.#lastFlush = Date.now();
    if (files.length === 0 && unreadable.length === 0 && keep.length === 0) return;
    this.#pending = [];
    this.#pendingUnreadable = [];
    this.#pendingKeep = [];
    transaction(this.#db, () => {
      for (const f of files) {
        this.#upsert.run(f.key, f.path, f.size, f.mtimeMs, f.onlineOnly ? 1 : 0, this.scanId);
      }
      for (const u of unreadable) this.#addUnreadable.run(u.path, u.isDir ? 1 : 0, u.error, this.scanId);
      for (const k of keep) this.#keep.run(this.scanId, k);
    });
  }

  /** 一覧を取り終えたあと: 見つからなかったファイルを消し、件数を記録する */
  #finishListing(prev: { fileCount: number; totalSize: number } | undefined): {
    fileCount: number;
    totalSize: number;
    dropFlag: boolean;
  } {
    const db = this.#db;
    return transaction(db, () => {
      // 読めなかったディレクトリの中のファイルは「不明」なので、前回の記録を残す（要件 6.5 の 3）
      const keepUnder = db.prepare(
        "UPDATE files SET seen_scan_id = ? WHERE substr(path_key, 1, ?) = ? AND seen_scan_id <> ?",
      );
      for (const dirKey of this.#unreadableDirs) {
        const prefix = `${dirKey}/`;
        keepUnder.run(this.scanId, prefix.length, prefix, this.scanId);
      }
      // 範囲の中で見つからなかったファイルを消す
      db.prepare("DELETE FROM files WHERE seen_scan_id <> ? AND substr(path_key, 1, ?) = ?").run(
        this.scanId,
        this.prefix.length,
        this.prefix,
      );
      const { fileCount, totalSize } = countFiles(db, this.prefix);
      const prevCount = prev?.fileCount;
      const prevSize = prev?.totalSize;
      const dropFlag =
        (prevCount !== undefined && fileCount < prevCount * DROP_RATIO) ||
        (prevSize !== undefined && totalSize < prevSize * DROP_RATIO);
      db.prepare("UPDATE scans SET file_count = ?, total_size = ?, drop_flag = ? WHERE id = ?").run(
        fileCount,
        totalSize,
        dropFlag ? 1 : 0,
        this.scanId,
      );
      return { fileCount, totalSize, dropFlag };
    });
  }

  async #hashAll(): Promise<void> {
    const db = this.#db;
    // 未ダウンロードのファイルは読まない（読むとダウンロードが始まるため）
    const rows = db
      .prepare(
        `SELECT path_key, path, size, mtime_ms FROM files
         WHERE hash IS NULL AND online_only = 0 AND substr(path_key, 1, ?) = ? ORDER BY path_key`,
      )
      .all(this.prefix.length, this.prefix);
    this.#progress.filesToHash = rows.length;
    this.#progress.bytesToHash = rows.reduce((s, r) => s + Number(r.size), 0);
    const update = db.prepare("UPDATE files SET hash = ? WHERE path_key = ? AND size = ? AND mtime_ms = ?");
    let buffered: [string, string, number, number][] = [];
    let last = Date.now();
    const save = () => {
      const items = buffered;
      buffered = [];
      last = Date.now();
      if (items.length === 0) return;
      transaction(db, () => {
        for (const it of items) update.run(...it);
      });
    };
    try {
      for (const r of rows) {
        this.#checkCancel();
        const rel = String(r.path);
        const size = Number(r.size);
        const mtimeMs = Number(r.mtime_ms);
        this.#progress.currentPath = rel;
        const abs = path.join(this.#opts.rootPath, rel);
        const before = this.#progress.bytesHashed;
        try {
          const hash = await hashFile(abs, this.#opts.signal, this.#opts.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS, (n) => {
            this.#progress.bytesHashed += n;
          });
          // 読み終わる前後でファイルが変わっていないか確かめる。変わっていればハッシュは記録しない
          const st = await fs.promises.lstat(abs);
          if (st.size === size && Math.floor(st.mtimeMs) === mtimeMs) buffered.push([hash, String(r.path_key), size, mtimeMs]);
        } catch (e) {
          if (e instanceof ScanCancelledError) throw e;
          this.#unreadable(rel, false, e);
          this.flush();
        }
        // 途中で失敗したファイルや、読む間に大きさが変わったファイルでも、進み具合は予定の大きさで数える
        this.#progress.bytesHashed = before + size;
        this.#progress.filesHashed++;
        if (buffered.length >= 100 || Date.now() - last >= FLUSH_INTERVAL_MS) save();
      }
    } finally {
      save();
    }
  }
}

/**
 * SHA-256 を少しずつ読みながら計算する（要件 5 の 6）。
 * 読み込みが timeoutMs 進まなければ「読めない」とする（クラウドのファイルがダウンロードできない場合など）。
 */
export async function hashFile(
  abs: string,
  signal: AbortSignal,
  timeoutMs: number,
  onBytes?: (n: number) => void,
): Promise<string> {
  const fh = await fs.promises.open(abs, "r");
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(HASH_CHUNK);
  try {
    for (;;) {
      if (signal.aborted) throw new ScanCancelledError("Scan cancelled");
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Read timed out (no progress for ${timeoutMs / 1000} s)`)), timeoutMs);
      });
      let n: number;
      try {
        ({ bytesRead: n } = await Promise.race([fh.read(buf, 0, HASH_CHUNK, null), timeout]));
      } finally {
        clearTimeout(timer);
      }
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
      onBytes?.(n);
    }
    return hash.digest("hex");
  } finally {
    await fh.close().catch(() => undefined);
  }
}
