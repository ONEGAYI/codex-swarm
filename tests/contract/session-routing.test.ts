import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { startSwarmMcpServer } from "../../src/mcp-server.js";

async function harness(home: string) {
  const stdin = new PassThrough(),
    stdout = new PassThrough();
  const server = await startSwarmMcpServer({
    stdin,
    stdout,
    cwd: home,
    swarmHome: home,
    env: {},
    enableWebUi: false
  });
  const lines = createInterface({ input: stdout })[Symbol.asyncIterator]();
  let seq = 0;
  async function rpc(method: string, params: object) {
    stdin.write(JSON.stringify({ jsonrpc: "2.0", method, id: ++seq, params }) + "\n");
    return JSON.parse((await lines.next()).value!);
  }
  const tool = (args: object, meta: object = {}) =>
    rpc("tools/call", { name: "swarm", arguments: args, _meta: meta });
  return { rpc, tool, close: () => server.close() };
}

it("does not borrow another private bridge's team when both thread IDs are absent", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-bridges-"));
  const a = await harness(dir),
    b = await harness(dir);
  try {
    const results = await Promise.all(
      [1, 2].map(() => a.tool({ action: "title", title: "Alpha", model: "offline" }))
    );
    expect(new Set(results.map((r) => JSON.parse(r.result.content[0].text).swarm_id)).size).toBe(1);
    expect(JSON.parse((await a.tool({ action: "status" })).result.content[0].text).title).toBe("Alpha");
    expect(JSON.parse((await b.tool({ action: "status" })).result.content[0].text).swarm_id).toBe("");
  } finally {
    await a.close();
    await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("isolates leases, rejects stale identities and serves the native thread panel", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-leases-"));
  const { rpc, tool, close } = await harness(dir);
  try {
    const discovery = await rpc("server/discover", {
      _meta: { "io.modelcontextprotocol/clientCapabilities": { extensions: { "codex/connection-lease": {} } } }
    });
    expect(discovery.result.capabilities.extensions).toHaveProperty("codex/connection-lease");
    for (const leaseId of ["a", "b"]) await rpc("codex/connection/open", { leaseId });
    const key = "codex/connectionLease";
    const a = { [key]: "a", threadId: "A" },
      b = { [key]: "b", threadId: "B" };
    await tool({ action: "title", title: "Alpha", model: "offline" }, a);
    expect(JSON.parse((await tool({ action: "status" }, b)).result.content[0].text).swarm_id).toBe("");
    expect((await tool({ action: "status" }, { ...a, threadId: "B" })).error).toBeTruthy();
    expect((await tool({ action: "status" })).error).toBeTruthy();
    const panel = (await rpc("tools/list", {})).result.tools.find(
      (t: { name: string }) => t.name === "swarm_dashboard"
    );
    expect(panel._meta["openai/ui"].entrypoints).toEqual([{ type: "thread" }]);
    const uri = panel._meta.ui.resourceUri;
    const result = (await rpc("resources/read", { uri, _meta: a })).result;
    expect(result.contents[0]).toMatchObject({ uri, mimeType: "text/html;profile=mcp-app" });
    expect(result.contents[0].text).toContain("ui/initialize");
    await rpc("codex/connection/release", { leaseId: "a" });
    expect((await tool({ action: "status" }, a)).error).toBeTruthy();
    expect((await tool({ action: "status" }, b)).error).toBeUndefined();
    await rpc("codex/connection/open", { leaseId: "c" });
    const resumed = await tool({ action: "status" }, { ...a, [key]: "c" });
    expect(JSON.parse(resumed.result.content[0].text).title).toBe("Alpha");
  } finally {
    await close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
