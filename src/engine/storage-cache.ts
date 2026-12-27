import fs from "node:fs";
import path from "node:path";
import { canonicalizePath, isPathWithinRoots } from "../shared/paths.js";

export type CacheKind = "rust" | "node";
export type CacheEntry = {
  kind: CacheKind;
  instance: string;
  dir: string;
  bytes: number;
  files: number;
  identity: string;
  changed: number;
  blocked?: string;
};

const regular = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile();

// Names alone are not evidence: target often contains screenshots, downloads
// and package stores. Only recognise Cargo profiles and installed dependencies.
function cacheKind(dir: string, entries: fs.Dirent[]): CacheKind | undefined {
  const leaf = path.basename(dir),
    parent = path.dirname(dir);
  if (
    (leaf === "debug" || leaf === "release") &&
    path.basename(parent) === "target" &&
    regular(path.join(parent, "..", "Cargo.toml")) &&
    entries.some(
      (e) => (e.name === ".cargo-lock" && e.isFile()) || (e.name === ".fingerprint" && e.isDirectory())
    )
  )
    return "rust";
  if (leaf !== "node_modules" || !regular(path.join(parent, "package.json"))) return;
  for (const e of entries) {
    if (e.isFile() && [".package-lock.json", ".modules.yaml", ".yarn-integrity"].includes(e.name))
      return "node";
    if (!e.isDirectory()) continue;
    const pkg = path.join(dir, e.name);
    if (e.name === ".pnpm" || regular(path.join(pkg, "package.json"))) return "node";
    if (
      e.name.startsWith("@") &&
      fs
        .readdirSync(pkg, { withFileTypes: true })
        .some((p) => p.isDirectory() && regular(path.join(pkg, p.name, "package.json")))
    )
      return "node";
  }
}

// Count files once. Nested node_modules belong to their outer install.
// Never traverse a dependency junction, a symlink or a second filesystem.
export async function inspectWorkspace(root: string, instance?: string, dedicatedThread = false) {
  const caches: CacheEntry[] = [];
  let lastChange = 0;
  const device = fs.lstatSync(root).dev;
  let bytes = 0,
    files = 0;
  const pending: { dir: string; cache?: CacheEntry; discover: boolean }[] = [
    { dir: root, discover: !!instance }
  ];
  async function visit(item: (typeof pending)[number]) {
    let { cache, discover } = item;
    const { dir } = item;
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw Error("目录已变化，请重新扫描");
    if (st.dev !== device) throw Error("工作区包含独立挂载点，请人工核对");
    lastChange = Math.max(lastChange, st.ctimeMs, st.mtimeMs);
    const entries = dedicatedThread
      ? fs.readdirSync(dir, { withFileTypes: true })
      : await fs.promises.readdir(dir, { withFileTypes: true });
    if (dir !== root && entries.some((e) => e.name.toLowerCase() === ".git")) {
      discover = false;
      if (cache) cache.blocked = "包含嵌套 Git 仓库";
    }
    if (discover && !cache && instance) {
      const kind = cacheKind(dir, entries);
      if (kind) {
        cache = {
          kind,
          instance,
          dir,
          bytes: 0,
          files: 0,
          identity: st.dev + ":" + st.ino,
          changed: st.ctimeMs
        };
        caches.push(cache);
      }
    }
    if (cache) cache.changed = Math.max(cache.changed, st.ctimeMs);
    const prefix = dir.endsWith(path.sep) ? dir : dir + path.sep;
    const belowInstall = path.basename(dir) === "node_modules";
    for (const entry of entries) {
      const file = prefix + entry.name;
      if (entry.isDirectory()) {
        pending.push({
          dir: file,
          cache,
          discover: discover && entry.name !== ".git" && !belowInstall
        });
      } else if (entry.isFile()) {
        const info = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!info?.isFile()) continue;
        lastChange = Math.max(lastChange, info.ctimeMs, info.mtimeMs);
        bytes += info.size;
        files++;
        if (cache) {
          cache.bytes += info.size;
          cache.files++;
          cache.changed = Math.max(cache.changed, info.ctimeMs, info.mtimeMs);
        }
      }
    }
  }
  // Overlap independent reads, not writes. Drain the whole group on error
  // before returning control to a caller that might remove a workspace.
  while (pending.length) {
    const results = await Promise.allSettled(pending.splice(-8).map(visit));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
  caches.sort((a, b) => a.dir.localeCompare(b.dir));
  return { bytes, files, caches, lastChange };
}

export function assertCachePath(root: string, cache: CacheEntry) {
  const relative = path.relative(root, cache.dir);
  if (
    !relative ||
    relative.split(path.sep).includes("..") ||
    path.isAbsolute(relative) ||
    !isPathWithinRoots(cache.dir, [root]) ||
    relative.startsWith(":") ||
    path.relative(cache.dir, canonicalizePath(cache.dir))
  )
    throw Error("缓存目录超出独立工作区");
  const parts = relative.split(path.sep);
  if (
    cache.kind === "rust"
      ? !(parts.at(-2) === "target" && ["debug", "release"].includes(parts.at(-1)!))
      : parts.at(-1) !== "node_modules"
  )
    throw Error("不支持的缓存目录");
  const rootDev = fs.lstatSync(root).dev;
  let current = root;
  for (const name of parts) {
    current = path.join(current, name);
    const st = fs.lstatSync(current);
    if (
      !st.isDirectory() ||
      st.isSymbolicLink() ||
      st.dev !== rootDev ||
      fs.existsSync(path.join(current, ".git"))
    )
      throw Error("缓存路径含链接、挂载点或嵌套仓库");
    if (current === cache.dir && st.dev + ":" + st.ino !== cache.identity) throw Error("缓存目录已被替换");
  }
  if (cache.blocked) throw Error(cache.blocked);
  return parts.join("/");
}
