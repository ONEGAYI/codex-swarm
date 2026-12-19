import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeterministicMonitor } from "../../src/engine/deterministic-monitor.js";
import { LifecycleManager } from "../../src/engine/lifecycle-manager.js";
import { MentionRouter } from "../../src/engine/mention-router.js";
import {
  buildWorkerAssignmentHeader,
  buildWorkerDeveloperInstructions
} from "../../src/engine/worker-transport.js";
import { WakeupScheduler } from "../../src/engine/wakeup-scheduler.js";
import type { WorkerTransport } from "../../src/engine/worker-transport.js";
import type {
  CallerContext,
  IAppServerClient,
  IAuthTokenService,
  IWorkspaceManager,
  MemberRecord
} from "../../src/shared/contracts.js";
import { canonicalizePath } from "../../src/shared/paths.js";
import { SwarmStore } from "../../src/store/swarm-store.js";

function createFakeAppServer() {
  const requests: Array<{ method: string; params: unknown }> = [];
  let turnCounter = 0;
  let threadCounter = 0;
  let notifHandler: ((n: any) => void) | null = null;
  const appServer: IAppServerClient = {
    start: async () => undefined,
    close: async () => undefined,
    isConnected: () => true,
    request: async <TResponse = unknown>(method: string, params?: unknown): Promise<TResponse> => {
      requests.push({ method, params });
      if (method === "config/read") return { config: {} } as TResponse;
      if (method === "thread/start" || method === "thread/fork") {
        threadCounter += 1;
        return { thread: { id: `thr-${threadCounter}`, attachedToThreadId: (params as { threadId?: string })?.threadId } } as TResponse;
      }
      if (method === "turn/start") {
        turnCounter += 1;
        return { turn: { id: `turn-${turnCounter}` } } as TResponse;
      }
      return {} as TResponse;
    },
    onNotification: (h) => {
      notifHandler = h;
      return () => {
        if (notifHandler === h) notifHandler = null;
      };
    },
    onUnexpectedExit: () => () => undefined,
    onBlockedInteractiveRequest: () => () => undefined
  };
  return {
    appServer,
    requests,
    emitNotification: (n: any) => notifHandler?.(n)
  };
}

function createFakeAuth(): IAuthTokenService {
  return {
    getUiToken: () => "ui-tok",
    verifyUiToken: () => true,
    getWorkerToken: () => "w-tok",
    issueWorkerToken: () => "w-tok",
    verifyWorkerToken: () => true,
    revokeWorkerToken: () => undefined
  } as unknown as IAuthTokenService;
}

function createFakeWorkspaces(rootDir: string): IWorkspaceManager {
  return {
    detectGitRepoRoot: async () => rootDir,
    resolveRepoRoot: () => rootDir,
    ensureCleanTarget: () => undefined,
    prepareWorkspace: async () => ({ workspacePath: rootDir, branchName: null, worktreePath: null }),
    auditInheritDiff: async () => [],
    mergeWorkspace: async () => ({
      mergedCommitSha: "abc",
      changedFiles: [],
      acceptanceExitCode: 0
    }),
    mergeWorkspacesBatch: async () => ({
      merged: [],
      changedFiles: [],
      acceptanceExitCode: 0
    }),
    cleanupWorkerWorkspace: async () => ({ archiveRef: null, workspaceRemoved: false })
  } as unknown as IWorkspaceManager;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("v0.5.0 optimizations: compact wakeups, post_message piggyback, stall-safe silent park, code-safe mentions, verifier protocol, WAL checkpoint", () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SwarmStore;
  let router: MentionRouter;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    tmpDir = canonicalizePath(fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-v050-")));
    dbPath = path.join(tmpDir, "state-v3.sqlite");
    store = new SwarmStore(dbPath);
    router = new MentionRouter(store);
    store.createSwarm({
      swarmId: "s1",
      cwd: tmpDir,
      repoRoot: tmpDir,
      title: "v050 test",
      bridgeSessionId: "b1",
      coordinatorModel: "gpt-6.2-sol",
      nowMs: 1_000
    });
  });

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
    try {
      store.close();
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("masks fenced code blocks and inline backticks in MentionRouter.extractMentionTokens", () => {
    const tokens = router.extractMentionTokens(
      [
        "Plain @world should wake.",
        "Inline `@interface` and `@all` should NOT wake.",
        "```ts",
        "// @simulation and @#ops inside code block must be ignored",
        "@all",
        "```",
        "After block @verifier should wake."
      ].join("\n")
    );
    expect(tokens.names).toEqual(["world", "verifier"]);
    expect(tokens.channels).toEqual([]);
    expect(tokens.all).toBe(false);
  });

  it("keeps unread contract/decision as 1-line index while collapsing unrelated done/discovery posts into 1 summary line", async () => {
    const w = store.addMember({
      swarmId: "s1",
      logicalName: "world",
      parentInstanceId: "coordinator#1",
      threadId: "thr-world",
      runState: "waiting",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 0
    });

    const contractMsg = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "contract",
      text: "Updated shared lighting contrast ratio to 0.55 hemi / 2.4 sun"
    });
    for (let i = 0; i < 12; i++) {
      store.appendMessage({
        swarmId: "s1",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: i % 2 === 0 ? "done" : "discovery",
        text: `noisy unrelated chatter ${i} ${"x".repeat(150)}`
      });
    }
    const directMention = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "review",
      text: "@world raise B-site ceiling by 0.6m",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@world" }]
    });

    const { appServer, requests } = createFakeAppServer();
    const wakeups = new WakeupScheduler(
      store,
      appServer,
      router,
      { resume: vi.fn(async () => undefined) } as unknown as WorkerTransport,
      () => undefined,
      () => undefined,
      0,
      0,
      60_000,
      60_000
    );
    cleanups.push(() => wakeups.close());

    wakeups.schedule("s1", w.instanceId, 0);
    await waitFor(() => requests.some((r) => r.method === "turn/start"));
    const input = (requests.find((r) => r.method === "turn/start")!.params as { input: Array<{ text: string }> }).input;
    const prompt = input.map((p) => p.text).join("\n");

    // Contract is kept as 1-line index; direct mention is inlined verbatim; 12 unrelated posts collapse into 1 line
    expect(prompt).toContain(`#${contractMsg.seq} [main] (contract) coordinator`);
    expect(prompt).toContain(`#${directMention.seq} [main] (review) coordinator: @world raise B-site ceiling by 0.6m`);
    expect(prompt).toContain("[+12 other unread board post(s) (#2..#13); call read_board{since:0} if needed]");
    expect(prompt).not.toContain("noisy unrelated chatter");
    expect(prompt).toContain("end your turn silently without posting a courtesy reply");
  });

  it("piggybacks unread mid-turn @mentions on worker post_message and prevents echo wakeup on turn/completed", async () => {
    const { appServer, requests, emitNotification } = createFakeAppServer();
    const lifecycle = new LifecycleManager({
      store,
      appServer,
      auth: createFakeAuth(),
      router,
      workspaces: createFakeWorkspaces(tmpDir),
      getDaemonBaseUrl: () => "",
      swarmHome: tmpDir,
      wakeupDebounceMs: 0,
      wakeupMaxDelayMs: 0,
      batchTurnStaggerMs: 0
    });
    cleanups.push(() => lifecycle.shutdown());

    const coordCaller: CallerContext = {
      role: "coordinator",
      bridgeSessionId: "b1",
      codexThreadId: null,
      cwd: tmpDir
    };
    const addOut = await lifecycle.handleSwarmTool(coordCaller, {
      action: "add",
      name: "world",
      brief: "@world build map",
      workspace: "inherit"
    });
    if (!("status" in addOut) || addOut.status !== "added") throw new Error("expected added");
    const workerMember = store.getMemberByInstanceId("s1", addOut.added[0]!.instance_id)!;
    const wCaller: CallerContext = {
      role: "worker",
      swarmId: "s1",
      instanceId: workerMember.instanceId,
      logicalName: workerMember.logicalName,
      generation: workerMember.generation,
      parentInstanceId: "coordinator#1"
    };

    // Simulate a queued @world mention arriving mid-turn
    const midTurnQ = await lifecycle.handlePostMessage(coordCaller, {
      kind: "question",
      text: "@world confirm B-site nav node name"
    });
    expect(midTurnQ.queued_targets).toEqual(["world"]);

    // Worker posts [done] while still in its active turn -> receives midTurnQ in unread_mentions!
    const workerPost = await lifecycle.handlePostMessage(wCaller, {
      kind: "done",
      text: "@coordinator [done] map complete"
    });
    expect(workerPost.unread_mentions).toHaveLength(1);
    expect(workerPost.unread_mentions![0]!.seq).toBe(midTurnQ.seq);
    expect(workerPost.unread_mentions![0]!.text).toContain("confirm B-site nav node name");

    const turnsBeforeComplete = requests.filter((r) => r.method === "turn/start").length;

    // Worker finishes turn -> must NOT trigger a redundant echo wakeup for midTurnQ!
    emitNotification({
      method: "turn/completed",
      params: {
        threadId: workerMember.threadId!,
        turn: { id: workerMember.activeTurnId!, status: "completed", error: null }
      }
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(requests.filter((r) => r.method === "turn/start")).toHaveLength(turnsBeforeComplete);

    // A NEW mention after workerPost STILL wakes the worker normally
    await lifecycle.handlePostMessage(coordCaller, {
      kind: "review",
      text: "@world post-turn follow-up"
    });
    await waitFor(
      () => requests.filter((r) => r.method === "turn/start").length === turnsBeforeComplete + 1
    );
  });

  it("allows silent parking on delivered [done] mentions without false DeterministicMonitor [stall] alerts", async () => {
    const w = store.addMember({
      swarmId: "s1",
      logicalName: "interface",
      parentInstanceId: "coordinator#1",
      threadId: "thr-interface",
      runState: "waiting",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 0
    });

    // Verifier posts a [done] confirmation mentioning @interface, and it is delivered (lastDeliveredSeq = doneMsg.seq)
    const doneMsg = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "verifier#1",
      senderName: "verifier",
      kind: "done",
      text: "@interface [done] #43 verified passing",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@interface" }],
      nowMs: 2_000
    });
    store.updateMemberRuntime("s1", w.instanceId, {
      lastDeliveredSeq: doneMsg.seq
    });
    store.updateMemberRuntime("s1", "coordinator#1", {
      lastReadSeq: doneMsg.seq
    });

    const systemPosts: string[] = [];
    const monitor = new DeterministicMonitor({
      store,
      orchestrator: {
        postSystemMessage: async (_swarmId: string, text: string) => {
          systemPosts.push(text);
          return {} as any;
        }
      } as any,
      quietThresholdMs: 1_000
    });
    await monitor.runScanOnce(50_000);
    expect(systemPosts).toHaveLength(0);

    // By contrast, a delivered but unanswered [review] STILL triggers [stall]
    const reviewMsg = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "verifier#1",
      senderName: "verifier",
      kind: "review",
      text: "@interface fix HUD overlap at 1280x720",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@interface" }],
      nowMs: 55_000
    });
    store.updateMemberRuntime("s1", w.instanceId, { lastDeliveredSeq: reviewMsg.seq });
    store.updateMemberRuntime("s1", "coordinator#1", { lastReadSeq: reviewMsg.seq });

    await monitor.runScanOnce(120_000);
    expect(systemPosts).toHaveLength(1);
    expect(systemPosts[0]).toContain("[stall]");
    expect(systemPosts[0]).toContain("@interface");
  });

  it("injects Adversarial Verifier Protocol in user[1] header for verifier roles while keeping dev[1] byte-identical across all workers", () => {
    const devAuthor = buildWorkerDeveloperInstructions();
    const devVerifier = buildWorkerDeveloperInstructions();
    expect(devAuthor).toBe(devVerifier);

    const authorHeader = buildWorkerAssignmentHeader({
      briefSeq: 2,
      logicalName: "world",
      instanceId: "world#1",
      parentName: "coordinator",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      sandboxMode: "workspace-write",
      ownedPaths: ["src/world/**"],
      channels: ["main"]
    });
    const verifierHeader = buildWorkerAssignmentHeader({
      briefSeq: 10,
      logicalName: "verifier",
      instanceId: "verifier#1",
      parentName: "coordinator",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      sandboxMode: "read-only",
      ownedPaths: [],
      channels: ["main"]
    });

    expect(authorHeader).not.toContain("Adversarial Verifier Protocol");
    expect(verifierHeader).toContain("Adversarial Verifier Protocol");
    expect(verifierHeader).toContain("Mandatory Top-3 Defect Gate");
  });

  it("checkpoints SQLite WAL immediately when coordinator closes swarm with unaddressed [done]", async () => {
    const { appServer } = createFakeAppServer();
    const lifecycle = new LifecycleManager({
      store,
      appServer,
      auth: createFakeAuth(),
      router,
      workspaces: createFakeWorkspaces(tmpDir),
      getDaemonBaseUrl: () => "",
      swarmHome: tmpDir
    });
    cleanups.push(() => lifecycle.shutdown());

    const coordCaller: CallerContext = {
      role: "coordinator",
      bridgeSessionId: "b1",
      codexThreadId: null,
      cwd: tmpDir
    };
    for (let i = 0; i < 20; i++) {
      await lifecycle.handlePostMessage(coordCaller, {
        kind: "discovery",
        text: `payload-${i}-${"P".repeat(2000)}`
      });
    }
    await lifecycle.handlePostMessage(coordCaller, {
      kind: "done",
      text: "[done] all work finished"
    });

    expect(store.getSwarm("s1")!.status).toBe("COMPLETED");
    const walPath = `${dbPath}-wal`;
    const walSize = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    expect(walSize).toBe(0);
    expect(fs.statSync(dbPath).size).toBeGreaterThan(4096);
  });

  it("deduplicates coordinator history reads across parallel batch fork spawns and avoids sticky skill cache failure", async () => {
    const { WorkerTransport } = await import("../../src/engine/worker-transport.js");
    let threadReadCalls = 0;
    let skillsCalls = 0;
    let threadSeq = 0;
    const fakeServer: IAppServerClient = {
      start: async () => undefined,
      close: async () => undefined,
      isConnected: () => true,
      request: async <TResponse = unknown>(method: string, params?: unknown): Promise<TResponse> => {
        if (method === "config/read") return { config: {} } as TResponse;
        if (method === "thread/turns/list") return { data: [] } as TResponse;
        if (method === "thread/read") {
          threadReadCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          return {
            thread: {
              turns: [
                {
                  status: "inProgress",
                  items: [{ type: "userMessage", content: [{ type: "text", text: "完整中文任务需求" }] }]
                }
              ]
            }
          } as TResponse;
        }
        if (method === "thread/start" || method === "thread/fork") {
          threadSeq += 1;
          return { thread: { id: `w-thr-${threadSeq}`, attachedToThreadId: (params as { threadId?: string })?.threadId } } as TResponse;
        }
        if (method === "thread/inject_items") return {} as TResponse;
        if (method === "skills/list") {
          skillsCalls += 1;
          if (skillsCalls === 1) throw new Error("transient rpc error");
          return {
            data: [{ skills: [{ name: "playwright", path: "/skills/playwright/SKILL.md" }] }]
          } as TResponse;
        }
        return {} as TResponse;
      },
      onNotification: () => () => undefined,
      onUnexpectedExit: () => () => undefined,
      onBlockedInteractiveRequest: () => () => undefined
    };

    const transport = new WorkerTransport(fakeServer, store, async () => "coord-thr-1");
    const swarm = store.getSwarm("s1")!;
    const makeMember = (name: string): MemberRecord =>
      store.addMember({
        swarmId: "s1",
        logicalName: name,
        parentInstanceId: "coordinator#1",
        threadId: null,
        runState: "waiting",
        model: "gpt-6.2-sol",
        sandboxMode: "workspace-write",
        workspaceMode: "inherit",
        workspacePath: tmpDir
      });

    await Promise.all(
      ["a", "b", "c"].map((n) =>
        transport.spawnOrFork({
          swarm,
          forkSource: "coordinator",
          cwd: tmpDir,
          model: "gpt-6.2-sol",
          modelProvider: null,
          sandbox: "workspace-write",
          developerInstructions: buildWorkerDeveloperInstructions(),
          member: makeMember(n)
        })
      )
    );
    // All 3 parallel siblings shared ONE coordinator history load!
    expect(threadReadCalls).toBe(1);

    // First skills/list fails transiently -> returns [], does NOT stickily poison cache; second call succeeds!
    const firstSkills = await transport.resolveSkillInputs(tmpDir, ["playwright"]);
    expect(firstSkills).toEqual([]);
    const secondSkills = await transport.resolveSkillInputs(tmpDir, ["playwright"]);
    expect(secondSkills).toEqual([{ type: "skill", name: "playwright", path: "/skills/playwright/SKILL.md" }]);
    expect(skillsCalls).toBe(2);
  });
});
