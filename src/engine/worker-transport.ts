import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WORKER_MCP_TOOL_DEFINITIONS } from "../mcp/tool-schemas.js";
import type {
  ConfigReadResponse,
  DynamicToolSpec,
  SkillMetadataEntry,
  SkillsListResponse,
  ThreadSourceKind,
  ThreadTurnItem,
  ThreadTurnsListResponse
} from "../protocol/types.js";
import {
  COORDINATOR_INSTANCE_ID,
  COORDINATOR_LOGICAL_NAME,
  DEFAULT_SANDBOX_READONLY_NAME_REGEX
} from "../shared/constants.js";
import type {
  CallerContext,
  SettingsReceipt,
  IAppServerClient,
  MemberRecord,
  SandboxMode,
  SwarmRecord,
  WorkspaceMode
} from "../shared/contracts.js";
import { SwarmError, isSwarmError } from "../shared/errors.js";
import { canonicalizePath, deriveOwnedWritableRoots, hasPathTraversal } from "../shared/paths.js";
import type { SwarmStore } from "../store/swarm-store.js";
import { OwnedDirectoryError, prepareOwnedDirectories } from "./owned-directories.js";
import type { WindowsSandbox } from "./windows-sandbox.js";
import { checkSettings, parentDefaults, turnSettings, type HostSettings } from "./model-settings.js";

export const DEFAULT_WORKER_MCP_ALLOWLIST: readonly string[] = [];

const MAX_INJECTABLE_HISTORY_ITEMS = 24;
type ConfigSnapshot = { config: ConfigReadResponse["config"]; failed: boolean };
const COORDINATOR_THREAD_SOURCE_KINDS: readonly ThreadSourceKind[] = [
  "cli",
  "vscode",
  "exec",
  "appServer"
];
const SYNTHETIC_ROLLOUT_USER_TAGS = [
  "environment_context",
  "skill",
  "user_instructions",
  "turn_aborted",
  "subagent_notification",
  "permissions instructions",
  "collaboration_mode"
] as const;

function parseEnvMcpAllowlist(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function normalizeMcpAllowlist(raw: readonly string[] | undefined): string[] {
  if (!raw || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const trimmed = entry.trim();
    if (!trimmed || trimmed === "swarm" || trimmed === "swarm_direct" || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function memberAllowlistKey(swarmId: string, instanceId: string): string {
  return `${swarmId}:${instanceId}`;
}

const WORKER_DYNAMIC_TOOLS: DynamicToolSpec[] = WORKER_MCP_TOOL_DEFINITIONS.map(
  ({ name, description, inputSchema }) => ({
    type: "function",
    name,
    description,
    inputSchema
  })
);

export function workerCaller(
  member: MemberRecord
): Extract<CallerContext, { role: "worker" }> {
  return {
    role: "worker",
    swarmId: member.swarmId,
    instanceId: member.instanceId,
    logicalName: member.logicalName,
    generation: member.generation,
    parentInstanceId: member.parentInstanceId ?? COORDINATOR_INSTANCE_ID
  };
}

const STATIC_WORKER_DEVELOPER_INSTRUCTIONS = [
  `<swarm_worker>`,
  `You are a worker in a codex-swarm collaborating over the shared sequenced message board. Your identity, parent, workspace, sandbox, owned write paths, subscribed channels, and attached skills are given in your initial assignment header.`,
  `Rules:`,
  `1. Never post greetings or empty acknowledgments ("hello", "ready", "on it"). Start working on your assignment immediately.`,
  `2. Reference earlier board messages by sequence number (#4) using read_board{seqs:[4]} instead of re-quoting.`,
  `3. @name is a wakeup doorbell, never a CC: mention ONLY the peer who must act next (or your parent from the assignment header). Never @mention a peer in a [done] post unless you need them to act; if woken purely by an informational [done] or confirmation needing no work, end your turn silently without posting a courtesy reply.`,
  `4. Set post_message kind to "done" and start your final deliverable post with [done] right after the @mention (e.g. "@<parent> [done] <concise summary>"). Always use delivery:"queue" when messaging peers (steer/interrupt is parent-only). If post_message returns unread_mentions, handle any actionable items in the same turn before parking.`,
  `5. When waiting for a reply or finished with your current task, post your board update and end your turn immediately without extra tool calls; you park automatically at zero token cost until the next @mention wakes you.`,
  `6. Keep verification right-sized: authors run fast syntax/logic checks plus <= 2 resized single-pass JPEG images in conversation history (<= 1280px wide or 2x2 sheet >= 640x360/tile; never stack raw multi-MB PNGs) and leave exhaustive multi-viewport/interaction suites to post-integration QA.`,
  `7. Do not modify files outside your assigned owned write paths when specified. Exercise the real implementation for stated checks and report actual commands, observed output, and any unrun step.`,
  `8. Never change, relax, or rewrite failing assertions to force a pass—file a concrete review defect to the owning @author instead.`,
  `9. When woken by a review defect from a peer reviewer, fix the issue, re-verify, and reply directly to @<reviewer> citing #seq—never bypass straight to @<parent> [done].`,
  `10. Use kind:"blocker" or "question" only when genuinely blocked (these wake the coordinator immediately); close resolved blockers with a done post citing #seq, and kill any helpers you spawned before posting [done].`,
  `</swarm_worker>`
].join("\n");

const VERIFIER_ROLE_ADDENDUM = [
  `[Adversarial Verifier Protocol — do not edit source files; write temp scripts/images outside the repo]`,
  `- Core verification: audit the real implementation against the user spec and diff with concrete commands, boundary/error-path runtime probes, and contract/concurrency/security checks. Report exact commands, observed outputs, and any unrun checks; never weaken or rewrite failing assertions.`,
  `- Mandatory Top-3 Defect Gate: before posting @coordinator [done], explicitly rank the Top-3 concrete correctness, edge-case, performance, or UX defects with reproducible evidence (commands/metrics/pixel proof) and file:line. Send peer kind:"review" (delivery:"queue", no @coordinator CC) to owning @<author>(s) for EVERY P0/P1 or clearly visible defect, wait for their fix, and re-verify before/after.`,
  `- For web/UI/interactive visual deliverables: keep <= 4 total JPEG images in conversation history — up to 2 single-pass 2x2 JPEG sheets (>= 640x360/tile) covering BOTH key feature/preset views AND the default live/start view + secondary overlays at desktop (1440x900) and compact (1280x720) viewports, plus at most 1–2 composite detail-crop JPEGs combining fine text/layout/HUD seam crops (never load 8–12 separate crop files). Probe real user interactions & edge states (modal/dialog open/close, empty/error/reset transitions, keyboard/pointer flows, and rendered bounding-box overlap across ALL visible UI/overlay/modal elements at both viewports) and check visual craft, contrast, and clipping.`
].join("\n");

export interface WorkerAssignmentHeaderSpec {
  windowsSandbox?: WindowsSandbox["mode"];
  briefSeq: number;
  logicalName: string;
  instanceId: string;
  parentName: string;
  workspaceMode: WorkspaceMode;
  workspacePath: string;
  sandboxMode: SandboxMode;
  ownedPaths: readonly string[];
  channels: readonly string[];
  skills?: readonly string[];
}

export function buildWorkerAssignmentHeader(spec: WorkerAssignmentHeaderSpec): string {
  const isVerifierRole = DEFAULT_SANDBOX_READONLY_NAME_REGEX.test(spec.logicalName);
  const prefixes = spec.ownedPaths.filter(pattern => /^[^*?]*[^/*?]\*$/.test(pattern));
  return [
    `[swarm initial assignment #${spec.briefSeq} for @${spec.logicalName}]`,
    `Identity: "${spec.logicalName}" (${spec.instanceId}) | Parent: @${spec.parentName}`,
    `Workspace: ${spec.workspaceMode} (${spec.workspacePath}) | Sandbox: ${spec.sandboxMode}`,
    ...(spec.windowsSandbox === "mxc"
      ? ["Windows MXC: keep a dev server and its checks in one foreground command. Child processes stop when that command exits."]
      : []),
    ...(process.platform === "win32" && spec.sandboxMode !== "read-only"
      ? ["For non-sensitive build outputs, never move files out of private temp directories: they can retain sandbox-only permissions. Create an exclusive temp file in the destination directory (e.g. tempfile.mkstemp(dir=...)), write, close, then atomically replace the output."]
      : []),
    ...(process.platform === "win32" && spec.workspaceMode !== "inherit"
      ? [
          "Keep the host's TMP/TEMP outside this checkout. Close your own build servers and handles before handoff.",
          "On workspace_handoff failure, done was not posted. Fix only your own authorized outputs and retry, or send your parent a blocker. Never change ACLs or elevate."
        ]
      : []),
    ...(spec.ownedPaths.length > 0
      ? [`Owned write paths: ${spec.ownedPaths.join(", ")} (do not modify files outside these paths)`]
      : []),
    ...prefixes.map(pattern =>
      `${pattern} is a filename prefix, not a directory lease. For nested output, ask the coordinator for an explicit ${pattern.slice(0, -1)}/** lease unless already covered.`
    ),
    `Subscribed channels: ${spec.channels.join(", ")}`,
    ...(spec.skills && spec.skills.length > 0
      ? [`Attached skills: ${spec.skills.join(", ")}`]
      : []),
    ...(isVerifierRole ? [VERIFIER_ROLE_ADDENDUM] : [])
  ].join("\n");
}

/**
 * Static and byte-identical across all workers to preserve sibling KV cache prefixes.
 * Optional spec parameter is accepted solely for signature compatibility and ignored.
 */
export function buildWorkerDeveloperInstructions(_spec?: {
  logicalName: string;
  instanceId: string;
  parentName: string;
  workspaceMode: WorkspaceMode;
  workspacePath: string;
  sandboxMode: SandboxMode;
  ownedPaths: string[];
  channels: string[];
  skills?: string[];
}): string {
  return STATIC_WORKER_DEVELOPER_INSTRUCTIONS;
}

function extractUserMessageText(item: ThreadTurnItem): string {
  return (item.content ?? [])
    .map((c) => (typeof c.text === "string" ? c.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

function extractInjectedItemText(item: Record<string, unknown>): string {
  const content = item.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const text = (part as { text?: unknown } | null)?.text;
      return typeof text === "string" ? text : "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

function capInjectableHistoryItems(
  items: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  if (items.length <= MAX_INJECTABLE_HISTORY_ITEMS) return items;
  const firstUserIdx = items.findIndex((item) => item.role === "user");
  const tailStart = items.length - MAX_INJECTABLE_HISTORY_ITEMS;
  if (firstUserIdx === -1 || firstUserIdx >= tailStart) {
    return items.slice(-MAX_INJECTABLE_HISTORY_ITEMS);
  }
  const firstUser = items[firstUserIdx]!;
  const tail = items.slice(-(MAX_INJECTABLE_HISTORY_ITEMS - 1));
  const firstText = extractInjectedItemText(firstUser);
  if (
    firstText &&
    tail.some((item) => item.role === "user" && extractInjectedItemText(item) === firstText)
  ) {
    return items.slice(-MAX_INJECTABLE_HISTORY_ITEMS);
  }
  return [firstUser, ...tail];
}

export function isSyntheticRolloutUserText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/^# AGENTS\.md instructions\b/.test(trimmed) && trimmed.includes("<INSTRUCTIONS>")) {
    return true;
  }
  for (const tag of SYNTHETIC_ROLLOUT_USER_TAGS) {
    const open = `<${tag}>`;
    const close = `</${tag}>`;
    if (trimmed.startsWith(open) && (trimmed.endsWith(close) || tag === "environment_context")) {
      return true;
    }
  }
  return false;
}

/**
 * Read-only UTF-8 parser for Codex rollout `.jsonl` files emitted by `codex exec` / interactive CLI.
 * Extracts verbatim user messages while skipping synthetic boilerplate (`AGENTS.md`,
 * `<environment_context>`, injected `<skill>` blocks, etc.) and consecutive duplicates.
 */
export function extractUserMessagesFromRolloutFile(filePath: string): string[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const messages: string[] = [];
  const pushUnique = (text: string): void => {
    const trimmed = text.trim();
    if (!trimmed || isSyntheticRolloutUserText(trimmed)) return;
    if (messages[messages.length - 1] !== trimmed) {
      messages.push(trimmed);
    }
  };
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Ignore partial/truncated trailing line while rollout is actively flushing.
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const record = parsed as { type?: unknown; payload?: unknown };
    const payload = record.payload as Record<string, unknown> | undefined;
    if (!payload || typeof payload !== "object") continue;

    if (record.type === "event_msg" && payload.type === "user_message") {
      if (typeof payload.message === "string") {
        pushUnique(payload.message);
      }
    } else if (
      record.type === "response_item" &&
      payload.type === "message" &&
      payload.role === "user" &&
      Array.isArray(payload.content)
    ) {
      const parts: string[] = [];
      for (const rawPart of payload.content) {
        if (!rawPart || typeof rawPart !== "object") continue;
        const part = rawPart as { type?: unknown; text?: unknown };
        if (
          (part.type === "input_text" || part.type === "text") &&
          typeof part.text === "string" &&
          !isSyntheticRolloutUserText(part.text)
        ) {
          parts.push(part.text.trim());
        }
      }
      if (parts.length > 0) {
        pushUnique(parts.join("\n"));
      }
    }
  }
  return messages;
}

function findRolloutFileByThreadId(codexHome: string, threadId: string): string | null {
  const cleanId = threadId.trim();
  if (!cleanId) return null;
  const sessionsDir = path.join(codexHome, "sessions");
  if (!fs.existsSync(sessionsDir)) return null;
  const exactName = `${cleanId}.jsonl`;
  const suffix = `-${cleanId}.jsonl`;

  const walk = (dir: string, depth: number): string | null => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (entry.isFile() && (entry.name === exactName || entry.name.endsWith(suffix))) {
        return path.join(dir, entry.name);
      }
      if (entry.isDirectory() && depth < 4) {
        subdirs.push(entry.name);
      }
    }
    subdirs.sort().reverse();
    for (const sub of subdirs) {
      const found = walk(path.join(dir, sub), depth + 1);
      if (found) return found;
    }
    return null;
  };

  return walk(sessionsDir, 0);
}

export function extractInjectableHistoryItems(
  threadReadResult: unknown,
  options?: { includeInProgressUserMessages?: boolean }
): Array<Record<string, unknown>> {
  const thread = (threadReadResult as { thread?: { turns?: unknown[] } } | null)?.thread;
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  const includeInProgress = options?.includeInProgressUserMessages === true;
  const items: Array<Record<string, unknown>> = [];
  for (const rawTurn of turns) {
    const turn = rawTurn as { status?: string; items?: unknown[] };
    if (!Array.isArray(turn.items)) continue;
    if (turn.status === "completed") {
      for (const rawItem of turn.items) {
        const item = rawItem as ThreadTurnItem;
        if (item.type === "userMessage") {
          const text = extractUserMessageText(item);
          if (text) {
            items.push({ type: "message", role: "user", content: [{ type: "input_text", text }] });
          }
        } else if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
          items.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: item.text.trim() }] });
        }
      }
    } else if (includeInProgress && turn.status === "inProgress") {
      for (const rawItem of turn.items) {
        const item = rawItem as ThreadTurnItem;
        if (item.type === "userMessage") {
          const text = extractUserMessageText(item);
          if (text) {
            items.push({ type: "message", role: "user", content: [{ type: "input_text", text }] });
          }
        }
      }
    }
  }
  return capInjectableHistoryItems(items);
}

export class WorkerTransport {
  private mxcReady?: Promise<void>;
  private readonly configuredWorkers = new Set<string>();
  private readonly receipts = new Map<string, SettingsReceipt>();
  private baseConfig?: Promise<ConfigReadResponse["config"]>;
  private readonly memberMcpAllowlists = new Map<string, string[]>();
  private readonly skillCache = new Map<string, Promise<SkillMetadataEntry[]>>();
  private readonly workerTemplateStarts = new Map<string, Promise<string>>();
  private readonly coordinatorHistoryInFlight = new Map<
    string,
    { promise: Promise<Array<Record<string, unknown>>>; expiresAtMs: number }
  >();

  public constructor(
    private readonly appServer: IAppServerClient,
    private readonly store: SwarmStore,
    private readonly resolveCoordinatorThreadId: (swarm: SwarmRecord) => Promise<string>,
    private readonly windowsSandbox: WindowsSandbox = { mode: "host" }
  ) {}

  public async prepareWindowsSandbox(): Promise<void> {
    if (process.platform !== "win32" || this.windowsSandbox.mode !== "mxc") return;
    this.mxcReady ??= this.verifyMxc(this.windowsSandbox.probe).catch(error => {
      this.mxcReady = undefined;
      throw error;
    });
    return this.mxcReady;
  }

  private async verifyMxc(probe: () => Promise<void>) {
    // A thread override alone does not supersede a legacy app-server default.
    // Never attempt a worker command to discover that mismatch.
    const { config } = await this.readBaseConfig();
    const observed = config.windows?.sandbox ?? "unknown";
    if (observed !== "mxc") {
      this.baseConfig = undefined;
      throw new SwarmError("PERMISSION_DENIED",
        "Swarm 的 App Server 未确认使用 MXC，已停止派工。请检查 Codex 版本和管理策略后重启 Swarm。",
        { stage: "windows_sandbox_preflight", requested: "mxc", observed });
    }
    try {
      await probe();
    } catch {
      throw new SwarmError("PERMISSION_DENIED",
        "Windows MXC 启动检查失败。请核对 Codex 版本、Windows 支持与管理策略。未切换至其他沙箱。" +
        "如果确需沿用宿主设置，请用户明确配置 CODEX_SWARM_WINDOWS_SANDBOX=host。",
        { stage: "windows_sandbox_preflight", requested: "mxc", observed });
    }
  }

  public windowsRequest(member: MemberRecord) {
    return this.configuredWorkers.has(memberAllowlistKey(member.swarmId, member.instanceId))
      ? this.windowsSandbox.mode : undefined;
  }

  public reset(): void {
    this.mxcReady = undefined;
    this.configuredWorkers.clear();
    this.receipts.clear();
    this.baseConfig = undefined;
    this.skillCache.clear();
    this.coordinatorHistoryInFlight.clear();
  }

  public clearMemberMcpAllowlist(swarmId: string, instanceId: string): void {
    this.configuredWorkers.delete(memberAllowlistKey(swarmId, instanceId));
    this.receipts.delete(memberAllowlistKey(swarmId, instanceId));
    this.memberMcpAllowlists.delete(memberAllowlistKey(swarmId, instanceId));
  }

  public receipt(member: MemberRecord) {
    const receipt = this.receipts.get(memberAllowlistKey(member.swarmId, member.instanceId));
    if (receipt && receipt.requested.model === member.model &&
        receipt.requested.effort === member.effort && receipt.requested.service_tier === member.serviceTier)
      return receipt;
    return undefined;
  }

  private record(member: MemberRecord, settings: SettingsReceipt) {
    if (process.platform === "win32" && member.sandboxMode !== "danger-full-access" &&
        (settings.source === "thread/fork" || settings.source === "thread/resume")) {
      this.configuredWorkers.add(memberAllowlistKey(member.swarmId, member.instanceId));
    }
    this.receipts.set(memberAllowlistKey(member.swarmId, member.instanceId), settings);
    return settings;
  }

  public async defaults(parent: MemberRecord, home?: string) {
    const settings = await parentDefaults(this.appServer, parent, home);
    if (parent.role === "worker") return { ...settings, base: undefined };
    const base = await this.readBaseConfig();
    return {
      effort: settings.effort ?? base.config.model_reasoning_effort,
      serviceTier: settings.serviceTier ?? base.config.service_tier,
      base
    };
  }

  private async workerConfig(member: MemberRecord, allowlist?: string[], restrict = false, snapshot?: ConfigSnapshot) {
    const source = snapshot ?? await this.readBaseConfig();
    const base = await this.config(allowlist, restrict, source);
    if (process.platform === "win32" && member.sandboxMode !== "danger-full-access" && this.windowsSandbox.mode === "mxc") {
      base["windows.sandbox"] = "mxc";
    }
    // HotSpot locks down hsperfdata_<user> to the sandbox identity, even
    // when a build rebinds TMP to its working tree. Never copy option values
    // from the parent into a thread or override an existing JVM policy.
    if (process.platform === "win32" && member.workspaceMode !== "inherit" && !source.failed) {
      const configured = source.config.shell_environment_policy?.set ?? {};
      const names = [...Object.keys(configured), ...Object.keys(process.env)];
      if (!names.some(name => /^(?:JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS)$/i.test(name))) {
        base["shell_environment_policy.set.JAVA_TOOL_OPTIONS"] = "-XX:+PerfDisableSharedMem";
      }
    }
    return {
      ...base,
      "features.step_model_switching": true,
      ...(member.effort ? {model_reasoning_effort: member.effort} : {})
    };
  }

  private async readBaseConfig(): Promise<ConfigSnapshot> {
    let pending = this.baseConfig;
    if (!pending) {
      pending = this.appServer
        .request<ConfigReadResponse>("config/read", { includeLayers: false })
        .then((res) => res?.config ?? {});
      this.baseConfig = pending;
    }
    try {
      return { config: await pending, failed: false };
    } catch {
      if (this.baseConfig === pending) {
        this.baseConfig = undefined;
      }
      return { config: {}, failed: true };
    }
  }

  private async config(
    memberAllowlist?: readonly string[],
    restrictInheritedCapabilities = false,
    snapshot?: ConfigSnapshot
  ): Promise<Record<string, unknown>> {
    const { config: base, failed } = snapshot ?? await this.readBaseConfig();
    const allow = new Set<string>([
      ...DEFAULT_WORKER_MCP_ALLOWLIST,
      ...(base.worker_mcp_allowlist ?? []),
      ...parseEnvMcpAllowlist(process.env.CODEX_SWARM_WORKER_MCP_ALLOWLIST),
      ...normalizeMcpAllowlist(memberAllowlist)
    ]);
    allow.delete("swarm");
    allow.delete("swarm_direct");
    const restrictCapabilities =
      restrictInheritedCapabilities ||
      base.worker_mcp_allowlist !== undefined ||
      parseEnvMcpAllowlist(process.env.CODEX_SWARM_WORKER_MCP_ALLOWLIST).length > 0;

    const overrides: Record<string, unknown> = {};
    if (failed) {
      // Never synthesize mcp_servers.swarm_direct when absent from config.toml (Codex rejects empty transport).
      overrides["mcp_servers.swarm.enabled"] = false;
    }
    for (const name of Object.keys(base.mcp_servers ?? {})) {
      if (
        name === "swarm" ||
        name === "swarm_direct" ||
        (restrictCapabilities && !allow.has(name))
      ) {
        overrides["mcp_servers." + name + ".enabled"] = false;
      }
    }
    for (const name of Object.keys(base.plugins ?? {})) {
      // Workers already have scoped dynamic tools. Never load the coordinator plugin recursively.
      if (name === "swarm@swarm-local" || (restrictCapabilities && !allow.has(name))) {
        overrides["plugins." + name + ".enabled"] = false;
      }
    }
    if (restrictCapabilities && base.worker_keep_skill_descriptions !== true) {
      overrides["features.omit_skill_descriptions"] = true;
    }
    if (restrictCapabilities) {
      overrides["features.multi_agent"] = false;
      overrides["features.multi_agent_v2"] = false;
    }
    return overrides;
  }

  private async resolveCoordinatorRolloutPath(
    swarm: SwarmRecord,
    coordThreadId: string,
    readWithTurns: { thread?: { path?: string } } | null,
    codexHome?: string
  ): Promise<string | null> {
    const fromFullRead = readWithTurns?.thread?.path?.trim();
    if (fromFullRead) return fromFullRead;

    const metaRead = await this.appServer
      .request<{ thread?: { path?: string } }>("thread/read", {
        threadId: coordThreadId,
        includeTurns: false
      })
      .catch(() => null);
    const fromMetaRead = metaRead?.thread?.path?.trim();
    if (fromMetaRead) return fromMetaRead;

    const listRes = await this.appServer
      .request<{ data?: Array<{ id: string; path?: string }> }>("thread/list", {
        cwd: swarm.cwd,
        archived: false,
        sourceKinds: [...COORDINATOR_THREAD_SOURCE_KINDS],
        sortKey: "updated_at",
        limit: 15
      })
      .catch(() => ({ data: [] }));
    const listedPath = (listRes.data ?? []).find((t) => t.id === coordThreadId)?.path?.trim();
    if (listedPath) return listedPath;

    const resolvedCodexHome =
      codexHome?.trim() || process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
    return findRolloutFileByThreadId(resolvedCodexHome, coordThreadId);
  }

  public async resolveSkillInputs(
    workspacePath: string,
    requestedSkills: readonly string[]
  ): Promise<Array<{ type: "skill"; name: string; path: string }>> {
    if (requestedSkills.length === 0) return [];
    let cached = this.skillCache.get(workspacePath);
    if (!cached) {
      cached = this.appServer
        .request<SkillsListResponse>("skills/list", { cwds: [workspacePath] })
        .then((res) => res?.data?.[0]?.skills ?? []);
      this.skillCache.set(workspacePath, cached);
    }
    let available: SkillMetadataEntry[];
    try {
      available = await cached;
    } catch {
      if (this.skillCache.get(workspacePath) === cached) {
        this.skillCache.delete(workspacePath);
      }
      return [];
    }
    const byName = new Map<string, SkillMetadataEntry>();
    for (const entry of available) {
      if (entry?.name && entry?.path && !byName.has(entry.name.toLowerCase())) {
        byName.set(entry.name.toLowerCase(), entry);
      }
    }
    const resolved: Array<{ type: "skill"; name: string; path: string }> = [];
    for (const rawName of requestedSkills) {
      const match = byName.get(rawName.trim().toLowerCase());
      if (match) {
        resolved.push({ type: "skill", name: match.name, path: match.path });
      }
    }
    return resolved;
  }

  public async applyOwnedPathsSandbox(
    threadId: string,
    sandboxMode: SandboxMode,
    workspacePath: string,
    ownedPaths: readonly string[],
    checkedRoots?: () => string[],
    runtimeRoots?: string[]
  ): Promise<void> {
    if (sandboxMode === "danger-full-access") return;
    if (sandboxMode === "read-only") {
      await this.appServer.request("thread/settings/update", {
        threadId,
        sandboxPolicy: { type: "readOnly", networkAccess: true }
      });
      return;
    }

    const trimmedWorkspace = workspacePath?.trim();
    if (!trimmedWorkspace) {
      throw new SwarmError(
        "INVALID_NAME",
        `Could not resolve writable roots: workspace path is empty.`,
        { workspacePath, ownedPaths: [...ownedPaths] }
      );
    }

    const escapingPatterns = ownedPaths.filter((pattern) => hasPathTraversal(pattern));
    if (escapingPatterns.length > 0) {
      throw new SwarmError(
        "INVALID_NAME",
        `Invalid owned_paths pattern(s) escaping workspace "${trimmedWorkspace}": ${escapingPatterns.join(", ")}.`,
        { workspacePath: trimmedWorkspace, invalidPatterns: escapingPatterns }
      );
    }

    // deriveOwnedWritableRoots intentionally returns null for root-level files (e.g. README.md),
    // or leading wildcards (*.md); fall back to workspacePath
    // while WorkspaceOps.auditTurn enforces exact file-level owned_paths patterns.
    const writableRoots = checkedRoots?.() ?? deriveOwnedWritableRoots(trimmedWorkspace, ownedPaths)
      ?? [canonicalizePath(trimmedWorkspace)];
    // writableRoots alone adds to the default cwd. A narrow lease must also
    // replace the thread's runtime workspace roots before the first turn.
    if (checkedRoots && !writableRoots.includes(trimmedWorkspace) &&
        (!Array.isArray(runtimeRoots) || runtimeRoots.length !== writableRoots.length ||
         !writableRoots.every(root => runtimeRoots.some(p => typeof p === "string" &&
           path.isAbsolute(p) && path.relative(root, p) === "")))) {
      throw new OwnedDirectoryError(trimmedWorkspace,
        "Codex did not confirm the requested runtimeWorkspaceRoots. Update the host before retrying.");
    }

    await this.appServer.request("thread/settings/update", {
      threadId,
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots,
        networkAccess: true,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false
      }
    });
  }

  public async updateModelInPlace(member: MemberRecord): Promise<SettingsReceipt> {
    const { threadId, activeTurnId } = member;
    if (!threadId) throw new SwarmError("MEMBER_NOT_FOUND", "成员没有已绑定的会话");
    this.receipts.delete(memberAllowlistKey(member.swarmId, member.instanceId));
    const fields = turnSettings(member);
    if (activeTurnId) {
      const result = await this.appServer.request<{status: string}>("turn/settings/update", {
        threadId, turnId: activeTurnId, ...fields
      });
      if (result?.status !== "applied")
        throw new SwarmError("APP_SERVER_RPC_ERROR", "当前回合未接受设置：" + (result?.status ?? "unknown"));
      // This response confirms publication to the running turn, not inference
      // telemetry. Later turns carry the same choice via turn/start.
      return this.record(member, {
        source: "turn/settings/update", status: "applied",
        requested: { model: member.model, effort: member.effort, service_tier: member.serviceTier ?? null }
      });
    }
    let settings: HostSettings | undefined;
    let notify!: () => void;
    const received = new Promise<void>(resolve => { notify = resolve; });
    const off = this.appServer.onNotification(n => {
      if (n.method === "thread/settings/updated" && n.params.threadId === threadId) {
        settings = n.params.threadSettings;
        notify();
      }
    });
    try {
      await this.appServer.request("thread/settings/update", {threadId, ...fields});
      // The RPC returns {}. The settings notification may follow the reply;
      // an idempotent update may emit none. thread/read alone lacks speed.
      if (!settings) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([received, new Promise<void>(resolve => { timer = setTimeout(resolve, 500); })]);
        } finally {
          clearTimeout(timer);
        }
      }
      if (!settings) {
        const read = await this.appServer.request<{thread?: HostSettings & {id: string}}>(
          "thread/read", {threadId, includeTurns: false}
        ).catch(() => null);
        if (!settings && read?.thread?.id === threadId) settings = read.thread;
      }
      return this.record(member, checkSettings(member, "thread/settings/update", settings));
    } finally {
      off();
    }
  }

  public async resume(
    swarm: SwarmRecord,
    member: MemberRecord,
    overrides?: { model?: string; modelProvider?: string | null }
  ): Promise<void> {
    if (!member.threadId) return;
    if (member.sandboxMode !== "danger-full-access") await this.prepareWindowsSandbox();
    const checkedRoots = await prepareOwnedDirectories(member.sandboxMode, member.workspacePath, member.ownedPaths);
    const devInstructions = buildWorkerDeveloperInstructions();
    const model = overrides?.model ?? member.model;
    const modelProvider =
      overrides && "modelProvider" in overrides ? overrides.modelProvider : member.modelProvider;
    const memberAllowlist =
      member.mcpAllowlist ??
      this.memberMcpAllowlists.get(memberAllowlistKey(swarm.swarmId, member.instanceId));
    const restrictInheritedCapabilities = memberAllowlist !== undefined;

    const result = await this.appServer.request<HostSettings & { runtimeWorkspaceRoots?: string[] }>("thread/resume", {
      threadId: member.threadId,
      cwd: member.workspacePath,
      model,
      modelProvider: modelProvider ?? undefined,
      sandbox: member.sandboxMode,
      approvalPolicy: "never",
      developerInstructions: devInstructions,
      serviceTier: member.serviceTier ?? undefined,
      config: await this.workerConfig(member, memberAllowlist, restrictInheritedCapabilities),
      ...(checkedRoots ? { runtimeWorkspaceRoots: checkedRoots() } : {}),
      excludeTurns: true
    });
    const key = memberAllowlistKey(member.swarmId, member.instanceId);
    this.receipts.delete(key);
    this.configuredWorkers.delete(key);
    try {
      const receipt = checkSettings({ ...member, model }, "thread/resume", result);
      await this.applyOwnedPathsSandbox(
        member.threadId, member.sandboxMode, member.workspacePath, member.ownedPaths,
        checkedRoots, result.runtimeWorkspaceRoots
      );
      this.record(member, receipt);
    } catch (error) {
      // The host loaded the thread, but we cannot safely start a turn on it.
      await this.appServer.request("thread/unsubscribe", { threadId: member.threadId }).catch(() => undefined);
      throw error;
    }
  }

  private async loadCoordinatorHistoryItems(
    swarm: SwarmRecord,
    coordThreadId: string,
    codexHome?: string
  ): Promise<Array<Record<string, unknown>>> {
    const cacheKey = `${coordThreadId}:${codexHome ?? ""}`;
    const now = Date.now();
    const existing = this.coordinatorHistoryInFlight.get(cacheKey);
    if (existing && existing.expiresAtMs > now) {
      return existing.promise;
    }
    const promise = (async (): Promise<Array<Record<string, unknown>>> => {
      const turnsRes = await this.appServer
        .request<ThreadTurnsListResponse>("thread/turns/list", {
          threadId: coordThreadId,
          limit: 10
        })
        .catch(() => ({ data: [] }));
      const listedTurns = turnsRes.data ?? [];

      const readRes = await this.appServer
        .request<{ thread?: { path?: string; turns?: unknown[] } }>("thread/read", {
          threadId: coordThreadId,
          includeTurns: true
        })
        .catch(() => null);
      let historyItems = extractInjectableHistoryItems(readRes, {
        includeInProgressUserMessages: true
      });
      if (historyItems.length === 0 && listedTurns.length > 0) {
        // thread/turns/list returns newest-first by default; reverse to preserve chronological order.
        historyItems = extractInjectableHistoryItems(
          { thread: { turns: [...listedTurns].reverse() } },
          { includeInProgressUserMessages: true }
        );
      }
      if (historyItems.length === 0) {
        const rolloutPath = await this.resolveCoordinatorRolloutPath(
          swarm,
          coordThreadId,
          readRes,
          codexHome
        );
        if (rolloutPath) {
          const userTexts = extractUserMessagesFromRolloutFile(rolloutPath);
          historyItems = capInjectableHistoryItems(
            userTexts.map((text) => ({
              type: "message",
              role: "user",
              content: [{ type: "input_text", text }]
            }))
          );
        }
      }
      return historyItems;
    })();
    const entry = { promise, expiresAtMs: now + 2_000 };
    this.coordinatorHistoryInFlight.set(cacheKey, entry);
    try {
      const items = await promise;
      if (items.length === 0 && this.coordinatorHistoryInFlight.get(cacheKey) === entry) {
        this.coordinatorHistoryInFlight.delete(cacheKey);
      }
      return items;
    } catch (err) {
      if (this.coordinatorHistoryInFlight.get(cacheKey) === entry) {
        this.coordinatorHistoryInFlight.delete(cacheKey);
      }
      throw err;
    }
  }

  private isNoRolloutError(error: unknown, threadId: string): boolean {
    if (isSwarmError(error)) {
      const rpcMsg = typeof error.details.rpcMessage === "string" ? error.details.rpcMessage : "";
      if (
        error.details.rpcCode === -32600 &&
        (rpcMsg === `no rollout found for thread id ${threadId}` || /no rollout found/i.test(rpcMsg))
      ) {
        return true;
      }
    }
    const msg = error instanceof Error ? error.message : String(error);
    return msg.includes(`no rollout found for thread id ${threadId}`);
  }

  private async getWorkerTemplate(
    swarm: SwarmRecord,
    model?: string,
    modelProvider?: string | null,
    forceRecreate = false
  ): Promise<string> {
    if (!forceRecreate) {
      const saved = this.store.getSwarm(swarm.swarmId)?.workerTemplateThreadId;
      if (saved) return saved;
    }
    const pendingKey = forceRecreate ? `${swarm.swarmId}:recreate` : swarm.swarmId;
    const pending = this.workerTemplateStarts.get(pendingKey);
    if (pending) return pending;

    const start = this.createWorkerTemplate(swarm, model, modelProvider, forceRecreate);
    this.workerTemplateStarts.set(pendingKey, start);
    try {
      return await start;
    } finally {
      this.workerTemplateStarts.delete(pendingKey);
    }
  }

  private async createWorkerTemplate(
    swarm: SwarmRecord,
    model?: string,
    modelProvider?: string | null,
    forceRecreate = false
  ): Promise<string> {
    const { thread } = await this.appServer.request<{ thread: { id: string } }>("thread/start", {
      cwd: swarm.cwd,
      model: model || undefined,
      modelProvider: modelProvider ?? undefined,
      sandbox: "read-only",
      approvalPolicy: "never",
      config: await this.config([], true),
      dynamicTools: WORKER_DYNAMIC_TOOLS,
      ephemeral: false,
      historyMode: "paginated"
    });

    try {
      // A template needs a rollout for forking. A developer item leaves its chat preview empty.
      await this.appServer.request("thread/inject_items", {
        threadId: thread.id,
        items: [{
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "Codex Swarm worker template." }]
        }]
      });
      return this.store.setWorkerTemplateThread(swarm.swarmId, thread.id, forceRecreate);
    } finally {
      const saved = this.store.getSwarm(swarm.swarmId)?.workerTemplateThreadId;
      await this.appServer.request("thread/unsubscribe", { threadId: thread.id }).catch(() => undefined);
      if (saved !== thread.id) {
        await this.appServer.request("thread/delete", { threadId: thread.id }).catch(() => undefined);
      }
    }
  }

  public async spawnOrFork(params: {
    base?: ConfigSnapshot;
    swarm: SwarmRecord;
    forkSource?: string;
    cwd: string;
    model: string;
    modelProvider: string | null;
    sandbox: SandboxMode;
    developerInstructions: string;
    member: MemberRecord;
    mcpAllowlist?: string[];
    codexHome?: string;
  }): Promise<{ threadId: string }> {
    if (params.sandbox !== "danger-full-access") await this.prepareWindowsSandbox();
    const checkedRoots = await prepareOwnedDirectories(params.sandbox, params.cwd, params.member.ownedPaths);
    const restrictInheritedCapabilities = params.mcpAllowlist !== undefined;
    const normalizedAllowlist = normalizeMcpAllowlist(params.mcpAllowlist);
    if (params.mcpAllowlist !== undefined) {
      this.memberMcpAllowlists.set(
        memberAllowlistKey(params.swarm.swarmId, params.member.instanceId),
        normalizedAllowlist
      );
    } else {
      this.memberMcpAllowlists.delete(
        memberAllowlistKey(params.swarm.swarmId, params.member.instanceId)
      );
    }

    const commonOverrides = {
      cwd: params.cwd,
      model: params.model,
      modelProvider: params.modelProvider ?? undefined,
      sandbox: params.sandbox,
      approvalPolicy: "never" as const,
      developerInstructions: params.developerInstructions,
      serviceTier: params.member.serviceTier ?? undefined,
      config: await this.workerConfig(params.member, normalizedAllowlist, restrictInheritedCapabilities, params.base)
    };

    let sourceThreadId: string;
    let lastTurnId: string | undefined;
    let historyItems: Array<Record<string, unknown>> = [];
    let usedTemplate = false;
    if (params.forkSource && params.forkSource !== COORDINATOR_LOGICAL_NAME) {
      // A sibling fork can also inherit the swarm tools from its source worker.
      const source = this.store.resolveMemberRef(params.swarm.swarmId, params.forkSource);
      if (!source?.threadId) {
        throw new SwarmError(
          "MEMBER_NOT_FOUND",
          `Fork source member "${params.forkSource}" not found.`,
          { fork: params.forkSource }
        );
      }
      sourceThreadId = source.threadId;
      if (source.activeTurnId !== null) {
        if (!source.lastCompletedTurnId) {
          throw new SwarmError(
            "FORK_SOURCE_NO_COMPLETED_TURN",
            `Worker "${source.logicalName}" is still in its first turn and has no completed turn to fork from.`,
            { instanceId: source.instanceId }
          );
        }
        lastTurnId = source.lastCompletedTurnId;
      }
    } else {
      if (params.forkSource === COORDINATOR_LOGICAL_NAME) {
        const coordinatorThreadId = await this.resolveCoordinatorThreadId(params.swarm);
        historyItems = await this.loadCoordinatorHistoryItems(params.swarm, coordinatorThreadId, params.codexHome);
        if (historyItems.length === 0) {
          throw new SwarmError(
            "FORK_SOURCE_NO_COMPLETED_TURN",
            "Coordinator has no completed turn or injectable user message in RPC or rollout history yet to fork from."
          );
        }
      }
      usedTemplate = true;
      sourceThreadId = await this.getWorkerTemplate(params.swarm, params.model, params.modelProvider);
    }

    const forkFromSource = (threadId: string) =>
      this.appServer.request<HostSettings & {
        runtimeWorkspaceRoots?: string[];
        thread: { id: string; attachedToThreadId: string | null };
      }>("thread/fork", {
        threadId,
        lastTurnId,
        excludeTurns: true,
        attachToSource: true,
        ...commonOverrides,
        ...(checkedRoots ? { runtimeWorkspaceRoots: checkedRoots() } : {})
      });

    let forkResult: Awaited<ReturnType<typeof forkFromSource>>;
    try {
      forkResult = await forkFromSource(sourceThreadId);
    } catch (error) {
      if (usedTemplate && this.isNoRolloutError(error, sourceThreadId)) {
        sourceThreadId = await this.getWorkerTemplate(
          params.swarm,
          params.model,
          params.modelProvider,
          true
        );
        forkResult = await forkFromSource(sourceThreadId);
      } else {
        throw error;
      }
    }
    const { thread } = forkResult;
    try {
      if (thread.attachedToThreadId !== sourceThreadId) {
        throw new SwarmError(
          "APP_SERVER_RPC_ERROR",
          "This Codex app-server did not create a hidden attached worker chat."
        );
      }
      const receipt = checkSettings(params.member, "thread/fork", forkResult);
      if (historyItems.length > 0) {
        try {
          await this.appServer.request("thread/inject_items", {
            threadId: thread.id,
            items: historyItems
          });
        } catch (error) {
          const cause = error instanceof Error ? error.message : String(error);
          throw new SwarmError(
            "APP_SERVER_RPC_ERROR",
            `Failed to inject coordinator history items (FORK_INJECT_FAILED): ${cause}`,
            {
              reason: "FORK_INJECT_FAILED",
              stage: "thread/inject_items",
              coordinatorThreadId: params.swarm.coordinatorThreadId ??
                this.store.getSwarm(params.swarm.swarmId)?.coordinatorThreadId,
              targetThreadId: thread.id,
              itemCount: historyItems.length
            }
          );
        }
      }
      await this.applyOwnedPathsSandbox(thread.id, params.sandbox, params.cwd, params.member.ownedPaths,
        checkedRoots, forkResult.runtimeWorkspaceRoots);
      this.record(params.member, receipt);
      return { threadId: thread.id };
    } catch (error) {
      await this.appServer.request("thread/unsubscribe", { threadId: thread.id }).catch(() => undefined);
      await this.appServer.request("thread/delete", { threadId: thread.id }).catch(() => undefined);
      throw error;
    }
  }
}
