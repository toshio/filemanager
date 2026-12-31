// Windows のエクスプローラーで、同期先のファイルやフォルダーを開く（docs/ui.md S3「Show in Explorer」）。
// サーバーは同じ PC の WSL で動くので、WSL から Windows の explorer.exe を直接起動する。
// - ファイルがあれば、そのファイルを選んだ状態でフォルダーを開く（explorer.exe /select, "C:\...\a.jpg"）
// - ファイルがなければ、あるはずのフォルダー（なければ、あるところまで親をたどったフォルダー）を開く
// - 開くのは同期先のルートの中だけ。パスは差分の判定結果から決め、画面から受け取ったパスは使わない
// - explorer.exe は成功しても終了コードが 1 になることがあるので、終了コードだけでは失敗にしない。
//   起動できなかったとき、または 0 以外で終わり何か出力したとき（WSL から Windows の exe を呼べないと
//   "<3>WSL (...) ERROR: ..." を出して 1 で終わる）を失敗にする。結果はサーバーのログに出す

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { toWindowsPath } from "./hash/freeUpSpace.ts";
import { UserError } from "./errors.ts";

export const EXPLORER_EXE = "/mnt/c/Windows/explorer.exe";

export interface ExplorerTarget {
  /** 開く対象の絶対パス（WSL 側） */
  abs: string;
  /** true: ファイルを選んだ状態で開く。false: フォルダーを開く */
  select: boolean;
}

/** エクスプローラーで開く。起動できなければ例外。呼べない環境（コンテナの中など）では undefined */
export type OpenInExplorer = (target: ExplorerTarget) => Promise<void>;

/** 終了を待つ時間。explorer.exe はふつうすぐに終わる。待ちきれなくても失敗にはしない */
const EXIT_WAIT_MS = 5000;

export function systemExplorer(exe = EXPLORER_EXE): OpenInExplorer | undefined {
  try {
    fs.accessSync(exe, fs.constants.X_OK);
  } catch {
    return undefined;
  }
  return async ({ abs, select }) => {
    const win = toWindowsPath(abs);
    if (!win) throw new UserError("This location is not on a Windows drive, so it cannot be opened in Explorer");
    // "/select," と パスを別の引数にする。WSL がスペースを含むパスを "..." で囲んで渡す
    const args = select ? ["/select,", win] : [win];
    const shown = `explorer.exe ${args.map((a) => JSON.stringify(a)).join(" ")}`;
    await new Promise<void>((resolve, reject) => {
      let out = "";
      const child = spawn(exe, args, { detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: false });
      child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr?.on("data", (d: Buffer) => (out += d.toString()));
      const timer = setTimeout(() => {
        console.log(
          `[explorer] ${shown}: started (still running after ${EXIT_WAIT_MS / 1000} s).` +
            ` If Explorer does not open, WSL may not be able to run Windows programs. Run "wsl --shutdown" on Windows and open WSL again.`,
        );
        child.unref();
        resolve();
      }, EXIT_WAIT_MS);
      child.on("error", (e: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        console.error(`[explorer] ${shown}: could not start (${e.code ?? e.message})`);
        reject(new UserError(`Could not start Explorer (${e.code ?? e.message}). See the server log for details.`, 500));
      });
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        const detail = out.trim() ? `, output: ${out.trim()}` : "";
        console.log(`[explorer] ${shown}: exit ${code ?? signal}${detail}`);
        if (code !== 0 && out.trim()) {
          reject(new UserError(`Could not start Explorer: ${out.trim().split("\n")[0]!.slice(0, 300)}`, 500));
        } else resolve();
      });
    });
  };
}

/**
 * 同期先のルートと、開きたいファイルの相対パスから、開く対象を決める。
 * ファイルがあればそれを選び、なければ、ルートの中で実在するいちばん近いフォルダーを開く
 */
export function explorerTarget(root: string, relPath: string): ExplorerTarget {
  const r = path.resolve(root);
  let st: fs.Stats;
  try {
    st = fs.statSync(r);
  } catch {
    throw new UserError("The location's folder is not available. Check that the drive is connected.", 409);
  }
  if (!st.isDirectory()) throw new UserError("The location's folder is not available", 409);
  const abs = path.resolve(r, relPath);
  if (abs !== r && !abs.startsWith(r + path.sep)) throw new UserError("Invalid path", 400);
  try {
    if (fs.lstatSync(abs).isFile()) return { abs, select: true };
  } catch {
    // ないので、フォルダーを開く
  }
  let dir = path.dirname(abs);
  while (dir !== r && dir.startsWith(r + path.sep)) {
    try {
      if (fs.statSync(dir).isDirectory()) return { abs: dir, select: false };
    } catch {
      // 親へ
    }
    dir = path.dirname(dir);
  }
  return { abs: r, select: false };
}
