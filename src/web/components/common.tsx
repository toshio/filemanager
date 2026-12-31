// 画面の共通部品

import type { ReactNode } from "react";
import type { ConnectionState } from "../../shared/types.ts";
import { CONNECTION_LABEL } from "../terms.ts";

/** 接続状態。色だけでなく記号と文字でも示す（docs/ui.md 第 1 節の 4） */
export function ConnectionBadge({ state, message }: { state: ConnectionState; message?: string | undefined }) {
  const ok = state === "connected";
  return (
    <span className={`badge ${ok ? "badge-ok" : "badge-off"}`} title={message}>
      {ok ? "●" : "○"} {CONNECTION_LABEL[state]}
    </span>
  );
}

export function ErrorBox({ message }: { message: string | undefined }) {
  if (!message) return null;
  return (
    <div className="alert alert-error" role="alert">
      {message}
    </div>
  );
}

export function PageHeader({ title, actions }: { title: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-header">
      <h1>{title}</h1>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </header>
  );
}

export function Loading() {
  return <p className="muted">Loading...</p>;
}
