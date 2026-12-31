import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConfigError, ConfigStore, DEFAULT_HOST, DEFAULT_PORT, loadConfig, parseConfig } from "../src/server/config.ts";
import { makeTempDir } from "./helpers/tmp.ts";

test("config.json がなければ既定値", () => {
  const dir = makeTempDir();
  const cfg = loadConfig(path.join(dir, "config.json"));
  assert.deepEqual(cfg, { server: { host: DEFAULT_HOST, port: DEFAULT_PORT }, groups: [] });
});

test("不正な内容は ConfigError", () => {
  assert.throws(() => parseConfig({ server: { port: 0 } }), ConfigError);
  assert.throws(() => parseConfig({ groups: [{ id: "g", name: "x", locations: [{ id: "l", name: "a", path: "relative" }] }] }), ConfigError);
});

test("ConfigStore.update は保存し、例外のときは何も変えない", () => {
  const dir = makeTempDir();
  const file = path.join(dir, "config.json");
  const store = new ConfigStore(file);
  store.update((c) => {
    c.groups.push({ id: "g1", name: "Photos", locations: [] });
  });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).groups[0].name, "Photos");
  assert.throws(() =>
    store.update((c) => {
      c.groups[0]!.name = "changed";
      throw new Error("boom");
    }),
  );
  assert.equal(store.get().groups[0]!.name, "Photos");
  assert.equal(new ConfigStore(file).get().groups[0]!.name, "Photos");
});

test("同期先の partial と、グループの rules を読み書きする", () => {
  const raw = {
    groups: [
      {
        id: "g",
        name: "Video",
        locations: [{ id: "l", name: "Local", path: "/mnt/c/v", hashing: "on-scan", partial: true }],
        rules: [{ pattern: ".picasa.ini", source: "l" }],
        primary: "l",
      },
    ],
  };
  const cfg = parseConfig(raw);
  assert.equal(cfg.groups[0]!.locations[0]!.partial, true);
  assert.deepEqual(cfg.groups[0]!.rules, [{ pattern: ".picasa.ini", source: "l" }]);
  assert.equal(cfg.groups[0]!.primary, "l");
  assert.deepEqual(parseConfig(JSON.parse(JSON.stringify(cfg))), cfg);
  assert.throws(() => parseConfig({ groups: [{ ...raw.groups[0], rules: [{ pattern: "a/b", source: "l" }] }] }), ConfigError);
  assert.throws(() => parseConfig({ groups: [{ ...raw.groups[0], primary: 1 }] }), ConfigError);
});

test("config.example.json は読み込める", () => {
  const cfg = loadConfig(new URL("../config.example.json", import.meta.url).pathname);
  assert.equal(cfg.groups.length, 2);
  assert.equal(cfg.groups[0]!.rules?.[0]?.pattern, ".picasa.ini");
  assert.equal(cfg.groups[1]!.locations[0]!.partial, true);
  assert.equal(cfg.groups[0]!.primary, "example-photos-local");
});

test("ID の重複は読み込まない", () => {
  const loc = (id: string) => ({ id, name: id, path: `/mnt/c/${id}`, hashing: "on-scan" });
  assert.throws(
    () => parseConfig({ groups: [{ id: "photos", name: "A", locations: [] }, { id: "Photos", name: "B", locations: [] }] }),
    /group ID "Photos" is used twice/,
  );
  assert.throws(
    () => parseConfig({ groups: [{ id: "a", name: "A", locations: [loc("x")] }, { id: "b", name: "B", locations: [loc("x")] }] }),
    /location ID "x" is used twice/,
  );
});

test("viewer.thumbnailDir: 絶対パスだけ", () => {
  assert.equal(parseConfig({ viewer: { thumbnailDir: "/mnt/c/Cache" } }).viewer?.thumbnailDir, "/mnt/c/Cache");
  assert.equal(parseConfig({ viewer: {} }).viewer, undefined);
  assert.throws(() => parseConfig({ viewer: { thumbnailDir: "cache" } }), /absolute path/);
});
