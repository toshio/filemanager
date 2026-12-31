// 同期先の DB（.filemanager.sqlite）のスキーマ（要件 8.1）。
// 表を足すときは MIGRATIONS の末尾に追記し、既存の手順は書き換えない。

import type { DatabaseSync } from "node:sqlite";

const MIGRATIONS: string[] = [
  // 1: 初版
  `
  -- 同期先の ID、グループの ID、DB の世代番号、前回の同期状態の世代番号など
  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- スキャンで見つけたファイル。path_key は NFC＋小文字（大文字・小文字を区別しない突き合わせ用）
  CREATE TABLE files (
    path_key     TEXT PRIMARY KEY,
    path         TEXT NOT NULL,
    size         INTEGER NOT NULL,
    mtime_ms     INTEGER NOT NULL,
    hash         TEXT,                       -- NULL はハッシュ未計算
    online_only  INTEGER NOT NULL DEFAULT 0, -- 1 は未ダウンロード（OneDrive の使用ブロック数 0）
    seen_scan_id INTEGER NOT NULL            -- 最後に見つけたスキャンの ID
  );
  CREATE INDEX files_size ON files(size);
  CREATE INDEX files_hash ON files(hash);

  -- スキャンの記録。drop_flag は急な減少の検知（要件 6.5 の 4）
  CREATE TABLE scans (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at        INTEGER NOT NULL,
    finished_at       INTEGER,
    status            TEXT NOT NULL,         -- running / completed / cancelled / failed
    file_count        INTEGER,
    total_size        INTEGER,
    prev_file_count   INTEGER,
    prev_total_size   INTEGER,
    drop_flag         INTEGER NOT NULL DEFAULT 0,
    drop_confirmed_at INTEGER,
    error             TEXT
  );

  -- 読めなかったファイル・ディレクトリ（要件 5 の 6、6.5 の 3）
  CREATE TABLE unreadable (
    path    TEXT PRIMARY KEY,
    is_dir  INTEGER NOT NULL,
    error   TEXT NOT NULL,
    scan_id INTEGER NOT NULL
  );

  -- 前回の同期状態（この同期先が最後に同期に参加した時点のもの。要件 8.1）
  CREATE TABLE baseline (
    path_key TEXT PRIMARY KEY,
    path     TEXT NOT NULL,
    size     INTEGER NOT NULL,
    mtime_ms INTEGER NOT NULL,
    hash     TEXT
  );

  -- 除外パターン・同期対象外・保留の記憶（要件 6.6）。解除済みも removed_at を入れて残す
  CREATE TABLE rules (
    id         TEXT PRIMARY KEY,
    kind       TEXT NOT NULL,                -- pattern / exclude / snooze
    target     TEXT NOT NULL,
    payload    TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    removed_at INTEGER
  );

  -- 実行ログ（要件 7.2 の 11、8.3 の 8）
  CREATE TABLE runs (
    id          TEXT PRIMARY KEY,
    group_id    TEXT NOT NULL,
    started_at  INTEGER NOT NULL,
    finished_at INTEGER,
    status      TEXT NOT NULL,               -- running / completed / cancelled / failed
    summary     TEXT
  );
  CREATE TABLE run_items (
    run_id      TEXT NOT NULL,
    seq         INTEGER NOT NULL,
    path        TEXT NOT NULL,
    action      TEXT NOT NULL,
    location_id TEXT,
    result      TEXT NOT NULL,
    message     TEXT,
    PRIMARY KEY (run_id, seq)
  );

  -- 退避したファイル（要件 7.3）
  CREATE TABLE trash (
    id            TEXT PRIMARY KEY,
    run_id        TEXT,
    original_path TEXT NOT NULL,
    trash_path    TEXT NOT NULL,
    reason        TEXT NOT NULL,             -- deleted / overwritten
    size          INTEGER NOT NULL,
    trashed_at    INTEGER NOT NULL,
    restored_at   INTEGER,
    purged_at     INTEGER
  );
  `,
  // 2: フォルダー単位のスキャン（要件 5 の 1）。scope はルート直下のフォルダー名、NULL はルート全体
  `
  ALTER TABLE scans ADD COLUMN scope TEXT;
  `,
  // 3: ファイルの説明（要件 13）。全同期先に同じものを持ち、updated_at が最も新しいものを使う。
  //    deleted = 1 は消したことの記録（ほかの同期先に伝えるため残す）
  `
  CREATE TABLE notes (
    path_key     TEXT PRIMARY KEY,
    path         TEXT NOT NULL,
    favorite     INTEGER NOT NULL DEFAULT 0,
    description  TEXT NOT NULL DEFAULT '',
    tags         TEXT NOT NULL DEFAULT '[]',
    origin       TEXT NOT NULL DEFAULT 'manual',
    ai           TEXT,
    content_hash TEXT,
    updated_at   INTEGER NOT NULL,
    deleted      INTEGER NOT NULL DEFAULT 0
  );
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export class SchemaTooNewError extends Error {
  override name = "SchemaTooNewError";
}

/** スキーマを最新にする。DB のほうが新しい（新しい版のアプリで作られた）場合は例外 */
export function migrate(db: DatabaseSync): void {
  const current = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
  if (current > SCHEMA_VERSION) {
    throw new SchemaTooNewError(
      `Database schema version ${current} is newer than this app supports (${SCHEMA_VERSION})`,
    );
  }
  for (let v = current; v < SCHEMA_VERSION; v++) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
}
