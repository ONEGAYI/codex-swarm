import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { READ_BOARD_MAX_BYTES, readBoard } from "../../src/engine/board-engine.js";
import { LifecycleManager } from "../../src/engine/lifecycle-manager.js";
import { MentionRouter } from "../../src/engine/mention-router.js";
import { TurnDriver } from "../../src/engine/turn-driver.js";
import { WakeupScheduler } from "../../src/engine/wakeup-scheduler.js";
import type { WorkerTransport } from "../../src/engine/worker-transport.js";
import type { WorkspaceOps } from "../../src/engine/workspace-ops.js";
import type { ServerNotification } from "../../src/protocol/types.js";
import type {
  CallerContext,
  IAppServerClient,
  IAuthTokenService,
  IWorkspaceManager,
  MemberRecord,
  PostMessageOutput,
  ReadBoardMessagesOutput
} from "../../src/shared/contracts.js";
import { SwarmStore } from "../../src/store/swarm-store.js";

function createFakeAppServer(
  handler?: (method: string, params: unknown) => Promise<unknown> | unknown
) {
  const requests: Array<{ method: string; params: unknown }> = [];
  let turnCounter = 0;
  const appServer: IAppServerClient = {
    start: async () => undefined,
    close: async () => undefined,
    isConnected: () => true,
    request: async <TResponse = unknown>(method: string, params?: unknown): Promise<TResponse> => {
      requests.push({ method, params });
      if (handler) {
        const res = await handler(method, params);
        if (res !== undefined) return res as TResponse;
      }
      if (method === "turn/start") {
        turnCounter += 1;
        return { turn: { id: `turn-${turnCounter}` } } as TResponse;
      }
      return {} as TResponse;
    },
    onNotification: () => () => undefined,
    onUnexpectedExit: () => () => undefined,
    onBlockedInteractiveRequest: () => () => undefined
  };
  return { appServer, requests };
}

function createFakeWorkspaceOps(auditTurnImpl?: () => Promise<void>): WorkspaceOps {
  return {
    beginTurn: () => undefined,
    takeTurnFiles: () => [],
    recordFiles: () => undefined,
    recordDiff: () => undefined,
    auditTurn: auditTurnImpl ?? (async () => undefined)
  } as unknown as WorkspaceOps;
}

function makeTurnStarted(threadId: string, turnId: string): ServerNotification {
  return {
    method: "turn/started",
    params: { threadId, turn: { id: turnId, status: "inProgress", error: null } }
  };
}

function makeTurnCompleted(
  threadId: string,
  turnId: string,
  error?: { codexErrorInfo?: unknown; message: string } | null
): ServerNotification {
  return {
    method: "turn/completed",
    params: {
      threadId,
      turn: {
        id: turnId,
        status: error ? "failed" : "completed",
        error: error ?? null
      }
    }
  };
}

function getPromptText(params: unknown): string {
  const input = (params as { input?: Array<{ text?: string }> })?.input ?? [];
  return input.map((part) => part.text ?? "").join("\n");
}

function workerCaller(swarmId: string, member: MemberRecord): CallerContext {
  return {
    role: "worker",
    swarmId,
    instanceId: member.instanceId,
    logicalName: member.logicalName,
    generation: member.generation,
    parentInstanceId: member.parentInstanceId ?? "coordinator#1"
  };
}

const dummyPostOutput: PostMessageOutput = {
  status: "posted",
  seq: 0,
  channel: "main",
  kind: "discovery",
  woken_targets: [],
  steered_targets: [],
  interrupted_targets: [],
  queued_targets: []
};

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("v0.4.1 Stage 1 & 2.5: board cursors, SQL pushdown, byte budget, steer, Hybrid Pull, urgent wake, runtime cleanup", () => {
  let tmpDir: string;
  let dbPath: string;
  let store: SwarmStore;
  let router: MentionRouter;
  const schedulers: WakeupScheduler[] = [];
  const drivers: TurnDriver[] = [];

  function addWorker(
    name: string,
    opts: {
      channels?: string[];
      initialCursorSeq?: number;
      runState?: MemberRecord["runState"];
      threadId?: string;
    } = {}
  ): MemberRecord {
    return store.addMember({
      swarmId: "s1",
      logicalName: name,
      parentInstanceId: "coordinator#1",
      threadId: opts.threadId ?? `thr-${name}`,
      runState: opts.runState ?? "waiting",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: tmpDir,
      channels: opts.channels,
      initialCursorSeq: opts.initialCursorSeq ?? 0
    });
  }

  function callReadBoard(
    caller: CallerContext,
    input: Parameters<typeof readBoard>[3]
  ): ReadBoardMessagesOutput {
    const swarm = store.getSwarm("s1")!;
    const actorInstanceId = caller.role === "worker" ? caller.instanceId : "coordinator#1";
    const actorMember = store.getMemberByInstanceId("s1", actorInstanceId);
    const out = readBoard(
      store,
      router,
      caller,
      input,
      { swarm, actorMember, actorInstanceId },
      () => {
        throw new Error("status not expected");
      }
    );
    if (!("messages" in out)) throw new Error("expected ReadBoardMessagesOutput");
    return out;
  }

  function coordCaller(): CallerContext {
    return { role: "coordinator", bridgeSessionId: "b1", codexThreadId: null, cwd: tmpDir };
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-v041-bw-"));
    dbPath = path.join(tmpDir, "state.sqlite");
    store = new SwarmStore(dbPath);
    router = new MentionRouter(store);
    store.createSwarm({
      swarmId: "s1",
      cwd: tmpDir,
      repoRoot: tmpDir,
      title: "v041 test",
      coordinatorModel: "gpt-5.4",
      nowMs: 1_000
    });
  });

  afterEach(() => {
    for (const d of drivers.splice(0)) d.close();
    for (const s of schedulers.splice(0)) s.close();
    try {
      store.close();
    } catch {
      // Already closed in WAL checkpoint test.
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("1.1 enforces contiguous cursor advance across gap since, since>head, channels, kind, and DESC LIMIT reads", () => {
    store.createChannel({
      swarmId: "s1",
      channelName: "rendering",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator"
    });
    // Seed #2..#20 in main (#1 is channel create control msg)
    for (let i = 2; i <= 20; i++) {
      store.appendMessage({
        swarmId: "s1",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "discovery",
        text: `msg #${i}`
      });
    }
    const w = addWorker("alpha", { initialCursorSeq: 10 });
    const caller = workerCaller("s1", w);

    // Gap read: since=15 skips unread #11..#15 -> cursor must NOT advance
    const gap = callReadBoard(caller, { since: 15 });
    expect(gap.messages.map((m) => m.seq)).toEqual([16, 17, 18, 19, 20]);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(10);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastDeliveredSeq).toBe(10);

    // since > headSeq must NOT deafen member past headSeq
    const beyond = callReadBoard(caller, { since: 9999 });
    expect(beyond.messages).toEqual([]);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(10);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastDeliveredSeq).toBe(10);

    // kind-filtered read must NOT advance cursor
    callReadBoard(caller, { since: 10, kind: "discovery" });
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(10);

    // Unbounded DESC LIMIT read that skips #11..#15 (limit=5 returns #16..#20) must NOT advance
    const descSkip = callReadBoard(caller, { limit: 5 });
    expect(descSkip.messages[0]!.seq).toBe(16);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(10);

    // Contiguous paged read (since=10, limit=3 -> #11..#13) advances ONLY to 13
    const paged = callReadBoard(caller, { since: 10, limit: 3 });
    expect(paged.messages.map((m) => m.seq)).toEqual([11, 12, 13]);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(13);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastDeliveredSeq).toBe(13);

    // Unbounded DESC read whose oldest returned seq <= lastReadSeq + 1 DOES advance
    const descContig = callReadBoard(caller, { limit: 10 });
    expect(descContig.messages[0]!.seq).toBe(11);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(20);

    // Multi-channel worker reading only channel:"main" must NOT skip unread #rendering
    const multi = addWorker("multi", { channels: ["rendering"], initialCursorSeq: 20 });
    const renderMsg = store.appendMessage({
      swarmId: "s1",
      channelName: "rendering",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "discovery",
      text: "shader update"
    });
    const mainMsg = store.appendMessage({
      swarmId: "s1",
      channelName: "main",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "discovery",
      text: "main update"
    });
    expect(renderMsg.seq).toBe(21);
    expect(mainMsg.seq).toBe(22);

    callReadBoard(workerCaller("s1", multi), { channel: "main", since: 20 });
    expect(store.getMemberByInstanceId("s1", multi.instanceId)!.lastReadSeq).toBe(20);

    // Coordinator reading only channel:"main" when #rendering exists must NOT advance
    store.updateMemberRuntime("s1", "coordinator#1", { lastReadSeq: 20, lastDeliveredSeq: 20 });
    callReadBoard(coordCaller(), { channel: "main", since: 20 });
    expect(store.getMemberByInstanceId("s1", "coordinator#1")!.lastReadSeq).toBe(20);

    // Single-channel worker reading channel:"main" DOES advance if no cross-channel @mention exists
    callReadBoard(caller, { channel: "main", since: 20 });
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(22);

    // Single-channel worker with unread cross-channel @mention in #rendering must NOT advance via channel:"main"
    store.appendMessage({
      swarmId: "s1",
      channelName: "rendering",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@alpha check cross-channel",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@alpha" }]
    });
    store.appendMessage({
      swarmId: "s1",
      channelName: "main",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "discovery",
      text: "later main msg"
    });
    callReadBoard(caller, { channel: "main", since: 22 });
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(22);

    // Reading without channel filter returns both #23 and #24 and advances to 24
    const both = callReadBoard(caller, { since: 22 });
    expect(both.messages.map((m) => m.seq)).toEqual([23, 24]);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(24);
  });

  it("1.1 empty contiguous read advances to headSeq only when no visible unread is hidden behind channel filter", () => {
    store.createChannel({
      swarmId: "s1",
      channelName: "secret",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator"
    });
    const w = addWorker("solo", { initialCursorSeq: 1 });
    for (let i = 0; i < 5; i++) {
      store.appendMessage({
        swarmId: "s1",
        channelName: "secret",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "discovery",
        text: `hidden ${i}`
      });
    }
    const emptyRes = callReadBoard(workerCaller("s1", w), { since: 1 });
    expect(emptyRes.messages).toEqual([]);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(6);

    // Subscribe -> post #8 -> unsubscribe -> post #10; reading channel:"main" returns empty, must NOT skip visible #8
    const sub = store.subscribeChannel({
      swarmId: "s1",
      channelName: "secret",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator",
      targetInstanceId: w.instanceId
    });
    store.appendMessage({
      swarmId: "s1",
      channelName: "secret",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "discovery",
      text: "visible while subscribed"
    });
    store.unsubscribeChannel({
      swarmId: "s1",
      channelName: "secret",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator",
      targetInstanceId: w.instanceId
    });
    expect(sub.controlSeq).toBe(7);
    callReadBoard(workerCaller("s1", w), { channel: "main", since: 6 });
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(6);
  });

  it("1.2 pushes worker visibility into SQL WHERE before LIMIT across 30 unsubscribed messages and sub/unsub windows", () => {
    store.createChannel({
      swarmId: "s1",
      channelName: "secret",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator"
    });
    const w = addWorker("reader", { initialCursorSeq: 1 });
    const caller = workerCaller("s1", w);

    for (let i = 0; i < 30; i++) {
      store.appendMessage({
        swarmId: "s1",
        channelName: "secret",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "discovery",
        text: `noise ${i}`
      });
    }
    const crossMention = store.appendMessage({
      swarmId: "s1",
      channelName: "secret",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@reader inspect secret item",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@reader" }]
    });
    const mainPost = store.appendMessage({
      swarmId: "s1",
      channelName: "main",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "discovery",
      text: "visible in main"
    });

    // Page 1 immediately returns both visible messages (no empty-page loop)
    const page1 = callReadBoard(caller, { since: 1, limit: 20 });
    expect(page1.messages.map((m) => m.seq)).toEqual([crossMention.seq, mainPost.seq]);

    // Explicit unsubscribed channel filter also pushes visibility before LIMIT
    const secretPage = callReadBoard(caller, { channel: "secret", since: 1, limit: 20 });
    expect(secretPage.messages.map((m) => m.seq)).toEqual([crossMention.seq]);

    // Subscribe -> visible post -> unsubscribe -> 25 hidden posts -> main post
    store.createChannel({
      swarmId: "s1",
      channelName: "temp",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator"
    });
    const cursorBefore = store.getSwarm("s1")!.headSeq;
    const sub = store.subscribeChannel({
      swarmId: "s1",
      channelName: "temp",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator",
      targetInstanceId: w.instanceId
    });
    const duringSub = store.appendMessage({
      swarmId: "s1",
      channelName: "temp",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "discovery",
      text: "during subscription"
    });
    store.unsubscribeChannel({
      swarmId: "s1",
      channelName: "temp",
      actorInstanceId: "coordinator#1",
      actorName: "coordinator",
      targetInstanceId: w.instanceId
    });
    for (let i = 0; i < 25; i++) {
      store.appendMessage({
        swarmId: "s1",
        channelName: "temp",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "discovery",
        text: `after unsub ${i}`
      });
    }
    const afterMain = store.appendMessage({
      swarmId: "s1",
      channelName: "main",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "discovery",
      text: "after unsub main"
    });

    const histPage = callReadBoard(caller, { since: cursorBefore, limit: 20 });
    expect(histPage.messages.map((m) => m.seq)).toEqual([
      sub.controlSeq,
      duringSub.seq,
      afterMain.seq
    ]);
  });

  it("1.3 enforces 16 KB UTF-8 byte budget on range reads, emits note, aligns cursor, never deadlocks on huge post, and exempts seqs", () => {
    const w = addWorker("pager", { initialCursorSeq: 0 });
    const caller = workerCaller("s1", w);

    // 5 posts × ~6 KB (2000 CJK chars = 6000 UTF-8 bytes each)
    const cjkPayload = "测".repeat(2000);
    for (let i = 1; i <= 5; i++) {
      store.appendMessage({
        swarmId: "s1",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "discovery",
        text: `p${i}:${cjkPayload}`
      });
    }

    const page1 = callReadBoard(caller, { since: 0, limit: 20 });
    expect(page1.messages.length).toBe(2);
    expect(page1.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(page1.note).toBe("Only the oldest 2 of 5 messages fit in the output; read on with since=2.");
    const page1Bytes = Buffer.byteLength(JSON.stringify(page1), "utf8");
    expect(page1Bytes).toBeLessThanOrEqual(READ_BOARD_MAX_BYTES);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(2);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastDeliveredSeq).toBe(2);

    const page2 = callReadBoard(caller, { since: 2, limit: 20 });
    expect(page2.messages.map((m) => m.seq)).toEqual([3, 4]);
    expect(page2.note).toBe("Only the oldest 2 of 3 messages fit in the output; read on with since=4.");
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(4);

    const page3 = callReadBoard(caller, { since: 4, limit: 20 });
    expect(page3.messages.map((m) => m.seq)).toEqual([5]);
    expect(page3.note).toBeUndefined();
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(5);

    // An oversized range message stays pageable by exact sequence without exceeding the budget.
    const huge = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "discovery",
      text: "H".repeat(25 * 1024)
    });
    const hugePage = callReadBoard(caller, { since: 5, limit: 20 });
    expect(hugePage.messages).toEqual([]);
    expect(hugePage.note).toContain(`seqs=[${huge.seq}]`);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastReadSeq).toBe(huge.seq);

    // Exact seqs lookup is never truncated by byte budget
    const exact = callReadBoard(caller, { seqs: [1, 2, 3, 4, 5, huge.seq] });
    expect(exact.messages).toHaveLength(6);
    expect(exact.note).toBeUndefined();
  });

  it("1.4 steer advances cursor when no earlier pending mention exists, and preserves + deduplicates when earlier mention is queued", async () => {
    const w = addWorker("worker", { initialCursorSeq: 0, runState: "working" });
    store.updateMemberRuntime("s1", w.instanceId, { activeTurnId: "t-1" });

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
    schedulers.push(wakeups);
    const driver = new TurnDriver({
      store,
      appServer,
      router,
      workspaceOps: createFakeWorkspaceOps(),
      wakeups,
      emitSse: () => undefined,
      emitMemberUpdated: () => undefined,
      postSystemMessage: async () => dummyPostOutput,
      getMonitor: () => null,
      idleEvictMs: 60_000,
      interruptWaitTimeoutMs: 100
    });
    drivers.push(driver);
    const swarm = store.getSwarm("s1")!;

    // Case A: steer #1 with no earlier pending mention -> advances lastDeliveredSeq to 1
    const m1 = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "message",
      text: "@worker first steer",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@worker" }]
    });
    const res1 = await driver.dispatchToRecipients(
      swarm,
      m1,
      [{ member: w, mentionToken: "@worker" }],
      "steer"
    );
    expect(res1.steered_targets).toEqual(["worker"]);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastDeliveredSeq).toBe(1);

    // Case B: #2 queued, #3 steered -> lastDeliveredSeq stays 1, #3 tracked in steeredSeqs
    const m2 = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@worker earlier queued question",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@worker" }]
    });
    const m3 = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "message",
      text: "@worker urgent steer #3",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@worker" }]
    });
    await driver.dispatchToRecipients(swarm, m3, [{ member: w, mentionToken: "@worker" }], "steer");
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastDeliveredSeq).toBe(1);
    expect(wakeups.hasSteeredSeq("s1", w.instanceId, m3.seq)).toBe(true);

    // Finish turn -> wakeup delivers #2 WITHOUT duplicating #3, then advances cursor to #3 and prunes steeredSeqs
    await driver.handleNotification(makeTurnCompleted("thr-worker", "t-1"));
    await waitFor(() => requests.filter((r) => r.method === "turn/start").length === 1);

    const prompt = getPromptText(requests.find((r) => r.method === "turn/start")!.params);
    expect(prompt).toContain(`#${m2.seq} [main] (question) coordinator: @worker earlier queued question`);
    expect(prompt).not.toContain("urgent steer #3");
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastDeliveredSeq).toBe(m3.seq);
    expect(wakeups.hasSteeredSeq("s1", w.instanceId, m3.seq)).toBe(false);

    // Case C: #4 queued, #5 steered, worker reads #4 via read_board -> turn/completed must NOT wake for already-steered #5
    const m4 = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@worker read me #4",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@worker" }]
    });
    const m5 = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "message",
      text: "@worker steered #5",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@worker" }]
    });
    await driver.dispatchToRecipients(swarm, m5, [{ member: w, mentionToken: "@worker" }], "steer");
    store.updateMemberRuntime("s1", w.instanceId, { lastReadSeq: m4.seq, lastDeliveredSeq: m4.seq });

    await driver.handleNotification(makeTurnCompleted("thr-worker", "turn-1"));
    await new Promise((r) => setTimeout(r, 30));
    expect(requests.filter((r) => r.method === "turn/start")).toHaveLength(1);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastDeliveredSeq).toBe(m5.seq);
    expect(wakeups.hasSteeredSeq("s1", w.instanceId, m5.seq)).toBe(false);
  });

  it("does not restart a worker from a stale wake or retry after handoff", async () => {
    const member = addWorker("dev");
    const swarm = store.getSwarm("s1")!;
    const { appServer, requests } = createFakeAppServer();
    const wakeups = new WakeupScheduler(store, appServer, router,
      { resume: vi.fn() } as unknown as WorkerTransport, () => {}, () => {}, 0, 0, 60_000, 60_000);
    schedulers.push(wakeups);
    store.appendMessage({
      swarmId: "s1", senderInstanceId: "coordinator#1", senderName: "coordinator",
      kind: "review", text: "@dev Next", mentions: [{ targetInstanceId: member.instanceId, mentionToken: "@dev" }]
    });
    wakeups.schedule("s1", member.instanceId, 0);
    expect(wakeups.hasPendingStart(member)).toBe(true);
    store.setSwarmStatus("s1", "COMPLETED");
    await waitFor(() => !wakeups.hasPendingStart(member));
    await wakeups.startWorkerTurnWithRecovery({ swarm, member, input: [] });
    expect(requests).toHaveLength(0);
  });

  it("1.5 Hybrid Pull: inlines <=2048c direct mention & own brief, indexes unrelated (capped to 20) & >2048c mentions, keeps mention #56+", async () => {
    const w = addWorker("weapons", { initialCursorSeq: 0 });
    const ownSmallBrief = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "brief",
      briefTargetName: "weapons",
      text: "@weapons build rifle model OWN_SMALL_BRIEF_MARKER",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@weapons" }]
    });
    // 55 unrelated [done] messages with multi-line body
    for (let i = 0; i < 55; i++) {
      store.appendMessage({
        swarmId: "s1",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "done",
        text: `unrelated done item ${i}\nsecond line detail ${"z".repeat(300)} TAIL_UNRELATED_${i}`
      });
    }
    const bigMention = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "review",
      text: `@weapons oversized review ${"R".repeat(2200)} OVERSIZED_TAIL_MARKER`,
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@weapons" }]
    });
    const smallMention = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@weapons confirm recoil curve",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@weapons" }]
    });
    expect(smallMention.seq).toBe(58);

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
    schedulers.push(wakeups);
    wakeups.schedule("s1", w.instanceId, 0);
    await waitFor(() => requests.filter((r) => r.method === "turn/start").length === 1);

    const prompt = getPromptText(requests[0]!.params);
    // Own small brief & mention #58 inlined in full
    expect(prompt).toContain(`#${ownSmallBrief.seq} [main] (brief) coordinator: @weapons build rifle model OWN_SMALL_BRIEF_MARKER`);
    expect(prompt).toContain(`#${smallMention.seq} [main] (question) coordinator: @weapons confirm recoil curve`);

    // Oversized mention #57 folded to 1-line compact index
    expect(prompt).toContain(`#${bigMention.seq} [main] (review) coordinator — ${bigMention.bodyText.length}c:`);
    expect(prompt).toContain(`call read_board{seqs:[${bigMention.seq}]}`);
    expect(prompt).not.toContain("OVERSIZED_TAIL_MARKER");

    // Unrelated [done] messages collapsed into ONE single summary line (v0.5.0 anti-bloat)
    expect(prompt).not.toContain("TAIL_UNRELATED_");
    expect(prompt).not.toContain("unrelated done item 54");
    expect(prompt).toContain("[+55 other unread board post(s) (#2..#56); call read_board{since:0} if needed]");
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastDeliveredSeq).toBe(smallMention.seq);

    // Oversized own brief (> 2048 chars) is folded to a 1-line compact index
    const w2 = addWorker("bigbrief", { initialCursorSeq: smallMention.seq });
    const hugeBrief = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "brief",
      briefTargetName: "bigbrief",
      text: `@bigbrief ${"B".repeat(2200)} HUGE_BRIEF_TAIL`,
      mentions: [{ targetInstanceId: w2.instanceId, mentionToken: "@bigbrief" }]
    });
    wakeups.schedule("s1", w2.instanceId, 0);
    await waitFor(() => requests.filter((r) => r.method === "turn/start").length === 2);
    const briefPrompt = getPromptText(requests[1]!.params);
    expect(briefPrompt).toContain(`#${hugeBrief.seq} [main] (brief) coordinator — `);
    expect(briefPrompt).toContain(`call read_board{seqs:[${hugeBrief.seq}]}`);
    expect(briefPrompt).not.toContain("HUGE_BRIEF_TAIL");

    // 55 direct mentions are ALL included (never truncated by limit:50)
    const w3 = addWorker("flood", { initialCursorSeq: hugeBrief.seq });
    const mentionSeqs: number[] = [];
    for (let i = 1; i <= 55; i++) {
      const m = store.appendMessage({
        swarmId: "s1",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "message",
        text: `@flood ping-${i}`,
        mentions: [{ targetInstanceId: w3.instanceId, mentionToken: "@flood" }]
      });
      mentionSeqs.push(m.seq);
    }
    wakeups.schedule("s1", w3.instanceId, 0);
    await waitFor(() => requests.filter((r) => r.method === "turn/start").length === 3);
    const floodPrompt = getPromptText(requests[2]!.params);
    expect(floodPrompt).toContain(`#${mentionSeqs[0]!} [main] (message) coordinator: @flood ping-1`);
    expect(floodPrompt).toContain(`#${mentionSeqs[54]!} [main] (message) coordinator: @flood ping-55`);
    expect(store.getMemberByInstanceId("s1", w3.instanceId)!.lastDeliveredSeq).toBe(mentionSeqs[54]!);
  });

  it("1.5 mutex prevents concurrent turn/start and reschedules after flight if worker is idle again", async () => {
    const w = addWorker("mutexw", { initialCursorSeq: 0, runState: "stopped" });
    store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@mutexw first",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@mutexw" }]
    });

    let releaseResume!: () => void;
    let resumeCalls = 0;
    const resume = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resumeCalls += 1;
          if (resumeCalls === 1) {
            releaseResume = resolve;
          } else {
            resolve();
          }
        })
    );

    const { appServer, requests } = createFakeAppServer();
    let simulatedInstantFinish = false;
    const wakeups = new WakeupScheduler(
      store,
      appServer,
      router,
      { resume } as unknown as WorkerTransport,
      (updated) => {
        // Simulate turn-1 finishing immediately after turn/start so rescheduleAfterFlight picks up #2
        if (!simulatedInstantFinish && updated.activeTurnId === "turn-1") {
          simulatedInstantFinish = true;
          store.updateMemberRuntime("s1", w.instanceId, { runState: "waiting", activeTurnId: null });
        }
      },
      () => undefined,
      0,
      0,
      60_000,
      60_000
    );
    schedulers.push(wakeups);

    wakeups.schedule("s1", w.instanceId, 0);
    await waitFor(() => resumeCalls === 1);

    // Schedule again while first wakeup is still awaiting resume() -> blocked by mutex, queued in rescheduleAfterFlight
    store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@mutexw second",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@mutexw" }]
    });
    wakeups.schedule("s1", w.instanceId, 0);
    await new Promise((r) => setTimeout(r, 25));
    expect(resumeCalls).toBe(1);
    expect(requests.filter((r) => r.method === "turn/start")).toHaveLength(0);

    releaseResume();
    // First turn delivers #1, then finally re-schedules and delivers #2 automatically
    await waitFor(() => requests.filter((r) => r.method === "turn/start").length === 2);
    expect(getPromptText(requests[0]!.params)).toContain("@mutexw first");
    expect(getPromptText(requests[1]!.params)).toContain("@mutexw second");
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastDeliveredSeq).toBe(2);
  });

  it("1.5 wakeup catch logs structured error, posts @coordinator [blocker], and signals coordinator wait", async () => {
    const w = addWorker("broken", { initialCursorSeq: 0, runState: "waiting" });
    store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@broken run",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@broken" }]
    });

    const errorLogs: Array<Record<string, unknown>> = [];
    const { appServer } = createFakeAppServer((method) => {
      if (method === "turn/start") throw new Error("rpc exploded");
      return undefined;
    });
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
      60_000,
      { onError: (entry) => errorLogs.push(entry) }
    );
    schedulers.push(wakeups);

    const waitPromise = wakeups.wait(
      coordCaller(),
      { since: 1, mentions_only: true },
      {
        swarm: store.getSwarm("s1")!,
        actorMember: store.getMemberByInstanceId("s1", "coordinator#1")!
      }
    );

    wakeups.schedule("s1", w.instanceId, 0);
    const woken = await waitPromise;
    expect(woken.status).toBe("woken");
    if (woken.status === "woken") {
      expect(woken.messages.some((m) => m.kind === "blocker" && m.text.includes("rpc exploded"))).toBe(true);
    }
    expect(errorLogs).toHaveLength(1);
    expect(errorLogs[0]).toMatchObject({
      error_code: "turnStartFailed",
      swarm_id: "s1",
      instance_id: w.instanceId,
      message: "rpc exploded"
    });
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.runState).toBe("stopped");
  });

  it("1.6 exempts blocker, question, user, and system messages from coordinator mentionsOnly=true and signals sleeping coordinator", async () => {
    const w = addWorker("dev", { initialCursorSeq: 0 });
    const other = addWorker("qa", { initialCursorSeq: 0 });

    const disc = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: w.instanceId,
      senderName: "dev",
      kind: "discovery",
      text: "quiet note"
    });
    const done = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: w.instanceId,
      senderName: "dev",
      kind: "done",
      text: "[done] unmentioned"
    });
    const blocker = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: w.instanceId,
      senderName: "dev",
      kind: "blocker",
      text: "[blocker] missing env"
    });
    const question = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: w.instanceId,
      senderName: "dev",
      kind: "question",
      text: "which port?"
    });
    const userMsg = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "user",
      senderName: "user",
      kind: "message",
      text: "human chime in"
    });
    const sysMsg = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "system",
      senderName: "monitor",
      kind: "discovery",
      text: "system alert"
    });

    const coordPending = store.getPendingWakeMessages({
      swarmId: "s1",
      instanceId: "coordinator#1",
      role: "coordinator",
      since: 0,
      mentionsOnly: true
    });
    expect(coordPending.map((m) => m.seq)).toEqual([
      blocker.seq,
      question.seq,
      userMsg.seq,
      sysMsg.seq
    ]);
    expect(coordPending.map((m) => m.seq)).not.toContain(disc.seq);
    expect(coordPending.map((m) => m.seq)).not.toContain(done.seq);

    // Worker with mentionsOnly=true still filters out unmentioned blocker/question
    const workerPending = store.getPendingWakeMessages({
      swarmId: "s1",
      instanceId: other.instanceId,
      role: "worker",
      since: 0,
      mentionsOnly: true
    });
    expect(workerPending).toEqual([]);

    // Dispatching unmentioned blocker wakes sleeping coordinator immediately
    const { appServer } = createFakeAppServer();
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
    schedulers.push(wakeups);
    const driver = new TurnDriver({
      store,
      appServer,
      router,
      workspaceOps: createFakeWorkspaceOps(),
      wakeups,
      emitSse: () => undefined,
      emitMemberUpdated: () => undefined,
      postSystemMessage: async () => dummyPostOutput,
      getMonitor: () => null,
      idleEvictMs: 60_000,
      interruptWaitTimeoutMs: 100
    });
    drivers.push(driver);

    const headBefore = store.getSwarm("s1")!.headSeq;
    const waitPromise = wakeups.wait(
      coordCaller(),
      { since: headBefore, mentions_only: true },
      {
        swarm: store.getSwarm("s1")!,
        actorMember: store.getMemberByInstanceId("s1", "coordinator#1")!
      }
    );
    const liveBlocker = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: w.instanceId,
      senderName: "dev",
      kind: "blocker",
      text: "[blocker] build crashed"
    });
    await driver.dispatchToRecipients(store.getSwarm("s1")!, liveBlocker, [], "queue");
    const woken = await waitPromise;
    expect(woken.status).toBe("woken");
    if (woken.status === "woken") {
      expect(woken.messages.map((m) => m.seq)).toEqual([liveBlocker.seq]);
    }
  });

  it("2.5 removes dead handleFileChangeApproval and skips onFileChangeApproval registration", async () => {
    expect("handleFileChangeApproval" in TurnDriver.prototype).toBe(false);
    const onApproval = vi.fn();
    const { appServer } = createFakeAppServer();
    appServer.onFileChangeApproval = onApproval;
    const lm = new LifecycleManager({
      store,
      appServer,
      auth: { getUiToken: () => "tok" } as unknown as IAuthTokenService,
      router,
      workspaces: {} as unknown as IWorkspaceManager,
      getDaemonBaseUrl: () => "",
      swarmHome: tmpDir
    });
    try {
      expect(onApproval).not.toHaveBeenCalled();
    } finally {
      await lm.shutdown();
    }
  });

  it("2.5 serializes handleNotification per member so slow auditTurn cannot overwrite newer turn/started or kill", async () => {
    const w1 = addWorker("serial", { initialCursorSeq: 0, runState: "working" });
    store.updateMemberRuntime("s1", w1.instanceId, { activeTurnId: "t-old" });
    const w2 = addWorker("killme", { initialCursorSeq: 0, runState: "working" });
    store.updateMemberRuntime("s1", w2.instanceId, { activeTurnId: "t-k" });

    let releaseAudit1!: () => void;
    let releaseAudit2!: () => void;
    let calls = 0;
    const workspaceOps = createFakeWorkspaceOps(
      () =>
        new Promise<void>((resolve) => {
          calls += 1;
          if (calls === 1) releaseAudit1 = resolve;
          else releaseAudit2 = resolve;
        })
    );

    const { appServer } = createFakeAppServer();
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
    schedulers.push(wakeups);
    const driver = new TurnDriver({
      store,
      appServer,
      router,
      workspaceOps,
      wakeups,
      emitSse: () => undefined,
      emitMemberUpdated: () => undefined,
      postSystemMessage: async () => dummyPostOutput,
      getMonitor: () => null,
      idleEvictMs: 60_000,
      interruptWaitTimeoutMs: 100
    });
    drivers.push(driver);

    // Fire turn/completed (blocks in auditTurn) followed immediately by turn/started(t-new)
    const pDone1 = driver.handleNotification(makeTurnCompleted("thr-serial", "t-old"));
    const pStartNew = driver.handleNotification(makeTurnStarted("thr-serial", "t-new"));
    await waitFor(() => Boolean(releaseAudit1));
    releaseAudit1();
    await Promise.all([pDone1, pStartNew]);

    const after1 = store.getMemberByInstanceId("s1", w1.instanceId)!;
    expect(after1.runState).toBe("working");
    expect(after1.activeTurnId).toBe("t-new");

    // Fire turn/completed on w2, kill w2 while auditTurn is awaiting -> must stay KILLED
    const pDone2 = driver.handleNotification(makeTurnCompleted("thr-killme", "t-k"));
    await waitFor(() => Boolean(releaseAudit2));
    store.markMemberKilled({ swarmId: "s1", instanceId: w2.instanceId });
    releaseAudit2();
    await pDone2;

    const after2 = store.getMemberByInstanceId("s1", w2.instanceId)!;
    expect(after2.phase).toBe("KILLED");
    expect(after2.runState).toBe("killed");
  });

  it("2.5 contextWindowExceeded waits for thread/compacted without deadlock, rewinds cursor to retry, and blocks on repeat", async () => {
    const w = addWorker("compactw", { initialCursorSeq: 0, runState: "waiting" });
    const m1 = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@compactw heavy task",
      mentions: [{ targetInstanceId: w.instanceId, mentionToken: "@compactw" }]
    });

    const systemPosts: string[] = [];
    let compactStartCount = 0;
    const { appServer, requests } = createFakeAppServer((method) => {
      if (method === "thread/compact/start") {
        compactStartCount += 1;
        return {};
      }
      return undefined;
    });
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
    schedulers.push(wakeups);
    const driver = new TurnDriver({
      store,
      appServer,
      router,
      workspaceOps: createFakeWorkspaceOps(),
      wakeups,
      emitSse: () => undefined,
      emitMemberUpdated: () => undefined,
      postSystemMessage: async (_swarmId, text) => {
        systemPosts.push(text);
        return dummyPostOutput;
      },
      getMonitor: () => null,
      idleEvictMs: 60_000,
      interruptWaitTimeoutMs: 100,
      compactWaitTimeoutMs: 500
    });
    drivers.push(driver);

    // Wake worker for #1 (advances lastDeliveredSeq from 0 -> 1, stores pre-turn cursor 0)
    wakeups.schedule("s1", w.instanceId, 0);
    await waitFor(() => requests.filter((r) => r.method === "turn/start").length === 1);
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.lastDeliveredSeq).toBe(m1.seq);

    // Turn 1 fails with contextWindowExceeded -> must wait for thread/compacted
    const failPromise = driver.handleNotification(
      makeTurnCompleted("thr-compactw", "turn-1", {
        codexErrorInfo: "contextWindowExceeded",
        message: "context limit"
      })
    );
    await waitFor(() => compactStartCount === 1);
    // Before thread/compacted arrives, retry turn has NOT started
    await new Promise((r) => setTimeout(r, 30));
    expect(requests.filter((r) => r.method === "turn/start")).toHaveLength(1);

    // Emit thread/compacted through serialized handleNotification -> must NOT deadlock!
    const compactPromise = driver.handleNotification({
      method: "thread/compacted",
      params: { threadId: "thr-compactw" }
    });
    await Promise.all([failPromise, compactPromise]);

    // Compaction counter incremented and retry turn actually fires with #1 re-delivered
    expect(store.getMemberByInstanceId("s1", w.instanceId)!.compactionCount).toBe(1);
    await waitFor(() => requests.filter((r) => r.method === "turn/start").length === 2);
    const retryPrompt = getPromptText(
      requests.filter((r) => r.method === "turn/start")[1]!.params
    );
    expect(retryPrompt).toContain(`#${m1.seq} [main] (question) coordinator: @compactw heavy task`);

    // Second contextWindowExceeded on same cursor posts a single [blocker] and stops retrying
    await driver.handleNotification(
      makeTurnCompleted("thr-compactw", "turn-2", {
        codexErrorInfo: "contextWindowExceeded",
        message: "still too big"
      })
    );
    await new Promise((r) => setTimeout(r, 70));
    expect(requests.filter((r) => r.method === "turn/start")).toHaveLength(2);
    expect(systemPosts).toHaveLength(1);
    expect(systemPosts[0]).toContain("hit contextWindowExceeded repeatedly");

    // Bounded wait fallback: if thread/compacted never arrives, retry still runs after compactWaitTimeoutMs
    const wTimeout = addWorker("compactto", { initialCursorSeq: m1.seq, runState: "waiting" });
    const m2 = store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "question",
      text: "@compactto bounded wait",
      mentions: [{ targetInstanceId: wTimeout.instanceId, mentionToken: "@compactto" }]
    });
    const fastDriver = new TurnDriver({
      store,
      appServer,
      router,
      workspaceOps: createFakeWorkspaceOps(),
      wakeups,
      emitSse: () => undefined,
      emitMemberUpdated: () => undefined,
      postSystemMessage: async () => dummyPostOutput,
      getMonitor: () => null,
      idleEvictMs: 60_000,
      interruptWaitTimeoutMs: 100,
      compactWaitTimeoutMs: 25
    });
    drivers.push(fastDriver);
    wakeups.schedule("s1", wTimeout.instanceId, 0);
    await waitFor(() => requests.filter((r) => r.method === "turn/start").length === 3);
    await fastDriver.handleNotification(
      makeTurnCompleted("thr-compactto", "turn-3", {
        codexErrorInfo: "contextWindowExceeded",
        message: "timeout fallback"
      })
    );
    await waitFor(() => requests.filter((r) => r.method === "turn/start").length === 4);
    expect(getPromptText(requests.filter((r) => r.method === "turn/start")[3]!.params)).toContain(
      `#${m2.seq} [main] (question) coordinator: @compactto bounded wait`
    );
  });

  it("2.5 SwarmStore.close() checkpoints WAL cleanly and handles readOnly stores without throwing", () => {
    store.appendMessage({
      swarmId: "s1",
      senderInstanceId: "coordinator#1",
      senderName: "coordinator",
      kind: "discovery",
      text: "wal flush payload"
    });
    const walPath = `${dbPath}-wal`;

    // Close writable store -> PRAGMA wal_checkpoint(TRUNCATE) flushes and truncates WAL
    store.close();
    const walSizeAfterClose = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    expect(walSizeAfterClose).toBe(0);

    // Read-only store sees persisted message and closes without error
    const ro = new SwarmStore(dbPath, { readOnly: true });
    try {
      const msgs = ro.queryMessages({ swarmId: "s1", since: 0 });
      expect(msgs.map((m) => m.bodyText)).toEqual(["wal flush payload"]);
    } finally {
      expect(() => ro.close()).not.toThrow();
    }
  });
});
