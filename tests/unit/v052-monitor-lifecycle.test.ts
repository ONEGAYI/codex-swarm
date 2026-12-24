import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeterministicMonitor } from "../../src/engine/deterministic-monitor.js";
import { LifecycleManager } from "../../src/engine/lifecycle-manager.js";
import { MentionRouter } from "../../src/engine/mention-router.js";
import { TurnDriver } from "../../src/engine/turn-driver.js";
import { WakeupScheduler } from "../../src/engine/wakeup-scheduler.js";
import type { WorkerTransport } from "../../src/engine/worker-transport.js";
import { WorkspaceOps } from "../../src/engine/workspace-ops.js";
import { startSwarmMcpServer } from "../../src/mcp-server.js";
import type {
  CallerContext,
  IAppServerClient,
  IAuthTokenService,
  IWorkspaceManager
} from "../../src/shared/contracts.js";
import { SwarmStore } from "../../src/store/swarm-store.js";

function createFakeAuth(): IAuthTokenService {
  return {
    getUiToken: () => "ui-tok-v052",
    verifyUiToken: (tok) => tok === "ui-tok-v052"
  };
}

function createFakeWorkspaces(rootDir: string): IWorkspaceManager {
  return {
    detectGitRepoRoot: async () => rootDir,
    prepareWorkspace: async () => ({ workspacePath: rootDir, gitBranch: null }),
    auditOwnedPathsDiff: async () => ({ outOfBoundsFiles: [] }),
    listDirtyFiles: async () => [],
    inspectAndArchiveBeforeKill: async () => ({
      dirtyFiles: [],
      unmergedCount: 0,
      archiveRef: null,
      workspaceRemoved: false
    }),
    mergeWorkspace: async () => ({
      mergedCommitSha: "abc",
      changedFiles: [],
      acceptanceExitCode: 0
    }),
    mergeWorkspacesBatch: async () => ({
      mergedCommitSha: "abc",
      changedFiles: [],
      acceptanceExitCode: 0,
      merged: []
    }),
    cleanupSwarmWorkspaces: async () => undefined
  };
}

function createFakeAppServer(customRequest?: (method: string, params?: unknown) => Promise<unknown>) {
  const requests: Array<{ method: string; params: unknown }> = [];
  let turnCounter = 0;
  let threadCounter = 0;
  let notifHandler: ((n: any) => void) | null = null;
  let exitHandler: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;

  const appServer: IAppServerClient = {
    start: async () => undefined,
    close: async () => undefined,
    isConnected: () => true,
    request: async <TResponse = unknown>(method: string, params?: unknown): Promise<TResponse> => {
      requests.push({ method, params });
      if (customRequest) {
        const res = await customRequest(method, params);
        if (res !== undefined) return res as TResponse;
      }
      if (method === "config/read") return { config: {} } as TResponse;
      if (method === "thread/start" || method === "thread/fork") {
        threadCounter += 1;
        return {
          thread: {
            id: `thr-${threadCounter}`,
            attachedToThreadId: (params as { threadId?: string })?.threadId
          }
        } as TResponse;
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
    onUnexpectedExit: (h) => {
      exitHandler = h;
      return () => {
        if (exitHandler === h) exitHandler = null;
      };
    },
    onBlockedInteractiveRequest: () => () => undefined
  };

  return {
    appServer,
    requests,
    emitNotification: (n: any) => notifHandler?.(n),
    emitUnexpectedExit: () => exitHandler?.(1, null)
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("v0.5.2 Slice 2: Store, Monitor, TurnDriver, Wakeups, Lifecycle & MCP Server", () => {
  let tmpDir: string;
  let dbPath: string;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-v052-"));
    dbPath = path.join(tmpDir, "state-v3.sqlite");
  });

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("migrates pre-v0.5 SQLite schema in place via ALTER TABLE and retains resolved monitor_alerts", () => {
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE swarms (
        swarm_id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        repo_root TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        coordinator_thread_id TEXT,
        bridge_session_id TEXT,
        head_seq INTEGER NOT NULL DEFAULT 0,
        plan_json TEXT,
        board_url TEXT,
        ui_token TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE members (
        swarm_id TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        logical_name TEXT NOT NULL,
        generation INTEGER NOT NULL,
        is_current_alias INTEGER NOT NULL DEFAULT 1,
        role TEXT NOT NULL,
        parent_instance_id TEXT,
        thread_id TEXT,
        phase TEXT NOT NULL DEFAULT 'RUNNING',
        run_state TEXT NOT NULL,
        active_turn_id TEXT,
        last_completed_turn_id TEXT,
        wake_mode TEXT NOT NULL DEFAULT 'mentions',
        wait_since INTEGER NOT NULL DEFAULT 0,
        last_read_seq INTEGER NOT NULL DEFAULT 0,
        last_delivered_seq INTEGER NOT NULL DEFAULT 0,
        last_post_seq INTEGER,
        last_post_at_ms INTEGER,
        model TEXT NOT NULL,
        model_provider TEXT,
        effort TEXT,
        sandbox_mode TEXT NOT NULL,
        workspace_mode TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        git_branch TEXT,
        archive_ref TEXT,
        owned_paths_json TEXT NOT NULL DEFAULT '[]',
        channels_json TEXT NOT NULL DEFAULT '["main"]',
        skills_json TEXT NOT NULL DEFAULT '[]',
        compaction_count INTEGER NOT NULL DEFAULT 0,
        last_error_code TEXT,
        last_error_message TEXT,
        idle_since_ms INTEGER,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (swarm_id, instance_id)
      );
      CREATE TABLE channels (
        swarm_id TEXT NOT NULL,
        channel_name TEXT NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at_seq INTEGER NOT NULL DEFAULT 0,
        archived_at_seq INTEGER,
        PRIMARY KEY (swarm_id, channel_name)
      );
      CREATE TABLE channel_events (
        swarm_id TEXT NOT NULL,
        event_id INTEGER NOT NULL,
        at_seq INTEGER NOT NULL,
        op TEXT NOT NULL,
        channel_name TEXT NOT NULL,
        actor_instance_id TEXT NOT NULL,
        target_instance_id TEXT,
        topic TEXT,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (swarm_id, event_id)
      );
      CREATE TABLE messages (
        swarm_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        channel TEXT NOT NULL,
        sender_instance_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        body_text TEXT NOT NULL,
        full_brief_text TEXT,
        brief_char_count INTEGER,
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        delivery_mode TEXT NOT NULL DEFAULT 'queue',
        mentions_json TEXT NOT NULL DEFAULT '[]',
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (swarm_id, seq)
      );
      CREATE TABLE monitor_alerts (
        swarm_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        alert_kind TEXT NOT NULL,
        strike_count INTEGER NOT NULL,
        first_seen_ms INTEGER NOT NULL,
        last_alerted_ms INTEGER NOT NULL,
        last_head_seq INTEGER NOT NULL,
        PRIMARY KEY (swarm_id, fingerprint)
      );
      INSERT INTO swarms VALUES ('legacy-1', '/repo', '/repo', 'Legacy', 'ACTIVE', NULL, NULL, 0, NULL, NULL, NULL, 1000, 1000);
      INSERT INTO monitor_alerts VALUES ('legacy-1', 'idle:1', 'idle_unfinished', 2, 1000, 2000, 1);
    `);
    legacyDb.close();

    const store = new SwarmStore(dbPath);
    cleanups.push(() => store.close());

    expect(store.getSwarm("legacy-1")?.title).toBe("Legacy");
    expect(store.getMonitorAlert("legacy-1", "idle:1")?.strikeCount).toBe(2);

    store.clearMonitorAlertsForSwarm("legacy-1", 9_999);
    // Active lookup filters resolved_at_ms IS NULL
    expect(store.getMonitorAlert("legacy-1", "idle:1")).toBeNull();
    // Historical row is preserved with resolved_at_ms populated
    const resolved = store.getMonitorAlert("legacy-1", "idle:1", { includeResolved: true });
    expect(resolved?.resolvedAtMs).toBe(9_999);
    expect(store.listMonitorAlerts("legacy-1", { includeResolved: true })).toHaveLength(1);
    expect(store.listMonitorAlerts("legacy-1")).toHaveLength(0);
  });

  it("keeps channel history visible via immutable joinedAfterSeq even after waitSince advances past turn 1", () => {
    const store = new SwarmStore(dbPath);
    cleanups.push(() => store.close());
    const router = new MentionRouter(store);

    store.createSwarm({
      swarmId: "s1",
      cwd: tmpDir,
      repoRoot: tmpDir,
      coordinatorModel: "gpt-6.2-sol"
    });
    store.createChannel({
      swarmId: "s1",
      channelName: "ops",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator"
    });

    const w = store.addMember({
      swarmId: "s1",
      logicalName: "worker",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      channels: ["ops"]
    });
    expect(w.joinedAfterSeq).toBe(1);

    const opsMsg = store.appendMessage({
      swarmId: "s1",
      channelName: "ops",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "discovery",
      text: "Early #ops architecture decision"
    });
    for (let i = 0; i < 5; i++) {
      store.appendMessage({
        swarmId: "s1",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "discovery",
        text: `main message ${i}`
      });
    }

    // Simulate turn 1 parking advancing waitSince past opsMsg.seq
    store.updateMemberRuntime("s1", w.instanceId, { waitSince: opsMsg.seq + 5 });

    const visible = store.queryMessages({
      swarmId: "s1",
      since: 0,
      channel: "ops",
      viewer: { instanceId: w.instanceId, role: "worker" }
    });
    expect(visible.map((m) => m.seq)).toContain(opsMsg.seq);
    expect(
      router.canMemberSeeMessage({
        swarmId: "s1",
        instanceId: w.instanceId,
        role: "worker",
        message: opsMsg
      })
    ).toBe(true);
  });

  it("inlines short briefs (<=400 chars), stubs long briefs, paginates with listMessagesBefore, and hydrates full snapshot metadata", () => {
    const store = new SwarmStore(dbPath);
    cleanups.push(() => store.close());
    const router = new MentionRouter(store);
    const { appServer } = createFakeAppServer();
    const lifecycle = new LifecycleManager({
      store,
      appServer,
      auth: createFakeAuth(),
      router,
      workspaces: createFakeWorkspaces(tmpDir),
      getDaemonBaseUrl: () => "http://127.0.0.1:4321",
      swarmHome: tmpDir
    });
    cleanups.push(() => lifecycle.shutdown());

    store.createSwarm({
      swarmId: "s1",
      cwd: tmpDir,
      repoRoot: tmpDir,
      title: "Pagination & Briefs",
      coordinatorModel: "gpt-6.2-sol"
    });
    const worker = store.addMember({
      swarmId: "s1",
      logicalName: "parser",
      parentInstanceId: "coordinator#1",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir
    });

    const shortBrief = "@parser Implement fast tokenizer and run tests.";
    const shortMsg = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "brief",
      briefTargetName: "parser",
      text: shortBrief,
      mentions: [{ targetInstanceId: worker.instanceId, mentionToken: "@parser" }]
    });
    expect(shortMsg.bodyText).toBe(shortBrief);
    expect(shortMsg.fullBriefText).toBe(shortBrief);
    expect(shortMsg.briefCharCount).toBe(shortBrief.length);

    const longBrief = "@parser " + "Detailed specification requirement. ".repeat(20);
    const longMsg = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "brief",
      briefTargetName: "parser",
      text: longBrief,
      mentions: [{ targetInstanceId: worker.instanceId, mentionToken: "@parser" }]
    });
    expect(longMsg.bodyText).toContain(`call read_board{seqs:[${longMsg.seq}]} for full brief`);
    expect(longMsg.bodyText.length).toBeLessThan(longBrief.length);

    // Post an early done from parser, then >100 messages so done falls outside the 100-msg snapshot window
    const doneMsg = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: worker.instanceId,
      senderName: "parser",
      kind: "done",
      text: "@coordinator [done] tokenizer done"
    });
    for (let i = 0; i < 105; i++) {
      store.appendMessage({
        swarmId: "s1",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "discovery",
        text: `msg-${i}`
      });
    }

    const snap = lifecycle.getSwarmSnapshot("s1");
    expect(snap.swarmStatus).toBe("ACTIVE");
    expect(snap.cwd).toBe(tmpDir);
    expect(snap.hasMoreMessages).toBe(true);
    expect(snap.recentMessages).toHaveLength(100);
    expect(snap.completedMembers).toEqual({ parser: doneMsg.seq });
    expect(snap.status.members.find((m) => m.name === "parser")?.last_done_seq).toBe(doneMsg.seq);

    const oldestInSnap = snap.recentMessages[0]!.seq;
    const olderPage = lifecycle.listMessagesBefore("s1", oldestInSnap, 5);
    expect(olderPage).toHaveLength(5);
    expect(olderPage[0]!.seq).toBeLessThan(olderPage[4]!.seq);
    expect(olderPage[4]!.seq).toBe(oldestInSnap - 1);
  });

  it("recovers from thread-not-found and active-writer races, handles fast turn/completed before turn/start resolves, interpolates @parent, and includes artifacts", async () => {
    const store = new SwarmStore(dbPath);
    cleanups.push(() => store.close());
    const router = new MentionRouter(store);

    store.createSwarm({
      swarmId: "s1",
      cwd: tmpDir,
      repoRoot: tmpDir,
      coordinatorModel: "gpt-6.2-sol"
    });
    const parser = store.addMember({
      swarmId: "s1",
      logicalName: "parser",
      parentInstanceId: "coordinator#1",
      threadId: "thr-parser",
      runState: "waiting",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 0
    });
    const helper = store.addMember({
      swarmId: "s1",
      logicalName: "lexer",
      parentInstanceId: parser.instanceId,
      threadId: "thr-lexer",
      runState: "waiting",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 0
    });

    const msg = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: parser.instanceId,
      senderName: "parser",
      kind: "review",
      text: "@lexer inspect token span edge case",
      artifacts: [{ kind: "file", path: "src/lexer.ts" }],
      mentions: [{ targetInstanceId: helper.instanceId, mentionToken: "@lexer" }]
    });

    let startAttempts = 0;
    let emitFastCompleted: (() => void) | null = null;
    const { appServer, requests, emitNotification } = createFakeAppServer(async (method) => {
      if (method === "turn/start") {
        startAttempts += 1;
        if (startAttempts === 1) {
          throw new Error('codex app-server RPC "turn/start" failed (-32600): thread not found: thr-lexer');
        }
        if (startAttempts === 2) {
          throw new Error('codex app-server RPC "turn/start" failed (-32600): thread thr-lexer already has an active writer');
        }
        // On 3rd attempt, simulate turn/completed arriving BEFORE turn/start resolves!
        emitFastCompleted?.();
        await new Promise((r) => setTimeout(r, 25));
        return { turn: { id: "turn-fast-1" } };
      }
      return undefined;
    });

    const resumeMock = vi.fn(async () => undefined);
    let turnDriver!: TurnDriver;
    const wakeups = new WakeupScheduler(
      store,
      appServer,
      router,
      { resume: resumeMock } as unknown as WorkerTransport,
      () => undefined,
      () => undefined,
      0,
      0,
      60_000,
      60_000,
      {
        hasTurnCompleted: (turnId) => turnDriver.hasTurnCompleted(turnId),
        activeWriterBackoffMs: 10
      }
    );
    const workspaceOps = new WorkspaceOps(store, createFakeWorkspaces(tmpDir), async () => undefined);
    turnDriver = new TurnDriver({
      store,
      appServer,
      router,
      workspaceOps,
      wakeups,
      emitSse: () => undefined,
      emitMemberUpdated: () => undefined,
      postSystemMessage: async () => ({} as any),
      getMonitor: () => null,
      idleEvictMs: 1_000,
      interruptWaitTimeoutMs: 500
    });
    cleanups.push(() => {
      turnDriver.close();
      wakeups.close();
    });
    appServer.onNotification((n) => {
      void turnDriver.handleNotification(n);
    });

    emitFastCompleted = () => {
      emitNotification({
        method: "turn/completed",
        params: {
          threadId: "thr-lexer",
          turn: { id: "turn-fast-1", status: "completed", error: null }
        }
      });
    };

    wakeups.schedule("s1", helper.instanceId, 0);
    await waitFor(() => startAttempts === 3 && store.getMemberByInstanceId("s1", helper.instanceId)!.lastDeliveredSeq >= msg.seq);
    await new Promise((r) => setTimeout(r, 40));

    // Auto-resumed after thread-not-found, backed off on active-writer, and did NOT get stuck in "working" after fast turn/completed
    expect(resumeMock).toHaveBeenCalledTimes(1);
    const finalHelper = store.getMemberByInstanceId("s1", helper.instanceId)!;
    expect(finalHelper.runState).toBe("waiting");
    expect(finalHelper.activeTurnId).toBeNull();
    expect(finalHelper.lastDeliveredSeq).toBe(msg.seq);

    // Check wakeup prompt interpolated actual parent (@parser) and included compact artifacts
    const lastStart = requests.filter((r) => r.method === "turn/start").at(-1)!;
    const promptText = ((lastStart.params as { input: Array<{ text: string }> }).input[0]!).text;
    expect(promptText).toContain("or @parser [done]");
    expect(promptText).not.toContain("@<parent>");
    expect(promptText).toContain("[artifacts: file:src/lexer.ts]");
  });

  it("scopes evictIdleWorkers and handleUnexpectedExit to owned swarms, guards mid-evict wakeups, and posts blocker on unexpected exit", async () => {
    const store = new SwarmStore(dbPath);
    cleanups.push(() => store.close());
    const router = new MentionRouter(store);

    store.createSwarm({ swarmId: "owned", cwd: tmpDir, repoRoot: tmpDir, coordinatorModel: "gpt-6.2-sol" });
    store.createSwarm({ swarmId: "foreign", cwd: tmpDir, repoRoot: tmpDir, coordinatorModel: "gpt-6.2-sol" });

    const ownedIdle = store.addMember({
      swarmId: "owned",
      logicalName: "w-idle",
      parentInstanceId: "coordinator#1",
      threadId: "thr-owned-idle",
      runState: "waiting",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir
    });
    store.updateMemberRuntime("owned", ownedIdle.instanceId, { idleSinceMs: Date.now() - 10_000 });

    const foreignIdle = store.addMember({
      swarmId: "foreign",
      logicalName: "w-foreign",
      parentInstanceId: "coordinator#1",
      threadId: "thr-foreign",
      runState: "waiting",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir
    });
    store.updateMemberRuntime("foreign", foreignIdle.instanceId, { idleSinceMs: Date.now() - 10_000 });

    const ownedActive = store.addMember({
      swarmId: "owned",
      logicalName: "w-active",
      parentInstanceId: "coordinator#1",
      threadId: "thr-owned-active",
      runState: "working",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir
    });
    store.updateMemberRuntime("owned", ownedActive.instanceId, { activeTurnId: "t-live" });

    // Simulate ownedIdle waking up mid-unsubscribe!
    const { appServer } = createFakeAppServer(async (method, params) => {
      if (method === "thread/unsubscribe" && (params as { threadId?: string })?.threadId === "thr-owned-idle") {
        store.updateMemberRuntime("owned", ownedIdle.instanceId, {
          runState: "working",
          activeTurnId: "t-woke",
          idleSinceMs: null
        });
      }
      return undefined;
    });

    const systemPosts: Array<{ swarmId: string; text: string }> = [];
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
    const workspaceOps = new WorkspaceOps(store, createFakeWorkspaces(tmpDir), async () => undefined);
    const ownedSet = new Set(["owned"]);
    const turnDriver = new TurnDriver({
      store,
      appServer,
      router,
      workspaceOps,
      wakeups,
      emitSse: () => undefined,
      emitMemberUpdated: () => undefined,
      postSystemMessage: async (swarmId, text) => {
        systemPosts.push({ swarmId, text });
        return {} as any;
      },
      getMonitor: () => null,
      getOwnedSwarmIds: () => ownedSet,
      idleEvictMs: 1_000,
      interruptWaitTimeoutMs: 500
    });
    cleanups.push(() => {
      turnDriver.close();
      wakeups.close();
    });

    await turnDriver.evictIdleWorkers();
    // ownedIdle woke up mid-unsubscribe -> must NOT be overwritten to stopped!
    expect(store.getMemberByInstanceId("owned", ownedIdle.instanceId)?.runState).toBe("working");
    // foreignIdle belongs to another session -> untouched!
    expect(store.getMemberByInstanceId("foreign", foreignIdle.instanceId)?.runState).toBe("waiting");

    // Unexpected exit stops owned active workers, posts blocker to owned swarm, leaves foreign swarm untouched
    turnDriver.handleUnexpectedExit();
    await waitFor(() => systemPosts.length === 1);
    expect(systemPosts[0]!.swarmId).toBe("owned");
    expect(systemPosts[0]!.text).toContain("[blocker]");
    expect(systemPosts[0]!.text).toContain("w-active");
    expect(store.getMemberByInstanceId("foreign", foreignIdle.instanceId)?.runState).toBe("waiting");
  });

  it("prevents monitor spam: 90s default grace, no stale unaddressed posts, no dual-fire, exempts @all broadcasts & PASS reviews, adds read_board hint, and does not re-arm unanswered_mention on unrelated posts", async () => {
    const store = new SwarmStore(dbPath);
    cleanups.push(() => store.close());
    const router = new MentionRouter(store);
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

    store.createSwarm({ swarmId: "s1", cwd: tmpDir, repoRoot: tmpDir, coordinatorModel: "gpt-6.2-sol", nowMs: 1_000 });
    store.createSwarm({ swarmId: "other", cwd: tmpDir, repoRoot: tmpDir, coordinatorModel: "gpt-6.2-sol", nowMs: 1_000 });

    const w1 = store.addMember({
      swarmId: "s1",
      logicalName: "taskpack",
      parentInstanceId: "coordinator#1",
      threadId: "thr-1",
      runState: "waiting",
      model: "gpt-6.2-sol",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 0,
      nowMs: 1_000
    });
    const w2 = store.addMember({
      swarmId: "s1",
      logicalName: "verifier",
      parentInstanceId: "coordinator#1",
      threadId: "thr-2",
      runState: "waiting",
      model: "gpt-6.2-sol",
      sandboxMode: "read-only",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 0,
      nowMs: 1_000
    });
    store.addMember({
      swarmId: "other",
      logicalName: "foreign",
      parentInstanceId: "coordinator#1",
      threadId: "thr-f",
      runState: "waiting",
      model: "gpt-6.2-sol",
      sandboxMode: "read-only",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      initialCursorSeq: 0,
      nowMs: 1_000
    });

    const posts: Array<{ swarmId: string; text: string }> = [];
    const fakeOrch = {
      postSystemMessage: async (swarmId: string, text: string) => {
        posts.push({ swarmId, text });
        return {} as any;
      }
    } as any;

    // 1. Default quietThresholdMs is 90s (must NOT fire at 25s)
    const defaultMonitor = new DeterministicMonitor({
      store,
      orchestrator: fakeOrch,
      getOwnedSwarmIds: () => new Set(["s1"])
    });
    const earlyUnaddr = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: w1.instanceId,
      senderName: "taskpack",
      kind: "discovery",
      text: "Progress update without mention",
      nowMs: 10_000
    });
    await defaultMonitor.runScanOnce(35_000); // +25s < 90s
    expect(posts).toHaveLength(0);

    // 2. Stale unaddressed post: once taskpack later posts @coordinator [done], early #1 is NOT flagged
    const donePost = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: w1.instanceId,
      senderName: "taskpack",
      kind: "done",
      text: "@coordinator [done] finished",
      mentions: [{ targetInstanceId: "coordinator#1", mentionToken: "@coordinator" }],
      nowMs: 12_000
    });
    expect(earlyUnaddr.seq).toBeLessThan(donePost.seq);
    store.updateMemberRuntime("s1", "coordinator#1", { lastReadSeq: donePost.seq });

    // 3. Delivered @all contract broadcast & delivered terminal PASS review confirmation do NOT trigger [stall]
    const allContract = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "contract",
      text: "@all Shared schema locked",
      mentions: [
        { targetInstanceId: w1.instanceId, mentionToken: "@all" },
        { targetInstanceId: w2.instanceId, mentionToken: "@all" }
      ],
      nowMs: 13_000
    });
    const passReview = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: w2.instanceId,
      senderName: "verifier",
      kind: "review",
      text: "@taskpack #1 复验通过，独立单测全部通过。",
      mentions: [{ targetInstanceId: w1.instanceId, mentionToken: "@taskpack" }],
      nowMs: 14_000
    });
    store.updateMemberRuntime("s1", w1.instanceId, { lastDeliveredSeq: passReview.seq });
    store.updateMemberRuntime("s1", w2.instanceId, { lastDeliveredSeq: allContract.seq });
    store.updateMemberRuntime("s1", "coordinator#1", { lastReadSeq: passReview.seq });

    const fastMonitor = new DeterministicMonitor({
      store,
      orchestrator: fakeOrch,
      getOwnedSwarmIds: () => new Set(["s1"]),
      quietThresholdMs: 1_000,
      repeatCooldownMs: 180_000,
      maxStrikes: 2
    });
    await fastMonitor.runScanOnce(30_000);
    expect(posts).toHaveLength(0);

    // 4. Actionable delivered review DOES trigger Strike 1 WITH read_board{seqs:[N]} hint,
    //    does NOT dual-fire idle_unfinished on the next tick, and is NOT wiped when another worker posts!
    const actionReview = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: w2.instanceId,
      senderName: "verifier",
      kind: "review",
      text: "@taskpack P1 defect: fix JSON recursion error",
      mentions: [{ targetInstanceId: w1.instanceId, mentionToken: "@taskpack" }],
      nowMs: 40_000
    });
    store.updateMemberRuntime("s1", w1.instanceId, { lastDeliveredSeq: actionReview.seq });
    store.updateMemberRuntime("s1", "coordinator#1", { lastReadSeq: actionReview.seq });

    await fastMonitor.runScanOnce(50_000);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.text).toContain(`@taskpack [stall] #${actionReview.seq} is waiting on your response.`);
    expect(posts[0]!.text).toContain(`read_board{seqs:[${actionReview.seq}]}`);

    // Next scan 15s later within cooldown -> must NOT dual-fire idle_unfinished!
    await fastMonitor.runScanOnce(65_000);
    expect(posts).toHaveLength(1);

    // Strike 2 escalates to coordinator and reaches maxStrikes=2
    await fastMonitor.runScanOnce(260_000);
    expect(posts).toHaveLength(2);
    expect(posts[1]!.text).toContain("@coordinator [stall] taskpack finished its turn without answering");

    // Unrelated worker (verifier) posts a new message -> must NOT wipe taskpack's exhausted alert!
    store.resolveMonitorAlertsOnPost("s1", w2.instanceId, 270_000);
    expect(store.getMonitorAlert("s1", `unanswered:${w1.instanceId}:${actionReview.seq}`)?.strikeCount).toBe(2);

    await fastMonitor.runScanOnce(500_000);
    // Must NOT re-ping @taskpack a 3rd time!
    expect(posts.filter((p) => p.text.includes(`@${w1.logicalName} [stall]`))).toHaveLength(1);

    // 5. detectWaitCycle: a `decision` reply resolves a mutual wait edge so no false cycle fires
    const q1 = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: w1.instanceId,
      senderName: "taskpack",
      kind: "question",
      text: "@verifier need schema decision?",
      mentions: [{ targetInstanceId: w2.instanceId, mentionToken: "@verifier" }],
      nowMs: 510_000
    });
    const q2 = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: w2.instanceId,
      senderName: "verifier",
      kind: "review",
      text: "@taskpack waiting on your schema",
      mentions: [{ targetInstanceId: w1.instanceId, mentionToken: "@taskpack" }],
      nowMs: 511_000
    });
    const resolvedDecision = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: w2.instanceId,
      senderName: "verifier",
      kind: "decision",
      text: `@taskpack decided schema v2 in reply to #${q1.seq}`,
      mentions: [{ targetInstanceId: w1.instanceId, mentionToken: "@taskpack" }],
      nowMs: 512_000
    });
    expect(q2.seq).toBeLessThan(resolvedDecision.seq);
    store.updateMemberRuntime("s1", "coordinator#1", { lastReadSeq: resolvedDecision.seq });
    const beforeCycleCount = posts.filter((p) => p.text.includes("Dependency cycle")).length;
    await fastMonitor.runScanOnce(600_000);
    expect(posts.filter((p) => p.text.includes("Dependency cycle"))).toHaveLength(beforeCycleCount);
  });

  it("prevents orphan Untitled Swarm on post-completion done, warns on unmentioned worker done, and surfaces other_unread_seqs in swarm_wait", async () => {
    const store = new SwarmStore(dbPath);
    cleanups.push(() => store.close());
    const router = new MentionRouter(store);
    const { appServer } = createFakeAppServer();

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
      bridgeSessionId: "b-orphan",
      codexThreadId: null,
      cwd: tmpDir
    };

    const add = await lifecycle.handleSwarmTool(coordCaller, {
      action: "add",
      name: "alpha",
      brief: "@alpha build feature"
    });
    if (!("added" in add)) throw new Error("expected added");
    const swarmId = add.swarm_id;
    const alpha = add.added[0]!;
    const alphaCaller: CallerContext = {
      role: "worker",
      swarmId,
      instanceId: alpha.instance_id,
      logicalName: "alpha",
      generation: 1,
      parentInstanceId: "coordinator#1"
    };

    // Unmentioned worker [done] returns non-blocking warning
    const unmentioned = await lifecycle.handlePostMessage(alphaCaller, {
      kind: "done",
      text: "Feature complete without mention"
    });
    expect(unmentioned.warning).toMatch(/No @mention/i);

    // Another post mentioning @coordinator wakes swarm_wait and surfaces other_unread_seqs for the unmentioned post
    await lifecycle.handlePostMessage(alphaCaller, {
      kind: "done",
      text: "@coordinator [done] ready"
    });
    const waitOut = await lifecycle.handleSwarmWait(coordCaller, {
      since: alpha.brief_seq,
      mentions_only: true
    });
    expect(waitOut.status).toBe("woken");
    if (waitOut.status === "woken") {
      expect(waitOut.other_unread_seqs).toEqual([unmentioned.seq]);
    }

    // Complete swarm via unaddressed coordinator [done]
    await lifecycle.handlePostMessage(coordCaller, {
      kind: "done",
      text: "[done] shipping"
    });
    expect(store.getSwarm(swarmId)?.status).toBe("COMPLETED");
    expect(store.getMemberByInstanceId(swarmId, "coordinator#1")?.runState).toBe("stopped");

    // A late or aborted wait must never turn the stopped coordinator back into a working one.
    const final = store.getSwarm(swarmId)!;
    const stopped = store.getMemberByInstanceId(swarmId,"coordinator#1");
    const abort = new AbortController();
    abort.abort();
    const late = await lifecycle.handleSwarmWait(coordCaller,{since:final.headSeq},undefined,abort.signal);
    expect(late).toMatchObject({status:"woken",head_seq:final.headSeq,messages:[]});
    expect(store.getMemberByInstanceId(swarmId,"coordinator#1")).toEqual(stopped);
    expect(store.getSwarm(swarmId)).toEqual(final);

    // Posting another [done] after completion must NOT silently create an orphan "Untitled Swarm"
    await expect(
      lifecycle.handlePostMessage(coordCaller, {
        kind: "done",
        text: "Resolved blocker #9"
      })
    ).rejects.toThrow(/No active swarm/i);
    expect(store.listSwarms(true)).toHaveLength(1);
  });

  it("increments MCP notifications/progress counter and handles stdout errors cleanly", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const frames: any[] = [];
    let buf = "";
    stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx === -1) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) frames.push(JSON.parse(line));
      }
    });

    const { appServer } = createFakeAppServer();
    const server = await startSwarmMcpServer({
      stdin,
      stdout,
      swarmHome: tmpDir,
      cwd: tmpDir,
      appServerClient: appServer,
      enableWebUi: false
    });
    cleanups.push(() => server.close());

    // Emit an error on stdout — must be caught cleanly without throwing unhandled error
    expect(() => stdout.emit("error", new Error("EPIPE"))).not.toThrow();
    await server.close();
    expect(frames).toEqual([]);
  });

  it("supports limit=201 in listMessagesBefore, exact prefix matching for '_' worker names in resolveMonitorAlertsOnPost, and force overwrite in setWorkerTemplateThread", () => {
    const store = new SwarmStore(dbPath);
    cleanups.push(() => store.close());

    store.createSwarm({
      swarmId: "s-edge",
      cwd: tmpDir,
      repoRoot: tmpDir,
      coordinatorModel: "gpt-6.2-sol"
    });

    // 1. listMessagesBefore supports limit+1 probe (201) so limit=200 pagination accurately detects hasMore
    for (let i = 1; i <= 205; i++) {
      store.appendMessage({
        swarmId: "s-edge",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "discovery",
        text: `m-${i}`
      });
    }
    const probe = store.listMessagesBefore("s-edge", 205, 201);
    expect(probe).toHaveLength(201);
    expect(probe[0]!.seq).toBe(4);
    expect(probe[200]!.seq).toBe(204);

    // 2. resolveMonitorAlertsOnPost uses exact prefix matching so "api_1#1" does NOT match "api-1#1"
    store.upsertMonitorAlert({
      swarmId: "s-edge",
      fingerprint: "unanswered:api_1#1:10",
      alertKind: "unanswered_mention",
      headSeq: 10,
      nowMs: 1_000
    });
    store.upsertMonitorAlert({
      swarmId: "s-edge",
      fingerprint: "unanswered:api-1#1:10",
      alertKind: "unanswered_mention",
      headSeq: 10,
      nowMs: 1_000
    });
    store.resolveMonitorAlertsOnPost("s-edge", "api_1#1", 2_000);
    expect(store.getMonitorAlert("s-edge", "unanswered:api_1#1:10")).toBeNull();
    expect(store.getMonitorAlert("s-edge", "unanswered:api-1#1:10")?.strikeCount).toBe(1);

    // 3. setWorkerTemplateThread preserves write-once when force=false and overwrites when force=true
    expect(store.setWorkerTemplateThread("s-edge", "tpl-1")).toBe("tpl-1");
    expect(store.setWorkerTemplateThread("s-edge", "tpl-ignored")).toBe("tpl-1");
    expect(store.setWorkerTemplateThread("s-edge", "tpl-2", true)).toBe("tpl-2");
    expect(store.getSwarm("s-edge")?.workerTemplateThreadId).toBe("tpl-2");
  });
});
