import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { App, resolvePaths } from "../src/server/app.ts";
import { registerGroupRoutes } from "../src/server/api/groups.ts";
import { registerViewerRoutes } from "../src/server/api/viewer.ts";
import { ConfigError, parseConfig } from "../src/server/config.ts";
import { DEFAULT_PROMPTS } from "../src/server/describe/defaults.ts";
import { buildDescribeMessages, fillPlaceholders, OUTPUT_RULES, readChatStream, REVISE_RULES } from "../src/server/describe/llm.ts";
import { Router, createAppServer } from "../src/server/http/server.ts";
import { visibleDraft } from "../src/shared/llmText.ts";
import { makeTempDir, writeFile } from "./helpers/tmp.ts";

// ---- 設定 ----

test("設定: llm と groups[].prompts を読む", () => {
  const cfg = parseConfig({
    llm: { baseUrl: "http://localhost:1234/v1/", model: "qwen", apiKey: "k" },
    groups: [
      {
        id: "g",
        name: "G",
        locations: [],
        prompts: [{ name: "Photo", system: "写真", extensions: ["JPG", ".heic", ""] }, { name: "Doc", system: "書類" }],
      },
    ],
  });
  assert.deepEqual(cfg.llm, { baseUrl: "http://localhost:1234/v1", model: "qwen", apiKey: "k", temperature: 0.3, timeoutSec: 300 });
  assert.deepEqual(cfg.groups[0]!.prompts, [
    { name: "Photo", system: "写真", extensions: [".jpg", ".heic"] },
    { name: "Doc", system: "書類" },
  ]);
  const bad = (v: unknown, re: RegExp) => assert.throws(() => parseConfig(v), (e: unknown) => e instanceof ConfigError && re.test(e.message));
  bad({ llm: { baseUrl: "localhost:1234" } }, /baseUrl/);
  bad({ llm: { baseUrl: "http://x", temperature: 3 } }, /temperature/);
  const g = (prompts: unknown) => ({ groups: [{ id: "g", name: "G", locations: [], prompts }] });
  bad(g([{ name: "A", system: "x" }, { name: "a", system: "y" }]), /used twice/);
  bad(g([{ name: "", system: "x" }]), /name/);
  bad(g([{ name: "A", system: "x", extensions: ["../x"] }]), /extension/);
});

// ---- プロンプトと出力 ----

test("プロンプト: 差し込みを置き換え、追加の指示と出力の決まりを付ける。画像は data URL", () => {
  assert.equal(fillPlaceholders("{name} / {taken} / {unknown}", { name: "a.jpg" }), "a.jpg /  / {unknown}");
  const msgs = buildDescribeMessages({
    prompt: { name: "Photo", system: "{folder} の写真を説明して" },
    custom: "左は {name} の祖母",
    vars: { path: "2026/a.jpg", folder: "2026", name: "a.jpg", taken: "2026-05-01 10:00", current: "海辺" },
    image: Buffer.from([0xff, 0xd8]),
  });
  const system = msgs[0]!.content as string;
  assert.match(system, /^2026 の写真を説明して/);
  assert.match(system, /追加の指示[\s\S]*左は a\.jpg の祖母/);
  assert.ok(system.endsWith(OUTPUT_RULES));
  const user = msgs[1]!.content as { type: string; text?: string; image_url?: { url: string } }[];
  assert.match(user[0]!.text!, /撮影日時: 2026-05-01 10:00/);
  assert.match(user[0]!.text!, /今の説明[\s\S]*海辺/);
  assert.equal(user[1]!.image_url!.url, "data:image/jpeg;base64,/9g=");

  const text = buildDescribeMessages({ prompt: DEFAULT_PROMPTS[1]!, custom: "", vars: { path: "memo.txt" }, text: "本文" });
  assert.equal(typeof text[1]!.content, "string");
  assert.match(text[1]!.content as string, /ファイルの中身（先頭）\n本文$/);
});

test("プロンプト: 直すとき（Revise）は、直す説明と直し方の決まりを付け、参考の説明は付けない", () => {
  const msgs = buildDescribeMessages({
    prompt: { name: "Photo", system: "写真を説明して" },
    custom: "短く",
    vars: { path: "a.jpg", current: "海辺で遊ぶ子ども" },
    revise: "海辺で遊ぶ子ども",
  });
  const system = msgs[0]!.content as string;
  assert.ok(system.includes(REVISE_RULES));
  assert.ok(system.indexOf(REVISE_RULES) < system.indexOf("短く"));
  const user = msgs[1]!.content as string;
  assert.match(user, /# 直す説明\n海辺で遊ぶ子ども$/);
  assert.doesNotMatch(user, /今の説明（直すときの参考）/);
  // 空なら新しく書くのと同じ
  const blank = buildDescribeMessages({ prompt: { name: "P", system: "x" }, custom: "", vars: { path: "a.jpg" }, revise: " " });
  assert.ok(!(blank[0]!.content as string).includes(REVISE_RULES));
});

test("出力: 行の途中で切れた stream を読み、[DONE] で終える", async () => {
  const sse =
    'data: {"choices":[{"delta":{"content":"海"}}]}\n\ndata: {"choices":[{"delta":{"content":"辺で"}}]}\n\n: keep-alive\n\ndata: [DONE]\n\ndata: {"choices":[{"delta":{"content":"x"}}]}\n';
  const bytes = new TextEncoder().encode(sse);
  async function* chunks() {
    // マルチバイト文字の途中でも切る
    for (let i = 0; i < bytes.length; i += 7) yield bytes.subarray(i, i + 7);
  }
  let out = "";
  for await (const p of readChatStream(chunks())) out += p;
  assert.equal(out, "海辺で");
});

test("出力: <think> を除き、全体を囲むコードブロックを外す", () => {
  assert.deepEqual(visibleDraft("<think>考え中"), { text: "", thinking: true });
  assert.deepEqual(visibleDraft("<think>a</think>\n\n夕方の海辺。"), { text: "夕方の海辺。", thinking: false });
  assert.deepEqual(visibleDraft("```text\n夕方の海辺。\n```"), { text: "夕方の海辺。", thinking: false });
  assert.deepEqual(visibleDraft("A `code` B"), { text: "A `code` B", thinking: false });
});

// ---- API ----

/** OpenAI 形式の偽の LLM サーバー */
async function fakeLlm() {
  const requests: { url: string; auth?: string; body: Record<string, unknown> }[] = [];
  let mode: "ok" | "error" = "ok";
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      requests.push({ url: req.url ?? "", ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), body: raw ? JSON.parse(raw) : {} });
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [{ id: "m1" }, { id: "m2" }] }));
        return;
      }
      if (mode === "error") {
        res.writeHead(500).end("model not loaded");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const piece of ["<think>…</think>", "メモ", "の書類"]) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });
  });
  server.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  after(() => server.close());
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/v1`, requests, setMode: (m: typeof mode) => (mode = m) };
}

async function setupApi() {
  const home = makeTempDir();
  const app = new App(resolvePaths(home));
  const router = new Router();
  registerGroupRoutes(router, app);
  registerViewerRoutes(router, app);
  const staticDir = makeTempDir();
  fs.writeFileSync(path.join(staticDir, "index.html"), "");
  const server = createAppServer({ router, staticDir, port: 0, host: "127.0.0.1" });
  await new Promise((r) => server.once("listening", r));
  after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const call = async (method: string, p: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: r.status, text, json: json as Record<string, unknown> & { error?: string } };
  };

  const g = app.locations.createGroup("Docs", "docs");
  const root = path.join(home, "Local");
  fs.mkdirSync(root);
  writeFile(root, "memo.txt", "会議のメモ");
  writeFile(root, "a.jpg", "not really a jpeg");
  const loc = await app.locations.addLocation(g.id, { name: "Local", path: root });
  const done = await app.jobs.wait(app.jobs.startScan(loc.id).id);
  assert.equal(done.state, "completed");
  return { app, call, g };
}

test("API: グループのプロンプト。登録がなければ既定、重複は断る、空にすると既定に戻る", async () => {
  const { call, g } = await setupApi();
  const first = await call("GET", `/api/groups/${g.id}`);
  assert.equal(first.json.defaultPrompts, true);
  assert.deepEqual(first.json.prompts, DEFAULT_PROMPTS);

  const set = await call("PATCH", `/api/groups/${g.id}`, { prompts: [{ name: "Memo", system: "メモを要約", extensions: ["txt"] }] });
  assert.equal(set.status, 200);
  assert.equal(set.json.defaultPrompts, false);
  assert.deepEqual(set.json.prompts, [{ name: "Memo", system: "メモを要約", extensions: [".txt"] }]);

  const dup = await call("PATCH", `/api/groups/${g.id}`, { prompts: [{ name: "A", system: "x" }, { name: "A", system: "y" }] });
  assert.equal(dup.status, 400);
  assert.match(dup.json.error!, /used twice/);

  const reset = await call("PATCH", `/api/groups/${g.id}`, { prompts: [] });
  assert.equal(reset.json.defaultPrompts, true);
});

test("API: LLM の設定（キーは返さない）、接続の確認、下書きの生成", async () => {
  const llm = await fakeLlm();
  const { app, call, g } = await setupApi();

  const none = await call("POST", `/api/groups/${g.id}/files/describe`, { key: "memo.txt", prompt: "Document" });
  assert.equal(none.status, 409);

  const saved = await call("PATCH", "/api/settings/llm", { baseUrl: llm.url, model: "m1", apiKey: "secret", temperature: 0.5 });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.llm, { baseUrl: llm.url, model: "m1", temperature: 0.5, timeoutSec: 300, hasApiKey: true });
  assert.ok(!saved.text.includes("secret"));
  // キーを省けば今のまま
  await call("PATCH", "/api/settings/llm", { baseUrl: llm.url, model: "m2" });
  assert.equal(app.config.get().llm?.apiKey, "secret");
  assert.equal((await call("PATCH", "/api/settings/llm", { baseUrl: "ftp://x" })).status, 400);

  const t = await call("POST", "/api/settings/llm/test");
  assert.deepEqual(t.json, { ok: true, models: ["m1", "m2"] });

  const r = await call("POST", `/api/groups/${g.id}/files/describe`, { key: "memo.txt", prompt: "Document", custom: "短く" });
  assert.equal(r.status, 200);
  assert.equal(r.text, "<think>…</think>メモの書類");
  const sent = llm.requests.at(-1)!;
  assert.equal(sent.url, "/v1/chat/completions");
  assert.equal(sent.auth, "Bearer secret");
  assert.equal(sent.body.model, "m2");
  assert.equal(sent.body.stream, true);
  const messages = sent.body.messages as { role: string; content: string }[];
  assert.match(messages[0]!.content, /書類の整理[\s\S]*短く/);
  assert.match(messages[1]!.content, /ファイル: memo\.txt[\s\S]*会議のメモ/);

  // 画像が作れなくても（ここは Windows ではない）、ファイルの情報だけで頼む
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const img = await call("POST", `/api/groups/${g.id}/files/describe`, { key: "a.jpg", prompt: "Photo" });
    assert.equal(img.status, 200);
  } finally {
    console.warn = origWarn;
  }
  const imgMsg = (llm.requests.at(-1)!.body.messages as { content: unknown }[])[1]!.content;
  assert.match(String(imgMsg), /ファイル: a\.jpg/);

  // 直す: 保存していない欄の説明を送る。プロンプトを選ばなくてもよい
  const rv = await call("POST", `/api/groups/${g.id}/files/describe`, { key: "memo.txt", revise: "会議のメモです", custom: "丁寧に" });
  assert.equal(rv.status, 200);
  const rvMsgs = llm.requests.at(-1)!.body.messages as { content: string }[];
  assert.match(rvMsgs[0]!.content, /今の説明を直す[\s\S]*丁寧に/);
  assert.match(rvMsgs[1]!.content, /# 直す説明\n会議のメモです/);
  assert.equal((await call("POST", `/api/groups/${g.id}/files/describe`, { key: "memo.txt", revise: "  " })).status, 400);

  assert.equal((await call("POST", `/api/groups/${g.id}/files/describe`, { key: "memo.txt", prompt: "Nope" })).status, 404);
  assert.equal((await call("POST", `/api/groups/${g.id}/files/describe`, { key: "memo.txt" })).status, 400);

  llm.setMode("error");
  const orig = console.warn;
  console.warn = () => {};
  try {
    const e = await call("POST", `/api/groups/${g.id}/files/describe`, { key: "memo.txt", prompt: "Document" });
    assert.equal(e.status, 502);
    assert.match(e.text, /returned 500/);
  } finally {
    console.warn = orig;
  }

  // 保存すると、AI で作った記録が残る
  const note = await call("POST", `/api/groups/${g.id}/notes`, {
    key: "memo.txt",
    favorite: true,
    description: "メモの書類",
    tags: [],
    origin: "ai",
    ai: { prompt: "Document", customPrompt: "短く", model: "m2", at: 1, revised: true },
  });
  assert.equal(note.status, 200);
  const n = (note.json as { note: { origin: string; ai: unknown } }).note;
  assert.equal(n.origin, "ai");
  assert.deepEqual(n.ai, { prompt: "Document", customPrompt: "短く", model: "m2", at: 1, revised: true });

  // baseUrl を空にすると消える
  const off = await call("PATCH", "/api/settings/llm", { baseUrl: "" });
  assert.equal(off.json.llm, undefined);
  assert.equal(app.config.get().llm, undefined);
  await app.notes.flush();
});
