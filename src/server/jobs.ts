// 裏で動かす処理（docs/ui.md 第 4 節「Activity」）。スキャン、揃え方の実行（同期）、ハッシュの計算。
// - 処理は画面を移っても続き、進み具合は GET /api/jobs で見られる
// - 同じ同期先で 2 つの処理を同時に動かさない（要件 5 の 9。LocationManager.acquire）
// - 終わった処理もしばらく一覧に残し、画面が「終わった」ことを知らせられるようにする

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  HashJobInfo,
  HashPreview,
  HashingMode,
  JobInfo,
  PlanPreview,
  ScanJobInfo,
  SyncJobInfo,
  SyncSelection,
} from "../shared/types.ts";
import type { DiffService } from "./diff/load.ts";
import { UserError } from "./errors.ts";
import { type FreeUpSpace, systemFreeUpSpace } from "./hash/freeUpSpace.ts";
import { collectTargets, previewHash, runHash } from "./hash/runner.ts";
import { type LocationManager, checkConnection, detectCloudFolder } from "./locations.ts";
import { isValidScanFolder, newProgress, runScan } from "./scan/scanner.ts";
import { pathKey } from "./paths.ts";
import { readStats } from "./scan/stats.ts";
import { buildPlan } from "./sync/plan.ts";
import { runSync } from "./sync/runner.ts";

/** 終わった処理を一覧に残す時間 */
const KEEP_FINISHED_MS = 10 * 60 * 1000;
const KEEP_FINISHED_MAX = 50;

interface Job {
  info: JobInfo;
  controller: AbortController;
  done: Promise<void>;
}

export class JobManager {
  readonly #locations: LocationManager;
  readonly #jobs = new Map<string, Job>();
  readonly #readTimeoutMs: number | undefined;
  readonly #diffs: DiffService | undefined;
  readonly #freeUpSpace: FreeUpSpace | undefined;

  /**
   * freeUpSpace: OneDrive のファイルをオンラインのみに戻す方法。省くと Windows の attrib.exe を探して使う。
   * null なら使わない（テスト用）
   */
  constructor(
    locations: LocationManager,
    opts: { readTimeoutMs?: number; diffs?: DiffService; freeUpSpace?: FreeUpSpace | null } = {},
  ) {
    this.#locations = locations;
    this.#readTimeoutMs = opts.readTimeoutMs;
    this.#diffs = opts.diffs;
    this.#freeUpSpace = opts.freeUpSpace === undefined ? systemFreeUpSpace() : (opts.freeUpSpace ?? undefined);
  }

  /** 一覧。同期のファイルごとの結果は大きくなりうるので省く（GET /api/jobs/:id で返す） */
  list(): JobInfo[] {
    this.#prune();
    return [...this.#jobs.values()].map((j) => {
      if (j.info.kind !== "sync") return structuredClone(j.info);
      const { results: _results, ...rest } = j.info;
      return structuredClone(rest);
    });
  }

  get(jobId: string): JobInfo | undefined {
    const j = this.#jobs.get(jobId);
    return j ? structuredClone(j.info) : undefined;
  }

  /** 処理の終わりを待つ（テスト用） */
  async wait(jobId: string): Promise<JobInfo> {
    const j = this.#jobs.get(jobId);
    if (!j) throw new UserError("Job not found", 404);
    await j.done;
    return structuredClone(j.info);
  }

  /**
   * 1 つの同期先のスキャンを始める。folder（"2026" や "2026/05"）を指定すると、そのフォルダーの中だけをスキャンする。
   * フォルダー名の大文字・小文字は、ディスクの実際の名前にそろえる。
   * allowMissing: フォルダーがなくても、親のフォルダーがあれば「中身が空」としてスキャンする（前回の記録を消す）
   */
  startScan(locationId: string, folder?: string, opts: { allowMissing?: boolean } = {}): ScanJobInfo {
    const found = this.#locations.config.findLocation(locationId);
    if (!found) throw new UserError("Location not found", 404);
    const { group, location } = found;
    const conn = checkConnection(location);
    if (conn.state !== "connected") {
      throw new UserError(`${location.name} is not connected: ${conn.message ?? conn.state}`, 409);
    }
    let missing = false;
    if (folder !== undefined) {
      if (!isValidScanFolder(folder)) throw new UserError("Invalid folder name");
      const r = resolveFolder(location.path, folder);
      if (!r.exists && !(opts.allowMissing && r.parentExists)) throw new UserError(`Folder not found: ${folder}`, 404);
      folder = r.rel;
      missing = !r.exists;
    }
    this.#locations.acquire(locationId, "scan");

    const info: ScanJobInfo = {
      id: randomUUID(),
      kind: "scan",
      groupId: group.id,
      groupName: group.name,
      locationId,
      locationName: location.name,
      ...(folder !== undefined ? { folder } : {}),
      state: "running",
      startedAt: Date.now(),
      progress: newProgress(),
    };
    this.#start(info, [locationId], (signal) => this.#runScan(info, signal, location.path, location.hashing, missing));
    return structuredClone(info);
  }

  /** 処理を登録して始める。終わったら同期先の処理中の印を外す */
  #start(info: JobInfo, locationIds: string[], run: (signal: AbortSignal) => Promise<void>): void {
    const controller = new AbortController();
    const job: Job = { info, controller, done: Promise.resolve() };
    job.done = run(controller.signal).finally(() => {
      for (const id of locationIds) this.#locations.release(id);
      info.finishedAt = Date.now();
    });
    this.#jobs.set(info.id, job);
  }

  // ---- 揃え方の実行（要件 7.2） ----

  #diffService(): DiffService {
    if (!this.#diffs) throw new Error("DiffService is not configured");
    return this.#diffs;
  }

  /** 実行前の確認（S5 Review）。ファイルには触らない */
  previewSync(groupId: string, selections: SyncSelection[]): PlanPreview {
    const plan = buildPlan(this.#diffService().context(groupId), selections);
    const busy = plan.context.diff.locations
      .filter((l) => l.state === "included" && this.#locations.busyKind(l.id))
      .map((l) => `${l.name} is busy (${this.#locations.busyKind(l.id)} in progress).`);
    return { ...plan.preview, blockers: [...plan.preview.blockers, ...busy] };
  }

  /** 選んだ揃え方を実行する（S6）。実行の直前に差分を判定し直し、計画を作り直す */
  startSync(groupId: string, selections: SyncSelection[], opts: { confirmLargeTrash?: boolean } = {}): SyncJobInfo {
    const plan = buildPlan(this.#diffService().context(groupId), selections);
    const p = plan.preview;
    if (p.blockers.length > 0) throw new UserError(p.blockers.join(" "), 409);
    if (plan.items.length === 0) throw new UserError("There is nothing to run. Choose an action other than Skip.");
    if (p.largeTrash && !opts.confirmLargeTrash) {
      throw new UserError("Many files will be moved to trash. Review them and confirm before running.", 409);
    }
    const participants = plan.context.diff.locations.filter((l) => l.state === "included").map((l) => l.id);
    // 関係する同期先をすべて処理中にする（途中で失敗したら、取ったものを戻す）
    const acquired: string[] = [];
    try {
      for (const id of participants) {
        this.#locations.acquire(id, "sync");
        acquired.push(id);
      }
    } catch (e) {
      for (const id of acquired) this.#locations.release(id);
      throw e;
    }
    const group = this.#locations.config.findGroup(groupId)!;
    const info: SyncJobInfo = {
      id: randomUUID(),
      kind: "sync",
      groupId,
      groupName: group.name,
      locationIds: participants,
      state: "running",
      startedAt: Date.now(),
      progress: {
        phase: "starting",
        itemsTotal: plan.items.length,
        itemsDone: 0,
        bytesTotal: 0,
        bytesDone: 0,
        succeeded: 0,
        failed: 0,
        needsRescan: 0,
      },
    };
    this.#start(info, participants, async (signal) => {
      try {
        await runSync({
          locations: this.#locations,
          plan,
          info,
          signal,
          ...(this.#readTimeoutMs !== undefined ? { readTimeoutMs: this.#readTimeoutMs } : {}),
        });
      } catch (e) {
        info.state = "failed";
        info.message = (e as Error).message;
      }
    });
    return structuredClone(info);
  }

  // ---- ハッシュの計算（Needs hash の解消） ----

  /** 始める前の確認。keys を省くと Needs hash の行すべて */
  previewHash(groupId: string, keys?: string[]): HashPreview {
    const ctx = this.#diffService().context(groupId);
    return previewHash(ctx, collectTargets(ctx, keys), {
      busyKind: (id) => this.#locations.busyKind(id),
      freeUpSpaceAvailable: this.#freeUpSpace !== undefined,
    });
  }

  startHash(groupId: string, keys: string[] | undefined, opts: { freeUpSpace?: boolean } = {}): HashJobInfo {
    const ctx = this.#diffService().context(groupId);
    const targets = collectTargets(ctx, keys);
    if (targets.length === 0) throw new UserError("There are no files to hash. Refresh the differences.");
    const locIds = [...new Set(targets.map((t) => ctx.diff.locations[t.loc]!.id))];
    const acquired: string[] = [];
    try {
      for (const id of locIds) {
        this.#locations.acquire(id, "hashing");
        acquired.push(id);
      }
    } catch (e) {
      for (const id of acquired) this.#locations.release(id);
      throw e;
    }
    const freeUp = opts.freeUpSpace === true ? this.#freeUpSpace : undefined;
    const info: HashJobInfo = {
      id: randomUUID(),
      kind: "hash",
      groupId,
      groupName: ctx.diff.groupName,
      locationIds: locIds,
      freeUpSpace: freeUp !== undefined,
      state: "running",
      startedAt: Date.now(),
      progress: {
        phase: "starting",
        filesTotal: targets.length,
        bytesTotal: targets.reduce((n, t) => n + t.size, 0),
        filesDone: 0,
        bytesDone: 0,
        hashed: 0,
        failed: 0,
        changed: 0,
        freed: 0,
        freeFailed: 0,
      },
      problems: [],
    };
    this.#start(info, locIds, async (signal) => {
      try {
        await runHash({
          locations: this.#locations,
          ctx,
          targets,
          info,
          signal,
          freeUpSpace: freeUp,
          ...(this.#readTimeoutMs !== undefined ? { readTimeoutMs: this.#readTimeoutMs } : {}),
        });
      } catch (e) {
        info.state = "failed";
        info.message = (e as Error).message;
      }
    });
    return structuredClone(info);
  }

  /** グループ内の接続中の同期先をまとめてスキャンする（「Scan all」） */
  /**
   * グループの接続中の同期先をすべてスキャンする。folder を指定すると、各同期先のそのフォルダーの中だけをスキャンする。
   * フォルダーがない同期先は、前回の記録がそのフォルダーにあれば（消えたか移った）中身が空としてスキャンし、
   * 記録もなければ何もしない（飛ばしたことも知らせない）
   */
  scanGroup(
    groupId: string,
    folder?: string,
  ): { started: ScanJobInfo[]; skipped: { locationId: string; name: string; reason: string }[] } {
    if (folder !== undefined && !isValidScanFolder(folder)) throw new UserError("Invalid folder name");
    const g = this.#locations.config.findGroup(groupId);
    if (!g) throw new UserError("Sync group not found", 404);
    const started: ScanJobInfo[] = [];
    const skipped: { locationId: string; name: string; reason: string }[] = [];
    for (const l of g.locations) {
      const conn = checkConnection(l);
      if (conn.state !== "connected") {
        skipped.push({ locationId: l.id, name: l.name, reason: "Not connected" });
        continue;
      }
      const busy = this.#locations.busyKind(l.id);
      if (busy) {
        skipped.push({ locationId: l.id, name: l.name, reason: `${busy} in progress` });
        continue;
      }
      try {
        if (folder === undefined) {
          started.push(this.startScan(l.id));
          continue;
        }
        const r = resolveFolder(l.path, folder);
        if (r.exists) {
          started.push(this.startScan(l.id, r.rel));
          continue;
        }
        const prefix = `${pathKey(folder)}/`;
        const recorded = this.#locations.withReadDb(l.id, (db) =>
          db.prepare("SELECT 1 FROM files WHERE substr(path_key, 1, ?) = ? LIMIT 1").get(prefix.length, prefix),
        );
        if (!recorded) continue;
        if (!r.parentExists) {
          skipped.push({ locationId: l.id, name: l.name, reason: "The folder and its parent folder are missing. Scan a higher folder." });
          continue;
        }
        started.push(this.startScan(l.id, r.rel, { allowMissing: true }));
      } catch (e) {
        skipped.push({ locationId: l.id, name: l.name, reason: (e as Error).message });
      }
    }
    return { started, skipped };
  }

  cancel(jobId: string): void {
    const j = this.#jobs.get(jobId);
    if (!j) throw new UserError("Job not found", 404);
    j.controller.abort();
  }

  /** すべて止めて、終わるのを待つ（サーバーの終了時） */
  async cancelAll(): Promise<void> {
    for (const j of this.#jobs.values()) j.controller.abort();
    await Promise.allSettled([...this.#jobs.values()].map((j) => j.done));
  }

  async #runScan(
    info: ScanJobInfo,
    signal: AbortSignal,
    rootPath: string,
    hashing: HashingMode,
    allowMissingFolder = false,
  ): Promise<void> {
    const locs = this.#locations;
    let opened = false;
    try {
      const wc = await locs.session(info.locationId);
      opened = true;
      wc.setOperation({ kind: "scan", startedAt: info.startedAt, folder: info.folder });
      wc.markDirty();
      const result = await runScan({
        db: wc.db,
        rootPath,
        hashing,
        folder: info.folder,
        allowMissingFolder,
        detectOnlineOnly: detectCloudFolder(rootPath) === "onedrive",
        signal,
        progress: info.progress,
        ...(this.#readTimeoutMs !== undefined ? { readTimeoutMs: this.#readTimeoutMs } : {}),
      });
      wc.setOperation(undefined);
      locs.stats.set(info.locationId, readStats(wc.db));
      info.progress.phase = "saving";
      info.progress.currentPath = undefined;
      await locs.closeSession(info.locationId, { throwOnError: true });
      info.state = result.status;
      if (result.dropFlag) {
        info.message = "Files or total size dropped by 10% or more since the last scan. Check the location.";
      }
    } catch (e) {
      info.state = "failed";
      info.message = (e as Error).message;
      if (opened) {
        try {
          const wc = locs.openSession(info.locationId);
          if (wc) {
            wc.setOperation(undefined);
            locs.stats.set(info.locationId, readStats(wc.db));
          }
          // 途中までの結果を残すため、書き戻して閉じる（書き戻せなければ作業用のコピーを残す）
          await locs.closeSession(info.locationId);
        } catch {
          // 片付けの失敗は、元の失敗の理由を優先して表示する
        }
      }
    }
  }

  #prune(): void {
    const now = Date.now();
    const finished = [...this.#jobs.values()].filter((j) => j.info.state !== "running");
    for (const j of finished) {
      // 同期の結果は S6 であとから見られるよう、件数の上限までは残す
      if (j.info.kind === "sync") continue;
      if (now - (j.info.finishedAt ?? now) > KEEP_FINISHED_MS) this.#jobs.delete(j.info.id);
    }
    const rest = [...this.#jobs.values()].filter((j) => j.info.state !== "running");
    for (const j of rest.slice(0, Math.max(0, rest.length - KEEP_FINISHED_MAX))) this.#jobs.delete(j.info.id);
  }
}

/**
 * 同期先のルートからフォルダーをたどり、ディスクの実際の名前（大文字・小文字）にそろえる。
 * - exists: すべての階層があった
 * - parentExists: 最後の階層の親まではあった
 * 見つからなかった階層から先は、指定のままの名前にする
 */
export function resolveFolder(root: string, rel: string): { rel: string; exists: boolean; parentExists: boolean } {
  const parts = rel.split("/");
  const found: string[] = [];
  let dir = root;
  for (const [i, part] of parts.entries()) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      throw new UserError(`Cannot read ${found.join("/") || "the location"}: ${(e as Error).message}`, 409);
    }
    const key = pathKey(part);
    const hit = entries.find((e) => e.isDirectory() && !e.isSymbolicLink() && pathKey(e.name) === key);
    if (!hit) return { rel: [...found, ...parts.slice(i)].join("/"), exists: false, parentExists: i === parts.length - 1 };
    found.push(hit.name);
    dir = path.join(dir, hit.name);
  }
  return { rel: found.join("/"), exists: true, parentExists: true };
}
