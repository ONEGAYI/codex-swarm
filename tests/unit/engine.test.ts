import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthTokenService } from "../../src/engine/auth-tokens.js";
import { DeterministicMonitor } from "../../src/engine/deterministic-monitor.js";
import { LifecycleManager } from "../../src/engine/lifecycle-manager.js";
import { MentionRouter } from "../../src/engine/mention-router.js";
import { settingsResolver } from "../../src/engine/model-settings.js";
import { buildWorkerDeveloperInstructions } from "../../src/engine/worker-transport.js";
import type { ServerNotification } from "../../src/protocol/types.js";
import type {
  CallerContext,
  IAppServerClient,
  IWorkspaceManager,
  MergeStrategy,
  WorkspaceMode
} from "../../src/shared/contracts.js";
import { SwarmStore } from "../../src/store/swarm-store.js";

describe("engine/AuthTokenService", () => {
  it("generates and timing-safe verifies session-local UI tokens", () => {
    const defaultAuth = new AuthTokenService();
    expect(defaultAuth.getUiToken()).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(defaultAuth.verifyUiToken(defaultAuth.getUiToken())).toBe(true);
    expect(defaultAuth.verifyUiToken("wrong")).toBe(false);

    const auth = new AuthTokenService({ uiToken: "ui-tok-456" });
    expect(auth.getUiToken()).toBe("ui-tok-456");
    expect(auth.verifyUiToken("ui-tok-456")).toBe(true);
    expect(auth.verifyUiToken("ui-tok-457")).toBe(false);
    expect(auth.verifyUiToken(undefined)).toBe(false);
  });
});

describe("engine/MentionRouter", () => {
  let tmpDir: string;
  let store: SwarmStore;
  let router: MentionRouter;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-router-"));
    store = new SwarmStore(path.join(tmpDir, "state.sqlite"));
    router = new MentionRouter(store);

    store.createSwarm({
      swarmId: "s1",
      cwd: "D:\\repo",
      repoRoot: "D:\\repo",
      coordinatorModel: "gpt-6.2-sol"
    });
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("resolves @alias (latest generation), @prefix groups, @#channel, and @all while ignoring emails/URLs/npm scopes", () => {
    const v1 = store.addMember({
      swarmId: "s1",
      logicalName: "verifier",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "read-only",
      workspaceMode: "inherit",
      workspacePath: "D:\\repo"
    });
    store.markMemberKilled({ swarmId: "s1", instanceId: v1.instanceId });
    const v2 = store.addMember({
      swarmId: "s1",
      logicalName: "verifier",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "read-only",
      workspaceMode: "inherit",
      workspacePath: "D:\\repo"
    });

    const w1 = store.addMember({
      swarmId: "s1",
      logicalName: "worker-1",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: "D:\\repo"
    });
    const w2 = store.addMember({
      swarmId: "s1",
      logicalName: "worker-2",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: "D:\\repo"
    });
    const apiTest = store.addMember({
      swarmId: "s1",
      logicalName: "api-test",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: "D:\\repo"
    });
    const api = store.addMember({
      swarmId: "s1",
      logicalName: "api",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: "D:\\repo"
    });

    // False positives should be ignored, Chinese adjacent @verifier and @worker group should match
    const text =
      "Check npm:@openai/codex, @types/node, mail@api.com, https://x.test/@api, and @api-test; 请@verifier核对 @worker.";
    const resolved = router.resolveRecipients({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      channel: "main",
      text
    });

    const ids = resolved.map((r) => r.member.instanceId).sort();
    expect(ids).toEqual(
      [apiTest.instanceId, v2.instanceId, w1.instanceId, w2.instanceId].sort()
    );
    expect(ids).not.toContain(api.instanceId);
  });

  it("rejects @#main with INVALID_CHANNEL_MENTION and resolves @#channel cross-channel wakes", () => {
    const p1 = store.addMember({
      swarmId: "s1",
      logicalName: "parser",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: "D:\\repo"
    });
    store.createChannel({
      swarmId: "s1",
      channelName: "ast",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator"
    });
    store.subscribeChannel({
      swarmId: "s1",
      channelName: "ast",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator",
      targetInstanceId: p1.instanceId
    });

    expect(() =>
      router.resolveRecipients({
        swarmId: "s1",
        senderInstanceId: p1.instanceId,
        channel: "main",
        text: "Hello @#main"
      })
    ).toThrow(/INVALID_CHANNEL_MENTION/);

    const chanResolved = router.resolveRecipients({
      swarmId: "s1",
      senderInstanceId: "user",
      channel: "main",
      text: "@#ast is the grammar frozen?"
    });
    expect(chanResolved.map((r) => r.member.instanceId).sort()).toEqual([
      "coordinator#1",
      p1.instanceId
    ]);
  });

  it("computes historical channel visibility accurately across subscribe and unsubscribe events", () => {
    const p1 = store.addMember({
      swarmId: "s1",
      logicalName: "parser",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: "D:\\repo"
    });
    store.createChannel({
      swarmId: "s1",
      channelName: "lexer",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator"
    });

    // Posted BEFORE parser subscribed to #lexer
    const earlyMsg = store.appendMessage({
      swarmId: "s1",
      channelName: "lexer",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "message",
      text: "Early lexer note"
    });

    store.subscribeChannel({
      swarmId: "s1",
      channelName: "lexer",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator",
      targetInstanceId: p1.instanceId
    });

    // Posted WHILE parser is subscribed to #lexer
    const midMsg = store.appendMessage({
      swarmId: "s1",
      channelName: "lexer",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "message",
      text: "Mid lexer note"
    });

    store.unsubscribeChannel({
      swarmId: "s1",
      channelName: "lexer",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator",
      targetInstanceId: p1.instanceId
    });

    // Posted AFTER parser unsubscribed from #lexer
    const lateMsg = store.appendMessage({
      swarmId: "s1",
      channelName: "lexer",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "message",
      text: "Late lexer note"
    });

    expect(
      router.canMemberSeeMessage({
        swarmId: "s1",
        instanceId: p1.instanceId,
        role: "worker",
        message: earlyMsg
      })
    ).toBe(false);

    expect(
      router.canMemberSeeMessage({
        swarmId: "s1",
        instanceId: p1.instanceId,
        role: "worker",
        message: midMsg
      })
    ).toBe(true);

    expect(
      router.canMemberSeeMessage({
        swarmId: "s1",
        instanceId: p1.instanceId,
        role: "worker",
        message: lateMsg
      })
    ).toBe(false);
  });
});

class MockAppServerClient implements IAppServerClient {
  public calls: Array<{ method: string; params: unknown }> = [];
  public steerShouldFailOnce = false;
  public mockThreads = new Map<
    string,
    {
      id: string;
      model: string | null;
      modelProvider: string | null;
      cwd?: string;
      turns?: Array<Record<string, unknown>>;
    }
  >();
  public mockSkills: Array<{
    name: string;
    path: string;
    description?: string;
    scope?: string;
    enabled?: boolean;
  }> = [
    {
      name: "playwright",
      path: "C:/skills/playwright/SKILL.md",
      description: "Browser automation",
      scope: "user",
      enabled: true
    }
  ];
  private fileChangeApprovalHandler:
    | ((info: { threadId: string; paths: string[] }) => Promise<"accept" | "decline">)
    | null = null;
  public mockModelsList = [
    {
      id: "gpt-6.2-sol",
      displayName: "GPT-6.2 Sol",
      defaultReasoningEffort: "xhigh",
      supportedReasoningEfforts: [
        { reasoningEffort: "medium" },
        { reasoningEffort: "high" },
        { reasoningEffort: "xhigh" }
      ],
      hidden: false,
      isDefault: true
    }
  ];
  private threadSeq = 0;
  private turnSeq = 0;
  private notificationHandlers = new Set<(n: ServerNotification) => void>();
  private exitHandlers = new Set<
    (code: number | null, signal: NodeJS.Signals | null) => void
  >();
  private blockedHandlers = new Set<
    (info: { threadId: string; method: string }) => void
  >();

  public async start(): Promise<void> {}
  public async close(): Promise<void> {}
  public isConnected(): boolean {
    return true;
  }

  public async request<TResponse = unknown>(
    method: string,
    params?: unknown
  ): Promise<TResponse> {
    this.calls.push({ method, params });
    if (method === "config/read") return { config: { windows: { sandbox: "mxc" }, mcp_servers: { swarm: {}, unused: {}, keep: {} }, plugins: { "counter@local": {} }, worker_mcp_allowlist: ["keep"] } } as TResponse;
    if (
      method === "thread/start" ||
      method === "thread/fork" ||
      method === "thread/resume"
    ) {
      this.threadSeq += 1;
      const threadId =
        method === "thread/resume"
          ? String((params as { threadId: string }).threadId)
          : `thread-${this.threadSeq}`;
      return {
        thread: { id: threadId, attachedToThreadId: method === "thread/fork" ? (params as { threadId: string }).threadId : null },
        runtimeWorkspaceRoots: (params as { runtimeWorkspaceRoots?: string[] }).runtimeWorkspaceRoots,
        model: (params as { model?: string })?.model ?? "gpt-6.2-sol"
      } as TResponse;
    }
    if (method === "thread/inject_items") {
      return {} as TResponse;
    }
    if (method === "turn/start") {
      this.turnSeq += 1;
      return {
        turn: {
          id: `turn-${this.turnSeq}`,
          status: "inProgress",
          items: []
        }
      } as TResponse;
    }
    if (method === "turn/steer") {
      if (this.steerShouldFailOnce) {
        this.steerShouldFailOnce = false;
        throw new Error("expectedTurnId mismatch: turn already completed");
      }
      return {
        turnId: (params as { expectedTurnId: string }).expectedTurnId
      } as TResponse;
    }
    if (
      method === "turn/interrupt" ||
      method === "thread/unsubscribe" ||
      method === "thread/delete" ||
      method === "thread/settings/update" ||
      method === "thread/compact/start"
    ) {
      return {} as TResponse;
    }
    if (method === "thread/read") {
      const tid = (params as { threadId?: string })?.threadId ?? "";
      const found = this.mockThreads.get(tid);
      if (found) {
        return { thread: found, readState: null } as TResponse;
      }
      throw new Error(`thread ${tid} not found`);
    }
    if (method === "thread/turns/list") {
      const tid = (params as { threadId?: string })?.threadId ?? "";
      const found = this.mockThreads.get(tid);
      const turns = (found?.turns ?? []).map((t, idx) => ({
        id: String((t as { id?: string }).id ?? `turn-${idx + 1}`),
        status: String((t as { status?: string }).status ?? "completed")
      }));
      return { data: turns } as TResponse;
    }
    if (method === "thread/list") {
      const targetCwd = (params as { cwd?: string })?.cwd;
      const list = Array.from(this.mockThreads.values()).filter(
        (t) => !targetCwd || !t.cwd || t.cwd === targetCwd
      );
      return { data: list } as TResponse;
    }
    if (method === "model/list") {
      return {
        data: this.mockModelsList
      } as TResponse;
    }
    if (method === "skills/list") {
      return {
        data: [
          {
            cwd: ((params as { cwds?: string[] })?.cwds ?? [])[0] ?? "D:\\repo",
            skills: this.mockSkills
          }
        ]
      } as TResponse;
    }
    if (method === "account/rateLimits/read") {
      return {
        rateLimits: {
          primary: { usedPercent: 25, resetsAt: 1_800_000_000 },
          secondary: null,
          spendControlReached: false
        }
      } as TResponse;
    }
    return {} as TResponse;
  }

  public onNotification(handler: (notification: ServerNotification) => void): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  public onUnexpectedExit(
    handler: (code: number | null, signal: NodeJS.Signals | null) => void
  ): () => void {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  public onBlockedInteractiveRequest(
    handler: (info: { threadId: string; method: string }) => void
  ): () => void {
    this.blockedHandlers.add(handler);
    return () => this.blockedHandlers.delete(handler);
  }

  public onFileChangeApproval(
    handler: (info: { threadId: string; paths: string[] }) => Promise<"accept" | "decline">
  ): void {
    this.fileChangeApprovalHandler = handler;
  }

  public async emitFileChangeApproval(info: {
    threadId: string;
    paths: string[];
  }): Promise<"accept" | "decline"> {
    if (!this.fileChangeApprovalHandler) {
      return "decline";
    }
    return this.fileChangeApprovalHandler(info);
  }

  public emitNotification(n: ServerNotification): void {
    for (const h of this.notificationHandlers) {
      h(n);
    }
  }
}

class MockWorkspaceManager implements IWorkspaceManager {
  public deletedSwarms: string[] = [];
  public mockDirtyFiles: string[] = [];
  public mockAuditOutOfBounds: string[] = [];

  public async preflightHandoff(): Promise<void> {}

  public async detectGitRepoRoot(cwd: string): Promise<string | null> {
    return cwd;
  }

  public async prepareWorkspace(params: {
    swarmId: string;
    baseCwd: string;
    repoRoot: string | null;
    logicalName: string;
    generation: number;
    mode: WorkspaceMode;
    ownedPaths: string[];
  }): Promise<{ workspacePath: string; gitBranch: string | null }> {
    if (params.mode === "inherit") {
      return { workspacePath: params.baseCwd, gitBranch: null };
    }
    return {
      workspacePath: path.join(
        params.baseCwd,
        ".wt",
        `${params.logicalName}-${params.generation}`
      ),
      gitBranch: `swarm/${params.swarmId}/${params.logicalName}-${params.generation}`
    };
  }

  public async listDirtyFiles(): Promise<string[]> {
    return [...this.mockDirtyFiles];
  }

  public async auditOwnedPathsDiff(): Promise<{ outOfBoundsFiles: string[] }> {
    return { outOfBoundsFiles: [...this.mockAuditOutOfBounds] };
  }

  public async inspectAndArchiveBeforeKill(params: {
    mode: WorkspaceMode;
    swarmId: string;
    logicalName: string;
    generation: number;
  }): Promise<{
    dirtyFiles: string[];
    unmergedCount: number;
    archiveRef: string | null;
    workspaceRemoved: boolean;
  }> {
    return {
      dirtyFiles: [],
      unmergedCount: 0,
      archiveRef:
        params.mode === "inherit"
          ? null
          : `refs/swarm-archive/${params.swarmId}/${params.logicalName}-${params.generation}`,
      workspaceRemoved: params.mode !== "inherit"
    };
  }

  public async mergeWorkspace(params: {
    strategy: MergeStrategy;
    acceptanceCmd?: string;
  }): Promise<{
    mergedCommitSha: string;
    changedFiles: string[];
    acceptanceExitCode: number | null;
  }> {
    return {
      mergedCommitSha: "deadbeef1234",
      changedFiles: ["src/parser.ts"],
      acceptanceExitCode: params.acceptanceCmd ? 0 : null
    };
  }

  public async mergeWorkspacesBatch(params: {
    targets: Array<{
      sourceWorkspacePath: string;
      sourceBranch: string;
      instanceId: string;
      logicalName: string;
    }>;
    strategy: MergeStrategy;
    acceptanceCmd?: string;
  }): Promise<{
    mergedCommitSha: string;
    changedFiles: string[];
    acceptanceExitCode: number | null;
    merged: Array<{
      name: string;
      instanceId: string;
      sourceBranch: string;
      mergedCommitSha: string;
    }>;
  }> {
    return {
      mergedCommitSha: "deadbeef1234",
      changedFiles: params.targets.map((t) => `src/${t.logicalName}.ts`),
      acceptanceExitCode: params.acceptanceCmd ? 0 : null,
      merged: params.targets.map((t, idx) => ({
        name: t.logicalName,
        instanceId: t.instanceId,
        sourceBranch: t.sourceBranch,
        mergedCommitSha: `deadbeef000${idx + 1}`
      }))
    };
  }

  public async cleanupSwarmWorkspaces(swarmId: string): Promise<void> {
    this.deletedSwarms.push(swarmId);
  }
}

describe("engine/LifecycleManager & DeterministicMonitor", () => {
  let tmpDir: string;
  let store: SwarmStore;
  let appServer: MockAppServerClient;
  let auth: AuthTokenService;
  let router: MentionRouter;
  let workspaces: MockWorkspaceManager;
  let manager: LifecycleManager;
  let monitor: DeterministicMonitor;

  const coordCaller: CallerContext = {
    role: "coordinator",
    bridgeSessionId: "bridge-1",
    codexThreadId: "coord-thread-1",
    cwd: "D:\\repo"
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-lifecycle-"));
    coordCaller.cwd = tmpDir;
    store = new SwarmStore(path.join(tmpDir, "state.sqlite"));
    appServer = new MockAppServerClient();
    auth = new AuthTokenService({ uiToken: "ui-1" });
    router = new MentionRouter(store);
    workspaces = new MockWorkspaceManager();
    manager = new LifecycleManager({
      store,
      appServer,
      auth,
      router,
      workspaces,
      windowsSandbox: { mode: "mxc", probe: async () => {} },
      getDaemonBaseUrl: () => "http://127.0.0.1:4321",
      codexHome: path.join(tmpDir, "isolated-codex-home"),
      defaultModel: "gpt-6.2-sol",
      wakeupDebounceMs: 10,
      wakeupMaxDelayMs: 30,
      idleEvictMs: 1_000,
      idleScanIntervalMs: 60_000,
      coordinatorHeartbeatMs: 50,
      transientRetryDelayMs: 25,
      batchTurnStaggerMs: 0
    });
    monitor = new DeterministicMonitor({
      store,
      orchestrator: manager,
      quietThresholdMs: 0,
      repeatCooldownMs: 180_000
    });
    manager.attachMonitor(monitor);
  });

  afterEach(async () => {
    monitor.stop();
    await manager.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("starts a cold worker with dynamic tools, disables configured servers, and deletes that thread", async () => {
    const add = await manager.handleSwarmTool(coordCaller, { action: "add", name: "verifier", brief: "Audit the parser." });
    if (!("added" in add)) throw new Error("Unexpected result");
    expect(add.added[0].sandbox).toBe("read-only");
    const templateStart = appServer.calls.find(call => call.method === "thread/start");
    const workerFork = appServer.calls.find(call => call.method === "thread/fork");
    expect(workerFork?.params).toMatchObject({
      sandbox: "read-only",
      attachToSource: true,
      config: {
        "features.omit_skill_descriptions": true,
        "mcp_servers.swarm.enabled": false,
        "mcp_servers.unused.enabled": false,
        "plugins.counter@local.enabled": false
      }
    });
    expect(templateStart?.params).toMatchObject({
      dynamicTools: ["swarm", "post_message", "read_board"].map(name => expect.objectContaining({ type: "function", name }))
    });
    expect((workerFork?.params as {config: object}).config).not.toHaveProperty("mcp_servers.keep.enabled");
    const clean = await manager.cleanSwarm(add.swarm_id, true);
    expect(clean.deletedThreads).toBe(1);
    expect(appServer.calls.find(call => call.method === "thread/delete")?.params).toEqual({ threadId: add.added[0].thread_id });
  });

  describe("worker settings", () => {
    const model = "test-astra";
    let rejection = "";
    let wrong = false;
    let unavailable = false;
    beforeEach(() => {
      rejection = "";
      wrong = unavailable = false;
      const original = appServer.request.bind(appServer);
      appServer.request = async <T>(method: string, args?: unknown): Promise<T> => {
        const p = args as Record<string, any>;
        if (rejection === method) throw Error("settings rejected");
        const result = await original<any>(method, args);
        if (method === "model/list") {
          if (!p.cursor) return { data: [{ id:"another" }], nextCursor:"page2" } as T;
          return { data: [{
            id: model, defaultReasoningEffort:"medium",
            supportedReasoningEfforts: ["medium", "high", "xhigh", "max", "ultra", "persistent", "future-depth"].map(reasoningEffort => ({reasoningEffort})),
            serviceTiers: [
              { id:"priority",name:"Fast",description:"1.5x speed, increased usage" },
              { id:"ultrafast",name:"Ultrafast",description:"Lowest latency" }
            ]
          }] } as T;
        }
        if (method === "thread/fork" || method === "thread/resume") {
          result.reasoningEffort = wrong ? "low" : p.config.model_reasoning_effort;
          result.serviceTier = p.serviceTier ?? "default";
        }
        if (method === "turn/settings/update") return {status: unavailable ? "targetUnavailable" : "applied"} as T;
        if (method === "thread/settings/update" && p.effort) {
          setTimeout(() => appServer.emitNotification({method:"thread/settings/updated", params:{
            threadId:p.threadId, threadSettings:{model:p.model,effort:wrong ? "low" : p.effort,serviceTier:p.serviceTier ?? "default"}
          }} as ServerNotification), 10);
        }
        return result;
      };
      appServer.mockThreads.set("coord-thread-1", {
        id:"coord-thread-1", model, modelProvider:"lab", ...{reasoningEffort:"ultra",serviceTier:"priority"}
      });
    });
    const add = async () => {
      const res = await manager.handleSwarmTool(coordCaller, {action:"add", name:"dev", brief:"test"});
      if (!("added" in res)) throw Error("missing worker");
      return { id:res.swarm_id, member:res.added[0] };
    };
    it("discovers paginated model-specific tiers, inherits the parent and overrides per batch/member", async () => {
      const info = await manager.handleSwarmTool(coordCaller, { action:"models", model_provider:"lab" });
      if (!("models" in info)) throw Error("missing catalog");
      expect(info.models.at(-1)).toMatchObject({
        id:model, supported_efforts:expect.arrayContaining(["persistent","future-depth"]),
        speeds:[
          {speed:"standard",service_tier:"default"},
          {speed:"fast",service_tier:"priority",multiplier:1.5},
          {speed:"ultrafast",service_tier:"ultrafast",multiplier:null}
        ]
      });
      const { id, member } = await add();
      expect(member).toMatchObject({effort:"ultra",speed:"fast",service_tier:"priority",speed_multiplier:1.5,settings:{status:"verified"}});
      const result = await manager.handleSwarmTool(coordCaller, {action:"add",effort:"persistent",speed:"1.5x",members:[
        {name:"a",brief:"test"}, {name:"b",brief:"test",speed:"standard",effort:"max"},
        {name:"c",brief:"test",speed:"ultrafast",effort:"future-depth"}
      ]});
      if (!("added" in result)) throw Error("missing workers");
      expect(result.added.map(m => [m.effort,m.speed])).toEqual([["persistent","fast"],["max","standard"],["future-depth","ultrafast"]]);
      expect(appServer.calls.filter(c=>c.method==="turn/start").map(c=>c.params)).toMatchObject([
        {effort:"ultra", serviceTier:"priority"}, {effort:"persistent",serviceTier:"priority"},
        {effort:"max",serviceTier:"default"}, {effort:"future-depth",serviceTier:"ultrafast"}
      ]);
      expect(store.getMemberByInstanceId(id,"b#1")).toMatchObject({serviceTier:"default"});
      expect(appServer.calls.filter(c=>c.method==="model/list" && (c.params as any).cursor==="page2")).toHaveLength(3);
      expect(appServer.calls.filter(c=>c.method==="model/list").every(c=>(c.params as any).modelProvider==="lab")).toBe(true);
    });
    it("accepts an advertised multiplication sign and keeps missing host readback explicit", async () => {
      const original = appServer.request.bind(appServer);
      appServer.request = async <T>(method: string, args?: unknown): Promise<T> => {
        const result = await original<any>(method, args);
        if (method === "thread/fork") delete result.serviceTier;
        return result;
      };
      const result = await manager.handleSwarmTool(coordCaller,{action:"add",name:"dev",brief:"test",speed:"1.5×"});
      expect(result).toMatchObject({added:[{speed:"fast",speed_multiplier:1.5,settings:{status:"unverified"}}]});
    });

    it("keeps a first worker's overrides separate from the coordinator and future siblings", async () => {
      await manager.handleSwarmTool(coordCaller, {
        action:"add", name:"other", brief:"test", model:"custom", speed:"standard", effort:"high"
      });
      const { member } = await add();
      expect(member).toMatchObject({ model, effort:"ultra", speed:"fast" });
      const caller: CallerContext = {
        role:"worker", swarmId:store.listSwarms()[0].swarmId, instanceId:"other#1", logicalName:"other",
        generation:1, parentInstanceId:"coordinator#1"
      };
      const child = await manager.handleSwarmTool(caller, {action:"add", name:"helper", brief:"test"});
      expect(child).toMatchObject({ added:[{model:"custom",effort:"high",speed:"standard"}] });
    });
    it("rejects a cleared effort rather than accepting a null host override", async () => {
      const original = appServer.request.bind(appServer);
      appServer.request = async <T>(method: string, args?: unknown): Promise<T> => {
        const result = await original<any>(method, args);
        if (method === "thread/fork") result.reasoningEffort = null;
        return result;
      };
      await expect(add()).rejects.toThrow(/effort/);
      expect(appServer.calls.some(c => c.method === "turn/start")).toBe(false);
    });
    it("rejects unsupported settings before any batch worker can start", async () => {
      for (const spec of [{effort:"made-up"}, {speed:"2x"}, {speed:"turbo"}]) {
        await expect(manager.handleSwarmTool(coordCaller, {action:"add",members:[
          {name:"one",brief:"test"}, {name:"two",brief:"test",...spec}
        ]})).rejects.toThrow(/test-astra/);
      }
      expect(appServer.calls.some(c=>c.method==="thread/fork" || c.method==="turn/start")).toBe(false);
    });
    it("distinguishes missing catalog evidence from a model rejecting a setting", async () => {
      rejection = "model/list";
      const resolve = settingsResolver(appServer);
      await expect(resolve(model, "lab", "ultra")).rejects.toThrow(/无法核验.*ultra/);
      await expect(resolve(model, "lab", "high", "fast")).rejects.toThrow(/无法核验.*fast/);
      await expect(resolve(model, "lab", "high")).resolves.toMatchObject({ effort: "high" });
    });
    it("uses a model default only when no parent or explicit effort exists and high is unavailable", async () => {
      const resolve = settingsResolver({
        async request<T>() {
          return { data: [{
            id: model, defaultReasoningEffort: "low",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }]
          }] } as T;
        }
      });
      await expect(resolve(model, null, undefined)).resolves.toMatchObject({ effort: "low" });
      await expect(resolve(model, null, "high")).rejects.toThrow(/high/);
    });
    it("refuses a silent host downgrade before the first turn", async () => {
      wrong = true;
      await expect(add()).rejects.toThrow(/low/);
      expect(appServer.calls.some(c=>c.method==="turn/start")).toBe(false);
    });
    it("updates a live turn only on applied; never resets the worker model or swallows rejection", async () => {
      const {id,member} = await add();
      const change = () => manager.handleSwarmTool(coordCaller, {action:"model", name:"dev", effort:"persistent", speed:"standard"});
      unavailable = true;
      await expect(change()).rejects.toThrow(/targetUnavailable/);
      expect(store.getMemberByInstanceId(id,"dev#1")!.effort).toBe("ultra");
      unavailable = false;
      expect(await change()).toMatchObject({effort:"persistent",speed:"standard",settings:{status:"applied"}});
      expect(appServer.calls.find(c=>c.method==="turn/settings/update")?.params).toMatchObject({
        threadId:member.thread_id, turnId:"turn-1", effort:"persistent",serviceTier:"default"
      });
      store.updateMemberRuntime(id,"dev#1",{runState:"waiting",activeTurnId:null});
      rejection = "thread/settings/update";
      const update = () => manager.handleSwarmTool(coordCaller,{action:"model",name:"dev",effort:"max",speed:"fast"});
      await expect(update()).rejects.toThrow("settings rejected");
      rejection = "";
      wrong = true;
      await expect(update()).rejects.toThrow(/low/);
      expect(store.getMemberByInstanceId(id,"dev#1")).toMatchObject({effort:"persistent",serviceTier:"default"});
      wrong = false;
      expect(await update()).toMatchObject({effort:"max",speed:"fast",settings:{status:"verified"}});
      expect(await manager.handleSwarmTool(coordCaller,{action:"status"})).toMatchObject({
        members:expect.arrayContaining([expect.objectContaining({name:"dev",effort:"max",speed:"fast"})])
      });
    });
    it("persists speed through recovery and rechecks a stopped member before starting",async()=>{
      const {id} = await add();
      store.updateMemberRuntime(id,"dev#1",{runState:"stopped",activeTurnId:null,lastErrorCode:"usageLimitExceeded"});
      const change = () => manager.handleSwarmTool(coordCaller,{action:"model",name:"dev",effort:"max",speed:"ultrafast"});
      wrong=true;
      await expect(change()).rejects.toThrow(/low/);
      expect(appServer.calls.filter(c=>c.method==="turn/start")).toHaveLength(1);
      wrong=false;
      expect(await change()).toMatchObject({auto_resumed:true,speed:"ultrafast"});
      expect(appServer.calls.filter(c=>c.method==="thread/resume").at(-1)?.params).toMatchObject({
        config:{model_reasoning_effort:"max"},serviceTier:"ultrafast"
      });
      expect(appServer.calls.filter(c=>c.method==="turn/start").at(-1)?.params).toMatchObject({effort:"max",serviceTier:"ultrafast"});
    });
  });

  it("pins visible contracts and open blockers beyond the read window", async () => {
    const contract = await manager.handlePostMessage(coordCaller, { kind: "contract", text: "Shared interface and ownership" });
    const blocker = await manager.handlePostMessage(coordCaller, { kind: "blocker", text: "An unresolved dependency" });
    await manager.handlePostMessage(coordCaller, { kind: "discovery", text: "Latest entry" });
    const limited = await manager.handleReadBoard(coordCaller, { limit: 1 });
    if (!("pinned" in limited)) throw new Error("Expected a board read");
    expect(limited.messages.map(message => message.text)).toEqual(["Latest entry"]);
    expect(limited.pinned.map(entry => [entry.kind, entry.seq])).toEqual([["contract", contract.seq], ["blocker", blocker.seq]]);
    await manager.handlePostMessage(coordCaller, { kind: "done", text: "Fixed #" + blocker.seq });
    const exact = await manager.handleReadBoard(coordCaller, { seqs: [contract.seq] });
    if (!("pinned" in exact)) throw new Error("Expected a board read");
    expect(exact.pinned.map(entry => entry.seq)).toEqual([contract.seq]);
    expect(exact.messages[0].text).toBe("Shared interface and ownership");
  });

  it("handles dual-track swarm_wait (fast-path, 200ms turn/completed race re-check, and coordinator async wake)", async () => {
    const addRes = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "parser",
      brief: "Own src/parser.ts",
      workspace: "share"
    });
    if (!("added" in addRes)) throw new Error("unexpected");
    const swarmId = addRes.swarm_id;
    const parserView = addRes.added[0];

    const parserCaller: CallerContext = {
      role: "worker",
      swarmId,
      instanceId: parserView.instance_id,
      logicalName: "parser",
      generation: 1,
      parentInstanceId: "coordinator#1"
    };

    const parkRes = await manager.handleSwarmWait(parserCaller, {
      since: parserView.brief_seq,
      mentions_only: true
    });
    expect(parkRes.status).toBe("parked");

    // Coordinator posts @parser BEFORE parser's turn/completed arrives
    await manager.handlePostMessage(coordCaller, {
      text: "@parser also export parseExpr()",
      delivery: "queue"
    });

    const turnStartCountBefore = appServer.calls.filter(
      (c) => c.method === "turn/start"
    ).length;

    appServer.emitNotification({
      method: "turn/completed",
      params: {
        threadId: parserView.thread_id,
        turn: {
          id: "turn-1",
          rootTurnId: "turn-1",
          items: [],
          itemsView: "full",
          status: "completed",
          error: null,
          startedAt: 1,
          completedAt: 2,
          durationMs: 1000
        }
      }
    } as unknown as ServerNotification);

    await new Promise((r) => setTimeout(r, 40));
    const turnStartCountAfter = appServer.calls.filter(
      (c) => c.method === "turn/start"
    ).length;
    expect(turnStartCountAfter).toBe(turnStartCountBefore + 1);

    const coordWaitPromise = manager.handleSwarmWait(coordCaller, {
      since: 2,
      mentions_only: true
    });
    setTimeout(() => {
      void manager.handlePostMessage(parserCaller, {
        text: "@coordinator [done] Implemented parseExpr()"
      });
    }, 25);

    const coordWake = await coordWaitPromise;
    expect(coordWake.status).toBe("woken");
    if (coordWake.status === "woken") {
      expect(coordWake.messages[0].text).toContain("[done] Implemented parseExpr()");
    }
  });

  it("supports delivery=steer with expectedTurnId race fallback, 3-state fork wind-down barrier, quota model hot-swap, and ownership enforcement", async () => {
    const addRes = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "author",
      brief: "Write module"
    });
    if (!("added" in addRes)) throw new Error("unexpected");
    const swarmId = addRes.swarm_id;
    const author = addRes.added[0];

    const addPeer = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "peer",
      brief: "Write sibling module"
    });
    if (!("added" in addPeer)) throw new Error("unexpected");

    const authorCaller: CallerContext = {
      role: "worker",
      swarmId,
      instanceId: author.instance_id,
      logicalName: "author",
      generation: 1,
      parentInstanceId: "coordinator#1"
    };

    await expect(
      manager.handleSwarmTool(authorCaller, { action: "kill", name: "peer" })
    ).rejects.toThrow(/PERMISSION_DENIED/);

    appServer.steerShouldFailOnce = true;
    store.updateMemberRuntime(swarmId, author.instance_id, {
      runState: "working",
      activeTurnId: "turn-1",
      lastCompletedTurnId: "turn-0"
    });

    const steerPost = await manager.handlePostMessage(coordCaller, {
      text: "@author switch return type to Result",
      delivery: "steer"
    });
    expect(steerPost.queued_targets.length + steerPost.woken_targets.length).toBe(1);

    // Instant fork from active worker via excludeTurns: true (zero wind-down barrier!)
    const forkedHelper = await manager.handleSwarmTool(authorCaller, {
      action: "add",
      name: "sub-author",
      fork: "author",
      brief: "Take branch B"
    });
    expect(forkedHelper).toHaveProperty("status", "added");
    const workerForkCall = appServer.calls.filter((c) => c.method === "thread/fork").at(-1);
    expect(workerForkCall?.params).toMatchObject({
      threadId: author.thread_id,
      excludeTurns: true
    });

    // Simulate usageLimitExceeded failure on author -> [quota] alert -> live model swap auto-resumes!
    appServer.emitNotification({
      method: "turn/completed",
      params: {
        threadId: author.thread_id,
        turn: {
          id: "turn-quota",
          rootTurnId: "turn-quota",
          items: [],
          itemsView: "full",
          status: "failed",
          error: {
            message: "Quota exhausted",
            codexErrorInfo: "usageLimitExceeded",
            additionalDetails: null,
            misalignment: null
          },
          startedAt: 3,
          completedAt: 4,
          durationMs: 200
        }
      }
    } as unknown as ServerNotification);

    await new Promise((r) => setTimeout(r, 30));
    expect(store.getMemberByInstanceId(swarmId, author.instance_id)?.runState).toBe(
      "stopped"
    );

    const modelRes = await manager.handleSwarmTool(coordCaller, {
      action: "model",
      name: "author",
      model: "gpt-5.4-mini",
      effort: "high"
    });
    expect(modelRes).toMatchObject({
      status: "model_updated",
      applied_model: "gpt-5.4-mini",
      auto_resumed: true
    });

    const killHelper = await manager.handleSwarmTool(authorCaller, {
      action: "kill",
      name: "sub-author"
    });
    expect(killHelper).toHaveProperty("status", "killed");
  });

  it("DeterministicMonitor detects compactions > 2, unaddressed posts, 2-stage unanswered mentions, and dependency cycles", async () => {
    const addRes = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "alpha",
      brief: "Work on alpha"
    });
    if (!("added" in addRes)) throw new Error("unexpected");
    const swarmId = addRes.swarm_id;
    const alpha = addRes.added[0];

    const addBeta = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "beta",
      brief: "Work on beta"
    });
    if (!("added" in addBeta)) throw new Error("unexpected");
    const beta = addBeta.added[0];

    await monitor.onThreadCompacted(alpha.thread_id);
    await monitor.onThreadCompacted(alpha.thread_id);
    await monitor.onThreadCompacted(alpha.thread_id);

    const boardAfterCompact = await manager.handleReadBoard(coordCaller, {
      since: 0
    });
    if (!("messages" in boardAfterCompact)) throw new Error("unexpected");
    expect(
      boardAfterCompact.messages.some((m) => m.text.includes("[compaction]"))
    ).toBe(true);

    store.updateMemberRuntime(swarmId, alpha.instance_id, {
      runState: "waiting",
      activeTurnId: null
    });
    store.updateMemberRuntime(swarmId, beta.instance_id, {
      runState: "waiting",
      activeTurnId: null
    });

    const alphaCaller: CallerContext = {
      role: "worker",
      swarmId,
      instanceId: alpha.instance_id,
      logicalName: "alpha",
      generation: 1,
      parentInstanceId: "coordinator#1"
    };
    const betaCaller: CallerContext = {
      role: "worker",
      swarmId,
      instanceId: beta.instance_id,
      logicalName: "beta",
      generation: 1,
      parentInstanceId: "coordinator#1"
    };

    // Unaddressed post detection
    await manager.handlePostMessage(alphaCaller, {
      text: "Finished step 1 without tagging anyone"
    });
    await manager.handlePostMessage(betaCaller, {
      text: "Finished beta warmup without tagging anyone"
    });

    await monitor.runScanOnce(Date.now() + 30_000);
    const afterUnaddressed = await manager.handleReadBoard(coordCaller, {
      since: 0
    });
    if (!("messages" in afterUnaddressed)) throw new Error("unexpected");
    expect(
      afterUnaddressed.messages.some(
        (m) => m.text.includes("[stall]") && m.text.includes("had no @mention")
      )
    ).toBe(true);

    // 2-stage unanswered mention
    store.advanceReadCursor(swarmId, "coordinator#1", afterUnaddressed.head_seq);
    await manager.handlePostMessage(coordCaller, {
      text: "@beta please review #4"
    });
    await new Promise((r) => setTimeout(r, 35));
    store.updateMemberRuntime(swarmId, beta.instance_id, {
      runState: "waiting",
      activeTurnId: null
    });
    store.advanceReadCursor(swarmId, "coordinator#1", store.getSwarm(swarmId)!.headSeq);

    const t1 = Date.now() + 60_000;
    await monitor.runScanOnce(t1);
    let msgs = store.queryMessages({ swarmId, since: 0 });
    expect(msgs.some((m) => m.bodyText.includes("@beta [stall]"))).toBe(true);

    await new Promise((r) => setTimeout(r, 35));
    store.updateMemberRuntime(swarmId, beta.instance_id, {
      runState: "waiting",
      activeTurnId: null
    });
    store.advanceReadCursor(swarmId, "coordinator#1", store.getSwarm(swarmId)!.headSeq);
    await monitor.runScanOnce(t1 + 200_000);
    msgs = store.queryMessages({ swarmId, since: 0 });
    expect(
      msgs.some(
        (m) =>
          m.bodyText.includes("@coordinator [stall]") &&
          m.bodyText.includes("beta finished its turn without answering")
      )
    ).toBe(true);

    // Dependency cycle: alpha asks @beta (question), beta asks @alpha (blocker) -> cycle alpha <-> beta
    await manager.handlePostMessage(alphaCaller, {
      text: "@beta waiting on your schema",
      kind: "question"
    });
    await manager.handlePostMessage(betaCaller, {
      text: "@alpha [blocker] waiting on your AST types first",
      kind: "blocker"
    });
    await new Promise((r) => setTimeout(r, 35));
    store.updateMemberRuntime(swarmId, alpha.instance_id, {
      runState: "waiting",
      activeTurnId: null
    });
    store.updateMemberRuntime(swarmId, beta.instance_id, {
      runState: "waiting",
      activeTurnId: null
    });
    store.advanceReadCursor(swarmId, "coordinator#1", store.getSwarm(swarmId)!.headSeq);

    await monitor.runScanOnce(t1 + 500_000);
    msgs = store.queryMessages({ swarmId, since: 0 });
    expect(
      msgs.some(
        (m) =>
          m.bodyText.includes("@coordinator [stall]") &&
          m.bodyText.toLowerCase().includes("cycle")
      )
    ).toBe(true);
  });

  it("supports batch add{members}, batch merge{names}, batch kill{names|all_workers}, smart effort default, and headless config sanitization", async () => {
    const batchAdd = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      members: [
        {
          name: "board",
          brief: "Implement KanbanBoard",
          workspace: "share",
          effort: "medium"
        },
        {
          name: "timer",
          brief: "Implement PomodoroTimer",
          workspace: "share"
        },
        {
          name: "verifier",
          brief: "Run smoke checks",
          workspace: "inherit"
        }
      ]
    });
    if (!("added" in batchAdd)) throw new Error("unexpected");
    expect(batchAdd.added).toHaveLength(3);
    expect(batchAdd.added.map((a) => a.name)).toEqual(["board", "timer", "verifier"]);
    expect(batchAdd.added[0].effort).toBe("medium");
    // Unspecified effort defaults to "high" instead of null/xhigh
    expect(batchAdd.added[1].effort).toBe("high");
    expect(batchAdd.added[2].effort).toBe("high");
    expect(batchAdd.added[2].sandbox).toBe("read-only");

    // All spawned workers have cursors advanced past the entire startup brief batch
    const postBatchHead = store.getSwarm(batchAdd.swarm_id)!.headSeq;
    for (const added of batchAdd.added) {
      const rec = store.getMemberByInstanceId(batchAdd.swarm_id, added.instance_id)!;
      expect(rec.waitSince).toBe(postBatchHead);
      expect(rec.lastReadSeq).toBe(postBatchHead);
      expect(rec.lastDeliveredSeq).toBe(postBatchHead);
    }

    // Use MXC for sandboxed workers without changing the requested policy.
    const workerForkCalls = appServer.calls.filter((c) => c.method === "thread/fork");
    expect(workerForkCalls).toHaveLength(3);
    for (const call of workerForkCalls) {
      const cfg = (call.params as { config?: Record<string, unknown> }).config ?? {};
      expect(cfg["features.multi_agent"]).toBe(false);
      expect(cfg["features.multi_agent_v2"]).toBe(false);
      expect(cfg["windows.sandbox"]).toBe(process.platform === "win32" ? "mxc" : undefined);
    }

    // Intra-batch owned_paths conflict fails fast before spawning any member
    await expect(
      manager.handleSwarmTool(coordCaller, {
        action: "add",
        members: [
          {
            name: "alpha-ui",
            brief: "Edit src/ui",
            workspace: "inherit",
            owned_paths: ["src/ui/**"]
          },
          {
            name: "beta-ui",
            brief: "Also edit src/ui/Card.tsx",
            workspace: "inherit",
            owned_paths: ["src/ui/Card.tsx"]
          }
        ]
      })
    ).rejects.toMatchObject({ code: "OWNED_PATHS_CONFLICT" });
    expect(store.getActiveMemberByName(batchAdd.swarm_id, "alpha-ui")).toBeNull();

    // Batch merge{names}
    const batchMerge = await manager.handleSwarmTool(coordCaller, {
      action: "merge",
      names: ["board", "timer"],
      strategy: "merge-no-ff",
      acceptance_cmd: "pnpm run build"
    });
    if (!("merged" in batchMerge)) throw new Error("unexpected");
    expect(batchMerge.status).toBe("merged");
    expect(batchMerge.merged).toHaveLength(2);
    expect(batchMerge.merged.map((m) => m.name)).toEqual(["board", "timer"]);
    expect(batchMerge.changed_files).toEqual(["src/board.ts", "src/timer.ts"]);
    expect(batchMerge.acceptance_exit_code).toBe(0);

    // Batch kill{names}
    const batchKill = await manager.handleSwarmTool(coordCaller, {
      action: "kill",
      names: ["board", "timer"]
    });
    if (!("killed" in batchKill)) throw new Error("unexpected");
    expect(batchKill.killed.map((k) => k.name)).toEqual(["board", "timer"]);

    // kill{all_workers: true} cleans up remaining verifier
    const killRest = await manager.handleSwarmTool(coordCaller, {
      action: "kill",
      all_workers: true
    });
    if (!("killed" in killRest)) throw new Error("unexpected");
    expect(killRest.killed.map((k) => k.name)).toEqual(["verifier"]);
  });

  it("resolves coordinator model from live thread -> config.toml -> model/list and honors title model hints", async () => {
    // 1. From config.toml when CODEX_THREAD_ID is absent and model/list returns a different default
    const cfgHome = path.join(tmpDir, "cfg-codex-home");
    fs.mkdirSync(cfgHome, { recursive: true });
    fs.writeFileSync(
      path.join(cfgHome, "config.toml"),
      'model = "gpt-6.2-sol"\nmodel_provider = "custom-proxy"\n',
      "utf8"
    );
    appServer.mockModelsList = [
      {
        id: "gpt-6.1-sol",
        displayName: "GPT-6.1 Sol",
        defaultReasoningEffort: "high",
        supportedReasoningEfforts: [{ reasoningEffort: "high" }],
        hidden: false,
        isDefault: true
      }
    ];

    const cfgManager = new LifecycleManager({
      store,
      appServer,
      auth,
      router,
      workspaces,
      getDaemonBaseUrl: () => "http://127.0.0.1:4321",
      codexHome: cfgHome,
      defaultModel: "gpt-5.4"
    });

    try {
      const noThreadCaller: CallerContext = {
        role: "coordinator",
        bridgeSessionId: "bridge-cfg-1",
        codexThreadId: null,
        cwd: "D:\\repo-cfg"
      };
      const added = await cfgManager.handleSwarmTool(noThreadCaller, {
        action: "add",
        name: "worker-a",
        brief: "Check inherited model"
      });
      if (!("added" in added)) throw new Error("unexpected");
      expect(added.added[0].model).toBe("gpt-6.2-sol");
      const coordMember = store.getMemberByInstanceId(added.swarm_id, "coordinator#1")!;
      expect(coordMember.model).toBe("gpt-6.2-sol");
      expect(coordMember.modelProvider).toBe("custom-proxy");

      // 2. From live thread/read when CODEX_THREAD_ID is present (takes priority over config.toml)
      appServer.mockThreads.set("live-coord-thread-9", {
        id: "live-coord-thread-9",
        model: "gpt-6.3-live",
        modelProvider: "openai",
        cwd: "D:\\repo-live"
      });
      const liveCaller: CallerContext = {
        role: "coordinator",
        bridgeSessionId: "bridge-live-2",
        codexThreadId: "live-coord-thread-9",
        cwd: "D:\\repo-live"
      };
      const titleRes = await cfgManager.handleSwarmTool(liveCaller, {
        action: "title",
        title: "Live Thread Inherited Swarm"
      });
      if (!("swarm_id" in titleRes)) throw new Error("unexpected");
      const liveCoord = store.getMemberByInstanceId(titleRes.swarm_id, "coordinator#1")!;
      expect(liveCoord.model).toBe("gpt-6.3-live");
      expect(liveCoord.modelProvider).toBe("openai");

      // 3. Explicit model & model_provider hint on action="title"
      const hintedCaller: CallerContext = {
        role: "coordinator",
        bridgeSessionId: "bridge-hint-3",
        codexThreadId: null,
        cwd: "D:\\repo-hint"
      };
      const hintedTitle = await cfgManager.handleSwarmTool(hintedCaller, {
        action: "title",
        title: "Hinted Model Swarm",
        model: "gpt-6.2-sol",
        model_provider: "openai"
      });
      if (!("swarm_id" in hintedTitle)) throw new Error("unexpected");
      const hintedCoord = store.getMemberByInstanceId(hintedTitle.swarm_id, "coordinator#1")!;
      expect(hintedCoord.model).toBe("gpt-6.2-sol");
      expect(hintedCoord.modelProvider).toBe("openai");
    } finally {
      await cfgManager.shutdown();
    }
  });

  it("Fix 1: re-injects headless settings, cwd, sandbox, and developerInstructions on thread/resume (wakeup & quota swap) and preserves COMPLETED closeout lookup", async () => {
    const addRes = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "verifier",
      brief: "Audit build artifacts.",
      sandbox: "workspace-write"
    });
    if (!("added" in addRes)) throw new Error("unexpected");
    const swarmId = addRes.swarm_id;
    const verifier = addRes.added[0];
    const verifierInitTurn = appServer.calls.find(
      (c) =>
        c.method === "turn/start" &&
        (c.params as { threadId?: string })?.threadId === verifier.thread_id
    );
    const verifierInitText = (
      (verifierInitTurn?.params as { input?: Array<{ type?: string; text?: string }> })?.input ?? []
    ).find((item) => item.type === "text")?.text;
    expect(verifierInitText).toContain('Identity: "verifier" (verifier#1)');

    // Simulate idle eviction -> stopped
    store.updateMemberRuntime(swarmId, verifier.instance_id, {
      runState: "stopped",
      activeTurnId: null,
      idleSinceMs: null
    });

    await manager.handlePostMessage(coordCaller, {
      text: "@verifier run final checks"
    });
    await new Promise((r) => setTimeout(r, 40));

    const resumeCalls = appServer.calls.filter((c) => c.method === "thread/resume");
    expect(resumeCalls).toHaveLength(1);
    const wakeResumeParams = resumeCalls[0]!.params as {
      threadId: string;
      cwd: string;
      model: string;
      sandbox: string;
      approvalPolicy: string;
      developerInstructions: string;
      excludeTurns: boolean;
      config: Record<string, unknown>;
    };
    expect(wakeResumeParams.threadId).toBe(verifier.thread_id);
    expect(wakeResumeParams.cwd).toBe(verifier.workspace_path);
    expect(wakeResumeParams.sandbox).toBe("workspace-write");
    expect(wakeResumeParams.approvalPolicy).toBe("never");
    expect(wakeResumeParams.excludeTurns).toBe(true);
    expect(wakeResumeParams.developerInstructions).toBe(buildWorkerDeveloperInstructions());
    expect(wakeResumeParams.developerInstructions).not.toContain("verifier");
    expect(wakeResumeParams.config["features.multi_agent"]).toBe(false);
    expect(wakeResumeParams.config["features.multi_agent_v2"]).toBe(false);
    expect(wakeResumeParams.config["windows.sandbox"]).toBe(process.platform === "win32" ? "mxc" : undefined);
    expect(wakeResumeParams.config["mcp_servers.swarm.enabled"]).toBe(false);
    expect(wakeResumeParams.config).not.toHaveProperty(["mcp_servers.swarm.env"]);

    // Quota stop -> action:"model" also calls resumeWorkerThread with full config & new model
    store.updateMemberRuntime(swarmId, verifier.instance_id, {
      runState: "stopped",
      activeTurnId: null,
      lastErrorCode: "usageLimitExceeded",
      lastErrorMessage: "Quota exceeded"
    });
    await manager.handleSwarmTool(coordCaller, {
      action: "model",
      name: "verifier",
      model: "gpt-5.4-mini"
    });
    const allResumes = appServer.calls.filter((c) => c.method === "thread/resume");
    expect(allResumes).toHaveLength(2);
    const quotaResumeParams = allResumes[1]!.params as {
      model: string;
      config: Record<string, unknown>;
      developerInstructions: string;
    };
    expect(quotaResumeParams.model).toBe("gpt-5.4-mini");
    expect(quotaResumeParams.config).toEqual(wakeResumeParams.config);
    expect(quotaResumeParams.developerInstructions).toBe(buildWorkerDeveloperInstructions());

    // Unaddressed coordinator [done] marks swarm COMPLETED, yet status/read_board/kill still succeed
    await manager.handlePostMessage(coordCaller, {
      text: "[done] Completed all checks"
    });
    expect(store.getSwarm(swarmId)?.status).toBe("COMPLETED");

    const postDoneStatus = await manager.handleSwarmTool(coordCaller, {
      action: "status"
    });
    expect(postDoneStatus).toMatchObject({ swarm_id: swarmId });

    const postDoneRead = await manager.handleReadBoard(coordCaller, { since: 0 });
    expect("messages" in postDoneRead && postDoneRead.swarm_id === swarmId).toBe(true);

    const postDoneKill = await manager.handleSwarmTool(coordCaller, {
      action: "kill",
      all_workers: true
    });
    expect(postDoneKill).toMatchObject({ status: "killed" });
    if ("killed" in postDoneKill) {
      expect(postDoneKill.killed.map((k) => k.name)).toEqual(["verifier"]);
    }
  });

  it("Fix 2: eliminates false-positive inherit owned_paths blockers via per-turn diff/fileChange tracking, baseline dirty snapshot, sibling lease exclusion, and deduplication", async () => {
    // Coordinator already wrote foundation files before spawning workers
    workspaces.mockDirtyFiles = ["src/types.ts", "src/index.css"];

    const addRes = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      members: [
        {
          name: "engine",
          brief: "Own src/engine/**",
          workspace: "inherit",
          owned_paths: ["src/engine/**"]
        },
        {
          name: "hud",
          brief: "Own src/ui/**",
          workspace: "inherit",
          owned_paths: ["src/ui/**"]
        }
      ]
    });
    if (!("added" in addRes)) throw new Error("unexpected");
    const swarmId = addRes.swarm_id;
    const engine = addRes.added[0]!;
    const hud = addRes.added[1]!;

    const emitTurnCompleted = (threadId: string, turnId: string) =>
      appServer.emitNotification({
        method: "turn/completed",
        params: {
          threadId,
          turn: {
            id: turnId,
            rootTurnId: turnId,
            items: [],
            itemsView: "full",
            status: "completed",
            error: null,
            startedAt: 1,
            completedAt: 2,
            durationMs: 100
          }
        }
      } as unknown as ServerNotification);

    // 1. Primary path (turn/diff/updated): engine only edits src/engine/scene.ts,
    // even though git diff would show coordinator's files + hud's files -> ZERO blockers!
    workspaces.mockAuditOutOfBounds = ["src/types.ts", "src/index.css", "src/ui/Hud.tsx"];
    appServer.emitNotification({
      method: "turn/started",
      params: { threadId: engine.thread_id, turn: { id: "t-e1" } }
    } as unknown as ServerNotification);
    appServer.emitNotification({
      method: "turn/diff/updated",
      params: {
        threadId: engine.thread_id,
        turnId: "t-e1",
        diff: "diff --git a/src/engine/scene.ts b/src/engine/scene.ts\n--- a/src/engine/scene.ts\n+++ b/src/engine/scene.ts\n@@ -1 +1 @@\n+export const ok = 1;\n"
      }
    } as unknown as ServerNotification);
    emitTurnCompleted(engine.thread_id, "t-e1");
    await new Promise((r) => setTimeout(r, 25));

    let blockers = store.queryMessages({ swarmId, since: 0 }).filter((m) => m.kind === "blocker");
    expect(blockers).toHaveLength(0);

    // 2. Fallback path (empty turnModifiedFiles): git diff has ONLY baseline files + sibling's owned file -> ZERO blockers!
    appServer.emitNotification({
      method: "turn/started",
      params: { threadId: hud.thread_id, turn: { id: "t-h1" } }
    } as unknown as ServerNotification);
    workspaces.mockAuditOutOfBounds = ["src/types.ts", "src/index.css", "src/engine/scene.ts"];
    emitTurnCompleted(hud.thread_id, "t-h1");
    await new Promise((r) => setTimeout(r, 25));

    blockers = store.queryMessages({ swarmId, since: 0 }).filter((m) => m.kind === "blocker");
    expect(blockers).toHaveLength(0);

    // 3. Genuine out-of-bounds edit via item/completed fileChange -> flagged ONCE and deduplicated on repeat
    appServer.emitNotification({
      method: "turn/started",
      params: { threadId: engine.thread_id, turn: { id: "t-e2" } }
    } as unknown as ServerNotification);
    appServer.emitNotification({
      method: "item/completed",
      params: {
        threadId: engine.thread_id,
        turnId: "t-e2",
        completedAtMs: Date.now(),
        item: {
          type: "fileChange",
          id: "fc-1",
          status: "completed",
          changes: [
            {
              path: path.join(engine.workspace_path, "package.json"),
              kind: { type: "update", move_path: null },
              diff: ""
            }
          ]
        }
      }
    } as unknown as ServerNotification);
    emitTurnCompleted(engine.thread_id, "t-e2");
    await new Promise((r) => setTimeout(r, 25));

    blockers = store.queryMessages({ swarmId, since: 0 }).filter((m) => m.kind === "blocker");
    expect(blockers).toHaveLength(1);
    expect(blockers[0]!.bodyText).toContain("package.json");
    expect(blockers[0]!.bodyText).not.toContain("src/types.ts");
    expect(blockers[0]!.bodyText).not.toContain("src/ui/Hud.tsx");

    // Repeat identical out-of-bounds edit -> deduplicated (still 1 blocker)
    appServer.emitNotification({
      method: "turn/started",
      params: { threadId: engine.thread_id, turn: { id: "t-e3" } }
    } as unknown as ServerNotification);
    appServer.emitNotification({
      method: "turn/diff/updated",
      params: {
        threadId: engine.thread_id,
        turnId: "t-e3",
        diff: "diff --git a/package.json b/package.json\n+++ b/package.json\n"
      }
    } as unknown as ServerNotification);
    emitTurnCompleted(engine.thread_id, "t-e3");
    await new Promise((r) => setTimeout(r, 25));

    blockers = store.queryMessages({ swarmId, since: 0 }).filter((m) => m.kind === "blocker");
    expect(blockers).toHaveLength(1);

    // An unleased path in Git can be the coordinator's work. Surface it without assigning authorship.
    workspaces.mockAuditOutOfBounds = ["src/types.ts", "src/engine/scene.ts", "README.md"];
    appServer.emitNotification({
      method: "turn/started",
      params: { threadId: hud.thread_id, turn: { id: "t-h2" } }
    } as unknown as ServerNotification);
    emitTurnCompleted(hud.thread_id, "t-h2");
    await new Promise((r) => setTimeout(r, 25));

    blockers = store.queryMessages({ swarmId, since: 0 }).filter((m) => m.kind === "blocker");
    expect(blockers).toHaveLength(1);
    const reviews = store
      .queryMessages({ swarmId, since: 0 })
      .filter((m) => m.bodyText.includes("README.md"));
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.kind).not.toBe("blocker");
    expect(reviews[0]!.bodyText).not.toMatch(/Worker hud|src\/types.ts|src\/engine\/scene.ts/);

    // A second worker sees the same shared change. A declined/failed patch is not a write.
    appServer.emitNotification({
      method: "turn/started",
      params: { threadId: engine.thread_id, turn: { id: "t-e4" } }
    } as ServerNotification);
    for (const status of ["failed", "declined"]) {
      appServer.emitNotification({
        method: "item/completed",
        params: {
          threadId: engine.thread_id,
          turnId: "t-e4",
          item: { type: "fileChange", status, changes: [{ path: "rejected.md" }] }
        }
      } as unknown as ServerNotification);
    }
    appServer.emitNotification({
      method: "turn/diff/updated",
      params: { threadId: engine.thread_id, turnId: "t-e4", diff: "+++ b/README.md\n" }
    } as ServerNotification);
    emitTurnCompleted(engine.thread_id, "t-e4");
    await new Promise((r) => setTimeout(r, 30));
    const all = store.queryMessages({ swarmId, since: 0 });
    expect(all.filter((m) => m.bodyText.includes("README.md"))).toHaveLength(1);
    expect(all.filter((m) => m.bodyText.includes("rejected.md"))).toHaveLength(0);

    // A successful rename out of the lease is direct evidence even after a shared notice.
    appServer.emitNotification({
      method: "turn/started",
      params: { threadId: engine.thread_id, turn: { id: "t-e5" } }
    } as ServerNotification);
    appServer.emitNotification({
      method: "item/completed",
      params: {
        threadId: engine.thread_id,
        turnId: "t-e5",
        item: {
          type: "fileChange",
          status: "completed",
          changes: [{ path: "src/engine/notes.md", kind: { type: "update", move_path: "README.md" } }]
        }
      }
    } as unknown as ServerNotification);
    emitTurnCompleted(engine.thread_id, "t-e5");
    await new Promise((r) => setTimeout(r, 30));
    expect(
      store
        .queryMessages({ swarmId, since: 0 })
        .some(
          (m) =>
            m.kind === "blocker" && m.bodyText.includes("Worker engine") && m.bodyText.includes("README.md")
        )
    ).toBe(true);
  });

  it("Fix 3: does not re-wake a worker for messages already read via read_board after swarm_wait and turn/completed", async () => {
    const addRes = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "physics",
      brief: "Own src/physics/**"
    });
    if (!("added" in addRes)) throw new Error("unexpected");
    const swarmId = addRes.swarm_id;
    const physics = addRes.added[0]!;
    const physicsCaller: CallerContext = {
      role: "worker",
      swarmId,
      instanceId: physics.instance_id,
      logicalName: "physics",
      generation: 1,
      parentInstanceId: "coordinator#1"
    };

    // Coordinator posts a queued message while physics is working
    const midPost = await manager.handlePostMessage(coordCaller, {
      text: "@physics use fixed 60Hz timestep",
      delivery: "queue"
    });

    // Physics reads the board during its active turn and resolves it
    const readRes = await manager.handleReadBoard(physicsCaller, {
      since: physics.brief_seq
    });
    expect("messages" in readRes && readRes.messages.length === 1).toBe(true);
    const updatedAfterRead = store.getMemberByInstanceId(swarmId, physics.instance_id)!;
    expect(updatedAfterRead.lastReadSeq).toBe(midPost.seq);
    expect(updatedAfterRead.lastDeliveredSeq).toBe(midPost.seq);

    // Physics parks with since = midPost.seq
    const parkRes = await manager.handleSwarmWait(physicsCaller, {
      since: midPost.seq,
      mentions_only: true
    });
    expect(parkRes.status).toBe("parked");

    const turnStartsBefore = appServer.calls.filter((c) => c.method === "turn/start").length;

    appServer.emitNotification({
      method: "turn/completed",
      params: {
        threadId: physics.thread_id,
        turn: {
          id: "turn-1",
          rootTurnId: "turn-1",
          items: [],
          itemsView: "full",
          status: "completed",
          error: null,
          startedAt: 1,
          completedAt: 2,
          durationMs: 100
        }
      }
    } as unknown as ServerNotification);

    await new Promise((r) => setTimeout(r, 40));
    const turnStartsAfter = appServer.calls.filter((c) => c.method === "turn/start").length;
    expect(turnStartsAfter).toBe(turnStartsBefore);
  });

  it("Fix 4: swarm_wait{wait_until:'all_idle'} converges multiple [done] workers into one wakeup and interrupts immediately on urgent [blocker]", async () => {
    const addRes = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      members: [
        { name: "w1", brief: "Build slice 1" },
        { name: "w2", brief: "Build slice 2" }
      ]
    });
    if (!("added" in addRes)) throw new Error("unexpected");
    const swarmId = addRes.swarm_id;
    const w1 = addRes.added[0]!;
    const w2 = addRes.added[1]!;

    const w1Caller: CallerContext = {
      role: "worker",
      swarmId,
      instanceId: w1.instance_id,
      logicalName: "w1",
      generation: 1,
      parentInstanceId: "coordinator#1"
    };
    const w2Caller: CallerContext = {
      role: "worker",
      swarmId,
      instanceId: w2.instance_id,
      logicalName: "w2",
      generation: 1,
      parentInstanceId: "coordinator#1"
    };

    const startHead = store.getSwarm(swarmId)!.headSeq;
    let settled = false;
    const batchWaitPromise = manager
      .handleSwarmWait(coordCaller, {
        since: startHead,
        mentions_only: true,
        wait_until: "all_idle"
      })
      .then((res) => {
        settled = true;
        return res;
      });

    // Worker 1 posts [done] and finishes turn while Worker 2 is still working -> must stay parked!
    await manager.handlePostMessage(w1Caller, {
      text: "@coordinator [done] Slice 1 complete"
    });
    appServer.emitNotification({
      method: "turn/completed",
      params: {
        threadId: w1.thread_id,
        turn: {
          id: "t-w1",
          rootTurnId: "t-w1",
          items: [],
          itemsView: "full",
          status: "completed",
          error: null,
          startedAt: 1,
          completedAt: 2,
          durationMs: 100
        }
      }
    } as unknown as ServerNotification);

    await new Promise((r) => setTimeout(r, 40));
    expect(settled).toBe(false);

    // Worker 2 posts [done] and completes its turn -> coordinator wakes ONCE with BOTH [done] posts!
    await manager.handlePostMessage(w2Caller, {
      text: "@coordinator [done] Slice 2 complete"
    });
    appServer.emitNotification({
      method: "turn/completed",
      params: {
        threadId: w2.thread_id,
        turn: {
          id: "t-w2",
          rootTurnId: "t-w2",
          items: [],
          itemsView: "full",
          status: "completed",
          error: null,
          startedAt: 1,
          completedAt: 2,
          durationMs: 100
        }
      }
    } as unknown as ServerNotification);

    const woken = await batchWaitPromise;
    expect(woken.status).toBe("woken");
    if (woken.status === "woken") {
      expect(woken.messages).toHaveLength(2);
      expect(woken.messages[0]!.text).toContain("Slice 1 complete");
      expect(woken.messages[1]!.text).toContain("Slice 2 complete");
      expect(woken.working_members).toEqual([]);
      expect(woken.waiting_members?.sort()).toEqual(["w1", "w2"]);
    }

    // Urgent [blocker] wakes coordinator IMMEDIATELY even while another worker is still working
    store.updateMemberRuntime(swarmId, w1.instance_id, {
      runState: "working",
      activeTurnId: "t-w1-2"
    });
    store.updateMemberRuntime(swarmId, w2.instance_id, {
      runState: "working",
      activeTurnId: "t-w2-2"
    });
    const urgentSince = store.getSwarm(swarmId)!.headSeq;
    const urgentWaitPromise = manager.handleSwarmWait(coordCaller, {
      since: urgentSince,
      mentions_only: true,
      wait_until: "all_idle"
    });

    await new Promise((r) => setTimeout(r, 15));
    await manager.handlePostMessage(w1Caller, {
      text: "@coordinator [blocker] Missing API contract for collision box"
    });

    const urgentWake = await urgentWaitPromise;
    expect(urgentWake.status).toBe("woken");
    if (urgentWake.status === "woken") {
      expect(urgentWake.messages).toHaveLength(1);
      expect(urgentWake.messages[0]!.kind).toBe("blocker");
      expect(urgentWake.working_members?.sort()).toEqual(["w1", "w2"]);
      expect(urgentWake.waiting_members).toEqual([]);
    }
  });

  it("v0.4.0: parks workers naturally on turn/completed without swarm_wait, attaches on-demand SkillUserInput, and unifies fork:'coordinator' via dynamicTools+inject_items", async () => {
    // Seed coordinator live thread with history for fork:"coordinator"
    appServer.mockThreads.set("coord-thread-1", {
      id: "coord-thread-1",
      model: "gpt-6.2-sol",
      modelProvider: "openai",
      cwd: coordCaller.cwd,
      turns: [
        {
          status: "completed",
          items: [
            { type: "userMessage", content: [{ type: "input_text", text: "Build WaveGrid" }] },
            { type: "agentMessage", text: "Drafted shared types." }
          ]
        }
      ]
    });

    // 1. Add worker with on-demand skills + inherit owned_paths
    const addRes = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "qa",
      brief: "Verify browser rendering.",
      workspace: "inherit",
      sandbox: "workspace-write",
      owned_paths: ["tests/**"],
      skills: ["playwright"]
    });
    if (!("added" in addRes)) throw new Error("unexpected");
    const swarmId = addRes.swarm_id;
    const qa = addRes.added[0]!;

    // Verify skills/list was queried and SkillUserInput attached to initial turn/start
    expect(appServer.calls.some((c) => c.method === "skills/list")).toBe(true);
    const firstTurnStart = appServer.calls.find(
      (c) =>
        c.method === "turn/start" &&
        (c.params as { threadId?: string })?.threadId === qa.thread_id
    );
    const firstInput = (firstTurnStart?.params as { input?: Array<Record<string, unknown>> })
      ?.input;
    expect(firstInput).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "skill",
          name: "playwright",
          path: "C:/skills/playwright/SKILL.md"
        })
      ])
    );

    // 2. Natural-turn parking: worker finishes turn WITHOUT ever calling swarm_wait
    appServer.emitNotification({
      method: "turn/completed",
      params: {
        threadId: qa.thread_id,
        turn: {
          id: "turn-1",
          rootTurnId: "turn-1",
          items: [],
          itemsView: "full",
          status: "completed",
          error: null,
          startedAt: 1,
          completedAt: 2,
          durationMs: 250
        }
      }
    } as unknown as ServerNotification);
    await new Promise((r) => setTimeout(r, 25));
    expect(store.getMemberByInstanceId(swarmId, qa.instance_id)?.runState).toBe("waiting");

    // Subsequent @qa mention wakes it automatically
    const turnStartsBefore = appServer.calls.filter((c) => c.method === "turn/start").length;
    await manager.handlePostMessage(coordCaller, {
      text: "@qa capture sunset viewport"
    });
    await new Promise((r) => setTimeout(r, 35));
    expect(appServer.calls.filter((c) => c.method === "turn/start").length).toBe(
      turnStartsBefore + 1
    );

    // 4. A coordinator replay forks the worker template and injects the coordinator history.
    const forkCoordRes = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "architect",
      fork: "coordinator",
      brief: "Audit architecture from coordinator history."
    });
    if (!("added" in forkCoordRes)) throw new Error("unexpected");
    const arch = forkCoordRes.added[0]!;
    const archStart = appServer.calls.filter((c) => c.method === "thread/fork").at(-1);
    expect(archStart?.params).toMatchObject({
      threadId: store.getSwarm(forkCoordRes.swarm_id)?.workerTemplateThreadId,
      attachToSource: true,
      developerInstructions: buildWorkerDeveloperInstructions()
    });
    const archInitTurn = appServer.calls.find(
      (c) =>
        c.method === "turn/start" &&
        (c.params as { threadId?: string })?.threadId === arch.thread_id
    );
    const archInitText = (
      (archInitTurn?.params as { input?: Array<{ type?: string; text?: string }> })?.input ?? []
    ).find((item) => item.type === "text")?.text;
    expect(archInitText).toContain('Identity: "architect" (architect#1)');
    const injectCall = appServer.calls.find(
      (c) =>
        c.method === "thread/inject_items" &&
        (c.params as { threadId?: string })?.threadId === arch.thread_id
    );
    expect(injectCall).toBeDefined();
    expect((injectCall?.params as { items?: unknown[] })?.items).toHaveLength(2);

    // 5. Monitor #31 fix: multi-recipient handoff telling @verifier to wait does NOT stall-ping verifier
    const verifierAdd = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "verifier",
      brief: "Wait for author before running checks."
    });
    if (!("added" in verifierAdd)) throw new Error("unexpected");
    const verifier = verifierAdd.added[0]!;
    store.updateMemberRuntime(swarmId, qa.instance_id, { runState: "waiting", activeTurnId: null });
    store.updateMemberRuntime(swarmId, arch.instance_id, { runState: "waiting", activeTurnId: null });
    store.updateMemberRuntime(swarmId, verifier.instance_id, {
      runState: "waiting",
      activeTurnId: null
    });

    await manager.handlePostMessage(coordCaller, {
      text: "@qa fix the layout; @verifier wait until @qa finishes before running tests."
    });
    await new Promise((r) => setTimeout(r, 35));
    store.updateMemberRuntime(swarmId, verifier.instance_id, {
      runState: "waiting",
      activeTurnId: null
    });
    store.advanceReadCursor(swarmId, "coordinator#1", store.getSwarm(swarmId)!.headSeq);

    await monitor.runScanOnce(Date.now() + 90_000);
    const verifierStalls = store
      .queryMessages({ swarmId, since: 0 })
      .filter((m) => m.bodyText.includes("@verifier [stall]"));
    expect(verifierStalls).toHaveLength(0);
  });

  it("v0.5.0 resilience: auto-retries transient 429 response_too_many_failed_attempts twice, then immediately posts [blocker] to wake all_idle coordinator", async () => {
    const addRes = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      members: [
        { name: "hydro", brief: "Build hydrodynamics" },
        { name: "assets", brief: "Build assets" }
      ]
    });
    if (!("added" in addRes)) throw new Error("unexpected");
    const swarmId = addRes.swarm_id;
    const hydro = addRes.added[0]!;

    const startHead = store.getSwarm(swarmId)!.headSeq;
    let woke = false;
    const waitPromise = manager
      .handleSwarmWait(coordCaller, {
        since: startHead,
        mentions_only: true,
        wait_until: "all_idle"
      })
      .then((res) => {
        woke = true;
        return res;
      });

    const turnStartsBefore = appServer.calls.filter((c) => c.method === "turn/start").length;

    // 1. First transient 429 failure -> must keep hydro working (not silently idle), NOT wake coordinator yet, and auto-retry once
    appServer.emitNotification({
      method: "turn/completed",
      params: {
        threadId: hydro.thread_id,
        turn: {
          id: "turn-429-1",
          rootTurnId: "turn-429-1",
          items: [],
          itemsView: "full",
          status: "failed",
          error: {
            message: "exceeded retry limit, last status: 429 Too Many Requests",
            codexErrorInfo: { response_too_many_failed_attempts: { http_status_code: 429 } },
            additionalDetails: null,
            misalignment: null
          },
          startedAt: 1,
          completedAt: 2,
          durationMs: 100
        }
      }
    } as unknown as ServerNotification);

    await new Promise((r) => setTimeout(r, 60));
    expect(woke).toBe(false);
    expect(appServer.calls.filter((c) => c.method === "turn/start").length).toBe(
      turnStartsBefore + 1
    );
    expect(store.getMemberByInstanceId(swarmId, hydro.instance_id)?.runState).toBe("working");

    // 2. Second transient 429 failure -> auto-retries a 2nd time, still keeps hydro working
    appServer.emitNotification({
      method: "turn/completed",
      params: {
        threadId: hydro.thread_id,
        turn: {
          id: "turn-429-2",
          rootTurnId: "turn-429-2",
          items: [],
          itemsView: "full",
          status: "failed",
          error: {
            message: "exceeded retry limit, last status: 429 Too Many Requests",
            codexErrorInfo: { response_too_many_failed_attempts: { http_status_code: 429 } },
            additionalDetails: null,
            misalignment: null
          },
          startedAt: 3,
          completedAt: 4,
          durationMs: 100
        }
      }
    } as unknown as ServerNotification);

    await new Promise((r) => setTimeout(r, 60));
    expect(woke).toBe(false);
    expect(appServer.calls.filter((c) => c.method === "turn/start").length).toBe(
      turnStartsBefore + 2
    );
    expect(store.getMemberByInstanceId(swarmId, hydro.instance_id)?.runState).toBe("working");

    // 3. Third transient 429 failure (2 retries exhausted) -> immediately posts @coordinator [blocker] and wakes all_idle wait!
    appServer.emitNotification({
      method: "turn/completed",
      params: {
        threadId: hydro.thread_id,
        turn: {
          id: "turn-429-3",
          rootTurnId: "turn-429-3",
          items: [],
          itemsView: "full",
          status: "failed",
          error: {
            message: "exceeded retry limit, last status: 429 Too Many Requests",
            codexErrorInfo: { response_too_many_failed_attempts: { http_status_code: 429 } },
            additionalDetails: null,
            misalignment: null
          },
          startedAt: 5,
          completedAt: 6,
          durationMs: 100
        }
      }
    } as unknown as ServerNotification);

    const woken = await waitPromise;
    expect(woken.status).toBe("woken");
    if (woken.status === "woken") {
      expect(
        woken.messages.some(
          (m) =>
            m.kind === "blocker" &&
            m.text.includes("hydro") &&
            m.text.includes("response_too_many_failed_attempts")
        )
      ).toBe(true);
    }
  });
});
