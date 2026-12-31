// Windows 側のドライブのマウントと解除（要件 4.1、docs/ui.md S10）。
//
// - マウントの状況は /proc/mounts から読む（管理者権限は要らない）
// - Windows 側のドライブの一覧は、WSL から powershell.exe を呼んで取る（管理者権限は要らない）
// - マウント・解除は `sudo -n` で、引数まで決まったコマンドだけを実行する。
//   利用者が sudoers に「引数まで書いた行」を足しておく。sudoers は引数まで完全に一致するコマンドだけを許すので、
//   ほかのオプションやマウント先では実行できない。足す行はこの画面で示す（アプリは sudoers を変更しない）
// - 画面から受け取った値は検査してから、シェルを通さずに引数として渡す（要件 4.1 の 5）

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import type { DriveInfo, DriveList } from "../shared/types.ts";
import { UserError } from "./errors.ts";
import type { LocationManager } from "./locations.ts";

export const MOUNT_BIN = "/usr/bin/mount";
export const UMOUNT_BIN = "/usr/bin/umount";
const SUDO_BIN = "/usr/bin/sudo";
const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const TIMEOUT_MS = 30_000;
/** WSL が最初からマウントしていて、解除させないドライブ */
const SYSTEM_DRIVES = new Set(["C"]);
/** WSL が使う /mnt/ の下のディレクトリ */
const RESERVED_MOUNT_POINTS = new Set(["/mnt/wsl", "/mnt/wslg"]);

export interface MountEntry {
  letter: string;
  mountPoint: string;
}

/** コマンドを実行する（テストで差し替える） */
export type Runner = (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

const defaultRunner: Runner = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: TIMEOUT_MS, windowsHide: true, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) {
        const e = err as Error & { stdout?: string; stderr?: string };
        e.stdout = stdout;
        e.stderr = stderr;
        reject(e);
      } else resolve({ stdout, stderr });
    });
  });

export function isValidLetter(v: unknown): v is string {
  return typeof v === "string" && /^[A-Z]$/.test(v);
}

/** マウント先は /mnt/ の直下だけ（要件 4.1 の 5） */
export function isValidMountPoint(v: unknown): v is string {
  return (
    typeof v === "string" &&
    /^\/mnt\/[a-z0-9][a-z0-9._-]{0,63}$/.test(v) &&
    !v.includes("..") &&
    !RESERVED_MOUNT_POINTS.has(v)
  );
}

export function defaultMountPoint(letter: string): string {
  return `/mnt/${letter.toLowerCase()}`;
}

/** /proc/mounts の \040 などを戻す */
function unescapeMount(s: string): string {
  return s.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
}

/**
 * /proc/mounts から Windows 側のドライブ（drvfs）のマウントを取り出す。
 * WSL 2 では種類が 9p（または virtiofs）で、オプションの path= にドライブ文字が入る。WSL 1 では種類が drvfs
 */
export function parseMounts(text: string): MountEntry[] {
  const out: MountEntry[] = [];
  for (const line of text.split("\n")) {
    const [dev, mp, type, opts] = line.split(" ");
    if (!dev || !mp || !type) continue;
    if (!["drvfs", "9p", "virtiofs"].includes(type)) continue;
    const device = unescapeMount(dev);
    const options = unescapeMount(opts ?? "");
    const m = /^([A-Za-z]):/.exec(device) ?? /(?:^|[,;])path=([A-Za-z]):/.exec(options);
    if (!m) continue;
    if (type !== "drvfs" && !/aname=drvfs|^[A-Za-z]:/.test(`${options} ${device}`)) continue;
    out.push({ letter: m[1]!.toUpperCase(), mountPoint: unescapeMount(mp) });
  }
  return out;
}

/** sudoers の引数で特別な意味を持つ文字を \ で打ち消す */
function sudoersEscape(arg: string): string {
  return arg.replace(/([\\,:=])/g, "\\$1");
}

export class DriveManager {
  readonly #locations: LocationManager;
  readonly #run: Runner;
  readonly #mountsFile: string;
  readonly #powershell: string;
  readonly #user: { name: string; uid: number; gid: number };
  readonly #isDir: (p: string) => boolean;

  constructor(
    locations: LocationManager,
    opts: {
      runner?: Runner;
      mountsFile?: string;
      powershell?: string;
      user?: { name: string; uid: number; gid: number };
      isDirectory?: (p: string) => boolean;
    } = {},
  ) {
    this.#locations = locations;
    this.#run = opts.runner ?? defaultRunner;
    this.#mountsFile = opts.mountsFile ?? "/proc/mounts";
    this.#powershell = opts.powershell ?? POWERSHELL;
    const info = os.userInfo();
    this.#user = opts.user ?? { name: info.username, uid: info.uid, gid: info.gid };
    this.#isDir =
      opts.isDirectory ??
      ((p) => {
        try {
          return fs.statSync(p).isDirectory();
        } catch {
          return false;
        }
      });
  }

  mounts(): MountEntry[] {
    try {
      return parseMounts(fs.readFileSync(this.#mountsFile, "utf8"));
    } catch {
      return [];
    }
  }

  /** マウントのコマンドの引数（sudo のあと）。sudoers の行と完全に同じにする */
  mountArgs(letter: string, mountPoint: string): string[] {
    return [MOUNT_BIN, "-t", "drvfs", `${letter}:`, mountPoint, "-o", `uid=${this.#user.uid},gid=${this.#user.gid}`];
  }

  umountArgs(mountPoint: string): string[] {
    return [UMOUNT_BIN, mountPoint];
  }

  /** sudoers に足す行（このドライブとマウント先だけを、パスワードなしで許す） */
  sudoersLine(letter: string, mountPoint: string): string {
    const cmd = (args: string[]) => [args[0]!, ...args.slice(1).map(sudoersEscape)].join(" ");
    return `${this.#user.name} ALL=(root) NOPASSWD: ${cmd(this.mountArgs(letter, mountPoint))}, ${cmd(this.umountArgs(mountPoint))}`;
  }

  /** Windows 側のドライブ（ドライブ文字・ボリューム名・種類）。powershell.exe を呼べなければ undefined */
  async windowsDrives(): Promise<{ letter: string; label?: string; kind: DriveInfo["kind"] }[] | undefined> {
    if (!fs.existsSync(this.#powershell)) return undefined;
    const script =
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
      "Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,VolumeName,DriveType | ConvertTo-Json -Compress";
    try {
      const { stdout } = await this.#run(this.#powershell, ["-NoProfile", "-NonInteractive", "-Command", script]);
      const parsed: unknown = JSON.parse(stdout.trim() || "[]");
      const list = (Array.isArray(parsed) ? parsed : [parsed]) as { DeviceID?: string; VolumeName?: string; DriveType?: number }[];
      const kinds: Record<number, DriveInfo["kind"]> = { 2: "removable", 3: "local", 4: "network", 5: "cd" };
      return list
        .filter((d) => typeof d.DeviceID === "string" && /^[A-Z]:$/i.test(d.DeviceID))
        .map((d) => ({
          letter: d.DeviceID!.slice(0, 1).toUpperCase(),
          ...(d.VolumeName ? { label: d.VolumeName } : {}),
          kind: kinds[d.DriveType ?? 0] ?? "unknown",
        }));
    } catch {
      return undefined;
    }
  }

  async list(): Promise<DriveList> {
    const win = await this.windowsDrives();
    const mounts = this.mounts();
    const letters = new Set<string>([...(win ?? []).map((d) => d.letter), ...mounts.map((m) => m.letter)]);
    const groups = this.#locations.config.get().groups;
    const drives: DriveInfo[] = [...letters].sort().map((letter) => {
      const w = win?.find((d) => d.letter === letter);
      const mount = mounts.find((m) => m.letter === letter);
      const mountPoint = mount?.mountPoint ?? defaultMountPoint(letter);
      const locations = groups.flatMap((g) =>
        g.locations
          .filter((l) => l.path === mountPoint || l.path.startsWith(mountPoint + "/"))
          .map((l) => ({ id: l.id, name: l.name, groupName: g.name })),
      );
      return {
        letter,
        ...(w?.label ? { label: w.label } : {}),
        kind: w?.kind ?? "unknown",
        inWindows: win ? !!w : undefined,
        mounted: !!mount,
        mountPoint,
        system: SYSTEM_DRIVES.has(letter),
        locations,
        sudoersLine: isValidMountPoint(mountPoint) ? this.sudoersLine(letter, mountPoint) : undefined,
      };
    });
    return { windowsAvailable: win !== undefined, drives, user: this.#user.name };
  }

  async mount(letter: unknown, mountPoint: unknown): Promise<void> {
    if (!isValidLetter(letter)) throw new UserError("Drive must be a single letter from A to Z");
    if (!isValidMountPoint(mountPoint)) throw new UserError("Mount point must be directly under /mnt/ (for example /mnt/g)");
    const mounts = this.mounts();
    if (mounts.some((m) => m.letter === letter)) throw new UserError(`${letter}: is already mounted`, 409);
    if (mounts.some((m) => m.mountPoint === mountPoint)) throw new UserError(`${mountPoint} is already in use`, 409);
    if (!this.#isDir(mountPoint)) {
      throw new UserError(`${mountPoint} does not exist. Create it once in a terminal: sudo mkdir ${mountPoint}`, 409);
    }
    await this.#sudo(this.mountArgs(letter, mountPoint), letter, mountPoint);
    if (!this.mounts().some((m) => m.mountPoint === mountPoint)) {
      throw new UserError(`The mount command finished, but ${mountPoint} does not appear as mounted.`, 500);
    }
  }

  async unmount(mountPoint: unknown): Promise<void> {
    if (!isValidMountPoint(mountPoint)) throw new UserError("Mount point must be directly under /mnt/");
    const mount = this.mounts().find((m) => m.mountPoint === mountPoint);
    if (!mount) throw new UserError(`${mountPoint} is not mounted`, 409);
    if (SYSTEM_DRIVES.has(mount.letter)) throw new UserError(`${mount.letter}: cannot be unmounted here`, 409);
    // このドライブの上の同期先で処理中なら解除しない（要件 4.1 の 3）。処理中でなければ、作業用のコピーを書き戻して閉じる
    const locs = this.#locations;
    const onDrive = locs.config
      .get()
      .groups.flatMap((g) => g.locations)
      .filter((l) => l.path === mountPoint || l.path.startsWith(mountPoint + "/"));
    for (const l of onDrive) {
      const busy = locs.busyKind(l.id);
      if (busy) throw new UserError(`${l.name} is busy (${busy} in progress). Unmount after it finishes.`, 409);
    }
    for (const l of onDrive) await locs.closeSession(l.id, { throwOnError: true });
    await this.#sudo(this.umountArgs(mountPoint), mount.letter, mountPoint);
  }

  async #sudo(args: string[], letter: string, mountPoint: string): Promise<void> {
    try {
      await this.#run(SUDO_BIN, ["-n", ...args]);
    } catch (e) {
      const err = e as Error & { stderr?: string; code?: string | number };
      const text = `${err.stderr ?? ""}`.trim() || err.message;
      if (/password is required|not allowed|may not run/i.test(text)) {
        throw new UserError(
          `Not allowed to run this command without a password. Add this line to sudoers (sudo visudo -f /etc/sudoers.d/filemanager): ${this.sudoersLine(letter, mountPoint)}`,
          403,
        );
      }
      if (err.code === "ENOENT") throw new UserError(`${path.basename(SUDO_BIN)} is not available`, 500);
      throw new UserError(`Command failed: ${text}`, 500);
    }
  }
}
