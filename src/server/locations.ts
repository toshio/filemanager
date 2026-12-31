// 同期グループと同期先の管理（要件 4、6.5、8.3）。
// - 同期先の接続状態の判定（要件 6.5 の 1）
// - 同期先の追加前の確認と追加・登録解除（docs/ui.md S11）
// - 同期先ごとの作業用のコピー（WorkingCopy）を開く・書き戻す・閉じる
// - 起動時に、突然止まったときに残った作業用のコピーを片付ける

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  ConnectionState,
  GroupConfig,
  GroupStatus,
  HashingMode,
  LocationCheckResult,
  LocationConfig,
  SourceRule,
  DescribePrompt,
} from "../shared/types.ts";
import { ConfigError, type ConfigStore, isValidGroupId, isValidRulePattern, parsePrompts } from "./config.ts";
import { DEFAULT_PROMPTS } from "./describe/defaults.ts";
import type { DatabaseSync } from "node:sqlite";
import { META, openDatabase, setMeta, transaction } from "./db/database.ts";
import {
  DbConflictError,
  DbCorruptError,
  DbNotFoundError,
  WorkingCopy,
  readRootMeta,
  rootDbPath,
} from "./db/workingCopy.ts";
import { StatsStore, readStats } from "./scan/stats.ts";
import { UserError } from "./errors.ts";
import { TEMP_PREFIX, isAbsolutePosixPath } from "./paths.ts";

export interface ConnectionInfo {
  state: ConnectionState;
  message?: string;
}

/** 突然止まって中断された処理（画面で「Resume?」と知らせる） */
export interface InterruptedOperation {
  locationId: string;
  kind: string;
  startedAt: number;
  /** フォルダー単位のスキャンなら、そのフォルダー名 */
  folder?: string;
}

/** クラウドの同期フォルダーらしいパスか（ハッシュ計算の初期値を決めるため。要件 5 の 4） */
export function detectCloudFolder(p: string): "onedrive" | "google-drive" | undefined {
  const segments = p.split("/").filter(Boolean);
  if (segments.some((s) => /^OneDrive( - .+)?$/i.test(s))) return "onedrive";
  if (segments.some((s) => ["my drive", "マイドライブ", "shared drives", "共有ドライブ"].includes(s.toLowerCase()))) {
    return "google-drive";
  }
  return undefined;
}

/** 2 つの絶対パスが同じか、一方がもう一方の中にあるか */
function pathsOverlap(a: string, b: string): boolean {
  const pa = path.resolve(a) + path.sep;
  const pb = path.resolve(b) + path.sep;
  return pa.startsWith(pb) || pb.startsWith(pa);
}

/** 同期先の接続状態を調べる（要件 6.5 の 1）。ファイルの中身は読まない */
export function checkConnection(location: Pick<LocationConfig, "id" | "path">): ConnectionInfo {
  try {
    const st = fs.statSync(location.path);
    if (!st.isDirectory()) return { state: "missing", message: "Path is not a directory" };
    fs.readdirSync(location.path, { withFileTypes: false });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { state: "missing", message: code === "ENOENT" ? "Directory not found" : `Cannot read directory (${code})` };
  }
  try {
    const meta = readRootMeta(location.path);
    if (meta.locationId !== location.id) {
      return { state: "id-mismatch", message: "The database in this directory belongs to a different location" };
    }
    return { state: "connected" };
  } catch (e) {
    if (e instanceof DbNotFoundError) {
      return { state: "no-db", message: "No .filemanager.sqlite found (the drive may not be mounted)" };
    }
    return { state: "db-error", message: (e as Error).message };
  }
}

export class LocationManager {
  readonly config: ConfigStore;
  readonly workDir: string;
  readonly #sessions = new Map<string, WorkingCopy>();
  readonly #opening = new Map<string, Promise<WorkingCopy>>();
  /**
   * 書き戻して閉じている途中の同期先。閉じ終わるまで、同じ同期先を開かない
   * （閉じ終わりに作業用のコピーを消すので、重なると、開き直したほうのコピーまで消える）
   */
  readonly #closing = new Map<string, Promise<void>>();
  readonly #interrupted: InterruptedOperation[] = [];
  /** 実行中の処理がある同期先（同期先 ID → 処理の種類）。同じ同期先で 2 つの処理を同時に動かさない */
  readonly #busy = new Map<string, string>();
  readonly stats: StatsStore;
  /** 起動時の片付けなどで起きたことの記録（画面の通知に使う） */
  readonly notices: string[] = [];

  constructor(config: ConfigStore, workDir: string, stats?: StatsStore) {
    this.config = config;
    this.workDir = workDir;
    this.stats = stats ?? new StatsStore(path.join(path.dirname(workDir), "stats.json"));
  }

  // ---- 実行中の処理 ----

  /** 同期先を処理中にする。すでに何かを実行中なら UserError（409） */
  acquire(locationId: string, kind: string): void {
    const current = this.#busy.get(locationId);
    if (current) throw new UserError(`${this.#locationName(locationId)} is busy (${current} in progress)`, 409);
    this.#busy.set(locationId, kind);
  }

  release(locationId: string): void {
    this.#busy.delete(locationId);
  }

  busyKind(locationId: string): string | undefined {
    return this.#busy.get(locationId);
  }

  #assertNotBusy(locationId: string): void {
    const current = this.#busy.get(locationId);
    if (current) throw new UserError(`${this.#locationName(locationId)} is busy (${current} in progress). Try again when it finishes.`, 409);
  }

  #locationName(locationId: string): string {
    return this.config.findLocation(locationId)?.location.name ?? "The location";
  }

  // ---- 集計 ----

  /**
   * 同期先の DB を読み取り専用で使う。作業用のコピーを開いていればそれを、なければルートの DB を開く。
   * 接続されていなければ UserError。
   * preferRoot なら、作業用のコピーを開いていてもルートの DB（最後に書き戻した版）を読む
   * （スキャン中の途中の状態ではなく、確定した状態を使いたいとき）。
   */
  withReadDb<T>(locationId: string, fn: (db: DatabaseSync) => T, opts: { preferRoot?: boolean } = {}): T {
    const wc = this.#sessions.get(locationId);
    if (wc && !opts.preferRoot) return fn(wc.db);
    const found = this.config.findLocation(locationId);
    if (!found) throw new UserError("Location not found", 404);
    const conn = checkConnection(found.location);
    if (conn.state !== "connected") {
      throw new UserError(`${found.location.name} is not connected: ${conn.message ?? conn.state}`, 409);
    }
    const db = openDatabase(rootDbPath(found.location.path), { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  /** 集計し直して控えに残す */
  refreshStats(locationId: string): void {
    try {
      this.stats.set(locationId, this.withReadDb(locationId, readStats));
    } catch {
      // 接続されていないなどで読めなければ、前の控えのままにする
    }
  }

  get interrupted(): readonly InterruptedOperation[] {
    return this.#interrupted;
  }

  dismissInterrupted(locationId: string): void {
    const i = this.#interrupted.findIndex((x) => x.locationId === locationId);
    if (i >= 0) this.#interrupted.splice(i, 1);
  }

  // ---- 状態 ----

  groupStatuses(): GroupStatus[] {
    return this.config.get().groups.map((g) => this.#groupStatus(g));
  }

  groupStatus(groupId: string): GroupStatus {
    const g = this.config.findGroup(groupId);
    if (!g) throw new UserError("Sync group not found", 404);
    return this.#groupStatus(g);
  }

  #groupStatus(g: GroupConfig): GroupStatus {
    return {
      id: g.id,
      name: g.name,
      rules: (g.rules ?? []).filter((r) => g.locations.some((l) => l.id === r.source)),
      ...(g.primary && g.locations.some((l) => l.id === g.primary) ? { primary: g.primary } : {}),
      prompts: g.prompts && g.prompts.length > 0 ? g.prompts : DEFAULT_PROMPTS,
      defaultPrompts: !(g.prompts && g.prompts.length > 0),
      locations: g.locations.map((l, i) => {
        const c = checkConnection(l);
        // 控えがなければ、接続中のときに一度だけ集計する
        if (c.state === "connected" && !this.stats.get(l.id)) this.refreshStats(l.id);
        const stats = this.stats.get(l.id);
        const busy = this.#busy.get(l.id);
        return {
          id: l.id,
          name: l.name,
          path: l.path,
          hashing: l.hashing,
          priority: i + 1,
          connection: c.state,
          ...(c.message ? { message: c.message } : {}),
          ...(stats ? { stats } : {}),
          ...(busy ? { busy } : {}),
          ...(l.partial ? { partial: true } : {}),
        };
      }),
    };
  }

  // ---- 作業用のコピー ----

  /**
   * 同期先の作業用のコピーを開く（すでに開いていればそれを返す）。
   * 接続されていなければ UserError。
   */
  async session(locationId: string): Promise<WorkingCopy> {
    const existing = this.#sessions.get(locationId);
    if (existing) return existing;
    const pending = this.#opening.get(locationId);
    if (pending) return pending;
    const p = (async () => {
      // 閉じている途中なら、閉じ終わるのを待つ（失敗しても、残った作業用のコピーから開き直す）
      while (this.#closing.has(locationId)) await this.#closing.get(locationId)!.catch(() => undefined);
      const again = this.#sessions.get(locationId);
      if (again) return again;
      return this.#openSession(locationId);
    })().finally(() => this.#opening.delete(locationId));
    this.#opening.set(locationId, p);
    return p;
  }

  /** 開いている作業用のコピー（開いていなければ undefined） */
  openSession(locationId: string): WorkingCopy | undefined {
    return this.#sessions.get(locationId);
  }

  async #openSession(locationId: string): Promise<WorkingCopy> {
    const found = this.config.findLocation(locationId);
    if (!found) throw new UserError("Location not found", 404);
    const { location } = found;
    const conn = checkConnection(location);
    if (conn.state !== "connected") {
      throw new UserError(`${location.name} is not connected: ${conn.message ?? conn.state}`, 409);
    }
    // 前回突然止まったときの作業用のコピーが残っていれば、先にそれを片付ける
    const leftover = WorkingCopy.listLeftovers(this.workDir).find((i) => i.locationId === locationId);
    if (leftover) {
      const recovered = await this.#recoverOne(leftover, location);
      if (recovered) {
        this.#sessions.set(locationId, recovered);
        return recovered;
      }
    }
    cleanupRootTempFiles(location.path);
    const wc = await WorkingCopy.checkout(this.workDir, location.path, locationId);
    this.#sessions.set(locationId, wc);
    return wc;
  }

  /**
   * 残っていた作業用のコピーを開き直す。開き直せたら（書き戻したうえで）返す。
   * 同期先の DB が変わっていた・壊れていた場合はコピーを捨てて undefined。
   */
  async #recoverOne(
    info: ReturnType<typeof WorkingCopy.listLeftovers>[number],
    location: LocationConfig,
  ): Promise<WorkingCopy | undefined> {
    // パスが変わっている場合（ドライブ文字の変更など）は、今の登録のパスで開き直す
    const current = { ...info, rootPath: location.path };
    try {
      const wc = WorkingCopy.reopen(this.workDir, current);
      await wc.commit();
      if (info.operation) {
        const op = info.operation;
        this.#interrupted.push({
          locationId: info.locationId,
          kind: op.kind,
          startedAt: op.startedAt,
          ...(op.folder !== undefined ? { folder: op.folder } : {}),
        });
        wc.setOperation(undefined);
      }
      return wc;
    } catch (e) {
      if (e instanceof DbConflictError || e instanceof DbCorruptError) {
        WorkingCopy.discard(this.workDir, info.locationId);
        this.notices.push(`${location.name}: the unsaved working copy was discarded (${e.message})`);
        return undefined;
      }
      throw e;
    }
  }

  /**
   * 起動時の片付け（要件 8.3 の 4）。接続中の同期先の作業用のコピーは書き戻し、
   * 登録されていない同期先のものは捨てる。接続されていない同期先のものは、次に接続されたときまで残す。
   */
  async recoverLeftovers(): Promise<void> {
    for (const info of WorkingCopy.listLeftovers(this.workDir)) {
      const found = this.config.findLocation(info.locationId);
      if (!found) {
        WorkingCopy.discard(this.workDir, info.locationId);
        continue;
      }
      if (checkConnection(found.location).state !== "connected") continue;
      const wc = await this.#recoverOne(info, found.location);
      if (wc) await wc.close();
    }
  }

  /** 変更のある作業用のコピーをすべて書き戻す（定期的な書き戻し。要件 8.3 の 3） */
  async commitAll(): Promise<void> {
    for (const wc of this.#sessions.values()) {
      if (!wc.dirty) continue;
      try {
        await wc.commit();
      } catch (e) {
        this.notices.push(`${wc.locationId}: could not save the database (${(e as Error).message})`);
      }
    }
  }

  /** 終了時: 書き戻して閉じる。書き戻せないものは作業用のコピーを残す */
  async closeAll(): Promise<void> {
    await Promise.allSettled([...this.#closing.values()]);
    for (const [id, wc] of this.#sessions) {
      try {
        await wc.close();
      } catch {
        wc.closeKeepingCopy();
      }
      this.#sessions.delete(id);
    }
  }

  /**
   * 作業用のコピーを書き戻して閉じる。書き戻せなければ作業用のコピーを残す
   * （次に開くときか、次の起動時にもう一度書き戻す）。throwOnError なら、そのうえで例外を投げ直す。
   */
  async closeSession(
    locationId: string,
    opts: { commit?: boolean; throwOnError?: boolean } = {},
  ): Promise<void> {
    const wc = this.#sessions.get(locationId);
    if (!wc) return;
    this.#sessions.delete(locationId);
    const closing = (async () => {
      try {
        await wc.close({ commit: opts.commit ?? true });
      } catch (e) {
        wc.closeKeepingCopy();
        throw e;
      }
    })();
    this.#closing.set(locationId, closing);
    try {
      await closing;
    } catch (e) {
      if (opts.throwOnError) throw e;
    } finally {
      if (this.#closing.get(locationId) === closing) this.#closing.delete(locationId);
    }
  }

  // ---- 同期グループ ----

  /** 同期グループを作る。id を省くと UUID を付ける（画面の URL に使う。英数字と - _） */
  createGroup(name: string, id?: string): GroupConfig {
    const trimmed = validateName(name, "Group name");
    if (id !== undefined && !isValidGroupId(id)) {
      throw new UserError("Group ID can contain only letters, digits, - and _ (up to 64 characters)");
    }
    const group: GroupConfig = { id: id ?? randomUUID(), name: trimmed, locations: [] };
    this.config.update((c) => {
      if (c.groups.some((g) => g.name === trimmed)) throw new UserError("A sync group with this name already exists");
      if (c.groups.some((g) => g.id.toLowerCase() === group.id.toLowerCase())) {
        throw new UserError("A sync group with this ID already exists");
      }
      c.groups.push(group);
    });
    return group;
  }

  updateGroup(
    groupId: string,
    patch: {
      name?: string;
      locationOrder?: string[];
      locations?: { id: string; name?: string; hashing?: HashingMode; partial?: boolean }[];
      /** 決まりを丸ごと置き換える */
      rules?: SourceRule[];
      /** マスタにする同期先の ID。null で解除 */
      primary?: string | null;
      /** 説明の下書きのプロンプトを丸ごと置き換える。空の配列で既定に戻す */
      prompts?: unknown[];
    },
  ): GroupConfig {
    return this.config.update((c) => {
      const g = c.groups.find((x) => x.id === groupId);
      if (!g) throw new UserError("Sync group not found", 404);
      if (patch.name !== undefined) {
        const trimmed = validateName(patch.name, "Group name");
        if (c.groups.some((x) => x.id !== groupId && x.name === trimmed)) {
          throw new UserError("A sync group with this name already exists");
        }
        g.name = trimmed;
      }
      if (patch.locations) {
        for (const lp of patch.locations) {
          const l = g.locations.find((x) => x.id === lp.id);
          if (!l) throw new UserError("Location not found", 404);
          if (lp.name !== undefined) l.name = validateName(lp.name, "Location name");
          if (lp.hashing !== undefined) {
            if (lp.hashing !== "on-scan" && lp.hashing !== "on-demand") throw new UserError("Invalid hashing mode");
            l.hashing = lp.hashing;
          }
          if (lp.partial !== undefined) {
            if (lp.partial) l.partial = true;
            else delete l.partial;
          }
        }
      }
      if (patch.rules) {
        const seen = new Set<string>();
        for (const r of patch.rules) {
          if (!isValidRulePattern(r.pattern)) throw new UserError(`Invalid file name pattern: ${String(r.pattern)}`);
          if (!g.locations.some((l) => l.id === r.source)) throw new UserError("The source location of a rule is not in this sync group");
          const k = r.pattern.toLowerCase();
          if (seen.has(k)) throw new UserError(`The pattern ${r.pattern} is listed twice`);
          seen.add(k);
        }
        if (patch.rules.length > 0) g.rules = patch.rules.map((r) => ({ pattern: r.pattern, source: r.source }));
        else delete g.rules;
      }
      if (patch.primary !== undefined) {
        if (patch.primary === null) delete g.primary;
        else if (!g.locations.some((l) => l.id === patch.primary)) throw new UserError("The primary location is not in this sync group");
        else g.primary = patch.primary;
      }
      if (patch.prompts !== undefined) {
        let prompts: DescribePrompt[];
        try {
          prompts = parsePrompts(patch.prompts, "prompts");
        } catch (e) {
          if (e instanceof ConfigError) throw new UserError(e.message);
          throw e;
        }
        if (prompts.length > 0) g.prompts = prompts;
        else delete g.prompts;
      }
      if (patch.locationOrder) {
        const order = patch.locationOrder;
        const ids = g.locations.map((l) => l.id);
        if (order.length !== ids.length || !ids.every((id) => order.includes(id))) {
          throw new UserError("Location order must list every location exactly once");
        }
        g.locations.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
      }
      return structuredClone(g);
    });
  }

  /** グループの削除は登録の解除だけ。ファイルや DB は消さない（要件 4 の 5） */
  async deleteGroup(groupId: string): Promise<void> {
    const g = this.config.findGroup(groupId);
    if (!g) throw new UserError("Sync group not found", 404);
    for (const l of g.locations) this.#assertNotBusy(l.id);
    for (const l of g.locations) {
      await this.closeSession(l.id);
      this.stats.delete(l.id);
    }
    this.config.update((c) => {
      c.groups = c.groups.filter((x) => x.id !== groupId);
    });
  }

  // ---- 同期先 ----

  /** 同期先を追加する前の確認（docs/ui.md S11「Check」） */
  checkLocation(groupId: string, rawPath: string): LocationCheckResult {
    const cfg = this.config.get();
    const group = cfg.groups.find((g) => g.id === groupId);
    if (!group) throw new UserError("Sync group not found", 404);
    if (!isAbsolutePosixPath(rawPath)) return { kind: "blocked", reason: "Enter an absolute path (e.g. /mnt/c/Users/...)" };
    const p = path.resolve(rawPath);

    try {
      if (!fs.statSync(p).isDirectory()) return { kind: "blocked", reason: "Path is not a directory" };
    } catch {
      return { kind: "blocked", reason: "Directory not found" };
    }
    const probe = path.join(p, `${TEMP_PREFIX}check-${randomUUID()}`);
    try {
      fs.writeFileSync(probe, "");
      fs.rmSync(probe);
    } catch {
      return { kind: "blocked", reason: "Directory is not writable" };
    }

    const notes = ["Directory exists and is writable"];
    const cloud = detectCloudFolder(p);
    const suggestedHashing: HashingMode = cloud ? "on-demand" : "on-scan";
    if (cloud === "onedrive") notes.push("This looks like a OneDrive folder. Hashing is set to On demand.");
    if (cloud === "google-drive") notes.push("This looks like a Google Drive folder. Hashing is set to On demand.");

    let meta: ReturnType<typeof readRootMeta> | undefined;
    try {
      meta = readRootMeta(p);
    } catch (e) {
      if (!(e instanceof DbNotFoundError)) {
        return { kind: "blocked", reason: `The existing .filemanager.sqlite cannot be read: ${(e as Error).message}` };
      }
    }

    // ほかの同期先と同じパス・入れ子になるパスは登録できない（同じ ID の同期先のパス更新は除く）
    for (const g of cfg.groups) {
      for (const l of g.locations) {
        if (meta && l.id === meta.locationId) continue;
        if (pathsOverlap(l.path, p)) {
          return { kind: "blocked", reason: `Path overlaps with location "${l.name}" in sync group "${g.name}"` };
        }
      }
    }

    if (!meta) {
      notes.push("No .filemanager.sqlite found. A new location will be created.");
      return { kind: "new", suggestedHashing, notes };
    }
    // このグループの同期先かは、同期先の ID で決める（DB のグループ ID は、config.json で書き換えられていることがある）
    if (group.locations.some((l) => l.id === meta.locationId)) {
      notes.push("This is an existing location of this group. Its path will be updated.");
      return { kind: "path-update", locationId: meta.locationId, suggestedHashing, notes };
    }
    const owner = cfg.groups.find((g) => g.id !== groupId && g.locations.some((l) => l.id === meta.locationId));
    if (owner) {
      return { kind: "blocked", reason: `This directory is already a location of sync group "${owner.name}"` };
    }
    notes.push("This directory was used by filemanager before. It will be added to this group.");
    return { kind: "adopt", locationId: meta.locationId, suggestedHashing, notes };
  }

  /**
   * 同期先を追加する（確認の結果に応じて、新規作成・パスの更新・引き取りを行う）。
   * partial: 一部だけを持つ（送るだけ）。パスの更新では使わない（今の設定のまま）
   */
  async addLocation(
    groupId: string,
    input: { name: string; path: string; hashing?: HashingMode; partial?: boolean },
  ): Promise<LocationConfig> {
    const name = validateName(input.name, "Location name");
    const check = this.checkLocation(groupId, input.path);
    if (check.kind === "blocked") throw new UserError(check.reason);
    const p = path.resolve(input.path);
    const hashing = input.hashing ?? check.suggestedHashing;

    if (check.kind === "path-update") {
      this.#assertNotBusy(check.locationId);
      await this.closeSession(check.locationId);
      return this.config.update((c) => {
        const l = c.groups.find((g) => g.id === groupId)!.locations.find((x) => x.id === check.locationId)!;
        l.path = p;
        return structuredClone(l);
      });
    }

    let locationId: string;
    if (check.kind === "new") {
      locationId = randomUUID();
      const wc = await WorkingCopy.create(this.workDir, p, { locationId, groupId });
      await wc.close();
    } else {
      // 引き取り: 以前のグループの前回の同期状態と決まりは、このグループには当てはまらないので消す
      locationId = check.locationId;
      const wc = await WorkingCopy.checkout(this.workDir, p, locationId);
      try {
        transaction(wc.db, () => {
          setMeta(wc.db, META.groupId, groupId);
          setMeta(wc.db, META.baselineGeneration, 0);
          wc.db.exec("DELETE FROM baseline; DELETE FROM rules;");
        });
        wc.markDirty();
        await wc.close();
      } catch (e) {
        wc.closeKeepingCopy();
        WorkingCopy.discard(this.workDir, locationId);
        throw e;
      }
    }
    const location: LocationConfig = { id: locationId, name, path: p, hashing, ...(input.partial ? { partial: true } : {}) };
    this.config.update((c) => {
      c.groups.find((g) => g.id === groupId)!.locations.push(location);
    });
    return location;
  }

  /** 同期先の登録解除。ファイルや DB は消さない（要件 4 の 5） */
  async removeLocation(groupId: string, locationId: string): Promise<void> {
    const g = this.config.findGroup(groupId);
    if (!g || !g.locations.some((l) => l.id === locationId)) throw new UserError("Location not found", 404);
    this.#assertNotBusy(locationId);
    await this.closeSession(locationId);
    this.stats.delete(locationId);
    this.config.update((c) => {
      const grp = c.groups.find((x) => x.id === groupId)!;
      grp.locations = grp.locations.filter((l) => l.id !== locationId);
      // この同期先を元にする決まりも消す
      if (grp.rules) {
        grp.rules = grp.rules.filter((r) => r.source !== locationId);
        if (grp.rules.length === 0) delete grp.rules;
      }
      if (grp.primary === locationId) delete grp.primary;
    });
  }
}

function validateName(name: unknown, label: string): string {
  if (typeof name !== "string" || name.trim() === "") throw new UserError(`${label} is required`);
  const trimmed = name.trim();
  if (trimmed.length > 100) throw new UserError(`${label} is too long`);
  return trimmed;
}

/** ルート直下に残った DB 書き戻し用の一時ファイルを消す */
function cleanupRootTempFiles(rootPath: string): void {
  try {
    for (const name of fs.readdirSync(rootPath)) {
      if (name.startsWith(`${TEMP_PREFIX}db-`) || name.startsWith(`${TEMP_PREFIX}check-`)) {
        fs.rmSync(path.join(rootPath, name), { force: true });
      }
    }
  } catch {
    // 読めなければ何もしない
  }
}
