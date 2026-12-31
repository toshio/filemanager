// 揃え方の実行の API（要件 7.2、docs/ui.md S5・S6）

import type { App } from "../app.ts";
import { UserError } from "../errors.ts";
import type { Router } from "../http/server.ts";
import type { SyncSelection } from "../../shared/types.ts";

function selections(v: unknown): SyncSelection[] {
  if (!Array.isArray(v)) throw new UserError("selections must be an array");
  return v.map((s: { key?: unknown; actionId?: unknown }) => {
    if (typeof s?.key !== "string" || typeof s?.actionId !== "string") {
      throw new UserError("Each selection needs key and actionId");
    }
    return { key: s.key, actionId: s.actionId };
  });
}

export function registerSyncRoutes(router: Router, app: App): void {
  /** 実行前の確認（S5 Review）。ファイルには触らない */
  router.post("/api/groups/:id/sync/preview", async (ctx) => {
    const body = await ctx.body<{ selections?: unknown }>();
    return app.jobs.previewSync(ctx.params.id!, selections(body.selections));
  });

  /** 実行を始める（S6）。退避が多いときは confirmLargeTrash が要る（要件 6.5 の 7） */
  router.post("/api/groups/:id/sync", async (ctx) => {
    const body = await ctx.body<{ selections?: unknown; confirmLargeTrash?: unknown }>();
    return app.jobs.startSync(ctx.params.id!, selections(body.selections), {
      confirmLargeTrash: body.confirmLargeTrash === true,
    });
  });

  /** 処理 1 件の詳細（同期ならファイルごとの結果を含む） */
  router.get("/api/jobs/:id", (ctx) => {
    const job = app.jobs.get(ctx.params.id!);
    if (!job) throw new UserError("Job not found", 404);
    return job;
  });
}
