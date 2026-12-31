#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PassThrough } from "node:stream";
import { AuthTokenService } from "./engine/auth-tokens.js";
import { WorkspaceManager } from "./engine/workspace-manager.js";
import { CodexInstaller } from "./installer/codex-installer.js";
import { startSwarmMcpServer } from "./mcp-server.js";
import { CODEX_SWARM_VERSION, getSwarmPaths, resolveSwarmHome } from "./shared/constants.js";
import type { SwarmRecord, TuiWatchOptions } from "./shared/contracts.js";
import { SwarmStore, toBoardMessageView } from "./store/swarm-store.js";
import { runSqliteTuiWatch, runTuiWatch } from "./ui/tui-watch.js";
import { SwarmWebServer } from "./ui/web-server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

export interface CliDeps {
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
  repoRoot?: string;
  codexHome?: string;
  swarmHome?: string;
  codexBin?: string;
  nodeExecPath?: string;
  fetchImpl?: typeof fetch;
  openBrowser?: (url: string) => Promise<void> | void;
  watchRunner?: (options: TuiWatchOptions) => Promise<void>;
  sqliteWatchRunner?: (options: {
    sqlitePath: string;
    swarmId: string;
    signal?: AbortSignal;
    output?: NodeJS.WritableStream;
  }) => Promise<void>;
  signal?: AbortSignal;
}

interface ParsedCliArgs {
  positionals: string[];
  flags: Set<string>;
  options: Record<string, string>;
}

function parseCliArgs(argv: string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags = new Set<string>();
  const options: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        options[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if ((key === "codex-home" || key === "swarm-home" || key === "swarm") && next && !next.startsWith("--")) {
          options[key] = next;
          i += 1;
        } else {
          flags.add(key);
        }
      }
    } else if (arg === "-h") {
      flags.add("help");
    } else if (arg === "-v" || arg === "-V") {
      flags.add("version");
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags, options };
}

function writeLine(stream: NodeJS.WritableStream, text: string): void {
  stream.write(`${text}\n`);
}

function printUsage(stdout: NodeJS.WritableStream): void {
  writeLine(
    stdout,
    [
      "Usage: codex-swarm <command> [options]",
      "",
      "Commands:",
      "  install                 Register single-process [mcp_servers.swarm] & sync $swarm skill",
      "  uninstall [--purge-data] Remove [mcp_servers.swarm] and $swarm skill",
      "  doctor                  Verify Node >=22.13, node:sqlite, codex binary, config, and skill",
      "  serve                   Run the single-process stdio MCP server directly",
      "  list [--all] [--json]   List swarms directly from local SQLite WAL (offline-capable)",
      "  board [swarmId]         Open live Web board or serve offline read-only board from SQLite",
      "  watch [swarmId]         Stream live SSE board or fall back to direct SQLite WAL tailing",
      "  export <swarmId>        Export board.jsonl and members.json from SQLite",
      "  clean <swarmId> [--force] Remove swarm chats, workspaces, and SQLite records"
    ].join("\n")
  );
}

function defaultOpenBrowser(url: string): void {
  if (process.platform === "win32") {
    spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  }
}

function openReadStore(swarmHome: string): SwarmStore | null {
  const paths = getSwarmPaths(swarmHome);
  if (!fs.existsSync(paths.sqlitePath)) return null;
  return new SwarmStore(paths.sqlitePath, { readOnly: true });
}

async function isLiveBoardReachable(boardUrl: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const parsed = new URL(boardUrl);
    const origin = `${parsed.protocol}//${parsed.host}`;
    const token = parsed.searchParams.get("token") ?? "";
    const res = await fetchImpl(`${origin}/api/swarms?token=${encodeURIComponent(token)}`, {
      signal: AbortSignal.timeout(800)
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const env = deps.env ?? process.env;
  const repoRoot = path.resolve(deps.repoRoot ?? DEFAULT_REPO_ROOT);
  const parsed = parseCliArgs(argv);
  const cmd = parsed.positionals[0];

  if (parsed.flags.has("version")) {
    writeLine(stdout, `codex-swarm ${CODEX_SWARM_VERSION}`);
    return 0;
  }

  if (!cmd || parsed.flags.has("help") || cmd === "help") {
    printUsage(stdout);
    return 0;
  }

  const swarmHome = path.resolve(parsed.options["swarm-home"] ?? deps.swarmHome ?? resolveSwarmHome(env));
  const codexHome = parsed.options["codex-home"] ?? deps.codexHome;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  const installer = new CodexInstaller({
    codexHome,
    swarmHome,
    repoRoot,
    nodeExecPath: deps.nodeExecPath
  });

  try {
    switch (cmd) {
      case "install": {
        const result = installer.install();
        writeLine(stdout, `Installed codex-swarm (single-process MCP) into ${result.configPath}`);
        if (result.backupPath) writeLine(stdout, `Backup saved to ${result.backupPath}`);
        writeLine(stdout, `Synced $swarm skill to ${result.skillPath}`);
        return 0;
      }

      case "uninstall": {
        const result = installer.uninstall({ purgeData: parsed.flags.has("purge-data") });
        writeLine(stdout, `Removed [mcp_servers.swarm] from ${result.configPath}`);
        if (result.removedSkill) writeLine(stdout, "Removed $swarm skill directory.");
        if (result.purgedData) writeLine(stdout, `Purged swarm data directory ${swarmHome}`);
        return 0;
      }

      case "doctor": {
        const report = await installer.doctor({ codexBin: deps.codexBin });
        for (const item of report.checks) {
          writeLine(stdout, `[${item.ok ? "OK" : "FAIL"}] ${item.name}: ${item.detail}`);
        }
        return report.ok ? 0 : 1;
      }

      case "serve": {
        const handle = await startSwarmMcpServer({ swarmHome, repoRoot, env });
        await new Promise<void>((resolve) => {
          const done = (): void => { void handle.close().finally(resolve); };
          process.once("SIGINT", done);
          process.once("SIGTERM", done);
          process.stdin.once("end", done);
        });
        return 0;
      }

      case "list": {
        const includeAll = parsed.flags.has("all");
        const asJson = parsed.flags.has("json");
        const store = openReadStore(swarmHome);
        const swarms: SwarmRecord[] = store ? (() => { try { return store.listSwarms(includeAll); } finally { store.close(); } })() : [];

        if (asJson) {
          writeLine(stdout, JSON.stringify({ swarms }, null, 2));
          return 0;
        }
        if (swarms.length === 0) {
          writeLine(stdout, "No swarms found.");
          return 0;
        }
        for (const s of swarms) {
          writeLine(stdout, `${s.swarmId}  [${s.status}]  #${s.headSeq}  "${s.title}"  (${s.cwd})`);
        }
        return 0;
      }

      case "export": {
        const swarmId = parsed.positionals[1];
        if (!swarmId) {
          writeLine(stderr, "Usage: codex-swarm export <swarmId>");
          return 1;
        }
        const paths = getSwarmPaths(swarmHome);
        const store = openReadStore(swarmHome);
        if (!store) {
          writeLine(stderr, `No swarm database found at ${paths.sqlitePath}`);
          return 1;
        }
        try {
          const swarm = store.getSwarm(swarmId);
          if (!swarm) {
            writeLine(stderr, `Swarm "${swarmId}" not found.`);
            return 1;
          }
          const outDir = path.join(paths.swarmsDir, swarmId);
          fs.mkdirSync(outDir, { recursive: true });
          const messages = store.listBoardMessages(swarmId);
          const boardLines = messages.map((m) => JSON.stringify(toBoardMessageView(m, true))).join("\n");
          fs.writeFileSync(path.join(outDir, "board.jsonl"), boardLines ? `${boardLines}\n` : "", "utf8");
          const members = store.listMembers(swarmId, { includeKilled: true });
          fs.writeFileSync(path.join(outDir, "members.json"), JSON.stringify(members, null, 2) + "\n", "utf8");
          writeLine(stdout, outDir);
          return 0;
        } finally {
          store.close();
        }
      }

      case "board": {
        const paths = getSwarmPaths(swarmHome);
        const store = openReadStore(swarmHome);
        if (!store) {
          writeLine(stderr, "No swarms found.");
          return 1;
        }
        let target: SwarmRecord | null = null;
        try {
          const requestedId = parsed.options.swarm ?? parsed.positionals[1];
          target = requestedId
            ? store.getSwarm(requestedId)
            : (store.listSwarms(false)[0] ?? store.listSwarms(true)[0] ?? null);
        } finally {
          store.close();
        }
        if (!target) {
          writeLine(stderr, "No active swarm found.");
          return 1;
        }
        if (target.boardUrl && (await isLiveBoardReachable(target.boardUrl, fetchImpl))) {
          writeLine(stdout, target.boardUrl);
          if (!parsed.flags.has("no-open")) {
            const opener = deps.openBrowser ?? defaultOpenBrowser;
            await opener(target.boardUrl);
          }
          return 0;
        }

        // Offline read-only Web Board fallback backed directly by SQLite WAL
        const offlineStore = new SwarmStore(paths.sqlitePath, { readOnly: true });
        const auth = new AuthTokenService();
        let offlineBaseUrl = "";
        const web = new SwarmWebServer({
          store: offlineStore,
          readOnly: true,
          swarmHome,
          getBaseUrl: () => offlineBaseUrl,
          auth
        });
        const sockets = new Set<Socket>();
        const server = http.createServer(async (req, res) => {
          try {
            if (await web.handleRequest(req, res)) return;
            if (!res.writableEnded) {
              res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ error: "Not found" }));
            }
          } catch (err) {
            if (!res.writableEnded) {
              res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ error: err instanceof Error ? err.message : "Internal error" }));
            }
          }
        });
        server.on("connection", (socket) => {
          sockets.add(socket);
          socket.on("close", () => sockets.delete(socket));
        });

        try {
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
              server.removeListener("error", reject);
              resolve();
            });
          });
          const port = (server.address() as AddressInfo).port;
          offlineBaseUrl = `http://127.0.0.1:${port}`;
          const offlineUrl = `${offlineBaseUrl}/board?swarm=${encodeURIComponent(target.swarmId)}&token=${encodeURIComponent(auth.getUiToken())}`;
          writeLine(stdout, offlineUrl);
          writeLine(
            stderr,
            `Serving offline read-only Web board for "${target.swarmId}" (Ctrl+C to stop).`
          );
          if (!parsed.flags.has("no-open")) {
            const opener = deps.openBrowser ?? defaultOpenBrowser;
            await opener(offlineUrl);
          }
          await new Promise<void>((resolve) => {
            if (deps.signal?.aborted) {
              resolve();
              return;
            }
            const onStop = (): void => {
              deps.signal?.removeEventListener("abort", onStop);
              process.removeListener("SIGINT", onStop);
              process.removeListener("SIGTERM", onStop);
              resolve();
            };
            if (deps.signal) {
              deps.signal.addEventListener("abort", onStop, { once: true });
            } else {
              process.once("SIGINT", onStop);
              process.once("SIGTERM", onStop);
            }
          });
          return 0;
        } finally {
          web.close();
          for (const socket of Array.from(sockets)) socket.destroy();
          sockets.clear();
          await new Promise<void>((resolve) => {
            if (!server.listening) {
              resolve();
              return;
            }
            server.close(() => resolve());
          });
          offlineStore.close();
        }
      }

      case "watch": {
        const paths = getSwarmPaths(swarmHome);
        const store = openReadStore(swarmHome);
        if (!store) {
          writeLine(stderr, "No swarms found to watch.");
          return 1;
        }
        let target: SwarmRecord | null = null;
        try {
          const requestedId = parsed.options.swarm ?? parsed.positionals[1];
          target = requestedId ? store.getSwarm(requestedId) : (store.listSwarms(false)[0] ?? null);
        } finally {
          store.close();
        }
        if (!target) {
          writeLine(stderr, "No active swarm found to watch.");
          return 1;
        }

        if (target.boardUrl && target.uiToken && (await isLiveBoardReachable(target.boardUrl, fetchImpl))) {
          const u = new URL(target.boardUrl);
          const runner = deps.watchRunner ?? runTuiWatch;
          await runner({
            daemonUrl: `${u.protocol}//${u.host}`,
            uiToken: target.uiToken,
            swarmId: target.swarmId,
            signal: deps.signal,
            output: stdout
          });
          return 0;
        }

        const sqliteRunner = deps.sqliteWatchRunner ?? runSqliteTuiWatch;
        await sqliteRunner({
          sqlitePath: paths.sqlitePath,
          swarmId: target.swarmId,
          signal: deps.signal,
          output: stdout
        });
        return 0;
      }

      case "clean": {
        const swarmId = parsed.positionals[1];
        if (!swarmId) {
          writeLine(stderr, "Usage: codex-swarm clean <swarmId> [--force]");
          return 1;
        }
        const paths = getSwarmPaths(swarmHome);
        if (!fs.existsSync(paths.sqlitePath)) {
          writeLine(stderr, `No swarm database found at ${paths.sqlitePath}`);
          return 1;
        }
        let swarm: SwarmRecord | null = null;
        let activeWorkingCount = 0;
        let hasWorkerThreads = false;
        const inspectStore = new SwarmStore(paths.sqlitePath, { readOnly: true });
        try {
          inspectStore.assertNotProtected(swarmId);
          swarm = inspectStore.getSwarm(swarmId);
          if (swarm) {
            const allMembers = inspectStore.listMembers(swarmId, { includeKilled: true });
            activeWorkingCount = allMembers.filter(
              (m) => m.phase !== "KILLED" && m.role === "worker" && m.runState === "working"
            ).length;
            hasWorkerThreads = Boolean(
              swarm.workerTemplateThreadId ||
                allMembers.some((m) => m.role === "worker" && Boolean(m.threadId))
            );
          }
        } finally {
          inspectStore.close();
        }
        if (!swarm) {
          writeLine(stderr, `Swarm "${swarmId}" not found.`);
          return 1;
        }
        const force = parsed.flags.has("force");
        if (activeWorkingCount > 0 && !force) {
          writeLine(
            stderr,
            `Swarm "${swarmId}" still has ${activeWorkingCount} working member(s); pass --force to remove.`
          );
          return 1;
        }
        if (
          hasWorkerThreads &&
          swarm.boardUrl &&
          swarm.uiToken &&
          (await isLiveBoardReachable(swarm.boardUrl, fetchImpl))
        ) {
          const url = new URL(`/api/swarms/${encodeURIComponent(swarmId)}`, swarm.boardUrl);
          if (force) url.searchParams.set("force", "true");
          const response = await fetchImpl(url, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${swarm.uiToken}` }
          });
          if (!response.ok) {
            const body = (await response.json().catch(() => ({}))) as { error?: string };
            throw new Error(body.error ?? `Swarm cleanup failed (HTTP ${response.status}).`);
          }
        } else if (hasWorkerThreads) {
          const server = await startSwarmMcpServer({
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            env: codexHome ? { ...env, CODEX_HOME: codexHome } : env,
            cwd: swarm.cwd,
            repoRoot,
            swarmHome,
            codexBin: deps.codexBin,
            enableWebUi: false
          });
          try {
            await server.lifecycle.cleanSwarm(swarmId, force);
          } finally {
            await server.close();
          }
        } else {
          const writeStore = new SwarmStore(paths.sqlitePath);
          try {
            const workspaces = new WorkspaceManager({ store: writeStore, swarmHome });
            await workspaces.cleanupSwarmWorkspaces(swarmId, swarm.repoRoot, swarm.binding?.repo_path);
            writeStore.deleteSwarm(swarmId);
          } finally {
            writeStore.close();
          }
        }
        writeLine(stdout, `Cleaned swarm ${swarmId}.`);
        return 0;
      }

      default: {
        writeLine(stderr, `Unknown command "${cmd}". Run "codex-swarm --help" for usage.`);
        return 1;
      }
    }
  } catch (err) {
    writeLine(stderr, err instanceof Error ? err.message : String(err));
    return 1;
  }
}

function isDirectCliInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  }
}

if (isDirectCliInvocation()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
      process.exitCode = 1;
    }
  );
}
