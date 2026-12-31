// ハッシュの計算（Needs hash の解消。要件 5 の 4、docs/ui.md S3「Compute hashes」）。
//
// - 差分の行のうち、ハッシュを計算していないファイルだけを読む。読む前と読んだあとにサイズと更新日時を確かめ、
//   スキャンのあとで変わっていたら記録しない
// - 読めなかったファイル（オフラインなど）は失敗として数え、残りは続ける。ハッシュは未計算のまま残る
// - OneDrive で元がオンラインのみだったファイルは、読むとダウンロードされる。freeUpSpace を渡すと、
//   計算のあとでオンラインのみに戻す（もともとダウンロード済みだったファイルには触らない）
// - Google ドライブは、読んでも一時的な保存にとどまり、戻す操作もないので何もしない（要件 12）
// - 同期先ごとに作業用のコピーを開き、終わったら書き戻す。Cancel しても、そこまでの結果は残る

import type { HashJobInfo, HashPreview } from "../../shared/types.ts";
import type { PlanContext } from "../sync/plan.ts";
import { type LocationManager, checkConnection } from "../locations.ts";
import { pathKey, resolveInRoot } from "../paths.ts";
import { DEFAULT_READ_TIMEOUT_MS, ScanCancelledError, hashFile } from "../scan/scanner.ts";
import { readStats } from "../scan/stats.ts";
import { describeError, statFile, unchanged } from "../sync/fileops.ts";
import type { FreeUpSpace } from "./freeUpSpace.ts";

/** 画面に返す問題の数の上限 */
const MAX_PROBLEMS = 200;

export interface HashTarget {
  /** DiffResult.locations の番号 */
  loc: number;
  path: string;
  size: number;
  mtimeMs: number;
  /** スキャンの時点で未ダウンロードだった（OneDrive） */
  onlineOnly: boolean;
}

/**
 * ハッシュを計算するファイルを集める。keys を指定しなければ Needs hash の行すべて、
 * 指定すればその行の、ハッシュを計算していないファイル
 */
export function collectTargets(ctx: PlanContext, keys?: string[]): HashTarget[] {
  const want = keys ? new Set(keys) : undefined;
  const locs = ctx.diff.locations;
  const seen = new Set<string>();
  const out: HashTarget[] = [];
  for (const r of ctx.diff.rows) {
    if (want ? !want.has(r.key) : r.status !== "needs-hash") continue;
    r.cells.forEach((c, i) => {
      if (!c.unhashed || !c.path || c.size === undefined || c.mtimeMs === undefined) return;
      if (c.state === "missing" || c.state === "unknown" || c.state === "excluded") return;
      if (locs[i]!.state !== "included") return;
      const id = `${i}\0${pathKey(c.path)}`;
      if (seen.has(id)) return;
      seen.add(id);
      out.push({ loc: i, path: c.path, size: c.size, mtimeMs: c.mtimeMs, onlineOnly: !!c.onlineOnly });
    });
  }
  return out;
}

export function previewHash(
  ctx: PlanContext,
  targets: HashTarget[],
  opts: { busyKind: (id: string) => string | undefined; freeUpSpaceAvailable: boolean },
): HashPreview {
  const locs = ctx.diff.locations;
  const summary = locs.map((l, i) => ({
    id: l.id,
    name: l.name,
    files: 0,
    bytes: 0,
    downloadFiles: 0,
    downloadBytes: 0,
    downloadUnknown: ctx.clouds[i] === "google-drive",
  }));
  for (const t of targets) {
    const s = summary[t.loc]!;
    s.files++;
    s.bytes += t.size;
    if (t.onlineOnly) {
      s.downloadFiles++;
      s.downloadBytes += t.size;
    }
  }
  const used = summary.filter((s) => s.files > 0);
  const blockers: string[] = [];
  for (const s of used) {
    const busy = opts.busyKind(s.id);
    if (busy) blockers.push(`${s.name} is busy (${busy} in progress). Try again when it finishes.`);
  }
  return {
    files: targets.length,
    bytes: targets.reduce((n, t) => n + t.size, 0),
    locations: used,
    freeUpSpaceAvailable: opts.freeUpSpaceAvailable,
    blockers,
  };
}

export async function runHash(opts: {
  locations: LocationManager;
  ctx: PlanContext;
  targets: HashTarget[];
  info: HashJobInfo;
  signal: AbortSignal;
  readTimeoutMs?: number;
  /** 指定すると、元がオンラインのみだった OneDrive のファイルを、計算のあとで戻す */
  freeUpSpace?: FreeUpSpace | undefined;
}): Promise<void> {
  const { locations: locs, ctx, targets, info, signal } = opts;
  const timeoutMs = opts.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const p = info.progress;
  const diffLocs = ctx.diff.locations;
  p.filesTotal = targets.length;
  p.bytesTotal = targets.reduce((n, t) => n + t.size, 0);
  p.phase = "hashing";
  let cancelled = false;

  const problem = (loc: number, rel: string, message: string) => {
    if (info.problems.length < MAX_PROBLEMS) info.problems.push({ location: diffLocs[loc]!.name, path: rel, message });
  };

  const byLoc = new Map<number, HashTarget[]>();
  for (const t of targets) byLoc.set(t.loc, [...(byLoc.get(t.loc) ?? []), t]);

  for (const [loc, list] of byLoc) {
    if (cancelled) break;
    const id = diffLocs[loc]!.id;
    const name = diffLocs[loc]!.name;
    const root = ctx.roots[loc]!;
    const found = locs.config.findLocation(id);
    if (!found || checkConnection(found.location).state !== "connected") {
      for (const t of list) {
        p.failed++;
        p.filesDone++;
        p.bytesDone += t.size;
      }
      problem(loc, "", `${name} is not connected`);
      continue;
    }
    // OneDrive のときだけ戻す（Google ドライブやローカルでは何もしない）
    const freeUp = ctx.clouds[loc] === "onedrive" ? opts.freeUpSpace : undefined;

    const wc = await locs.session(id);
    try {
      wc.setOperation({ kind: "hashing", startedAt: info.startedAt });
      wc.markDirty();
      const setHash = wc.db.prepare("UPDATE files SET hash = ? WHERE path_key = ? AND size = ? AND mtime_ms = ?");
      const setOnline = wc.db.prepare("UPDATE files SET online_only = ? WHERE path_key = ?");

      for (const t of list) {
        if (signal.aborted) {
          cancelled = true;
          break;
        }
        p.currentPath = `${name}: ${t.path}`;
        const before = p.bytesDone;
        const abs = resolveInRoot(root, t.path);
        const expect = { size: t.size, mtimeMs: t.mtimeMs };
        let hashed = false;
        let opened = false;
        try {
          if (!unchanged(statFile(abs), expect)) {
            p.changed++;
            problem(loc, t.path, "Changed since the last scan. Rescan to compare.");
            continue;
          }
          opened = true;
          const hash = await hashFile(abs, signal, timeoutMs, (n) => {
            p.bytesDone += n;
          });
          // 読む間に変わっていたら記録しない
          if (unchanged(statFile(abs), expect)) {
            setHash.run(hash, pathKey(t.path), t.size, t.mtimeMs);
            hashed = true;
            p.hashed++;
          } else {
            p.changed++;
            problem(loc, t.path, "Changed while hashing. Rescan to compare.");
          }
        } catch (e) {
          if (e instanceof ScanCancelledError || signal.aborted) cancelled = true;
          else {
            p.failed++;
            problem(loc, t.path, describeError(e, name));
          }
        } finally {
          p.bytesDone = before + t.size;
          p.filesDone++;
        }
        // 元がオンラインのみだったファイルは、読んだ時点でダウンロードされている（途中で止めた場合も一部は）
        if (t.onlineOnly && opened) {
          if (freeUp) {
            try {
              await freeUp(abs);
              if (hashed) p.freed++;
            } catch (e) {
              setOnline.run(0, pathKey(t.path));
              if (hashed) {
                p.freeFailed++;
                problem(loc, t.path, `Could not free up space: ${(e as Error).message}`);
              }
            }
          } else if (hashed) {
            setOnline.run(0, pathKey(t.path));
          }
        }
        if (cancelled) break;
      }
      wc.setOperation(undefined);
      locs.stats.set(id, readStats(wc.db));
    } finally {
      p.phase = "saving";
      p.currentPath = undefined;
      await locs.closeSession(id, { throwOnError: true });
      p.phase = "hashing";
    }
  }

  p.phase = "saving";
  p.currentPath = undefined;
  info.state = cancelled ? "cancelled" : "completed";
  const parts = [`Hashed ${p.hashed} ${p.hashed === 1 ? "file" : "files"}.`];
  if (p.failed > 0) parts.push(`${p.failed} could not be read (possibly offline).`);
  if (p.changed > 0) parts.push(`${p.changed} changed since the last scan; rescan them.`);
  if (p.freed > 0) parts.push(`${p.freed} set back to online-only.`);
  if (p.freeFailed > 0) parts.push(`${p.freeFailed} could not be set back to online-only.`);
  info.message = parts.join(" ");
}
