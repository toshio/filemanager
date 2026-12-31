// S11. Settings: 同期グループの編集と同期先の追加（docs/ui.md 5 章 S11）

import { useEffect, useState } from "react";
import type { DescribePrompt, GroupStatus, HashingMode, LocationCheckResult, SourceRule } from "../../shared/types.ts";
import { api, errorMessage } from "../api.ts";
import { ConnectionBadge, ErrorBox, Loading, PageHeader } from "../components/common.tsx";
import { useAsync } from "../hooks.ts";
import { navigate } from "../router.ts";
import { HASHING_LABEL, T } from "../terms.ts";

export function GroupEditPage({ groupId }: { groupId: string }) {
  const group = useAsync(() => api.group(groupId), [groupId]);
  const [error, setError] = useState<string>();

  async function run(fn: () => Promise<unknown>): Promise<boolean> {
    setError(undefined);
    try {
      await fn();
      group.reload();
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    }
  }

  if (group.error) return <ErrorBox message={group.error} />;
  if (!group.data) return <Loading />;
  const g = group.data;

  function move(index: number, delta: number) {
    const ids = g.locations.map((l) => l.id);
    const j = index + delta;
    if (j < 0 || j >= ids.length) return;
    [ids[index], ids[j]] = [ids[j]!, ids[index]!];
    void run(() => api.updateGroup(g.id, { locationOrder: ids }));
  }

  return (
    <>
      <PageHeader title={`Edit sync group: ${g.name}`} />
      <ErrorBox message={error} />

      <section className="card">
        <RenameForm group={g} onSave={(name) => run(() => api.updateGroup(g.id, { name }))} />
      </section>

      <section className="card">
        <h2>{T.locations}</h2>
        <p className="muted">Locations higher in the list have higher priority.</p>
        {g.locations.length === 0 ? (
          <p className="muted">No locations yet.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{T.priority}</th>
                <th>{T.name}</th>
                <th>{T.path}</th>
                <th>{T.status}</th>
                <th>{T.hashing}</th>
                <th title="Partial: only some files are kept here. Its new and changed files are copied to the other locations, but files are never copied to it, and files removed from it are not deleted elsewhere.">
                  {T.keeps}
                </th>
                <th />
              </tr>
            </thead>
            <tbody>
              {g.locations.map((l, i) => (
                <tr key={l.id}>
                  <td className="num">{l.priority}</td>
                  <td>{l.name}</td>
                  <td className="path">{l.path}</td>
                  <td>
                    <ConnectionBadge state={l.connection} message={l.message} />
                  </td>
                  <td>
                    <select
                      value={l.hashing}
                      onChange={(e) =>
                        run(() =>
                          api.updateGroup(g.id, { locations: [{ id: l.id, hashing: e.target.value as HashingMode }] }),
                        )
                      }
                    >
                      <option value="on-scan">{HASHING_LABEL["on-scan"]}</option>
                      <option value="on-demand">{HASHING_LABEL["on-demand"]}</option>
                    </select>
                  </td>
                  <td>
                    <select
                      value={l.partial ? "partial" : "all"}
                      onChange={(e) =>
                        run(() =>
                          api.updateGroup(g.id, { locations: [{ id: l.id, partial: e.target.value === "partial" }] }),
                        )
                      }
                    >
                      <option value="all">{T.keepsAll}</option>
                      <option value="partial">{T.keepsPartial}</option>
                    </select>
                  </td>
                  <td className="row-actions">
                    <button className="btn btn-small" disabled={i === 0} onClick={() => move(i, -1)} title={T.moveUp}>
                      ↑
                    </button>
                    <button
                      className="btn btn-small"
                      disabled={i === g.locations.length - 1}
                      onClick={() => move(i, 1)}
                      title={T.moveDown}
                    >
                      ↓
                    </button>
                    <button
                      className="btn btn-small btn-danger"
                      onClick={() => {
                        if (
                          window.confirm(
                            `Remove "${l.name}" from this sync group?\n\nFiles and the database in this location will not be deleted.`,
                          )
                        ) {
                          void run(() => api.removeLocation(g.id, l.id));
                        }
                      }}
                    >
                      {T.remove}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {g.locations.length > 0 ? (
          <p>
            <label title="When files differ, copy from this location by default. If another location changed the file since the last sync or has a newer version, the file is marked Needs review. Without a primary location, the changed or newest version is the default.">
              {T.primary}:{" "}
              <select
                value={g.primary ?? ""}
                onChange={(e) => run(() => api.updateGroup(g.id, { primary: e.target.value === "" ? null : e.target.value }))}
              >
                <option value="">{T.primaryNone}</option>
                {g.locations.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
            </label>
          </p>
        ) : null}
      </section>

      {g.locations.length > 0 ? (
        <section className="card">
          <RulesForm group={g} onSave={(rules) => run(() => api.updateGroup(g.id, { rules }))} />
        </section>
      ) : null}

      <section className="card">
        <AddLocationForm groupId={g.id} onAdded={() => group.reload()} />
      </section>

      <section className="card">
        <PromptsForm group={g} onSave={(prompts) => run(() => api.updateGroup(g.id, { prompts }))} />
      </section>

      <section className="card danger-zone">
        <h2>{T.deleteGroup}</h2>
        <p className="muted">
          Removes this sync group from filemanager. Files and databases in its locations will not be deleted.
        </p>
        <button
          className="btn btn-danger"
          onClick={() => {
            if (window.confirm(`Delete sync group "${g.name}"?\n\nFiles and databases will not be deleted.`)) {
              void (async () => {
                try {
                  await api.deleteGroup(g.id);
                  navigate("/settings");
                } catch (e) {
                  setError(errorMessage(e));
                }
              })();
            }
          }}
        >
          {T.deleteGroup}
        </button>
      </section>
    </>
  );
}

function RenameForm({ group, onSave }: { group: GroupStatus; onSave: (name: string) => Promise<unknown> }) {
  const [name, setName] = useState(group.name);
  useEffect(() => setName(group.name), [group.name]);
  return (
    <form
      className="form-row"
      onSubmit={(e) => {
        e.preventDefault();
        void onSave(name);
      }}
    >
      <label>
        {T.name}
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <button className="btn" type="submit" disabled={name.trim() === "" || name === group.name}>
        {T.save}
      </button>
    </form>
  );
}

/** 元にする同期先の決まり（要件 6.7、docs/ui.md S11） */
function RulesForm({ group, onSave }: { group: GroupStatus; onSave: (rules: SourceRule[]) => Promise<unknown> }) {
  const [pattern, setPattern] = useState("");
  const [source, setSource] = useState(group.locations[0]?.id ?? "");
  const nameOf = (id: string) => group.locations.find((l) => l.id === id)?.name ?? "(removed)";
  const p = pattern.trim();
  const valid = p !== "" && !p.includes("/") && !group.rules.some((r) => r.pattern.toLowerCase() === p.toLowerCase());
  return (
    <>
      <h2>{T.sourceRules}</h2>
      <p className="muted">
        Files whose name matches a pattern always come from the chosen location. When they differ, the default action is
        to copy from it, without computing hashes. When the file is not there, the other locations are left as they are.
        Use <code>*</code> and <code>?</code> as wildcards. Uppercase and lowercase are not distinguished.
      </p>
      {group.rules.length > 0 ? (
        <table className="table">
          <thead>
            <tr>
              <th>{T.pattern}</th>
              <th>{T.alwaysFrom}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {group.rules.map((r) => (
              <tr key={r.pattern}>
                <td className="path">{r.pattern}</td>
                <td>{nameOf(r.source)}</td>
                <td className="row-actions">
                  <button
                    className="btn btn-small btn-danger"
                    onClick={() => void onSave(group.rules.filter((x) => x.pattern !== r.pattern))}
                  >
                    {T.remove}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <form
        className="form-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          void onSave([...group.rules, { pattern: p, source }]).then(() => setPattern(""));
        }}
      >
        <label>
          {T.pattern}
          <input value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder=".picasa.ini" />
        </label>
        <label>
          {T.alwaysFrom}
          <select value={source} onChange={(e) => setSource(e.target.value)}>
            {group.locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
        </label>
        <button className="btn" type="submit" disabled={!valid}>
          {T.add}
        </button>
      </form>
    </>
  );
}

/** 説明の下書きのプロンプト（要件 13.5）。登録していなければ既定のプロンプトを使う */
function PromptsForm({ group, onSave }: { group: GroupStatus; onSave: (prompts: DescribePrompt[]) => Promise<unknown> }) {
  const list = group.prompts;
  // 編集中の行（-1 は新しいプロンプト）
  const [editing, setEditing] = useState<number>();
  const [name, setName] = useState("");
  const [system, setSystem] = useState("");
  const [exts, setExts] = useState("");
  const open = (i: number) => {
    const p = list[i];
    setEditing(i);
    setName(p?.name ?? "");
    setSystem(p?.system ?? "");
    setExts((p?.extensions ?? []).join(", "));
  };
  const n = name.trim();
  const duplicate = list.some((p, i) => i !== editing && p.name.toLowerCase() === n.toLowerCase());
  const valid = n !== "" && system.trim() !== "" && !duplicate;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!valid || editing === undefined) return;
    const extensions = exts
      .split(/[,\s]+/)
      .map((x) => x.trim())
      .filter(Boolean);
    const p: DescribePrompt = { name: n, system, ...(extensions.length ? { extensions } : {}) };
    const next = editing < 0 ? [...list, p] : list.map((x, i) => (i === editing ? p : x));
    if ((await onSave(next)) !== false) setEditing(undefined);
  };
  const move = (i: number, d: number) => {
    const next = [...list];
    const [p] = next.splice(i, 1);
    next.splice(i + d, 0, p!);
    void onSave(next);
  };
  return (
    <>
      <h2>{T.prompts}</h2>
      <p className="muted">
        Instructions for "{T.generateWithAi}" in Files. You choose one when you generate a draft, and you can add a custom prompt
        for each file. You can use <code>{"{path}"}</code> <code>{"{folder}"}</code> <code>{"{name}"}</code> <code>{"{taken}"}</code>{" "}
        <code>{"{camera}"}</code> <code>{"{gps}"}</code> <code>{"{current}"}</code> in a prompt. If file types are set, the prompt
        is offered first for those files.
        {group.defaultPrompts ? " These are the built-in prompts; editing one saves your own list for this group." : ""}
      </p>
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>File types</th>
            <th>{T.prompt}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.map((p, i) => (
            <tr key={p.name}>
              <td>{p.name}</td>
              <td className="small">{p.extensions?.join(" ") ?? "All"}</td>
              <td className="small muted ellipsis" style={{ maxWidth: 420 }} title={p.system}>
                {p.system.split("\n")[0]}
              </td>
              <td className="row-actions">
                <button className="btn btn-small" onClick={() => move(i, -1)} disabled={i === 0} aria-label={T.moveUp}>
                  ↑
                </button>
                <button className="btn btn-small" onClick={() => move(i, 1)} disabled={i === list.length - 1} aria-label="Move down">
                  ↓
                </button>
                <button className="btn btn-small" onClick={() => open(i)}>
                  Edit
                </button>
                <button
                  className="btn btn-small btn-danger"
                  disabled={list.length <= 1 && group.defaultPrompts}
                  onClick={() => {
                    if (window.confirm(`Remove the prompt "${p.name}"?`)) void onSave(list.filter((_, j) => j !== i));
                  }}
                >
                  {T.remove}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {editing === undefined ? (
        <div className="card-actions">
          {!group.defaultPrompts ? (
            <button
              className="btn"
              onClick={() => {
                if (window.confirm("Replace the prompts of this group with the built-in prompts?")) void onSave([]);
              }}
            >
              Use built-in prompts
            </button>
          ) : null}
          <button className="btn" onClick={() => open(-1)}>
            + Add prompt
          </button>
        </div>
      ) : (
        <form onSubmit={(e) => void submit(e)}>
          <div className="form-row">
            <label>
              Name
              <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="Photo" />
            </label>
            <label title="Extensions separated by commas. Leave empty for all files.">
              File types
              <input value={exts} onChange={(e) => setExts(e.target.value)} placeholder=".jpg, .heic (empty = all)" />
            </label>
          </div>
          <label className="files-field">
            {T.prompt}
            <textarea rows={8} value={system} onChange={(e) => setSystem(e.target.value)} maxLength={8000} />
          </label>
          {duplicate ? <p className="small warn-text">A prompt with this name already exists.</p> : null}
          <div className="card-actions">
            <button type="button" className="btn" onClick={() => setEditing(undefined)}>
              {T.cancel}
            </button>
            <button className="btn btn-primary" type="submit" disabled={!valid}>
              {T.save}
            </button>
          </div>
        </form>
      )}
    </>
  );
}

function AddLocationForm({ groupId, onAdded }: { groupId: string; onAdded: () => void }) {
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [check, setCheck] = useState<LocationCheckResult>();
  const [hashing, setHashing] = useState<HashingMode>("on-scan");
  const [partial, setPartial] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function doCheck() {
    setBusy(true);
    setError(undefined);
    try {
      const r = await api.checkLocation(groupId, path.trim());
      setCheck(r);
      if (r.kind !== "blocked") setHashing(r.suggestedHashing);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function doAdd() {
    setBusy(true);
    setError(undefined);
    try {
      await api.addLocation(groupId, {
        name: name.trim(),
        path: path.trim(),
        hashing,
        ...(check?.kind === "path-update" ? {} : { partial }),
      });
      setName("");
      setPath("");
      setPartial(false);
      setCheck(undefined);
      onAdded();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h2>Add location</h2>
      <div className="form-grid">
        <label>
          {T.name}
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. OneDrive" />
        </label>
        <label>
          {T.path}
          <input
            value={path}
            onChange={(e) => {
              setPath(e.target.value);
              setCheck(undefined);
            }}
            placeholder="/mnt/c/Users/you/Pictures"
            className="input-path"
          />
        </label>
      </div>
      <div className="form-actions">
        <button className="btn" onClick={doCheck} disabled={busy || path.trim() === ""}>
          {T.check}
        </button>
      </div>
      {check ? (
        <div className={`check-result ${check.kind === "blocked" ? "alert alert-error" : "alert alert-info"}`}>
          {check.kind === "blocked" ? (
            <p>✕ {check.reason}</p>
          ) : (
            <>
              <ul>
                {check.notes.map((n) => (
                  <li key={n}>✓ {n}</li>
                ))}
              </ul>
              <label className="inline">
                {T.hashing}
                <select value={hashing} onChange={(e) => setHashing(e.target.value as HashingMode)}>
                  <option value="on-scan">{HASHING_LABEL["on-scan"]}</option>
                  <option value="on-demand">{HASHING_LABEL["on-demand"]}</option>
                </select>
              </label>
              {check.kind !== "path-update" ? (
                <label
                  className="inline"
                  title="Partial: only some files are kept here. Its new and changed files are copied to the other locations, but files are never copied to it, and files removed from it are not deleted elsewhere."
                >
                  {T.keeps}
                  <select value={partial ? "partial" : "all"} onChange={(e) => setPartial(e.target.value === "partial")}>
                    <option value="all">{T.keepsAll}</option>
                    <option value="partial">{T.keepsPartial}</option>
                  </select>
                </label>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      <ErrorBox message={error} />
      <div className="form-actions">
        <button
          className="btn btn-primary"
          onClick={doAdd}
          disabled={busy || !check || check.kind === "blocked" || name.trim() === ""}
        >
          {T.add}
        </button>
      </div>
    </>
  );
}
