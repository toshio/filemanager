// ファイルの説明（★・説明・タグ。要件 13.2）。
// - 接続中のすべての同期先の DB の notes 表に、同じ内容を書く。読むときは、キーごとに updated_at が最も新しいものを使う
// - 古い内容を持つ同期先（書いたときに接続されていなかったものなど）には、読んだときに書き足す
// - 消すときは deleted = 1 の行を残し、ほかの同期先にも消したことを伝える
// - 同期先の DB への書き戻しは、編集が止まってから FLUSH_DELAY_MS 後にまとめて行う（クラウドの DB を何度もアップロードしないため）。
//   スキャンなどで使っている作業用のコピーにはそのまま書き、書き戻しはその処理に任せる

import type { DatabaseSync } from "node:sqlite";
import type { FileNote, NoteOrigin } from "../../shared/types.ts";
import { UserError } from "../errors.ts";
import { type LocationManager, checkConnection } from "../locations.ts";
import { pathKey } from "../paths.ts";

export const FLUSH_DELAY_MS = 10_000;
const MAX_DESCRIPTION = 20_000;
const MAX_TAGS = 50;
const MAX_TAG_LENGTH = 50;

/** DB の 1 行。deleted は消したことの記録 */
export interface NoteRow extends FileNote {
  deleted: boolean;
}

export interface NoteInput {
  key: string;
  path: string;
  favorite: boolean;
  description: string;
  tags: string[];
  origin?: NoteOrigin;
  ai?: FileNote["ai"];
  contentHash?: string | undefined;
}

function hasNotesTable(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notes'").get() !== undefined;
}

function readRows(db: DatabaseSync): NoteRow[] {
  if (!hasNotesTable(db)) return [];
  return db
    .prepare("SELECT path_key, path, favorite, description, tags, origin, ai, content_hash, updated_at, deleted FROM notes")
    .all()
    .map((r) => {
      let tags: string[] = [];
      try {
        const t: unknown = JSON.parse(String(r.tags));
        if (Array.isArray(t)) tags = t.filter((x): x is string => typeof x === "string");
      } catch {
        // 壊れていれば空
      }
      let ai: FileNote["ai"];
      if (r.ai !== null && r.ai !== undefined) {
        try {
          ai = JSON.parse(String(r.ai)) as FileNote["ai"];
        } catch {
          ai = undefined;
        }
      }
      const origin = String(r.origin);
      return {
        key: String(r.path_key),
        path: String(r.path),
        favorite: Number(r.favorite) === 1,
        description: String(r.description),
        tags,
        origin: origin === "ai" || origin === "ai-edited" ? origin : "manual",
        ...(ai ? { ai } : {}),
        ...(r.content_hash !== null && r.content_hash !== undefined ? { contentHash: String(r.content_hash) } : {}),
        updatedAt: Number(r.updated_at),
        deleted: Number(r.deleted) === 1,
      };
    });
}

function writeRows(db: DatabaseSync, rows: NoteRow[]): void {
  const stmt = db.prepare(`
    INSERT INTO notes (path_key, path, favorite, description, tags, origin, ai, content_hash, updated_at, deleted)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(path_key) DO UPDATE SET
      path = excluded.path, favorite = excluded.favorite, description = excluded.description, tags = excluded.tags,
      origin = excluded.origin, ai = excluded.ai, content_hash = excluded.content_hash,
      updated_at = excluded.updated_at, deleted = excluded.deleted
    WHERE excluded.updated_at > notes.updated_at`);
  db.exec("BEGIN");
  try {
    for (const r of rows) {
      stmt.run(
        r.key,
        r.path,
        r.favorite ? 1 : 0,
        r.description,
        JSON.stringify(r.tags),
        r.origin,
        r.ai ? JSON.stringify(r.ai) : null,
        r.contentHash ?? null,
        r.updatedAt,
        r.deleted ? 1 : 0,
      );
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** 同期の実行で移動・名前の変更をしたとき、説明も移す（要件 13.2） */
export function moveNote(db: DatabaseSync, from: string, to: string): void {
  if (!hasNotesTable(db)) return;
  const fromKey = pathKey(from);
  const toKey = pathKey(to);
  if (fromKey === toKey) {
    db.prepare("UPDATE notes SET path = ? WHERE path_key = ?").run(to, toKey);
    return;
  }
  const row = db.prepare("SELECT updated_at FROM notes WHERE path_key = ? AND deleted = 0").get(fromKey);
  if (!row) return;
  const now = Math.max(Date.now(), Number(row.updated_at) + 1);
  // 移動先に印を移し、移動元は「消した」記録にする（ほかの同期先の古い行が残っても、移動元に戻らないように）
  db.prepare(
    `INSERT INTO notes (path_key, path, favorite, description, tags, origin, ai, content_hash, updated_at, deleted)
     SELECT ?, ?, favorite, description, tags, origin, ai, content_hash, ?, 0 FROM notes WHERE path_key = ?
     ON CONFLICT(path_key) DO UPDATE SET
       path = excluded.path, favorite = excluded.favorite, description = excluded.description, tags = excluded.tags,
       origin = excluded.origin, ai = excluded.ai, content_hash = excluded.content_hash,
       updated_at = excluded.updated_at, deleted = 0`,
  ).run(toKey, to, now, fromKey);
  db.prepare("UPDATE notes SET deleted = 1, favorite = 0, description = '', tags = '[]', updated_at = ? WHERE path_key = ?").run(
    now,
    fromKey,
  );
}

/** 入力を検査して整える */
export function normalizeNoteInput(input: NoteInput): NoteInput {
  if (input.description.length > MAX_DESCRIPTION) throw new UserError(`Description is too long (up to ${MAX_DESCRIPTION} characters)`);
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of input.tags) {
    const t = raw.normalize("NFC").trim();
    if (t === "") continue;
    if (t.length > MAX_TAG_LENGTH) throw new UserError(`A tag is too long (up to ${MAX_TAG_LENGTH} characters)`);
    if (seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    tags.push(t);
  }
  if (tags.length > MAX_TAGS) throw new UserError(`Too many tags (up to ${MAX_TAGS})`);
  const description = input.description.normalize("NFC").replace(/\r\n/g, "\n");
  // 説明かタグがあれば、★も付ける（要件 13.1）
  const favorite = input.favorite || description.trim() !== "" || tags.length > 0;
  return { ...input, description, tags, favorite };
}

export class NotesStore {
  readonly #locations: LocationManager;
  /** 説明を書くために開いた作業用のコピー（同期先 ID）。書き戻したら閉じる */
  readonly #opened = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
  readonly #flushDelayMs: number;

  constructor(locations: LocationManager, opts: { flushDelayMs?: number } = {}) {
    this.#locations = locations;
    this.#flushDelayMs = opts.flushDelayMs ?? FLUSH_DELAY_MS;
  }

  #group(groupId: string) {
    const g = this.#locations.config.findGroup(groupId);
    if (!g) throw new UserError("Sync group not found", 404);
    return g;
  }

  /**
   * グループの説明を、接続中の同期先から読んで合わせる（キー → 最も新しい行。消した記録も含む）。
   * 古い内容を持つ同期先には、裏で書き足す
   */
  readAll(groupId: string): Map<string, NoteRow> {
    const g = this.#group(groupId);
    const perLocation = new Map<string, Map<string, NoteRow>>();
    const merged = new Map<string, NoteRow>();
    for (const l of g.locations) {
      if (checkConnection(l).state !== "connected") continue;
      let rows: NoteRow[];
      try {
        rows = this.#locations.withReadDb(l.id, readRows);
      } catch {
        continue;
      }
      perLocation.set(l.id, new Map(rows.map((r) => [r.key, r])));
      for (const r of rows) {
        const cur = merged.get(r.key);
        if (!cur || r.updatedAt > cur.updatedAt) merged.set(r.key, r);
      }
    }
    // 書き足し
    for (const [id, mine] of perLocation) {
      const stale = [...merged.values()].filter((r) => (mine.get(r.key)?.updatedAt ?? -1) < r.updatedAt);
      if (stale.length > 0) {
        this.#write(id, stale).catch((e: unknown) => console.warn(`[notes] Could not update ${id}: ${(e as Error).message}`));
      }
    }
    return merged;
  }

  /** 見えている説明だけ（消した記録を除く） */
  list(groupId: string): Map<string, FileNote> {
    const out = new Map<string, FileNote>();
    for (const [k, r] of this.readAll(groupId)) {
      if (r.deleted) continue;
      const { deleted: _d, ...note } = r;
      out.set(k, note);
    }
    return out;
  }

  /**
   * 説明を保存する。★を外し、説明もタグもなければ消す。
   * 接続中のすべての同期先に書き、書いた同期先と、接続されていない同期先の名前を返す
   */
  async save(groupId: string, raw: NoteInput): Promise<{ note?: FileNote; savedTo: string[]; pending: string[] }> {
    const g = this.#group(groupId);
    const input = normalizeNoteInput(raw);
    const key = pathKey(input.path);
    if (key !== input.key) throw new UserError("The key does not match the path", 400);
    const prev = this.readAll(groupId).get(key);
    const updatedAt = Math.max(Date.now(), (prev?.updatedAt ?? 0) + 1);
    const remove = !input.favorite;
    const row: NoteRow = {
      key,
      path: input.path,
      favorite: input.favorite,
      description: remove ? "" : input.description,
      tags: remove ? [] : input.tags,
      origin: input.origin ?? "manual",
      ...(input.ai && !remove ? { ai: input.ai } : {}),
      ...(input.contentHash && !remove ? { contentHash: input.contentHash } : {}),
      updatedAt,
      deleted: remove,
    };
    const savedTo: string[] = [];
    const pending: string[] = [];
    const errors: string[] = [];
    for (const l of g.locations) {
      if (checkConnection(l).state !== "connected") {
        pending.push(l.name);
        continue;
      }
      try {
        await this.#write(l.id, [row]);
        savedTo.push(l.name);
      } catch (e) {
        // 理由はログにも残す（スタックがあれば原因の場所が分かる）
        console.warn(`[notes] Could not save the note of ${input.path} to ${l.name} (${l.id}):`, e);
        errors.push(`${l.name}: ${(e as Error).message}`);
        pending.push(l.name);
      }
    }
    if (savedTo.length === 0) {
      throw new UserError(`Could not save to any location${errors.length ? ` (${errors.join("; ")})` : ""}`, 409);
    }
    const { deleted: _d, ...note } = row;
    return { ...(remove ? {} : { note }), savedTo, pending };
  }

  /** 同期先の作業用のコピーに書く。開いていなければ開き、少しあとで書き戻す */
  async #write(locationId: string, rows: NoteRow[]): Promise<void> {
    let wc = this.#locations.openSession(locationId);
    if (!wc) {
      wc = await this.#locations.session(locationId);
      this.#opened.add(locationId);
    }
    writeRows(wc.db, rows);
    wc.markDirty();
    this.#schedule();
  }

  #schedule(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.flush();
    }, this.#flushDelayMs);
    this.#timer.unref?.();
  }

  /** 説明のために開いた作業用のコピーを書き戻して閉じる。ほかの処理が使っている同期先は、その処理に任せる */
  async flush(): Promise<void> {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    for (const id of [...this.#opened]) {
      if (this.#locations.busyKind(id)) continue; // スキャンなどが終わるときに書き戻される
      this.#opened.delete(id);
      try {
        await this.#locations.closeSession(id, { throwOnError: true });
      } catch (e) {
        console.warn(`[notes] Could not save the database of ${id}: ${(e as Error).message}`);
      }
    }
    if (this.#opened.size > 0) this.#schedule();
  }
}
