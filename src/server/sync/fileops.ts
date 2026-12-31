// 同期の実行で使うファイル操作（要件 7.2 の 3〜7、8.1）。
// - コピーは一時ファイルに書いてから名前を変える。途中で止まっても壊れたファイルが残らない
// - コピーしながらコピー元のハッシュを計算し、書いたものを読み直して照合する
// - コピー先の更新日時はコピー元に合わせる
// - 退避は同じ同期先の .filemanager-trash/<実行日時>/<元の相対パス> への名前の変更で行う
// - パスは必ず resolveInRoot を通し、同期先のルートの外を指さないことを確かめる

import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { renameWithRetry } from "../fsutil.ts";
import { TEMP_PREFIX, TRASH_DIRNAME, resolveInRoot } from "../paths.ts";
import { hashFile } from "../scan/scanner.ts";

const CHUNK = 1024 * 1024;

export class SyncCancelledError extends Error {
  override name = "SyncCancelledError";
}

/** 読めないエラーを、画面に出す言葉にする（要件 7.2 の 8） */
export function describeError(e: unknown, where: string): string {
  const err = e as NodeJS.ErrnoException;
  if (err.code === "EIO" || /timed out/i.test(err.message ?? "")) {
    return `Cannot read from ${where} (possibly offline)`;
  }
  return err.code ? `${err.code}: ${err.message}` : String(err.message ?? e);
}

export interface FileState {
  size: number;
  mtimeMs: number;
}

/** 今のファイルの状態。なければ undefined */
export function statFile(abs: string): FileState | undefined {
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile()) return undefined;
    return { size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

export function exists(abs: string): boolean {
  try {
    fs.lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}

/** スキャンのときから変わっていないか（要件 7.2 の 3） */
export function unchanged(cur: FileState | undefined, expect: FileState): boolean {
  return !!cur && cur.size === expect.size && cur.mtimeMs === expect.mtimeMs;
}

export interface CopyResult {
  hash: string;
  size: number;
  mtimeMs: number;
  /** 一時ファイルのパス（commitCopy で置き換える） */
  tmp: string;
  /** 更新日時を合わせられなかったなどの注意 */
  warning?: string;
}

/**
 * コピー元を読みながらハッシュを計算し、コピー先と同じディレクトリの一時ファイルに書く。
 * 書いたものを読み直して照合し、更新日時をコピー元に合わせる。置き換えは commitCopy で行う。
 */
export async function copyToTemp(opts: {
  srcRoot: string;
  srcRel: string;
  dstRoot: string;
  dstRel: string;
  /** スキャンで分かっているコピー元のハッシュ。違えば失敗にする */
  expectHash?: string | undefined;
  signal: AbortSignal;
  timeoutMs: number;
  onBytes?: (n: number) => void;
  srcName: string;
}): Promise<CopyResult> {
  const src = resolveInRoot(opts.srcRoot, opts.srcRel);
  const dst = resolveInRoot(opts.dstRoot, opts.dstRel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = path.join(path.dirname(dst), `${TEMP_PREFIX}copy-${randomUUID()}`);
  const hash = createHash("sha256");
  let srcMtime: Date;
  let size = 0;
  try {
    const rh = await fs.promises.open(src, "r");
    try {
      srcMtime = (await rh.stat()).mtime;
      // 権限を変えないよう、ファイルの中身だけを書く（Google ドライブでは fchmod が EPERM になるため）
      const wh = await fs.promises.open(tmp, "w");
      try {
        const buf = Buffer.allocUnsafe(CHUNK);
        for (;;) {
          if (opts.signal.aborted) throw new SyncCancelledError("Cancelled");
          let timer: NodeJS.Timeout | undefined;
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Read timed out (no progress for ${opts.timeoutMs / 1000} s)`)),
              opts.timeoutMs,
            );
          });
          let n: number;
          try {
            ({ bytesRead: n } = await Promise.race([rh.read(buf, 0, CHUNK, null), timeout]));
          } catch (e) {
            throw new Error(describeError(e, opts.srcName));
          } finally {
            clearTimeout(timer);
          }
          if (n === 0) break;
          hash.update(buf.subarray(0, n));
          let off = 0;
          while (off < n) off += (await wh.write(buf, off, n - off)).bytesWritten;
          size += n;
          opts.onBytes?.(n);
        }
        await wh.sync().catch(() => undefined); // fsync に対応していないドライブもある
      } finally {
        await wh.close();
      }
    } finally {
      await rh.close().catch(() => undefined);
    }
    const digest = hash.digest("hex");
    if (opts.expectHash && opts.expectHash !== digest) {
      throw new Error("The source file's content differs from the last scan. Rescan and try again.");
    }
    // 書いたものを読み直して照合する（要件 7.2 の 5）
    const check = await hashFile(tmp, opts.signal, opts.timeoutMs);
    if (check !== digest) throw new Error("Verification failed: the copied file does not match the source");
    let warning: string | undefined;
    try {
      await fs.promises.utimes(tmp, srcMtime, srcMtime);
    } catch (e) {
      warning = `Could not set the modified time (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
    }
    const st = fs.lstatSync(tmp);
    return { hash: digest, size: st.size, mtimeMs: Math.floor(st.mtimeMs), tmp, ...(warning ? { warning } : {}) };
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    if (e instanceof SyncCancelledError) throw e;
    throw e;
  }
}

/**
 * 更新日時だけを書き換える（Set modified time from）。中身には触らない。
 * アクセス日時はそのままにする。書き換えたあとの日時が目標から 2 秒以上ずれていれば失敗にする
 * （ドライブが日時の変更を受け付けない、または大きく丸める場合）
 */
export async function setModifiedTime(root: string, rel: string, mtimeMs: number): Promise<FileState> {
  const abs = resolveInRoot(root, rel);
  const before = await fs.promises.lstat(abs);
  await fs.promises.utimes(abs, before.atime, new Date(mtimeMs));
  const after = statFile(abs);
  if (!after) throw new Error("The file disappeared while setting the modified time");
  if (Math.abs(after.mtimeMs - mtimeMs) > 2000) {
    throw new Error("The drive did not accept the new modified time");
  }
  return after;
}

/** 一時ファイルをコピー先の名前に変える。失敗したら一時ファイルを消す */
export async function commitCopy(tmp: string, dstRoot: string, dstRel: string): Promise<void> {
  const dst = resolveInRoot(dstRoot, dstRel);
  try {
    await renameWithRetry(tmp, dst);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** 退避フォルダーの実行ごとのフォルダー名（例: 2026-11-27_213005） */
export function trashStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * ファイルを退避フォルダーへ移す（要件 7.2 の 7）。退避先の相対パスを返す。
 * 同じ名前がすでにあれば "~1" などを付ける
 */
export async function moveToTrash(root: string, rel: string, stamp: string): Promise<string> {
  const src = resolveInRoot(root, rel);
  let trashRel = `${TRASH_DIRNAME}/${stamp}/${rel}`;
  for (let i = 1; exists(resolveInRoot(root, trashRel)); i++) {
    const ext = path.posix.extname(rel);
    trashRel = `${TRASH_DIRNAME}/${stamp}/${rel.slice(0, rel.length - ext.length)}~${i}${ext}`;
  }
  const dst = resolveInRoot(root, trashRel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  await renameWithRetry(src, dst);
  return trashRel;
}

/** 退避したファイルを元に戻す（置き換えに失敗したときの後始末） */
export async function restoreFromTrash(root: string, trashRel: string, rel: string): Promise<void> {
  await renameWithRetry(resolveInRoot(root, trashRel), resolveInRoot(root, rel));
}

/** 同じ同期先の中でファイルを移す（Apply move）。移動先にファイルがあれば失敗にする */
export async function moveFile(root: string, from: string, to: string): Promise<void> {
  const src = resolveInRoot(root, from);
  const dst = resolveInRoot(root, to);
  if (exists(dst)) throw new Error(`A file already exists at ${to}`);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  await renameWithRetry(src, dst);
}

/**
 * 大文字・小文字だけを変える（Rename to match）。Windows 側のドライブでは直接の名前の変更が
 * 効かないことがあるので、一時的な名前を経由する
 */
export async function renameCase(root: string, from: string, to: string): Promise<void> {
  const src = resolveInRoot(root, from);
  const dst = resolveInRoot(root, to);
  const tmp = path.join(path.dirname(src), `${TEMP_PREFIX}rename-${randomUUID()}`);
  await renameWithRetry(src, tmp);
  try {
    await renameWithRetry(tmp, dst);
  } catch (e) {
    await renameWithRetry(tmp, src).catch(() => undefined);
    throw e;
  }
}
