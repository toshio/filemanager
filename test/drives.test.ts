import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConfigStore } from "../src/server/config.ts";
import { DriveManager, type Runner, isValidMountPoint, parseMounts } from "../src/server/drives.ts";
import { UserError } from "../src/server/errors.ts";
import { LocationManager } from "../src/server/locations.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const WSL2_MOUNTS = [
  "none /mnt/wsl tmpfs rw,relatime 0 0",
  "C:\\134 /mnt/c 9p rw,noatime,dirsync,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/,mmap,access=client,msize=65536,trans=fd,rfd=5,wfd=5 0 0",
  "drvfs /mnt/g 9p rw,relatime,aname=drvfs;path=G:;uid=1000;gid=1000;symlinkroot=/mnt/,mmap,access=client,msize=65536,trans=fd,rfd=7,wfd=7 0 0",
  "E: /mnt/my\\040hdd drvfs rw,noatime,uid=1000,gid=1000 0 0",
  "/dev/sdc / ext4 rw,relatime 0 0",
].join("\n");

test("/proc/mounts から Windows 側のドライブのマウントを取り出す（WSL 2 の 9p、WSL 1 の drvfs）", () => {
  assert.deepEqual(parseMounts(WSL2_MOUNTS), [
    { letter: "C", mountPoint: "/mnt/c" },
    { letter: "G", mountPoint: "/mnt/g" },
    { letter: "E", mountPoint: "/mnt/my hdd" },
  ]);
});

test("マウント先は /mnt/ の直下だけを受け付ける", () => {
  assert.equal(isValidMountPoint("/mnt/g"), true);
  assert.equal(isValidMountPoint("/mnt/backup-hdd"), true);
  for (const bad of ["/mnt/", "/mnt/g/x", "/mnt/../etc", "/etc", "/mnt/G", "/mnt/g h", "/mnt/wsl", "/mnt/-o", "/mnt/g;rm"]) {
    assert.equal(isValidMountPoint(bad), false, bad);
  }
});

function setup(mounts = WSL2_MOUNTS, fail?: string, dirs: string[] = []) {
  const base = makeTempDir();
  const mgr = new LocationManager(new ConfigStore(path.join(base, "config.json")), path.join(base, "data", "work"));
  const mountsFile = path.join(base, "mounts");
  fs.writeFileSync(mountsFile, mounts);
  const calls: string[][] = [];
  const runner: Runner = async (file, args) => {
    calls.push([file, ...args]);
    if (fail) {
      const e = new Error("Command failed") as Error & { stderr: string };
      e.stderr = fail;
      throw e;
    }
    // マウントしたことにする
    if (args[1] === "/usr/bin/mount") fs.appendFileSync(mountsFile, `\n${args[4]} ${args[5]} drvfs rw 0 0`);
    return { stdout: "", stderr: "" };
  };
  const drives = new DriveManager(mgr, {
    runner,
    mountsFile,
    powershell: path.join(base, "no-powershell.exe"),
    user: { name: "me", uid: 1000, gid: 1000 },
    isDirectory: (p) => dirs.includes(p),
  });
  return { mgr, drives, calls, base };
}

test("sudoers の行: 引数まで書き、: , = を打ち消す", () => {
  const { drives } = setup();
  assert.equal(
    drives.sudoersLine("G", "/mnt/g"),
    "me ALL=(root) NOPASSWD: /usr/bin/mount -t drvfs G\\: /mnt/g -o uid\\=1000\\,gid\\=1000, /usr/bin/umount /mnt/g",
  );
});

test("一覧: マウント中のドライブを出す。Windows の一覧が取れなくても動く。C: は解除させない", async () => {
  const { drives } = setup();
  const list = await drives.list();
  assert.equal(list.windowsAvailable, false);
  assert.deepEqual(
    list.drives.map((d) => [d.letter, d.mounted, d.mountPoint, d.system]),
    [
      ["C", true, "/mnt/c", true],
      ["E", true, "/mnt/my hdd", false],
      ["G", true, "/mnt/g", false],
    ],
  );
});

test("マウント: sudo -n で、sudoers の行と同じ引数のコマンドを実行する", async () => {
  const { drives, calls } = setup("");
  // /mnt/... はテスト環境にないので、ディレクトリがないことを知らせる
  await assert.rejects(drives.mount("Z", "/mnt/zz-filemanager-test"), /does not exist.*sudo mkdir/);
  assert.equal(calls.length, 0);
  await assert.rejects(drives.mount("g", "/mnt/g"), UserError);
  await assert.rejects(drives.mount("G", "/tmp/x"), UserError);
  await assert.rejects(drives.mount("G", "/mnt/g -o rw"), UserError);
});

test("マウント: 成功すると /proc/mounts に現れる", async () => {
  const { drives, calls } = setup("", undefined, ["/mnt/g"]);
  await drives.mount("G", "/mnt/g");
  assert.deepEqual(calls, [
    ["/usr/bin/sudo", "-n", "/usr/bin/mount", "-t", "drvfs", "G:", "/mnt/g", "-o", "uid=1000,gid=1000"],
  ]);
  assert.equal((await drives.list()).drives.find((d) => d.letter === "G")?.mounted, true);
});

test("マウント済みのドライブやマウント先には重ねてマウントしない", async () => {
  const { drives } = setup();
  await assert.rejects(drives.mount("G", "/mnt/x"), /already mounted/);
  await assert.rejects(drives.mount("H", "/mnt/g"), /already in use/);
});

test("解除: sudo -n umount を実行する。C: とマウントしていないものは解除しない", async () => {
  const { drives, calls } = setup();
  await drives.unmount("/mnt/g");
  assert.deepEqual(calls, [["/usr/bin/sudo", "-n", "/usr/bin/umount", "/mnt/g"]]);
  await assert.rejects(drives.unmount("/mnt/c"), /cannot be unmounted/);
  await assert.rejects(drives.unmount("/mnt/q"), /not mounted/);
});

test("解除: sudoers が未設定なら、足す行を示す", async () => {
  const { drives } = setup(WSL2_MOUNTS, "sudo: a password is required");
  await assert.rejects(drives.unmount("/mnt/g"), (e: Error) => {
    assert.ok(e instanceof UserError);
    assert.match(e.message, /visudo/);
    assert.match(e.message, /NOPASSWD: \/usr\/bin\/mount -t drvfs G\\: \/mnt\/g/);
    return true;
  });
});

test("解除: そのドライブの上の同期先が処理中なら解除しない", async () => {
  const { drives, mgr, calls } = setup();
  const g = mgr.createGroup("Photos");
  // 同期先の登録はパスの検査があるので、設定を直接書く
  mgr.config.update((c) => {
    c.groups.find((x) => x.id === g.id)!.locations.push({ id: "loc-g", name: "Google Drive", path: "/mnt/g/Photos", hashing: "on-demand" });
  });
  mgr.acquire("loc-g", "scan");
  await assert.rejects(drives.unmount("/mnt/g"), /busy/);
  assert.equal(calls.length, 0);
  mgr.release("loc-g");
  const list = await drives.list();
  assert.deepEqual(list.drives.find((d) => d.letter === "G")!.locations.map((l) => l.name), ["Google Drive"]);
});
