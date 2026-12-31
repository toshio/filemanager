// ファイルビューワ（要件 13.3、docs/ui.md S12）。
// - ファイルの一覧は差分の判定結果（すべての同期先の記録を合わせたもの）から作る。ディスクは読まない
// - 表示に使う版は、マスタの同期先（Primary）を優先し、なければ優先順位の順に、中身が手元にある同期先のもの
// - ★・説明・タグは NotesStore から読む

import fs from "node:fs";
import path from "node:path";
import type { DiffRow, FileNote, ViewerDetail, ViewerFile, ViewerListing } from "../../shared/types.ts";
import type { DiffService } from "../diff/load.ts";
import { UserError } from "../errors.ts";
import type { NoteInput, NotesStore } from "../notes/store.ts";
import { pathKey } from "../paths.ts";
import { isOnlineOnly } from "../preview/downloads.ts";
import { mediaKindOf, readMediaInfo } from "../preview/metadata.ts";
import type { PlanContext } from "../sync/plan.ts";
import type { ImageSource, ImageVariant } from "../thumbs/cache.ts";
import type { PromptVars } from "../describe/llm.ts";

/** LLM に渡すテキストファイルの先頭の大きさ */
const TEXT_HEAD_BYTES = 16 * 1024;

function readHead(abs: string, bytes: number): string {
  const fd = fs.openSync(abs, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    // 途中で切れた文字は捨てる
    return new TextDecoder("utf-8", { fatal: false }).decode(buf.subarray(0, n)).replace(/\uFFFD+$/, "");
  } finally {
    fs.closeSync(fd);
  }
}

/** 一度に返す件数の上限 */
export const LISTING_LIMIT = 5000;

export class ViewerService {
  readonly #diffs: DiffService;
  readonly #notes: NotesStore;
  readonly #primaryOf: (groupId: string) => string | undefined;

  constructor(diffs: DiffService, notes: NotesStore, primaryOf: (groupId: string) => string | undefined) {
    this.#diffs = diffs;
    this.#notes = notes;
    this.#primaryOf = primaryOf;
  }

  /** 表示に使う同期先の番号。どこにもなければ undefined */
  #pick(ctx: PlanContext, row: DiffRow, groupId: string): { index: number; onlineOnly: boolean } | undefined {
    const locs = ctx.diff.locations;
    const primary = this.#primaryOf(groupId);
    const order = locs.map((_, i) => i);
    const p = locs.findIndex((l) => l.id === primary);
    if (p > 0) order.unshift(...order.splice(p, 1));
    const has = order.filter((i) => row.cells[i]?.size !== undefined && row.cells[i]?.path);
    const local = has.find((i) => !row.cells[i]!.onlineOnly);
    if (local !== undefined) return { index: local, onlineOnly: false };
    if (has.length > 0) return { index: has[0]!, onlineOnly: true };
    return undefined;
  }

  #toFile(ctx: PlanContext, row: DiffRow, groupId: string, note: FileNote | undefined): ViewerFile | undefined {
    const pick = this.#pick(ctx, row, groupId);
    if (!pick) return undefined;
    const cell = row.cells[pick.index]!;
    const loc = ctx.diff.locations[pick.index]!;
    const rel = cell.path!;
    const kind = mediaKindOf(rel);
    return {
      key: row.key,
      path: rel,
      name: rel.slice(rel.lastIndexOf("/") + 1),
      size: cell.size!,
      mtimeMs: cell.mtimeMs ?? 0,
      kind: kind.kind,
      browserCanShow: kind.browserCanShow,
      locationId: loc.id,
      locationName: loc.name,
      onlineOnly: pick.onlineOnly,
      favorite: note?.favorite ?? false,
      hasDescription: (note?.description.trim() ?? "") !== "",
      tags: note?.tags ?? [],
    };
  }

  /**
   * 一覧。folder（"" はルート）の直下のファイル。favorites か q を指定したときは、folder の下のすべての階層から探す
   */
  list(groupId: string, opts: { folder?: string; favorites?: boolean; q?: string } = {}): ViewerListing {
    const ctx = this.#diffs.context(groupId);
    const notes = this.#notes.list(groupId);
    const folder = (opts.folder ?? "").replace(/^\/+|\/+$/g, "");
    const prefix = folder === "" ? "" : `${pathKey(folder)}/`;
    const recursive = !!opts.favorites || !!opts.q?.trim();
    const q = opts.q?.trim().toLowerCase() ?? "";
    const files: ViewerFile[] = [];
    let truncated = false;
    for (const row of ctx.diff.rows) {
      if (!row.key.startsWith(prefix)) continue;
      if (!recursive && row.key.slice(prefix.length).includes("/")) continue;
      const note = notes.get(row.key);
      if (opts.favorites && !note?.favorite) continue;
      if (q) {
        const hay = `${row.path}\n${note?.description ?? ""}\n${(note?.tags ?? []).join("\n")}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const f = this.#toFile(ctx, row, groupId, note);
      if (!f) continue;
      if (files.length >= LISTING_LIMIT) {
        truncated = true;
        break;
      }
      files.push(f);
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return {
      groupId,
      groupName: ctx.diff.groupName,
      files,
      truncated,
      warnings: ctx.diff.locations.flatMap((l) => (l.state === "included" ? [] : l.warnings)),
    };
  }

  #row(ctx: PlanContext, key: string): DiffRow {
    const row = ctx.diff.rows.find((r) => r.key === key);
    if (!row) throw new UserError("This file is not found. Scan the folder and try again.", 404);
    return row;
  }

  /** 1 件の詳細（★・説明・タグ、メタ情報） */
  async detail(groupId: string, key: string): Promise<ViewerDetail> {
    const ctx = this.#diffs.context(groupId);
    const row = this.#row(ctx, key);
    const note = this.#notes.list(groupId).get(key);
    const file = this.#toFile(ctx, row, groupId, note);
    if (!file) throw new UserError("No location has this file", 404);
    const i = ctx.diff.locations.findIndex((l) => l.id === file.locationId);
    const current = row.cells.find((c) => c.hash)?.hash;
    let meta: Record<string, string> = {};
    if (!file.onlineOnly) {
      const root = path.resolve(ctx.roots[i]!);
      const abs = path.resolve(root, file.path);
      try {
        if (abs.startsWith(root + path.sep) && !isOnlineOnly(fs.lstatSync(abs))) {
          meta = (await readMediaInfo(abs, file.path)).meta;
        }
      } catch {
        // 読めなければメタ情報なし
      }
    }
    return {
      file,
      ...(note ? { note } : {}),
      contentChanged: !!(note?.contentHash && current && note.contentHash !== current),
      meta,
    };
  }

  /**
   * サムネイル・縮小画像の元にするファイル。サムネイルはオンラインのみのファイルからも作れる（ダウンロードしない）。
   * 縮小画像（large）は中身を読むので、手元にある版だけ
   */
  imageSource(groupId: string, key: string, variant: ImageVariant): ImageSource {
    const ctx = this.#diffs.context(groupId);
    const row = this.#row(ctx, key);
    const file = this.#toFile(ctx, row, groupId, undefined);
    if (!file) throw new UserError("No location has this file", 404);
    if (variant === "large" && file.kind !== "image") throw new UserError("Not an image", 415);
    const i = ctx.diff.locations.findIndex((l) => l.id === file.locationId);
    const root = path.resolve(ctx.roots[i]!);
    const abs = path.resolve(root, file.path);
    if (!abs.startsWith(root + path.sep)) throw new UserError("Invalid path", 400);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      throw new UserError("The file is not found. Scan the folder and try again.", 404);
    }
    if (!st.isFile()) throw new UserError("Not a regular file", 404);
    if (variant !== "thumb" && isOnlineOnly(st)) throw new UserError("This file is online-only", 409);
    const cell = row.cells[i]!;
    // ハッシュは、表示に使う版のもの（中身が同じ版のハッシュでもよい）。スキャンのあとに変わっていれば使わない
    const same = row.cells.find((c) => c.hash && c.group === cell.group && c.size === cell.size)?.hash;
    const hash = st.size === cell.size && Math.floor(st.mtimeMs) === cell.mtimeMs ? (cell.hash ?? same) : undefined;
    return { abs, hash, groupId, key, size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
  }

  /**
   * 説明の下書き（要件 13.5）で LLM に渡すもの。
   * 画像は、手元にあれば縮小画像（large）、オンラインのみならサムネイル。書類（PDF など）は 1 ページ目の画像（page）。
   * テキストファイルは先頭の文字。どれもできなければ、ファイルの情報だけ
   */
  async describeSource(
    groupId: string,
    key: string,
  ): Promise<{
    vars: PromptVars;
    image?: { src: ImageSource; variant: ImageVariant };
    text?: string;
  }> {
    const d = await this.detail(groupId, key);
    const f = d.file;
    const slash = f.path.lastIndexOf("/");
    const vars: PromptVars = {
      path: f.path,
      folder: slash >= 0 ? f.path.slice(0, slash) : "",
      name: f.name,
      taken: d.meta.Taken ?? "",
      camera: d.meta.Camera ?? "",
      gps: d.meta.GPS ?? "",
      current: d.note?.description ?? "",
    };
    if (f.kind === "video") return { vars };
    if (f.kind === "text") {
      if (f.onlineOnly) return { vars };
      const src = this.imageSource(groupId, key, "thumb");
      if (isOnlineOnly(fs.lstatSync(src.abs))) return { vars };
      return { vars, text: readHead(src.abs, TEXT_HEAD_BYTES) };
    }
    const variant: ImageVariant = f.onlineOnly ? "thumb" : f.kind === "image" ? "large" : "page";
    return { vars, image: { src: this.imageSource(groupId, key, variant), variant } };
  }

  /** ★・説明・タグを保存する。パスとハッシュは差分の判定結果から決める */
  async save(groupId: string, input: Omit<NoteInput, "path" | "contentHash">) {
    const ctx = this.#diffs.context(groupId);
    const row = this.#row(ctx, input.key);
    const file = this.#toFile(ctx, row, groupId, undefined);
    if (!file) throw new UserError("No location has this file", 404);
    const hash = row.cells.find((c) => c.hash)?.hash;
    return this.#notes.save(groupId, { ...input, path: file.path, contentHash: hash });
  }
}
