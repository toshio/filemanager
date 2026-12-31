import { test } from "node:test";
import assert from "node:assert/strict";
import { type FileRec, type LocationInput, computeDiff } from "../src/server/diff/compare.ts";

const T0 = 1_700_000_000_000;

function f(path: string, size: number, mtimeMs = T0, hash?: string): FileRec {
  return { key: path.toLowerCase(), path, size, mtimeMs, hash };
}

function loc(name: string, files: FileRec[] | undefined, extra: Partial<LocationInput> = {}): LocationInput {
  return {
    id: name,
    name,
    priority: 0,
    state: files ? "included" : "not-connected",
    warnings: [],
    ...(files ? { files: new Map(files.map((x) => [x.key, x])) } : {}),
    unknownPrefixes: [],
    unreadableKeys: new Set(),
    noDeletePrefixes: [],
    ...extra,
  };
}

function diff(locations: LocationInput[], baseline?: FileRec[]) {
  return computeDiff({
    groupId: "g",
    groupName: "G",
    locations,
    baseline: baseline ? new Map(baseline.map((x) => [x.key, x])) : undefined,
  });
}

const row = (r: ReturnType<typeof diff>, key: string) => r.rows.find((x) => x.key === key);

test("初回: 片方にしかないファイルは New、同じパス・同じサイズは更新日時を問わず推定一致", () => {
  const r = diff([
    loc("Local", [f("a.jpg", 10), f("b.jpg", 5, T0)]),
    loc("Cloud", [f("b.jpg", 5, T0 + 86_400_000)]),
  ]);
  assert.equal(row(r, "a.jpg")?.status, "new");
  assert.equal(row(r, "a.jpg")?.action, "Copy from Local");
  assert.equal(row(r, "a.jpg")?.cells[1]?.state, "missing");
  assert.equal(row(r, "b.jpg")?.status, "identical");
  assert.equal(row(r, "b.jpg")?.likely, true);
  assert.equal(r.hasBaseline, false);
  assert.equal(r.counts.new, 1);
});

test("内容の不一致（初回）: 最も新しい版を既定にし、要確認にする", () => {
  const r = diff([loc("Local", [f("a.jpg", 10, T0)]), loc("Cloud", [f("a.jpg", 12, T0 + 60_000)])]);
  const a = row(r, "a.jpg")!;
  assert.equal(a.status, "conflict");
  assert.equal(a.action, "Copy from Cloud");
  assert.equal(a.needsReview, true);
  assert.equal(a.cells[1]?.newest, true);
  assert.equal(a.cells[0]?.state, "different");
});

test("ハッシュがあれば、サイズと更新日時が同じでもハッシュで決める", () => {
  const r = diff([loc("A", [f("a", 3, T0, "h1")]), loc("B", [f("a", 3, T0, "h2")])]);
  assert.equal(row(r, "a")?.status, "conflict");
  const same = diff([loc("A", [f("a", 3, T0, "h1")]), loc("B", [f("a", 3, T0 + 600_000, "h1")])]);
  assert.equal(row(same, "a")?.status, "identical");
  assert.equal(row(same, "a")?.mtimeDrift, true);
});

test("前回の同期状態あり: サイズが同じで更新日時が違い、ハッシュが揃っていなければ Needs hash", () => {
  const base = [f("a", 3, T0, "h")];
  const r = diff([loc("A", [f("a", 3, T0, "h")]), loc("B", [f("a", 3, T0 + 600_000)])], base);
  assert.equal(row(r, "a")?.status, "needs-hash");
  assert.deepEqual(r.needsHash, { files: 1, bytes: 3 });
});

test("削除: 前回の同期状態にあり、一部から消え、残りは変わっていない", () => {
  const base = [f("a", 3, T0, "h")];
  const r = diff([loc("A", []), loc("B", [f("a", 3, T0, "h")])], base);
  assert.equal(row(r, "a")?.status, "deleted");
  assert.equal(row(r, "a")?.reason, "Deleted on A");
  // 残っている側で変更されていれば、削除ではなく要確認の不一致
  const r2 = diff([loc("A", []), loc("B", [f("a", 4, T0 + 60_000)])], base);
  assert.equal(row(r2, "a")?.status, "conflict");
  assert.equal(row(r2, "a")?.needsReview, true);
});

test("削除の根拠にしない: 読めなかったディレクトリ、スキャン中・急な減少の確認待ちの範囲", () => {
  const base = [f("d/a", 3, T0, "h")];
  const unknown = diff([loc("A", [], { unknownPrefixes: ["d/"] }), loc("B", [f("d/a", 3, T0, "h")])], base);
  assert.equal(row(unknown, "d/a")?.status, "identical", "不明な同期先は比べない");
  assert.equal(row(unknown, "d/a")?.cells[0]?.state, "unknown");
  const noBasis = diff([loc("A", [], { noDeletePrefixes: ["d/"] }), loc("B", [f("d/a", 3, T0, "h")])], base);
  assert.equal(row(noBasis, "d/a")?.status, "new");
  assert.equal(row(noBasis, "d/a")?.action, "Skip");
  assert.equal(row(noBasis, "d/a")?.needsReview, true);
});

test("内容の不一致（前回の同期状態あり）: 変わったのが 1 か所だけなら、その版を既定にする", () => {
  const base = [f("a", 3, T0, "h")];
  const r = diff(
    [loc("A", [f("a", 3, T0, "h")]), loc("B", [f("a", 9, T0 - 60_000, "x")]), loc("C", [f("a", 3, T0, "h")])],
    base,
  );
  const a = row(r, "a")!;
  assert.equal(a.status, "conflict");
  assert.equal(a.action, "Copy from B");
  assert.equal(a.needsReview, undefined);
  assert.match(a.reason, /Only B has changed/);
});

test("移動: 一部の同期先で別のパスに同じ中身があり、ほかの同期先は元のまま", () => {
  const base = [f("old/a.jpg", 7, T0, "h")];
  const r = diff([loc("A", [f("new/a.jpg", 7, T0, "h")]), loc("B", [f("old/a.jpg", 7, T0, "h")])], base);
  assert.equal(r.rows.length, 1);
  const m = r.rows[0]!;
  assert.equal(m.status, "moved");
  assert.equal(m.fromPath, "old/a.jpg");
  assert.equal(m.path, "new/a.jpg");
  assert.equal(m.cells[0]?.state, "moved");
  assert.equal(m.cells[1]?.state, "present");
});

test("名前の不一致: 大文字・小文字だけが違い、中身は同じ", () => {
  const r = diff([loc("A", [f("IMG.jpg", 3, T0, "h")]), loc("B", [{ ...f("img.jpg", 3, T0, "h"), key: "img.jpg" }])]);
  const a = row(r, "img.jpg")!;
  assert.equal(a.status, "case-mismatch");
  assert.equal(a.action, "Rename to match A");
});

test("未接続の同期先は判定から外し、ないことを根拠にしない", () => {
  const r = diff([loc("A", [f("a", 3)]), loc("B", [f("a", 3)]), loc("HDD", undefined)]);
  assert.equal(row(r, "a")?.status, "identical");
  assert.equal(row(r, "a")?.cells[2]?.state, "excluded");
});

test("更新日時だけが違う: 2 秒以内の差の同期先が並んでいても、既定の選択肢が選択肢の中にある", () => {
  // Local が OneDrive より 1 秒新しく（同じまとまり）、Google Drive だけが大きく違う
  const r = diff([
    loc("Local", [f("a.jpg", 10, T0 + 1000, "h")]),
    loc("OneDrive", [f("a.jpg", 10, T0, "h")]),
    loc("Google Drive", [f("a.jpg", 10, T0 + 600_000, "h")]),
  ]);
  const a = row(r, "a.jpg")!;
  assert.equal(a.mtimeDrift, true);
  assert.deepEqual(a.options.map((o) => o.id), ["touch:Local", "touch:Google Drive", "skip"]);
  assert.equal(a.defaultAction, "touch:Local");
});

// ---- 一部だけを持つ同期先（要件 4 の 7） ----

function diffWith(locations: LocationInput[], baseline?: FileRec[], rules?: { pattern: string; source: string }[]) {
  return computeDiff({
    groupId: "g",
    groupName: "G",
    locations,
    baseline: baseline ? new Map(baseline.map((x) => [x.key, x])) : undefined,
    ...(rules ? { rules } : {}),
  });
}

test("一部だけを持つ同期先: ないファイルは配らず（Not kept）、新しいファイルはほかへ配る", () => {
  const r = diffWith(
    [
      loc("Local", [f("2026/new.mp4", 10, T0, "n")], { partial: true }),
      loc("Drive", [f("2020/old.mp4", 20, T0, "o")]),
      loc("HDD", [f("2020/old.mp4", 20, T0, "o")]),
    ],
    [f("2020/old.mp4", 20, T0, "o")],
  );
  const old = row(r, "2020/old.mp4")!;
  assert.equal(old.status, "identical");
  assert.equal(old.cells[0]?.state, "not-kept");
  const n = row(r, "2026/new.mp4")!;
  assert.equal(n.status, "new");
  assert.equal(n.defaultAction, "copy:Local");
  assert.equal(r.locations[0]?.partial, true);
});

test("一部だけを持つ同期先: そこで消したファイルは、ほかの同期先から消さない", () => {
  const r = diffWith(
    [loc("Local", [], { partial: true }), loc("Drive", [f("a.mp4", 10, T0, "h")]), loc("HDD", [f("a.mp4", 10, T0, "h")])],
    [f("a.mp4", 10, T0, "h")],
  );
  assert.equal(row(r, "a.mp4")?.status, "identical");
  assert.equal(r.counts.deleted, 0);
});

test("一部だけを持つ同期先: ほかの同期先の間では、今までどおり配る。そこでの変更はほかへ配る", () => {
  const r = diffWith(
    [
      loc("Local", [f("b.mp4", 12, T0 + 60_000, "b2")], { partial: true }),
      loc("Drive", [f("a.mp4", 10, T0, "h"), f("b.mp4", 10, T0, "b1")]),
      loc("HDD", [f("b.mp4", 10, T0, "b1")]),
    ],
    [f("b.mp4", 10, T0, "b1")],
  );
  const a = row(r, "a.mp4")!;
  assert.equal(a.status, "new");
  assert.equal(a.defaultAction, "copy:Drive");
  assert.equal(a.cells[0]?.state, "not-kept");
  const b = row(r, "b.mp4")!;
  assert.equal(b.status, "conflict");
  assert.equal(b.defaultAction, "copy:Local");
});

test("一部だけを持つ同期先: そこでの移動は移動とみなさない。ほかでの移動は、持っていなければ関係しない", () => {
  const base = [f("x/a.mp4", 10, T0, "h")];
  const r = diffWith(
    [loc("Local", [f("y/a.mp4", 10, T0, "h")], { partial: true }), loc("Drive", base), loc("HDD", base)],
    base,
  );
  assert.equal(r.counts.moved, 0);
  assert.equal(row(r, "y/a.mp4")?.status, "new");
  const r2 = diffWith(
    [loc("Local", [], { partial: true }), loc("Drive", [f("y/a.mp4", 10, T0, "h")]), loc("HDD", base)],
    base,
  );
  const m = r2.rows.find((x) => x.status === "moved")!;
  assert.equal(m.key, "y/a.mp4");
  assert.equal(m.cells[0]?.state, "not-kept");
});

// ---- 元にする同期先の決まり（要件 6.7） ----

const PICASA = [{ pattern: ".picasa.ini", source: "Local" }];

test("決まり: 中身が違えば、元の同期先からコピーを既定にし、要確認にしない", () => {
  const r = diffWith(
    [loc("Local", [f("2026/.picasa.ini", 120, T0, "new")]), loc("Drive", [f("2026/.Picasa.ini", 100, T0 + 60_000, "old")])],
    undefined,
    PICASA,
  );
  const x = row(r, "2026/.picasa.ini")!;
  assert.equal(x.status, "conflict");
  assert.equal(x.defaultAction, "copy:Local");
  assert.equal(x.needsReview, false);
  assert.equal(x.rule, ".picasa.ini");
  assert.equal(r.ruleRows, 1);
});

test("決まり: サイズが同じで日時だけ違うときは、ハッシュを計算せずにコピーする", () => {
  const r = diffWith(
    [loc("Local", [f(".picasa.ini", 100, T0 + 60_000)]), loc("Drive", [f(".picasa.ini", 100, T0)])],
    [f(".picasa.ini", 100, T0)],
    PICASA,
  );
  const x = row(r, ".picasa.ini")!;
  assert.equal(x.status, "conflict");
  assert.equal(x.defaultAction, "copy:Local");
  assert.equal(r.needsHash.files, 0);
});

test("決まり: 元の同期先になければ何もしない。ない同期先へは配る。同じなら一致のまま", () => {
  const r = diffWith(
    [
      loc("Local", [f("a/.picasa.ini", 10, T0, "h"), f("c/.picasa.ini", 10, T0, "h")]),
      loc("Drive", [f("b/.picasa.ini", 10, T0, "h"), f("c/.picasa.ini", 10, T0, "h")]),
    ],
    undefined,
    PICASA,
  );
  assert.equal(row(r, "a/.picasa.ini")?.defaultAction, "copy:Local");
  const b = row(r, "b/.picasa.ini")!;
  assert.equal(b.status, "identical");
  assert.deepEqual(b.options, []);
  assert.equal(row(r, "c/.picasa.ini")?.status, "identical");
  assert.equal(r.ruleRows, 1);
});

test("決まり: 元の同期先が未接続なら既定は Skip", () => {
  const r = diffWith(
    [loc("Local", undefined), loc("Drive", [f(".picasa.ini", 10, T0, "a")]), loc("HDD", [f(".picasa.ini", 12, T0, "b")])],
    undefined,
    PICASA,
  );
  assert.equal(row(r, ".picasa.ini")?.defaultAction, "skip");
  assert.equal(r.ruleRows, 0);
});

// ---- マスタの同期先（要件 6.3 の 2） ----

function diffPrimary(locations: LocationInput[], primary: string, baseline?: FileRec[]) {
  return computeDiff({
    groupId: "g",
    groupName: "G",
    locations,
    baseline: baseline ? new Map(baseline.map((x) => [x.key, x])) : undefined,
    primary,
  });
}

test("マスタ: 初回の内容の不一致は、日時が古くてもマスタの版を既定にする。より新しい版があれば要確認", () => {
  const r = diffPrimary(
    [
      loc("OneDrive", [f("a.jpg", 10, T0 + 60_000, "x"), f("b.jpg", 10, T0, "x")]),
      loc("Local", [f("a.jpg", 12, T0, "y"), f("b.jpg", 12, T0 + 60_000, "y")]),
    ],
    "Local",
  );
  const a = row(r, "a.jpg")!;
  assert.equal(a.defaultAction, "copy:Local");
  assert.equal(a.needsReview, true);
  assert.match(a.reason, /Local is the primary location, but OneDrive has a newer version/);
  const b = row(r, "b.jpg")!;
  assert.equal(b.defaultAction, "copy:Local");
  assert.equal(b.needsReview, undefined);
});

test("マスタ: 前回からほかの同期先だけ変わったときも、マスタの版を既定にして要確認にする", () => {
  const r = diffPrimary(
    [loc("Local", [f("a.jpg", 12, T0, "old")]), loc("Google Drive", [f("a.jpg", 10, T0, "new")])],
    "Local",
    [f("a.jpg", 12, T0, "old")],
  );
  const a = row(r, "a.jpg")!;
  assert.equal(a.defaultAction, "copy:Local");
  assert.equal(a.needsReview, true);
  assert.equal(a.reason, "Local is the primary location, but only Google Drive has changed since the last sync");
  // マスタだけが変わったときは要確認にしない
  const r2 = diffPrimary(
    [loc("Local", [f("a.jpg", 14, T0 + 60_000, "new")]), loc("Google Drive", [f("a.jpg", 12, T0, "old")])],
    "Local",
    [f("a.jpg", 12, T0, "old")],
  );
  assert.equal(row(r2, "a.jpg")?.defaultAction, "copy:Local");
  assert.equal(row(r2, "a.jpg")?.needsReview, undefined);
  // マスタがなければ、変わった同期先の版
  const r3 = diff(
    [loc("Local", [f("a.jpg", 12, T0, "old")]), loc("Google Drive", [f("a.jpg", 10, T0, "new")])],
    [f("a.jpg", 12, T0, "old")],
  );
  assert.equal(row(r3, "a.jpg")?.defaultAction, "copy:Google Drive");
});

test("マスタ: マスタが未接続、またはマスタに版がなければ、最も新しい版を既定にする", () => {
  const r = diffPrimary(
    [loc("Local", undefined), loc("OneDrive", [f("a.jpg", 10, T0, "x")]), loc("HDD", [f("a.jpg", 12, T0 + 60_000, "y")])],
    "Local",
  );
  assert.equal(row(r, "a.jpg")?.defaultAction, "copy:HDD");
  const r2 = diffPrimary(
    [loc("Local", []), loc("OneDrive", [f("a.jpg", 10, T0, "x")]), loc("HDD", [f("a.jpg", 12, T0 + 60_000, "y")])],
    "Local",
  );
  assert.equal(row(r2, "a.jpg")?.defaultAction, "copy:HDD");
});
