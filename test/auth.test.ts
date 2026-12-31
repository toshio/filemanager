import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { ConfigError, parseConfig } from "../src/server/config.ts";
import { BasicAuth, hashPassword, parseBasicAuth, verifyPassword } from "../src/server/http/auth.ts";
import { Router, createAppServer } from "../src/server/http/server.ts";
import { makeTempDir } from "./helpers/tmp.ts";

// テストを速くするため、計算量を下げたハッシュを使う
const FAST = { N: 1024, r: 8, p: 1 };
const passwordHash = await hashPassword("pass:wörd", FAST);

const staticDir = makeTempDir();
fs.writeFileSync(path.join(staticDir, "index.html"), "<html></html>");
const router = new Router().get("/api/hello", () => ({ ok: true }));
const server = createAppServer({ router, staticDir, port: 0, auth: new BasicAuth({ user: "me", passwordHash }) });
await new Promise((r) => server.once("listening", r));
const port = (server.address() as { port: number }).port;
after(() => server.close());

function get(p: string, auth?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: `localhost:${port}` };
    if (auth !== undefined) headers.authorization = `Basic ${Buffer.from(auth).toString("base64")}`;
    http
      .get({ host: "127.0.0.1", port, path: p, headers }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      })
      .on("error", reject);
  });
}

test("パスワードのハッシュ: 正しいパスワードだけが通る", async () => {
  assert.equal(await verifyPassword("pass:wörd", passwordHash), true);
  assert.equal(await verifyPassword("pass:word", passwordHash), false);
  assert.equal(await verifyPassword("x", "plain-text"), false);
  assert.notEqual(await hashPassword("pass:wörd", FAST), passwordHash); // salt が毎回違う
});

test("Authorization の解釈: パスワードには : を含められる", () => {
  assert.deepEqual(parseBasicAuth(`Basic ${Buffer.from("me:a:b").toString("base64")}`), { user: "me", password: "a:b" });
  assert.equal(parseBasicAuth("Bearer xyz"), undefined);
  assert.equal(parseBasicAuth(undefined), undefined);
});

test("認証がないと、画面も API も 401 を返し、ブラウザーに入力を求める", async () => {
  for (const p of ["/", "/api/hello"]) {
    const r = await get(p);
    assert.equal(r.status, 401, p);
    assert.match(String(r.headers["www-authenticate"]), /^Basic realm="filemanager"/);
  }
});

test("正しいユーザーとパスワードなら通る。違えば 401", async () => {
  assert.equal((await get("/api/hello", "me:pass:wörd")).status, 200);
  assert.equal((await get("/", "me:pass:wörd")).status, 200);
  assert.equal((await get("/api/hello", "me:wrong")).status, 401);
  assert.equal((await get("/api/hello", "you:pass:wörd")).status, 401);
});

test("config.json の server.auth を検査する", () => {
  const cfg = parseConfig({ server: { auth: { user: "me", passwordHash } } });
  assert.deepEqual(cfg.server.auth, { user: "me", passwordHash });
  assert.equal(parseConfig({}).server.auth, undefined);
  assert.throws(() => parseConfig({ server: { auth: { user: "me", passwordHash: "secret" } } }), ConfigError);
  assert.throws(() => parseConfig({ server: { auth: { user: "a:b", passwordHash } } }), ConfigError);
  assert.throws(() => parseConfig({ server: { auth: { passwordHash } } }), ConfigError);
});
