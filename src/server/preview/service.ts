// 版の見比べ（要件 6.8、docs/ui.md S4「Compare versions」）。
// 差分の行（キー）から、同期先ごとの実際のファイルを探し、メタ情報・テキスト・中身を返す。
// - ファイルのパスは差分の判定結果（スキャンの記録）から決める。画面から受け取ったパスは使わない
// - オンラインのみのファイル（OneDrive）は読まない。利用者が「Download to preview」を押したときだけダウンロードする
// - 中身は読むだけで、同期先のファイルや DB は変えない

import fs from "node:fs";
import path from "node:path";
import type { PreviewResult, PreviewVersion } from "../../shared/types.ts";
import type { DiffService } from "../diff/load.ts";
import { UserError } from "../errors.ts";
import { type ExplorerTarget, explorerTarget } from "../explorer.ts";
import { detectCloudFolder } from "../locations.ts";
import { PreviewDownloads, isOnlineOnly } from "./downloads.ts";
import { META_FIELDS, TEXT_LIMIT, mediaKindOf, readMediaInfo } from "./metadata.ts";

export interface ResolvedFile {
  abs: string;
  relPath: string;
  locationIndex: number;
  cloud: "onedrive" | "google-drive" | undefined;
}

export class PreviewService {
  readonly #diffs: DiffService;
  readonly downloads: PreviewDownloads;

  constructor(diffs: DiffService, downloads: PreviewDownloads) {
    this.#diffs = diffs;
    this.downloads = downloads;
  }

  /** 行のキーと同期先から、ファイルの絶対パスを決める。同期先のルートの外は返さない */
  resolve(groupId: string, key: string, locationId: string): ResolvedFile {
    const ctx = this.#diffs.context(groupId);
    const row = ctx.diff.rows.find((r) => r.key === key);
    if (!row) throw new UserError("This file is not in the differences. Refresh the differences.", 404);
    const i = ctx.diff.locations.findIndex((l) => l.id === locationId);
    if (i < 0) throw new UserError("Location not found", 404);
    const cell = row.cells[i]!;
    if (!cell.path || cell.size === undefined) throw new UserError("This location does not have the file", 404);
    const root = path.resolve(ctx.roots[i]!);
    const abs = path.resolve(root, cell.path);
    if (!abs.startsWith(root + path.sep)) throw new UserError("Invalid path", 400);
    return { abs, relPath: cell.path, locationIndex: i, cloud: ctx.clouds[i] ?? detectCloudFolder(root) };
  }

  /**
   * エクスプローラーで開く対象（ファイルがあれば選び、なければそのフォルダー）。
   * 同期先にファイルがなければ、ほかの同期先と同じ相対パスのフォルダーを開く
   */
  explorerTarget(groupId: string, key: string, locationId: string): ExplorerTarget {
    const ctx = this.#diffs.context(groupId);
    const row = ctx.diff.rows.find((r) => r.key === key);
    if (!row) throw new UserError("This file is not in the differences. Refresh the differences.", 404);
    const i = ctx.diff.locations.findIndex((l) => l.id === locationId);
    if (i < 0) throw new UserError("Location not found", 404);
    return explorerTarget(ctx.roots[i]!, row.cells[i]!.path ?? row.path);
  }

  async describe(groupId: string, key: string): Promise<PreviewResult> {
    const ctx = this.#diffs.context(groupId);
    const row = ctx.diff.rows.find((r) => r.key === key);
    if (!row) throw new UserError("This file is not in the differences. Refresh the differences.", 404);
    const versions: PreviewVersion[] = [];
    for (const [i, loc] of ctx.diff.locations.entries()) {
      const cell = row.cells[i]!;
      const kind = mediaKindOf(cell.path ?? row.path);
      const v: PreviewVersion = {
        locationId: loc.id,
        locationName: loc.name,
        state: "missing",
        kind: kind.kind,
        browserCanShow: kind.browserCanShow,
        meta: {},
      };
      if (cell.state === "excluded") {
        v.state = "not-connected";
        versions.push(v);
        continue;
      }
      if (!cell.path || cell.size === undefined) {
        versions.push(v);
        continue;
      }
      v.path = cell.path;
      v.size = cell.size;
      if (cell.mtimeMs !== undefined) v.mtimeMs = cell.mtimeMs;
      if (cell.hash) v.hash = cell.hash;
      if (cell.group !== undefined) v.group = cell.group;
      let file: ResolvedFile;
      let st: fs.Stats;
      try {
        file = this.resolve(groupId, key, loc.id);
        st = fs.lstatSync(file.abs);
        if (!st.isFile()) throw new Error("Not a regular file");
      } catch (e) {
        v.state = "error";
        v.message = (e as Error).message;
        versions.push(v);
        continue;
      }
      if (isOnlineOnly(st)) {
        v.state = "online-only";
        versions.push(v);
        continue;
      }
      v.state = "available";
      if (this.downloads.has(file.abs)) v.downloaded = true;
      try {
        if (kind.kind === "text") {
          if (st.size <= TEXT_LIMIT) v.text = fs.readFileSync(file.abs, "utf8");
        } else {
          v.meta = (await readMediaInfo(file.abs, file.relPath)).meta;
        }
      } catch (e) {
        v.message = `Could not read: ${(e as Error).message}`;
      }
      if (kind.browserCanShow && kind.kind !== "text") {
        v.contentUrl = `/api/groups/${encodeURIComponent(groupId)}/preview/content?location=${encodeURIComponent(loc.id)}&key=${encodeURIComponent(key)}`;
      }
      versions.push(v);
    }
    const used = new Set(versions.flatMap((v) => Object.keys(v.meta)));
    return {
      key,
      path: row.path,
      versions,
      fields: META_FIELDS.filter((f) => used.has(f)),
      canFreeUp: this.downloads.canFreeUp,
    };
  }

  /** 見比べるためにダウンロードする。OneDrive で元がオンラインのみなら、あとで戻す一覧に入れる */
  async download(groupId: string, key: string, locationId: string): Promise<void> {
    const file = this.resolve(groupId, key, locationId);
    const st = fs.statSync(file.abs);
    if (!isOnlineOnly(st)) return;
    await this.downloads.download(file.abs, file.cloud === "onedrive");
  }
}
