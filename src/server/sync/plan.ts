// 揃え方の実行計画（要件 7.1、7.2 の 1、docs/ui.md S5）。
// 画面で選んだ「行と揃え方」を、今の差分の判定結果と突き合わせて、同期先ごとのファイル操作にする。
// - 画面の情報が古く、今の差分と合わない行は実行しない（rejected に理由を入れる）
// - ファイルを実際に動かす前に、件数・容量・退避されるファイルを確認できるようにする

import path from "node:path";
import type {
  DiffResult,
  DiffRow,
  PlanLocationSummary,
  PlanPreview,
  SyncSelection,
} from "../../shared/types.ts";
import type { FileRec } from "../diff/compare.ts";
import { MTIME_TOLERANCE_MS } from "../diff/compare.ts";
import { pathKey } from "../paths.ts";

/** 退避が多いとみなす件数と割合（要件 6.5 の 7） */
export const LARGE_TRASH_COUNT = 100;
export const LARGE_TRASH_RATIO = 0.1;

/** 実行の直前に、スキャン後に変わっていないかを確かめるための値（要件 7.2 の 3） */
export interface Expect {
  size: number;
  mtimeMs: number;
}

export type FileOp =
  | {
      type: "copy";
      src: number;
      srcPath: string;
      srcExpect: Expect;
      /** スキャンで分かっているコピー元のハッシュ（あればコピー中に計算したものと照合する） */
      srcHash?: string | undefined;
      dst: number;
      dstPath: string;
      /** 上書きするなら、今あるファイルの値（退避してから置き換える） */
      overwrite?: Expect | undefined;
      size: number;
    }
  | { type: "trash"; loc: number; path: string; expect: Expect }
  | { type: "move"; loc: number; from: string; to: string; expect: Expect; hash?: string | undefined }
  | { type: "rename"; loc: number; from: string; to: string; expect: Expect; hash?: string | undefined }
  /** 更新日時だけを書き換える（中身には触らない） */
  | { type: "touch"; loc: number; path: string; expect: Expect; mtimeMs: number; hash?: string | undefined };

export type CopyOp = Extract<FileOp, { type: "copy" }>;

export interface PlanItem {
  key: string;
  path: string;
  actionId: string;
  action: string;
  ops: FileOp[];
  /**
   * 成功したときの前回の同期状態の変更。rec が null ならそのキーを消す。
   * fromCopy があれば、ハッシュはその番号の操作（コピー）で計算したものを使う
   */
  baseline: { key: string; rec: FileRec | null; fromCopy?: number }[];
  /** 進み具合の目安にする量（コピーする容量） */
  bytes: number;
}

/** 計画に要る、差分の判定の裏側の情報 */
export interface PlanContext {
  diff: DiffResult;
  /** DiffResult.locations と同じ並びの、同期先のルートのパス */
  roots: string[];
  /** クラウドの種類（ダウンロードの見込みの表示に使う） */
  clouds: ("onedrive" | "google-drive" | undefined)[];
  /** 判定に使った前回の同期状態（なければ空）と、その世代番号 */
  baseline: Map<string, FileRec>;
  baselineGeneration: number;
  /** 判定に使った同期先の記録にあるフォルダー（キー → 表示用のパス）。差分の画面のフォルダーの階層に使う */
  folders: Map<string, string>;
}

export interface Plan {
  groupId: string;
  context: PlanContext;
  items: PlanItem[];
  preview: PlanPreview;
}

function cellRec(row: DiffRow, i: number, key = row.key): FileRec | undefined {
  const c = row.cells[i];
  if (!c || c.size === undefined || c.mtimeMs === undefined || !c.path) return undefined;
  return { key, path: c.path, size: c.size, mtimeMs: c.mtimeMs, hash: c.hash };
}

const expectOf = (r: FileRec): Expect => ({ size: r.size, mtimeMs: r.mtimeMs });

export function buildPlan(ctx: PlanContext, selections: SyncSelection[]): Plan {
  const { diff } = ctx;
  const locs = diff.locations;
  const rowsByKey = new Map(diff.rows.map((r) => [r.key, r]));
  const active = locs.map((_, i) => i).filter((i) => locs[i]!.state === "included");
  const indexOf = (id: string | undefined) => locs.findIndex((l) => l.id === id);

  const items: PlanItem[] = [];
  const rejected: PlanPreview["rejected"] = [];
  const seen = new Set<string>();

  for (const sel of selections) {
    if (seen.has(sel.key)) continue;
    seen.add(sel.key);
    const row = rowsByKey.get(sel.key);
    if (!row || (row.status === "identical" && row.options.length === 0)) {
      rejected.push({ key: sel.key, reason: "This file is no longer different. Refresh the differences." });
      continue;
    }
    const opt = row.options.find((o) => o.id === sel.actionId);
    if (!opt) {
      rejected.push({ key: sel.key, reason: "This action is no longer available. Refresh the differences." });
      continue;
    }
    if (opt.kind === "skip") continue;
    try {
      items.push(planRow(row, opt.kind, indexOf(opt.source), opt.id, opt.label));
    } catch (e) {
      rejected.push({ key: sel.key, reason: (e as Error).message });
    }
  }

  return { groupId: diff.groupId, context: ctx, items, preview: summarize() };

  // ------------------------------------------------------------------

  function planRow(row: DiffRow, kind: string, source: number, actionId: string, action: string): PlanItem {
    const item: PlanItem = { key: row.key, path: row.path, actionId, action, ops: [], baseline: [], bytes: 0 };
    const present = (i: number) => cellRec(row, i) !== undefined;

    switch (kind) {
      case "copy": {
        // 指定した同期先の版を、ない・中身が違う同期先へ配る（Copy from / Restore from）
        const src = cellRec(row, source);
        if (!src || !active.includes(source)) throw new Error("The source location is not available");
        const srcGroup = row.cells[source]!.group;
        for (const i of active) {
          if (i === source) continue;
          const c = row.cells[i]!;
          if (c.state === "missing") {
            item.ops.push(copyOp(source, src, i, src.path));
          } else if (present(i) && c.group !== srcGroup) {
            const cur = cellRec(row, i)!;
            item.ops.push({ ...copyOp(source, src, i, cur.path), overwrite: expectOf(cur) });
          }
        }
        item.baseline.push({ key: row.key, rec: { ...src, key: row.key }, ...(item.ops.length > 0 ? { fromCopy: 0 } : {}) });
        break;
      }
      case "trash": {
        for (const i of active) {
          const r = cellRec(row, i);
          if (r) item.ops.push({ type: "trash", loc: i, path: r.path, expect: expectOf(r) });
        }
        item.baseline.push({ key: row.key, rec: null });
        break;
      }
      case "move":
      case "keep-both": {
        if (!row.fromPath) throw new Error("This row is not a move");
        const fromKey = pathKey(row.fromPath);
        const movedIdx = active.filter((i) => row.cells[i]!.state === "moved");
        const stayIdx = active.filter((i) => row.cells[i]!.state !== "moved" && present(i));
        const moved = cellRec(row, movedIdx[0]!)!;
        if (kind === "move") {
          for (const i of stayIdx) {
            const old = cellRec(row, i, fromKey)!;
            item.ops.push({ type: "move", loc: i, from: old.path, to: moved.path, expect: expectOf(old), hash: old.hash });
          }
          item.baseline.push({ key: fromKey, rec: null }, { key: row.key, rec: moved });
        } else {
          // 移動した同期先には移動前のパスへ、移動していない同期先には移動後のパスへ配る
          const stay = cellRec(row, stayIdx[0]!, fromKey)!;
          for (const i of movedIdx) item.ops.push(copyOp(stayIdx[0]!, stay, i, stay.path));
          for (const i of stayIdx) item.ops.push(copyOp(movedIdx[0]!, moved, i, moved.path));
          item.baseline.push({ key: fromKey, rec: stay }, { key: row.key, rec: moved });
        }
        break;
      }
      case "rename": {
        const target = cellRec(row, source);
        if (!target) throw new Error("The location to match is not available");
        for (const i of active) {
          const r = cellRec(row, i);
          if (!r || r.path === target.path) continue;
          if (path.posix.dirname(r.path) !== path.posix.dirname(target.path)) {
            throw new Error("Folder names differ in uppercase and lowercase letters. Rename the folder manually.");
          }
          item.ops.push({ type: "rename", loc: i, from: r.path, to: target.path, expect: expectOf(r), hash: r.hash });
        }
        item.baseline.push({ key: row.key, rec: target });
        break;
      }
      case "touch": {
        // 中身が同じ版の更新日時を、指定した同期先の日時に揃える
        const target = cellRec(row, source);
        if (!target || !active.includes(source)) throw new Error("The location to take the modified time from is not available");
        const hash = row.cells.find((c) => c.hash)?.hash;
        for (const i of active) {
          const r = cellRec(row, i);
          if (!r || Math.abs(r.mtimeMs - target.mtimeMs) <= MTIME_TOLERANCE_MS) continue;
          item.ops.push({ type: "touch", loc: i, path: r.path, expect: expectOf(r), mtimeMs: target.mtimeMs, hash: r.hash ?? hash });
        }
        item.baseline.push({ key: row.key, rec: { ...target, hash: target.hash ?? hash } });
        break;
      }
      default:
        throw new Error(`Unknown action: ${kind}`);
    }
    if (item.ops.length === 0) throw new Error("Nothing to do for this file");
    item.bytes = item.ops.reduce((n, op) => n + (op.type === "copy" ? op.size : 0), 0);
    return item;
  }

  function copyOp(src: number, rec: FileRec, dst: number, dstPath: string): CopyOp {
    return {
      type: "copy",
      src,
      srcPath: rec.path,
      srcExpect: expectOf(rec),
      srcHash: rec.hash,
      dst,
      dstPath,
      size: rec.size,
    };
  }

  function summarize(): PlanPreview {
    const summary: PlanLocationSummary[] = locs.map((l, i) => ({
      id: l.id,
      name: l.name,
      state: l.state,
      receiveFiles: 0,
      receiveBytes: 0,
      trashDeleted: 0,
      trashOverwritten: 0,
      moves: 0,
      touches: 0,
      sendFiles: 0,
      sendBytes: 0,
      downloadFiles: 0,
      downloadBytes: 0,
      downloadUnknown: ctx.clouds[i] === "google-drive",
    }));
    const trash: PlanPreview["trash"] = [];
    for (const item of items) {
      const row = rowsByKey.get(item.key)!;
      for (const op of item.ops) {
        if (op.type === "copy") {
          const d = summary[op.dst]!;
          d.receiveFiles++;
          d.receiveBytes += op.size;
          if (op.overwrite) {
            d.trashOverwritten++;
            trash.push({ location: d.name, path: op.dstPath, reason: "overwritten", size: op.overwrite.size });
          }
          const s = summary[op.src]!;
          s.sendFiles++;
          s.sendBytes += op.size;
          const srcCell = row.cells[op.src];
          if (srcCell?.onlineOnly && srcCell.path === op.srcPath) {
            s.downloadFiles++;
            s.downloadBytes += op.size;
          }
        } else if (op.type === "trash") {
          summary[op.loc]!.trashDeleted++;
          trash.push({ location: summary[op.loc]!.name, path: op.path, reason: "deleted", size: op.expect.size });
        } else if (op.type === "touch") {
          summary[op.loc]!.touches++;
        } else {
          summary[op.loc]!.moves++;
        }
      }
    }
    const totalFiles = Object.values(diff.counts).reduce((a, b) => a + b, 0);
    const blockers: string[] = [];
    const notes: string[] = [];
    for (const l of locs) {
      if (l.state === "scanning") blockers.push(`Scan in progress on ${l.name}. Run after the scan finishes.`);
      if (l.state === "not-connected") notes.push(`${l.name} is not connected. It will be compared again when it is connected.`);
      if (l.state === "not-scanned") notes.push(`${l.name} has not been fully scanned and is not changed by this run.`);
    }
    return {
      groupId: diff.groupId,
      items: items.length,
      locations: summary,
      trash,
      largeTrash: trash.length >= LARGE_TRASH_COUNT || (totalFiles > 0 && trash.length >= totalFiles * LARGE_TRASH_RATIO),
      rejected,
      blockers,
      notes,
    };
  }
}
