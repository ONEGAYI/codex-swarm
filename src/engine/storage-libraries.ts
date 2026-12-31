import fs from "node:fs";
import path from "node:path";
import type { IAppServerClient } from "../shared/contracts.js";
import { SwarmStore } from "../store/swarm-store.js";
import { StorageManager } from "./storage-manager.js";
import { ARCHIVE_DAYS } from "../shared/constants.js";
import { StorageBatch, message } from "./storage-batch.js";
import { WorkspaceInventory } from "./storage-inventory.js";

export type Library = "current" | "legacy";

// Only the plugin's fixed parent is a legacy store. Never accept filesystem paths from the panel.
export class StorageLibraries {
  readonly batch: StorageBatch;
  private readonly inventory = new WorkspaceInventory();
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;
  private warnings: string[] = [];
  private readonly current: StorageManager;
  private legacy?: StorageManager;
  private reader?: SwarmStore;
  private writer?: SwarmStore;
  private readonly legacyDb: string | null;
  constructor(
    private readonly store: SwarmStore,
    private readonly host: Pick<IAppServerClient, "request">,
    home: string,
    private readonly codexHome: string,
    owned: ReadonlySet<string>,
    localCleanupHost?: () => IAppServerClient
  ) {
    this.batch = new StorageBatch(library => this.get(library), localCleanupHost);
    this.legacyDb =
      path.basename(home) === "swarm-local" ? path.join(path.dirname(home), "state-v3.sqlite") : null;
    this.current = new StorageManager(store, host, home, codexHome, {
      inventory: this.inventory,
      owned,
      other: () => {
        this.openLegacy();
        return this.reader;
      }
    });
  }
  private openLegacy() {
    const file = this.legacyDb;
    if (!file) return;
    if (!fs.existsSync(file)) {
      if (this.reader) throw Error("旧版存储库已移走，请重新连接");
      return;
    }
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error("旧版存储库路径异常");
    if (this.reader) return;
    this.reader = new SwarmStore(file, { readOnly: true });
    this.legacy = new StorageManager(this.reader, this.host, path.dirname(file), this.codexHome, {
      inventory: this.inventory,
      other: () => this.store,
      write: () => (this.writer ??= new SwarmStore(file, { existingOnly: true }))
    });
  }
  get(library: Library) {
    if (library === "current") return this.current;
    this.openLegacy();
    if (library !== "legacy" || !this.legacy) throw Error("旧版存储库不可用");
    return this.legacy;
  }
  checkCaller(thread: string | null) {
    if (!thread) return;
    this.openLegacy();
    if (this.store.isStorageChild(thread) || this.reader?.isStorageChild(thread))
      throw Error("Worker 或模板线程不能管理团队存储");
  }

  policy() {
    return { current: this.store.archiveDays("current"), legacy: this.store.archiveDays("legacy") };
  }

  setPolicy(library: Library, days: number) {
    this.store.setArchiveDays(library, days);
    return this.policy();
  }

  // Called on MCP startup, never by the standalone CLI cleanup path.
  start() {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.sweep(), 60 * 60 * 1000);
    this.timer.unref();
    void this.sweep();
  }

  sweep() {
    return (this.running ??= this.runSweep().finally(() => {
      this.running = undefined;
    }));
  }

  private async runSweep() {
    const warnings: string[] = [];
    for (const lib of ["current", "legacy"] as const) {
      if (this.stopped) break;
      try {
        const days = this.store.archiveDays(lib);
        if (!days || !ARCHIVE_DAYS.includes(days)) continue;
        const manager = this.get(lib);
        const failed = await manager.sweep(days, () => !this.stopped && this.store.archiveDays(lib) === days);
        warnings.push(...failed.map((problem) => lib + " · " + problem));
      } catch (e) {
        warnings.push(lib + " · 自动归档暂停：" + message(e));
      }
    }
    this.warnings = warnings;
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    return Promise.all([this.running, this.batch.stop(), this.inventory.close()]);
  }

  async scan(reuseMeasurements = false) {
    let warning = "";
    const legacy = async () => {
      try {
        this.openLegacy();
        return await this.legacy?.scan(reuseMeasurements);
      } catch {
        warning = "旧版存储库不可读，本次仅显示新版数据。";
        return undefined;
      }
    };
    const [old, now] = await Promise.all([legacy(), this.current.scan(reuseMeasurements)]);
    const teams = now.teams.map((t) => ({ ...t, library: "current" }));
    const orphans = now.orphans.map((p) => "新版 · " + p);
    const sizes = { current: now.boardBytes, legacy: 0 };
    if (old) {
      teams.push(...old.teams.map((t) => ({ ...t, library: "legacy" })));
      orphans.push(...old.orphans.map((p) => "旧版 · " + p));
      sizes.legacy = old.boardBytes;
    }
    return {
      teams,
      orphans,
      warning: [warning, ...this.warnings].filter(Boolean).join("；"),
      policy: this.policy(),
      sizes,
      boardBytes: sizes.current + sizes.legacy
    };
  }
  close() {
    void this.stop();
    this.reader?.close();
    this.writer?.close();
  }
}
