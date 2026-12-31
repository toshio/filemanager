// 見比べるために一時的にダウンロードした OneDrive のファイルを覚えておき、あとでオンラインのみに戻す（要件 6.8）。
// - 覚えるのは、ダウンロードする前にオンラインのみ（使用ブロック数が 0）だったファイルだけ
// - 一覧はファイル（data/preview-downloads.json）にも書き、サーバーが突然止まっても次の起動で戻せるようにする
// - 戻す前に、サイズと更新日時がダウンロードしたときのままかを確かめる。変わっていれば（利用者が編集したなど）戻さない

import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import { Writable } from "node:stream";
import type { FreeUpSpace } from "../hash/freeUpSpace.ts";

interface Item {
  abs: string;
  size: number;
  mtimeMs: number;
}

export function isOnlineOnly(st: fs.Stats): boolean {
  return st.isFile() && st.size > 0 && st.blocks === 0;
}

export class PreviewDownloads {
  readonly #file: string;
  readonly #freeUp: FreeUpSpace | undefined;
  readonly #items = new Map<string, Item>();
  #releasing: Promise<{ freed: number; failed: number }> | undefined;

  constructor(file: string, freeUp: FreeUpSpace | undefined) {
    this.#file = file;
    this.#freeUp = freeUp;
    try {
      const list = JSON.parse(fs.readFileSync(file, "utf8")) as Item[];
      for (const it of list) if (typeof it.abs === "string") this.#items.set(it.abs, it);
    } catch {
      // ない、または壊れている
    }
  }

  /** オンラインのみに戻せる環境か */
  get canFreeUp(): boolean {
    return this.#freeUp !== undefined;
  }

  has(abs: string): boolean {
    return this.#items.has(abs);
  }

  get pending(): number {
    return this.#items.size;
  }

  /**
   * ファイル全体を読んでダウンロードさせる。
   * remember が true（OneDrive で、元がオンラインのみ）なら、あとで戻す一覧に入れる
   */
  async download(abs: string, remember: boolean): Promise<void> {
    await pipeline(
      fs.createReadStream(abs, { highWaterMark: 1024 * 1024 }),
      new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      }),
    );
    if (!remember) return;
    const st = fs.statSync(abs);
    this.#items.set(abs, { abs, size: st.size, mtimeMs: st.mtimeMs });
    this.#save();
  }

  /** 覚えているファイルをすべてオンラインのみに戻す。同時に呼ばれたら、実行中のものを待つ */
  releaseAll(): Promise<{ freed: number; failed: number }> {
    this.#releasing ??= this.#release().finally(() => {
      this.#releasing = undefined;
    });
    return this.#releasing;
  }

  async #release(): Promise<{ freed: number; failed: number }> {
    let freed = 0;
    let failed = 0;
    for (const it of [...this.#items.values()]) {
      try {
        const st = fs.statSync(it.abs);
        const unchanged = st.size === it.size && Math.abs(st.mtimeMs - it.mtimeMs) < 1;
        if (unchanged && !isOnlineOnly(st) && this.#freeUp) {
          await this.#freeUp(it.abs);
          freed++;
        }
      } catch (e) {
        // 消えたファイルは戻さなくてよい。attrib の失敗は数える
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
          failed++;
          console.warn(`[preview] Could not free up space for ${it.abs}: ${(e as Error).message}`);
        }
      }
      this.#items.delete(it.abs);
    }
    this.#save();
    return { freed, failed };
  }

  #save(): void {
    try {
      if (this.#items.size === 0) fs.rmSync(this.#file, { force: true });
      else fs.writeFileSync(this.#file, JSON.stringify([...this.#items.values()], null, 2));
    } catch (e) {
      console.warn(`[preview] Could not save ${this.#file}: ${(e as Error).message}`);
    }
  }
}
