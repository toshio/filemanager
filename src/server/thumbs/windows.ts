// Windows の画像の機能を、WSL から PowerShell 経由で使う（要件 13.4）。
// - thumb: エクスプローラーと同じサムネイル（IShellItemImageFactory）。OneDrive のオンラインのみのファイルでもダウンロードしない
//          （2026-12-27 に実機で確認）。「作っている途中」（0x8004B205）なら少し待ってやり直す
// - resize: 画像を読んで、長辺を指定の大きさに縮めた JPEG（WIC）。撮影時の回転情報（Orientation）に合わせて回す。中身を読む
// PowerShell の起動に約 1 秒かかるので、1 つを起動したままにし、1 行ずつの JSON で頼む。結果の画像は Base64 で受け取る。
// 一度に 1 件ずつ処理する（順番待ちは呼び出し側）

import fs from "node:fs";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { toWindowsPath } from "../hash/freeUpSpace.ts";

export const POWERSHELL_EXE = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
/** 1 件を待つ上限。超えたら PowerShell を止めて起動し直す */
const REQUEST_TIMEOUT_MS = 60_000;
/** しばらく使わなければ PowerShell を止める */
const IDLE_EXIT_MS = 5 * 60_000;

export interface ImageResult {
  jpeg: Buffer;
  width: number;
  height: number;
}

/** 画像を作る方法（テストでは差し替える） */
export interface Imaging {
  thumbnail(abs: string, size: number): Promise<ImageResult>;
  resize(abs: string, maxSize: number): Promise<ImageResult>;
  close(): void;
}

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName PresentationCore
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
public static class FmThumb {
  [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItemImageFactory { [PreserveSig] int GetImage(SIZE size, int flags, out IntPtr phbm); }
  [StructLayout(LayoutKind.Sequential)] struct SIZE { public int cx; public int cy; }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
    [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory ppv);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);
  public static Bitmap Get(string path, int size, int flags) {
    IShellItemImageFactory f;
    SHCreateItemFromParsingName(path, IntPtr.Zero, typeof(IShellItemImageFactory).GUID, out f);
    IntPtr hbm;
    int hr = f.GetImage(new SIZE { cx = size, cy = size }, flags, out hbm);
    if (hr != 0) throw new COMException("GetImage failed (0x" + hr.ToString("X8") + ")", hr);
    try { return Image.FromHbitmap(hbm); } finally { DeleteObject(hbm); }
  }
}
'@

function Thumb($path, $size) {
  $tries = 0
  while ($true) {
    $tries++
    try { $bmp = [FmThumb]::Get($path, $size, 0x08); break }
    catch {
      if ($tries -lt 10 -and $_.Exception.Message -match '8004B205') { Start-Sleep -Milliseconds 500; continue }
      throw
    }
  }
  $ms = New-Object IO.MemoryStream
  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
  $params = New-Object System.Drawing.Imaging.EncoderParameters(1)
  $params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]82)
  $bmp.Save($ms, $codec, $params)
  $w = $bmp.Width; $h = $bmp.Height
  $bmp.Dispose()
  return @{ w = $w; h = $h; jpeg = [Convert]::ToBase64String($ms.ToArray()) }
}

function Orientation($frame) {
  foreach ($q in @('System.Photo.Orientation', '/app1/ifd/{ushort=274}', '/ifd/{ushort=274}')) {
    try { $v = $frame.Metadata.GetQuery($q); if ($v) { return [int]$v } } catch {}
  }
  return 1
}

function Resize($path, $max) {
  $fs = [IO.File]::OpenRead($path)
  try {
    $dec = [Windows.Media.Imaging.BitmapDecoder]::Create($fs, [Windows.Media.Imaging.BitmapCreateOptions]::None, [Windows.Media.Imaging.BitmapCacheOption]::OnLoad)
    $frame = $dec.Frames[0]
    $o = Orientation $frame
    $scale = [Math]::Min(1.0, $max / [Math]::Max($frame.PixelWidth, $frame.PixelHeight))
    $g = New-Object Windows.Media.TransformGroup
    $g.Children.Add((New-Object Windows.Media.ScaleTransform($scale, $scale)))
    # Exif の Orientation: 2 左右反転, 3 180 度, 4 上下反転, 5 90 度+左右反転, 6 90 度, 7 270 度+左右反転, 8 270 度
    if ($o -eq 2 -or $o -eq 5 -or $o -eq 7) { $g.Children.Add((New-Object Windows.Media.ScaleTransform(-1, 1))) }
    if ($o -eq 4) { $g.Children.Add((New-Object Windows.Media.ScaleTransform(1, -1))) }
    if ($o -eq 3) { $g.Children.Add((New-Object Windows.Media.RotateTransform(180))) }
    if ($o -eq 5 -or $o -eq 6) { $g.Children.Add((New-Object Windows.Media.RotateTransform(90))) }
    if ($o -eq 7 -or $o -eq 8) { $g.Children.Add((New-Object Windows.Media.RotateTransform(270))) }
    $tb = New-Object Windows.Media.Imaging.TransformedBitmap($frame, $g)
    $enc = New-Object Windows.Media.Imaging.JpegBitmapEncoder
    $enc.QualityLevel = 85
    $enc.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($tb))
    $ms = New-Object IO.MemoryStream
    $enc.Save($ms)
    return @{ w = $tb.PixelWidth; h = $tb.PixelHeight; jpeg = [Convert]::ToBase64String($ms.ToArray()) }
  } finally { $fs.Dispose() }
}

Write-Output '@@ready'
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { break }
  if ($line -eq '') { continue }
  $req = $null
  try {
    $req = $line | ConvertFrom-Json
    $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($req.path))
    if ($req.op -eq 'thumb') { $r = Thumb $path ([int]$req.size) } else { $r = Resize $path ([double]$req.size) }
    $r.id = $req.id; $r.ok = $true
  } catch {
    $r = @{ id = $(if ($req) { $req.id } else { 0 }); ok = $false; error = $_.Exception.Message }
  }
  [Console]::Out.WriteLine('@@' + (ConvertTo-Json $r -Compress))
  [Console]::Out.Flush()
}
`;

interface Pending {
  resolve: (r: ImageResult) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** PowerShell を起動したままにして使う。powershell.exe がなければ undefined */
export function windowsImaging(exe = POWERSHELL_EXE): Imaging | undefined {
  try {
    fs.accessSync(exe, fs.constants.X_OK);
  } catch {
    return undefined;
  }
  return new PowerShellImaging(exe);
}

class PowerShellImaging implements Imaging {
  readonly #exe: string;
  #proc: ChildProcessWithoutNullStreams | undefined;
  #buf = "";
  #nextId = 1;
  readonly #pending = new Map<number, Pending>();
  #idle: NodeJS.Timeout | undefined;
  /** 一度に 1 件ずつ頼む */
  #chain: Promise<unknown> = Promise.resolve();

  constructor(exe: string) {
    this.#exe = exe;
  }

  thumbnail(abs: string, size: number): Promise<ImageResult> {
    return this.#queue("thumb", abs, size);
  }

  resize(abs: string, maxSize: number): Promise<ImageResult> {
    return this.#queue("resize", abs, maxSize);
  }

  close(): void {
    this.#stop(new Error("Closed"));
  }

  #queue(op: "thumb" | "resize", abs: string, size: number): Promise<ImageResult> {
    const run = () => this.#request(op, abs, size);
    const p = this.#chain.then(run, run);
    this.#chain = p.catch(() => undefined);
    return p;
  }

  #start(): ChildProcessWithoutNullStreams {
    if (this.#proc) return this.#proc;
    const encoded = Buffer.from(PS_SCRIPT, "utf16le").toString("base64");
    const proc = spawn(this.#exe, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#proc = proc;
    this.#buf = "";
    proc.stdout.on("data", (d: Buffer) => this.#onData(d.toString("utf8")));
    proc.stderr.on("data", () => undefined); // PowerShell の進み具合の表示などは捨てる
    proc.on("error", (e) => this.#stop(new Error(`Could not start PowerShell: ${e.message}`)));
    proc.on("exit", (code) => {
      if (this.#proc === proc) this.#stop(new Error(`PowerShell exited (${code})`));
    });
    return proc;
  }

  #stop(reason: Error): void {
    const proc = this.#proc;
    this.#proc = undefined;
    if (this.#idle) clearTimeout(this.#idle);
    for (const [id, p] of this.#pending) {
      clearTimeout(p.timer);
      p.reject(reason);
      this.#pending.delete(id);
    }
    if (proc && proc.exitCode === null) {
      proc.stdin.end();
      proc.kill();
    }
  }

  #onData(text: string): void {
    this.#buf += text;
    let i: number;
    while ((i = this.#buf.indexOf("\n")) >= 0) {
      const line = this.#buf.slice(0, i).trim();
      this.#buf = this.#buf.slice(i + 1);
      if (!line.startsWith("@@") || line === "@@ready") continue;
      let r: { id?: number; ok?: boolean; error?: string; jpeg?: string; w?: number; h?: number };
      try {
        r = JSON.parse(line.slice(2)) as typeof r;
      } catch {
        continue;
      }
      const p = this.#pending.get(Number(r.id));
      if (!p) continue;
      this.#pending.delete(Number(r.id));
      clearTimeout(p.timer);
      if (r.ok && r.jpeg) p.resolve({ jpeg: Buffer.from(r.jpeg, "base64"), width: Number(r.w), height: Number(r.h) });
      else p.reject(new Error(r.error ?? "Unknown error"));
    }
  }

  #request(op: "thumb" | "resize", abs: string, size: number): Promise<ImageResult> {
    const win = toWindowsPath(abs);
    if (!win) return Promise.reject(new Error("Not on a Windows drive"));
    const proc = this.#start();
    if (this.#idle) clearTimeout(this.#idle);
    const id = this.#nextId++;
    return new Promise<ImageResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        // 止まったままにならないよう、起動し直す
        this.#stop(new Error("Timed out"));
      }, REQUEST_TIMEOUT_MS);
      this.#pending.set(id, {
        resolve: (r) => {
          this.#armIdle();
          resolve(r);
        },
        reject: (e) => {
          this.#armIdle();
          reject(e);
        },
        timer,
      });
      proc.stdin.write(`${JSON.stringify({ id, op, size, path: Buffer.from(win, "utf8").toString("base64") })}\n`);
    });
  }

  #armIdle(): void {
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = setTimeout(() => this.#stop(new Error("Idle")), IDLE_EXIT_MS);
    this.#idle.unref?.();
  }
}
