// Offline, disposable Codex profile. Never accept real thread IDs or workspaces as input.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import * as zlib from "node:zlib";
import { AppServerClient } from "../dist/protocol/app-server-client.js";
import { SwarmStore } from "../dist/store/swarm-store.js";
import { StorageLibraries } from "../dist/engine/storage-libraries.js";
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-storage-host-")));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CODEX_|OPENAI_)/i.test(k)));
env.CODEX_HOME = home;
const host = new AppServerClient({ env, cwd: home, codexBin: process.argv[2] || "codex" });
const root = path.join(home, "storage");
const local = path.join(root, "swarm-local");
const store = new SwarmStore(path.join(root, "state-v3.sqlite"));
const current = new SwarmStore(path.join(local, "state-v3.sqlite"));
const libraries = new StorageLibraries(current, host, local, home, new Set());
const options = {
  cwd: home,
  ephemeral: false,
  approvalPolicy: "never",
  sandbox: "read-only",
  historyMode: "paginated"
};
const rpc = (method, p) => host.request(method, p);
const save = (threadId, text) =>
  rpc("thread/inject_items", {
    threadId,
    items: [{ type: "message", role: "developer", content: [{ type: "input_text", text }] }]
  });
try {
  await host.start();
  const origin = path.join(home, "old-project"),
    other = path.join(home, "new-project");
  fs.mkdirSync(origin);
  fs.mkdirSync(other);
  options.cwd = origin;
  const main = (await rpc("thread/start", options)).thread.id;
  await save(main, "Test chat");
  const template = (await rpc("thread/start", options)).thread.id;
  await save(template, "Codex Swarm worker template.");
  const worker = (
    await rpc("thread/fork", { ...options, threadId: template, attachToSource: true, excludeTurns: true })
  ).thread.id;
  await save(worker, "Test worker");
  for (const threadId of [main, template, worker]) {
    const { thread } = await rpc("thread/read", { threadId, includeTurns: false });
    assert.ok(fs.realpathSync(thread.path).startsWith(fs.realpathSync(home) + path.sep));
    await rpc("thread/unsubscribe", { threadId });
  }
  const swarmId = "offline";
  store.createSwarm({
    swarmId,
    cwd: origin,
    repoRoot: origin,
    coordinatorModel: "offline",
    coordinatorThreadId: main
  });
  store.setWorkerTemplateThread(swarmId, template);
  const dir = path.join(root, "clones", swarmId, "dev-1");
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { windowsHide: true });
  git("init", "-q");
  fs.writeFileSync(path.join(dir, ".gitignore"), "/target/");
  fs.writeFileSync(path.join(dir, "Cargo.toml"), "[workspace]");
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  const cache = path.join(dir, "target", "release");
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, ".cargo-lock"), "");
  fs.writeFileSync(path.join(cache, "result"), "generated");
  const output = path.join(dir, "unmerged.txt");
  fs.writeFileSync(output, "preserve this unsubmitted result");
  store.addMember({
    swarmId,
    logicalName: "dev",
    threadId: worker,
    parentInstanceId: "coordinator#1",
    runState: "stopped",
    model: "offline",
    sandboxMode: "read-only",
    workspaceMode: "branch",
    gitBranch: "swarm/offline/dev-1",
    workspacePath: dir
  });
  store.updateMemberRuntime(swarmId, "coordinator#1", { runState: "stopped" });
  store.setSwarmStatus(swarmId, "COMPLETED");
  await rpc("thread/archive", { threadId: main });
  const second = (await rpc("thread/start", { ...options, cwd: other })).thread.id;
  await save(second, "Other project");
  fs.renameSync(origin, origin + ".moved");
  const scan = await libraries.scan();
  assert.equal(scan.teams[0].library, "legacy");
  const storage = libraries.get("legacy");
  assert.equal(scan.teams[0].originState, "archived");
  assert.equal(scan.teams[0].projectMissing, true);
  assert.equal((await storage.transition(swarmId, "archive")).status, "ok");
  assert.equal(store.getSwarm(swarmId).status, "ARCHIVED");
  assert.ok(fs.existsSync(cache));
  const preview = await libraries.batch.preview(
    second,
    [{ library: "legacy", id: swarmId }],
    "cache",
    "rust"
  );
  assert.equal(preview.plans[0]?.bytes, 9);
  const cleanup = await libraries.batch.commit(second, libraries.batch.pending(second).batchToken, false);
  assert.equal(cleanup.results[0].status, "ok");
  assert.ok(!fs.existsSync(cache));
  assert.equal(store.getSwarm(swarmId).status, "ARCHIVED");
  const histories = [];
  for (const threadId of [main, worker, template]) {
    const { thread } = await rpc("thread/read", { threadId, includeTurns: false });
    assert.ok(fs.existsSync(thread.path));
    if (threadId !== main) histories.push(thread.path);
  }
  assert.equal(fs.readFileSync(output, "utf8"), "preserve this unsubmitted result");
  console.log(
    "PASS: cache-only cleanup retained the independent clone, unsubmitted result, archived team and real Codex threads"
  );
  assert.equal((await storage.transition(swarmId, "restore")).status, "ok");
  assert.equal(store.getSwarm(swarmId).status, "COMPLETED");
  if (process.argv.includes("--compressed")) {
    // Simulate cold storage while the host is offline, retaining its logical JSONL paths.
    await host.close();
    let bytes = 0;
    for (const file of histories) {
      assert.ok(fs.realpathSync(file).startsWith(fs.realpathSync(home) + path.sep));
      const data = zlib.zstdCompressSync(fs.readFileSync(file));
      fs.writeFileSync(file + ".zst", data, { flag: "wx" });
      fs.unlinkSync(file);
      bytes += data.length;
    }
    await host.start();
    assert.equal((await libraries.scan()).teams[0].historyBytes, bytes);
    const full = await storage.preview(second, swarmId, "all");
    assert.deepEqual(full.threads.map(t => t.file), histories.map(file => file + ".zst"));
    console.log("PASS: full cleanup previews compressed worker and template", bytes);
  }
  const plan = await storage.preview(second, swarmId, "history");
  assert.deepEqual(
    plan.threads.map((t) => t.id),
    [worker, template]
  );
  const result = await storage.confirm(second, plan.token);
  assert.equal(result.threads, 2);
  assert.equal(fs.readFileSync(output, "utf8"), "preserve this unsubmitted result");
  assert.equal(store.getSwarm(swarmId).coordinatorThreadId, main);
  assert.ok(fs.existsSync((await rpc("thread/read", { threadId: main, includeTurns: false })).thread.path));
  assert.ok(fs.existsSync((await rpc("thread/read", { threadId: second, includeTurns: false })).thread.path));
  for (const t of plan.threads) assert.ok(!fs.existsSync(t.file));
  for (const file of histories) assert.ok(!fs.existsSync(file) && !fs.existsSync(file + ".zst"));
  console.log(
    "PASS: from another project after archiving the source chat and moving its folder, native worker and template deleted; coordinator and team retained",
    result
  );
} finally {
  await host.close();
  libraries.close();
  current.close();
  store.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
