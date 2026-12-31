import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";

/** Hold real Windows handles that permit reads and writes, but not deletion. */
export async function withLockedFiles(files: string[], check: () => Promise<void>): Promise<void> {
  const script = `
    $ErrorActionPreference = 'Stop'
    $handles = foreach ($file in (ConvertFrom-Json $env:LOCK_FILES)) {
      [IO.File]::Open($file, 'Open', 'Read', 'ReadWrite')
    }
    [Console]::WriteLine('ready')
    [void][Console]::ReadLine()
    foreach ($handle in $handles) { $handle.Dispose() }
  `;
  const holder = spawn(path.join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, env: { ...process.env, LOCK_FILES: JSON.stringify(files) } });
  const exit = once(holder, "close");
  try {
    const ready = await Promise.race([
      once(holder.stdout, "data", { signal: AbortSignal.timeout(8000) }),
      exit.then(() => { throw Error("Windows file lock helper exited before acquiring handles"); })
    ]);
    if (String(ready[0]).trim() !== "ready") throw Error("Unexpected Windows file lock response");
    await check();
  } finally {
    holder.stdin.end("\n");
    await exit;
  }
}
