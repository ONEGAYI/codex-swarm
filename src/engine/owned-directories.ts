import fs from "node:fs";
import path from "node:path";
import type { SandboxMode } from "../shared/contracts.js";
import { SwarmError } from "../shared/errors.js";
import {
  canonicalizePath,
  isPathWithinRoots,
  ownedDirectoryPlan,
  deriveOwnedWritableRoots
} from "../shared/paths.js";
import { probeDirectoryAccess } from "./windows-directory-access.js";

// Keep the workspace and its generation when preflight or revalidation fails.
export class OwnedDirectoryError extends SwarmError {
  constructor(
    target: string,
    reason: string,
    code: "INVALID_NAME" | "PERMISSION_DENIED" = "PERMISSION_DENIED",
    failures?: { path: string; access: string; win32Error: number }[]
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
        win32Error: failures?.[0]?.win32Error,
        failures
      }
    );
  }
}

function directoryId(workspace: string, target: string) {
  try {
    const info = fs.lstatSync(target, { bigint: true });
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      !isPathWithinRoots(target, [workspace]) ||
      path.relative(target, fs.realpathSync.native(target))
    ) {
      throw new OwnedDirectoryError(target, "Expected a directory, not a file, junction or redirected path.");
    }
    return `${info.dev}:${info.ino}`;
  } catch (error) {
    if (error instanceof OwnedDirectoryError) throw error;
    throw new OwnedDirectoryError(target, (error as Error).message);
  }
}

function ensureDirectories(workspace: string, pattern: string) {
  const { dirs, literal } = ownedDirectoryPlan(pattern);
  let target = workspace;
  try {
    for (const segment of dirs) {
      if (
        !segment ||
        /[. ]$|:/.test(segment) ||
        /^\.git$/i.test(segment) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(segment)
      ) {
        throw new OwnedDirectoryError(pattern, "Invalid Windows directory component.", "INVALID_NAME");
      }
      target = path.join(target, segment);
      // Avoid recursive creation through a link. Sibling workers may share a parent.
      if (!fs.lstatSync(target, { throwIfNoEntry: false })) {
        try {
          fs.mkdirSync(target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      directoryId(workspace, target);
    }
    if (literal) {
      target = path.join(target, literal);
      if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new OwnedDirectoryError(target, "Redirected path.");
      }
    }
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
  const workspaceId = directoryId(workspace, workspace);
  for (const pattern of patterns) ensureDirectories(workspace, pattern);
  const resolve = () => {
    try {
      // A root file makes the sandbox use the workspace root, but a nested
      // patch destination can still have different permissions.
      const targets = patterns.flatMap(
        (pattern) => deriveOwnedWritableRoots(workspace, [pattern]) ?? [workspace]
      );
      return [...new Set(targets)];
    } catch (error) {
      throw new OwnedDirectoryError(workspace, (error as Error).message);
    }
  };
  const dirs = resolve();
  const ids = dirs.map((dir) => directoryId(workspace, dir));
  const failures = await probeDirectoryAccess(dirs).catch((error: Error & {
    backend?: string; phase?: string; code?: string; elapsedMs?: number;
  }) => {
    const {backend, phase = "startup", code = "UNKNOWN", elapsedMs} = error;
    const failed = new OwnedDirectoryError(dirs.join(", "),
      `Windows ACL probe failed (${backend ?? "host"}, ${phase}, ${code}). Check the probe before retrying.`);
    failed.details.probe = {backend, phase, code, elapsedMs};
    throw failed;
  });
  if (failures.length) {
    const denied = failures.map(({ index, access, error }) => ({
      path: dirs[index]!,
      access,
      win32Error: error
    }));
    const reason = denied
      .map(({ path, access, win32Error }) => {
        const operation =
          access === "WRITE_DAC"
            ? "sandbox refresh (READ_CONTROL | WRITE_DAC)"
            : "apply_patch file creation (FILE_ADD_FILE)";
        return `${operation}: ${path} (Win32 error ${win32Error}).`;
      })
      .join(" ");
    throw new OwnedDirectoryError(denied[0]!.path, reason, "PERMISSION_DENIED", denied);
  }

  // A fork/resume RPC can take seconds. Never replace an already checked
  // scope with a wider fallback if the lease target changed in the meantime.
  return () => {
    if (workspaceId !== directoryId(workspace, workspace)) {
      throw new OwnedDirectoryError(workspace, "Workspace changed after preflight.");
    }
    for (const [i, dir] of dirs.entries()) {
      if (ids[i] !== directoryId(workspace, dir)) {
        throw new OwnedDirectoryError(dir, "Directory changed after preflight.");
      }
    }
    const current = resolve();
    if (current.length !== dirs.length || current.some((dir, i) => dir !== dirs[i])) {
      throw new OwnedDirectoryError(workspace, "Writable roots changed after preflight.");
    }
    return dirs.includes(workspace) ? [workspace] : dirs;
  };
}
