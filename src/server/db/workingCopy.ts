// 同期先の DB を「作業用のコピー」で扱う仕組み（要件 8.3）。
//
// - 同期先のルートの .filemanager.sqlite は直接書き換えない
// - アプリ側の data/work/ にコピーを取り、読み書きはすべてコピーに対して行う
// - 書き戻すときは、一時ファイルに書いてから名前の変更で一度に置き換える
//   （同期先の DB は常に「古い版」か「新しい版」のどちらかの完全な形になる）
// - 書き戻しの前に、同期先の DB の世代番号がコピーを取ったときから変わっていないかを確かめる

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { backup, type DatabaseSync } from "node:sqlite";
import { DB_FILENAME, TEMP_PREFIX } from "../paths.ts";
import { copyFileContents, renameWithRetry } from "../fsutil.ts";
import { META, getMeta, openDatabase, quickCheck, setMeta } from "./database.ts";
import { type BackupPolicy, DEFAULT_BACKUP_POLICY, backupDirOf, backupRootDb } from "./backups.ts";

export class DbConflictError extends Error {
  override name = "DbConflictError";
}
export class DbCorruptError extends Error {
  override name = "DbCorruptError";
}
export class DbNotFoundError extends Error {
  override name = "DbNotFoundError";
}

export interface RootDbMeta {
  locationId: string;
  groupId: string;
  generation: number;
}

/** 作業用のコピーの付帯情報（data/work/<id>.json）。突然止まったあとの判断に使う */
export interface CheckoutInfo {
  locationId: string;
  rootPath: string;
  /** コピーを取った（または最後に書き戻した）ときの、同期先の DB の世代番号 */
  baseGeneration: number;
  checkedOutAt: number;
  /** 実行中の処理（突然止まったあと「中断された処理」として知らせるため） */
  operation?: { kind: string; startedAt: number; folder?: string | undefined } | undefined;
}

export function rootDbPath(rootPath: string): string {
  return path.join(rootPath, DB_FILENAME);
}

/**
 * 同期先のルートの DB から meta を読む（読み取り専用で開く）。
 * DB がなければ DbNotFoundError、開けない・壊れていれば DbCorruptError。
 */
export function readRootMeta(rootPath: string): RootDbMeta {
  const file = rootDbPath(rootPath);
  if (!fs.existsSync(file)) throw new DbNotFoundError(`${DB_FILENAME} not found`);
  let db: DatabaseSync | undefined;
  try {
    db = openDatabase(file, { readOnly: true });
    const locationId = getMeta(db, META.locationId);
    const groupId = getMeta(db, META.groupId);
    const generation = Number(getMeta(db, META.dbGeneration) ?? NaN);
    if (!locationId || !groupId || !Number.isFinite(generation)) {
      throw new DbCorruptError("Database is missing required metadata");
    }
    return { locationId, groupId, generation };
  } catch (e) {
    if (e instanceof DbCorruptError) throw e;
    throw new DbCorruptError(`Cannot read ${DB_FILENAME}: ${(e as Error).message}`);
  } finally {
    db?.close();
  }
}

/** fsync してから閉じる。Windows 側のドライブで失敗しても致命的ではないので握りつぶす */
function fsyncFile(file: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r+");
    fs.fsyncSync(fd);
  } catch {
    // fsync に対応していないファイルシステムでは何もしない
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** 一時ファイルを経由して、同期先のルートへ DB の内容を置く */
async function publishToRoot(localSnapshot: string, rootPath: string): Promise<void> {
  const tmp = path.join(rootPath, `${TEMP_PREFIX}db-${randomUUID()}`);
  try {
    copyFileContents(localSnapshot, tmp);
    fsyncFile(tmp);
    await renameWithRetry(tmp, rootDbPath(rootPath));
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export class WorkingCopy {
  /** 同期先の DB を置き換える前に取る予備の決まり（config.json の backups。起動時に決める） */
  static backupPolicy: BackupPolicy = DEFAULT_BACKUP_POLICY;

  readonly locationId: string;
  readonly rootPath: string;
  readonly db: DatabaseSync;
  readonly #workDir: string;
  #info: CheckoutInfo;
  #dirty = false;
  #closed = false;

  private constructor(workDir: string, info: CheckoutInfo, db: DatabaseSync) {
    this.#workDir = workDir;
    this.#info = info;
    this.locationId = info.locationId;
    this.rootPath = info.rootPath;
    this.db = db;
  }

  static dbFile(workDir: string, locationId: string): string {
    return path.join(workDir, `${locationId}.sqlite`);
  }
  static infoFile(workDir: string, locationId: string): string {
    return path.join(workDir, `${locationId}.json`);
  }

  get baseGeneration(): number {
    return this.#info.baseGeneration;
  }
  get dirty(): boolean {
    return this.#dirty;
  }
  get operation(): CheckoutInfo["operation"] {
    return this.#info.operation;
  }

  /**
   * 新しい同期先の DB を作り、同期先のルートに置く。作業用のコピーとして開いたまま返す。
   * ルートにすでに DB がある場合は呼ばない（呼び出し側で確かめる）。
   */
  static async create(
    workDir: string,
    rootPath: string,
    ids: { locationId: string; groupId: string },
  ): Promise<WorkingCopy> {
    fs.mkdirSync(workDir, { recursive: true });
    const dbFile = WorkingCopy.dbFile(workDir, ids.locationId);
    fs.rmSync(dbFile, { force: true });
    const db = openDatabase(dbFile);
    setMeta(db, META.locationId, ids.locationId);
    setMeta(db, META.groupId, ids.groupId);
    setMeta(db, META.dbGeneration, 0);
    setMeta(db, META.createdAt, Date.now());
    setMeta(db, META.baselineGeneration, 0);
    const info: CheckoutInfo = {
      locationId: ids.locationId,
      rootPath,
      baseGeneration: 0,
      checkedOutAt: Date.now(),
    };
    const wc = new WorkingCopy(workDir, info, db);
    wc.#saveInfo();
    // 世代 0 → 1 として最初の版をルートに置く。ルートに DB がない状態を「世代 0」とみなす
    await wc.#publish({ expectRootMissing: true });
    return wc;
  }

  /** 同期先のルートの DB からコピーを取って開く */
  static async checkout(workDir: string, rootPath: string, expectedLocationId: string): Promise<WorkingCopy> {
    fs.mkdirSync(workDir, { recursive: true });
    const rootMeta = readRootMeta(rootPath);
    if (rootMeta.locationId !== expectedLocationId) {
      throw new DbConflictError("The database belongs to a different location");
    }
    const dbFile = WorkingCopy.dbFile(workDir, expectedLocationId);
    const tmp = `${dbFile}.copying`;
    copyFileContents(rootDbPath(rootPath), tmp);
    fs.renameSync(tmp, dbFile);
    let db: DatabaseSync;
    try {
      db = openDatabase(dbFile);
    } catch (e) {
      fs.rmSync(dbFile, { force: true });
      throw new DbCorruptError(`Cannot open ${DB_FILENAME}: ${(e as Error).message}`);
    }
    if (!quickCheck(db)) {
      db.close();
      fs.rmSync(dbFile, { force: true });
      throw new DbCorruptError(`${DB_FILENAME} failed the integrity check`);
    }
    const generation = Number(getMeta(db, META.dbGeneration));
    const info: CheckoutInfo = {
      locationId: expectedLocationId,
      rootPath,
      baseGeneration: generation,
      checkedOutAt: Date.now(),
    };
    const wc = new WorkingCopy(workDir, info, db);
    wc.#saveInfo();
    return wc;
  }

  /**
   * 突然止まったあとに残っていた作業用のコピーを開き直す。
   * 同期先の DB の世代番号が変わっていれば DbConflictError（コピーは捨てるべき）。
   */
  static reopen(workDir: string, info: CheckoutInfo): WorkingCopy {
    const rootMeta = readRootMeta(info.rootPath);
    if (rootMeta.locationId !== info.locationId) {
      throw new DbConflictError("The database belongs to a different location");
    }
    if (rootMeta.generation !== info.baseGeneration) {
      throw new DbConflictError("The location's database has changed since the working copy was taken");
    }
    const dbFile = WorkingCopy.dbFile(workDir, info.locationId);
    // コピーの本体がなければ、開き直すものはない（そのまま開くと空の DB が作られ、それを書き戻してしまう）
    if (!fs.existsSync(dbFile) || fs.statSync(dbFile).size === 0) {
      throw new DbCorruptError("The working copy file is missing");
    }
    let db: DatabaseSync;
    try {
      db = openDatabase(dbFile);
    } catch (e) {
      throw new DbCorruptError(`Cannot open the working copy: ${(e as Error).message}`);
    }
    if (getMeta(db, META.locationId) !== info.locationId || !getMeta(db, META.groupId)) {
      db.close();
      throw new DbCorruptError("The working copy is missing required metadata");
    }
    if (!quickCheck(db)) {
      db.close();
      throw new DbCorruptError("The working copy failed the integrity check");
    }
    const wc = new WorkingCopy(workDir, info, db);
    // 書き戻していない変更があるかもしれないので、書き戻しの対象にする
    wc.#dirty = true;
    return wc;
  }

  /** 残っている作業用のコピーの付帯情報を読む */
  static listLeftovers(workDir: string): CheckoutInfo[] {
    if (!fs.existsSync(workDir)) return [];
    const result: CheckoutInfo[] = [];
    for (const name of fs.readdirSync(workDir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const info = JSON.parse(fs.readFileSync(path.join(workDir, name), "utf8")) as CheckoutInfo;
        if (typeof info.locationId === "string" && typeof info.rootPath === "string") result.push(info);
      } catch {
        // 読めない付帯情報は無視する
      }
    }
    return result;
  }

  /** 作業用のコピーを捨てる（書き戻さない） */
  static discard(workDir: string, locationId: string): void {
    fs.rmSync(WorkingCopy.dbFile(workDir, locationId), { force: true });
    fs.rmSync(`${WorkingCopy.dbFile(workDir, locationId)}-journal`, { force: true });
    fs.rmSync(WorkingCopy.infoFile(workDir, locationId), { force: true });
  }

  /** 変更したことを記録する（書き戻しの対象にする） */
  markDirty(): void {
    this.#dirty = true;
  }

  /** 実行中の処理を記録する。突然止まったあとに「中断された処理」として知らせるため */
  setOperation(op: CheckoutInfo["operation"]): void {
    this.#info.operation = op;
    this.#saveInfo();
  }

  /**
   * 同期先のルートへ書き戻す（要件 8.3 の 2、3）。
   * 同期先の DB が別の場所で書き換えられていたら DbConflictError。
   */
  async commit(): Promise<void> {
    this.#assertOpen();
    await this.#publish({ expectRootMissing: false });
    this.#dirty = false;
  }

  /** 書き戻してから閉じ、作業用のコピーを消す */
  async close(opts: { commit: boolean } = { commit: true }): Promise<void> {
    if (this.#closed) return;
    if (opts.commit && this.#dirty) await this.commit();
    this.db.close();
    this.#closed = true;
    WorkingCopy.discard(this.#workDir, this.locationId);
  }

  /** 書き戻さずに閉じる。作業用のコピーは残す（あとで書き戻せるように） */
  closeKeepingCopy(): void {
    if (this.#closed) return;
    this.db.close();
    this.#closed = true;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Working copy is closed");
  }

  #saveInfo(): void {
    const file = WorkingCopy.infoFile(this.#workDir, this.locationId);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.#info, null, 2));
    fs.renameSync(tmp, file);
  }

  async #publish(opts: { expectRootMissing: boolean }): Promise<void> {
    // 1. 同期先の DB が、コピーを取ったときから変わっていないことを確かめる
    if (opts.expectRootMissing) {
      if (fs.existsSync(rootDbPath(this.rootPath))) {
        throw new DbConflictError(`${DB_FILENAME} already exists in the location`);
      }
    } else {
      const rootMeta = readRootMeta(this.rootPath);
      if (rootMeta.locationId !== this.locationId) {
        throw new DbConflictError("The database belongs to a different location");
      }
      if (rootMeta.generation !== this.#info.baseGeneration) {
        throw new DbConflictError("The location's database has changed since the working copy was taken");
      }
    }
    // 1'. 書き戻すコピー自身が、この同期先の DB として正しいことを確かめる（空の DB などで上書きしない）
    if (getMeta(this.db, META.locationId) !== this.locationId || !getMeta(this.db, META.groupId)) {
      throw new DbCorruptError("Refusing to save: the working copy is missing required metadata");
    }
    // 1''. 置き換える前の版を予備に写す（前の予備から時間が経っていれば）
    if (!opts.expectRootMissing) {
      backupRootDb(WorkingCopy.backupPolicy, backupDirOf(this.#workDir), this.locationId, rootDbPath(this.rootPath), this.#info.baseGeneration);
    }
    // 2. 世代番号を進め、ある時点の完全な写しを手元に作る
    const newGeneration = this.#info.baseGeneration + 1;
    setMeta(this.db, META.dbGeneration, newGeneration);
    const snapshot = path.join(this.#workDir, `${this.locationId}.snapshot-${randomUUID()}`);
    try {
      await backup(this.db, snapshot);
      // 3. 一時ファイルを経由して、名前の変更で一度に置き換える
      await publishToRoot(snapshot, this.rootPath);
    } finally {
      fs.rmSync(snapshot, { force: true });
    }
    this.#info.baseGeneration = newGeneration;
    this.#saveInfo();
  }
}
