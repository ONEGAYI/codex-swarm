import { createServer } from "node:net";
import { once } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { expect, it, afterEach, vi } from "vitest";
import { SwarmStore } from "../../src/store/swarm-store.js";
import { StorageLibraries } from "../../src/engine/storage-libraries.js";
import { WorkspaceInventory } from "../../src/engine/storage-inventory.js";
import { storageCall } from "../../src/mcp/storage.js";
import type { IAppServerClient } from "../../src/shared/contracts.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});
async function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "test-libraries-")));
  const home = path.join(root, "swarm-local");
  const oldDb = path.join(root, "state-v3.sqlite");
  const old = new SwarmStore(oldDb),
    current = new SwarmStore(path.join(home, "state-v3.sqlite"));
  const test = { unloaded: false, busy: false, onRead: () => {}, requests: [] as string[] };
  const host = {
    async request(method: string, { threadId }: { threadId: string }) {
      test.requests.push(method);
      test.onRead();
      if (method !== "thread/read") throw Error("Unexpected host action");
      return {
        thread: {
          id: threadId,
          status: { type: test.unloaded ? "notLoaded" : test.busy ? "active" : "idle" }
        }
      };
    }
  } as unknown as IAppServerClient;
  const listener = createServer((s) => s.end());
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = (listener.address() as { port: number }).port;
  const lib = new StorageLibraries(current, host, home, root, new Set<string>());
  cleanup.push(() => {
    if (listener.listening) listener.close();
    lib.close();
    old.close();
    current.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const id = "same-id";
  for (const [db, dir] of [
    [old, root],
    [current, home]
  ] as const) {
    const workspace = path.join(dir, "clones", id, "dev-1");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "changes"), "dirty");
    db.createSwarm({
      swarmId: id,
      coordinatorModel: "mock",
      cwd: root,
      repoRoot: root,
      title: "Same name",
      nowMs: 1
    });
    db.addMember({
      swarmId: id,
      threadId: db === old ? "old-worker" : "new-worker",
      logicalName: "dev",
      model: "mock",
      sandboxMode: "workspace-write",
      workspaceMode: "branch",
      workspacePath: workspace,
      gitBranch: "swarm/" + id + "/dev-1",
      parentInstanceId: "coordinator#1",
      runState: "waiting",
      nowMs: 2
    });
    db.setSwarmBoardEndpoint(id, "http://127.0.0.1:" + port + "/board?token=test-secret", "test-secret");
  }
  // Simulate pre-fork storage without the new schema.
  const raw = new DatabaseSync(oldDb);
  raw.exec("DROP TABLE storage_protection; UPDATE swarms SET updated_at_ms=2;");
  if (
    raw
      .prepare("PRAGMA table_info(swarms)")
      .all()
      .some((c) => c.name === "owner_pid")
  )
    raw.exec("ALTER TABLE swarms DROP COLUMN owner_pid");
  raw.close();
  const stop = async () => {
    listener.close();
    await once(listener, "close");
  };
  async function call(name: string, args: object, who = "operator") {
    const result = await storageCall(lib, who, name, args);
    if (!("structuredContent" in result)) throw Error(result.content[0]!.text);
    return result.structuredContent as any;
  }
  const recover = () => call("swarm_storage", { library: "legacy", id, scope: "recover" });
  const confirm = (token: string, library = "legacy") => call("swarm_cleanup", { library, token });
  return { root, home, id, lib, current, old, oldDb, stop, call, confirm, recover, test };
}

it("reads old teams without migrating on scan; recovery never removes resources, same IDs stay separate", async () => {
  const { root, home, id, current, old, oldDb, call, stop, confirm, recover } = await fixture();
  const scan = await call("swarm_storage", {});
  expect(scan.teams.map((t: any) => t.library).sort()).toEqual(["current", "legacy"]);
  expect(JSON.stringify(scan)).not.toContain("test-secret");
  await expect(recover()).rejects.toThrow(/在线|连接/);
  await stop();
  expect((await call("swarm_storage", {})).teams.find((t: any) => t.library === "legacy").suspected).toBe(
    true
  );
  const plan = await recover();
  expect(JSON.stringify(plan)).not.toContain("test-secret");
  const check = new DatabaseSync(oldDb, { readOnly: true });
  try {
    expect(
      check.prepare("SELECT name FROM sqlite_master WHERE name='storage_protection'").get()
    ).toBeUndefined();
  } finally {
    check.close();
  }
  await expect(confirm(plan.token, "current")).rejects.toThrow();
  await expect(call("swarm_cleanup", { library: "legacy", token: plan.token }, "other")).rejects.toThrow();
  await confirm(plan.token);
  expect(old.getSwarm(id)?.status).toBe("COMPLETED");
  expect(old.listWorkerThreadIdsForCleanup(id)).toEqual(["old-worker"]);
  expect(current.getSwarm(id)?.status).toBe("ACTIVE");
  const dir = (p: string) => path.join(p, "clones", id, "dev-1");
  expect(fs.existsSync(dir(root))).toBe(true);
  const pending = await call("swarm_storage", { library: "legacy", id, scope: "workspace" });
  await expect(confirm(pending.token)).rejects.toThrow(/丢弃/);
  expect(fs.existsSync(dir(root))).toBe(true);
  await call("swarm_cleanup", { library: "legacy", token: pending.token, discardWorkspaces: true });
  expect(fs.existsSync(dir(root))).toBe(false);
  expect(fs.existsSync(dir(home))).toBe(true);
});
it("refuses to end a team on idle timeout alone, busy host, changed board or active turn", async () => {
  const { id, old, stop, confirm, recover, test } = await fixture();
  await stop();
  test.busy = true;
  await expect(recover()).rejects.toThrow();
  test.busy = false;
  const token = (await recover()).token;
  old.appendMessage({
    swarmId: id,
    channelName: "main",
    senderName: "dev",
    senderInstanceId: "dev#1",
    kind: "discovery",
    text: "still here"
  });
  await expect(confirm(token)).rejects.toThrow();
  old.updateMemberRuntime(id, "dev#1", { activeTurnId: "turn-live" });
  await expect(recover()).rejects.toThrow();
  expect(old.getSwarm(id)?.status).toBe("ACTIVE");
});
it("blocks a live owner even when the board is gone and refuses custom database paths", async () => {
  const { current, id, stop, call } = await fixture();
  await stop();
  await expect(call("swarm_storage", { library: "current", id, scope: "recover" })).rejects.toThrow(
    /进程|运行|活动/
  );
  await expect(call("swarm_storage", { library: "../", id, scope: "recover" })).rejects.toThrow();
  expect(current.getSwarm(id)?.status).toBe("ACTIVE");
});

const day = 86_400_000;
function finish(db: SwarmStore, id: string, when: number) {
  for (const m of db.listMembers(id)) db.updateMemberRuntime(id, m.instanceId, { runState: "stopped" }, when);
  db.setSwarmStatus(id, "COMPLETED", when);
}
it("lets the user archive historical working and waiting records without repairing or rewriting them", async () => {
  const { id, current, call, lib } = await fixture();
  current.updateMemberRuntime(id, "coordinator#1", { runState: "working" }, 2);
  current.updateMemberRuntime(id, "dev#1", { runState: "waiting" }, 2);
  current.setSwarmStatus(id, "COMPLETED", 3);
  const before = current.listMembers(id);
  const [team] = (await call("swarm_manage", { action: "list", library: "current" })).teams;
  expect(team).toMatchObject({ locked: "", blockers: [], canArchive: true, repairCandidate: true });
  expect((await call("swarm_manage", { action: "list", library: "current", blockedOnly: true })).matched).toBe(0);
  await lib.sweep();
  expect(current.getSwarm(id)?.status).toBe("ARCHIVED");
  expect(current.listMembers(id)).toEqual(before);
});

it("separates automatic diagnostics from manual batch archive on legacy teams without a chat ID", async () => {
  const { id, current, old, root, call, stop, test, lib } = await fixture();
  finish(current, id, Date.now());
  await stop();
  test.unloaded = true;
  old.updateMemberRuntime(id, "dev#1", { runState: "working" }, 2);
  lib.setPolicy("legacy", 7);
  await lib.sweep();
  expect(old.getSwarm(id)?.status).toBe("ACTIVE");
  const [team] = (await call("swarm_manage", { action: "list", library: "legacy" })).teams;
  expect(team).toMatchObject({ canArchive: true, blockers: [], suspected: true });
  expect(team.autoBlockers).toEqual(expect.arrayContaining([
    expect.objectContaining({ member: "coordinator#1", threadId: null, suggestion: expect.any(String) }),
    expect.objectContaining({ member: "dev#1", threadId: "old-worker", reason: expect.stringContaining("未加载") })
  ]));
  const archive = () => call("swarm_manage", {action: "archive", targets: [{id, library:"legacy"}, {id, library:"current"}]});
  test.unloaded = false;
  test.busy = true;
  expect((await archive()).results.map((r: any) => r.status)).toEqual(["skipped", "ok"]);
  test.busy = false;
  test.unloaded = true;
  expect((await archive()).results[0].status).toBe("ok");
  expect(old.getSwarm(id)?.status).toBe("ARCHIVED");
  expect(fs.readFileSync(path.join(root, "clones", id, "dev-1", "changes"), "utf8")).toBe("dirty");
  expect(old.listWorkerThreadIdsForCleanup(id)).toEqual(["old-worker"]);
});
it("archives only eligible teams, keeps every resource and restores without immediately re-archiving", async () => {
  const { home, id, lib, current, old, call, test } = await fixture();
  const now = Date.now();
  finish(current, id, now - 6 * day);
  finish(old, id, 1);
  await lib.sweep();
  expect(current.getSwarm(id)?.status).toBe("COMPLETED");
  finish(current, id, now - 7 * day);
  current.protectStorage(id, -1);
  await lib.sweep();
  expect(current.getSwarm(id)?.status).toBe("COMPLETED");
  const targets = [{ library: "current", id }];
  await call("swarm_manage", { action: "protect", targets, days: 0 });
  await lib.sweep();
  expect(current.getSwarm(id)?.status).toBe("ARCHIVED");
  expect(old.getSwarm(id)?.status).toBe("COMPLETED");
  expect(current.listWorkerThreadIdsForCleanup(id)).toEqual(["new-worker"]);
  expect(fs.readFileSync(path.join(home, "clones", id, "dev-1", "changes"), "utf8")).toBe("dirty");
  const page = await call("swarm_manage", { action: "list", status: "ARCHIVED", minIdleDays: 7 });
  expect(page.teams).toHaveLength(1);
  expect(page.teams[0].archivedAt).toBeGreaterThanOrEqual(now);
  expect(JSON.stringify(page)).not.toContain("test-secret");
  await call("swarm_manage", { action: "restore", targets });
  await lib.sweep();
  expect(current.getSwarm(id)?.status).toBe("COMPLETED");
  expect(test.requests.every((m) => m === "thread/read")).toBe(true);
});

it("reports member, thread, cause and advice; archive never trusts elapsed time alone", async () => {
  const { lib, current, id, call, test } = await fixture();
  current.setCoordinatorThread(id, "origin", "bridge", 2);
  current.setSwarmBoardEndpoint(id, null, null);
  current.updateMemberRuntime(id, "dev#1", { activeTurnId: "active-turn" }, 3);
  await lib.sweep();
  expect(current.getSwarm(id)?.status).toBe("ACTIVE");
  const scan = () => call("swarm_manage", { action: "list", library: "current", blockedOnly: true });
  const details = (await scan()).teams[0].blockers;
  expect(details).toContainEqual(
    expect.objectContaining({
      member: "dev#1",
      threadId: "new-worker",
      reason: expect.stringContaining("active-turn"),
      suggestion: expect.any(String)
    })
  );
  current.updateMemberRuntime(id, "dev#1", { activeTurnId: null }, 4);
  test.busy = true;
  const report = await scan();
  expect(report.teams[0].blockers.map((b: any) => b.threadId).sort()).toEqual(["new-worker", "origin"]);
  await lib.sweep();
  expect(current.getSwarm(id)?.status).toBe("ACTIVE");
  test.busy = false;
  test.onRead = () => current.updateMemberRuntime(id, "dev#1", { activeTurnId: "resumed" });
  await lib.sweep();
  expect(current.getSwarm(id)?.status).toBe("ACTIVE");
  test.onRead = () => {};
  current.updateMemberRuntime(id, "dev#1", { activeTurnId: null }, 5);
  await lib.sweep();
  expect(current.getSwarm(id)?.status).toBe("ARCHIVED");
  expect(current.listMembers(id).every((m) => m.runState === "stopped")).toBe(true);
  expect(test.requests.every((m) => m === "thread/read")).toBe(true);
});

it("persists per-library policy; changing it never queues a deletion", async () => {
  const { lib, current, old, id, call, home, root } = await fixture();
  finish(current, id, 2);
  finish(old, id, 2);
  for (const [library, days] of [
    ["current", 0],
    ["legacy", 30]
  ])
    await call("swarm_manage", { action: "policy", library, days });
  await expect(call("swarm_manage", { action: "policy", library: "current", days: -1 })).rejects.toThrow();
  const next = new StorageLibraries(
    current,
    {
      request: async () => {
        throw Error("no host");
      }
    },
    home,
    root,
    new Set()
  );
  try {
    await next.sweep();
    expect(current.getSwarm(id)?.status).toBe("COMPLETED");
    expect(old.getSwarm(id)?.status).toBe("ARCHIVED");
  } finally {
    next.close();
  }
});

it("keeps deletion behind one expiring panel ticket, rechecks each library and does not stop on a skip", async () => {
  const { call, current, old, id, root, home } = await fixture();
  finish(current, id, 2);
  finish(old, id, 2);
  const targets = [
    { library: "current", id },
    { library: "legacy", id }
  ];
  const batch = await call("swarm_manage", { action: "archive", targets });
  expect(batch.results.map((r: any) => r.status)).toEqual(["ok", "ok"]);
  const preview = () => call("swarm_manage", { action: "preview_delete", scope: "workspace", targets });
  const first = await preview();
  expect(first.plans).toHaveLength(2);
  expect(JSON.stringify(first)).not.toMatch(/token|secret/i);
  const other = await call("swarm_storage", {}, "wrong");
  expect(other.pending).toBeFalsy();
  const pending = async () => (await call("swarm_storage", {})).pending;
  const ticket = (await pending()).batchToken;
  const commit = (batchToken: string, who?: string) =>
    call("swarm_cleanup", { batchToken, discardWorkspaces: true }, who);
  await expect(commit(ticket, "wrong")).rejects.toThrow();
  await expect(call("swarm_cleanup", { batchToken: ticket })).rejects.toThrow();
  await preview();
  const token = (await pending()).batchToken;
  await expect(commit(ticket)).rejects.toThrow();
  current.protectStorage(id, -1);
  const receipt = await commit(token);
  expect(receipt.results.map((r: any) => r.status)).toEqual(["skipped", "ok"]);
  await expect(commit(token)).rejects.toThrow();
  expect(fs.existsSync(path.join(home, "clones", id, "dev-1", "changes"))).toBe(true);
  expect(fs.existsSync(path.join(root, "clones", id, "dev-1"))).toBe(false);
  expect(old.getSwarm(id)?.status).toBe("ARCHIVED");
  expect(old.listWorkerThreadIdsForCleanup(id)).toEqual(["old-worker"]);
});

it("runs at startup and hourly, stops with the service and never deletes archived teams", async () => {
  const { id, lib, current, call } = await fixture();
  finish(current, id, 1);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  try {
    lib.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(current.getSwarm(id)?.status).toBe("ARCHIVED");
    const targets = [{ id, library: "current" }];
    await call("swarm_manage", { action: "restore", targets });
    await vi.advanceTimersByTimeAsync(7 * day + 3600000);
    expect(current.getSwarm(id)?.status).toBe("ARCHIVED");
    await vi.advanceTimersByTimeAsync(31 * day);
    expect((await call("swarm_manage", { action: "list", library: "current" })).teams[0].reminder).toBe(true);
    expect(current.listWorkerThreadIdsForCleanup(id)).toEqual(["new-worker"]);
    await lib.stop();
    await call("swarm_manage", { action: "restore", targets });
    await vi.advanceTimersByTimeAsync(8 * day);
    expect(current.getSwarm(id)?.status).toBe("COMPLETED");
  } finally {
    vi.useRealTimers();
  }
});

it("retires a finished receipt without leaking it or expiring a newer run", async () => {
  const { id, current, old, call } = await fixture();
  finish(current, id, 1);
  finish(old, id, 1);
  const run = async (library: string) => {
    const { batchToken } = await call("swarm_storage", { targets: [{ library, id }], scope: "workspace" });
    const { progress } = await call("swarm_cleanup", { batchToken, discardWorkspaces: true, track: true });
    await vi.waitFor(async () => {
      const { progress: receipt } = await call("swarm_storage", { progress: progress.id });
      expect(receipt.stage).toBe("finished");
    });
    return progress.id;
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const first = await run("current");
    await vi.advanceTimersByTimeAsync(10000);
    const second = await run("legacy");
    await expect(call("swarm_storage", { progress: first })).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(590000);
    expect((await call("swarm_storage", { progress: "latest" })).progress.id).toBe(second);
    await vi.advanceTimersByTimeAsync(10000);
    expect((await call("swarm_storage", { progress: "latest" })).progress).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("re-reads the activity clock for every candidate after a slow host check", async () => {
  const { id, lib, current, root, test } = await fixture();
  current.setCoordinatorThread(id, "origin", "bridge", 100);
  current.setSwarmBoardEndpoint(id, null, null);
  current.createSwarm({ swarmId: "second", cwd: root, repoRoot: root, coordinatorModel: "mock", nowMs: 1 });
  finish(current, "second", 2);
  test.onRead = () => current.updateSwarmTitleAndPlan({ swarmId: "second", title: "Just updated" });
  await lib.sweep();
  expect(current.getSwarm("second")?.status).toBe("COMPLETED");
});

it.runIf(process.platform === "win32")("isolates a Windows sharing violation without removing the blocked workspace or its siblings' history", async () => {
  const { id, current, call, home } = await fixture();
  const dir = path.join(home, "clones", id, "extra-1");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "result"), "clean this copy only");
  current.addMember({
    swarmId: id, logicalName: "extra", parentInstanceId: "coordinator#1", threadId: "extra-worker",
    model: "mock", sandboxMode: "workspace-write", workspaceMode: "branch", workspacePath: dir,
    gitBranch: "swarm/" + id + "/extra-1", runState: "stopped", nowMs: 3
  });
  finish(current, id, 5);
  const blocked = path.join(home, "clones", id, "dev-1");
  const file = path.join(blocked, "编译中 & draft.bin");
  const secondFile = path.join(blocked, "output.log");
  fs.writeFileSync(file, "locked");
  fs.writeFileSync(secondFile, "also locked");
  const holder = spawn(path.join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command",
      "$f=[IO.File]::Open($env:LOCK_FILE,'Open','Read','ReadWrite'); $s=[IO.File]::Open($env:SECOND_LOCK,'Open','Read','ReadWrite'); [Console]::WriteLine('ready'); [void][Console]::ReadLine(); $f.Dispose(); $s.Dispose()"],
    { windowsHide: true, env: { ...process.env, LOCK_FILE: file, SECOND_LOCK: secondFile } });
  const exit = once(holder, "exit");
  try {
    await once(holder.stdout, "data", { signal: AbortSignal.timeout(8000) });
    const targets = [{ library: "current", id }];
    const all = await call("swarm_storage", { scope: "all", targets });
    expect(all.batchToken).toBeUndefined();
    expect(all.skipped[0].reason).toContain("占用");
    const preview = await call("swarm_manage", { action: "preview_delete", scope: "workspace", targets });
    expect(preview.plans[0].workspaces.map((w: { instance: string }) => w.instance)).toEqual(["extra#1"]);
    expect(preview.plans[0].workspaceSkips[0]).toMatchObject({
      instance: "dev#1", threadId: "new-worker",
      issues: expect.arrayContaining([file, secondFile].map(p => expect.objectContaining({
        path: p, reason: expect.stringContaining("占用"), suggestion: expect.stringContaining("关闭")
      })))
    });
    const { pending } = await call("swarm_storage", { pendingOnly: true });
    const { results } = await call("swarm_cleanup", { batchToken: pending.batchToken, discardWorkspaces: true });
    expect(results[0]).toMatchObject({ status: "partial", workspaces: 1, reason: expect.stringContaining(file) });
    expect(results[0].reason).toContain(secondFile);
    expect((await call("swarm_storage", { progress: "latest" })).progress)
      .toMatchObject({ completed: 1, skipped: 1, failed: 0, remaining: 0 });
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.readFileSync(path.join(blocked, "changes"), "utf8")).toBe("dirty");
    expect(current.listWorkerThreadIdsForCleanup(id)).toContain("new-worker");
  } finally {
    holder.stdin.end("\n");
    await exit;
  }
  const next = await call("swarm_storage", { scope: "workspace", targets: [{library:"current", id}] });
  expect(next.plans[0].workspaces[0].instance).toBe("dev#1");
});

it("checks independent workspace candidates concurrently and preserves manifest order", async () => {
  const { id, current, call, home, test } = await fixture();
  const dir = path.join(home, "clones", id, "extra-1");
  fs.mkdirSync(dir);
  current.addMember({
    swarmId: id, logicalName: "extra", parentInstanceId: "coordinator#1", threadId: "extra-worker",
    model: "mock", sandboxMode: "workspace-write", workspaceMode: "branch", workspacePath: dir,
    gitBranch: "swarm/" + id + "/extra-1", runState: "stopped", nowMs: 3
  });
  finish(current, id, 5);
  let active = 0, peak = 0;
  test.onRead = () => {
    peak = Math.max(peak, ++active);
    queueMicrotask(() => active--);
  };
  const plan = await call("swarm_storage", { library: "current", id, scope: "workspace" });
  expect(plan.workspaces.map((w: { instance: string }) => w.instance)).toEqual(["dev#1", "extra#1"]);
  expect(peak).toBe(2);
});

it.runIf(process.platform === "win32" || process.platform === "darwin")(
  "reuses only watched inventory, never a deletion measurement, and honors manual rescans", async () => {
    const { id, current, call, home } = await fixture();
    finish(current, id, 1);
    const dir = path.join(home, "clones", id, "dev-1");
    const read = vi.spyOn(fs.promises, "readdir");
    const list = async (reuse = true) => {
      const result = await call("swarm_storage", reuse ? { reuseMeasurements: true } : {});
      return result.teams.find((t: { library: string }) => t.library === "current").bytes;
    };
    try {
      expect(await list()).toBe(5);
      read.mockClear();
      expect(await list()).toBe(5);
      expect(read.mock.calls.some(([p]) => p === dir)).toBe(false);
      fs.writeFileSync(path.join(dir, "added"), "123");
      const plan = await call("swarm_storage", { library: "current", id, scope: "workspace" });
      expect(plan.bytes).toBe(8);
      await vi.waitFor(async () => expect(await list()).toBe(8));
      read.mockClear();
      expect(await list(false)).toBe(8);
      expect(read.mock.calls.some(([p]) => p === dir)).toBe(true);
    } finally {
      read.mockRestore();
    }
  }
);

it("overlaps independent team previews but returns targets in request order", async () => {
  const { id, current, old, call, test } = await fixture();
  finish(current, id, 1);
  finish(old, id, 1);
  let active = 0, peak = 0;
  test.onRead = () => {
    peak = Math.max(peak, ++active);
    queueMicrotask(() => active--);
  };
  const targets = ["current", "legacy"].map(library => ({ id, library }));
  const result = await call("swarm_manage", { action: "preview_delete", scope: "workspace", targets });
  expect(result.plans.map((p: { library: string }) => p.library)).toEqual(["current", "legacy"]);
  expect(peak).toBe(2);
});

it("shares directory enumeration across concurrent full inventory requests", async () => {
  const { home, id, lib } = await fixture();
  const dir = path.join(home, "clones", id, "dev-1");
  const read = vi.spyOn(fs.promises, "readdir");
  try {
    const [a, b] = await Promise.all([lib.scan(), lib.scan()]);
    expect(a.teams.map(t => t.bytes)).toEqual(b.teams.map(t => t.bytes));
    expect(read.mock.calls.filter(([p]) => p === dir)).toHaveLength(1);
  } finally {
    read.mockRestore();
  }
});

it("fresh scans never reuse a finished read waiting for another directory", async () => {
  const { home, root, id } = await fixture();
  const inventory = new WorkspaceInventory(false);
  const job = (base: string) => ({ dir: path.join(base, "clones", id, "dev-1"), instance: "dev#1" });
  const fast = job(home), slow = job(root);
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  const read = fs.promises.readdir.bind(fs.promises);
  const spy = vi.spyOn(fs.promises, "readdir").mockImplementation(async (...args) => {
    if (args[0] === slow.dir) await gate;
    return read(...args);
  });
  try {
    const initial = inventory.scan([fast], false);
    const blocked = inventory.scan([slow], false);
    // The first folder should be observable even before the slower read ends.
    const first = await Promise.race([initial, new Promise<null>(resolve => setTimeout(() => resolve(null), 500))]);
    fs.writeFileSync(path.join(fast.dir, "new"), "more");
    const newer = inventory.scan([fast], false);
    unblock();
    await blocked;
    expect((await newer)[0]?.bytes).toBe(9);
    expect(first?.[0]?.bytes).toBe(5);
  } finally {
    unblock();
    await inventory.close();
    spy.mockRestore();
  }
});

it("settles queued reads on shutdown without starting them", async () => {
  const { home, id } = await fixture();
  const inventory = new WorkspaceInventory(false);
  const job = { dir: path.join(home, "clones", id, "dev-1"), instance: "dev#1" };
  const queued = inventory.scan([job], false);
  await inventory.close();
  expect(await queued).toEqual([null]);
  expect(await inventory.scan([job], false)).toEqual([null]);
});

it("starts both inventory reads without waiting for the other library to finish", async () => {
  const { lib } = await fixture();
  const first = lib.get("current");
  const second = lib.get("legacy");
  const scan = first.scan.bind(first);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const a = vi.spyOn(first, "scan").mockImplementation(async () => { await gate; return scan(); });
  const b = vi.spyOn(second, "scan");
  const pending = lib.scan();
  try {
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  } finally {
    release();
    const result = await pending;
    expect(result.teams.map(t => t.library)).toEqual(["current", "legacy"]);
  }
});

it("syncs pending previews without rescanning, leaking across chats or cancelling a replacement", async () => {
  const { id, current, call, lib } = await fixture();
  finish(current, id, 1);
  const scan = vi.spyOn(lib, "scan");
  const stage = () => call("swarm_manage", {
    action: "preview_delete", scope: "workspace", targets: [{ library: "current", id }]
  });
  const poll = (batchToken?: string, who?: string) =>
    call("swarm_storage", { pendingOnly: true, batchToken }, who);
  expect(await poll()).toEqual({ pending: null });
  await stage();
  const { pending: first } = await poll();
  expect(first.plans[0].id).toBe(id);
  expect(await poll(first.batchToken)).toEqual({ unchanged: true });
  expect(await poll(first.batchToken, "other-chat")).toEqual({ pending: null });
  await stage();
  const { pending: second } = await poll(first.batchToken);
  expect(second.batchToken).not.toBe(first.batchToken);
  await call("swarm_storage", { cancelBatch: true, batchToken: first.batchToken });
  expect(await poll(second.batchToken)).toEqual({ unchanged: true });
  await call("swarm_storage", { cancelBatch: true, batchToken: second.batchToken });
  expect(await poll(second.batchToken)).toEqual({ pending: null });
  expect(scan).not.toHaveBeenCalled();
});

it.each(["agent", "single"])("keeps %s cleanup previews valid for exactly 12 hours", async (source) => {
  const { id, current, call, home } = await fixture();
  finish(current, id, 1);
  const started = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(started);
  try {
    const library = "current";
    const preview = source === "agent"
      ? await call("swarm_manage", { action: "preview_delete", scope: "workspace", targets: [{ id, library }] })
      : await call("swarm_storage", { library, id, scope: "workspace" });
    const expires = started + 12 * 60 * 60 * 1000;
    expect(preview.expires).toBe(expires);
    clock.mockReturnValue(expires - 1);
    const ticket = source === "agent" ? (await call("swarm_storage", {})).pending : preview;
    expect(ticket.expires).toBe(expires);
    const params = source === "agent" ? { batchToken: ticket.batchToken } : { library, token: ticket.token };
    // Reaching the separate discard check proves the original ticket is still valid.
    await expect(call("swarm_cleanup", params)).rejects.toThrow(/丢弃/);
    clock.mockReturnValue(expires);
    await expect(call("swarm_cleanup", { ...params, discardWorkspaces: true })).rejects.toThrow(/失效/);
    expect((await call("swarm_storage", {})).pending).toBeFalsy();
    expect(fs.existsSync(path.join(home, "clones", id, "dev-1", "changes"))).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

it("does not revive a deletion ticket after protection is toggled", async () => {
  const { id, current, call } = await fixture();
  finish(current, id, 1);
  const targets = [{ id, library: "current" }];
  const preview = async () => (await call("swarm_storage", { scope: "workspace", targets })).batchToken;
  const commit = (batchToken: string) => call("swarm_cleanup", { batchToken, discardWorkspaces: true });
  const token = await preview();
  for (const days of [7, 0]) await call("swarm_manage", { action: "protect", targets, days });
  await expect(commit(token)).rejects.toThrow(/失效/);
});

it("can archive without deleting or even reading a dirty workspace; reports partial batches", async () => {
  const { id, call, current, old, home } = await fixture();
  finish(current, id, 1);
  const targets = [
    { id, library: "current" },
    { id, library: "legacy" }
  ];
  const result = await call("swarm_manage", { action: "archive", targets });
  expect(result.results[0].status).toBe("ok");
  expect(result.results[1]).toMatchObject({
    status: "skipped",
    blockers: expect.arrayContaining([
      expect.objectContaining({
        reason: expect.stringContaining("看板"),
        suggestion: expect.any(String)
      })
    ])
  });
  expect(old.getSwarm(id)?.status).toBe("ACTIVE");
  expect(fs.readFileSync(path.join(home, "clones", id, "dev-1", "changes"), "utf8")).toBe("dirty");
  await expect(
    call("swarm_manage", { action: "archive", targets: [targets[0], targets[0]] })
  ).rejects.toThrow();
});

it("never automatically closes a team with a missing or unreadable worker; points at the affected session", async () => {
  const { current, id, lib, call, test } = await fixture();
  current.setSwarmBoardEndpoint(id, null, null);
  current.setCoordinatorThread(id, "origin", "bridge", 2);
  const detail = async () =>
    (await call("swarm_manage", { action: "list", library: "current" })).teams[0].blockers.find(
      (b: { member: string }) => b.member === "dev#1"
    );
  test.onRead = () => {
    throw Error("secret error payload");
  };
  await lib.sweep();
  expect(await detail()).toMatchObject({
    threadId: "new-worker",
    member: "dev#1",
    reason: "无法读取会话状态",
    suggestion: expect.any(String)
  });
  test.onRead = () => {};
  current.updateMemberRuntime(id, "dev#1", { threadId: null }, 3);
  await lib.sweep();
  expect(await detail()).toMatchObject({ threadId: null, member: "dev#1", reason: "成员缺少会话 ID" });
  expect(current.getSwarm(id)?.status).toBe("ACTIVE");
});

it("blocks automation when two members claim the same conversation", async () => {
  const { current, id, lib, call } = await fixture();
  current.setSwarmBoardEndpoint(id, null, null);
  current.setCoordinatorThread(id, "new-worker", "bridge", 2);
  await lib.sweep();
  expect(current.getSwarm(id)?.status).toBe("ACTIVE");
  const [t] = (await call("swarm_manage", { action: "list", library: "current" })).teams;
  expect(t.blockers).toContainEqual(
    expect.objectContaining({ threadId: "new-worker", reason: expect.stringContaining("重复") })
  );
});

it("requires an idle host observation only for automatic archive of disconnected teams", async () => {
  const { id, current, test, lib, call } = await fixture();
  current.setCoordinatorThread(id, "origin", "bridge", 1);
  current.setSwarmBoardEndpoint(id, null, null);
  test.unloaded = true;
  await lib.sweep();
  expect(current.getSwarm(id)?.status).toBe("ACTIVE");
  const [team] = (await call("swarm_manage", { action: "list", library: "current" })).teams;
  expect(team.autoBlockers).toContainEqual(
    expect.objectContaining({
      threadId: "new-worker",
      reason: expect.stringContaining("未加载"),
      suggestion: expect.any(String)
    })
  );
  const [result] = (await call("swarm_manage", { action: "archive", targets: [{ library: "current", id }] }))
    .results;
  expect(result.status).toBe("ok");
});

it("finds an archived team by worker thread or member even without blockers", async () => {
  const { current, id, call } = await fixture();
  finish(current, id, 1);
  await call("swarm_manage", { action: "archive", targets: [{ library: "current", id }] });
  for (const search of ["new-worker", "dev#1"]) {
    const info = await call("swarm_manage", { action: "list", search, status: "ARCHIVED" });
    expect(info.teams.map((t: any) => t.id)).toEqual([id]);
    expect(info.teams[0].blockers).toEqual([]);
  }
});

it("invalidates an already queued target after a protection toggle from a second writer", async () => {
  const { current, old, oldDb, id, call, test, root } = await fixture();
  finish(current, id, 1);
  finish(old, id, 1);
  const targets = [
    { library: "current", id },
    { library: "legacy", id }
  ];
  const plan = await call("swarm_storage", { scope: "workspace", targets });
  test.onRead = () => {
    test.onRead = () => {};
    const writer = new SwarmStore(oldDb, { existingOnly: true });
    try {
      writer.protectStorage(id, -1);
      writer.protectStorage(id, 0);
    } finally {
      writer.close();
    }
  };
  const outcome = await call("swarm_cleanup", { batchToken: plan.batchToken, discardWorkspaces: true });
  expect(outcome.results.map((r: any) => r.status)).toEqual(["ok", "skipped"]);
  expect(fs.readFileSync(path.join(root, "clones", id, "dev-1", "changes"), "utf8")).toBe("dirty");
});

it("lets the operator inspect unloaded legacy threads without treating them as verified idle", async () => {
  const { id, test, recover, old, stop } = await fixture();
  test.unloaded = true;
  await stop();
  const review = await recover();
  expect(review.unloaded).toEqual(["old-worker"]);
  expect(old.getSwarm(id)?.status).toBe("ACTIVE");
});
