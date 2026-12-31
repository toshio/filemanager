// ローカルの LLM（LM Studio など、OpenAI と同じ形の API）で説明の下書きを作る（要件 13.5）。
// - 画面からは /api/groups/:id/files/describe に頼み、サーバーが LLM に問い合わせて、返ってくる文字を少しずつそのまま流す
// - 接続先やキーはブラウザーに出さない。依存を増やさないよう、openai パッケージではなく fetch で書く
// - 画像は JPEG（サムネイルのキャッシュで作ったもの）を data URL にして渡す。元のファイルは送らない・変えない

import type http from "node:http";
import type { DescribePrompt, LlmConfig } from "../../shared/types.ts";

/** どのプロンプトにも付ける、出力の形の決まり */
export const OUTPUT_RULES = `# 出力の形
- 説明の本文だけを出力してください。前置き・挨拶・「以下が説明です」などは書かないでください
- 全体をコードブロック（\`\`\`）で囲まないでください
- 見出し（#）は使わないでください`;

/** 今の説明を直すとき（Revise）に足す指示 */
export const REVISE_RULES = `# 今回の作業: 今の説明を直す
- 新しく書き起こすのではなく、「直す説明」を元に直してください
- 追加の指示があれば、それに従って直してください。なければ、ファイルの中身と照らして誤りを直し、読みやすく整えてください
- 書き手が書いた事実（人の名前、出来事など）は、ファイルの中身と明らかに食い違う場合を除いて残してください
- 直した後の説明の全体を出力してください（直した箇所の説明は書かない）`;

/** プロンプトの中で使える差し込み */
export const PLACEHOLDERS = ["path", "folder", "name", "taken", "camera", "gps", "current"] as const;
export type PromptVars = Partial<Record<(typeof PLACEHOLDERS)[number], string>>;

/** {path} などを置き換える。知らない {…} はそのまま */
export function fillPlaceholders(text: string, vars: PromptVars): string {
  return text.replace(/\{(\w+)\}/g, (m, k: string) =>
    (PLACEHOLDERS as readonly string[]).includes(k) ? (vars[k as keyof PromptVars] ?? "") : m,
  );
}

export interface DescribeInput {
  prompt: DescribePrompt;
  /** このファイルだけの追加の指示（Custom） */
  custom: string;
  vars: PromptVars;
  /** 画像（JPEG） */
  image?: Buffer;
  /** テキストファイルの先頭 */
  text?: string;
  /** 新しく書くのではなく、この説明を直す（Revise） */
  revise?: string;
}

type Content = string | ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } })[];

export function buildDescribeMessages(input: DescribeInput): { role: string; content: Content }[] {
  const { vars } = input;
  const custom = input.custom.trim()
    ? `\n\n# このファイルについての追加の指示（優先してください）\n${fillPlaceholders(input.custom.trim(), vars)}`
    : "";
  const revising = input.revise !== undefined && input.revise.trim() !== "";
  const base = fillPlaceholders(input.prompt.system.trim(), vars);
  const system = `${base}${revising ? `\n\n${REVISE_RULES}` : ""}${custom}\n\n${OUTPUT_RULES}`;

  const facts: string[] = [`- ファイル: ${vars.path ?? ""}`];
  if (vars.folder) facts.push(`- フォルダー: ${vars.folder}`);
  if (vars.taken) facts.push(`- 撮影日時: ${vars.taken}`);
  if (vars.camera) facts.push(`- カメラ: ${vars.camera}`);
  if (vars.gps) facts.push(`- 位置（緯度, 経度）: ${vars.gps}`);
  if (vars.current && !revising) facts.push(`- 今の説明（直すときの参考）:\n${vars.current.replace(/^/gm, "  ")}`);
  let body = `# ファイルの情報\n${facts.join("\n")}`;
  if (revising) body += `\n\n# 直す説明\n${input.revise!.trim()}`;
  if (input.text !== undefined) body += `\n\n# ファイルの中身（先頭）\n${input.text}`;

  const user: Content = input.image
    ? [
        { type: "text", text: body },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${input.image.toString("base64")}` } },
      ]
    : body;
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/** OpenAI 形式の stream（Server-Sent Events）から、文字の差分（delta.content）を順に取り出す */
export async function* readChatStream(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        const piece = JSON.parse(data)?.choices?.[0]?.delta?.content;
        if (typeof piece === "string" && piece !== "") yield piece;
      } catch {
        // 途中で切れた行などは無視する
      }
    }
  }
}

function authHeaders(cfg: LlmConfig): Record<string, string> {
  return cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {};
}

function reasonOf(e: unknown): string {
  return (e as Error).name === "TimeoutError" ? "timed out" : ((e as { cause?: Error }).cause?.message ?? (e as Error).message);
}

/**
 * LLM に問い合わせ、返ってくる文字をそのまま res に流す（text/plain）。
 * 画面が接続を切ったら（Stop）、LLM への要求も止める。最初の X-Model ヘッダーに、使ったモデル名（設定の値）を入れる
 */
export async function streamChat(
  cfg: LlmConfig,
  messages: ReturnType<typeof buildDescribeMessages>,
  res: http.ServerResponse,
): Promise<void> {
  const stop = new AbortController();
  const onClose = () => stop.abort();
  res.on("close", onClose);
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(cfg.timeoutSec * 1000)]);

  let upstream: Response;
  try {
    upstream = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders(cfg) },
      body: JSON.stringify({
        ...(cfg.model ? { model: cfg.model } : {}),
        messages,
        temperature: cfg.temperature,
        stream: true,
      }),
      signal,
    });
  } catch (e) {
    res.off("close", onClose);
    if (stop.signal.aborted) return;
    console.warn(`[llm] ${cfg.baseUrl}: ${reasonOf(e)}`);
    res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" }).end(`Cannot connect to the LLM server (${cfg.baseUrl}): ${reasonOf(e)}`);
    return;
  }
  if (!upstream.ok || !upstream.body) {
    res.off("close", onClose);
    const detail = (await upstream.text().catch(() => "")).slice(0, 500);
    console.warn(`[llm] ${cfg.baseUrl}: ${upstream.status} ${detail}`);
    res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" }).end(`The LLM server returned ${upstream.status}. ${detail}`);
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(cfg.model ? { "X-Model": encodeURIComponent(cfg.model) } : {}),
  });
  try {
    for await (const piece of readChatStream(upstream.body)) res.write(piece);
    res.end();
  } catch (e) {
    // 途中で止まった（時間切れなど）。最後まで返したように見せないよう、接続ごと切る
    if (!stop.signal.aborted) console.warn(`[llm] stream stopped: ${reasonOf(e)}`);
    res.destroy();
  } finally {
    res.off("close", onClose);
  }
}

/** 接続の確認（Settings の Test）。GET /models でモデルの一覧を取る */
export async function listModels(cfg: LlmConfig): Promise<{ ok: true; models: string[] } | { ok: false; message: string }> {
  try {
    const r = await fetch(`${cfg.baseUrl}/models`, { headers: authHeaders(cfg), signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return { ok: false, message: `The LLM server returned ${r.status}. ${(await r.text().catch(() => "")).slice(0, 300)}` };
    const j = (await r.json().catch(() => undefined)) as { data?: { id?: unknown }[] } | undefined;
    const models = (j?.data ?? []).flatMap((m) => (typeof m.id === "string" ? [m.id] : []));
    return { ok: true, models };
  } catch (e) {
    return { ok: false, message: `Cannot connect to the LLM server (${cfg.baseUrl}): ${reasonOf(e)}` };
  }
}
