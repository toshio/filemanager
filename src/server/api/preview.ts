// 版の見比べの API（要件 6.8、docs/ui.md S4「Compare versions」）

import fs from "node:fs";
import type { App } from "../app.ts";
import { UserError } from "../errors.ts";
import { NO_RESPONSE, type Router } from "../http/server.ts";
import { isOnlineOnly } from "../preview/downloads.ts";
import { mediaKindOf } from "../preview/metadata.ts";

function str(v: unknown, label: string): string {
  if (typeof v !== "string" || v === "") throw new UserError(`${label} is required`);
  return v;
}

export function registerPreviewRoutes(router: Router, app: App): void {
  /** 同期先ごとの版の情報（メタ情報、テキスト、中身の URL）。オンラインのみのファイルは読まない */
  router.get("/api/groups/:id/preview", (ctx) =>
    app.preview.describe(ctx.params.id!, str(ctx.query.get("key"), "key")),
  );

  /**
   * 中身を返す（画像の表示、動画の再生）。動画の途中へ飛べるよう Range に応じる。
   * オンラインのみのファイルは返さない（先に download でダウンロードする）
   */
  router.get("/api/groups/:id/preview/content", (ctx) => {
    const file = app.preview.resolve(ctx.params.id!, str(ctx.query.get("key"), "key"), str(ctx.query.get("location"), "location"));
    const st = fs.lstatSync(file.abs);
    if (!st.isFile()) throw new UserError("Not a regular file", 404);
    if (isOnlineOnly(st)) throw new UserError("This file is online-only. Download it to preview first.", 409);
    const { mime, browserCanShow, kind } = mediaKindOf(file.relPath);
    if (!browserCanShow || kind === "text" || kind === "other") throw new UserError("This file cannot be shown in the browser", 415);

    const { res, req } = ctx;
    const headers: Record<string, string | number> = {
      "Content-Type": mime,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    let start = 0;
    let end = st.size - 1;
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), st.size - 1);
      } else {
        start = Math.max(0, st.size - Number(range[2])); // 末尾から n バイト
      }
      if (start > end || start >= st.size) {
        res.writeHead(416, { "Content-Range": `bytes */${st.size}` }).end();
        return NO_RESPONSE;
      }
      res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${st.size}`, "Content-Length": end - start + 1 });
    } else {
      res.writeHead(200, { ...headers, "Content-Length": st.size });
    }
    if (req.method === "HEAD") {
      res.end();
      return NO_RESPONSE;
    }
    const stream = fs.createReadStream(file.abs, { start, end });
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
    return NO_RESPONSE;
  });

  /** 見比べるためにダウンロードする（OneDrive のオンラインのみのファイル）。閉じたら release で戻す */
  router.post("/api/groups/:id/preview/download", async (ctx) => {
    const body = await ctx.body<{ key?: unknown; location?: unknown }>();
    await app.preview.download(ctx.params.id!, str(body.key, "key"), str(body.location, "location"));
  });

  /** Windows のエクスプローラーで開く。ファイルがあれば選んだ状態で、なければそのフォルダーを開く */
  router.post("/api/groups/:id/explorer", async (ctx) => {
    const body = await ctx.body<{ key?: unknown; location?: unknown }>();
    const target = app.preview.explorerTarget(ctx.params.id!, str(body.key, "key"), str(body.location, "location"));
    if (!app.openInExplorer) throw new UserError("Explorer is not available. The server must run on WSL.", 501);
    await app.openInExplorer(target);
    return { selected: target.select };
  });

  /** 一時的にダウンロードしたファイルを、オンラインのみに戻す */
  router.post("/api/preview/release", async () => app.preview.downloads.releaseAll());
}
