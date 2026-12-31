// サーバーの API を呼ぶための小さなラッパー

import type {
  AppSettings,
  DescribePrompt,
  FileNote,
  NoteOrigin,
  NoteSaveResult,
  ViewerDetail,
  ViewerListing,
  ApiError,
  DiffResult,
  DriveList,
  FolderList,
  GroupConfig,
  GroupFolder,
  GroupStatus,
  HashJobInfo,
  HashPreview,
  HashingMode,
  SourceRule,
  JobInfo,
  LocationCheckResult,
  PlanPreview,
  PreviewResult,
  SyncJobInfo,
  SyncSelection,
  UnreadableEntry,
} from "../shared/types.ts";

export class ApiRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  if (res.status === 204) return undefined as T;
  const data: unknown = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new ApiRequestError(res.status, (data as ApiError).error ?? `HTTP ${res.status}`);
  return data as T;
}

export interface ServerStatus {
  notices: string[];
  interrupted: { locationId: string; locationName: string; kind: string; startedAt: number; folder?: string }[];
}

/** 中身（画像の表示など）の URL */
export function contentUrl(groupId: string, key: string, locationId: string): string {
  return `/api/groups/${encodeURIComponent(groupId)}/preview/content?location=${encodeURIComponent(locationId)}&key=${encodeURIComponent(key)}`;
}

/** ファイルビューワのサムネイル（thumb）と、大きな表示用の縮小画像（large）の URL */
export function viewerImageUrl(groupId: string, key: string, variant: "thumb" | "large"): string {
  return `/api/groups/${encodeURIComponent(groupId)}/files/${variant}?key=${encodeURIComponent(key)}`;
}

/**
 * 説明の下書きを LLM に頼む。返ってくる文字を少しずつ onText に渡す（これまでの全体）。
 * signal で止められる。戻り値は全体と、サーバーが伝えたモデル名
 */
export async function describeFile(
  groupId: string,
  body: { key: string; prompt?: string; custom?: string; revise?: string },
  onText: (all: string) => void,
  signal: AbortSignal,
): Promise<{ text: string; model?: string }> {
  const res = await fetch(`/api/groups/${encodeURIComponent(groupId)}/files/describe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    const raw = await res.text().catch(() => "");
    let message = raw;
    try {
      message = (JSON.parse(raw) as ApiError).error ?? raw;
    } catch {
      // text/plain のエラー（LLM につながらないなど）
    }
    throw new ApiRequestError(res.status, message || `HTTP ${res.status}`);
  }
  const model = res.headers.get("X-Model");
  const decoder = new TextDecoder();
  let text = "";
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    onText(text);
  }
  text += decoder.decode();
  return { text, ...(model ? { model: decodeURIComponent(model) } : {}) };
}

export const api = {
  /** ファイルビューワの一覧（docs/ui.md S12） */
  files: (groupId: string, opts: { folder: string; favorites: boolean; q: string }) => {
    const p = new URLSearchParams({ folder: opts.folder });
    if (opts.favorites) p.set("favorites", "1");
    if (opts.q.trim()) p.set("q", opts.q.trim());
    return request<ViewerListing>("GET", `/api/groups/${encodeURIComponent(groupId)}/files?${p}`);
  },
  fileDetail: (groupId: string, key: string) =>
    request<ViewerDetail>("GET", `/api/groups/${encodeURIComponent(groupId)}/files/detail?key=${encodeURIComponent(key)}`),
  saveNote: (
    groupId: string,
    note: { key: string; favorite: boolean; description: string; tags: string[]; origin?: NoteOrigin; ai?: FileNote["ai"] },
  ) =>
    request<NoteSaveResult>("POST", `/api/groups/${encodeURIComponent(groupId)}/notes`, note),
  settings: () => request<AppSettings>("GET", "/api/settings"),
  updateSettings: (patch: { viewer?: { thumbnailDir?: string } }) => request<AppSettings>("PATCH", "/api/settings", patch),
  /** LLM の設定。baseUrl を "" にすると消す。apiKey は省略で今のまま、"" で消す */
  updateLlm: (patch: { baseUrl: string; model?: string; apiKey?: string; temperature?: number; timeoutSec?: number }) =>
    request<AppSettings>("PATCH", "/api/settings/llm", patch),
  testLlm: () => request<{ ok: true; models: string[] } | { ok: false; message: string }>("POST", "/api/settings/llm/test"),
  preview: (groupId: string, key: string) =>
    request<PreviewResult>("GET", `/api/groups/${encodeURIComponent(groupId)}/preview?key=${encodeURIComponent(key)}`),
  /** Windows のエクスプローラーで開く（ファイルがあれば選んだ状態、なければそのフォルダー） */
  showInExplorer: (groupId: string, key: string, location: string) =>
    request<{ selected: boolean }>("POST", `/api/groups/${encodeURIComponent(groupId)}/explorer`, { key, location }),
  previewDownload: (groupId: string, key: string, location: string) =>
    request<void>("POST", `/api/groups/${encodeURIComponent(groupId)}/preview/download`, { key, location }),
  /** 一時的にダウンロードしたファイルを戻す。画面を閉じるときにも届くよう keepalive で送る */
  previewRelease: () =>
    fetch("/api/preview/release", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", keepalive: true }).then(
      () => undefined,
      () => undefined,
    ),
  groups: () => request<GroupStatus[]>("GET", "/api/groups"),
  group: (id: string) => request<GroupStatus>("GET", `/api/groups/${encodeURIComponent(id)}`),
  createGroup: (name: string, id?: string) =>
    request<GroupConfig>("POST", "/api/groups", id ? { name, id } : { name }),
  updateGroup: (
    id: string,
    patch: {
      name?: string;
      locationOrder?: string[];
      locations?: { id: string; name?: string; hashing?: HashingMode; partial?: boolean }[];
      rules?: SourceRule[];
      primary?: string | null;
      /** 空の配列で既定のプロンプトに戻す */
      prompts?: DescribePrompt[];
    },
  ) => request<GroupStatus>("PATCH", `/api/groups/${encodeURIComponent(id)}`, patch),
  deleteGroup: (id: string) => request<void>("DELETE", `/api/groups/${encodeURIComponent(id)}`),
  checkLocation: (groupId: string, path: string) =>
    request<LocationCheckResult>("POST", `/api/groups/${encodeURIComponent(groupId)}/locations/check`, { path }),
  addLocation: (groupId: string, input: { name: string; path: string; hashing?: HashingMode; partial?: boolean }) =>
    request<GroupStatus>("POST", `/api/groups/${encodeURIComponent(groupId)}/locations`, input),
  removeLocation: (groupId: string, locationId: string) =>
    request<void>(
      "DELETE",
      `/api/groups/${encodeURIComponent(groupId)}/locations/${encodeURIComponent(locationId)}`,
    ),
  status: () => request<ServerStatus>("GET", "/api/status"),
  dismissInterrupted: (locationId: string) =>
    request<void>("POST", `/api/status/interrupted/${encodeURIComponent(locationId)}/dismiss`, {}),

  differences: (groupId: string, identical: boolean) =>
    request<DiffResult>(
      "GET",
      `/api/groups/${encodeURIComponent(groupId)}/differences${identical ? "?identical=1" : ""}`,
    ),

  syncPreview: (groupId: string, selections: SyncSelection[]) =>
    request<PlanPreview>("POST", `/api/groups/${encodeURIComponent(groupId)}/sync/preview`, { selections }),
  startSync: (groupId: string, selections: SyncSelection[], confirmLargeTrash: boolean) =>
    request<SyncJobInfo>("POST", `/api/groups/${encodeURIComponent(groupId)}/sync`, { selections, confirmLargeTrash }),
  drives: () => request<DriveList>("GET", "/api/drives"),
  mountDrive: (letter: string, mountPoint: string) =>
    request<DriveList>("POST", "/api/drives/mount", { letter, mountPoint }),
  unmountDrive: (mountPoint: string) => request<DriveList>("POST", "/api/drives/unmount", { mountPoint }),
  hashPreview: (groupId: string, keys?: string[]) =>
    request<HashPreview>("POST", `/api/groups/${encodeURIComponent(groupId)}/hash/preview`, { keys }),
  startHash: (groupId: string, keys: string[] | undefined, freeUpSpace: boolean) =>
    request<HashJobInfo>("POST", `/api/groups/${encodeURIComponent(groupId)}/hash`, { keys, freeUpSpace }),
  job: (jobId: string) => request<JobInfo>("GET", `/api/jobs/${encodeURIComponent(jobId)}`),

  jobs: () => request<JobInfo[]>("GET", "/api/jobs"),
  cancelJob: (jobId: string) => request<void>("POST", `/api/jobs/${encodeURIComponent(jobId)}/cancel`, {}),
  /** folder を指定すると、ルート直下のそのフォルダーだけをスキャンする */
  scanLocation: (locationId: string, folder?: string) =>
    request<JobInfo>("POST", `/api/locations/${encodeURIComponent(locationId)}/scan`, folder === undefined ? {} : { folder }),
  folders: (locationId: string) =>
    request<FolderList>("GET", `/api/locations/${encodeURIComponent(locationId)}/folders`),
  /** グループの接続中の同期先をすべてスキャンする。folder を指定すると、そのフォルダーの中だけ */
  scanGroup: (groupId: string, folder?: string) =>
    request<{ started: JobInfo[]; skipped: { locationId: string; name: string; reason: string }[] }>(
      "POST",
      `/api/groups/${encodeURIComponent(groupId)}/scan`,
      folder === undefined ? {} : { folder },
    ),
  /** 差分の画面のフォルダーの階層: path の直下のフォルダー */
  groupFolders: (groupId: string, path: string) =>
    request<GroupFolder[]>("GET", `/api/groups/${encodeURIComponent(groupId)}/folders?path=${encodeURIComponent(path)}`),
  unreadable: (locationId: string) =>
    request<{ total: number; items: UnreadableEntry[] }>(
      "GET",
      `/api/locations/${encodeURIComponent(locationId)}/unreadable`,
    ),
  confirmDrop: (locationId: string, scanId: number) =>
    request<void>("POST", `/api/locations/${encodeURIComponent(locationId)}/confirm-drop`, { scanId }),
};

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
