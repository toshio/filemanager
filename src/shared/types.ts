// サーバーと画面で共有する型。
// 画面の英語表記は src/web/terms.ts にまとめ、ここでは状態の種類などの値だけを決める。

/** ハッシュを計算するタイミング（要件 5 の 4） */
export type HashingMode = "on-scan" | "on-demand";

/** config.json に保存する同期先の登録内容 */
export interface LocationConfig {
  id: string;
  name: string;
  /** WSL から見た絶対パス（例: /mnt/c/Users/me/Pictures） */
  path: string;
  hashing: HashingMode;
  /**
   * 一部だけを持つ（送るだけ）。true なら、この同期先にないファイルは「持っていない」とみなし、
   * 配ることも、削除の根拠にすることもしない。この同期先の新しいファイルや変更は、ほかの同期先へ配る（要件 4 の 7）
   */
  partial?: boolean;
}

/** ファイル名のパターンごとに、元にする同期先を決める（要件 6.7） */
export interface SourceRule {
  /** ファイル名（パスの最後の部分）に当てるパターン。* と ? が使える。大文字・小文字は区別しない */
  pattern: string;
  /** 元にする同期先の ID */
  source: string;
}

/** config.json に保存する同期グループ。locations の並び順が優先順位 */
export interface GroupConfig {
  id: string;
  name: string;
  locations: LocationConfig[];
  /** 元にする同期先の決まり。なければ空 */
  rules?: SourceRule[];
  /** マスタにする同期先の ID。内容の不一致で、どれが新しいか決め手がないときに、この同期先の版を既定にする（要件 6.3） */
  primary?: string;
  /** 説明の下書きを作るときのプロンプト（要件 13.5）。なければ既定のもの */
  prompts?: DescribePrompt[];
}

/** 説明の下書きを LLM に頼むときの指示（要件 13.5） */
export interface DescribePrompt {
  /** 画面で選ぶときの名前（グループの中で重ならない） */
  name: string;
  /** LLM への指示（system プロンプト）。{path} {folder} {name} {taken} {camera} {gps} {current} を差し込める */
  system: string;
  /** 既定にする拡張子（".jpg" など）。空ならどれにも既定にしない */
  extensions?: string[];
}

/** LLM の接続先（要件 13.5）。キーは画面に返さない */
export interface LlmConfig {
  /** API の URL（"http://localhost:1234/v1" など。末尾の / はなし） */
  baseUrl: string;
  /** モデル名。"" なら送らない（LM Studio なら読み込み中のモデル） */
  model: string;
  apiKey?: string;
  temperature: number;
  /** 1 件を待つ上限（秒） */
  timeoutSec: number;
}

export interface AppConfig {
  server: {
    /** 待ち受けるアドレス。既定は 0.0.0.0（Windows 側のブラウザーから WSL へつなぐため） */
    host: string;
    port: number;
    /** BASIC 認証（ユーザーとパスワードは 1 組）。なければ認証しない。passwordHash は npm run hash-password で作る */
    auth?: { user: string; passwordHash: string };
  };
  groups: GroupConfig[];
  /** ファイルビューワ（要件 13）。thumbnailDir はサムネイルのキャッシュを置く場所（なければ作らない） */
  viewer?: { thumbnailDir?: string };
  /** ローカルの LLM（要件 13.5）。なければ「Generate with AI」を出さない */
  llm?: LlmConfig;
  /** 同期先の DB の予備（data/backups）。keep は同期先ごとに残す数（0 で取らない）、intervalMinutes は予備を取る間隔 */
  backups?: { keep: number; intervalMinutes: number };
}

/**
 * 同期先の接続状態（要件 6.5 の 1）
 * - connected: ディレクトリが読め、DB があり、ID が一致する
 * - missing: ディレクトリがない、または読めない
 * - no-db: ディレクトリはあるが DB がない（未マウントの /mnt/e など）
 * - id-mismatch: DB はあるが、別の同期先のもの
 * - db-error: DB が開けない、または点検で壊れていると判定された
 */
export type ConnectionState = "connected" | "missing" | "no-db" | "id-mismatch" | "db-error";

export interface LocationStatus {
  id: string;
  name: string;
  path: string;
  hashing: HashingMode;
  priority: number;
  connection: ConnectionState;
  /** 接続できない理由など、画面に出す補足（英語） */
  message?: string;
  /** 最後に集計した状態。一度もスキャンしていない、または一度も接続していなければ undefined */
  stats?: LocationStats;
  /** 実行中の処理（"scan" など）。何もしていなければ undefined */
  busy?: string;
  /** 一部だけを持つ（送るだけ） */
  partial?: boolean;
}

export interface GroupStatus {
  id: string;
  name: string;
  locations: LocationStatus[];
  rules: SourceRule[];
  /** マスタにする同期先の ID。なければ undefined */
  primary?: string;
  /** 説明の下書きのプロンプト（登録がなければ既定のもの） */
  prompts: DescribePrompt[];
  /** 既定のプロンプトを使っている（グループに登録がない） */
  defaultPrompts: boolean;
}

/**
 * 同期先を追加する前の確認結果（docs/ui.md S11「Check」）
 * - new: DB がないので、新しい同期先として作る
 * - path-update: このグループの既存の同期先なので、パスの更新として扱う
 * - adopt: 以前の（今は登録されていない）グループの同期先。このグループに引き取る
 * - blocked: 追加できない（reason に理由）
 */
export type LocationCheckResult =
  | { kind: "new"; suggestedHashing: HashingMode; notes: string[] }
  | { kind: "path-update"; locationId: string; suggestedHashing: HashingMode; notes: string[] }
  | { kind: "adopt"; locationId: string; suggestedHashing: HashingMode; notes: string[] }
  | { kind: "blocked"; reason: string };

/** API のエラー応答 */
export interface ApiError {
  error: string;
}

// ---- スキャン（要件 5） ----

/**
 * スキャンの記録の状態
 * - running: 実行中（または、突然止まって終わりの記録がないもの）
 * - interrupted: 突然止まったあと、次のスキャンで見つかった running
 */
export type ScanStatus = "running" | "completed" | "cancelled" | "failed" | "interrupted";

/** 同期先の DB の scans 表の 1 行 */
export interface ScanRecord {
  id: number;
  /** フォルダー単位のスキャンなら、ルート直下のフォルダー名。ルート全体なら undefined */
  scope?: string;
  startedAt: number;
  finishedAt?: number;
  status: ScanStatus;
  fileCount?: number;
  totalSize?: number;
  prevFileCount?: number;
  prevTotalSize?: number;
  /** スキャンの前より（範囲の中の）ファイル数か容量が 1 割以上減った（要件 6.5 の 4） */
  dropFlag: boolean;
  dropConfirmedAt?: number;
  error?: string;
}

/** 同期先の DB から集計した状態（docs/ui.md S2「選んだ同期先の状態」） */
export interface LocationStats {
  fileCount: number;
  totalSize: number;
  hashedCount: number;
  hashedSize: number;
  onlineOnlyCount: number;
  onlineOnlySize: number;
  unreadableCount: number;
  /** 最後のスキャン（フォルダー単位のもの、終わっていないもの、中断したものを含む） */
  lastScan?: ScanRecord;
  /** 最後に終わりまで済んだ、ルート全体のスキャン */
  lastCompletedScan?: ScanRecord;
  /** 確認待ちの急な減少の警告（要件 6.5 の 4）。古い順 */
  dropWarnings: ScanRecord[];
  /** この集計を取った日時 */
  updatedAt: number;
}

/** ルート直下のフォルダー（フォルダー単位のスキャン。要件 5 の 1） */
export interface FolderInfo {
  name: string;
  fileCount: number;
  totalSize: number;
  /** このフォルダーを最後にスキャンし終えた日時（ルート全体のスキャンを含む）。一度もなければ undefined */
  lastScannedAt?: number;
}

/** 差分の画面のフォルダーの階層の 1 項目（docs/ui.md S3） */
export interface GroupFolder {
  name: string;
  /** グループの中の相対パス（"2026/05"） */
  path: string;
  /** 同期先の記録にある。false ならディスクにだけある（まだスキャンしていない） */
  scanned: boolean;
}

export interface FolderList {
  folders: FolderInfo[];
  /** ルート直下にじかに置いたファイル（ルート全体のスキャンでだけ更新される） */
  rootFileCount: number;
  rootTotalSize: number;
}

/** 読めなかったファイル・ディレクトリ（要件 5 の 8） */
export interface UnreadableEntry {
  path: string;
  isDir: boolean;
  error: string;
}

// ---- 裏で動かす処理（docs/ui.md 第 4 節「Activity」） ----

export type JobState = "running" | "completed" | "cancelled" | "failed";

export interface ScanProgress {
  /** listing: ファイルの一覧を取っている / hashing: ハッシュを計算している / saving: 書き戻している */
  phase: "starting" | "listing" | "hashing" | "saving";
  filesFound: number;
  bytesFound: number;
  /** 前回のスキャンのファイル数（一覧を取っている間の進み具合の目安。初回は undefined） */
  expectedFiles?: number;
  filesToHash: number;
  bytesToHash: number;
  filesHashed: number;
  bytesHashed: number;
  unreadable: number;
  currentPath?: string;
}

interface JobBase {
  id: string;
  groupId: string;
  groupName: string;
  state: JobState;
  startedAt: number;
  finishedAt?: number;
  /** 失敗の理由や、終わったときの補足（英語） */
  message?: string;
}

export interface ScanJobInfo extends JobBase {
  kind: "scan";
  /** フォルダー単位のスキャンなら、そのフォルダー（"2026" や "2026/05"） */
  folder?: string;
  locationId: string;
  locationName: string;
  progress: ScanProgress;
}

/** 同期の実行（要件 7.2、docs/ui.md S6） */
export interface SyncJobInfo extends JobBase {
  kind: "sync";
  /** 実行に関係する同期先（実行中はこれらの同期先でほかの処理をしない） */
  locationIds: string[];
  progress: SyncProgress;
  /** ファイルごとの結果。一覧（GET /api/jobs）では省き、GET /api/jobs/:id でだけ返す */
  results?: SyncItemResult[];
}

/** ハッシュの計算の進み具合（Needs hash の解消。要件 5 の 4） */
export interface HashProgress {
  phase: "starting" | "hashing" | "saving";
  filesTotal: number;
  bytesTotal: number;
  filesDone: number;
  bytesDone: number;
  /** 計算できたファイル */
  hashed: number;
  /** 読めなかったファイル（オフラインなど） */
  failed: number;
  /** スキャンのあとで変わっていたので計算しなかったファイル */
  changed: number;
  /** オンラインのみに戻したファイル（OneDrive） */
  freed: number;
  /** オンラインのみに戻せなかったファイル */
  freeFailed: number;
  currentPath?: string;
}

/** ハッシュの計算（docs/ui.md S3「Compute hashes」） */
export interface HashJobInfo extends JobBase {
  kind: "hash";
  locationIds: string[];
  /** 計算のあとで、元がオンラインのみだったファイルをオンラインのみに戻すか（OneDrive） */
  freeUpSpace: boolean;
  progress: HashProgress;
  /** 読めなかったファイルなど（先頭の一部だけ） */
  problems: { location: string; path: string; message: string }[];
}

export type JobInfo = ScanJobInfo | SyncJobInfo | HashJobInfo;

/** ハッシュの計算を始める前の確認 */
export interface HashPreview {
  files: number;
  bytes: number;
  locations: {
    id: string;
    name: string;
    files: number;
    bytes: number;
    /** 未ダウンロードと分かっているファイル（OneDrive） */
    downloadFiles: number;
    downloadBytes: number;
    /** ダウンロードされているか見分けられない（Google ドライブ） */
    downloadUnknown: boolean;
  }[];
  /** オンラインのみに戻す操作が使えるか（WSL から Windows の attrib.exe を呼べるか） */
  freeUpSpaceAvailable: boolean;
  /** 始められない理由（英語） */
  blockers: string[];
}

// ---- 差分（要件 6、docs/ui.md S3・S4） ----

/** 差分の状態（要件 6.1）。identical は一致（既定では表示しない） */
export type DiffStatus = "identical" | "new" | "deleted" | "moved" | "conflict" | "case-mismatch" | "needs-hash";

/**
 * 同期先のセルの状態（docs/ui.md S3「同期先のセルの記号」）
 * - present: ある（ほかと同じ中身） / likely: ある（推定一致） / different: ある（中身が違う）
 * - online-only: ある（未ダウンロード） / missing: ない / moved: 移動した（移動・名前変更の行）
 * - unknown: 読めない・状態が不明 / excluded: この同期先は判定から外している（未接続・未スキャン）
 * - not-kept: 一部だけを持つ同期先で、持っていない（配らない）
 */
export type DiffCellState =
  | "present"
  | "likely"
  | "different"
  | "online-only"
  | "missing"
  | "moved"
  | "unknown"
  | "excluded"
  | "not-kept";

export interface DiffCell {
  state: DiffCellState;
  /** この同期先での実際のパス（大文字・小文字がほかと違うことがある。移動の行では移動後のパス） */
  path?: string;
  size?: number;
  mtimeMs?: number;
  hash?: string;
  /** ハッシュ未計算 */
  unhashed?: boolean;
  /** 中身が違う版のうち、最も新しい（★ Newest） */
  newest?: boolean;
  /** 未ダウンロード（OneDrive） */
  onlineOnly?: boolean;
  /** 行の中の中身の区別（同じ番号の版は同じ中身）。ある同期先だけに付く */
  group?: number;
}

export interface DiffRow {
  /** 突き合わせ用のキー（移動の行では移動後のキー） */
  key: string;
  /** 表示するパス（優先順位が最も高い同期先の名前。移動の行では移動後） */
  path: string;
  /** 移動の行の移動前のパス */
  fromPath?: string;
  status: DiffStatus;
  /** DiffResult.locations と同じ並び */
  cells: DiffCell[];
  /** 既定の揃え方（英語の表示用。例: "Copy from Local"） */
  action: string;
  /** 選べる揃え方（docs/ui.md S3「揃え方の選び方」）。一致の行では空 */
  options: ActionOption[];
  /** 既定の揃え方の ID（options のどれか） */
  defaultAction: string;
  /** 既定の揃え方の理由（要件 7.1 の 3） */
  reason: string;
  /** 要確認（要件 6.3 の 2 など） */
  needsReview?: boolean;
  /** 中身は同じだが更新日時が 2 秒以上ずれている（要件 6.2） */
  mtimeDrift?: boolean;
  /** ハッシュで確かめていない一致を含む（推定一致） */
  likely?: boolean;
  /** 元にする同期先の決まりで揃え方を決めた（決まりのパターン） */
  rule?: string;
}

/**
 * 判定での同期先の扱い
 * - included: 判定に使う
 * - scanning: スキャン中。判定には使うが、ないことを削除の根拠にしない
 * - not-connected / not-scanned: 判定から外す
 */
export type DiffLocationState = "included" | "scanning" | "not-connected" | "not-scanned";

export interface DiffLocation {
  id: string;
  name: string;
  priority: number;
  state: DiffLocationState;
  /** 画面に出す注意（英語） */
  warnings: string[];
  /** 除外パターンに当たって判定から外したファイルの数 */
  excludedFiles: number;
  /** 一部だけを持つ（送るだけ） */
  partial?: boolean;
}

export interface DiffResult {
  groupId: string;
  groupName: string;
  locations: DiffLocation[];
  /** 前回の同期状態があるか（ない場合は初回として判定する） */
  hasBaseline: boolean;
  /** 状態ごとの件数（identical を含む） */
  counts: Record<DiffStatus, number>;
  /** 要求に応じて identical を含む・含まない */
  rows: DiffRow[];
  /** 中身は同じで、更新日時だけが違う一致の行の数 */
  mtimeDrift: number;
  /** 元にする同期先の決まりで、コピーすると決めた行の数（Apply rules） */
  ruleRows: number;
  /** ハッシュを計算すると判定できるファイル（Needs hash）の数と合計容量 */
  needsHash: { files: number; bytes: number };
  /** 使った除外パターン（要件 4 の 6） */
  excludePatterns: string[];
  computedAt: number;
}

// ---- 揃え方の選択と実行（要件 7、docs/ui.md S3・S5・S6） ----

/**
 * 揃え方の種類
 * - copy: 指定した同期先（source）の版を、ほかの同期先に配る（Copy from / Restore from）
 * - trash: すべての同期先から退避する（Move to trash / Move to trash everywhere）
 * - move: 移動・名前変更をほかの同期先に反映する（Apply move）
 * - keep-both: 移動前と移動後の両方のパスに配る（Keep both）
 * - rename: 大文字・小文字を指定した同期先（source）の名前に揃える（Rename to match）
 * - touch: 中身は同じで更新日時だけが違うとき、指定した同期先（source）の更新日時に揃える（Set modified time from）
 * - skip: 今回は何もしない（Skip）
 */
export type ActionKind = "copy" | "trash" | "move" | "keep-both" | "rename" | "touch" | "skip";

export interface ActionOption {
  /** 行の中で一意（例: "copy:<同期先 ID>"、"trash"、"skip"） */
  id: string;
  kind: ActionKind;
  /** 画面の表示（例: "Copy from Local"） */
  label: string;
  /** copy・rename・touch の元にする同期先 ID */
  source?: string;
}

/** 実行する行と、選んだ揃え方 */
export interface SyncSelection {
  key: string;
  actionId: string;
}

/** 実行前の確認（S5 Review）の同期先ごとの操作 */
export interface PlanLocationSummary {
  id: string;
  name: string;
  /** included 以外は実行に使わない */
  state: DiffLocationState;
  receiveFiles: number;
  receiveBytes: number;
  trashDeleted: number;
  trashOverwritten: number;
  moves: number;
  /** 更新日時だけを書き換えるファイル */
  touches: number;
  /** この同期先から読む（配る）量。クラウドではダウンロードが要りうる */
  sendFiles: number;
  sendBytes: number;
  /** 未ダウンロードと分かっている（OneDrive）ファイルの数と容量 */
  downloadFiles: number;
  downloadBytes: number;
  /** ダウンロードが要るかどうか分からない同期先（Google ドライブ）なら true */
  downloadUnknown: boolean;
}

export interface PlanPreview {
  groupId: string;
  /** 実行する行の数（Skip を除く） */
  items: number;
  locations: PlanLocationSummary[];
  /** 退避する（削除・上書き）ファイルの一覧（同期先の名前とパス） */
  trash: { location: string; path: string; reason: "deleted" | "overwritten"; size: number }[];
  /** 退避が多い（100 件以上、または全体の 1 割以上）。チェックを入れるまで実行しない（要件 6.5 の 7） */
  largeTrash: boolean;
  /** 選んだ行のうち、今の差分と合わず実行できないもの（画面の情報が古いなど） */
  rejected: { key: string; reason: string }[];
  /** 実行できない理由（スキャン中の同期先がある、など）。あれば実行できない */
  blockers: string[];
  notes: string[];
}

/** S6 の進み具合 */
export interface SyncProgress {
  phase: "starting" | "running" | "saving";
  itemsTotal: number;
  itemsDone: number;
  bytesTotal: number;
  bytesDone: number;
  succeeded: number;
  failed: number;
  needsRescan: number;
  /** 例: "Copying to OneDrive: 2026/11/IMG_0040.jpg" */
  current?: string;
}

export type SyncItemOutcome = "succeeded" | "failed" | "needs-rescan" | "not-run";

export interface SyncItemResult {
  key: string;
  path: string;
  /** 選んだ揃え方（Retry failed で同じものをもう一度選ぶため） */
  actionId: string;
  action: string;
  result: SyncItemOutcome;
  /** 失敗の理由、注意（英語） */
  message?: string;
}

// ---- ドライブ（要件 4.1、docs/ui.md S10） ----

export interface DriveInfo {
  /** ドライブ文字（大文字 1 文字） */
  letter: string;
  /** ボリューム名（例: "Google Drive"） */
  label?: string;
  kind: "local" | "removable" | "network" | "cd" | "unknown";
  /** Windows 側にあるか。Windows の一覧を取れなかったときは undefined */
  inWindows: boolean | undefined;
  mounted: boolean;
  /** マウント先（マウントしていなければ初期値の /mnt/<小文字のドライブ文字>） */
  mountPoint: string;
  /** WSL が最初からマウントしているドライブ（C: など）。解除させない */
  system: boolean;
  /** このドライブの上にある同期先 */
  locations: { id: string; name: string; groupName: string }[];
  /** sudoers に足す行（mountPoint でのマウントと解除を許す） */
  sudoersLine?: string | undefined;
}

export interface DriveList {
  /** Windows 側のドライブの一覧を取れたか（powershell.exe を呼べたか） */
  windowsAvailable: boolean;
  drives: DriveInfo[];
  /** アプリを動かしているユーザー名（sudoers の行に使う） */
  user: string;
}

// ---- 版の見比べ（要件 6.8、docs/ui.md S4「Compare versions」） ----

export type PreviewKind = "image" | "video" | "text" | "other";

/**
 * 同期先ごとの版
 * - available: 読める / online-only: 未ダウンロード（読むにはダウンロードが要る）
 * - missing: ない / not-connected: 判定から外れている / error: 読めない
 */
export interface PreviewVersion {
  locationId: string;
  locationName: string;
  state: "available" | "online-only" | "missing" | "not-connected" | "error";
  message?: string;
  path?: string;
  size?: number;
  mtimeMs?: number;
  hash?: string;
  /** 行の中の中身の区別（DiffCell.group と同じ） */
  group?: number;
  kind: PreviewKind;
  /** ブラウザーでそのまま表示・再生できる見込み */
  browserCanShow: boolean;
  /** 主なメタ情報（ラベル → 値）。available のときだけ */
  meta: Record<string, string>;
  /** テキストの中身（小さいテキストのときだけ） */
  text?: string;
  /** 中身を返す URL（available で、ブラウザーで表示できるとき） */
  contentUrl?: string;
  /** このアプリが一時的にダウンロードした（閉じるとオンラインのみに戻す） */
  downloaded?: boolean;
}

export interface PreviewResult {
  key: string;
  path: string;
  versions: PreviewVersion[];
  /** メタ情報の項目の並び */
  fields: string[];
  /** オンラインのみに戻せる環境か（attrib.exe を呼べるか） */
  canFreeUp: boolean;
}

// ---- ファイルの説明とファイルビューワ（要件 13、docs/ui.md S12） ----

/** 説明を書いた人。ai-edited は AI の下書きを自分で直したもの */
export type NoteOrigin = "manual" | "ai" | "ai-edited";

export interface FileNote {
  key: string;
  path: string;
  favorite: boolean;
  description: string;
  tags: string[];
  origin: NoteOrigin;
  /** AI で作ったときの記録（プロンプトの名前、ファイルごとに書いたプロンプト、モデル、日時、今の説明を直したか） */
  ai?: { prompt?: string; customPrompt?: string; model?: string; at?: number; revised?: boolean };
  /** 説明を書いたときのファイルのハッシュ */
  contentHash?: string;
  updatedAt: number;
}

/** ファイルビューワの一覧の 1 件 */
export interface ViewerFile {
  key: string;
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  kind: "image" | "video" | "text" | "other";
  browserCanShow: boolean;
  /** 表示に使う同期先（Primary を優先し、なければ中身が手元にある同期先） */
  locationId: string;
  locationName: string;
  /** どの同期先にも中身が手元にない（OneDrive のオンラインのみ） */
  onlineOnly: boolean;
  favorite: boolean;
  hasDescription: boolean;
  tags: string[];
}

export interface ViewerListing {
  groupId: string;
  groupName: string;
  files: ViewerFile[];
  /** 件数が多すぎて、先頭だけを返した */
  truncated: boolean;
  /** 判定から外れている同期先（未接続など）の注意 */
  warnings: string[];
}

export interface ViewerDetail {
  file: ViewerFile;
  note?: FileNote;
  /** 説明を書いたあとに中身が変わった */
  contentChanged: boolean;
  /** 表示に使う版のメタ情報（Taken、Camera など）。中身が手元にないときは空 */
  meta: Record<string, string>;
}

/** 説明を保存した結果 */
export interface NoteSaveResult {
  note?: FileNote;
  /** 書いた同期先 */
  savedTo: string[];
  /** 接続されていないので、あとで書き足す同期先 */
  pending: string[];
}

export interface AppSettings {
  viewer: { thumbnailDir?: string };
  /** LLM の設定。キーは返さず、あるかどうかだけ */
  llm?: Omit<LlmConfig, "apiKey"> & { hasApiKey: boolean };
}
