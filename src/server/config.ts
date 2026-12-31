// アプリ側の設定ファイル config.json（要件 8.2）の読み書き。
// 中身は PC ごとに違う（同期先のパスなど）ので Git の管理外。ひな形は config.example.json。

import fs from "node:fs";
import path from "node:path";
import { parsePasswordHash } from "./http/auth.ts";
import type { AppConfig, GroupConfig, HashingMode, LocationConfig, SourceRule, DescribePrompt, LlmConfig } from "../shared/types.ts";

export const DEFAULT_PORT = 3000;
export const DEFAULT_HOST = "0.0.0.0";

export function defaultConfig(): AppConfig {
  return { server: { host: DEFAULT_HOST, port: DEFAULT_PORT }, groups: [] };
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseHashing(v: unknown): HashingMode {
  return v === "on-demand" ? "on-demand" : "on-scan";
}

function parseLocation(v: unknown, where: string): LocationConfig {
  if (!isObject(v)) throw new ConfigError(`${where}: must be an object`);
  const { id, name, path: p } = v;
  if (typeof id !== "string" || id === "") throw new ConfigError(`${where}.id: must be a string`);
  if (typeof name !== "string") throw new ConfigError(`${where}.name: must be a string`);
  if (typeof p !== "string" || !p.startsWith("/")) throw new ConfigError(`${where}.path: must be an absolute path`);
  return { id, name, path: p, hashing: parseHashing(v.hashing), ...(v.partial === true ? { partial: true } : {}) };
}

/** 決まりのパターンはファイル名に当てるので、/ を含めない */
export function isValidRulePattern(p: unknown): p is string {
  return typeof p === "string" && p.trim() !== "" && p === p.trim() && !p.includes("/") && p.length <= 200;
}

/**
 * 説明の下書きのプロンプトを検査する（要件 13.5）。名前は 1〜60 文字、指示は 1〜8000 文字、拡張子は ".jpg" の形。
 * 正しくなければ、理由（英語）を返す
 */
export function checkPrompt(v: unknown): { prompt: DescribePrompt } | { error: string } {
  if (!isObject(v)) return { error: "must be an object" };
  const name = typeof v.name === "string" ? v.name.trim() : "";
  if (name === "" || name.length > 60) return { error: "name must be 1 to 60 characters" };
  if (typeof v.system !== "string" || v.system.trim() === "" || v.system.length > 8000) {
    return { error: "the prompt must be 1 to 8000 characters" };
  }
  let extensions: string[] = [];
  if (v.extensions !== undefined) {
    if (!Array.isArray(v.extensions)) return { error: "extensions must be an array" };
    for (const e of v.extensions) {
      if (typeof e !== "string") return { error: "extensions must be strings" };
      const x = e.trim().toLowerCase();
      if (x === "") continue;
      const ext = x.startsWith(".") ? x : `.${x}`;
      if (!/^\.[a-z0-9]{1,10}$/.test(ext)) return { error: `invalid extension: ${e}` };
      if (!extensions.includes(ext)) extensions.push(ext);
    }
  }
  return { prompt: { name, system: v.system, ...(extensions.length > 0 ? { extensions } : {}) } };
}

export function parsePrompts(v: unknown, where: string): DescribePrompt[] {
  if (!Array.isArray(v)) throw new ConfigError(`${where}: must be an array`);
  const out: DescribePrompt[] = [];
  v.forEach((p, i) => {
    const r = checkPrompt(p);
    if ("error" in r) throw new ConfigError(`${where}[${i}]: ${r.error}`);
    if (out.some((x) => x.name.toLowerCase() === r.prompt.name.toLowerCase())) {
      throw new ConfigError(`${where}[${i}]: the name "${r.prompt.name}" is used twice`);
    }
    out.push(r.prompt);
  });
  return out;
}

export function parseLlm(v: unknown): LlmConfig {
  if (!isObject(v)) throw new ConfigError("config.llm: must be an object");
  if (typeof v.baseUrl !== "string" || !/^https?:\/\/[^\s]+$/.test(v.baseUrl)) {
    throw new ConfigError('config.llm.baseUrl: must be a URL such as "http://localhost:1234/v1"');
  }
  const model = v.model ?? "";
  if (typeof model !== "string") throw new ConfigError("config.llm.model: must be a string");
  if (v.apiKey !== undefined && typeof v.apiKey !== "string") throw new ConfigError("config.llm.apiKey: must be a string");
  const temperature = v.temperature ?? 0.3;
  if (typeof temperature !== "number" || temperature < 0 || temperature > 2) {
    throw new ConfigError("config.llm.temperature: must be a number between 0 and 2");
  }
  const timeoutSec = v.timeoutSec ?? 300;
  if (typeof timeoutSec !== "number" || !Number.isInteger(timeoutSec) || timeoutSec < 5 || timeoutSec > 3600) {
    throw new ConfigError("config.llm.timeoutSec: must be an integer between 5 and 3600");
  }
  return {
    baseUrl: v.baseUrl.replace(/\/+$/, ""),
    model,
    ...(v.apiKey ? { apiKey: v.apiKey } : {}),
    temperature,
    timeoutSec,
  };
}

function parseRule(v: unknown, where: string): SourceRule {
  if (!isObject(v)) throw new ConfigError(`${where}: must be an object`);
  if (!isValidRulePattern(v.pattern)) throw new ConfigError(`${where}.pattern: must be a file name pattern without "/"`);
  if (typeof v.source !== "string" || v.source === "") throw new ConfigError(`${where}.source: must be a location ID`);
  return { pattern: v.pattern, source: v.source };
}

function parseGroup(v: unknown, where: string): GroupConfig {
  if (!isObject(v)) throw new ConfigError(`${where}: must be an object`);
  const { id, name, locations } = v;
  if (typeof id !== "string" || id === "") throw new ConfigError(`${where}.id: must be a string`);
  if (typeof name !== "string") throw new ConfigError(`${where}.name: must be a string`);
  if (!Array.isArray(locations)) throw new ConfigError(`${where}.locations: must be an array`);
  const rules = v.rules === undefined ? [] : v.rules;
  if (!Array.isArray(rules)) throw new ConfigError(`${where}.rules: must be an array`);
  const primary = v.primary;
  const prompts = v.prompts === undefined ? undefined : parsePrompts(v.prompts, `${where}.prompts`);
  if (primary !== undefined && (typeof primary !== "string" || primary === "")) {
    throw new ConfigError(`${where}.primary: must be a location ID`);
  }
  return {
    id,
    name,
    locations: locations.map((l, i) => parseLocation(l, `${where}.locations[${i}]`)),
    ...(rules.length > 0 ? { rules: rules.map((r, i) => parseRule(r, `${where}.rules[${i}]`)) } : {}),
    ...(primary !== undefined ? { primary } : {}),
    ...(prompts && prompts.length > 0 ? { prompts } : {}),
  };
}

/**
 * 同期グループの ID として使える文字列か（画面の URL に入るので、英数字と - _ だけ。64 文字まで）。
 * 自動で付ける UUID もこれに当てはまる
 */
export function isValidGroupId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id);
}

/** 読み込んだ JSON を検査して AppConfig にする。足りない項目は既定値で補う */
export function parseConfig(raw: unknown): AppConfig {
  if (!isObject(raw)) throw new ConfigError("config: must be an object");
  const cfg = defaultConfig();
  if (raw.server !== undefined) {
    if (!isObject(raw.server)) throw new ConfigError("config.server: must be an object");
    const host = raw.server.host;
    if (host !== undefined) {
      if (typeof host !== "string" || host === "") throw new ConfigError("config.server.host: must be a string");
      cfg.server.host = host;
    }
    const port = raw.server.port;
    if (port !== undefined) {
      if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new ConfigError("config.server.port: must be an integer between 1 and 65535");
      }
      cfg.server.port = port;
    }
    const auth = raw.server.auth;
    if (auth !== undefined) {
      if (!isObject(auth)) throw new ConfigError("config.server.auth: must be an object");
      const { user, passwordHash } = auth;
      if (typeof user !== "string" || user === "" || user.includes(":")) {
        throw new ConfigError('config.server.auth.user: must be a non-empty string without ":"');
      }
      if (!parsePasswordHash(passwordHash)) {
        throw new ConfigError("config.server.auth.passwordHash: must be a hash made by npm run hash-password");
      }
      cfg.server.auth = { user, passwordHash: passwordHash as string };
    }
  }
  if (raw.backups !== undefined) {
    const b = raw.backups;
    if (!isObject(b)) throw new ConfigError("config.backups: must be an object");
    const keep = b.keep ?? 5;
    const intervalMinutes = b.intervalMinutes ?? 60;
    if (typeof keep !== "number" || !Number.isInteger(keep) || keep < 0 || keep > 100) {
      throw new ConfigError("config.backups.keep: must be an integer between 0 and 100");
    }
    if (typeof intervalMinutes !== "number" || intervalMinutes < 0 || intervalMinutes > 7 * 24 * 60) {
      throw new ConfigError("config.backups.intervalMinutes: must be a number between 0 and 10080");
    }
    cfg.backups = { keep, intervalMinutes };
  }
  if (raw.viewer !== undefined) {
    if (!isObject(raw.viewer)) throw new ConfigError("config.viewer: must be an object");
    const dir = raw.viewer.thumbnailDir;
    if (dir !== undefined) {
      if (typeof dir !== "string" || !dir.startsWith("/")) throw new ConfigError("config.viewer.thumbnailDir: must be an absolute path");
      cfg.viewer = { thumbnailDir: dir };
    }
  }
  if (raw.llm !== undefined) cfg.llm = parseLlm(raw.llm);
  if (raw.groups !== undefined) {
    if (!Array.isArray(raw.groups)) throw new ConfigError("config.groups: must be an array");
    cfg.groups = raw.groups.map((g, i) => parseGroup(g, `config.groups[${i}]`));
    // ID の重複（手で書き換えたときの打ち間違いなど）は、どれを指すか決められないので読み込まない
    const seen = new Set<string>();
    for (const g of cfg.groups) {
      if (seen.has(`g:${g.id.toLowerCase()}`)) throw new ConfigError(`config.groups: the group ID "${g.id}" is used twice`);
      seen.add(`g:${g.id.toLowerCase()}`);
      for (const l of g.locations) {
        if (seen.has(`l:${l.id}`)) throw new ConfigError(`config.groups: the location ID "${l.id}" is used twice`);
        seen.add(`l:${l.id}`);
      }
    }
  }
  return cfg;
}

export function loadConfig(file: string): AppConfig {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return defaultConfig();
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`${file}: invalid JSON (${(e as Error).message})`);
  }
  return parseConfig(raw);
}

/** 書きかけのファイルが残らないよう、一時ファイルに書いてから名前を変える */
export function saveConfig(file: string, cfg: AppConfig): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}`);
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, JSON.stringify(cfg, null, 2) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/** 設定をメモリーに持ち、変更のたびにファイルへ保存する */
export class ConfigStore {
  readonly file: string;
  #config: AppConfig;

  constructor(file: string) {
    this.file = file;
    this.#config = loadConfig(file);
  }

  get(): AppConfig {
    return structuredClone(this.#config);
  }

  /** 変更を加えて保存する。fn の中で例外が出たら何も保存しない */
  update<T>(fn: (cfg: AppConfig) => T): T {
    const draft = structuredClone(this.#config);
    const result = fn(draft);
    const checked = parseConfig(draft);
    saveConfig(this.file, checked);
    this.#config = checked;
    return result;
  }

  findGroup(groupId: string): GroupConfig | undefined {
    return this.get().groups.find((g) => g.id === groupId);
  }

  findLocation(locationId: string): { group: GroupConfig; location: LocationConfig } | undefined {
    for (const group of this.get().groups) {
      const location = group.locations.find((l) => l.id === locationId);
      if (location) return { group, location };
    }
    return undefined;
  }
}
