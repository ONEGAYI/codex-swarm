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
  if (team.status !== "ACTIVE") return "该团队已经结束";
  if (local) return "当前服务仍在管理团队";
  if (team.ownerPid != null && team.ownerPid !== 0) {
    if (!Number.isSafeInteger(team.ownerPid) || team.ownerPid < 1) return "无法核对进程";
    try {
      process.kill(team.ownerPid, 0);
      return "所属进程仍在运行";
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") return "无法核对进程";
    }
  }
  if (members.some((m) => m.activeTurnId || (m.role === "worker" && m.runState === "working")))
    return "仍有活动回合或工作中的成员";
  if (Date.now() - Math.max(team.updatedAtMs, ...members.map((m) => m.updatedAtMs)) < 300000)
    return "最近 5 分钟仍有活动";
  if (!team.boardUrl && team.ownerPid == null) return "没有足够的进程或看板信息";
  if (team.boardUrl && !(await closedPort(team.boardUrl))) return "看板仍在线或无法确定连接状态";
  return "";
}
