// S11. Settings: 同期グループの一覧と作成（docs/ui.md 5 章 S11）

import { useState } from "react";
import { api, errorMessage } from "../api.ts";
import { ErrorBox, Loading, PageHeader } from "../components/common.tsx";
import { useAsync } from "../hooks.ts";
import { navigate } from "../router.ts";
import { T } from "../terms.ts";

export function SettingsPage() {
  const groups = useAsync(() => api.groups(), []);
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const g = await api.createGroup(name, id.trim() || undefined);
      navigate(`/settings/groups/${encodeURIComponent(g.id)}`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader title={T.settings} />
      <section className="card">
        <h2>{T.syncGroups}</h2>
        <ErrorBox message={groups.error} />
        {groups.loading && !groups.data ? <Loading /> : null}
        {groups.data && groups.data.length > 0 ? (
          <ul className="link-list">
            {groups.data.map((g) => (
              <li key={g.id}>
                <a href={`#/settings/groups/${encodeURIComponent(g.id)}`}>{g.name}</a>
                <span className="muted"> · {g.locations.length} locations</span>
              </li>
            ))}
          </ul>
        ) : null}
        <form className="form-row" onSubmit={create}>
          <label>
            New group name
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Photos" />
          </label>
          <label title="Used in the page address (#/groups/<ID>). Letters, digits, - and _. Leave empty to generate one.">
            ID (optional)
            <input value={id} onChange={(e) => setId(e.target.value)} placeholder="e.g. photos" pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,63}" />
          </label>
          <button className="btn btn-primary" type="submit" disabled={busy || name.trim() === ""}>
            Create
          </button>
        </form>
        <ErrorBox message={error} />
      </section>
      <ViewerSettings />
      <LlmSettings />
    </>
  );
}

/** アプリの設定: ファイルビューワ（要件 13.4） */
function ViewerSettings() {
  const settings = useAsync(() => api.settings(), []);
  const [dir, setDir] = useState<string>();
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const current = settings.data?.viewer.thumbnailDir ?? "";
  const value = dir ?? current;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const r = await api.updateSettings({ viewer: { thumbnailDir: value.trim() } });
      setDir(r.viewer.thumbnailDir ?? "");
      setMessage(r.viewer.thumbnailDir ? "Saved." : "Saved. Thumbnails will not be cached.");
      settings.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h2>Viewer</h2>
      <ErrorBox message={settings.error} />
      <form className="form-row" onSubmit={save}>
        <label title="Where cached thumbnails are kept. It must not be inside a location. Leave empty to turn the cache off.">
          {T.thumbnailFolder}
          <input
            className="input-path"
            value={value}
            onChange={(e) => setDir(e.target.value)}
            placeholder="/mnt/c/FileManagerCache/thumbnails"
          />
        </label>
        <button className="btn btn-primary" type="submit" disabled={busy || value.trim() === current}>
          {T.save}
        </button>
      </form>
      <p className="muted small">
        Thumbnails will be cached here for Files (for example, for photos that are online-only on OneDrive). The folder is
        created if it does not exist. Cached thumbnails can be deleted at any time; they are made again when needed.
      </p>
      <ErrorBox message={error} />
      {message ? <p className="small ok-text">{message}</p> : null}
    </section>
  );
}

/** LLM の設定（説明の下書き、要件 13.5）。キーは画面に返さない */
function LlmSettings() {
  const settings = useAsync(() => api.settings(), []);
  const llm = settings.data?.llm;
  const [form, setForm] = useState<{ baseUrl: string; model: string; apiKey: string; temperature: string; timeoutSec: string }>();
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const initial = {
    baseUrl: llm?.baseUrl ?? "",
    model: llm?.model ?? "",
    apiKey: "",
    temperature: String(llm?.temperature ?? 0.3),
    timeoutSec: String(llm?.timeoutSec ?? 300),
  };
  const v = form ?? initial;
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...v, [k]: e.target.value });

  async function run(fn: () => Promise<string | undefined>) {
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      setMessage(await fn());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const temperature = Number(v.temperature);
      const timeoutSec = Number(v.timeoutSec);
      await api.updateLlm({
        baseUrl: v.baseUrl.trim(),
        model: v.model.trim(),
        ...(v.apiKey ? { apiKey: v.apiKey } : {}),
        ...(v.temperature.trim() !== "" ? { temperature } : {}),
        ...(v.timeoutSec.trim() !== "" ? { timeoutSec } : {}),
      });
      setForm(undefined);
      settings.reload();
      return v.baseUrl.trim() ? "Saved." : "Saved. AI drafts are turned off.";
    });
  };
  const removeKey = () =>
    void run(async () => {
      if (!llm) return undefined;
      await api.updateLlm({ baseUrl: llm.baseUrl, apiKey: "" });
      settings.reload();
      return "The API key was removed.";
    });
  const test = () =>
    void run(async () => {
      const r = await api.testLlm();
      if (!r.ok) throw new Error(r.message);
      return r.models.length ? `Connected. Models: ${r.models.join(", ")}` : "Connected.";
    });

  return (
    <section className="card">
      <h2>{T.llmServer}</h2>
      <ErrorBox message={settings.error} />
      <p className="muted small">
        Used by "{T.generateWithAi}" in Files. Any server with an OpenAI-compatible API works (for example LM Studio or Ollama). Use a
        model that can read images. Only a small copy of the image (up to 1536 px) and the file information are sent; the file itself is
        never changed.
      </p>
      <form onSubmit={save}>
        <div className="form-row">
          <label>
            Base URL
            <input className="input-path" value={v.baseUrl} onChange={set("baseUrl")} placeholder="http://localhost:1234/v1" size={34} />
          </label>
          <label title="Leave empty to use the model loaded on the server">
            Model
            <input value={v.model} onChange={set("model")} placeholder="(server default)" />
          </label>
        </div>
        <div className="form-row">
          <label title={llm?.hasApiKey ? "A key is saved. Enter a new one to replace it." : "Leave empty if the server does not need one"}>
            API key
            <input type="password" autoComplete="off" value={v.apiKey} onChange={set("apiKey")} placeholder={llm?.hasApiKey ? "(saved)" : "(none)"} />
          </label>
          <label>
            Temperature
            <input type="number" min={0} max={2} step={0.1} value={v.temperature} onChange={set("temperature")} style={{ width: 80 }} />
          </label>
          <label>
            Timeout (seconds)
            <input type="number" min={5} max={3600} step={1} value={v.timeoutSec} onChange={set("timeoutSec")} style={{ width: 90 }} />
          </label>
        </div>
        <div className="card-actions">
          {llm?.hasApiKey ? (
            <button type="button" className="btn" onClick={removeKey} disabled={busy}>
              Remove API key
            </button>
          ) : null}
          <button type="button" className="btn" onClick={test} disabled={busy || !llm || !!form}>
            {T.testConnection}
          </button>
          <button className="btn btn-primary" type="submit" disabled={busy || !form}>
            {T.save}
          </button>
        </div>
      </form>
      <ErrorBox message={error} />
      {message ? <p className="small ok-text">{message}</p> : null}
    </section>
  );
}
