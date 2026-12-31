// OneDrive のファイルを「オンラインのみ」に戻す（エクスプローラーの「空き容量を増やす」と同じ）。
// WSL から Windows の attrib.exe を呼び、`attrib +U -P <ファイル>` を実行する。
// - +U: オンラインのみにする（Unpinned）、-P: 「常にこのデバイスに保持する」を外す
// - 2026-11-28 に実機で、読んでダウンロードされたファイルの使用ブロック数が 0 に戻ることを確認した（要件 12）
// - 戻す処理は OneDrive が裏で行うので、呼んだ直後はまだ使用ブロック数が 0 でないことがある

import fs from "node:fs";
import { execFile } from "node:child_process";

export const ATTRIB_EXE = "/mnt/c/Windows/System32/attrib.exe";
const TIMEOUT_MS = 30_000;

/** ファイルの絶対パスを受け取り、オンラインのみに戻す。戻せなければ例外 */
export type FreeUpSpace = (abs: string) => Promise<void>;

/** /mnt/c/Users/x/OneDrive/a.jpg → C:\Users\x\OneDrive\a.jpg。Windows 側のドライブでなければ undefined */
export function toWindowsPath(abs: string): string | undefined {
  const m = /^\/mnt\/([a-zA-Z])(\/.*)?$/.exec(abs);
  if (!m) return undefined;
  return `${m[1]!.toUpperCase()}:${(m[2] ?? "/").replaceAll("/", "\\")}`;
}

/** attrib.exe を使う実装。呼べない環境（コンテナの中など）では undefined */
export function systemFreeUpSpace(attrib = ATTRIB_EXE): FreeUpSpace | undefined {
  try {
    fs.accessSync(attrib, fs.constants.X_OK);
  } catch {
    return undefined;
  }
  return (abs) =>
    new Promise((resolve, reject) => {
      const win = toWindowsPath(abs);
      if (!win) {
        reject(new Error("Not on a Windows drive"));
        return;
      }
      execFile(attrib, ["+U", "-P", win], { timeout: TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
        // attrib は失敗しても終了コードが 0 のことがある。成功したときは何も出力しない
        const out = `${stdout}${stderr}`.trim();
        if (err) reject(new Error(`attrib failed: ${out || err.message}`));
        else if (out) reject(new Error(`attrib: ${out}`));
        else resolve();
      });
    });
}
