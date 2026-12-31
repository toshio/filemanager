// S5. Review（docs/ui.md 5 章 S5）
// 選んだ行の揃え方を実行する前に、同期先ごとの操作と、退避されるファイルを確かめる。
// 退避が多いときは、チェックを入れるまで実行できない（要件 6.5 の 7）。

import { useEffect, useState } from "react";
import type { PlanLocationSummary, PlanPreview, SyncSelection } from "../../shared/types.ts";
import { api, errorMessage } from "../api.ts";
import { ErrorBox, Loading } from "../components/common.tsx";
import { formatBytes, formatNumber } from "../format.ts";
import { useJobs } from "../jobs.tsx";
import { T } from "../terms.ts";

const TRASH_LIST_LIMIT = 500;

function filesAndSize(n: number, bytes: number): string {
  return n === 0 ? "─" : `${formatNumber(n)} ${n === 1 ? "file" : "files"} / ${formatBytes(bytes)}`;
}

function downloadText(l: PlanLocationSummary): string {
  if (l.sendFiles === 0) return "─";
  if (l.downloadUnknown) return `Unknown (up to ${formatBytes(l.sendBytes)})`;
  if (l.downloadFiles > 0) return filesAndSize(l.downloadFiles, l.downloadBytes);
  return "None";
}

export function ReviewDialog({
  groupId,
  groupName,
  selections: initialSelections,
  onClose,
  onStarted,
}: {
  groupId: string;
  groupName: string;
  selections: SyncSelection[];
  onClose: () => void;
  onStarted: (jobId: string) => void;
}) {
  const { refresh } = useJobs();
  // 開いたときの選択で確かめる（親が描き直されても読み直さない）
  const [selections] = useState(initialSelections);
  const [preview, setPreview] = useState<PlanPreview>();
  const [error, setError] = useState<string>();
  const [confirmed, setConfirmed] = useState(false);
  const [showTrash, setShowTrash] = useState(false);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    api.syncPreview(groupId, selections).then(setPreview, (e: unknown) => setError(errorMessage(e)));
  }, [groupId, selections]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !starting) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, starting]);

  async function run() {
    setError(undefined);
    setStarting(true);
    try {
      const job = await api.startSync(groupId, selections, confirmed);
      refresh();
      onStarted(job.id);
    } catch (e) {
      setError(errorMessage(e));
      setStarting(false);
    }
  }

  const blocked = !preview || preview.blockers.length > 0 || preview.items === 0;
  const canRun = !blocked && (!preview.largeTrash || confirmed) && !starting;

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && !starting && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="review-title">
        <h2 id="review-title">
          {T.review}: {groupName}
        </h2>
        <ErrorBox message={error} />
        {!preview && !error ? <Loading /> : null}
        {preview ? (
          <>
            {preview.blockers.map((b) => (
              <div key={b} className="alert alert-error" role="alert">
                {b}
              </div>
            ))}
            {preview.rejected.length > 0 ? (
              <div className="alert alert-warn">
                ⚠ {formatNumber(preview.rejected.length)} selected{" "}
                {preview.rejected.length === 1 ? "file is" : "files are"} out of date and will not be run. Close this
                dialog and refresh the differences.
                <ul className="small">
                  {preview.rejected.slice(0, 5).map((r) => (
                    <li key={r.key} className="path">
                      {r.key}: {r.reason}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <p>
              {formatNumber(preview.items)} {preview.items === 1 ? "file" : "files"} will be processed.
            </p>
            <table className="table review-table">
              <thead>
                <tr>
                  <th>{T.location}</th>
                  <th>Receive</th>
                  <th className="num">Trash (deleted)</th>
                  <th className="num">Trash (overwritten)</th>
                  <th className="num">Move</th>
                  <th className="num">Set time</th>
                  <th>Download</th>
                </tr>
              </thead>
              <tbody>
                {preview.locations.map((l) =>
                  l.state === "included" ? (
                    <tr key={l.id}>
                      <td>{l.name}</td>
                      <td>{filesAndSize(l.receiveFiles, l.receiveBytes)}</td>
                      <td className="num">{formatNumber(l.trashDeleted)}</td>
                      <td className="num">{formatNumber(l.trashOverwritten)}</td>
                      <td className="num">{formatNumber(l.moves)}</td>
                      <td className="num">{formatNumber(l.touches)}</td>
                      <td>{downloadText(l)}</td>
                    </tr>
                  ) : (
                    <tr key={l.id} className="muted">
                      <td>{l.name}</td>
                      <td colSpan={6}>
                        {l.state === "not-scanned" ? "Not scanned, skipped" : l.state === "scanning" ? "Scanning" : "Not connected, skipped"}
                      </td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>

            {preview.trash.length > 0 ? (
              <div className={preview.largeTrash ? "alert alert-warn" : "review-trash"}>
                {preview.largeTrash ? (
                  <p>
                    <strong>
                      ⚠ {formatNumber(preview.trash.length)} files will be moved to trash.
                    </strong>{" "}
                    Check that these deletions and overwrites are expected. Files in trash can be restored later.
                  </p>
                ) : (
                  <p className="small">
                    {formatNumber(preview.trash.length)} {preview.trash.length === 1 ? "file" : "files"} will be moved to
                    trash (.filemanager-trash). They can be restored later.
                  </p>
                )}
                <button className="btn btn-small" onClick={() => setShowTrash((v) => !v)}>
                  {showTrash ? T.hide : "View files to be trashed"}
                </button>
                {showTrash ? (
                  <div className="review-trash-list">
                    <table className="table">
                      <tbody>
                        {preview.trash.slice(0, TRASH_LIST_LIMIT).map((t) => (
                          <tr key={`${t.location}/${t.path}`}>
                            <td>{t.location}</td>
                            <td className="path">{t.path}</td>
                            <td>{t.reason === "deleted" ? "Deleted" : "Overwritten"}</td>
                            <td className="num">{formatBytes(t.size)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {preview.trash.length > TRASH_LIST_LIMIT ? (
                      <p className="muted small">
                        Showing the first {formatNumber(TRASH_LIST_LIMIT)} of {formatNumber(preview.trash.length)}.
                      </p>
                    ) : null}
                  </div>
                ) : null}
                {preview.largeTrash ? (
                  <label className="inline">
                    <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />I have
                    reviewed the files to be trashed
                  </label>
                ) : null}
              </div>
            ) : null}

            {preview.notes.length > 0 ? (
              <div className="alert alert-info">
                <ul>
                  {preview.notes.map((n) => (
                    <li key={n}>ⓘ {n}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </>
        ) : null}
        <div className="form-actions">
          <button className="btn" onClick={onClose} disabled={starting}>
            Back
          </button>
          <button className="btn btn-primary" onClick={() => void run()} disabled={!canRun}>
            {starting ? "Starting..." : "Run"}
          </button>
        </div>
      </div>
    </div>
  );
}
