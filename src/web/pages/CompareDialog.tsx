// S4 から開く「Compare versions」（要件 6.8、docs/ui.md S4）。
// 同期先ごとの版を横に並べ、画像・動画・テキストの中身と、主なメタ情報を見比べる。
// OneDrive のオンラインのみのファイルは「Download to preview」を押したときだけダウンロードし、
// このダイアログを閉じたときにオンラインのみに戻す（ページを閉じたときも、サーバーの停止・起動時にも戻す）。

import { useEffect, useRef, useState } from "react";
import type { PreviewResult, PreviewVersion } from "../../shared/types.ts";
import { api, errorMessage } from "../api.ts";
import { ErrorBox, Loading } from "../components/common.tsx";
import { formatBytes, formatDateTime } from "../format.ts";
import { T } from "../terms.ts";

export function CompareDialog({ groupId, rowKey, onClose }: { groupId: string; rowKey: string; onClose: () => void }) {
  const [data, setData] = useState<PreviewResult>();
  const [error, setError] = useState<string>();
  const [downloading, setDownloading] = useState<string>();
  /** このダイアログでダウンロードしたか（閉じるときに戻す） */
  const downloaded = useRef(false);

  async function load() {
    try {
      setData(await api.preview(groupId, rowKey));
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  useEffect(() => {
    void load();
    const onUnload = () => {
      if (downloaded.current) void api.previewRelease();
    };
    window.addEventListener("pagehide", onUnload);
    return () => {
      window.removeEventListener("pagehide", onUnload);
      onUnload();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupId, rowKey]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function download(v: PreviewVersion) {
    setDownloading(v.locationId);
    setError(undefined);
    try {
      downloaded.current = true;
      await api.previewDownload(groupId, rowKey, v.locationId);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setDownloading(undefined);
    }
  }

  const versions = (data?.versions ?? []).filter((v) => v.state !== "missing" && v.state !== "not-connected");
  const absent = (data?.versions ?? []).filter((v) => v.state === "missing" || v.state === "not-connected");
  const differs = (f: string) => new Set(versions.filter((v) => v.state === "available").map((v) => v.meta[f] ?? "─")).size > 1;
  const texts = versions.flatMap((v) => (v.text !== undefined ? [v.text] : []));

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide" role="dialog" aria-label={T.compareVersions} onClick={(e) => e.stopPropagation()}>
        <div className="card-header">
          <h2 className="ellipsis" title={data?.path}>
            {T.compareVersions}: {data?.path ?? rowKey}
          </h2>
          <button className="btn btn-small" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        <ErrorBox message={error} />
        {!data && !error ? <Loading /> : null}
        {data ? (
          <>
            <div className="compare-grid" style={{ gridTemplateColumns: `repeat(${Math.max(versions.length, 1)}, minmax(0, 1fr))` }}>
              {versions.map((v) => (
                <div key={v.locationId} className="compare-col">
                  <h3>
                    {v.locationName}
                    {v.group !== undefined && versions.some((x) => x.group !== undefined && x.group !== v.group) ? (
                      <span className="muted small"> · version {String.fromCharCode(65 + v.group)}</span>
                    ) : null}
                  </h3>
                  <div className="small muted">
                    {v.size !== undefined ? formatBytes(v.size) : ""}
                    {v.mtimeMs !== undefined ? ` · ${formatDateTime(v.mtimeMs)}` : ""}
                  </div>
                  <div className="compare-media">
                    <Media
                      v={v}
                      downloading={downloading === v.locationId}
                      onDownload={() => void download(v)}
                      texts={texts}
                    />
                  </div>
                  {v.downloaded ? (
                    <div className="small muted">
                      {data.canFreeUp
                        ? "Downloaded for preview. It is set back to online-only when you close this."
                        : "Downloaded for preview. It cannot be set back to online-only automatically here."}
                    </div>
                  ) : null}
                  {v.message ? <div className="small warn-text">{v.message}</div> : null}
                </div>
              ))}
            </div>
            {absent.length > 0 ? (
              <p className="small muted">
                Not compared: {absent.map((v) => `${v.locationName} (${v.state === "missing" ? "missing" : "not connected"})`).join(", ")}
              </p>
            ) : null}
            {data.fields.length > 0 ? (
              <table className="table compare-meta">
                <thead>
                  <tr>
                    <th />
                    {versions.map((v) => (
                      <th key={v.locationId}>{v.locationName}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.fields.map((f) => (
                    <tr key={f} className={differs(f) ? "differs" : undefined}>
                      <th>{f}</th>
                      {versions.map((v) => (
                        <td key={v.locationId} className={differs(f) ? "strong" : undefined}>
                          {v.state === "available" ? (v.meta[f] ?? "─") : ""}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : versions.some((v) => v.kind === "image" || v.kind === "video") ? (
              <p className="small muted">No metadata found.</p>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}

function Media({
  v,
  downloading,
  onDownload,
  texts,
}: {
  v: PreviewVersion;
  downloading: boolean;
  onDownload: () => void;
  texts: string[];
}) {
  if (v.state === "online-only") {
    return (
      <div className="compare-placeholder">
        <p>☁ Online-only</p>
        <button className="btn btn-small" onClick={onDownload} disabled={downloading}>
          {downloading ? "Downloading..." : `${T.downloadToPreview}${v.size !== undefined ? ` (${formatBytes(v.size)})` : ""}`}
        </button>
      </div>
    );
  }
  if (v.state === "error") return <div className="compare-placeholder">Cannot be read</div>;
  if (v.text !== undefined) return <TextView text={v.text} others={texts.filter((t) => t !== v.text)} />;
  if (v.kind === "text") return <div className="compare-placeholder">Too large to show</div>;
  if (!v.contentUrl) {
    return (
      <div className="compare-placeholder">
        {v.kind === "image" || v.kind === "video"
          ? "This format cannot be shown in the browser. See the metadata below."
          : "No preview for this kind of file."}
      </div>
    );
  }
  if (v.kind === "image") return <img src={v.contentUrl} alt={v.path ?? ""} loading="lazy" />;
  return (
    <>
      <video src={v.contentUrl} controls preload="metadata" />
      {/HEVC/.test(v.meta.Codec ?? "") ? (
        <div className="small muted">HEVC (H.265) may not play in some browsers.</div>
      ) : null}
    </>
  );
}

/** テキストを行ごとに出し、ほかの版のどれかにない行を強調する */
function TextView({ text, others }: { text: string; others: string[] }) {
  const lines = text.split(/\r?\n/);
  const otherLines = others.map((t) => new Set(t.split(/\r?\n/)));
  return (
    <pre className="compare-text">
      {lines.map((l, i) => (
        <div key={i} className={otherLines.some((o) => !o.has(l)) ? "line-differs" : undefined}>
          {l || " "}
        </div>
      ))}
    </pre>
  );
}
