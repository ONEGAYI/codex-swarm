import { EventEmitter } from "node:events";
import path from "node:path";
import {
  COORDINATOR_INSTANCE_ID,
  COORDINATOR_WAIT_HEARTBEAT_MS,
  COORDINATOR_WAIT_LEASE_MS,
  INTERRUPT_WAIT_TIMEOUT_MS,
  MAIN_CHANNEL_NAME,
  WAKEUP_DEBOUNCE_MS,
  WAKEUP_MAX_DELAY_MS,
  WORKER_IDLE_EVICT_MS,
  WORKER_IDLE_SCAN_INTERVAL_MS,
  getSwarmPaths
} from "../shared/constants.js";
import type {
  BoardMessageView,
  CallerContext,
  DeliveryMode,
  IAppServerClient,
  IAuthTokenService,
  IDeterministicMonitor,
  ILifecycleManager,
  IMentionRouter,
  IWorkspaceManager,
  MemberRecord,
  MessageKind,
  PostMessageInput,
  PostMessageOutput,
  ProgressReporter,
  ReadBoardInput,
  ReadBoardOutput,
  SwarmRecord,
  SwarmSnapshot,
  SwarmSseEvent,
  SwarmToolInput,
  SwarmToolOutput,
  SwarmWaitInput,
  SwarmWaitOutput
} from "../shared/contracts.js";
import { appendSwarmErrorLog } from "../mcp/tool-dispatch.js";
import { SwarmError } from "../shared/errors.js";
import { canonicalizePath } from "../shared/paths.js";
import { type SwarmStore, toWebMessageView } from "../store/swarm-store.js";
import { readBoard } from "./board-engine.js";
import { RosterManager } from "./roster-manager.js";
import { TurnDriver } from "./turn-driver.js";
import { WakeupScheduler } from "./wakeup-scheduler.js";
import { WorkerTransport } from "./worker-transport.js";
import type { WindowsSandbox } from "./windows-sandbox.js";
import { WorkspaceOps } from "./workspace-ops.js";

export { extractPathsFromUnifiedDiff } from "./workspace-ops.js";

function inferMessageKind(explicit: PostMessageInput["kind"], text: string): MessageKind {
  if (explicit) return explicit;
  const trimmed = text.trim();
  if (/^(?:@[A-Za-z0-9_#-]+\s+)*\[done\](?=$|\s|[:.,;!?])/i.test(trimmed)) return "done";
  if (/^(?:@[A-Za-z0-9_#-]+\s+)*\[blocker\](?=$|\s|[:.,;!?])/i.test(trimmed)) return "blocker";
  return "discovery";
}

export interface LifecycleManagerDeps {
  store: SwarmStore;
  appServer: IAppServerClient;
  auth: IAuthTokenService;
  router: IMentionRouter;
  workspaces: IWorkspaceManager;
  windowsSandbox?: WindowsSandbox;
  getDaemonBaseUrl: () => string;
  onSwarmActivated?: (swarmId: string) => void;
  getOwnedSwarmIds?: () => ReadonlySet<string>;
  swarmHome?: string;
  codexHome?: string;
  defaultModel?: string;
  wakeupDebounceMs?: number;
  wakeupMaxDelayMs?: number;
  idleEvictMs?: number;
  idleScanIntervalMs?: number;
  coordinatorHeartbeatMs?: number;
  coordinatorLeaseMs?: number;
  interruptWaitTimeoutMs?: number;
  transientRetryDelayMs?: number;
  batchTurnStaggerMs?: number;
}

export class LifecycleManager implements ILifecycleManager {
  private readonly store: SwarmStore;
  private readonly auth: IAuthTokenService;
  private readonly router: IMentionRouter;
  private readonly getDaemonBaseUrl: () => string;
  private readonly swarmHome?: string;

  private monitor: IDeterministicMonitor | null = null;
  private readonly sseEmitter = new EventEmitter().setMaxListeners(200);
  private readonly workspaceOps: WorkspaceOps;
  private readonly workerTransport: WorkerTransport;
  private readonly wakeups: WakeupScheduler;
  private readonly turnDriver: TurnDriver;
  private readonly roster: RosterManager;
  private readonly idleScanTimer: NodeJS.Timeout;
  private readonly unsubNotifications: () => void;
  private readonly unsubExit: () => void;
  private readonly unsubBlocked: () => void;

  public constructor(deps: LifecycleManagerDeps) {
    this.store = deps.store;
    this.auth = deps.auth;
    this.router = deps.router;
    this.getDaemonBaseUrl = deps.getDaemonBaseUrl;
    this.swarmHome = deps.swarmHome;

    this.workspaceOps = new WorkspaceOps(this.store, deps.workspaces, async (swarmId, text) => {
      await this.postSystemMessage(swarmId, text);
    });
    this.workerTransport = new WorkerTransport(
      deps.appServer, this.store, swarm => this.roster.resolveCoordinatorThreadId(swarm), deps.windowsSandbox
    );
    this.wakeups = new WakeupScheduler(
      this.store,
      deps.appServer,
      this.router,
      this.workerTransport,
      (member) => this.emitMemberUpdated(member),
      (swarmId, inWait) => this.monitor?.setCoordinatorWaiting?.(swarmId, inWait),
      deps.wakeupDebounceMs ?? WAKEUP_DEBOUNCE_MS,
      deps.wakeupMaxDelayMs ?? WAKEUP_MAX_DELAY_MS,
      deps.coordinatorHeartbeatMs ?? COORDINATOR_WAIT_HEARTBEAT_MS,
      deps.coordinatorLeaseMs ?? COORDINATOR_WAIT_LEASE_MS,
      {
        postSystemMessage: (swarmId, text) => this.postSystemMessage(swarmId, text),
        verifyBinding: swarm => this.roster.verifyBinding(swarm),
        hasTurnCompleted: (turnId) => this.turnDriver.hasTurnCompleted(turnId),
        onError: (entry) => {
          if (!this.swarmHome) return;
          appendSwarmErrorLog(
            path.join(getSwarmPaths(this.swarmHome).logsDir, "errors.log"),
            entry
          );
        }
      }
    );
    this.turnDriver = new TurnDriver({
      store: this.store,
      appServer: deps.appServer,
      router: this.router,
      workspaceOps: this.workspaceOps,
      wakeups: this.wakeups,
      emitSse: (ev) => this.emitSse(ev),
      emitMemberUpdated: (m) => this.emitMemberUpdated(m),
      postSystemMessage: (swarmId, text) => this.postSystemMessage(swarmId, text),
      getMonitor: () => this.monitor,
      getOwnedSwarmIds: deps.getOwnedSwarmIds,
      idleEvictMs: deps.idleEvictMs ?? WORKER_IDLE_EVICT_MS,
      interruptWaitTimeoutMs: deps.interruptWaitTimeoutMs ?? INTERRUPT_WAIT_TIMEOUT_MS,
      transientRetryDelayMs: deps.transientRetryDelayMs
    });
    this.roster = new RosterManager({
      store: this.store,
      appServer: deps.appServer,
      workspaces: deps.workspaces,
      workspaceOps: this.workspaceOps,
      workerTransport: this.workerTransport,
      wakeups: this.wakeups,
      turnDriver: this.turnDriver,
      codexHome: deps.codexHome,
      defaultModelFallback: deps.defaultModel ?? "gpt-5.4",
      batchTurnStaggerMs: deps.batchTurnStaggerMs,
      getBoardUrl: (swarmId) => this.getBoardUrl(swarmId),
      onSwarmActivated: deps.onSwarmActivated,
      emitSse: (ev) => this.emitSse(ev),
      emitMemberUpdated: (m) => this.emitMemberUpdated(m)
    });

    this.unsubNotifications = deps.appServer.onNotification((n) => {
      void this.turnDriver.handleNotification(n);
    });
    this.unsubExit = deps.appServer.onUnexpectedExit(() => {
      this.workerTransport.reset();
      this.turnDriver.handleUnexpectedExit();
    });
    this.unsubBlocked = deps.appServer.onBlockedInteractiveRequest((info) => {
      void this.turnDriver.handleBlockedInteractiveRequest(info);
    });

    const scanMs = deps.idleScanIntervalMs ?? WORKER_IDLE_SCAN_INTERVAL_MS;
    this.idleScanTimer = setInterval(() => {
      void this.turnDriver.evictIdleWorkers();
    }, scanMs);
    this.idleScanTimer.unref();
  }

  public attachMonitor(monitor: IDeterministicMonitor): void {
    this.monitor = monitor;
  }

  public setMonitor(monitor: IDeterministicMonitor): void {
    this.attachMonitor(monitor);
  }

  public getBoardUrl(swarmId: string): string {
    const base = this.getDaemonBaseUrl();
    if (!base) return "";
    return `${base}/board?swarm=${encodeURIComponent(swarmId)}&token=${encodeURIComponent(this.auth.getUiToken())}`;
  }

  public onSseEvent(listener: (event: SwarmSseEvent) => void): () => void {
    this.sseEmitter.on("sse", listener);
    return () => { this.sseEmitter.off("sse", listener); };
  }

  public async shutdown(): Promise<void> {
    this.turnDriver.close();
    clearInterval(this.idleScanTimer);
    this.wakeups.close();
    this.unsubNotifications();
    this.unsubExit();
    this.unsubBlocked();
  }

  public listSwarms(includeArchived = false): SwarmRecord[] {
    return this.store.listSwarms(includeArchived);
  }

  public getFullBrief(swarmId: string, seq: number): string | null {
    return this.store.getFullBrief(swarmId, seq);
  }

  public getAllowedRootsForSwarm(swarmId: string): string[] {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) return [];
    const paths = getSwarmPaths(this.swarmHome);
    const roots = new Set<string>([
      canonicalizePath(swarm.cwd),
      path.join(paths.swarmsDir, swarmId),
      path.join(paths.worktreesDir, swarmId),
      path.join(paths.clonesDir, swarmId)
    ]);
    if (swarm.repoRoot && !swarm.binding) roots.add(canonicalizePath(swarm.repoRoot));
    for (const m of this.store.listMembers(swarmId, { includeKilled: true })) {
      roots.add(canonicalizePath(m.workspacePath));
    }
    return Array.from(roots);
  }

  public getSwarmSnapshot(swarmId: string): SwarmSnapshot {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) throw new SwarmError("MEMBER_NOT_FOUND", `Swarm "${swarmId}" does not exist.`, { swarmId });
    const status = this.roster.buildSwarmStatusOutput(swarm, true, true);
    const completedMembers = this.store.listCompletedMemberDoneSeqs(swarmId);
    for (const member of status.members) {
      if (completedMembers[member.name] !== undefined) {
        member.last_done_seq = completedMembers[member.name]!;
      }
    }
    const recentRecords = this.store.queryMessages({
      swarmId,
      limit: 100,
      channel: "*",
      includeBriefBodies: false
    });
    const hasMoreMessages =
      recentRecords.length > 0 &&
      this.store.listMessagesBefore(swarmId, recentRecords[0]!.seq, 1).length > 0;
    const latestTurnDiffs = this.workspaceOps.getLatestDiffsForSwarm(swarmId);
    return {
      swarm,
      status,
      recentMessages: recentRecords.map(toWebMessageView),
      plan: swarm.plan,
      swarmStatus: swarm.status,
      cwd: swarm.cwd,
      hasMoreMessages,
      latestTurnDiffs,
      completedMembers
    };
  }

  public listMessagesBefore(swarmId: string, beforeSeq: number, limit: number): BoardMessageView[] {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) throw new SwarmError("MEMBER_NOT_FOUND", `Swarm "${swarmId}" does not exist.`, { swarmId });
    return this.store.listMessagesBefore(swarmId, beforeSeq, limit).map(toWebMessageView);
  }

  public async postSystemMessage(
    swarmId: string,
    text: string,
    channel: string = MAIN_CHANNEL_NAME
  ): Promise<PostMessageOutput> {
    const swarm = this.store.getSwarm(swarmId);
    if (!swarm) throw new SwarmError("MEMBER_NOT_FOUND", `Swarm "${swarmId}" does not exist.`, { swarmId });
    const recipients = this.router.resolveRecipients({ swarmId, senderInstanceId: "system", channel, text });
    const record = this.store.appendMessage({
      swarmId,
      channelName: channel,
      senderInstanceId: "system",
      senderName: "monitor",
      kind: inferMessageKind(undefined, text),
      text,
      mentions: recipients.map((r) => ({ targetInstanceId: r.member.instanceId, mentionToken: r.mentionToken }))
    });
    this.emitSse({ type: "message_posted", swarmId, message: toWebMessageView(record) });
    return this.turnDriver.dispatchToRecipients(swarm, record, recipients, "queue");
  }

  public async handleSwarmTool(caller: CallerContext, input: SwarmToolInput): Promise<SwarmToolOutput> {
    let result: SwarmToolOutput;
    switch (input.action) {
      case "status": result = await this.roster.handleStatus(caller); break;
      case "bind": result = await this.roster.handleBind(caller, input); break;
      case "models": result = await this.roster.handleModels(caller, input.all ?? false, input.model_provider); break;
      case "title": result = await this.roster.handleTitle(caller, input); break;
      case "channel": result = await this.roster.handleChannel(caller, input); break;
      case "add": result = await this.roster.handleAdd(caller, input); break;
      case "model": result = await this.roster.handleModel(caller, input); break;
      case "kill": result = await this.roster.handleKill(caller, input); break;
      case "merge": result = await this.roster.handleMerge(caller, input); break;
      default: {
        const exhaustive: never = input.action;
        throw new SwarmError("INVALID_NAME", `Unknown swarm action: ${String(exhaustive)}`);
      }
    }
    if (caller.role === "coordinator") {
      const swarmId = "swarm_id" in result ? result.swarm_id : caller.swarmId;
      if (swarmId) {
        this.monitor?.recordCoordinatorActivity?.(swarmId);
      } else {
        const active = await this.roster.resolveCallerContext(caller, { createIfMissing: false });
        if (active.swarm) this.monitor?.recordCoordinatorActivity?.(active.swarm.swarmId);
      }
    }
    return result;
  }

  public async handlePostMessage(caller: CallerContext, input: PostMessageInput): Promise<PostMessageOutput> {
    const trimmedText = input.text?.trim();
    if (!trimmedText) throw new SwarmError("INVALID_NAME", "post_message text must be non-empty.");
    const kind = inferMessageKind(input.kind, trimmedText);
    let resolved = await this.roster.resolveCallerContext(caller, { createIfMissing: false });
    if (!resolved.swarm || resolved.swarm.status !== "ACTIVE") {
      if (caller.role === "coordinator" && kind === "contract") {
        resolved = await this.roster.resolveCallerContext(caller, { createIfMissing: true });
      } else {
        throw new SwarmError(
          "MEMBER_NOT_FOUND",
          'No active swarm exists for post_message (the previous swarm may already be COMPLETED). Start a swarm with swarm{action:"title"} or swarm{action:"add"} first.'
        );
      }
    }
    const swarm = resolved.swarm!;
    const defaultChannel =
      resolved.actorMember?.role === "worker"
        ? (resolved.actorMember.channels.find((c) => c !== MAIN_CHANNEL_NAME) ?? MAIN_CHANNEL_NAME)
        : MAIN_CHANNEL_NAME;
    const channelName = input.channel?.trim() || defaultChannel;
    const delivery: DeliveryMode = input.delivery ?? "queue";

    const route = () => this.router.resolveRecipients({
      swarmId: swarm.swarmId,
      senderInstanceId: resolved.actorInstanceId,
      channel: channelName,
      text: trimmedText
    });

    const publish = (recipients: ReturnType<typeof route>) => {
      if ((delivery === "steer" || delivery === "interrupt") && caller.role === "worker") {
        for (const r of recipients) {
          if (!this.store.isAncestorOf(swarm.swarmId, caller.instanceId, r.member.instanceId)) {
            throw new SwarmError(
              "PERMISSION_DENIED",
              `Worker "${caller.logicalName}" may only steer or interrupt its own helper descendants (rejected target: "${r.member.logicalName}").`,
              { target: r.member.instanceId }
            );
          }
        }
      }
      const record = this.store.appendMessage({
        swarmId: swarm.swarmId,
        channelName,
        senderInstanceId: resolved.actorInstanceId,
        senderName: resolved.actorName,
        kind,
        text: trimmedText,
        artifacts: input.artifacts ?? [],
        deliveryMode: delivery,
        mentions: recipients.map((r) => ({ targetInstanceId: r.member.instanceId, mentionToken: r.mentionToken }))
      });
      if (caller.role === "coordinator") this.monitor?.recordCoordinatorActivity?.(swarm.swarmId);
      this.store.resolveMonitorAlertsOnPost(swarm.swarmId, resolved.actorInstanceId);
      return { record, recipients };
    };
    const { record, recipients } = kind === "done" && caller.role !== "user"
      ? await this.roster.publishDone(swarm.swarmId, resolved.actorInstanceId, route, publish)
      : publish(route());

    this.emitSse({ type: "message_posted", swarmId: swarm.swarmId, message: toWebMessageView(record) });
    const postResult = await this.turnDriver.dispatchToRecipients(swarm, record, recipients, delivery);
    if (caller.role === "worker") {
      const warning =
        recipients.length === 0 && (kind === "done" || kind === "blocker" || kind === "review")
          ? "No @mention was included in your post; @coordinator and peers were not woken. Include @coordinator (or the next acting peer) if someone needs to act on this message."
          : undefined;
      const unreadMentions = this.wakeups.collectUnreadMentionsForWorker(
        swarm.swarmId,
        caller.instanceId,
        record.seq
      );
      if (unreadMentions.length > 0 || warning) {
        return {
          ...postResult,
          ...(unreadMentions.length > 0 ? { unread_mentions: unreadMentions } : {}),
          ...(warning ? { warning } : {})
        };
      }
    }
    return postResult;
  }

  public async handleReadBoard(caller: CallerContext, input: ReadBoardInput): Promise<ReadBoardOutput> {
    const resolved = await this.roster.resolveCallerContext(caller, { createIfMissing: false });
    return readBoard(this.store, this.router, caller, input, resolved, (swarm) =>
      this.roster.buildSwarmStatusOutput(swarm, true)
    );
  }

  public async handleSwarmWait(
    caller: CallerContext,
    input: SwarmWaitInput,
    onProgress?: ProgressReporter,
    signal?: AbortSignal
  ): Promise<SwarmWaitOutput> {
    const resolved = await this.roster.resolveCallerContext(caller, { createIfMissing: false });
    return this.wakeups.wait(caller, input, resolved, onProgress, signal);
  }

  public async cleanSwarm(swarmId: string, force = false): Promise<{ deletedThreads: number; swarmId: string }> {
    return this.roster.cleanSwarm(swarmId, force);
  }

  private emitMemberUpdated(member: MemberRecord): void {
    this.emitSse({
      type: "member_updated",
      swarmId: member.swarmId,
      member: this.roster.toMemberStatusView(member, true, true)
    });
  }

  private emitSse(event: SwarmSseEvent): void {
    this.sseEmitter.emit("sse", event);
  }
}
