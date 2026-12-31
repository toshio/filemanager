// サムネイルと、大きな表示用の縮小画像のキャッシュ（要件 13.4）。
// - キーは中身のハッシュ（なければ、グループ・パス・サイズ・更新日時）。中身が変われば別のキーになり、作り直される
// - 置き場所は設定（viewer.thumbnailDir）。決めていなければファイルには残さず、メモリーに少しだけ持つ
// - 作るのは 1 件ずつ。同じものを同時に頼まれたら 1 回だけ作る。頼んだ画面がもう要らなくなったもの（スクロールで外れたなど）は作らない
// - 作れなかったもの（サムネイルを作る機能がない形式など）は、しばらく作り直さない
// - 置き場所の容量が上限を超えたら、古いものから消す

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { ImageResult, Imaging } from "./windows.ts";

/** 一覧のサムネイルの大きさ（長辺） */
export const THUMB_SIZE = 320;
/** 大きな表示と LLM に渡す画像の大きさ（長辺） */
export const LARGE_SIZE = 1536;
export const DEFAULT_LIMIT_BYTES = 2 * 1024 ** 3;
/** 作れなかったものを作り直さない時間 */
const FAILURE_TTL_MS = 60 * 60_000;
/** 置き場所がないときにメモリーに持つ量 */
const MEMORY_LIMIT_BYTES = 64 * 1024 ** 2;
/** この件数を書くたびに容量を確かめる */
const PRUNE_EVERY = 200;

/**
 * thumb: 一覧のサムネイル（シェル）。large: 画像を縮めたもの（WIC）。
 * page: 書類（PDF など）の 1 ページ目を大きく描いたもの（シェルのサムネイルを LARGE_SIZE で頼む。LLM に渡す）
 */
export type ImageVariant = "thumb" | "large" | "page";

export interface ImageSource {
  /** 読むファイルの絶対パス */
  abs: string;
  /** 中身のハッシュ（あればキーに使う） */
  hash?: string | undefined;
  /** ハッシュがないときのキーの材料 */
  groupId: string;
  key: string;
  size: number;
  mtimeMs: number;
}

export class ThumbnailUnavailableError extends Error {
  override name = "ThumbnailUnavailableError";
}

interface Job {
  waiters: number;
  promise: Promise<Buffer>;
  started: boolean;
}

export class ThumbnailCache {
  readonly #imaging: Imaging | undefined;
  readonly #dir: () => string | undefined;
  readonly #limitBytes: number;
  readonly #failures = new Map<string, { at: number; message: string }>();
  readonly #jobs = new Map<string, Job>();
  readonly #memory = new Map<string, Buffer>();
  #memoryBytes = 0;
  #written = 0;
  /** 作る順番待ち（一度に 1 件） */
  #chain: Promise<unknown> = Promise.resolve();

  constructor(imaging: Imaging | undefined, dir: () => string | undefined, opts: { limitBytes?: number } = {}) {
    this.#imaging = imaging;
    this.#dir = dir;
    this.#limitBytes = opts.limitBytes ?? DEFAULT_LIMIT_BYTES;
  }

  get available(): boolean {
    return this.#imaging !== undefined;
  }

  /** キャッシュのキー（ファイル名）。ETag にも使う */
  static keyOf(src: ImageSource, variant: ImageVariant): string {
    const base = src.hash
      ? `h${src.hash.slice(0, 40)}`
      : `p${createHash("sha256").update(`${src.groupId}\u0000${src.key}\u0000${src.size}\u0000${src.mtimeMs}`).digest("hex").slice(0, 40)}`;
    return `${base}-${variant === "thumb" ? THUMB_SIZE : variant === "large" ? LARGE_SIZE : `${LARGE_SIZE}s`}`;
  }

  #file(name: string): string | undefined {
    const dir = this.#dir();
    if (!dir) return undefined;
    // 1 つのフォルダーにファイルが増えすぎないよう、先頭 2 文字で分ける
    return path.join(dir, name.slice(1, 3), `${name}.jpg`);
  }

  /**
   * 画像を返す。なければ作る（順番待ち）。signal が中止されたら、まだ作り始めていなければ作らない。
   * 作れなければ ThumbnailUnavailableError
   */
  async get(src: ImageSource, variant: ImageVariant, signal?: AbortSignal): Promise<{ jpeg: Buffer; etag: string }> {
    const name = ThumbnailCache.keyOf(src, variant);
    const cached = this.#read(name);
    if (cached) return { jpeg: cached, etag: name };
    if (!this.#imaging) throw new ThumbnailUnavailableError("Thumbnails are available only on Windows (WSL)");
    const failed = this.#failures.get(name);
    if (failed && Date.now() - failed.at < FAILURE_TTL_MS) throw new ThumbnailUnavailableError(failed.message);

    let job = this.#jobs.get(name);
    if (!job) {
      const imaging = this.#imaging;
      const created: Job = { waiters: 0, started: false, promise: Promise.resolve(Buffer.alloc(0)) };
      const run = async (): Promise<Buffer> => {
        if (created.waiters <= 0) throw new ThumbnailUnavailableError("Cancelled");
        created.started = true;
        let r: ImageResult;
        try {
          r =
            variant === "thumb"
              ? await imaging.thumbnail(src.abs, THUMB_SIZE)
              : variant === "page"
                ? await imaging.thumbnail(src.abs, LARGE_SIZE)
                : await imaging.resize(src.abs, LARGE_SIZE);
        } catch (e) {
          const message = (e as Error).message;
          this.#failures.set(name, { at: Date.now(), message });
          throw new ThumbnailUnavailableError(message);
        }
        this.#write(name, r.jpeg);
        return r.jpeg;
      };
      created.promise = this.#chain.then(run, run).finally(() => this.#jobs.delete(name));
      this.#chain = created.promise.catch(() => undefined);
      this.#jobs.set(name, created);
      job = created;
    }
    const j = job;
    j.waiters++;
    const onAbort = () => {
      j.waiters--;
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const jpeg = await j.promise;
      return { jpeg, etag: name };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (!signal?.aborted) j.waiters--;
    }
  }

  #read(name: string): Buffer | undefined {
    const file = this.#file(name);
    if (!file) return this.#memory.get(name);
    try {
      return fs.readFileSync(file);
    } catch {
      return undefined;
    }
  }

  #write(name: string, jpeg: Buffer): void {
    const file = this.#file(name);
    if (!file) {
      this.#memory.set(name, jpeg);
      this.#memoryBytes += jpeg.length;
      // 古いものから捨てる（Map は入れた順）
      for (const [k, v] of this.#memory) {
        if (this.#memoryBytes <= MEMORY_LIMIT_BYTES) break;
        this.#memory.delete(k);
        this.#memoryBytes -= v.length;
      }
      return;
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, jpeg);
      fs.renameSync(tmp, file);
    } catch (e) {
      console.warn(`[thumbs] Could not save ${file}: ${(e as Error).message}`);
      return;
    }
    if (++this.#written % PRUNE_EVERY === 0) this.prune();
  }

  /** 置き場所の容量が上限を超えていたら、古いもの（更新日時の順）から消して 9 割まで減らす */
  prune(): { files: number; bytes: number; removed: number } {
    const dir = this.#dir();
    if (!dir) return { files: 0, bytes: 0, removed: 0 };
    const all: { file: string; size: number; mtimeMs: number }[] = [];
    let sub: string[];
    try {
      sub = fs.readdirSync(dir);
    } catch {
      return { files: 0, bytes: 0, removed: 0 };
    }
    for (const s of sub) {
      const d = path.join(dir, s);
      let names: string[];
      try {
        names = fs.readdirSync(d);
      } catch {
        continue;
      }
      for (const n of names) {
        if (!n.endsWith(".jpg")) continue;
        try {
          const st = fs.statSync(path.join(d, n));
          all.push({ file: path.join(d, n), size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // 消えた
        }
      }
    }
    let bytes = all.reduce((n, f) => n + f.size, 0);
    let removed = 0;
    if (bytes > this.#limitBytes) {
      all.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const f of all) {
        if (bytes <= this.#limitBytes * 0.9) break;
        fs.rmSync(f.file, { force: true });
        bytes -= f.size;
        removed++;
      }
    }
    return { files: all.length - removed, bytes, removed };
  }

  close(): void {
    this.#imaging?.close();
  }
}
