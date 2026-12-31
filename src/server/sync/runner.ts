// 揃え方の実行（要件 7.2、8.1、8.3）。
//
// 1. 関係する同期先の作業用のコピーを開き、実行ログ（runs）に開始を記録する
// 2. 行ごとに、スキャン後に変わっていないかを確かめてから（要件 7.2 の 3）、ファイルを操作する
//    - 1 件失敗しても残りは続ける（要件 7.2 の 8）
//    - Cancel は、処理中の行が終わった時点で止める（要件 7.2 の 9）
// 3. 成功した操作は、そのつど同期先の DB（files、trash）に反映する（要件 7.2 の 10）
// 4. 最後に前回の同期状態（baseline）を作り直し、実行ログと一緒に書き戻す
//
// 前回の同期状態は「今回揃っていることが分かったもの」で作る:
// 一致していた行、成功した行、それに未解決のまま残った行の前回の値。どこにもなくなったものは消す。

import type { DatabaseSync } from "node:sqlite";
import type { SyncItemResult, SyncJobInfo } from "../../shared/types.ts";
import { META, setMeta, transaction } from "../db/database.ts";
import type { WorkingCopy } from "../db/workingCopy.ts";
import type { FileRec } from "../diff/compare.ts";
import { UserError } from "../errors.ts";
import { type LocationManager, checkConnection } from "../locations.ts";
import { pathKey, resolveInRoot } from "../paths.ts";
import { readStats } from "../scan/stats.ts";
import {
  SyncCancelledError,
  commitCopy,
  copyToTemp,
  describeError,
  exists,
  moveFile,
  moveToTrash,
  setModifiedTime,
  renameCase,
  restoreFromTrash,
  statFile,
  trashStamp,
  unchanged,
} from "./fileops.ts";
import type { FileOp, Plan, PlanItem } from "./plan.ts";
import { moveNote } from "../notes/store.ts";

export const DEFAULT_SYNC_READ_TIMEOUT_MS = 60_000;

interface Db {
  upsertFile(rel: string, v: { size: number; mtimeMs: number; hash?: string | undefined }): void;
  deleteFile(rel: string): void;
  addTrash(rel: string, trashRel: string, reason: "deleted" | "overwritten", size: number): void;
}

function dbOps(db: DatabaseSync, runId: string): Db {
  const upsert = db.prepare(`
    INSERT INTO files (path_key, path, size, mtime_ms, hash, online_only, seen_scan_id)
    VALUES (?, ?, ?, ?, ?, 0, (SELECT COALESCE(MAX(id), 0) FROM scans))
    ON CONFLICT(path_key) DO UPDATE SET
      path = excluded.path, size = excluded.size, mtime_ms = excluded.mtime_ms,
      hash = excluded.hash, online_only = 0`);
  const del = db.prepare("DELETE FROM files WHERE path_key = ?");
  const trash = db.prepare(
    `INSERT INTO trash (id, run_id, original_path, trash_path, reason, size, trashed_at)
     VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?, ?, ?)`,
  );
  return {
    upsertFile: (rel, v) => upsert.run(pathKey(rel), rel, v.size, v.mtimeMs, v.hash ?? null),
    deleteFile: (rel) => del.run(pathKey(rel)),
    addTrash: (rel, trashRel, reason, size) => trash.run(runId, rel, trashRel, reason, size, Date.now()),
  };
}

export async function runSync(opts: {
  locations: LocationManager;
  plan: Plan;
  info: SyncJobInfo;
  signal: AbortSignal;
  readTimeoutMs?: number;
}): Promise<void> {
  const { locations: locs, plan, info, signal } = opts;
  const ctx = plan.context;
  const diffLocs = ctx.diff.locations;
  const timeoutMs = opts.readTimeoutMs ?? DEFAULT_SYNC_READ_TIMEOUT_MS;
  const progress = info.progress;
  const stamp = trashStamp(info.startedAt);
  const results: SyncItemResult[] = [];
  info.results = results;

  // 1. 接続をもう一度確かめ、作業用のコピーを開く（要件 6.5 の 5）
  const participants = diffLocs.map((l, i) => i).filter((i) => diffLocs[i]!.state === "included");
  for (const i of participants) {
    const found = locs.config.findLocation(diffLocs[i]!.id);
    if (!found || checkConnection(found.location).state !== "connected") {
      throw new UserError(`${diffLocs[i]!.name} is not connected. Nothing was changed.`, 409);
    }
  }
  const sessions = new Map<number, WorkingCopy>();
  try {
    for (const i of participants) {
      const wc = await locs.session(diffLocs[i]!.id);
      sessions.set(i, wc);
      wc.setOperation({ kind: "sync", startedAt: info.startedAt });
      wc.markDirty();
      wc.db
        .prepare("INSERT INTO runs (id, group_id, started_at, status) VALUES (?, ?, ?, 'running')")
        .run(info.id, plan.groupId, info.startedAt);
    }
  } catch (e) {
    for (const i of sessions.keys()) {
      sessions.get(i)!.setOperation(undefined);
      await locs.closeSession(diffLocs[i]!.id, { commit: false });
    }
    throw e;
  }
  const dbs = new Map([...sessions].map(([i, wc]) => [i, dbOps(wc.db, info.id)]));
  const root = (i: number) => ctx.roots[i]!;
  const name = (i: number) => diffLocs[i]!.name;

  // 2. 行ごとに実行する
  progress.phase = "running";
  progress.itemsTotal = plan.items.length;
  progress.bytesTotal = plan.items.reduce((n, it) => n + it.bytes, 0);
  const copyHashes = new Map<PlanItem, Map<number, string>>();
  const succeeded: PlanItem[] = [];
  let cancelled = false;

  for (const item of plan.items) {
    if (signal.aborted) cancelled = true;
    if (cancelled) {
      results.push(result(item, "not-run", "Cancelled before this file was processed"));
      continue;
    }
    const bytesBefore = progress.bytesDone;
    const stale = precheck(item);
    if (stale) {
      results.push(result(item, "needs-rescan", stale));
      progress.needsRescan++;
    } else {
      const warnings: string[] = [];
      const hashes = new Map<number, string>();
      try {
        for (const [n, op] of item.ops.entries()) {
          const h = await execute(op, warnings);
          if (h) hashes.set(n, h);
        }
        copyHashes.set(item, hashes);
        succeeded.push(item);
        results.push(result(item, "succeeded", warnings.join("; ") || undefined));
        progress.succeeded++;
      } catch (e) {
        if (e instanceof SyncCancelledError || signal.aborted) {
          cancelled = true;
          results.push(result(item, "failed", "Cancelled while processing this file. Rescan before continuing."));
        } else {
          results.push(result(item, "failed", (e as Error).message));
        }
        progress.failed++;
      }
    }
    progress.itemsDone++;
    progress.bytesDone = bytesBefore + item.bytes;
  }
  progress.current = undefined;

  // 3. 前回の同期状態と実行ログを書き、書き戻す
  progress.phase = "saving";
  const failedSaves: string[] = [];
  const status = cancelled ? "cancelled" : "completed";
  const summary = {
    succeeded: progress.succeeded,
    failed: progress.failed,
    needsRescan: progress.needsRescan,
    notRun: results.filter((r) => r.result === "not-run").length,
  };
  const newBaseline = succeeded.length > 0 ? buildBaseline() : undefined;
  const newGeneration = ctx.baselineGeneration + 1;
  for (const [i, wc] of sessions) {
    try {
      transaction(wc.db, () => {
        if (newBaseline) {
          wc.db.exec("DELETE FROM baseline");
          const ins = wc.db.prepare("INSERT INTO baseline (path_key, path, size, mtime_ms, hash) VALUES (?, ?, ?, ?, ?)");
          for (const r of newBaseline.values()) ins.run(r.key, r.path, r.size, r.mtimeMs, r.hash ?? null);
          setMeta(wc.db, META.baselineGeneration, newGeneration);
        }
        wc.db
          .prepare("UPDATE runs SET finished_at = ?, status = ?, summary = ? WHERE id = ?")
          .run(Date.now(), status, JSON.stringify(summary), info.id);
        const item = wc.db.prepare(
          "INSERT INTO run_items (run_id, seq, path, action, location_id, result, message) VALUES (?, ?, ?, ?, NULL, ?, ?)",
        );
        results.forEach((r, seq) => item.run(info.id, seq, r.path, r.action, r.result, r.message ?? null));
      });
      wc.setOperation(undefined);
      locs.stats.set(diffLocs[i]!.id, readStats(wc.db));
      await locs.closeSession(diffLocs[i]!.id, { throwOnError: true });
    } catch (e) {
      failedSaves.push(`${name(i)} (${(e as Error).message})`);
      await locs.closeSession(diffLocs[i]!.id).catch(() => undefined);
    }
  }

  info.state = cancelled ? "cancelled" : "completed";
  const parts = [`${summary.succeeded} succeeded`];
  if (summary.failed) parts.push(`${summary.failed} failed`);
  if (summary.needsRescan) parts.push(`${summary.needsRescan} need rescan`);
  if (summary.notRun) parts.push(`${summary.notRun} not run`);
  info.message = parts.join(", ");
  if (failedSaves.length > 0) {
    info.message += `. Could not save the database of ${failedSaves.join(", ")}; it will be saved again next time.`;
  }

  // ------------------------------------------------------------------

  function result(item: PlanItem, outcome: SyncItemResult["result"], message?: string): SyncItemResult {
    return {
      key: item.key,
      path: item.path,
      actionId: item.actionId,
      action: item.action,
      result: outcome,
      ...(message ? { message } : {}),
    };
  }

  /** スキャン後に変わっていないか。変わっていれば理由を返す（要件 7.2 の 3） */
  function precheck(item: PlanItem): string | undefined {
    try {
      for (const op of item.ops) {
        if (op.type === "copy") {
          if (!unchanged(statFile(resolveInRoot(root(op.src), op.srcPath)), op.srcExpect)) {
            return `Skipped: modified on ${name(op.src)} after the scan`;
          }
          const dst = resolveInRoot(root(op.dst), op.dstPath);
          if (op.overwrite ? !unchanged(statFile(dst), op.overwrite) : exists(dst)) {
            return `Skipped: modified on ${name(op.dst)} after the scan`;
          }
        } else {
          const rel = op.type === "trash" || op.type === "touch" ? op.path : op.from;
          if (!unchanged(statFile(resolveInRoot(root(op.loc), rel)), op.expect)) {
            return `Skipped: modified on ${name(op.loc)} after the scan`;
          }
        }
      }
    } catch (e) {
      return `Skipped: ${describeError(e, "the location")}`;
    }
    return undefined;
  }

  /** 1 つの操作を実行し、同期先の DB に反映する。コピーならハッシュを返す */
  async function execute(op: FileOp, warnings: string[]): Promise<string | undefined> {
    if (signal.aborted) throw new SyncCancelledError("Cancelled");
    switch (op.type) {
      case "copy": {
        progress.current = `Copying to ${name(op.dst)}: ${op.dstPath}`;
        const r = await copyToTemp({
          srcRoot: root(op.src),
          srcRel: op.srcPath,
          dstRoot: root(op.dst),
          dstRel: op.dstPath,
          expectHash: op.srcHash,
          signal,
          timeoutMs,
          srcName: name(op.src),
          onBytes: (n) => {
            progress.bytesDone += n;
          },
        });
        let trashRel: string | undefined;
        if (op.overwrite) trashRel = await moveToTrash(root(op.dst), op.dstPath, stamp);
        try {
          await commitCopy(r.tmp, root(op.dst), op.dstPath);
        } catch (e) {
          if (trashRel) await restoreFromTrash(root(op.dst), trashRel, op.dstPath).catch(() => undefined);
          throw e;
        }
        const db = dbs.get(op.dst)!;
        if (trashRel) db.addTrash(op.dstPath, trashRel, "overwritten", op.overwrite!.size);
        db.upsertFile(op.dstPath, { size: r.size, mtimeMs: r.mtimeMs, hash: r.hash });
        if (r.warning) warnings.push(`${name(op.dst)}: ${r.warning}`);
        return r.hash;
      }
      case "trash": {
        progress.current = `Moving to trash on ${name(op.loc)}: ${op.path}`;
        const trashRel = await moveToTrash(root(op.loc), op.path, stamp);
        const db = dbs.get(op.loc)!;
        db.addTrash(op.path, trashRel, "deleted", op.expect.size);
        db.deleteFile(op.path);
        return undefined;
      }
      case "move": {
        progress.current = `Moving on ${name(op.loc)}: ${op.from} → ${op.to}`;
        await moveFile(root(op.loc), op.from, op.to);
        // 説明も移す（すべての同期先の DB で。要件 13.2）
        for (const wc of sessions.values()) moveNote(wc.db, op.from, op.to);
        const db = dbs.get(op.loc)!;
        db.deleteFile(op.from);
        const st = statFile(resolveInRoot(root(op.loc), op.to)) ?? op.expect;
        db.upsertFile(op.to, { ...st, hash: op.hash });
        return undefined;
      }
      case "touch": {
        progress.current = `Setting the modified time on ${name(op.loc)}: ${op.path}`;
        const st = await setModifiedTime(root(op.loc), op.path, op.mtimeMs);
        dbs.get(op.loc)!.upsertFile(op.path, { ...st, hash: op.hash });
        return undefined;
      }
      case "rename": {
        progress.current = `Renaming on ${name(op.loc)}: ${op.from} → ${op.to}`;
        await renameCase(root(op.loc), op.from, op.to);
        for (const wc of sessions.values()) moveNote(wc.db, op.from, op.to);
        const st = statFile(resolveInRoot(root(op.loc), op.to)) ?? op.expect;
        dbs.get(op.loc)!.upsertFile(op.to, { ...st, hash: op.hash });
        return undefined;
      }
    }
  }

  function buildBaseline(): Map<string, FileRec> {
    const rows = ctx.diff.rows;
    const keep = new Map<string, FileRec>();
    // 未解決のまま残る行は、前回の値のまま（移動の行は移動前のキーで持っている）
    const unresolved = new Set<string>();
    for (const r of rows) {
      unresolved.add(r.key);
      if (r.fromPath) unresolved.add(pathKey(r.fromPath));
    }
    for (const [k, v] of ctx.baseline) if (unresolved.has(k)) keep.set(k, v);
    // 一致している行は、今揃っているので今の値にする
    for (const r of rows) {
      if (r.status !== "identical") continue;
      const cells = r.cells.filter((c) => c.size !== undefined && c.mtimeMs !== undefined && c.path);
      const top = cells[0];
      if (!top) continue;
      const hash = cells.find((c) => c.hash)?.hash;
      keep.set(r.key, { key: r.key, path: top.path!, size: top.size!, mtimeMs: top.mtimeMs!, hash });
    }
    // 成功した行
    for (const item of succeeded) {
      const hashes = copyHashes.get(item);
      for (const b of item.baseline) {
        if (b.rec === null) keep.delete(b.key);
        else {
          const h = b.fromCopy !== undefined ? hashes?.get(b.fromCopy) : undefined;
          keep.set(b.key, { ...b.rec, key: b.key, hash: h ?? b.rec.hash });
        }
      }
    }
    return keep;
  }
}
