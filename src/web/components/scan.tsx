// スキャンの状態の表示部品（S1、S2 で共通）と、フォルダーのスキャンの部品（S3、S12 で共通）

import { useMemo } from "react";
import type { JobInfo, LocationStatus } from "../../shared/types.ts";
import { api } from "../api.ts";
import { formatBytes, formatDate, formatNumber, formatPercent } from "../format.ts";
import { progressRatio, useJobs } from "../jobs.tsx";
import { T } from "../terms.ts";

/** 「Last scan」の欄。実行中なら進み具合、終わっていないスキャンがあればその旨も添える */
export function LastScanCell({ location }: { location: LocationStatus }) {
  const { runningFor } = useJobs();
  const job = runningFor(location.id);
  const st = location.stats;
  const done = st?.lastCompletedScan;
  const last = st?.lastScan;
  let note: string | undefined;
  if (last && last.id !== done?.id) {
    const what = last.scope !== undefined ? `Last scan of ${last.scope}` : "Last scan";
    if (last.status === "cancelled") note = `${what} was cancelled`;
    else if (last.status === "failed") note = `${what} failed${last.error ? `: ${last.error}` : ""}`;
    else if (last.status === "interrupted" || (last.status === "running" && !job)) note = `${what} was interrupted`;
  }
  const ratio = job ? progressRatio(job) : undefined;
  return (
    <>
      {done?.finishedAt ? formatDate(done.finishedAt) : <span className="muted">{T.never}</span>}
      {(st?.dropWarnings ?? []).length > 0 ? (
        <span className="warn-text" title="Files or total size dropped by 10% or more since the previous scan">
          {" "}
          ⚠ {"Needs review"}
        </span>
      ) : null}
      {job ? (
        <div className="small scanning">
          <span className="spinner" aria-hidden="true" /> {job.kind === "sync" ? "Sync in progress" : T.scanInProgress}
          {job.kind === "scan" && job.folder !== undefined ? ` (${job.folder})` : ""}
          {ratio !== undefined ? ` ${formatPercent(ratio)}` : ""}
        </div>
      ) : null}
      {note && !job ? (
        <div className="small warn-text" title={note}>
          ⚠ {note.length > 60 ? `${note.slice(0, 60)}...` : note}
        </div>
      ) : null}
    </>
  );
}

export function FilesCell({ location }: { location: LocationStatus }) {
  const st = location.stats;
  if (!st?.lastCompletedScan) return <span className="muted">─</span>;
  return <>{formatNumber(st.fileCount)}</>;
}

export function SizeCell({ location }: { location: LocationStatus }) {
  const st = location.stats;
  if (!st?.lastCompletedScan) return <span className="muted">─</span>;
  return <>{formatBytes(st.totalSize)}</>;
}

/** 同期先ごとの「Scan」ボタン。実行中は「Cancel」に変わる（S1、S2 の各行） */
export function ScanButton({
  job,
  disabled,
  onScan,
  onCancel,
}: {
  job: JobInfo | undefined;
  disabled: boolean;
  onScan: () => void;
  onCancel: (jobId: string) => void;
}) {
  if (job) {
    return (
      <button className="btn btn-small" onClick={() => onCancel(job.id)}>
        {T.cancel}
      </button>
    );
  }
  return (
    <button
      className="btn btn-small"
      disabled={disabled}
      title={disabled ? "This location is not connected or is busy" : undefined}
      onClick={onScan}
    >
      {T.scan}
    </button>
  );
}

/** グループで実行中のスキャン（フォルダーのキー（小文字）。"" はフォルダーを指定しないスキャン） */
export function useRunningScans(groupId: string): Set<string> {
  const { jobs } = useJobs();
  return useMemo(
    () =>
      new Set(
        jobs
          .filter((j) => j.kind === "scan" && j.state === "running" && j.groupId === groupId)
          .map((j) => (j.kind === "scan" && j.folder !== undefined ? j.folder.toLowerCase() : "")),
      ),
    [jobs, groupId],
  );
}

/** そのフォルダーか、その上のフォルダーをスキャン中か */
export function isScanningFolder(running: Set<string>, folder: string): boolean {
  const k = folder.toLowerCase();
  return [...running].some((r) => r !== "" && (k === r || k.startsWith(`${r}/`)));
}

/** 画面上部のボタン。フォルダーを選んでいれば、そのフォルダーをすべての同期先でスキャンする */
export function ScanFolderButton({ groupId, folder }: { groupId: string; folder: string | undefined }) {
  const { start } = useJobs();
  const running = useRunningScans(groupId);
  const busy = running.has(folder === undefined ? "" : folder.toLowerCase());
  const name = folder === undefined ? undefined : folder.slice(folder.lastIndexOf("/") + 1);
  return (
    <button
      className="btn"
      disabled={busy}
      title={folder === undefined ? "Scan all connected locations" : `${T.scanFolderHint}: ${folder}/`}
      onClick={() => void start(() => api.scanGroup(groupId, folder))}
    >
      {busy ? <span className="spinner" aria-hidden="true" /> : null} {name === undefined ? T.scanAll : `${T.scan} ${name}`}
    </button>
  );
}

/** フォルダーの階層の行に出す ⟳（マウスを乗せると出る）。そのフォルダーをすべての同期先でスキャンする */
export function TreeScanButton({ groupId, folder }: { groupId: string; folder: string }) {
  const { start } = useJobs();
  return (
    <button
      className="tree-scan"
      title={`${T.scanFolderHint}: ${folder}/`}
      aria-label={`${T.scan} ${folder}`}
      onClick={() => void start(() => api.scanGroup(groupId, folder))}
    >
      ⟳
    </button>
  );
}
