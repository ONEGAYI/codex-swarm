#!/usr/bin/env node
import { BoardBridge, boardTools } from "./mcp/board.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AuthTokenService } from "./engine/auth-tokens.js";
import { DeterministicMonitor } from "./engine/deterministic-monitor.js";
import { LifecycleManager } from "./engine/lifecycle-manager.js";
import { MentionRouter } from "./engine/mention-router.js";
import { workerCaller } from "./engine/worker-transport.js";
import { WorkspaceManager } from "./engine/workspace-manager.js";
import { workerSandbox } from "./engine/windows-sandbox.js";
import { StorageLibraries } from "./engine/storage-libraries.js";
import { storageTools, storageCall } from "./mcp/storage.js";
import { LEASE, Sessions } from "./mcp/sessions.js";
import { dashboard, panelSnapshot, readPanel, resource } from "./mcp/panel.js";
import { executeToolCall } from "./mcp/tool-dispatch.js";
import { MCP_TOOL_DEFINITIONS } from "./mcp/tool-schemas.js";
import { AppServerClient, resolveAppServerUrl } from "./protocol/app-server-client.js";
import {
  CODEX_SWARM_VERSION,
  getSwarmPaths,
  resolveSwarmHome
} from "./shared/constants.js";
import type { IAppServerClient } from "./shared/contracts.js";
import { canonicalizePath } from "./shared/paths.js";
import { SwarmStore } from "./store/swarm-store.js";
import { SwarmWebServer } from "./ui/web-server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

export interface SwarmMcpServerOptions {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
  swarmHome?: string;
  cwd?: string;
  repoRoot?: string;
  codexBin?: string;
  serverUrl?: string;
  bridgeSessionId?: string;
  codexThreadId?: string | null;
  appServerClient?: IAppServerClient;
  monitorScanIntervalMs?: number;
  enableWebUi?: boolean;
  deferWebUi?: boolean;
  webPort?: number;
}

export interface RunningSwarmMcpServer {
  bridgeSessionId: string;
  store: SwarmStore;
  appServer: IAppServerClient;
  auth: AuthTokenService;
  lifecycle: LifecycleManager;
  monitor: DeterministicMonitor;
  getBaseUrl(): string;
  ensureWebUi(): Promise<string>;
  close(): Promise<void>;
}

function createLazyAppServerClient(inner: IAppServerClient): IAppServerClient {
  let closing = false;
  return {
    async start(): Promise<void> {
      closing = false;
      await inner.start();
    },
    async close(): Promise<void> {
      closing = true;
      await inner.close();
    },
    isConnected(): boolean {
      return inner.isConnected();
    },
    async request<TResponse = unknown>(method: string, params?: unknown): Promise<TResponse> {
      if (!closing && !inner.isConnected()) {
        await inner.start();
      }
      return inner.request<TResponse>(method, params);
    },
    onDynamicToolCall: inner.onDynamicToolCall?.bind(inner),
    onFileChangeApproval: inner.onFileChangeApproval?.bind(inner),
    onNotification(handler) {
      return inner.onNotification(handler);
    },
    onUnexpectedExit(handler) {
      return inner.onUnexpectedExit(handler);
    },
    onBlockedInteractiveRequest(handler) {
      return inner.onBlockedInteractiveRequest(handler);
    }
  };
}

export async function startSwarmMcpServer(
  options: SwarmMcpServerOptions = {}
): Promise<RunningSwarmMcpServer> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const env = options.env ?? process.env;
  const plugin = process.argv.includes("--plugin");
  if (plugin && (!env.CODEX_SWARM_HOME || !env.CODEX_HOME)) throw new Error("Plugin requires explicit Codex and Swarm storage paths");
  const requestedHome = options.swarmHome ?? resolveSwarmHome(env);
  fs.mkdirSync(requestedHome, { recursive: true });
  const swarmHome = canonicalizePath(requestedHome);
  const paths = getSwarmPaths(swarmHome);
  const cwd = canonicalizePath(options.cwd ?? process.cwd());
  const repoRoot = canonicalizePath(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const externalHost = Boolean(options.appServerClient || resolveAppServerUrl(options.serverUrl, env));
  const windowsSandbox = workerSandbox(env, repoRoot, externalHost, options.codexBin);
  const bridgeSessionId = options.bridgeSessionId ?? randomUUID();
  const codexThreadId = (options.codexThreadId ?? env.CODEX_THREAD_ID)?.trim() || null;
  const sessions = new Sessions({role:"coordinator", bridgeSessionId, codexThreadId, cwd});
  const serverInfo = { name: "codex-swarm", version: CODEX_SWARM_VERSION };
  const capabilities = { tools: { listChanged: false }, resources: {} };
  const enableWebUi = options.enableWebUi ?? true;

  for (const dir of [paths.swarmsDir, paths.worktreesDir, paths.clonesDir, paths.logsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const auth = new AuthTokenService();
  const errorLogPath = path.join(paths.logsDir, "errors.log");
  const store = new SwarmStore(paths.sqlitePath);
  const rawAppServer =
    options.appServerClient ??
    new AppServerClient({
      codexBin: options.codexBin,
      serverUrl: options.serverUrl,
      // Set the isolated Swarm process default as well as the worker overrides:
      // a legacy default can otherwise win when the host launches a command.
      args: windowsSandbox.mode === "mxc" ? ["-c", "windows.sandbox=mxc", "app-server", "--listen", "stdio://"] : undefined,
      env,
      cwd: repoRoot
    });
  const appServer = createLazyAppServerClient(rawAppServer);


  let baseUrl = "";
  let httpServer: http.Server | null = null;
  let webServer: SwarmWebServer | null = null;
  let webStartPromise: Promise<string> | null = null;
  const sockets = new Set<Socket>();
  const activeSessionSwarms = new Set<string>();
  // Never redirect a remote or injected host's deletions to the local profile.
  const localCleanupHost = externalHost
    ? undefined
    : () => new AppServerClient({ codexBin: options.codexBin, serverUrl: "stdio://", env, cwd: repoRoot, autoReconnect: false });
  const storage = new StorageLibraries(
    store, appServer, swarmHome, env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    activeSessionSwarms, localCleanupHost
  );

  const router = new MentionRouter(store);
  const workspaces = new WorkspaceManager({ store, swarmHome });
  const lifecycle = new LifecycleManager({
    store,
    appServer,
    auth,
    router,
    workspaces,
    windowsSandbox,
    getDaemonBaseUrl: () => baseUrl,
    onSwarmActivated: (swarmId) => {
      monitor.start();
      activeSessionSwarms.add(swarmId);
      if (enableWebUi) {
        void ensureWebUi()
          .then((url) => {
            if (url) store.setSwarmBoardEndpoint(swarmId, lifecycle.getBoardUrl(swarmId), auth.getUiToken());
          })
          .catch(() => undefined);
      }
    },
    getOwnedSwarmIds: () => activeSessionSwarms,
    swarmHome,
    codexHome: env.CODEX_HOME?.trim() || undefined
  });

  const monitor = new DeterministicMonitor({
    store,
    orchestrator: lifecycle,
    getOwnedSwarmIds: () => activeSessionSwarms,
    scanIntervalMs: options.monitorScanIntervalMs
  });
  lifecycle.setMonitor(monitor);
  const board = new BoardBridge(store, lifecycle, activeSessionSwarms);

  rawAppServer.onDynamicToolCall?.(async (call) => {
    const member = store.findMemberByThreadId(call.threadId);
    if (!member || member.role !== "worker" || member.phase !== "RUNNING" || call.namespace) {
      return { success: false, contentItems: [{ type: "inputText", text: "Invalid dynamic tool caller." }] };
    }
    const result = await executeToolCall(lifecycle, workerCaller(member), call.tool, call.arguments, undefined, undefined, { errorLogPath });
    return {
      success: !result.isError,
      contentItems: result.content.map((item) => ({ type: "inputText" as const, text: item.text }))
    };
  });

  const ensureWebUi = async (): Promise<string> => {
    if (!enableWebUi) return "";
    if (baseUrl) return baseUrl;
    if (webStartPromise) return webStartPromise;
    webStartPromise = (async () => {
      webServer = new SwarmWebServer({ orchestrator: lifecycle, auth });
      httpServer = http.createServer(async (req, res) => {
        try {
          if (webServer && (await webServer.handleRequest(req, res))) return;
          if (!res.writableEnded) {
            const body = JSON.stringify({ error: "Not found" });
            res.writeHead(404, {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              "Content-Length": Buffer.byteLength(body, "utf8")
            });
            res.end(body);
          }
        } catch (err) {
          if (!res.writableEnded) {
            const body = JSON.stringify({ error: err instanceof Error ? err.message : "Internal error" });
            res.writeHead(500, {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              "Content-Length": Buffer.byteLength(body, "utf8")
            });
            res.end(body);
          }
        }
      });
      httpServer.on("connection", (socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
      });
      await new Promise<void>((resolve, reject) => {
        httpServer!.once("error", reject);
        httpServer!.listen(options.webPort ?? 0, "127.0.0.1", () => {
          httpServer!.removeListener("error", reject);
          resolve();
        });
      });
      const port = (httpServer.address() as AddressInfo).port;
      baseUrl = `http://127.0.0.1:${port}`;
      for (const sid of activeSessionSwarms) {
        try {
          store.setSwarmBoardEndpoint(sid, lifecycle.getBoardUrl(sid), auth.getUiToken());
        } catch {}
      }
      return baseUrl;
    })();
    return webStartPromise;
  };

  // Embedded callers may expect a live URL immediately. CLI catalog probes do not need a port.
  if (enableWebUi && !options.deferWebUi) {
    await ensureWebUi();
  }

  const calls = new Map<string | number, AbortController>();
  let closed = false;
  let closePromise: Promise<void> | null = null;
  stdout.on("error", () => {
    closed = true;
    void close();
  });
  const send = (frame: object): void => {
    if (closed) return;
    try {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
    } catch {
      closed = true;
      void close();
    }
  };
  const reader = readline.createInterface({ input: stdin, crlfDelay: Infinity });

  reader.on("line", async (line) => {
    if (!line.trim()) return;
    let rpc: { id?: number | string | null; method: string; params?: Record<string, unknown> };
    try {
      rpc = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: "Invalid JSON frame on stdin." } });
      return;
    }
    if (rpc.method === "notifications/cancelled") {
      calls.get(rpc.params?.requestId as string | number)?.abort();
      return;
    }
    if (rpc.id === undefined) return;
    const { id, method, params = {} } = rpc;
    try {
      switch (method) {
        case "server/discover": {
          storage.start();
          const meta = params._meta as Record<string, unknown> | undefined;
          const client = meta?.["io.modelcontextprotocol/clientCapabilities"] as {extensions?: Record<string, unknown>} | undefined;
          if (client?.extensions?.[LEASE]) sessions.negotiate();
          send({ id, result: {
            resultType: "complete", supportedVersions: ["2026-07-28"], ttlMs: 0, cacheScope: "private",
            serverInfo, capabilities: { ...capabilities, extensions: { [LEASE]: {} } }
          } });
          break;
        }
        case "codex/connection/open":
          sessions.open(params.leaseId);
          send({id, result:{}});
          break;
        case "codex/connection/release":
          sessions.release(params.leaseId);
          send({id, result:{}});
          break;
        case "resources/list":
          send({id,result:{resources:[resource]}});
          break;
        case "resources/templates/list":
          send({id,result:{resourceTemplates:[]}});
          break;
        case "resources/read":
          if (params.uri !== resource.uri) {
            send({id,error:{code:-32002,message:"Unknown resource"}});
          } else {
            send({id,result:{contents:[{...resource,text:await readPanel()}]}});
          }
          break;
        case "initialize":
          storage.start();
          send({
            id,
            result: {
              protocolVersion: params.protocolVersion ?? "2024-11-05",
              capabilities, serverInfo
            }
          });
          break;
        case "ping":
          send({ id, result: {} });
          break;
        case "tools/list":
          send({ id, result: { tools: [...MCP_TOOL_DEFINITIONS, dashboard, ...boardTools, ...storageTools] } });
          break;
        case "tools/call": {
          if (id === null || typeof params.name !== "string") {
            send({ id, error: { code: -32600, message: "tools/call requires an id and tool name." } });
            break;
          }
          const {caller, signal} = sessions.resolve((params._meta ?? {}) as Record<string, unknown>);
          if (boardTools.some(tool => tool.name === params.name) && id != null) {
            const controller = new AbortController();
            calls.set(id, controller);
            try {
              const cancel = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
              send({ id, result: await board.call(caller, params.name, params.arguments, cancel) });
            } finally { calls.delete(id); }
            break;
          }
          if (storageTools.some((tool) => tool.name === params.name)) {
            if ((signal || plugin) && !caller.codexThreadId) {
              send({ id, result: { isError: true, content: [{ type: "text", text: "存储管理需要宿主绑定当前聊天，请重新连接。" }] } });
              break;
            }
            const owner = JSON.stringify([caller.bridgeSessionId, caller.codexThreadId]);
            const result = await storageCall(storage, owner, params.name, params.arguments ?? {}, caller.codexThreadId);
            send({ id, result });
            break;
          }
          if (params.name === dashboard.name) {
            const snapshot = panelSnapshot(store, caller);
            send({id,result:{content:[{type:"text",text:snapshot.title || "No Swarm in this chat"}],structuredContent:snapshot}});
            break;
          }
          if (plugin) caller.useThreadWorkspace = true;
          if (enableWebUi && !baseUrl) await ensureWebUi();
          const controller = new AbortController();
          calls.set(id, controller);
          try {
            const progressToken = (params._meta as { progressToken?: unknown } | undefined)?.progressToken;
            let progressStep = 0;
            const result = await executeToolCall(
              lifecycle,
              caller,
              params.name,
              params.arguments ?? {},
              (progress) => {
                if (progressToken !== undefined) {
                  progressStep += 1;
                  send({
                    method: "notifications/progress",
                    params: { progressToken, progress: progressStep, ...progress }
                  });
                }
              },
              signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
              { errorLogPath }
            );
            send({ id, result });
          } finally {
            calls.delete(id);
          }
          break;
        }
        default:
          send({ id, error: { code: -32601, message: "Unknown method " + method } });
      }
    } catch (error) {
      send({ id, error: { code: -32603, message: (error as Error).message } });
    }
  });

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closed = true;
      for (const controller of calls.values()) controller.abort();
      calls.clear();
      reader.close();
      board.close();
      const storageStopped = storage.stop();
      monitor.stop();
      webServer?.close();
      if (httpServer) {
        for (const s of Array.from(sockets)) s.destroy();
        sockets.clear();
        await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      }
      for (const sid of activeSessionSwarms) {
        try {
          store.setSwarmBoardEndpoint(sid, null, null);
        } catch {}
      }
      // Confirmed cleanup may still be reading or removing child threads.
      await storageStopped;
      // Flush WAL early before awaiting child process teardown so abrupt parent termination leaves a clean DB.
      try { store.checkpoint(); } catch {}
      await lifecycle.shutdown().catch(() => undefined);
      await appServer.close().catch(() => undefined);
      storage.close();
      try { store.close(); } catch {}
    })();
    return closePromise;
  };

  const onStdinEnded = (): void => {
    void close();
  };
  stdin.once("end", onStdinEnded);
  stdin.once("close", onStdinEnded);

  return {
    bridgeSessionId,
    store,
    appServer,
    auth,
    lifecycle,
    monitor,
    getBaseUrl: () => baseUrl,
    ensureWebUi,
    close
  };
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  }
}

if (isExecutedDirectly()) {
  startSwarmMcpServer({ deferWebUi: true })
    .then((handle) => {
      const onSignal = (): void => {
        void handle.close().finally(() => process.exit(0));
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      process.stdin.once("end", onSignal);
      process.stdin.once("close", onSignal);
    })
    .catch((err) => {
      process.stderr.write(`codex-swarm mcp-server fatal error: ${(err as Error).stack ?? String(err)}\n`);
      process.exit(1);
    });
}
