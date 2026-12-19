import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { it, expect, afterEach } from "vitest";
import { SwarmStore } from "../../src/store/swarm-store.js";
import { StorageManager } from "../../src/engine/storage-manager.js";
import { WorkspaceManager } from "../../src/engine/workspace-manager.js";
import type { IAppServerClient } from "../../src/shared/contracts.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanups.splice(0).reverse()) f();
});
async function setup(mode: "branch" | "share" | "inherit" = "branch") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-storage-"));
  const repo = path.join(home, "project");
  const store = new SwarmStore(path.join(home, "state-v3.sqlite"));
  cleanups.push(() => {
    store.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "test");
  fs.writeFileSync(path.join(repo, "a"), "original");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  const swarmId = "test-team";
  store.createSwarm({
    swarmId,
    repoRoot: repo,
    cwd: repo,
    coordinatorThreadId: "main",
    coordinatorModel: "mock"
  });
  store.setWorkerTemplateThread(swarmId, "template");
  const wm = new WorkspaceManager({ store, swarmHome: home });
  const { workspacePath: dir, gitBranch } = await wm.prepareWorkspace({
    swarmId,
    repoRoot: repo,
    baseCwd: repo,
    logicalName: "dev",
    generation: 1,
    mode,
    ownedPaths: []
  });
  store.addMember({
    swarmId,
    logicalName: "dev",
    threadId: "worker",
    parentInstanceId: "coordinator#1",
    runState: "stopped",
    workspaceMode: mode,
    workspacePath: dir,
    gitBranch,
    model: "mock",
    sandboxMode: "workspace-write"
  });
  store.updateMemberRuntime(swarmId, "coordinator#1", { runState: "stopped" });
  store.appendMessage({
    swarmId,
    channelName: "main",
    senderName: "dev",
    senderInstanceId: "dev#1",
    kind: "discovery",
    text: "keep"
  });
  store.setSwarmStatus(swarmId, "COMPLETED");
  const deleted: string[] = [];
  const sessions = path.join(home, "sessions");
  fs.mkdirSync(sessions);
  const file = (id: string) => path.join(sessions, "rollout-" + id + ".jsonl");
  for (const id of ["main", "worker", "template"])
    fs.writeFileSync(
      file(id),
      id === "template"
        ? JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "developer",
              content: [{ type: "input_text", text: "Codex Swarm worker template." }]
            }
          })
        : id
    );
  const host = {
    busy: false,
    fail: false,
    parent: "template",
    async request(method: string, { threadId: id }: { threadId: string }) {
      if (method === "thread/read")
        return {
          thread: {
            id,
            path: file(id),
            attachedToThreadId: id === "worker" ? host.parent : null,
            status: { type: host.busy ? "active" : "idle" }
          }
        };
      if (method === "thread/delete") {
        if (id === "template" && host.fail) throw Error("test failure");
        deleted.push(id);
        fs.unlinkSync(file(id));
        return {};
      }
      throw Error(method);
    }
  };
  const service = new StorageManager(store, host as unknown as IAppServerClient, home, home);
  const preview = (scope: "workspace" | "history" | "all") => service.preview("chat", swarmId, scope);
  const apply = async (scope: "workspace" | "history" | "all") =>
    service.confirm("chat", (await preview(scope)).token);
  return { home, dir, repo, service, store, swarmId, deleted, host, preview, apply, file };
}

for (const mode of ["branch", "share"] as const) {
  it("releases only a clean integrated " + mode + " workspace", async () => {
    const { dir, repo, deleted, apply, store, swarmId } = await setup(mode);
    const result = await apply("workspace");
    expect(result.removedBytes).toBeGreaterThan(0);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(path.join(repo, "a"))).toBe(true);
    expect(deleted).toEqual([]);
    expect(store.getSwarm(swarmId)?.headSeq).toBe(1);
    expect(store.listWorkerThreadIdsForCleanup(swarmId)).toEqual(["worker"]);
  });
  it("clears unmerged commits and dirty files by explicit choice: " + mode, async () => {
    const { dir, repo, deleted, service, preview } = await setup(mode);
    fs.writeFileSync(path.join(dir, "result"), "important");
    git(dir, "add", ".");
    git(dir, "-c", "user.email=test@example.invalid", "-c", "user.name=test", "commit", "-qm", "work");
    const plan = await preview("workspace");
    fs.writeFileSync(path.join(dir, "a"), "after preview");
    await service.confirm("chat", plan.token);
    expect(deleted).toEqual([]);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.readFileSync(path.join(repo, "a"), "utf8")).toBe("original");
  });
}
it("locks ACTIVE, including idle teams, and rechecks before deletion", async () => {
  const { preview, service, swarmId, store, deleted } = await setup();
  const { token } = await preview("history");
  store.setSwarmStatus(swarmId, "ACTIVE");
  await expect(service.confirm("chat", token)).rejects.toThrow(/运行|结束/);
  await expect(preview("all")).rejects.toThrow();
  store.setSwarmStatus(swarmId, "COMPLETED");
  store.updateMemberRuntime(swarmId, "dev#1", { runState: "waiting" });
  await expect(preview("workspace")).rejects.toThrow();
  expect(deleted).toEqual([]);
});
it("deletes only verified child history and preserves messages, main chat and workspace", async () => {
  const { dir, preview, service, deleted, store, swarmId, file } = await setup();
  const plan = await preview("history");
  await expect(service.confirm("another", plan.token)).rejects.toThrow();
  await service.confirm("chat", plan.token);
  await expect(service.confirm("chat", plan.token)).rejects.toThrow();
  expect(deleted).toEqual(["worker", "template"]);
  expect(fs.existsSync(file("main"))).toBe(true);
  expect(fs.existsSync(dir)).toBe(true);
  expect(store.listMessagesBefore(swarmId, 2, 5)[0]?.bodyText).toBe("keep");
  expect(store.listWorkerThreadIdsForCleanup(swarmId)).toEqual([]);
});
it("blocks unverified or active threads and resumes a partial history cleanup", async () => {
  const { preview, apply, deleted, host, store, swarmId } = await setup("inherit");
  host.parent = "another";
  await expect(preview("history")).rejects.toThrow();
  host.parent = "template";
  host.busy = true;
  await expect(preview("history")).rejects.toThrow();
  host.busy = false;
  host.fail = true;
  await expect(apply("history")).rejects.toThrow();
  expect(store.getSwarm(swarmId)).toBeTruthy();
  host.fail = false;
  await apply("history");
  expect(deleted).toEqual(["worker", "template"]);
});
it("never removes inherited roots and keeps unowned directories out of full cleanup", async () => {
  const { dir, home, service, apply, store, swarmId } = await setup("inherit");
  const leftover = path.join(home, "clones", "unrelated", "other");
  fs.mkdirSync(leftover, { recursive: true });
  expect((await service.scan()).orphans).toContain(leftover);
  await apply("all");
  expect(store.getSwarm(swarmId)).toBeNull();
  expect(fs.existsSync(dir) && fs.existsSync(leftover)).toBe(true);
});
it("allows ignored files but refuses a replaced directory link", async () => {
  const { dir, repo, preview } = await setup();
  fs.writeFileSync(path.join(dir, ".git/info/exclude"), "*.private\n");
  fs.writeFileSync(path.join(dir, "result.private"), "keep");
  expect((await preview("workspace")).workspaces.length).toBe(1);
  fs.renameSync(dir, dir + ".old");
  fs.symlinkSync(repo, dir, "junction");
  await expect(preview("workspace")).rejects.toThrow();
});

it("can release a branch clone after its result was merged upstream", async () => {
  const { dir, repo, apply } = await setup();
  fs.writeFileSync(path.join(dir, "done"), "output");
  git(dir, "add", ".");
  git(dir, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "submitted");
  git(repo, "fetch", "-q", dir, "HEAD");
  git(repo, "merge", "--ff-only", "FETCH_HEAD");
  await apply("workspace");
  expect(fs.readFileSync(path.join(repo, "done"), "utf8")).toBe("output");
});
it("rechecks that no other team uses the directory or its descendants", async () => {
  const { dir, service, store, preview } = await setup();
  const { token } = await preview("workspace");
  store.createSwarm({ swarmId: "live", cwd: path.join(dir, "child"), repoRoot: dir, coordinatorModel: "mock" });
  await expect(service.confirm("chat", token)).rejects.toThrow(/其他团队/);
  expect(fs.existsSync(dir)).toBe(true);
});
it("does not allow a workspace to disappear from full cleanup after being replaced", async () => {
  const { dir, preview, service } = await setup();
  const { token } = await preview("all");
  fs.renameSync(dir, dir + ".moved");
  await expect(service.confirm("chat", token)).rejects.toThrow();
});
it("allows manual cleanup of a clone containing a stash", async () => {
  const { dir, preview } = await setup();
  fs.writeFileSync(path.join(dir, "a"), "unsaved");
  git(dir, "stash", "push", "-q");
  expect((await preview("all")).workspaces).toHaveLength(1);
});

it("persists 7/30-day or permanent protection and invalidates a pending confirmation", async () => {
  const { service, store, swarmId, home, preview, apply, deleted } = await setup("inherit");
  const { token } = await preview("all");
  const before = Date.now();
  for (const days of [7, 30] as const) {
    service.protect(swarmId, days);
    expect((await service.scan()).teams[0]?.protectedUntil).toBeGreaterThanOrEqual(before + days * 86400000);
    await expect(preview("history")).rejects.toThrow(/保留/);
  }
  service.protect(swarmId, -1);
  const other = new SwarmStore(path.join(home, "state-v3.sqlite"), { readOnly: true });
  try {
    expect(other.protectedUntil(swarmId)).toBe(-1);
  } finally {
    other.close();
  }
  await expect(service.confirm("chat", token)).rejects.toThrow();
  expect(deleted).toEqual([]);
  expect(store.getSwarm(swarmId)).toBeTruthy();
  service.protect(swarmId, 0);
  await apply("all");
  expect(store.getSwarm(swarmId)).toBeNull();
});
it("does not delete the template or a branch while a child is active in the host", async () => {
  const { host, preview } = await setup("branch");
  host.busy = true;
  await expect(preview("workspace")).rejects.toThrow(/运行/);
});

it("won't accept an ordinary user chat mentioning the template as the Swarm template", async () => {
  const { preview, file, deleted } = await setup("inherit");
  fs.writeFileSync(
    file("template"),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Codex Swarm worker template." }]
      }
    })
  );
  await expect(preview("history")).rejects.toThrow(/模板/);
  expect(deleted).toEqual([]);
});
it("blocks late registration of a foreign worker as a coordinator", async () => {
  const { store, preview, deleted } = await setup("inherit");
  store.createSwarm({
    swarmId: "foreign",
    coordinatorThreadId: "worker",
    cwd: "unused",
    repoRoot: null,
    coordinatorModel: "mock"
  });
  await expect(preview("history")).rejects.toThrow(/主聊天/);
  expect(deleted).toEqual([]);
});

it("finds archived and missing origins from a different session, without attaching or touching the active namesake", async () => {
  const { store, service, swarmId, repo, home, dir, deleted, file } = await setup();
  const other = path.join(home, "other", "project");
  fs.mkdirSync(other, { recursive: true });
  store.setSwarmStatus(swarmId, "ARCHIVED");
  store.createSwarm({
    swarmId: "another",
    coordinatorThreadId: "new",
    coordinatorModel: "mock",
    repoRoot: other,
    cwd: other
  });
  const db = new DatabaseSync(path.join(home, "state_5.sqlite"));
  try {
    db.exec(
      "CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,cwd TEXT,attached_thread_parent_id TEXT,archived INTEGER)"
    );
    for (const id of ["main", "template", "worker", "new"])
      db.prepare("INSERT INTO threads VALUES(?,?,?,?,?)").run(
        id,
        file(id),
        id === "new" ? other : repo,
        id === "worker" ? "template" : null,
        id === "main" ? 1 : 0
      );
    const list = (await service.scan()).teams;
    expect(list.find((t) => t.id === swarmId)).toMatchObject({
      projectPath: repo,
      originId: "main",
      originState: "archived",
      status: "ARCHIVED",
      locked: ""
    });
    expect(list.find((t) => t.id === "another")).toMatchObject({
      projectPath: other,
      originState: "present",
      status: "ACTIVE"
    });
    const plan = await service.preview("second", swarmId, "workspace");
    expect(plan).toMatchObject({ projectPath: repo, originId: "main" });
    await expect(service.confirm("third", plan.token)).rejects.toThrow();
    await service.confirm("second", plan.token);
    expect(fs.existsSync(dir)).toBe(false);
    db.exec("DELETE FROM threads WHERE id='main'");
    fs.renameSync(repo, repo + ".moved");
    expect((await service.scan()).teams.find((t) => t.id === swarmId)).toMatchObject({
      originState: "missing",
      projectMissing: true
    });
    await service.confirm("second", (await service.preview("second", swarmId, "all")).token);
    expect(deleted).toEqual(["worker", "template"]);
    expect(store.getSwarm("another")?.status).toBe("ACTIVE");
    expect(store.getSwarm(swarmId)).toBeNull();
  } finally {
    db.close();
  }
});
it("does not substitute the current repository if a former project path is missing", async () => {
  const { store, service, swarmId, repo, dir, deleted } = await setup();
  fs.renameSync(repo, repo + ".moved");
  const old = (await service.scan()).teams.find((t) => t.id === swarmId);
  expect(old?.projectMissing).toBe(true);
  const history = await service.preview("other-chat", swarmId, "history");
  await service.confirm("other-chat", history.token);
  expect(fs.existsSync(dir)).toBe(true);
  expect(deleted).toEqual(["worker", "template"]);
  const workspace = await service.preview("other-chat", swarmId, "workspace");
  await service.confirm("other-chat", workspace.token);
  expect(fs.existsSync(dir)).toBe(false);
  expect(store.getSwarm(swarmId)).toBeTruthy();
});

it("does not touch an inaccessible or misdirected workspace when cleaning history", async () => {
  const { dir, repo, apply, service, deleted } = await setup();
  fs.renameSync(dir, dir + ".saved");
  fs.symlinkSync(repo, dir, "junction");
  expect((await service.scan()).teams[0]?.locked).toBe("");
  await apply("history");
  expect(deleted).toEqual(["worker", "template"]);
  expect(fs.existsSync(path.join(repo, "a"))).toBe(true);
  await expect(apply("workspace")).rejects.toThrow();
});
