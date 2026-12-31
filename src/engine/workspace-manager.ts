import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ACCEPTANCE_CMD_TIMEOUT_MS,
  DEFAULT_PWSH_WIN_PATH,
  PWSH_UTF8_PREAMBLE,
  getSwarmPaths,
  resolveSwarmHome,
  type SwarmHomePaths
} from "../shared/constants.js";
import type {
  IWorkspaceManager,
  MemberRecord,
  MergeStrategy,
  SwarmRecord,
  WorkspaceBinding,
  WorkspaceMode
} from "../shared/contracts.js";
import { SwarmError } from "../shared/errors.js";
import {
  canonicalizePath,
  findOverlappingOwnedPaths,
  isFileMatchedByOwnedPaths,
  isPathWithinRoots,
  normalizeRepoRelativePath
} from "../shared/paths.js";
import type { SwarmStore } from "../store/swarm-store.js";
import { assertRemovable, RemovalBlocked } from "./removal-check.js";
import { parseWorktrees } from "./git-worktrees.js";
import { ownedDir } from "./storage-workspace.js";

const MAX_CMD_OUTPUT_TAIL_CHARS = 4_096;
const CANDIDATE_DEPENDENCY_DIRS = ["node_modules", ".venv", "venv"] as const;
const JUNCTIONS_METADATA_FILENAME = "codex-swarm-junctions.json";

export interface ManagedJunctionEntry {
  name: string;
  srcDir: string;
  destDir: string;
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function pathEntryExistsNoFollow(entryPath: string): boolean {
  try {
    fs.lstatSync(entryPath);
    return true;
  } catch {
    return false;
  }
}

function resolveDefaultGitBin(): string {
  return "git";
}

function findExecutableOnPath(exeName: string): string | null {
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = path.join(trimmed, exeName);
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function resolveDefaultPwshBin(): string {
  if (process.platform === "win32") {
    const programFilesPwsh = path.join(
      process.env.ProgramFiles || "C:\\Program Files",
      "PowerShell",
      "7",
      "pwsh.exe"
    );
    if (fs.existsSync(programFilesPwsh)) {
      return programFilesPwsh;
    }
    if (fs.existsSync(DEFAULT_PWSH_WIN_PATH)) {
      return DEFAULT_PWSH_WIN_PATH;
    }
    const onPath = findExecutableOnPath("pwsh.exe");
    if (onPath) {
      return onPath;
    }
    return "powershell.exe";
  }
  return "pwsh";
}

function parsePorcelainDirtyFiles(porcelainOutput: string): string[] {
  const files: string[] = [];
  for (const rawLine of porcelainOutput.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.length < 4) {
      continue;
    }
    const statusX = line[0];
    let filePart = line.slice(3);
    if ((statusX === "R" || statusX === "C") && filePart.includes(" -> ")) {
      filePart = filePart.split(" -> ").pop() ?? filePart;
    }
    const normalized = normalizeRepoRelativePath(filePart);
    if (normalized) {
      files.push(normalized);
    }
  }
  return Array.from(new Set(files));
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

export interface WorkspaceManagerOptions {
  store: SwarmStore;
  swarmHome?: string;
  gitBin?: string;
  pwshBin?: string;
  acceptanceTimeoutMs?: number;
}

export class WorkspaceManager implements IWorkspaceManager {
  private readonly store: SwarmStore;
  private readonly paths: SwarmHomePaths;
  private readonly gitBin: string;
  private readonly pwshBin: string;
  private readonly acceptanceTimeoutMs: number;

  public constructor(options: WorkspaceManagerOptions) {
    this.store = options.store;
    this.paths = getSwarmPaths(canonicalizePath(options.swarmHome ?? resolveSwarmHome()));
    this.gitBin = options.gitBin ?? resolveDefaultGitBin();
    this.pwshBin = options.pwshBin ?? resolveDefaultPwshBin();
    this.acceptanceTimeoutMs = options.acceptanceTimeoutMs ?? ACCEPTANCE_CMD_TIMEOUT_MS;
  }

  public async detectGitRepoRoot(cwd: string): Promise<string | null> {
    if (!cwd || !fs.existsSync(cwd)) {
      return null;
    }
    try {
      const { stdout } = await this.runGit(["-C", cwd, "rev-parse", "--show-toplevel"]);
      const trimmed = stdout.trim();
      if (!trimmed) {
        return null;
      }
      return canonicalizePath(trimmed);
    } catch {
      return null;
    }
  }

  private async inspectCheckout(root: string) {
    const { stdout } = await this.runGit([
      "-C", root, "rev-parse", "--show-toplevel", "--path-format=absolute",
      "--git-common-dir", "--absolute-git-dir", "HEAD", "--symbolic-full-name", "HEAD"
    ]);
    const [top, common, gitDir, head, ref] = stdout.trimEnd().split(/\r?\n/);
    if (!top || path.relative(root, top) || !common || !gitDir || !head || !ref) {
      throw new SwarmError("PERMISSION_DENIED", "Expected the exact Git worktree root with a commit: " + root);
    }
    return { common: canonicalizePath(common), gitDir: canonicalizePath(gitDir), head, ref };
  }

  private async createIntegrationTree(swarm: SwarmRecord, repo: string) {
    const source = await this.inspectCheckout(repo);
    if (path.relative(source.common, path.join(repo, ".git"))) {
      throw new SwarmError("PERMISSION_DENIED", "repo_path must be the primary Git checkout.");
    }
    const parent = path.join(swarm.cwd, ".worktrees");
    const leaf = "swarm-" + swarm.swarmId.slice(0, 12);
    const target = path.join(parent, leaf);
    const branch = "swarm-integration/" + swarm.swarmId;
    // Integration belongs to the user, never to the worker cleanup namespace.
    if (swarm.repoRoot && !(await this.isGitIgnored(swarm.cwd, ".worktrees/" + leaf))) {
      throw new SwarmError("PERMISSION_DENIED", "The chat checkout must ignore .worktrees/ or specify an existing worktree_path.");
    }
    const st = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (!st) fs.mkdirSync(parent);
    else if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new SwarmError("PERMISSION_DENIED", "Expected a local .worktrees directory, not a link.");
    }
    const pending = swarm.pendingBinding;
    const occupied = pathEntryExistsNoFollow(target);
    if (path.relative(parent, canonicalizePath(parent)) || (occupied && !pending)) {
      throw new SwarmError("PERMISSION_DENIED", "Integration path is occupied or redirected: " + target);
    }
    // Reserve the exact checkout before the non-transactional Git operation. A retry
    // must verify this intent, never adopt an arbitrary directory or reset its files.
    const head = pending?.base_commit ?? source.head;
    if (!pending) this.store.reserveBinding(swarm.swarmId, {
      repo_path: repo, workspace_path: target, git_branch: branch, base_commit: head
    });
    if (!occupied) await this.runGit(["-C", repo, "worktree", "add", "-b", branch, target, head]);
    return { target, branch, head };
  }

  private async inspectIntegrationTree(cwd: string, repo: string, target: string) {
    if (!isPathWithinRoots(target, [cwd]) || path.relative(target, canonicalizePath(target)) ||
        isPathWithinRoots(target, [this.paths.worktreesDir, this.paths.clonesDir])) {
      throw new SwarmError("PERMISSION_DENIED", "Expected a project worktree inside the original chat workspace.");
    }
    const tree = await this.inspectCheckout(target);
    if (path.relative(path.join(repo, ".git"), tree.common) || !path.relative(tree.common, tree.gitDir) ||
        !tree.ref.startsWith("refs/heads/") || tree.ref.startsWith("refs/heads/swarm/")) {
      throw new SwarmError("PERMISSION_DENIED", "Expected a linked project worktree on its own local branch: " + target);
    }
    // A copied .git file is not a registered worktree, even if rev-parse succeeds there.
    const { stdout } = await this.runGit(["-C", repo, "worktree", "list", "--porcelain", "-z"]);
    const owners = parseWorktrees(stdout).filter(entry => entry.ref === tree.ref);
    if (owners.length !== 1 || path.relative(target, owners[0].root) || owners[0].head !== tree.head) {
      throw new SwarmError("PERMISSION_DENIED", "Integration requires a registered worktree with an exclusive branch.",
        { target, branch: tree.ref, checkouts: owners.map(entry => entry.root) });
    }
    return { branch: tree.ref.slice("refs/heads/".length), head: tree.head };
  }

  public async resolveBinding(swarm: SwarmRecord, repoPath: string, worktreePath?: string): Promise<WorkspaceBinding> {
    const repo = canonicalizePath(path.resolve(swarm.cwd, repoPath));
    if (!isPathWithinRoots(repo, [swarm.cwd]) || !isExistingDirectory(repo)) {
      throw new SwarmError("PERMISSION_DENIED", "repo_path must be a project inside the original chat workspace.");
    }
    const requested = worktreePath === undefined ? undefined : canonicalizePath(path.resolve(swarm.cwd, worktreePath));
    if (swarm.pendingBinding && (requested || path.relative(swarm.pendingBinding.repo_path, repo))) {
      throw new SwarmError("PERMISSION_DENIED", "Retry the original automatic bind.", { ...swarm.pendingBinding });
    }
    const previous = swarm.binding;
    if (previous && (path.relative(previous.repo_path, repo) ||
        (requested && path.relative(previous.workspace_path, requested)))) {
      throw new SwarmError("PERMISSION_DENIED", "This team is already bound.", { ...previous });
    }
    const existing = previous?.workspace_path ?? requested;
    try {
      const expected = existing
        ? { target: existing, branch: previous?.git_branch, head: undefined }
        : await this.createIntegrationTree(swarm, repo);
      const tree = await this.inspectIntegrationTree(swarm.cwd, repo, expected.target);
      if ((expected.branch && tree.branch !== expected.branch) || (expected.head && tree.head !== expected.head)) {
        throw new SwarmError("PERMISSION_DENIED", "Integration checkout changed. Restore the expected branch before continuing.",
          { expected, actual: tree });
      }
      return previous ?? { repo_path: repo, workspace_path: expected.target, git_branch: tree.branch, base_commit: tree.head };
    } catch (error) {
      if (error instanceof SwarmError) throw error;
      throw new SwarmError("PERMISSION_DENIED", "Could not bind the Git workspace: " + (error as Error).message,
        { repo_path: repo, workspace_path: existing });
    }
  }

  public async prepareWorkspace(params: {
    swarmId: string;
    baseCwd: string;
    repoRoot: string | null;
    logicalName: string;
    generation: number;
    mode: WorkspaceMode;
    ownedPaths: string[];
  }): Promise<{ workspacePath: string; gitBranch: string | null }> {
    if (params.mode === "inherit") {
      if (params.ownedPaths.length > 0) {
        const existingLeases = this.store.listActiveOwnedPathLeases(params.swarmId);
        const conflicts = findOverlappingOwnedPaths(params.ownedPaths, existingLeases);
        if (conflicts.length > 0) {
          throw new SwarmError(
            "OWNED_PATHS_CONFLICT",
            `Requested owned_paths for "${params.logicalName}" overlap with active leases: ${conflicts
              .map(
                (c) => `${c.requestedPattern} <-> ${c.existingPattern} (${c.instanceId})`
              )
              .join(", ")}.`,
            {
              swarmId: params.swarmId,
              logicalName: params.logicalName,
              conflicts
            }
          );
        }
      }
      return {
        workspacePath: canonicalizePath(params.baseCwd),
        gitBranch: null
      };
    }

    const repoRoot = params.repoRoot ?? (await this.detectGitRepoRoot(params.baseCwd));
    if (!repoRoot) {
      throw new SwarmError(
        "PERMISSION_DENIED",
        `Workspace mode "${params.mode}" requires a Git repository at "${params.baseCwd}". ` +
          'For a child project, the coordinator can use action="bind" with repo_path before adding workers.',
        { baseCwd: params.baseCwd, mode: params.mode }
      );
    }

    const dirLeaf = `${params.logicalName}-${params.generation}`;
    const gitBranch = `swarm/${params.swarmId}/${dirLeaf}`;
    const parent = params.mode === "share" ? this.paths.worktreesDir : this.paths.clonesDir;
    const destination = path.join(parent, params.swarmId, dirLeaf);
    if (fs.lstatSync(destination, { throwIfNoEntry: false })) {
      throw new SwarmError(
        "PERMISSION_DENIED",
        `Workspace already exists: "${destination}". Inspect it before retrying; no files were removed.`,
        { path: destination }
      );
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true });

    if (params.mode === "share") {
      const wtPath = destination;

      const add = () => this.runGit(["-C", repoRoot, "worktree", "add", "-b", gitBranch, wtPath, "HEAD"]);
      try {
        await add();
      } catch (firstErr) {
        // Retry once after 600ms in case a concurrent worker held .git/config.lock
        // Never reset an existing branch or reuse a partially populated worktree.
        await sleepMs(600);
        if (pathEntryExistsNoFollow(wtPath)) throw firstErr;
        try {
          await add();
        } catch {
          throw firstErr;
        }
      }

      const canonicalWtPath = canonicalizePath(wtPath);
      await this.createManagedDependencyJunctions(repoRoot, canonicalWtPath);

      return {
        workspacePath: canonicalWtPath,
        gitBranch
      };
    }

    // mode === "branch"
    const clonePath = destination;

    await this.runGit(["clone", "--no-hardlinks", repoRoot, clonePath]);
    await this.propagateLocalGitIdentity(repoRoot, clonePath);
    await this.runGit(["-C", clonePath, "checkout", "-b", gitBranch]);

    return {
      workspacePath: canonicalizePath(clonePath),
      gitBranch
    };
  }

  public async listDirtyFiles(workspacePath: string): Promise<string[]> {
    if (!workspacePath || !fs.existsSync(workspacePath)) {
      return [];
    }

    const touched = new Set<string>();
    const diffRes = await this.runGit([
      "-C",
      workspacePath,
      "diff",
      "--name-only",
      "HEAD"
    ]).catch(() =>
      this.runGit(["-C", workspacePath, "diff", "--name-only"]).catch(() => ({
        stdout: ""
      }))
    );

    for (const line of diffRes.stdout.split(/\r?\n/)) {
      const norm = normalizeRepoRelativePath(line);
      if (norm) {
        touched.add(norm);
      }
    }

    const untrackedRes = await this.runGit([
      "-C",
      workspacePath,
      "ls-files",
      "--others",
      "--exclude-standard"
    ]).catch(() => ({ stdout: "" }));

    for (const line of untrackedRes.stdout.split(/\r?\n/)) {
      const norm = normalizeRepoRelativePath(line);
      if (norm) {
        touched.add(norm);
      }
    }

    return Array.from(touched).sort();
  }

  public async auditOwnedPathsDiff(params: {
    workspacePath: string;
    ownedPaths: string[];
  }): Promise<{ outOfBoundsFiles: string[] }> {
    if (params.ownedPaths.length === 0 || !fs.existsSync(params.workspacePath)) {
      return { outOfBoundsFiles: [] };
    }

    const touched = await this.listDirtyFiles(params.workspacePath);
    const outOfBoundsFiles = touched
      .filter((file) => !isFileMatchedByOwnedPaths(file, params.ownedPaths))
      .sort();

    return { outOfBoundsFiles };
  }

  /** A worker may be able to read its own private build output while the host cannot remove it. */
  public async preflightHandoff(member: MemberRecord): Promise<void> {
    if (process.platform !== "win32" || member.workspaceMode === "inherit") return;
    const context = { stage: "workspace_handoff", instance_id: member.instanceId, workspace_path: member.workspacePath };
    const prefix = `done 未发布：宿主无法完成 ${member.instanceId} 的工作区交接检查。`;
    try {
      const root = ownedDir(this.paths.homeDir, member.swarmId, member);
      if (root) await assertRemovable(root);
    } catch (error) {
      if (!(error instanceof RemovalBlocked)) {
        throw new SwarmError("PERMISSION_DENIED", prefix + (error instanceof Error ? error.message : String(error)), context);
      }
      const issues = error.issues.map(issue => {
        if (member.phase === "KILLED") {
          return { ...issue, suggestion: "该代成员已终止，请协调者核对保留目录和权限，不能把问题交给同名新成员。" };
        }
        switch (issue.code) {
          case 5:
            return { ...issue, suggestion: "请原成员核对生成方式。非敏感产物应在目标目录独占新建临时文件，写完关闭后同目录原子替换，不从私有目录直接移出。" };
          case 32: case 33:
            return { ...issue, suggestion: "请原成员释放自己占用的句柄或等待构建结束后重试。" };
          case 2: case 3:
            return { ...issue, suggestion: "请等待写入结束后重试。" };
          default:
            return issue;
        }
      });
      const paths = issues.map(i => `${i.reason} (${i.code}) ${i.path}`).join("；");
      const hints = [...new Set(issues.map(i => i.suggestion))].join("");
      throw new SwarmError(
        "PERMISSION_DENIED",
        prefix + paths + "。" + hints +
          "只处理获准处置的产物，不改 ACL、不提权。解决后重发 done；无法安全处理时报告 blocker。",
        { ...context, issues }
      );
    }
  }

  public async inspectAndArchiveBeforeKill(params: {
    swarmId: string;
    repoRoot: string | null;
    instanceId: string;
    logicalName: string;
    generation: number;
    mode: WorkspaceMode;
    workspacePath: string;
    gitBranch: string | null;
    force: boolean;
  }): Promise<{
    dirtyFiles: string[];
    unmergedCount: number;
    archiveRef: string | null;
    workspaceRemoved: boolean;
  }> {
    if (
      params.mode === "inherit" ||
      !params.workspacePath ||
      !fs.existsSync(params.workspacePath)
    ) {
      if (params.mode === "share" && params.repoRoot && fs.existsSync(params.repoRoot)) {
        await this.runGit(["-C", params.repoRoot, "worktree", "prune"]).catch(
          () => undefined
        );
      }
      return {
        dirtyFiles: [],
        unmergedCount: 0,
        archiveRef: null,
        workspaceRemoved: false
      };
    }

    const repoRoot =
      params.repoRoot ?? (await this.detectGitRepoRoot(params.workspacePath));
    if (!repoRoot) {
      return {
        dirtyFiles: [],
        unmergedCount: 0,
        archiveRef: null,
        workspaceRemoved: false
      };
    }

    const unlinkedJunctions =
      params.mode === "share"
        ? await this.unlinkManagedJunctions(params.workspacePath)
        : [];
    let worktreeRemoved = false;

    try {
      const statusOut = (
        await this.runGit([
          "-C",
          params.workspacePath,
          "status",
          "--porcelain",
          "-uall"
        ])
      ).stdout;
      const dirtyFiles = parsePorcelainDirtyFiles(statusOut);

      const unmergedCount = await this.countUnmergedCommits(
        repoRoot,
        params.workspacePath,
        params.mode
      );

      let archiveRef: string | null = null;

      if (dirtyFiles.length > 0 || unmergedCount > 0) {
        archiveRef = `refs/swarm-archive/${params.swarmId}/${params.logicalName}-${params.generation}`;
        const tempIndex = path.join(
          os.tmpdir(),
          `codex-swarm-idx-${crypto.randomUUID()}`
        );
        const indexEnv: NodeJS.ProcessEnv = {
          ...process.env,
          GIT_INDEX_FILE: tempIndex
        };

        try {
          await this.runGit(["-C", params.workspacePath, "read-tree", "HEAD"], {
            env: indexEnv
          });
          await this.runGit(["-C", params.workspacePath, "add", "-A"], {
            env: indexEnv
          });
          const treeSha = (
            await this.runGit(["-C", params.workspacePath, "write-tree"], {
              env: indexEnv
            })
          ).stdout.trim();

          const commitSha = (
            await this.runGit(
              [
                "-C",
                params.workspacePath,
                "commit-tree",
                treeSha,
                "-p",
                "HEAD",
                "-m",
                `swarm-archive: ${params.instanceId}`
              ],
              {
                env: indexEnv,
                withIdentityFallback: true,
                identityCwd: params.workspacePath
              }
            )
          ).stdout.trim();

          if (params.mode === "branch") {
            await this.runGit(["-C", repoRoot, "fetch", params.workspacePath, commitSha]);
          }

          await this.runGit(["-C", repoRoot, "update-ref", archiveRef, commitSha]);
        } finally {
          fs.rmSync(tempIndex, { force: true });
        }

        if (!params.force) {
          throw new SwarmError(
            "DIRTY_WORKTREE_GUARD",
            `Workspace for "${params.instanceId}" has uncommitted or unmerged changes (archived at "${archiveRef}"). Re-run kill with force: true to remove the workspace.`,
            {
              instanceId: params.instanceId,
              dirtyFiles,
              unmergedCount,
              archiveRef
            }
          );
        }
      }

      await assertRemovable(params.workspacePath);
      if (params.mode === "share") {
        // A Git refusal (including a locked worktree) is not permission to
        // bypass its registration and recursively erase the directory.
        await this.runGit(["-C", repoRoot, "worktree", "remove", "--force", params.workspacePath]);
        if (params.gitBranch) {
          await this.runGit(["-C", repoRoot, "branch", "-D", "--", params.gitBranch]);
        }
      } else {
        await this.removeDirWithRetry(params.workspacePath);
      }

      worktreeRemoved = true;
      return {
        dirtyFiles,
        unmergedCount,
        archiveRef,
        workspaceRemoved: true
      };
    } finally {
      if (
        !worktreeRemoved &&
        unlinkedJunctions.length > 0 &&
        fs.existsSync(params.workspacePath)
      ) {
        await this.restoreManagedJunctions(params.workspacePath, unlinkedJunctions);
      }
    }
  }

  public async mergeWorkspace(params: {
    swarmId: string;
    repoRoot: string;
    targetCwd: string;
    sourceWorkspacePath: string;
    sourceBranch: string;
    instanceId: string;
    logicalName: string;
    strategy: MergeStrategy;
    acceptanceCmd?: string;
  }): Promise<{
    mergedCommitSha: string;
    changedFiles: string[];
    acceptanceExitCode: number | null;
  }> {
    const batchRes = await this.mergeWorkspacesBatch({
      swarmId: params.swarmId,
      repoRoot: params.repoRoot,
      targetCwd: params.targetCwd,
      targets: [
        {
          sourceWorkspacePath: params.sourceWorkspacePath,
          sourceBranch: params.sourceBranch,
          instanceId: params.instanceId,
          logicalName: params.logicalName
        }
      ],
      strategy: params.strategy,
      acceptanceCmd: params.acceptanceCmd
    });
    return {
      mergedCommitSha: batchRes.mergedCommitSha,
      changedFiles: batchRes.changedFiles,
      acceptanceExitCode: batchRes.acceptanceExitCode
    };
  }

  public async mergeWorkspacesBatch(params: {
    swarmId: string;
    repoRoot: string;
    targetCwd: string;
    targets: Array<{
      sourceWorkspacePath: string;
      sourceBranch: string;
      instanceId: string;
      logicalName: string;
    }>;
    strategy: MergeStrategy;
    acceptanceCmd?: string;
  }): Promise<{
    mergedCommitSha: string;
    changedFiles: string[];
    acceptanceExitCode: number | null;
    merged: Array<{
      name: string;
      instanceId: string;
      sourceBranch: string;
      mergedCommitSha: string;
    }>;
  }> {
    if (params.targets.length === 0) {
      throw new SwarmError(
        "INVALID_NAME",
        "At least one target branch is required for merge."
      );
    }

    const targetPorcelain = (
      await this.runGit(["-C", params.targetCwd, "status", "--porcelain", "-uall"])
    ).stdout;
    const targetDirty = parsePorcelainDirtyFiles(targetPorcelain);
    if (targetDirty.length > 0) {
      throw new SwarmError(
        "DIRTY_WORKTREE_GUARD",
        `Target workspace "${params.targetCwd}" has uncommitted changes; commit or clean before merging.`,
        {
          targetCwd: params.targetCwd,
          dirtyFiles: targetDirty
        }
      );
    }

    // Verify every target branch/workspace exists before mutating targetCwd
    const resolvedTargets: Array<{
      sourceWorkspacePath: string;
      sourceBranch: string;
      instanceId: string;
      logicalName: string;
      sourceHeadSha: string;
      localBranchSha: string;
    }> = [];

    for (const target of params.targets) {
      const localBranchSha = await this.runGit([
        "-C",
        params.targetCwd,
        "rev-parse",
        "--verify",
        `refs/heads/${target.sourceBranch}`
      ])
        .then((r) => r.stdout.trim())
        .catch(() => "");

      let sourceHeadSha = "";
      if (target.sourceWorkspacePath && fs.existsSync(target.sourceWorkspacePath)) {
        sourceHeadSha = await this.runGit([
          "-C",
          target.sourceWorkspacePath,
          "rev-parse",
          "HEAD"
        ])
          .then((r) => r.stdout.trim())
          .catch(() => "");
      }
      if (!sourceHeadSha) {
        sourceHeadSha = localBranchSha;
      }

      if (!sourceHeadSha) {
        throw new SwarmError(
          "MEMBER_NOT_FOUND",
          `Source branch "${target.sourceBranch}" for "${target.instanceId}" does not exist.`,
          {
            instanceId: target.instanceId,
            sourceBranch: target.sourceBranch
          }
        );
      }

      resolvedTargets.push({
        ...target,
        sourceHeadSha,
        localBranchSha
      });
    }

    const preBatchHead = (
      await this.runGit(["-C", params.targetCwd, "rev-parse", "HEAD"])
    ).stdout.trim();

    const tempFetchedRefs: string[] = [];
    const mergedEntries: Array<{
      name: string;
      instanceId: string;
      sourceBranch: string;
      mergedCommitSha: string;
    }> = [];

    const rollbackTarget = async (): Promise<void> => {
      await this.runGit(["-C", params.targetCwd, "merge", "--abort"]).catch(
        () => undefined
      );
      await this.runGit(["-C", params.targetCwd, "cherry-pick", "--abort"]).catch(
        () => undefined
      );
      await this.runGit([
        "-C",
        params.targetCwd,
        "reset",
        "--hard",
        preBatchHead
      ]).catch(() => undefined);
      await this.runGit(["-C", params.targetCwd, "clean", "-fd"]).catch(
        () => undefined
      );
    };

    try {
      for (const target of resolvedTargets) {
        const stepBeforeHead = (
          await this.runGit(["-C", params.targetCwd, "rev-parse", "HEAD"])
        ).stdout.trim();

        let mergeRef = target.sourceBranch;
        if (target.localBranchSha !== target.sourceHeadSha) {
          const tempRef = `refs/remotes/swarm-tmp/${target.logicalName}-${crypto.randomUUID()}`;
          await this.runGit([
            "-C",
            params.targetCwd,
            "fetch",
            target.sourceWorkspacePath,
            `${target.sourceHeadSha}:${tempRef}`
          ]);
          tempFetchedRefs.push(tempRef);
          mergeRef = tempRef;
        }

        const aheadCount = Number(
          (
            await this.runGit([
              "-C",
              params.targetCwd,
              "rev-list",
              "--count",
              `${stepBeforeHead}..${mergeRef}`
            ])
          ).stdout.trim()
        );

        if (aheadCount === 0) {
          mergedEntries.push({
            name: target.logicalName,
            instanceId: target.instanceId,
            sourceBranch: target.sourceBranch,
            mergedCommitSha: stepBeforeHead
          });
          continue;
        }

        try {
          switch (params.strategy) {
            case "fast-forward": {
              await this.runGit(["-C", params.targetCwd, "merge", "--ff-only", mergeRef], {
                withIdentityFallback: true,
                identityCwd: params.targetCwd
              });
              break;
            }
            case "merge-no-ff": {
              await this.runGit(
                [
                  "-C",
                  params.targetCwd,
                  "merge",
                  "--no-ff",
                  "-m",
                  `swarm(${target.logicalName}): merge ${target.sourceBranch}`,
                  mergeRef
                ],
                {
                  withIdentityFallback: true,
                  identityCwd: params.targetCwd
                }
              );
              break;
            }
            case "squash": {
              await this.runGit(["-C", params.targetCwd, "merge", "--squash", mergeRef], {
                withIdentityFallback: true,
                identityCwd: params.targetCwd
              });
              const staged = (
                await this.runGit([
                  "-C",
                  params.targetCwd,
                  "diff",
                  "--cached",
                  "--name-only"
                ])
              ).stdout.trim();
              if (staged.length > 0) {
                await this.runGit(
                  [
                    "-C",
                    params.targetCwd,
                    "commit",
                    "-m",
                    `swarm(${target.logicalName}): squash ${target.sourceBranch}`
                  ],
                  {
                    withIdentityFallback: true,
                    identityCwd: params.targetCwd
                  }
                );
              }
              break;
            }
            case "cherry-pick": {
              const mergeBase = (
                await this.runGit([
                  "-C",
                  params.targetCwd,
                  "merge-base",
                  stepBeforeHead,
                  mergeRef
                ])
              ).stdout.trim();
              await this.runGit(
                ["-C", params.targetCwd, "cherry-pick", `${mergeBase}..${mergeRef}`],
                {
                  withIdentityFallback: true,
                  identityCwd: params.targetCwd
                }
              );
              break;
            }
          }
        } catch (mergeErr) {
          const conflictOut = await this.runGit([
            "-C",
            params.targetCwd,
            "diff",
            "--name-only",
            "--diff-filter=U"
          ]).catch(() => ({ stdout: "" }));

          const conflictFiles = conflictOut.stdout
            .split(/\r?\n/)
            .map((f) => normalizeRepoRelativePath(f))
            .filter(Boolean);

          await rollbackTarget();

          throw new SwarmError(
            "MERGE_CONFLICT",
            `Merge failed for "${target.instanceId}" using strategy "${params.strategy}". Target workspace restored cleanly to ${preBatchHead}.`,
            {
              instanceId: target.instanceId,
              strategy: params.strategy,
              preBatchHead,
              conflictFiles,
              gitError: mergeErr instanceof Error ? mergeErr.message : String(mergeErr)
            }
          );
        }

        const stepMergedSha = (
          await this.runGit(["-C", params.targetCwd, "rev-parse", "HEAD"])
        ).stdout.trim();
        mergedEntries.push({
          name: target.logicalName,
          instanceId: target.instanceId,
          sourceBranch: target.sourceBranch,
          mergedCommitSha: stepMergedSha
        });
      }

      let acceptanceExitCode: number | null = null;
      if (params.acceptanceCmd !== undefined && params.acceptanceCmd.trim().length > 0) {
        const gateResult = await this.runAcceptanceCommand(
          params.acceptanceCmd,
          params.targetCwd
        );
        if (gateResult.timedOut || gateResult.exitCode !== 0) {
          await rollbackTarget();
          const targetLabel =
            resolvedTargets.length === 1
              ? resolvedTargets[0].instanceId
              : resolvedTargets.map((t) => t.instanceId).join(", ");
          throw new SwarmError(
            "ACCEPTANCE_CMD_FAILED",
            `Acceptance command failed with exit code ${String(gateResult.exitCode)} on integrated workspace for "${targetLabel}". Rolled back to ${preBatchHead}.`,
            {
              instanceIds: resolvedTargets.map((t) => t.instanceId),
              preBatchHead,
              exitCode: gateResult.exitCode,
              timedOut: gateResult.timedOut,
              output: gateResult.outputTail
            }
          );
        }
        acceptanceExitCode = 0;
      }

      const finalHeadSha = (
        await this.runGit(["-C", params.targetCwd, "rev-parse", "HEAD"])
      ).stdout.trim();

      const changedFiles =
        finalHeadSha === preBatchHead
          ? []
          : (
              await this.runGit([
                "-C",
                params.targetCwd,
                "diff",
                "--name-only",
                `${preBatchHead}..${finalHeadSha}`
              ])
            ).stdout
              .split(/\r?\n/)
              .map((line) => normalizeRepoRelativePath(line))
              .filter(Boolean);

      return {
        mergedCommitSha: finalHeadSha,
        changedFiles,
        acceptanceExitCode,
        merged: mergedEntries
      };
    } finally {
      for (const tempRef of tempFetchedRefs) {
        await this.runGit([
          "-C",
          params.targetCwd,
          "update-ref",
          "-d",
          tempRef
        ]).catch(() => undefined);
      }
    }
  }

  public async unlinkManagedJunctions(wtPath: string): Promise<ManagedJunctionEntry[]> {
    if (!wtPath || !fs.existsSync(wtPath)) {
      return [];
    }

    const candidates = new Map<string, ManagedJunctionEntry>();
    const gitDir = await this.resolveWorktreeGitDir(wtPath);
    const metaPath = gitDir ? path.join(gitDir, JUNCTIONS_METADATA_FILENAME) : null;

    if (metaPath && fs.existsSync(metaPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
          junctions?: Array<{ name?: string; srcDir?: string; destDir?: string }>;
        };
        for (const item of parsed.junctions ?? []) {
          if (typeof item.destDir === "string" && item.destDir.length > 0) {
            const key =
              process.platform === "win32"
                ? path.resolve(item.destDir).toLowerCase()
                : path.resolve(item.destDir);
            candidates.set(key, {
              name: item.name ?? path.basename(item.destDir),
              srcDir: item.srcDir ?? "",
              destDir: path.resolve(item.destDir)
            });
          }
        }
      } catch {
        // Ignore malformed metadata and fall back to candidate directory inspection
      }
    }

    for (const dirName of CANDIDATE_DEPENDENCY_DIRS) {
      const destDir = path.resolve(wtPath, dirName);
      const key = process.platform === "win32" ? destDir.toLowerCase() : destDir;
      if (!candidates.has(key)) {
        candidates.set(key, {
          name: dirName,
          srcDir: "",
          destDir
        });
      }
    }

    const unlinked: ManagedJunctionEntry[] = [];
    for (const entry of candidates.values()) {
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(entry.destDir);
      } catch {
        continue;
      }
      if (!lst.isSymbolicLink()) {
        continue;
      }

      let resolvedSrc = entry.srcDir;
      if (!resolvedSrc) {
        try {
          resolvedSrc = fs.readlinkSync(entry.destDir);
        } catch {
          resolvedSrc = "";
        }
      }

      try {
        fs.unlinkSync(entry.destDir);
      } catch {
        fs.rmSync(entry.destDir, { recursive: false, force: true });
      }
      unlinked.push({
        name: entry.name,
        srcDir: resolvedSrc,
        destDir: entry.destDir
      });
    }

    if (metaPath && fs.existsSync(metaPath)) {
      fs.rmSync(metaPath, { force: true });
    }

    return unlinked;
  }

  public async preflightSwarmCleanup(swarmId: string, repoRoot: string | null, registry?: string): Promise<void> {
    if (!/^[a-zA-Z0-9_-]+$/.test(swarmId)) throw new SwarmError("INVALID_NAME", "团队 ID 无效");
    for (const parent of [this.paths.worktreesDir, this.paths.clonesDir]) {
      const dir = path.join(parent, swarmId);
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(canonicalizePath(dir), dir))
        throw new SwarmError("PERMISSION_DENIED", "团队目录已被替换：" + dir);
      await assertRemovable(dir);
      if (parent !== this.paths.worktreesDir) continue;
      const root = registry ?? repoRoot;
      if (registry && (!fs.existsSync(path.join(registry, ".git")) || path.relative(registry, canonicalizePath(registry)))) {
        throw new SwarmError("PERMISSION_DENIED", "无法核验原仓库的 Git 工作树登记：" + registry);
      }
      if (!root || !fs.existsSync(root)) continue;
      const { stdout } = await this.runGit(["-C", root, "worktree", "list", "--porcelain", "-z"]);
      const entries = parseWorktrees(stdout).filter(wt => !path.relative(path.dirname(wt.root), dir));
      for (const wt of entries) {
        if (wt.locked) throw new SwarmError("PERMISSION_DENIED", "Git 工作树已锁定：" + wt.root + "。请先核对锁定原因。");
      }
      if (registry) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory() && !entries.some(wt => !path.relative(wt.root, path.join(dir, entry.name))))
            throw new SwarmError("PERMISSION_DENIED", "未找到成员工作树登记：" + entry.name);
        }
      }
    }
  }

  public async cleanupSwarmWorkspaces(
    swarmId: string,
    integrationRoot: string | null,
    registry?: string
  ): Promise<void> {
    await this.preflightSwarmCleanup(swarmId, integrationRoot, registry);
    const repoRoot = registry ?? integrationRoot;
    const swarmWtRoot = path.join(this.paths.worktreesDir, swarmId);
    if (fs.existsSync(swarmWtRoot)) {
      for (const entry of fs.readdirSync(swarmWtRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const wtPath = path.join(swarmWtRoot, entry.name);
        await this.unlinkManagedJunctions(wtPath);
        if (repoRoot && (registry || (fs.existsSync(repoRoot) && fs.existsSync(path.join(wtPath, ".git")))))
          await this.runGit(["-C", repoRoot, "worktree", "remove", "--force", wtPath]);
      }
      await this.removeDirWithRetry(swarmWtRoot);
    }

    const swarmCloneRoot = path.join(this.paths.clonesDir, swarmId);
    if (fs.existsSync(swarmCloneRoot)) {
      await this.removeDirWithRetry(swarmCloneRoot);
    }

    if (repoRoot && fs.existsSync(repoRoot)) {
      await this.runGit(["-C", repoRoot, "worktree", "prune"]).catch(() => undefined);
      const branchesOut = await this.runGit([
        "-C",
        repoRoot,
        "for-each-ref",
        "--format=%(refname:short)",
        `refs/heads/swarm/${swarmId}/`
      ]).catch(() => ({ stdout: "" }));

      for (const rawBranch of branchesOut.stdout.split(/\r?\n/)) {
        const branch = rawBranch.trim();
        if (branch) {
          await this.runGit(["-C", repoRoot, "branch", "-D", branch]).catch(
            () => undefined
          );
        }
      }
    }
  }

  private async resolveWorktreeGitDir(wtPath: string): Promise<string | null> {
    if (!wtPath || !fs.existsSync(wtPath)) {
      return null;
    }
    try {
      const { stdout } = await this.runGit(["-C", wtPath, "rev-parse", "--git-dir"]);
      const raw = stdout.trim();
      if (!raw) {
        return null;
      }
      return path.isAbsolute(raw) ? raw : path.resolve(wtPath, raw);
    } catch {
      return null;
    }
  }

  private async isGitIgnored(repoRoot: string, relPath: string): Promise<boolean> {
    return new Promise((resolve) => {
      execFile(
        this.gitBin,
        ["-c", "core.quotepath=false", "-C", repoRoot, "check-ignore", "-q", relPath],
        {
          env: process.env,
          encoding: "utf8",
          shell: false,
          windowsHide: true
        },
        (err) => {
          resolve(!err);
        }
      );
    });
  }

  private async ensureLocalGitExcludeEntries(
    wtPath: string,
    names: readonly string[]
  ): Promise<void> {
    if (names.length === 0) {
      return;
    }
    try {
      const { stdout } = await this.runGit([
        "-C",
        wtPath,
        "rev-parse",
        "--git-path",
        "info/exclude"
      ]);
      const rawExcludePath = stdout.trim();
      if (!rawExcludePath) {
        return;
      }
      const excludePath = path.isAbsolute(rawExcludePath)
        ? rawExcludePath
        : path.resolve(wtPath, rawExcludePath);
      fs.mkdirSync(path.dirname(excludePath), { recursive: true });
      const existingRaw = fs.existsSync(excludePath)
        ? fs.readFileSync(excludePath, "utf8")
        : "";
      const existingLines = new Set(
        existingRaw
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
      );
      const missingEntries = names
        .map((name) => `/${name}`)
        .filter((entry) => !existingLines.has(entry) && !existingLines.has(entry.slice(1)));
      if (missingEntries.length === 0) {
        return;
      }
      const header = "# codex-swarm managed dependency symlinks";
      const prefix =
        existingRaw.length > 0 && !existingRaw.endsWith("\n") ? "\n" : "";
      const block = existingLines.has(header)
        ? `${missingEntries.join("\n")}\n`
        : `${header}\n${missingEntries.join("\n")}\n`;
      fs.appendFileSync(excludePath, `${prefix}${block}`, "utf8");
    } catch {
      // Best-effort local exclude update; do not break worktree creation
    }
  }

  private async createManagedDependencyJunctions(
    repoRoot: string,
    wtPath: string
  ): Promise<ManagedJunctionEntry[]> {
    const created: ManagedJunctionEntry[] = [];
    const posixUnignoredNames: string[] = [];
    const linkType = process.platform === "win32" ? "junction" : "dir";

    for (const dirName of CANDIDATE_DEPENDENCY_DIRS) {
      const srcDir = path.join(repoRoot, dirName);
      const destDir = path.join(wtPath, dirName);
      if (!isExistingDirectory(srcDir) || pathEntryExistsNoFollow(destDir)) {
        continue;
      }
      const ignored = await this.isGitIgnored(repoRoot, dirName);
      if (!ignored) {
        continue;
      }
      try {
        fs.symlinkSync(srcDir, destDir, linkType);
        created.push({
          name: dirName,
          srcDir,
          destDir
        });
        if (process.platform !== "win32" && !(await this.isGitIgnored(wtPath, dirName))) {
          posixUnignoredNames.push(dirName);
        }
      } catch {
        // Skip candidate if OS denies symlink creation
      }
    }

    if (posixUnignoredNames.length > 0) {
      await this.ensureLocalGitExcludeEntries(wtPath, posixUnignoredNames);
    }

    if (created.length > 0) {
      const gitDir = await this.resolveWorktreeGitDir(wtPath);
      if (gitDir) {
        try {
          fs.writeFileSync(
            path.join(gitDir, JUNCTIONS_METADATA_FILENAME),
            `${JSON.stringify({ version: 1, junctions: created }, null, 2)}\n`,
            "utf8"
          );
        } catch {
          // Metadata write failure is non-fatal; candidate scan remains fallback
        }
      }
    }

    return created;
  }

  private async restoreManagedJunctions(
    wtPath: string,
    entries: readonly ManagedJunctionEntry[]
  ): Promise<void> {
    if (!wtPath || !fs.existsSync(wtPath) || entries.length === 0) {
      return;
    }
    const linkType = process.platform === "win32" ? "junction" : "dir";
    const restored: ManagedJunctionEntry[] = [];

    for (const entry of entries) {
      if (
        !entry.srcDir ||
        !isExistingDirectory(entry.srcDir) ||
        pathEntryExistsNoFollow(entry.destDir)
      ) {
        continue;
      }
      try {
        fs.symlinkSync(entry.srcDir, entry.destDir, linkType);
        restored.push(entry);
      } catch {
        // Ignore individual restore failure
      }
    }

    if (restored.length > 0) {
      const gitDir = await this.resolveWorktreeGitDir(wtPath);
      if (gitDir) {
        try {
          fs.writeFileSync(
            path.join(gitDir, JUNCTIONS_METADATA_FILENAME),
            `${JSON.stringify({ version: 1, junctions: restored }, null, 2)}\n`,
            "utf8"
          );
        } catch {
          // Non-fatal metadata error
        }
      }
    }
  }

  private async removeDirWithRetry(targetPath: string): Promise<void> {
    const retryableCodes = new Set(["EBUSY", "ENOTEMPTY"]);
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        fs.rmSync(targetPath, { recursive: true, force: true });
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          return;
        }
        if (!code || !retryableCodes.has(code) || attempt === 9) {
          throw err;
        }
        await sleepMs(80);
      }
    }
  }

  private async countUnmergedCommits(
    repoRoot: string,
    workspacePath: string,
    mode: WorkspaceMode
  ): Promise<number> {
    const wtHead = (
      await this.runGit(["-C", workspacePath, "rev-parse", "HEAD"])
    ).stdout.trim();
    const repoHead = (
      await this.runGit(["-C", repoRoot, "rev-parse", "HEAD"])
    ).stdout.trim();

    if (wtHead === repoHead) {
      return 0;
    }

    if (mode === "share") {
      const out = (
        await this.runGit([
          "-C",
          repoRoot,
          "rev-list",
          "--count",
          `HEAD..${wtHead}`
        ])
      ).stdout.trim();
      return Number(out) || 0;
    }

    // mode === "branch"
    try {
      const out = (
        await this.runGit([
          "-C",
          workspacePath,
          "rev-list",
          "--count",
          "origin/HEAD..HEAD"
        ])
      ).stdout.trim();
      return Number(out) || 0;
    } catch {
      try {
        const out = (
          await this.runGit([
            "-C",
            workspacePath,
            "rev-list",
            "--count",
            `${repoHead}..HEAD`
          ])
        ).stdout.trim();
        return Number(out) || 0;
      } catch {
        return 1;
      }
    }
  }

  private async propagateLocalGitIdentity(
    sourceRepo: string,
    targetRepo: string
  ): Promise<void> {
    const name = await this.runGit(["-C", sourceRepo, "config", "--get", "user.name"])
      .then((r) => r.stdout.trim())
      .catch(() => "");
    const email = await this.runGit(["-C", sourceRepo, "config", "--get", "user.email"])
      .then((r) => r.stdout.trim())
      .catch(() => "");

    if (name) {
      await this.runGit(["-C", targetRepo, "config", "user.name", name]).catch(
        () => undefined
      );
    }
    if (email) {
      await this.runGit(["-C", targetRepo, "config", "user.email", email]).catch(
        () => undefined
      );
    }
  }

  private async runAcceptanceCommand(
    acceptanceCmd: string,
    cwd: string
  ): Promise<{ exitCode: number | null; timedOut: boolean; outputTail: string }> {
    const isWin = process.platform === "win32";
    const bin = isWin ? this.pwshBin : "sh";
    const args = isWin
      ? [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `${PWSH_UTF8_PREAMBLE}${acceptanceCmd}`
        ]
      : ["-lc", acceptanceCmd];

    return new Promise((resolve) => {
      let outputTail = "";
      let timedOut = false;
      let settled = false;

      let forceSettleTimer: NodeJS.Timeout | undefined;
      const finish = (exitCode: number | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (forceSettleTimer) clearTimeout(forceSettleTimer);
        resolve({ exitCode, timedOut, outputTail });
      };

      const child = spawn(bin, args, {
        cwd,
        env: { ...process.env },
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });

      const timer = setTimeout(() => {
        timedOut = true;
        if (isWin && child.pid) {
          try {
            spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
              shell: false,
              windowsHide: true,
              stdio: "ignore"
            }).unref();
          } catch {
            // Fall back to direct child.kill below
          }
        }
        try {
          child.kill("SIGKILL");
        } catch {
          try {
            child.kill();
          } catch {
            // Ignore kill failure
          }
        }
        // Guarantee settlement even if a grandchild holds stdio handles open
        forceSettleTimer = setTimeout(() => finish(null), 500);
        forceSettleTimer.unref?.();
      }, this.acceptanceTimeoutMs);
      timer.unref?.();

      const appendChunk = (chunk: Buffer | string): void => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        outputTail = (outputTail + text).slice(-MAX_CMD_OUTPUT_TAIL_CHARS);
      };

      child.stdout.on("data", appendChunk);
      child.stderr.on("data", appendChunk);

      child.once("error", (err) => {
        appendChunk(`\n${err.message}`);
        finish(1);
      });

      child.once("close", (code) => {
        finish(code);
      });
    });
  }

  private async runGit(
    args: string[],
    options?: {
      env?: NodeJS.ProcessEnv;
      withIdentityFallback?: boolean;
      identityCwd?: string;
    }
  ): Promise<{ stdout: string; stderr: string }> {
    const prefixArgs = ["-c", "core.quotepath=false"];
    if (options?.withIdentityFallback && options.identityCwd) {
      const hasEmail = await this.hasConfiguredGitEmail(options.identityCwd, options.env);
      if (!hasEmail) {
        prefixArgs.push(
          "-c",
          "user.name=codex-swarm",
          "-c",
          "user.email=codex-swarm@localhost"
        );
      }
    }

    const fullArgs = [...prefixArgs, ...args];
    const env = options?.env ?? process.env;

    return new Promise((resolve, reject) => {
      execFile(
        this.gitBin,
        fullArgs,
        {
          env,
          encoding: "utf8",
          shell: false,
          windowsHide: true,
          maxBuffer: 16 * 1024 * 1024
        },
        (error, stdout, stderr) => {
          if (error) {
            const detail = (stderr || stdout || error.message).trim();
            reject(new Error(`git ${args.join(" ")} failed: ${detail}`));
            return;
          }
          resolve({ stdout, stderr });
        }
      );
    });
  }

  private async hasConfiguredGitEmail(
    cwd: string,
    env?: NodeJS.ProcessEnv
  ): Promise<boolean> {
    if (env?.GIT_COMMITTER_EMAIL && env?.GIT_AUTHOR_EMAIL) {
      return true;
    }
    return new Promise((resolve) => {
      execFile(
        this.gitBin,
        ["-C", cwd, "config", "--get", "user.email"],
        {
          env: env ?? process.env,
          encoding: "utf8",
          shell: false,
          windowsHide: true
        },
        (err, stdout) => {
          resolve(!err && stdout.trim().length > 0);
        }
      );
    });
  }
}
