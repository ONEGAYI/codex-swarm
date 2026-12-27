import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import path from "node:path";
import { SwarmError } from "../shared/errors.js";

export type RemovalIssue = { path: string; reason: string; suggestion: string; code: string | number };

export function describeIssues(issues: RemovalIssue[]) {
  return issues.map(i => i.reason + "：" + i.path + "。" + i.suggestion).join("；");
}

export class RemovalBlocked extends SwarmError {
  constructor(readonly issues: RemovalIssue[]) {
    super("PERMISSION_DENIED", describeIssues(issues), { issues });
  }
}

// A DELETE access check, not a delete operation: OPEN_EXISTING, share all,
// OPEN_REPARSE_POINT and no DELETE_ON_CLOSE. Never chmod, take ownership or
// descend through links. Pass filenames as data on stdin, never as script.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class RemovalProbe {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share,
    IntPtr security, uint creation, uint flags, IntPtr template);

  static string Block(int code, string file) {
    return code + ":" + Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(file));
  }

  public static string Check(string root) {
    var pending = new Stack<string>();
    var issues = new List<string>();
    pending.Push(root);
    while (pending.Count > 0 && issues.Count < 8) {
      var file = pending.Pop();
      try {
        using (var h = CreateFileW(file, 0x10000, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
          if (h.IsInvalid) issues.Add(Block(Marshal.GetLastWin32Error(), file));
          var attrs = File.GetAttributes(file);
          if ((attrs & FileAttributes.ReparsePoint) != 0) {
            if (file == root) issues.Add(Block(4390, file));
            continue;
          }
          if ((attrs & FileAttributes.Directory) != 0)
            foreach (string child in Directory.EnumerateFileSystemEntries(file)) pending.Push(child);
        }
      } catch (Exception e) {
        var problem = Block(e.HResult & 65535, file);
        if (!issues.Contains(problem)) issues.Add(problem);
      }
    }
    return issues.Count == 0 ? "OK" : String.Join("|", issues);
  }
}
'@
while ($null -ne ($line = [Console]::ReadLine())) {
  $dir = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
  [Console]::WriteLine([RemovalProbe]::Check($dir))
}
`;

// Amortize PowerShell startup across one batch. No background service:
// close stdin after an idle window; EOF also ends the reader on host exit.
function openProbe() {
  const system = process.env.SystemRoot;
  if (!system || !path.isAbsolute(system)) throw Error("Missing SystemRoot");
  const exe = path.join(system, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const child = spawn(exe, ["-NoProfile", "-NonInteractive", "-Command", script], {
    cwd: system, windowsHide: true, stdio: ["pipe", "pipe", "ignore"]
  });
  const lines = createInterface({ input: child.stdout });
  const answers = lines[Symbol.asyncIterator]();
  const close = () => {
    if (probe?.child === child) probe = undefined;
    lines.close();
    child.stdin.end();
  };
  child.once("error", close);
  child.stdin.on("error", close);
  child.once("close", close);
  return { child, answers, close };
}

let probe: ReturnType<typeof openProbe> | undefined;
let idle: NodeJS.Timeout | undefined;
let queue = Promise.resolve();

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

async function check(root: string) {
  clearTimeout(idle);
  const reader = probe ??= openProbe();
  const timer = setTimeout(() => reader.child.kill(), 30_000);
  try {
    reader.child.stdin.write(Buffer.from(path.toNamespacedPath(root)).toString("base64") + "\n");
    const { value } = await reader.answers.next();
    if (value === "OK") return;
    if (!value) throw Error("No probe response");
    throw new RemovalBlocked(value.split("|").map(decodeIssue));
  } catch (error) {
    if (!(error instanceof RemovalBlocked)) reader.close();
    throw error;
  } finally {
    clearTimeout(timer);
    idle = setTimeout(reader.close, 1500).unref();
  }
}

export async function assertRemovable(root: string) {
  if (process.platform !== "win32") return;
  const checked = queue.then(() => check(root));
  queue = checked.catch(() => {});
  try {
    await checked;
  } catch (error) {
    if (error instanceof RemovalBlocked) throw error;
    throw new RemovalBlocked([{ path: root, reason: "无法完成 Windows 删除预检",
      suggestion: "请检查系统 PowerShell 是否可用后重试。", code: "probe" }]);
  }
}
