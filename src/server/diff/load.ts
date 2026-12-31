// 差分の判定に使うデータを、同期グループの各同期先の DB から読み込む（要件 6、6.5）。
//
// - 判定には、各同期先のルートの DB（最後に書き戻した版）を使う。スキャン中の同期先も同じ
// - 同期先の DB は大きく、クラウドの同期フォルダーでは読むのに時間がかかるので、
//   DB ファイルの更新日時とサイズが変わっていなければ、前回の判定結果を使い回す

import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { DiffResult } from "../../shared/types.ts";
import { META, getMeta } from "../db/database.ts";
import { rootDbPath } from "../db/workingCopy.ts";
import { UserError } from "../errors.ts";
import { type LocationManager, checkConnection, detectCloudFolder } from "../locations.ts";
import type { PlanContext } from "../sync/plan.ts";
import { defaultExcludes } from "../exclude.ts";
import { pathKey } from "../paths.ts";
import { type FileRec, type LocationInput, computeDiff } from "./compare.ts";

interface LocationData {
  hasFullScan: boolean;
  files: Map<string, FileRec>;
  unknownPrefixes: string[];
  unreadableKeys: Set<string>;
  /** 確認待ちの急な減少の範囲（"" は同期先全体） */
  dropPrefixes: string[];
  baselineGeneration: number;
  baseline: Map<string, FileRec>;
  /** 除外パターンに当たって判定から外したファイル */
  excluded: { files: number; bytes: number };
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

/** 同期先の DB から、判定に要るものを読む */
export function readLocationData(db: DatabaseSync): LocationData {
  const scoped = hasColumn(db, "scans", "scope");
  const full = db
    .prepare(`SELECT id FROM scans WHERE status = 'completed' ${scoped ? "AND scope IS NULL" : ""} ORDER BY id DESC LIMIT 1`)
    .get();

  const excludes = defaultExcludes;
  const excluded = { files: 0, bytes: 0 };
  const files = new Map<string, FileRec>();
  for (const r of db.prepare("SELECT path_key, path, size, mtime_ms, hash, online_only FROM files").iterate()) {
    const key = String(r.path_key);
    if (excludes.matches(key)) {
      excluded.files++;
      excluded.bytes += Number(r.size);
      continue;
    }
    files.set(key, {
      key,
      path: String(r.path),
      size: Number(r.size),
      mtimeMs: Number(r.mtime_ms),
      hash: r.hash === null ? undefined : String(r.hash),
      onlineOnly: Number(r.online_only) === 1,
    });
  }

  const unknownPrefixes: string[] = [];
  const unreadableKeys = new Set<string>();
  for (const r of db.prepare("SELECT path, is_dir FROM unreadable").all()) {
    const key = pathKey(String(r.path));
    if (Number(r.is_dir) === 1) unknownPrefixes.push(`${key}/`);
    else if (!excludes.matches(key)) unreadableKeys.add(key);
  }

  // 確認待ちの急な減少（最後のルート全体のスキャン以降のもの。readStats と同じ考え方）
  const dropPrefixes: string[] = [];
  for (const r of db
    .prepare(
      `SELECT ${scoped ? "scope" : "NULL AS scope"} FROM scans
       WHERE status = 'completed' AND drop_flag = 1 AND drop_confirmed_at IS NULL AND id >= ?`,
    )
    .all(full ? Number(full.id) : 0)) {
    dropPrefixes.push(r.scope === null ? "" : `${pathKey(String(r.scope))}/`);
  }

  const baselineGeneration = Number(getMeta(db, META.baselineGeneration) ?? 0);
  const baseline = new Map<string, FileRec>();
  if (baselineGeneration > 0) {
    for (const r of db.prepare("SELECT path_key, path, size, mtime_ms, hash FROM baseline").iterate()) {
      const key = String(r.path_key);
      if (excludes.matches(key)) continue;
      baseline.set(key, {
        key,
        path: String(r.path),
        size: Number(r.size),
        mtimeMs: Number(r.mtime_ms),
        hash: r.hash === null ? undefined : String(r.hash),
      });
    }
  }
  return {
    hasFullScan: !!full,
    files,
    unknownPrefixes,
    unreadableKeys,
    dropPrefixes,
    baselineGeneration,
    baseline,
    excluded,
  };
}

export class DiffService {
  readonly #locations: LocationManager;
  /** 同期グループ ID → 前回の判定結果と、そのときの DB の状態 */
  readonly #cache = new Map<string, { signature: string; context: PlanContext }>();

  constructor(locations: LocationManager) {
    this.#locations = locations;
  }

  /** 同期グループの差分を判定する。DB が変わっていなければ前回の結果を返す */
  compute(groupId: string): DiffResult {
    return this.context(groupId).diff;
  }

  /** 判定結果と、実行計画に要る裏側の情報（同期先のパス、前回の同期状態） */
  context(groupId: string): PlanContext {
    const group = this.#locations.config.findGroup(groupId);
    if (!group) throw new UserError("Sync group not found", 404);

    // 1. 各同期先の状態と、DB ファイルの更新日時・サイズ（使い回せるかの判断）
    const states = group.locations.map((l, i) => {
      const conn = checkConnection(l);
      const scanning = this.#locations.busyKind(l.id) === "scan";
      let stamp = "";
      if (conn.state === "connected") {
        try {
          const st = fs.statSync(rootDbPath(l.path));
          stamp = `${st.mtimeMs}:${st.size}`;
        } catch {
          stamp = "?";
        }
      }
      return { l, priority: i + 1, conn, scanning, stamp };
    });
    const signature = JSON.stringify([
      states.map((s) => [s.l.id, s.l.name, s.l.path, !!s.l.partial, s.conn.state, s.scanning, s.stamp]),
      group.rules ?? [],
      group.primary ?? null,
    ]);
    const cached = this.#cache.get(groupId);
    if (cached && cached.signature === signature) return cached.context;

    // 2. 読み込む
    let baseline: { generation: number; map: Map<string, FileRec> } | undefined;
    const inputs: LocationInput[] = states.map((s) => {
      const base: LocationInput = {
        id: s.l.id,
        name: s.l.name,
        priority: s.priority,
        state: "included",
        warnings: [],
        unknownPrefixes: [],
        unreadableKeys: new Set(),
        noDeletePrefixes: [],
        ...(s.l.partial ? { partial: true } : {}),
      };
      if (s.conn.state !== "connected") {
        base.state = "not-connected";
        base.warnings.push(`${s.l.name} is not connected and is excluded from comparison.`);
        return base;
      }
      let data: LocationData;
      try {
        data = this.#locations.withReadDb(s.l.id, readLocationData, { preferRoot: true });
      } catch (e) {
        base.state = "not-connected";
        base.warnings.push(`${s.l.name} cannot be read and is excluded from comparison: ${(e as Error).message}`);
        return base;
      }
      if (!data.hasFullScan) {
        base.state = "not-scanned";
        base.warnings.push(`${s.l.name} has not been fully scanned yet and is excluded from comparison. Run a full scan first.`);
        return base;
      }
      base.files = data.files;
      base.excluded = data.excluded;
      base.unknownPrefixes = data.unknownPrefixes;
      base.unreadableKeys = data.unreadableKeys;
      base.noDeletePrefixes = [...data.dropPrefixes];
      if (s.scanning) {
        base.state = "scanning";
        base.noDeletePrefixes.push("");
        base.warnings.push(`Scan in progress on ${s.l.name}. Results are from its last scan, and deletions are not detected from it until the scan finishes.`);
      }
      for (const p of data.dropPrefixes) {
        const where = p === "" ? s.l.name : `${s.l.name} / ${p.slice(0, -1)}`;
        base.warnings.push(`${where}: files dropped by 10% or more in the last scan. Deletions are not detected there until you confirm in Group status.`);
      }
      const unreadable = data.unknownPrefixes.length + data.unreadableKeys.size;
      if (unreadable > 0) {
        base.warnings.push(`${s.l.name}: ${unreadable} unreadable ${unreadable === 1 ? "item is" : "items are"} treated as unknown.`);
      }
      // 前回の同期状態は、接続中の同期先の中で世代番号が最も新しいものを使う（要件 8.1）
      if (data.baselineGeneration > 0 && (!baseline || data.baselineGeneration > baseline.generation)) {
        baseline = { generation: data.baselineGeneration, map: data.baseline };
      }
      return base;
    });

    const result = computeDiff({
      groupId: group.id,
      groupName: group.name,
      locations: inputs,
      baseline: baseline?.map,
      excludePatterns: defaultExcludes.patterns,
      rules: group.rules ?? [],
      ...(group.primary ? { primary: group.primary } : {}),
    });
    const context: PlanContext = {
      diff: result,
      roots: states.map((s) => s.l.path),
      clouds: states.map((s) => detectCloudFolder(s.l.path)),
      baseline: baseline?.map ?? new Map(),
      baselineGeneration: baseline?.generation ?? 0,
      folders: collectFolders(inputs),
    };
    this.#cache.set(groupId, { signature, context });
    return context;
  }
}

/** 同期先の記録にあるフォルダーを集める（キー → 表示用のパス。最初に見つけた名前） */
function collectFolders(inputs: LocationInput[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of inputs) {
    if (!l.files) continue;
    for (const f of l.files.values()) {
      let i = f.path.lastIndexOf("/");
      // 親のフォルダーから順に足す。すでにあれば、その上もあるので止める
      while (i > 0) {
        const dir = f.path.slice(0, i);
        const key = pathKey(dir);
        if (out.has(key)) break;
        out.set(key, dir);
        i = dir.lastIndexOf("/");
      }
    }
  }
  return out;
}
