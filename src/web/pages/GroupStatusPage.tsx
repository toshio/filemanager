// S2. Group status（docs/ui.md 5 章 S2）
// 同期先ごとの接続・スキャンの状態を見て、スキャンを始める。

import { useEffect, useState, type ReactNode } from "react";
import type { FolderList, LocationStatus, ScanRecord, UnreadableEntry } from "../../shared/types.ts";
import { api, errorMessage } from "../api.ts";
import { ConnectionBadge, ErrorBox, Loading, PageHeader } from "../components/common.tsx";
import { FilesCell, LastScanCell, ScanButton, SizeCell } from "../components/scan.tsx";
import { formatBytes, formatDate, formatDuration, formatNumber, formatPercent } from "../format.ts";
import { useAsync } from "../hooks.ts";
import { JobProgress, useJobs, useReloadOnJobChange } from "../jobs.tsx";
import { navigate } from "../router.ts";
import { HASHING_LABEL, T } from "../terms.ts";

export function GroupStatusPage({ groupId }: { groupId: string }) {
  const group = useAsync(() => api.group(groupId), [groupId]);
  const { start, runningFor, refresh } = useJobs();
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState<string>();
  useReloadOnJobChange(group.reload);

  const g = group.data;
  useEffect(() => {
    if (g && (!selected || !g.locations.some((l) => l.id === selected))) setSelected(g.locations[0]?.id);
  }, [g, selected]);

  if (group.error) return <ErrorBox message={group.error} />;
  if (!g) return <Loading />;

  const sel = g.locations.find((l) => l.id === selected);
  const anyConnected = g.locations.some((l) => l.connection === "connected" && !l.busy);
  // 確認待ちの急な減少の警告（フォルダー単位のスキャンの分も含む）
  const drops = g.locations.flatMap((l) => (l.stats?.dropWarnings ?? []).map((scan) => ({ location: l, scan })));

  async function confirmDrop(l: LocationStatus, scan: ScanRecord) {
    setError(undefined);
    try {
      await api.confirmDrop(l.id, scan.id);
      group.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <>
      <PageHeader
        title={g.name}
        actions={
          <>
            <button className="btn" onClick={() => navigate(`/settings/groups/${encodeURIComponent(g.id)}`)}>
              {T.settings}
            </button>
            <button className="btn" onClick={() => navigate(`/groups/${encodeURIComponent(g.id)}/files`)}>
              {T.files}
            </button>
            <button className="btn" onClick={() => navigate(`/groups/${encodeURIComponent(g.id)}/differences`)}>
              {T.viewDifferences}
            </button>
            <button
              className="btn btn-primary"
              disabled={!anyConnected}
              title={anyConnected ? "Scan all connected locations" : "No connected location to scan"}
              onClick={() => void start(() => api.scanGroup(g.id))}
            >
              {T.scanAll}
            </button>
          </>
        }
      />
      <ErrorBox message={error} />

      {drops.map(({ location, scan }) => (
        <DropWarning
          key={`${location.id}-${scan.id}`}
          location={location}
          scan={scan}
          onConfirm={() => void confirmDrop(location, scan)}
        />
      ))}

      <section className="card">
        <h2>{T.locations}</h2>
        {g.locations.length === 0 ? (
          <p className="muted">No locations yet. Add locations in Settings.</p>
        ) : (
          <table className="table table-select">
            <thead>
              <tr>
                <th>{T.priority}</th>
                <th>{T.name}</th>
                <th>{T.path}</th>
                <th>{T.status}</th>
                <th>{T.hashing}</th>
                <th>{T.lastScan}</th>
                <th className="num">{T.files}</th>
                <th className="num">{T.size}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {g.locations.map((l) => {
                const job = runningFor(l.id);
                return (
                  <tr
                    key={l.id}
                    className={l.id === selected ? "selected" : undefined}
                    onClick={() => setSelected(l.id)}
                    aria-selected={l.id === selected}
                  >
                    <td>{l.priority}</td>
                    <td>{l.name}</td>
                    <td className="path">{l.path}</td>
                    <td>
                      <ConnectionBadge state={l.connection} message={l.message} />
                      {l.connection !== "connected" && l.message ? (
                        <div className="small muted">{l.message}</div>
                      ) : null}
                    </td>
                    <td>{HASHING_LABEL[l.hashing]}</td>
                    <td>
                      <LastScanCell location={l} />
                    </td>
                    <td className="num">
                      <FilesCell location={l} />
                    </td>
                    <td className="num">
                      <SizeCell location={l} />
                    </td>
                    <td className="row-actions" onClick={(e) => e.stopPropagation()}>
                      <ScanButton
                        job={job?.kind === "scan" ? job : undefined}
                        disabled={l.connection !== "connected" || !!l.busy}
                        onScan={() => void start(() => api.scanLocation(l.id))}
                        onCancel={(jobId) => void api.cancelJob(jobId).finally(refresh)}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      {sel ? <LocationDetail key={sel.id} location={sel} /> : null}
    </>
  );
}

/** 急な減少の警告（要件 6.5 の 4） */
function DropWarning({
  location,
  scan: s,
  onConfirm,
}: {
  location: LocationStatus;
  scan: ScanRecord;
  onConfirm: () => void;
}) {
  const prevFiles = s.prevFileCount ?? 0;
  const files = s.fileCount ?? 0;
  const prevSize = s.prevTotalSize ?? 0;
  const size = s.totalSize ?? 0;
  const fileDrop = prevFiles - files;
  const what =
    fileDrop > 0 && files < prevFiles * 0.9
      ? `${formatNumber(fileDrop)} files (${formatPercent(fileDrop / prevFiles)}) fewer`
      : `${formatBytes(prevSize - size)} (${formatPercent((prevSize - size) / Math.max(1, prevSize))}) less data`;
  return (
    <div className="alert alert-warn drop-warning" role="alert">
      <div>
        <strong>
          ⚠ {location.name}
          {s.scope !== undefined ? ` / ${s.scope}` : ""}:
        </strong>{" "}
        {what} than before the scan ({formatDate(s.finishedAt ?? s.startedAt)}). Check for unreadable folders or mount
        problems. Deletions will not be detected from {s.scope !== undefined ? "this folder" : "this location"} until you
        confirm.
      </div>
      <button className="btn btn-small" onClick={onConfirm}>
        {T.confirmDrop}
      </button>
    </div>
  );
}

/** 選んだ同期先の状態 */
function LocationDetail({ location: l }: { location: LocationStatus }) {
  const { runningFor } = useJobs();
  const job = runningFor(l.id);
  const st = l.stats;
  const done = st?.lastCompletedScan;
  const last = st?.lastScan;
  const [unreadable, setUnreadable] = useState<{ total: number; items: UnreadableEntry[] }>();
  const [unreadableError, setUnreadableError] = useState<string>();

  async function toggleUnreadable() {
    if (unreadable) {
      setUnreadable(undefined);
      return;
    }
    setUnreadableError(undefined);
    try {
      setUnreadable(await api.unreadable(l.id));
    } catch (e) {
      setUnreadableError(errorMessage(e));
    }
  }

  const rows: [string, ReactNode][] = [];
  if (done?.finishedAt) {
    rows.push([T.lastScan, `${formatDate(done.finishedAt)} (took ${formatDuration(done.finishedAt - done.startedAt)})`]);
  } else {
    rows.push([T.lastScan, <span className="muted">{T.never}</span>]);
  }
  if (last && last.id !== done?.id && !job && last.status === "completed" && last.scope !== undefined) {
    rows.push(["Latest folder scan", `${last.scope} at ${formatDate(last.finishedAt ?? last.startedAt)}`]);
  } else if (last && last.id !== done?.id && !job) {
    const what = last.scope !== undefined ? `Scan of ${last.scope}: ` : "";
    const label =
      what +
      last.status === "cancelled"
        ? `Cancelled at ${formatDate(last.finishedAt ?? last.startedAt)}. The file list may be incomplete.`
        : last.status === "failed"
          ? `Failed at ${formatDate(last.finishedAt ?? last.startedAt)}: ${last.error ?? "unknown error"}`
          : `Interrupted (started ${formatDate(last.startedAt)}). Scan again to finish.`;
    rows.push(["Latest attempt", <span className="warn-text">⚠ {label}</span>]);
  }
  if (st && done) {
    // 増減は、最後のスキャンがルート全体のスキャンのときだけ示す（フォルダー単位のスキャンのあとでは意味が変わるため）
    const diff =
      last?.id === done.id && done.prevFileCount !== undefined && done.fileCount !== undefined
        ? done.fileCount - done.prevFileCount
        : undefined;
    rows.push([
      T.files,
      `${formatNumber(st.fileCount)}${diff !== undefined && diff !== 0 ? ` (${diff > 0 ? "+" : "−"}${formatNumber(Math.abs(diff))} since last scan)` : ""}`,
    ]);
    rows.push([T.size, formatBytes(st.totalSize)]);
    if (st.onlineOnlyCount > 0) {
      rows.push([T.onlineOnly, `${formatNumber(st.onlineOnlyCount)} files / ${formatBytes(st.onlineOnlySize)}`]);
    }
    rows.push([
      T.hashed,
      `${formatNumber(st.hashedCount)} / ${formatNumber(st.fileCount)} files${st.fileCount > 0 ? ` (${formatPercent(st.hashedCount / st.fileCount)})` : ""}`,
    ]);
  }
  if (st) {
    rows.push([
      T.unreadable,
      <>
        {formatNumber(st.unreadableCount)} {st.unreadableCount === 1 ? "item" : "items"}{" "}
        {st.unreadableCount > 0 ? (
          <button className="btn btn-small" onClick={() => void toggleUnreadable()} disabled={l.connection !== "connected"}>
            {unreadable ? T.hide : T.view}
          </button>
        ) : null}
      </>,
    ]);
  }

  return (
    <section className="card">
      <h2>{l.name}</h2>
      {l.connection !== "connected" ? (
        <div className="alert alert-info">
          This location is not connected{l.message ? ` (${l.message})` : ""}. If it is on Google Drive or an external
          drive, mount the drive in <a href="#/drives">{T.drives}</a>. If the path has changed, add it again from
          Settings with the new path.
          {st ? " The values below are from the last time it was connected." : ""}
        </div>
      ) : null}
      {job ? (
        <div className="detail-job">
          <strong>{T.scanInProgress}</strong>
          <JobProgress job={job} />
        </div>
      ) : null}
      {!st && l.connection === "connected" ? <p className="muted">This location has not been scanned yet.</p> : null}
      {rows.length > 0 ? (
        <table className="table detail-table">
          <tbody>
            {rows.map(([k, v]) => (
              <tr key={k}>
                <th>{k}</th>
                <td>{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <Folders location={l} />
      <ErrorBox message={unreadableError} />
      {unreadable ? (
        <div className="unreadable-list">
          {unreadable.total > unreadable.items.length ? (
            <p className="muted small">
              Showing the first {formatNumber(unreadable.items.length)} of {formatNumber(unreadable.total)}.
            </p>
          ) : null}
          <table className="table">
            <thead>
              <tr>
                <th>{T.path}</th>
                <th>Error</th>
              </tr>
            </thead>
            <tbody>
              {unreadable.items.map((u) => (
                <tr key={u.path}>
                  <td className="path">
                    {u.path}
                    {u.isDir ? "/" : ""}
                  </td>
                  <td className="small">{u.error}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

/**
 * ルート直下のフォルダーの一覧と、フォルダー単位のスキャン（要件 5 の 1）。
 * 一覧は同期先の DB を集計するので、「Show folders」を押したときだけ読む
 */
function Folders({ location: l }: { location: LocationStatus }) {
  const { start, runningFor, refresh, finishedTick } = useJobs();
  const [list, setList] = useState<FolderList>();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const job = runningFor(l.id);

  async function load() {
    setError(undefined);
    setLoading(true);
    try {
      setList(await api.folders(l.id));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }

  // スキャンが終わったら、日時と件数を読み直す
  useEffect(() => {
    if (open) void load();
  }, [open, finishedTick]);

  if (l.connection !== "connected") return null;

  return (
    <div className="folders">
      <div className="folders-head">
        <h3>{T.folders}</h3>
        <button className="btn btn-small" onClick={() => setOpen((o) => !o)}>
          {open ? T.hide : T.showFolders}
        </button>
      </div>
      {open ? (
        <>
          <p className="muted small">
            Scan only one folder to skip folders that no longer change. Only folders directly under the location can be
            scanned.
          </p>
          <ErrorBox message={error} />
          {loading && !list ? <Loading /> : null}
          {list && list.folders.length === 0 ? <p className="muted">No folders.</p> : null}
          {list && list.folders.length > 0 ? (
            <table className="table">
              <thead>
                <tr>
                  <th>{T.folder}</th>
                  <th className="num">{T.files}</th>
                  <th className="num">{T.size}</th>
                  <th>{T.lastScan}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.folders.map((f) => {
                  const folderJob = job?.kind === "scan" && job.folder === f.name ? job : undefined;
                  return (
                    <tr key={f.name}>
                      <td className="path">{f.name}</td>
                      <td className="num">{f.lastScannedAt ? formatNumber(f.fileCount) : <span className="muted">─</span>}</td>
                      <td className="num">{f.lastScannedAt ? formatBytes(f.totalSize) : <span className="muted">─</span>}</td>
                      <td>
                        {f.lastScannedAt ? formatDate(f.lastScannedAt) : <span className="muted">{T.never}</span>}
                        {folderJob ? (
                          <div className="small scanning">
                            <span className="spinner" aria-hidden="true" /> {T.scanInProgress}
                          </div>
                        ) : null}
                      </td>
                      <td className="row-actions">
                        <ScanButton
                          job={folderJob}
                          disabled={!!job || !!l.busy}
                          onScan={() => void start(() => api.scanLocation(l.id, f.name))}
                          onCancel={(jobId) => void api.cancelJob(jobId).finally(refresh)}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : null}
          {list && list.rootFileCount > 0 ? (
            <p className="muted small">
              {formatNumber(list.rootFileCount)} {list.rootFileCount === 1 ? "file" : "files"} (
              {formatBytes(list.rootTotalSize)}) directly in the root {list.rootFileCount === 1 ? "is" : "are"} updated
              only by a full scan.
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
