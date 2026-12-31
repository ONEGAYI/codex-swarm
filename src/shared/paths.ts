import fs from "node:fs";
import path from "node:path";
import type { SwarmRecord, WorkspaceBinding } from "./contracts.js";
import { SwarmError } from "./errors.js";

export function boundGitRoot(binding: WorkspaceBinding): string | null {
  return binding.kind === "directory" ? null : binding.checkout_path ?? binding.workspace_path;
}

export function activeWorkspace(team: SwarmRecord): string {
  return team.binding?.workspace_path ?? team.repoRoot ?? team.cwd;
}

export const ALLOWED_FRAME_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".svg"
]);

export function canonicalizePath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  let real = resolved;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    real = resolved;
  }
  if (process.platform === "win32") {
    real = real.replace(/^\\\\\?\\/, "");
    if (/^[a-z]:/.test(real)) {
      real = real[0].toUpperCase() + real.slice(1);
    }
  }
  return real;
}

function normalizeForComparison(p: string): string {
  const canon = canonicalizePath(p);
  const trimmed =
    canon.length > 3 && (canon.endsWith("\\") || canon.endsWith("/"))
      ? canon.slice(0, -1)
      : canon;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function within(target: string, root: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return target === root || target.startsWith(prefix);
}

// Resolve the root once per synchronous ownership check. Never cache resolved
// paths across awaits: a directory or junction could have been replaced.
export function anyPathWithinRoot(candidates: Iterable<string>, root: string): boolean {
  const base = normalizeForComparison(root);
  for (const candidate of candidates) {
    if (candidate && within(normalizeForComparison(candidate), base)) return true;
  }
  return false;
}

export function isPathWithinRoots(
  candidatePath: string,
  allowedRoots: readonly string[]
): boolean {
  const target = normalizeForComparison(candidatePath);
  return allowedRoots.some((root) => within(target, normalizeForComparison(root)));
}

export function normalizeRepoRelativePath(rawPath: string): string {
  let p = rawPath.trim().replace(/\\/g, "/");
  while (p.startsWith("./")) {
    p = p.slice(2);
  }
  p = p.replace(/^\/+/, "").replace(/\/+/g, "/");
  if (p.length > 1 && p.endsWith("/")) {
    p = p.slice(0, -1);
  }
  return p;
}

function foldCase(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isWildcardPattern(pattern: string): boolean {
  return /[*?]/.test(pattern);
}

function extractStaticPrefix(pattern: string): string {
  const norm = normalizeRepoRelativePath(pattern);
  const wildcardIdx = norm.search(/[*?]/);
  if (wildcardIdx === -1) {
    return norm;
  }
  const before = norm.slice(0, wildcardIdx);
  return before.endsWith("/") ? before.slice(0, -1) : before;
}

function matchesGlobNative(candidatePath: string, pattern: string): boolean {
  const target = foldCase(normalizeRepoRelativePath(candidatePath));
  const pat = foldCase(normalizeRepoRelativePath(pattern));
  if (!target || !pat) {
    return false;
  }
  if (pat === "**" || pat === "*") {
    return true;
  }
  if (path.posix.matchesGlob(target, pat)) {
    return true;
  }
  // Treat trailing "/**" as also matching nested files directly under prefix
  if (pat.endsWith("/**")) {
    const dir = pat.slice(0, -3);
    return target === dir || target.startsWith(dir + "/");
  }
  return false;
}

export function doOwnedPatternsOverlap(patternA: string, patternB: string): boolean {
  const normA = normalizeRepoRelativePath(patternA);
  const normB = normalizeRepoRelativePath(patternB);
  if (!normA || !normB) {
    return false;
  }
  const cmpA = foldCase(normA);
  const cmpB = foldCase(normB);
  if (cmpA === cmpB) {
    return true;
  }
  if (!isWildcardPattern(normA) && matchesGlobNative(normA, normB)) {
    return true;
  }
  if (!isWildcardPattern(normB) && matchesGlobNative(normB, normA)) {
    return true;
  }
  if (!isWildcardPattern(normA) && !isWildcardPattern(normB)) {
    return cmpA.startsWith(cmpB + "/") || cmpB.startsWith(cmpA + "/");
  }

  const prefixA = foldCase(extractStaticPrefix(normA));
  const prefixB = foldCase(extractStaticPrefix(normB));
  if (!prefixA || !prefixB) {
    return true;
  }
  return (
    prefixA === prefixB ||
    prefixA.startsWith(prefixB + "/") ||
    prefixB.startsWith(prefixA + "/")
  );
}

export function findOverlappingOwnedPaths(
  requestedPatterns: readonly string[],
  existingLeases: ReadonlyArray<{ instanceId: string; patterns: readonly string[] }>
): Array<{
  requestedPattern: string;
  existingPattern: string;
  instanceId: string;
}> {
  const conflicts: Array<{
    requestedPattern: string;
    existingPattern: string;
    instanceId: string;
  }> = [];
  for (const req of requestedPatterns) {
    for (const lease of existingLeases) {
      for (const existing of lease.patterns) {
        if (doOwnedPatternsOverlap(req, existing)) {
          conflicts.push({
            requestedPattern: req,
            existingPattern: existing,
            instanceId: lease.instanceId
          });
        }
      }
    }
  }
  return conflicts;
}

export function matchesOwnedPaths(
  repoRelativePath: string,
  ownedPaths: readonly string[]
): boolean {
  const norm = normalizeRepoRelativePath(repoRelativePath);
  if (!norm) {
    return false;
  }
  for (const rawPattern of ownedPaths) {
    const pat = normalizeRepoRelativePath(rawPattern);
    if (!pat) {
      continue;
    }
    if (!isWildcardPattern(pat)) {
      const cmpPath = foldCase(norm);
      const cmpPat = foldCase(pat);
      if (cmpPath === cmpPat || cmpPath.startsWith(cmpPat + "/")) {
        return true;
      }
      continue;
    }
    if (matchesGlobNative(norm, pat)) {
      return true;
    }
  }
  return false;
}

export const isFileMatchedByOwnedPaths = matchesOwnedPaths;

export function hasPathTraversal(rawPath: string): boolean {
  const segments = rawPath.trim().replace(/\\/g, "/").split("/");
  return segments.includes("..");
}

// Unlike a path to a changed file, a lease with a trailing slash promises a
// directory even before it exists. Validate rooted input before stripping separators.
export function normalizeOwnedPattern(pattern: string): string {
  const raw = pattern.trim().replace(/\\/g, "/");
  if (path.win32.isAbsolute(raw) || /^[a-z]:/i.test(raw) || raw.includes("\0") || hasPathTraversal(raw)) {
    throw new SwarmError("INVALID_NAME", `Expected a repository-relative owned_paths pattern: "${pattern}".`, {
      pattern
    });
  }
  const norm = normalizeRepoRelativePath(raw);
  return norm && raw.endsWith("/") ? norm + "/" : norm;
}

// Keep only complete directory components: src/report-*.md is under src,
// not an instruction to create a new directory named report-.
export function ownedDirectoryPlan(pattern: string) {
  const normalized = normalizeOwnedPattern(pattern);
  const parts = normalizeRepoRelativePath(normalized).split("/");
  if (isWildcardPattern(normalized)) {
    const wildcard = parts.findIndex((part) => /[*?[\]{}]/.test(part));
    return { dirs: parts.slice(0, wildcard) };
  }
  if (normalized.endsWith("/")) return { dirs: parts };
  const literal = parts.pop();
  return { dirs: parts, literal };
}

/** A null result denotes the existing workspace-wide fallback for root files or globs. */
export function deriveOwnedWritableRoots(
  workspacePath: string,
  ownedPaths: readonly string[]
): string[] | null {
  // Resolve the trusted root before appending a missing child. A realpath of
  // that child cannot expand an 8.3 prefix (or /var -> /private/var) yet.
  const workspace = canonicalizePath(workspacePath);
  const roots = new Set<string>();
  for (const raw of ownedPaths) {
    if (hasPathTraversal(raw)) return null;
    const { dirs, literal } = ownedDirectoryPlan(raw);
    let dir = path.resolve(workspace, ...dirs);
    if (literal) {
      const leaf = path.join(dir, literal);
      if (!isPathWithinRoots(leaf, [workspace])) return null;
      if (fs.statSync(leaf, { throwIfNoEntry: false })?.isDirectory()) dir = leaf;
    }
    if (!isPathWithinRoots(dir, [workspace]) ||
        normalizeForComparison(dir) === normalizeForComparison(workspace)) return null;
    roots.add(dir);
  }
  return roots.size ? [...roots] : null;
}
