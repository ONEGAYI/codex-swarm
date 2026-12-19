import { createServer } from "node:net";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { expect, it, afterEach } from "vitest";
import { SwarmStore } from "../../src/store/swarm-store.js";
import { StorageLibraries } from "../../src/engine/storage-libraries.js";
import { storageCall } from "../../src/mcp/storage.js";
import type { IAppServerClient } from "../../src/shared/contracts.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});
async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "test-libraries-"));
  const home = path.join(root, "swarm-local");
  const oldDb = path.join(root, "state-v3.sqlite");
  const old = new SwarmStore(oldDb),
    current = new SwarmStore(path.join(home, "state-v3.sqlite"));
  const test = { busy: false };
  const host = {
    async request(method: string, { threadId }: { threadId: string }) {
      if (method !== "thread/read") throw Error("Unexpected host action");
      return { thread: { id: threadId, status: { type: test.busy ? "active" : "idle" } } };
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
  return { root, home, id, current, old, oldDb, stop, call, confirm, recover, test };
}

it("reads old teams without migrating on scan; recovery never removes resources, same IDs stay separate", async () => {
  const { root, home, id, current, old, oldDb, call, stop, confirm, recover } = await fixture();
  const scan = await call("swarm_storage", {});
  expect(scan.teams.map((t: any) => t.library).sort()).toEqual(["current", "legacy"]);
  expect(JSON.stringify(scan)).not.toContain("test-secret");
  await expect(recover()).rejects.toThrow(/在线|连接/);
  await stop();
  expect((await call("swarm_storage", {})).teams.find((t: any) => t.library === "legacy").suspected).toBe(true);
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
  await confirm(pending.token);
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
