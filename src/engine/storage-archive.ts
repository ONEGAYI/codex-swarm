import type { MemberRecord, SwarmRecord } from "../shared/contracts.js";
import type { SwarmStore } from "../store/swarm-store.js";
import { disconnectBlock } from "./storage-recovery.js";
import { COORDINATOR_INSTANCE_ID } from "../shared/constants.js";

export const DAY = 86_400_000;
export class ThreadNotIdle extends Error {}
export type Blocker = {
  member: string;
  threadId: string | null;
  reason: string;
  suggestion: string;
};

export function lastActivity(team: SwarmRecord, members: MemberRecord[]) {
  return Math.max(team.updatedAtMs, ...members.map((m) => m.updatedAtMs));
}

// runState is the last value written to the board, not a live host observation.
// Old waits can even write it after the team has finished.
export function memberBlocks(members: MemberRecord[]): Blocker[] {
  const blocks: Blocker[] = [];
  for (const m of members) {
    if (m.activeTurnId)
      blocks.push({
        member: m.instanceId,
        threadId: m.threadId,
        reason: "有未结束的回合记录：" + m.activeTurnId,
        suggestion: "在原会话核对该回合，结束后刷新。"
      });
  }
  return blocks;
}

// Read-only assessment shared by the panel, coordinator and scheduler. This module
// has no directory, thread deletion or interruption capability.
export class ArchiveReview {
  constructor(
    private readonly db: SwarmStore,
    private readonly owned: ReadonlySet<string> | undefined,
    private readonly readIdle: (thread: string) => Promise<{ status: { type: string } }>
  ) {}

  async inspect(team: SwarmRecord, members: MemberRecord[]) {
    const id = team.swarmId;
    const active = team.status === "ACTIVE";
    const archived = team.status === "ARCHIVED";
    const changed = this.db.archiveTime(id);
    const archivedAt = archived ? (changed ?? team.updatedAtMs) : null;
    const updated = lastActivity(team, members);
    const eligibleSince = Math.max(updated, archived ? 0 : (changed ?? 0));
    const until = this.db.protectedUntil(id);
    const blockers: Blocker[] = [];
    const autoBlockers: Blocker[] = [];
    const unloaded: string[] = [];
    const general = (reason: string, suggestion: string) =>
      blockers.push({
        member: COORDINATOR_INSTANCE_ID,
        threadId: team.coordinatorThreadId,
        reason,
        suggestion
      });
    if (!archived && (until === -1 || until > Date.now()))
      general(
        until === -1 ? "永久保留" : "保留至 " + new Date(until).toLocaleDateString("zh-CN"),
        "保留保护，或经用户确认后解除保护。"
      );
    if (!archived) blockers.push(...memberBlocks(members));
    let suspected = false;
    if (active) {
      const service = await disconnectBlock(team, members, !!this.owned?.has(id));
      suspected = !service && blockers.length === 0;
      if (service) general(service.reason, service.suggestion);
      if (suspected) {
        if (!team.coordinatorThreadId)
          autoBlockers.push({
            member: COORDINATOR_INSTANCE_ID,
            threadId: null,
            reason: "原会话 ID 未登记",
            suggestion: "按项目和团队 ID 核对后手动归档。"
          });
        const seen = new Set<string>();
        for (const m of members) {
          if (m.phase === "KILLED") continue;
          const threadId = m.role === "coordinator" ? team.coordinatorThreadId : m.threadId;
          if (m.role === "coordinator" && !threadId) continue;
          if (!threadId) {
            blockers.push({
              member: m.instanceId,
              threadId,
              reason: "成员缺少会话 ID",
              suggestion: "核对原团队成员登记，不能仅凭时间结束。"
            });
            continue;
          }
          if (seen.has(threadId) || threadId === team.workerTemplateThreadId) {
            blockers.push({
              member: m.instanceId,
              threadId,
              reason: "重复登记的会话 ID",
              suggestion: "检查成员和模板的线程归属，避免误结束其他会话。"
            });
            continue;
          }
          seen.add(threadId);
          try {
            const thread = await this.readIdle(threadId);
            if (thread.status.type === "notLoaded") {
              unloaded.push(threadId);
              autoBlockers.push({
                member: m.instanceId,
                threadId,
                reason: "当前宿主未加载此会话",
                suggestion: "确认不再使用该团队后可手动归档。"
              });
            }
          } catch (error) {
            blockers.push({
              member: m.instanceId,
              threadId,
              reason: error instanceof ThreadNotIdle ? error.message : "无法读取会话状态",
              suggestion: "在原 Codex 配置中检查该会话，等待运行结束或恢复连接后再试。"
            });
          }
        }
        if (
          !members.some(
            (m) => m.role === "coordinator" && m.phase !== "KILLED" && m.threadId === team.coordinatorThreadId
          )
        )
          general("协调者登记不一致", "检查原团队与原聊天的绑定关系。");
      }
    }
    if (!archived && !active && team.status !== "COMPLETED") general("团队状态未知", "请核对原存储库版本。");
    return {
      updated,
      eligibleSince,
      archivedAt,
      suspected,
      blockers,
      autoBlockers,
      unloaded,
      canArchive: !archived && !blockers.length,
      canAutoArchive: !archived && !blockers.length && !autoBlockers.length
    };
  }
}
