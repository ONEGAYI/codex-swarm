import { SwarmError } from "../shared/errors.js";
import { createAccessProbe } from "./windows-access.js";

export type RemovalIssue = { path: string; reason: string; suggestion: string; code: string | number };

export function describeIssues(issues: RemovalIssue[]) {
  return issues.map(i => i.reason + "：" + i.path + "。" + i.suggestion).join("；");
}

export class RemovalBlocked extends SwarmError {
  constructor(readonly issues: RemovalIssue[]) {
    super("PERMISSION_DENIED", describeIssues(issues), { issues });
  }
}

const checkRemoval = createAccessProbe("R", 30_000, value =>
  value === "OK" ? [] : value.split("|").map(decodeIssue)
);

function decodeIssue(value: string): RemovalIssue {
  const match = /^(\d+):([A-Za-z0-9+/=]+)$/.exec(value);
  if (!match) throw Error("Invalid removal probe response");
  const code = Number(match[1]);
  const file = Buffer.from(match[2]!, "base64").toString().replace(/^\\\\\?\\([A-Za-z]:)/, "$1");
  if (code === 32 || code === 33)
    return { code, path: file, reason: "文件或目录被占用", suggestion: "请关闭使用该路径的程序或停止相关构建后重新预览。" };
  if (code === 5)
    return { code, path: file, reason: "没有删除权限", suggestion: "请由目录所有者核对并处理该项，再重新预览。" };
  if (code === 2 || code === 3)
    return { code, path: file, reason: "目录内容已变化", suggestion: "请等待写入结束后重新预览。" };
  return { code, path: file, reason: "无法核验删除权限（Windows " + code + "）", suggestion: "请核对路径和访问权限。" };
}

export async function assertRemovable(root: string) {
  if (process.platform !== "win32") return;
  try {
    const issues = await checkRemoval([root]);
    if (issues.length) throw new RemovalBlocked(issues);
  } catch (error) {
    if (error instanceof RemovalBlocked) throw error;
    throw new RemovalBlocked([{ path: root, reason: "无法完成 Windows 删除预检",
      suggestion: "请核对 Windows 权限检查组件是否可用。", code: "probe" }]);
  }
}
