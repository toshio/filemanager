// サーバーの起動。npm start で実行する。
// 環境変数 FILEMANAGER_HOME でアプリのディレクトリ（config.json と data/ の場所）を変えられる（テスト用）。

import fs from "node:fs";
import path from "node:path";
import { App, CODE_ROOT, resolvePaths } from "./app.ts";
import { registerGroupRoutes } from "./api/groups.ts";
import { registerDifferenceRoutes } from "./api/differences.ts";
import { registerScanRoutes } from "./api/scans.ts";
import { registerSyncRoutes } from "./api/sync.ts";
import { registerHashRoutes } from "./api/hash.ts";
import { registerDriveRoutes } from "./api/drives.ts";
import { registerPreviewRoutes } from "./api/preview.ts";
import { registerViewerRoutes } from "./api/viewer.ts";
import { BasicAuth } from "./http/auth.ts";
import { Router, createAppServer } from "./http/server.ts";

const COMMIT_INTERVAL_MS = 30 * 60 * 1000; // 長い処理の途中の書き戻し（要件 8.3 の 3）

const home = process.env.FILEMANAGER_HOME ?? CODE_ROOT;
const paths = resolvePaths(home);
fs.mkdirSync(paths.workDir, { recursive: true });

// 同時に 2 つ起動しない（同じ同期先の DB を二重に扱わないため）
const lockFile = path.join(paths.dataDir, "server.lock");
function acquireLock(): void {
  try {
    fs.writeFileSync(lockFile, String(process.pid), { flag: "wx" });
  } catch {
    const pid = Number(fs.readFileSync(lockFile, "utf8"));
    let alive = false;
    try {
      if (pid > 0) {
        process.kill(pid, 0);
        alive = true;
      }
    } catch {
      alive = false;
    }
    if (alive) {
      console.error(`filemanager is already running (pid ${pid}).`);
      process.exit(1);
    }
    fs.writeFileSync(lockFile, String(process.pid));
  }
}
acquireLock();

const app = new App(paths);
await app.locations.recoverLeftovers();
for (const n of app.locations.notices) console.warn(`[notice] ${n}`);

const router = new Router();
registerGroupRoutes(router, app);
registerScanRoutes(router, app);
registerDifferenceRoutes(router, app);
registerSyncRoutes(router, app);
registerHashRoutes(router, app);
registerDriveRoutes(router, app);
registerPreviewRoutes(router, app);
registerViewerRoutes(router, app);

// 前回、見比べるために一時的にダウンロードしたまま止まったファイルを、オンラインのみに戻す
if (app.preview.downloads.pending > 0) {
  void app.preview.downloads.releaseAll().then(({ freed, failed }) => {
    console.log(`[preview] Set ${freed} previewed files back to online-only${failed ? ` (${failed} failed)` : ""}.`);
  });
}

const { host, port, auth } = app.config.get().server;
const server = createAppServer({
  router,
  staticDir: paths.staticDir,
  port,
  host,
  ...(auth ? { auth: new BasicAuth(auth) } : {}),
});
server.on("listening", () => {
  console.log(`filemanager: http://localhost:${port}/`);
  console.log(auth ? `Basic authentication: on (user ${auth.user})` : "Basic authentication: off");
  if (!fs.existsSync(path.join(paths.staticDir, "index.html"))) {
    console.warn("The web UI is not built yet. Run `npm run build` first.");
  }
});
server.on("error", (e) => {
  console.error(`Cannot start the server: ${e.message}`);
  process.exit(1);
});

const timer = setInterval(() => void app.locations.commitAll(), COMMIT_INTERVAL_MS);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`Received ${signal}. Saving databases...`);
  clearInterval(timer);
  server.close();
  // 実行中のスキャンを止める（そこまでの結果は書き戻される）
  await app.jobs.cancelAll();
  // 見比べるためにダウンロードしたファイルを、オンラインのみに戻す
  await app.preview.downloads.releaseAll().catch(() => undefined);
  await app.notes.flush().catch(() => undefined);
  app.thumbnails.close();
  await app.locations.closeAll();
  fs.rmSync(lockFile, { force: true });
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
