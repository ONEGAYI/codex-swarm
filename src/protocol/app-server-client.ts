import { CODEX_SWARM_VERSION } from "../shared/constants.js";
import type { IAppServerClient } from "../shared/contracts.js";
import { SwarmError } from "../shared/errors.js";
import { StdioTransport, WebSocketTransport, type TransportAdapter } from "./transport.js";
import type {
  DynamicToolCallParams,
  DynamicToolCallResponse,
  InitializeParams,
  RequestId,
  ServerNotification
} from "./types.js";

const NO_PARAMS_CLIENT_METHODS = new Set<string>([
  "memory/reset",
  "rollout/compress",
  "account/gatewayOAuth/cancel",
  "remoteControl/status/read",
  "config/mcpServer/reload",
  "windowsSandbox/readiness",
  "account/logout",
  "account/securitySetup/read",
  "account/workspaceMessages/read",
  "externalAgentConfig/import/readHistories",
  "configRequirements/read"
]);

interface PendingRpcEntry {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

interface JsonRpcErrorObject {
  code?: number;
  message?: string;
  data?: unknown;
}

/** A missing endpoint and an explicit stdio:// both select the local executable. */
export function resolveAppServerUrl(explicit: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  const endpoint = (explicit ?? env.CODEX_APP_SERVER_URL)?.trim();
  if (!endpoint || /^stdio:\/\/$/i.test(endpoint)) return undefined;
  if (!/^wss?:\/\//i.test(endpoint) || !URL.canParse(endpoint)) {
    throw new SwarmError("INVALID_NAME", "CODEX_APP_SERVER_URL must use stdio://, ws:// or wss://.");
  }
  return endpoint;
}

export interface AppServerClientOptions {
  codexBin?: string;
  serverUrl?: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  clientName?: string;
  clientVersion?: string;
  requestTimeoutMs?: number;
  autoReconnect?: boolean;
  reconnectDelayMs?: number;
  maxReconnectAttempts?: number;
}

function extractApprovalPaths(rawParams: unknown): string[] {
  const params = rawParams as Record<string, unknown> | undefined;
  if (!params || typeof params !== "object") return [];
  const paths: string[] = [];
  if (typeof params.path === "string" && params.path) paths.push(params.path);
  if (typeof params.filePath === "string" && params.filePath) paths.push(params.filePath);
  if (typeof params.grantRoot === "string" && params.grantRoot) paths.push(params.grantRoot);
  for (const key of ["paths", "files", "changes"] as const) {
    const arr = params[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (typeof item === "string" && item) paths.push(item);
      else if (item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string") {
        paths.push((item as { path: string }).path);
      }
    }
  }
  return [...new Set(paths)];
}

export class AppServerClient implements IAppServerClient {
  private readonly explicitCodexBin: string | undefined;
  private readonly serverUrl: string | undefined;
  private readonly args: string[];
  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly requestTimeoutMs: number;
  private readonly autoReconnect: boolean;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;

  private transport: TransportAdapter | null = null;
  private connected = false;
  private closing = false;
  private startPromise: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private consecutiveReconnectFailures = 0;
  private hasConnectedOnce = false;
  private startupRetryTimer: NodeJS.Timeout | null = null;
  private cancelStartupRetry: (() => void) | null = null;

  private nextRequestId = 1;
  private readonly pendingRequests = new Map<string, PendingRpcEntry>();

  private handleDynamicTool?: (call: DynamicToolCallParams) => Promise<DynamicToolCallResponse>;
  private handleFileApproval?: (info: { threadId: string; paths: string[] }) => Promise<"accept" | "decline">;

  private readonly notificationListeners = new Set<(notification: ServerNotification) => void>();
  private readonly unexpectedExitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
  private readonly blockedInteractiveListeners = new Set<(info: { threadId: string; method: string }) => void>();

  public constructor(options?: AppServerClientOptions) {
    this.explicitCodexBin = options?.codexBin;
    this.env = options?.env ?? { ...process.env };
    this.serverUrl = resolveAppServerUrl(options?.serverUrl, this.env);
    this.args = options?.args ?? ["app-server", "--listen", "stdio://"];
    this.cwd = options?.cwd ?? process.cwd();
    this.clientName = options?.clientName ?? "codex-swarm";
    this.clientVersion = options?.clientVersion ?? CODEX_SWARM_VERSION;
    this.requestTimeoutMs = options?.requestTimeoutMs ?? 60_000;
    this.autoReconnect = options?.autoReconnect ?? true;
    this.reconnectDelayMs = options?.reconnectDelayMs ?? 500;
    this.maxReconnectAttempts = options?.maxReconnectAttempts ?? 6;
  }

  public onDynamicToolCall(handler: (call: DynamicToolCallParams) => Promise<DynamicToolCallResponse>): void {
    this.handleDynamicTool = handler;
  }

  public onFileChangeApproval(
    handler: (info: { threadId: string; paths: string[] }) => Promise<"accept" | "decline">
  ): void {
    this.handleFileApproval = handler;
  }

  public isConnected(): boolean {
    return this.connected && this.transport !== null && this.transport.isOpen();
  }

  public async start(): Promise<void> {
    this.closing = false;
    this.clearReconnectTimer();
    if (this.isConnected()) return;
    if (this.startPromise) return this.startPromise;
    const retryInitialStart = !this.hasConnectedOnce;
    this.startPromise = this.connectWithStartupRetries(retryInitialStart).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  public async close(): Promise<void> {
    this.closing = true;
    this.connected = false;
    this.clearReconnectTimer();
    this.cancelStartupRetry?.();
    this.cancelStartupRetry = null;
    this.rejectAllPending(
      new SwarmError("APP_SERVER_RPC_ERROR", "AppServerClient closed.", { closed: true })
    );
    const active = this.transport;
    this.transport = null;
    if (active) await active.close();
  }

  public async request<TResponse = unknown>(method: string, params?: unknown): Promise<TResponse> {
    if (!this.isConnected() && this.startPromise) {
      await this.startPromise;
    }
    if (!this.isConnected() || !this.transport) {
      throw new SwarmError(
        "APP_SERVER_RPC_ERROR",
        `codex app-server is not connected when calling "${method}".`,
        { method }
      );
    }
    return this.sendRpcOverTransport<TResponse>(this.transport, method, params);
  }

  public onNotification(handler: (notification: ServerNotification) => void): () => void {
    this.notificationListeners.add(handler);
    return () => { this.notificationListeners.delete(handler); };
  }

  public onUnexpectedExit(
    handler: (code: number | null, signal: NodeJS.Signals | null) => void
  ): () => void {
    this.unexpectedExitListeners.add(handler);
    return () => { this.unexpectedExitListeners.delete(handler); };
  }

  public onBlockedInteractiveRequest(
    handler: (info: { threadId: string; method: string }) => void
  ): () => void {
    this.blockedInteractiveListeners.add(handler);
    return () => { this.blockedInteractiveListeners.delete(handler); };
  }

  private createTransport(): TransportAdapter {
    if (this.serverUrl) {
      return new WebSocketTransport(this.serverUrl);
    }
    return new StdioTransport({
      codexBin: this.explicitCodexBin,
      args: this.args,
      cwd: this.cwd,
      env: this.env
    });
  }

  private async connectAndHandshake(): Promise<void> {
    const transport = this.createTransport();
    this.transport = transport;

    try {
      await transport.start({
        onLine: (line) => {
          if (this.transport === transport) this.handleIncomingLine(line, transport);
        },
        onClose: (code, signal, err) => {
          this.handleTransportClosed(transport, code, signal, err);
        }
      });

      const initParams: InitializeParams = {
        clientInfo: {
          name: this.clientName,
          title: "Codex Swarm",
          version: this.clientVersion
        },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false
        }
      };

      await this.sendRpcOverTransport(transport, "initialize", initParams);
      transport.send({ jsonrpc: "2.0", method: "initialized" });

      if (this.transport !== transport || !transport.isOpen()) {
        throw new SwarmError(
          "APP_SERVER_RPC_ERROR",
          "codex app-server exited before completing initialization.",
          { stderr: transport.getStderrTail() }
        );
      }

      this.connected = true;
      this.hasConnectedOnce = true;
      this.consecutiveReconnectFailures = 0;
    } catch (err) {
      if (this.transport === transport) {
        this.transport = null;
        this.connected = false;
      }
      await transport.close().catch(() => undefined);
      throw err;
    }
  }

  private async connectWithStartupRetries(retryInitialStart: boolean): Promise<void> {
    const retryCount = retryInitialStart ? this.maxReconnectAttempts : 0;
    let attempt = 0;
    while (true) {
      if (this.closing) {
        throw new SwarmError("APP_SERVER_RPC_ERROR", "AppServerClient closed during startup.", { closed: true });
      }
      try {
        await this.connectAndHandshake();
        return;
      } catch (err) {
        if (this.args.includes("windows.sandbox=mxc") && err instanceof SwarmError &&
            /\bmxc\b|windows\.sandbox/i.test(err.rawMessage + " " + String(err.details.stderr ?? ""))) {
          throw new SwarmError("PERMISSION_DENIED",
            "Codex App Server 无法使用 MXC 启动。请核对 Codex、Windows 版本和管理策略；未切换至旧沙箱。",
            { stage: "windows_sandbox_preflight", requested: "mxc" });
        }
        if (this.closing || attempt >= retryCount || !this.isRetryableStartupFailure(err)) throw err;
        const delay = this.reconnectDelayMs * Math.min(8, 2 ** attempt);
        attempt += 1;
        await new Promise<void>((resolve) => {
          const finish = (): void => {
            if (this.startupRetryTimer) clearTimeout(this.startupRetryTimer);
            this.startupRetryTimer = null;
            this.cancelStartupRetry = null;
            resolve();
          };
          this.cancelStartupRetry = finish;
          this.startupRetryTimer = setTimeout(finish, delay);
          this.startupRetryTimer.unref?.();
        });
      }
    }
  }

  private isRetryableStartupFailure(err: unknown): boolean {
    if (!(err instanceof SwarmError)) return true;
    const rpcCode = err.details.rpcCode;
    // JSON-RPC parse and request errors are deterministic for the same initialize
    // request. Re-launching the same server cannot repair these failures.
    if (typeof rpcCode === "number" && rpcCode >= -32700 && rpcCode <= -32600) return false;
    return true;
  }

  private sendRpcOverTransport<TResponse>(
    transport: TransportAdapter,
    method: string,
    params: unknown
  ): Promise<TResponse> {
    if (!transport.isOpen()) {
      return Promise.reject(
        new SwarmError(
          "APP_SERVER_RPC_ERROR",
          `codex app-server transport is closed when calling "${method}".`,
          { method, stderr: transport.getStderrTail() }
        )
      );
    }

    const id = this.nextRequestId++;
    const idKey = String(id);
    const wireEnvelope: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) {
      wireEnvelope.params = params;
    } else if (!NO_PARAMS_CLIENT_METHODS.has(method)) {
      wireEnvelope.params = {};
    }

    return new Promise<TResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(idKey);
        reject(
          new SwarmError(
            "APP_SERVER_RPC_ERROR",
            `codex app-server RPC "${method}" timed out after ${this.requestTimeoutMs}ms.`,
            { method, timeoutMs: this.requestTimeoutMs, timedOut: true }
          )
        );
      }, this.requestTimeoutMs);
      timer.unref?.();

      this.pendingRequests.set(idKey, {
        method,
        resolve: (val) => resolve(val as TResponse),
        reject,
        timer
      });

      try {
        transport.send(wireEnvelope);
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequests.delete(idKey);
        reject(
          new SwarmError(
            "APP_SERVER_RPC_ERROR",
            `Failed to write RPC "${method}" to codex app-server: ${
              err instanceof Error ? err.message : String(err)
            }`,
            { method }
          )
        );
      }
    });
  }

  private handleIncomingLine(line: string, transport: TransportAdapter): void {
    let parsed: Record<string, unknown>;
    try {
      const val = JSON.parse(line) as unknown;
      if (!val || typeof val !== "object" || Array.isArray(val)) return;
      parsed = val as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = parsed.id !== undefined && parsed.id !== null;
    const hasMethod = typeof parsed.method === "string";

    if (hasId && hasMethod) {
      this.handleServerRequest(parsed.id as RequestId, parsed.method as string, parsed.params, transport);
      return;
    }

    if (hasId && !hasMethod) {
      const idKey = String(parsed.id);
      const pending = this.pendingRequests.get(idKey);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRequests.delete(idKey);

      if (parsed.error !== undefined && parsed.error !== null) {
        const errObj = (typeof parsed.error === "object" ? parsed.error : {}) as JsonRpcErrorObject;
        const rpcCode = typeof errObj.code === "number" ? errObj.code : -32603;
        const rpcMessage = typeof errObj.message === "string" ? errObj.message : "Unknown app-server RPC error";
        pending.reject(
          new SwarmError(
            "APP_SERVER_RPC_ERROR",
            `codex app-server RPC "${pending.method}" failed (${rpcCode}): ${rpcMessage}`,
            { method: pending.method, rpcCode, rpcMessage, rpcData: errObj.data ?? null }
          )
        );
      } else {
        pending.resolve(parsed.result);
      }
      return;
    }

    if (hasMethod && !hasId) {
      const notification = { method: parsed.method, params: parsed.params } as ServerNotification;
      for (const listener of this.notificationListeners) {
        try { listener(notification); } catch {}
      }
    }
  }

  private handleServerRequest(
    id: RequestId,
    method: string,
    rawParams: unknown,
    transport: TransportAdapter
  ): void {
    const params = rawParams as { threadId?: string } | undefined;
    const sendResult = (result: unknown): void => {
      try {
        if (transport.isOpen()) transport.send({ jsonrpc: "2.0", id, result });
      } catch {}
    };

    switch (method) {
      case "item/commandExecution/requestApproval":
        sendResult({ decision: "decline" });
        return;
      case "item/fileChange/requestApproval": {
        const threadId = typeof params?.threadId === "string" ? params.threadId : "";
        const paths = extractApprovalPaths(rawParams);
        if (this.handleFileApproval && threadId) {
          void this.handleFileApproval({ threadId, paths })
            .then((decision) => sendResult({ decision }), () => sendResult({ decision: "decline" }));
          return;
        }
        sendResult({ decision: "decline" });
        return;
      }
      case "item/permissions/requestApproval":
        sendResult({ permissions: {}, scope: "turn" });
        return;
      case "item/tool/requestUserInput": {
        sendResult({ answers: {} });
        const threadId = typeof params?.threadId === "string" ? params.threadId : "";
        this.emitBlockedInteractive({ threadId, method });
        return;
      }
      case "mcpServer/elicitation/request": {
        sendResult({ action: "cancel", content: null, _meta: null });
        const threadId = typeof params?.threadId === "string" ? params.threadId : "";
        this.emitBlockedInteractive({ threadId, method });
        return;
      }
      case "applyPatchApproval":
      case "execCommandApproval":
        sendResult({ decision: "abort" });
        return;
      case "item/tool/call": {
        const onCall = this.handleDynamicTool;
        if (!onCall) {
          try {
            transport.send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Dynamic tool handler not registered." } });
          } catch {}
          return;
        }
        void onCall(rawParams as DynamicToolCallParams).then(sendResult, (error: Error) => {
          try {
            if (transport.isOpen()) {
              transport.send({ jsonrpc: "2.0", id, error: { code: -32603, message: error.message } });
            }
          } catch {}
        });
        return;
      }
      default: {
        try {
          if (transport.isOpen()) {
            transport.send({
              jsonrpc: "2.0",
              id,
              error: { code: -32601, message: `Unsupported headless server request method: ${method}` }
            });
          }
        } catch {}
      }
    }
  }

  private emitBlockedInteractive(info: { threadId: string; method: string }): void {
    for (const listener of this.blockedInteractiveListeners) {
      try { listener(info); } catch {}
    }
  }

  private handleTransportClosed(
    transport: TransportAdapter,
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnErr?: Error
  ): void {
    if (this.transport !== transport) return;

    const wasConnected = this.connected;
    this.connected = false;
    this.transport = null;

    const reasonText = spawnErr
      ? `codex app-server failed to spawn: ${spawnErr.message}`
      : `codex app-server exited unexpectedly (code=${String(code)}, signal=${String(signal)}).`;

    this.rejectAllPending(
      new SwarmError("APP_SERVER_RPC_ERROR", reasonText, {
        code,
        signal,
        stderr: transport.getStderrTail()
      })
    );

    if (this.closing) return;
    if (wasConnected) {
      for (const listener of this.unexpectedExitListeners) {
        try { listener(code, signal); } catch {}
      }
      if (this.autoReconnect) this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (
      this.closing ||
      this.reconnectTimer !== null ||
      this.consecutiveReconnectFailures >= this.maxReconnectAttempts
    ) {
      return;
    }
    const backoffFactor = Math.min(8, 2 ** this.consecutiveReconnectFailures);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closing || this.isConnected() || this.startPromise) return;
      this.start().catch(() => {
        this.consecutiveReconnectFailures += 1;
        if (!this.closing && this.autoReconnect) this.scheduleReconnect();
      });
    }, this.reconnectDelayMs * backoffFactor);
    this.reconnectTimer.unref?.();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private rejectAllPending(err: SwarmError): void {
    for (const [key, entry] of this.pendingRequests.entries()) {
      clearTimeout(entry.timer);
      this.pendingRequests.delete(key);
      entry.reject(err);
    }
  }
}
