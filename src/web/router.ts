// ハッシュ（#/...）を使った簡単な画面の切り替え

import { useEffect, useState } from "react";

function current(): string {
  const h = window.location.hash.replace(/^#/, "");
  return h === "" ? "/" : h;
}

/** 今の画面のパス（例: "/groups/abc"） */
export function useRoute(): string {
  const [route, setRoute] = useState(current);
  useEffect(() => {
    const onChange = () => setRoute(current());
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}

export function navigate(to: string): void {
  window.location.hash = to;
}

/** パターン（例: "/groups/:id"）に合えば、パラメーターを返す */
export function matchRoute(pattern: string, route: string): Record<string, string> | undefined {
  const keys: string[] = [];
  const re = new RegExp(
    "^" + pattern.replace(/:([A-Za-z]+)/g, (_, k: string) => (keys.push(k), "([^/]+)")) + "$",
  );
  const m = re.exec(route);
  if (!m) return undefined;
  const params: Record<string, string> = {};
  keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]!)));
  return params;
}
