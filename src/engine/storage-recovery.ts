import { connect } from "node:net";
import type { SwarmRecord, MemberRecord } from "../shared/contracts.js";

// Never probe arbitrary URLs from a registry or send its bearer token.
function closedPort(raw: string): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return Promise.resolve(false);
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/board")
    return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port: Number(url.port) });
    const finish = (closed: boolean) => {
      socket.destroy();
      resolve(closed);
    };
    socket.once("connect", () => finish(false));
    socket.setTimeout(800, () => finish(false));
    socket.once("error", (e: NodeJS.ErrnoException) => finish(e.code === "ECONNREFUSED"));
  });
}

export async function disconnectBlock(team: SwarmRecord, members: MemberRecord[], local: boolean) {
  const running = (reason: string) => ({ reason, suggestion: "从原聊天查看团队，等待任务完成后正常结束。" });
  const unknown = (reason: string) => ({ reason, suggestion: "核对原服务和本机看板，恢复连接后再检查。" });
  if (local) return running("当前服务仍在管理团队");
  if (team.ownerPid != null && team.ownerPid !== 0) {
    if (!Number.isSafeInteger(team.ownerPid) || team.ownerPid < 1) return unknown("无法核对进程");
    try {
      process.kill(team.ownerPid, 0);
      return running("登记的进程号仍在使用（PID " + team.ownerPid + "）");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") return unknown("无法核对进程");
    }
  }
  if (Date.now() - Math.max(team.updatedAtMs, ...members.map((m) => m.updatedAtMs)) < 300000)
    return { reason: "最近 5 分钟有记录更新", suggestion: "等待至少 5 分钟，再刷新核验失联状态。" };
  if (!team.boardUrl && team.ownerPid == null) return unknown("没有足够的进程或看板信息");
  if (team.boardUrl && !(await closedPort(team.boardUrl))) return unknown("看板仍在线或无法确定连接状态");
  return null;
}
