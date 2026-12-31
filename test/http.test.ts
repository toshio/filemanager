import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { Router, createAppServer } from "../src/server/http/server.ts";
import { UserError } from "../src/server/errors.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const staticDir = makeTempDir();
fs.writeFileSync(path.join(staticDir, "index.html"), "<html></html>");
const router = new Router()
  .get("/api/hello/:name", (ctx) => ({ hello: ctx.params.name }))
  .post("/api/echo", async (ctx) => ctx.body())
  .get("/api/fail", () => {
    throw new UserError("bad input");
  })
  .get("/api/crash", () => {
    throw new Error("secret detail");
  });
const server = createAppServer({ router, staticDir, port: 0 });
await new Promise((r) => server.once("listening", r));
const port = (server.address() as { port: number }).port;
after(() => server.close());

function req(
  method: string,
  p: string,
  opts: { headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: "127.0.0.1", port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...opts.headers } },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    r.on("error", reject);
    if (opts.body) r.write(opts.body);
    r.end();
  });
}

test("ルーティングと JSON", async () => {
  const r = await req("GET", "/api/hello/world");
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.body), { hello: "world" });
  assert.equal((await req("GET", "/api/nope")).status, 404);
  assert.equal((await req("DELETE", "/api/hello/x")).status, 405);
});

test("UserError は理由を返し、それ以外は詳細を隠す", async () => {
  const fail = await req("GET", "/api/fail");
  assert.equal(fail.status, 400);
  assert.equal(JSON.parse(fail.body).error, "bad input");
  const orig = console.error;
  console.error = () => {};
  const crash = await req("GET", "/api/crash");
  console.error = orig;
  assert.equal(crash.status, 500);
  assert.ok(!crash.body.includes("secret detail"));
});

test("自分宛てでない Host は拒否する（DNS rebinding 対策）", async () => {
  const r = await req("GET", "/api/hello/x", { headers: { host: `evil.example:${port}` } });
  assert.equal(r.status, 403);
});

test("書き込み: ほかの Origin と JSON 以外を拒否する", async () => {
  const json = { "content-type": "application/json" };
  const ok = await req("POST", "/api/echo", { headers: { ...json, origin: `http://localhost:${port}` }, body: '{"a":1}' });
  assert.equal(ok.status, 200);
  const evil = await req("POST", "/api/echo", { headers: { ...json, origin: "http://evil.example" }, body: "{}" });
  assert.equal(evil.status, 403);
  const form = await req("POST", "/api/echo", {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "a=1",
  });
  assert.equal(form.status, 415);
});

test("静的ファイル: dist の外は読めない", async () => {
  assert.equal((await req("GET", "/")).status, 200);
  assert.equal((await req("GET", "/../../etc/passwd")).status, 404);
  assert.equal((await req("GET", "/%2e%2e/%2e%2e/etc/passwd")).status, 404);
});
