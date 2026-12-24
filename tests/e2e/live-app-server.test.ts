import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import {
  startSwarmMcpServer,
  type RunningSwarmMcpServer
} from "../../src/mcp-server.js";
import { WorkspaceManager } from "../../src/engine/workspace-manager.js";
import { WorkerTransport, buildWorkerDeveloperInstructions } from "../../src/engine/worker-transport.js";
import { WORKER_MCP_TOOL_DEFINITIONS } from "../../src/mcp/tool-schemas.js";
import { CodexInstaller } from "../../src/installer/codex-installer.js";
import { resolveCodexBinary } from "../../src/protocol/binary-resolver.js";
import {
  CODEX_SWARM_VERSION,
  COORDINATOR_INSTANCE_ID
} from "../../src/shared/constants.js";
import { canonicalizePath } from "../../src/shared/paths.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".."
);

const GIT_BIN = process.env.GIT_BIN?.trim() || "git";

function runGitSync(cwd: string, args: string[]): string {
  return execFileSync(GIT_BIN, ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true
  });
}

function initTempGitRepo(tempDirs: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-e2e-repo-"));
  tempDirs.push(dir);
  runGitSync(dir, ["init", "-b", "main"]);
  runGitSync(dir, ["config", "user.name", "Swarm E2E"]);
  runGitSync(dir, ["config", "user.email", "swarm-e2e@example.local"]);
  runGitSync(dir, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# Temp E2E Repo\n", "utf8");
  runGitSync(dir, ["add", "README.md"]);
  runGitSync(dir, ["commit", "-m", "chore: initial commit"]);
  return canonicalizePath(dir);
}

interface InProcessMcpClient {
  server: RunningSwarmMcpServer;
  notifications: Array<Record<string, unknown>>;
  callRpc<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    extraMeta?: Record<string, unknown>
  ): Promise<T>;
  close(): Promise<void>;
}

async function createInProcessServerClient(options: {
  cwd: string;
  swarmHome: string;
  codexBin: string;
  env: NodeJS.ProcessEnv;
  handles: RunningSwarmMcpServer[];
}): Promise<InProcessMcpClient> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const server = await startSwarmMcpServer({
    stdin,
    stdout,
    cwd: options.cwd,
    swarmHome: options.swarmHome,
    codexBin: options.codexBin,
    env: options.env,
    repoRoot: REPO_ROOT
  });
  options.handles.push(server);

  const rl = readline.createInterface({ input: stdout });
  const responses = new Map<number, Record<string, unknown>>();
  const notifications: Array<Record<string, unknown>> = [];
  let nextId = 1;

  rl.on("line", (line) => {
    if (!line.trim()) {
      return;
    }
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (typeof parsed.id === "number") {
      responses.set(parsed.id, parsed);
    } else if (typeof parsed.method === "string") {
      notifications.push(parsed);
    }
  });

  return {
    server,
    notifications,
    async callRpc<T = Record<string, unknown>>(
      method: string,
      params: Record<string, unknown> = {},
      extraMeta?: Record<string, unknown>
    ): Promise<T> {
      const id = nextId++;
      const finalParams = extraMeta ? { ...params, _meta: extraMeta } : params;
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: finalParams })}\n`);
      const deadline = Date.now() + 20_000;
      while (!responses.has(id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const res = responses.get(id);
      if (!res) {
        throw new Error(`Timed out waiting for MCP RPC ${method} (id=${id})`);
      }
      return res as T;
    },
    async close(): Promise<void> {
      rl.close();
      stdin.end();
      await server.close();
    }
  };
}

describe("Tier 3 Live codex.exe app-server E2E (Task 13, 0 LLM tokens)", () => {
  const tempDirs: string[] = [];
  const serverHandles: RunningSwarmMcpServer[] = [];
  const children: ChildProcess[] = [];

  afterEach(async () => {
    for (const child of children.splice(0)) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore exited child
      }
    }
    for (const handle of serverHandles.splice(0)) {
      await handle.close().catch(() => undefined);
    }
    await new Promise((r) => setTimeout(r, 100));
    for (const dir of tempDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows file lock on temp dir cleanup
      }
    }
  });

  it("completes full stdio MCP roundtrip via single-process startSwarmMcpServer + live codex.exe app-server", async () => {
    const codexBin = resolveCodexBinary();
    const repoDir = initTempGitRepo(tempDirs);
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-e2e-codex-"));
    const swarmHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-e2e-home-"));
    tempDirs.push(codexHome, swarmHome);

    const installer = new CodexInstaller({
      codexHome,
      swarmHome,
      repoRoot: REPO_ROOT
    });
    const installRes = installer.install();
    expect(fs.existsSync(installRes.configPath)).toBe(true);
    expect(fs.existsSync(installRes.skillPath)).toBe(true);

    const isolatedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CODEX_HOME: codexHome,
      CODEX_SWARM_HOME: swarmHome,
      CODEX_SWARM_CODEX_BIN: codexBin
    };

    const client = await createInProcessServerClient({
      cwd: repoDir,
      swarmHome,
      codexBin,
      env: isolatedEnv,
      handles: serverHandles
    });

    try {
      const initRes = await client.callRpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "tier3-live-e2e", version: CODEX_SWARM_VERSION }
      });
      expect(initRes.result).toMatchObject({
        serverInfo: { name: "codex-swarm", version: CODEX_SWARM_VERSION }
      });

      const toolsRes = await client.callRpc<{
        result: { tools: Array<{ name: string }> };
      }>("tools/list", {});
      expect(toolsRes.result.tools.map((t) => t.name).sort()).toEqual([
        "post_message",
        "read_board",
        "swarm",
        "swarm_board",
        "swarm_board_action",
        "swarm_cleanup",
        "swarm_dashboard",
        "swarm_manage",
        "swarm_protect",
        "swarm_storage",
        "swarm_wait"
      ]);

      const titleCall = await client.callRpc<{
        result: { isError?: boolean; content: Array<{ text: string }> };
      }>("tools/call", {
        name: "swarm",
        arguments: { action: "title", title: "Live AppServer E2E Hive" }
      });
      expect(titleCall.result.isError).not.toBe(true);
      const titleOut = JSON.parse(titleCall.result.content[0]!.text) as {
        swarm_id: string;
        title: string;
      };
      expect(titleOut.title).toBe("Live AppServer E2E Hive");
      const swarmId = titleOut.swarm_id;

      // Real codex.exe app-server model/list query at 0 LLM tokens
      const modelsCall = await client.callRpc<{
        result: { isError?: boolean; content: Array<{ text: string }> };
      }>("tools/call", {
        name: "swarm",
        arguments: { action: "models", all: true }
      });
      expect(modelsCall.result.isError).not.toBe(true);
      const modelsOut = JSON.parse(modelsCall.result.content[0]!.text) as {
        current_model: string;
        models: Array<{ id: string }>;
      };
      expect(client.server.appServer.isConnected()).toBe(true);
      expect(typeof modelsOut.current_model).toBe("string");
      expect(Array.isArray(modelsOut.models)).toBe(true);

      // Channel creation
      const chanCall = await client.callRpc<{
        result: { isError?: boolean; content: Array<{ text: string }> };
      }>("tools/call", {
        name: "swarm",
        arguments: {
          action: "channel",
          op: "create",
          channel: "backend",
          topic: "Backend tasks"
        }
      });
      expect(chanCall.result.isError).not.toBe(true);

      // Post message + read_board
      const postCall = await client.callRpc<{
        result: { isError?: boolean; content: Array<{ text: string }> };
      }>("tools/call", {
        name: "post_message",
        arguments: {
          text: "Initial coordinator architecture decision",
          kind: "decision"
        }
      });
      expect(postCall.result.isError).not.toBe(true);
      const postOut = JSON.parse(postCall.result.content[0]!.text) as {
        seq: number;
      };
      expect(postOut.seq).toBeGreaterThanOrEqual(1);

      const readCall = await client.callRpc<{
        result: { isError?: boolean; content: Array<{ text: string }> };
      }>("tools/call", {
        name: "read_board",
        arguments: { since: 0 }
      });
      const readOut = JSON.parse(readCall.result.content[0]!.text) as {
        head_seq: number;
        messages: Array<{ seq: number; text: string }>;
      };
      expect(readOut.head_seq).toBe(postOut.seq);
      expect(
        readOut.messages.some((m) =>
          m.text.includes("Initial coordinator architecture decision")
        )
      ).toBe(true);

      // Blocking coordinator swarm_wait woken by Web API POST mentioning @coordinator
      const webBaseUrl = await client.server.ensureWebUi();
      const waitPromise = client.callRpc<{
        result: { isError?: boolean; content: Array<{ text: string }> };
      }>(
        "tools/call",
        {
          name: "swarm_wait",
          arguments: { since: readOut.head_seq, mentions_only: true }
        },
        { progressToken: "wait-tok-1" }
      );

      await new Promise((r) => setTimeout(r, 150));
      const wakeHttp = await fetch(
        `${webBaseUrl}/api/swarms/${encodeURIComponent(swarmId)}/messages`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Swarm-Ui-Token": client.server.auth.getUiToken(),
            Origin: webBaseUrl
          },
          body: JSON.stringify({
            text: "@coordinator [done] Verified E2E wakeup",
            channel: "main",
            delivery: "queue"
          })
        }
      );
      expect(wakeHttp.status).toBe(200);

      const waitRes = await waitPromise;
      expect(waitRes.result.isError).not.toBe(true);
      const waitOut = JSON.parse(waitRes.result.content[0]!.text) as {
        status: string;
        messages: Array<{ text: string }>;
      };
      expect(waitOut.status).toBe("woken");
      expect(waitOut.messages[0]?.text).toContain("@coordinator [done] Verified E2E wakeup");
    } finally {
      await client.close();
    }
  });

  it("starts and cleans real dynamic-capable worker threads with zero model turns", async () => {
    const codexBin = resolveCodexBinary();
    const repoDir = initTempGitRepo(tempDirs);
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-e2e-dynamic-codex-"));
    const swarmHome = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-e2e-dynamic-home-"));
    tempDirs.push(codexHome, swarmHome);
    new CodexInstaller({ codexHome, swarmHome, repoRoot: REPO_ROOT }).install();
    const server = await startSwarmMcpServer({
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      swarmHome,
      cwd: repoDir,
      codexBin,
      env: { ...process.env, CODEX_HOME: codexHome },
      repoRoot: REPO_ROOT,
      enableWebUi: false
    });
    serverHandles.push(server);
    await server.appServer.start();
    const { config } = await server.appServer.request<{ config: { mcp_servers: Record<string, unknown> } }>("config/read", { includeLayers: false });
    expect(Object.keys(config.mcp_servers)).toContain("swarm");
    server.store.createSwarm({ swarmId: "e2e-dynamic", cwd: repoDir, repoRoot: repoDir, coordinatorModel: "gpt-5.4" });
    const ops = new WorkspaceManager({ store: server.store, swarmHome });
    const workspace = await ops.prepareWorkspace({ swarmId: "e2e-dynamic", baseCwd: repoDir, repoRoot: repoDir, logicalName: "author", generation: 1, mode: "share", ownedPaths: [] });
    const work = [
      { name: "author", sandbox: "workspace-write" as const, mode: "share" as const, cwd: workspace.workspacePath },
      { name: "attacker", sandbox: "read-only" as const, mode: "inherit" as const, cwd: repoDir },
    ];
    const started = await Promise.all(work.map(spec => server.appServer.request<{ thread: { id: string } }>("thread/start", {
      cwd: spec.cwd, sandbox: spec.sandbox, approvalPolicy: "never", ephemeral: false, historyMode: "paginated",
      dynamicTools: WORKER_MCP_TOOL_DEFINITIONS.map(tool => ({ type: "function", ...tool })),
      config: { "mcp_servers.swarm.enabled": false, "features.omit_skill_descriptions": true }
    })));
    for (const [index, { thread }] of started.entries()) {
      const spec = work[index];
      server.store.addMember({
        swarmId: "e2e-dynamic", logicalName: spec.name, parentInstanceId: COORDINATOR_INSTANCE_ID,
        threadId: thread.id, runState: "waiting", model: "gpt-5.4",
        sandboxMode: spec.sandbox, workspaceMode: spec.mode, workspacePath: spec.cwd
      });
    }
    expect(new Set(started.map(record => record.thread.id)).size).toBe(2);
    await server.appServer.request("thread/settings/update", {
      threadId: started[0]!.thread.id,
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: [workspace.workspacePath],
        networkAccess: true,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false
      }
    });
    await server.appServer.request("thread/settings/update", {
      threadId: started[1]!.thread.id,
      sandboxPolicy: { type: "readOnly", networkAccess: true }
    });
    expect((await server.lifecycle.cleanSwarm("e2e-dynamic", true)).deletedThreads).toBe(2);
    expect(fs.existsSync(workspace.workspacePath)).toBe(false);
    for (const { thread } of started) await expect(server.appServer.request("thread/read", { threadId: thread.id })).rejects.toThrow();
  });

  it("keeps workers with saved history out of ordinary chat lists and resumes them with configured MCP tools", async () => {
    const codexBin = resolveCodexBinary();
    const repoDir = initTempGitRepo(tempDirs);
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-e2e-attached-codex-"));
    const swarmHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-e2e-attached-home-"));
    tempDirs.push(codexHome, swarmHome);
    const probeMcp = path.join(codexHome, "probe-mcp.mjs");
    fs.writeFileSync(probeMcp, `
      import readline from "node:readline";
      for await (const line of readline.createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        const result = method === "initialize"
          ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "probe", version: "1" } }
          : { tools: [{ name: "probe", inputSchema: { type: "object" } }] };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
      }
    `);
    fs.writeFileSync(path.join(codexHome, "config.toml"), [
      "[mcp_servers.probe]",
      `command = ${JSON.stringify(process.execPath)}`,
      `args = [${JSON.stringify(probeMcp)}]`
    ].join("\n"));
    const start = async () => {
      const server = await startSwarmMcpServer({
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        swarmHome,
        cwd: repoDir,
        codexBin,
        env: { ...process.env, CODEX_HOME: codexHome, CODEX_APP_SERVER_URL: "" },
        repoRoot: REPO_ROOT,
        enableWebUi: false
      });
      serverHandles.push(server);
      return server;
    };
    const server = await start();
    const swarmId = "e2e-attached";
    const { swarm } = server.store.createSwarm({ swarmId, cwd: repoDir, repoRoot: repoDir, coordinatorModel: "gpt-5.4" });
    const transport = new WorkerTransport(server.appServer, server.store, async () => {
      throw new Error("Unexpected coordinator lookup");
    });
    const spawnWorker = async (name: string, forkSource?: string) => {
      const member = server.store.addMember({
        swarmId, logicalName: name, parentInstanceId: COORDINATOR_INSTANCE_ID,
        runState: "waiting", model: "gpt-5.4", sandboxMode: "read-only",
        workspaceMode: "inherit", workspacePath: repoDir
      });
      const { threadId } = await transport.spawnOrFork({
        swarm, forkSource, cwd: repoDir, model: member.model, modelProvider: null,
        sandbox: member.sandboxMode, developerInstructions: buildWorkerDeveloperInstructions(), member
      });
      await server.appServer.request("thread/inject_items", {
        threadId,
        items: [{ type: "message", role: "user", content: [{ type: "input_text", text: `Saved worker history: ${name}` }] }]
      });
      return server.store.updateMemberRuntime(swarmId, member.instanceId, { threadId });
    };
    const worker = await spawnWorker("parent");
    const child = await spawnWorker("child", worker.logicalName);
    const templateId = server.store.getSwarm(swarmId)!.workerTemplateThreadId!;
    expect(templateId).toBeTruthy();
    const threadIds = [templateId, worker.threadId!, child.threadId!];
    const expectHidden = async (appServer: RunningSwarmMcpServer["appServer"]) => {
      const { data } = await appServer.request<{ data: Array<{ id: string }> }>("thread/list", {});
      for (const id of threadIds) expect(data.some((entry) => entry.id === id)).toBe(false);
      const attached = await appServer.request<{ data: Array<{ id: string }> }>("thread/list", {
        attachedToThreadId: templateId
      });
      expect(attached.data.map((entry) => entry.id)).toContain(worker.threadId);
    };
    const expectProbeTool = async (appServer: RunningSwarmMcpServer["appServer"], threadId: string) => {
      const { data } = await appServer.request<{
        data: Array<{ name: string; tools: Record<string, unknown> }>;
      }>("mcpServerStatus/list", { threadId, detail: "toolsAndAuthOnly" });
      expect(data.find((entry) => entry.name === "probe")?.tools).toHaveProperty("probe");
    };
    await expectHidden(server.appServer);
    await expectProbeTool(server.appServer, worker.threadId!);
    await expectProbeTool(server.appServer, child.threadId!);
    await server.close();

    const restarted = await start();
    await expectHidden(restarted.appServer);
    const resumedTransport = new WorkerTransport(restarted.appServer, restarted.store, async () => {
      throw new Error("Unexpected coordinator lookup");
    });
    await resumedTransport.resume(swarm, restarted.store.getMemberByInstanceId(swarmId, worker.instanceId)!);
    await expectProbeTool(restarted.appServer, worker.threadId!);
    await restarted.close();

    const output = new PassThrough();
    expect(await runCli(["clean", swarmId], {
      stdout: output, stderr: output, repoRoot: REPO_ROOT, codexHome, swarmHome, codexBin,
      env: { ...process.env, CODEX_APP_SERVER_URL: "" }
    })).toBe(0);
    const cleaned = await start();
    expect(cleaned.store.getSwarm(swarmId)).toBeNull();
    for (const id of threadIds) {
      await expect(cleaned.appServer.request("thread/delete", { threadId: id })).rejects.toThrow("no rollout found");
    }
  }, 60_000);

  it("merges share worktree commits with PowerShell 7 acceptance_cmd onto main and guards/recovers dirty worktrees via refs/swarm-archive", async () => {
    const codexBin = resolveCodexBinary();
    const repoDir = initTempGitRepo(tempDirs);
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-e2e-merge-codex-"));
    const swarmHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-e2e-merge-home-"));
    tempDirs.push(codexHome, swarmHome);

    const isolatedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CODEX_HOME: codexHome,
      CODEX_SWARM_HOME: swarmHome,
      CODEX_SWARM_CODEX_BIN: codexBin
    };

    const client = await createInProcessServerClient({
      cwd: repoDir,
      swarmHome,
      codexBin,
      env: isolatedEnv,
      handles: serverHandles
    });

    try {
      await client.callRpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "tier3-merge-e2e", version: CODEX_SWARM_VERSION }
      });

      const titleCall = await client.callRpc<{
        result: { content: Array<{ text: string }> };
      }>("tools/call", {
        name: "swarm",
        arguments: { action: "title", title: "Merge & Archive E2E" }
      });
      const { swarm_id: swarmId } = JSON.parse(
        titleCall.result.content[0]!.text
      ) as { swarm_id: string };

      const workspaces = new WorkspaceManager({
        store: client.server.store,
        swarmHome
      });

      const authorWs = await workspaces.prepareWorkspace({
        swarmId,
        baseCwd: repoDir,
        repoRoot: repoDir,
        logicalName: "author",
        generation: 1,
        mode: "share",
        ownedPaths: ["src/**"]
      });
      client.server.store.addMember({
        swarmId,
        logicalName: "author",
        parentInstanceId: COORDINATOR_INSTANCE_ID,
        threadId: null,
        runState: "waiting",
        model: "gpt-5.4",
        sandboxMode: "workspace-write",
        workspaceMode: "share",
        workspacePath: authorWs.workspacePath,
        gitBranch: authorWs.gitBranch,
        ownedPaths: ["src/**"]
      });

      const authorSrcDir = path.join(authorWs.workspacePath, "src");
      fs.mkdirSync(authorSrcDir, { recursive: true });
      fs.writeFileSync(
        path.join(authorSrcDir, "feature.ts"),
        "export const SHIPPED_VALUE = 42;\n",
        "utf8"
      );
      runGitSync(authorWs.workspacePath, ["add", "src/feature.ts"]);
      runGitSync(authorWs.workspacePath, ["commit", "-m", "feat: add SHIPPED_VALUE"]);

      const mergeCall = await client.callRpc<{
        result: { isError?: boolean; content: Array<{ text: string }> };
      }>("tools/call", {
        name: "swarm",
        arguments: {
          action: "merge",
          name: "author",
          strategy: "merge-no-ff",
          acceptance_cmd:
            process.platform === "win32"
              ? "if (-not (Test-Path -LiteralPath 'src/feature.ts')) { exit 1 }; $c = Get-Content -LiteralPath 'src/feature.ts' -Raw; if ($c -notmatch 'SHIPPED_VALUE = 42') { exit 2 }"
              : "test -f src/feature.ts && grep -q 'SHIPPED_VALUE = 42' src/feature.ts"
        }
      });
      expect(mergeCall.result.isError).not.toBe(true);
      const mergeOut = JSON.parse(mergeCall.result.content[0]!.text) as {
        status: string;
        acceptance_exit_code: number;
        changed_files: string[];
      };
      expect(mergeOut.status).toBe("merged");
      expect(mergeOut.acceptance_exit_code).toBe(0);
      expect(mergeOut.changed_files).toContain("src/feature.ts");
      expect(
        fs.readFileSync(path.join(repoDir, "src", "feature.ts"), "utf8")
      ).toBe("export const SHIPPED_VALUE = 42;\n");

      const draftWs = await workspaces.prepareWorkspace({
        swarmId,
        baseCwd: repoDir,
        repoRoot: repoDir,
        logicalName: "draft-worker",
        generation: 1,
        mode: "share",
        ownedPaths: ["notes/**"]
      });
      client.server.store.addMember({
        swarmId,
        logicalName: "draft-worker",
        parentInstanceId: COORDINATOR_INSTANCE_ID,
        threadId: null,
        runState: "waiting",
        model: "gpt-5.4",
        sandboxMode: "workspace-write",
        workspaceMode: "share",
        workspacePath: draftWs.workspacePath,
        gitBranch: draftWs.gitBranch,
        ownedPaths: ["notes/**"]
      });

      const notesDir = path.join(draftWs.workspacePath, "notes");
      fs.mkdirSync(notesDir, { recursive: true });
      const unsavedText = "Uncommitted research findings — UTF-8 验证\n";
      fs.writeFileSync(path.join(notesDir, "wip.md"), unsavedText, "utf8");

      const guardKillCall = await client.callRpc<{
        result: { isError?: boolean; content: Array<{ text: string }> };
      }>("tools/call", {
        name: "swarm",
        arguments: {
          action: "kill",
          name: "draft-worker",
          force: false
        }
      });
      expect(guardKillCall.result.isError).toBe(true);
      const guardErr = JSON.parse(guardKillCall.result.content[0]!.text) as {
        error_code: string;
        details?: { archiveRef?: string };
      };
      expect(guardErr.error_code).toBe("DIRTY_WORKTREE_GUARD");
      expect(guardErr.details?.archiveRef).toMatch(/^refs\/swarm-archive\//);
      expect(fs.existsSync(draftWs.workspacePath)).toBe(true);

      const forceKillCall = await client.callRpc<{
        result: { isError?: boolean; content: Array<{ text: string }> };
      }>("tools/call", {
        name: "swarm",
        arguments: {
          action: "kill",
          name: "draft-worker",
          force: true
        }
      });
      expect(forceKillCall.result.isError).not.toBe(true);
      const forceKillOut = JSON.parse(forceKillCall.result.content[0]!.text) as {
        status: string;
        killed: Array<{ archive_ref: string | null }>;
      };
      expect(forceKillOut.status).toBe("killed");
      const archiveRef = forceKillOut.killed[0]?.archive_ref;
      expect(archiveRef).toMatch(/^refs\/swarm-archive\//);
      expect(fs.existsSync(draftWs.workspacePath)).toBe(false);

      const recovered = runGitSync(repoDir, ["show", `${archiveRef}:notes/wip.md`]);
      expect(recovered).toBe(unsavedText);
    } finally {
      await client.close();
    }
  });

  it("verifies v0.4.0 upgrades live against codex.exe: config.toml inheritance, headless worker config overrides, share node_modules junctions, batch merge{names}, and batch kill{names}", async () => {
    const codexBin = resolveCodexBinary();
    const repoDir = initTempGitRepo(tempDirs);
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-e2e-v04-codex-"));
    const swarmHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-e2e-v04-home-"));
    tempDirs.push(codexHome, swarmHome);

    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      'model = "gpt-6.2-sol"\nmodel_provider = "openai"\n',
      "utf8"
    );
    const installer = new CodexInstaller({
      codexHome,
      swarmHome,
      repoRoot: REPO_ROOT
    });
    installer.install();

    fs.writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\n", "utf8");
    fs.mkdirSync(path.join(repoDir, "node_modules", "shared-lib"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "node_modules", "shared-lib", "index.js"),
      "export const LIB_OK = 200;\n",
      "utf8"
    );
    runGitSync(repoDir, ["add", ".gitignore"]);
    runGitSync(repoDir, ["commit", "-m", "chore: ignore node_modules"]);

    const isolatedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CODEX_HOME: codexHome,
      CODEX_SWARM_HOME: swarmHome,
      CODEX_SWARM_CODEX_BIN: codexBin
    };
    delete isolatedEnv.CODEX_THREAD_ID;

    const client = await createInProcessServerClient({
      cwd: repoDir,
      swarmHome,
      codexBin,
      env: isolatedEnv,
      handles: serverHandles
    });

    try {
      const initRes = await client.callRpc<{
        result: { serverInfo: { name: string; version: string } };
      }>("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "tier3-v04-e2e", version: CODEX_SWARM_VERSION }
      });
      expect(initRes.result.serverInfo).toEqual({
        name: "codex-swarm",
        version: CODEX_SWARM_VERSION
      });

      const titleCall = await client.callRpc<{
        result: { isError?: boolean; content: Array<{ text: string }> };
      }>("tools/call", {
        name: "swarm",
        arguments: { action: "title", title: "v0.4.0 Live Upgrade Verification" }
      });
      expect(titleCall.result.isError).not.toBe(true);
      const { swarm_id: swarmId } = JSON.parse(titleCall.result.content[0]!.text) as {
        swarm_id: string;
      };
      const coord = client.server.store.getMemberByInstanceId(swarmId, COORDINATOR_INSTANCE_ID)!;
      expect(coord.model).toBe("gpt-6.2-sol");
      expect(coord.modelProvider).toBe("openai");

      await client.server.appServer.start();
      const workerConfig: Record<string, unknown> = {
        "features.multi_agent": false,
        "features.multi_agent_v2": false,
        "features.omit_skill_descriptions": true
      };
      if (process.platform === "win32") {
        workerConfig["windows.sandbox"] = "unelevated";
      }

      const anchorStart = await client.server.appServer.request<{ thread: { id: string } }>(
        "thread/start",
        {
          cwd: repoDir,
          model: "gpt-6.2-sol",
          modelProvider: "openai",
          sandbox: "read-only",
          approvalPolicy: "never",
          ephemeral: false,
          historyMode: "paginated",
          developerInstructions: "v0.4.0 anchor",
          config: {
            "mcp_servers.swarm.enabled": false,
            ...workerConfig
          }
        }
      );
      await client.server.appServer.request("thread/inject_items", {
        threadId: anchorStart.thread.id,
        items: [
          {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: "v0.4.0 seed" }]
          }
        ]
      });

      const workerFork = await client.server.appServer.request<{
        thread: { id: string; model: string | null };
      }>("thread/fork", {
        threadId: anchorStart.thread.id,
        attachToSource: true,
        excludeTurns: true,
        cwd: repoDir,
        model: "gpt-6.2-sol",
        modelProvider: "openai",
        sandbox: "workspace-write",
        approvalPolicy: "never",
        developerInstructions: "v0.4.0 worker",
        config: {
          "mcp_servers.swarm.enabled": false,
          ...workerConfig
        }
      });
      expect(workerFork.thread.id).not.toBe(anchorStart.thread.id);
      expect(workerFork.thread.model).toBe("gpt-6.2-sol");

      await client.server.appServer
        .request("thread/unsubscribe", { threadId: workerFork.thread.id })
        .catch(() => undefined);
      await client.server.appServer.request("thread/delete", { threadId: workerFork.thread.id });
      await client.server.appServer
        .request("thread/unsubscribe", { threadId: anchorStart.thread.id })
        .catch(() => undefined);
      await client.server.appServer.request("thread/delete", { threadId: anchorStart.thread.id });

      const workspaces = new WorkspaceManager({
        store: client.server.store,
        swarmHome
      });
      const boardWs = await workspaces.prepareWorkspace({
        swarmId,
        baseCwd: repoDir,
        repoRoot: repoDir,
        logicalName: "board",
        generation: 1,
        mode: "share",
        ownedPaths: ["src/board.ts"]
      });
      const timerWs = await workspaces.prepareWorkspace({
        swarmId,
        baseCwd: repoDir,
        repoRoot: repoDir,
        logicalName: "timer",
        generation: 1,
        mode: "share",
        ownedPaths: ["src/timer.ts"]
      });

      expect(
        fs.lstatSync(path.join(boardWs.workspacePath, "node_modules")).isSymbolicLink()
      ).toBe(true);
      expect(
        fs.lstatSync(path.join(timerWs.workspacePath, "node_modules")).isSymbolicLink()
      ).toBe(true);

      client.server.store.addMember({
        swarmId,
        logicalName: "board",
        parentInstanceId: COORDINATOR_INSTANCE_ID,
        runState: "waiting",
        model: "gpt-6.2-sol",
        effort: "medium",
        sandboxMode: "workspace-write",
        workspaceMode: "share",
        workspacePath: boardWs.workspacePath,
        gitBranch: boardWs.gitBranch
      });
      client.server.store.addMember({
        swarmId,
        logicalName: "timer",
        parentInstanceId: COORDINATOR_INSTANCE_ID,
        runState: "waiting",
        model: "gpt-6.2-sol",
        effort: "high",
        sandboxMode: "workspace-write",
        workspaceMode: "share",
        workspacePath: timerWs.workspacePath,
        gitBranch: timerWs.gitBranch
      });

      fs.mkdirSync(path.join(boardWs.workspacePath, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(boardWs.workspacePath, "src", "board.ts"),
        "export const board = 1;\n",
        "utf8"
      );
      runGitSync(boardWs.workspacePath, ["add", "src/board.ts"]);
      runGitSync(boardWs.workspacePath, ["commit", "-m", "feat: board"]);

      fs.mkdirSync(path.join(timerWs.workspacePath, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(timerWs.workspacePath, "src", "timer.ts"),
        "export const timer = 2;\n",
        "utf8"
      );
      runGitSync(timerWs.workspacePath, ["add", "src/timer.ts"]);
      runGitSync(timerWs.workspacePath, ["commit", "-m", "feat: timer"]);

      const batchMergeCall = await client.callRpc<{
        result: { isError?: boolean; content: Array<{ text: string }> };
      }>("tools/call", {
        name: "swarm",
        arguments: {
          action: "merge",
          names: ["board", "timer"],
          strategy: "merge-no-ff",
          acceptance_cmd:
            process.platform === "win32"
              ? "if (-not (Test-Path 'src/board.ts') -or -not (Test-Path 'src/timer.ts')) { exit 1 }; exit 0"
              : "test -f src/board.ts && test -f src/timer.ts"
        }
      });
      expect(batchMergeCall.result.isError).not.toBe(true);
      const batchMergeOut = JSON.parse(batchMergeCall.result.content[0]!.text) as {
        status: string;
        acceptance_exit_code: number;
        changed_files: string[];
        merged: Array<{ name: string }>;
      };
      expect(batchMergeOut.status).toBe("merged");
      expect(batchMergeOut.acceptance_exit_code).toBe(0);
      expect(batchMergeOut.merged.map((m) => m.name)).toEqual(["board", "timer"]);
      expect(batchMergeOut.changed_files.sort()).toEqual(["src/board.ts", "src/timer.ts"]);

      const batchKillCall = await client.callRpc<{
        result: { isError?: boolean; content: Array<{ text: string }> };
      }>("tools/call", {
        name: "swarm",
        arguments: {
          action: "kill",
          names: ["board", "timer"]
        }
      });
      expect(batchKillCall.result.isError).not.toBe(true);
      const batchKillOut = JSON.parse(batchKillCall.result.content[0]!.text) as {
        status: string;
        killed: Array<{ name: string; workspace_removed: boolean }>;
      };
      expect(batchKillOut.status).toBe("killed");
      expect(batchKillOut.killed).toHaveLength(2);
      expect(fs.existsSync(boardWs.workspacePath)).toBe(false);
      expect(fs.existsSync(timerWs.workspacePath)).toBe(false);
      expect(
        fs.readFileSync(
          path.join(repoDir, "node_modules", "shared-lib", "index.js"),
          "utf8"
        )
      ).toBe("export const LIB_OK = 200;\n");
    } finally {
      await client.close();
    }
  });

  it("resumes a native worker and converges Coordinator all_idle in single-process mode", async () => {
    const codexBin = resolveCodexBinary();
    const repoDir = initTempGitRepo(tempDirs);
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-e2e-v041-codex-"));
    const swarmHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-swarm-e2e-v041-home-"));
    tempDirs.push(codexHome, swarmHome);

    const installer = new CodexInstaller({
      codexHome,
      swarmHome,
      repoRoot: REPO_ROOT
    });
    installer.install();

    const isolatedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CODEX_HOME: codexHome,
      CODEX_SWARM_HOME: swarmHome,
      CODEX_SWARM_CODEX_BIN: codexBin
    };

    const client = await createInProcessServerClient({
      cwd: repoDir,
      swarmHome,
      codexBin,
      env: isolatedEnv,
      handles: serverHandles
    });

    try {
      await client.server.appServer.start();
      const workerConfig: Record<string, unknown> = {
        "features.multi_agent": false,
        "features.multi_agent_v2": false,
        "features.omit_skill_descriptions": true
      };
      if (process.platform === "win32") {
        workerConfig["windows.sandbox"] = "unelevated";
      }

      const started = await client.server.appServer.request<{ thread: { id: string } }>(
        "thread/start",
        {
          cwd: repoDir,
          model: "gpt-5.4",
          sandbox: "read-only",
          approvalPolicy: "never",
          ephemeral: false,
          historyMode: "paginated",
          developerInstructions: "Verifier starts read-only",
          config: { ...workerConfig, "mcp_servers.swarm.enabled": false },
          dynamicTools: WORKER_MCP_TOOL_DEFINITIONS.map((tool) => ({
            type: "function",
            ...tool
          }))
        }
      );
      const { id } = started.thread;
      // Verify live in-place model hot-swap via thread/settings/update (v0.4.0, 0 LLM tokens)
      await client.server.appServer.request("thread/settings/update", {
        threadId: id,
        model: "gpt-5.4-mini"
      });
      // Materialize rollout with 1 seed item (simulating an active worker before idle eviction)
      await client.server.appServer.request("thread/inject_items", {
        threadId: id,
        items: [
          {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: "Seed rollout before idle unsubscribe" }]
          }
        ]
      });
      expect(await client.server.appServer.request("thread/unsubscribe", { threadId: id })).toEqual({
        status: "unsubscribed"
      });
      const resumed = await client.server.appServer.request<{ thread: { id: string } }>(
        "thread/resume",
        {
          threadId: id,
          cwd: repoDir,
          model: "gpt-5.4",
          sandbox: "read-only",
          approvalPolicy: "never",
          developerInstructions: "Verifier resumes read-only",
          config: { ...workerConfig, "mcp_servers.swarm.enabled": false },
          excludeTurns: true
        }
      );
      expect(resumed.thread.id).toBe(id);
      await client.server.appServer.request("thread/unsubscribe", { threadId: id });
      await client.server.appServer.request("thread/delete", { threadId: id });

      await client.callRpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "tier3-v041-e2e", version: CODEX_SWARM_VERSION }
      });

      const titleCall = await client.callRpc<{
        result: { content: Array<{ text: string }> };
      }>("tools/call", {
        name: "swarm",
        arguments: { action: "title", title: "v0.4.0 Batch Wait E2E" }
      });
      const { swarm_id: swarmId } = JSON.parse(
        titleCall.result.content[0]!.text
      ) as { swarm_id: string };

      const w1 = client.server.store.addMember({
        swarmId,
        logicalName: "w1",
        parentInstanceId: COORDINATOR_INSTANCE_ID,
        threadId: "e2e-w1-thread",
        runState: "working",
        model: "gpt-5.4",
        sandboxMode: "workspace-write",
        workspaceMode: "inherit",
        workspacePath: repoDir
      });
      const w2 = client.server.store.addMember({
        swarmId,
        logicalName: "w2",
        parentInstanceId: COORDINATOR_INSTANCE_ID,
        threadId: "e2e-w2-thread",
        runState: "working",
        model: "gpt-5.4",
        sandboxMode: "workspace-write",
        workspaceMode: "inherit",
        workspacePath: repoDir
      });

      let waitResolved = false;
      const waitPromise = client
        .callRpc<{
          result: { isError?: boolean; content: Array<{ text: string }> };
        }>("tools/call", {
          name: "swarm_wait",
          arguments: { since: 0, mentions_only: true, wait_until: "all_idle" }
        })
        .then((r) => {
          waitResolved = true;
          return r;
        });

      await new Promise((r) => setTimeout(r, 120));

      await client.server.lifecycle.handlePostMessage(
        {
          role: "worker",
          swarmId,
          instanceId: w1.instanceId,
          logicalName: "w1",
          generation: 1,
          parentInstanceId: COORDINATOR_INSTANCE_ID
        },
        { kind: "done", text: "@coordinator [done] w1 done" }
      );
      client.server.store.updateMemberRuntime(swarmId, w1.instanceId, { runState: "waiting" });
      await new Promise((r) => setTimeout(r, 120));
      expect(waitResolved).toBe(false);

      await client.server.lifecycle.handlePostMessage(
        {
          role: "worker",
          swarmId,
          instanceId: w2.instanceId,
          logicalName: "w2",
          generation: 1,
          parentInstanceId: COORDINATOR_INSTANCE_ID
        },
        { kind: "done", text: "@coordinator [done] w2 done" }
      );
      client.server.store.updateMemberRuntime(swarmId, w2.instanceId, { runState: "waiting" });
      await client.server.lifecycle.handlePostMessage(
        {
          role: "worker",
          swarmId,
          instanceId: w2.instanceId,
          logicalName: "w2",
          generation: 1,
          parentInstanceId: COORDINATOR_INSTANCE_ID
        },
        { kind: "done", text: "@coordinator [done] w2 ready" }
      );

      const waitRes = await waitPromise;
      expect(waitRes.result.isError).not.toBe(true);
      const waitOut = JSON.parse(waitRes.result.content[0]!.text) as {
        status: string;
        messages: Array<{ text: string }>;
        working_members: string[];
        waiting_members: string[];
      };
      expect(waitOut.status).toBe("woken");
      expect(waitOut.messages.length).toBeGreaterThanOrEqual(2);
      expect(waitOut.working_members).toEqual([]);
      expect(waitOut.waiting_members.sort()).toEqual(["w1", "w2"]);
    } finally {
      await client.close();
    }
  });
});
