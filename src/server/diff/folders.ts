// 差分の画面のフォルダーの階層（docs/ui.md S3）。あるフォルダーの直下のフォルダーを、同期先をまとめて返す。
// - ディスクにあるもの（接続中の同期先を 1 階層だけ読む）と、同期先の記録にあるものを合わせる
// - 記録にないフォルダー（作ったばかりで、まだスキャンしていない）は scanned: false にする
// - 常に除外するもの（退避フォルダーなど）は出さない

import fs from "node:fs";
import path from "node:path";
import type { GroupFolder } from "../../shared/types.ts";
import { UserError } from "../errors.ts";
import { isAlwaysExcluded, pathKey } from "../paths.ts";
import { isValidScanFolder } from "../scan/scanner.ts";
import type { PlanContext } from "../sync/plan.ts";

export function listGroupFolders(ctx: PlanContext, rel: string): GroupFolder[] {
  if (rel !== "" && !isValidScanFolder(rel)) throw new UserError("Invalid folder name");
  const parentKey = rel === "" ? "" : `${pathKey(rel)}/`;
  const byKey = new Map<string, GroupFolder>();
  const add = (name: string) => {
    const p = rel === "" ? name : `${rel}/${name}`;
    const key = pathKey(p);
    if (byKey.has(key) || isAlwaysExcluded(p)) return;
    byKey.set(key, { name, path: p, scanned: ctx.folders.has(key) });
  };
  // 記録にあるもの（直下だけ）
  for (const [key, display] of ctx.folders) {
    if (!key.startsWith(parentKey)) continue;
    const rest = key.slice(parentKey.length);
    if (rest === "" || rest.includes("/")) continue;
    add(display.slice(display.lastIndexOf("/") + 1));
  }
  // ディスクにあるもの
  ctx.diff.locations.forEach((l, i) => {
    if (l.state === "not-connected") return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(ctx.roots[i]!, rel), { withFileTypes: true });
    } catch {
      return; // この同期先にはない、または読めない
    }
    for (const e of entries) if (e.isDirectory() && !e.isSymbolicLink()) add(e.name);
  });
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}
