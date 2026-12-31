// 小さな HTTP サーバー（node:http のみ）。
// - 既定では 0.0.0.0 で待ち受ける。外部からの接続は Windows 側で遮る前提で、アプリでは IP アドレスの制限をしない（要件 3）
// - ブラウザーで開いたほかのサイトからの操作を防ぐため、Host と Origin を確かめ、書き込みは JSON だけを受け付ける
// - /api/ 以外は、ビルド済みの画面（dist/web）を返す
// - config.json の server.auth があれば、画面も API も BASIC 認証のあとでだけ返す

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { UserError } from "../errors.ts";
import type { BasicAuth } from "./auth.ts";

export interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  /** リクエストの本文を JSON として読む */
  body<T = unknown>(): Promise<T>;
}

/** 戻り値は JSON で返す。undefined なら 204。res を自分で書いた場合は NO_RESPONSE を返す */
export type Handler = (ctx: Ctx) => unknown;
export const NO_RESPONSE = Symbol("no-response");

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

export class Router {
  readonly #routes: Route[] = [];

  add(method: string, pattern: string, handler: Handler): this {
    const keys: string[] = [];
    const re = pattern.replace(/:([A-Za-z]+)/g, (_, k: string) => {
      keys.push(k);
      return "([^/]+)";
    });
    this.#routes.push({ method, pattern: new RegExp(`^${re}$`), keys, handler });
    return this;
  }
  get(p: string, h: Handler): this {
    return this.add("GET", p, h);
  }
  post(p: string, h: Handler): this {
    return this.add("POST", p, h);
  }
  patch(p: string, h: Handler): this {
    return this.add("PATCH", p, h);
  }
  delete(p: string, h: Handler): this {
    return this.add("DELETE", p, h);
  }

  match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | "method" | undefined {
    let pathMatched = false;
    for (const r of this.#routes) {
      const m = r.pattern.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]!)));
      return { handler: r.handler, params };
    }
    return pathMatched ? "method" : undefined;
  }
}

// 差分の画面で数万行を選んで実行することがあるので、大きめにする
const MAX_BODY = 16 * 1024 * 1024;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new UserError("Request body is too large", 413));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=utf-8",
};

function serveStatic(staticDir: string, pathname: string, res: http.ServerResponse): void {
  const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
  const abs = path.resolve(staticDir, rel);
  if (!abs.startsWith(path.resolve(staticDir) + path.sep)) {
    res.writeHead(404).end("Not found");
    return;
  }
  const file = abs;
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    // 画面のルーティングはハッシュ（#/...）で行うので、ここに来るのは存在しないファイルだけ
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found");
    return;
  }
  res.writeHead(200, {
    "Content-Type": CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream",
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
  });
  fs.createReadStream(file).pipe(res);
}

export interface ServerOptions {
  router: Router;
  staticDir: string;
  port: number;
  /** 待ち受けるアドレス。既定は 0.0.0.0 */
  host?: string;
  /** BASIC 認証。なければ認証しない */
  auth?: BasicAuth;
}

export function createAppServer(opts: ServerOptions): http.Server {
  const host = opts.host ?? "0.0.0.0";
  // Host ヘッダーの確認は IP アドレスの制限ではなく、DNS rebinding（悪意のあるサイトが自分のドメインを
  // 127.0.0.1 に向けて、このサーバーを操作する攻撃）への対策。localhost で開く前提
  const allowedHosts = (port: number) => new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);

  const server = http.createServer(async (req, res) => {
    const port = (server.address() as { port: number } | null)?.port ?? opts.port;
    // DNS rebinding への対策: 自分宛ての Host だけを受け付ける
    if (!allowedHosts(port).has(req.headers.host ?? "")) {
      res.writeHead(403, { "Content-Type": "text/plain" }).end("Forbidden");
      return;
    }
    if (opts.auth && !(await opts.auth.check(req))) {
      opts.auth.reject(res);
      return;
    }
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const method = req.method ?? "GET";

    if (!url.pathname.startsWith("/api/")) {
      if (method !== "GET" && method !== "HEAD") {
        res.writeHead(405).end();
        return;
      }
      serveStatic(opts.staticDir, url.pathname, res);
      return;
    }

    try {
      if (method !== "GET" && method !== "HEAD") {
        // ほかのサイトからの書き込みを防ぐ: Origin があれば自分自身であること、本文は JSON であること
        const origin = req.headers.origin;
        if (origin !== undefined && !allowedHosts(port).has(origin.replace(/^http:\/\//, ""))) {
          throw new UserError("Forbidden origin", 403);
        }
      }
      const matched = opts.router.match(method, url.pathname);
      if (matched === undefined) throw new UserError("Not found", 404);
      if (matched === "method") throw new UserError("Method not allowed", 405);

      let bodyCache: Promise<unknown> | undefined;
      const ctx: Ctx = {
        req,
        res,
        params: matched.params,
        query: url.searchParams,
        body: <T>() => {
          bodyCache ??= (async () => {
            const ct = req.headers["content-type"] ?? "";
            if (!ct.startsWith("application/json")) throw new UserError("Content-Type must be application/json", 415);
            const text = await readBody(req);
            try {
              return text === "" ? {} : JSON.parse(text);
            } catch {
              throw new UserError("Invalid JSON");
            }
          })();
          return bodyCache as Promise<T>;
        },
      };
      const result = await matched.handler(ctx);
      if (result === NO_RESPONSE) return;
      if (result === undefined) {
        res.writeHead(204).end();
      } else {
        sendJson(res, 200, result);
      }
    } catch (e) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (e instanceof UserError) {
        sendJson(res, e.status, { error: e.message });
      } else {
        console.error(`[error] ${method} ${url.pathname}:`, e);
        sendJson(res, 500, { error: "Internal server error. See the server log for details." });
      }
    }
  });
  server.listen(opts.port, host);
  return server;
}
