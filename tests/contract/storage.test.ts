import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import os from "node:os";
import * as zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { it, expect, afterEach, vi } from "vitest";
import { SwarmStore } from "../../src/store/swarm-store.js";
import { StorageLibraries } from "../../src/engine/storage-libraries.js";
import { storageCall } from "../../src/mcp/storage.js";
import { StorageBatch } from "../../src/engine/storage-batch.js";
import { StorageManager } from "../../src/engine/storage-manager.js";
import { inspectWorkspace } from "../../src/engine/storage-cache.js";
import { WorkspaceManager } from "../../src/engine/workspace-manager.js";
import type { IAppServerClient } from "../../src/shared/contracts.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanups.splice(0).reverse()) f();
});
async function setup(mode: "branch" | "share" | "inherit" = "branch") {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-storage-")));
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
    path: file,
    parent: "template",
    async request(method: string, { threadId: id }: { threadId: string }) {
      if (method === "thread/read")
        return {
          thread: {
            id,
            path: host.path(id),
            attachedToThreadId: id === "worker" ? host.parent : null,
            status: { type: host.busy ? "active" : "idle" }
          }
        };
      if (method === "thread/delete") {
        if (id === "template" && host.fail) throw Error("test failure");
        deleted.push(id);
        const reported = host.path(id);
        fs.unlinkSync(fs.existsSync(reported) ? reported : reported + ".zst");
        return {};
      }
      throw Error(method);
    }
  };
  const service = new StorageManager(store, host as unknown as IAppServerClient, home, home);
  const preview = (scope: "workspace" | "history" | "all") => service.preview("chat", swarmId, scope);
  const apply = async (scope: "workspace" | "history" | "all") =>
    service.confirm("chat", (await preview(scope)).token, true);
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
    await expect(service.confirm("chat", plan.token, true)).rejects.toThrow(/变/);
    expect(fs.existsSync(dir)).toBe(true);
    const updated = await preview("workspace");
    await expect(service.confirm("chat", updated.token)).rejects.toThrow(/丢弃/);
    await service.confirm("chat", updated.token, true);
    expect(deleted).toEqual([]);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.readFileSync(path.join(repo, "a"), "utf8")).toBe("original");
  });
}
it("locks ACTIVE and unfinished turns, not old member labels, and rechecks before deletion", async () => {
  const { preview, service, swarmId, store, deleted } = await setup();
  const { token } = await preview("history");
  store.setSwarmStatus(swarmId, "ACTIVE");
  await expect(service.confirm("chat", token)).rejects.toThrow(/运行|结束/);
  await expect(preview("all")).rejects.toThrow();
  store.setSwarmStatus(swarmId, "COMPLETED");
  store.updateMemberRuntime(swarmId, "dev#1", { runState: "waiting" });
  expect((await preview("workspace")).workspaces).toHaveLength(1);
  store.updateMemberRuntime(swarmId, "dev#1", { activeTurnId: "turn-in-flight" });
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
function compress(file: string) {
  const data = zlib.zstdCompressSync(fs.readFileSync(file));
  fs.writeFileSync(file + ".zst", data);
  fs.unlinkSync(file);
  return data.length;
}

const withZstd = it.runIf(typeof zlib.zstdCompressSync === "function");
withZstd("previews and completes full cleanup with compressed rollouts behind logical JSONL paths", async () => {
  const { preview, service, swarmId, store, file, deleted } = await setup("inherit");
  const bytes = compress(file("worker")) + compress(file("template"));
  const plan = await preview("all");
  expect(plan.bytes).toBe(bytes);
  expect(plan.threads.map(t => t.file)).toEqual([file("worker") + ".zst", file("template") + ".zst"]);
  await expect(service.confirm("chat", plan.token)).resolves.toMatchObject({
    boardRemoved: true, threads: 2, removedBytes: bytes
  });
  expect(deleted).toEqual(["worker", "template"]);
  expect(store.getSwarm(swarmId)).toBeNull();
  expect(fs.readFileSync(file("main"), "utf8")).toBe("main");
});

withZstd("counts compressed rollouts in archived sessions and accepts explicit compressed paths", async () => {
  const { file, home, host, service, preview, swarmId, store } = await setup("inherit");
  const dir = path.join(home, "archived_sessions");
  fs.mkdirSync(dir);
  const archived = path.join(dir, path.basename(file("worker")));
  fs.renameSync(file("worker"), archived);
  const bytes = compress(archived) + fs.statSync(file("template")).size;
  const index = new DatabaseSync(path.join(home, "state_5.sqlite"));
  try {
    index.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,cwd TEXT,attached_thread_parent_id TEXT,archived INTEGER)");
    const insert = index.prepare("INSERT INTO threads VALUES(?,?,?,?,?)");
    insert.run("worker", archived, home, "template", 1);
    insert.run("template", file("template"), home, null, 0);
  } finally {
    index.close();
  }
  host.path = id => id === "worker" ? archived + ".zst" : file(id);
  expect((await service.scan()).teams[0]).toMatchObject({ unknown: 0, historyBytes: bytes });
  const plan = await preview("history");
  expect(plan.bytes).toBe(bytes);
  expect(plan.threads[0]?.file).toBe(archived + ".zst");
  await expect(service.confirm("chat", plan.token)).resolves.toMatchObject({
    boardRemoved: false, threads: 2, removedBytes: bytes
  });
  expect(fs.existsSync(archived + ".zst")).toBe(false);
  expect(store.getSwarm(swarmId)).toBeTruthy();
});

withZstd("still inspects compressed templates for real user messages, including trailing frames", async () => {
  const { file, preview, deleted } = await setup("inherit");
  const template = file("template");
  const original = fs.readFileSync(template);
  const user = "\n" + JSON.stringify({ type: "event_msg", payload: { type: "user_message" } });
  fs.appendFileSync(template, user);
  compress(template);
  await expect(preview("all")).rejects.toThrow(/模板含用户/);
  fs.writeFileSync(template + ".zst", Buffer.concat([zlib.zstdCompressSync(original), zlib.zstdCompressSync(user)]));
  await expect(preview("history")).rejects.toThrow(/模板/);
  fs.writeFileSync(template + ".zst", "broken");
  await expect(preview("all")).rejects.toThrow(/模板.*template/);
  expect(deleted).toEqual([]);
});

withZstd("requires a fresh preview on compression and rejects ambiguous or missing rollouts", async () => {
  const { file, preview, service, deleted, store, swarmId } = await setup("inherit");
  const plan = await preview("all");
  const worker = file("worker");
  compress(worker);
  await expect(service.confirm("chat", plan.token)).rejects.toThrow(/变/);
  fs.writeFileSync(worker, "different");
  await expect(preview("history")).rejects.toThrow(/worker.*同时/);
  fs.unlinkSync(worker);
  fs.unlinkSync(worker + ".zst");
  await expect(preview("all")).rejects.toThrow(/worker.*找不到.*重新/);
  expect(deleted).toEqual([]);
  expect(store.getSwarm(swarmId)).toBeTruthy();
});

withZstd("rejects a compressed rollout reached through an escaping junction", async () => {
  const { file, home, host, preview, deleted } = await setup("inherit");
  const outside = path.join(home, "elsewhere");
  const link = path.join(home, "sessions", "linked");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, link, "junction");
  const name = path.basename(file("worker"));
  fs.renameSync(file("worker"), path.join(outside, name));
  compress(path.join(outside, name));
  host.path = id => id === "worker" ? path.join(link, name) : file(id);
  await expect(preview("all")).rejects.toThrow(/worker/);
  expect(deleted).toEqual([]);
});

withZstd("retains the board and worker registration if the host leaves a compressed copy", async () => {
  const { file, host, apply, store, swarmId } = await setup("inherit");
  const original = host.request;
  host.request = async (method, params) => {
    if (method === "thread/delete" && params.threadId === "worker") {
      compress(file("worker"));
      return {};
    }
    return original(method, params);
  };
  await expect(apply("all")).rejects.toThrow(/仍存在/);
  expect(store.listWorkerThreadIdsForCleanup(swarmId)).toEqual(["worker"]);
  expect(fs.existsSync(file("template"))).toBe(true);
  expect(fs.existsSync(file("worker") + ".zst")).toBe(true);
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
  store.createSwarm({
    swarmId: "live",
    cwd: path.join(dir, "child"),
    repoRoot: dir,
    coordinatorModel: "mock"
  });
  await expect(service.confirm("chat", token, true)).rejects.toThrow(/其他团队/);
  expect(fs.existsSync(dir)).toBe(true);
});
it("does not allow a workspace to disappear from full cleanup after being replaced", async () => {
  const { dir, preview, service } = await setup();
  const { token } = await preview("all");
  fs.renameSync(dir, dir + ".moved");
  await expect(service.confirm("chat", token, true)).rejects.toThrow();
});
it("allows manual cleanup of a clone containing a stash", async () => {
  const { dir, preview } = await setup();
  fs.writeFileSync(path.join(dir, "a"), "unsaved");
  git(dir, "stash", "push", "-q");
  const plan = await preview("all");
  expect(plan.workspaces).toHaveLength(1);
  expect(plan.risks[0]?.warnings).toEqual(["独立克隆含 stash"]);
});

it("checks workspace ownership without loading every team's roster", async () => {
  const { store, preview, repo } = await setup();
  for (let i = 0; i < 10; i++)
    store.createSwarm({ swarmId: "other-" + i, cwd: repo, repoRoot: repo, coordinatorModel: "mock" });
  const members = vi.spyOn(store, "listMembers");
  const plan = await preview("workspace");
  expect(plan.workspaces).toHaveLength(1);
  expect(members.mock.calls.some(([id]) => id.startsWith("other-"))).toBe(false);
});

it("preserves aggregate inventory and nested cache detection in a dedicated scanner", async () => {
  const { dir } = await setup();
  cacheFixture(dir);
  const expected = await inspectWorkspace(dir, "dev#1");
  const read = vi.spyOn(fs.promises, "readdir");
  try {
    expect(await inspectWorkspace(dir, "dev#1", true)).toEqual(expected);
    expect(read).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
  }
});

it("overlaps bounded directory reads and still counts each file exactly once", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-dir-read-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 21; i++) {
    const sub = path.join(root, String(i));
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, "data"), "abc");
  }
  const read = fs.promises.readdir.bind(fs.promises);
  let active = 0, peak = 0;
  const spy = vi.spyOn(fs.promises, "readdir").mockImplementation(async (...args) => {
    peak = Math.max(peak, ++active);
    try { return await read(...args); } finally { active--; }
  });
  try {
    expect(await inspectWorkspace(root)).toMatchObject({ bytes: 63, files: 21, caches: [] });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
    expect(active).toBe(0);
  } finally {
    spy.mockRestore();
  }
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
    await service.confirm("second", plan.token, true);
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
it("keeps the board and linked worktree when a Git lock is added after preview", async () => {
  const { dir, repo, preview, service, store, swarmId, deleted } = await setup("share");
  const plan = await preview("all");
  git(repo, "worktree", "lock", "--reason", "operator", dir);
  await expect(service.confirm("chat", plan.token, true)).rejects.toThrow(/锁定/);
  await expect(preview("workspace")).rejects.toThrow(/锁定/);
  expect(fs.existsSync(path.join(dir, ".git"))).toBe(true);
  expect(store.getSwarm(swarmId)?.status).toBe("COMPLETED");
  expect(deleted).toEqual([]);
  git(repo, "worktree", "unlock", dir);
  expect((await preview("workspace")).workspaces).toHaveLength(1);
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
  await service.confirm("other-chat", workspace.token, true);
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

it("warns about unmerged and dirty work before deletion and skips a changed preview", async () => {
  const { swarmId: id, service, dir, store } = await setup();
  const batch = new StorageBatch(() => service);
  const targets = [{ id, library: "current" as const }];
  fs.writeFileSync(path.join(dir, "result"), "unmerged");
  git(dir, "add", ".");
  git(dir, "-c", "user.name=test", "-c", "user.email=t@example.invalid", "commit", "-qm", "work");
  fs.writeFileSync(path.join(dir, "notes"), "important");
  const preview = await batch.preview("owner", targets, "workspace");
  const warnings = preview.plans[0]!.risks[0]!.warnings.join(" ");
  expect(warnings).toContain("未提交");
  expect(warnings).toContain("合入");
  fs.writeFileSync(path.join(dir, "new-file"), "late");
  const { results } = await batch.commit("owner", batch.pending("owner")!.batchToken, true);
  expect(results[0]?.status).toBe("skipped");
  expect(store.getSwarm(id)?.status).toBe("COMPLETED");
  expect(fs.existsSync(path.join(dir, "new-file"))).toBe(true);
});

it("reports partial thread deletion, retains the board and allows re-preview", async () => {
  const { swarmId: id, service, dir, host, store, deleted } = await setup();
  const batch = new StorageBatch(() => service);
  const preview = () => batch.preview("operator", [{ library: "current", id }], "history");
  host.fail = true;
  await preview();
  const { results } = await batch.commit("operator", batch.pending("operator")!.batchToken, false);
  expect(results[0]?.status).toBe("failed");
  expect(deleted).toEqual(["worker"]);
  expect(store.getSwarm(id)?.headSeq).toBe(1);
  expect((await preview()).plans[0]?.threads.map((t) => t.id)).toEqual(["template"]);
  expect(fs.existsSync(dir)).toBe(true);
});

function cacheFixture(dir: string) {
  const write = (name: string, content = "") => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  write(".gitignore", "/target/\nnode_modules/\n");
  write("Cargo.toml", "[workspace]");
  write("target/debug/.cargo-lock");
  const artifact = write("target/debug/deps/code.rlib", "123456");
  const picture = write("target/preview/keep.png", "keep");
  const store = write("target/pnpm-store/files/item", "keep");
  write("ui/package.json", "{}");
  const dependency = write("ui/node_modules/pkg/package.json", "{}");
  write("ui/node_modules/pkg/node_modules/transitive/package.json", "{}");
  const source = write("ui/src/index.ts", "keep");
  return { write, artifact, picture, store, dependency, source };
}

it("overlaps cache preflights for independent roots but keeps cache order", async () => {
  const { dir, store, service, host, swarmId: id } = await setup();
  cacheFixture(dir);
  const second = path.join(path.dirname(dir), "sibling-1");
  fs.cpSync(dir, second, { recursive: true });
  store.setSwarmStatus(id, "ACTIVE");
  store.addMember({swarmId: id, logicalName: "sibling", threadId: "sibling",
    model: "mock", sandboxMode: "workspace-write", workspaceMode: "branch", workspacePath: second,
    gitBranch: "swarm/" + id + "/sibling-1", parentInstanceId: "coordinator#1", runState: "stopped"});
  store.setSwarmStatus(id, "COMPLETED");
  const firstRead = host.request;
  const seen: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  host.request = async (method, args) => {
    seen.push(args.threadId);
    if (args.threadId === "worker") await gate;
    return firstRead(method, args);
  };
  const plan = service.plan(id, "cache", "rust");
  try {
    await vi.waitFor(() => expect(seen).toContain("sibling"));
  } finally {
    release();
    await plan;
  }
  expect((await plan).caches.map(c => c.instance)).toEqual(["dev#1", "sibling#1"]);
});

async function parallelFixture(withCopies = false) {
  const { home, store, file, repo } = await setup("inherit");
  const targets = Array.from({ length: 6 }, (_, i) => ({ library: "current" as const, id: "team" + i }));
  for (const { id } of targets) {
    store.createSwarm({ swarmId: id, cwd: repo, repoRoot: null, coordinatorModel: "mock", coordinatorThreadId: id });
    store.setWorkerTemplateThread(id, id + "-template");
    fs.copyFileSync(file("template"), file(id + "-template"));
    for (const name of ["one", "two"]) {
      const threadId = id + "-" + name;
      fs.writeFileSync(file(threadId), threadId);
      const dir = path.join(home, "clones", id, name + "-1");
      if (withCopies) fs.mkdirSync(dir, { recursive: true });
      store.addMember({
        swarmId: id, logicalName: name, threadId, parentInstanceId: "coordinator#1", runState: "stopped",
        workspaceMode: withCopies ? "branch" : "inherit", workspacePath: withCopies ? dir : repo,
        gitBranch: withCopies ? "swarm/" + id + "/" + name + "-1" : null, model: "mock", sandboxMode: "read-only"
      });
    }
    store.updateMemberRuntime(id, "coordinator#1", { runState: "stopped" });
    store.setSwarmStatus(id, "COMPLETED");
  }
  const calls: { lane: number; id: string }[] = [];
  const closed: number[] = [];
  let created = 0;
  const behavior = {
    setupFailure: false,
    beforeDelete: async (_id: string) => {}
  };
  const makeHost = (lane: number) => ({
    async start() { if (behavior.setupFailure) throw Error("unavailable"); },
    isConnected: () => true,
    async close() { closed.push(lane); },
    async request(method: string, { threadId: id }: { threadId: string }) {
      if (method === "thread/read") {
        if (lane !== 0) throw Error("must verify with primary");
        return { thread: {
          id, path: file(id), status: { type: id.endsWith("one") ? "idle" : "notLoaded" },
          attachedToThreadId: id.endsWith("template") ? null : id.split("-")[0] + "-template"
        } };
      }
      if (method !== "thread/delete") throw Error(method);
      calls.push({ lane, id });
      await behavior.beforeDelete(id);
      fs.unlinkSync(file(id));
      return {};
    }
  }) as unknown as IAppServerClient;
  const libs = new StorageLibraries(store, makeHost(0), home, home, new Set(), () => makeHost(++created));
  const batch = libs.batch;
  const run = async (count: number, scope: "all" | "history" = "all") => {
    const manifest = await batch.preview("test", targets.slice(0, count), scope);
    expect(manifest.skipped).toEqual([]);
    const token = batch.pending("test")!.batchToken;
    batch.start("test", token, withCopies);
    return manifest;
  };
  return { batch, libs, store, calls, closed, behavior, run, targets };
}

it("overlaps independent teams in bounded groups and accounts for each partial failure separately", async () => {
  const { batch, libs, store, calls, closed, behavior, run, targets } = await parallelFixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  behavior.beforeDelete = async id => {
    if (id.endsWith("two")) await gate;
    if (id === "team1-one") throw Error("blocked");
  };
  try {
    const { plans } = await run(6);
    await vi.waitFor(() => expect(calls).toHaveLength(3), { timeout: 1000 });
    expect(new Set(calls.map(c => c.lane)).size).toBe(3);
    expect(batch.progress("test")?.active.map(t => t.teamIndex)).toEqual([1, 2, 3]);
    expect(batch.progress("test")).toMatchObject({ completed: 0, remaining: 24, stage: "deleting" });
    store.protectStorage("team4", -1);
    release();
    await libs.stop();
    const result = batch.progress("test")!;
    expect(result).toMatchObject({
      stage: "finished", remaining: 0, remainingBytes: 0, completed: 17, failed: 1, skipped: 6, active: []
    });
    expect(result.results?.map(r => r.id)).toEqual(targets.map(t => t.id));
    expect(result.results?.map(r => r.status)).toEqual(["ok", "failed", "ok", "ok", "skipped", "ok"]);
    expect(result.results?.[1]?.removedBytes).toBe(plans[1]!.threads[0]!.bytes);
    expect(result.removedBytes).toBe(result.results!.reduce((n, r) => n + (r.removedBytes ?? 0), 0));
    expect(calls.filter(c => c.id.endsWith("one")).every(c => c.lane === 0)).toBe(true);
    expect(calls.filter(c => c.id.startsWith("team1")).map(c => c.id)).toEqual(["team1-two", "team1-one"]);
    expect(store.listWorkerThreadIdsForCleanup("team1")).toEqual(["team1-one"]);
    expect(store.getSwarm("team4")).toBeTruthy();
    expect(closed.sort()).toEqual([1, 2]);
  } finally {
    release();
    await libs.stop();
    libs.close();
  }
});

it("keeps small deletions on the primary and never retries a submitted delete if a lane fails", async () => {
  const { batch, libs, calls, closed, behavior, run } = await parallelFixture();
  try {
    await run(1, "history");
    await vi.waitFor(() => expect(batch.progress("test")?.stage).toBe("finished"));
    expect(closed).toEqual([]);
    calls.length = 0;
    behavior.setupFailure = true;
    behavior.beforeDelete = async id => { if (id === "team1-two") throw Error("ambiguous reply"); };
    await run(6);
    await libs.stop();
    expect(closed.sort()).toEqual([1, 2]);
    expect(calls.every(c => c.lane === 0)).toBe(true);
    expect(calls.filter(c => c.id === "team1-two")).toHaveLength(1);
    expect(batch.progress("test")).toMatchObject({ failed: 1, skipped: 3, remaining: 0 });
  } finally {
    await libs.stop();
    libs.close();
  }
});

it("releases workspace ownership before deleting history even without progress reporting", async () => {
  const { service, swarmId, dir, deleted } = await setup("share");
  const plan = await service.plan(swarmId, "all");
  const released: string[][] = [];
  await service.execute(plan, true, undefined, undefined, {
    onWorkspacesDone: () => {
      expect(fs.existsSync(dir)).toBe(false);
      released.push([...deleted]);
    }
  });
  expect(released).toEqual([[]]);
  expect(deleted).toEqual(["worker", "template"]);
});

it("processes the next team's workspace while waiting for an earlier team's history", async () => {
  const { batch, libs, store, calls, behavior, run } = await parallelFixture(true);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  behavior.beforeDelete = async id => { if (id === "team0-two") await gate; };
  try {
    await run(6);
    await vi.waitFor(() => expect(calls.some(c => c.id === "team1-two")).toBe(true), { timeout: 3000 });
    expect(store.getSwarm("team0")).toBeTruthy();
    expect(batch.progress("test")?.completed).toBeGreaterThanOrEqual(4);
    release();
    await libs.stop();
    expect(batch.progress("test")).toMatchObject({ completed: 36, remaining: 0, skipped: 0, failed: 0 });
  } finally {
    release();
    await libs.stop();
    libs.close();
  }
});

it("tracks real cleanup progress across a blocked host call, partial failure and reconnect", async () => {
  const { swarmId: id, home, store, host, deleted, dir, file } = await setup();
  const libs = new StorageLibraries(store, host as unknown as IAppServerClient, home, home, new Set());
  async function call(name: string, args: object, owner = "operator") {
    const r = await storageCall(libs, owner, name, args);
    if (!("structuredContent" in r)) throw Error(r.content[0]!.text);
    return r.structuredContent as any;
  }
  const target = { id, library: "current" };
  const { batchToken, plans } = await call("swarm_storage", {
    scope: "all", targets: [target, { ...target, id: "gone" }]
  });
  const start = { batchToken, track: true, discardWorkspaces: true };
  const original = host.request;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let entered = false;
  host.fail = true;
  host.request = async (method, params) => {
    if (method === "thread/delete" && params.threadId === "template") {
      entered = true;
      await gate;
    }
    return original(method, params);
  };
  try {
    await expect(call("swarm_cleanup", start, "other")).rejects.toThrow();
    await expect(call("swarm_cleanup", { batchToken, track: true })).rejects.toThrow(/丢弃/);
    const { progress: initial } = await call("swarm_cleanup", start);
    expect(initial).toMatchObject({
      scope: "all", total: 4, completed: 0, remaining: 4, remainingBytes: plans[0].bytes,
      stage: "verifying", teamIndex: 1, teamCount: 1, excludedTeams: 1
    });
    expect(JSON.stringify(initial)).not.toContain(batchToken);
    await expect(call("swarm_cleanup", start)).rejects.toThrow();
    await expect(call("swarm_manage", { action: "list", progress: initial.id })).rejects.toThrow();
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 5000 });
    const read = (progress: string, who?: string) => call("swarm_storage", { progress }, who);
    expect((await read("latest", "other")).progress).toBeNull();
    await expect(read(initial.id, "other")).rejects.toThrow();
    const { progress: live } = await read(initial.id);
    const left = fs.statSync(file("template")).size;
    expect(live).toMatchObject({
      stage: "deleting", completed: 2, remaining: 2, remainingBytes: left, removedBytes: plans[0].bytes - left,
      team: target, current: { kind: "history", name: "template" }
    });
    expect((await read("latest")).progress).toEqual(live);
    expect(fs.existsSync(dir)).toBe(false);
    expect(deleted).toEqual(["worker"]);
    expect(initial.completed).toBe(0);
    release();
    await libs.stop();
    const { progress: final } = await read(initial.id);
    expect(final).toMatchObject({
      stage: "finished", completed: 2, failed: 1, skipped: 1, remaining: 0, remainingBytes: 0,
      removedBytes: live.removedBytes, current: null
    });
    expect(final.results.map((r: any) => r.status)).toEqual(["skipped", "failed"]);
    expect(final.results[1].removedBytes).toBe(live.removedBytes);
    expect(fs.existsSync(file("template"))).toBe(true);
    expect(store.getSwarm(id)).toBeTruthy();
  } finally {
    release();
    await libs.stop();
    libs.close();
  }
});

it("counts changed targets as skipped, never as removed bytes or unprocessed work", async () => {
  const { home, store, host, swarmId: id, dir } = await setup();
  const { artifact } = cacheFixture(dir);
  const libs = new StorageLibraries(store, host as unknown as IAppServerClient, home, home, new Set());
  try {
    await libs.batch.preview("owner", [{ library: "current", id }], "cache");
    const batchToken = libs.batch.pending("owner")!.batchToken;
    fs.writeFileSync(artifact, "changed");
    const result = await storageCall(libs, "owner", "swarm_cleanup", { batchToken, track: true });
    expect("structuredContent" in result).toBe(true);
    await libs.stop();
    const last = await storageCall(libs, "owner", "swarm_storage", { progress: "latest" });
    expect(last).toMatchObject({ structuredContent: { progress: {
      stage: "finished", total: 2, remaining: 0, completed: 0, skipped: 2, failed: 0, removedBytes: 0
    } } });
    expect(fs.readFileSync(artifact, "utf8")).toBe("changed");
  } finally {
    await libs.stop();
    libs.close();
  }
});

for (const mode of ["branch", "share"] as const)
  it("inventories nested caches once and only clears the selected type in " + mode, async () => {
    const { dir, store, service, swarmId: id, deleted, home, host } = await setup(mode);
    const { artifact, picture, dependency, store: pnpm, source } = cacheFixture(dir);
    const before = git(dir, "rev-parse", "HEAD");
    const libs = new StorageLibraries(store, host as unknown as IAppServerClient, home, home, new Set());
    const query = async (name: string, args: object, owner = "operator") => {
      const result = await storageCall(libs, owner, name, args);
      if (!("structuredContent" in result)) throw Error(result.content[0]!.text);
      return result.structuredContent as any;
    };
    try {
      const info = await query("swarm_manage", { action: "list" });
      expect(info.cacheBytes).toBe(10);
      expect(info.cacheByKind).toEqual({ rust: 6, node: 4 });
      expect(info.workspaceBytes).toBe((await service.scan()).teams[0]!.bytes);
      expect(info.teams[0].caches).toHaveLength(2);
      const targets = [{ id, library: "current" }];
      const input = { action: "preview_delete", scope: "cache", cacheKind: "rust", targets };
      await expect(query("swarm_manage", { ...input, path: dir })).rejects.toThrow();
      await expect(query("swarm_manage", { ...input, scope: "workspace" })).rejects.toThrow();
      const plan = await query("swarm_manage", input);
      expect(plan.batchToken).toBeUndefined();
      expect(plan.plans[0]).toMatchObject({
        bytes: 6,
        workspaces: [],
        threads: [],
        caches: [{ instance: "dev#1", kind: "rust" }]
      });
      expect(fs.existsSync(artifact)).toBe(true);
      const { batchToken } = (await query("swarm_storage", {})).pending;
      await expect(query("swarm_cleanup", { batchToken }, "another")).rejects.toThrow();
      expect((await query("swarm_cleanup", { batchToken })).results[0]).toMatchObject({
        status: "ok",
        removedBytes: 6,
        caches: 1
      });
      await expect(query("swarm_cleanup", { batchToken })).rejects.toThrow();
      expect(fs.existsSync(artifact)).toBe(false);
      expect(fs.existsSync(dependency)).toBe(true);
      const next = await query("swarm_storage", { scope: "cache", cacheKind: "node", targets });
      expect(next.plans[0].bytes).toBe(4);
      await query("swarm_cleanup", { batchToken: next.batchToken });
      expect(fs.existsSync(dependency)).toBe(false);
      for (const file of [picture, source, pnpm]) expect(fs.readFileSync(file, "utf8")).toBe("keep");
      expect(git(dir, "rev-parse", "HEAD")).toBe(before);
      expect(store.getSwarm(id)).toMatchObject({ headSeq: 1, status: "COMPLETED" });
      expect(store.listWorkerThreadIdsForCleanup(id)).toEqual(["worker"]);
      expect(deleted).toEqual([]);
      expect((await query("swarm_manage", { action: "list" })).cacheBytes).toBe(0);
    } finally {
      libs.close();
    }
  });

it("cache scope refuses links, nested repos, tracked outputs, non-ignored folders and shared roots", async () => {
  const { dir, service, repo, swarmId: id } = await setup();
  const { write, artifact, source, dependency } = cacheFixture(dir);
  const external = path.join(repo, "external");
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, ".package-lock.json"), "shared");
  write("package.json", "{}");
  fs.symlinkSync(external, path.join(dir, "node_modules"), "junction");
  git(dir, "add", "-f", "target/debug/deps/code.rlib");
  write("ui/node_modules/pkg/.git/HEAD", "keep");
  write("untracked/package.json", "{}");
  write("untracked/node_modules/x/package.json", "{}");
  write(".gitignore", "/target/\n/ui/node_modules/\n");
  const batch = new StorageBatch(() => service);
  const preview = await batch.preview("chat", [{ id, library: "current" }], "cache");
  expect(preview.plans).toHaveLength(0);
  expect(preview.skipped[0]?.reason).toMatch(/跟踪|嵌套|忽略/);
  expect(batch.pending("chat")).toBeUndefined();
  for (const file of [source, artifact, dependency, path.join(external, ".package-lock.json")])
    expect(fs.existsSync(file)).toBe(true);
  const shared = await setup("inherit");
  cacheFixture(shared.dir);
  expect((await shared.service.scan()).teams[0]?.cacheBytes).toBe(0);
  await expect(shared.service.plan(shared.swarmId, "cache")).rejects.toThrow();
});

it("cache confirmations fail closed after a worker wakes, protection changes or target is replaced", async () => {
  const { dir, service, host, store, swarmId: id, repo } = await setup();
  const { artifact, dependency } = cacheFixture(dir);
  const batch = new StorageBatch(() => service);
  const preview = async () => {
    await batch.preview("operator", [{ id, library: "current" }], "cache");
    const token = batch.pending("operator")!.batchToken;
    return async () =>
      expect((await batch.commit("operator", token, false)).results[0]?.status).toBe("skipped");
  };
  const wake = await preview();
  host.busy = true;
  await wake();
  host.busy = false;
  const lock = await preview();
  store.protectStorage(id, -1);
  await lock();
  store.protectStorage(id, 0);
  const edit = await preview();
  fs.writeFileSync(artifact, "different output");
  await edit();
  const swap = await preview();
  const cache = path.join(dir, "target", "debug");
  fs.renameSync(cache, cache + ".old");
  fs.symlinkSync(repo, cache, "junction");
  await swap();
  expect(fs.readFileSync(path.join(repo, "a"), "utf8")).toBe("original");
  expect(fs.existsSync(dependency)).toBe(true);
  store.setSwarmStatus(id, "ACTIVE");
  await expect(service.plan(id, "cache")).rejects.toThrow(/结束/);
});

it("rechecks staged files after the final host read, not just when building the manifest", async () => {
  const { dir, service, host, swarmId: id } = await setup();
  const { artifact } = cacheFixture(dir);
  const plan = await service.preview("chat", id, "cache", "rust");
  const original = host.request;
  let reads = 0;
  host.request = async (method, params) => {
    if (++reads === 2) git(dir, "add", "-f", "target/debug/deps/code.rlib");
    return original(method, params);
  };
  await expect(service.confirm("chat", plan.token)).rejects.toThrow(/跟踪|变更/);
  expect(fs.existsSync(artifact)).toBe(true);
});

it("keeps linked dependencies and non-Cargo target contents while pruning a local release", async () => {
  const { dir, repo, service, swarmId: id } = await setup("share");
  const { write } = cacheFixture(dir);
  write("target/release/.fingerprint/file", "out");
  write("package.json", "{}");
  const external = path.join(repo, "dependencies");
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, ".package-lock.json"), "external");
  fs.symlinkSync(external, path.join(dir, "node_modules"), "junction");
  fs.symlinkSync(external, path.join(dir, "ui", "node_modules", "linked"), "junction");
  const plan = await service.preview("chat", id, "cache");
  expect(plan.caches).toHaveLength(3);
  expect(plan.bytes).toBe(13);
  await service.confirm("chat", plan.token);
  expect(fs.readFileSync(path.join(dir, "node_modules", ".package-lock.json"), "utf8")).toBe("external");
  expect(fs.existsSync(path.join(dir, "target", "release"))).toBe(false);
  expect(fs.existsSync(path.join(dir, "target", "pnpm-store", "files", "item"))).toBe(true);
});

it("retains files created during the final workspace host read", async () => {
  const { service, host, dir, swarmId: id } = await setup("share");
  const batch = new StorageBatch(() => service);
  await batch.preview("owner", [{ id, library: "current" }], "workspace");
  const original = host.request;
  let reads = 0;
  host.request = async (method, params) => {
    if (++reads === 2) fs.writeFileSync(path.join(dir, "last-minute"), "important");
    return original(method, params);
  };
  const receipt = await batch.commit("owner", batch.pending("owner")!.batchToken, true);
  expect(receipt.results[0]?.status).toBe("skipped");
  expect(fs.readFileSync(path.join(dir, "last-minute"), "utf8")).toBe("important");
});

it("a historical coordinator label does not require repair before cache preview", async () => {
  const { dir, service, swarmId: id, store, deleted } = await setup();
  const { artifact } = cacheFixture(dir);
  // Reproduce a historical record in which a wait overwrote the terminal member state.
  store.setSwarmStatus(id, "ACTIVE");
  store.updateMemberRuntime(id, "coordinator#1", { runState: "working" });
  store.setSwarmStatus(id, "COMPLETED");
  const batch = new StorageBatch(() => service);
  const result = await batch.preview("operator", [{ library: "current", id }], "cache", "rust");
  expect(result.plans[0]).toMatchObject({ originId: "main", bytes: 6, caches: [{ kind: "rust", instance: "dev#1" }] });
  expect(result.skipped).toEqual([]);
  store.updateMemberRuntime(id, "dev#1", { activeTurnId: "turn-in-flight" });
  const locked = await batch.preview("operator", [{ library: "current", id }], "cache", "rust");
  expect(locked.skipped[0]).toMatchObject({
    reason: expect.stringContaining("dev#1"),
    observed: { originId: "main", bytes: 6, caches: [{ kind: "rust", instance: "dev#1" }] }
  });
  expect(batch.pending("operator")).toBeUndefined();
  expect(fs.existsSync(artifact)).toBe(true);
  expect(deleted).toEqual([]);
  expect(store.getMemberByInstanceId(id, "coordinator#1")?.runState).toBe("working");
});

it("cleans only cache on a disconnected registration, rechecking ownership without ending it", async () => {
  const { home, dir, store, swarmId: id, deleted } = await setup();
  const { artifact } = cacheFixture(dir);
  const owned = new Set<string>();
  const host = {
    request: async (_: string, { threadId }: { threadId: string }) =>
      ({ thread: { id: threadId, status: { type: "notLoaded" } } })
  } as unknown as IAppServerClient;
  const service = new StorageManager(store, host, home, home, { owned });
  store.setSwarmBoardEndpoint(id, null, null);
  store.setSwarmStatus(id, "ACTIVE", 1);
  for (const member of store.listMembers(id))
    store.updateMemberRuntime(id, member.instanceId, { runState: "working" }, 2);
  expect((await service.scan()).teams[0]).toMatchObject({ canCleanCache: true, canArchive: true });
  const preview = () => service.preview("operator", id, "cache", "rust");
  const first = await preview();
  owned.add(id);
  await expect(service.confirm("operator", first.token)).rejects.toThrow();
  expect(fs.existsSync(artifact)).toBe(true);
  owned.clear();
  await expect(service.plan(id, "all")).rejects.toThrow();
  await service.confirm("operator", (await preview()).token);
  expect(store.getSwarm(id)?.status).toBe("ACTIVE");
  expect(fs.existsSync(artifact)).toBe(false);
  expect(fs.existsSync(dir)).toBe(true);
  expect(deleted).toEqual([]);
});
