import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { canonicalizePath } from "../shared/paths.js";
import type { MemberRecord, SwarmRecord } from "../shared/contracts.js";
import { getSwarmPaths } from "../shared/constants.js";
import { assertRemovable, RemovalBlocked } from "./removal-check.js";
import { parseWorktrees } from "./git-worktrees.js";

import { assertCachePath, inspectWorkspace, type CacheEntry } from "./storage-cache.js";

const exec = promisify(execFile);
async function git(root: string, ...args: string[]) {
  const { stdout } = await exec(
    "git",
    ["--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", "-C", root, ...args],
    { windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 }
  );
  return stdout.trim();
}
function same(a: string, b: string) {
  return path.relative(path.resolve(a), path.resolve(b)) === "";
}
export function ownedDir(home: string, swarmId: string, m: MemberRecord) {
  if (m.workspaceMode === "inherit") return null;
  if (
    !/^[a-zA-Z0-9_-]+$/.test(swarmId) ||
    !/^[a-z0-9_-]+$/.test(m.logicalName) ||
    !Number.isSafeInteger(m.generation)
  )
    throw Error("工作区标识不合法");
  const leaf = m.logicalName + "-" + m.generation;
  const paths = getSwarmPaths(home);
  const parent = m.workspaceMode === "share" ? paths.worktreesDir : paths.clonesDir;
  const dir = path.join(parent, swarmId, leaf);
  if (!same(dir, m.workspacePath) || m.gitBranch !== "swarm/" + swarmId + "/" + leaf)
    throw Error("工作区路径或分支归属不匹配");
  for (const part of [parent, path.dirname(dir), dir]) {
    const st = fs.lstatSync(part, { throwIfNoEntry: false });
    if (!st) return null;
    if (!st.isDirectory() || st.isSymbolicLink() || !same(canonicalizePath(part), part))
      throw Error("目录被替换或含链接，禁止清理");
  }
  return dir;
}

export function directoryIdentity(root: string) {
  const st = fs.lstatSync(root, { bigint: true });
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error("工作区已被替换");
  return [st.dev, st.ino, st.birthtimeNs].join(":");
}
export async function measure(root: string) {
  const identity = directoryIdentity(root);
  const { bytes, files, lastChange } = await inspectWorkspace(root);
  if (identity !== directoryIdentity(root)) throw Error("扫描时工作区已变更");
  return { bytes, files, identity, lastChange };
}

export async function verifyCache(root: string, cache: CacheEntry) {
  const relative = assertCachePath(root, cache);
  const gitError = "无法核验 Git 仓库，请检查独立工作区的 Git 登记";
  try {
    if (!same(await git(root, "rev-parse", "--show-toplevel"), root)) throw Error("wrong root");
  } catch {
    throw Error(gitError);
  }
  const [tracked, committed, ignored] = await Promise.allSettled([
    git(root, "--literal-pathspecs", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", relative),
    git(root, "--literal-pathspecs", "ls-tree", "-z", "--name-only", "HEAD", "--", relative),
    git(root, "check-ignore", "-q", "--", relative + "/")
  ]);
  if (tracked.status === "rejected" || committed.status === "rejected") throw Error(gitError);
  if (tracked.value || committed.value) throw Error("包含 Git 跟踪或未忽略的文件，请先核对源码");
  if (ignored.status === "rejected") throw Error("未确认 Git 忽略整个缓存目录，请核对 .gitignore");
}

export interface WorkspaceTarget {
  dir: string;
  mode: "share" | "branch";
  branch: string;
  repo: string | null;
  registry?: string;
}

// The user's choice covers the entire managed directory, not a particular Git snapshot.
export function workspaceTarget(home: string, team: SwarmRecord, m: MemberRecord): WorkspaceTarget | null {
  const dir = ownedDir(home, team.swarmId, m);
  if (!dir) return null;
  return {
    dir,
    mode: m.workspaceMode === "share" ? "share" : "branch",
    branch: m.gitBranch!,
    repo: team.repoRoot,
    ...(team.binding ? { registry: team.binding.repo_path } : {})
  };
}

async function registrationFor({ dir, repo: integrationRoot, registry, mode }: WorkspaceTarget) {
  const repo = registry ?? integrationRoot;
  if (mode === "share" && repo && fs.existsSync(path.join(repo, ".git"))) {
    if (registry && !same(registry, canonicalizePath(registry))) throw Error("原仓库的 Git 登记路径已变更");
    // Only modify the original repo's own registration. No status, diff or ancestry checks.
    const list = await git(repo, "worktree", "list", "--porcelain", "-z");
    const registration = parseWorktrees(list).find(entry => same(entry.root, dir));
    if (registration) {
      if (registration.locked)
        throw new RemovalBlocked([{ path: dir, code: "GIT_LOCKED", reason: "Git 工作树已锁定",
          suggestion: "请先核对锁定原因，由维护者解除锁定后再预览。" }]);
      if (same(dir, repo) || !fs.lstatSync(path.join(dir, ".git")).isFile())
        throw Error("不能移除项目主目录");
      return registration;
    }
  }
  if (mode === "share" && registry) throw Error("无法核验原仓库的 Git 工作树登记：" + dir);
}

export async function checkWorkspaceRemoval(target: WorkspaceTarget) {
  await assertRemovable(target.dir);
  await registrationFor(target);
}

export async function removeWorkspace(target: WorkspaceTarget, beforeRemoval: () => Promise<void>) {
  const { dir, branch } = target;
  const repo = target.registry ?? target.repo;
  const registration = await registrationFor(target);
  await beforeRemoval();
  if (registration && repo) {
    await git(repo, "worktree", "remove", "--force", dir);
    if (registration.ref === "refs/heads/" + branch) {
      await git(repo, "branch", "-D", "--", branch);
    }
    return;
  }
  // Clones and detached leftovers are confined to the exact registered plugin directory.
  await fs.promises.rm(dir, { recursive: true, force: false });
}

// Advisory only. A Git check can never prove an entire directory is disposable.
export async function workspaceRisks({ dir, repo, mode }: WorkspaceTarget) {
  const warnings: string[] = [];
  try {
    if (!fs.existsSync(path.join(dir, ".git")) || !same(await git(dir, "rev-parse", "--show-toplevel"), dir))
      throw Error("not a repository");
    // Porcelain v2 reports HEAD and the stash count alongside dirty paths.
    const status = await git(
      dir,
      "status",
      "--porcelain=v2",
      "--branch",
      "--show-stash",
      "--untracked-files=normal",
      "--ignore-submodules=none"
    );
    if (status.split(/\r?\n/).some((line) => !line.startsWith("# ")))
      warnings.push("存在未提交或未跟踪的文件");
    if (mode === "branch" && /^# stash [1-9]\d*$/m.test(status))
      warnings.push("独立克隆含 stash");
    const head = /^# branch\.oid (\S+)$/m.exec(status)?.[1] ?? "";
    if (!repo || !fs.existsSync(path.join(repo, ".git")) || !/^[a-f0-9]{40,64}$/.test(head))
      throw Error("unverified base");
    try {
      await git(repo, "merge-base", "--is-ancestor", head, "HEAD");
    } catch {
      warnings.push("无法确认提交已合入原项目当前分支（含压缩合并）");
    }
  } catch {
    warnings.push("无法核实 Git 状态");
  }
  return warnings;
}
