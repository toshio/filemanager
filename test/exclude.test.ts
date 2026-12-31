import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConfigStore } from "../src/server/config.ts";
import { DiffService } from "../src/server/diff/load.ts";
import { ExcludeMatcher, defaultExcludes } from "../src/server/exclude.ts";
import { JobManager } from "../src/server/jobs.ts";
import { LocationManager } from "../src/server/locations.ts";
import { makeTempDir, writeFile } from "./helpers/tmp.ts";

const T0 = 1_700_000_000_000;

test("除外パターン: ファイル名に、大文字・小文字を区別せずに当てる", () => {
  const m = defaultExcludes;
  assert.equal(m.matches("desktop.ini"), true);
  assert.equal(m.matches("2024/旅行/Desktop.INI"), true);
  assert.equal(m.matches("a/Thumbs.db"), true);
  assert.equal(m.matches("a/.DS_Store"), true);
  assert.equal(m.matches("docs/~$report.docx"), true);
  assert.equal(m.matches("メモ.gdoc"), true);
  assert.equal(m.matches("desktop.ini.jpg"), false);
  assert.equal(m.matches("desktop.ini/a.jpg"), false);
  assert.equal(m.matches("photo.jpg"), false);
  const q = new ExcludeMatcher(["IMG_????.tmp", "a.b"]);
  assert.equal(q.matches("x/img_0001.tmp"), true);
  assert.equal(q.matches("img_01.tmp"), false);
  assert.equal(q.matches("axb"), false); // . は文字どおり
});

test("除外したファイルは差分に出ず、同期もされない。数は同期先ごとに分かる", async () => {
  const base = makeTempDir();
  const mgr = new LocationManager(new ConfigStore(path.join(base, "config.json")), path.join(base, "data", "work"));
  const diffs = new DiffService(mgr);
  const jobs = new JobManager(mgr, { diffs, freeUpSpace: null });
  const g = mgr.createGroup("Photos");
  const mk = async (name: string) => {
    const p = path.join(base, name);
    fs.mkdirSync(p);
    return { root: p, id: (await mgr.addLocation(g.id, { name, path: p })).id };
  };
  const local = await mk("Local");
  const gd = await mk("GDrive");
  writeFile(local.root, "2024/a.jpg", "a", T0);
  writeFile(gd.root, "2024/a.jpg", "a", T0);
  writeFile(gd.root, "desktop.ini", "[.ShellClassInfo]", T0);
  writeFile(gd.root, "2024/desktop.ini", "[.ShellClassInfo]", T0);
  writeFile(local.root, "2024/Thumbs.db", "thumbs", T0);
  for (const id of [local.id, gd.id]) {
    const done = await jobs.wait(jobs.startScan(id).id);
    assert.equal(done.state, "completed");
  }
  const d = diffs.compute(g.id);
  assert.deepEqual(d.rows.filter((r) => r.status !== "identical").map((r) => r.key), []);
  assert.deepEqual(d.locations.map((l) => [l.name, l.excludedFiles]), [["Local", 1], ["GDrive", 2]]);
  assert.ok(d.excludePatterns.includes("desktop.ini"));
  // 各同期先にあるものはそのまま残る
  assert.ok(fs.existsSync(path.join(gd.root, "2024/desktop.ini")));
  assert.ok(!fs.existsSync(path.join(local.root, "2024/desktop.ini")));
});
