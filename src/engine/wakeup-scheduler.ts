import { EventEmitter } from "node:events";
import { COORDINATOR_INSTANCE_ID, COORDINATOR_LOGICAL_NAME } from "../shared/constants.js";
import type {
  BoardMessageRecord,
  CallerContext,
  IAppServerClient,
  IMentionRouter,
  MemberRecord,
  MessageArtifact,
  PostMessageUnreadMentionView,
  ProgressReporter,
  SwarmRecord,
  SwarmWaitInput,
  SwarmWaitOutput
} from "../shared/contracts.js";
import { type SwarmStore, toBoardMessageView } from "../store/swarm-store.js";
import type { WorkerTransport } from "./worker-transport.js";
import { turnSettings } from "./model-settings.js";

interface PendingWakeTimer {
  firstScheduledAtMs: number;
  timer: NodeJS.Timeout;
}

function hasUrgentCoordinatorMessage(messages: readonly BoardMessageRecord[]): boolean {
  return messages.some(
    (m) =>
      m.kind === "blocker" ||
      m.kind === "question" ||
      m.senderInstanceId === "user" ||
      m.senderInstanceId === "system"
  );
}

function isBriefAddressedTo(
  message: BoardMessageRecord,
  recipientInstanceId: string,
  recipientName: string
): boolean {
  if (message.kind !== "brief") return false;
  const headerMatch = /^\[brief -> @([^\s|]+)\s*\|/.exec(message.bodyText);
  if (headerMatch) {
    if (headerMatch[1].toLowerCase() !== recipientName.toLowerCase()) {
      return false;
    }
    return (
      message.mentions.length === 0 ||
      message.mentions.some((mt) => mt.targetInstanceId === recipientInstanceId)
    );
  }
  return message.mentions.some((mt) => mt.targetInstanceId === recipientInstanceId);
}

const WAKEUP_INLINE_MAX_CHARS = 2048;
const WAKEUP_PREVIEW_MAX_CHARS = 100;
const WAKEUP_MAX_IMPORTANT_CONTEXT_LINES = 8;

const IMPORTANT_UNRELATED_KINDS = new Set(["contract", "decision", "blocker"]);

export interface WakeupSchedulerOptions {
  verifyBinding?: (swarm: SwarmRecord) => Promise<void>;
  postSystemMessage?: (swarmId: string, text: string) => Promise<unknown>;
  onError?: (entry: Record<string, unknown>) => void;
  hasTurnCompleted?: (turnId: string) => boolean;
  activeWriterBackoffMs?: number;
}

function isThreadNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /thread not found|no rollout found/i.test(msg);
}

function isActiveWriterError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /already has an active writer/i.test(msg);
}

function formatArtifactsSuffix(artifacts: readonly MessageArtifact[]): string {
  if (!artifacts || artifacts.length === 0) return "";
  const parts = artifacts
    .slice(0, 8)
    .map((a) => {
      const target = a.path ?? a.commit ?? a.summary ?? "";
      return target ? `${a.kind}:${target}` : a.kind;
    });
  const suffix = artifacts.length > 8 ? `, +${artifacts.length - 8} more` : "";
  return ` [artifacts: ${parts.join(", ")}${suffix}]`;
}

function formatCompactIndexLine(
  m: BoardMessageRecord,
  sourceText: string,
  charCount = sourceText.length
): string {
  const singleLine = sourceText.replace(/\s+/g, " ").trim();
  const preview =
    singleLine.length > WAKEUP_PREVIEW_MAX_CHARS
      ? `${singleLine.slice(0, WAKEUP_PREVIEW_MAX_CHARS)}...`
      : singleLine;
  return `#${m.seq} [${m.channel}] (${m.kind}) ${m.senderName} — ${charCount}c: ${preview}; call read_board{seqs:[${m.seq}]}.`;
}

function formatWakeupPrompt(
  recipientInstanceId: string,
  recipientName: string,
  parentName: string,
  sinceCursor: number,
  pendingMessages: readonly BoardMessageRecord[],
  otherUnreadMessages: readonly BoardMessageRecord[],
  fullBriefLookup: (seq: number) => string | null
): string {
  const importantContext: BoardMessageRecord[] = [];
  const collapsedContext: BoardMessageRecord[] = [];
  for (const m of otherUnreadMessages) {
    if (IMPORTANT_UNRELATED_KINDS.has(m.kind)) {
      importantContext.push(m);
    } else {
      collapsedContext.push(m);
    }
  }
  const keptImportant = importantContext.slice(-WAKEUP_MAX_IMPORTANT_CONTEXT_LINES);
  const droppedImportant = importantContext.slice(
    0,
    Math.max(0, importantContext.length - keptImportant.length)
  );
  const allCollapsed = [...droppedImportant, ...collapsedContext].sort((a, b) => a.seq - b.seq);

  const surfaced = [...pendingMessages, ...keptImportant].sort((a, b) => a.seq - b.seq);
  const totalUnread = pendingMessages.length + otherUnreadMessages.length;
  const lines: string[] = [
    `[swarm wakeup for @${recipientName} — ${pendingMessages.length} direct / ${totalUnread} total unread]`
  ];

  for (const m of surfaced) {
    if (m.kind === "brief") {
      if (isBriefAddressedTo(m, recipientInstanceId, recipientName)) {
        const full = fullBriefLookup(m.seq) ?? m.bodyText;
        lines.push(
          full.length <= WAKEUP_INLINE_MAX_CHARS
            ? `#${m.seq} [${m.channel}] (${m.kind}) ${m.senderName}: ${full}${formatArtifactsSuffix(m.artifacts)}`
            : formatCompactIndexLine(m, full, full.length)
        );
      } else {
        lines.push(formatCompactIndexLine(m, m.bodyText, m.briefCharCount ?? m.bodyText.length));
      }
      continue;
    }
    const isDirectMention = m.mentions.some((mt) => mt.targetInstanceId === recipientInstanceId);
    if (isDirectMention && m.bodyText.length <= WAKEUP_INLINE_MAX_CHARS) {
      lines.push(
        `#${m.seq} [${m.channel}] (${m.kind}) ${m.senderName}: ${m.bodyText}${formatArtifactsSuffix(m.artifacts)}`
      );
    } else {
      lines.push(formatCompactIndexLine(m, m.bodyText, m.bodyText.length));
    }
  }

  if (allCollapsed.length > 0) {
    const firstSeq = allCollapsed[0]!.seq;
    const lastSeq = allCollapsed[allCollapsed.length - 1]!.seq;
    const range = firstSeq === lastSeq ? `#${firstSeq}` : `#${firstSeq}..#${lastSeq}`;
    lines.push(
      `[+${allCollapsed.length} other unread board post(s) (${range}); call read_board{since:${sinceCursor}} if needed]`
    );
  }

  lines.push(
    `Act on messages requesting work from you and post your result naming only the next acting peer (or @${parentName} [done] ...). If this wakeup is purely informational (e.g., a peer [done] confirming your completed work) and needs no action, end your turn silently without posting a courtesy reply.`
  );
  return lines.join("\n\n");
}

export class WakeupScheduler {
  private readonly coordinatorWakeEmitter = new EventEmitter().setMaxListeners(200);
  private readonly wakeupTimers = new Map<string, PendingWakeTimer>();
  private readonly inFlightWakeups = new Set<string>();
  private readonly rescheduleAfterFlight = new Set<string>();
  private readonly steeredSeqs = new Map<string, Set<number>>();
  private readonly turnStartDeliveredSeq = new Map<string, number>();
  private readonly memberRpcLocks = new Map<string, Promise<void>>();
  private readonly activeWriterRetries = new Map<string, number>();
  private shuttingDown = false;

  public constructor(
    private readonly store: SwarmStore,
    private readonly appServer: IAppServerClient,
    private readonly router: IMentionRouter,
    private readonly workerTransport: WorkerTransport,
    private readonly emitMemberUpdated: (member: MemberRecord) => void,
    private readonly onCoordinatorWait: (swarmId: string, inWait: boolean) => void,
    private readonly wakeupDebounceMs: number,
    private readonly wakeupMaxDelayMs: number,
    private readonly coordinatorHeartbeatMs: number,
    private readonly coordinatorLeaseMs: number,
    private readonly options: WakeupSchedulerOptions = {}
  ) {}

  public markSteeredSeq(swarmId: string, instanceId: string, seq: number): void {
    const key = `${swarmId}:${instanceId}`;
    let set = this.steeredSeqs.get(key);
    if (!set) {
      set = new Set<number>();
      this.steeredSeqs.set(key, set);
    }
    set.add(seq);
  }

  public hasSteeredSeq(swarmId: string, instanceId: string, seq: number): boolean {
    return this.steeredSeqs.get(`${swarmId}:${instanceId}`)?.has(seq) ?? false;
  }

  public pruneSteeredSeqs(swarmId: string, instanceId: string, upToSeq: number): void {
    const key = `${swarmId}:${instanceId}`;
    const set = this.steeredSeqs.get(key);
    if (!set) return;
    for (const seq of set) {
      if (seq <= upToSeq) set.delete(seq);
    }
    if (set.size === 0) this.steeredSeqs.delete(key);
  }

  public getTurnStartDeliveredSeq(swarmId: string, instanceId: string): number | undefined {
    return this.turnStartDeliveredSeq.get(`${swarmId}:${instanceId}`);
  }

  public clearTurnStartDeliveredSeq(swarmId: string, instanceId: string): void {
    this.turnStartDeliveredSeq.delete(`${swarmId}:${instanceId}`);
  }

  public async withMemberRpcLock<T>(
    swarmId: string,
    instanceId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const key = `${swarmId}:${instanceId}`;
    const prev = this.memberRpcLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => undefined).then(() => gate);
    this.memberRpcLocks.set(key, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.memberRpcLocks.get(key) === tail) {
        this.memberRpcLocks.delete(key);
      }
    }
  }

  public hasPendingStart(member: MemberRecord): boolean {
    const key = `${member.swarmId}:${member.instanceId}`;
    return this.wakeupTimers.has(key) || this.inFlightWakeups.has(key) || this.memberRpcLocks.has(key);
  }

  public async startWorkerTurnWithRecovery(params: {
    swarm: SwarmRecord;
    member: MemberRecord;
    input: Array<{ type: "text"; text: string; text_elements: [] }>;
    resumeIfStopped?: boolean;
  }): Promise<{ turn: { id: string } } | { alreadyBusy: true }> {
    const { swarm, input, resumeIfStopped = true } = params;
    const backoffMs = this.options.activeWriterBackoffMs ?? 250;
    const sleep = (ms: number): Promise<void> =>
      ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();

    return this.withMemberRpcLock(swarm.swarmId, params.member.instanceId, async () => {
      const member = this.store.getMemberByInstanceId(swarm.swarmId, params.member.instanceId);
      if (!member || member.phase !== "RUNNING" || !member.threadId ||
          this.store.getSwarm(swarm.swarmId)?.status !== "ACTIVE") return { alreadyBusy: true };
      if (swarm.binding?.workspace_path === member.workspacePath) {
        await this.options.verifyBinding?.(swarm);
        if (this.shuttingDown || this.store.getMemberByInstanceId(swarm.swarmId, member.instanceId)?.phase !== "RUNNING" ||
            this.store.getSwarm(swarm.swarmId)?.status !== "ACTIVE") return { alreadyBusy: true };
      }
      const startRpc = async (): Promise<{ turn: { id: string } }> =>
        this.appServer.request<{ turn: { id: string } }>("turn/start", {
          threadId: member.threadId!,
          ...turnSettings(member),
          input
        });

      const resumeWithBackoff = async (): Promise<"ok" | "busy"> => {
        try {
          await this.workerTransport.resume(swarm, member);
          return "ok";
        } catch (err) {
          if (!isActiveWriterError(err)) throw err;
          await sleep(backoffMs);
          if (this.shuttingDown) return "busy";
          try {
            await this.workerTransport.resume(swarm, member);
            return "ok";
          } catch (retryErr) {
            if (isActiveWriterError(retryErr)) return "busy";
            throw retryErr;
          }
        }
      };

      if (resumeIfStopped && member.runState === "stopped") {
        const resumed = await resumeWithBackoff();
        if (resumed === "busy") {
          return { alreadyBusy: true };
        }
        const afterResume = this.store.getMemberByInstanceId(swarm.swarmId, member.instanceId);
        if (!afterResume || afterResume.phase !== "RUNNING" || this.shuttingDown) {
          return { alreadyBusy: true };
        }
      }

      try {
        return await startRpc();
      } catch (err) {
        if (isThreadNotFoundError(err)) {
          const resumed = await resumeWithBackoff();
          if (resumed === "busy") {
            return { alreadyBusy: true };
          }
          const afterResume = this.store.getMemberByInstanceId(swarm.swarmId, member.instanceId);
          if (!afterResume || afterResume.phase !== "RUNNING" || this.shuttingDown) {
            return { alreadyBusy: true };
          }
          try {
            return await startRpc();
          } catch (retryErr) {
            if (isActiveWriterError(retryErr)) return { alreadyBusy: true };
            throw retryErr;
          }
        }
        if (isActiveWriterError(err)) {
          await sleep(backoffMs);
          if (this.shuttingDown) return { alreadyBusy: true };
          try {
            return await startRpc();
          } catch (retryErr) {
            if (isActiveWriterError(retryErr)) return { alreadyBusy: true };
            throw retryErr;
          }
        }
        throw err;
      }
    });
  }

  /**
   * Piggyback unread direct @mentions queued while a worker was mid-turn onto its
   * post_message response so it can handle them in-turn instead of triggering an echo wakeup.
   */
  public collectUnreadMentionsForWorker(
    swarmId: string,
    instanceId: string,
    beforeSeq: number
  ): PostMessageUnreadMentionView[] {
    const member = this.store.getMemberByInstanceId(swarmId, instanceId);
    if (!member || member.role !== "worker" || member.phase !== "RUNNING") {
      return [];
    }
    const sinceCursor = Math.max(member.waitSince, member.lastDeliveredSeq);
    const rawPending = this.store.getPendingWakeMessages({
      swarmId,
      instanceId,
      role: "worker",
      since: sinceCursor,
      mentionsOnly: true
    });
    const unread = rawPending.filter(
      (m) => m.seq < beforeSeq && !this.hasSteeredSeq(swarmId, instanceId, m.seq)
    );
    if (unread.length === 0) {
      return [];
    }
    const views: PostMessageUnreadMentionView[] = [];
    for (const m of unread) {
      this.markSteeredSeq(swarmId, instanceId, m.seq);
      const sourceText =
        m.kind === "brief" && isBriefAddressedTo(m, instanceId, member.logicalName)
          ? (this.store.getFullBrief(swarmId, m.seq) ?? m.bodyText)
          : m.bodyText;
      views.push({
        seq: m.seq,
        channel: m.channel,
        kind: m.kind,
        sender: m.senderName,
        text:
          sourceText.length <= WAKEUP_INLINE_MAX_CHARS
            ? `${sourceText}${formatArtifactsSuffix(m.artifacts)}`
            : formatCompactIndexLine(m, sourceText, sourceText.length)
      });
    }
    return views;
  }

  public signal(swarmId: string): void {
    this.coordinatorWakeEmitter.emit("wake:" + swarmId);
  }

  public cancel(swarmId: string, instanceId: string): void {
    const key = swarmId + ":" + instanceId;
    const pending = this.wakeupTimers.get(key);
    if (pending) clearTimeout(pending.timer);
    this.wakeupTimers.delete(key);
    this.rescheduleAfterFlight.delete(key);
  }

  public close(): void {
    this.shuttingDown = true;
    for (const { timer } of this.wakeupTimers.values()) clearTimeout(timer);
    this.wakeupTimers.clear();
    this.rescheduleAfterFlight.clear();
    this.steeredSeqs.clear();
    this.turnStartDeliveredSeq.clear();
    this.activeWriterRetries.clear();
    this.coordinatorWakeEmitter.emit("shutdown");
  }

  public countWorkingWorkers(swarmId: string): number {
    return this.store
      .listMembers(swarmId, { includeKilled: false })
      .filter((m) => m.role === "worker" && m.runState === "working").length;
  }

  private getWorkerRunStates(swarmId: string): {
    workingMembers: string[];
    waitingMembers: string[];
    stoppedMembers: string[];
  } {
    const aliveWorkers = this.store
      .listMembers(swarmId, { includeKilled: false })
      .filter((m) => m.role === "worker");
    return {
      workingMembers: aliveWorkers.filter((m) => m.runState === "working").map((m) => m.logicalName),
      waitingMembers: aliveWorkers.filter((m) => m.runState === "waiting").map((m) => m.logicalName),
      stoppedMembers: aliveWorkers.filter((m) => m.runState === "stopped").map((m) => m.logicalName)
    };
  }

  public async wait(
    caller: CallerContext,
    input: SwarmWaitInput,
    resolved: { swarm: SwarmRecord | null; actorMember: MemberRecord | null },
    onProgress?: ProgressReporter,
    abortSignal?: AbortSignal
  ): Promise<SwarmWaitOutput> {
    const mentionsOnly = input.mentions_only ?? true;
    if (!resolved.swarm) {
      return { status: "woken", head_seq: 0, messages: [] };
    }
    const swarmId = resolved.swarm.swarmId;

    // A history lookup may resolve the last closed team. Do not park a
    // finished coordinator, advance cursors or refresh its activity clock.
    const current = this.store.getSwarm(swarmId);
    if (current?.status !== "ACTIVE")
      return { status: "woken", head_seq: current?.headSeq ?? resolved.swarm.headSeq, messages: [] };

    // Track A (Legacy compat if worker invokes swarm_wait): fast-path unread check or immediate park note (no parkArmed state)
    if (caller.role === "worker") {
      const fastMatches = this.store.getPendingWakeMessages({
        swarmId,
        instanceId: caller.instanceId,
        role: "worker",
        since: input.since,
        mentionsOnly
      });
      if (fastMatches.length > 0) {
        const maxSeq = fastMatches[fastMatches.length - 1].seq;
        this.store.updateMemberRuntime(swarmId, caller.instanceId, {
          lastReadSeq: Math.max(resolved.actorMember!.lastReadSeq, maxSeq),
          lastDeliveredSeq: Math.max(resolved.actorMember!.lastDeliveredSeq, maxSeq)
        });
        return {
          status: "woken",
          head_seq: this.store.getSwarm(swarmId)!.headSeq,
          messages: fastMatches.map((m) => toBoardMessageView(m, false))
        };
      }

      const wakeMode = mentionsOnly ? "mentions" : "anything";
      const updated = this.store.updateMemberRuntime(swarmId, caller.instanceId, {
        wakeMode,
        waitSince: input.since,
        lastReadSeq: Math.max(resolved.actorMember!.lastReadSeq, input.since),
        lastDeliveredSeq: Math.max(resolved.actorMember!.lastDeliveredSeq, input.since)
      });
      this.emitMemberUpdated(updated);
      return {
        status: "parked",
        wait_since: input.since,
        wake_mode: wakeMode,
        directive: "Workers park automatically when their turn finishes; end your turn now without further tool calls."
      };
    }

    // Track B: Interactive Coordinator (or User) -> async wait with progress heartbeats
    this.onCoordinatorWait(swarmId, true);
    try {
      const waitUntil = input.wait_until ?? "mention";
      this.store.updateMemberRuntime(swarmId, COORDINATOR_INSTANCE_ID, {
        runState: "waiting",
        wakeMode: mentionsOnly ? "mentions" : "anything",
        waitSince: input.since,
        lastReadSeq: Math.max(resolved.actorMember?.lastReadSeq ?? 0, input.since)
      });

      const checkCoordinatorWake = (): BoardMessageRecord[] =>
        this.store.getPendingWakeMessages({
          swarmId,
          instanceId: COORDINATOR_INSTANCE_ID,
          role: "coordinator",
          since: input.since,
          mentionsOnly
        });

      let sawWorking = this.countWorkingWorkers(swarmId) > 0;
      const shouldResolveCoordinatorWait = (
        matches: readonly BoardMessageRecord[],
        workingCount: number
      ): boolean => {
        if (waitUntil !== "all_idle") return matches.length > 0;
        if (hasUrgentCoordinatorMessage(matches)) return true;
        return workingCount === 0 && (matches.length > 0 || sawWorking);
      };

      const buildCoordinatorWokenOutput = (matches: readonly BoardMessageRecord[]): SwarmWaitOutput => {
        const states = this.getWorkerRunStates(swarmId);
        const currentCoord = this.store.getMemberByInstanceId(swarmId, COORDINATOR_INSTANCE_ID);
        if (matches.length > 0) {
          const maxSeq = matches[matches.length - 1].seq;
          this.store.updateMemberRuntime(swarmId, COORDINATOR_INSTANCE_ID, {
            runState: "working",
            lastReadSeq: Math.max(currentCoord?.lastReadSeq ?? 0, maxSeq),
            lastDeliveredSeq: Math.max(currentCoord?.lastDeliveredSeq ?? 0, maxSeq)
          });
        } else {
          this.store.updateMemberRuntime(swarmId, COORDINATOR_INSTANCE_ID, { runState: "working" });
        }
        const headSeq = this.store.getSwarm(swarmId)?.headSeq ?? input.since;
        const matchSeqs = new Set(matches.map((m) => m.seq));
        const otherUnreadSeqs = this.store
          .queryMessages({
            swarmId,
            since: input.since,
            limit: 200,
            channel: "*",
            includeBriefBodies: false
          })
          .filter(
            (m) =>
              m.seq <= headSeq &&
              m.kind !== "control" &&
              m.senderInstanceId !== COORDINATOR_INSTANCE_ID &&
              !matchSeqs.has(m.seq)
          )
          .map((m) => m.seq);

        return {
          status: "woken",
          head_seq: headSeq,
          messages: matches.map((m) => toBoardMessageView(m, false)),
          working_members: states.workingMembers,
          waiting_members: states.waitingMembers,
          stopped_members: states.stoppedMembers,
          ...(otherUnreadSeqs.length > 0 ? { other_unread_seqs: otherUnreadSeqs } : {})
        };
      };

      const immediate = checkCoordinatorWake();
      const initialWorkingCount = this.countWorkingWorkers(swarmId);
      if (shouldResolveCoordinatorWait(immediate, initialWorkingCount)) {
        return buildCoordinatorWokenOutput(immediate);
      }

      return await new Promise<SwarmWaitOutput>((resolve) => {
        let settled = false;
        const finish = (output: SwarmWaitOutput): void => {
          if (settled) return;
          settled = true;
          clearInterval(heartbeatTimer);
          clearTimeout(leaseTimer);
          this.coordinatorWakeEmitter.off(`wake:${swarmId}`, onWakeSignal);
          this.coordinatorWakeEmitter.off("shutdown", onShutdown);
          abortSignal?.removeEventListener("abort", onAbort);
          resolve(output);
        };

        const onWakeSignal = (): void => {
          const workingCount = this.countWorkingWorkers(swarmId);
          if (workingCount > 0) sawWorking = true;
          const matches = checkCoordinatorWake();
          if (shouldResolveCoordinatorWait(matches, workingCount)) {
            finish(buildCoordinatorWokenOutput(matches));
          }
        };

        const onShutdown = (): void => {
          const states = this.getWorkerRunStates(swarmId);
          finish({
            status: "woken",
            head_seq: this.store.getSwarm(swarmId)?.headSeq ?? input.since,
            messages: [],
            working_members: states.workingMembers,
            waiting_members: states.waitingMembers,
            stopped_members: states.stoppedMembers
          });
        };

        const onAbort = (): void => onShutdown();

        const heartbeatTimer = setInterval(() => {
          const s = this.store.getSwarm(swarmId);
          if (s?.status !== "ACTIVE") {
            onShutdown();
            return;
          }
          const workingNames = this.store
            .listMembers(swarmId, { includeKilled: false })
            .filter((m) => m.role === "worker" && m.runState === "working")
            .map((m) => m.logicalName);
          onProgress?.({
            message: `Waiting on swarm "${s.title}" (working: ${
              workingNames.length > 0 ? workingNames.join(", ") : "none"
            } | head: #${s.headSeq})`
          });
        }, this.coordinatorHeartbeatMs);
        heartbeatTimer.unref();

        const leaseTimer = setTimeout(() => {
          const s = this.store.getSwarm(swarmId);
          const workingNames = this.store
            .listMembers(swarmId, { includeKilled: false })
            .filter((m) => m.role === "worker" && m.runState === "working")
            .map((m) => m.logicalName);
          finish({
            status: "lease_renew_needed",
            head_seq: s?.headSeq ?? input.since,
            working_members: workingNames,
            note: "Workers are still running; call swarm_wait again with the same since to continue waiting."
          });
        }, this.coordinatorLeaseMs);
        leaseTimer.unref();

        this.coordinatorWakeEmitter.on(`wake:${swarmId}`, onWakeSignal);
        this.coordinatorWakeEmitter.on("shutdown", onShutdown);
        if (abortSignal?.aborted) onAbort();
        else abortSignal?.addEventListener("abort", onAbort, { once: true });
      });
    } finally {
      this.onCoordinatorWait(swarmId, false);
      const coordinator = this.store.getMemberByInstanceId(swarmId, COORDINATOR_INSTANCE_ID);
      if (coordinator?.runState === "waiting") {
        this.store.updateMemberRuntime(swarmId, COORDINATOR_INSTANCE_ID, { runState: "working" });
      }
    }
  }

  public schedule(swarmId: string, instanceId: string, overrideDelayMs?: number): void {
    if (this.shuttingDown) return;
    const key = `${swarmId}:${instanceId}`;
    if (this.inFlightWakeups.has(key)) {
      this.rescheduleAfterFlight.add(key);
      return;
    }
    const now = Date.now();
    const existing = this.wakeupTimers.get(key);
    let firstAt = now;
    if (existing) {
      clearTimeout(existing.timer);
      firstAt = existing.firstScheduledAtMs;
    }
    const elapsed = now - firstAt;
    const delay =
      overrideDelayMs !== undefined
        ? overrideDelayMs
        : Math.max(0, Math.min(this.wakeupDebounceMs, this.wakeupMaxDelayMs - elapsed));

    const timer = setTimeout(() => {
      this.wakeupTimers.delete(key);
      void this.executeWorkerWakeup(swarmId, instanceId);
    }, delay);
    timer.unref();
    this.wakeupTimers.set(key, { firstScheduledAtMs: firstAt, timer });
  }

  private async executeWorkerWakeup(swarmId: string, instanceId: string): Promise<void> {
    if (this.shuttingDown) return;
    const key = `${swarmId}:${instanceId}`;
    if (this.inFlightWakeups.has(key)) {
      this.rescheduleAfterFlight.add(key);
      return;
    }
    this.inFlightWakeups.add(key);
    let failed = false;
    let logicalName = instanceId;

    try {
      const member = this.store.getMemberByInstanceId(swarmId, instanceId);
      if (!member || member.phase !== "RUNNING" || !member.threadId) return;
      logicalName = member.logicalName;
      if (member.runState === "working" && member.activeTurnId !== null) return;

      const sinceCursor = Math.max(member.waitSince, member.lastDeliveredSeq);
      this.pruneSteeredSeqs(swarmId, instanceId, sinceCursor);

      const rawPending = this.store.getPendingWakeMessages({
        swarmId,
        instanceId,
        role: "worker",
        since: sinceCursor,
        mentionsOnly: member.wakeMode === "mentions"
      });
      if (rawPending.length === 0) return;

      const pending = rawPending.filter((m) => !this.hasSteeredSeq(swarmId, instanceId, m.seq));
      if (pending.length === 0) {
        const maxSteeredSeq = rawPending[rawPending.length - 1]!.seq;
        const nextDelivered = Math.max(member.lastDeliveredSeq, maxSteeredSeq);
        if (nextDelivered > member.lastDeliveredSeq) {
          this.store.updateMemberRuntime(swarmId, instanceId, {
            lastDeliveredSeq: nextDelivered
          });
        }
        this.pruneSteeredSeqs(swarmId, instanceId, nextDelivered);
        return;
      }

      const pendingSeqs = new Set(pending.map((m) => m.seq));
      const otherUnread = this.store
        .queryMessages({
          swarmId,
          since: sinceCursor,
          limit: 200,
          includeBriefBodies: false,
          viewer: { instanceId, role: "worker" }
        })
        .filter(
          (m) =>
            m.kind !== "control" &&
            m.senderInstanceId !== instanceId &&
            !pendingSeqs.has(m.seq) &&
            !this.hasSteeredSeq(swarmId, instanceId, m.seq) &&
            this.router.canMemberSeeMessage({ swarmId, instanceId, role: "worker", message: m })
        );

      const maxOtherSeq = otherUnread.length > 0 ? otherUnread[otherUnread.length - 1]!.seq : 0;
      const maxSeq = Math.max(
        pending[pending.length - 1]!.seq,
        rawPending[rawPending.length - 1]!.seq,
        maxOtherSeq
      );

      const swarm = this.store.getSwarm(swarmId);
      if (swarm?.status !== "ACTIVE") return;
      const parentName =
        (member.parentInstanceId
          ? this.store.getMemberByInstanceId(swarmId, member.parentInstanceId)?.logicalName
          : undefined) ?? COORDINATOR_LOGICAL_NAME;

      const prompt = formatWakeupPrompt(
        member.instanceId,
        member.logicalName,
        parentName,
        sinceCursor,
        pending,
        otherUnread,
        (seq) => this.store.getFullBrief(swarmId, seq)
      );

      this.turnStartDeliveredSeq.set(key, sinceCursor);

      const startOutcome = await this.startWorkerTurnWithRecovery({
        swarm,
        member,
        input: [{ type: "text", text: prompt, text_elements: [] }],
        resumeIfStopped: true
      });

      if ("alreadyBusy" in startOutcome) {
        this.turnStartDeliveredSeq.delete(key);
        const attempts = (this.activeWriterRetries.get(key) ?? 0) + 1;
        if (attempts <= 3 && !this.shuttingDown) {
          this.activeWriterRetries.set(key, attempts);
          const delayMs = (this.options.activeWriterBackoffMs ?? 250) * attempts;
          this.schedule(swarmId, instanceId, delayMs);
          return;
        }
        this.activeWriterRetries.delete(key);
        throw new Error(
          `thread ${member.threadId} already has an active writer after ${attempts} attempts`
        );
      }

      this.activeWriterRetries.delete(key);
      const turnRes = startOutcome;
      const latest = this.store.getMemberByInstanceId(swarmId, instanceId);
      if (!latest || latest.phase !== "RUNNING") return;
      const nextDeliveredSeq = Math.max(latest.lastDeliveredSeq, maxSeq);
      const alreadyCompleted = this.options.hasTurnCompleted?.(turnRes.turn.id) ?? false;
      const updated = alreadyCompleted
        ? this.store.updateMemberRuntime(swarmId, instanceId, {
            lastDeliveredSeq: nextDeliveredSeq
          })
        : this.store.updateMemberRuntime(swarmId, instanceId, {
            runState: "working",
            activeTurnId: turnRes.turn.id,
            idleSinceMs: null,
            lastDeliveredSeq: nextDeliveredSeq
          });
      this.pruneSteeredSeqs(swarmId, instanceId, nextDeliveredSeq);
      this.emitMemberUpdated(updated);
    } catch (err) {
      failed = true;
      this.turnStartDeliveredSeq.delete(key);
      const message = err instanceof Error ? err.message : String(err);
      this.options.onError?.({
        error_code: "turnStartFailed",
        swarm_id: swarmId,
        instance_id: instanceId,
        name: logicalName,
        message
      });
      const existing = this.store.getMemberByInstanceId(swarmId, instanceId);
      if (!existing) return;
      const updated = this.store.updateMemberRuntime(swarmId, instanceId, {
        runState: "stopped",
        activeTurnId: null,
        lastErrorCode: "turnStartFailed",
        lastErrorMessage: message
      });
      this.emitMemberUpdated(updated);
      const blockerText = `@coordinator [blocker] Failed to wake worker ${updated.logicalName} (${updated.instanceId}): ${message}`;
      if (this.options.postSystemMessage) {
        await this.options.postSystemMessage(swarmId, blockerText).catch(() => undefined);
      } else if (this.store.getSwarm(swarmId)) {
        const coord = this.store.getMemberByInstanceId(swarmId, COORDINATOR_INSTANCE_ID);
        this.store.appendMessage({
          swarmId,
          senderInstanceId: "system",
          senderName: "monitor",
          kind: "blocker",
          text: blockerText,
          mentions: coord
            ? [{ targetInstanceId: COORDINATOR_INSTANCE_ID, mentionToken: "@coordinator" }]
            : []
        });
      }
      this.signal(swarmId);
    } finally {
      this.inFlightWakeups.delete(key);
      if (this.rescheduleAfterFlight.delete(key) && !this.shuttingDown && !failed) {
        this.schedule(swarmId, instanceId);
      }
    }
  }
}
