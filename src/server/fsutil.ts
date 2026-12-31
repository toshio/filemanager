// ファイル操作の補助。WSL から Windows 側のドライブ（drvfs）を扱うときの癖を吸収する。

import fs from "node:fs";

const CHUNK_SIZE = 1024 * 1024;

/**
 * ファイルの中身だけをコピーする（権限などの属性は写さない）。
 *
 * fs.copyFileSync は内部でコピー先に fchmod を行う。Google ドライブ（パソコン版）の
 * 仮想ドライブなど一部の Windows 側ドライブでは、これが EPERM で失敗するため、
 * 読み書きを自前で行う。
 */
export function copyFileContents(src: string, dest: string): void {
  const srcFd = fs.openSync(src, "r");
  try {
    const destFd = fs.openSync(dest, "w");
    try {
      const buf = Buffer.allocUnsafe(CHUNK_SIZE);
      for (;;) {
        const n = fs.readSync(srcFd, buf, 0, CHUNK_SIZE, null);
        if (n === 0) break;
        let off = 0;
        while (off < n) off += fs.writeSync(destFd, buf, off, n - off);
      }
    } finally {
      fs.closeSync(destFd);
    }
  } finally {
    fs.closeSync(srcFd);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 名前の変更。クラウドの同期アプリがファイルを開いていると一時的に失敗するので、何度かやり直す
 */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  const delays = [100, 300, 1000, 2000, 4000];
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      const retriable = code === "EBUSY" || code === "EACCES" || code === "EPERM";
      if (!retriable || i >= delays.length) throw e;
      await sleep(delays[i]!);
    }
  }
}
