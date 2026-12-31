// 画像・動画の主なメタ情報を読む（要件 6.8、docs/ui.md S4「Compare versions」）。
// npm パッケージは使わず、必要な部分だけを読む。ファイル全体は読まない（先頭や必要な箱だけ）。
//
// - JPEG: APP1 の Exif（TIFF の形式）と、SOF の画素数
// - HEIC / HEIF / AVIF: meta 箱の中の Exif の項目と、ispe（画素数）
// - TIFF の形式の RAW（DNG、NEF、ARW、CR2 など）: 先頭から TIFF として読む
// - PNG / GIF: 画素数
// - MP4 / MOV: mvhd（作成日時、長さ）、tkhd（画素数、回転）、stsd（コーデック）、
//   QuickTime のメタデータ（iPhone の撮影日時、機種、位置）、©xyz（位置）
//
// 読めない・壊れている部分は飛ばし、読めた項目だけを返す。

import fs from "node:fs/promises";
import path from "node:path";

export type MediaKind = "image" | "video" | "text" | "other";

export interface MediaInfo {
  kind: MediaKind;
  /** ブラウザーに渡す Content-Type */
  mime: string;
  /** ブラウザーでそのまま表示・再生できる見込みがあるか */
  browserCanShow: boolean;
  /** 表示用の項目（ラベル → 値）。ラベルは画面の英語の表記 */
  meta: Record<string, string>;
}

/** 表示する項目の並び */
export const META_FIELDS = [
  "Taken",
  "Created",
  "Camera",
  "Lens",
  "Dimensions",
  "Orientation",
  "Rotation",
  "Duration",
  "Codec",
  "Exposure",
  "Aperture",
  "ISO",
  "Focal length",
  "GPS",
  "Software",
  "Format",
] as const;

const IMAGE_SHOW: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
};
const IMAGE_OTHER: Record<string, string> = {
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".dng": "image/x-adobe-dng",
  ".cr2": "image/x-canon-cr2",
  ".cr3": "image/x-canon-cr3",
  ".nef": "image/x-nikon-nef",
  ".arw": "image/x-sony-arw",
  ".raf": "image/x-fuji-raf",
  ".orf": "image/x-olympus-orf",
  ".rw2": "image/x-panasonic-rw2",
};
const VIDEO_SHOW: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/mp4", // QuickTime。中身が H.264 なら video/mp4 として再生できることが多い
  ".webm": "video/webm",
};
const VIDEO_OTHER: Record<string, string> = {
  ".avi": "video/x-msvideo",
  ".mts": "video/mp2t",
  ".m2ts": "video/mp2t",
  ".3gp": "video/3gpp",
  ".wmv": "video/x-ms-wmv",
  ".mkv": "video/x-matroska",
  ".mpg": "video/mpeg",
  ".mpeg": "video/mpeg",
};
const TEXT_EXT = new Set([".ini", ".txt", ".json", ".xml", ".csv", ".md", ".log", ".xmp", ".srt"]);
/** 中身をそのまま見せるテキストの上限 */
export const TEXT_LIMIT = 256 * 1024;

export function mediaKindOf(relPath: string): { kind: MediaKind; mime: string; browserCanShow: boolean } {
  const ext = path.extname(relPath).toLowerCase();
  if (IMAGE_SHOW[ext]) return { kind: "image", mime: IMAGE_SHOW[ext], browserCanShow: true };
  if (IMAGE_OTHER[ext]) return { kind: "image", mime: IMAGE_OTHER[ext], browserCanShow: false };
  if (VIDEO_SHOW[ext]) return { kind: "video", mime: VIDEO_SHOW[ext], browserCanShow: true };
  if (VIDEO_OTHER[ext]) return { kind: "video", mime: VIDEO_OTHER[ext], browserCanShow: false };
  if (TEXT_EXT.has(ext)) return { kind: "text", mime: "text/plain; charset=utf-8", browserCanShow: true };
  return { kind: "other", mime: "application/octet-stream", browserCanShow: false };
}

// ---- ファイルの読み方 ----

interface Reader {
  size: number;
  read(offset: number, length: number): Promise<Buffer>;
}

async function withReader<T>(abs: string, fn: (r: Reader) => Promise<T>): Promise<T> {
  const fh = await fs.open(abs, "r");
  try {
    const size = (await fh.stat()).size;
    return await fn({
      size,
      read: async (offset, length) => {
        const len = Math.max(0, Math.min(length, size - offset));
        const buf = Buffer.alloc(len);
        if (len === 0) return buf;
        const { bytesRead } = await fh.read(buf, 0, len, offset);
        return buf.subarray(0, bytesRead);
      },
    });
  } finally {
    await fh.close();
  }
}

/** メタ情報を読む。読めなければ meta は空 */
export async function readMediaInfo(abs: string, relPath = abs): Promise<MediaInfo> {
  const base = mediaKindOf(relPath);
  const info: MediaInfo = { ...base, meta: {} };
  if (base.kind === "text" || base.kind === "other") return info;
  try {
    await withReader(abs, async (r) => {
      const head = await r.read(0, 64);
      if (head[0] === 0xff && head[1] === 0xd8) await readJpeg(r, info.meta);
      else if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        info.meta.Dimensions = dims(head.readUInt32BE(16), head.readUInt32BE(20));
        info.meta.Format = "PNG";
      } else if (head.toString("latin1", 0, 3) === "GIF") {
        info.meta.Dimensions = dims(head.readUInt16LE(6), head.readUInt16LE(8));
        info.meta.Format = "GIF";
      } else if (isTiffHeader(head)) {
        const buf = await r.read(0, Math.min(r.size, 4 * 1024 * 1024));
        readTiff(buf, info.meta);
        info.meta.Format ??= "TIFF / RAW";
      } else if (head.toString("latin1", 4, 8) === "ftyp") {
        await readIsoBmff(r, info.meta);
      }
    });
  } catch {
    // 壊れたファイルなどは、読めたところまでにする
  }
  return info;
}

function dims(w: number, h: number): string {
  return `${w} × ${h}`;
}

// ---- JPEG ----

async function readJpeg(r: Reader, meta: Record<string, string>): Promise<void> {
  meta.Format = "JPEG";
  let off = 2;
  for (let n = 0; n < 200 && off + 4 <= r.size; n++) {
    const h = await r.read(off, 4);
    if (h[0] !== 0xff) return;
    const marker = h[1]!;
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      off += 2;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return; // 画像のデータの始まり・終わり
    const len = h.readUInt16BE(2);
    if (marker === 0xe1 && !meta.Camera && !meta.Taken) {
      const seg = await r.read(off + 4, len - 2);
      if (seg.toString("latin1", 0, 6) === "Exif\0\0") readTiff(seg.subarray(6), meta);
    } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const sof = await r.read(off + 4, 6);
      meta.Dimensions = dims(sof.readUInt16BE(3), sof.readUInt16BE(1));
      return;
    }
    off += 2 + len;
  }
}

// ---- TIFF（Exif） ----

function isTiffHeader(b: Buffer): boolean {
  const s = b.toString("latin1", 0, 4);
  return s === "II*\0" || s === "MM\0*";
}

type TagValue = number | number[] | string;

/** IFD を読み、タグ → 値にする */
function readIfd(t: Buffer, le: boolean, offset: number): Map<number, TagValue> {
  const out = new Map<number, TagValue>();
  if (offset <= 0 || offset + 2 > t.length) return out;
  const u16 = (o: number) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = (o: number) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  const i32 = (o: number) => (le ? t.readInt32LE(o) : t.readInt32BE(o));
  const count = u16(offset);
  const sizes: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
  for (let i = 0; i < count && i < 500; i++) {
    const e = offset + 2 + i * 12;
    if (e + 12 > t.length) break;
    const tag = u16(e);
    const type = u16(e + 2);
    const n = u32(e + 4);
    const unit = sizes[type];
    if (!unit || n === 0 || n > 100_000) continue;
    const bytes = unit * n;
    const p = bytes <= 4 ? e + 8 : u32(e + 8);
    if (p + bytes > t.length) continue;
    const vals: number[] = [];
    if (type === 2) {
      out.set(tag, t.toString("utf8", p, p + bytes).replace(/\0+$/, "").trim());
      continue;
    }
    for (let k = 0; k < Math.min(n, 16); k++) {
      const q = p + k * unit;
      if (type === 1 || type === 7) vals.push(t[q]!);
      else if (type === 3) vals.push(u16(q));
      else if (type === 4) vals.push(u32(q));
      else if (type === 9) vals.push(i32(q));
      else if (type === 5) vals.push(u32(q) / (u32(q + 4) || 1));
      else if (type === 10) vals.push(i32(q) / (i32(q + 4) || 1));
    }
    out.set(tag, vals.length === 1 ? vals[0]! : vals);
  }
  return out;
}

const ORIENTATION: Record<number, string> = {
  1: "Normal",
  2: "Mirrored",
  3: "Rotated 180°",
  4: "Mirrored, rotated 180°",
  5: "Mirrored, rotated 90° CW",
  6: "Rotated 90° CW",
  7: "Mirrored, rotated 90° CCW",
  8: "Rotated 90° CCW",
};

/** Exif の日時 "2026:05:03 10:20:30" → "2026-05-03 10:20:30"（時差があれば添える） */
function exifDate(v: TagValue | undefined, offset?: TagValue): string | undefined {
  if (typeof v !== "string" || !/^\d{4}:\d\d:\d\d \d\d:\d\d:\d\d/.test(v)) return undefined;
  const d = `${v.slice(0, 4)}-${v.slice(5, 7)}-${v.slice(8, 10)} ${v.slice(11, 19)}`;
  return typeof offset === "string" && offset ? `${d} (${offset})` : d;
}

function num(v: TagValue | undefined): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function round(n: number, digits: number): string {
  return String(Math.round(n * 10 ** digits) / 10 ** digits);
}

/** TIFF のヘッダーから始まるバッファを読み、主な項目を meta に足す */
export function readTiff(t: Buffer, meta: Record<string, string>): void {
  if (t.length < 8 || !isTiffHeader(t)) return;
  const le = t[0] === 0x49;
  const ifd0Off = le ? t.readUInt32LE(4) : t.readUInt32BE(4);
  const ifd0 = readIfd(t, le, ifd0Off);
  const exif = readIfd(t, le, num(ifd0.get(0x8769)) ?? 0);
  const gps = readIfd(t, le, num(ifd0.get(0x8825)) ?? 0);

  const make = ifd0.get(0x010f);
  const model = ifd0.get(0x0110);
  if (typeof model === "string" && model) {
    meta.Camera = typeof make === "string" && make && !model.toLowerCase().startsWith(make.toLowerCase()) ? `${make} ${model}` : model;
  }
  const lens = exif.get(0xa434);
  if (typeof lens === "string" && lens) meta.Lens = lens;
  const taken = exifDate(exif.get(0x9003), exif.get(0x9011)) ?? exifDate(ifd0.get(0x0132), exif.get(0x9010));
  if (taken) meta.Taken = taken;
  const w = num(exif.get(0xa002)) ?? num(ifd0.get(0x0100));
  const h = num(exif.get(0xa003)) ?? num(ifd0.get(0x0101));
  if (w && h && !meta.Dimensions) meta.Dimensions = dims(w, h);
  const o = num(ifd0.get(0x0112));
  if (o && ORIENTATION[o]) meta.Orientation = ORIENTATION[o];
  const exp = num(exif.get(0x829a));
  if (exp) meta.Exposure = exp >= 1 ? `${round(exp, 1)} s` : `1/${Math.round(1 / exp)} s`;
  const f = num(exif.get(0x829d));
  if (f) meta.Aperture = `f/${round(f, 1)}`;
  const iso = num(exif.get(0x8827)) ?? (Array.isArray(exif.get(0x8827)) ? (exif.get(0x8827) as number[])[0] : undefined);
  if (iso) meta.ISO = String(iso);
  const fl = num(exif.get(0x920a));
  if (fl) meta["Focal length"] = `${round(fl, 1)} mm`;
  const sw = ifd0.get(0x0131);
  if (typeof sw === "string" && sw) meta.Software = sw;

  const lat = gps.get(2);
  const lon = gps.get(4);
  if (Array.isArray(lat) && Array.isArray(lon) && lat.length >= 3 && lon.length >= 3) {
    const deg = (v: number[]) => v[0]! + v[1]! / 60 + v[2]! / 3600;
    const la = deg(lat) * (gps.get(1) === "S" ? -1 : 1);
    const lo = deg(lon) * (gps.get(3) === "W" ? -1 : 1);
    if (la !== 0 || lo !== 0) meta.GPS = `${la.toFixed(5)}, ${lo.toFixed(5)}`;
  }
}

// ---- ISO BMFF（MP4、MOV、HEIC） ----

interface Box {
  type: string;
  /** 中身の始まり（ヘッダーの後） */
  start: number;
  end: number;
}

/** バッファの中の箱を並べる */
function boxesIn(b: Buffer, from = 0, to = b.length): Box[] {
  const out: Box[] = [];
  let off = from;
  while (off + 8 <= to && out.length < 10_000) {
    let size = b.readUInt32BE(off);
    const type = b.toString("latin1", off + 4, off + 8);
    let header = 8;
    if (size === 1) {
      if (off + 16 > to) break;
      size = Number(b.readBigUInt64BE(off + 8));
      header = 16;
    } else if (size === 0) size = to - off;
    if (size < header || off + size > to) break;
    out.push({ type, start: off + header, end: off + size });
    off += size;
  }
  return out;
}

function child(b: Buffer, parent: Box, type: string, skip = 0): Box | undefined {
  return boxesIn(b, parent.start + skip, parent.end).find((x) => x.type === type);
}

function children(b: Buffer, parent: Box, type: string, skip = 0): Box[] {
  return boxesIn(b, parent.start + skip, parent.end).filter((x) => x.type === type);
}

/** meta 箱は ISO では FullBox（4 バイトの版とフラグが先にある）、QuickTime ではそうでない */
function metaSkip(b: Buffer, meta: Box): number {
  return b.toString("latin1", meta.start + 4, meta.start + 8) === "hdlr" ? 0 : 4;
}

/** 1904-01-01 からの秒 → 日時の文字列（UTC） */
function macDate(sec: number): string | undefined {
  if (sec <= 0) return undefined;
  const ms = (sec - 2_082_844_800) * 1000;
  if (ms < 0) return undefined;
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ") + " (UTC)";
}

function duration(sec: number): string {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** ISO 6709 の "+35.6586+139.7454+020.000/" → "35.65860, 139.74540" */
function iso6709(s: string): string | undefined {
  const m = /^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/.exec(s);
  if (!m) return undefined;
  return `${Number(m[1]).toFixed(5)}, ${Number(m[2]).toFixed(5)}`;
}

const BRANDS: Record<string, string> = {
  heic: "HEIC",
  heix: "HEIC",
  hevc: "HEIC",
  heim: "HEIC",
  heis: "HEIC",
  mif1: "HEIF",
  msf1: "HEIF",
  avif: "AVIF",
  qt: "QuickTime (MOV)",
  isom: "MP4",
  iso2: "MP4",
  mp41: "MP4",
  mp42: "MP4",
  avc1: "MP4",
  M4V: "MP4",
  "3gp4": "3GP",
  "3gp5": "3GP",
  crx: "Canon CR3",
};

const CODECS: Record<string, string> = {
  avc1: "H.264",
  avc3: "H.264",
  hvc1: "HEVC (H.265)",
  hev1: "HEVC (H.265)",
  av01: "AV1",
  vp09: "VP9",
  mp4v: "MPEG-4",
  jpeg: "Motion JPEG",
  apcn: "ProRes",
  apch: "ProRes",
};

/** 先頭の箱だけを順に読む。mdat（データ本体）は読まずに飛ばす */
async function readIsoBmff(r: Reader, meta: Record<string, string>): Promise<void> {
  const LIMIT = 32 * 1024 * 1024;
  let off = 0;
  for (let n = 0; n < 1000 && off + 8 <= r.size; n++) {
    const h = await r.read(off, 16);
    let size = h.readUInt32BE(0);
    const type = h.toString("latin1", 4, 8);
    if (size === 1) size = Number(h.readBigUInt64BE(8));
    else if (size === 0) size = r.size - off;
    if (size < 8) return;
    if (type === "ftyp") {
      const b = await r.read(off, Math.min(size, 256));
      const brands = [b.toString("latin1", 8, 12)];
      for (let p = 16; p + 4 <= b.length; p += 4) brands.push(b.toString("latin1", p, p + 4));
      const fmt = brands.map((x) => BRANDS[x.trim()]).find(Boolean);
      if (fmt) meta.Format = fmt;
    } else if ((type === "moov" || type === "meta") && size <= LIMIT) {
      const b = await r.read(off, size);
      const box = boxesIn(b, 0, b.length)[0];
      if (box && type === "moov") readMoov(b, box, meta);
      if (box && type === "meta") await readHeifMeta(r, b, box, meta);
    }
    off += size;
  }
}

function readMoov(b: Buffer, moov: Box, meta: Record<string, string>): void {
  const mvhd = child(b, moov, "mvhd");
  if (mvhd) {
    const v = b[mvhd.start]!;
    const p = mvhd.start + 4;
    const created = v === 1 ? Number(b.readBigUInt64BE(p)) : b.readUInt32BE(p);
    const scale = v === 1 ? b.readUInt32BE(p + 16) : b.readUInt32BE(p + 8);
    const dur = v === 1 ? Number(b.readBigUInt64BE(p + 20)) : b.readUInt32BE(p + 12);
    const c = macDate(created);
    if (c) meta.Created = c;
    if (scale > 0 && dur > 0) meta.Duration = duration(dur / scale);
  }
  for (const trak of children(b, moov, "trak")) {
    const mdia = child(b, trak, "mdia");
    const hdlr = mdia && child(b, mdia, "hdlr");
    if (!hdlr || b.toString("latin1", hdlr.start + 8, hdlr.start + 12) !== "vide") continue;
    const tkhd = child(b, trak, "tkhd");
    if (tkhd) {
      const v = b[tkhd.start]!;
      const m = tkhd.start + (v === 1 ? 52 : 40); // matrix の位置
      const w = b.readUInt32BE(m + 36) / 65536;
      const h = b.readUInt32BE(m + 40) / 65536;
      if (w > 0 && h > 0) meta.Dimensions = dims(Math.round(w), Math.round(h));
      const a = b.readInt32BE(m) / 65536;
      const bb = b.readInt32BE(m + 4) / 65536;
      const deg = Math.round((Math.atan2(bb, a) * 180) / Math.PI);
      if (deg !== 0) meta.Rotation = `${(deg + 360) % 360}°`;
    }
    const minf = child(b, mdia, "minf");
    const stbl = minf && child(b, minf, "stbl");
    const stsd = stbl && child(b, stbl, "stsd");
    if (stsd) {
      const entry = boxesIn(b, stsd.start + 8, stsd.end)[0];
      if (entry) meta.Codec = CODECS[entry.type] ?? entry.type.trim();
    }
    break;
  }
  // QuickTime のメタデータ（iPhone など）: moov/meta の keys と ilst
  const qmeta = child(b, moov, "meta");
  if (qmeta) {
    const skip = metaSkip(b, qmeta);
    const keys = child(b, qmeta, "keys", skip);
    const ilst = child(b, qmeta, "ilst", skip);
    if (keys && ilst) {
      const names: string[] = [];
      let p = keys.start + 8;
      const count = b.readUInt32BE(keys.start + 4);
      for (let i = 0; i < count && p + 8 <= keys.end; i++) {
        const sz = b.readUInt32BE(p);
        if (sz < 8) break;
        names.push(b.toString("utf8", p + 8, p + sz));
        p += sz;
      }
      let make: string | undefined;
      let model: string | undefined;
      for (const item of boxesIn(b, ilst.start, ilst.end)) {
        const name = names[b.readUInt32BE(item.start - 4) - 1];
        const data = child(b, item, "data");
        if (!name || !data) continue;
        const value = b.toString("utf8", data.start + 8, data.end).replace(/\0+$/, "");
        if (name === "com.apple.quicktime.creationdate") meta.Taken = value.replace("T", " ");
        else if (name === "com.apple.quicktime.model") model = value;
        else if (name === "com.apple.quicktime.make") make = value;
        else if (name === "com.apple.quicktime.software") meta.Software = value;
        else if (name === "com.apple.quicktime.location.ISO6709") {
          const g = iso6709(value);
          if (g) meta.GPS = g;
        }
      }
      if (model) meta.Camera = make && !model.startsWith(make) ? `${make} ${model}` : model;
    }
  }
  // MP4（Android など）の位置: moov/udta/©xyz
  const udta = child(b, moov, "udta");
  const xyz = udta && boxesIn(b, udta.start, udta.end).find((x) => x.type === "\u00a9xyz");
  if (xyz && !meta.GPS) {
    const g = iso6709(b.toString("utf8", xyz.start + 4, xyz.end));
    if (g) meta.GPS = g;
  }
}

/** HEIF（HEIC）の meta 箱: 主な画像の画素数（ispe）と、Exif の項目 */
async function readHeifMeta(r: Reader, b: Buffer, meta: Box, out: Record<string, string>): Promise<void> {
  const skip = 4; // HEIF の meta は FullBox
  const pitm = child(b, meta, "pitm", skip);
  const primary = pitm ? (b[pitm.start]! === 0 ? b.readUInt16BE(pitm.start + 4) : b.readUInt32BE(pitm.start + 4)) : 1;

  // 画素数: iprp/ipco の ispe のうち、主な画像に結び付いたもの（ipma）
  const iprp = child(b, meta, "iprp", skip);
  const ipco = iprp && child(b, iprp, "ipco");
  const ipma = iprp && child(b, iprp, "ipma");
  if (ipco && ipma) {
    const props = boxesIn(b, ipco.start, ipco.end);
    const v = b[ipma.start]!;
    const flags = b.readUIntBE(ipma.start + 1, 3);
    let p = ipma.start + 4;
    const count = b.readUInt32BE(p);
    p += 4;
    for (let i = 0; i < count && p < ipma.end; i++) {
      const id = v < 1 ? b.readUInt16BE(p) : b.readUInt32BE(p);
      p += v < 1 ? 2 : 4;
      const n = b[p++]!;
      for (let k = 0; k < n; k++) {
        const raw = flags & 1 ? b.readUInt16BE(p) : b[p]!;
        p += flags & 1 ? 2 : 1;
        const index = flags & 1 ? raw & 0x7fff : raw & 0x7f;
        const prop = props[index - 1];
        if (id === primary && prop?.type === "ispe") {
          out.Dimensions = dims(b.readUInt32BE(prop.start + 4), b.readUInt32BE(prop.start + 8));
        }
      }
    }
  }

  // Exif の項目: iinf の infe で種類が "Exif" のもの → iloc で位置を知る
  const iinf = child(b, meta, "iinf", skip);
  const iloc = child(b, meta, "iloc", skip);
  if (!iinf || !iloc) return;
  const iinfV = b[iinf.start]!;
  let exifId: number | undefined;
  for (const infe of children(b, iinf, "infe", iinfV === 0 ? 6 : 8)) {
    const v = b[infe.start]!;
    if (v < 2) continue;
    const id = v === 2 ? b.readUInt16BE(infe.start + 4) : b.readUInt32BE(infe.start + 4);
    const typeAt = infe.start + 4 + (v === 2 ? 2 : 4) + 2;
    if (b.toString("latin1", typeAt, typeAt + 4) === "Exif") exifId = id;
  }
  if (exifId === undefined) return;
  const v = b[iloc.start]!;
  let p = iloc.start + 4;
  const s1 = b[p]!;
  const s2 = b[p + 1]!;
  const offSize = s1 >> 4;
  const lenSize = s1 & 15;
  const baseSize = s2 >> 4;
  const idxSize = v === 1 || v === 2 ? s2 & 15 : 0;
  p += 2;
  const readN = (n: number) => {
    const val = n === 0 ? 0 : n === 4 ? b.readUInt32BE(p) : n === 8 ? Number(b.readBigUInt64BE(p)) : n === 2 ? b.readUInt16BE(p) : 0;
    p += n;
    return val;
  };
  const count = v < 2 ? b.readUInt16BE(p) : b.readUInt32BE(p);
  p += v < 2 ? 2 : 4;
  for (let i = 0; i < count && p < iloc.end; i++) {
    const id = v < 2 ? b.readUInt16BE(p) : b.readUInt32BE(p);
    p += v < 2 ? 2 : 4;
    if (v === 1 || v === 2) p += 2; // construction_method
    p += 2; // data_reference_index
    const baseOffset = readN(baseSize);
    const extents = b.readUInt16BE(p);
    p += 2;
    let first: { offset: number; length: number } | undefined;
    for (let e = 0; e < extents; e++) {
      if (idxSize) readN(idxSize);
      const offset = readN(offSize);
      const length = readN(lenSize);
      first ??= { offset: baseOffset + offset, length };
    }
    if (id === exifId && first && first.length > 4 && first.length <= 4 * 1024 * 1024) {
      const data = await r.read(first.offset, first.length);
      // 先頭 4 バイトは TIFF のヘッダーまでのずれ
      const shift = data.readUInt32BE(0);
      readTiff(data.subarray(4 + shift), out);
      return;
    }
  }
}
