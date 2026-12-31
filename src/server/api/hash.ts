// ハッシュの計算の API（Needs hash の解消。docs/ui.md S3「Compute hashes」）

import type { App } from "../app.ts";
import { UserError } from "../errors.ts";
import type { Router } from "../http/server.ts";

/** 行のキーの一覧。省けば Needs hash の行すべて */
function keys(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || !v.every((k) => typeof k === "string")) throw new UserError("keys must be an array of strings");
  return v as string[];
}

export function registerHashRoutes(router: Router, app: App): void {
  /** 始める前の確認（件数、容量、ダウンロードの見込み）。ファイルには触らない */
  router.post("/api/groups/:id/hash/preview", async (ctx) => {
    const body = await ctx.body<{ keys?: unknown }>();
    return app.jobs.previewHash(ctx.params.id!, keys(body.keys));
  });

  /** 始める。freeUpSpace が true なら、元がオンラインのみだった OneDrive のファイルを計算のあとで戻す */
  router.post("/api/groups/:id/hash", async (ctx) => {
    const body = await ctx.body<{ keys?: unknown; freeUpSpace?: unknown }>();
    return app.jobs.startHash(ctx.params.id!, keys(body.keys), { freeUpSpace: body.freeUpSpace === true });
  });
}
