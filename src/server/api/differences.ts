// 差分の API（要件 6、docs/ui.md S3）

import type { App } from "../app.ts";
import { listGroupFolders } from "../diff/folders.ts";
import type { Router } from "../http/server.ts";

export function registerDifferenceRoutes(router: Router, app: App): void {
  /** 差分の一覧。identical=1 のときだけ「一致」の行も返す（件数は常に返す） */
  router.get("/api/groups/:id/differences", (ctx) => {
    const result = app.diffs.compute(ctx.params.id!);
    if (ctx.query.get("identical") === "1") return result;
    return { ...result, rows: result.rows.filter((r) => r.status !== "identical") };
  });

  /** フォルダーの階層: path（省くとルート）の直下のフォルダー。同期先のディスクと記録を合わせる */
  router.get("/api/groups/:id/folders", (ctx) =>
    listGroupFolders(app.diffs.context(ctx.params.id!), ctx.query.get("path") ?? ""),
  );
}
