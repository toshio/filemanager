// S1. Sync groups（docs/ui.md 5 章 S1）

import { api } from "../api.ts";
import { ConnectionBadge, ErrorBox, Loading, PageHeader } from "../components/common.tsx";
import { FilesCell, LastScanCell, ScanButton, SizeCell } from "../components/scan.tsx";
import { useAsync } from "../hooks.ts";
import { useJobs, useReloadOnJobChange } from "../jobs.tsx";
import { navigate } from "../router.ts";
import { T } from "../terms.ts";

export function GroupsPage() {
  const groups = useAsync(() => api.groups(), []);
  const { start, runningFor, refresh } = useJobs();
  useReloadOnJobChange(groups.reload);

  return (
    <>
      <PageHeader
        title={T.syncGroups}
        actions={
          <button className="btn btn-primary" onClick={() => navigate("/settings")}>
            {T.newGroup}
          </button>
        }
      />
      <ErrorBox message={groups.error} />
      {groups.loading && !groups.data ? <Loading /> : null}
      {groups.data?.length === 0 ? (
        <div className="empty">
          <p>No sync groups yet.</p>
          <p className="muted">Create a sync group, then add two or more locations to keep in sync.</p>
        </div>
      ) : null}
      {groups.data?.map((g) => {
        const anyConnected = g.locations.some((l) => l.connection === "connected" && !l.busy);
        return (
          <section className="card" key={g.id}>
            <div className="card-header">
              <h2>
                <a href={`#/groups/${encodeURIComponent(g.id)}`}>{g.name}</a>
              </h2>
            </div>
            {g.locations.length === 0 ? (
              <p className="muted">No locations yet. Add locations in Settings.</p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>{T.location}</th>
                    <th>{T.status}</th>
                    <th>{T.lastScan}</th>
                    <th className="num">{T.files}</th>
                    <th className="num">{T.size}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {g.locations.map((l) => (
                    <tr key={l.id}>
                      <td>{l.name}</td>
                      <td>
                        <ConnectionBadge state={l.connection} message={l.message} />
                      </td>
                      <td>
                        <LastScanCell location={l} />
                      </td>
                      <td className="num">
                        <FilesCell location={l} />
                      </td>
                      <td className="num">
                        <SizeCell location={l} />
                      </td>
                      <td className="row-actions">
                        <ScanButton
                          job={((j) => (j?.kind === "scan" ? j : undefined))(runningFor(l.id))}
                          disabled={l.connection !== "connected" || !!l.busy}
                          onScan={() => void start(() => api.scanLocation(l.id))}
                          onCancel={(jobId) => void api.cancelJob(jobId).finally(refresh)}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div className="card-actions">
              <button className="btn" onClick={() => navigate(`/settings/groups/${encodeURIComponent(g.id)}`)}>
                {T.settings}
              </button>
              <button
                className="btn"
                disabled={g.locations.length < 2}
                onClick={() => navigate(`/groups/${encodeURIComponent(g.id)}/differences`)}
              >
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
            </div>
          </section>
        );
      })}
    </>
  );
}
