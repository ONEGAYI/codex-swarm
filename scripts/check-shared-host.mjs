// Runs without a model turn, accounts or the user's installed MCPs.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-host-")));
const repo = path.join(home, "repo");
const entry = fileURLToPath(new URL("../dist/mcp-server.js", import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CODEX_|OPENAI_)/i.test(k)));
env.CODEX_HOME = home;
env.CODEX_SWARM_HOME = path.join(home, "state");
execFileSync("git", ["init", "-q", repo], { env });
const hook = path.join(home, "observe.mjs");
const trace = path.join(home, "events");
fs.writeFileSync(
  hook,
  [
    'import { appendFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    'createInterface({input:process.stdin}).on("line", line => {',
    "  const {method,params:p} = JSON.parse(line);",
    "  const meta=p?._meta;",
    "  appendFileSync(" +
      JSON.stringify(trace) +
      ', JSON.stringify({pid:process.pid,parent:process.ppid,method,lease:p?.leaseId??meta?.["codex/connectionLease"],thread:meta?.threadId})+"\\n");',
    "});"
  ].join("\n")
);
const plugin = process.argv.includes("--plugin");
const bin = process.argv.slice(2).find((arg) => !arg.startsWith("--")) || "codex";
if (plugin) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const cli = (...args) =>
    execFileSync(bin, ["plugin", ...args], { env, cwd: repo, windowsHide: true, timeout: 30000 });
  const market = path.join(home, "market");
  fs.cpSync(path.join(root, ".agents", "plugins"), path.join(market, ".agents", "plugins"), {
    recursive: true
  });
  const stage = path.join(market, "dist", "plugin");
  fs.cpSync(path.join(root, "dist", "plugin"), stage, { recursive: true });
  const config = path.join(stage, "mcp.json");
  const manifest = JSON.parse(fs.readFileSync(config, "utf8"));
  const registration = manifest.mcpServers.swarm;
  assert.ok(registration.args.includes("--plugin"));
  registration.env = { CODEX_HOME: home, CODEX_SWARM_HOME: env.CODEX_SWARM_HOME, CODEX_SWARM_CODEX_BIN: bin };
  registration.args.unshift("--import", pathToFileURL(hook).href);
  fs.writeFileSync(config, JSON.stringify(manifest));
  cli("marketplace", "add", market);
  cli("add", "swarm@swarm-local");
} else
  fs.writeFileSync(
    path.join(home, "config.toml"),
    [
      "[mcp_servers.probe]",
      "command = " + JSON.stringify(process.execPath),
      "args = " + JSON.stringify(["--import", pathToFileURL(hook).href, entry]),
      'env_vars = ["CODEX_SWARM_HOME","CODEX_HOME"]'
    ].join("\n")
  );
const child = spawn(bin, ["app-server", "--stdio"], {
  cwd: repo,
  env,
  windowsHide: true,
  stdio: ["pipe", "pipe", "inherit"]
});
const exited = once(child, "exit");
const send = (data) => child.stdin.write(JSON.stringify(data) + "\n");
let seq = 0;
const pending = new Map();
createInterface({ input: child.stdout }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method && m.id != null)
    send({ id: m.id, error: { code: -32601, message: "Unsupported in offline test" } });
  else pending.get(m.id)?.(m);
});
function rpc(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(Error("Timeout: " + method)), 15000);
    pending.set(id, (m) => {
      clearTimeout(timer);
      pending.delete(id);
      if (m.error) reject(Error(m.error.message));
      else resolve(m.result);
    });
    send({ id, method, params });
  });
}
const start = async (cwd = repo) =>
  (await rpc("thread/start", { cwd, approvalPolicy: "never", sandbox: "read-only" })).thread.id;
let server = "probe";
const call = async (threadId, tool, args = {}) => {
  const r = await rpc("mcpServer/tool/call", { threadId, server, tool, arguments: args });
  if (r.isError) throw Error(r.content[0].text);
  return r.structuredContent ?? JSON.parse(r.content[0].text);
};
const status = (id) => call(id, "swarm", { action: "status" });
const title = (id, name) => call(id, "swarm", { action: "title", title: name, model: "offline" });
const events = () =>
  fs
    .readFileSync(trace, "utf8")
    .trim()
    .split("\n")
    .map((x) => JSON.parse(x));
try {
  await rpc("initialize", {
    clientInfo: { name: "swarm_check", version: "1.0" },
    capabilities: { experimentalApi: true }
  });
  send({ method: "initialized" });
  const a = await start(),
    b = await start();
  // Persist offline threads before a second App Server reads their working directories.
  for (const threadId of [a, b])
    await rpc("thread/inject_items", {
      threadId,
      items: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Offline Swarm fixture." }]
        }
      ]
    });
  const inventory = await rpc("mcpServerStatus/list", {
    threadId: a,
    ...(plugin ? {} : { serverName: "probe" })
  });
  const svc = inventory.data.find((s) => Object.values(s.tools).some((t) => t.name === "swarm_dashboard"));
  assert.ok(svc, "Missing Swarm: " + inventory.data.map((s) => s.name + ":" + s.toolsError).join(", "));
  server = svc.name;

  const panelDef = Object.values(svc.tools).find((t) => t.name === "swarm_dashboard");
  assert.deepEqual(panelDef._meta["openai/ui"].entrypoints, [{ type: "thread" }]);
  const uri = panelDef._meta.ui.resourceUri;
  const resource = await rpc("mcpServer/resource/read", { threadId: a, server, uri });
  assert.equal(resource.contents[0].mimeType, "text/html;profile=mcp-app");
  assert.ok(resource.contents[0].text.includes("ui/initialize"));
  console.log("PASS: host discovered thread entrypoint and read the MCP App");
  assert.ok(fs.existsSync(path.join(env.CODEX_SWARM_HOME, "state-v3.sqlite")), "missing isolated storage");
  const first = await title(a, "Alpha");
  assert.equal((await status(b)).swarm_id, "", "B must not inherit A by cwd");
  const second = await title(b, "Beta");
  assert.notEqual(first.swarm_id, second.swarm_id);
  assert.equal(new URL(first.board_url).origin, new URL(second.board_url).origin);
  await Promise.all(
    [a, b].map((id, i) => call(id, "post_message", { kind: "discovery", text: ["one", "two"][i] }))
  );
  for (const [id, expected] of [
    [a, "one"],
    [b, "two"]
  ]) {
    const board = await call(id, "read_board", { since: 0 });
    assert.deepEqual(
      board.messages.map((m) => m.text),
      [expected]
    );
    const panel = await call(id, "swarm_dashboard");
    assert.deepEqual(
      panel.messages.map((m) => m.text),
      [expected]
    );
  }
  assert.ok(resource.contents[0].text.includes("存储管理"));
  const scan = await call(a, "swarm_storage");
  const management = Object.values(svc.tools).find((t) => t.name === "swarm_manage");
  assert.ok(management._meta.ui.visibility.includes("model"));
  const summary = await call(a, "swarm_manage", { action: "list", search: "Beta" });
  assert.deepEqual(
    summary.teams.map((t) => t.id),
    [second.swarm_id]
  );
  assert.equal(summary.teams[0].canArchive, false);
  assert.equal(summary.teams[0].blockers[0].threadId, b);
  assert.equal(scan.teams.length, 2);
  assert.ok(scan.teams.every((t) => t.locked));
  await assert.rejects(call(a, "swarm_storage", { id: first.swarm_id, scope: "all" }), /结束|运行/);
  console.log("PASS: application storage view lists protected live teams, refuses cleanup");
  const members = (await status(a)).members;
  assert.equal(fs.realpathSync(members[0].workspace_path), fs.realpathSync(repo));
  if (plugin) {
    const other = path.join(home, "other");
    execFileSync("git", ["init", "-q", other], { env });
    const c = await start(other);
    await rpc("thread/inject_items", {
      threadId: c,
      items: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Other workspace." }]
        }
      ]
    });
    const third = await title(c, "Gamma");
    assert.notEqual(third.swarm_id, first.swarm_id);
    assert.notEqual(third.swarm_id, second.swarm_id);
    assert.equal(fs.realpathSync((await status(c)).members[0].workspace_path), fs.realpathSync(other));
    await call(c, "post_message", { kind: "done", text: "Completed test team" });
    await rpc("thread/archive", { threadId: c });
    const archived = (await call(b, "swarm_storage")).teams.find(t => t.id === third.swarm_id);
    assert.equal(archived.originState, "archived");
    assert.equal(archived.originId, c);
    assert.equal(archived.locked, "");
    const targets = [{ id: third.swarm_id, library: "current" }];
    assert.equal(archived.status, "COMPLETED");
    for (const action of ["archive", "restore", "archive"]) {
      const outcome = await call(b, "swarm_manage", { action, targets });
      assert.equal(outcome.results[0].status, "ok");
      const listing = await call(b, "swarm_manage", { action: "list", search: third.swarm_id });
      assert.equal(listing.teams[0].status, action === "restore" ? "COMPLETED" : "ARCHIVED");
    }
    const preview = await call(b, "swarm_manage", { action: "preview_delete", scope: "all", targets });
    assert.ok(!preview.batchToken);
    assert.equal(fs.realpathSync(preview.plans[0].projectPath), fs.realpathSync(other));
    assert.ok(!(await call(a, "swarm_storage")).pending);
    const { batchToken } = (await call(b, "swarm_storage")).pending;
    await assert.rejects(call(a, "swarm_cleanup", { batchToken }), /失效/);
    const { progress } = await call(b, "swarm_cleanup", { batchToken, track: true });
    assert.equal(progress.total, 1);
    assert.equal(progress.team.id, third.swarm_id);
    assert.equal((await call(a, "swarm_storage", { progress: "latest" })).progress, null);
    const { progress: cleaned } = await call(b, "swarm_storage", { progress: progress.id });
    assert.equal(cleaned.stage, "finished");
    assert.equal(cleaned.completed, 1);
    assert.equal(cleaned.remaining, 0);
    assert.equal(cleaned.results[0].boardRemoved, true);
    assert.equal((await status(b)).swarm_id, second.swarm_id);
    assert.equal((await call(b, "swarm_storage")).teams.some(t => t.id === third.swarm_id), false);
    console.log("PASS: B cleaned C after C was archived, A cannot reuse the token, B retains its own team");

    const projects = path.join(home, "projects");
    const sample = path.join(projects, "tools", "sample");
    const git = (...args) => execFileSync("git", args, { env, windowsHide: true, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main", sample);
    git("-C", sample, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base", "--allow-empty");
    const d = (await rpc("thread/start", { cwd: projects, approvalPolicy: "never", sandbox: "workspace-write" })).thread.id;
    await rpc("thread/inject_items", {
      threadId: d,
      items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Review tools/sample." }] }]
    });
    const review = await title(d, "Review");
    await call(d, "post_message", { kind: "review", text: "Ready to implement" });
    await call(d, "post_message", { kind: "done", text: "Review complete" });
    assert.equal((await status(d)).swarm_status, "COMPLETED");
    const binding = await call(d, "swarm", { action: "bind", repo_path: "tools/sample", resume_swarm_id: review.swarm_id });
    const bound = await status(d);
    assert.equal(bound.swarm_status, "ACTIVE");
    assert.equal(binding.swarm_id, review.swarm_id);
    assert.equal(bound.members[0].workspace_path, binding.workspace_path);
    assert.equal(bound.members[0].git_branch, binding.git_branch);
    assert.equal(fs.realpathSync(binding.repo_path), fs.realpathSync(sample));
    assert.equal(git("-C", binding.workspace_path, "rev-parse", "HEAD"), git("-C", sample, "rev-parse", "HEAD"));
    assert.equal(git("-C", sample, "branch", "--show-current"), "main");
    assert.equal((await call(d, "read_board", { since: 0 })).messages[0].text, "Ready to implement");
    assert.equal((await status(b)).binding, undefined);
    await call(d, "post_message", { kind: "done", text: "Bound in the same chat" });
    await rpc("thread/archive", { threadId: d });
    console.log("PASS: plugin bound a child repository from a non-Git chat, preserving its board and primary checkout");
  }
  const watch = (thread, args = {}) => call(thread, "swarm_board", {action:"watch", ...args});
  const current = await watch(a);
  assert.equal(current.id, first.swarm_id);
  assert.equal(current.snapshot.status.title, "Alpha");
  assert.ok(!("board_url" in current.snapshot.status));
  const resume = {id:current.id, cursor:current.cursor};
  const watching = watch(a, resume);
  await sleep(120);
  await call(b, "post_message", {kind:"discovery", text:"only Beta"});
  const posted = await call(a, "swarm_board_action", {
    action:"post", id:current.id, text:"from the native board", delivery:"queue", channel:"main"
  });
  const received = await watching;
  assert.deepEqual(received.events.filter(e=>e.type==="message_posted").map(e=>e.message.text), ["from the native board"]);
  assert.equal(received.events.find(e=>e.type==="message_posted").message.seq, posted.seq);
  assert.deepEqual((await watch(a,resume)).events, received.events);
  console.log("PASS: live board receives human post, isolates chat B and replays from cursor");
  const calls = events().filter((e) => e.method === "tools/call");
  assert.equal(new Set(calls.map((e) => e.pid)).size, 1);
  // Full catalog discovery can spin up a separate transient process.
  // It must not handle chat traffic or remain running after discovery.
  const extra = [...new Set(events().map((e) => e.pid))].filter((pid) => pid !== calls[0].pid);
  for (const pid of extra) {
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if (error.code === "ESRCH") return false;
        throw error;
      }
    };
    for (let n = 0; n < 50 && alive(); n++) await sleep(100);
    assert.ok(!alive(), "catalog process did not exit");
  }
  console.log("Transient catalog processes exited:", extra.length);
  const leases = [a, b].map((id) => calls.find((e) => e.thread === id)?.lease);
  assert.ok(leases.every(Boolean));
  assert.notEqual(...leases);
  await rpc("thread/archive", { threadId: a });
  for (
    let n = 0;
    n < 50 && !events().some((e) => e.method === "codex/connection/release" && e.lease === leases[0]);
    n++
  )
    await sleep(100);
  assert.ok(events().some((e) => e.method === "codex/connection/release" && e.lease === leases[0]));

  assert.equal((await status(b)).swarm_id, second.swarm_id);
  console.log(
    plugin
      ? "PASS: installed plugin, 4 threads across 3 repos, 1 serving PID, isolated teams and panels, B survives A release"
      : "PASS: 2 threads, 1 MCP PID, 2 leases, distinct boards/messages/panels, B survives A release"
  );
  await rpc("thread/archive", { threadId: b });
} finally {
  child.stdin.end();
  await Promise.race([exited, sleep(3000, undefined, { ref: false })]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    await exited;
  }
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
}
