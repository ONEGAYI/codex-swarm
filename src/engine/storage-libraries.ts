import fs from "node:fs";
import path from "node:path";
import type { IAppServerClient } from "../shared/contracts.js";
import { SwarmStore } from "../store/swarm-store.js";
import { StorageManager } from "./storage-manager.js";

export type Library = "current" | "legacy";

// Only the plugin's fixed parent is a legacy store. Never accept filesystem paths from the panel.
export class StorageLibraries {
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
    owned: ReadonlySet<string>
  ) {
    this.legacyDb =
      path.basename(home) === "swarm-local" ? path.join(path.dirname(home), "state-v3.sqlite") : null;
    this.current = new StorageManager(store, host, home, codexHome, {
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
  async scan() {
    const now = await this.current.scan();
    const teams = now.teams.map((t) => ({ ...t, library: "current" }));
    const orphans = now.orphans.map((p) => "新版 · " + p);
    const sizes = { current: now.boardBytes, legacy: 0 };
    let warning = "";
    try {
      this.openLegacy();
      if (this.legacy) {
        const old = await this.legacy.scan();
        teams.push(...old.teams.map((t) => ({ ...t, library: "legacy" })));
        orphans.push(...old.orphans.map((p) => "旧版 · " + p));
        sizes.legacy = old.boardBytes;
      }
    } catch {
      warning = "旧版存储库不可读，本次仅显示新版数据。";
    }
    return { teams, orphans, warning, sizes, boardBytes: sizes.current + sizes.legacy };
  }
  close() {
    this.reader?.close();
    this.writer?.close();
  }
}
