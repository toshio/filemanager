// S6. Progress / Result（docs/ui.md 5 章 S6）
// 同期の実行の進み具合と、終わったあとのファイルごとの結果。

import { useEffect, useMemo, useState } from "react";
import type { SyncItemOutcome, SyncJobInfo } from "../../shared/types.ts";
import { api, errorMessage } from "../api.ts";
import { ErrorBox, Loading, PageHeader } from "../components/common.tsx";
import { formatDate, formatNumber } from "../format.ts";
import { JobProgress, useJobs } from "../jobs.tsx";
import { navigate } from "../router.ts";
import { T } from "../terms.ts";

const POLL_MS = 1000;
const RESULT_LIMIT = 2000;

const OUTCOME_LABEL: Record<SyncItemOutcome, string> = {
  succeeded: "Succeeded",
  failed: "Failed",
  "needs-rescan": "Needs rescan",
  "not-run": "Not run",
};

export function RunPage({ jobId }: { jobId: string }) {
  const { refresh, start } = useJobs();
  const [job, setJob] = useState<SyncJobInfo>();
  const [error, setError] = useState<string>();
  const [filter, setFilter] = useState<"problems" | SyncItemOutcome | "all">("problems");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const j = await api.job(jobId);
        if (!alive) return;
        if (j.kind !== "sync") throw new Error("This is not a sync run");
        setJob(j);
        if (j.state === "running") timer = setTimeout(() => void load(), POLL_MS);
      } catch (e) {
        if (alive) setError(errorMessage(e));
      }
    };
    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [jobId]);

  const results = job?.results ?? [];
  const counts = useMemo(() => {
    const c: Record<SyncItemOutcome, number> = { succeeded: 0, failed: 0, "needs-rescan": 0, "not-run": 0 };
    for (const r of results) c[r.result]++;
    return c;
  }, [results]);
  const shown = results.filter((r) =>
    filter === "all" ? true : filter === "problems" ? r.result !== "succeeded" : r.result === filter,
  );

  if (error) {
    return (
      <>
        <ErrorBox message={error} />
        <p className="muted">Results are kept until the server is restarted.</p>
      </>
    );
  }
  if (!job) return <Loading />;
  const running = job.state === "running";

  async function retryFailed() {
    const sel = results.filter((r) => r.result === "failed").map((r) => ({ key: r.key, actionId: r.actionId }));
    setBusy(true);
    try {
      const j = await api.startSync(job!.groupId, sel, true);
      refresh();
      navigate(`/runs/${encodeURIComponent(j.id)}`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function rescan() {
    await start(() => api.scanGroup(job!.groupId));
    navigate(`/groups/${encodeURIComponent(job!.groupId)}/differences`);
  }

  const stateText = running
    ? "Running"
    : job.state === "completed"
      ? "Completed"
      : job.state === "cancelled"
        ? "Cancelled"
        : "Failed";

  return (
    <>
      <PageHeader
        title={`${running ? "Syncing" : "Sync"}: ${job.groupName}`}
        actions={
          running ? (
            <button className="btn" onClick={() => void api.cancelJob(job.id).finally(refresh)}>
              {T.cancel}
            </button>
          ) : null
        }
      />
      <section className="card">
        <p className="muted small">
          Started {formatDate(job.startedAt)}
          {job.finishedAt ? ` · Finished ${formatDate(job.finishedAt)}` : ""} · {stateText}
        </p>
        <JobProgress job={job} />
        {!running && job.message ? (
          <div className={`alert ${job.state === "failed" ? "alert-error" : counts.failed + counts["needs-rescan"] > 0 ? "alert-warn" : "alert-info"}`}>
            {job.message}
          </div>
        ) : null}
        {running ? (
          <p className="muted small">
            Cancel stops after the current file. You can leave this page; the sync continues and is shown in Activity.
          </p>
        ) : null}
      </section>

      {!running ? (
        <section className="card">
          <div className="card-header">
            <h2>Result</h2>
            <div className="chips">
              <button className={`chip${filter === "problems" ? " active" : ""}`} onClick={() => setFilter("problems")}>
                Problems <span className="chip-count">{formatNumber(results.length - counts.succeeded)}</span>
              </button>
              {(Object.keys(OUTCOME_LABEL) as SyncItemOutcome[]).map((o) => (
                <button
                  key={o}
                  className={`chip${filter === o ? " active" : ""}`}
                  disabled={counts[o] === 0}
                  onClick={() => setFilter(o)}
                >
                  {OUTCOME_LABEL[o]} <span className="chip-count">{formatNumber(counts[o])}</span>
                </button>
              ))}
              <button className={`chip${filter === "all" ? " active" : ""}`} onClick={() => setFilter("all")}>
                {T.all} <span className="chip-count">{formatNumber(results.length)}</span>
              </button>
            </div>
          </div>
          {shown.length === 0 ? (
            <p className="muted">{filter === "problems" ? "No problems. All files were processed." : "No files."}</p>
          ) : (
            <div className="run-results">
              <table className="table">
                <thead>
                  <tr>
                    <th>Result</th>
                    <th>{T.path}</th>
                    <th>{T.action}</th>
                    <th>Details</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.slice(0, RESULT_LIMIT).map((r) => (
                    <tr key={r.key}>
                      <td className={`outcome outcome-${r.result}`}>{OUTCOME_LABEL[r.result]}</td>
                      <td className="path">{r.path}</td>
                      <td>{r.action}</td>
                      <td className="small">{r.message ?? ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {shown.length > RESULT_LIMIT ? (
                <p className="muted small">
                  Showing the first {formatNumber(RESULT_LIMIT)} of {formatNumber(shown.length)}.
                </p>
              ) : null}
            </div>
          )}
          <div className="card-actions">
            <button className="btn" disabled={counts.failed === 0 || busy} onClick={() => void retryFailed()}>
              Retry failed
            </button>
            <button className="btn" onClick={() => void rescan()}>
              Rescan and view differences
            </button>
            <button
              className="btn btn-primary"
              onClick={() => navigate(`/groups/${encodeURIComponent(job.groupId)}/differences`)}
            >
              {T.viewDifferences}
            </button>
          </div>
        </section>
      ) : null}
    </>
  );
}
