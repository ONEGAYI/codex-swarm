import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { canonicalizePath } from "../shared/paths.js";
import type { MemberRecord, SwarmRecord } from "../shared/contracts.js";
import { getSwarmPaths } from "../shared/constants.js";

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

export async function measure(root: string) {
  let bytes = 0,
    files = 0;
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop()!;
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) pending.push(target);
      else if (entry.isFile()) {
        const st = fs.lstatSync(target, { throwIfNoEntry: false });
        if (st?.isFile()) {
          files++;
          bytes += st.size;
        }
      }
    }
  }
  return { bytes, files };
}

export interface WorkspaceTarget {
  dir: string;
  mode: "share" | "branch";
  branch: string;
  repo: string | null;
}

// The user's choice covers the entire managed directory, not a particular Git snapshot.
export function workspaceTarget(home: string, team: SwarmRecord, m: MemberRecord): WorkspaceTarget | null {
  const dir = ownedDir(home, team.swarmId, m);
  if (!dir) return null;
  return {
    dir,
    mode: m.workspaceMode === "share" ? "share" : "branch",
    branch: m.gitBranch!,
    repo: team.repoRoot
  };
}

export async function removeWorkspace({ dir, repo, branch, mode }: WorkspaceTarget) {
  if (mode === "share" && repo && fs.existsSync(path.join(repo, ".git"))) {
    // Only modify the original repo's own registration. No status, diff or ancestry checks.
    const list = await git(repo, "worktree", "list", "--porcelain", "-z");
    const registration = list.split("\0\0").find((record) => {
      const first = record.split("\0")[0];
      return first?.startsWith("worktree ") && same(first.slice(9), dir);
    });
    if (registration) {
      if (same(dir, repo) || !fs.lstatSync(path.join(dir, ".git")).isFile()) throw Error("不能移除项目主目录");
      await git(repo, "worktree", "remove", "--force", dir);
      if (registration.split("\0").includes("branch refs/heads/" + branch)) {
        await git(repo, "branch", "-D", "--", branch);
      }
      return;
    }
  }
  // Clones and detached leftovers are confined to the exact registered plugin directory.
  await fs.promises.rm(dir, { recursive: true, force: false });
}
