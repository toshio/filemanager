import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mediaKindOf, readMediaInfo } from "../src/server/preview/metadata.ts";
import { makeTempDir, writeFile } from "./helpers/tmp.ts";

// ---- テスト用のファイルを組み立てる ----

type Entry = { tag: number; type: 2 | 3 | 4 | 5; value: string | number | number[] };

/** リトルエンディアンの TIFF（IFD0 と、必要なら Exif・GPS の IFD） */
function tiff(ifd0: Entry[], exif: Entry[] = [], gps: Entry[] = []): Buffer {
  const ifds: Entry[][] = [ifd0, exif, gps].filter((x, i) => i === 0 || x.length > 0);
  // IFD0 に子の IFD への参照を足す（値はあとで埋める）
  const withPtr = [...ifd0];
  if (exif.length) withPtr.push({ tag: 0x8769, type: 4, value: 0 });
  if (gps.length) withPtr.push({ tag: 0x8825, type: 4, value: 0 });
  ifds[0] = withPtr;
  const ifdSize = (es: Entry[]) => 2 + es.length * 12 + 4;
  const offsets: number[] = [];
  let off = 8;
  for (const es of ifds) {
    offsets.push(off);
    off += ifdSize(es);
  }
  const extra: Buffer[] = [];
  let extraOff = off;
  const head = Buffer.alloc(off);
  head.write("II*\0", 0, "latin1");
  head.writeUInt32LE(8, 4);
  ifds.forEach((es, k) => {
    let p = offsets[k]!;
    head.writeUInt16LE(es.length, p);
    p += 2;
    for (const e of es) {
      let value = e.value;
      if (e.tag === 0x8769) value = offsets[1]!;
      if (e.tag === 0x8825) value = offsets[exif.length ? 2 : 1]!;
      head.writeUInt16LE(e.tag, p);
      head.writeUInt16LE(e.type, p + 2);
      let data: Buffer;
      if (e.type === 2) data = Buffer.from(`${value as string}\0`, "latin1");
      else if (e.type === 3) data = Buffer.alloc(2), data.writeUInt16LE(value as number);
      else if (e.type === 4) data = Buffer.alloc(4), data.writeUInt32LE(value as number);
      else {
        const vals = Array.isArray(value) ? value : [value as number];
        data = Buffer.alloc(8 * vals.length);
        vals.forEach((v, i) => {
          // 小数は 1/1000 で表す
          const [n, d] = Number.isInteger(v) ? [v, 1] : [Math.round(v * 1000), 1000];
          data.writeUInt32LE(n, i * 8);
          data.writeUInt32LE(d, i * 8 + 4);
        });
      }
      const count = e.type === 2 ? data.length : e.type === 5 ? data.length / 8 : 1;
      head.writeUInt32LE(count, p + 4);
      if (data.length <= 4) data.copy(head, p + 8);
      else {
        head.writeUInt32LE(extraOff, p + 8);
        extra.push(data);
        extraOff += data.length;
      }
      p += 12;
    }
  });
  return Buffer.concat([head, ...extra]);
}

const EXIF = tiff(
  [
    { tag: 0x010f, type: 2, value: "Canon" },
    { tag: 0x0110, type: 2, value: "Canon EOS R6" },
    { tag: 0x0112, type: 3, value: 6 },
  ],
  [
    { tag: 0x9003, type: 2, value: "2026:05:03 10:20:30" },
    { tag: 0x829a, type: 5, value: 0.004 },
    { tag: 0x829d, type: 5, value: 2.8 },
    { tag: 0x8827, type: 3, value: 400 },
    { tag: 0xa002, type: 4, value: 6000 },
    { tag: 0xa003, type: 4, value: 4000 },
  ],
  [
    { tag: 1, type: 2, value: "N" },
    { tag: 2, type: 5, value: [35, 39, 31.5] },
    { tag: 3, type: 2, value: "E" },
    { tag: 4, type: 5, value: [139, 44, 43.5] },
  ],
);

function jpeg(): Buffer {
  const app1Body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), EXIF]);
  const app1 = Buffer.alloc(4);
  app1.writeUInt16BE(0xffe1, 0);
  app1.writeUInt16BE(app1Body.length + 2, 2);
  const sof = Buffer.from([0xff, 0xc0, 0, 11, 8, 0x0f, 0xa0, 0x17, 0x70, 1, 0, 0, 0]); // 高さ 4000、幅 6000
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, app1Body, sof, Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9])]);
}

function box(type: string, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const h = Buffer.alloc(8);
  h.writeUInt32BE(body.length + 8, 0);
  h.write(type, 4, "latin1");
  return Buffer.concat([h, body]);
}
const u32 = (...v: number[]) => {
  const b = Buffer.alloc(4 * v.length);
  v.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4));
  return b;
};
const u16 = (...v: number[]) => {
  const b = Buffer.alloc(2 * v.length);
  v.forEach((x, i) => b.writeUInt16BE(x, i * 2));
  return b;
};
const str = (s: string) => Buffer.from(s, "latin1");

/** iPhone の MOV に似せたもの（mvhd、映像の trak、QuickTime のメタデータ） */
function mov(): Buffer {
  const created = Math.floor(Date.UTC(2026, 4, 3, 1, 20, 30) / 1000) + 2_082_844_800;
  const mvhd = box("mvhd", u32(0, created, created, 600, 600 * 75), Buffer.alloc(80));
  // tkhd v0: 回転 90°（matrix の a=0, b=1）、1920 × 1080
  const matrix = Buffer.concat([u32(0, 0x10000, 0), u32((-0x10000) >>> 0, 0, 0), u32(0, 0, 0x40000000)]);
  const tkhd = box("tkhd", u32(0, created, created, 1, 0, 75), Buffer.alloc(8), u16(0, 0, 0, 0), matrix, u32(1920 << 16, 1080 << 16));
  const hdlr = box("hdlr", u32(0, 0), str("vide"), Buffer.alloc(12));
  const stsd = box("stsd", u32(0, 1), box("hvc1", Buffer.alloc(8)));
  const trak = box("trak", tkhd, box("mdia", hdlr, box("minf", box("stbl", stsd))));
  const key = (name: string) => box("mdta", str(name));
  const keys = box("keys", u32(0, 3), key("com.apple.quicktime.make"), key("com.apple.quicktime.model"), key("com.apple.quicktime.creationdate"));
  const item = (i: number, v: string) => {
    const b = box("data", u32(1, 0), Buffer.from(v, "utf8"));
    const h = Buffer.alloc(8);
    h.writeUInt32BE(b.length + 8, 0);
    h.writeUInt32BE(i, 4);
    return Buffer.concat([h, b]);
  };
  const ilst = box("ilst", item(1, "Apple"), item(2, "iPhone 15"), item(3, "2026-05-03T10:20:30+0900"));
  const meta = box("meta", box("hdlr", u32(0, 0), str("mdta"), Buffer.alloc(12)), keys, ilst);
  const moov = box("moov", mvhd, trak, meta);
  return Buffer.concat([box("ftyp", str("qt  "), u32(0), str("qt  ")), box("mdat", Buffer.alloc(1000)), moov]);
}

/** HEIC に似せたもの（meta の pitm、iinf、iloc、iprp と、mdat の中の Exif） */
function heic(): Buffer {
  const ftyp = box("ftyp", str("heic"), u32(0), str("mif1heic"));
  const exifData = Buffer.concat([u32(6), str("Exif\0\0"), EXIF]);
  const build = (exifOffset: number) => {
    const pitm = box("pitm", u32(0), u16(1));
    const infe = (id: number, type: string) => box("infe", u32(0x02000000), u16(id, 0), str(type), str("\0"));
    const iinf = box("iinf", u32(0), u16(2), infe(1, "hvc1"), infe(2, "Exif"));
    // iloc v0: offset_size 4, length_size 4, base_offset_size 0
    const iloc = box("iloc", u32(0), Buffer.from([0x44, 0x00]), u16(1), u16(2, 0), u16(1), u32(exifOffset, exifData.length));
    const ispe = box("ispe", u32(0, 4032, 3024));
    const ipma = box("ipma", u32(0), u32(1), u16(1), Buffer.from([1, 0x81]));
    const iprp = box("iprp", box("ipco", ispe), ipma);
    return box("meta", u32(0), box("hdlr", u32(0, 0), str("pict"), Buffer.alloc(12)), pitm, iinf, iloc, iprp);
  };
  const metaLen = build(0).length;
  const mdatStart = ftyp.length + metaLen + 8;
  return Buffer.concat([ftyp, build(mdatStart), box("mdat", exifData)]);
}

// ---- テスト ----

test("種類の判定: ブラウザーで出せるものと出せないもの", () => {
  assert.deepEqual(mediaKindOf("a/IMG.JPG"), { kind: "image", mime: "image/jpeg", browserCanShow: true });
  assert.equal(mediaKindOf("IMG_0001.HEIC").browserCanShow, false);
  assert.equal(mediaKindOf("clip.mov").kind, "video");
  assert.equal(mediaKindOf("x.avi").browserCanShow, false);
  assert.equal(mediaKindOf("2026/.picasa.ini").kind, "text");
  assert.equal(mediaKindOf("a.zip").kind, "other");
});

test("JPEG の Exif: 撮影日時、カメラ、向き、露出、位置、画素数", async () => {
  const dir = makeTempDir();
  const abs = writeFile(dir, "a.jpg", jpeg());
  const { meta } = await readMediaInfo(abs);
  assert.equal(meta.Taken, "2026-05-03 10:20:30");
  assert.equal(meta.Camera, "Canon EOS R6");
  assert.equal(meta.Orientation, "Rotated 90° CW");
  assert.equal(meta.Exposure, "1/250 s");
  assert.equal(meta.Aperture, "f/2.8");
  assert.equal(meta.ISO, "400");
  assert.equal(meta.Dimensions, "6000 × 4000");
  assert.equal(meta.GPS, "35.65875, 139.74542");
  assert.equal(meta.Format, "JPEG");
});

test("HEIC: Exif の項目と画素数（ispe）を読む", async () => {
  const dir = makeTempDir();
  const abs = writeFile(dir, "IMG_0001.HEIC", heic());
  const info = await readMediaInfo(abs);
  assert.equal(info.browserCanShow, false);
  assert.equal(info.meta.Format, "HEIC");
  assert.equal(info.meta.Dimensions, "4032 × 3024");
  assert.equal(info.meta.Taken, "2026-05-03 10:20:30");
  assert.equal(info.meta.Camera, "Canon EOS R6");
});

test("MOV（iPhone）: 長さ、画素数、回転、コーデック、撮影日時、機種。mdat が先にあっても読む", async () => {
  const dir = makeTempDir();
  const abs = writeFile(dir, "IMG_0002.MOV", mov());
  const { meta } = await readMediaInfo(abs);
  assert.equal(meta.Format, "QuickTime (MOV)");
  assert.equal(meta.Duration, "1:15");
  assert.equal(meta.Dimensions, "1920 × 1080");
  assert.equal(meta.Rotation, "90°");
  assert.equal(meta.Codec, "HEVC (H.265)");
  assert.equal(meta.Created, "2026-05-03 01:20:30 (UTC)");
  assert.equal(meta.Taken, "2026-05-03 10:20:30+0900");
  assert.equal(meta.Camera, "Apple iPhone 15");
});

test("壊れたファイルや知らない形式は、読めたところまで（例外にしない）", async () => {
  const dir = makeTempDir();
  const broken = writeFile(dir, "b.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 1, 2]));
  assert.deepEqual((await readMediaInfo(broken)).meta, { Format: "JPEG" });
  const mp4 = writeFile(dir, "c.mp4", Buffer.from("not a video"));
  assert.deepEqual((await readMediaInfo(mp4)).meta, {});
  assert.deepEqual((await readMediaInfo(path.join(dir, "none.jpg"))).meta, {});
});
