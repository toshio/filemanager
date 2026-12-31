// 差分の判定（要件 6.1〜6.3、6.5）。DB には触らず、読み込んだファイルの一覧だけから判定する。
//
// - 中身が同じかどうかは、サイズ・更新日時・ハッシュで決める（要件 6.2 の表）。ファイルの中身は読まない
// - 前回の同期状態（baseline）がなければ初回として扱い、「削除」「移動」は判定しない
// - 読めなかった・状態が不明な場所、削除の根拠にしない同期先（スキャン中、急な減少の確認待ち）で
//   ファイルがないことを、削除の根拠にしない（要件 6.5）
// - 一部だけを持つ同期先（partial）では、ないファイルは「持っていない」（not-kept）とし、配らず、削除の根拠にもしない（要件 4 の 7）
// - 元にする同期先の決まり（rules）に合うファイルは、その同期先の版を既定にする（要件 6.7）

import type {
  ActionOption,
  DiffCell,
  DiffLocation,
  DiffLocationState,
  DiffResult,
  DiffRow,
  DiffStatus,
  SourceRule,
} from "../../shared/types.ts";
import { ExcludeMatcher } from "../exclude.ts";

/** 更新日時がこれ以内の違いなら同じ時刻とみなす（要件 6.2） */
export const MTIME_TOLERANCE_MS = 2000;

export interface FileRec {
  key: string;
  path: string;
  size: number;
  mtimeMs: number;
  hash?: string | undefined;
  onlineOnly?: boolean;
}

export interface LocationInput {
  id: string;
  name: string;
  priority: number;
  state: DiffLocationState;
  warnings: string[];
  /** 判定に使う同期先のファイル（キー → 記録）。判定から外す同期先は undefined */
  files?: Map<string, FileRec>;
  /** 読めなかったディレクトリ（"dir/" の形のキー）。この中にないファイルは「不明」とする */
  unknownPrefixes: string[];
  /** 読めなかったファイルのキー */
  unreadableKeys: Set<string>;
  /** 削除の根拠にしない範囲（"dir/" の形のキー。"" は同期先全体） */
  noDeletePrefixes: string[];
  /** 除外パターンに当たって、files から外したファイル */
  excluded?: { files: number; bytes: number };
  /** 一部だけを持つ（送るだけ） */
  partial?: boolean;
}

export interface DiffInput {
  groupId: string;
  groupName: string;
  /** 優先順位の順 */
  locations: LocationInput[];
  /** 前回の同期状態。なければ初回 */
  baseline?: Map<string, FileRec> | undefined;
  /** 使った除外パターン（画面に出す） */
  excludePatterns?: readonly string[];
  /** 元にする同期先の決まり */
  rules?: readonly SourceRule[];
  /** マスタにする同期先の ID（要件 6.3 の 2） */
  primary?: string;
  now?: number;
}

type Relation = "same" | "likely" | "different" | "unknown";

/** 2 つの版の中身が同じか（要件 6.2 の表）。firstTime は「初回のみ」の行を使うか */
export function compareContent(
  a: { size: number; mtimeMs: number; hash?: string | undefined },
  b: { size: number; mtimeMs: number; hash?: string | undefined },
  firstTime: boolean,
): Relation {
  if (a.size !== b.size) return "different";
  if (a.hash && b.hash) return a.hash === b.hash ? "same" : "different";
  if (Math.abs(a.mtimeMs - b.mtimeMs) <= MTIME_TOLERANCE_MS) return "likely";
  if (firstTime) return "likely";
  return "unknown";
}

const isSame = (r: Relation) => r === "same" || r === "likely";

function underAny(key: string, prefixes: string[]): boolean {
  return prefixes.some((p) => p === "" || key.startsWith(p));
}

function names(locs: LocationInput[]): string {
  return locs.map((l) => l.name).join(", ");
}

interface Entry {
  loc: number;
  f: FileRec;
}

const SKIP: ActionOption = { id: "skip", kind: "skip", label: "Skip" };

/** 行に揃え方の選択肢と既定を付ける。表示用の action は既定の選択肢の表記にそろえる */
function withActions<T extends Omit<DiffRow, "options" | "defaultAction" | "action">>(
  row: T,
  options: ActionOption[],
  defaultId: string,
): T & Pick<DiffRow, "options" | "defaultAction" | "action"> {
  const def = options.find((o) => o.id === defaultId);
  if (!def) throw new Error(`Default action ${defaultId} is not among the options`);
  return { ...row, options, defaultAction: defaultId, action: def.label };
}

export function computeDiff(input: DiffInput): DiffResult {
  const locs = input.locations;
  const baseline = input.baseline;
  const firstTime = !baseline;
  const active = locs.map((l, i) => i).filter((i) => locs[i]!.files !== undefined);

  const isUnknown = (i: number, key: string) => {
    const l = locs[i]!;
    return l.unreadableKeys.has(key) || underAny(key, l.unknownPrefixes);
  };
  const deletionBasis = (i: number, key: string) => !locs[i]!.partial && !underAny(key, locs[i]!.noDeletePrefixes);
  const rules = (input.rules ?? []).map((r) => ({ ...r, matcher: new ExcludeMatcher([r.pattern]) }));
  const ruleFor = (key: string) => rules.find((r) => r.matcher.matches(key));
  /** マスタの同期先の番号。判定から外れていれば -1 */
  const primaryIdx = input.primary ? locs.findIndex((l) => l.id === input.primary && l.files !== undefined) : -1;

  const rows: DiffRow[] = [];
  const consumed = new Set<string>();

  // ---- 移動・名前変更（要件 6.1）。前回の同期状態があるときだけ ----
  if (baseline) {
    for (const row of detectMoves()) rows.push(row);
  }

  // ---- パスごとの判定 ----
  const keys = new Set<string>();
  for (const i of active) for (const k of locs[i]!.files!.keys()) keys.add(k);
  if (baseline) for (const k of baseline.keys()) keys.add(k);
  for (const key of keys) {
    if (consumed.has(key)) continue;
    const row = classify(key);
    if (row) rows.push(applyRule(row));
  }

  rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const counts: Record<DiffStatus, number> = {
    identical: 0,
    new: 0,
    deleted: 0,
    moved: 0,
    conflict: 0,
    "case-mismatch": 0,
    "needs-hash": 0,
  };
  const needsHash = { files: 0, bytes: 0 };
  let mtimeDrift = 0;
  let ruleRows = 0;
  for (const r of rows) {
    counts[r.status]++;
    if (r.rule && r.defaultAction.startsWith("copy:")) ruleRows++;
    if (r.status === "identical" && r.options.length > 0) mtimeDrift++;
    if (r.status === "needs-hash") {
      for (const c of r.cells) {
        if (c.unhashed && c.size !== undefined) {
          needsHash.files++;
          needsHash.bytes += c.size;
        }
      }
    }
  }
  const locations: DiffLocation[] = locs.map((l) => ({
    id: l.id,
    name: l.name,
    priority: l.priority,
    state: l.state,
    warnings: l.warnings,
    excludedFiles: l.excluded?.files ?? 0,
    ...(l.partial ? { partial: true } : {}),
  }));
  return {
    groupId: input.groupId,
    groupName: input.groupName,
    locations,
    hasBaseline: !!baseline,
    counts,
    rows,
    needsHash,
    mtimeDrift,
    ruleRows,
    excludePatterns: [...(input.excludePatterns ?? [])],
    computedAt: input.now ?? Date.now(),
  };

  // ------------------------------------------------------------------

  /** その版を配る選択肢（同期先ごとに 1 つ） */
  function copyOptions(es: Entry[], verb: string): ActionOption[] {
    const seen = new Set<number>();
    const out: ActionOption[] = [];
    for (const e of es) {
      if (seen.has(e.loc)) continue;
      seen.add(e.loc);
      const l = locs[e.loc]!;
      out.push({ id: `copy:${l.id}`, kind: "copy", label: `${verb} ${l.name}`, source: l.id });
    }
    return out;
  }
  function copyId(e: Entry): string {
    return `copy:${locs[e.loc]!.id}`;
  }

  function presentCell(f: FileRec, state: DiffCell["state"]): DiffCell {
    const c: DiffCell = { state, path: f.path, size: f.size, mtimeMs: f.mtimeMs };
    if (f.hash) c.hash = f.hash;
    else c.unhashed = true;
    if (f.onlineOnly) c.onlineOnly = true;
    return c;
  }

  function classify(key: string): DiffRow | undefined {
    const b = baseline?.get(key);
    const entries: Entry[] = [];
    const missing: number[] = [];
    const cells: DiffCell[] = locs.map(() => ({ state: "excluded" }));
    for (const i of active) {
      const f = locs[i]!.files!.get(key);
      if (f) entries.push({ loc: i, f });
      else if (locs[i]!.partial) cells[i] = { state: "not-kept" };
      else if (isUnknown(i, key)) cells[i] = { state: "unknown" };
      else {
        missing.push(i);
        cells[i] = { state: "missing" };
      }
    }
    // どこにもない（すべての同期先で消えた、または不明）なら差分にしない
    if (entries.length === 0) return undefined;

    // 中身ごとに分ける。比べられない組があれば「まだ決められない」
    const classes: Entry[][] = [];
    let undetermined = false;
    let likely = false;
    for (const e of entries) {
      let joined = false;
      let unknownSeen = false;
      for (const c of classes) {
        const r = compareContent(e.f, c[0]!.f, firstTime);
        if (isSame(r)) {
          if (r === "likely") likely = true;
          c.push(e);
          joined = true;
          break;
        }
        if (r === "unknown") unknownSeen = true;
      }
      if (!joined) {
        if (unknownSeen) undetermined = true;
        classes.push([e]);
      }
    }
    const differs = classes.length > 1 && !undetermined;
    if (entries.length > 1 && entries.some((e) => !e.f.hash)) likely = true;

    // セル: 中身が違えば ▲、最も新しい版に ★
    const newestMtime = Math.max(...entries.map((e) => e.f.mtimeMs));
    for (const e of entries) {
      let state: DiffCell["state"];
      if (differs) state = "different";
      else if (e.f.onlineOnly) state = "online-only";
      else if (!e.f.hash && entries.length > 1) state = "likely";
      else state = "present";
      cells[e.loc] = presentCell(e.f, state);
      if (differs && e.f.mtimeMs === newestMtime) cells[e.loc]!.newest = true;
    }
    classes.forEach((c, gi) => {
      for (const e of c) cells[e.loc]!.group = gi;
    });

    const top = entries[0]!;
    const base = {
      key,
      path: top.f.path,
      cells,
      ...(likely && !differs ? { likely: true } : {}),
    };
    const loc = (i: number) => locs[i]!;
    const entryLocs = (es: Entry[]) => es.map((e) => loc(e.loc));

    // ---- 一部の同期先にない ----
    if (missing.length > 0) {
      const basisMissing = missing.filter((i) => deletionBasis(i, key));
      if (b && basisMissing.length > 0) {
        // 前回の同期状態にあり、削除の根拠にできる同期先から消えた
        const changed = entries.filter((e) => !isSame(compareContent(e.f, b, false)));
        if (!differs && !undetermined && changed.length === 0) {
          return withActions(
            {
              ...base,
              path: b.path,
              status: "deleted",
              reason: `Deleted on ${names(basisMissing.map(loc))}`,
            },
            [{ id: "trash", kind: "trash", label: "Move to trash" }, ...copyOptions(entries, "Restore from"), SKIP],
            "trash",
          );
        }
        // 消えた同期先と、変更された同期先がある
        const src = pickNewest(changed.length > 0 ? changed : entries);
        return withActions(
          {
            ...base,
            status: "conflict",
            needsReview: true,
            reason: `Deleted on ${names(basisMissing.map(loc))}, but changed on ${names(entryLocs(changed.length > 0 ? changed : entries))}`,
          },
          [...copyOptions(entries, "Copy from"), { id: "trash", kind: "trash", label: "Move to trash everywhere" }, SKIP],
          copyId(src),
        );
      }
      if (b) {
        // 消えたのは削除の根拠にしない同期先だけ（スキャン中、急な減少の確認待ち）
        return withActions(
          {
            ...base,
            status: "new",
            needsReview: true,
            reason: `Missing on ${names(missing.map(loc))}, which is not used to detect deletions right now`,
          },
          [...copyOptions(entries, "Copy from"), SKIP],
          "skip",
        );
      }
      if (undetermined) return needsHashRow(base, entries);
      if (differs) return conflictRow(base, entries, classes, undefined);
      return withActions(
        { ...base, status: "new", reason: `Only on ${names(entryLocs(entries))}` },
        [...copyOptions(entries, "Copy from"), { id: "trash", kind: "trash", label: "Move to trash everywhere" }, SKIP],
        copyId(top),
      );
    }

    // ---- すべての同期先にある ----
    if (undetermined) return needsHashRow(base, entries);
    if (differs) return conflictRow(base, entries, classes, b);
    if (new Set(entries.map((e) => e.f.path)).size > 1) {
      const byName = new Map<string, Entry>();
      for (const e of entries) if (!byName.has(e.f.path)) byName.set(e.f.path, e);
      const renames: ActionOption[] = [...byName.values()].map((e) => ({
        id: `rename:${loc(e.loc).id}`,
        kind: "rename",
        label: `Rename to match ${loc(e.loc).name}`,
        source: loc(e.loc).id,
      }));
      return withActions(
        { ...base, status: "case-mismatch", reason: "Names differ only in uppercase and lowercase letters" },
        [...renames, SKIP],
        `rename:${loc(top.loc).id}`,
      );
    }
    const mtimes = entries.map((e) => e.f.mtimeMs);
    const drift = Math.max(...mtimes) - Math.min(...mtimes) > MTIME_TOLERANCE_MS;
    if (!drift) return { ...base, status: "identical", action: "─", options: [], defaultAction: "", reason: "" };
    // 中身は同じで更新日時だけが違う。更新日時だけを揃えられる（既定は最も古い日時。日時を保たずに
    // コピーされた版は新しい日時になりがちで、古いほうが元の日時である可能性が高いため）
    // ハッシュで確かめていない一致（推定一致）では揃えない
    if (likely) {
      return { ...base, status: "identical", action: "─", options: [], defaultAction: "", reason: "Likely the same content, different modified time. Compute hashes to set the modified time.", mtimeDrift: true };
    }
    // 2 秒以内の日時は同じとみなしてまとめ、まとまりごとに 1 つ（優先順位が最も高い同期先）を選択肢にする。
    // 既定は最も古いまとまりの代表。選択肢と既定を同じ代表から作り、食い違わないようにする
    const clusters: Entry[][] = [];
    for (const e of [...entries].sort((a, b) => a.f.mtimeMs - b.f.mtimeMs)) {
      const c = clusters.find((c) => Math.abs(c[0]!.f.mtimeMs - e.f.mtimeMs) <= MTIME_TOLERANCE_MS);
      if (c) c.push(e);
      else clusters.push([e]);
    }
    const reps = clusters.map((c) => c.reduce((a, e) => (e.loc < a.loc ? e : a)));
    const oldest = reps[0]!;
    const touches: ActionOption[] = [...reps]
      .sort((a, b) => a.loc - b.loc)
      .map((e) => ({
        id: `touch:${loc(e.loc).id}`,
        kind: "touch",
        label: `Set modified time from ${loc(e.loc).name}`,
        source: loc(e.loc).id,
      }));
    return {
      ...withActions(
        { ...base, status: "identical" as const, reason: `Same content, different modified time. ${loc(oldest.loc).name} has the oldest` },
        [...touches, SKIP],
        `touch:${loc(oldest.loc).id}`,
      ),
      mtimeDrift: true,
    };
  }

  /**
   * 元にする同期先の決まり（要件 6.7）。決まりに合うファイルの揃え方を決め直す
   * - 元の同期先にあり、ほかに「ない」「中身が違う・まだ決められない」同期先があれば、元の同期先からコピーする（既定）。
   *   サイズが同じで更新日時だけが違うものも、ハッシュを計算せずにコピーする（小さいファイルを想定）
   * - 元の同期先にないときは何もしない（ほかの同期先のものは残す）
   * - 元の同期先が判定から外れている（未接続など）ときは、既定を Skip にする
   */
  function applyRule(row: DiffRow): DiffRow {
    const rule = ruleFor(row.key);
    if (!rule) return row;
    const s = locs.findIndex((l) => l.id === rule.source);
    if (s < 0) return row;
    const src = locs[s]!;
    const about = `Rule: ${rule.pattern} comes from ${src.name}`;
    if (!src.files) {
      if (row.options.length === 0) return row;
      return { ...row, rule: rule.pattern, needsReview: false, defaultAction: "skip", action: SKIP.label, reason: `${src.name} is not available. ${about}` };
    }
    const sc = row.cells[s]!;
    if (sc.size === undefined) {
      return {
        ...row,
        status: "identical",
        rule: rule.pattern,
        needsReview: false,
        options: [],
        defaultAction: "",
        action: "─",
        reason: `Not on ${src.name}. Left as is. ${about}`,
      };
    }
    const needsCopy = active.some((i) => {
      if (i === s) return false;
      const c = row.cells[i]!;
      if (c.state === "missing") return true;
      return c.size !== undefined && (c.group !== sc.group || row.status === "needs-hash");
    });
    if (!needsCopy) return { ...row, rule: rule.pattern };
    const copy: ActionOption = { id: `copy:${src.id}`, kind: "copy", label: `Copy from ${src.name}`, source: src.id };
    return {
      ...row,
      status: row.status === "needs-hash" ? "conflict" : row.status,
      rule: rule.pattern,
      needsReview: false,
      options: [copy, ...row.options.filter((o) => o.id !== copy.id && o.kind !== "touch")],
      defaultAction: copy.id,
      action: copy.label,
      reason: about,
    };
  }

  function pickNewest(es: Entry[]): Entry {
    // 更新日時が最も新しいもの。同じなら優先順位が高いもの（es は優先順位の順）
    let best = es[0]!;
    for (const e of es) if (e.f.mtimeMs > best.f.mtimeMs + MTIME_TOLERANCE_MS) best = e;
    return best;
  }

  /** 「内容の不一致」の既定（要件 6.3） */
  function conflictRow(
    base: Omit<DiffRow, "status" | "action" | "reason" | "options" | "defaultAction">,
    entries: Entry[],
    classes: Entry[][],
    b: FileRec | undefined,
  ): DiffRow {
    const changed = b ? entries.filter((e) => !isSame(compareContent(e.f, b, false))) : [];
    const changedClasses = new Set(changed.map((e) => classes.findIndex((c) => c.includes(e))));
    const onlyOneChanged = changed.length > 0 && changedClasses.size === 1;
    const who = (es: Entry[]) => `${names(es.map((e) => locs[e.loc]!))} ${es.length === 1 ? "has" : "have"}`;

    // マスタが決めてあり、その同期先に版があれば、いつもマスタの版を既定にする（要件 6.3 の 3）。
    // ほかの同期先だけで変わった、またはマスタより新しい版があるときは「要確認」にする（その編集を上書きしてしまうため）
    const primary = entries.find((e) => e.loc === primaryIdx);
    if (primary) {
      const pname = locs[primary.loc]!.name;
      const othersChanged = onlyOneChanged && !changed.includes(primary) ? changed : [];
      const newer = entries.filter((e) => e.f.mtimeMs > primary.f.mtimeMs + MTIME_TOLERANCE_MS);
      let reason = `${pname} is the primary location`;
      if (othersChanged.length > 0) reason += `, but only ${who(othersChanged)} changed since the last sync`;
      else if (newer.length > 0) reason += `, but ${who(newer)} a newer version`;
      return withActions(
        {
          ...base,
          status: "conflict",
          ...(othersChanged.length > 0 || newer.length > 0 ? { needsReview: true } : {}),
          reason,
        },
        [...copyOptions(entries, "Copy from"), SKIP],
        copyId(primary),
      );
    }
    if (onlyOneChanged) {
      return withActions(
        { ...base, status: "conflict", reason: `Only ${who(changed)} changed since the last sync` },
        [...copyOptions(entries, "Copy from"), SKIP],
        copyId(changed[0]!),
      );
    }
    const src = pickNewest(entries);
    return withActions(
      { ...base, status: "conflict", needsReview: true, reason: `${locs[src.loc]!.name} has the newest version` },
      [...copyOptions(entries, "Copy from"), SKIP],
      copyId(src),
    );
  }

  /**
   * 「未確認」。既定は Skip（ハッシュを計算すると、ほかの状態に変わる）。
   * 比べずに版を決めたいときのために「Copy from」も選べる。中身が同じか分からない同期先は上書きし、元の版は退避する
   */
  function needsHashRow(
    base: Omit<DiffRow, "status" | "action" | "reason" | "options" | "defaultAction">,
    entries: Entry[],
  ): DiffRow {
    return withActions(
      { ...base, status: "needs-hash", reason: "Same size but different modified time. Compute hashes to compare." },
      [...copyOptions(entries, "Copy from"), SKIP],
      "skip",
    );
  }

  /**
   * 移動・名前変更を見つける。ある同期先で、前回の同期状態にあったファイルが消え、
   * 同じ中身（同じサイズで、ハッシュが同じ、またはハッシュがなく更新日時が同じ）の新しいファイルが 1 つだけある場合。
   * ほかの同期先には元のパスに変わらずにあり、移動後のパスにはないことを条件にする。
   */
  function detectMoves(): DiffRow[] {
    const strictSame = (f: FileRec, b: FileRec) =>
      f.size === b.size &&
      (f.hash && b.hash ? f.hash === b.hash : Math.abs(f.mtimeMs - b.mtimeMs) <= MTIME_TOLERANCE_MS);
    const pairs = new Map<string, { from: string; to: string; locs: number[] }>();
    for (const i of active) {
      const files = locs[i]!.files!;
      const bySize = new Map<number, FileRec[]>();
      for (const f of files.values()) {
        if (baseline!.has(f.key)) continue;
        const list = bySize.get(f.size);
        if (list) list.push(f);
        else bySize.set(f.size, [f]);
      }
      for (const [gk, b] of baseline!) {
        if (files.has(gk) || isUnknown(i, gk) || !deletionBasis(i, gk)) continue;
        const cands = (bySize.get(b.size) ?? []).filter((f) => strictSame(f, b));
        if (cands.length !== 1) continue;
        const id = `${gk}\u0000${cands[0]!.key}`;
        const p = pairs.get(id);
        if (p) p.locs.push(i);
        else pairs.set(id, { from: gk, to: cands[0]!.key, locs: [i] });
      }
    }
    const out: DiffRow[] = [];
    for (const p of pairs.values()) {
      if (consumed.has(p.from) || consumed.has(p.to)) continue;
      const b = baseline!.get(p.from)!;
      // 一部だけを持つ同期先で、移動前も移動後も持っていないものは関係しない
      const notKept = active.filter(
        (i) => !p.locs.includes(i) && locs[i]!.partial && !locs[i]!.files!.has(p.from) && !locs[i]!.files!.has(p.to),
      );
      const others = active.filter((i) => !p.locs.includes(i) && !notKept.includes(i));
      if (others.length === 0) continue; // すべての同期先で移動済みなら、揃えることはない
      const ok = others.every((o) => {
        const f = locs[o]!.files!;
        const old = f.get(p.from);
        return old !== undefined && isSame(compareContent(old, b, false)) && !f.has(p.to);
      });
      if (!ok) continue;
      const cells: DiffCell[] = locs.map(() => ({ state: "excluded" }));
      for (const i of p.locs) cells[i] = { ...presentCell(locs[i]!.files!.get(p.to)!, "moved") };
      for (const o of others) cells[o] = presentCell(locs[o]!.files!.get(p.from)!, "present");
      for (const o of notKept) cells[o] = { state: "not-kept" };
      const movedTo = locs[p.locs[0]!]!.files!.get(p.to)!;
      out.push(
        withActions(
          {
            key: p.to,
            path: movedTo.path,
            fromPath: b.path,
            status: "moved",
            cells,
            reason: `Moved on ${names(p.locs.map((i) => locs[i]!))}`,
          },
          [
            { id: "move", kind: "move", label: "Apply move" },
            { id: "keep-both", kind: "keep-both", label: "Keep both" },
            SKIP,
          ],
          "move",
        ),
      );
      consumed.add(p.from);
      consumed.add(p.to);
    }
    return out;
  }
}
