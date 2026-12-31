// Offline protocol smoke: local app-server, real attached Swarm workers, loopback
// Responses fixture. No credential or chat history is copied into the test home.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { startSwarmMcpServer } from "../dist/mcp-server.js";

const model = "gpt-6.3-astra";
const cache = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "models_cache.json");
let catalogText = fs.readFileSync(cache, "utf8");
if (!catalogText) { // Codex can be refreshing this cache in place.
  await delay(250);
  catalogText = fs.readFileSync(cache, "utf8");
}
const models = JSON.parse(catalogText).models.filter(m => m.slug === model);
assert.equal(models.length, 1, "Requires a local GPT-6.3 Astra model catalog");
const java = process.argv.includes("--java");
const mxc = process.argv.includes("--mxc");
const bind = process.argv.includes("--bind");
assert.ok(!bind || mxc, "--bind requires --mxc");
assert.ok(!(java && mxc), "Run --java and --mxc separately");
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.CODEX_SWARM_TEST_ROOT || os.tmpdir(), "swarm-settings-")));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|TEMP|TMP|SYSTEMROOT|WINDIR|PATHEXT|USERPROFILE|HOME|COMSPEC|LOCALAPPDATA|APPDATA|PROGRAMFILES|PROGRAMDATA|LANG)$/i.test(key)
));
env.CODEX_HOME = home;
if (java && process.env.JAVA_HOME) env.JAVA_HOME = process.env.JAVA_HOME;
const isolated = java || mxc;
const cwd = isolated ? path.join(home, "repo") : home;
// Put CODEX_SWARM_TEST_ROOT on another volume to exercise a cross-drive bind.
const chat = bind ? fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-chat-"))) : cwd;
const javaProbe = [
  'if ($env:JAVA_TOOL_OPTIONS -ne "-XX:+PerfDisableSharedMem") { throw "Missing worker JVM setting" }',
  'if ($env:SWARM_TEST_SENTINEL -ne "keep") { throw "Lost existing shell settings" }',
  '$dir = (New-Item -ItemType Directory -Force .evidence).FullName',
  '$env:TMP = $env:TEMP = $dir',
  '$jdk = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME "bin/java.exe" } else { "java.exe" }',
  '& $jdk -version',
  'if ($LASTEXITCODE -ne 0 -or (Get-ChildItem -Force -LiteralPath $dir -Filter "hsperfdata_*")) { throw "Unexpected JVM result" }',
  'Write-Output "JAVA_PROBE_OK"'
].join("; ");
const requests = [];
const endpoint = http.createServer(async (req, res) => {
  if (!req.url.endsWith("/responses")) {
    res.writeHead(404).end();
    return;
  }
  const parts = [];
  for await (const chunk of req) parts.push(chunk);
  const payload = JSON.parse(Buffer.concat(parts).toString());
  const id = "resp_" + requests.length;
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const send = (type, response) => res.write("data: " + JSON.stringify({ type, response }) + "\n\n");
  send("response.created", { id, status: "in_progress" });
  requests.push({
    model: payload.model,
    effort: payload.reasoning?.effort,
    tier: payload.service_tier ?? "default",
    outputs: payload.input.filter(i => i.type === "function_call_output").map(i => i.output),
    finish(nextStep = false, step) {
      if (nextStep) {
        // A tool call gives the active turn a second model step.
        const item = {
          type: "function_call", id: "fc_" + id, call_id: "call_" + id, name: "swarm",
          arguments: JSON.stringify({ action: "status" })
        };
        if (isolated) {
          const command = java ? javaProbe : "python.exe -I -B -S mxc-worker.py " + step;
          item.name = payload.tools?.find(t => ["exec_command", "shell_command"].includes(t.name))?.name ?? "exec_command";
          item.arguments = JSON.stringify(item.name === "exec_command"
            ? {cmd: command, yield_time_ms: 15000, login:false} : {command, timeout_ms: 15000});
        }
        res.write("data: " + JSON.stringify({ type:"response.output_item.done", output_index:0, item }) + "\n\n");
      }
      send("response.completed", { id, status: "completed", output: [] });
      res.end();
    }
  });
});
async function until(condition, label) {
  // A Windows shell request can take the full 15s tool window before replying.
  const deadline = Date.now() + (isolated ? 30000 : 12000);
  while (!condition()) {
    assert.ok(Date.now() < deadline, "Timed out: " + label);
    await delay(50);
  }
}

let server;
try {
  if (isolated) {
    assert.equal(process.platform, "win32", "--java and --mxc check Windows worker processes");
    if (bind) execFileSync("git", ["init", "-q", chat], {env, windowsHide: true});
    fs.mkdirSync(cwd);
    const git = (...args) => execFileSync("git", args, { cwd, env, windowsHide: true });
    git("init", "-q");
    // The Windows Oracle launcher may also write a regular JavaLauncher.log.
    // Ignore fixture output, not source changes or protected directories.
    fs.writeFileSync(path.join(cwd, ".gitignore"), "/.evidence/\n");
    git("add", ".gitignore");
    if (mxc) {
      fs.copyFileSync(new URL("./fixtures/mxc-worker.py", import.meta.url), path.join(cwd, "mxc-worker.py"));
      git("add", "mxc-worker.py");
    }
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "test");
  }
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  fs.writeFileSync(path.join(home, "catalog.json"), JSON.stringify({ models }));
  fs.writeFileSync(path.join(home, "config.toml"), [
    'model = "' + model + '"',
    'model_provider = "offline"',
    ...(isolated ? ['shell_environment_policy.set.SWARM_TEST_SENTINEL = "keep"'] : []),
    'model_catalog_json = ' + JSON.stringify(path.join(home, "catalog.json")),
    '[model_providers.offline]',
    'name = "Local protocol fixture"',
    'base_url = "http://127.0.0.1:' + endpoint.address().port + '/v1"',
    'wire_api = "responses"',
    'request_max_retries = 0',
    'stream_max_retries = 0'
  ].join("\n"));
  server = await startSwarmMcpServer({
    cwd: chat, repoRoot: cwd, swarmHome: path.join(home, "swarm"),
    env, codexBin: process.argv[2] || "codex", enableWebUi: false,
    stdin: new PassThrough(), stdout: new PassThrough()
  });
  const { appServer: host, lifecycle, store } = server;
  if (isolated) {
    const { config } = await host.request("config/read", {includeLayers:false, excludeOrigins:true});
    assert.equal(config.windows?.sandbox, "mxc", "Refusing to run a legacy Windows sandbox in a test home");
    console.log("PASS: private app-server explicitly uses MXC before thread startup");
  }
  const { thread } = await host.request("thread/start", {
    cwd: chat, model, approvalPolicy: "never", sandbox: "read-only", serviceTier: "priority",
    config: { model_reasoning_effort: "ultra" }
  });
  await host.request("thread/inject_items", {threadId:thread.id,items:[
    {type:"message",role:"developer",content:[{type:"input_text",text:"Offline settings check."}]}
  ]});
  const caller = { role: "coordinator", cwd: chat, codexThreadId: thread.id, bridgeSessionId: "offline" };
  const swarm = args => lifecycle.handleSwarmTool(caller, args);
  const catalog = (await swarm({ action: "models" })).models.find(m => m.id === model);
  assert.ok(catalog.supported_efforts.includes("persistent"));
  assert.ok(catalog.speeds.some(s => s.speed === "fast" && s.service_tier === "priority"));
  console.log("Catalog", catalog.supported_efforts, catalog.speeds);
  let bound;
  if (bind) {
    await swarm({ action: "title", title: "External integration", model });
    bound = await swarm({ action: "bind", workspace_path: cwd });
    assert.equal(bound.repo_path, cwd);
    assert.notEqual(bound.workspace_path, cwd);
    assert.equal((await swarm({action:"status"})).members[0].workspace_path, bound.workspace_path);
    console.log("PASS: bound", chat, "to", bound.workspace_path, "from", cwd);
  }
  const selected = await swarm({
    action: "add", name: "pilot", brief: "Offline verification.",
    ...(isolated ? {workspace:bind ? "inherit" : "share", sandbox:"workspace-write"} : {sandbox:"read-only"}),
    ...(mxc ? {owned_paths:[".evidence/**"]} : {})
  });
  const pilot = selected.added[0];
  if (bind) assert.equal(pilot.workspace_path, bound.workspace_path);
  const verifyMxc = (request, step) => {
    const output = JSON.stringify(request.outputs.at(-1));
    assert.ok(output?.includes("MXC_PROBE_OK"), output?.slice(-1200) ?? "Missing MXC shell result");
    const file = path.join(pilot.workspace_path, ".evidence", step + ".txt");
    assert.equal(fs.readFileSync(file, "utf8"), step);
    assert.ok(!fs.existsSync(path.join(pilot.workspace_path, "outside-lease.txt")));
    fs.unlinkSync(file);
    assert.equal(pilot.windows_sandbox_request, "mxc");
    console.log("PASS:", step, "MXC worker, restricted write, host read and delete after private move");
  };
  const verifyJava = request => {
    const output = JSON.stringify(request.outputs.at(-1));
    assert.ok(output?.includes("JAVA_PROBE_OK"), output?.slice(0, 700) ?? "Missing shell result");
    const scratch = path.join(pilot.workspace_path, ".evidence");
    assert.ok(fs.statSync(scratch).isDirectory());
    assert.ok(!fs.readdirSync(scratch).some(s => s.startsWith("hsperfdata_")));
    console.log("PASS: JVM used worker-local TEMP without creating hsperfdata");
  };
  const member = () => store.getMemberByInstanceId(selected.swarm_id, pilot.instance_id);
  const verify = async (result, effort, speed, source) => {
    console.log(source, result.settings);
    assert.equal(result.effort, effort);
    assert.equal(result.speed, speed);
    assert.equal(result.settings.status, "verified");
    const read = await host.request("thread/read", {threadId:pilot.thread_id, includeTurns:false});
    if (bind) assert.equal(fs.realpathSync.native(read.thread.cwd), bound.workspace_path);
    assert.ok(read.thread.attachedToThreadId);
    assert.equal(read.thread.reasoningEffort, effort);
  };
  const receive = async (index, effort, tier) => {
    await until(() => requests[index], "loopback request " + index);
    const request = requests[index];
    console.log("host setting:", effort, "outbound reasoning:", request.effort, "tier:", request.tier);
    assert.equal(request.model, model);
    assert.equal(request.tier, tier);
    assert.ok(request.effort);
    return request;
  };
  await verify(pilot, "ultra", "fast", "inherited");
  let next = 0;
  const initial = await receive(next++, "ultra", "priority");
  const switched = await swarm({action:"model", name:"pilot", effort:"max", speed:"standard"});
  assert.equal(switched.settings.status, "applied");
  console.log("live", switched.settings);
  initial.finish(true, "fork");
  const live = await receive(next++, "max (same turn)", "default");
  if (java) verifyJava(live);
  if (mxc) verifyMxc(live, "fork");
  const serviceCheckedAt = Date.now();
  assert.equal(live.effort, "max");
  live.finish();
  await until(() => member().runState === "waiting", "first completion");
  const wake = () => lifecycle.handlePostMessage(caller, {kind:"question",text:"@pilot Verify the new settings."});
  await wake();
  const second = await receive(next++, "max", "default");
  assert.equal(second.effort, "max");
  second.finish(mxc, "wake");
  if (mxc) {
    const after = await receive(next++, "max (same turn)", "default");
    verifyMxc(after, "wake");
    after.finish();
  }
  await until(() => member().runState === "waiting", "second completion");
  const changed = await swarm({action:"model", name:"pilot", effort:"persistent", speed:"fast"});
  await verify(changed, "persistent", "fast", "idle update");
  await wake();
  const third = await receive(next++, "persistent", "priority");
  third.finish();
  await until(() => member().runState === "waiting", "third completion");
  await host.request("thread/unsubscribe", {threadId:pilot.thread_id});
  store.updateMemberRuntime(selected.swarm_id, pilot.instance_id, {runState:"stopped"});
  await wake();
  const resumed = await receive(next++, "persistent", "priority");
  const status = (await swarm({ action:"status" })).members.find(m => m.name === "pilot");
  await verify(status, "persistent", "fast", "resumed");
  if (mxc) assert.equal(status.windows_sandbox_request, "mxc");
  resumed.finish(isolated, "resume");
  if (isolated) {
    const after = await receive(next++, "persistent (same turn)", "priority");
    if (java) verifyJava(after);
    if (mxc) verifyMxc(after, "resume");
    after.finish();
  }
  await until(() => member().runState === "waiting", "resumed completion");
  if (mxc) {
    const review = await swarm({action:"add", name:"reviewer", brief:"Verify read-only policy", sandbox:"read-only"});
    const start = await receive(next++, "ultra", "priority");
    start.finish(true, "review");
    const result = await receive(next++, "ultra", "priority");
    const output = JSON.stringify(result.outputs.at(-1));
    assert.ok(output?.includes("MXC_READ_ONLY_OK"), output?.slice(-1200) ?? "Missing read-only result");
    result.finish();
    await until(() => store.getMemberByInstanceId(review.swarm_id, review.added[0].instance_id).runState === "waiting", "review");
    assert.ok(!fs.existsSync(path.join(review.added[0].workspace_path, "outside-lease.txt")));
    if (Date.now() < serviceCheckedAt + 2500) await delay(serviceCheckedAt + 2500 - Date.now());
    assert.ok(!fs.existsSync(path.join(pilot.workspace_path, ".evidence", "survived.txt")));
    console.log("PASS: read-only worker, foreground loopback service, no detached server after command exit");
  }
  assert.equal(requests.length, next);
  if (bind) {
    assert.ok(!fs.existsSync(path.join(cwd, ".evidence")));
    assert.deepEqual(fs.readdirSync(chat), [".git"]);
    await swarm({action:"kill", all_workers:true});
    assert.ok(fs.existsSync(path.join(bound.workspace_path, "mxc-worker.py")));
    console.log("PASS: only the integration directory was used and it survived worker retirement");
  } else if (isolated) {
    const expected = path.join(home, "swarm", "worktrees", selected.swarm_id, "pilot-1");
    assert.equal(path.resolve(pilot.workspace_path), expected);
    const killed = await swarm({action:"kill", name:"pilot"});
    assert.equal(killed.killed[0].workspace_removed, true);
    assert.ok(!fs.existsSync(expected));
    console.log("PASS: test worktree removed by Swarm");
  }
  console.log("PASS: real Codex attached worker, inheritance, live change, wake, idle update, persistent");
} finally {
  endpoint.closeAllConnections();
  endpoint.close();
  await server?.close();
  if (bind) fs.rmSync(chat, { recursive: true, force: true, maxRetries: 4 });
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 });
}
