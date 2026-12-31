import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthTokenService } from "../../src/engine/auth-tokens.js";
import { LifecycleManager } from "../../src/engine/lifecycle-manager.js";
import { MentionRouter } from "../../src/engine/mention-router.js";
import {
  DEFAULT_WORKER_MCP_ALLOWLIST,
  WorkerTransport,
  buildWorkerAssignmentHeader,
  buildWorkerDeveloperInstructions,
  extractInjectableHistoryItems,
  extractUserMessagesFromRolloutFile
} from "../../src/engine/worker-transport.js";
import { CodexInstaller } from "../../src/installer/codex-installer.js";
import { executeToolCall } from "../../src/mcp/tool-dispatch.js";
import { parseSwarmToolInput } from "../../src/mcp/tool-schemas.js";
import type {
  CallerContext,
  IAppServerClient,
  IWorkspaceManager
} from "../../src/shared/contracts.js";
import { SwarmError } from "../../src/shared/errors.js";
import { SwarmStore } from "../../src/store/swarm-store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRootPath = path.resolve(__dirname, "..", "..");

interface MockThread {
  id: string;
  cwd: string;
  source: string;
  path?: string;
  listPath?: string;
  metaReadPath?: string;
  model?: string;
  modelProvider?: string;
  turns?: Array<{
    id: string;
    status: string;
    items?: Array<Record<string, unknown>>;
  }>;
}

class MockAppServer implements IAppServerClient {
  public readonly calls: Array<{ method: string; params: unknown }> = [];
  public readonly threads: MockThread[] = [];
  public readonly forkConfig = new Map<string, Record<string, unknown>>();
  public mcpServers: Record<string, unknown> = {
    swarm: {},
    swarm_direct: {},
    node_repl: {},
    extra_tool: {}
  };
  public plugins: Record<string, unknown> = { "swarm@swarm-local": {}, "browser@openai-bundled": {} };
  public failConfigReadRemaining = 0;
  public failTurnsList = false;
  public failInjectItemsError: Error | null = null;
  public failTurnStartThreads = new Set<string>();
  public failWorkerForkAtIndices = new Set<number>();
  private workerForkAttempt = 0;
  private threadSeq = 0;
  private turnSeq = 0;

  public async start(): Promise<void> {}
  public async close(): Promise<void> {}
  public isConnected(): boolean {
    return true;
  }

  public async request<TResponse = unknown>(method: string, params?: unknown): Promise<TResponse> {
    this.calls.push({ method, params });
    const p = (params ?? {}) as Record<string, unknown>;

    if (method === "config/read") {
      if (this.failConfigReadRemaining > 0) {
        this.failConfigReadRemaining -= 1;
        throw new Error("transient config/read timeout");
      }
      return {
        config: {
          mcp_servers: this.mcpServers,
          plugins: this.plugins
        }
      } as TResponse;
    }

    if (method === "thread/list") {
      const cwd = typeof p.cwd === "string" ? p.cwd : undefined;
      const sourceKinds = Array.isArray(p.sourceKinds) ? (p.sourceKinds as string[]) : null;
      const allowed = sourceKinds && sourceKinds.length > 0 ? new Set(sourceKinds) : new Set(["cli", "vscode"]);
      const data = this.threads
        .filter((t) => (!cwd || t.cwd === cwd) && allowed.has(t.source))
        .map((t) => ({
          id: t.id,
          cwd: t.cwd,
          source: t.source,
          model: t.model,
          modelProvider: t.modelProvider,
          ...(t.listPath ? { path: t.listPath } : {})
        }));
      return { data } as TResponse;
    }

    if (method === "thread/turns/list") {
      if (this.failTurnsList) {
        throw new Error("simulated thread/turns/list RPC error");
      }
      const tid = String(p.threadId ?? "");
      const found = this.threads.find((t) => t.id === tid);
      return { data: [...(found?.turns ?? [])].reverse() } as TResponse;
    }

    if (method === "thread/read") {
      const tid = String(p.threadId ?? "");
      const found = this.threads.find((t) => t.id === tid);
      if (!found) throw new Error(`thread ${tid} not found`);
      const includeTurns = p.includeTurns === true;
      return {
        thread: {
          id: found.id,
          cwd: found.cwd,
          model: found.model,
          modelProvider: found.modelProvider,
          ...(includeTurns && found.path ? { path: found.path } : {}),
          ...(!includeTurns && found.metaReadPath ? { path: found.metaReadPath } : {}),
          ...(includeTurns ? { turns: found.turns ?? [] } : {})
        }
      } as TResponse;
    }

    if (method === "thread/start") return { thread: { id: "worker-template" } } as TResponse;
    if (method === "thread/fork") {
      this.workerForkAttempt += 1;
      if (this.failWorkerForkAtIndices.has(this.workerForkAttempt)) {
        throw new SwarmError("APP_SERVER_RPC_ERROR", `thread/fork rejected #${this.workerForkAttempt}`);
      }
      this.threadSeq += 1;
      const id = `worker-thread-${this.threadSeq}`;
      this.forkConfig.set(id, p.config as Record<string, unknown>);
      return { thread: { id, attachedToThreadId: p.threadId }, runtimeWorkspaceRoots: p.runtimeWorkspaceRoots } as TResponse;
    }
    if (method === "thread/resume") return { runtimeWorkspaceRoots: p.runtimeWorkspaceRoots } as TResponse;

    if (method === "thread/inject_items") {
      if (p.threadId !== "worker-template" && this.failInjectItemsError) {
        throw this.failInjectItemsError;
      }
      return {} as TResponse;
    }

    if (method === "turn/start") {
      const tid = String(p.threadId ?? "");
      if (this.failTurnStartThreads.has(tid)) {
        throw new SwarmError("APP_SERVER_RPC_ERROR", `turn/start rejected for ${tid}`);
      }
      this.turnSeq += 1;
      return { turn: { id: `turn-${this.turnSeq}` } } as TResponse;
    }

    if (method === "skills/list") {
      return {
        data: [
          {
            cwd: repoRootPath,
            skills: [{ name: "webgl-craft", path: "/skills/webgl-craft/SKILL.md" }]
          }
        ]
      } as TResponse;
    }

    if (method === "model/list") {
      return { data: [{ id: "gpt-6.2-sol", isDefault: true }] } as TResponse;
    }

    return {} as TResponse;
  }

  public onNotification(): () => void {
    return () => undefined;
  }
  public onUnexpectedExit(): () => void {
    return () => undefined;
  }
  public onBlockedInteractiveRequest(): () => void {
    return () => undefined;
  }
}

class StubWorkspaceManager implements IWorkspaceManager {
  public async detectGitRepoRoot(cwd: string): Promise<string | null> {
    return cwd;
  }
  public async prepareWorkspace(params: {
    baseCwd: string;
  }): Promise<{ workspacePath: string; gitBranch: string | null }> {
    return { workspacePath: params.baseCwd, gitBranch: null };
  }
  public async inspectAndArchiveBeforeKill(): Promise<{
    dirtyFiles: string[];
    unmergedCount: number;
    archiveRef: string | null;
    workspaceRemoved: boolean;
  }> {
    return { dirtyFiles: [], unmergedCount: 0, archiveRef: null, workspaceRemoved: false };
  }
  public async mergeWorkspace(): Promise<never> {
    throw new Error("not used");
  }
  public async mergeWorkspacesBatch(): Promise<never> {
    throw new Error("not used");
  }
  public async auditOwnedPathsDiff(): Promise<{ outOfBoundsFiles: string[] }> {
    return { outOfBoundsFiles: [] };
  }
  public async cleanupSwarmWorkspaces(): Promise<void> {}
}

describe("v0.4.1 transport, spec replay fork, sibling KV cache, and worker capability inheritance", () => {
  let tmpDir: string;
  let repoDir: string;
  let codexHome: string;
  let store: SwarmStore;
  let appServer: MockAppServer;
  let manager: LifecycleManager;
  let coordCaller: Extract<CallerContext, { role: "coordinator" }>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-v041-tf-"));
    repoDir = path.join(tmpDir, "repo");
    codexHome = path.join(tmpDir, "codex-home");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });
    store = new SwarmStore(path.join(tmpDir, "state-v3.sqlite"));
    appServer = new MockAppServer();
    manager = new LifecycleManager({
      store,
      appServer,
      auth: new AuthTokenService(),
      router: new MentionRouter(store),
      workspaces: new StubWorkspaceManager(),
      getDaemonBaseUrl: () => "http://127.0.0.1:0",
      swarmHome: tmpDir,
      codexHome,
      batchTurnStaggerMs: 0
    });
    coordCaller = {
      role: "coordinator",
      bridgeSessionId: "bridge-1",
      codexThreadId: null,
      cwd: repoDir
    };
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await manager.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("replays Turn-0 CJK spec verbatim from .jsonl rollout when thread/turns/list is empty, stripping boilerplate and duplicates", async () => {
    const cjkSpec = "$swarm\n\n请构建 StrikeGrid 3D：playerTeam 默认 'T'，未下包 c4.countdownSec === 40。";
    const rolloutPath = path.join(
      codexHome,
      "sessions",
      "2026",
      "12",
      "07",
      "rollout-2026-12-07T19-34-20-coord-exec-rollout.jsonl"
    );
    fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
    const lines = [
      JSON.stringify({ type: "session_meta", payload: { id: "coord-exec-rollout", source: "exec" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nLocal rules\n</INSTRUCTIONS>" },
            { type: "input_text", text: "<environment_context>\n  <cwd>D:\\tmp</cwd>\n</environment_context>" }
          ]
        }
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: cjkSpec }]
        }
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "<skill>\n<name>swarm</name>\nLong manual\n</skill>" }]
        }
      }),
      // Duplicate event_msg emitted by older/interactive Codex versions must be deduplicated
      JSON.stringify({
        type: "event_msg",
        payload: { type: "user_message", message: cjkSpec }
      }),
      // Simulated partial trailing line while rollout is flushing
      '{"type":"response_item","payload":{"partial":'
    ];
    fs.writeFileSync(rolloutPath, lines.join("\n") + "\n", "utf8");

    expect(extractUserMessagesFromRolloutFile(rolloutPath)).toEqual([cjkSpec]);

    // Thread exists with empty turns and NO RPC path -> falls back to <codexHome>/sessions suffix scan
    appServer.threads.push({
      id: "coord-exec-rollout",
      cwd: fs.realpathSync.native(repoDir),
      source: "exec",
      turns: []
    });

    const added = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "world",
      fork: "coordinator",
      brief: "Build Dust-like arena."
    });
    expect(added).toMatchObject({ status: "added" });

    const injectCall = appServer.calls.find((c) => c.method === "thread/inject_items" && (c.params as { threadId: string }).threadId !== "worker-template");
    expect(injectCall).toBeDefined();
    expect((injectCall!.params as { items: unknown[] }).items).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: cjkSpec }]
      }
    ]);
  });

  it("also resolves rollout path via thread/read(includeTurns:false) and thread/list", async () => {
    const specA = "通过 meta thread/read 找到的中文规格";
    const pathA = path.join(tmpDir, "meta-read.jsonl");
    fs.writeFileSync(
      pathA,
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: specA } }) + "\n",
      "utf8"
    );

    appServer.threads.push({
      id: "coord-meta-path",
      cwd: fs.realpathSync.native(repoDir),
      source: "exec",
      metaReadPath: pathA,
      turns: []
    });

    await manager.handleSwarmTool(
      { ...coordCaller, codexThreadId: "coord-meta-path" },
      { action: "add", name: "alpha", fork: "coordinator", brief: "Alpha slice." }
    );
    const inject = appServer.calls.find((c) => c.method === "thread/inject_items" && (c.params as { threadId: string }).threadId !== "worker-template");
    expect((inject?.params as { items: Array<{ content: Array<{ text: string }> }> }).items[0]!.content[0]!.text).toBe(specA);

    const specB = "通过 thread/list 找到的中文规格";
    const pathB = path.join(tmpDir, "list-path.jsonl");
    fs.writeFileSync(
      pathB,
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: specB }] }
      }) + "\n",
      "utf8"
    );
    appServer.threads.push({
      id: "coord-list-path",
      cwd: fs.realpathSync.native(repoDir),
      source: "exec",
      listPath: pathB,
      turns: []
    });
    const prevInjectCount = appServer.calls.filter((c) => c.method === "thread/inject_items" && (c.params as { threadId: string }).threadId !== "worker-template").length;
    await manager.handlePostMessage({ ...coordCaller, codexThreadId: "coord-meta-path" }, { text: "[done] done" });
    await manager.handleSwarmTool(
      { role: "coordinator", bridgeSessionId: "bridge-list", codexThreadId: "coord-list-path", cwd: repoDir },
      { action: "add", name: "beta", fork: "coordinator", brief: "Beta slice." }
    );
    const injectCalls = appServer.calls.filter((c) => c.method === "thread/inject_items" && (c.params as { threadId: string }).threadId !== "worker-template");
    expect(injectCalls).toHaveLength(prevInjectCount + 1);
    expect(
      (injectCalls[injectCalls.length - 1]!.params as { items: Array<{ content: Array<{ text: string }> }> }).items[0]!
        .content[0]!.text
    ).toBe(specB);
  });

  it("preserves BOTH completed turns AND current inProgress turn user prompt on Turn-N fork: 'coordinator'", async () => {
    appServer.threads.push({
      id: "coord-turn-n",
      cwd: fs.realpathSync.native(repoDir),
      source: "cli",
      turns: [
        {
          id: "t1",
          status: "completed",
          items: [
            { type: "userMessage", content: [{ type: "text", text: "Turn-1 原始中文需求" }] },
            { type: "agentMessage", text: "Turn-1 assistant reply" }
          ]
        },
        {
          id: "t2",
          status: "inProgress",
          items: [
            { type: "userMessage", content: [{ type: "text", text: "Turn-2 当前活跃轮次追加要求" }] },
            { type: "agentMessage", text: "In-progress coordinator scratchpad should be excluded" }
          ]
        }
      ]
    });

    await manager.handleSwarmTool(
      { ...coordCaller, codexThreadId: "coord-turn-n" },
      { action: "add", name: "weapons", fork: "coordinator", brief: "Implement AWP quickswitch." }
    );

    const inject = appServer.calls.find((c) => c.method === "thread/inject_items" && (c.params as { threadId: string }).threadId !== "worker-template");
    expect((inject?.params as { items: unknown[] }).items).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "Turn-1 原始中文需求" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Turn-1 assistant reply" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "Turn-2 当前活跃轮次追加要求" }] }
    ]);
  });

  it("preserves Turn-0 first user spec + recent tail (<= 24 total items) and deduplicates when already in last 24", () => {
    const turns = Array.from({ length: 16 }, (_, idx) => ({
      status: "completed",
      items: [
        { type: "userMessage", content: [{ type: "text", text: `user-${idx}` }] },
        { type: "agentMessage", text: `assistant-${idx}` }
      ]
    }));
    // 32 items total -> must keep user-0 + last 23 items (index 9..31)
    const capped = extractInjectableHistoryItems(
      { thread: { turns } },
      { includeInProgressUserMessages: true }
    );
    expect(capped).toHaveLength(24);
    const texts = capped.map((i) => (i.content as Array<{ text: string }>)[0]!.text);
    expect(texts[0]).toBe("user-0");
    expect(texts[1]).toBe("assistant-4");
    expect(texts[texts.length - 1]).toBe("assistant-15");

    // When first user message is already inside the last 24 items, no duplicate is prepended
    const assistantFirstTurns = [
      {
        status: "completed",
        items: [
          ...Array.from({ length: 10 }, (_, idx) => ({ type: "agentMessage", text: `early-a-${idx}` })),
          { type: "userMessage", content: [{ type: "text", text: "first-user-inside-tail" }] },
          ...Array.from({ length: 20 }, (_, idx) => ({ type: "agentMessage", text: `late-a-${idx}` }))
        ]
      }
    ];
    const dedupByIndex = extractInjectableHistoryItems({ thread: { turns: assistantFirstTurns } });
    expect(dedupByIndex).toHaveLength(24);
    const matches = dedupByIndex.filter(
      (i) => (i.content as Array<{ text: string }>)[0]!.text === "first-user-inside-tail"
    );
    expect(matches).toHaveLength(1);
  });

  it("propagates thread/inject_items errors with FORK_INJECT_FAILED details, cleans up orphan thread, and logs to errors.log", async () => {
    appServer.threads.push({
      id: "coord-inject-fail",
      cwd: fs.realpathSync.native(repoDir),
      source: "exec",
      turns: [
        {
          id: "t0",
          status: "inProgress",
          items: [{ type: "userMessage", content: [{ type: "text", text: "Spec text" }] }]
        }
      ]
    });
    appServer.failInjectItemsError = new Error("RPC -32000 inject rejected");
    const errorLogPath = path.join(tmpDir, "logs", "errors.log");

    const res = await executeToolCall(
      manager,
      { ...coordCaller, codexThreadId: "coord-inject-fail" },
      "swarm",
      { action: "add", name: "world", fork: "coordinator", brief: "Build world." },
      undefined,
      undefined,
      { errorLogPath }
    );

    expect(res.isError).toBe(true);
    const payload = JSON.parse(res.content[0]!.text);
    expect(payload.error_code).toBe("APP_SERVER_RPC_ERROR");
    expect(payload.message).toContain("FORK_INJECT_FAILED");
    expect(payload.message).toContain("inject rejected");
    expect(payload.details).toMatchObject({
      reason: "FORK_INJECT_FAILED",
      stage: "thread/inject_items",
      coordinatorThreadId: "coord-inject-fail",
      targetThreadId: "worker-thread-1",
      itemCount: 1
    });

    expect(appServer.calls.some((c) => c.method === "thread/delete")).toBe(true);
    const logLines = fs.readFileSync(errorLogPath, "utf8").trim().split(/\r?\n/);
    expect(logLines).toHaveLength(1);
    expect(JSON.parse(logLines[0]!).details.reason).toBe("FORK_INJECT_FAILED");
  });

  it("emits byte-identical developerInstructions across distinct workers and places identity/scope in user[1] header", async () => {
    const devA = buildWorkerDeveloperInstructions({
      logicalName: "world",
      instanceId: "world#1",
      parentName: "coordinator",
      workspaceMode: "inherit",
      workspacePath: "/repo/a",
      sandboxMode: "workspace-write",
      ownedPaths: ["src/world/**"],
      channels: ["main", "chan-art-3d"],
      skills: ["webgl-craft"]
    });
    const devB = buildWorkerDeveloperInstructions({
      logicalName: "verifier",
      instanceId: "verifier#2",
      parentName: "world",
      workspaceMode: "share",
      workspacePath: "/repo/b",
      sandboxMode: "read-only",
      ownedPaths: [],
      channels: ["main"]
    });
    expect(devA).toBe(devB);
    for (const forbidden of ["world", "verifier", "src/world", "/repo/a", "chan-art-3d", "webgl-craft"]) {
      expect(devA).not.toContain(forbidden);
    }
    expect(devA).toContain("<= 2 resized single-pass JPEG images");
    expect(devA).toContain("640x360");
    expect(devA).toContain(
      "Never change, relax, or rewrite failing assertions to force a pass—file a concrete review defect to the owning @author instead."
    );

    await manager.handleSwarmTool(coordCaller, {
      action: "channel",
      op: "create",
      channel: "env",
      topic: "World geometry"
    });
    await manager.handleSwarmTool(coordCaller, {
      action: "add",
      members: [
        {
          name: "world",
          owned_paths: ["src/world/**"],
          channels: ["main", "env"],
          skills: ["webgl-craft"],
          brief: "Create geometry."
        },
        {
          name: "verifier",
          sandbox: "read-only",
          brief: "Run visual checks."
        }
      ]
    });

    const startCalls = appServer.calls.filter((c) => c.method === "thread/fork");
    expect(startCalls).toHaveLength(2);
    const startDev0 = (startCalls[0]!.params as { developerInstructions: string }).developerInstructions;
    const startDev1 = (startCalls[1]!.params as { developerInstructions: string }).developerInstructions;
    expect(startDev0).toBe(startDev1);
    expect(startDev0).toBe(devA);

    const turnCalls = appServer.calls.filter((c) => c.method === "turn/start");
    expect(turnCalls).toHaveLength(2);
    const turnTexts = turnCalls.map(
      (call) =>
        (call.params as { input: Array<{ type: string; text?: string }> }).input.find(
          (i) => i.type === "text"
        )?.text ?? ""
    );
    const worldText = turnTexts.find((t) => t.includes("for @world]"));
    const verifierText = turnTexts.find((t) => t.includes("for @verifier]"));
    expect(worldText).toBeDefined();
    expect(verifierText).toBeDefined();
    expect(worldText).toContain('Identity: "world" (world#1) | Parent: @coordinator');
    expect(worldText).toContain("Workspace: inherit (");
    expect(worldText).toContain("Sandbox: workspace-write");
    expect(worldText).toContain("Owned write paths: src/world/**");
    expect(worldText).toContain("Subscribed channels: env, main");
    expect(worldText).toContain("Attached skills: webgl-craft");
    expect(worldText?.endsWith("\n\nCreate geometry.")).toBe(true);
    expect(verifierText).toContain('Identity: "verifier" (verifier#1) | Parent: @coordinator');
    expect(verifierText).toContain("Sandbox: read-only");
    expect(verifierText?.endsWith("\n\nRun visual checks.")).toBe(true);

    const headerSample = buildWorkerAssignmentHeader({
      briefSeq: 9,
      logicalName: "hud",
      instanceId: "hud#1",
      parentName: "coordinator",
      workspaceMode: "inherit",
      workspacePath: repoDir,
      sandboxMode: "workspace-write",
      ownedPaths: ["src/hud.ts"],
      channels: ["main"]
    });
    expect(headerSample.startsWith("[swarm initial assignment #9 for @hud]")).toBe(true);
  });

  it("inherits configured MCP and plugin capabilities by default, supports per-member restriction, and retries failed config/read", async () => {
    expect(DEFAULT_WORKER_MCP_ALLOWLIST).toEqual([]);

    const parsed = parseSwarmToolInput({
      action: "add",
      members: [
        { name: "plain", brief: "Inherit Codex capabilities.", owned_paths: ["src/plain/**"] },
        { name: "repl", brief: "Restrict capabilities to node_repl.", owned_paths: ["src/repl/**"], mcp_allowlist: ["node_repl", "swarm", "swarm_direct"] }
      ]
    });
    expect(parsed.members?.[1]?.mcp_allowlist).toEqual(["node_repl", "swarm", "swarm_direct"]);

    // 1. A failed config/read still emits only the safety override for swarm and does not stick.
    appServer.failConfigReadRemaining = 1;
    await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "first",
      brief: "First worker during transient config/read error."
    });
    const firstCfg = (
      appServer.calls.find((c) => c.method === "thread/fork")!.params as {
        config: Record<string, unknown>;
      }
    ).config;
    expect(firstCfg["mcp_servers.swarm.enabled"]).toBe(false);
    expect(firstCfg).not.toHaveProperty("mcp_servers.swarm_direct.enabled");
    expect(firstCfg).not.toHaveProperty("features.multi_agent");
    expect(firstCfg).not.toHaveProperty("features.multi_agent_v2");
    expect(firstCfg).not.toHaveProperty("features.omit_skill_descriptions");

    // 2. Subsequent call retries config/read. The plain worker inherits configured capabilities.
    const res = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      members: [
        { name: "plain", brief: "Inherit configured Codex tools.", owned_paths: ["src/plain/**"] },
        { name: "repl", brief: "Allow only node_repl.", owned_paths: ["src/repl/**"], mcp_allowlist: ["node_repl", "swarm", "swarm_direct"] }
      ]
    });
    if (!("added" in res)) throw new Error("expected added");
    expect(appServer.calls.filter((c) => c.method === "config/read")).toHaveLength(2);

    // Workspace preflight and thread/fork run concurrently. The returned ID,
    // not the order of RPC arrival, associates each configuration with a worker.
    const configFor = (name: string) => {
      const worker = res.added.find((m) => m.name === name)!;
      return appServer.forkConfig.get(worker.thread_id!)!;
    };
    const plainCfg = configFor("plain");
    const replCfg = configFor("repl");

    expect(plainCfg).not.toHaveProperty("mcp_servers.node_repl.enabled");
    expect(plainCfg).not.toHaveProperty("mcp_servers.extra_tool.enabled");
    expect(plainCfg).not.toHaveProperty("plugins.browser@openai-bundled.enabled");
    expect(plainCfg["plugins.swarm@swarm-local.enabled"]).toBe(false);
    expect(plainCfg["mcp_servers.swarm.enabled"]).toBe(false);
    expect(plainCfg["mcp_servers.swarm_direct.enabled"]).toBe(false);
    const settingsCalls = appServer.calls.filter((call) => call.method === "thread/settings/update");
    expect(settingsCalls[0]?.params).toMatchObject({
      sandboxPolicy: { networkAccess: true }
    });
    expect(settingsCalls[1]?.params).toMatchObject({
      sandboxPolicy: { networkAccess: true }
    });
    const scoutResult = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "scout",
      brief: "Check that a read-only worker can use network tools."
    });
    if (!("added" in scoutResult)) throw new Error("expected scout worker output");
    const scoutSettings = appServer.calls.filter((call) => call.method === "thread/settings/update").at(-1);
    expect(scoutResult.added[0]?.sandbox).toBe("read-only");
    expect(scoutSettings?.params).toMatchObject({
      threadId: scoutResult.added[0]?.thread_id,
      sandboxPolicy: { type: "readOnly", networkAccess: true }
    });

    // An explicit per-member allowlist opts back into the restricted worker profile.
    expect(replCfg["mcp_servers.extra_tool.enabled"]).toBe(false);
    expect(replCfg["plugins.browser@openai-bundled.enabled"]).toBe(false);
    expect(replCfg["features.multi_agent"]).toBe(false);
    expect(replCfg["features.multi_agent_v2"]).toBe(false);
    expect(replCfg["features.omit_skill_descriptions"]).toBe(true);
    expect(replCfg).not.toHaveProperty("mcp_servers.node_repl.enabled");
    expect(replCfg["mcp_servers.swarm.enabled"]).toBe(false);
    expect(replCfg["mcp_servers.swarm_direct.enabled"]).toBe(false);

    // 3. Resume preserves per-member allowlist without SQLite schema changes
    const swarmId = res.swarm_id;
    const replMember = res.added.find((m) => m.name === "repl")!;
    const persistedReplMember = store.getMemberByInstanceId(swarmId, replMember.instance_id)!;
    expect(persistedReplMember.mcpAllowlist).toEqual(["node_repl", "swarm", "swarm_direct"]);
    store.updateMemberRuntime(swarmId, replMember.instance_id, {
      runState: "stopped",
      activeTurnId: null,
      lastErrorCode: "usageLimitExceeded",
      lastErrorMessage: "Quota exceeded"
    });
    await manager.handleSwarmTool(coordCaller, {
      action: "model",
      name: "repl",
      model: "gpt-6.2-sol-mini"
    });
    const restartedTransport = new WorkerTransport(appServer, store, async () => "coordinator-thread");
    const persistedPlainMember = store.getMemberByInstanceId(swarmId, res.added.find((m) => m.name === "plain")!.instance_id)!;
    await restartedTransport.resume(store.getSwarm(swarmId)!, persistedPlainMember);
    const inheritedResumeCfg = (appServer.calls.filter((c) => c.method === "thread/resume").at(-1)!.params as {
      config: Record<string, unknown>;
    }).config;
    expect(inheritedResumeCfg).not.toHaveProperty("mcp_servers.node_repl.enabled");
    expect(inheritedResumeCfg).not.toHaveProperty("plugins.browser@openai-bundled.enabled");
    expect(inheritedResumeCfg).not.toHaveProperty("features.multi_agent");

    await restartedTransport.resume(store.getSwarm(swarmId)!, persistedReplMember);
    const resumeCall = appServer.calls.filter((c) => c.method === "thread/resume").at(-1);
    expect(resumeCall).toBeDefined();
    const resumeCfg = (resumeCall!.params as { config: Record<string, unknown> }).config;
    expect(resumeCfg).not.toHaveProperty("mcp_servers.node_repl.enabled");
    expect(resumeCfg["mcp_servers.extra_tool.enabled"]).toBe(false);
    expect(resumeCfg["plugins.browser@openai-bundled.enabled"]).toBe(false);
    expect(resumeCfg["features.multi_agent"]).toBe(false);
    expect(resumeCfg["mcp_servers.swarm.enabled"]).toBe(false);
    expect(resumeCfg["mcp_servers.swarm_direct.enabled"]).toBe(false);
  });

  it("excludes prior swarm worker threads via collectKnownSwarmThreadIds when resolving coordinator on reused cwd", async () => {
    const canonRepo = fs.realpathSync.native(repoDir);
    const oldCaller: CallerContext = {
      role: "coordinator",
      bridgeSessionId: "old-bridge",
      codexThreadId: "old-coord",
      cwd: repoDir
    };
    const oldAdded = await manager.handleSwarmTool(oldCaller, {
      action: "add",
      name: "stale",
      brief: "Prior swarm worker."
    });
    if (!("added" in oldAdded)) throw new Error("expected added");
    const priorWorkerThreadId = oldAdded.added[0]!.thread_id;
    await manager.handlePostMessage(oldCaller, { text: "[done] Close prior swarm." });

    // thread/list returns prior swarm's worker thread FIRST (most recently updated), then real coordinator
    appServer.threads.push(
      {
        id: priorWorkerThreadId,
        cwd: canonRepo,
        source: "vscode",
        turns: [
          {
            id: "w-t1",
            status: "completed",
            items: [{ type: "userMessage", content: [{ type: "text", text: "WRONG prior worker prompt" }] }]
          }
        ]
      },
      {
        id: "real-new-coord",
        cwd: canonRepo,
        source: "exec",
        turns: [
          {
            id: "c-t1",
            status: "inProgress",
            items: [{ type: "userMessage", content: [{ type: "text", text: "REAL new coordinator spec" }] }]
          }
        ]
      }
    );

    const added = await manager.handleSwarmTool(
      { role: "coordinator", bridgeSessionId: "new-bridge", codexThreadId: null, cwd: repoDir },
      { action: "add", name: "builder", fork: "coordinator", brief: "Build feature." }
    );
    expect(added).toMatchObject({ status: "added" });

    const inject = appServer.calls.find((c) => c.method === "thread/inject_items" && (c.params as { threadId: string }).threadId !== "worker-template");
    expect((inject?.params as { items: Array<{ content: Array<{ text: string }> }> }).items[0]!.content[0]!.text).toBe(
      "REAL new coordinator spec"
    );
  });

  it("includes already-started added workers in error.details on partial batch add failure (single and multi failure)", async () => {
    // Case A: 2 succeed, 1 fails at turn/start
    appServer.failTurnStartThreads.add("worker-thread-2");
    let singleErr: unknown;
    try {
      await manager.handleSwarmTool(coordCaller, {
        action: "add",
        members: [
          { name: "alpha", brief: "Alpha" },
          { name: "beta", brief: "Beta" },
          { name: "gamma", brief: "Gamma" }
        ]
      });
    } catch (err) {
      singleErr = err;
    }
    expect(singleErr).toBeInstanceOf(SwarmError);
    const singleDetails = (singleErr as SwarmError).details as {
      added: Array<{ name: string; instance_id: string }>;
      failures: Array<{ name: string }>;
    };
    expect(singleDetails.added.map((m) => m.name)).toEqual(["alpha", "gamma"]);
    expect(singleDetails.added.map((m) => m.instance_id)).toEqual(["alpha#1", "gamma#1"]);
    expect(singleDetails.failures.map((f) => f.name)).toEqual(["beta"]);

    // Case B: 1 succeeds, 2 fail at thread/fork
    appServer.failTurnStartThreads.clear();
    appServer.failWorkerForkAtIndices.add(5);
    appServer.failWorkerForkAtIndices.add(6);
    let multiErr: unknown;
    try {
      await manager.handleSwarmTool(coordCaller, {
        action: "add",
        members: [
          { name: "delta", brief: "Delta" },
          { name: "epsilon", brief: "Epsilon" },
          { name: "zeta", brief: "Zeta" }
        ]
      });
    } catch (err) {
      multiErr = err;
    }
    expect(multiErr).toBeInstanceOf(SwarmError);
    const multiDetails = (multiErr as SwarmError).details as {
      added: Array<{ name: string; instance_id: string }>;
      failures: Array<{ name: string }>;
    };
    expect(multiDetails.added.map((m) => m.name)).toEqual(["delta"]);
    expect(multiDetails.added.map((m) => m.instance_id)).toEqual(["delta#1"]);
    expect(multiDetails.failures.map((f) => f.name)).toEqual(["epsilon", "zeta"]);
  });

  it("writes CODEX_SWARM_WORKER_MCP_ALLOWLIST, CODEX_HOME, and CODEX_CLI_PATH into installer env_vars", () => {
    const installCodexHome = path.join(tmpDir, "install-codex");
    const installSwarmHome = path.join(tmpDir, "install-swarm");
    fs.mkdirSync(installCodexHome, { recursive: true });
    const installer = new CodexInstaller({
      codexHome: installCodexHome,
      swarmHome: installSwarmHome,
      repoRoot: repoRootPath,
      nodeExecPath: process.execPath
    });
    const res = installer.install();
    const toml = fs.readFileSync(res.configPath, "utf8");
    expect(toml).toContain('"CODEX_SWARM_WORKER_MCP_ALLOWLIST"');
    expect(toml).toContain('"CODEX_HOME"');
    expect(toml).toContain('"CODEX_CLI_PATH"');
  });

  it("omits mcp_servers.swarm_direct.enabled when swarm_direct is not in config.mcp_servers", async () => {
    appServer.mcpServers = { swarm: {}, node_repl: {} };
    await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "solo",
      brief: "No swarm_direct configured."
    });
    const startCall = appServer.calls.find((c) => c.method === "thread/fork");
    const cfg = (startCall!.params as { config: Record<string, unknown> }).config;
    expect(cfg["mcp_servers.swarm.enabled"]).toBe(false);
    expect(cfg).not.toHaveProperty("mcp_servers.node_repl.enabled");
    expect(cfg).not.toHaveProperty("mcp_servers.swarm_direct.enabled");
  });

  it("falls back to .jsonl rollout even when thread/turns/list rejects", async () => {
    const spec = "当 thread/turns/list 抛错时仍应回退到 rollout 中文原文";
    const rolloutPath = path.join(tmpDir, "turns-list-err.jsonl");
    fs.writeFileSync(
      rolloutPath,
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: spec }] }
      }) + "\n",
      "utf8"
    );
    appServer.failTurnsList = true;
    appServer.threads.push({
      id: "coord-turns-err",
      cwd: fs.realpathSync.native(repoDir),
      source: "exec",
      metaReadPath: rolloutPath,
      turns: []
    });

    const added = await manager.handleSwarmTool(
      { ...coordCaller, codexThreadId: "coord-turns-err" },
      { action: "add", name: "fallback", fork: "coordinator", brief: "Fallback check." }
    );
    expect(added).toMatchObject({ status: "added" });
    const inject = appServer.calls.find((c) => c.method === "thread/inject_items" && (c.params as { threadId: string }).threadId !== "worker-template");
    expect((inject?.params as { items: Array<{ content: Array<{ text: string }> }> }).items[0]!.content[0]!.text).toBe(spec);
  });
});
