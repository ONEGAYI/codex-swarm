import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// Compiled once per Windows build, not once for every concurrent worker.
// Source-only distributions use the same checks in a short-lived PowerShell.
function command(system: string) {
  const exe = fileURLToPath(new URL("../../dist/engine/swarm-access.exe", import.meta.url));
  if (fs.statSync(exe, { throwIfNoEntry: false })?.isFile()) {
    return { backend: "managed", exe, args: [] as string[] };
  }
  const source = fs.readFileSync(new URL("./windows-access.cs", import.meta.url), "utf8");
  const script = `$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
Add-Type -TypeDefinition @'
${source}
'@
[SwarmAccess]::Main()`;
  return {
    backend: "powershell",
    exe: path.join(system, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script]
  };
}

// A queue per operation keeps a long removal walk out of the startup path.
// Only the reader is reused: every request opens fresh handles on its own paths.
export function createAccessProbe<T>(
  operation: "D" | "R", timeoutMs: number, decode: (payload: string, count: number) => T
) {
  let reader: ReturnType<typeof open> | undefined;
  let queue = Promise.resolve();
  let idle: NodeJS.Timeout | undefined;

  function open() {
    const system = process.env.SystemRoot;
    if (!system || !path.isAbsolute(system)) throw Error("Missing Windows SystemRoot");
    const { backend, exe, args } = command(system);
    const child = spawn(exe, args, {
      cwd: system, windowsHide: true, stdio: ["pipe", "pipe", "ignore"]
    });
    const lines = createInterface({ input: child.stdout });
    const state = {
      backend, child, answers: lines[Symbol.asyncIterator](), ready: false, closed: false, error: "", seq: 0,
      close(error?: NodeJS.ErrnoException) {
        if (state.closed) return;
        state.closed = true;
        if (error?.code) state.error = error.code;
        if (reader === state) reader = undefined;
        lines.close();
        child.stdin.end();
      }
    };
    child.once("error", state.close);
    child.stdin.on("error", state.close);
    child.once("close", () => state.close());
    return state;
  }

  async function request(current: ReturnType<typeof open>, roots: string[]): Promise<T> {
    clearTimeout(idle);
    const start = performance.now();
    const timer = setTimeout(() => {
      current.error = "ETIMEDOUT";
      current.close();
      current.child.kill();
    }, timeoutMs);
    try {
      if (current.closed) throw Error("Windows access probe closed");
      if (!current.ready) {
        const greeting = await current.answers.next();
        if (current.closed || greeting.value !== "READY") throw Error("Missing Windows access handshake");
        current.ready = true;
      }
      // Paths are always data, never command-line fragments or PowerShell source.
      const encoded = roots.map(root => Buffer.from(path.toNamespacedPath(root)).toString("base64"));
      const tag = ++current.seq + ":";
      current.child.stdin.write(operation + ":" + tag + encoded.join("|") + "\n");
      const { value } = await current.answers.next();
      if (current.closed || typeof value !== "string" || !value.startsWith(tag)) {
        throw Error("Missing or mismatched Windows access response");
      }
      // Validate inside the queue. A corrupt protocol invalidates the reader,
      // whereas a valid denial only affects the corresponding caller.
      return decode(value.slice(tag.length), roots.length);
    } catch (error) {
      current.close();
      throw Object.assign(error instanceof Error ? error : Error(String(error)), {
        backend: current.backend, phase: current.ready ? "check" : "startup",
        code: current.error || "EPROTO", elapsedMs: Math.round(performance.now() - start)
      });
    } finally {
      clearTimeout(timer);
      if (!current.closed) idle = setTimeout(current.close, 1500).unref();
    }
  }

  return (roots: string[]) => {
    // A stalled startup fails its whole batch. Never multiply its timeout
    // by the number of waiting callers or feed a late reply to a new process.
    const current = reader ??= open();
    const pending = queue.then(() => request(current, roots));
    queue = pending.then(() => {}, () => {});
    return pending;
  };
}
