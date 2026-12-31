import path from "node:path";
import { canonicalizePath, isFileMatchedByOwnedPaths, normalizeRepoRelativePath } from "../shared/paths.js";
import type { IWorkspaceManager, MemberRecord, SwarmRecord } from "../shared/contracts.js";
import type { SwarmStore } from "../store/swarm-store.js";

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function extractPathsFromUnifiedDiff(diff: string): string[] {
  if (!diff) {
    return [];
  }
  const paths = new Set<string>();
  for (const rawLine of diff.split(/\r?\n/)) {
    const gitMatch = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/.exec(rawLine);
    if (gitMatch) {
      const aPath = unquoteGitPath(gitMatch[1] ?? "");
      const bPath = unquoteGitPath(gitMatch[2] ?? "");
      if (bPath && bPath !== "/dev/null") {
        const normB = normalizeRepoRelativePath(bPath);
        if (normB) paths.add(normB);
      }
      if (aPath && aPath !== "/dev/null" && aPath !== bPath) {
        const normA = normalizeRepoRelativePath(aPath);
        if (normA) paths.add(normA);
      }
      continue;
    }
    const plusMatch = /^\+\+\+ (?:"?b\/(.+?)"?)$/.exec(rawLine);
    if (plusMatch) {
      const bPath = unquoteGitPath(plusMatch[1] ?? "");
      if (bPath && bPath !== "/dev/null") {
        const normB = normalizeRepoRelativePath(bPath);
        if (normB) paths.add(normB);
      }
    }
  }
  return Array.from(paths);
}

function toRepoRelativePosixPath(filePath: string, workspaceRoot: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) {
    return "";
  }
  if (path.isAbsolute(trimmed)) {
    const rel = path.relative(canonicalizePath(workspaceRoot), canonicalizePath(trimmed));
    return normalizeRepoRelativePath(rel);
  }
  return normalizeRepoRelativePath(trimmed);
}

const MAX_REPORTED_OOB_PATHS = 10;

function memberKey(swarmId: string, workerId: string): string {
  return `${swarmId}:${workerId}`;
}

function threadKey(threadId: string): string {
  return `thread:${threadId}`;
}

function formatCappedPaths(paths: readonly string[]): string {
  if (paths.length <= MAX_REPORTED_OOB_PATHS) {
    return paths.join(", ");
  }
  const shown = paths.slice(0, MAX_REPORTED_OOB_PATHS).join(", ");
  return `${shown} (+${paths.length - MAX_REPORTED_OOB_PATHS} more)`;
}

export class WorkspaceOps {
  private readonly turnFileChanges = new Map<string, Set<string>>();
  private readonly turnDiffFiles = new Map<string, Set<string>>();
  private readonly latestTurnDiffs = new Map<string, string>();
  private readonly swarmBaselineDirtyFiles = new Map<string, Set<string>>();
  private readonly alertedOwnedPathViolations = new Set<string>();
  private readonly reportedSharedPaths = new Map<string, Set<string>>();

  public constructor(
    private readonly store: SwarmStore,
    private readonly workspaces: IWorkspaceManager,
    private readonly postSystemMessage: (swarmId: string, text: string) => Promise<void>
  ) {}

  public resetBaseline(swarmId: string): void {
    this.swarmBaselineDirtyFiles.delete(swarmId);
    this.reportedSharedPaths.delete(swarmId);
  }

  public async refreshBaseline(swarm: SwarmRecord): Promise<void> {
    if (!this.workspaces.listDirtyFiles) {
      return;
    }
    // Match the inherited member's cwd, including an unbound chat inside a repo.
    const workspaceRoot = swarm.binding?.workspace_path ?? swarm.cwd;
    const dirtyFiles = await this.workspaces
      .listDirtyFiles(workspaceRoot);
    const existing = this.swarmBaselineDirtyFiles.get(swarm.swarmId) ?? new Set<string>();
    const activeWorkerLeases = this.store.listActiveOwnedPathLeases(swarm.swarmId);
    const activePatterns = activeWorkerLeases.flatMap((l) => l.patterns);
    for (const file of dirtyFiles) {
      if (activePatterns.length === 0 || !isFileMatchedByOwnedPaths(file, activePatterns)) {
        existing.add(file);
      }
    }
    this.swarmBaselineDirtyFiles.set(swarm.swarmId, existing);
  }

  public beginTurn(threadId: string): void {
    const tKey = threadKey(threadId);
    this.turnFileChanges.set(tKey, new Set());
    this.turnDiffFiles.set(tKey, new Set());
    const member = this.store.findMemberByThreadId(threadId);
    if (member) {
      const mKey = memberKey(member.swarmId, member.instanceId);
      this.turnFileChanges.set(mKey, new Set());
      this.turnDiffFiles.set(mKey, new Set());
    }
  }

  public recordFileChange(
    swarmId: string,
    workerId: string,
    paths: readonly string[],
    root?: string
  ): void {
    const member = this.store.getMemberByInstanceId(swarmId, workerId);
    const swarm = this.store.getSwarm(swarmId);
    const resolvedRoot = root ?? member?.workspacePath ?? swarm?.binding?.workspace_path ?? swarm?.cwd ?? "";
    const normalized = paths
      .map((file) =>
        resolvedRoot ? toRepoRelativePosixPath(file, resolvedRoot) : normalizeRepoRelativePath(file)
      )
      .filter(Boolean);
    this.addToMapSet(this.turnFileChanges, memberKey(swarmId, workerId), normalized);
  }

  public recordFiles(threadId: string, files: readonly string[], root: string): void {
    const normalized = files.map((file) => toRepoRelativePosixPath(file, root)).filter(Boolean);
    const member = this.store.findMemberByThreadId(threadId);
    const key = member ? memberKey(member.swarmId, member.instanceId) : threadKey(threadId);
    this.addToMapSet(this.turnFileChanges, key, normalized);
  }

  public recordDiff(threadId: string, diff: string): void;
  public recordDiff(swarmId: string, workerId: string, diffText: string): void;
  public recordDiff(arg1: string, arg2: string, arg3?: string): void {
    if (arg3 !== undefined) {
      const swarmId = arg1;
      const workerId = arg2;
      const diffText = arg3;
      const key = memberKey(swarmId, workerId);
      if (diffText.trim().length > 0) {
        this.latestTurnDiffs.set(key, diffText);
      }
      this.addToMapSet(this.turnDiffFiles, key, extractPathsFromUnifiedDiff(diffText));
      return;
    }
    const threadId = arg1;
    const diffText = arg2;
    const member = this.store.findMemberByThreadId(threadId);
    const key = member ? memberKey(member.swarmId, member.instanceId) : threadKey(threadId);
    if (member && diffText.trim().length > 0) {
      this.latestTurnDiffs.set(key, diffText);
    }
    this.addToMapSet(this.turnDiffFiles, key, extractPathsFromUnifiedDiff(diffText));
  }

  public getLatestDiff(swarmId: string, workerId: string): string | null {
    return this.latestTurnDiffs.get(memberKey(swarmId, workerId)) ?? null;
  }

  public getLatestDiffsForSwarm(swarmId: string): Record<string, string> {
    const prefix = `${swarmId}:`;
    const result: Record<string, string> = {};
    for (const [key, diff] of this.latestTurnDiffs.entries()) {
      if (key.startsWith(prefix) && diff.trim().length > 0) {
        result[key.slice(prefix.length)] = diff;
      }
    }
    return result;
  }

  private addToMapSet(map: Map<string, Set<string>>, key: string, files: readonly string[]): void {
    const previous = map.get(key) ?? new Set<string>();
    for (const file of files) previous.add(file);
    map.set(key, previous);
  }

  private takeFromMap(map: Map<string, Set<string>>, keys: readonly string[]): Set<string> | undefined {
    let merged: Set<string> | undefined;
    for (const key of keys) {
      const set = map.get(key);
      if (set) {
        map.delete(key);
        if (!merged) {
          merged = new Set(set);
        } else {
          for (const f of set) merged.add(f);
        }
      }
    }
    return merged;
  }

  public takeTurnFiles(threadId: string): Set<string> | undefined {
    const keys = [threadKey(threadId)];
    const member = this.store.findMemberByThreadId(threadId);
    if (member) {
      keys.push(memberKey(member.swarmId, member.instanceId));
    }
    return this.takeFromMap(this.turnFileChanges, keys);
  }

  public clearSwarm(swarmId: string, members: readonly MemberRecord[]): void {
    const prefix = `${swarmId}:`;
    for (const { threadId, instanceId } of members) {
      if (threadId) {
        this.turnFileChanges.delete(threadKey(threadId));
        this.turnDiffFiles.delete(threadKey(threadId));
      }
      const mKey = memberKey(swarmId, instanceId);
      this.turnFileChanges.delete(mKey);
      this.turnDiffFiles.delete(mKey);
      this.latestTurnDiffs.delete(mKey);
    }
    for (const key of Array.from(this.turnFileChanges.keys())) {
      if (key.startsWith(prefix)) this.turnFileChanges.delete(key);
    }
    for (const key of Array.from(this.turnDiffFiles.keys())) {
      if (key.startsWith(prefix)) this.turnDiffFiles.delete(key);
    }
    for (const key of Array.from(this.latestTurnDiffs.keys())) {
      if (key.startsWith(prefix)) this.latestTurnDiffs.delete(key);
    }
    this.resetBaseline(swarmId);
    for (const key of Array.from(this.alertedOwnedPathViolations)) {
      if (key.startsWith(prefix)) this.alertedOwnedPathViolations.delete(key);
    }
  }

  private filterSharedTreePaths(member: MemberRecord, candidatePaths: readonly string[]): string[] {
    const baseline = this.swarmBaselineDirtyFiles.get(member.swarmId) ?? new Set<string>();
    const baselineKeys =
      process.platform === "win32"
        ? new Set(Array.from(baseline).map((f) => f.toLowerCase()))
        : baseline;
    const otherLeases = this.store.listActiveOwnedPathLeases(member.swarmId, member.instanceId);
    const otherPatterns = otherLeases.flatMap((l) => l.patterns);

    return candidatePaths.filter((file) => {
      if (isFileMatchedByOwnedPaths(file, member.ownedPaths)) {
        return false;
      }
      const cmpKey = process.platform === "win32" ? file.toLowerCase() : file;
      if (baselineKeys.has(cmpKey)) {
        return false;
      }
      if (otherPatterns.length > 0 && isFileMatchedByOwnedPaths(file, otherPatterns)) {
        return false;
      }
      return true;
    });
  }

  public async auditTurn(member: MemberRecord, recordedTurnFiles?: Set<string>): Promise<void> {
    const lookupKeys = [memberKey(member.swarmId, member.instanceId)];
    if (member.threadId) {
      lookupKeys.push(threadKey(member.threadId));
    }
    const storedFileChanges = this.takeFromMap(this.turnFileChanges, lookupKeys);
    const storedDiffFiles = this.takeFromMap(this.turnDiffFiles, lookupKeys);

    // Audit inherit owned_paths boundary:
    // 1. Exact per-worker item/completed fileChange events (never subtracted against sibling leases)
    // 2. Workspace-wide turn/diff/updated paths (filtered against baseline & sibling leases)
    // 3. Git diff fallback only when neither per-turn source recorded files
    if (
      member.workspaceMode === "inherit" &&
      member.ownedPaths.length > 0 &&
      member.sandboxMode !== "read-only"
    ) {
      const exactFileChanges = new Set<string>();
      if (recordedTurnFiles) {
        for (const f of recordedTurnFiles) exactFileChanges.add(f);
      }
      if (storedFileChanges) {
        for (const f of storedFileChanges) exactFileChanges.add(f);
      }

      const outOfBoundsSet = new Set<string>();

      for (const file of exactFileChanges) {
        if (!isFileMatchedByOwnedPaths(file, member.ownedPaths)) {
          outOfBoundsSet.add(file);
        }
      }

      // Only successful per-worker writes establish authorship. The coordinator
      // can edit this checkout after the baseline and outside all worker leases.
      const reported = this.reportedSharedPaths.get(member.swarmId) ?? new Set<string>();
      this.reportedSharedPaths.set(member.swarmId, reported);
      const keyFor = (file: string) => (process.platform === "win32" ? file.toLowerCase() : file);
      for (const file of exactFileChanges) reported.add(keyFor(file));
      const outOfBoundsFiles = Array.from(outOfBoundsSet).sort();
      if (outOfBoundsFiles.length > 0) {
        const dedupKey = `${member.swarmId}:${member.instanceId}:${outOfBoundsFiles.join("|")}`;
        if (!this.alertedOwnedPathViolations.has(dedupKey)) {
          this.alertedOwnedPathViolations.add(dedupKey);
          await this.postSystemMessage(
            member.swarmId,
            `@coordinator [blocker] Worker ${member.logicalName} modified file(s) outside its owned_paths lease: ${formatCappedPaths(outOfBoundsFiles)}`
          );
        }
      }

      let shared = Array.from(storedDiffFiles ?? []);
      if (!shared.length && !exactFileChanges.size) {
        shared = (
          await this.workspaces.auditOwnedPathsDiff({
            workspacePath: member.workspacePath,
            ownedPaths: member.ownedPaths
          })
        ).outOfBoundsFiles;
      }
      const unverified = this.filterSharedTreePaths(member, shared).filter((file) => {
        const key = keyFor(file);
        if (reported.has(key)) return false;
        reported.add(key);
        return true;
      });
      if (unverified.length) {
        await this.postSystemMessage(
          member.swarmId,
          `[review] Shared workspace changes, author unknown (may include coordinator edits): ${formatCappedPaths(unverified.sort())}`
        );
      }
    }
  }
}
