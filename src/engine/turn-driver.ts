import { EventEmitter } from "node:events";
import type { ServerNotification } from "../protocol/types.js";
import { COORDINATOR_INSTANCE_ID, COORDINATOR_LOGICAL_NAME } from "../shared/constants.js";
import type {
  BoardMessageRecord,
  DeliveryMode,
  IAppServerClient,
  IDeterministicMonitor,
  IMentionRouter,
  MemberRecord,
  PostMessageOutput,
  SwarmRecord,
  SwarmSseEvent
} from "../shared/contracts.js";
import type { SwarmStore } from "../store/swarm-store.js";
import type { WakeupScheduler } from "./wakeup-scheduler.js";
import type { WorkspaceOps } from "./workspace-ops.js";

export const QUOTA_ERROR_CODES = new Set([
  "usageLimitExceeded",
  "rateLimitExceeded",
  "sessionBudgetExceeded",
  "policyCapacityUnavailable",
  "spendControlReached"
]);

export interface TurnDriverDeps {
  store: SwarmStore;
  appServer: IAppServerClient;
  router: IMentionRouter;
  workspaceOps: WorkspaceOps;
  wakeups: WakeupScheduler;
  emitSse: (event: SwarmSseEvent) => void;
  emitMemberUpdated: (member: MemberRecord) => void;
  postSystemMessage: (swarmId: string, text: string) => Promise<PostMessageOutput>;
  getMonitor: () => IDeterministicMonitor | null;
  getOwnedSwarmIds?: () => ReadonlySet<string>;
  idleEvictMs: number;
  interruptWaitTimeoutMs: number;
  transientRetryDelayMs?: number;
  compactWaitTimeoutMs?: number;
}

function isTransientUpstreamError(
  errorCode: string,
  rawCode: unknown,
  message: string
): boolean {
  if (rawCode && typeof rawCode === "object") {
    const nested = (rawCode as Record<string, unknown>)[errorCode];
    if (nested && typeof nested === "object") {
      const status = Number((nested as Record<string, unknown>).http_status_code);
      if (status === 429 || (status >= 500 && status <= 599)) {
        return true;
      }
    }
  }
  return /\b(429|502|503|504)\b|too many requests|service unavailable|bad gateway|gateway timeout|overloaded/i.test(
    message
  );
}

export class TurnDriver {
  private readonly turnCompletedEmitter = new EventEmitter().setMaxListeners(200);
  private readonly threadCompactedEmitter = new EventEmitter().setMaxListeners(200);
  private readonly notificationQueues = new Map<string, Promise<void>>();
  private readonly contextCompactRetried = new Set<string>();
  private readonly transientRetryCounts = new Map<string, number>();
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly completedTurnIds = new Set<string>();
  private shuttingDown = false;

  public constructor(private readonly deps: TurnDriverDeps) {}

  public markTurnCompleted(turnId: string): void {
    if (!turnId) return;
    if (this.completedTurnIds.size >= 500) {
      const oldest = this.completedTurnIds.values().next().value;
      if (oldest !== undefined) this.completedTurnIds.delete(oldest);
    }
    this.completedTurnIds.add(turnId);
  }

  public hasTurnCompleted(turnId: string): boolean {
    return this.completedTurnIds.has(turnId);
  }

  private isOwnedSwarm(swarmId: string): boolean {
    return !this.deps.getOwnedSwarmIds || this.deps.getOwnedSwarmIds().has(swarmId);
  }

  public close(): void {
    this.shuttingDown = true;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.threadCompactedEmitter.emit("shutdown");
  }

  private prepareCompactionWait(
    threadId: string,
    timeoutMs: number
  ): { promise: Promise<boolean>; cancel: () => void } {
    let settled = false;
    let resolveFn!: (compacted: boolean) => void;
    const eventName = `compacted:${threadId}`;
    const promise = new Promise<boolean>((resolve) => {
      resolveFn = resolve;
    });
    const finish = (compacted: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.threadCompactedEmitter.off(eventName, onCompacted);
      this.threadCompactedEmitter.off("shutdown", onShutdown);
      resolveFn(compacted);
    };
    const onCompacted = (): void => finish(true);
    const onShutdown = (): void => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();
    this.threadCompactedEmitter.once(eventName, onCompacted);
    this.threadCompactedEmitter.once("shutdown", onShutdown);
    return { promise, cancel: () => finish(false) };
  }

  private cancelRetryTimer(swarmId: string, instanceId: string): void {
    const key = `${swarmId}:${instanceId}`;
    const existing = this.retryTimers.get(key);
    if (existing) {
      clearTimeout(existing);
      this.retryTimers.delete(key);
    }
  }

  public waitForTurnCompleted(
    swarmId: string,
    instanceId: string,
    timeoutMs: number
  ): Promise<boolean> {
    const member = this.deps.store.getMemberByInstanceId(swarmId, instanceId);
    if (!member || member.activeTurnId === null) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const eventName = `done:${swarmId}:${instanceId}`;
      const timer = setTimeout(() => {
        this.turnCompletedEmitter.off(eventName, onDone);
        resolve(false);
      }, timeoutMs);
      timer.unref();
      const onDone = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      this.turnCompletedEmitter.once(eventName, onDone);
    });
  }

  public async dispatchToRecipients(
    swarm: SwarmRecord,
    record: BoardMessageRecord,
    recipients: ReadonlyArray<{ member: MemberRecord; mentionToken: string }>,
    delivery: DeliveryMode
  ): Promise<PostMessageOutput> {
    const wokenTargets: string[] = [];
    const steeredTargets: string[] = [];
    const interruptedTargets: string[] = [];
    const queuedTargets: string[] = [];

    const targetMap = new Map<string, MemberRecord>();
    for (const r of recipients) targetMap.set(r.member.instanceId, r.member);
    for (const m of this.deps.store.listMembers(swarm.swarmId, { includeKilled: false })) {
      if (
        m.instanceId !== record.senderInstanceId &&
        m.wakeMode === "anything" &&
        !targetMap.has(m.instanceId) &&
        this.deps.router.canMemberSeeMessage({
          swarmId: swarm.swarmId,
          instanceId: m.instanceId,
          role: m.role,
          message: record
        })
      ) {
        targetMap.set(m.instanceId, m);
      }
    }

    for (const target of targetMap.values()) {
      if (target.role === "coordinator") {
        this.deps.wakeups.signal(swarm.swarmId);
        wokenTargets.push(COORDINATOR_LOGICAL_NAME);
        continue;
      }

      const fresh = this.deps.store.getMemberByInstanceId(swarm.swarmId, target.instanceId);
      if (!fresh || fresh.phase !== "RUNNING") continue;

      if (fresh.runState === "waiting" || fresh.runState === "stopped") {
        this.deps.wakeups.schedule(swarm.swarmId, fresh.instanceId);
        wokenTargets.push(fresh.logicalName);
        continue;
      }

      if (delivery === "steer" && fresh.activeTurnId && fresh.threadId) {
        try {
          await this.deps.appServer.request("turn/steer", {
            threadId: fresh.threadId,
            expectedTurnId: fresh.activeTurnId,
            input: [
              {
                type: "text",
                text: `[swarm steer #${record.seq} from ${record.senderName}]: ${record.bodyText}`,
                text_elements: []
              }
            ]
          });
          const latest =
            this.deps.store.getMemberByInstanceId(swarm.swarmId, fresh.instanceId) ?? fresh;
          const hasEarlierPending = this.deps.store
            .getPendingWakeMessages({
              swarmId: swarm.swarmId,
              instanceId: latest.instanceId,
              role: "worker",
              since: latest.lastDeliveredSeq,
              mentionsOnly: latest.wakeMode === "mentions"
            })
            .some(
              (m) =>
                m.seq < record.seq &&
                !this.deps.wakeups.hasSteeredSeq(swarm.swarmId, latest.instanceId, m.seq)
            );
          if (!hasEarlierPending) {
            const nextDelivered = Math.max(latest.lastDeliveredSeq, record.seq);
            this.deps.store.updateMemberRuntime(swarm.swarmId, latest.instanceId, {
              lastDeliveredSeq: nextDelivered
            });
            this.deps.wakeups.pruneSteeredSeqs(swarm.swarmId, latest.instanceId, nextDelivered);
          } else {
            this.deps.wakeups.markSteeredSeq(swarm.swarmId, latest.instanceId, record.seq);
          }
          steeredTargets.push(fresh.logicalName);
        } catch {
          const afterErr = this.deps.store.getMemberByInstanceId(swarm.swarmId, fresh.instanceId);
          if (afterErr && afterErr.runState !== "working") {
            this.deps.wakeups.schedule(swarm.swarmId, afterErr.instanceId);
            wokenTargets.push(afterErr.logicalName);
          } else {
            queuedTargets.push(fresh.logicalName);
          }
        }
        continue;
      }

      if (delivery === "interrupt" && fresh.activeTurnId && fresh.threadId) {
        await this.deps.appServer
          .request("turn/interrupt", { threadId: fresh.threadId, turnId: fresh.activeTurnId })
          .catch(() => undefined);
        await this.waitForTurnCompleted(swarm.swarmId, fresh.instanceId, this.deps.interruptWaitTimeoutMs);
        this.deps.wakeups.schedule(swarm.swarmId, fresh.instanceId, 0);
        interruptedTargets.push(fresh.logicalName);
        continue;
      }

      queuedTargets.push(fresh.logicalName);
    }

    if (
      !targetMap.has(COORDINATOR_INSTANCE_ID) &&
      record.kind !== "control" &&
      record.senderInstanceId !== COORDINATOR_INSTANCE_ID &&
      (record.kind === "blocker" ||
        record.kind === "question" ||
        record.senderInstanceId === "user" ||
        record.senderInstanceId === "system")
    ) {
      this.deps.wakeups.signal(swarm.swarmId);
    }

    return {
      status: "posted",
      seq: record.seq,
      channel: record.channel,
      kind: record.kind,
      woken_targets: wokenTargets,
      steered_targets: steeredTargets,
      interrupted_targets: interruptedTargets,
      queued_targets: queuedTargets
    };
  }

  public handleNotification(notification: ServerNotification): Promise<void> {
    if (this.shuttingDown) return Promise.resolve();
    const threadId = notification.params.threadId;
    if (notification.method === "thread/compacted") {
      this.threadCompactedEmitter.emit(`compacted:${threadId}`);
    }
    const member = this.deps.store.findMemberByThreadId(threadId);
    const key = member ? `${member.swarmId}:${member.instanceId}` : `thread:${threadId}`;
    const prev = this.notificationQueues.get(key) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => this.processNotification(notification));
    this.notificationQueues.set(key, next);
    const cleanup = (): void => {
      if (this.notificationQueues.get(key) === next) {
        this.notificationQueues.delete(key);
      }
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  private async processNotification(notification: ServerNotification): Promise<void> {
    if (this.shuttingDown) return;
    switch (notification.method) {
      case "turn/started": {
        const { threadId, turn } = notification.params;
        if (this.hasTurnCompleted(turn.id)) break;
        this.deps.workspaceOps.beginTurn(threadId);
        const member = this.deps.store.findMemberByThreadId(threadId);
        if (member && member.role === "worker" && member.phase === "RUNNING") {
          this.cancelRetryTimer(member.swarmId, member.instanceId);
          const updated = this.deps.store.updateMemberRuntime(member.swarmId, member.instanceId, {
            runState: "working",
            activeTurnId: turn.id,
            idleSinceMs: null
          });
          this.deps.emitMemberUpdated(updated);
          this.deps.wakeups.signal(member.swarmId);
        }
        break;
      }

      case "turn/completed": {
        const { threadId, turn } = notification.params;
        this.markTurnCompleted(turn.id);
        const recordedTurnFiles = this.deps.workspaceOps.takeTurnFiles(threadId);
        const member = this.deps.store.findMemberByThreadId(threadId);
        if (!member || member.role !== "worker" || member.phase !== "RUNNING") return;

        const completedTurnId = turn.status === "completed" ? turn.id : member.lastCompletedTurnId;

        if (turn.status === "failed" && turn.error) {
          const rawCode = turn.error.codexErrorInfo;
          const errorCode =
            typeof rawCode === "string"
              ? rawCode
              : rawCode && typeof rawCode === "object"
                ? (Object.keys(rawCode)[0] ?? "failed")
                : "failed";

          if (QUOTA_ERROR_CODES.has(errorCode)) {
            this.deps.wakeups.cancel(member.swarmId, member.instanceId);
            this.deps.wakeups.clearTurnStartDeliveredSeq(member.swarmId, member.instanceId);
            const stopped = this.deps.store.updateMemberRuntime(member.swarmId, member.instanceId, {
              runState: "stopped",
              activeTurnId: null,
              lastCompletedTurnId: completedTurnId,
              lastErrorCode: errorCode,
              lastErrorMessage: turn.error.message
            });
            this.deps.emitMemberUpdated(stopped);
            this.turnCompletedEmitter.emit(`done:${member.swarmId}:${member.instanceId}`);
            const monitor = this.deps.getMonitor();
            if (monitor) {
              await monitor.onTurnFailedQuota(stopped, errorCode, turn.error.message);
            } else {
              await this.deps.postSystemMessage(
                member.swarmId,
                `@coordinator [quota] ${stopped.logicalName} (${stopped.instanceId}) failed on model ${stopped.model} (${errorCode}). Switch its model via swarm{action:"model", name:"${stopped.logicalName}", model:"<fallback>"} to resume with full context.`
              );
            }
            if (this.deps.wakeups.countWorkingWorkers(member.swarmId) === 0) {
              this.deps.wakeups.signal(member.swarmId);
            }
            return;
          }

          if (errorCode === "contextWindowExceeded" && member.threadId) {
            const retryKey = `${member.swarmId}:${member.instanceId}:${member.lastDeliveredSeq}`;
            if (!this.contextCompactRetried.has(retryKey)) {
              this.contextCompactRetried.add(retryKey);
              const compactionWait = this.prepareCompactionWait(
                member.threadId,
                this.deps.compactWaitTimeoutMs ?? 5_000
              );
              let compactStarted = true;
              await this.deps.appServer
                .request("thread/compact/start", { threadId: member.threadId })
                .catch(() => {
                  compactStarted = false;
                });
              if (compactStarted) {
                await compactionWait.promise;
              } else {
                compactionWait.cancel();
              }
              if (this.shuttingDown) return;
              const fresh = this.deps.store.getMemberByInstanceId(member.swarmId, member.instanceId);
              if (!fresh || fresh.phase !== "RUNNING") return;
              let rewindSeq = this.deps.wakeups.getTurnStartDeliveredSeq(
                fresh.swarmId,
                fresh.instanceId
              );
              if (rewindSeq === undefined) {
                const prior = this.deps.store
                  .getPendingWakeMessages({
                    swarmId: fresh.swarmId,
                    instanceId: fresh.instanceId,
                    role: "worker",
                    since: 0,
                    mentionsOnly: fresh.wakeMode === "mentions"
                  })
                  .filter((m) => m.seq <= fresh.lastDeliveredSeq);
                if (prior.length > 0) {
                  rewindSeq = prior[prior.length - 1]!.seq - 1;
                }
              }
              const targetDelivered =
                rewindSeq !== undefined
                  ? Math.min(fresh.lastDeliveredSeq, rewindSeq)
                  : fresh.lastDeliveredSeq;
              const targetWaitSince = Math.min(fresh.waitSince, targetDelivered);
              this.deps.wakeups.clearTurnStartDeliveredSeq(fresh.swarmId, fresh.instanceId);
              const updated = this.deps.store.updateMemberRuntime(fresh.swarmId, fresh.instanceId, {
                runState: "waiting",
                activeTurnId: null,
                lastDeliveredSeq: targetDelivered,
                waitSince: targetWaitSince
              });
              this.deps.emitMemberUpdated(updated);
              this.deps.wakeups.schedule(fresh.swarmId, fresh.instanceId, 50);
              return;
            }
            this.deps.wakeups.clearTurnStartDeliveredSeq(member.swarmId, member.instanceId);
            const exhausted = this.deps.store.updateMemberRuntime(member.swarmId, member.instanceId, {
              runState: "waiting",
              activeTurnId: null,
              lastCompletedTurnId: completedTurnId,
              lastErrorCode: errorCode,
              lastErrorMessage: turn.error.message,
              idleSinceMs: Date.now()
            });
            this.deps.emitMemberUpdated(exhausted);
            this.turnCompletedEmitter.emit(`done:${member.swarmId}:${member.instanceId}`);
            await this.deps.postSystemMessage(
              member.swarmId,
              `@coordinator [blocker] Worker ${member.logicalName} hit contextWindowExceeded repeatedly even after compaction.`
            );
            if (this.deps.wakeups.countWorkingWorkers(member.swarmId) === 0) {
              this.deps.wakeups.signal(member.swarmId);
            }
            return;
          }

          if (
            isTransientUpstreamError(errorCode, rawCode, turn.error.message) &&
            member.threadId
          ) {
            const retryKey = `${member.swarmId}:${member.instanceId}:${member.lastDeliveredSeq}`;
            const priorAttempts = this.transientRetryCounts.get(retryKey) ?? 0;
            if (priorAttempts < 2) {
              const attemptNum = priorAttempts + 1;
              this.transientRetryCounts.set(retryKey, attemptNum);
              this.cancelRetryTimer(member.swarmId, member.instanceId);
              const retrying = this.deps.store.updateMemberRuntime(
                member.swarmId,
                member.instanceId,
                {
                  runState: "working",
                  activeTurnId: null,
                  lastCompletedTurnId: completedTurnId,
                  lastErrorCode: errorCode,
                  lastErrorMessage: turn.error.message,
                  idleSinceMs: null
                }
              );
              this.deps.emitMemberUpdated(retrying);
              const baseBackoffMs = attemptNum === 1 ? 3_000 : 8_000;
              const jitterMs = attemptNum === 1 ? 2_000 : 4_000;
              const delayMs =
                this.deps.transientRetryDelayMs !== undefined
                  ? this.deps.transientRetryDelayMs
                  : baseBackoffMs + Math.floor(Math.random() * jitterMs);
              const timerKey = `${member.swarmId}:${member.instanceId}`;
              const timer = setTimeout(() => {
                this.retryTimers.delete(timerKey);
                void this.retryTransientFailedTurn(
                  member.swarmId,
                  member.instanceId,
                  errorCode,
                  turn.error!.message
                );
              }, delayMs);
              timer.unref();
              this.retryTimers.set(timerKey, timer);
              return;
            }
          }

          // Any non-quota failure (or exhausted transient retry) immediately surfaces a [blocker]
          // so coordinator swarm_wait{wait_until:"all_idle"} wakes right away instead of idling.
          this.cancelRetryTimer(member.swarmId, member.instanceId);
          this.deps.wakeups.clearTurnStartDeliveredSeq(member.swarmId, member.instanceId);
          const failedUpdated = this.deps.store.updateMemberRuntime(
            member.swarmId,
            member.instanceId,
            {
              runState: "waiting",
              activeTurnId: null,
              lastCompletedTurnId: completedTurnId,
              lastErrorCode: errorCode,
              lastErrorMessage: turn.error.message,
              idleSinceMs: Date.now()
            }
          );
          this.deps.emitMemberUpdated(failedUpdated);
          this.turnCompletedEmitter.emit(`done:${member.swarmId}:${member.instanceId}`);
          await this.deps.postSystemMessage(
            member.swarmId,
            `@coordinator [blocker] Worker ${failedUpdated.logicalName} (${failedUpdated.instanceId}) turn failed (${errorCode}): ${turn.error.message}`
          );
          if (this.deps.wakeups.countWorkingWorkers(member.swarmId) === 0) {
            this.deps.wakeups.signal(member.swarmId);
          }
          return;
        }

        await this.deps.workspaceOps.auditTurn(member, recordedTurnFiles);
        if (this.shuttingDown) return;

        const latest = this.deps.store.getMemberByInstanceId(member.swarmId, member.instanceId);
        if (!latest || latest.phase !== "RUNNING") return;
        if (
          latest.activeTurnId !== null &&
          latest.activeTurnId !== member.activeTurnId &&
          latest.activeTurnId !== turn.id
        ) {
          return;
        }

        this.deps.wakeups.clearTurnStartDeliveredSeq(latest.swarmId, latest.instanceId);

        // Natural-turn parking: immediately transition to waiting and check unread messages
        const checkSince = Math.max(latest.waitSince, latest.lastReadSeq, latest.lastDeliveredSeq);
        this.deps.wakeups.pruneSteeredSeqs(latest.swarmId, latest.instanceId, checkSince);
        const rawUnread = this.deps.store.getPendingWakeMessages({
          swarmId: latest.swarmId,
          instanceId: latest.instanceId,
          role: "worker",
          since: checkSince,
          mentionsOnly: latest.wakeMode === "mentions"
        });
        const unreadMatches = rawUnread.filter(
          (m) => !this.deps.wakeups.hasSteeredSeq(latest.swarmId, latest.instanceId, m.seq)
        );
        const resolvedSince =
          unreadMatches.length === 0 && rawUnread.length > 0
            ? rawUnread[rawUnread.length - 1]!.seq
            : checkSince;
        if (resolvedSince > checkSince) {
          this.deps.wakeups.pruneSteeredSeqs(latest.swarmId, latest.instanceId, resolvedSince);
        }

        const idleUpdated = this.deps.store.updateMemberRuntime(latest.swarmId, latest.instanceId, {
          runState: "waiting",
          activeTurnId: null,
          waitSince: resolvedSince,
          lastDeliveredSeq: Math.max(latest.lastDeliveredSeq, resolvedSince),
          lastCompletedTurnId: completedTurnId,
          idleSinceMs: Date.now()
        });
        this.deps.emitMemberUpdated(idleUpdated);
        this.turnCompletedEmitter.emit(`done:${latest.swarmId}:${latest.instanceId}`);

        if (unreadMatches.length > 0) {
          this.deps.wakeups.schedule(latest.swarmId, latest.instanceId);
        } else if (this.deps.wakeups.countWorkingWorkers(latest.swarmId) === 0) {
          this.deps.wakeups.signal(latest.swarmId);
        }
        break;
      }

      case "item/completed": {
        const { threadId, turnId, item } = notification.params;
        // A completed notification can describe a failed or declined patch.
        if (item.type === "fileChange" && item.status === "completed" && Array.isArray(item.changes)) {
          const member = this.deps.store.findMemberByThreadId(threadId);
          if (member && member.role === "worker") {
            if (turnId && member.activeTurnId && member.activeTurnId !== turnId) break;
            this.deps.workspaceOps.recordFileChange(
              member.swarmId,
              member.instanceId,
              item.changes.flatMap(c => c.kind?.move_path ? [c.path, c.kind.move_path] : [c.path]),
              member.workspacePath
            );
          }
        }
        break;
      }

      case "item/agentMessage/delta": {
        const { threadId, turnId, delta } = notification.params;
        const member = this.deps.store.findMemberByThreadId(threadId);
        if (member) {
          this.deps.emitSse({
            type: "agent_delta",
            swarmId: member.swarmId,
            instanceId: member.instanceId,
            name: member.logicalName,
            turnId,
            delta
          });
        }
        break;
      }

      case "turn/diff/updated": {
        const { threadId, turnId, diff } = notification.params;
        const member = this.deps.store.findMemberByThreadId(threadId);
        if (member) {
          this.deps.workspaceOps.recordDiff(member.swarmId, member.instanceId, diff);
          this.deps.emitSse({
            type: "turn_diff",
            swarmId: member.swarmId,
            instanceId: member.instanceId,
            name: member.logicalName,
            turnId,
            diff
          });
        } else {
          this.deps.workspaceOps.recordDiff(threadId, diff);
        }
        break;
      }

      case "thread/compacted": {
        const { threadId } = notification.params;
        const monitor = this.deps.getMonitor();
        if (monitor) {
          await monitor.onThreadCompacted(threadId);
        } else {
          const member = this.deps.store.findMemberByThreadId(threadId);
          if (member) this.deps.store.incrementMemberCompaction(member.swarmId, member.instanceId);
        }
        break;
      }

      default:
        break;
    }
  }

  private async retryTransientFailedTurn(
    swarmId: string,
    instanceId: string,
    errorCode: string,
    errorMessage: string
  ): Promise<void> {
    if (this.shuttingDown) return;
    const fresh = this.deps.store.getMemberByInstanceId(swarmId, instanceId);
    if (!fresh || fresh.phase !== "RUNNING" || !fresh.threadId) return;
    if (fresh.activeTurnId !== null) return;

    const swarm = this.deps.store.getSwarm(swarmId);
    if (!swarm) return;

    try {
      const startOutcome = await this.deps.wakeups.startWorkerTurnWithRecovery({
        swarm,
        member: fresh,
        input: [
          {
            type: "text",
            text: `[swarm auto-retry after transient upstream error (${errorCode})]\nYour previous turn failed transiently (${errorMessage}). Inspect your existing workspace edits and board state first so you do not redo or overwrite partial work, then continue your current assignment.`,
            text_elements: []
          }
        ],
        resumeIfStopped: true
      });
      if ("alreadyBusy" in startOutcome) {
        return;
      }
      if (!this.hasTurnCompleted(startOutcome.turn.id)) {
        const updated = this.deps.store.updateMemberRuntime(swarmId, instanceId, {
          runState: "working",
          activeTurnId: startOutcome.turn.id,
          idleSinceMs: null
        });
        this.deps.emitMemberUpdated(updated);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failed = this.deps.store.updateMemberRuntime(swarmId, instanceId, {
        // A failed recovery may have loaded a thread without a validated
        // sandbox. Require a fresh resume on wake, even if unsubscribe failed.
        runState: "stopped",
        activeTurnId: null,
        lastErrorCode: errorCode,
        lastErrorMessage: msg,
        idleSinceMs: null
      });
      this.deps.emitMemberUpdated(failed);
      this.turnCompletedEmitter.emit(`done:${swarmId}:${instanceId}`);
      await this.deps.postSystemMessage(
        swarmId,
        `@coordinator [blocker] Worker ${failed.logicalName} (${failed.instanceId}) auto-retry failed (${errorCode}): ${msg}`
      );
      if (this.deps.wakeups.countWorkingWorkers(swarmId) === 0) {
        this.deps.wakeups.signal(swarmId);
      }
    }
  }

  public handleUnexpectedExit(): void {
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();

    for (const swarm of this.deps.store.listSwarms(false)) {
      if (!this.isOwnedSwarm(swarm.swarmId)) continue;
      let anyStopped = false;
      const interruptedWorkers: string[] = [];
      for (const m of this.deps.store.listMembers(swarm.swarmId, { includeKilled: false })) {
        if (m.role === "worker" && m.runState !== "stopped") {
          const wasWorking = m.runState === "working" || m.activeTurnId !== null;
          const updated = this.deps.store.updateMemberRuntime(swarm.swarmId, m.instanceId, {
            runState: "stopped",
            activeTurnId: null
          });
          this.deps.emitMemberUpdated(updated);
          anyStopped = true;
          if (wasWorking) {
            interruptedWorkers.push(m.logicalName);
          }
        }
      }
      if (interruptedWorkers.length > 0 && swarm.status === "ACTIVE") {
        void this.deps
          .postSystemMessage(
            swarm.swarmId,
            `@coordinator [blocker] App-server exited unexpectedly; interrupted active worker(s): ${interruptedWorkers.join(", ")}.`
          )
          .catch(() => undefined);
      }
      if (anyStopped && this.deps.wakeups.countWorkingWorkers(swarm.swarmId) === 0) {
        this.deps.wakeups.signal(swarm.swarmId);
      }
    }
  }

  public async handleBlockedInteractiveRequest(info: {
    threadId: string;
    method: string;
  }): Promise<void> {
    const member = this.deps.store.findMemberByThreadId(info.threadId);
    if (!member || member.phase !== "RUNNING") return;
    await this.deps
      .postSystemMessage(
        member.swarmId,
        `@coordinator [blocker] Worker ${member.logicalName} attempted interactive user prompt (${info.method}) during headless execution.`
      )
      .catch(() => undefined);
  }

  public async evictIdleWorkers(): Promise<void> {
    if (this.shuttingDown) return;
    const now = Date.now();
    for (const swarm of this.deps.store.listSwarms(false)) {
      if (!this.isOwnedSwarm(swarm.swarmId)) continue;
      for (const m of this.deps.store.listMembers(swarm.swarmId, { includeKilled: false })) {
        if (
          m.role === "worker" &&
          m.runState === "waiting" &&
          m.activeTurnId === null &&
          m.idleSinceMs !== null &&
          now - m.idleSinceMs >= this.deps.idleEvictMs &&
          m.threadId
        ) {
          await this.deps.appServer
            .request("thread/unsubscribe", { threadId: m.threadId })
            .catch(() => undefined);
          if (this.shuttingDown) return;
          const latest = this.deps.store.getMemberByInstanceId(swarm.swarmId, m.instanceId);
          if (
            !latest ||
            latest.phase !== "RUNNING" ||
            latest.runState !== "waiting" ||
            latest.activeTurnId !== null
          ) {
            continue;
          }
          const updated = this.deps.store.updateMemberRuntime(swarm.swarmId, m.instanceId, {
            runState: "stopped",
            idleSinceMs: null
          });
          this.deps.emitMemberUpdated(updated);
        }
      }
    }
  }
}
