// 画面全体の枠（docs/ui.md 第 4 節）と、画面の切り替え

import { useEffect, useState } from "react";
import type { GroupStatus } from "../shared/types.ts";
import { api, type ServerStatus } from "./api.ts";
import { Activity, JobsProvider, useJobs } from "./jobs.tsx";
import { GroupEditPage } from "./pages/GroupEditPage.tsx";
import { DifferencesPage } from "./pages/DifferencesPage.tsx";
import { FilesPage } from "./pages/FilesPage.tsx";
import { GroupStatusPage } from "./pages/GroupStatusPage.tsx";
import { DrivesPage } from "./pages/DrivesPage.tsx";
import { RunPage } from "./pages/RunPage.tsx";
import { GroupsPage } from "./pages/GroupsPage.tsx";
import { SettingsPage } from "./pages/SettingsPage.tsx";
import { matchRoute, useRoute } from "./router.ts";
import { T } from "./terms.ts";

const MENU: { href: string; label: string; match: (r: string) => boolean }[] = [
  {
    href: "/",
    label: T.syncGroups,
    match: (r) => r === "/" || (r.startsWith("/groups") && !r.endsWith("/files")),
  },
  { href: "/trash", label: T.trash, match: (r) => r.startsWith("/trash") },
  { href: "/history", label: T.history, match: (r) => r.startsWith("/history") },
  { href: "/exclusions", label: T.exclusions, match: (r) => r.startsWith("/exclusions") },
  { href: "/drives", label: T.drives, match: (r) => r.startsWith("/drives") },
  { href: "/settings", label: T.settings, match: (r) => r.startsWith("/settings") },
];

function NotYet({ title }: { title: string }) {
  return (
    <>
      <h1>{title}</h1>
      <p className="muted">This page will be available in a later version.</p>
    </>
  );
}

function Page({ route }: { route: string }) {
  if (route === "/") return <GroupsPage />;
  if (route === "/settings") return <SettingsPage />;
  const edit = matchRoute("/settings/groups/:id", route);
  if (edit) return <GroupEditPage groupId={edit.id!} />;
  const run = matchRoute("/runs/:id", route);
  if (run) return <RunPage jobId={run.id!} />;
  const files = matchRoute("/groups/:id/files", route);
  if (files) return <FilesPage groupId={files.id!} />;
  const differences = matchRoute("/groups/:id/differences", route);
  if (differences) return <DifferencesPage groupId={differences.id!} />;
  const status = matchRoute("/groups/:id", route);
  if (status) return <GroupStatusPage groupId={status.id!} />;
  if (route === "/trash") return <NotYet title={T.trash} />;
  if (route === "/history") return <NotYet title={T.history} />;
  if (route === "/exclusions") return <NotYet title={T.exclusions} />;
  if (route === "/drives") return <DrivesPage />;
  return <NotYet title="Page not found" />;
}

/**
 * 起動時の片付けで起きたこと（作業用のコピーを捨てた、など）と、
 * 突然止まって中断された処理を知らせる（要件 8.3 の 4「Scan was interrupted. Resume?」）
 */
function Notices() {
  const [status, setStatus] = useState<ServerStatus>();
  const [hidden, setHidden] = useState(false);
  const { start } = useJobs();
  const load = () => void api.status().then(setStatus, () => undefined);
  useEffect(load, []);
  if (!status) return null;

  async function dismiss(locationId: string) {
    await api.dismissInterrupted(locationId).catch(() => undefined);
    load();
  }

  return (
    <>
      {status.interrupted.map((x) => (
        <div key={x.locationId} className="alert alert-warn notices">
          <div>
            {x.kind === "hashing" ? (
              <>
                Hashing was interrupted on {x.locationName}.
                <div className="small muted">
                  Hashes computed before the interruption are saved. Run Compute hashes again from Differences. A file
                  that was being hashed may stay downloaded on this device.
                </div>
              </>
            ) : x.kind === "sync" ? (
              <>
                A sync run was interrupted on {x.locationName}. Rescan before continuing.
                <div className="small muted">
                  Files processed before the interruption are kept. Scan again to see the current differences.
                </div>
              </>
            ) : (
              <>
                {x.kind === "scan" ? "Scan" : x.kind} was interrupted: {x.locationName}
                {x.folder !== undefined ? ` / ${x.folder}` : ""}. Resume?
                <div className="small muted">
                  The results up to the interruption have been saved. Scanning again skips unchanged files.
                </div>
              </>
            )}
          </div>
          <div className="page-actions">
            {x.kind === "hashing" ? null : (
            <button
              className="btn btn-small btn-primary"
              onClick={() => void start(() => api.scanLocation(x.locationId, x.folder)).then(() => dismiss(x.locationId))}
            >
              {x.kind === "sync" ? T.scan : T.resume}
            </button>
            )}
            <button className="btn btn-small" onClick={() => void dismiss(x.locationId)}>
              {T.dismiss}
            </button>
          </div>
        </div>
      ))}
      {!hidden && status.notices.length > 0 ? (
        <div className="alert alert-warn notices">
          <ul>
            {status.notices.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
          <button className="btn btn-small" onClick={() => setHidden(true)}>
            {T.dismiss}
          </button>
        </div>
      ) : null}
    </>
  );
}

/**
 * 左のメニューの「Files」と、その下のグループの一覧（押すとそのグループの Files を開く）。
 * 「Files」を押すと一覧を畳む・開く（状態はブラウザに覚えておく）。
 * 一覧の取得は同期先の接続も確かめるので、グループが変わりうる画面
 * （Sync groups と Settings）を開いたときだけ読み直す
 */
const FILES_MENU_OPEN_KEY = "filemanager.sidebar.filesOpen";

function FilesMenu({ route }: { route: string }) {
  const [open, setOpen] = useState(() => localStorage.getItem(FILES_MENU_OPEN_KEY) !== "0");
  const [groups, setGroups] = useState<Pick<GroupStatus, "id" | "name">[]>([]);
  const reloadKey = route === "/" || route.startsWith("/settings") ? route : "";
  useEffect(() => {
    let alive = true;
    api.groups().then(
      (gs) => alive && setGroups(gs.map((g) => ({ id: g.id, name: g.name }))),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [reloadKey]);
  /** 今開いている Files のグループ（畳んでいるときは「Files」を選ばれた色にする） */
  const current = matchRoute("/groups/:id/files", route)?.id;
  return (
    <>
      <button
        type="button"
        className={`sidebar-toggle${!open && current ? " active" : ""}`}
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          localStorage.setItem(FILES_MENU_OPEN_KEY, open ? "0" : "1");
        }}
      >
        {T.files}
        <span className="sidebar-caret">{open ? "▾" : "▸"}</span>
      </button>
      {open && groups.length === 0 ? <div className="sidebar-empty small muted">No sync groups</div> : null}
      {(open ? groups : []).map((g) => {
        const href = `/groups/${encodeURIComponent(g.id)}/files`;
        return (
          <a key={g.id} href={`#${href}`} className={current === g.id ? "sidebar-child active" : "sidebar-child"}>
            {g.name}
          </a>
        );
      })}
    </>
  );
}

export function App() {
  const route = useRoute();
  return (
    <JobsProvider>
    <div className="layout">
      <header className="topbar">
        <a className="logo" href="#/">
          {T.appName}
        </a>
        <Activity />
      </header>
      <nav className="sidebar">
        <FilesMenu route={route} />
        {MENU.map((m) => (
          <a key={m.href} href={`#${m.href}`} className={m.match(route) ? "active" : undefined}>
            {m.label}
          </a>
        ))}
      </nav>
      <main className="main">
        <Notices />
        <Page route={route} />
      </main>
    </div>
    </JobsProvider>
  );
}
