import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { resolveCodexBinary } from "../protocol/binary-resolver.js";
import { SwarmError } from "../shared/errors.js";

const run = promisify(execFile);

export type WindowsSandbox = { mode: "host" } | { mode: "mxc"; probe: () => Promise<void> };

/** A local CLI can only establish support for the local stdio host. */
export function workerSandbox(env: NodeJS.ProcessEnv, cwd: string, external: boolean, codexBin?: string): WindowsSandbox {
  if (process.platform !== "win32" || external) return { mode: "host" };
  const mode = env.CODEX_SWARM_WINDOWS_SANDBOX?.trim().toLowerCase() || "mxc";
  if (mode === "host") return { mode };
  if (mode !== "mxc") {
    throw new SwarmError("INVALID_NAME", "CODEX_SWARM_WINDOWS_SANDBOX must be mxc or host.");
  }
  return {
    mode,
    async probe() {
      const system = env.SystemRoot || env.SYSTEMROOT;
      if (!system || !path.isAbsolute(system)) throw Error("Missing SystemRoot");
      // Run no project code or model turn. Explicit MXC selection respects
      // managed restrictions and cannot fall back to a legacy sandbox.
      const { stdout } = await run(codexBin ?? resolveCodexBinary(env), [
        "-c", "windows.sandbox=mxc", "sandbox", "--include-managed-config",
        "--permission-profile", ":read-only", "--", path.join(system, "System32", "cmd.exe"),
        "/d", "/c", "echo", "SWARM_MXC_READY"
      ], { env, cwd, windowsHide: true, timeout: 15_000 });
      if (stdout.trim() !== "SWARM_MXC_READY") throw Error("MXC startup failed");
    }
  };
}
