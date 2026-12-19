import fs from "node:fs";
import path from "node:path";
import type { SandboxMode } from "../shared/contracts.js";
import { SwarmError } from "../shared/errors.js";
import { canonicalizePath, hasPathTraversal, normalizeRepoRelativePath } from "../shared/paths.js";
import { probeDirectoryAccess } from "./windows-directory-access.js";

// This error is raised *before* opening a worker thread. The directory is evidence,
// not a disposable failed checkout; retain its generation for explicit cleanup.
export class OwnedDirectoryError extends SwarmError {
  constructor(
    target: string,
    reason: string,
    code: "INVALID_NAME" | "PERMISSION_DENIED" = "PERMISSION_DENIED",
    win32Error?: number
  ) {
    super(
      code,
      'Worker directory "' +
        target +
        '": ' +
        reason +
        " Existing files and permissions were left intact. Check owned_paths or choose a new directory.",
      {
        stage: "owned_paths_preflight",
        path: target,
        win32Error
      }
    );
  }
}

function directoryPlan(pattern: string) {
  const raw = pattern.trim().replace(/\\/g, "/");
  if (path.win32.isAbsolute(raw) || raw.includes(":") || hasPathTraversal(raw) || raw.includes("\0")) {
    throw new OwnedDirectoryError(pattern, "Expected a repository-relative path.", "INVALID_NAME");
  }
  const normalized = normalizeRepoRelativePath(raw);
  const parts = normalized.split("/");
  const wildcard = parts.findIndex((part) => /[*?[\]{}]/.test(part));
  // A partial glob like out*.ts is not a directory named "out". For an
  // individual file only its parent can be created unambiguously.
  const dirs = parts.slice(0, wildcard >= 0 ? wildcard : raw.endsWith("/") ? parts.length : -1);
  if (
    dirs.some(
      (part) =>
        !part ||
        /[. ]$/.test(part) ||
        /^\.git$/i.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)
    )
  ) {
    throw new OwnedDirectoryError(pattern, "Invalid Windows directory component.", "INVALID_NAME");
  }
  return { dirs, literal: wildcard < 0 && !raw.endsWith("/") ? parts.at(-1) : undefined };
}

function prepareDirectory(workspace: string, { dirs, literal }: ReturnType<typeof directoryPlan>) {
  let target = workspace;
  try {
    // Never mkdir recursively through an unchecked junction or symlink.
    for (const segment of dirs) {
      target = path.join(target, segment);
      if (!fs.lstatSync(target, { throwIfNoEntry: false })) {
        try {
          fs.mkdirSync(target);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
      }
      const stat = fs.lstatSync(target);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        path.relative(target, fs.realpathSync.native(target))
      ) {
        throw new OwnedDirectoryError(
          target,
          "Expected a directory, not a file, junction or redirected path."
        );
      }
    }
    if (literal && literal !== ".") {
      // An existing directory is itself the root, not its parent. Do not guess
      // that a missing extensionless filename should become a directory.
      const leaf = path.join(target, literal);
      const stat = fs.lstatSync(leaf, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) throw new OwnedDirectoryError(leaf, "Redirected path.");
      if (stat?.isDirectory()) return leaf;
    }
    return target === workspace ? null : target;
  } catch (error) {
    if (error instanceof OwnedDirectoryError) throw error;
    throw new OwnedDirectoryError(target, "Host cannot prepare this directory: " + (error as Error).message);
  }
}

export async function prepareOwnedDirectories(
  sandbox: SandboxMode,
  workspace: string,
  patterns: readonly string[]
) {
  if (process.platform !== "win32" || sandbox !== "workspace-write" || !patterns.length) return;
  if (!path.isAbsolute(workspace) || path.relative(workspace, canonicalizePath(workspace))) {
    throw new OwnedDirectoryError(workspace, "Missing or redirected workspace.");
  }
  const roots = new Set<string>();
  for (const plan of patterns.map(directoryPlan)) {
    const dir = prepareDirectory(workspace, plan);
    if (dir) roots.add(dir);
  }
  if (!roots.size) return;
  const dirs = [...roots];
  const failures = await probeDirectoryAccess(dirs).catch(() => {
    throw new OwnedDirectoryError(
      dirs.join(", "),
      "Windows ACL preflight could not run. Check Windows PowerShell availability."
    );
  });
  const first = failures[0];
  if (first)
    throw new OwnedDirectoryError(
      dirs[first.index]!,
      "Windows sandbox refresh cannot open this directory with READ_CONTROL | WRITE_DAC (Win32 error " +
        first.error +
        ").",
      "PERMISSION_DENIED",
      first.error
    );
}
