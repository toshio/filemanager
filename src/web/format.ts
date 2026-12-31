// 画面での数値・日付の書き方（docs/ui.md 第 1 節の 2）

const nf = new Intl.NumberFormat("en-US");

/** 52310 → "52,310" */
export function formatNumber(n: number): string {
  return nf.format(n);
}

/** バイト数 → "412 GB" など（1024 区切り） */
export function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const digits = i === 0 || v >= 100 ? 0 : 1;
  return `${v.toFixed(digits)} ${units[i]}`;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** → "2026-11-22 21:05" */
export function formatDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 秒まで → "2026-11-22 21:05:09"（ファイルの更新日時を比べるとき） */
export function formatDateTime(ms: number): string {
  return `${formatDate(ms)}:${pad(new Date(ms).getSeconds())}`;
}

/** → "45 s"、"4 min"、"1 h 5 min" */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** 0〜1 → "42%" */
export function formatPercent(ratio: number): string {
  return `${Math.floor(ratio * 100)}%`;
}
