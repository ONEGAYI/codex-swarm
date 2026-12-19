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
  head: string;
  repo: string;
  baseline: string;
  links: string[];
}
export async function inspectGit(
  home: string,
  team: SwarmRecord,
  m: MemberRecord
): Promise<WorkspaceTarget | null> {
  const dir = ownedDir(home, team.swarmId, m);
  if (!dir) return null;
  const repo = team.repoRoot;
  if (!repo || !fs.existsSync(repo))
    throw Error("原项目目录不可用，无法核验独立工作区是否已合并。请先恢复原仓库路径：" + (repo ?? team.cwd));
  if (
    same(dir, repo) ||
    !same(canonicalizePath(await git(repo, "rev-parse", "--show-toplevel")), repo) ||
    !same(canonicalizePath(await git(dir, "rev-parse", "--show-toplevel")), dir)
  )
    throw Error("无法核对 Git 根目录");
  const branch = m.gitBranch!;
  if ((await git(dir, "symbolic-ref", "--short", "HEAD")) !== branch) throw Error("工作区已切换分支");
  const head = await git(dir, "rev-parse", "HEAD"),
    baseline = await git(repo, "rev-parse", "HEAD");
  const gitDir = await git(dir, "rev-parse", "--absolute-git-dir");
  const links: string[] = [];
  if (m.workspaceMode === "share") {
    const common = await git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
    if (
      !same(path.dirname(gitDir), path.join(common, "worktrees")) ||
      !same(fs.readFileSync(path.join(gitDir, "gitdir"), "utf8").trim(), path.join(dir, ".git"))
    )
      throw Error("工作树不属于原仓库");
    for (const name of ["node_modules", ".venv", "venv"]) {
      const dest = path.join(dir, name);
      if (
        fs.lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink() &&
        same(canonicalizePath(dest), canonicalizePath(path.join(repo, name)))
      )
        links.push(name);
    }
  } else {
    if (
      !same(gitDir, path.join(dir, ".git")) ||
      fs.lstatSync(gitDir).isSymbolicLink() ||
      !same(canonicalizePath(await git(dir, "remote", "get-url", "origin")), repo)
    )
      throw Error("克隆来源不匹配");
    if ((await git(dir, "worktree", "list", "--porcelain")).split(/^worktree /m).length !== 2)
      throw Error("克隆还有附属工作树");
    if (await git(dir, "for-each-ref", "--format=%(refname)", "refs/notes", "refs/replace", "refs/bisect"))
      throw Error("克隆中有额外 Git 引用");
    if (await git(dir, "stash", "list")) throw Error("克隆中仍有 stash");
    if (await git(dir, "rev-list", "--reflog", "--not", "--all", "--max-count=1"))
      throw Error("克隆中有仅保留在 reflog 的提交");
    const refs = await git(dir, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags");
    for (const line of refs.split("\n")) {
      const [ref, sha] = line.split(" ");
      if (ref === "refs/heads/" + branch) continue;
      if (!ref || !sha) throw Error("无法核对本地引用");
      const upstream = await git(repo, "rev-parse", "--verify", ref).catch(() => "");
      if (upstream === sha) continue;
      if (ref.startsWith("refs/heads/") && upstream) {
        try {
          await git(repo, "merge-base", "--is-ancestor", sha, upstream);
          continue;
        } catch {
          /* Diverged or missing: keep the clone. */
        }
      }
      throw Error("克隆中有独立分支或标签，请先保留成果");
    }
  }
  for (const marker of [
    "locked",
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
    "index.lock",
    "BISECT_LOG",
    "sequencer"
  ]) {
    if (fs.existsSync(path.join(gitDir, marker))) throw Error("工作树已锁定或 Git 操作尚未结束");
  }
  if (fs.existsSync(path.join(dir, ".gitmodules"))) throw Error("含 Git 子模块，请先人工核对");
  const changes = await git(
    dir,
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--ignored=matching",
    "--ignore-submodules=none",
    "-z"
  );
  const dirty = changes
    .split("\0")
    .filter(Boolean)
    .filter((row) => !links.some((name) => row === "!! " + name || row === "?? " + name));
  if (dirty.length) throw Error("含未提交、未跟踪或被忽略的文件：" + dirty[0]?.slice(0, 110));
  if (await git(dir, "ls-files", "-v").then((out) => out.split("\n").some((l) => /^[a-zS] /.test(l))))
    throw Error("工作区有隐藏的索引变更标记");
  if ((await git(repo, "symbolic-ref", "--short", "-q", "HEAD").catch(() => "")) === branch)
    throw Error("不能以待删除分支自身作为合并目标");
  try {
    await git(repo, "merge-base", "--is-ancestor", head, baseline);
  } catch {
    throw Error("存在未合并提交，或无法证明 HEAD 已进入原仓库当前基线：" + branch);
  }
  return { dir, mode: m.workspaceMode === "share" ? "share" : "branch", head, baseline, branch, repo, links };
}

export async function removeChecked(target: WorkspaceTarget) {
  const { dir, repo, branch, head, mode, links } = target;
  if (mode === "share") {
    for (const name of links) {
      const dest = path.join(dir, name);
      if (
        !fs.lstatSync(dest).isSymbolicLink() ||
        !same(canonicalizePath(dest), canonicalizePath(path.join(repo, name)))
      )
        throw Error("依赖链接已变化");
      await fs.promises.unlink(dest);
    }
    await git(repo, "worktree", "remove", dir);
    await git(repo, "update-ref", "-d", "refs/heads/" + branch, head);
  } else {
    await fs.promises.rm(dir, { recursive: true, force: false });
  }
  if (fs.existsSync(dir)) throw Error("目录未能完整移除");
}
