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
  return { rpc, tool, server, close: () => server.close() };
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

it("denies storage on an unbound shared lease until the host supplies a thread", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-storage-lease-"));
  const { rpc, close } = await harness(dir);
  try {
    await rpc("codex/connection/open", { leaseId: "pending" });
    const invoke = (args: object, threadId?: string) =>
      rpc("tools/call", {
        name: "swarm_manage",
        arguments: args,
        _meta: { "codex/connectionLease": "pending", threadId }
      });
    for (const args of [
      { action: "list" },
      { action: "policy", library: "current", days: 0 },
      { action: "archive", targets: [{ library: "current", id: "team" }] }
    ]) {
      expect((await invoke(args)).result.isError).toBe(true);
    }
    expect((await invoke({ action: "list" }, "owner")).result.structuredContent.policy.current).toBe(7);
  } finally {
    await close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("denies worker-thread management even over the coordinator transport", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "storage-boundary-"));
  const { server, tool, rpc, close } = await harness(dir);
  try {
    const id = JSON.parse(
      (await tool({ action: "title", title: "Alpha", model: "offline" })).result.content[0].text
    ).swarm_id;
    server.store.addMember({
      swarmId: id,
      logicalName: "dev",
      threadId: "worker",
      parentInstanceId: "coordinator#1",
      model: "mock",
      sandboxMode: "read-only",
      workspaceMode: "inherit",
      workspacePath: dir
    });
    for (const name of ["swarm_manage", "swarm_storage"]) {
      const res = await rpc("tools/call", {
        name,
        arguments: name === "swarm_manage" ? { action: "list" } : {},
        _meta: { threadId: "worker" }
      });
      expect(res.result.isError).toBe(true);
      expect(JSON.stringify(res.result)).not.toContain("Alpha");
    }
  } finally {
    await close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("isolates leases, rejects stale identities and serves the native thread panel", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-leases-"));
  const { rpc, tool, close } = await harness(dir);
  try {
    const discovery = await rpc("server/discover", {
      _meta: {
        "io.modelcontextprotocol/clientCapabilities": { extensions: { "codex/connection-lease": {} } }
      }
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
    const management = (await rpc("tools/list", {})).result.tools.filter((t: { name: string }) =>
      ["swarm_storage", "swarm_cleanup", "swarm_protect"].includes(t.name)
    );
    expect(management).toHaveLength(3);
    for (const def of management) expect(def._meta.ui.visibility).toEqual(["app"]);
    expect(
      management.find((d: { name: string }) => d.name === "swarm_cleanup").annotations.destructiveHint
    ).toBe(true);
    async function storage(name: string, args: object) {
      return (await rpc("tools/call", { name, arguments: args, _meta: a })).result;
    }
    const scan = (await storage("swarm_storage", {})).structuredContent;
    expect(scan.teams[0].locked).toBeTruthy();
    expect(JSON.stringify(scan)).not.toContain("uiToken");
    expect((await storage("swarm_storage", { id: scan.teams[0].id, scope: "all" })).isError).toBe(true);
    expect((await storage("swarm_cleanup", { id: scan.teams[0].id, force: true })).isError).toBe(true);
    expect(result.contents[0].text).toContain("存储管理");
    for (const label of ["自动归档", "需要处理", "全选当前结果", "批量删除", "恢复到已结束"])
      expect(result.contents[0].text).toContain(label);
    const manage = (await rpc("tools/list", {})).result.tools.find(
      (t: { name: string }) => t.name === "swarm_manage"
    );
    expect(manage._meta.ui.visibility).toContain("model");
    const listing = await storage("swarm_manage", { action: "list", search: "Alpha" });
    expect(listing.structuredContent.teams).toHaveLength(1);
    expect(JSON.parse(listing.content[0].text).teams[0].originId).toBe("A");
    expect((await storage("swarm_manage", { action: "delete", force: true })).isError).toBe(true);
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

it("serves the complete board via a private, thread-bound replay stream without Web credentials", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-panel-"));
  const { rpc, tool, server, close } = await harness(dir);
  const a = { threadId: "a" },
    b = { threadId: "b" };
  async function call(
    args: { action: string; [key: string]: unknown },
    meta = a,
    name = ["post", "stop"].includes(args.action) ? "swarm_board_action" : "swarm_board"
  ) {
    const response = await rpc("tools/call", { name, arguments: args, _meta: meta });
    return response.result;
  }
  try {
    const board = (await rpc("tools/list", {})).result.tools.find((x: any) => x.name === "swarm_board");
    expect(board?._meta.ui.visibility).toEqual(["app"]);
    expect(board.annotations.readOnlyHint).toBe(true);
    const action = (await rpc("tools/list", {})).result.tools.find(
      (x: any) => x.name === "swarm_board_action"
    );
    expect(action._meta.ui.visibility).toEqual(["app"]);
    expect(action.annotations.destructiveHint).toBe(true);
    const html = (await rpc("resources/read", { uri: board._meta.ui.resourceUri })).result.contents[0].text;
    for (const id of [
      "tab-overview",
      "tab-members",
      "tab-board",
      "tab-graph",
      "composer-text",
      "storageTab",
      "member-drawer"
    ])
      expect(html).toContain('id="' + id + '"');
    expect(html).not.toMatch(/(?:src|href)="\/static\//);
    expect((await call({ action: "watch" })).structuredContent.empty).toBe(true);
    const id = JSON.parse(
      (await tool({ action: "title", title: "A", model: "offline" }, a)).result.content[0].text
    ).swarm_id;
    const stream = (await call({ action: "watch" })).structuredContent;
    expect(stream.snapshot.status.title).toBe("A");
    expect(JSON.stringify(stream)).not.toMatch(/uiToken|board_url|token=|bridgeSessionId/);
    expect((await call({ action: "watch", id, cursor: stream.cursor }, b)).structuredContent.empty).toBe(
      true
    );
    const post = { action: "post", id, text: "from the panel", channel: "main", delivery: "queue" };
    expect((await call(post, a, "swarm_board")).isError).toBe(true);
    expect((await call(post, b)).isError).toBe(true);
    expect((await call({ ...post, swarmId: "other" })).isError).toBe(true);
    expect((await call(post)).structuredContent.seq).toBe(1);
    const poll = { action: "watch", id, cursor: stream.cursor };
    const delta = (await call(poll)).structuredContent;
    expect(delta.events).toContainEqual(
      expect.objectContaining({
        type: "message_posted",
        message: expect.objectContaining({ text: post.text })
      })
    );
    expect((await call(poll)).structuredContent).toEqual(delta);
    expect((await call({ action: "history", id, before: 2 })).structuredContent.messages[0].text).toBe(
      post.text
    );
    expect((await call({ action: "stop", id, instance: "coordinator#1", force: true })).isError).toBe(true);
    fs.writeFileSync(path.join(dir, "frame.png"), Buffer.from([137, 80, 78, 71]));
    expect((await call({ action: "frame", id, path: "frame.png" })).structuredContent.src).toMatch(
      /^data:image\/png;base64,/
    );
    expect((await call({ action: "frame", id, path: "../test.png" })).isError).toBe(true);
    const add = () =>
      server.store.addMember({
        swarmId: id,
        logicalName: "design",
        parentInstanceId: "coordinator#1",
        workspaceMode: "inherit",
        workspacePath: dir,
        sandboxMode: "read-only",
        model: "offline"
      });
    const member = add();
    const stop = { action: "stop", id, instance: member.instanceId, force: false };
    expect((await call(stop)).structuredContent.stopped).toBe(member.instanceId);
    const next = add();
    expect((await call(stop)).isError).toBe(true);
    expect(server.store.getActiveMemberByName(id, "design")?.instanceId).toBe(next.instanceId);
    expect((await call({ ...poll, cursor: "stale:99" })).structuredContent.snapshot.status.title).toBe("A");
    server.store.setSwarmStatus(id, "COMPLETED");
    expect((await call(post)).isError).toBe(true);
    expect((await call({ ...poll, cursor: delta.cursor })).structuredContent.snapshot.readOnly).toBe(true);
  } finally {
    await close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
