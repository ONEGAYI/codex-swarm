import os from "node:os";
import path from "node:path";
import type { SandboxMode } from "./contracts.js";
import { SwarmError } from "./errors.js";

export const CODEX_SWARM_VERSION = "0.11.0";

export const MAIN_CHANNEL_NAME = "main";
export const COORDINATOR_INSTANCE_ID = "coordinator#1";
export const COORDINATOR_LOGICAL_NAME = "coordinator";

export const LOGICAL_NAME_REGEX = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const CHANNEL_NAME_REGEX = /^[a-z][a-z0-9-]{0,23}$/;
export const DEFAULT_SANDBOX_READONLY_NAME_REGEX =
  /^(verifier|reviewer|auditor|scout|inspector|attacker)([-_].*)?$/i;

export const RESERVED_MEMBER_NAMES = new Set([
  "all",
  "here",
  "main",
  "user",
  "system",
  "coordinator"
]);

export const RESERVED_CHANNEL_NAMES = new Set(["all", "here"]);

export const WAKEUP_DEBOUNCE_MS = 120;
export const WAKEUP_MAX_DELAY_MS = 400;
export const INTERRUPT_WAIT_TIMEOUT_MS = 5_000;
export const WORKER_IDLE_EVICT_MS = 1_800_000;
export const WORKER_IDLE_SCAN_INTERVAL_MS = 60_000;
export const ARCHIVE_DAYS = [0, 7, 14, 30, 90];
export const CLEANUP_PREVIEW_TTL_MS = 12 * 60 * 60 * 1000;
export const COORDINATOR_WAIT_HEARTBEAT_MS = 30_000;
export const COORDINATOR_WAIT_LEASE_MS = 1_800_000;
export const MONITOR_SCAN_INTERVAL_MS = 15_000;
export const MONITOR_QUIET_THRESHOLD_MS = 20_000;
export const MONITOR_REPEAT_COOLDOWN_MS = 180_000;
export const MONITOR_MAX_STRIKES = 3;
export const COMPACTION_WARN_THRESHOLD = 2;
export const BRIEF_SUMMARY_MAX_CHARS = 160;
export const ACCEPTANCE_CMD_TIMEOUT_MS = 300_000;

export const DEFAULT_PWSH_WIN_PATH = path.join(
  os.homedir(),
  "AppData",
  "Local",
  "Microsoft",
  "WindowsApps",
  "Microsoft.PowerShell_8wekyb3d8bbwe",
  "pwsh.exe"
);

export const PWSH_UTF8_PREAMBLE =
  "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); $PSDefaultParameterValues['*:Encoding'] = 'utf8NoBOM'; ";

export function validateLogicalMemberName(name: string): void {
  if (!LOGICAL_NAME_REGEX.test(name)) {
    throw new SwarmError(
      "INVALID_NAME",
      `Invalid member name "${name}": must match /^[a-z0-9][a-z0-9_-]{0,23}$/.`,
      { name }
    );
  }
  if (RESERVED_MEMBER_NAMES.has(name) || /^coordinator[-_]/.test(name)) {
    throw new SwarmError("INVALID_NAME", `Member name "${name}" is reserved.`, { name });
  }
}

export function validateChannelName(channel: string): void {
  if (!CHANNEL_NAME_REGEX.test(channel)) {
    throw new SwarmError(
      "INVALID_NAME",
      `Invalid channel name "${channel}": must match /^[a-z][a-z0-9-]{0,23}$/.`,
      { channel }
    );
  }
  if (RESERVED_CHANNEL_NAMES.has(channel)) {
    throw new SwarmError("INVALID_NAME", `Channel name "${channel}" is reserved.`, {
      channel
    });
  }
}

export function inferDefaultSandboxMode(
  memberName: string,
  explicit?: SandboxMode | null
): SandboxMode {
  if (explicit) {
    return explicit;
  }
  return DEFAULT_SANDBOX_READONLY_NAME_REGEX.test(memberName)
    ? "read-only"
    : "workspace-write";
}

export function resolveSwarmHome(
  env: NodeJS.ProcessEnv = process.env
): string {
  const override = env.CODEX_SWARM_HOME?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), ".codex-swarm");
}

export interface SwarmHomePaths {
  homeDir: string;
  sqlitePath: string;
  legacySqliteV2Path: string;
  logsDir: string;
  swarmsDir: string;
  worktreesDir: string;
  clonesDir: string;
}

export function getSwarmPaths(homeDir: string = resolveSwarmHome()): SwarmHomePaths {
  return {
    homeDir,
    sqlitePath: path.join(homeDir, "state-v3.sqlite"),
    legacySqliteV2Path: path.join(homeDir, "state-v2.sqlite"),
    logsDir: path.join(homeDir, "logs"),
    swarmsDir: path.join(homeDir, "swarms"),
    worktreesDir: path.join(homeDir, "worktrees"),
    clonesDir: path.join(homeDir, "clones")
  };
}
