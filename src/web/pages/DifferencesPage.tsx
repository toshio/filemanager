// S3. Differences と S4. File details（docs/ui.md 5 章 S3・S4）
// 行ごとに揃え方を選び（既定は判定した揃え方）、チェックを付けた行だけを Review（S5）を通して実行する。
// フォルダー単位でまとめて揃え方を選ぶ操作は、まだ作っていない（子フォルダーごとに判断が要るため、方法を検討中）。

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ActionKind, DiffCell, DiffLocation, DiffResult, DiffRow, DiffStatus, GroupFolder } from "../../shared/types.ts";
import { api } from "../api.ts";
import { ErrorBox, Loading, PageHeader } from "../components/common.tsx";
import { formatBytes, formatDate, formatDateTime, formatNumber } from "../format.ts";
import { useAsync } from "../hooks.ts";
import { useJobs, useReloadOnJobChange } from "../jobs.tsx";
import { isScanningFolder, ScanFolderButton, TreeScanButton, useRunningScans } from "../components/scan.tsx";
import { HashDialog } from "./HashDialog.tsx";
import { CompareDialog } from "./CompareDialog.tsx";
import { ReviewDialog } from "./ReviewDialog.tsx";
import { navigate } from "../router.ts";
import { CELL_LABEL, STATUS_LABEL, T } from "../terms.ts";

const ROW_HEIGHT = 30;
const ROW_HEIGHT_WITH_REASON = 48;
const OVERSCAN = 10;
const MTIME_TOLERANCE_MS = 2000;
const STATUS_ORDER: DiffStatus[] = ["new", "deleted", "moved", "conflict", "case-mismatch", "needs-hash"];

type StatusFilter = "all" | DiffStatus;

export function DifferencesPage({ groupId }: { groupId: string }) {
  const [showIdentical, setShowIdentical] = useState(false);
  const diff = useAsync(() => api.differences(groupId, showIdentical), [groupId, showIdentical]);
  useReloadOnJobChange(diff.reload);

  const [status, setStatus] = useState<StatusFilter>("all");
  const [notHashedOnly, setNotHashedOnly] = useState(false);
  /** 更新日時だけが違う一致の行だけに絞る */
  const [timeOnly, setTimeOnly] = useState(false);
  const [showReasons, setShowReasons] = useState(true);
  const [query, setQuery] = useState("");
  const [folder, setFolder] = useState<string>();
  const [selectedKey, setSelectedKey] = useState<string>();
  /** 既定から変えた揃え方（行のキー → 揃え方の ID） */
  const [overrides, setOverrides] = useState<Map<string, string>>(new Map());
  /** 実行する行（チェックを付けた行） */
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [reviewing, setReviewing] = useState(false);
  /** Compute hashes のダイアログ。keys を省くと Needs hash の行すべて */
  const [hashing, setHashing] = useState<{ keys?: string[] }>();

  const d = diff.data;

  // 差分を読み直したら、なくなった行の選択と変更を捨てる。選んでいた揃え方がなくなった行は既定に戻す
  useEffect(() => {
    if (!d) return;
    const byKey = new Map(d.rows.map((r) => [r.key, r]));
    setChecked((c) => new Set([...c].filter((k) => (byKey.get(k)?.options.length ?? 0) > 0)));
    setOverrides(
      (o) => new Map([...o].filter(([k, id]) => byKey.get(k)?.options.some((opt) => opt.id === id) ?? false)),
    );
  }, [d]);

  // 状態・ハッシュ・パスで絞る（フォルダーの階層の件数はこの結果から数える）
  const filtered = useMemo(() => {
    if (!d) return [];
    const q = query.trim().toLowerCase();
    return d.rows.filter((r) => {
      if (status !== "all" && r.status !== status) return false;
      if (status === "all" && r.status === "identical" && !showIdentical) return false;
      if (notHashedOnly && !r.cells.some((c) => c.unhashed)) return false;
      if (timeOnly && !r.mtimeDrift) return false;
      if (q && !r.path.toLowerCase().includes(q) && !(r.fromPath ?? "").toLowerCase().includes(q)) return false;
      return true;
    });
  }, [d, status, notHashedOnly, timeOnly, query, showIdentical]);

  const visibleRows = useMemo(() => {
    if (!folder) return filtered;
    const prefix = `${folder.toLowerCase()}/`;
    return filtered.filter(
      (r) => r.path.toLowerCase().startsWith(prefix) || (r.fromPath ?? "").toLowerCase().startsWith(prefix),
    );
  }, [filtered, folder]);

  const actionOf = (r: DiffRow) => overrides.get(r.key) ?? r.defaultAction;
  const toggle = (key: string) =>
    setChecked((c) => {
      const n = new Set(c);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });
  const setAction = (r: DiffRow, id: string) =>
    setOverrides((o) => {
      const n = new Map(o);
      if (id === r.defaultAction) n.delete(r.key);
      else n.set(r.key, id);
      return n;
    });

  if (diff.error) return <ErrorBox message={diff.error} />;
  if (!d) return <Loading />;

  const selected = d.rows.find((r) => r.key === selectedKey);
  const unresolved = STATUS_ORDER.reduce((n, s) => n + d.counts[s], 0);
  const warnings = d.locations.flatMap((l) => l.warnings);
  // 除外パターン（desktop.ini など）に当たって判定から外したファイル（同期先ごと）
  const excludedText = d.locations
    .filter((l) => l.excludedFiles > 0)
    .map((l) => `${formatNumber(l.excludedFiles)} excluded on ${l.name}`)
    .join(", ");

  return (
    <div className="diff-page">
      <PageHeader
        title={`${d.groupName} / ${T.differences}`}
        actions={
          <>
            <button className="btn" onClick={() => navigate(`/groups/${encodeURIComponent(groupId)}`)}>
              {T.groupStatus}
            </button>
            <button className="btn" onClick={() => navigate(`/groups/${encodeURIComponent(groupId)}/files`)}>
              {T.files}
            </button>
            <ScanFolderButton groupId={groupId} folder={folder} />
            <button className="btn" onClick={diff.reload} disabled={diff.loading}>
              {T.refresh}
            </button>
          </>
        }
      />

      {warnings.length > 0 ? (
        <div className="alert alert-warn">
          <ul>
            {warnings.map((w) => (
              <li key={w}>⚠ {w}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {!d.hasBaseline ? (
        <div className="alert alert-info">
          ⓘ This group has not been synced yet, so this is a first comparison. Deleted and Moved files cannot be
          detected, and files with the same path and size are treated as likely identical.
        </div>
      ) : null}
      {d.needsHash.files > 0 ? (
        <div className="alert alert-info">
          <span>
            ⓘ {formatNumber(d.needsHash.files)} {d.needsHash.files === 1 ? "file" : "files"} (
            {formatBytes(d.needsHash.bytes)}) need hashing to compare.
          </span>{" "}
          <button className="btn btn-small" onClick={() => setHashing({})}>
            Compute hashes...
          </button>
        </div>
      ) : null}

      {d.ruleRows > 0 ? (
        <div className="alert alert-info">
          <span>
            ⓘ {formatNumber(d.ruleRows)} {d.ruleRows === 1 ? "file follows" : "files follow"} source rules (
            {[...new Set(d.rows.filter((r) => r.rule && r.defaultAction.startsWith("copy:")).map((r) => r.rule))].join(", ")}
            ).
          </span>{" "}
          <button
            className="btn btn-small btn-primary"
            onClick={() => {
              const keys = d.rows.filter((r) => r.rule && r.defaultAction.startsWith("copy:")).map((r) => r.key);
              // 決まりのとおりに実行する（変えた揃え方は既定に戻す）
              setOverrides((o) => new Map([...o].filter(([k]) => !keys.includes(k))));
              setChecked(new Set(keys));
              setReviewing(true);
            }}
          >
            {T.applyRules} ({formatNumber(d.ruleRows)})...
          </button>
        </div>
      ) : null}

      {d.mtimeDrift > 0 && !timeOnly ? (
        <div className="alert alert-info">
          <span>
            ⓘ {formatNumber(d.mtimeDrift)} identical {d.mtimeDrift === 1 ? "file has" : "files have"} different modified
            times. You can set the modified time without copying.
          </span>{" "}
          <button
            className="btn btn-small"
            onClick={() => {
              setShowIdentical(true);
              setStatus("identical");
              setTimeOnly(true);
            }}
          >
            Show them
          </button>
        </div>
      ) : null}

      <div className="diff-filters">
        <div className="chips" role="tablist">
          <Chip active={status === "all"} onClick={() => setStatus("all")}>
            {T.all} <span className="chip-count">{formatNumber(unresolved)}</span>
          </Chip>
          {STATUS_ORDER.map((s) => (
            <Chip key={s} active={status === s} onClick={() => setStatus(s)} disabled={d.counts[s] === 0}>
              {STATUS_LABEL[s]} <span className="chip-count">{formatNumber(d.counts[s])}</span>
            </Chip>
          ))}
          {showIdentical ? (
            <Chip active={status === "identical"} onClick={() => setStatus("identical")}>
              {STATUS_LABEL.identical} <span className="chip-count">{formatNumber(d.counts.identical)}</span>
            </Chip>
          ) : null}
        </div>
        <div className="diff-options">
          <label className="inline">
            <input
              type="checkbox"
              checked={showIdentical}
              onChange={(e) => {
                setShowIdentical(e.target.checked);
                if (!e.target.checked && status === "identical") setStatus("all");
              }}
            />
            {T.showIdentical} ({formatNumber(d.counts.identical)})
          </label>
          {d.mtimeDrift > 0 || timeOnly ? (
            <label className="inline">
              <input type="checkbox" checked={timeOnly} onChange={(e) => setTimeOnly(e.target.checked)} />
              Modified time differs only ({formatNumber(d.mtimeDrift)})
            </label>
          ) : null}
          <label className="inline">
            <input type="checkbox" checked={notHashedOnly} onChange={(e) => setNotHashedOnly(e.target.checked)} />
            {T.notHashedOnly}
          </label>
          <label className="inline">
            <input type="checkbox" checked={showReasons} onChange={(e) => setShowReasons(e.target.checked)} />
            {T.showReasons}
          </label>
          <input
            className="diff-search"
            type="search"
            placeholder={T.filterByPath}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      <div className={`diff-body${selected ? " with-details" : ""}`}>
        <FolderTree groupId={groupId} rows={filtered} reloadKey={d} selected={folder} onSelect={setFolder} />
        <div className="diff-main">
          <div className="muted small diff-summary">
            {formatNumber(visibleRows.length)} {visibleRows.length === 1 ? "file" : "files"}
            {folder ? ` in ${folder}/` : ""}
            {excludedText ? (
              <span title={`Excluded patterns: ${d.excludePatterns.join(", ")}`}> · {excludedText}</span>
            ) : null}
            {diff.loading ? " · Updating..." : ""}
          </div>
          {visibleRows.length === 0 ? (
            <div className="empty">
              <p>{unresolved === 0 && d.counts.identical > 0 ? "All files are identical." : "No files to show."}</p>
            </div>
          ) : (
            <DiffList
              groupId={groupId}
              rows={visibleRows}
              locations={d.locations}
              showReasons={showReasons}
              selectedKey={selectedKey}
              onSelect={setSelectedKey}
              checked={checked}
              onToggle={toggle}
              onToggleAll={(keys, on) =>
                setChecked((c) => {
                  const n = new Set(c);
                  for (const k of keys) {
                    if (on) n.add(k);
                    else n.delete(k);
                  }
                  return n;
                })
              }
              actionOf={actionOf}
              isChanged={(r) => overrides.has(r.key)}
              onAction={setAction}
            />
          )}
        </div>
        {selected ? (
          <FileDetails row={selected} result={d} onClose={() => setSelectedKey(undefined)} />
        ) : null}
      </div>

      <SelectionBar
        rows={d.rows}
        checked={checked}
        visibleKeys={new Set(visibleRows.map((r) => r.key))}
        actionOf={actionOf}
        onClear={() => setChecked(new Set())}
        onReview={() => setReviewing(true)}
        onComputeHashes={(keys) => setHashing({ keys })}
      />
      {hashing ? <HashDialog groupId={groupId} keys={hashing.keys} onClose={() => setHashing(undefined)} /> : null}
      {reviewing ? (
        <ReviewDialog
          groupId={groupId}
          groupName={d.groupName}
          selections={d.rows
            .filter((r) => checked.has(r.key))
            .map((r) => ({ key: r.key, actionId: actionOf(r) }))
            .filter((x) => x.actionId !== "skip")}
          onClose={() => setReviewing(false)}
          onStarted={(jobId) => navigate(`/runs/${encodeURIComponent(jobId)}`)}
        />
      ) : null}
    </div>
  );
}

/** 画面の下の帯: 選んだ行の揃え方を合計した件数と「Review」（docs/ui.md S3「画面の下の帯」） */
function SelectionBar({
  rows,
  checked,
  visibleKeys,
  actionOf,
  onClear,
  onReview,
  onComputeHashes,
}: {
  rows: DiffRow[];
  checked: Set<string>;
  visibleKeys: Set<string>;
  actionOf: (r: DiffRow) => string;
  onClear: () => void;
  onReview: () => void;
  onComputeHashes: (keys: string[]) => void;
}) {
  // チェックがなくても帯とボタンは常に出す（ボタンがどこにあるか分かるように）
  if (checked.size === 0) {
    return (
      <div className="selection-bar">
        <div className="muted">
          No files selected. Check the files to sync (or use the checkbox in the header to select all shown files),
          choose an action for each, then press Review.
        </div>
        <div className="page-actions">
          <button className="btn btn-primary" disabled title="Select files to sync first">
            {T.review}
          </button>
        </div>
      </div>
    );
  }
  const counts: Record<"copy" | "trash" | "move" | "touch" | "skip", number> = { copy: 0, trash: 0, move: 0, touch: 0, skip: 0 };
  let hidden = 0;
  for (const r of rows) {
    if (!checked.has(r.key)) continue;
    if (!visibleKeys.has(r.key)) hidden++;
    const kind: ActionKind | undefined = r.options.find((o) => o.id === actionOf(r))?.kind;
    if (kind === "copy" || kind === "keep-both") counts.copy++;
    else if (kind === "trash") counts.trash++;
    else if (kind === "move" || kind === "rename") counts.move++;
    else if (kind === "touch") counts.touch++;
    else counts.skip++;
  }
  const runnable = counts.copy + counts.trash + counts.move + counts.touch;
  // チェックした行のうち、ハッシュを計算していないファイルがある行
  const unhashedKeys = rows
    .filter((r) => checked.has(r.key) && r.cells.some((c) => c.unhashed && c.state !== "missing" && c.state !== "excluded"))
    .map((r) => r.key);
  return (
    <div className="selection-bar">
      <div>
        <strong>{formatNumber(checked.size)} selected</strong>
        {hidden > 0 ? <span className="muted"> ({formatNumber(hidden)} hidden by filters)</span> : null}
        <span className="selection-counts">
          Copy {formatNumber(counts.copy)} / Trash {formatNumber(counts.trash)} / Move {formatNumber(counts.move)}
          {counts.touch > 0 ? ` / Set time ${formatNumber(counts.touch)}` : ""}
          {counts.skip > 0 ? <span className="muted"> / Skip {formatNumber(counts.skip)}</span> : null}
        </span>
      </div>
      <div className="page-actions">
        <button className="btn" onClick={onClear}>
          Clear selection
        </button>
        {unhashedKeys.length > 0 ? (
          <button
            className="btn"
            title="Read the selected files that have no hash yet and compute their hashes"
            onClick={() => onComputeHashes(unhashedKeys)}
          >
            Compute hashes ({formatNumber(unhashedKeys.length)})
          </button>
        ) : null}
        <button
          className="btn btn-primary"
          disabled={runnable === 0}
          title={runnable === 0 ? "All selected files are set to Skip" : undefined}
          onClick={onReview}
        >
          {T.review}
        </button>
      </div>
    </div>
  );
}

function Chip({
  active,
  disabled,
  onClick,
  children,
}: {
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      className={`chip${active ? " active" : ""}`}
      role="tab"
      aria-selected={active}
      disabled={disabled && !active}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

// ---- フォルダーの階層 ----

interface TreeNode {
  name: string;
  path: string;
  count: number;
  children: Map<string, TreeNode>;
}

function buildTree(rows: DiffRow[]): TreeNode {
  const root: TreeNode = { name: "", path: "", count: 0, children: new Map() };
  for (const r of rows) {
    root.count++;
    const parts = r.path.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts[i]!;
      const key = name.toLowerCase();
      let child = node.children.get(key);
      if (!child) {
        child = { name, path: parts.slice(0, i + 1).join("/"), count: 0, children: new Map() };
        node.children.set(key, child);
      }
      child.count++;
      node = child;
    }
  }
  return root;
}

/**
 * フォルダーの階層。差分のあるフォルダーは件数付き、差分のないフォルダーはグレーで出す。
 * 開いた階層ごとに、サーバーからフォルダーの一覧（ディスクと記録を合わせたもの）を読む。
 * 行にマウスを乗せると ⟳ が出て、そのフォルダーをすべての同期先でスキャンできる
 */
function FolderTree({
  groupId,
  rows,
  reloadKey,
  selected,
  onSelect,
}: {
  groupId: string;
  rows: DiffRow[];
  /** 変わったら、読んだフォルダーの一覧を読み直す（差分を読み直したとき） */
  reloadKey: unknown;
  selected: string | undefined;
  onSelect: (folder: string | undefined) => void;
}) {
  const tree = useMemo(() => buildTree(rows), [rows]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  /** 読んだフォルダーの一覧（親のキー → 直下のフォルダー） */
  const [listed, setListed] = useState<Map<string, GroupFolder[]>>(new Map());
  const running = useRunningScans(groupId);

  const load = (parent: string) => {
    api.groupFolders(groupId, parent).then(
      (list) => setListed((m) => new Map(m).set(parent.toLowerCase(), list)),
      () => setListed((m) => new Map(m).set(parent.toLowerCase(), [])),
    );
  };
  // 差分を読み直したら、ルートと開いている階層を読み直す
  useEffect(() => {
    load("");
    for (const p of expanded) load(p);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupId, reloadKey]);

  const toggle = (p: string) => {
    const opening = !expanded.has(p);
    if (opening && !listed.has(p.toLowerCase())) load(p);
    setExpanded((s) => {
      const n = new Set(s);
      if (opening) n.add(p);
      else n.delete(p);
      return n;
    });
  };
  const isScanning = (p: string) => isScanningFolder(running, p);

  interface Child {
    name: string;
    path: string;
    count: number;
    scanned: boolean;
    node?: TreeNode;
  }
  const childrenOf = (node: TreeNode | undefined, parentPath: string): Child[] => {
    const out = new Map<string, Child>();
    for (const [k, c] of node?.children ?? []) out.set(k, { name: c.name, path: c.path, count: c.count, scanned: true, node: c });
    for (const g of listed.get(parentPath.toLowerCase()) ?? []) {
      const k = g.name.toLowerCase();
      const cur = out.get(k);
      if (cur) cur.scanned = g.scanned || cur.count > 0;
      else out.set(k, { name: g.name, path: g.path, count: 0, scanned: g.scanned });
    }
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
  };

  const render = (node: TreeNode | undefined, parentPath: string, depth: number): ReactNode =>
    childrenOf(node, parentPath).map((c) => {
      const open = expanded.has(c.path);
      const loadedKids = listed.get(c.path.toLowerCase());
      // 一覧をまだ読んでいなければ、開けるかもしれないので ▸ を出す
      const mayHaveKids = (c.node?.children.size ?? 0) > 0 || loadedKids === undefined || loadedKids.length > 0;
      const scanning = isScanning(c.path);
      return (
        <li key={c.path}>
          <div
            className={`tree-item${selected === c.path ? " active" : ""}${c.count === 0 ? " tree-idle" : ""}${c.scanned ? "" : " tree-unscanned"}`}
            style={{ paddingLeft: 4 + depth * 14 }}
          >
            {mayHaveKids ? (
              <button className="tree-toggle" onClick={() => toggle(c.path)} aria-label={open ? "Collapse" : "Expand"}>
                {open ? "▾" : "▸"}
              </button>
            ) : (
              <span className="tree-toggle" />
            )}
            <button
              className="tree-name"
              onClick={() => onSelect(c.path)}
              title={c.scanned ? c.path : `${c.path} (${T.notScanned})`}
            >
              {c.name}
            </button>
            {scanning ? (
              <span className="spinner" aria-label={T.scanInProgress} />
            ) : (
              <TreeScanButton groupId={groupId} folder={c.path} />
            )}
            {c.count > 0 ? (
              <span className="chip-count">{formatNumber(c.count)}</span>
            ) : !c.scanned ? (
              <span className="small muted">{T.notScanned}</span>
            ) : null}
          </div>
          {open ? <ul>{render(c.node, c.path, depth + 1)}</ul> : null}
        </li>
      );
    });

  return (
    <nav className="diff-tree" aria-label="Folders">
      <div className={`tree-item${selected === undefined ? " active" : ""}`}>
        <span className="tree-toggle" />
        <button className="tree-name" onClick={() => onSelect(undefined)}>
          All folders
        </button>
        <span className="chip-count">{formatNumber(tree.count)}</span>
      </div>
      <ul>{render(tree, "", 0)}</ul>
    </nav>
  );
}

// ---- 差分の一覧（見えている行だけを描く） ----

// ---- 列の幅（見出しの境目をドラッグして変えられる。幅はこのブラウザーに覚えておく） ----

const COLUMN_STORAGE_KEY = "filemanager.differences.columns";
const CHECK_WIDTH = 26;
const MIN_COLUMN_WIDTH = 60;
const DEFAULT_WIDTHS = { status: 112, path: 420, location: 180, action: 220 };

type ColumnId = "status" | "path" | "action" | `loc:${string}`;

function defaultWidth(id: ColumnId): number {
  return id.startsWith("loc:") ? DEFAULT_WIDTHS.location : DEFAULT_WIDTHS[id as keyof typeof DEFAULT_WIDTHS];
}

function loadWidths(): Partial<Record<ColumnId, number>> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(COLUMN_STORAGE_KEY) ?? "{}");
    return raw && typeof raw === "object" ? (raw as Partial<Record<ColumnId, number>>) : {};
  } catch {
    return {};
  }
}

function useColumnWidths(locations: DiffLocation[]) {
  const [saved, setSaved] = useState(loadWidths);
  const columns: ColumnId[] = ["status", "path", ...locations.map((l) => `loc:${l.id}` as const), "action"];
  const width = (id: ColumnId) => saved[id] ?? defaultWidth(id);
  const setWidth = (id: ColumnId, w: number | undefined) =>
    setSaved((cur) => {
      const next = { ...cur };
      if (w === undefined) delete next[id];
      else next[id] = Math.max(MIN_COLUMN_WIDTH, Math.round(w));
      try {
        localStorage.setItem(COLUMN_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // 覚えておけなくても、今の画面では効く
      }
      return next;
    });
  // 全行で同じ列の並びと幅を使う（行ごとに中身で幅が変わらないよう、すべて固定の幅にする）。
  // 最後の 1fr は、表が画面より狭いときの余り
  const template = `${CHECK_WIDTH}px ${columns.map((c) => `${width(c)}px`).join(" ")} minmax(0, 1fr)`;
  const GAP = 8;
  const PADDING = 20;
  const total = CHECK_WIDTH + columns.reduce((n, c) => n + width(c), 0) + GAP * (columns.length + 1) + PADDING;
  return { template, total, width, setWidth };
}

/** 見出しの右端のつまみ。ドラッグで幅を変え、ダブルクリックで元の幅に戻す */
function ColumnResizer({
  width,
  onResize,
  onReset,
}: {
  width: number;
  onResize: (w: number) => void;
  onReset: () => void;
}) {
  return (
    <span
      className="col-resizer"
      role="separator"
      aria-orientation="vertical"
      title="Drag to resize. Double-click to reset."
      onDoubleClick={onReset}
      onPointerDown={(e) => {
        e.preventDefault();
        const el = e.currentTarget;
        el.setPointerCapture(e.pointerId);
        const startX = e.clientX;
        const startW = width;
        const move = (ev: PointerEvent) => onResize(startW + ev.clientX - startX);
        const up = () => {
          el.removeEventListener("pointermove", move);
          el.removeEventListener("pointerup", up);
          el.removeEventListener("pointercancel", up);
        };
        el.addEventListener("pointermove", move);
        el.addEventListener("pointerup", up);
        el.addEventListener("pointercancel", up);
      }}
    />
  );
}

function DiffList({
  groupId,
  rows,
  locations,
  showReasons,
  selectedKey,
  onSelect,
  checked,
  onToggle,
  onToggleAll,
  actionOf,
  isChanged,
  onAction,
}: {
  groupId: string;
  rows: DiffRow[];
  locations: DiffLocation[];
  showReasons: boolean;
  selectedKey: string | undefined;
  onSelect: (key: string) => void;
  checked: Set<string>;
  onToggle: (key: string) => void;
  onToggleAll: (keys: string[], on: boolean) => void;
  actionOf: (r: DiffRow) => string;
  isChanged: (r: DiffRow) => boolean;
  onAction: (r: DiffRow, actionId: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(600);
  const rowH = showReasons ? ROW_HEIGHT_WITH_REASON : ROW_HEIGHT;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // 絞り込みを変えたら先頭に戻る
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = 0;
    setScrollTop(0);
  }, [rows]);

  const first = Math.max(0, Math.floor(scrollTop / rowH) - OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((scrollTop + height) / rowH) + OVERSCAN);
  const cols = useColumnWidths(locations);
  const template = cols.template;
  const resizer = (id: ColumnId) => (
    <ColumnResizer width={cols.width(id)} onResize={(w) => cols.setWidth(id, w)} onReset={() => cols.setWidth(id, undefined)} />
  );
  const selectable = rows.filter((r) => r.options.length > 0).map((r) => r.key);
  const allChecked = selectable.length > 0 && selectable.every((k) => checked.has(k));
  const someChecked = !allChecked && selectable.some((k) => checked.has(k));

  return (
    <div className="diff-list" role="table" aria-rowcount={rows.length}>
      <div className="diff-table" style={{ width: cols.total }}>
      <div className="diff-row diff-head" role="row" style={{ gridTemplateColumns: template }}>
        <div role="columnheader">
          <input
            type="checkbox"
            aria-label="Select all shown files"
            title="Select all shown files"
            checked={allChecked}
            ref={(el) => {
              if (el) el.indeterminate = someChecked;
            }}
            disabled={selectable.length === 0}
            onChange={() => onToggleAll(selectable, !allChecked)}
          />
        </div>
        <div role="columnheader">
          {T.status}
          {resizer("status")}
        </div>
        <div role="columnheader">
          {T.path}
          {resizer("path")}
        </div>
        {locations.map((l) => {
          const label = `${l.name}${l.partial ? " (Partial)" : ""}${l.state === "not-connected" ? " (Not connected)" : l.state === "not-scanned" ? " (Not scanned)" : l.state === "scanning" ? " (Scanning)" : ""}`;
          return (
            <div
              role="columnheader"
              key={l.id}
              className={l.state === "included" ? undefined : "muted"}
              title={[label, ...l.warnings].join("\n")}
            >
              {label}
              {resizer(`loc:${l.id}`)}
            </div>
          );
        })}
        <div role="columnheader">
          {T.action}
          {resizer("action")}
        </div>
        <div />
      </div>
      <div className="diff-scroll" ref={ref} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
        <div style={{ height: rows.length * rowH, position: "relative" }}>
          {rows.slice(first, last).map((r, i) => (
            <div
              key={r.key}
              role="row"
              className={`diff-row diff-item${r.key === selectedKey ? " selected" : ""}`}
              style={{ gridTemplateColumns: template, top: (first + i) * rowH, height: rowH }}
              onClick={() => onSelect(r.key)}
            >
              <div role="cell" onClick={(e) => e.stopPropagation()}>
                {r.options.length > 0 ? (
                  <input
                    type="checkbox"
                    aria-label={`Select ${r.path}`}
                    checked={checked.has(r.key)}
                    onChange={() => onToggle(r.key)}
                  />
                ) : null}
              </div>
              <div role="cell">
                <StatusBadge row={r} />
              </div>
              <div role="cell" className="diff-path">
                <div className="path ellipsis" title={r.fromPath ? `${r.fromPath} → ${r.path}` : r.path}>
                  {r.fromPath ? (
                    <>
                      <span className="muted">{r.fromPath}</span> → {r.path}
                    </>
                  ) : (
                    r.path
                  )}
                </div>
                {showReasons && r.reason ? (
                  <div className="small muted ellipsis" title={r.reason}>
                    {T.reason}: {r.reason}
                  </div>
                ) : null}
              </div>
              {r.cells.map((c, j) => (
                <div role="cell" key={locations[j]!.id} className="diff-cell">
                  <Cell cell={c} row={r} location={locations[j]!} />
                  <ExplorerButton groupId={groupId} row={r} cell={c} location={locations[j]!} />
                </div>
              ))}
              <div role="cell" onClick={(e) => e.stopPropagation()}>
                {r.options.length > 0 ? (
                  <select
                    className={`action-select${isChanged(r) ? " changed" : ""}`}
                    value={actionOf(r)}
                    aria-label={`Action for ${r.path}`}
                    title={isChanged(r) ? `Changed from the default (${r.action})` : "Default action"}
                    onChange={(e) => {
                      onAction(r, e.target.value);
                      // 揃え方を選んだら、その行を実行の対象にする
                      if (!checked.has(r.key) && e.target.value !== "skip") onToggle(r.key);
                    }}
                  >
                    {r.options.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.label}
                        {o.id === r.defaultAction ? " (default)" : ""}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="muted">─</span>
                )}
              </div>
              <div />
            </div>
          ))}
        </div>
      </div>
      </div>
    </div>
  );
}

function StatusBadge({ row }: { row: DiffRow }) {
  return (
    <span className={`status status-${row.status}`}>
      {STATUS_LABEL[row.status]}
      {row.needsReview ? (
        <span className="warn-text" title={T.needsReview}>
          {" "}
          ⚠
        </span>
      ) : null}
    </span>
  );
}

/** 行の中で、ほかの同期先と値が違うか（強調する。要件 7.1 の 4） */
function differsFromOthers(row: DiffRow, cell: DiffCell, field: "size" | "mtimeMs"): boolean {
  const values = row.cells.filter((c) => c[field] !== undefined).map((c) => c[field]!);
  if (values.length < 2 || cell[field] === undefined) return false;
  if (field === "size") return values.some((v) => v !== cell.size);
  return values.some((v) => Math.abs(v - cell.mtimeMs!) > MTIME_TOLERANCE_MS);
}

function shortDate(ms: number): string {
  return formatDate(ms).slice(0, 10);
}

/** エクスプローラーで開くボタン。ファイルがあれば選んだ状態で、なければそのフォルダーを開く */
function ExplorerButton({ groupId, row, cell, location }: { groupId: string; row: DiffRow; cell: DiffCell; location: DiffLocation }) {
  if (location.state === "not-connected") return null;
  const has = cell.size !== undefined;
  return (
    <button
      className="link-button explorer-button"
      title={has ? `${T.showInExplorer} (${location.name})` : `Open the folder in Explorer (${location.name})`}
      aria-label={`${T.showInExplorer}: ${location.name}`}
      onClick={(e) => {
        e.stopPropagation();
        api.showInExplorer(groupId, row.key, location.id).catch((err: unknown) => window.alert((err as Error).message));
      }}
    >
      📂
    </button>
  );
}

function Cell({ cell, row, location }: { cell: DiffCell; row: DiffRow; location: DiffLocation }) {
  const meta = CELL_LABEL[cell.state];
  const label =
    cell.state === "excluded" ? (location.state === "not-scanned" ? "Not scanned" : "Not connected") : meta.label;
  const tip = [
    label,
    cell.newest ? "Newest" : "",
    cell.mtimeMs !== undefined ? `Modified ${formatDateTime(cell.mtimeMs)}` : "",
    cell.unhashed ? "Hash not computed yet" : "",
    cell.onlineOnly ? "Online-only (not downloaded)" : "",
    row.mtimeDrift ? "Same content, different modified time" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <span className={`cell cell-${cell.state}`} title={tip}>
      <span className="cell-symbol" aria-label={label}>
        {cell.onlineOnly && cell.state !== "online-only" ? "☁" : meta.symbol}
      </span>
      {cell.newest ? <span className="warn-text"> ★</span> : null}
      {cell.size !== undefined ? (
        <span className={differsFromOthers(row, cell, "size") ? "strong" : undefined}> {formatBytes(cell.size)}</span>
      ) : null}
      {cell.mtimeMs !== undefined && (row.status !== "identical" || row.mtimeDrift) ? (
        <span className={differsFromOthers(row, cell, "mtimeMs") ? "strong" : "muted"}> {shortDate(cell.mtimeMs)}</span>
      ) : null}
      {cell.unhashed && cell.state !== "missing" ? <span className="unhashed"> unhashed</span> : null}
      {row.mtimeDrift && cell.mtimeMs !== undefined ? <span className="muted" title="Same content, different modified time"> ⏱</span> : null}
    </span>
  );
}

// ---- S4. File details ----

function FileDetails({ row, result, onClose }: { row: DiffRow; result: DiffResult; onClose: () => void }) {
  const locs = result.locations;
  const hashes = row.cells.map((c) => c.hash).filter(Boolean);
  const hashDiffers = (h: string | undefined) => !!h && hashes.some((x) => x !== h);
  const name = row.path.slice(row.path.lastIndexOf("/") + 1);
  const [comparing, setComparing] = useState(false);
  const present = row.cells.filter((c) => c.size !== undefined).length;
  return (
    <aside className="diff-details card" aria-label={T.fileDetails}>
      {comparing ? <CompareDialog groupId={result.groupId} rowKey={row.key} onClose={() => setComparing(false)} /> : null}
      <div className="card-header">
        <h2 className="ellipsis" title={row.path}>
          {name}
        </h2>
        <button className="btn btn-small" onClick={onClose} aria-label="Close">
          ×
        </button>
      </div>
      <p className="path small">{row.fromPath ? `${row.fromPath} → ${row.path}` : row.path}</p>
      <p>
        <StatusBadge row={row} />
        {row.needsReview ? <span className="warn-text small"> {T.needsReview}</span> : null}
        {row.likely ? <span className="muted small"> · {CELL_LABEL.likely.label}</span> : null}
      </p>
      {row.reason ? (
        <p className="small">
          {T.reason}: {row.reason}
        </p>
      ) : null}
      <p className="small">
        {T.action}: <strong>{row.action}</strong>
      </p>
      {present > 0 ? (
        <p>
          <button className="btn btn-small" onClick={() => setComparing(true)}>
            {T.compareVersions}...
          </button>
        </p>
      ) : null}
      <table className="table detail-values">
        <thead>
          <tr>
            <th />
            <th>{T.size}</th>
            <th>{T.modified}</th>
            <th>{T.hash}</th>
          </tr>
        </thead>
        <tbody>
          {row.cells.map((c, i) => (
            <tr key={locs[i]!.id}>
              <th>
                {locs[i]!.name}
                {c.newest ? <span className="warn-text"> ★</span> : null}
                <div className="small muted">
                  {CELL_LABEL[c.state].symbol}{" "}
                  {c.state === "excluded"
                    ? locs[i]!.state === "not-scanned"
                      ? "Not scanned"
                      : "Not connected"
                    : CELL_LABEL[c.state].label}
                  {c.onlineOnly ? " · Online-only" : ""}
                </div>
                {c.path && c.path !== row.path ? <div className="small path">{c.path}</div> : null}
                <ExplorerButton groupId={result.groupId} row={row} cell={c} location={locs[i]!} />
              </th>
              <td className={differsFromOthers(row, c, "size") ? "strong num" : "num"}>
                {c.size !== undefined ? formatNumber(c.size) : "─"}
              </td>
              <td className={differsFromOthers(row, c, "mtimeMs") ? "strong" : undefined}>
                {c.mtimeMs !== undefined ? formatDateTime(c.mtimeMs) : "─"}
              </td>
              <td className={hashDiffers(c.hash) ? "strong path" : "path"}>
                {c.hash ? (
                  <button
                    className="link-button"
                    title={`${c.hash}\nClick to copy`}
                    onClick={() => void navigator.clipboard?.writeText(c.hash!)}
                  >
                    {c.hash.slice(0, 4)}…{c.hash.slice(-4)}
                  </button>
                ) : c.size !== undefined ? (
                  <span className="muted">not hashed</span>
                ) : (
                  "─"
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">Preview will be available in a later version.</p>
    </aside>
  );
}
