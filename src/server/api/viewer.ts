// ファイルビューワと説明の API（要件 13、docs/ui.md S12）、アプリの設定（Settings の Viewer）

import fs from "node:fs";
import path from "node:path";
import type { AppSettings, DescribePrompt, FileNote, LlmConfig } from "../../shared/types.ts";
import { ConfigError, parseLlm } from "../config.ts";
import { buildDescribeMessages, listModels, streamChat } from "../describe/llm.ts";
import type { App } from "../app.ts";
import { UserError } from "../errors.ts";
import { NO_RESPONSE, type Router } from "../http/server.ts";
import { ThumbnailCache, ThumbnailUnavailableError, type ImageVariant } from "../thumbs/cache.ts";

function str(v: unknown, label: string): string {
  if (typeof v !== "string" || v === "") throw new UserError(`${label} is required`);
  return v;
}

function parseAiRecord(v: unknown): FileNote["ai"] {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) throw new UserError("ai must be an object");
  const o = v as Record<string, unknown>;
  const out: NonNullable<FileNote["ai"]> = {};
  const s = (x: unknown, max: number, label: string) => {
    if (typeof x !== "string" || x.length > max) throw new UserError(`ai.${label} must be a string up to ${max} characters`);
    return x;
  };
  if (o.prompt !== undefined) out.prompt = s(o.prompt, 60, "prompt");
  if (o.customPrompt !== undefined) out.customPrompt = s(o.customPrompt, 8000, "customPrompt");
  if (o.model !== undefined) out.model = s(o.model, 200, "model");
  if (o.revised !== undefined) {
    if (typeof o.revised !== "boolean") throw new UserError("ai.revised must be true or false");
    if (o.revised) out.revised = true;
  }
  if (o.at !== undefined) {
    if (typeof o.at !== "number" || !Number.isFinite(o.at)) throw new UserError("ai.at must be a number");
    out.at = o.at;
  }
  return out;
}

export function registerViewerRoutes(router: Router, app: App): void {
  /** 一覧。folder の直下。favorites=1 か q を付けると、その下のすべての階層から探す */
  router.get("/api/groups/:id/files", (ctx) =>
    app.viewer.list(ctx.params.id!, {
      folder: ctx.query.get("folder") ?? "",
      favorites: ctx.query.get("favorites") === "1",
      q: ctx.query.get("q") ?? "",
    }),
  );

  /**
   * サムネイル（thumb）と、大きな表示用の縮小画像（large。HEIC などブラウザーで表示できない画像）。
   * 作れないときは 404（画面は種類の印を出す）
   */
  const image = (variant: ImageVariant) => async (ctx: Parameters<Parameters<Router["get"]>[1]>[0]) => {
    const src = app.viewer.imageSource(ctx.params.id!, str(ctx.query.get("key"), "key"), variant);
    const etag = `"${ThumbnailCache.keyOf(src, variant)}"`;
    const { req, res } = ctx;
    const headers = { "Cache-Control": "private, no-cache", ETag: etag, "X-Content-Type-Options": "nosniff" };
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers).end();
      return NO_RESPONSE;
    }
    const stop = new AbortController();
    res.on("close", () => stop.abort());
    try {
      const { jpeg } = await app.thumbnails.get(src, variant, stop.signal);
      if (stop.signal.aborted) return NO_RESPONSE;
      res.writeHead(200, { ...headers, "Content-Type": "image/jpeg", "Content-Length": jpeg.length }).end(jpeg);
      return NO_RESPONSE;
    } catch (e) {
      if (e instanceof ThumbnailUnavailableError) throw new UserError(`No thumbnail: ${e.message}`, 404);
      throw e;
    }
  };
  router.get("/api/groups/:id/files/thumb", image("thumb"));
  router.get("/api/groups/:id/files/large", image("large"));

  router.get("/api/groups/:id/files/detail", (ctx) => app.viewer.detail(ctx.params.id!, str(ctx.query.get("key"), "key")));

  /** ★・説明・タグを保存する。★を外し、説明もタグもなければ消す */
  router.post("/api/groups/:id/notes", async (ctx) => {
    const body = await ctx.body<{
      key?: unknown;
      favorite?: unknown;
      description?: unknown;
      tags?: unknown;
      origin?: unknown;
      ai?: unknown;
    }>();
    if (typeof body.favorite !== "boolean") throw new UserError("favorite must be true or false");
    if (body.description !== undefined && typeof body.description !== "string") throw new UserError("description must be a string");
    if (body.tags !== undefined && (!Array.isArray(body.tags) || !body.tags.every((t) => typeof t === "string"))) {
      throw new UserError("tags must be an array of strings");
    }
    const origin = body.origin ?? "manual";
    if (origin !== "manual" && origin !== "ai" && origin !== "ai-edited") throw new UserError("Invalid origin");
    const ai = origin === "manual" ? undefined : parseAiRecord(body.ai);
    return app.viewer.save(ctx.params.id!, {
      key: str(body.key, "key"),
      favorite: body.favorite,
      description: (body.description as string | undefined) ?? "",
      tags: (body.tags as string[] | undefined) ?? [],
      origin,
      ...(ai ? { ai } : {}),
    });
  });

  /**
   * 説明の下書きを LLM に作ってもらう（要件 13.5）。返ってくる文字をそのまま流す（text/plain）。
   * prompt はグループのプロンプトの名前。custom はこのファイルだけの追加の指示。prompt がなければ custom だけで頼む
   */
  router.post("/api/groups/:id/files/describe", async (ctx) => {
    const body = await ctx.body<{ key?: unknown; prompt?: unknown; custom?: unknown; revise?: unknown }>();
    const revise = body.revise === undefined || body.revise === null ? undefined : body.revise;
    if (revise !== undefined && (typeof revise !== "string" || revise.trim() === "" || revise.length > 20_000)) {
      throw new UserError("The description to revise must be 1 to 20000 characters");
    }
    const llm = app.config.get().llm;
    if (!llm) throw new UserError("Set up the LLM server in Settings first", 409);
    const custom = body.custom === undefined ? "" : body.custom;
    if (typeof custom !== "string" || custom.length > 8000) throw new UserError("The custom prompt must be up to 8000 characters");
    let prompt: DescribePrompt;
    if (body.prompt === undefined || body.prompt === null || body.prompt === "") {
      if (custom.trim() === "" && revise === undefined) throw new UserError("Choose a prompt or write a custom prompt");
      prompt = { name: "", system: "あなたはファイルの整理を手伝うアシスタントです。添付のファイルについて、日本語で説明を書いてください。" };
    } else {
      const found = app.locations.groupStatus(ctx.params.id!).prompts.find((p) => p.name === body.prompt);
      if (!found) throw new UserError("The prompt is not found. Reload the page.", 404);
      prompt = found;
    }
    const source = await app.viewer.describeSource(ctx.params.id!, str(body.key, "key"));
    const stop = new AbortController();
    ctx.res.on("close", () => stop.abort());
    let image: Buffer | undefined;
    if (source.image) {
      try {
        image = (await app.thumbnails.get(source.image.src, source.image.variant, stop.signal)).jpeg;
      } catch (e) {
        if (stop.signal.aborted) return NO_RESPONSE;
        if (!(e instanceof ThumbnailUnavailableError)) throw e;
        // 画像が作れなくても、ファイルの情報だけで頼む
        console.warn(`[describe] no image for ${source.vars.path}: ${(e as Error).message}`);
      }
    }
    if (stop.signal.aborted) return NO_RESPONSE;
    const messages = buildDescribeMessages({
      prompt,
      custom,
      // 直すときは、画面の欄にある（まだ保存していないかもしれない）説明を {current} にも使う
      vars: revise !== undefined ? { ...source.vars, current: revise } : source.vars,
      ...(revise !== undefined ? { revise } : {}),
      ...(image ? { image } : {}),
      ...(source.text !== undefined ? { text: source.text } : {}),
    });
    await streamChat(llm, messages, ctx.res);
    return NO_RESPONSE;
  });

  const settings = (): AppSettings => {
    const c = app.config.get();
    const llm = c.llm;
    return {
      viewer: { ...c.viewer },
      ...(llm
        ? {
            llm: {
              baseUrl: llm.baseUrl,
              model: llm.model,
              temperature: llm.temperature,
              timeoutSec: llm.timeoutSec,
              hasApiKey: !!llm.apiKey,
            },
          }
        : {}),
    };
  };
  router.get("/api/settings", settings);

  /**
   * LLM の設定を変える。baseUrl を "" にすると LLM の設定を消す。
   * apiKey は省略で今のまま、"" で消す（画面にはキーを返さない）
   */
  router.patch("/api/settings/llm", async (ctx) => {
    const body = await ctx.body<Record<string, unknown>>();
    if (body.baseUrl === "") {
      app.config.update((c) => {
        delete c.llm;
      });
      return settings();
    }
    const prev = app.config.get().llm;
    const merged: Record<string, unknown> = {
      baseUrl: body.baseUrl ?? prev?.baseUrl,
      model: body.model ?? prev?.model ?? "",
      temperature: body.temperature ?? prev?.temperature,
      timeoutSec: body.timeoutSec ?? prev?.timeoutSec,
    };
    const key = body.apiKey === undefined ? prev?.apiKey : body.apiKey;
    if (key) merged.apiKey = key;
    let llm: LlmConfig;
    try {
      llm = parseLlm(merged);
    } catch (e) {
      if (e instanceof ConfigError) throw new UserError(e.message.replace(/^config\.llm\.?/, "LLM "));
      throw e;
    }
    app.config.update((c) => {
      c.llm = llm;
    });
    return settings();
  });

  /** LLM の接続の確認。保存済みの設定で /models を読む */
  router.post("/api/settings/llm/test", async () => {
    const llm = app.config.get().llm;
    if (!llm) throw new UserError("Set up the LLM server first", 409);
    return listModels(llm);
  });

  /** アプリの設定を変える。thumbnailDir は "" で解除。なければ作る。同期先の中は選べない */
  router.patch("/api/settings", async (ctx) => {
    const body = await ctx.body<{ viewer?: { thumbnailDir?: unknown } }>();
    const dir = body.viewer?.thumbnailDir;
    if (dir !== undefined) {
      if (typeof dir !== "string") throw new UserError("Thumbnail folder must be a string");
      const trimmed = dir.trim();
      if (trimmed !== "") {
        if (!trimmed.startsWith("/")) throw new UserError("Thumbnail folder must be an absolute path (for example /mnt/c/FileManagerCache)");
        const abs = path.resolve(trimmed);
        for (const g of app.config.get().groups) {
          for (const l of g.locations) {
            const root = path.resolve(l.path) + path.sep;
            if ((abs + path.sep).startsWith(root) || root.startsWith(abs + path.sep)) {
              throw new UserError(`Thumbnail folder cannot be inside or contain a location ("${l.name}" in "${g.name}")`);
            }
          }
        }
        try {
          fs.mkdirSync(abs, { recursive: true });
          fs.accessSync(abs, fs.constants.W_OK);
        } catch (e) {
          throw new UserError(`Cannot use the folder: ${(e as Error).message}`);
        }
      }
      app.config.update((c) => {
        if (trimmed === "") delete c.viewer;
        else c.viewer = { thumbnailDir: path.resolve(trimmed) };
      });
    }
    return settings();
  });
}
