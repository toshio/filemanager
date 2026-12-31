// サーバー全体で共有するもの（設定、同期先の管理など）をまとめる。

import path from "node:path";
import { WorkingCopy } from "./db/workingCopy.ts";
import { ConfigStore } from "./config.ts";
import { DiffService } from "./diff/load.ts";
import { DriveManager } from "./drives.ts";
import { JobManager } from "./jobs.ts";
import { LocationManager } from "./locations.ts";
import { StatsStore } from "./scan/stats.ts";
import { systemFreeUpSpace } from "./hash/freeUpSpace.ts";
import { PreviewDownloads } from "./preview/downloads.ts";
import { PreviewService } from "./preview/service.ts";
import { type OpenInExplorer, systemExplorer } from "./explorer.ts";
import { NotesStore } from "./notes/store.ts";
import { ViewerService } from "./viewer/service.ts";
import { ThumbnailCache } from "./thumbs/cache.ts";
import { windowsImaging } from "./thumbs/windows.ts";

export interface AppPaths {
  /** アプリのディレクトリ（config.json と data/ を置く場所） */
  home: string;
  configFile: string;
  dataDir: string;
  /** 同期先の DB の作業用のコピー（要件 8.3） */
  workDir: string;
  /** 同期先ごとの集計の控え */
  statsFile: string;
  /** ビルド済みの画面 */
  staticDir: string;
}

/** アプリ本体（このリポジトリ）のディレクトリ */
export const CODE_ROOT = path.resolve(import.meta.dirname, "../..");

export function resolvePaths(home: string): AppPaths {
  const dataDir = path.join(home, "data");
  return {
    home,
    configFile: path.join(home, "config.json"),
    dataDir,
    workDir: path.join(dataDir, "work"),
    statsFile: path.join(dataDir, "stats.json"),
    staticDir: path.join(CODE_ROOT, "dist", "web"),
  };
}

export class App {
  readonly paths: AppPaths;
  readonly config: ConfigStore;
  readonly locations: LocationManager;
  readonly jobs: JobManager;
  readonly diffs: DiffService;
  readonly drives: DriveManager;
  readonly preview: PreviewService;
  /** ファイルの説明（★・説明・タグ） */
  readonly notes: NotesStore;
  readonly viewer: ViewerService;
  /** サムネイルのキャッシュ（置き場所は viewer.thumbnailDir） */
  readonly thumbnails: ThumbnailCache;
  /** エクスプローラーで開く方法。WSL でなければ undefined */
  readonly openInExplorer: OpenInExplorer | undefined;

  constructor(paths: AppPaths) {
    this.paths = paths;
    this.config = new ConfigStore(paths.configFile);
    const b = this.config.get().backups;
    if (b) WorkingCopy.backupPolicy = { keep: b.keep, minIntervalMs: b.intervalMinutes * 60_000 };
    this.locations = new LocationManager(this.config, paths.workDir, new StatsStore(paths.statsFile));
    this.diffs = new DiffService(this.locations);
    this.jobs = new JobManager(this.locations, { diffs: this.diffs });
    this.drives = new DriveManager(this.locations);
    this.preview = new PreviewService(
      this.diffs,
      new PreviewDownloads(path.join(paths.dataDir, "preview-downloads.json"), systemFreeUpSpace()),
    );
    this.openInExplorer = systemExplorer();
    this.notes = new NotesStore(this.locations);
    this.thumbnails = new ThumbnailCache(windowsImaging(), () => this.config.get().viewer?.thumbnailDir);
    this.viewer = new ViewerService(this.diffs, this.notes, (id) => this.config.findGroup(id)?.primary);
  }
}
