// ドライブのマウントと解除の API（要件 4.1、docs/ui.md S10）

import type { App } from "../app.ts";
import type { Router } from "../http/server.ts";

export function registerDriveRoutes(router: Router, app: App): void {
  /** Windows 側のドライブの一覧と、WSL でのマウントの状況 */
  router.get("/api/drives", () => app.drives.list());

  /** マウントする。body: { letter: "G", mountPoint: "/mnt/g" } */
  router.post("/api/drives/mount", async (ctx) => {
    const body = await ctx.body<{ letter?: unknown; mountPoint?: unknown }>();
    await app.drives.mount(body.letter, body.mountPoint);
    return app.drives.list();
  });

  /** 解除する。body: { mountPoint: "/mnt/g" } */
  router.post("/api/drives/unmount", async (ctx) => {
    const body = await ctx.body<{ mountPoint?: unknown }>();
    await app.drives.unmount(body.mountPoint);
    return app.drives.list();
  });
}
