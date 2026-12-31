// Compute hashes（docs/ui.md S3「Compute hashes」）
// Needs hash の行（またはチェックを付けた行）のハッシュを計算する前に、件数・容量・ダウンロードの見込みを示す。
// OneDrive で元がオンラインのみだったファイルは、計算のあとでオンラインのみに戻せる（初期値はオン）。

import { useEffect, useState } from "react";
import type { HashPreview } from "../../shared/types.ts";
import { api, errorMessage } from "../api.ts";
import { ErrorBox, Loading } from "../components/common.tsx";
import { formatBytes, formatNumber } from "../format.ts";
import { useJobs } from "../jobs.tsx";

function filesAndSize(n: number, bytes: number): string {
  return n === 0 ? "─" : `${formatNumber(n)} ${n === 1 ? "file" : "files"} / ${formatBytes(bytes)}`;
}

export function HashDialog({
  groupId,
  keys: initialKeys,
  onClose,
}: {
  groupId: string;
  /** 省くと Needs hash の行すべて */
  keys?: string[] | undefined;
  onClose: () => void;
}) {
  const { refresh } = useJobs();
  const [keys] = useState(initialKeys);
  const [preview, setPreview] = useState<HashPreview>();
  const [error, setError] = useState<string>();
  const [freeUp, setFreeUp] = useState(true);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    api.hashPreview(groupId, keys).then(setPreview, (e: unknown) => setError(errorMessage(e)));
  }, [groupId, keys]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !starting) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, starting]);

  async function start() {
    setError(undefined);
    setStarting(true);
    try {
      await api.startHash(groupId, keys, freeUp && !!preview?.freeUpSpaceAvailable);
      refresh();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setStarting(false);
    }
  }

  const downloads = preview?.locations.reduce((n, l) => n + l.downloadFiles, 0) ?? 0;
  const anyUnknown = preview?.locations.some((l) => l.downloadUnknown) ?? false;
  const canStart = !!preview && preview.files > 0 && preview.blockers.length === 0 && !starting;

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && !starting && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="hash-title">
        <h2 id="hash-title">Compute hashes</h2>
        <ErrorBox message={error} />
        {!preview && !error ? <Loading /> : null}
        {preview ? (
          <>
            {preview.blockers.map((b) => (
              <div key={b} className="alert alert-error" role="alert">
                {b}
              </div>
            ))}
            {preview.files === 0 ? (
              <p>There are no files to hash.</p>
            ) : (
              <>
                <p>
                  {filesAndSize(preview.files, preview.bytes)} will be read to compute hashes. Files are not changed.
                </p>
                <table className="table review-table">
                  <thead>
                    <tr>
                      <th>Location</th>
                      <th>Read</th>
                      <th>Download</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.locations.map((l) => (
                      <tr key={l.id}>
                        <td>{l.name}</td>
                        <td>{filesAndSize(l.files, l.bytes)}</td>
                        <td>
                          {l.downloadUnknown
                            ? `Unknown (up to ${formatBytes(l.bytes)})`
                            : l.downloadFiles > 0
                              ? filesAndSize(l.downloadFiles, l.downloadBytes)
                              : "None"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {downloads > 0 ? (
                  <div className="review-trash">
                    <label className="inline">
                      <input
                        type="checkbox"
                        checked={freeUp && preview.freeUpSpaceAvailable}
                        disabled={!preview.freeUpSpaceAvailable}
                        onChange={(e) => setFreeUp(e.target.checked)}
                      />
                      Free up space afterwards (OneDrive)
                    </label>
                    <p className="small muted">
                      {preview.freeUpSpaceAvailable
                        ? "Online-only files are downloaded to read them. After hashing, they are set back to online-only. Files that were already on this device are not changed."
                        : "Not available: Windows attrib.exe cannot be run from here. Downloaded files will stay on this device."}
                    </p>
                  </div>
                ) : null}
                {anyUnknown ? (
                  <div className="alert alert-info">
                    ⓘ Google Drive files may be downloaded to read them. Google Drive keeps them only in its temporary
                    cache, so there is nothing to free up.
                  </div>
                ) : null}
                <p className="small muted">
                  Files that cannot be read (for example, when offline) are skipped and stay unhashed.
                </p>
              </>
            )}
          </>
        ) : null}
        <div className="form-actions">
          <button className="btn" onClick={onClose} disabled={starting}>
            Back
          </button>
          <button className="btn btn-primary" onClick={() => void start()} disabled={!canStart}>
            {starting ? "Starting..." : "Compute hashes"}
          </button>
        </div>
      </div>
    </div>
  );
}
