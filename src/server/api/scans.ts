// スキャンと裏で動かす処理の API（docs/ui.md 第 4 節、S1、S2）

import type { App } from "../app.ts";
import { UserError } from "../errors.ts";
import type { Router } from "../http/server.ts";
import fs from "node:fs";
import { readFolders, readUnreadable } from "../scan/stats.ts";

const UNREADABLE_LIMIT = 1000;

export function registerScanRoutes(router: Router, app: App): void {
  router.get("/api/jobs", () => app.jobs.list());

  router.post("/api/jobs/:id/cancel", (ctx) => {
    app.jobs.cancel(ctx.params.id!);
  });

  /** 本文に folder（"2026" や "2026/05"）があれば、そのフォルダーだけをスキャンする */
  router.post("/api/locations/:id/scan", async (ctx) => {
    const body = await ctx.body<{ folder?: unknown }>();
    if (body.folder !== undefined && typeof body.folder !== "string") throw new UserError("folder must be a string");
    return app.jobs.startScan(ctx.params.id!, body.folder);
  });

  /** ルート直下のフォルダーの一覧と、フォルダーごとの件数・最後のスキャン（要件 5 の 1） */
  router.get("/api/locations/:id/folders", (ctx) => {
    const id = ctx.params.id!;
    const found = app.config.findLocation(id);
    if (!found) throw new UserError("Location not found", 404);
    return app.locations.withReadDb(id, (db) => {
      let names: string[];
      try {
        names = fs
          .readdirSync(found.location.path, { withFileTypes: true })
          .filter((e) => e.isDirectory() && !e.isSymbolicLink())
          .map((e) => e.name);
      } catch (e) {
        throw new UserError(`Cannot read the location: ${(e as Error).message}`, 409);
      }
      return readFolders(db, names);
    });
  });

  /** 本文に folder（"2026" や "2026/05"）があれば、各同期先のそのフォルダーだけをスキャンする */
  router.post("/api/groups/:id/scan", async (ctx) => {
    const body = await ctx.body<{ folder?: unknown }>();
    if (body.folder !== undefined && typeof body.folder !== "string") throw new UserError("folder must be a string");
    return app.jobs.scanGroup(ctx.params.id!, body.folder);
  });

  /** 読めなかったファイル・ディレクトリの一覧（多いときは先頭から UNREADABLE_LIMIT 件） */
  router.get("/api/locations/:id/unreadable", (ctx) =>
    app.locations.withReadDb(ctx.params.id!, (db) => readUnreadable(db, UNREADABLE_LIMIT)),
  );

  /**
   * 急な減少の警告を確認済みにする（「Confirm, this is expected」。要件 6.5 の 4）。
   * 本文の scanId で、どのスキャンの警告かを指定する
   */
  router.post("/api/locations/:id/confirm-drop", async (ctx) => {
    const id = ctx.params.id!;
    const body = await ctx.body<{ scanId?: unknown }>();
    if (typeof body.scanId !== "number") throw new UserError("scanId is required");
    const scanId = body.scanId;
    const locs = app.locations;
    locs.acquire(id, "saving");
    try {
      const wc = await locs.session(id);
      const r = wc.db
        .prepare(
          `UPDATE scans SET drop_confirmed_at = ?
           WHERE id = ? AND status = 'completed' AND drop_flag = 1 AND drop_confirmed_at IS NULL`,
        )
        .run(Date.now(), scanId);
      if (Number(r.changes) === 0) {
        await locs.closeSession(id, { commit: false });
        throw new UserError("There is no warning to confirm");
      }
      wc.markDirty();
      await locs.closeSession(id, { throwOnError: true });
      locs.refreshStats(id);
    } finally {
      locs.release(id);
    }
  });

  /** 起動時に見つかった「中断された処理」の知らせを閉じる */
  router.post("/api/status/interrupted/:locationId/dismiss", (ctx) => {
    app.locations.dismissInterrupted(ctx.params.locationId!);
  });
}
