import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as removal from "../../src/engine/removal-check.js";
import { workerCaller } from "../../src/engine/worker-transport.js";
import { executeToolCall } from "../../src/mcp/tool-dispatch.js";
import { withLockedFiles } from "./windows-lock.js";
import {
  startSwarmMcpServer,
  type RunningSwarmMcpServer
} from "../../src/mcp-server.js";
import type {
  BoardMessageView,
  CallerContext,
  IAppServerClient,
  IAuthTokenService,
  ISwarmOrchestrator,
  PostMessageInput,
  SwarmPlan,
  SwarmRecord,
  SwarmSseEvent,
  SwarmStatusOutput
} from "../../src/shared/contracts.js";
import { CODEX_SWARM_VERSION } from "../../src/shared/constants.js";
import { SwarmError } from "../../src/shared/errors.js";
import { SwarmStore } from "../../src/store/swarm-store.js";
import { checkWorkspaceRemoval, workspaceTarget } from "../../src/engine/storage-workspace.js";
import { runSqliteTuiWatch, runTuiWatch } from "../../src/ui/tui-watch.js";
import { resolveBoardFrame, SwarmWebServer } from "../../src/ui/web-server.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("Single-process stdio MCP server (dist/mcp-server.js)", () => {
  it("runs zero-daemon stdio MCP with direct SQLite WAL persistence and exits cleanly on stdin EOF", async () => {
    const swarmHome = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-singleproc-"));
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-singleproc-repo-"));
    const serverScript = path.join(REPO_ROOT, "dist", "mcp-server.js");
    expect(fs.existsSync(serverScript)).toBe(true);

    const env = {
      ...process.env,
      CODEX_SWARM_HOME: swarmHome,
      CODEX_SWARM_CODEX_BIN: path.join(swarmHome, "codex-must-not-launch.exe")
    };

    const child = spawn(
      process.execPath,
      ["--no-warnings=ExperimentalWarning", serverScript],
      {
        cwd: repo,
        env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      }
    );
    const pending = new Map<number, (response: Record<string, unknown>) => void>();
    const input = readline.createInterface({ input: child.stdout });
    input.on("line", (line) => {
      if (!line.trim()) return;
      const response = JSON.parse(line) as Record<string, unknown>;
      if (typeof response.id === "number") {
        pending.get(response.id)?.(response);
        pending.delete(response.id);
      }
    });

    const call = (id: number, method: string, params: object) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for " + method)), 8000);
        pending.set(id, (response) => {
          clearTimeout(timer);
          resolve(response);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      const initRes = await call(1, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "single-proc-test", version: CODEX_SWARM_VERSION }
      });
      expect(initRes.result).toMatchObject({
        serverInfo: { name: "codex-swarm", version: CODEX_SWARM_VERSION }
      });

      const listRes = (await call(2, "tools/list", {})) as {
        result?: {
          tools?: Array<{
            name: string;
            inputSchema?: { properties?: Record<string, unknown> };
          }>;
        };
      };
      const toolNames = (listRes.result?.tools ?? []).map((t) => t.name).sort();
      expect(toolNames).toEqual(["post_message", "read_board", "swarm", "swarm_board", "swarm_board_action", "swarm_cleanup", "swarm_dashboard", "swarm_manage", "swarm_protect", "swarm_storage", "swarm_wait"]);
      const swarmDef = listRes.result?.tools?.find((t) => t.name === "swarm");
      expect(swarmDef?.inputSchema?.properties).toHaveProperty("members");
      expect(swarmDef?.inputSchema?.properties).toHaveProperty("skills");
      expect(swarmDef?.inputSchema?.properties).toHaveProperty("names");
      expect(swarmDef?.inputSchema?.properties).toHaveProperty("all_workers");
      const waitDef = listRes.result?.tools?.find((t) => t.name === "swarm_wait");
      expect(waitDef?.inputSchema?.properties).toHaveProperty("wait_until");

      const title = (await call(3, "tools/call", {
        name: "swarm",
        arguments: { action: "title", title: "Zero Daemon Hive", model: "gpt-6.2-sol" }
      })) as { result?: { isError?: boolean; content: Array<{ text: string }> } };
      expect(title.result?.isError).not.toBe(true);
      const titleData = JSON.parse(title.result!.content[0]!.text) as {
        swarm_id: string;
        title: string;
        board_url: string;
      };
      expect(titleData.title).toBe("Zero Daemon Hive");

      // Zero daemon.json / daemon.lock / daemon.secret files created
      expect(fs.existsSync(path.join(swarmHome, "daemon.json"))).toBe(false);
      expect(fs.existsSync(path.join(swarmHome, "daemon.lock"))).toBe(false);
      expect(fs.existsSync(path.join(swarmHome, "daemon.secret"))).toBe(false);
      expect(fs.existsSync(path.join(swarmHome, "state-v3.sqlite"))).toBe(true);

      const post = (await call(4, "tools/call", {
        name: "post_message",
        arguments: { kind: "discovery", text: "Direct WAL message #1" }
      })) as { result?: { isError?: boolean; content: Array<{ text: string }> } };
      expect(post.result?.isError).not.toBe(true);
      expect(JSON.parse(post.result!.content[0]!.text).status).toBe("posted");

      const read = (await call(5, "tools/call", {
        name: "read_board",
        arguments: { since: 0 }
      })) as { result?: { isError?: boolean; content: Array<{ text: string }> } };
      const board = JSON.parse(read.result!.content[0]!.text) as {
        head_seq: number;
        messages: Array<{ seq: number; text: string }>;
      };
      expect(board.head_seq).toBe(1);
      expect(board.messages[0]?.text).toBe("Direct WAL message #1");

      // Close stdin -> process exits cleanly without needing /admin/shutdown
      const exitPromise = new Promise<number | null>((resolve) => {
        child.once("exit", (code) => resolve(code));
      });
      input.close();
      child.stdin.end();
      const exitCode = await Promise.race([
        exitPromise,
        new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 5000))
      ]);
      expect(exitCode).toBe(0);

      // Verify state persisted cleanly to relational SQLite WAL and boardUrl cleared on shutdown
      const offlineStore = new SwarmStore(path.join(swarmHome, "state-v3.sqlite"), {
        readOnly: true
      });
      try {
        const persisted = offlineStore.getSwarm(titleData.swarm_id);
        expect(persisted?.title).toBe("Zero Daemon Hive");
        expect(persisted?.boardUrl).toBeNull();
        expect(
          offlineStore.queryMessages({ swarmId: titleData.swarm_id, since: 0 })
        ).toHaveLength(1);
      } finally {
        offlineStore.close();
      }
    } finally {
      input.close();
      if (!child.killed) {
        child.kill("SIGTERM");
      }
      fs.rmSync(swarmHome, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 15000);
});

describe("SwarmWebServer HTTP/SSE/security routes & runTuiWatch (Task 9)", () => {
  const tempDirs: string[] = [];
  const servers: Array<{ server: http.Server; web: SwarmWebServer }> = [];

  afterEach(async () => {
    for (const item of servers.splice(0)) {
      item.web.close();
      await new Promise<void>((resolve) => item.server.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createWebTestHarness() {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-web-ct-"));
    tempDirs.push(rootDir);

    const repoRoot = path.join(rootDir, "repo");
    const worktreeRoot = path.join(rootDir, "worktree-author-1");
    const outsideDir = path.join(rootDir, "outside-secret");
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.mkdirSync(worktreeRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // Minimal 1x1 PNG header bytes for frame test
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64"
    );
    const insidePng = path.join(worktreeRoot, "capture.png");
    const insideSvg = path.join(worktreeRoot, "diagram.svg");
    const insideJson = path.join(repoRoot, "package.json");
    const outsideJson = path.join(outsideDir, "auth-fixture.json");
    const outsidePng = path.join(outsideDir, "outside.png");

    fs.writeFileSync(insidePng, pngBytes);
    fs.writeFileSync(insideSvg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8");
    fs.writeFileSync(insideJson, '{"private":true}', "utf8");
    fs.writeFileSync(outsideJson, '{"secret":"do-not-serve"}', "utf8");
    fs.writeFileSync(outsidePng, pngBytes);

    const uiToken = "web-ui-tok-222";
    const auth: IAuthTokenService = {
      getUiToken: () => uiToken,
      verifyUiToken: (c) => c === uiToken
    };

    const sseBus = new EventEmitter();
    const swarmId = "swarm-alpha";
    const messages: BoardMessageView[] = [
      {
        seq: 1,
        agent: "coordinator",
        instance_id: "coordinator#1",
        channel: "main",
        kind: "brief",
        text: "[brief -> @author | 240 chars | call read_board{seqs:[1]} for full brief] Build parser",
        artifacts: [],
        delivery: "queue",
        time: "2026-12-02T03:00:00.000Z",
        brief_char_count: 240
      }
    ];
    const cleanCalls: Array<{ swarmId: string; force: boolean }> = [];
    const postedByUser: Array<{ caller: CallerContext; input: PostMessageInput }> = [];
    const actionCalls: Array<{ caller: CallerContext; input: unknown }> = [];

    const plan: SwarmPlan = {
      goal: { title: "Ship parser and UI", line: "Zero regressions" },
      threads: [{ id: "t1", title: "Core Parser", tasks: ["Tokenize", "Parse AST"] }]
    };

    const swarmRecord: SwarmRecord = {
      swarmId,
      cwd: repoRoot,
      repoRoot,
      title: "Alpha Hive",
      status: "ACTIVE",

      coordinatorThreadId: "coord-1",
      bridgeSessionId: "bridge-1",
      headSeq: 1,
      plan,
      createdAtMs: 1_760_000_000_000,
      updatedAtMs: 1_760_000_001_000
    };

    const buildStatus = (): SwarmStatusOutput => ({
      swarm_id: swarmId,
      title: swarmRecord.title,
      board_url: `http://127.0.0.1:0/board?swarm=${swarmId}&token=${uiToken}`,
      head_seq: messages.length,
      channels: [{ name: "main", topic: "Global swarm channel", archived: false, subscriber_count: 3 }],
      members: [
        {
          instance_id: "coordinator#1",
          name: "coordinator",
          generation: 1,
          role: "coordinator",
          parent: null,
          model: "gpt-5.3-codex",
          model_provider: "openai",
          effort: "high",
          state: "waiting",
          sandbox: "workspace-write",
          workspace_mode: "inherit",
          workspace_path: repoRoot,
          owned_paths: [],
          channels: ["main"],
          compaction_count: 0,
          last_read_seq: 1,
          last_post_seq: 1,
          last_error_code: null
        },
        {
          instance_id: "author#1",
          name: "author",
          generation: 1,
          role: "worker",
          parent: "coordinator#1",
          model: "gpt-5.3-codex",
          model_provider: "openai",
          effort: "high",
          state: "working",
          sandbox: "workspace-write",
          workspace_mode: "share",
          workspace_path: worktreeRoot,
          owned_paths: ["src/parser/**"],
          channels: ["main"],
          compaction_count: 1,
          last_read_seq: 1,
          last_post_seq: null,
          last_error_code: null
        }
      ]
    });

    const orchestrator: ISwarmOrchestrator & {
      listMessagesBefore: (id: string, beforeSeq: number, limit: number) => BoardMessageView[];
    } = {
      getBoardUrl: (id) => `http://127.0.0.1:0/board?swarm=${id}&token=${uiToken}`,
      handleSwarmTool: async (caller, input) => {
        actionCalls.push({ caller, input });
        if (input.action === "kill" && input.name === "dirty-worker" && !input.force) {
          throw new SwarmError("DIRTY_WORKTREE_GUARD", "Worktree has uncommitted files.");
        }
        return buildStatus();
      },
      handlePostMessage: async (caller, input) => {
        postedByUser.push({ caller, input });
        const nextSeq = messages.length + 1;
        const view: BoardMessageView = {
          seq: nextSeq,
          agent: caller.role === "user" ? "user" : "coordinator",
          instance_id: caller.role === "user" ? "user" : "coordinator#1",
          channel: input.channel ?? "main",
          kind: input.kind ?? "message",
          text: input.text,
          artifacts: input.artifacts ?? [],
          delivery: input.delivery ?? "queue",
          time: new Date().toISOString()
        };
        messages.push(view);
        swarmRecord.headSeq = nextSeq;
        const evt: SwarmSseEvent = {
          type: "message_posted",
          swarmId,
          message: view
        };
        sseBus.emit("sse", evt);
        return {
          status: "posted",
          seq: nextSeq,
          channel: view.channel,
          kind: view.kind,
          woken_targets: ["author#1"],
          steered_targets: input.delivery === "steer" ? ["author#1"] : [],
          interrupted_targets: [],
          queued_targets: []
        };
      },
      handleReadBoard: async () => ({
        swarm_id: swarmId,
        head_seq: messages.length,
        pinned: [],
        messages
      }),
      handleSwarmWait: async () => ({
        status: "woken",
        head_seq: messages.length,
        messages
      }),
      listSwarms: () => [swarmRecord],
      listMessagesBefore: (id, beforeSeq, limit) => {
        if (id !== swarmId) {
          throw new SwarmError("MEMBER_NOT_FOUND", `Unknown swarm "${id}"`);
        }
        return messages.filter((m) => m.seq < beforeSeq).slice(-limit);
      },
      getSwarmSnapshot: (id) => {
        if (id !== swarmId) {
          throw new SwarmError("MEMBER_NOT_FOUND", `Unknown swarm "${id}"`);
        }
        return {
          swarm: swarmRecord,
          status: buildStatus(),
          recentMessages: [...messages],
          plan
        };
      },
      getFullBrief: (id, seq) => {
        if (id === swarmId && seq === 1) {
          return "@author Full detailed brief body for parser implementation.";
        }
        return null;
      },
      getAllowedRootsForSwarm: (id) => {
        if (id !== swarmId) {
          throw new SwarmError("MEMBER_NOT_FOUND", `Unknown swarm "${id}"`);
        }
        return [repoRoot, worktreeRoot];
      },
      cleanSwarm: async (id, force = false) => {
        cleanCalls.push({ swarmId: id, force });
        return { deletedThreads: 2, swarmId: id };
      },
      onSseEvent: (listener) => {
        sseBus.on("sse", listener);
        return () => sseBus.off("sse", listener);
      },
      shutdown: async () => undefined
    };

    return {
      swarmId,
      repoRoot,
      worktreeRoot,
      insidePng,
      insideSvg,
      insideJson,
      outsideJson,
      outsidePng,
      pngBytes,
      auth,
      orchestrator,
      sseBus,
      cleanCalls,
      postedByUser,
      actionCalls
    };
  }

  async function startWebTestServer(harness: ReturnType<typeof createWebTestHarness>) {
    const web = new SwarmWebServer({
      orchestrator: harness.orchestrator,
      auth: harness.auth
    });
    const server = http.createServer(async (req, res) => {
      const handled = await web.handleRequest(req, res);
      if (!handled && !res.writableEnded) {
        res.writeHead(404).end("Not Found");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    servers.push({ server, web });
    const port = (server.address() as AddressInfo).port;
    return { port, baseUrl: `http://127.0.0.1:${port}`, web };
  }

  it("serves /board HTML & static assets, enforces token auth on /board & /api/*, and handles snapshot, briefs, and DELETE cleanSwarm", async () => {
    const h = createWebTestHarness();
    const { baseUrl } = await startWebTestServer(h);
    const uiToken = h.auth.getUiToken();

    // Missing/wrong token on /board -> 401
    expect((await fetch(`${baseUrl}/board?swarm=${h.swarmId}`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/board?swarm=${h.swarmId}&token=wrong`)).status).toBe(401);

    // Valid token -> 200 HTML with CSP header
    const boardRes = await fetch(`${baseUrl}/board?swarm=${h.swarmId}&token=${uiToken}`);
    expect(boardRes.status).toBe(200);
    expect(boardRes.headers.get("content-type")).toContain("text/html");
    expect(boardRes.headers.get("content-security-policy")).toContain("script-src 'self'");
    const html = await boardRes.text();
    expect(html).toContain("/static/styles.css");
    expect(html).toContain("/static/app.js");

    // Static assets (including modular JS, SVG sprite, and favicon) load cleanly & block traversal
    for (const asset of ["styles.css", "app.js", "board.js", "discussion.js", "graph.js", "transmission.js", "icons.svg", "bee.png"]) {
      expect((await fetch(`${baseUrl}/static/${asset}`)).status).toBe(200);
    }
    expect((await fetch(`${baseUrl}/static/..%2F..%2Fpackage.json`)).status).toBe(403);

    // /api/swarms accepts both ?token=uiToken and Authorization: Bearer uiToken
    expect((await fetch(`${baseUrl}/api/swarms`)).status).toBe(401);
    const listUi = await fetch(`${baseUrl}/api/swarms?token=${uiToken}`);
    expect(listUi.status).toBe(200);
    const listBearer = await fetch(`${baseUrl}/api/swarms`, {
      headers: { Authorization: `Bearer ${uiToken}` }
    });
    expect(listBearer.status).toBe(200);
    expect(((await listBearer.json()) as { swarms: SwarmRecord[] }).swarms).toHaveLength(1);

    // Snapshot & full brief lookup
    const snapRes = await fetch(`${baseUrl}/api/swarms/${h.swarmId}/snapshot?token=${uiToken}`);
    expect(snapRes.status).toBe(200);
    const snapBody = (await snapRes.json()) as { status: SwarmStatusOutput };
    expect(snapBody.status.title).toBe("Alpha Hive");

    const briefRes = await fetch(`${baseUrl}/api/swarms/${h.swarmId}/briefs/1?token=${uiToken}`);
    expect(briefRes.status).toBe(200);
    expect(await briefRes.json()).toEqual({
      swarmId: h.swarmId,
      seq: 1,
      fullText: "@author Full detailed brief body for parser implementation."
    });
    expect(
      (await fetch(`${baseUrl}/api/swarms/${h.swarmId}/briefs/99?token=${uiToken}`)).status
    ).toBe(404);

    // DELETE /api/swarms/:swarmId?force=true
    const delUnauth = await fetch(`${baseUrl}/api/swarms/${h.swarmId}?force=true`, {
      method: "DELETE"
    });
    expect(delUnauth.status).toBe(401);

    const delOk = await fetch(`${baseUrl}/api/swarms/${h.swarmId}?force=true`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${uiToken}` }
    });
    expect(delOk.status).toBe(200);
    expect(h.cleanCalls).toEqual([{ swarmId: h.swarmId, force: true }]);
  });

  it("enforces X-Swarm-Ui-Token + Origin CSRF checks on POST /messages and streams initial snapshot + live SSE events", async () => {
    const h = createWebTestHarness();
    const { port, baseUrl } = await startWebTestServer(h);
    const uiToken = h.auth.getUiToken();

    // Connect to /api/swarms/:swarmId/events SSE stream via node:http
    const receivedEvents: SwarmSseEvent[] = [];
    const sseReq = http.get(
      `${baseUrl}/api/swarms/${h.swarmId}/events?token=${encodeURIComponent(uiToken)}`,
      (res) => {
        res.setEncoding("utf8");
        let buf = "";
        res.on("data", (chunk: string) => {
          buf += chunk;
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = block.split(/\r?\n/).find((l) => l.startsWith("data: "));
            if (dataLine) {
              receivedEvents.push(
                JSON.parse(dataLine.slice("data: ".length)) as SwarmSseEvent
              );
            }
          }
        });
      }
    );

    try {
      const waitEventCount = async (count: number) => {
        const deadline = Date.now() + 3_000;
        while (receivedEvents.length < count && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
      };

      await waitEventCount(1);
      expect(receivedEvents[0]?.type).toBe("snapshot");

      // Cross-origin POST -> 403
      const evilRes = await fetch(`${baseUrl}/api/swarms/${h.swarmId}/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Swarm-Ui-Token": uiToken,
          Origin: "https://evil.example"
        },
        body: JSON.stringify({ text: "@author malicious", delivery: "steer" })
      });
      expect(evilRes.status).toBe(403);
      expect(h.postedByUser).toHaveLength(0);

      // Valid local Origin + X-Swarm-Ui-Token -> 200 & broadcasts message_posted SSE
      const validPost = await fetch(`${baseUrl}/api/swarms/${h.swarmId}/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Swarm-Ui-Token": uiToken,
          Origin: `http://127.0.0.1:${port}`
        },
        body: JSON.stringify({
          text: "@author Switch to iterative AST walk",
          channel: "main",
          delivery: "steer"
        })
      });
      expect(validPost.status).toBe(200);
      expect(h.postedByUser).toHaveLength(1);
      expect(h.postedByUser[0]?.caller.role).toBe("user");
      expect(h.postedByUser[0]?.input.delivery).toBe("steer");

      await waitEventCount(2);
      expect(receivedEvents[1]).toMatchObject({
        type: "message_posted",
        swarmId: h.swarmId,
        message: {
          seq: 2,
          agent: "user",
          text: "@author Switch to iterative AST walk",
          delivery: "steer"
        }
      });

      // localhost Origin is also permitted for mutating endpoints alongside 127.0.0.1
      const localhostPost = await fetch(`${baseUrl}/api/swarms/${h.swarmId}/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Swarm-Ui-Token": uiToken,
          Origin: `http://localhost:${port}`
        },
        body: JSON.stringify({ text: "@author Message from localhost origin", delivery: "queue" })
      });
      expect(localhostPost.status).toBe(200);
      await waitEventCount(3);

      // Pagination endpoint GET /api/swarms/:id/messages?before=&limit=
      expect((await fetch(`${baseUrl}/api/swarms/${h.swarmId}/messages?before=3&limit=2`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/swarms/${h.swarmId}/messages?before=0&token=${uiToken}`)).status).toBe(400);
      const pageRes = await fetch(`${baseUrl}/api/swarms/${h.swarmId}/messages?before=3&limit=1&token=${uiToken}`);
      expect(pageRes.status).toBe(200);
      const pageBody = (await pageRes.json()) as { messages: BoardMessageView[]; hasMore: boolean };
      expect(pageBody.messages.map((m) => m.seq)).toEqual([2]);
      expect(pageBody.hasMore).toBe(true);

      // POST /api/swarms/:id/actions: allows kill, blocks add/merge with 403, surfaces 409 DIRTY_WORKTREE_GUARD
      const addBlocked = await fetch(`${baseUrl}/api/swarms/${h.swarmId}/actions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Swarm-Ui-Token": uiToken,
          Origin: `http://127.0.0.1:${port}`
        },
        body: JSON.stringify({ action: "add", name: "x", brief: "y" })
      });
      expect(addBlocked.status).toBe(403);

      const mergeBlocked = await fetch(`${baseUrl}/api/swarms/${h.swarmId}/actions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Swarm-Ui-Token": uiToken,
          Origin: `http://127.0.0.1:${port}`
        },
        body: JSON.stringify({ action: "merge", name: "author" })
      });
      expect(mergeBlocked.status).toBe(403);

      const dirtyConflict = await fetch(`${baseUrl}/api/swarms/${h.swarmId}/actions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Swarm-Ui-Token": uiToken,
          Origin: `http://127.0.0.1:${port}`
        },
        body: JSON.stringify({ action: "kill", name: "dirty-worker", force: false })
      });
      expect(dirtyConflict.status).toBe(409);

      const killOk = await fetch(`${baseUrl}/api/swarms/${h.swarmId}/actions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Swarm-Ui-Token": uiToken,
          Origin: `http://127.0.0.1:${port}`
        },
        body: JSON.stringify({ action: "kill", name: "author", force: false })
      });
      expect(killOk.status).toBe(200);
      expect(h.actionCalls.some((c) => (c.input as { action?: string }).action === "kill")).toBe(true);

      // SSE forwards channels_updated, agent_delta, turn_diff, and plan_updated events
      h.sseBus.emit("sse", {
        type: "channels_updated",
        swarmId: h.swarmId,
        channels: [{ name: "main", topic: "Global", archived: false, subscriber_count: 2 }]
      });
      h.sseBus.emit("sse", {
        type: "agent_delta",
        swarmId: h.swarmId,
        instanceId: "author#1",
        name: "author",
        turnId: "t1",
        delta: "hello"
      });
      h.sseBus.emit("sse", {
        type: "turn_diff",
        swarmId: h.swarmId,
        instanceId: "author#1",
        name: "author",
        turnId: "t1",
        diff: "+line"
      });
      h.sseBus.emit("sse", {
        type: "plan_updated",
        swarmId: h.swarmId,
        title: "Alpha Hive v2",
        plan: null
      });
      await waitEventCount(7);
      expect(receivedEvents.slice(3).map((e) => (e as { type: string }).type)).toEqual([
        "channels_updated",
        "agent_delta",
        "turn_diff",
        "plan_updated"
      ]);
    } finally {
      sseReq.destroy();
    }
  });

  it("serves allowed image frames inside swarm roots and blocks path traversal & disallowed extensions with 403", async () => {
    const h = createWebTestHarness();
    const { baseUrl } = await startWebTestServer(h);
    const uiToken = h.auth.getUiToken();

    // Allowed Windows/POSIX path inside worktreeRoot -> 200 image/png
    const okFrame = await fetch(
      `${baseUrl}/api/swarms/${h.swarmId}/frame?path=${encodeURIComponent(h.insidePng)}&token=${uiToken}`
    );
    expect(okFrame.status).toBe(200);
    expect(okFrame.headers.get("content-type")).toBe("image/png");
    const bodyBuf = Buffer.from(await okFrame.arrayBuffer());
    expect(bodyBuf.equals(h.pngBytes)).toBe(true);

    // Relative .. traversal escaping repoRoot (both backslash and forward-slash forms) -> 403
    const relTraversal = await fetch(
      `${baseUrl}/api/swarms/${h.swarmId}/frame?path=${encodeURIComponent("..\\outside-secret\\outside.png")}&token=${uiToken}`
    );
    expect(relTraversal.status).toBe(403);

    const relForwardTraversal = await fetch(
      `${baseUrl}/api/swarms/${h.swarmId}/frame?path=${encodeURIComponent("../outside-secret/outside.png")}&token=${uiToken}`
    );
    expect(relForwardTraversal.status).toBe(403);

    // Outside JSON file -> 403
    const outsideJsonRes = await fetch(
      `${baseUrl}/api/swarms/${h.swarmId}/frame?path=${encodeURIComponent(h.outsideJson)}&token=${uiToken}`
    );
    expect(outsideJsonRes.status).toBe(403);

    // Outside PNG file -> 403
    const outsidePngRes = await fetch(
      `${baseUrl}/api/swarms/${h.swarmId}/frame?path=${encodeURIComponent(h.outsidePng)}&token=${uiToken}`
    );
    expect(outsidePngRes.status).toBe(403);

    // SVG frame inside allowed root serves with restrictive script-blocking CSP
    const okSvg = await fetch(
      `${baseUrl}/api/swarms/${h.swarmId}/frame?path=${encodeURIComponent(h.insideSvg)}&token=${uiToken}`
    );
    expect(okSvg.status).toBe(200);
    expect(okSvg.headers.get("content-type")).toBe("image/svg+xml");
    expect(okSvg.headers.get("content-security-policy")).toContain("default-src 'none'");

    // Symlink inside worktree pointing outside allowed roots -> 403 (when OS allows symlink creation)
    const escapingLink = path.join(h.worktreeRoot, "escape-link.png");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(h.outsidePng, escapingLink, "file");
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows environments without Developer Mode cannot create file symlinks
    }
    if (symlinkCreated) {
      const symlinkRes = await fetch(
        `${baseUrl}/api/swarms/${h.swarmId}/frame?path=${encodeURIComponent(escapingLink)}&token=${uiToken}`
      );
      expect(symlinkRes.status).toBe(403);
    }

    // Disallowed extension (.json) EVEN inside repoRoot -> 403
    const insideJsonRes = await fetch(
      `${baseUrl}/api/swarms/${h.swarmId}/frame?path=${encodeURIComponent(h.insideJson)}&token=${uiToken}`
    );
    expect(insideJsonRes.status).toBe(403);
  });

  it("runTuiWatch renders member table and #seq feed from SSE and exits cleanly on AbortController.abort()", async () => {
    const h = createWebTestHarness();
    const { baseUrl } = await startWebTestServer(h);
    const uiToken = h.auth.getUiToken();

    const output = new PassThrough();
    let rendered = "";
    output.on("data", (chunk: Buffer) => {
      rendered += chunk.toString("utf8");
    });

    const abortController = new AbortController();
    const watchPromise = runTuiWatch({
      daemonUrl: baseUrl,
      uiToken,
      swarmId: h.swarmId,
      signal: abortController.signal,
      output
    });

    const waitRendered = async (needle: string) => {
      const deadline = Date.now() + 3_000;
      while (!rendered.includes(needle) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    await waitRendered("Alpha Hive");
    expect(rendered).toContain("coordinator");
    expect(rendered).toContain("author");
    expect(rendered).toContain("#1");

    // Emit live message_posted event and verify TUI renders #2
    await h.orchestrator.handlePostMessage(
      { role: "user", swarmId: h.swarmId, cwd: h.repoRoot },
      { text: "@author Check edge case on empty input" }
    );
    await waitRendered("#2");
    expect(rendered).toContain("Check edge case on empty input");

    // Abort and verify clean resolution without throwing
    abortController.abort();
    await expect(watchPromise).resolves.toBeUndefined();
  });
});

describe("Full-stack startSwarmMcpServer + Web board + dynamicTools + SQLite WAL TUI watch", () => {
  const tempDirs: string[] = [];
  const serverHandles: RunningSwarmMcpServer[] = [];
  const children: ChildProcess[] = [];

  afterEach(async () => {
    for (const child of children.splice(0)) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child
      }
    }
    for (const handle of serverHandles.splice(0)) {
      await handle.close().catch(() => undefined);
    }
    for (const dir of tempDirs.splice(0)) {
      await new Promise((r) => setTimeout(r, 40));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createMockAppServer(): IAppServerClient & {
    emitBlocked(info: { threadId: string; method: string }): void;
  } {
    const blockedListeners = new Set<
      (info: { threadId: string; method: string }) => void
    >();
    let connected = false;
    let threadCounter = 0;

    return {
      async start() {
        connected = true;
      },
      async close() {
        connected = false;
      },
      isConnected() {
        return connected;
      },
      async request<TResponse = unknown>(method: string, params?: unknown): Promise<TResponse> {
        if (method === "config/read") return { config: {} } as TResponse;
        if (method === "turn/start") return { turn: { id: "turn-1" } } as TResponse;
        if (method === "model/list") {
          return {
            data: [{ id: "gpt-5.4", displayName: "GPT-5.4", isDefault: true }]
          } as TResponse;
        }
        if (method === "account/rateLimits/read") {
          return { rateLimits: null } as TResponse;
        }
        if (method === "thread/start" || method === "thread/fork") {
          threadCounter += 1;
          return { thread: { id: `mock-thread-${threadCounter}`, attachedToThreadId: (params as { threadId?: string })?.threadId } } as TResponse;
        }
        return {} as TResponse;
      },
      onNotification() {
        return () => undefined;
      },
      onUnexpectedExit() {
        return () => undefined;
      },
      onBlockedInteractiveRequest(handler) {
        blockedListeners.add(handler);
        return () => {
          blockedListeners.delete(handler);
        };
      },
      emitBlocked(info) {
        for (const h of blockedListeners) {
          h(info);
        }
      }
    };
  }

  function git(root: string, ...args: string[]) {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true }).trim();
  }

  async function bindingHarness(gitChat = false) {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-bind-")));
    tempDirs.push(dir);
    const projects = path.join(dir, "Projects");
    const cwd = gitChat ? path.join(projects, "app") : projects;
    const repo = gitChat ? path.join(projects, "food") : path.join(projects, "tools", "sample repo");
    fs.mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "Swarm Test");
    git(repo, "config", "user.email", "test@example.invalid");
    fs.writeFileSync(path.join(repo, "spec.txt"), "approved");
    git(repo, "add", "spec.txt");
    git(repo, "commit", "-qm", "spec");
    const base = git(repo, "rev-parse", "HEAD");
    if (gitChat) {
      git(projects, "init", "-q", "-b", "main", cwd);
      git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "app");
      fs.writeFileSync(path.join(cwd, "draft.txt"), "unrelated work");
    }
    const stdin = new PassThrough(), stdout = new PassThrough();
    const server = await startSwarmMcpServer({
      stdin, stdout, cwd, swarmHome: path.join(dir, "home"), enableWebUi: false,
      appServerClient: createMockAppServer(), codexThreadId: "chat"
    });
    serverHandles.push(server);
    const lines = readline.createInterface({ input: stdout })[Symbol.asyncIterator]();
    let id = 0;
    async function call(args: object, name = "swarm") {
      const params = { name, arguments: args };
      stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params }) + "\n");
      const response = JSON.parse((await lines.next()).value!);
      return JSON.parse(response.result.content[0].text);
    }
    const { swarm_id } = await call({ action: "title", title: "Spec review", plan: { goal: { title: "Ship" } } });
    expect(swarm_id).toBeTruthy();
    return { call, cwd, repo, base, server, swarm_id, dir };
  }

  it.runIf(process.platform === "win32")("keeps an inaccessible worker handoff open until the creating worker can retry", async () => {
    const { call, repo, server, swarm_id } = await bindingHarness();
    await call({ action: "bind", repo_path: repo });
    const { added } = await call({ action: "add", name: "builder", workspace: "share", brief: "Package the app" });
    const member = server.store.getMemberByInstanceId(swarm_id, added[0].instance_id)!;
    const worker = workerCaller(member);
    const room = path.join(member.workspacePath, "build", "fixture", "room");
    fs.mkdirSync(room, { recursive: true });
    const issues = ["打开.cmd", "关闭.cmd", "app.pyz"].map(name => ({
      code: 5, path: path.join(room, name), reason: "没有删除权限"
    }));
    for (const issue of issues) fs.writeFileSync(issue.path, "preserve");
    const probe = vi.spyOn(removal, "assertRemovable").mockRejectedValueOnce(
      new removal.RemovalBlocked(issues.map(issue => ({ ...issue, suggestion: "重新预览" })))
    );
    const done = () => executeToolCall(server.lifecycle, worker, "post_message", {
      kind: "done", text: "@coordinator [done] Package built"
    });
    try {
      const before = await call({ action: "status" });
      const denied = await done();
      expect(denied.isError).toBe(true);
      expect(JSON.parse(denied.content[0]!.text)).toMatchObject({
        error_code: "PERMISSION_DENIED",
        message: expect.stringMatching(/done 未发布.*原成员.*不改 ACL.*blocker/),
        details: { stage: "workspace_handoff", instance_id: member.instanceId, issues }
      });
      expect(probe).toHaveBeenCalledWith(member.workspacePath);
      expect((await call({ action: "status" })).head_seq).toBe(before.head_seq);
      expect(server.store.getMemberByInstanceId(swarm_id, member.instanceId)?.activeTurnId).toBe(member.activeTurnId);
      for (const issue of issues) expect(fs.readFileSync(issue.path, "utf8")).toBe("preserve");
      await server.lifecycle.handlePostMessage(worker, { kind: "blocker", text: "@coordinator Can't publish" });
      expect(probe).toHaveBeenCalledTimes(1);
      expect((await done()).isError).not.toBe(true);
      expect(probe).toHaveBeenCalledTimes(2);
      expect((await call({ since: 0 }, "read_board")).messages.filter((m: {kind: string}) => m.kind === "done")).toHaveLength(1);
    } finally {
      probe.mockRestore();
    }
  });

  it.runIf(process.platform === "win32")("rechecks branch handoff at closeout before persisting done or stopping workers", async () => {
    const { call, repo, server, swarm_id } = await bindingHarness();
    await call({ action: "bind", repo_path: repo });
    const { added } = await call({ action: "add", members: [
      { name: "author", workspace: "branch", brief: "Build" },
      { name: "reviewer", workspace: "inherit", brief: "Read" }
    ] });
    const [author, reviewer] = added.map((m: {instance_id: string}) =>
      server.store.updateMemberRuntime(swarm_id, m.instance_id, { activeTurnId: null, runState: "waiting" }));
    const probe = vi.spyOn(removal, "assertRemovable");
    try {
      await server.lifecycle.handlePostMessage(workerCaller(reviewer), { kind: "done", text: "@coordinator Reviewed" });
      expect(probe).not.toHaveBeenCalled();
      await server.lifecycle.handlePostMessage(workerCaller(author), { text: "@coordinator [done] Built" });
      expect(probe).toHaveBeenCalledWith(author.workspacePath);
      const file = path.join(author.workspacePath, "build", "后写入 & ignored.bin");
      fs.writeFileSync(path.join(author.workspacePath, ".gitignore"), "build/\n");
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, "preserve");
      const before = await call({ action: "status" });
      const close = () => call({ kind: "done", text: "[done] Close team" }, "post_message");
      await withLockedFiles([file], async () => {
        expect(await close()).toMatchObject({ error_code: "PERMISSION_DENIED",
          details: { stage: "workspace_handoff", instance_id: author.instanceId,
            issues: [{ code: 32, path: file, suggestion: expect.stringMatching(/占用.*重试/) }] } });
        expect(await call({ action: "status" })).toMatchObject({ head_seq: before.head_seq, swarm_status: "ACTIVE" });
        expect(server.store.getMemberByInstanceId(swarm_id, author.instanceId)?.runState).toBe("waiting");
      });
      expect(await close()).toMatchObject({ kind: "done", seq: before.head_seq + 1 });
      expect(server.store.getSwarm(swarm_id)?.status).toBe("COMPLETED");
      expect(probe.mock.calls.map(args => args[0])).toEqual(Array(3).fill(author.workspacePath));
    } finally {
      probe.mockRestore();
    }
  });

  it("binds a reviewed non-Git chat to a child repo without losing the team or touching the primary checkout", async () => {
    const { call, cwd, repo, base, server, swarm_id } = await bindingHarness();
    expect(await call({ action: "add", name: "dev", brief: "Develop", workspace: "share" })).toMatchObject({
      error_code: "PERMISSION_DENIED", message: expect.stringMatching(/bind.*repo_path/)
    });
    const review = await call({ action: "add", name: "reviewer", brief: "Read the spec", sandbox: "read-only" });
    expect(review.added[0].workspace_path).toBe(cwd);
    server.store.updateMemberRuntime(swarm_id, review.added[0].instance_id, { activeTurnId: null, runState: "waiting" });
    await call({ kind: "decision", text: "Keep the spec" }, "post_message");
    await call({ action: "kill", name: "reviewer" });
    const before = await call({ action: "status" });
    fs.writeFileSync(path.join(repo, "spec.txt"), "user edits");
    const bind = { action: "bind", repo_path: "tools/sample repo" };
    const receipt = await call(bind);
    expect(receipt).toMatchObject({ status: "bound", swarm_id, repo_path: repo, base_commit: base });
    const wt = receipt.workspace_path;
    expect(path.dirname(wt)).toBe(path.join(cwd, ".worktrees"));
    expect(git(wt, "rev-parse", "HEAD")).toBe(base);
    expect(git(wt, "branch", "--show-current")).toBe(receipt.git_branch);
    expect(fs.readFileSync(path.join(wt, "spec.txt"), "utf8")).toBe("approved");
    expect(await call(bind)).toEqual(receipt);
    const current = await call({ action: "status" });
    expect(current).toMatchObject({
      swarm_id, title: "Spec review", head_seq: before.head_seq,
      binding: { repo_path: repo, workspace_path: wt, base_commit: base, git_branch: receipt.git_branch }
    });
    expect(current.members).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "coordinator", workspace_path: wt, git_branch: receipt.git_branch }),
      expect.objectContaining({ name: "reviewer", state: "killed", workspace_path: cwd })
    ]));
    expect(server.store.getSwarm(swarm_id)).toMatchObject({ cwd, repoRoot: wt, plan: { goal: { title: "Ship" } } });
    expect(await call({ action: "merge", name: "coordinator" })).toMatchObject({ error_code: "MEMBER_NOT_FOUND" });
    expect((await call({ since: 0 }, "read_board")).messages).toContainEqual(expect.objectContaining({ text: "Keep the spec" }));
    expect(git(repo, "branch", "--show-current")).toBe("main");
    expect(fs.readFileSync(path.join(repo, "spec.txt"), "utf8")).toBe("user edits");
  });

  it("binds a sibling repository from a Git chat without requiring ignored paths in either checkout", async () => {
    const { call, cwd, repo, base, server, swarm_id, dir } = await bindingHarness(true);
    fs.writeFileSync(path.join(repo, "spec.txt"), "draft");
    const receipt = await call({ action: "bind", repo_path: "../food" });
    expect(receipt).toMatchObject({ status: "bound", repo_path: repo, base_commit: base });
    const wt = receipt.workspace_path;
    for (const root of [cwd, repo, path.join(dir, "home")]) expect(wt.startsWith(root + path.sep)).toBe(false);
    expect(git(wt, "rev-parse", "HEAD")).toBe(base);
    expect(fs.readFileSync(path.join(wt, "spec.txt"), "utf8")).toBe("approved");
    expect(await call({ action: "bind", workspace_path: repo })).toEqual(receipt);
    expect(await call({ action: "bind", repo_path: repo })).toEqual(receipt);
    expect(server.store.getSwarm(swarm_id)).toMatchObject({ cwd, repoRoot: wt });
    expect(git(cwd, "status", "--porcelain")).toBe("?? draft.txt");
    expect(git(repo, "status", "--porcelain")).toBe("M spec.txt");
    expect(git(repo, "branch", "--show-current")).toBe("main");
    expect(fs.existsSync(path.join(cwd, ".worktrees"))).toBe(false);
    expect(fs.existsSync(path.join(repo, ".worktrees"))).toBe(false);
    await call({ kind: "done", text: "Done" }, "post_message");
    await server.lifecycle.cleanSwarm(swarm_id);
    expect(git(wt, "rev-parse", "HEAD")).toBe(base);
  });

  it("binds an external linked checkout by one path and pins its actual branch and repository", async () => {
    const { call, repo, base, cwd, dir } = await bindingHarness(true);
    const target = path.join(dir, "交付 目录");
    git(repo, "worktree", "add", "-qb", "release", target);
    fs.writeFileSync(path.join(target, "draft.txt"), "keep");
    const receipt = await call({ action: "bind", workspace_path: target });
    expect(receipt).toMatchObject({ status: "bound", workspace_path: target, repo_path: repo, base_commit: base, git_branch: "release" });
    expect(await call({ action: "bind", repo_path: "../food", worktree_path: "../../交付 目录" })).toEqual(receipt);
    expect(await call({ action: "bind", worktree_path: target })).toEqual(receipt);
    expect(await call({ action: "bind", workspace_path: cwd })).toMatchObject({ error_code: "PERMISSION_DENIED" });
    expect((await call({ action: "add", name: "reader", sandbox: "read-only", brief: "Inspect" })).added[0].workspace_path).toBe(target);
    git(target, "switch", "-qc", "changed");
    expect(await call({ action: "add", name: "editor", brief: "Edit" })).toMatchObject({ error_code: "PERMISSION_DENIED" });
    expect(fs.readFileSync(path.join(target, "draft.txt"), "utf8")).toBe("keep");
    expect(git(cwd, "status", "--porcelain")).toBe("?? draft.txt");
  });

  it("binds an ordinary directory for inherit only and never falls back to the original Git repository", async () => {
    const { call, cwd, repo, dir, server, swarm_id } = await bindingHarness(true);
    const target = path.join(dir, "notes");
    fs.mkdirSync(target);
    const bind = { action: "bind", workspace_path: "../../notes" };
    const receipt = await call(bind);
    expect(receipt).toMatchObject({ status: "bound", kind: "directory", workspace_path: target });
    expect(await call(bind)).toEqual(receipt);
    expect(await call({ action: "bind", repo_path: repo })).toMatchObject({ error_code: "PERMISSION_DENIED" });
    expect(server.store.getSwarm(swarm_id)).toMatchObject({ cwd, repoRoot: null });
    expect((await call({ action: "status" })).members[0]).toMatchObject({ workspace_path: target, git_branch: null });
    for (const workspace of ["share", "branch"]) {
      expect(await call({ action: "add", members: [
        { name: "first", workspace: "inherit", brief: "Read" }, { name: "second", workspace, brief: "Build" }
      ] })).toMatchObject({ error_code: "PERMISSION_DENIED", message: expect.stringMatching(/inherit/) });
    }
    expect((await call({ action: "status" })).members).toHaveLength(1);
    expect(await call({ action: "merge", name: "editor" })).toHaveProperty("error_code");
    expect(await call({ action: "add", name: "editor", brief: "Write", owned_paths: ["../app"] })).toHaveProperty("error_code");
    expect(await call({ action: "add", name: "editor", brief: "Write", owned_paths: ["notes.md"] }))
      .toMatchObject({ added: [{ workspace_path: target, workspace_mode: "inherit", sandbox: "workspace-write" }] });
    fs.renameSync(target, target + "-moved");
    fs.mkdirSync(target);
    expect(await call(bind)).toMatchObject({ error_code: "PERMISSION_DENIED" });
    expect(await call({ action: "add", name: "next", brief: "Write" })).toMatchObject({ error_code: "PERMISSION_DENIED" });
    expect(fs.readdirSync(target)).toEqual([]);
    expect(git(cwd, "status", "--porcelain")).toBe("?? draft.txt");
  });

  it("rechecks a changed external directory before waking or resuming an existing member", async () => {
    const { call, dir, server, swarm_id } = await bindingHarness(true);
    const target = path.join(dir, "notes");
    fs.mkdirSync(target);
    await call({ action: "bind", workspace_path: target });
    const { added } = await call({ action: "add", name: "editor", brief: "Write" });
    const member = server.store.updateMemberRuntime(swarm_id, added[0].instance_id, { activeTurnId: null, runState: "waiting" });
    fs.renameSync(target, target + "-moved");
    fs.mkdirSync(target);
    const requests = vi.spyOn(server.appServer, "request");
    try {
      await call({ kind: "question", text: "@editor Continue." }, "post_message");
      await vi.waitFor(() => {
        const next = server.store.getMemberByInstanceId(swarm_id, member.instanceId)!;
        expect(next.runState).not.toBe("waiting");
        expect(next).toMatchObject({ runState: "stopped", lastDeliveredSeq: member.lastDeliveredSeq });
      }, { timeout: 4000 });
      expect(await call({ action: "model", name: "editor", model: member.model })).toMatchObject({ error_code: "PERMISSION_DENIED" });
      expect(requests.mock.calls.map(args => args[0])).not.toContain("turn/start");
      expect(requests.mock.calls.map(args => args[0])).not.toContain("thread/resume");
    } finally {
      requests.mockRestore();
    }
  });

  it("honors a Git subdirectory without widening it to the whole checkout or writing in the primary", async () => {
    const { call, repo, server, swarm_id } = await bindingHarness(true);
    const nested = path.join(repo, "recipes");
    fs.mkdirSync(nested);
    const bind = { action: "bind", workspace_path: "../food/recipes" };
    fs.writeFileSync(path.join(nested, "item.txt"), "input");
    expect(await call(bind)).toMatchObject({ error_code: "PERMISSION_DENIED" });
    expect(git(repo, "branch", "--list", "swarm-integration/*")).toBe("");
    git(repo, "add", "recipes");
    git(repo, "commit", "-qm", "add recipes");
    const receipt = await call(bind);
    expect(receipt).toMatchObject({ status: "bound", repo_path: repo });
    expect(receipt.workspace_path).not.toBe(nested);
    expect(receipt.workspace_path).toBe(path.join(receipt.checkout_path, "recipes"));
    expect(await call(bind)).toEqual(receipt);
    const frame = path.join(receipt.workspace_path, "menu.png");
    fs.writeFileSync(frame, "test");
    await call({ kind: "review", text: "preview", artifacts: [
      { kind: "screenshot", path: "menu.png" }, { kind: "screenshot", path: "../menu.png" }
    ] }, "post_message");
    const images = server.lifecycle.getSwarmSnapshot(swarm_id).recentMessages[0]!.artifacts;
    expect(resolveBoardFrame(server.lifecycle, swarm_id, images[0]!.path!)).toMatchObject({ realPath: frame });
    expect(resolveBoardFrame(server.lifecycle, swarm_id, images[1]!.path!)).toMatchObject({ status: 403 });
    expect(await call({ action: "add", name: "dev", brief: "Edit" }))
      .toMatchObject({ added: [{ workspace_path: receipt.workspace_path }] });
    expect(await call({ action: "add", name: "helper", workspace: "share", brief: "Build" }))
      .toMatchObject({ error_code: "PERMISSION_DENIED", message: expect.stringMatching(/inherit/) });
    fs.renameSync(receipt.workspace_path, receipt.workspace_path + "-saved");
    fs.mkdirSync(receipt.workspace_path);
    expect(await call(bind)).toMatchObject({ error_code: "PERMISSION_DENIED" });
    expect(await call({ action: "add", name: "next", brief: "Edit" })).toMatchObject({ error_code: "PERMISSION_DENIED" });
    fs.rmdirSync(receipt.workspace_path);
    fs.renameSync(receipt.workspace_path + "-saved", receipt.workspace_path);
    expect(await call(bind)).toEqual(receipt);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("keeps review frames distinct from same-named artifacts posted after binding", async () => {
    const { call, cwd, repo, server, swarm_id } = await bindingHarness(true);
    const post = (text: string) => call({ kind: "review", text, artifacts: [
      { kind: "screenshot", path: "preview.png" }
    ] }, "post_message");
    const before = path.join(cwd, "preview.png");
    fs.writeFileSync(before, "review");
    await post("before");
    const bound = await call({ action: "bind", workspace_path: repo });
    const after = path.join(bound.workspace_path, "preview.png");
    fs.writeFileSync(after, "implementation");
    await post("after");
    const { recentMessages } = server.lifecycle.getSwarmSnapshot(swarm_id);
    const frames = recentMessages.map(m => resolveBoardFrame(server.lifecycle, swarm_id, m.artifacts[0]!.path!));
    expect(frames).toMatchObject([{ realPath: before }, { realPath: after }]);
  });

  it("rejects ambiguous, redirected and worker-owned locations before creating any checkout", async () => {
    const { call, repo, dir, cwd } = await bindingHarness(true);
    const managed = path.join(dir, "home", "clones", "other", "author-1");
    git(repo, "clone", "-q", repo, managed);
    const workerTree = path.join(dir, "home", "worktrees", "other", "fake-1");
    git(repo, "worktree", "add", "-qb", "not-worker-named", workerTree);
    const alias = path.join(dir, "alias");
    fs.symlinkSync(managed, alias, process.platform === "win32" ? "junction" : "dir");
    for (const args of [
      { workspace_path: path.join(dir, "missing") }, { workspace_path: path.join(cwd, "draft.txt") },
      { workspace_path: managed }, { repo_path: managed }, { workspace_path: alias },
      { workspace_path: workerTree }, { repo_path: repo, worktree_path: workerTree },
      { workspace_path: path.join(repo, ".git") }, { worktree_path: repo },
      { repo_path: repo, worktree_path: path.join(dir, "missing") }
    ]) expect(await call({ action: "bind", ...args }), JSON.stringify(args)).toMatchObject({ error_code: "PERMISSION_DENIED" });
    expect((await call({ action: "status" })).binding).toBeUndefined();
    expect(git(managed, "branch", "--list", "swarm-integration/*")).toBe("");
    expect(fs.existsSync(path.join(dir, "missing"))).toBe(false);
  });

  it("continues only the named completed read-only review and leaves its old workers retired", async () => {
    const { call, repo, cwd, server, swarm_id } = await bindingHarness();
    const review = await call({ action: "add", name: "reviewer", brief: "Read the spec", sandbox: "read-only" });
    server.store.updateMemberRuntime(swarm_id, review.added[0].instance_id, { activeTurnId: null, runState: "waiting" });
    await call({ kind: "review", text: "All reviewed" }, "post_message");
    await call({ kind: "done", text: "Closing review" }, "post_message");
    const bind = { action: "bind", repo_path: repo, resume_swarm_id: swarm_id } as const;
    expect(await call({ action: "bind", repo_path: repo })).toHaveProperty("error_code");
    expect(await call({ ...bind, resume_swarm_id: "other" })).toHaveProperty("error_code");
    const stranger = { role: "coordinator", cwd, codexThreadId: "other", bridgeSessionId: "other" } as const;
    await expect(server.lifecycle.handleSwarmTool(stranger, bind)).rejects.toMatchObject({ code: "MEMBER_NOT_FOUND" });
    server.store.setSwarmStatus(swarm_id, "ARCHIVED");
    expect(await call(bind)).toHaveProperty("error_code");
    server.store.setSwarmStatus(swarm_id, "COMPLETED");
    expect(fs.existsSync(path.join(cwd, ".worktrees"))).toBe(false);
    const bound = await call(bind);
    expect(bound).toMatchObject({ status: "bound", swarm_id });
    expect(await call(bind)).toEqual(bound);
    expect(await call({ action: "status" })).toMatchObject({ swarm_status: "ACTIVE", swarm_id, title: "Spec review" });
    expect(server.store.getSwarm(swarm_id)?.plan?.goal.title).toBe("Ship");
    expect((await call({ since: 0 }, "read_board")).messages).toContainEqual(expect.objectContaining({ text: "All reviewed" }));
    const next = await call({ action: "add", name: "reviewer", brief: "Review code" });
    expect(next.added[0]).toMatchObject({ generation: 2, workspace_path: bound.workspace_path });
  });

  it("does not reopen a completed development team for a review handoff", async () => {
    const { call, repo, server, swarm_id } = await bindingHarness();
    const dev = await call({ action: "add", name: "dev", brief: "Develop" });
    server.store.updateMemberRuntime(swarm_id, dev.added[0].instance_id, { activeTurnId: null, runState: "waiting" });
    await call({ action: "kill", name: "dev" });
    await call({ kind: "done", text: "Done" }, "post_message");
    expect(await call({ action: "bind", repo_path: repo, resume_swarm_id: swarm_id })).toMatchObject({ error_code: "PERMISSION_DENIED" });
    expect(await call({ action: "status" })).toMatchObject({ swarm_id, swarm_status: "COMPLETED" });
  });

  it("finishes a pending bind after a failed database write without replacing the checkout or its draft", async () => {
    const { call, cwd, repo, base, swarm_id } = await bindingHarness();
    const target = path.join(cwd, ".worktrees", "swarm-" + swarm_id.slice(0, 12));
    const db = new DatabaseSync(path.join(path.dirname(cwd), "home", "state-v3.sqlite"));
    const bind = { action: "bind", repo_path: repo };
    try {
      db.exec("CREATE TRIGGER reject_receipt BEFORE UPDATE OF binding_json ON swarms BEGIN SELECT RAISE(ABORT,'test failure'); END");
      expect(await call(bind)).toHaveProperty("error_code");
      expect((await call({ action: "status" })).binding).toBeUndefined();
      expect(git(target, "rev-parse", "HEAD")).toBe(base);
      db.exec("DROP TRIGGER reject_receipt");
    } finally {
      db.close();
    }
    fs.writeFileSync(path.join(target, "draft.txt"), "keep");
    git(repo, "commit", "-qm", "later", "--allow-empty");
    const branch = git(target, "branch", "--show-current");
    git(target, "switch", "-qc", "unrelated");
    expect(await call(bind)).toHaveProperty("error_code");
    git(target, "switch", "-q", branch);
    expect(await call(bind)).toMatchObject({ status: "bound", base_commit: base, workspace_path: target });
    expect(fs.readFileSync(path.join(target, "draft.txt"), "utf8")).toBe("keep");
  });

  it("serializes binding with dispatch, preserves occupied destinations and keeps the integration branch after cleanup", async () => {
    const { call, cwd, repo, base, server, swarm_id } = await bindingHarness();
    const target = path.join(cwd, ".worktrees", "swarm-" + swarm_id.slice(0, 12));
    fs.mkdirSync(target, { recursive: true });
    const marker = path.join(target, "keep");
    fs.writeFileSync(marker, "preserve me");
    const bind = { action: "bind", repo_path: repo } as const;
    expect(await call(bind)).toMatchObject({ error_code: "PERMISSION_DENIED" });
    expect((await call({ action: "status" })).binding).toBeUndefined();
    expect(fs.readFileSync(marker, "utf8")).toBe("preserve me");
    fs.renameSync(target, path.join(cwd, "reserved"));
    const caller = { role: "coordinator", cwd, codexThreadId: "chat", bridgeSessionId: server.bridgeSessionId } as const;
    const [receipt, result] = await Promise.all([
      server.lifecycle.handleSwarmTool(caller, bind),
      server.lifecycle.handleSwarmTool(caller, { action: "add", name: "reviewer", brief: "Verify" })
    ]);
    if (!("git_branch" in receipt) || !("added" in result)) throw Error("Expected bind and add receipts");
    expect(result.added[0].workspace_path).toBe(receipt.workspace_path);
    server.store.updateMemberRuntime(swarm_id, result.added[0].instance_id, { activeTurnId: null, runState: "waiting" });
    await call({ action: "kill", name: "reviewer" });
    await call({ kind: "done", text: "Reviewed" }, "post_message");
    await server.lifecycle.cleanSwarm(swarm_id);
    expect(git(target, "rev-parse", "HEAD")).toBe(base);
    expect(git(target, "branch", "--show-current")).toBe(receipt.git_branch);
  });

  it("rejects a binding whose branch is also checked out elsewhere, including after binding", async () => {
    const { call, repo, cwd } = await bindingHarness();
    const duplicate = path.join(cwd, "duplicate");
    git(repo, "worktree", "add", "--force", "-q", duplicate, "main");
    const bind = { action: "bind", repo_path: repo };
    expect(await call({ ...bind, worktree_path: duplicate })).toMatchObject({ error_code: "PERMISSION_DENIED" });
    const tree = await call(bind);
    git(repo, "worktree", "add", "--force", "-q", path.join(cwd, "second"), tree.git_branch);
    expect(await call({ action: "add", name: "dev", brief: "Develop" })).toMatchObject({ error_code: "PERMISSION_DENIED" });
    expect(await call({ action: "merge", name: "dev" })).toMatchObject({ error_code: "PERMISSION_DENIED" });
  });

  it("checks locked worker registrations against the primary even after the integration tree moves", async () => {
    const { call, cwd, repo, server, swarm_id } = await bindingHarness();
    const bound = await call({ action: "bind", repo_path: repo });
    const { added } = await call({ action: "add", name: "dev", workspace: "share", brief: "Develop" });
    const dev = server.store.updateMemberRuntime(swarm_id, added[0].instance_id, { activeTurnId: null, runState: "waiting" });
    await call({ kind: "done", text: "Complete" }, "post_message");
    git(repo, "worktree", "lock", "--reason", "operator", dev.workspacePath);
    git(repo, "worktree", "move", bound.workspace_path, path.join(cwd, "moved"));
    const team = server.store.getSwarm(swarm_id)!;
    const target = workspaceTarget(path.join(path.dirname(cwd), "home"), team, dev)!;
    await expect(checkWorkspaceRemoval(target)).rejects.toThrow(/锁定|locked/i);
    await expect(server.lifecycle.cleanSwarm(swarm_id)).rejects.toThrow(/锁定|locked/i);
    expect(server.store.getSwarm(swarm_id)?.status).toBe("COMPLETED");
    expect(fs.existsSync(path.join(dev.workspacePath, ".git"))).toBe(true);
    fs.renameSync(repo, repo + "-moved");
    await expect(checkWorkspaceRemoval(target)).rejects.toThrow(/登记/);
    await expect(server.lifecycle.cleanSwarm(swarm_id)).rejects.toThrow(/登记/);
    expect(fs.existsSync(path.join(dev.workspacePath, ".git"))).toBe(true);
  });

  it("binds an existing integration checkout and uses its own HEAD for inherit, share, branch and gated merge", async () => {
    const { call, cwd, repo, base, dir } = await bindingHarness(true);
    const integration = path.join(dir, "integration");
    git(repo, "worktree", "add", "-q", "-b", "feature", integration, base);
    git(integration, "commit", "-qm", "integration only", "--allow-empty");
    const head = git(integration, "rev-parse", "HEAD");
    const bound = await call({ action: "bind", repo_path: repo, worktree_path: "../../integration" });
    expect(bound).toMatchObject({ status: "bound", workspace_path: integration, git_branch: "feature", base_commit: head });
    const batch = await call({ action: "add", members: [
      { name: "common", brief: "read shared", workspace: "inherit", sandbox: "read-only" },
      { name: "editor", brief: "shared git", workspace: "share" },
      { name: "builder", brief: "isolated git", workspace: "branch" }
    ] });
    expect(batch).toMatchObject({ status: "added", added: [
      { workspace_path: integration }, { workspace_mode: "share" }, { workspace_mode: "branch" }
    ] });
    const paths = batch.added.map((item: { workspace_path: string }) => item.workspace_path);
    expect(new Set(paths).size).toBe(3);
    for (const location of paths) expect(git(location, "rev-parse", "HEAD")).toBe(head);
    for (const [index, file] of [[1, "a.txt"], [2, "b.txt"]] as const) {
      const root = paths[index];
      fs.writeFileSync(path.join(root, file), file);
      git(root, "add", file);
      git(root, "commit", "-qm", file);
    }
    const merge = { action: "merge", names: ["editor", "builder"] };
    expect(await call({ ...merge, acceptance_cmd: "exit 1" })).toMatchObject({ error_code: "ACCEPTANCE_CMD_FAILED" });
    expect(git(integration, "rev-parse", "HEAD")).toBe(head);
    const accepted = await call({ ...merge, acceptance_cmd: "git ls-files --error-unmatch a.txt b.txt" });
    expect(accepted).toMatchObject({ status: "merged", target_cwd: integration, acceptance_exit_code: 0 });
    expect(git(integration, "rev-parse", "HEAD")).toBe(accepted.merged_commit_sha);
    expect(git(repo, "rev-parse", "HEAD")).toBe(base);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(git(cwd, "status", "--porcelain")).toBe("?? draft.txt");
    expect(fs.existsSync(path.join(repo, "a.txt"))).toBe(false);
  });

  it("refuses to bind live workers or an unrelated checkout, and never follows a switched integration branch", async () => {
    const { call, repo, cwd, server, swarm_id } = await bindingHarness();
    const bind = { action: "bind", repo_path: repo } as const;
    const original = await call({ action: "status" });
    const other = path.join(cwd, "other");
    git(cwd, "init", "-q", "-b", "main", other);
    git(other, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "other");
    const foreign = path.join(cwd, "foreign");
    git(other, "worktree", "add", "-q", "-b", "foreign", foreign);
    for (const input of [
      { ...bind, worktree_path: repo }, { ...bind, worktree_path: foreign },
      { ...bind, worktree_path: "../missing" }, { ...bind, repo_path: cwd },
      { ...bind, repo_path: path.dirname(cwd) }
    ]) {
      expect(await call(input)).toMatchObject({ error_code: "PERMISSION_DENIED" });
    }
    const user = { role: "user", swarmId: swarm_id, cwd } as const;
    await expect(server.lifecycle.handleSwarmTool(user, bind)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(await call({ action: "status" })).toEqual(original);
    const { added } = await call({ action: "add", name: "reviewer", brief: "Review" });
    const worker = { role: "worker", instanceId: added[0].instance_id, logicalName: "reviewer",
      generation: 1, swarmId: swarm_id, parentInstanceId: "coordinator#1" } as const;
    await expect(server.lifecycle.handleSwarmTool(worker, bind)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(await call(bind)).toMatchObject({ error_code: "MEMBER_NOT_IDLE" });
    expect(fs.existsSync(path.join(cwd, ".worktrees"))).toBe(false);
    server.store.updateMemberRuntime(swarm_id, added[0].instance_id, { activeTurnId: null, runState: "waiting" });
    await call({ action: "kill", name: "reviewer" });
    const bound = await call(bind);
    expect(await call({ ...bind, repo_path: other })).toMatchObject({ error_code: "PERMISSION_DENIED" });
    const task = { action: "add", name: "dev", brief: "Implement", workspace: "share" };
    expect(await call(task)).toMatchObject({ status: "added" });
    git(bound.workspace_path, "switch", "-qc", "different");
    expect(await call({ action: "add", name: "next", brief: "Continue" })).toMatchObject({ error_code: "PERMISSION_DENIED" });
    expect(await call({ action: "merge", name: "dev" })).toMatchObject({ error_code: "PERMISSION_DENIED" });
    expect(await call(bind)).toMatchObject({ error_code: "PERMISSION_DENIED" });
    git(bound.workspace_path, "switch", "-q", bound.git_branch);
    expect(await call(bind)).toEqual(bound);
    expect((await call({ action: "status" })).members).toHaveLength(3);
  });

  it("wires full startSwarmMcpServer stack over stdio PassThrough, session-local Web board, and clean teardown", async () => {
    const swarmHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-server-it-"));
    const workspaceCwd = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-server-cwd-"));
    tempDirs.push(swarmHome, workspaceCwd);

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const rl = readline.createInterface({ input: stdout });
    const responses = new Map<number, Record<string, unknown>>();
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (typeof parsed.id === "number") {
        responses.set(parsed.id, parsed);
      }
    });

    const waitResponse = async (id: number) => {
      const deadline = Date.now() + 5_000;
      while (!responses.has(id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const res = responses.get(id);
      if (!res) throw new Error(`Timed out waiting for JSON-RPC response id=${id}`);
      return res;
    };

    const mockApp = createMockAppServer();
    const server = await startSwarmMcpServer({
      stdin,
      stdout,
      swarmHome,
      cwd: workspaceCwd,
      deferWebUi: true,
      appServerClient: mockApp
    });
    serverHandles.push(server);

    try {
      stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "contract-test", version: "1.0.0" }
          }
        }) + "\n"
      );
      const initRes = await waitResponse(1);
      expect(server.getBaseUrl()).toBe("");
      expect(initRes.result).toMatchObject({
        serverInfo: { name: "codex-swarm", version: CODEX_SWARM_VERSION }
      });

      stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "swarm",
            arguments: { action: "title", title: "Integrated Single-Process Swarm" }
          }
        }) + "\n"
      );
      const titleRes = (await waitResponse(2)) as {
        result?: { content?: Array<{ text: string }> };
      };
      const titleOut = JSON.parse(titleRes.result!.content![0]!.text) as {
        swarm_id: string;
        title: string;
        board_url: string;
      };
      expect(titleOut.title).toBe("Integrated Single-Process Swarm");
      expect(new URL(titleOut.board_url).origin).toBe(server.getBaseUrl());

      const baseUrl = await server.ensureWebUi();
      const boardHtml = await fetch(
        `${baseUrl}/board?swarm=${encodeURIComponent(
          titleOut.swarm_id
        )}&token=${encodeURIComponent(server.auth.getUiToken())}`
      );
      expect(boardHtml.status).toBe(200);
      const htmlBody = await boardHtml.text();
      expect(htmlBody.toLowerCase()).toContain("<!doctype html>");
      expect(htmlBody).toContain("Codex Swarm Board");
    } finally {
      rl.close();
      await server.close();
    }

    expect(fs.existsSync(path.join(swarmHome, "daemon.json"))).toBe(false);
  });

  it("runSqliteTuiWatch tails relational SQLite WAL directly without a daemon", async () => {
    const swarmHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-wal-tui-"));
    tempDirs.push(swarmHome);
    const dbPath = path.join(swarmHome, "state-v3.sqlite");
    const writer = new SwarmStore(dbPath);
    try {
      writer.createSwarm({
        swarmId: "wal-hive",
        cwd: swarmHome,
        repoRoot: swarmHome,
        title: "Offline WAL Hive",
        coordinatorModel: "gpt-6.2-sol"
      });
      writer.appendMessage({
        swarmId: "wal-hive",
        channelName: "main",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "decision",
        text: "Direct WAL entry #1"
      });

      const output = new PassThrough();
      let rendered = "";
      output.on("data", (chunk: Buffer) => {
        rendered += chunk.toString("utf8");
      });

      const abortController = new AbortController();
      const watchPromise = runSqliteTuiWatch({
        sqlitePath: dbPath,
        swarmId: "wal-hive",
        pollIntervalMs: 30,
        signal: abortController.signal,
        output
      });

      const waitRendered = async (needle: string) => {
        const deadline = Date.now() + 3_000;
        while (!rendered.includes(needle) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
      };

      await waitRendered("Offline WAL Hive");
      expect(rendered).toContain("Direct WAL entry #1");

      writer.appendMessage({
        swarmId: "wal-hive",
        channelName: "main",
        senderInstanceId: "coordinator#1",
        senderName: "coordinator",
        kind: "done",
        text: "Live appended WAL entry #2"
      });
      await waitRendered("Live appended WAL entry #2");

      abortController.abort();
      await expect(watchPromise).resolves.toBeUndefined();
    } finally {
      writer.close();
    }
  });

  it("attributes callback calls only to live native Worker threads", async () => {
    const swarmHome = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-dynamic-"));
    tempDirs.push(swarmHome);
    const client = createMockAppServer();
    let onCall: Parameters<NonNullable<IAppServerClient["onDynamicToolCall"]>>[0] | undefined;
    client.onDynamicToolCall = (handler) => {
      onCall = handler;
    };
    const server = await startSwarmMcpServer({
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      swarmHome,
      cwd: swarmHome,
      appServerClient: client,
      enableWebUi: false
    });
    serverHandles.push(server);
    const caller: CallerContext = {
      role: "coordinator",
      bridgeSessionId: server.bridgeSessionId,
      cwd: swarmHome,
      codexThreadId: null
    };
    const spawned = await server.lifecycle.handleSwarmTool(caller, {
      action: "add",
      name: "attacker",
      brief: "Check the API.",
      model: "gpt-6.2-sol"
    });
    if (!("added" in spawned)) throw new Error("Worker was not added");
    expect(spawned.added[0].sandbox).toBe("read-only");
    const call = (threadId: string, args: unknown) =>
      onCall!({
        threadId,
        turnId: "turn-1",
        callId: "call-1",
        namespace: null,
        tool: "post_message",
        arguments: args
      });
    const denied = await call("unregistered", { kind: "discovery", text: "forged" });
    expect(denied.success).toBe(false);
    const invalid = await call(spawned.added[0].thread_id, { text: "missing kind" });
    expect(invalid.success).toBe(false);
    const result = await call(spawned.added[0].thread_id, {
      kind: "done",
      text: "@coordinator Review complete"
    });
    expect(result.success).toBe(true);
    expect(JSON.parse(result.contentItems[0].text).kind).toBe("done");
    const board = await server.lifecycle.handleReadBoard(caller, {});
    expect("messages" in board && board.messages.at(-1)?.agent).toBe("attacker");
    expect(server.store.getSwarm(spawned.swarm_id)?.status).toBe("ACTIVE");
  });
});
