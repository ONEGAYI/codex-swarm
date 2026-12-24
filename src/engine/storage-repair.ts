import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { COORDINATOR_INSTANCE_ID as COORD } from "../shared/constants.js";
import type { IAppServerClient, MemberRecord, SwarmRecord } from "../shared/contracts.js";
import type { SwarmStore } from "../store/swarm-store.js";
import { lastActivity, type Blocker } from "./storage-archive.js";

const QUIET_MS = 5 * 60_000;
type Observation = {
  member: string;
  threadId: string;
  loaded: string;
  parent: string | null;
  updatedAt: number;
  turnId: string;
  status: string;
  completedAt: number;
};
type Ticket = { id: string; owner: string; expires: number; snapshot: string; sessions: Observation[] };
type Thread = { id: string; status: { type: string }; updatedAt: number; attachedToThreadId?: string | null };
type Turn = { id: string; status: string; completedAt: number | null };

// A candidate is a reason to offer verification, never a reason to write.
export function repairCandidate(team: SwarmRecord, members: MemberRecord[]) {
  return (
    team.status === "COMPLETED" &&
    members.some((m) => m.instanceId === COORD && ["working", "waiting"].includes(m.runState))
  );
}

export class HistoryRepair {
  private readonly tickets = new Map<string, Ticket>();
  constructor(
    private readonly db: SwarmStore,
    private readonly host: Pick<IAppServerClient, "request">,
    private readonly other: () => SwarmStore | undefined,
    private readonly writable: () => SwarmStore
  ) {}

  private conflict(threadId: string) {
    const other = this.other();
    return (
      this.db.isStorageChild(threadId) ||
      !!other?.isStorageChild(threadId) ||
      !!other?.findActiveSwarmByCoordinatorThread(threadId)
    );
  }

  private async inspect(id: string) {
    const state = this.db.repairState(id);
    const { team, members, doneAt } = state;
    const coord = members.find((m) => m.instanceId === COORD);
    const blockers: Blocker[] = [];
    const sessions: Observation[] = [];
    const issue = (reason: string, suggestion: string, member = coord) =>
      blockers.push({
        member: member?.instanceId ?? COORD,
        threadId: member?.threadId ?? team.coordinatorThreadId,
        reason,
        suggestion
      });
    const quietBefore = Date.now() - QUIET_MS;
    const latest = lastActivity(team, members);
    if (!repairCandidate(team, members))
      issue("不是已结束团队的协调者残留状态", "请刷新团队列表，不要对运行中或已归档团队执行修复。");
    if (
      !coord ||
      coord.role !== "coordinator" ||
      coord.phase !== "RUNNING" ||
      !team.coordinatorThreadId ||
      coord.threadId !== team.coordinatorThreadId ||
      members.filter((m) => m.role === "coordinator").length !== 1
    )
      issue("协调者身份不一致", "请核对团队登记与原聊天。");
    if (state.until === -1 || state.until > Date.now())
      issue("团队处于保留期", "等待保留期结束；核验不会解除保护。");
    if (state.reused || (team.coordinatorThreadId && this.conflict(team.coordinatorThreadId)))
      issue("原会话存在其他活动绑定或归属冲突", "请核对新旧库的原会话和线程归属。");
    if (!doneAt || !team.headSeq || coord?.lastPostSeq !== team.headSeq || coord.lastPostAtMs !== doneAt)
      issue("末条消息不是协调者无提及的结束事件", "请核对最后一条看板消息，不要推断任务已经结束。");
    if (
      coord?.waitSince !== team.headSeq ||
      coord?.lastReadSeq !== team.headSeq ||
      (doneAt && coord.updatedAtMs < doneAt)
    )
      issue("等待游标与结束序号不匹配", "仅可修复结束后再次等待造成的状态回写，请核对原会话。");
    if (!Number.isSafeInteger(latest) || latest > quietBefore)
      issue("团队最近 5 分钟仍有活动", "等待团队稳定后再试。");
    const live = members.filter((m) => m.phase !== "KILLED");
    const ids = new Set<string>();
    for (const m of members) {
      if (
        m.activeTurnId ||
        (m.role === "worker" && m.runState !== (m.phase === "KILLED" ? "killed" : "stopped"))
      )
        issue("检测到活动回合或未停止的成员", "先在原会话确认成员已经停止。", m);
      if (m.phase === "KILLED") continue;
      if (!m.threadId || ids.has(m.threadId) || m.threadId === team.workerTemplateThreadId)
        issue("会话标识缺失或重复", "核对原聊天、模板和成员的会话 ID。", m);
      if (m.threadId) ids.add(m.threadId);
    }
    // A separate app-server often says notLoaded. That alone is not evidence
    // of inactivity. Require a persisted terminal turn for every live identity.
    if (!blockers.length)
      for (const m of live) {
        const threadId = m.threadId!;
        try {
          const { thread } = await this.host.request<{ thread: Thread }>("thread/read", {
            threadId,
            includeTurns: false
          });
          if (thread.id !== threadId || !["idle", "notLoaded"].includes(thread.status.type)) {
            issue("宿主报告会话活动中、状态未知或 ID 不匹配", "回到原会话核对，待回合结束再试。", m);
            continue;
          }
          const parent = thread.attachedToThreadId ?? null;
          const expected =
            m.role === "coordinator"
              ? null
              : m.parentInstanceId === COORD
                ? team.workerTemplateThreadId
                : members.find((p) => p.instanceId === m.parentInstanceId)?.threadId;
          if (parent !== expected || (m.role === "worker" && !parent)) {
            issue("成员线程的父会话不符", "请对照原团队和模板检查会话归属。", m);
            continue;
          }
          const { data } = await this.host.request<{ data: Turn[] }>("thread/turns/list", {
            threadId,
            limit: 1
          });
          const turn = data?.[0];
          if (
            !turn?.id ||
            !["completed", "interrupted", "failed"].includes(turn.status) ||
            !turn.completedAt ||
            !Number.isSafeInteger(turn.completedAt) ||
            turn.completedAt < 1 ||
            !Number.isSafeInteger(thread.updatedAt) ||
            thread.updatedAt < 1 ||
            (m.role === "coordinator" && turn.completedAt < Math.floor(doneAt! / 1000))
          ) {
            issue("缺少可靠的最后回合终态", "请检查最新回合记录；未加载会话不能单独证明已空闲。", m);
            continue;
          }
          const completedAt = turn.completedAt * 1000,
            updatedAt = thread.updatedAt * 1000;
          if (Math.max(completedAt, updatedAt) > quietBefore) {
            issue("会话最近 5 分钟有活动", "等待至少 5 分钟后重新核验。", m);
            continue;
          }
          sessions.push({
            member: m.instanceId,
            threadId,
            loaded: thread.status.type,
            parent,
            updatedAt,
            turnId: turn.id,
            status: turn.status,
            completedAt
          });
        } catch {
          issue("无法读取会话或最近回合", "请确认当前 Codex 配置可以读取此线程。", m);
        }
      }
    const snapshot = JSON.stringify(state);
    if (
      !blockers.length &&
      (JSON.stringify(this.db.repairState(id)) !== snapshot || this.conflict(team.coordinatorThreadId!))
    )
      issue("核验期间团队发生变化", "请刷新后重新核验。");
    const report = {
      id,
      title: team.title,
      status: team.status,
      originId: team.coordinatorThreadId,
      headSeq: team.headSeq,
      waitSince: coord?.waitSince,
      doneAt,
      from: coord?.runState,
      to: "stopped",
      sessions,
      blockers,
      repairable: blockers.length === 0 && sessions.length === live.length
    };
    return { snapshot, report };
  }

  async verify(owner: string, id: string) {
    for (const [key, ticket] of this.tickets)
      if (ticket.expires <= Date.now() || ticket.owner === owner) this.tickets.delete(key);
    const { report, snapshot } = await this.inspect(id);
    if (!report.repairable) return report;
    const reviewId = randomUUID(),
      expires = Date.now() + 120000;
    this.tickets.set(reviewId, { id, owner, snapshot, expires, sessions: report.sessions });
    return { ...report, reviewId, expires };
  }

  async apply(owner: string, id: string, reviewId: string) {
    const ticket = this.tickets.get(reviewId);
    if (!ticket || ticket.owner !== owner || ticket.id !== id || ticket.expires <= Date.now())
      throw Error("修复核验已失效，请重新核验");
    this.tickets.delete(reviewId);
    const { snapshot, report } = await this.inspect(id);
    if (
      !report.repairable ||
      ticket.expires <= Date.now() ||
      snapshot !== ticket.snapshot ||
      !isDeepStrictEqual(report.sessions, ticket.sessions)
    )
      throw Error("团队、会话或保护期发生变化，未修复，请重新核验");
    this.writable().repairStoppedCoordinator(id, snapshot);
    return {
      repaired: true,
      id,
      member: COORD,
      from: report.from,
      to: report.to,
      status: report.status,
      headSeq: report.headSeq
    };
  }
}
