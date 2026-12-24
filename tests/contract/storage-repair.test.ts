import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SwarmStore } from "../../src/store/swarm-store.js";
import { StorageLibraries } from "../../src/engine/storage-libraries.js";
import { storageCall } from "../../src/mcp/storage.js";
import type { IAppServerClient } from "../../src/shared/contracts.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const f of cleanups.splice(0)) f();
});

function fixture(state: "waiting" | "working" = "working", addressed = false) {
  const home = mkdtempSync(path.join(os.tmpdir(), "swarm-repair-"));
  const id = "team";
  const store = new SwarmStore(path.join(home, "state-v3.sqlite"));
  const old = Date.now() - 3600_000;
  store.createSwarm({
    swarmId: id,
    coordinatorModel: "offline",
    coordinatorThreadId: "main",
    title: "Closed",
    uiToken: "never-return-this",
    cwd: home,
    repoRoot: null,
    nowMs: old
  });
  store.setWorkerTemplateThread(id, "template");
  store.addMember({
    swarmId: id,
    logicalName: "dev",
    threadId: "worker",
    parentInstanceId: "coordinator#1",
    runState: "stopped",
    model: "offline",
    sandboxMode: "read-only",
    workspaceMode: "inherit",
    workspacePath: home,
    nowMs: old
  });
  store.appendMessage({
    swarmId: id,
    senderInstanceId: "coordinator#1",
    senderName: "coordinator",
    kind: "done",
    text: "private completion text",
    nowMs: old,
    mentions: addressed ? [{ targetInstanceId: "dev#1", mentionToken: "@dev" }] : []
  });
  store.updateMemberRuntime(
    id,
    "coordinator#1",
    { runState: state, lastReadSeq: 1, waitSince: 1 },
    old + 5000
  );
  store.setSwarmStatus(id, "COMPLETED", old + 5000);
  const mock = {
    hostState: "notLoaded",
    turn: "completed",
    parent: "template",
    updatedAt: Math.floor(old / 1000) + 15,
    turnId: "last",
    requests: [] as string[],
    onRead: () => {}
  };
  const host = {
    async request(method: string, { threadId }: { threadId: string }) {
      mock.requests.push(method);
      mock.onRead();
      if (method === "thread/read")
        return {
          thread: {
            id: threadId,
            status: { type: mock.hostState },
            updatedAt: mock.updatedAt,
            attachedToThreadId: threadId === "worker" ? mock.parent : null
          }
        };
      if (method === "thread/turns/list")
        return {
          data: mock.turn
            ? [
                {
                  id: threadId + mock.turnId,
                  status: threadId === "worker" ? "interrupted" : mock.turn,
                  completedAt: mock.updatedAt
                }
              ]
            : []
        };
      throw Error("unexpected write");
    }
  } as unknown as IAppServerClient;
  const lib = new StorageLibraries(store, host, home, home, new Set());
  cleanups.push(() => {
    lib.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  async function call(args: object, owner = "operator", thread = "requester") {
    const data = await storageCall(lib, owner, "swarm_manage", args, thread);
    if (!("structuredContent" in data)) throw Error(data.content[0]!.text);
    return data.structuredContent as any;
  }
  const target = { library: "current", id };
  const verify = () => call({ action: "verify_repair", ...target });
  const repair = (reviewId: string, owner?: string) => call({ action: "repair", ...target, reviewId }, owner);
  const current = () => store.getMemberByInstanceId(id, "coordinator#1")!;
  return { store, id, mock, call, verify, repair, current, old, target };
}

it.each(["working", "waiting"] as const)(
  "verifies then fixes only the stale %s flag; owner-bound, one shot, no other data changes",
  async (state) => {
    const { store, id, mock, call, verify, repair, current } = fixture(state);
    const team = store.getSwarm(id);
    const members = store.listMembers(id);
    const messages = store.getMessagesBySeqs(id, [1]);
    const plan = await verify();
    expect(plan).toMatchObject({ repairable: true, headSeq: 1, from: state, to: "stopped", blockers: [] });
    expect(plan.sessions).toHaveLength(2);
    expect(JSON.stringify(plan)).not.toMatch(/never-return|private completion/);
    expect(store.listMembers(id)).toEqual(members);
    await expect(repair(plan.reviewId, "other")).rejects.toThrow();
    await expect(
      call({ action: "repair", id: "other", library: "current", reviewId: plan.reviewId })
    ).rejects.toThrow();
    await expect(
      call({ action: "repair", id, library: "legacy", reviewId: plan.reviewId })
    ).rejects.toThrow();
    const result = await repair(plan.reviewId);
    expect(result).toMatchObject({ repaired: true, id, from: state, to: "stopped" });
    await expect(repair(plan.reviewId)).rejects.toThrow();
    expect(current().runState).toBe("stopped");
    expect(store.getSwarm(id)).toEqual(team);
    expect(store.listMembers(id)).toEqual(
      members.map((m) => (m.role === "coordinator" ? { ...m, runState: "stopped" } : m))
    );
    expect(store.getMessagesBySeqs(id, [1])).toEqual(messages);
    expect((await verify()).repairable).toBe(false);
    const list = await call({ action: "list" });
    expect(list.teams[0].locked).toBe("");
    expect(mock.requests.every((r) => ["thread/read", "thread/turns/list"].includes(r))).toBe(true);
  }
);

it.each([
  "active",
  "unknown",
  "missing-turn",
  "running-turn",
  "recent",
  "foreign-worker",
  "no-closeout",
  "active-team",
  "protected",
  "active-worker",
  "late-post",
  "bad-cursor",
  "same-thread-active"
])("refuses unsafe history: %s", async (problem) => {
  const { store, id, mock, verify, current, old } = fixture("working", problem === "no-closeout");
  switch (problem) {
    case "active":
      mock.hostState = "active";
      break;
    case "unknown":
      mock.hostState = "unknown";
      break;
    case "missing-turn":
      mock.turn = "";
      break;
    case "running-turn":
      mock.turn = "inProgress";
      break;
    case "recent":
      mock.updatedAt = Math.floor(Date.now() / 1000);
      break;
    case "foreign-worker":
      mock.parent = "unrelated";
      break;
    case "active-team":
      store.setSwarmStatus(id, "ACTIVE", old);
      break;
    case "protected":
      store.protectStorage(id, -1);
      break;
    case "active-worker":
      store.updateMemberRuntime(id, "dev#1", { activeTurnId: "busy" }, old);
      break;
    case "late-post":
      store.appendMessage({
        swarmId: id,
        senderInstanceId: "dev#1",
        senderName: "dev",
        text: "late",
        kind: "question",
        nowMs: old
      });
      break;
    case "bad-cursor":
      store.updateMemberRuntime(id, "coordinator#1", { waitSince: 0 }, old);
      break;
    case "same-thread-active":
      store.createSwarm({
        swarmId: "new",
        coordinatorThreadId: "main",
        coordinatorModel: "offline",
        cwd: "/",
        repoRoot: null
      });
      break;
  }
  const result = await verify();
  expect(result.repairable).toBe(false);
  expect(result.reviewId).toBeUndefined();
  expect(result.blockers[0]).toMatchObject({
    member: expect.any(String),
    reason: expect.any(String),
    suggestion: expect.any(String)
  });
  expect(current().runState).toBe("working");
});

it.each(["changed-turn", "changed-board", "late-member", "expired", "protection-cycle", "wake"])(
  "rechecks and rejects %s at confirmation",
  async (problem) => {
    const { store, id, mock, verify, repair, current, old } = fixture();
    const plan = await verify();
    switch (problem) {
      case "changed-turn":
        mock.turnId = "replacement";
        break;
      case "changed-board":
        store.updateSwarmTitleAndPlan({ swarmId: id, title: "other", nowMs: old });
        break;
      case "late-member":
        mock.onRead = () => store.updateMemberRuntime(id, "dev#1", { activeTurnId: "new" });
        break;
      case "expired":
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120001);
        break;
      case "protection-cycle":
        store.protectStorage(id, -1);
        store.protectStorage(id, 0);
        break;
      case "wake":
        mock.hostState = "active";
        break;
    }
    await expect(repair(plan.reviewId)).rejects.toThrow();
    expect(current().runState).toBe("working");
  }
);

it("rejects arbitrary fields, workers, bulk targets and raw IDs as repair authorisation", async () => {
  const { call, target, current } = fixture();
  await expect(call({ action: "verify_repair", ...target }, "operator", "worker")).rejects.toThrow(/Worker/);
  await expect(call({ action: "repair", ...target, force: true })).rejects.toThrow();
  await expect(call({ action: "repair", targets: [target] })).rejects.toThrow();
  await expect(call({ action: "repair", ...target, reviewId: target.id })).rejects.toThrow();
  expect(current().runState).toBe("working");
});
