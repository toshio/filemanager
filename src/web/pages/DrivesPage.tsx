// S10. Drives（docs/ui.md 5 章 S10、要件 4.1）
// Windows 側のドライブの一覧と WSL でのマウントの状況を示し、マウント・解除をする。
// マウント・解除には、sudoers に引数まで書いた行を足しておく必要がある。足す行はこの画面で示す。

import { useState } from "react";
import type { DriveInfo, DriveList } from "../../shared/types.ts";
import { api, errorMessage } from "../api.ts";
import { ErrorBox, Loading, PageHeader } from "../components/common.tsx";
import { useAsync } from "../hooks.ts";
import { T } from "../terms.ts";

const KIND_LABEL: Record<DriveInfo["kind"], string> = {
  local: "Local disk",
  removable: "Removable",
  network: "Network",
  cd: "CD/DVD",
  unknown: "",
};

function isValidMountPoint(v: string): boolean {
  return /^\/mnt\/[a-z0-9][a-z0-9._-]{0,63}$/.test(v) && v !== "/mnt/wsl" && v !== "/mnt/wslg";
}

export function DrivesPage() {
  const list = useAsync(() => api.drives(), []);
  const [data, setData] = useState<DriveList>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  /** マウント先の入力（ドライブ文字 → パス） */
  const [points, setPoints] = useState<Record<string, string>>({});
  const d = data ?? list.data;

  async function act(letter: string, fn: () => Promise<DriveList>) {
    setBusy(letter);
    setError(undefined);
    try {
      setData(await fn());
    } catch (e) {
      setError(errorMessage(e));
      list.reload();
      setData(undefined);
    } finally {
      setBusy(undefined);
    }
  }

  if (list.error && !d) return <ErrorBox message={list.error} />;
  if (!d) return <Loading />;

  const pointOf = (dr: DriveInfo) => points[dr.letter] ?? dr.mountPoint;
  const setupLines = d.drives
    .filter((dr) => !dr.system && dr.inWindows !== false)
    .map((dr) => ({ dr, line: sudoersLine(d.user, dr, pointOf(dr)) }));

  return (
    <>
      <PageHeader
        title={`${T.drives} (Windows)`}
        actions={
          <button
            className="btn"
            onClick={() => {
              setData(undefined);
              list.reload();
            }}
            disabled={list.loading}
          >
            {T.refresh}
          </button>
        }
      />
      {!d.windowsAvailable ? (
        <div className="alert alert-warn">
          ⚠ The list of Windows drives cannot be read (powershell.exe is not available). Only drives mounted in WSL are
          shown.
        </div>
      ) : null}
      <ErrorBox message={error} />

      <table className="table">
        <thead>
          <tr>
            <th>Drive</th>
            <th>Volume label</th>
            <th>Mount point</th>
            <th>Status</th>
            <th>Locations</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          {d.drives.map((dr) => {
            const point = pointOf(dr);
            const pointOk = isValidMountPoint(point);
            return (
              <tr key={dr.letter}>
                <td>
                  <strong>{dr.letter}:</strong>
                </td>
                <td>
                  {dr.label ?? "─"}
                  {KIND_LABEL[dr.kind] ? <div className="muted small">{KIND_LABEL[dr.kind]}</div> : null}
                </td>
                <td>
                  {dr.mounted ? (
                    <span className="path">{dr.mountPoint}</span>
                  ) : (
                    <input
                      className={`input-path${pointOk ? "" : " invalid"}`}
                      value={point}
                      onChange={(e) => setPoints((p) => ({ ...p, [dr.letter]: e.target.value }))}
                      aria-label={`Mount point for ${dr.letter}:`}
                      title="Directly under /mnt/ (for example /mnt/g)"
                    />
                  )}
                </td>
                <td>
                  {dr.mounted ? (
                    <span className="badge badge-ok">● Mounted</span>
                  ) : dr.inWindows === false ? (
                    <span className="badge badge-off" title="This drive is not found in Windows">
                      ○ Not found
                    </span>
                  ) : (
                    <span className="badge badge-off">○ Not mounted</span>
                  )}
                </td>
                <td className="small">
                  {dr.locations.length === 0
                    ? "─"
                    : dr.locations.map((l) => (
                        <div key={l.id}>
                          {l.groupName} / {l.name}
                        </div>
                      ))}
                </td>
                <td>
                  {dr.system ? (
                    "─"
                  ) : dr.mounted ? (
                    <button
                      className="btn btn-small"
                      disabled={busy !== undefined}
                      onClick={() => void act(dr.letter, () => api.unmountDrive(dr.mountPoint))}
                    >
                      {busy === dr.letter ? "Unmounting..." : "Unmount"}
                    </button>
                  ) : dr.inWindows === false ? (
                    "─"
                  ) : (
                    <button
                      className="btn btn-small btn-primary"
                      disabled={busy !== undefined || !pointOk}
                      onClick={() => void act(dr.letter, () => api.mountDrive(dr.letter, point))}
                    >
                      {busy === dr.letter ? "Mounting..." : "Mount"}
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <details className="drives-setup">
        <summary>Setup: allow Mount and Unmount without a password</summary>
        <p className="small">
          Mounting needs administrator rights. The app does not run as root. Instead, allow only these exact commands in
          sudoers. sudoers accepts a command only when all of its arguments match, so no other drive, option or mount
          point is allowed. In a WSL terminal:
        </p>
        <ol className="small">
          <li>
            Create each mount point once (for example <code>sudo mkdir /mnt/g</code>).
          </li>
          <li>
            Run <code>sudo visudo -f /etc/sudoers.d/filemanager</code> and add the lines for the drives you use:
          </li>
        </ol>
        {setupLines.length === 0 ? (
          <p className="muted small">No drives to set up.</p>
        ) : (
          <pre className="sudoers">{setupLines.map((x) => `# ${x.dr.letter}: ${x.dr.label ?? ""}\n${x.line}`).join("\n")}</pre>
        )}
        <p className="muted small">
          If you change a mount point, the line changes too. Lines for drives you do not use can be left out.
        </p>
      </details>
    </>
  );
}

/** サーバーと同じ形の sudoers の行（入力中のマウント先でも示せるよう、画面でも作る） */
function sudoersLine(user: string, dr: DriveInfo, point: string): string {
  if (point === dr.mountPoint && dr.sudoersLine) return dr.sudoersLine;
  const base = dr.sudoersLine;
  if (!base || !isValidMountPoint(point)) return "(enter a valid mount point)";
  return base.split(sudoersEscapeText(dr.mountPoint)).join(sudoersEscapeText(point)).replace(/^\S+/, user);
}

function sudoersEscapeText(s: string): string {
  return s.replace(/([\\,:=])/g, "\\$1");
}
