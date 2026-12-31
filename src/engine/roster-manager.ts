import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  COORDINATOR_INSTANCE_ID,
  COORDINATOR_LOGICAL_NAME,
  MAIN_CHANNEL_NAME,
  inferDefaultSandboxMode,
  validateLogicalMemberName
} from "../shared/constants.js";
import type {
  CallerContext,
  ChannelOp,
  EffortLevel,
  IAppServerClient,
  IMentionRouter,
  IWorkspaceManager,
  MemberRecord,
  SandboxMode,
  SwarmAddOutput,
  SwarmAddedMemberView,
  SwarmBindOutput,
  SwarmChannelOutput,
  SwarmChannelStatusView,
  SwarmErrorCode,
  SwarmKillOutput,
  SwarmMemberStatusView,
  SwarmMergeOutput,
  SwarmModelUpdateOutput,
  SwarmModelsOutput,
  SwarmRecord,
  SwarmSseEvent,
  SwarmStatusOutput,
  SwarmTitleOutput,
  SwarmToolInput,
  WorkspaceMode
} from "../shared/contracts.js";
import type { ThreadSourceKind } from "../protocol/types.js";
import { SwarmError, isSwarmError } from "../shared/errors.js";
import {
  boundGitRoot,
  canonicalizePath,
  findOverlappingOwnedPaths,
  normalizeOwnedPattern
} from "../shared/paths.js";
import { type SwarmStore, toWebMessageView } from "../store/swarm-store.js";
import { QUOTA_ERROR_CODES, type TurnDriver } from "./turn-driver.js";
import type { WakeupScheduler } from "./wakeup-scheduler.js";
import {
  buildWorkerAssignmentHeader,
  buildWorkerDeveloperInstructions,
  type WorkerTransport
} from "./worker-transport.js";
import type { WorkspaceOps } from "./workspace-ops.js";
import { OwnedDirectoryError } from "./owned-directories.js";
import { modelCatalog, settingsResolver, speedName, turnSettings } from "./model-settings.js";

const COORDINATOR_THREAD_SOURCE_KINDS: readonly ThreadSourceKind[] = [
  "cli",
  "vscode",
  "exec",
  "appServer"
];

type Recipients = ReturnType<IMentionRouter["resolveRecipients"]>;

interface WorkerStartFailure {
  name: string;
  stage: "spawn" | "turn_start";
  error_code: string;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * Reads ONLY top-level `model` and `model_provider` keys from config.toml (before any [table] header)
 * without requiring an external TOML parser dependency.
 */
function readTopLevelCodexConfigModel(codexHome?: string): {
  model: string | null;
  modelProvider: string | null;
} {
  const dir = codexHome?.trim() || process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  const configPath = path.join(dir, "config.toml");
  if (!fs.existsSync(configPath)) return { model: null, modelProvider: null };
  let model: string | null = null;
  let modelProvider: string | null = null;
  try {
    const lines = fs.readFileSync(configPath, "utf8").split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("[")) break; // Reached first [table] section
      const m = /^([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line);
      if (!m) continue;
      const key = m[1];
      const val = (m[2] ?? m[3] ?? "").trim();
      if (key === "model" && val) model = val;
      if (key === "model_provider" && val) modelProvider = val;
    }
  } catch {
    return { model: null, modelProvider: null };
  }
  return { model, modelProvider };
}

export interface RosterManagerDeps {
  store: SwarmStore;
  appServer: IAppServerClient;
  workspaces: IWorkspaceManager;
  workspaceOps: WorkspaceOps;
  workerTransport: WorkerTransport;
  wakeups: WakeupScheduler;
  turnDriver: TurnDriver;
  codexHome?: string;
  defaultModelFallback: string;
  batchTurnStaggerMs?: number;
  getBoardUrl: (swarmId: string) => string;
  onSwarmActivated?: (swarmId: string) => void;
  emitSse: (event: SwarmSseEvent) => void;
  emitMemberUpdated: (member: MemberRecord) => void;
}

export class RosterManager {
  private readonly rosterOperations = new Map<string, Promise<void>>();
  private readonly coordThreadLookups = new Map<string, Promise<string>>();
  private readonly batchCoordThreadLookups = new Set<string>();

  public constructor(private readonly deps: RosterManagerDeps) {}

  private async withRosterLock<T>(swarmId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.rosterOperations.get(swarmId);
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.rosterOperations.set(swarmId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.rosterOperations.get(swarmId) === current) this.rosterOperations.delete(swarmId);
    }
  }

  public buildChannelViews(swarmId: string): SwarmChannelStatusView[] {
    return this.deps.store.listChannels(swarmId).map((c) => ({
      name: c.channelName,
      topic: c.topic,
      archived: c.archived,
      subscriber_count: c.subscriberCount
    }));
  }

  public toMemberStatusView(m: MemberRecord, includeWakeDetails: boolean, web = false): SwarmMemberStatusView {
    const view: SwarmMemberStatusView = {
      instance_id: m.instanceId,
      name: m.logicalName,
      generation: m.generation,
      role: m.role,
      parent: m.parentInstanceId,
      model: m.model,
      model_provider: m.modelProvider,
      effort: m.effort,
      speed: speedName(m.serviceTier),
      service_tier: m.serviceTier,
      speed_multiplier: m.speedMultiplier,
      settings: this.deps.workerTransport.receipt(m),
      state: m.phase === "KILLED" ? "killed" : m.runState,
      sandbox: m.sandboxMode,
      windows_sandbox_request: this.deps.workerTransport.windowsRequest(m),
      workspace_mode: m.workspaceMode,
      workspace_path: m.workspacePath,
      owned_paths: m.ownedPaths,
      channels: m.channels,
      compaction_count: m.compactionCount,
      last_read_seq: m.lastReadSeq,
      last_post_seq: m.lastPostSeq,
      last_error_code: m.lastErrorCode,
      last_error_message: m.lastErrorMessage,
      last_delivered_seq: m.lastDeliveredSeq,
      git_branch: m.gitBranch,
      skills: m.skills,
      thread_id: m.threadId,
      active_turn_started_at_ms:
        m.phase === "RUNNING" && m.runState === "working" && m.activeTurnId !== null
          ? m.updatedAtMs
          : null
    };
    if (includeWakeDetails) {
      view.wake_mode = m.wakeMode;
      view.wait_since = m.waitSince;
    }
    if (web) {
      if (m.joinedAfterSeq != null) view.joined_after_seq = m.joinedAfterSeq;
      else view.created_at_ms = m.createdAtMs;
      if (m.leftAfterSeq != null) view.left_after_seq = m.leftAfterSeq;
      else if (m.phase === "KILLED") view.last_updated_at_ms = m.updatedAtMs;
    }
    return view;
  }

  public buildSwarmStatusOutput(swarm: SwarmRecord, includeWakeDetails: boolean, web = false): SwarmStatusOutput {
    const freshSwarm = this.deps.store.getSwarm(swarm.swarmId) ?? swarm;
    const members = this.deps.store
      .listMembers(freshSwarm.swarmId, { includeKilled: true })
      .map((m) => this.toMemberStatusView(m, includeWakeDetails, web));
    return {
      swarm_id: freshSwarm.swarmId,
      swarm_status: freshSwarm.status,
      ...(freshSwarm.binding ? { binding: freshSwarm.binding } : {}),
      title: freshSwarm.title,
      board_url: this.deps.getBoardUrl(freshSwarm.swarmId),
      head_seq: freshSwarm.headSeq,
      channels: this.buildChannelViews(freshSwarm.swarmId),
      members
    };
  }

  public async resolveCoordinatorThreadId(swarm: SwarmRecord): Promise<string> {
    const storedId = swarm.coordinatorThreadId ?? this.deps.store.getSwarm(swarm.swarmId)?.coordinatorThreadId;
    if (storedId) return storedId;

    const existing = this.coordThreadLookups.get(swarm.swarmId);
    if (existing) return existing;

    const lookup = (async (): Promise<string> => {
      const listRes = await this.deps.appServer
        .request<{ data?: Array<{ id: string }> }>("thread/list", {
          cwd: swarm.cwd,
          archived: false,
          sourceKinds: [...COORDINATOR_THREAD_SOURCE_KINDS],
          sortKey: "updated_at",
          limit: 15
        })
        .catch(() => ({ data: [] }));

      const knownWorkerIds = this.collectKnownSwarmThreadIds(swarm.swarmId);
      const match = (listRes.data ?? []).find((t) => !knownWorkerIds.has(t.id));
      if (!match) {
        throw new SwarmError(
          "COORDINATOR_THREAD_UNRESOLVED",
          "Could not resolve coordinator threadId; set CODEX_THREAD_ID or complete at least one coordinator turn."
        );
      }
      this.deps.store.setCoordinatorThread(swarm.swarmId, match.id);
      return match.id;
    })();

    lookup.catch(() => undefined);
    this.coordThreadLookups.set(swarm.swarmId, lookup);
    if (!this.batchCoordThreadLookups.has(swarm.swarmId)) {
      void lookup.then(
        () => {
          if (this.coordThreadLookups.get(swarm.swarmId) === lookup) {
            this.coordThreadLookups.delete(swarm.swarmId);
          }
        },
        () => {
          if (this.coordThreadLookups.get(swarm.swarmId) === lookup) {
            this.coordThreadLookups.delete(swarm.swarmId);
          }
        }
      );
    }
    return lookup;
  }

  private collectKnownSwarmThreadIds(excludeSwarmId?: string): Set<string> {
    const ids = new Set<string>();
    for (const s of this.deps.store.listSwarms(true)) {
      if (s.workerTemplateThreadId) ids.add(s.workerTemplateThreadId);
      if (s.swarmId !== excludeSwarmId && s.status === "ACTIVE" && s.coordinatorThreadId) {
        ids.add(s.coordinatorThreadId);
      }
      for (const m of this.deps.store.listMembers(s.swarmId, { includeKilled: true })) {
        if (m.role === "worker" && m.threadId) ids.add(m.threadId);
      }
    }
    return ids;
  }

  public async resolveDefaultModel(
    canonCwd?: string,
    codexThreadId?: string | null
  ): Promise<{ model: string; modelProvider: string | null }> {
    if (codexThreadId && codexThreadId.trim().length > 0) {
      const readRes = await this.deps.appServer
        .request<{ thread?: { model?: string | null; modelProvider?: string | null } }>("thread/read", {
          threadId: codexThreadId.trim(),
          includeTurns: false
        })
        .catch(() => null);
      const threadModel = readRes?.thread?.model?.trim();
      if (threadModel) {
        return { model: threadModel, modelProvider: readRes?.thread?.modelProvider?.trim() || null };
      }
    }

    if (canonCwd && canonCwd.trim().length > 0) {
      const listRes = await this.deps.appServer
        .request<{ data?: Array<{ id: string; model?: string | null; modelProvider?: string | null }> }>(
          "thread/list",
          {
            cwd: canonCwd,
            archived: false,
            sourceKinds: [...COORDINATOR_THREAD_SOURCE_KINDS],
            sortKey: "updated_at",
            limit: 10
          }
        )
        .catch(() => ({ data: [] }));

      const known = this.collectKnownSwarmThreadIds();
      const candidate = (listRes.data ?? []).find((t) => t.id && !known.has(t.id));
      if (candidate) {
        const listedModel = candidate.model?.trim();
        if (listedModel) {
          return { model: listedModel, modelProvider: candidate.modelProvider?.trim() || null };
        }
        const readRes = await this.deps.appServer
          .request<{ thread?: { model?: string | null; modelProvider?: string | null } }>("thread/read", {
            threadId: candidate.id,
            includeTurns: false
          })
          .catch(() => null);
        const readModel = readRes?.thread?.model?.trim();
        if (readModel) {
          return { model: readModel, modelProvider: readRes?.thread?.modelProvider?.trim() || null };
        }
      }
    }

    const configDefaults = readTopLevelCodexConfigModel(this.deps.codexHome);
    if (configDefaults.model) return { model: configDefaults.model, modelProvider: configDefaults.modelProvider };

    const res = await this.deps.appServer
      .request<{ data?: Array<{ id: string; isDefault?: boolean }> }>("model/list", {})
      .catch(() => ({ data: [] }));
    const def = (res.data ?? []).find((m) => m.isDefault);
    return {
      model: def?.id ?? res.data?.[0]?.id ?? this.deps.defaultModelFallback,
      modelProvider: configDefaults.modelProvider
    };
  }

  public async resolveCallerContext(
    caller: CallerContext,
    options: { createIfMissing: boolean; modelHint?: string; modelProviderHint?: string }
  ): Promise<{
    swarm: SwarmRecord | null;
    actorInstanceId: string;
    actorName: string;
    actorMember: MemberRecord | null;
  }> {
    if (caller.role === "worker") {
      const swarm = this.deps.store.getSwarm(caller.swarmId);
      if (!swarm) throw new SwarmError("MEMBER_NOT_FOUND", `Swarm "${caller.swarmId}" does not exist.`);
      const member = this.deps.store.getMemberByInstanceId(caller.swarmId, caller.instanceId);
      if (!member) throw new SwarmError("MEMBER_NOT_FOUND", `Worker "${caller.instanceId}" does not exist.`);
      if (member.phase === "KILLED") throw new SwarmError("MEMBER_KILLED", `Worker "${caller.instanceId}" has been killed.`);
      return { swarm, actorInstanceId: member.instanceId, actorName: member.logicalName, actorMember: member };
    }

    if (caller.role === "user") {
      const swarm = this.deps.store.getSwarm(caller.swarmId);
      if (!swarm) throw new SwarmError("MEMBER_NOT_FOUND", `Swarm "${caller.swarmId}" does not exist.`);
      return { swarm, actorInstanceId: "user", actorName: "user", actorMember: null };
    }

    let swarm = caller.swarmId
      ? this.deps.store.getSwarm(caller.swarmId)
      : this.deps.store.findCoordinatorSwarm(caller, !options.createIfMissing);

    if (swarm && caller.codexThreadId && !swarm.coordinatorThreadId) {
      this.deps.store.setCoordinatorThread(swarm.swarmId, caller.codexThreadId, caller.bridgeSessionId);
      swarm = this.deps.store.getSwarm(swarm.swarmId)!;
    }

    if (!swarm && options.createIfMissing) {
      // Recheck under a per-owner lock: concurrent first calls must create only one team.
      const owner = caller.codexThreadId ? "thread:" + caller.codexThreadId : "bridge:" + caller.bridgeSessionId;
      return this.withRosterLock(owner, async () => {
        const existing = await this.resolveCallerContext(caller, { createIfMissing: false });
        if (existing.swarm?.status === "ACTIVE") return existing;
        // Plugin stdio launches inside the plugin cache. Bind only on creation;
        // shared processes have no project-wide cwd that is safe to inherit.
        let canonCwd = canonicalizePath(caller.cwd);
        if (caller.useThreadWorkspace) {
          if (!caller.codexThreadId) throw new SwarmError("COORDINATOR_THREAD_UNRESOLVED", "Missing host thread ID.");
          const { thread } = await this.deps.appServer.request<{ thread: { id: string; cwd: string } }>(
            "thread/read", { threadId: caller.codexThreadId, includeTurns: false }
          );
          if (thread.id !== caller.codexThreadId || !path.isAbsolute(thread.cwd)) {
            throw new SwarmError("COORDINATOR_THREAD_UNRESOLVED", "Invalid workspace for the current thread.");
          }
          canonCwd = canonicalizePath(thread.cwd);
        }
        const repoRoot = await this.deps.workspaces.detectGitRepoRoot(canonCwd);
        const resolvedDefaults = options.modelHint?.trim()
          ? { model: options.modelHint.trim(), modelProvider: options.modelProviderHint?.trim() || null }
          : await this.resolveDefaultModel(canonCwd, caller.codexThreadId);
        const coordModel = resolvedDefaults.model;
        const coordModelProvider =
          options.modelProviderHint !== undefined
            ? options.modelProviderHint.trim() || null
            : resolvedDefaults.modelProvider;
        const created = this.deps.store.createSwarm({
          swarmId: randomUUID(),
          cwd: canonCwd,
          repoRoot,
          coordinatorModel: coordModel,
          coordinatorModelProvider: coordModelProvider,
          coordinatorThreadId: caller.codexThreadId,
          bridgeSessionId: caller.bridgeSessionId
        });
        this.deps.onSwarmActivated?.(created.swarm.swarmId);
        await this.deps.workspaceOps.refreshBaseline(created.swarm);
        return {
          ...existing,
          swarm: created.swarm,
          actorMember: this.deps.store.getMemberByInstanceId(created.swarm.swarmId, COORDINATOR_INSTANCE_ID)
        };
      });
    }

    const coordMember = swarm
      ? this.deps.store.getMemberByInstanceId(swarm.swarmId, COORDINATOR_INSTANCE_ID)
      : null;
    return {
      swarm,
      actorInstanceId: COORDINATOR_INSTANCE_ID,
      actorName: COORDINATOR_LOGICAL_NAME,
      actorMember: coordMember
    };
  }

  public async handleStatus(caller: CallerContext): Promise<SwarmStatusOutput> {
    const resolved = await this.resolveCallerContext(caller, { createIfMissing: false });
    if (!resolved.swarm) {
      return { swarm_id: "", title: "No active swarm", board_url: "", head_seq: 0, channels: [], members: [] };
    }
    return this.buildSwarmStatusOutput(resolved.swarm, false);
  }

  private async resolveBinding(swarm: SwarmRecord, input: Pick<SwarmToolInput, "repo_path" | "worktree_path" | "workspace_path">) {
    const { workspaces } = this.deps;
    if (!workspaces.resolveBinding) {
      throw new SwarmError("PERMISSION_DENIED", "This workspace provider does not support binding.");
    }
    return workspaces.resolveBinding(swarm, input.repo_path, input.worktree_path, input.workspace_path);
  }

  public async verifyBinding(swarm: SwarmRecord): Promise<void> {
    if (swarm.pendingBinding) throw new SwarmError("PERMISSION_DENIED", "Finish the pending bind before dispatch.", { ...swarm.pendingBinding });
    const binding = swarm.binding;
    if (!binding) return;
    const coordinator = this.deps.store.getMemberByInstanceId(swarm.swarmId, COORDINATOR_INSTANCE_ID);
    if (swarm.repoRoot !== boundGitRoot(binding) || coordinator?.workspacePath !== binding.workspace_path) {
      throw new SwarmError("PERMISSION_DENIED", "The coordinator and bound workspace paths disagree.");
    }
    await this.resolveBinding(swarm, binding.kind === "directory" || binding.checkout_path
      ? { workspace_path: binding.workspace_path }
      : { repo_path: binding.repo_path, worktree_path: binding.workspace_path });
  }

  public async handleBind(caller: CallerContext, input: SwarmToolInput): Promise<SwarmBindOutput> {
    const { store } = this.deps;
    if (caller.role !== "coordinator" || (caller.codexThreadId && store.isStorageChild(caller.codexThreadId))) {
      throw new SwarmError("PERMISSION_DENIED", "Only the coordinator can bind an integration workspace.");
    }
    const requested = input.resume_swarm_id;
    const team = store.findCoordinatorSwarm(caller, !!requested);
    if (!team || (caller.swarmId && caller.swarmId !== team.swarmId) || (requested && team.swarmId !== requested)) {
      throw new SwarmError("MEMBER_NOT_FOUND", "Check status. Bind an active team or name this chat's completed review with resume_swarm_id.");
    }
    const swarmId = team.swarmId;
    const bind = () => this.withRosterLock(swarmId, async (): Promise<SwarmBindOutput> => {
      const swarm = store.getSwarm(swarmId);
      if (!swarm || (swarm.status !== "ACTIVE" && !(requested && swarm.status === "COMPLETED" && !swarm.binding))) {
        throw new SwarmError("MEMBER_NOT_FOUND", "No eligible team for this binding.");
      }
      const resume = requested && !swarm.binding ? caller : undefined;
      if (!swarm.binding) store.assertCanBind(swarmId, resume);
      const binding = await this.resolveBinding(swarm, input);
      if (!swarm.binding) {
        const coordinator = store.bindWorkspace(swarmId, binding, resume);
        this.deps.workspaceOps.resetBaseline(swarmId);
        this.deps.onSwarmActivated?.(swarmId);
        this.deps.emitMemberUpdated(coordinator);
      }
      return { status: "bound", swarm_id: swarmId, ...binding };
    });
    // Resuming a review competes with a new title/add for this chat's one active team.
    const owner = caller.codexThreadId ? "thread:" + caller.codexThreadId : "bridge:" + caller.bridgeSessionId;
    return requested ? this.withRosterLock(owner, bind) : bind();
  }

  public async handleModels(caller: CallerContext, includeHidden: boolean, providerOverride?: string): Promise<SwarmModelsOutput> {
    const resolved = await this.resolveCallerContext(caller, { createIfMissing: false });
    const fallbackModelInfo = resolved.actorMember
      ? { model: resolved.actorMember.model, modelProvider: resolved.actorMember.modelProvider }
      : await this.resolveDefaultModel(
          caller.role === "coordinator" ? canonicalizePath(caller.cwd) : undefined,
          caller.role === "coordinator" ? caller.codexThreadId : null
        );
    const currentModel = fallbackModelInfo.model;

    const provider = providerOverride ?? fallbackModelInfo.modelProvider;
    const models = await modelCatalog(this.deps.appServer, provider, includeHidden);

    const rateRes = await this.deps.appServer
      .request<{
        rateLimits?: {
          primary?: { usedPercent?: number | null; resetsAt?: number | null } | null;
          secondary?: { usedPercent?: number | null; resetsAt?: number | null } | null;
          spendControlReached?: boolean | null;
        } | null;
      }>("account/rateLimits/read", {})
      .catch(() => null);

    const rl = rateRes?.rateLimits ?? null;
    return {
      current_model: currentModel,
      models,
      rate_limits: rl
        ? {
            primary_used_pct: rl.primary?.usedPercent ?? null,
            secondary_used_pct: rl.secondary?.usedPercent ?? null,
            resets_at: rl.primary?.resetsAt ?? rl.secondary?.resetsAt ?? null,
            spend_control_reached: rl.spendControlReached ?? null
          }
        : null
    };
  }

  public async handleTitle(caller: CallerContext, input: SwarmToolInput): Promise<SwarmTitleOutput> {
    if (caller.role === "worker") {
      throw new SwarmError("PERMISSION_DENIED", "Only coordinator or user may set the swarm title or plan.");
    }
    const resolved = await this.resolveCallerContext(caller, {
      createIfMissing: true,
      modelHint: input.model,
      modelProviderHint: input.model_provider
    });
    const swarmId = resolved.swarm!.swarmId;
    this.deps.onSwarmActivated?.(swarmId);

    if (resolved.actorMember && (input.model?.trim() || input.model_provider !== undefined)) {
      const nextModel = input.model?.trim() || resolved.actorMember.model;
      const nextProvider =
        input.model_provider !== undefined
          ? input.model_provider.trim() || null
          : resolved.actorMember.modelProvider;
      if (nextModel !== resolved.actorMember.model || nextProvider !== resolved.actorMember.modelProvider) {
        const updatedCoord = this.deps.store.updateMemberRuntime(swarmId, COORDINATOR_INSTANCE_ID, {
          model: nextModel,
          modelProvider: nextProvider
        });
        this.deps.emitMemberUpdated(updatedCoord);
      }
    }

    const updated = this.deps.store.updateSwarmTitleAndPlan({ swarmId, title: input.title, plan: input.plan });
    this.deps.emitSse({ type: "plan_updated", swarmId: updated.swarmId, title: updated.title, plan: updated.plan });
    return {
      status: "titled",
      swarm_id: updated.swarmId,
      title: updated.title,
      board_url: this.deps.getBoardUrl(updated.swarmId),
      plan_updated: input.plan !== undefined
    };
  }

  public async handleChannel(caller: CallerContext, input: SwarmToolInput): Promise<SwarmChannelOutput> {
    const op: ChannelOp = input.op ?? "list";
    const resolved = await this.resolveCallerContext(caller, { createIfMissing: op === "create" });
    if (!resolved.swarm) {
      return { status: "ok", op, channel: null, control_seq: null, channels: [] };
    }
    const swarm = resolved.swarm;
    if (op === "list") {
      return { status: "ok", op: "list", channel: null, control_seq: null, channels: this.buildChannelViews(swarm.swarmId) };
    }

    const channelName = input.channel?.trim();
    if (!channelName) {
      throw new SwarmError("INVALID_NAME", `Channel name is required for channel op "${op}".`);
    }

    const emitChannelChange = (controlSeq: number): SwarmChannelStatusView[] => {
      const channels = this.buildChannelViews(swarm.swarmId);
      const controlMsg = this.deps.store.getMessagesBySeqs(swarm.swarmId, [controlSeq])[0];
      if (controlMsg) {
        this.deps.emitSse({
          type: "message_posted",
          swarmId: swarm.swarmId,
          message: toWebMessageView(controlMsg)
        });
      }
      this.deps.emitSse({
        type: "channels_updated",
        swarmId: swarm.swarmId,
        channels
      });
      return channels;
    };

    if (op === "create") {
      const existed = this.deps.store.getChannel(swarm.swarmId, channelName) !== null;
      const created = this.deps.store.createChannel({
        swarmId: swarm.swarmId,
        channelName,
        topic: input.topic,
        actorInstanceId: resolved.actorInstanceId,
        actorName: resolved.actorName
      });
      const channels = existed
        ? this.buildChannelViews(swarm.swarmId)
        : emitChannelChange(created.controlSeq);
      return {
        status: "ok",
        op: "create",
        channel: created.channel.channelName,
        control_seq: created.controlSeq,
        channels
      };
    }

    if (op === "archive") {
      const ch = this.deps.store.getChannel(swarm.swarmId, channelName);
      if (!ch) throw new SwarmError("CHANNEL_NOT_FOUND", `Channel "${channelName}" does not exist.`, { channel: channelName });
      if (
        caller.role === "worker" &&
        ch.createdBy !== caller.instanceId &&
        !this.deps.store.isAncestorOf(swarm.swarmId, caller.instanceId, ch.createdBy)
      ) {
        throw new SwarmError(
          "PERMISSION_DENIED",
          `Worker "${caller.logicalName}" cannot archive channel "#${channelName}" created by another member.`
        );
      }
      const wasArchived = ch.archived;
      const res = this.deps.store.archiveChannel({
        swarmId: swarm.swarmId,
        channelName,
        actorInstanceId: resolved.actorInstanceId,
        actorName: resolved.actorName
      });
      const channels = wasArchived
        ? this.buildChannelViews(swarm.swarmId)
        : emitChannelChange(res.controlSeq);
      return { status: "ok", op: "archive", channel: channelName, control_seq: res.controlSeq, channels };
    }

    const targetName = input.name?.trim() || resolved.actorName;
    const targetMember =
      targetName === COORDINATOR_LOGICAL_NAME
        ? this.deps.store.getMemberByInstanceId(swarm.swarmId, COORDINATOR_INSTANCE_ID)
        : this.deps.store.getActiveMemberByName(swarm.swarmId, targetName);
    if (!targetMember) {
      throw new SwarmError("MEMBER_NOT_FOUND", `Active member "${targetName}" not found.`, { name: targetName });
    }
    if (
      caller.role === "worker" &&
      targetMember.instanceId !== caller.instanceId &&
      !this.deps.store.isAncestorOf(swarm.swarmId, caller.instanceId, targetMember.instanceId)
    ) {
      throw new SwarmError(
        "PERMISSION_DENIED",
        `Worker "${caller.logicalName}" may only subscribe/unsubscribe itself or its own helper descendants.`
      );
    }

    const subRes =
      op === "subscribe"
        ? this.deps.store.subscribeChannel({
            swarmId: swarm.swarmId,
            channelName,
            actorInstanceId: resolved.actorInstanceId,
            actorName: resolved.actorName,
            targetInstanceId: targetMember.instanceId
          })
        : this.deps.store.unsubscribeChannel({
            swarmId: swarm.swarmId,
            channelName,
            actorInstanceId: resolved.actorInstanceId,
            actorName: resolved.actorName,
            targetInstanceId: targetMember.instanceId
          });

    const refreshed = this.deps.store.getMemberByInstanceId(swarm.swarmId, targetMember.instanceId);
    if (refreshed) this.deps.emitMemberUpdated(refreshed);
    const channels = emitChannelChange(subRes.controlSeq);
    return { status: "ok", op, channel: channelName, control_seq: subRes.controlSeq, channels };
  }

  public async handleAdd(caller: CallerContext, input: SwarmToolInput): Promise<SwarmAddOutput> {
    if (caller.role === "user") {
      throw new SwarmError("PERMISSION_DENIED", "Workers must be added by coordinator or a parent worker.");
    }

    interface ResolvedAddSpec {
      logicalName: string;
      briefText: string;
      forkSource?: string;
      workspaceMode?: WorkspaceMode;
      sandbox?: SandboxMode;
      ownedPaths?: string[];
      channels?: string[];
      skills?: string[];
      mcpAllowlist?: string[];
      model?: string;
      modelProvider?: string;
      effort?: EffortLevel;
      speed?: string;
    }

    let specs: ResolvedAddSpec[];
    if (input.members && input.members.length > 0) {
      if (input.name !== undefined || input.n !== undefined || input.tasks !== undefined) {
        throw new SwarmError("INVALID_NAME", "Parameter 'members' is mutually exclusive with 'name', 'n', and 'tasks'.");
      }
      if (input.members.length > 16) {
        throw new SwarmError("INVALID_NAME", "members length must be between 1 and 16.");
      }
      const seenNames = new Set<string>();
      specs = input.members.map((m) => {
        const logicalName = m.name?.trim();
        if (!logicalName) throw new SwarmError("INVALID_NAME", "Each member in 'members' requires a non-empty name.");
        validateLogicalMemberName(logicalName);
        if (seenNames.has(logicalName)) {
          throw new SwarmError("NAME_ALREADY_ACTIVE", `Duplicate member name "${logicalName}" in batch add.`, { name: logicalName });
        }
        seenNames.add(logicalName);
        const briefText = m.brief?.trim();
        if (!briefText) throw new SwarmError("INVALID_NAME", `Member "${logicalName}" in 'members' requires a non-empty brief.`);
        return {
          logicalName,
          briefText,
          forkSource: m.fork?.trim() || undefined,
          workspaceMode: m.workspace,
          sandbox: m.sandbox,
          ownedPaths: m.owned_paths,
          channels: m.channels,
          skills: m.skills,
          mcpAllowlist: m.mcp_allowlist,
          model: m.model?.trim() || undefined,
          modelProvider: m.model_provider,
          effort: m.effort,
          speed: m.speed
        };
      });
    } else {
      const baseName = input.name?.trim();
      if (!baseName) throw new SwarmError("INVALID_NAME", "Worker name is required for swarm add.");
      const sharedBrief = input.brief?.trim();
      if (!sharedBrief) throw new SwarmError("INVALID_NAME", "Worker brief is required for swarm add.");
      if (input.n !== undefined && input.tasks !== undefined) {
        throw new SwarmError("INVALID_NAME", "Specify at most one of n or tasks on swarm add.");
      }

      if (input.tasks && input.tasks.length > 0) {
        if (input.tasks.length > 16) throw new SwarmError("INVALID_NAME", "tasks length must be <= 16.");
        specs = input.tasks.map((slice, idx) => {
          const logicalName = `${baseName}-${idx + 1}`;
          validateLogicalMemberName(logicalName);
          return {
            logicalName,
            briefText: `${sharedBrief}\n\nAssigned slice (${idx + 1}/${input.tasks!.length}): ${slice}`
          };
        });
      } else if (input.n !== undefined && input.n > 1) {
        if (!Number.isInteger(input.n) || input.n > 16) {
          throw new SwarmError("INVALID_NAME", "n must be an integer between 1 and 16.");
        }
        specs = Array.from({ length: input.n }, (_, idx) => {
          const logicalName = `${baseName}-${idx + 1}`;
          validateLogicalMemberName(logicalName);
          return { logicalName, briefText: sharedBrief };
        });
      } else {
        validateLogicalMemberName(baseName);
        specs = [{ logicalName: baseName, briefText: sharedBrief }];
      }
    }

    // A first worker's overrides must not become the coordinator's defaults.
    const resolved = await this.resolveCallerContext(caller, { createIfMissing: true });
    const swarmId = resolved.swarm!.swarmId;

    return this.withRosterLock(swarmId, async () => {
      // A queued bind may change the Git base; a closing done may retire this team.
      const swarm = this.deps.store.getSwarm(swarmId);
      if (swarm?.status !== "ACTIVE") {
        throw new SwarmError("MEMBER_NOT_FOUND", `Swarm "${swarmId}" is no longer active.`, { swarmId });
      }
      await this.verifyBinding(swarm);
      this.deps.onSwarmActivated?.(swarm.swarmId);
      const allExistingMembers = this.deps.store.listMembers(swarm.swarmId, { includeKilled: true });
      const parentMember = allExistingMembers.find(m => m.instanceId === resolved.actorInstanceId);
      if (!parentMember || parentMember.phase !== "RUNNING")
        throw new SwarmError("MEMBER_NOT_FOUND", "Parent member is no longer active.");
      const pendingLeases = [...this.deps.store.listActiveOwnedPathLeases(swarm.swarmId)];
      const inherited = await this.deps.workerTransport.defaults(parentMember, this.deps.codexHome);
      const resolveSettings = settingsResolver(this.deps.appServer);
      const validatedSpecs = await Promise.all(specs.map(async (item) => {
        const existingRows = allExistingMembers.filter((m) => m.logicalName === item.logicalName);
        if (existingRows.some((m) => m.phase === "RUNNING")) {
          throw new SwarmError("NAME_ALREADY_ACTIVE", `Member "${item.logicalName}" is already active.`, { name: item.logicalName });
        }
        const nextGen = existingRows.reduce((acc, m) => Math.max(acc, m.generation), 0) + 1;
        const workspaceMode: WorkspaceMode = item.workspaceMode ?? input.workspace ?? "inherit";
        if (workspaceMode !== "inherit" && (swarm.binding?.kind === "directory" || swarm.binding?.checkout_path)) {
          throw new SwarmError("PERMISSION_DENIED",
            "This directory binding supports inherit only. Bind a Git checkout root in a new team for share or branch.",
            { workspace_path: swarm.binding.workspace_path, mode: workspaceMode });
        }
        const ownedPaths = (item.ownedPaths ?? input.owned_paths ?? []).map(normalizeOwnedPattern).filter(Boolean);
        if (workspaceMode === "inherit" && ownedPaths.length > 0) {
          const conflicts = findOverlappingOwnedPaths(ownedPaths, pendingLeases);
          if (conflicts.length > 0) {
            throw new SwarmError(
              "OWNED_PATHS_CONFLICT",
              `Requested owned_paths for "${item.logicalName}" overlap with active or batch leases: ${conflicts
                .map((c) => `${c.requestedPattern} <-> ${c.existingPattern} (${c.instanceId})`)
                .join(", ")}.`,
              { swarmId: swarm.swarmId, logicalName: item.logicalName, conflicts }
            );
          }
          pendingLeases.push({ instanceId: `${item.logicalName}#${nextGen}`, patterns: ownedPaths });
        }

        const model = item.model?.trim() || input.model?.trim() || parentMember.model;
        const modelProvider =
          item.modelProvider !== undefined
            ? item.modelProvider
            : input.model_provider !== undefined
              ? input.model_provider
              : parentMember.modelProvider;
        const level = item.effort ?? input.effort;
        const speed = item.speed ?? input.speed;
        const { effort, serviceTier, speedMultiplier } = await resolveSettings(
          model, modelProvider,
          !level || level === "inherit" ? inherited.effort ?? undefined : level,
          !speed || speed === "inherit" ? inherited.serviceTier : speed
        );
        const sandbox: SandboxMode = inferDefaultSandboxMode(item.logicalName, item.sandbox ?? input.sandbox);
        const requestedChannels =
          item.channels && item.channels.length > 0
            ? item.channels
            : input.channels && input.channels.length > 0
              ? input.channels
              : caller.role === "worker"
                ? parentMember.channels
                : [MAIN_CHANNEL_NAME];
        const briefChannel = requestedChannels.find((c) => c !== MAIN_CHANNEL_NAME) ?? MAIN_CHANNEL_NAME;
        const skills = item.skills ?? input.skills ?? [];
        const mcpAllowlist = item.mcpAllowlist ?? input.mcp_allowlist;
        const forkSource = item.forkSource ?? input.fork;

        return {
          logicalName: item.logicalName,
          briefText: item.briefText,
          nextGen,
          workspaceMode,
          ownedPaths,
          model,
          modelProvider,
          effort,
          serviceTier,
          speedMultiplier,
          sandbox,
          requestedChannels,
          briefChannel,
          skills,
          mcpAllowlist,
          forkSource
        };
      }));

      if (validatedSpecs.some(item => item.sandbox !== "danger-full-access")) {
        await this.deps.workerTransport.prepareWindowsSandbox();
      }
      await this.deps.workspaceOps.refreshBaseline(swarm);

      this.batchCoordThreadLookups.add(swarm.swarmId);
      let workspaceAndThreads: Array<
        PromiseSettledResult<{ item: (typeof validatedSpecs)[number]; member: MemberRecord; threadId: string }>
      >;
      try {
        workspaceAndThreads = await Promise.allSettled(
          validatedSpecs.map(async (item) => {
            const ws = await this.deps.workspaces.prepareWorkspace({
              swarmId: swarm.swarmId,
              baseCwd: parentMember.workspacePath,
              repoRoot: swarm.repoRoot,
              logicalName: item.logicalName,
              generation: item.nextGen,
              mode: item.workspaceMode,
              ownedPaths: item.ownedPaths
            });

            const member = this.deps.store.addMember({
              swarmId: swarm.swarmId,
              logicalName: item.logicalName,
              role: "worker",
              parentInstanceId: parentMember.instanceId,
              runState: "working",
              model: item.model,
              modelProvider: item.modelProvider,
              effort: item.effort,
              serviceTier: item.serviceTier,
              speedMultiplier: item.speedMultiplier,
              sandboxMode: item.sandbox,
              workspaceMode: item.workspaceMode,
              workspacePath: ws.workspacePath,
              gitBranch: ws.gitBranch,
              ownedPaths: item.ownedPaths,
              channels: item.requestedChannels,
              skills: item.skills,
              mcpAllowlist: item.mcpAllowlist
            });

            const devInstructions = buildWorkerDeveloperInstructions();

            try {
              const { threadId } = await this.deps.workerTransport.spawnOrFork({
                swarm,
                base: inherited.base,
                forkSource: item.forkSource,
                cwd: ws.workspacePath,
                model: item.model,
                modelProvider: item.modelProvider,
                sandbox: item.sandbox,
                developerInstructions: devInstructions,
                member,
                mcpAllowlist: item.mcpAllowlist,
                codexHome: this.deps.codexHome
              });
              this.deps.store.updateMemberRuntime(swarm.swarmId, member.instanceId, { threadId });
              return { item, member, threadId };
            } catch (error) {
              if (error instanceof OwnedDirectoryError) {
                // Keep failed workspaces registered and reserve their generation.
                this.deps.emitMemberUpdated(
                  this.deps.store.markMemberKilled({ swarmId: swarm.swarmId, instanceId: member.instanceId })
                );
                this.deps.wakeups.signal(swarm.swarmId);
              } else {
                await this.disposeUnstartedWorker(swarm, member);
              }
              throw error;
            }
          })
        );
      } finally {
        this.batchCoordThreadLookups.delete(swarm.swarmId);
        this.coordThreadLookups.delete(swarm.swarmId);
      }

      const prepared = workspaceAndThreads.flatMap((result) => {
        if (result.status === "rejected") return [];
        const { item, member, threadId } = result.value;
        this.deps.emitMemberUpdated(this.deps.store.getMemberByInstanceId(swarm.swarmId, member.instanceId)!);
        const publicBriefText = `@${member.logicalName} ${item.briefText}`;
        const briefRecord = this.deps.store.appendMessage({
          swarmId: swarm.swarmId,
          channelName: item.briefChannel,
          senderInstanceId: parentMember.instanceId,
          senderName: parentMember.logicalName,
          kind: "brief",
          text: publicBriefText,
          briefTargetName: member.logicalName,
          mentions: [{ targetInstanceId: member.instanceId, mentionToken: `@${member.logicalName}` }]
        });
        this.deps.emitSse({
          type: "message_posted",
          swarmId: swarm.swarmId,
          message: toWebMessageView(briefRecord)
        });
        return [{
          member: this.deps.store.getMemberByInstanceId(swarm.swarmId, member.instanceId)!,
          briefText: item.briefText,
          briefSeq: briefRecord.seq,
          threadId
        }];
      });

      const postBatchHead = this.deps.store.getSwarm(swarm.swarmId)!.headSeq;
      const staggerMs = this.deps.batchTurnStaggerMs ?? 300;
      const added = await Promise.allSettled(
        prepared.map(async (item, index): Promise<SwarmAddedMemberView> => {
          const concurrentMention = this.deps.store
            .getPendingWakeMessages({
              swarmId: swarm.swarmId,
              instanceId: item.member.instanceId,
              role: "worker",
              since: item.briefSeq,
              mentionsOnly: true
            })
            .find((m) => m.seq <= postBatchHead);
          const initialCursor = concurrentMention ? concurrentMention.seq - 1 : postBatchHead;
          this.deps.store.updateMemberRuntime(swarm.swarmId, item.member.instanceId, {
            waitSince: initialCursor,
            lastReadSeq: initialCursor,
            lastDeliveredSeq: initialCursor
          });
          const skillInputs = await this.deps.workerTransport.resolveSkillInputs(
            item.member.workspacePath,
            item.member.skills
          );
          const assignmentHeader = buildWorkerAssignmentHeader({
            briefSeq: item.briefSeq,
            logicalName: item.member.logicalName,
            instanceId: item.member.instanceId,
            parentName: parentMember.logicalName,
            workspaceMode: item.member.workspaceMode,
            workspacePath: item.member.workspacePath,
            sandboxMode: item.member.sandboxMode,
            windowsSandbox: this.deps.workerTransport.windowsRequest(item.member),
            ownedPaths: item.member.ownedPaths,
            channels: item.member.channels,
            skills: item.member.skills
          });
          const turnInput: Array<Record<string, unknown>> = [
            ...skillInputs,
            {
              type: "text",
              text: `${assignmentHeader}\n\n${item.briefText}`,
              text_elements: []
            }
          ];
          if (index > 0 && staggerMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, index * staggerMs));
          }
          const turnRes = await this.deps.appServer
            .request<{ turn: { id: string } }>("turn/start", {
              threadId: item.threadId,
              ...turnSettings(item.member),
              input: turnInput
            })
            .catch(async (error: unknown) => {
              await this.disposeUnstartedWorker(swarm, item.member);
              throw error;
            });

          const current = this.deps.store.getMemberByInstanceId(swarm.swarmId, item.member.instanceId)!;
          const activeMember =
            current.runState === "working" && current.activeTurnId === null
              ? this.deps.store.updateMemberRuntime(swarm.swarmId, item.member.instanceId, {
                  activeTurnId: turnRes.turn.id
                })
              : current;
          this.deps.emitMemberUpdated(activeMember);

          return {
            instance_id: activeMember.instanceId,
            name: activeMember.logicalName,
            generation: activeMember.generation,
            thread_id: item.threadId,
            model: activeMember.model,
            effort: activeMember.effort,
            speed: speedName(activeMember.serviceTier),
            service_tier: activeMember.serviceTier,
            speed_multiplier: activeMember.speedMultiplier,
            settings: this.deps.workerTransport.receipt(activeMember),
            sandbox: activeMember.sandboxMode,
            windows_sandbox_request: this.deps.workerTransport.windowsRequest(activeMember),
            workspace_mode: activeMember.workspaceMode,
            workspace_path: activeMember.workspacePath,
            brief_seq: item.briefSeq
          };
        })
      );

      const failureRecords: Array<{ entry: WorkerStartFailure; reason: unknown }> = [];
      workspaceAndThreads.forEach((result, idx) => {
        if (result.status !== "rejected") return;
        const name = validatedSpecs[idx]!.logicalName;
        const reason = result.reason;
        const entry: WorkerStartFailure = isSwarmError(reason)
          ? {
              name,
              stage: "spawn",
              error_code: reason.code,
              message: reason.rawMessage,
              ...(Object.keys(reason.details).length > 0 ? { details: reason.details } : {})
            }
          : {
              name,
              stage: "spawn",
              error_code: "APP_SERVER_RPC_ERROR",
              message: reason instanceof Error ? reason.message : String(reason)
            };
        failureRecords.push({ entry, reason });
      });
      added.forEach((result, idx) => {
        if (result.status !== "rejected") return;
        const name = prepared[idx]!.member.logicalName;
        const reason = result.reason;
        const entry: WorkerStartFailure = isSwarmError(reason)
          ? {
              name,
              stage: "turn_start",
              error_code: reason.code,
              message: reason.rawMessage,
              ...(Object.keys(reason.details).length > 0 ? { details: reason.details } : {})
            }
          : {
              name,
              stage: "turn_start",
              error_code: "APP_SERVER_RPC_ERROR",
              message: reason instanceof Error ? reason.message : String(reason)
            };
        failureRecords.push({ entry, reason });
      });

      const succeeded = added.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      const startedSummary = succeeded.map((m) => ({
        name: m.name,
        instance_id: m.instance_id,
        thread_id: m.thread_id,
        brief_seq: m.brief_seq
      }));

      if (failureRecords.length === 1) {
        const only = failureRecords[0]!;
        if (startedSummary.length === 0) {
          throw only.reason;
        }
        const errorCode: SwarmErrorCode = isSwarmError(only.reason)
          ? only.reason.code
          : "APP_SERVER_RPC_ERROR";
        const baseDetails = isSwarmError(only.reason) ? only.reason.details : {};
        throw new SwarmError(errorCode, only.entry.message, {
          ...baseDetails,
          failures: [only.entry],
          added: startedSummary
        });
      }
      if (failureRecords.length > 1) {
        const failures = failureRecords.map((f) => f.entry);
        const allSwarm = failureRecords.every((f) => isSwarmError(f.reason));
        const uniqueCodes = new Set(failures.map((f) => f.error_code));
        const errorCode: SwarmErrorCode =
          allSwarm && uniqueCodes.size === 1
            ? (failureRecords[0]!.reason as SwarmError).code
            : "APP_SERVER_RPC_ERROR";
        const detailSummary = failures.map((f) => `${f.name}: [${f.error_code}] ${f.message}`).join("; ");
        const message = `Multiple workers failed to start (${failures.length}): ${detailSummary}`;
        throw new SwarmError(errorCode, message, {
          failures,
          ...(startedSummary.length > 0 ? { added: startedSummary } : {})
        });
      }

      return {
        status: "added",
        swarm_id: swarm.swarmId,
        board_url: this.deps.getBoardUrl(swarm.swarmId),
        added: succeeded
      };
    });
  }

  private async disposeUnstartedWorker(swarm: SwarmRecord, member: MemberRecord): Promise<void> {
    this.deps.workerTransport.clearMemberMcpAllowlist(swarm.swarmId, member.instanceId);
    const current = this.deps.store.getMemberByInstanceId(swarm.swarmId, member.instanceId);
    if (!current) return;
    if (current.threadId) {
      await this.deps.appServer.request("thread/unsubscribe", { threadId: current.threadId }).catch(() => undefined);
      await this.deps.appServer.request("thread/delete", { threadId: current.threadId }).catch(() => undefined);
    }
    const { archiveRef } = await this.deps.workspaces.inspectAndArchiveBeforeKill({
      swarmId: swarm.swarmId,
      repoRoot: swarm.repoRoot,
      instanceId: member.instanceId,
      logicalName: member.logicalName,
      generation: member.generation,
      mode: member.workspaceMode,
      workspacePath: member.workspacePath,
      gitBranch: member.gitBranch,
      force: true
    });
    if (current.threadId === null && this.deps.store.deleteUnstartedMember(swarm.swarmId, member.instanceId)) {
      this.deps.wakeups.signal(swarm.swarmId);
      return;
    }
    this.deps.emitMemberUpdated(
      this.deps.store.markMemberKilled({ swarmId: swarm.swarmId, instanceId: member.instanceId, archiveRef })
    );
    this.deps.wakeups.signal(swarm.swarmId);
  }

  public async handleModel(caller: CallerContext, input: SwarmToolInput): Promise<SwarmModelUpdateOutput> {
    const resolved = await this.resolveCallerContext(caller, { createIfMissing: false });
    if (!resolved.swarm) throw new SwarmError("MEMBER_NOT_FOUND", "No active swarm found.");
    const swarmId = resolved.swarm.swarmId;

    return this.withRosterLock(swarmId, async () => {
      const swarm = this.deps.store.getSwarm(swarmId);
      if (swarm?.status !== "ACTIVE") throw new SwarmError("MEMBER_NOT_FOUND", "Team is no longer active.", { swarmId });
      const targetName = input.name?.trim() || resolved.actorName;
      const target =
        targetName === COORDINATOR_LOGICAL_NAME
          ? this.deps.store.getMemberByInstanceId(swarm.swarmId, COORDINATOR_INSTANCE_ID)
          : this.deps.store.getActiveMemberByName(swarm.swarmId, targetName);
      if (!target) throw new SwarmError("MEMBER_NOT_FOUND", `Active member "${targetName}" not found.`, { name: targetName });

      if (
        caller.role === "worker" &&
        target.instanceId !== caller.instanceId &&
        !this.deps.store.isAncestorOf(swarm.swarmId, caller.instanceId, target.instanceId)
      ) {
        throw new SwarmError(
          "PERMISSION_DENIED",
          `Worker "${caller.logicalName}" may only switch its own model or its helper descendants' models.`
        );
      }

      return this.deps.wakeups.withMemberRpcLock(swarmId, target.instanceId, async () => {
        const member = this.deps.store.getMemberByInstanceId(swarmId, target.instanceId);
        if (!member || member.phase !== "RUNNING")
          throw new SwarmError("MEMBER_NOT_FOUND", "Member no longer active.");
        const model = input.model?.trim() || member.model;
        const modelProvider = input.model_provider !== undefined ? input.model_provider : member.modelProvider;
        const changingModel = model !== member.model || modelProvider !== member.modelProvider;
        if (member.runState === "working" && member.instanceId !== resolved.actorInstanceId &&
            (changingModel || !member.activeTurnId)) {
          throw new SwarmError("MEMBER_NOT_IDLE",
            "Only effort and speed can be updated on a running worker with a known turn ID.");
        }
        if (member.runState !== "stopped" && modelProvider !== member.modelProvider)
          throw new SwarmError("MEMBER_NOT_IDLE", "Changing providers requires a stopped worker.");
        const inherit = input.effort === "inherit" || input.speed === "inherit";
        const parent = member.parentInstanceId
          ? this.deps.store.getMemberByInstanceId(swarmId, member.parentInstanceId)
          : null;
        const defaults = inherit ? await this.deps.workerTransport.defaults(parent ?? member, this.deps.codexHome) : null;
        const settings = await settingsResolver(this.deps.appServer)(
          model, modelProvider,
          input.effort === "inherit" ? defaults?.effort ?? undefined : input.effort ?? member.effort,
          input.speed === "inherit" ? defaults?.serviceTier ?? "default" : input.speed ?? member.serviceTier
        );
        const configured = { ...member, model, modelProvider, ...settings };
        const quota = member.role === "worker" && member.runState === "stopped" &&
          member.lastErrorCode != null && QUOTA_ERROR_CODES.has(member.lastErrorCode);
        let resumed: string | undefined;

        if (member.threadId) {
          if (member.runState === "stopped" && member.role === "worker") {
            if (swarm.binding?.workspace_path === member.workspacePath) await this.verifyBinding(swarm);
            await this.deps.workerTransport.resume(swarm, configured);
          } else {
            await this.deps.workerTransport.updateModelInPlace(configured);
          }
          if (quota) {
            const response = await this.deps.appServer.request<{ turn: { id: string } }>("turn/start", {
              threadId: member.threadId,
              ...turnSettings(configured),
              input: [{
                type: "text",
                text: `[swarm model switch] Switched model from ${member.model} to ${model} after quota/limit interruption. First inspect existing workspace edits and git status so you do not overwrite or redo completed work, then resume your unfinished assignment cleanly.`,
                text_elements: []
              }]
            });
            resumed = response.turn.id;
          }
        } else if (member.role === "worker") {
          throw new SwarmError("MEMBER_NOT_FOUND", "Worker has no bound thread.");
        }

        // A completion notification can win the race with either host request.
        // Never write the old runState or activeTurnId back after a settings change.
        const latest = this.deps.store.getMemberByInstanceId(swarmId, member.instanceId);
        if (!latest || latest.phase !== "RUNNING" || latest.threadId !== member.threadId)
          throw new SwarmError("MEMBER_NOT_FOUND", "Member changed during the settings update.");
        const updated = this.deps.store.updateMemberRuntime(swarmId, member.instanceId, {
          model, modelProvider, ...settings,
          ...(resumed && !this.deps.turnDriver.hasTurnCompleted(resumed)
            ? { runState: "working", activeTurnId: resumed, lastErrorCode: null, lastErrorMessage: null }
            : {})
        });
        this.deps.emitMemberUpdated(updated);
        return {
          status: "model_updated" as const,
          instance_id: updated.instanceId,
          name: updated.logicalName,
          previous_model: member.model,
          applied_model: updated.model,
          effort: updated.effort,
          speed: speedName(updated.serviceTier),
          service_tier: updated.serviceTier,
          speed_multiplier: updated.speedMultiplier,
          settings: this.deps.workerTransport.receipt(updated),
          auto_resumed: !!resumed
        };
      });
    });
  }

  public async handleKill(caller: CallerContext, input: SwarmToolInput): Promise<SwarmKillOutput> {
    const useAllWorkers = input.all_workers === true;
    const rawNames = input.names?.map((n) => n.trim()).filter(Boolean);
    const singleName = input.name?.trim();

    if (useAllWorkers && (singleName || (rawNames && rawNames.length > 0))) {
      throw new SwarmError("INVALID_NAME", "Parameter 'all_workers' is mutually exclusive with 'name' and 'names'.");
    }
    if (singleName && rawNames && rawNames.length > 0) {
      throw new SwarmError("INVALID_NAME", "Parameters 'name' and 'names' are mutually exclusive.");
    }

    const requestedNames: string[] = useAllWorkers
      ? []
      : rawNames && rawNames.length > 0
        ? Array.from(new Set(rawNames))
        : singleName
          ? [singleName]
          : [];

    if (!useAllWorkers && requestedNames.length === 0) {
      throw new SwarmError("INVALID_NAME", "Member name, names, or all_workers=true is required for swarm kill.");
    }
    if (requestedNames.length > 16) throw new SwarmError("INVALID_NAME", "names length must be between 1 and 16.");
    if (requestedNames.includes(COORDINATOR_LOGICAL_NAME)) {
      throw new SwarmError("PERMISSION_DENIED", "Cannot kill coordinator.");
    }

    const resolved = await this.resolveCallerContext(caller, { createIfMissing: false });
    if (!resolved.swarm) throw new SwarmError("MEMBER_NOT_FOUND", "No active swarm found.");
    const swarmId = resolved.swarm.swarmId;

    return this.withRosterLock(swarmId, async () => {
      const swarm = this.deps.store.getSwarm(swarmId);
      if (!swarm) throw new SwarmError("MEMBER_NOT_FOUND", `Swarm "${swarmId}" does not exist.`, { swarmId });

      const rootTargets: MemberRecord[] = [];
      if (useAllWorkers) {
        if (caller.role === "worker") {
          rootTargets.push(...this.deps.store.listDescendants(swarm.swarmId, caller.instanceId, { onlyAlive: true }));
        } else {
          rootTargets.push(
            ...this.deps.store.listMembers(swarm.swarmId, { includeKilled: false }).filter((m) => m.role === "worker")
          );
        }
        if (rootTargets.length === 0) return { status: "killed", killed: [] };
      } else {
        for (const targetName of requestedNames) {
          // A panel confirmation targets one generation, never a replacement
          // worker or a similarly named group. Resolve it inside the roster lock.
          if (caller.role === "user" && targetName.includes("#")) {
            const member = this.deps.store.getMemberByInstanceId(swarmId, targetName);
            if (swarm.status !== "ACTIVE" || member?.role !== "worker" || member.phase === "KILLED") {
              throw new SwarmError("MEMBER_NOT_FOUND", "Worker is no longer active.");
            }
            rootTargets.push(member);
            continue;
          }
          const exact = this.deps.store.getActiveMemberByName(swarm.swarmId, targetName);
          const matches = exact ? [exact] : this.deps.store.getActiveMembersByGroupPrefix(swarm.swarmId, targetName);
          if (matches.length === 0) {
            throw new SwarmError("MEMBER_NOT_FOUND", `Active member or group "${targetName}" not found.`, { name: targetName });
          }
          rootTargets.push(...matches);
        }
        if (caller.role === "worker") {
          for (const rt of rootTargets) {
            if (!this.deps.store.isAncestorOf(swarm.swarmId, caller.instanceId, rt.instanceId)) {
              throw new SwarmError(
                "PERMISSION_DENIED",
                `Worker "${caller.logicalName}" may only kill workers it added itself (rejected target: "${rt.logicalName}").`,
                { target: rt.instanceId }
              );
            }
          }
        }
      }

      const cascade = input.cascade ?? true;
      const force = input.force ?? false;
      const orderedMap = new Map<string, MemberRecord>();
      for (const rt of rootTargets) {
        if (cascade) {
          const descendants = this.deps.store.listDescendants(swarm.swarmId, rt.instanceId, { onlyAlive: true });
          for (const d of descendants.reverse()) orderedMap.set(d.instanceId, d);
        }
        orderedMap.set(rt.instanceId, rt);
      }

      const killTasks = new Map<string, Promise<SwarmKillOutput["killed"][number]>>();
      const kill = async (m: MemberRecord): Promise<SwarmKillOutput["killed"][number]> => {
        await Promise.all(
          [...orderedMap.values()]
            .filter((child) => child.parentInstanceId === m.instanceId)
            .map((child) => killTasks.get(child.instanceId))
        );
        this.deps.wakeups.cancel(swarm.swarmId, m.instanceId);

        if (m.activeTurnId && m.threadId) {
          await this.deps.appServer
            .request("turn/interrupt", { threadId: m.threadId, turnId: m.activeTurnId })
            .catch(() => undefined);
          await this.deps.turnDriver.waitForTurnCompleted(swarm.swarmId, m.instanceId, 3_000);
        }

        if (m.threadId && m.workspaceMode !== "inherit") {
          await this.deps.appServer.request("thread/unsubscribe", { threadId: m.threadId }).catch(() => undefined);
        }

        let archiveRes: Awaited<ReturnType<IWorkspaceManager["inspectAndArchiveBeforeKill"]>>;
        try {
          archiveRes = await this.deps.workspaces.inspectAndArchiveBeforeKill({
            swarmId: swarm.swarmId,
            repoRoot: swarm.repoRoot,
            instanceId: m.instanceId,
            logicalName: m.logicalName,
            generation: m.generation,
            mode: m.workspaceMode,
            workspacePath: m.workspacePath,
            gitBranch: m.gitBranch,
            force
          });
        } catch (err) {
          if (m.threadId && m.workspaceMode !== "inherit") {
            this.deps.store.updateMemberRuntime(swarm.swarmId, m.instanceId, { runState: "stopped" });
          }
          throw err;
        }

        if (m.threadId && m.workspaceMode === "inherit") {
          await this.deps.appServer.request("thread/unsubscribe", { threadId: m.threadId }).catch(() => undefined);
        }

        const killedMember = this.deps.store.markMemberKilled({
          swarmId: swarm.swarmId,
          instanceId: m.instanceId,
          archiveRef: archiveRes.archiveRef
        });
        this.deps.workerTransport.clearMemberMcpAllowlist(swarm.swarmId, m.instanceId);
        if (m.threadId) this.deps.workspaceOps.takeTurnFiles(m.threadId);
        this.deps.emitMemberUpdated(killedMember);

        return {
          instance_id: killedMember.instanceId,
          name: killedMember.logicalName,
          archive_ref: archiveRes.archiveRef,
          workspace_removed: archiveRes.workspaceRemoved
        };
      };

      for (const member of orderedMap.values()) {
        killTasks.set(member.instanceId, Promise.resolve().then(() => kill(member)));
      }
      const results = await Promise.allSettled(killTasks.values());
      const killedOut = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));

      if (this.deps.wakeups.countWorkingWorkers(swarm.swarmId) === 0) {
        this.deps.wakeups.signal(swarm.swarmId);
      }
      const members = [...orderedMap.values()];
      const failures = results.flatMap((result, i) => {
        if (result.status === "fulfilled") return [];
        const member = members[i]!;
        const error = isSwarmError(result.reason) ? result.reason :
          new SwarmError("APP_SERVER_RPC_ERROR", result.reason instanceof Error ? result.reason.message : "停止成员失败");
        return [{ instance_id: member.instanceId, thread_id: member.threadId, ...error.toPayload() }];
      });
      const first = failures[0];
      if (first) {
        const message = members.length === 1 ? first.message :
          "已停止 " + killedOut.length + " 个成员，失败 " + failures.length + " 个。首项：" + first.message;
        throw new SwarmError(first.error_code, message, { ...first.details, killed: killedOut, failures });
      }
      return { status: "killed", killed: killedOut };
    });
  }

  public async handleMerge(caller: CallerContext, input: SwarmToolInput): Promise<SwarmMergeOutput> {
    if (caller.role === "user") {
      throw new SwarmError("PERMISSION_DENIED", "Merge must be invoked by coordinator or parent worker.");
    }
    const singleName = input.name?.trim();
    const rawNames = input.names?.map((n) => n.trim()).filter(Boolean);
    if (singleName && rawNames && rawNames.length > 0) {
      throw new SwarmError("INVALID_NAME", "Parameters 'name' and 'names' are mutually exclusive for swarm merge.");
    }
    const targetNames =
      rawNames && rawNames.length > 0 ? Array.from(new Set(rawNames)) : singleName ? [singleName] : [];
    if (targetNames.length === 0) throw new SwarmError("INVALID_NAME", "Member name or names is required for swarm merge.");
    if (targetNames.length > 16) throw new SwarmError("INVALID_NAME", "names length must be between 1 and 16.");

    const resolved = await this.resolveCallerContext(caller, { createIfMissing: false });
    if (!resolved.swarm || !resolved.swarm.repoRoot) {
      throw new SwarmError("MEMBER_NOT_FOUND", "Active Git-backed swarm is required for merge.");
    }
    const swarmId = resolved.swarm.swarmId;

    return this.withRosterLock(swarmId, async () => {
      const swarm = this.deps.store.getSwarm(swarmId);
      if (!swarm || !swarm.repoRoot) {
        throw new SwarmError("MEMBER_NOT_FOUND", "Active Git-backed swarm is required for merge.");
      }
      await this.verifyBinding(swarm);
      const repoRoot: string = swarm.repoRoot;

      const targets: MemberRecord[] = [];
      for (const targetName of targetNames) {
        const target = this.deps.store.resolveMemberRef(swarm.swarmId, targetName);
        if (target?.role !== "worker" || !target.gitBranch) {
          throw new SwarmError(
            "MEMBER_NOT_FOUND",
            `Member "${targetName}" with an isolated share/branch workspace was not found.`,
            { name: targetName }
          );
        }
        if (caller.role === "worker" && target.parentInstanceId !== caller.instanceId) {
          throw new SwarmError(
            "PERMISSION_DENIED",
            `Worker "${caller.logicalName}" may only merge direct helper branches it spawned.`
          );
        }
        targets.push(target);
      }

      const targetCwd = caller.role === "worker" ? resolved.actorMember!.workspacePath : repoRoot;
      const strategy = input.strategy ?? "merge-no-ff";

      const batchRes = await this.deps.workspaces.mergeWorkspacesBatch({
        swarmId: swarm.swarmId,
        repoRoot,
        targetCwd,
        targets: targets.map((t) => ({
          sourceWorkspacePath: t.workspacePath,
          sourceBranch: t.gitBranch!,
          instanceId: t.instanceId,
          logicalName: t.logicalName
        })),
        strategy,
        acceptanceCmd: input.acceptance_cmd
      });

      const lastTarget = targets[targets.length - 1]!;
      return {
        status: "merged",
        name: lastTarget.logicalName,
        instance_id: lastTarget.instanceId,
        strategy,
        source_branch: lastTarget.gitBranch!,
        target_cwd: targetCwd,
        merged_commit_sha: batchRes.mergedCommitSha,
        changed_files: batchRes.changedFiles,
        acceptance_exit_code: batchRes.acceptanceExitCode,
        merged: batchRes.merged.map((m) => ({
          name: m.name,
          instance_id: m.instanceId,
          source_branch: m.sourceBranch,
          merged_commit_sha: m.mergedCommitSha
        }))
      };
    });
  }

  private async checkHandoff(member: MemberRecord): Promise<void> {
    const { workspaces } = this.deps;
    if (workspaces.preflightHandoff) return workspaces.preflightHandoff(member);
    if (process.platform === "win32") {
      throw new SwarmError("PERMISSION_DENIED", "done 未发布：当前宿主不支持工作区交接检查。", {
        stage: "workspace_handoff", instance_id: member.instanceId, workspace_path: member.workspacePath
      });
    }
  }

  private assertIdleWriter(worker: MemberRecord, before = worker): void {
    if (worker.activeTurnId || worker.runState === "working" || this.deps.wakeups.hasPendingStart(worker) ||
        worker.lastCompletedTurnId !== before.lastCompletedTurnId || worker.updatedAtMs !== before.updatedAtMs) {
      throw new SwarmError("MEMBER_NOT_IDLE",
        `done 未发布：${worker.instanceId} 正在工作或在检查期间恢复了活动。请等成员空闲后重新收尾。`,
        { stage: "workspace_handoff", instance_id: worker.instanceId, workspace_path: worker.workspacePath });
    }
  }

  /** Resolve mentions after any earlier add, then keep roster changes out of the handoff. */
  public async publishDone<T>(
    swarmId: string,
    sender: string,
    route: () => Recipients,
    publish: (recipients: Recipients) => T
  ): Promise<T> {
    return this.withRosterLock(swarmId, async () => {
      const { store } = this.deps;
      if (store.getSwarm(swarmId)?.status !== "ACTIVE") {
        throw new SwarmError("MEMBER_NOT_FOUND", "Team is no longer active.");
      }
      const recipients = route();
      if (sender !== COORDINATOR_INSTANCE_ID) {
        const worker = store.getMemberByInstanceId(swarmId, sender);
        if (worker?.phase !== "RUNNING") throw new SwarmError("MEMBER_KILLED", "Worker is no longer active.");
        if (worker.workspaceMode !== "inherit") await this.checkHandoff(worker);
        return publish(recipients);
      }
      if (recipients.length) return publish(recipients);

      // Failed starts may retain a checkout. An inherit helper can also write to its parent's tree.
      const members = store.listMembers(swarmId);
      const isolated = members.filter(m => m.role === "worker" && m.workspaceMode !== "inherit");
      const roots = new Set(isolated.map(m => m.workspacePath));
      const writers = process.platform === "win32"
        ? members.filter(m => m.phase === "RUNNING" && m.role === "worker" && roots.has(m.workspacePath))
        : [];
      for (const writer of writers) this.assertIdleWriter(writer);
      for (const member of isolated) await this.checkHandoff(member);
      // Wakeups don't take the roster lock. Never publish a stale result after a new turn.
      for (const writer of writers) {
        this.assertIdleWriter(store.getMemberByInstanceId(swarmId, writer.instanceId)!, writer);
      }
      const record = publish(recipients);
      store.clearMonitorAlertsForSwarm(swarmId);
      store.setSwarmStatus(swarmId, "COMPLETED");
      const aliveMembers = store.listMembers(swarmId, { includeKilled: false });
      const interruptedWorkers: MemberRecord[] = [];

      for (const m of aliveMembers) {
        if (m.role === "coordinator") {
          if (m.runState !== "stopped" || m.activeTurnId !== null) {
            const stoppedCoord = this.deps.store.updateMemberRuntime(swarmId, m.instanceId, {
              runState: "stopped",
              activeTurnId: null,
              idleSinceMs: null
            });
            this.deps.emitMemberUpdated(stoppedCoord);
          }
          continue;
        }
        this.deps.wakeups.cancel(swarmId, m.instanceId);
        if (m.activeTurnId && m.threadId) {
          await this.deps.appServer
            .request("turn/interrupt", { threadId: m.threadId, turnId: m.activeTurnId })
            .catch(() => undefined);
          interruptedWorkers.push(m);
        }
      }

      if (interruptedWorkers.length > 0) {
        await Promise.all(
          interruptedWorkers.map((m) =>
            this.deps.turnDriver.waitForTurnCompleted(swarmId, m.instanceId, 2_000)
          )
        );
      }

      for (const m of aliveMembers) {
        if (m.role !== "worker") continue;
        const fresh = this.deps.store.getMemberByInstanceId(swarmId, m.instanceId);
        if (!fresh || fresh.phase !== "RUNNING") continue;
        if (fresh.threadId && fresh.runState !== "stopped") {
          await this.deps.appServer
            .request("thread/unsubscribe", { threadId: fresh.threadId })
            .catch(() => undefined);
        }
        if (fresh.runState !== "stopped" || fresh.activeTurnId !== null) {
          const stoppedWorker = this.deps.store.updateMemberRuntime(swarmId, fresh.instanceId, {
            runState: "stopped",
            activeTurnId: null,
            idleSinceMs: null
          });
          this.deps.emitMemberUpdated(stoppedWorker);
        }
      }

      this.deps.store.checkpoint();
      return record;
    });
  }

  public async cleanSwarm(
    swarmId: string,
    force = false
  ): Promise<{ deletedThreads: number; swarmId: string }> {
    return this.withRosterLock(swarmId, () => this.cleanSwarmLocked(swarmId, force));
  }

  private async cleanSwarmLocked(swarmId: string, force: boolean): Promise<{ deletedThreads: number; swarmId: string }> {
    const swarm = this.deps.store.getSwarm(swarmId);
    if (!swarm) throw new SwarmError("MEMBER_NOT_FOUND", `Swarm "${swarmId}" does not exist.`, { swarmId });

    this.deps.store.assertNotProtected(swarmId);
    const allMembers = this.deps.store.listMembers(swarmId, { includeKilled: true });
    const activeWorkers = allMembers.filter(
      (m) => m.role === "worker" && m.phase === "RUNNING" && m.runState === "working"
    );
    if (activeWorkers.length > 0 && !force) {
      throw new SwarmError(
        "MEMBER_NOT_IDLE",
        `Swarm "${swarmId}" still has ${activeWorkers.length} working member(s); pass force=true or kill them first.`,
        { working: activeWorkers.map((m) => m.instanceId) }
      );
    }

    const interruptedWorkers: MemberRecord[] = [];
    for (const m of allMembers) {
      this.deps.wakeups.cancel(swarmId, m.instanceId);
      if (m.role === "worker" && m.activeTurnId && m.threadId) {
        await this.deps.appServer
          .request("turn/interrupt", { threadId: m.threadId, turnId: m.activeTurnId })
          .catch(() => undefined);
        interruptedWorkers.push(m);
      }
    }
    if (interruptedWorkers.length > 0) {
      await Promise.all(
        interruptedWorkers.map((m) =>
          this.deps.turnDriver.waitForTurnCompleted(swarmId, m.instanceId, 3_000)
        )
      );
    }

    // Do not remove history first if the workspace is already known to be blocked.
    await this.deps.workspaces.preflightSwarmCleanup?.(swarmId, swarm.repoRoot, swarm.binding?.repo_path);
    let deletedThreads = 0;
    const templateId = swarm.workerTemplateThreadId;
    // Attached forks must be removed before their sources.
    const threadIds = this.deps.store.listWorkerThreadIdsForCleanup(swarmId);
    if (templateId && !threadIds.includes(templateId)) threadIds.push(templateId);
    for (const threadId of threadIds) {
      await this.deps.appServer.request("thread/unsubscribe", { threadId }).catch(() => undefined);
      try {
        await this.deps.appServer.request("thread/delete", { threadId });
        if (threadId !== templateId) deletedThreads += 1;
      } catch (error) {
        const alreadyRemoved = isSwarmError(error) && error.details.rpcCode === -32600 &&
          error.details.rpcMessage === `no rollout found for thread id ${threadId}`;
        // Keep the registry available for retry if attached thread deletion fails.
        if (templateId && !alreadyRemoved) throw error;
      }
    }

    await this.deps.workspaces.cleanupSwarmWorkspaces(swarmId, swarm.repoRoot, swarm.binding?.repo_path);
    this.deps.workspaceOps.clearSwarm(swarmId, allMembers);
    this.deps.store.deleteSwarm(swarmId);
    return { deletedThreads, swarmId };
  }
}
