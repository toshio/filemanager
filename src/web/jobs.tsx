// 裏で動く処理の表示（docs/ui.md 第 4 節）
// - JobsProvider: サーバーの処理の一覧を定期的に読み、どの画面からも使えるようにする
// - Activity: 画面上部の処理中の表示。押すと一覧が開き、進み具合と「Cancel」を見られる
// - Toasts: 処理が終わったら右下に知らせる。失敗したときは閉じるまで残す

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { JobInfo } from "../shared/types.ts";
import { api, errorMessage } from "./api.ts";
import { formatBytes, formatNumber, formatPercent } from "./format.ts";
import { T } from "./terms.ts";

const POLL_BUSY_MS = 1000;
const POLL_IDLE_MS = 5000;
const TOAST_MS = 6000;

interface Toast {
  id: string;
  kind: "ok" | "warn" | "error";
  text: string;
  detail?: string;
}

interface JobsValue {
  jobs: JobInfo[];
  /** 処理が終わるたびに増える。画面はこれを見て読み直す */
  finishedTick: number;
  /** すぐに読み直す（処理を始めた直後など） */
  refresh: () => void;
  /** 同期先で実行中の処理（フォルダー単位のスキャン、同期を含む） */
  runningFor: (locationId: string) => JobInfo | undefined;
  /** 処理を始める API を呼び、失敗したら知らせる */
  start: (fn: () => Promise<unknown>) => Promise<void>;
}

const JobsContext = createContext<JobsValue | undefined>(undefined);

export function useJobs(): JobsValue {
  const v = useContext(JobsContext);
  if (!v) throw new Error("useJobs must be used inside JobsProvider");
  return v;
}

/** 進み具合の割合（0〜1）。わからないときは undefined */
export function progressRatio(j: JobInfo): number | undefined {
  if (j.kind === "hash") {
    const p = j.progress;
    if (p.phase === "saving") return 1;
    if (p.bytesTotal > 0) return Math.min(1, p.bytesDone / p.bytesTotal);
    return p.filesTotal > 0 ? p.filesDone / p.filesTotal : undefined;
  }
  if (j.kind === "sync") {
    const p = j.progress;
    if (p.phase === "saving") return 1;
    // 容量があれば容量で、なければ件数で
    if (p.bytesTotal > 0) return Math.min(1, p.bytesDone / p.bytesTotal);
    return p.itemsTotal > 0 ? p.itemsDone / p.itemsTotal : undefined;
  }
  const p = j.progress;
  if (p.phase === "listing") {
    return p.expectedFiles ? Math.min(0.99, p.filesFound / Math.max(1, p.expectedFiles)) : undefined;
  }
  if (p.phase === "hashing") return p.bytesToHash > 0 ? Math.min(1, p.bytesHashed / p.bytesToHash) : undefined;
  if (p.phase === "saving") return 1;
  return undefined;
}

export function describeProgress(j: JobInfo): string {
  if (j.kind === "hash") {
    const p = j.progress;
    if (p.phase === "starting") return "Starting...";
    if (p.phase === "saving") return "Saving the database...";
    return `Hashing: ${formatNumber(p.filesDone)} / ${formatNumber(p.filesTotal)} files (${formatBytes(p.bytesDone)} / ${formatBytes(p.bytesTotal)})`;
  }
  if (j.kind === "sync") {
    const p = j.progress;
    if (p.phase === "starting") return "Starting...";
    if (p.phase === "saving") return "Saving the databases...";
    return `${formatNumber(p.itemsDone)} / ${formatNumber(p.itemsTotal)} files · ${formatBytes(p.bytesDone)} / ${formatBytes(p.bytesTotal)}`;
  }
  const p = j.progress;
  switch (p.phase) {
    case "starting":
      return "Starting...";
    case "listing":
      return `Listing files: ${formatNumber(p.filesFound)} files (${formatBytes(p.bytesFound)})`;
    case "hashing":
      return `Hashing: ${formatNumber(p.filesHashed)} / ${formatNumber(p.filesToHash)} files (${formatBytes(p.bytesHashed)} / ${formatBytes(p.bytesToHash)})`;
    case "saving":
      return "Saving the database...";
  }
}

/** "Photos / OneDrive"、フォルダー単位なら "Photos / OneDrive / 2024"、同期なら "Photos" */
export function jobTarget(j: JobInfo): string {
  if (j.kind === "sync" || j.kind === "hash") return j.groupName;
  return `${j.groupName} / ${j.locationName}${j.folder !== undefined ? ` / ${j.folder}` : ""}`;
}

const VERB: Record<JobInfo["kind"], string> = { scan: "Scanning", sync: "Syncing", hash: "Hashing" };
const NOUN: Record<JobInfo["kind"], string> = { scan: "Scan", sync: "Sync", hash: "Hashing" };

/** "Scanning Photos / OneDrive 42%"、"Syncing Photos 58%" */
function jobTitle(j: JobInfo): string {
  const ratio = progressRatio(j);
  return `${VERB[j.kind]} ${jobTarget(j)}${ratio !== undefined ? ` ${formatPercent(ratio)}` : ""}`;
}

function finishedToast(j: JobInfo): Toast {
  const where = jobTarget(j);
  const what = NOUN[j.kind];
  if (j.state === "completed") {
    const problems =
      j.kind === "sync"
        ? j.progress.failed + j.progress.needsRescan > 0
        : j.kind === "hash"
          ? j.progress.failed + j.progress.changed + j.progress.freeFailed > 0
          : !!j.message;
    if (j.kind === "sync" || j.kind === "hash") {
      return { id: j.id, kind: problems ? "warn" : "ok", text: `${what} completed: ${where}`, ...(j.message ? { detail: j.message } : {}) };
    }
    return problems
      ? { id: j.id, kind: "warn", text: `${what} completed: ${where}`, ...(j.message ? { detail: j.message } : {}) }
      : { id: j.id, kind: "ok", text: `${what} completed: ${where}` };
  }
  if (j.state === "cancelled") {
    return { id: j.id, kind: "ok", text: `${what} cancelled: ${where}`, ...(j.message ? { detail: j.message } : {}) };
  }
  return { id: j.id, kind: "error", text: `${what} failed: ${where}`, ...(j.message ? { detail: j.message } : {}) };
}

export function JobsProvider({ children }: { children: ReactNode }) {
  const [jobs, setJobs] = useState<JobInfo[]>([]);
  const [finishedTick, setFinishedTick] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  /** 前回読んだときの状態（running から変わったものを「終わった」と知らせる） */
  const known = useRef(new Map<string, JobInfo["state"]>());
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const addToast = useCallback((t: Toast) => {
    setToasts((ts) => [...ts.filter((x) => x.id !== t.id), t]);
    if (t.kind === "ok") setTimeout(() => setToasts((ts) => ts.filter((x) => x.id !== t.id)), TOAST_MS);
  }, []);

  const poll = useCallback(async () => {
    clearTimeout(timer.current);
    let list: JobInfo[] | undefined;
    try {
      list = await api.jobs();
    } catch {
      // サーバーが止まっているときなどは、次の読み込みでやり直す
    }
    if (list) {
      let finished = false;
      for (const j of list) {
        const before = known.current.get(j.id);
        if (before === "running" && j.state !== "running") {
          finished = true;
          addToast(finishedToast(j));
        }
        known.current.set(j.id, j.state);
      }
      setJobs(list);
      if (finished) setFinishedTick((t) => t + 1);
    }
    const busy = list?.some((j) => j.state === "running") ?? false;
    timer.current = setTimeout(() => void poll(), busy ? POLL_BUSY_MS : POLL_IDLE_MS);
  }, [addToast]);

  useEffect(() => {
    void poll();
    return () => clearTimeout(timer.current);
  }, [poll]);

  const refresh = useCallback(() => void poll(), [poll]);

  const runningFor = useCallback(
    (locationId: string) =>
      jobs.find(
        (j) =>
          j.state === "running" &&
          (j.kind === "scan" ? j.locationId === locationId : j.locationIds.includes(locationId)),
      ),
    [jobs],
  );

  const start = useCallback(
    async (fn: () => Promise<unknown>) => {
      try {
        const r = await fn();
        // 「Scan all」で飛ばした同期先があれば知らせる
        const skipped = (r as { skipped?: { name: string; reason: string }[] } | undefined)?.skipped;
        if (skipped && skipped.length > 0) {
          addToast({
            id: `skipped-${Date.now()}`,
            kind: "warn",
            text: "Some locations were not scanned",
            detail: skipped.map((s) => `${s.name}: ${s.reason}`).join(" / "),
          });
        }
      } catch (e) {
        addToast({ id: `error-${Date.now()}`, kind: "error", text: "Cannot start the scan", detail: errorMessage(e) });
      }
      void poll();
    },
    [addToast, poll],
  );

  return (
    <JobsContext.Provider value={{ jobs, finishedTick, refresh, runningFor, start }}>
      {children}
      <Toasts toasts={toasts} onClose={(id) => setToasts((ts) => ts.filter((t) => t.id !== id))} />
    </JobsContext.Provider>
  );
}

function Toasts({ toasts, onClose }: { toasts: Toast[]; onClose: (id: string) => void }) {
  if (toasts.length === 0) return null;
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`} role={t.kind === "error" ? "alert" : "status"}>
          <div>
            <strong>
              {t.kind === "ok" ? "✓ " : t.kind === "warn" ? "⚠ " : "✕ "}
              {t.text}
            </strong>
            {t.detail ? <div className="toast-detail">{t.detail}</div> : null}
          </div>
          <button className="btn btn-small" onClick={() => onClose(t.id)} aria-label="Close">
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

/** 進み具合の棒と説明 */
export function JobProgress({ job }: { job: JobInfo }) {
  const ratio = progressRatio(job);
  const current = job.kind === "sync" ? job.progress.current : job.progress.currentPath;
  const problems =
    job.kind === "hash"
      ? [
          job.progress.failed > 0 ? `${formatNumber(job.progress.failed)} unreadable` : "",
          job.progress.changed > 0 ? `${formatNumber(job.progress.changed)} changed` : "",
          job.progress.freed > 0 ? `${formatNumber(job.progress.freed)} set back to online-only` : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : job.kind === "sync"
      ? [
          job.progress.failed > 0 ? `${formatNumber(job.progress.failed)} failed` : "",
          job.progress.needsRescan > 0 ? `${formatNumber(job.progress.needsRescan)} need rescan` : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : job.progress.unreadable > 0
        ? `${formatNumber(job.progress.unreadable)} unreadable`
        : "";
  return (
    <div className="job-progress">
      <div className="progress-bar" aria-hidden="true">
        <div
          className={`progress-fill${ratio === undefined ? " progress-indeterminate" : ""}`}
          style={ratio === undefined ? undefined : { width: `${ratio * 100}%` }}
        />
      </div>
      <div className="muted small">
        {describeProgress(job)}
        {problems ? ` · ${problems}` : ""}
      </div>
      {current ? (
        <div className="muted small path ellipsis" title={current}>
          {current}
        </div>
      ) : null}
    </div>
  );
}

const STATE_LABEL: Record<JobInfo["state"], string> = {
  running: "Running",
  completed: "Completed",
  cancelled: "Cancelled",
  failed: "Failed",
};

/** 画面上部の処理中の表示 */
export function Activity() {
  const { jobs, refresh } = useJobs();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const running = jobs.filter((j) => j.state === "running");

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const summary =
    running.length === 0 ? T.noActivity : running.length === 1 ? jobTitle(running[0]!) : `${running.length} tasks running`;

  return (
    <div className="activity" ref={ref}>
      <button
        className={`activity-button${running.length > 0 ? " busy" : ""}`}
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-live="polite"
      >
        {running.length > 0 ? <span className="spinner" aria-hidden="true" /> : null}
        {summary}
      </button>
      {open ? (
        <div className="activity-panel">
          <h2>{T.activity}</h2>
          {jobs.length === 0 ? <p className="muted">No recent tasks.</p> : null}
          {[...jobs].reverse().map((j) => (
            <div key={j.id} className="activity-item">
              <div className="activity-item-head">
                <strong>
                  {j.kind === "sync" ? (
                    <a href={`#/runs/${encodeURIComponent(j.id)}`} onClick={() => setOpen(false)}>
                      Sync: {jobTarget(j)}
                    </a>
                  ) : (
                    <>
                      {NOUN[j.kind]}: {jobTarget(j)}
                    </>
                  )}
                </strong>
                {j.state === "running" ? (
                  <button
                    className="btn btn-small"
                    onClick={() => void api.cancelJob(j.id).finally(refresh)}
                  >
                    {T.cancel}
                  </button>
                ) : (
                  <span className={`job-state job-${j.state}`}>{STATE_LABEL[j.state]}</span>
                )}
              </div>
              {j.state === "running" ? <JobProgress job={j} /> : null}
              {j.state !== "running" && j.message ? <div className="muted small">{j.message}</div> : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** 処理が始まった・終わったときに reload を呼ぶ（ファイル数や「実行中」の表示を最新にする） */
export function useReloadOnJobChange(reload: () => void): void {
  const { finishedTick, jobs } = useJobs();
  const running = jobs
    .filter((j) => j.state === "running")
    .map((j) => j.id)
    .join(",");
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    reload();
  }, [finishedTick, running]);
}
