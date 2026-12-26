// Offline protocol smoke: local app-server, real attached Swarm workers, loopback
// Responses fixture. No credential or chat history is copied into the test home.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { startSwarmMcpServer } from "../dist/mcp-server.js";

const model = "gpt-6.3-astra";
const cache = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "models_cache.json");
const models = JSON.parse(fs.readFileSync(cache, "utf8")).models.filter(m => m.slug === model);
assert.equal(models.length, 1, "Requires a local GPT-6.3 Astra model catalog");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-settings-"));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|TEMP|TMP|SYSTEMROOT|WINDIR|PATHEXT|USERPROFILE|HOME|COMSPEC|LOCALAPPDATA|APPDATA|PROGRAMFILES|PROGRAMDATA|LANG)$/i.test(key)
));
env.CODEX_HOME = home;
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
    finish(nextStep = false) {
      if (nextStep) {
        // A read-only status call gives the active turn a second model step.
        const item = {
          type: "function_call", id: "fc_test", call_id: "call_test", name: "swarm",
          arguments: JSON.stringify({ action: "status" })
        };
        res.write("data: " + JSON.stringify({ type:"response.output_item.done", output_index:0, item }) + "\n\n");
      }
      send("response.completed", { id, status: "completed", output: [] });
      res.end();
    }
  });
});
async function until(condition, label) {
  const deadline = Date.now() + 12000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "Timed out: " + label);
    await delay(50);
  }
}

let server;
try {
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  fs.writeFileSync(path.join(home, "catalog.json"), JSON.stringify({ models }));
  fs.writeFileSync(path.join(home, "config.toml"), [
    'model = "' + model + '"',
    'model_provider = "offline"',
    'model_catalog_json = ' + JSON.stringify(path.join(home, "catalog.json")),
    '[model_providers.offline]',
    'name = "Local protocol fixture"',
    'base_url = "http://127.0.0.1:' + endpoint.address().port + '/v1"',
    'wire_api = "responses"',
    'request_max_retries = 0',
    'stream_max_retries = 0'
  ].join("\n"));
  server = await startSwarmMcpServer({
    cwd: home, repoRoot: home, swarmHome: path.join(home, "swarm"),
    env, codexBin: process.argv[2] || "codex", enableWebUi: false,
    stdin: new PassThrough(), stdout: new PassThrough()
  });
  const { appServer: host, lifecycle, store } = server;
  const { thread } = await host.request("thread/start", {
    cwd: home, model, approvalPolicy: "never", sandbox: "read-only", serviceTier: "priority",
    config: { model_reasoning_effort: "ultra", ...(process.platform === "win32" ? {"windows.sandbox":"unelevated"} : {}) }
  });
  await host.request("thread/inject_items", {threadId:thread.id,items:[
    {type:"message",role:"developer",content:[{type:"input_text",text:"Offline settings check."}]}
  ]});
  const caller = { role: "coordinator", cwd: home, codexThreadId: thread.id, bridgeSessionId: "offline" };
  const swarm = args => lifecycle.handleSwarmTool(caller, args);
  const catalog = (await swarm({ action: "models" })).models.find(m => m.id === model);
  assert.ok(catalog.supported_efforts.includes("persistent"));
  assert.ok(catalog.speeds.some(s => s.speed === "fast" && s.service_tier === "priority"));
  console.log("Catalog", catalog.supported_efforts, catalog.speeds);
  const selected = await swarm({action: "add", name: "pilot", brief: "Offline verification.", sandbox: "read-only"});
  const pilot = selected.added[0];
  const member = () => store.getMemberByInstanceId(selected.swarm_id, pilot.instance_id);
  const verify = async (result, effort, speed, source) => {
    console.log(source, result.settings);
    assert.equal(result.effort, effort);
    assert.equal(result.speed, speed);
    assert.equal(result.settings.status, "verified");
    const read = await host.request("thread/read", {threadId:pilot.thread_id, includeTurns:false});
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
  const initial = await receive(0, "ultra", "priority");
  const switched = await swarm({action:"model", name:"pilot", effort:"max", speed:"standard"});
  assert.equal(switched.settings.status, "applied");
  console.log("live", switched.settings);
  initial.finish(true);
  const live = await receive(1, "max (same turn)", "default");
  assert.equal(live.effort, "max");
  live.finish();
  await until(() => member().runState === "waiting", "first completion");
  const wake = () => lifecycle.handlePostMessage(caller, {kind:"question",text:"@pilot Verify the new settings."});
  await wake();
  const second = await receive(2, "max", "default");
  assert.equal(second.effort, "max");
  second.finish();
  await until(() => member().runState === "waiting", "second completion");
  const changed = await swarm({action:"model", name:"pilot", effort:"persistent", speed:"fast"});
  await verify(changed, "persistent", "fast", "idle update");
  await wake();
  const third = await receive(3, "persistent", "priority");
  third.finish();
  await until(() => member().runState === "waiting", "third completion");
  await host.request("thread/unsubscribe", {threadId:pilot.thread_id});
  store.updateMemberRuntime(selected.swarm_id, pilot.instance_id, {runState:"stopped"});
  await wake();
  const resumed = await receive(4, "persistent", "priority");
  const status = (await swarm({ action:"status" })).members.find(m => m.name === "pilot");
  await verify(status, "persistent", "fast", "resumed");
  resumed.finish();
  await until(() => member().runState === "waiting", "resumed completion");
  assert.equal(requests.length, 5);
  console.log("PASS: real Codex attached worker, inheritance, live change, wake, idle update, persistent");
} finally {
  endpoint.closeAllConnections();
  endpoint.close();
  await server?.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 });
}
