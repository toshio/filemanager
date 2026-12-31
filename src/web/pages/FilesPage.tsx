// S12. Files: ファイルビューワ（docs/ui.md S12、要件 13）。
// 左にフォルダーの階層、中央にファイルの一覧（写真はサムネイル。★と説明の有無の印）、右に詳細（大きな表示、メタ情報、★・説明・タグ）

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DescribePrompt, FileNote, GroupFolder, NoteOrigin, ViewerDetail, ViewerFile } from "../../shared/types.ts";
import { visibleDraft } from "../../shared/llmText.ts";
import { api, contentUrl, describeFile, errorMessage, viewerImageUrl } from "../api.ts";
import { ErrorBox, Loading, PageHeader } from "../components/common.tsx";
import { formatBytes, formatDateTime } from "../format.ts";
import { useAsync } from "../hooks.ts";
import { useJobs } from "../jobs.tsx";
import { isScanningFolder, ScanFolderButton, TreeScanButton, useRunningScans } from "../components/scan.tsx";
import { navigate } from "../router.ts";
import { T } from "../terms.ts";

export function FilesPage({ groupId }: { groupId: string }) {
  const [folder, setFolder] = useState("");
  const [favorites, setFavorites] = useState(false);
  const [query, setQuery] = useState("");
  const [q, setQ] = useState("");
  // 検索は打ち終わってから（少し待ってから）読み直す
  useEffect(() => {
    const t = setTimeout(() => setQ(query), 300);
    return () => clearTimeout(t);
  }, [query]);
  const listing = useAsync(() => api.files(groupId, { folder, favorites, q }), [groupId, folder, favorites, q]);
  // スキャンなどが終わったら、一覧とフォルダーの階層を読み直す（新しく見つかったファイルを出す）
  const { finishedTick } = useJobs();
  const firstTick = useRef(finishedTick);
  const reloadListing = listing.reload;
  useEffect(() => {
    if (finishedTick !== firstTick.current) reloadListing();
  }, [finishedTick, reloadListing]);
  const [selectedKey, setSelectedKey] = useState<string>();
  /** 保存していない変更があるか（詳細の欄から知らせてもらう） */
  const dirty = useRef(false);
  const files = listing.data?.files ?? [];
  // 保存したら一覧の印も更新する（一覧を読み直さずに）
  const [patched, setPatched] = useState<Map<string, Partial<ViewerFile>>>(new Map());
  useEffect(() => setPatched(new Map()), [listing.data]);
  const shown = useMemo(() => files.map((f) => ({ ...f, ...patched.get(f.key) })), [files, patched]);

  const select = useCallback((key: string | undefined): boolean => {
    if (dirty.current && !window.confirm("Discard the unsaved changes?")) return false;
    dirty.current = false;
    setSelectedKey(key);
    return true;
  }, []);
  const index = shown.findIndex((f) => f.key === selectedKey);

  // ← → で前後のファイル（入力欄の中では効かない）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
      if (e.key === "ArrowRight" && index >= 0 && index < shown.length - 1) select(shown[index + 1]!.key);
      else if (e.key === "ArrowLeft" && index > 0) select(shown[index - 1]!.key);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [index, shown, select]);

  const name = listing.data?.groupName ?? "";
  return (
    <div className="files-page">
      <PageHeader
        title={`${name} / ${T.files}`}
        actions={
          <>
            <ScanFolderButton groupId={groupId} folder={folder === "" ? undefined : folder} />
            <button className="btn" onClick={() => navigate(`/groups/${encodeURIComponent(groupId)}/differences`)}>
              {T.differences}
            </button>
            <button className="btn" onClick={() => navigate(`/groups/${encodeURIComponent(groupId)}`)}>
              {T.groupStatus}
            </button>
          </>
        }
      />
      <div className="diff-filters">
        <label className="inline">
          <input type="checkbox" checked={favorites} onChange={(e) => setFavorites(e.target.checked)} /> ★ {T.favoritesOnly}
        </label>
        <input
          className="diff-search"
          type="search"
          placeholder="Search names, descriptions and tags"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {listing.data?.warnings.length ? (
        <div className="alert alert-warn">
          <ul>
            {listing.data.warnings.map((w) => (
              <li key={w}>⚠ {w}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <ErrorBox message={listing.error} />
      <div className={`diff-body${selectedKey ? " with-details files-with-details" : ""}`}>
        <FilesFolderTree groupId={groupId} reloadKey={finishedTick} selected={folder} onSelect={(f) => {
            if (select(undefined)) setFolder(f);
          }} />
        <div className="diff-main">
          <div className="muted small diff-summary">
            {listing.loading && !listing.data ? "Loading..." : `${shown.length} ${shown.length === 1 ? "file" : "files"}`}
            {folder ? ` in ${folder}/` : ""}
            {favorites || q ? " (including subfolders)" : ""}
            {listing.data?.truncated ? " — only the first files are shown. Choose a folder to narrow down." : ""}
          </div>
          {listing.data && shown.length === 0 ? (
            <div className="empty">
              <p>{favorites ? "No favorites here yet. Select a file and press ☆ to add one." : "No files in this folder."}</p>
            </div>
          ) : (
            <div className="files-grid">
              {shown.map((f) => (
                <Tile key={f.key} groupId={groupId} file={f} selected={f.key === selectedKey} onClick={() => select(f.key)} />
              ))}
            </div>
          )}
        </div>
        {selectedKey ? (
          <FileInfo
            key={selectedKey}
            groupId={groupId}
            fileKey={selectedKey}
            onClose={() => select(undefined)}
            onDirty={(d) => {
              dirty.current = d;
            }}
            onSaved={(p) => setPatched((m) => new Map(m).set(selectedKey, p))}
          />
        ) : null}
      </div>
    </div>
  );
}

function kindIcon(f: ViewerFile): string {
  if (f.kind === "image") return "🖼";
  if (f.kind === "video") return "🎞";
  if (f.kind === "text") return "📄";
  return /\.pdf$/i.test(f.name) ? "📕" : "📄";
}

/**
 * 一覧の 1 件。サムネイル（キャッシュ）を使い、作れなければ、ブラウザーで表示できる画像は元の画像、それ以外は種類の印
 */
function Tile({ groupId, file, selected, onClick }: { groupId: string; file: ViewerFile; selected: boolean; onClick: () => void }) {
  const canShowOriginal = file.kind === "image" && file.browserCanShow && !file.onlineOnly;
  // 0: サムネイル、1: 元の画像、2: 種類の印
  const [stage, setStage] = useState(file.kind === "video" ? 2 : 0);
  const src = stage === 0 ? viewerImageUrl(groupId, file.key, "thumb") : stage === 1 ? contentUrl(groupId, file.key, file.locationId) : undefined;
  return (
    <button className={`files-tile${selected ? " selected" : ""}`} onClick={onClick} title={file.path}>
      <div className="files-thumb">
        {src ? (
          <img
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            className={stage === 0 && file.kind !== "image" ? "files-thumb-doc" : undefined}
            onError={() => setStage((s) => (s === 0 && canShowOriginal ? 1 : 2))}
          />
        ) : (
          <span className="files-icon" aria-hidden="true">
            {kindIcon(file)}
          </span>
        )}
        {file.onlineOnly ? <span className="files-badge files-badge-cloud" title="Online-only on every location">☁</span> : null}
        <span className="files-marks">
          {file.favorite ? <span className="files-star" title={T.favorite}>★</span> : null}
          {file.hasDescription ? <span title={T.hasDescription}>✎</span> : null}
        </span>
      </div>
      <div className="files-name ellipsis">{file.name}</div>
    </button>
  );
}

/** 説明・タグを編集する詳細の欄 */
function FileInfo({
  groupId,
  fileKey,
  onClose,
  onDirty,
  onSaved,
}: {
  groupId: string;
  fileKey: string;
  onClose: () => void;
  onDirty: (dirty: boolean) => void;
  onSaved: (patch: Partial<ViewerFile>) => void;
}) {
  const detail = useAsync(() => api.fileDetail(groupId, fileKey), [groupId, fileKey]);
  const d = detail.data;
  const [favorite, setFavorite] = useState(false);
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState("");
  const [saved, setSaved] = useState<ViewerDetail["note"]>();
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [showGenerate, setShowGenerate] = useState(false);
  /** 使った AI の下書き（保存するときに、手で直したかどうかを見分ける） */
  const [aiDraft, setAiDraft] = useState<{ text: string; ai: NonNullable<FileNote["ai"]> }>();

  useEffect(() => {
    if (!d) return;
    setFavorite(d.note?.favorite ?? false);
    setDescription(d.note?.description ?? "");
    setTags((d.note?.tags ?? []).join(", "));
    setSaved(d.note);
    setAiDraft(undefined);
    setShowGenerate(false);
  }, [d]);

  /** 保存する説明の出どころ。AI の下書きをそのまま使えば ai、直せば ai-edited */
  const originFor = (desc: string): { origin: NoteOrigin; ai?: FileNote["ai"] } => {
    if (aiDraft) return { origin: desc.trim() === aiDraft.text.trim() ? "ai" : "ai-edited", ai: aiDraft.ai };
    if (saved && saved.origin !== "manual" && desc.trim() !== "") {
      return { origin: desc === saved.description ? saved.origin : "ai-edited", ...(saved.ai ? { ai: saved.ai } : {}) };
    }
    return { origin: "manual" };
  };

  const tagList = (s: string) =>
    s
      .split(/[,、]/)
      .map((t) => t.trim())
      .filter(Boolean);
  const changed =
    description !== (saved?.description ?? "") || tagList(tags).join("\n") !== (saved?.tags ?? []).join("\n");
  useEffect(() => {
    onDirty(changed);
  }, [changed, onDirty]);

  async function save(next: { favorite: boolean; description: string; tags: string[] }) {
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const r = await api.saveNote(groupId, { key: fileKey, ...next, ...originFor(next.description) });
      setSaved(r.note);
      setAiDraft(undefined);
      setFavorite(r.note?.favorite ?? false);
      setDescription(r.note?.description ?? "");
      setTags((r.note?.tags ?? []).join(", "));
      onSaved({
        favorite: r.note?.favorite ?? false,
        hasDescription: (r.note?.description.trim() ?? "") !== "",
        tags: r.note?.tags ?? [],
      });
      setMessage(
        `Saved to ${r.savedTo.join(", ")}.${r.pending.length ? ` ${r.pending.join(", ")} will be updated when connected.` : ""}`,
      );
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  // F で★の付け外し（入力欄の中では効かない）
  const toggleFavorite = () => {
    if (!d || busy) return;
    // 説明やタグがあるときは★だけは外せない（説明を書くと★が付く決まり）
    if (favorite && (description.trim() || tagList(tags).length > 0)) {
      if (!window.confirm("Remove the star? The description and tags will also be removed.")) return;
      void save({ favorite: false, description: "", tags: [] });
      return;
    }
    void save({ favorite: !favorite, description, tags: tagList(tags) });
  };
  const toggleRef = useRef(toggleFavorite);
  toggleRef.current = toggleFavorite;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
      if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        toggleRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const f = d?.file;
  // 大きな表示: ブラウザーで表示できる画像は元の画像、HEIC などは縮小画像（Windows で変換）、オンラインのみはサムネイル
  const largeSrc = !f
    ? undefined
    : f.kind !== "image"
      ? undefined
      : f.onlineOnly
        ? viewerImageUrl(groupId, f.key, "thumb")
        : f.browserCanShow
          ? contentUrl(groupId, f.key, f.locationId)
          : viewerImageUrl(groupId, f.key, "large");
  const [largeFailed, setLargeFailed] = useState(false);
  const canShow = !!largeSrc && !largeFailed;
  return (
    <aside className="diff-details card files-details" aria-label="File">
      <div className="card-header">
        <h2 className="ellipsis" title={f?.path}>
          {f?.name ?? fileKey}
        </h2>
        <button className="btn btn-small" onClick={onClose} aria-label="Close">
          ×
        </button>
      </div>
      <ErrorBox message={detail.error} />
      {!d ? <Loading /> : null}
      {f ? (
        <>
          <div className="files-preview">
            {canShow ? (
              <a href={largeSrc} target="_blank" rel="noreferrer" title="Open in a new tab">
                <img src={largeSrc} alt={f.name} onError={() => setLargeFailed(true)} />
              </a>
            ) : (
              <div className="files-preview-none muted">
                {f.kind !== "image" && f.kind !== "video" ? (
                  <img className="files-preview-doc" src={viewerImageUrl(groupId, f.key, "thumb")} alt="" onError={(e) => (e.currentTarget.style.display = "none")} />
                ) : (
                  <span className="files-icon">{kindIcon(f)}</span>
                )}
                <div className="small">
                  {f.kind === "image" ? "This image cannot be shown here." : f.kind === "video" ? "Videos are not shown yet." : "No preview for this file type."}
                </div>
              </div>
            )}
          </div>
          {f.onlineOnly && f.kind === "image" ? (
            <p className="muted small">☁ Online-only on every location. This is a small thumbnail; the file was not downloaded.</p>
          ) : null}
          <p className="path small">{f.path}</p>
          <table className="table detail-values small">
            <tbody>
              <tr>
                <th>{T.size}</th>
                <td>{formatBytes(f.size)}</td>
              </tr>
              <tr>
                <th>{T.modified}</th>
                <td>{formatDateTime(f.mtimeMs)}</td>
              </tr>
              <tr>
                <th>Shown from</th>
                <td>{f.locationName}</td>
              </tr>
              {Object.entries(d.meta).map(([k, v]) => (
                <tr key={k}>
                  <th>{k}</th>
                  <td>{v}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <p>
            <button
              className={`btn${favorite ? " files-fav-on" : ""}`}
              onClick={toggleFavorite}
              disabled={busy}
              title="Press F to toggle"
            >
              {favorite ? "★" : "☆"} {T.favorite}
            </button>
          </p>
          {d.contentChanged ? (
            <div className="alert alert-warn small">⚠ The file changed after this description was written.</div>
          ) : null}
          <label className="files-field">
            {T.description}
            <textarea rows={6} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Write what this is about" />
          </label>
          <label className="files-field">
            {T.tags}
            <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="family, trip (comma separated)" />
          </label>
          {showGenerate ? (
            <GeneratePanel
              key={fileKey}
              groupId={groupId}
              file={f}
              note={saved}
              description={description}
              onUse={(text, ai) => {
                setDescription(text);
                setFavorite(true);
                setAiDraft({ text, ai });
              }}
            />
          ) : null}
          {saved ? (
            <p className="muted small">
              {saved.origin === "ai" ? "Written by AI" : saved.origin === "ai-edited" ? "AI draft, edited" : "Written by you"} ·{" "}
              {formatDateTime(saved.updatedAt)}
            </p>
          ) : null}
          <ErrorBox message={error} />
          {message ? <p className="small ok-text">{message}</p> : null}
          <div className="card-actions">
            <button
              className="btn"
              disabled={f.kind === "video"}
              title={f.kind === "video" ? "Videos are not supported yet" : "Ask the LLM for a draft description"}
              onClick={() => setShowGenerate((v) => !v)}
            >
              {T.generateWithAi}...
            </button>
            <button
              className="btn btn-primary"
              disabled={busy || !changed}
              onClick={() => void save({ favorite: favorite || !!description.trim() || tagList(tags).length > 0, description, tags: tagList(tags) })}
            >
              {T.save}
            </button>
          </div>
        </>
      ) : null}
    </aside>
  );
}

/** 拡張子が合うプロンプトを先に並べる */
function promptsFor(prompts: DescribePrompt[], name: string): DescribePrompt[] {
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot).toLowerCase() : "";
  const fits = (p: DescribePrompt) => !!p.extensions?.includes(ext);
  const general = (p: DescribePrompt) => !p.extensions || p.extensions.length === 0;
  return [...prompts.filter(fits), ...prompts.filter((p) => !fits(p) && general(p)), ...prompts.filter((p) => !fits(p) && !general(p))];
}

/** AI による説明の下書き（要件 13.5）。プロンプトを選び、このファイルだけの指示を足して、生成する */
function GeneratePanel({
  groupId,
  file,
  note,
  description,
  onUse,
}: {
  groupId: string;
  file: ViewerFile;
  note: FileNote | undefined;
  /** 説明の欄の今の内容（保存前でもよい）。Revise で直す対象 */
  description: string;
  onUse: (text: string, ai: NonNullable<FileNote["ai"]>) => void;
}) {
  const group = useAsync(() => api.group(groupId), [groupId]);
  const settings = useAsync(() => api.settings(), []);
  const prompts = useMemo(() => promptsFor(group.data?.prompts ?? [], file.name), [group.data, file.name]);
  const [prompt, setPrompt] = useState<string>();
  const [custom, setCustom] = useState(note?.ai?.customPrompt ?? "");
  // 説明があれば、はじめは「直す」
  const [mode, setMode] = useState<"new" | "revise">(description.trim() ? "revise" : "new");
  const revising = mode === "revise" && description.trim() !== "";
  /** 生成したときの方法（終わったあとに欄を切り替えても、記録は生成したときのもの） */
  const [usedRevise, setUsedRevise] = useState(false);
  const [raw, setRaw] = useState("");
  const [model, setModel] = useState<string>();
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string>();
  const stop = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => stop.current?.abort(), []);

  // 前に使ったプロンプトがあればそれ、なければ拡張子が合うもの
  const chosen = prompt ?? (note?.ai?.prompt !== undefined && prompts.some((p) => p.name === note.ai!.prompt) ? note.ai.prompt : (prompts[0]?.name ?? ""));
  const draft = visibleDraft(raw);
  if (group.error || settings.error) return <ErrorBox message={group.error ?? settings.error} />;
  if (!group.data || !settings.data) return <Loading />;
  if (!settings.data.llm) {
    return (
      <div className="files-generate">
        <p className="small">
          Set up the {T.llmServer} in{" "}
          <a href="/settings" onClick={(e) => (e.preventDefault(), navigate("/settings"))}>
            {T.settings}
          </a>{" "}
          first.
        </p>
      </div>
    );
  }
  const llmModel = settings.data.llm.model;

  async function generate() {
    stop.current?.abort();
    const ctl = new AbortController();
    stop.current = ctl;
    setRunning(true);
    setDone(false);
    setError(undefined);
    setRaw("");
    setUsedRevise(revising);
    try {
      const r = await describeFile(
        groupId,
        {
          key: file.key,
          ...(chosen ? { prompt: chosen } : {}),
          ...(custom.trim() ? { custom } : {}),
          ...(revising ? { revise: description } : {}),
        },
        setRaw,
        ctl.signal,
      );
      setModel(r.model ?? (llmModel || undefined));
      setDone(true);
    } catch (e) {
      if (!ctl.signal.aborted) setError(errorMessage(e));
    } finally {
      if (stop.current === ctl) setRunning(false);
    }
  }

  return (
    <div className="files-generate">
      <div className="files-generate-mode" role="radiogroup" aria-label="Mode">
        <label>
          <input type="radio" checked={!revising} onChange={() => setMode("new")} disabled={running} /> {T.newDraft}
        </label>
        <label title={description.trim() ? "Improve the description in the box above" : "Write a description first"}>
          <input
            type="radio"
            checked={revising}
            onChange={() => setMode("revise")}
            disabled={running || !description.trim()}
          />{" "}
          {T.reviseDescription}
        </label>
      </div>
      <div className="form-row">
        <label>
          {T.prompt}
          <select value={chosen} onChange={(e) => setPrompt(e.target.value)} disabled={running}>
            {prompts.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))}
            <option value="">(Custom prompt only)</option>
          </select>
        </label>
      </div>
      <label className="files-field" title="Extra instructions for this file only, for example who is in the photo">
        {T.customPrompt}
        <textarea
          rows={2}
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          disabled={running}
          placeholder={
            revising
              ? "Optional. For example: make it shorter / fix the place name to Kamakura"
              : "Optional. For example: the person on the left is my grandmother"
          }
        />
      </label>
      {file.onlineOnly ? <p className="muted small">☁ Online-only: only the small thumbnail is sent.</p> : null}
      <div className="card-actions">
        {running ? (
          <button className="btn" onClick={() => stop.current?.abort()}>
            {T.stop}
          </button>
        ) : (
          <button className="btn" onClick={() => void generate()} disabled={!chosen && !custom.trim() && !revising}>
            {revising ? T.revise : T.generate}
          </button>
        )}
      </div>
      <ErrorBox message={error} />
      {running || raw ? (
        <div className="files-draft">
          {draft.text ? <div className="files-draft-text">{draft.text}</div> : null}
          {running ? <p className="muted small">{draft.thinking ? "Thinking..." : draft.text ? "Writing..." : "Waiting for the LLM..."}</p> : null}
        </div>
      ) : null}
      {done && draft.text ? (
        <div className="card-actions">
          <button
            className="btn btn-primary"
            onClick={() =>
              onUse(draft.text, {
                ...(chosen ? { prompt: chosen } : {}),
                ...(custom.trim() ? { customPrompt: custom.trim() } : {}),
                ...(model ? { model } : {}),
                ...(usedRevise ? { revised: true } : {}),
                at: Date.now(),
              })
            }
          >
            {usedRevise ? T.useThisRevision : T.useThisDraft}
          </button>
        </div>
      ) : null}
      {done && !draft.text ? <p className="small warn-text">The LLM returned no text.</p> : null}
    </div>
  );
}

/**
 * フォルダーの階層（開いた階層ごとに、ディスクと記録を合わせた一覧を読む）。
 * 行にマウスを乗せると ⟳ が出て、そのフォルダーをすべての同期先でスキャンできる（Differences と同じ）
 */
function FilesFolderTree({
  groupId,
  reloadKey,
  selected,
  onSelect,
}: {
  groupId: string;
  /** 変わったら、ルートと開いている階層を読み直す（スキャンが終わったとき） */
  reloadKey: unknown;
  selected: string;
  onSelect: (folder: string) => void;
}) {
  const [children, setChildren] = useState<Map<string, GroupFolder[]>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const running = useRunningScans(groupId);
  const load = useCallback(
    (p: string) => {
      api.groupFolders(groupId, p).then(
        (list) => setChildren((m) => new Map(m).set(p.toLowerCase(), list)),
        () => setChildren((m) => new Map(m).set(p.toLowerCase(), [])),
      );
    },
    [groupId],
  );
  useEffect(() => {
    load("");
    for (const p of expanded) load(p);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, reloadKey]);
  const toggle = (p: string) => {
    const opening = !expanded.has(p);
    if (opening && !children.has(p.toLowerCase())) load(p);
    setExpanded((s) => {
      const n = new Set(s);
      if (opening) n.add(p);
      else n.delete(p);
      return n;
    });
  };
  const render = (parent: string, depth: number) =>
    (children.get(parent.toLowerCase()) ?? []).map((c) => {
      const open = expanded.has(c.path);
      const kids = children.get(c.path.toLowerCase());
      return (
        <li key={c.path}>
          <div
            className={`tree-item${selected === c.path ? " active" : ""}${c.scanned ? "" : " tree-unscanned"}`}
            style={{ paddingLeft: 4 + depth * 14 }}
          >
            {kids === undefined || kids.length > 0 ? (
              <button className="tree-toggle" onClick={() => toggle(c.path)} aria-label={open ? "Collapse" : "Expand"}>
                {open ? "▾" : "▸"}
              </button>
            ) : (
              <span className="tree-toggle" />
            )}
            <button className="tree-name" onClick={() => onSelect(c.path)} title={c.scanned ? c.path : `${c.path} (${T.notScanned})`}>
              {c.name}
            </button>
            {isScanningFolder(running, c.path) ? (
              <span className="spinner" aria-label={T.scanInProgress} />
            ) : (
              <TreeScanButton groupId={groupId} folder={c.path} />
            )}
            {c.scanned ? null : <span className="small muted">{T.notScanned}</span>}
          </div>
          {open ? <ul>{render(c.path, depth + 1)}</ul> : null}
        </li>
      );
    });
  return (
    <nav className="diff-tree" aria-label="Folders">
      <div className={`tree-item${selected === "" ? " active" : ""}`}>
        <span className="tree-toggle" />
        <button className="tree-name" onClick={() => onSelect("")}>
          All folders
        </button>
      </div>
      <ul>{render("", 0)}</ul>
    </nav>
  );
}
