import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceManager } from "../../src/engine/workspace-manager.js";
import { WorkspaceOps } from "../../src/engine/workspace-ops.js";
import { AppServerClient } from "../../src/protocol/app-server-client.js";
import { resolveCodexBinary } from "../../src/protocol/binary-resolver.js";
import { getSwarmPaths } from "../../src/shared/constants.js";
import { SwarmError } from "../../src/shared/errors.js";
import { canonicalizePath } from "../../src/shared/paths.js";
import { SwarmStore } from "../../src/store/swarm-store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("protocol/binary-resolver", () => {
  it("resolves CODEX_SWARM_CODEX_BIN first when file exists", () => {
    const root = makeTempDir("codex-bin-override-");
    const customExe = path.join(root, "custom-codex.exe");
    fs.writeFileSync(customExe, "binary", "utf8");

    const resolved = resolveCodexBinary({
      CODEX_SWARM_CODEX_BIN: customExe,
      APPDATA: path.join(root, "appdata"),
      LOCALAPPDATA: path.join(root, "localappdata"),
      PATH: ""
    });

    expect(resolved).toBe(path.resolve(customExe));
  });

  it("resolves Windows npm vendor codex.exe before CODEX_CLI_PATH and Desktop bin", () => {
    if (process.platform !== "win32") {
      return;
    }
    const root = makeTempDir("codex-bin-win-");
    const appData = path.join(root, "AppData", "Roaming");
    const localAppData = path.join(root, "AppData", "Local");
    const archPkg = process.arch === "arm64" ? "arm64" : "x64";
    const triple =
      process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";

    const npmExe = path.join(
      appData,
      "npm",
      "node_modules",
      "@openai",
      "codex",
      "node_modules",
      "@openai",
      `codex-win32-${archPkg}`,
      "vendor",
      triple,
      "bin",
      "codex.exe"
    );
    fs.mkdirSync(path.dirname(npmExe), { recursive: true });
    fs.writeFileSync(npmExe, "npm-exe", "utf8");

    const cliExe = path.join(root, "cli-codex.exe");
    fs.writeFileSync(cliExe, "cli-exe", "utf8");

    const resolvedFromNpm = resolveCodexBinary({
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      CODEX_CLI_PATH: cliExe,
      PATH: ""
    });
    expect(resolvedFromNpm).toBe(npmExe);

    // Remove npmExe -> falls back to CODEX_CLI_PATH
    fs.rmSync(npmExe, { force: true });
    const resolvedFromCliEnv = resolveCodexBinary({
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      CODEX_CLI_PATH: cliExe,
      PATH: ""
    });
    expect(resolvedFromCliEnv).toBe(cliExe);

    // Remove cliExe -> falls back to newest Desktop bin build
    fs.rmSync(cliExe, { force: true });
    const olderDesktopExe = path.join(
      localAppData,
      "OpenAI",
      "Codex",
      "bin",
      "build-old",
      "codex.exe"
    );
    const newerDesktopExe = path.join(
      localAppData,
      "OpenAI",
      "Codex",
      "bin",
      "build-new",
      "codex.exe"
    );
    fs.mkdirSync(path.dirname(olderDesktopExe), { recursive: true });
    fs.mkdirSync(path.dirname(newerDesktopExe), { recursive: true });
    fs.writeFileSync(olderDesktopExe, "old", "utf8");
    fs.writeFileSync(newerDesktopExe, "new", "utf8");
    const nowSec = Date.now() / 1000;
    fs.utimesSync(olderDesktopExe, nowSec - 120, nowSec - 120);
    fs.utimesSync(newerDesktopExe, nowSec, nowSec);

    const resolvedFromDesktop = resolveCodexBinary({
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      PATH: ""
    });
    expect(resolvedFromDesktop).toBe(newerDesktopExe);

    // Remove desktop builds -> falls back to "codex"
    fs.rmSync(path.join(localAppData, "OpenAI"), { recursive: true, force: true });
    const fallback = resolveCodexBinary({
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      PATH: ""
    });
    expect(fallback).toBe("codex");
  });

  it("resolves POSIX PATH codex binary and realpath", () => {
    const root = makeTempDir("codex-bin-posix-");
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const posixCodex = path.join(binDir, "codex");
    fs.writeFileSync(posixCodex, "#!/bin/sh\n", "utf8");

    const resolved = resolveCodexBinary(
      { PATH: binDir },
      { platform: "linux", arch: "x64" }
    );
    expect(canonicalizePath(resolved)).toBe(canonicalizePath(posixCodex));
  });
});

describe("protocol/app-server-client", () => {
  const mockServerScript = `
    const readline = require("node:readline");
    const fs = require("node:fs");
    const stateFile = process.env.MOCK_STATE_FILE;
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

    const recorded = {
      initializeParams: null,
      initializedNotification: false,
      serverRequestResponses: {}
    };

    function send(obj) {
      process.stdout.write(JSON.stringify(obj) + "\\n");
    }

    let pendingServerReqs = 0;
    let triggerResolveId = null;

    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);

      if (msg.method === "initialize" && msg.id !== undefined) {
        recorded.initializeParams = msg.params;
        send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex/0.171.0" } });
        return;
      }

      if (msg.method === "initialized" && msg.id === undefined) {
        recorded.initializedNotification = true;
        send({
          jsonrpc: "2.0",
          method: "thread/status/changed",
          params: { threadId: "thr-1", status: { type: "idle" } }
        });
        return;
      }

      if (msg.method === "test/echo" && msg.id !== undefined) {
        send({ jsonrpc: "2.0", id: msg.id, result: { echoed: msg.params, pid: process.pid } });
        return;
      }

      if (msg.method === "test/rpcError" && msg.id !== undefined) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32600, message: "no rollout found", data: { detail: "missing seed" } }
        });
        return;
      }

      if (msg.method === "test/triggerServerRequests" && msg.id !== undefined) {
        triggerResolveId = msg.id;
        const reqs = [
          {
            id: "srv-cmd-1",
            method: "item/commandExecution/requestApproval",
            params: { kind: "command", threadId: "thr-w1", turnId: "t1", itemId: "i1", startedAtMs: 1, environmentId: null }
          },
          {
            id: "srv-file-2",
            method: "item/fileChange/requestApproval",
            params: { threadId: "thr-w1", turnId: "t1", itemId: "i2", startedAtMs: 2 }
          },
          {
            id: "srv-perm-3",
            method: "item/permissions/requestApproval",
            params: { threadId: "thr-w1", turnId: "t1", itemId: "i3", environmentId: null, startedAtMs: 3, cwd: ".", reason: null, permissions: {} }
          },
          {
            id: "srv-input-4",
            method: "item/tool/requestUserInput",
            params: { threadId: "thr-ask", turnId: "t2", itemId: "i4", questions: [], isBlocking: true, autoResolutionMs: null }
          },
          {
            id: "srv-elicit-5",
            method: "mcpServer/elicitation/request",
            params: { threadId: "thr-elicit", turnId: "t3", serverName: "ext", environmentId: null, mode: "form", _meta: null, message: "fill", requestedSchema: { type: "object", properties: {} } }
          },
          {
            id: "srv-patch-6",
            method: "applyPatchApproval",
            params: { conversationId: "thr-legacy", callId: "c1", fileChanges: {}, reason: null, grantRoot: null }
          },
          {
            id: "srv-exec-7",
            method: "execCommandApproval",
            params: { conversationId: "thr-legacy", callId: "c2", approvalId: null, command: ["rm"], cwd: ".", reason: null, parsedCmd: [] }
          }
        ];
        pendingServerReqs = reqs.length;
        for (const r of reqs) {
          send({ jsonrpc: "2.0", id: r.id, method: r.method, params: r.params });
        }
        return;
      }

      if (msg.method === "test/crashNow") {
        process.exit(42);
      }

      // Response from client to server-initiated request
      if (msg.id !== undefined && msg.method === undefined) {
        recorded.serverRequestResponses[String(msg.id)] = msg.result ?? { error: msg.error };
        pendingServerReqs -= 1;
        if (pendingServerReqs === 0 && triggerResolveId !== null) {
          if (stateFile) {
            fs.writeFileSync(stateFile, JSON.stringify(recorded), "utf8");
          }
          send({ jsonrpc: "2.0", id: triggerResolveId, result: recorded });
          triggerResolveId = null;
        }
      }
    });
  `;

  it("performs initialize handshake, receives notifications, declines/cancels all ServerRequest types without blocking, and maps RPC errors to SwarmError", async () => {
    const notifications: unknown[] = [];
    const blockedEvents: Array<{ threadId: string; method: string }> = [];

    const client = new AppServerClient({
      codexBin: process.execPath,
      args: ["-e", mockServerScript],
      autoReconnect: false
    });

    const offNotif = client.onNotification((n) => notifications.push(n));
    const offBlocked = client.onBlockedInteractiveRequest((b) => blockedEvents.push(b));

    try {
      expect(client.isConnected()).toBe(false);
      await client.start();
      expect(client.isConnected()).toBe(true);

      const echoRes = await client.request<{ echoed: { hello: string } }>("test/echo", {
        hello: "中文UTF8"
      });
      expect(echoRes.echoed).toEqual({ hello: "中文UTF8" });

      expect(notifications).toContainEqual({
        method: "thread/status/changed",
        params: { threadId: "thr-1", status: { type: "idle" } }
      });

      const recorded = await client.request<{
        initializeParams: {
          clientInfo: { name: string; version: string };
          capabilities: { experimentalApi: boolean; requestAttestation: boolean };
        };
        initializedNotification: boolean;
        serverRequestResponses: Record<string, unknown>;
      }>("test/triggerServerRequests", {});

      expect(recorded.initializeParams.capabilities).toEqual({
        experimentalApi: true,
        requestAttestation: false
      });
      expect(recorded.initializedNotification).toBe(true);

      expect(recorded.serverRequestResponses["srv-cmd-1"]).toEqual({ decision: "decline" });
      expect(recorded.serverRequestResponses["srv-file-2"]).toEqual({ decision: "decline" });
      expect(recorded.serverRequestResponses["srv-perm-3"]).toEqual({
        permissions: {},
        scope: "turn"
      });
      expect(recorded.serverRequestResponses["srv-input-4"]).toEqual({ answers: {} });
      expect(recorded.serverRequestResponses["srv-elicit-5"]).toEqual({
        action: "cancel",
        content: null,
        _meta: null
      });
      expect(recorded.serverRequestResponses["srv-patch-6"]).toEqual({ decision: "abort" });
      expect(recorded.serverRequestResponses["srv-exec-7"]).toEqual({ decision: "abort" });

      expect(blockedEvents).toEqual([
        { threadId: "thr-ask", method: "item/tool/requestUserInput" },
        { threadId: "thr-elicit", method: "mcpServer/elicitation/request" }
      ]);

      await expect(client.request("test/rpcError", {})).rejects.toMatchObject({
        name: "SwarmError",
        code: "APP_SERVER_RPC_ERROR",
        details: expect.objectContaining({
          rpcCode: -32600
        })
      });

      try {
        await client.request("test/rpcError", {});
      } catch (err) {
        expect(err).toBeInstanceOf(SwarmError);
      }
    } finally {
      offNotif();
      offBlocked();
      await client.close();
      expect(client.isConnected()).toBe(false);
    }
  });

  it("emits onUnexpectedExit and auto-reconnects when autoReconnect is enabled", async () => {
    const unexpectedExits: Array<{ code: number | null; signal: NodeJS.Signals | null }> = [];
    const client = new AppServerClient({
      codexBin: process.execPath,
      args: ["-e", mockServerScript],
      autoReconnect: true,
      reconnectDelayMs: 60
    });
    client.onUnexpectedExit((code, signal) => {
      unexpectedExits.push({ code, signal });
    });

    try {
      await client.start();
      const first = await client.request<{ pid: number }>("test/echo", { step: 1 });
      expect(typeof first.pid).toBe("number");

      // Crash the child process; pending request rejects with APP_SERVER_RPC_ERROR
      await expect(client.request("test/crashNow", {})).rejects.toMatchObject({
        code: "APP_SERVER_RPC_ERROR"
      });

      expect(unexpectedExits.length).toBe(1);
      expect(unexpectedExits[0]?.code).toBe(42);

      // Wait for auto-reconnect backoff + handshake
      const deadline = Date.now() + 3_000;
      while (!client.isConnected() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(client.isConnected()).toBe(true);

      const second = await client.request<{ pid: number; echoed: { step: number } }>("test/echo", {
        step: 2
      });
      expect(second.echoed).toEqual({ step: 2 });
      expect(second.pid).not.toBe(first.pid);
    } finally {
      await client.close();
    }
  });
});

const GIT_BIN =
  process.platform === "win32" && fs.existsSync("D:\\Git\\cmd\\git.exe")
    ? "D:\\Git\\cmd\\git.exe"
    : "git";

function gitSync(cwd: string, args: string[]): string {
  return execFileSync(GIT_BIN, ["-c", "core.quotepath=false", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true
  }).trim();
}

function initTempGitRepo(): {
  repoRoot: string;
  swarmHome: string;
  store: SwarmStore;
  manager: WorkspaceManager;
} {
  const base = makeTempDir("codex-swarm-ws-test-");
  const rawRepo = path.join(base, "repo");
  const swarmHome = path.join(base, "swarm-home");
  fs.mkdirSync(rawRepo, { recursive: true });

  gitSync(rawRepo, ["init", "-b", "main"]);
  gitSync(rawRepo, ["config", "user.name", "Swarm Test"]);
  gitSync(rawRepo, ["config", "user.email", "swarm@test.local"]);
  gitSync(rawRepo, ["config", "core.autocrlf", "false"]);

  fs.mkdirSync(path.join(rawRepo, "src", "parser"), { recursive: true });
  fs.writeFileSync(path.join(rawRepo, "README.md"), "# Demo Repo\n", "utf8");
  fs.writeFileSync(
    path.join(rawRepo, "src", "parser", "index.ts"),
    "export const v = 1;\n",
    "utf8"
  );
  gitSync(rawRepo, ["add", "-A"]);
  gitSync(rawRepo, ["commit", "-m", "initial commit"]);

  const repoRoot = canonicalizePath(rawRepo);
  const paths = getSwarmPaths(swarmHome);
  const store = new SwarmStore(paths.sqlitePath);
  const manager = new WorkspaceManager({ store, swarmHome, gitBin: GIT_BIN });

  return { repoRoot, swarmHome, store, manager };
}

describe("engine/workspace-manager", () => {
  it("uses the same base for pre-existing edits and fallback audits in unbound subdirectory chats", async () => {
    const { repoRoot, store, manager } = initTempGitRepo();
    try {
      const cwd = path.join(repoRoot, "src", "parser");
      const { swarm } = store.createSwarm({ swarmId: "unbound", cwd, repoRoot, coordinatorModel: "gpt-5" });
      fs.appendFileSync(path.join(cwd, "index.ts"), "// existing edit");
      const alerts: string[] = [];
      const ops = new WorkspaceOps(store, manager, async (_, text) => { alerts.push(text); });
      await ops.refreshBaseline(swarm);
      const worker = store.addMember({
        swarmId: "unbound", logicalName: "editor", parentInstanceId: "coordinator#1",
        model: "gpt-5", sandboxMode: "workspace-write", workspaceMode: "inherit",
        workspacePath: cwd, ownedPaths: ["owned.ts"]
      });
      await ops.auditTurn(worker);
      expect(alerts).toEqual([]);
      fs.writeFileSync(path.join(cwd, "new.txt"), "new");
      await ops.auditTurn(worker);
      expect(alerts).toEqual([expect.stringContaining("new.txt")]);
    } finally {
      store.close();
    }
  });

  it("detects Git repo root, enforces inherit ownedPaths leases, and audits out-of-bounds diffs", async () => {
    const { repoRoot, store, manager } = initTempGitRepo();
    try {
      const nonGitDir = makeTempDir("non-git-dir-");
      expect(await manager.detectGitRepoRoot(nonGitDir)).toBeNull();
      expect(await manager.detectGitRepoRoot(path.join(repoRoot, "src", "parser"))).toBe(
        repoRoot
      );

      store.createSwarm({
        swarmId: "sw-1",
        cwd: repoRoot,
        repoRoot,
        coordinatorModel: "gpt-5"
      });

      const wsA = await manager.prepareWorkspace({
        swarmId: "sw-1",
        baseCwd: repoRoot,
        repoRoot,
        logicalName: "lexer",
        generation: 1,
        mode: "inherit",
        ownedPaths: ["src/parser/**"]
      });
      expect(wsA).toEqual({ workspacePath: repoRoot, gitBranch: null });

      store.addMember({
        swarmId: "sw-1",
        logicalName: "lexer",
        parentInstanceId: "coordinator#1",
        model: "gpt-5",
        sandboxMode: "workspace-write",
        workspaceMode: "inherit",
        workspacePath: repoRoot,
        ownedPaths: ["src/parser/**"]
      });

      // Overlapping ownedPaths must reject with OWNED_PATHS_CONFLICT
      await expect(
        manager.prepareWorkspace({
          swarmId: "sw-1",
          baseCwd: repoRoot,
          repoRoot,
          logicalName: "ast",
          generation: 1,
          mode: "inherit",
          ownedPaths: ["src/parser/index.ts"]
        })
      ).rejects.toMatchObject({
        code: "OWNED_PATHS_CONFLICT"
      });

      // Disjoint ownedPaths succeed
      await expect(
        manager.prepareWorkspace({
          swarmId: "sw-1",
          baseCwd: repoRoot,
          repoRoot,
          logicalName: "docs",
          generation: 1,
          mode: "inherit",
          ownedPaths: ["docs/**"]
        })
      ).resolves.toEqual({ workspacePath: repoRoot, gitBranch: null });

      // Audit ownedPaths diff when an out-of-bounds file is modified/untracked
      fs.writeFileSync(
        path.join(repoRoot, "src", "parser", "index.ts"),
        "export const v = 2;\n",
        "utf8"
      );
      fs.writeFileSync(path.join(repoRoot, "README.md"), "# Modified Outside\n", "utf8");
      fs.writeFileSync(path.join(repoRoot, "untracked.txt"), "rogue\n", "utf8");

      const audit = await manager.auditOwnedPathsDiff({
        workspacePath: repoRoot,
        ownedPaths: ["src/parser/**"]
      });
      expect(audit.outOfBoundsFiles).toEqual(["README.md", "untracked.txt"]);
      const scoped = path.join(repoRoot, "src", "parser");
      expect(await manager.listDirtyFiles(scoped)).toEqual(["index.ts"]);
      expect(await manager.auditOwnedPathsDiff({ workspacePath: scoped, ownedPaths: ["index.ts"] }))
        .toEqual({ outOfBoundsFiles: [] });
    } finally {
      store.close();
    }
  });

  it("does not fall back to recursive deletion if Git refuses a locked worktree", async () => {
    const { repoRoot, store, manager } = initTempGitRepo();
    try {
      const spec = {
        swarmId: "sw-locked", baseCwd: repoRoot, repoRoot, logicalName: "pilot",
        generation: 1, mode: "share" as const, ownedPaths: []
      };
      const workspace = await manager.prepareWorkspace(spec);
      gitSync(repoRoot, ["worktree", "lock", workspace.workspacePath]);
      await expect(manager.inspectAndArchiveBeforeKill({
        ...spec, ...workspace, instanceId: "pilot#1", force: true
      })).rejects.toThrow(/锁定|locked/i);
      expect(fs.existsSync(path.join(workspace.workspacePath, ".git"))).toBe(true);
      expect(fs.existsSync(path.join(workspace.workspacePath, "README.md"))).toBe(true);
      await expect(manager.cleanupSwarmWorkspaces(spec.swarmId, repoRoot)).rejects.toThrow(/锁定|locked/i);
      expect(fs.existsSync(path.join(workspace.workspacePath, "README.md"))).toBe(true);
    } finally {
      store.close();
    }
  });

  it("manages share worktrees, archives dirty files via linked-worktree-safe temp GIT_INDEX_FILE, and guards non-force kill", async () => {
    const { repoRoot, swarmHome, store, manager } = initTempGitRepo();
    try {
      store.createSwarm({
        swarmId: "sw-share",
        cwd: repoRoot,
        repoRoot,
        coordinatorModel: "gpt-5"
      });

      const prepared = await manager.prepareWorkspace({
        swarmId: "sw-share",
        baseCwd: repoRoot,
        repoRoot,
        logicalName: "parser",
        generation: 1,
        mode: "share",
        ownedPaths: []
      });

      const expectedWtDir = canonicalizePath(
        path.join(swarmHome, "worktrees", "sw-share", "parser-1")
      );
      expect(prepared.workspacePath).toBe(expectedWtDir);
      expect(prepared.gitBranch).toBe("swarm/sw-share/parser-1");
      // Main repo stays clean
      expect(gitSync(repoRoot, ["status", "--porcelain"])).toBe("");

      // Verify .git inside linked worktree is a pointer file, and record its exact bytes
      const dotGitPointerPath = path.join(prepared.workspacePath, ".git");
      expect(fs.statSync(dotGitPointerPath).isFile()).toBe(true);
      const dotGitBefore = fs.readFileSync(dotGitPointerPath, "utf8");

      // Create uncommitted edit + untracked UTF-8 file inside worktree
      fs.writeFileSync(
        path.join(prepared.workspacePath, "src", "parser", "index.ts"),
        "export const v = 99;\n",
        "utf8"
      );
      fs.mkdirSync(path.join(prepared.workspacePath, "src", "newmod"), { recursive: true });
      fs.writeFileSync(
        path.join(prepared.workspacePath, "src", "newmod", "中文模块.ts"),
        "export const label = '未提交快照';\n",
        "utf8"
      );

      // Non-force kill must archive to refs/swarm-archive/sw-share/parser-1 and throw DIRTY_WORKTREE_GUARD
      let caught: SwarmError | null = null;
      try {
        await manager.inspectAndArchiveBeforeKill({
          swarmId: "sw-share",
          repoRoot,
          instanceId: "parser#1",
          logicalName: "parser",
          generation: 1,
          mode: "share",
          workspacePath: prepared.workspacePath,
          gitBranch: prepared.gitBranch,
          force: false
        });
      } catch (err) {
        caught = err as SwarmError;
      }

      expect(caught).toBeInstanceOf(SwarmError);
      expect(caught?.code).toBe("DIRTY_WORKTREE_GUARD");
      expect(caught?.details.archiveRef).toBe("refs/swarm-archive/sw-share/parser-1");
      // Worktree and .git pointer file remain untouched when force: false
      expect(fs.existsSync(prepared.workspacePath)).toBe(true);
      expect(fs.readFileSync(dotGitPointerPath, "utf8")).toBe(dotGitBefore);

      // Force kill archives, removes the worktree directory and branch, and preserves archive ref
      const forced = await manager.inspectAndArchiveBeforeKill({
        swarmId: "sw-share",
        repoRoot,
        instanceId: "parser#1",
        logicalName: "parser",
        generation: 1,
        mode: "share",
        workspacePath: prepared.workspacePath,
        gitBranch: prepared.gitBranch,
        force: true
      });

      expect(forced.workspaceRemoved).toBe(true);
      expect(forced.archiveRef).toBe("refs/swarm-archive/sw-share/parser-1");
      expect(fs.existsSync(prepared.workspacePath)).toBe(false);

      // Recover exact uncommitted and untracked file contents from refs/swarm-archive/...
      const recoveredModified = gitSync(repoRoot, [
        "show",
        "refs/swarm-archive/sw-share/parser-1:src/parser/index.ts"
      ]);
      expect(recoveredModified).toBe("export const v = 99;");

      const recoveredUntracked = gitSync(repoRoot, [
        "show",
        "refs/swarm-archive/sw-share/parser-1:src/newmod/中文模块.ts"
      ]);
      expect(recoveredUntracked).toBe("export const label = '未提交快照';");
    } finally {
      store.close();
    }
  });

  it("supports branch clone mode, fetches archive ref on force kill, and merges with acceptanceCmd & conflict recovery", async () => {
    const { repoRoot, store, manager } = initTempGitRepo();
    try {
      store.createSwarm({
        swarmId: "sw-merge",
        cwd: repoRoot,
        repoRoot,
        coordinatorModel: "gpt-5"
      });

      // 1. Author in share mode makes a clean commit
      const authorWs = await manager.prepareWorkspace({
        swarmId: "sw-merge",
        baseCwd: repoRoot,
        repoRoot,
        logicalName: "author",
        generation: 1,
        mode: "share",
        ownedPaths: []
      });

      fs.writeFileSync(
        path.join(authorWs.workspacePath, "src", "parser", "feature.ts"),
        "export const featureReady = true;\n",
        "utf8"
      );
      gitSync(authorWs.workspacePath, ["add", "-A"]);
      gitSync(authorWs.workspacePath, ["commit", "-m", "feat: add parser feature"]);

      // Failing acceptanceCmd must block merge with ACCEPTANCE_CMD_FAILED
      await expect(
        manager.mergeWorkspace({
          swarmId: "sw-merge",
          repoRoot,
          targetCwd: repoRoot,
          sourceWorkspacePath: authorWs.workspacePath,
          sourceBranch: authorWs.gitBranch!,
          instanceId: "author#1",
          logicalName: "author",
          strategy: "merge-no-ff",
          acceptanceCmd:
            process.platform === "win32"
              ? "Write-Error 'unit test failed'; exit 2"
              : "echo 'unit test failed' >&2; exit 2"
        })
      ).rejects.toMatchObject({
        code: "ACCEPTANCE_CMD_FAILED"
      });
      expect(fs.existsSync(path.join(repoRoot, "src", "parser", "feature.ts"))).toBe(false);

      // Passing acceptanceCmd merges cleanly into main
      const mergeRes = await manager.mergeWorkspace({
        swarmId: "sw-merge",
        repoRoot,
        targetCwd: repoRoot,
        sourceWorkspacePath: authorWs.workspacePath,
        sourceBranch: authorWs.gitBranch!,
        instanceId: "author#1",
        logicalName: "author",
        strategy: "merge-no-ff",
        acceptanceCmd:
          process.platform === "win32"
            ? "if (-not (Test-Path 'src/parser/feature.ts')) { exit 1 }; exit 0"
            : "test -f src/parser/feature.ts"
      });

      expect(mergeRes.acceptanceExitCode).toBe(0);
      expect(mergeRes.changedFiles).toEqual(["src/parser/feature.ts"]);
      expect(mergeRes.mergedCommitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(fs.existsSync(path.join(repoRoot, "src", "parser", "feature.ts"))).toBe(true);

      // 2. Conflicting branch clone aborts cleanly on MERGE_CONFLICT and leaves target clean
      const conflictWs = await manager.prepareWorkspace({
        swarmId: "sw-merge",
        baseCwd: repoRoot,
        repoRoot,
        logicalName: "conflicter",
        generation: 1,
        mode: "branch",
        ownedPaths: []
      });

      fs.writeFileSync(
        path.join(conflictWs.workspacePath, "README.md"),
        "# Clone Side Change\n",
        "utf8"
      );
      gitSync(conflictWs.workspacePath, ["add", "README.md"]);
      gitSync(conflictWs.workspacePath, ["commit", "-m", "clone edit readme"]);

      fs.writeFileSync(path.join(repoRoot, "README.md"), "# Main Side Change\n", "utf8");
      gitSync(repoRoot, ["add", "README.md"]);
      gitSync(repoRoot, ["commit", "-m", "main edit readme"]);

      await expect(
        manager.mergeWorkspace({
          swarmId: "sw-merge",
          repoRoot,
          targetCwd: repoRoot,
          sourceWorkspacePath: conflictWs.workspacePath,
          sourceBranch: conflictWs.gitBranch!,
          instanceId: "conflicter#1",
          logicalName: "conflicter",
          strategy: "squash"
        })
      ).rejects.toMatchObject({
        code: "MERGE_CONFLICT"
      });

      // Target main working tree must be completely clean after conflict abort!
      expect(gitSync(repoRoot, ["status", "--porcelain"])).toBe("");
      expect(fs.readFileSync(path.join(repoRoot, "README.md"), "utf8")).toBe(
        "# Main Side Change\n"
      );

      // Force-killing the branch clone fetches its archive commit into repoRoot
      const archivedClone = await manager.inspectAndArchiveBeforeKill({
        swarmId: "sw-merge",
        repoRoot,
        instanceId: "conflicter#1",
        logicalName: "conflicter",
        generation: 1,
        mode: "branch",
        workspacePath: conflictWs.workspacePath,
        gitBranch: conflictWs.gitBranch,
        force: true
      });
      expect(archivedClone.archiveRef).toBe("refs/swarm-archive/sw-merge/conflicter-1");
      expect(
        gitSync(repoRoot, ["show", "refs/swarm-archive/sw-merge/conflicter-1:README.md"])
      ).toBe("# Clone Side Change");

      // Cleanup removes remaining worktrees and swarm/* branches while keeping archive refs
      await manager.cleanupSwarmWorkspaces("sw-merge", repoRoot);
      expect(fs.existsSync(authorWs.workspacePath)).toBe(false);
      expect(
        gitSync(repoRoot, ["show", "refs/swarm-archive/sw-merge/conflicter-1:README.md"])
      ).toBe("# Clone Side Change");

      // 3. Verify fast-forward and cherry-pick strategies
      const ffWs = await manager.prepareWorkspace({
        swarmId: "sw-merge",
        baseCwd: repoRoot,
        repoRoot,
        logicalName: "ffworker",
        generation: 1,
        mode: "share",
        ownedPaths: []
      });
      fs.writeFileSync(path.join(ffWs.workspacePath, "ff.txt"), "fast-forward\n", "utf8");
      gitSync(ffWs.workspacePath, ["add", "ff.txt"]);
      gitSync(ffWs.workspacePath, ["commit", "-m", "feat: ff"]);

      const ffRes = await manager.mergeWorkspace({
        swarmId: "sw-merge",
        repoRoot,
        targetCwd: repoRoot,
        sourceWorkspacePath: ffWs.workspacePath,
        sourceBranch: ffWs.gitBranch!,
        instanceId: "ffworker#1",
        logicalName: "ffworker",
        strategy: "fast-forward"
      });
      expect(ffRes.changedFiles).toEqual(["ff.txt"]);

      const cpWs = await manager.prepareWorkspace({
        swarmId: "sw-merge",
        baseCwd: repoRoot,
        repoRoot,
        logicalName: "cpworker",
        generation: 1,
        mode: "share",
        ownedPaths: []
      });
      fs.writeFileSync(path.join(cpWs.workspacePath, "cp.txt"), "cherry-pick\n", "utf8");
      gitSync(cpWs.workspacePath, ["add", "cp.txt"]);
      gitSync(cpWs.workspacePath, ["commit", "-m", "feat: cp"]);

      const cpRes = await manager.mergeWorkspace({
        swarmId: "sw-merge",
        repoRoot,
        targetCwd: repoRoot,
        sourceWorkspacePath: cpWs.workspacePath,
        sourceBranch: cpWs.gitBranch!,
        instanceId: "cpworker#1",
        logicalName: "cpworker",
        strategy: "cherry-pick"
      });
      expect(cpRes.changedFiles).toEqual(["cp.txt"]);
      await manager.cleanupSwarmWorkspaces("sw-merge", repoRoot);
    } finally {
      store.close();
    }
  });

  it("auto-creates Git-ignored dependency junctions in share worktrees, excludes them from archives, restores on DIRTY_WORKTREE_GUARD, and preserves originals on kill/cleanup", async () => {
    const { repoRoot, store, manager } = initTempGitRepo();
    try {
      fs.writeFileSync(path.join(repoRoot, ".gitignore"), "node_modules/\n.venv\n", "utf8");
      gitSync(repoRoot, ["add", ".gitignore"]);
      gitSync(repoRoot, ["commit", "-m", "chore: ignore node_modules and .venv"]);

      // Create gitignored node_modules & .venv, plus non-ignored venv
      fs.mkdirSync(path.join(repoRoot, "node_modules", "demo-pkg"), { recursive: true });
      fs.writeFileSync(
        path.join(repoRoot, "node_modules", "demo-pkg", "index.js"),
        "export const pkgOk = true;\n",
        "utf8"
      );
      fs.mkdirSync(path.join(repoRoot, ".venv"), { recursive: true });
      fs.writeFileSync(path.join(repoRoot, ".venv", "pyvenv.cfg"), "home = /py\n", "utf8");
      fs.mkdirSync(path.join(repoRoot, "venv"), { recursive: true });
      fs.writeFileSync(path.join(repoRoot, "venv", "keep.txt"), "not ignored\n", "utf8");

      store.createSwarm({
        swarmId: "sw-junc",
        cwd: repoRoot,
        repoRoot,
        coordinatorModel: "gpt-6.2-sol"
      });

      const wt = await manager.prepareWorkspace({
        swarmId: "sw-junc",
        baseCwd: repoRoot,
        repoRoot,
        logicalName: "frontend",
        generation: 1,
        mode: "share",
        ownedPaths: []
      });

      const wtNodeModules = path.join(wt.workspacePath, "node_modules");
      const wtDotVenv = path.join(wt.workspacePath, ".venv");
      const wtVenv = path.join(wt.workspacePath, "venv");

      expect(fs.lstatSync(wtNodeModules).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(wtDotVenv).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(wtVenv)).toBe(false);
      expect(
        fs.readFileSync(path.join(wtNodeModules, "demo-pkg", "index.js"), "utf8")
      ).toBe("export const pkgOk = true;\n");

      // Worktree git status must stay clean and metadata must live inside git admin dir (outside worktree)
      expect(gitSync(wt.workspacePath, ["status", "--porcelain", "-uall"])).toBe("");
      const wtGitDir = gitSync(wt.workspacePath, ["rev-parse", "--git-dir"]);
      const resolvedGitDir = path.isAbsolute(wtGitDir)
        ? wtGitDir
        : path.resolve(wt.workspacePath, wtGitDir);
      expect(fs.existsSync(path.join(resolvedGitDir, "codex-swarm-junctions.json"))).toBe(
        true
      );
      expect(fs.existsSync(path.join(wt.workspacePath, "codex-swarm-junctions.json"))).toBe(
        false
      );

      // Dirty worktree + non-force kill -> DIRTY_WORKTREE_GUARD, archive excludes junctions, junctions restored!
      fs.writeFileSync(
        path.join(wt.workspacePath, "src", "parser", "wip.ts"),
        "export const wip = 1;\n",
        "utf8"
      );

      let guardErr: SwarmError | null = null;
      try {
        await manager.inspectAndArchiveBeforeKill({
          swarmId: "sw-junc",
          repoRoot,
          instanceId: "frontend#1",
          logicalName: "frontend",
          generation: 1,
          mode: "share",
          workspacePath: wt.workspacePath,
          gitBranch: wt.gitBranch,
          force: false
        });
      } catch (err) {
        guardErr = err as SwarmError;
      }
      expect(guardErr?.code).toBe("DIRTY_WORKTREE_GUARD");

      const archivedTree = gitSync(repoRoot, [
        "ls-tree",
        "-r",
        "--name-only",
        "refs/swarm-archive/sw-junc/frontend-1"
      ]);
      expect(archivedTree).toContain("src/parser/wip.ts");
      expect(archivedTree).not.toContain("node_modules");
      expect(archivedTree).not.toContain(".venv");

      // Junctions were restored because worktree was kept alive
      expect(fs.lstatSync(wtNodeModules).isSymbolicLink()).toBe(true);
      expect(fs.lstatSync(wtDotVenv).isSymbolicLink()).toBe(true);

      // Force kill removes worktree while keeping repoRoot/node_modules & .venv intact
      const killRes = await manager.inspectAndArchiveBeforeKill({
        swarmId: "sw-junc",
        repoRoot,
        instanceId: "frontend#1",
        logicalName: "frontend",
        generation: 1,
        mode: "share",
        workspacePath: wt.workspacePath,
        gitBranch: wt.gitBranch,
        force: true
      });
      expect(killRes.workspaceRemoved).toBe(true);
      expect(fs.existsSync(wt.workspacePath)).toBe(false);
      expect(
        fs.readFileSync(
          path.join(repoRoot, "node_modules", "demo-pkg", "index.js"),
          "utf8"
        )
      ).toBe("export const pkgOk = true;\n");
      expect(fs.readFileSync(path.join(repoRoot, ".venv", "pyvenv.cfg"), "utf8")).toBe(
        "home = /py\n"
      );

      // cleanupSwarmWorkspaces also unlinks junctions safely before deletion
      const wt2 = await manager.prepareWorkspace({
        swarmId: "sw-junc",
        baseCwd: repoRoot,
        repoRoot,
        logicalName: "frontend",
        generation: 2,
        mode: "share",
        ownedPaths: []
      });
      expect(fs.lstatSync(path.join(wt2.workspacePath, "node_modules")).isSymbolicLink()).toBe(
        true
      );
      await manager.cleanupSwarmWorkspaces("sw-junc", repoRoot);
      expect(fs.existsSync(wt2.workspacePath)).toBe(false);
      expect(
        fs.readFileSync(
          path.join(repoRoot, "node_modules", "demo-pkg", "index.js"),
          "utf8"
        )
      ).toBe("export const pkgOk = true;\n");
    } finally {
      store.close();
    }
  });

  it("executes batch mergeWorkspacesBatch with single post-merge acceptanceCmd and atomic rollback on conflict or gate failure", async () => {
    const { repoRoot, store, manager } = initTempGitRepo();
    try {
      store.createSwarm({
        swarmId: "sw-batch-merge",
        cwd: repoRoot,
        repoRoot,
        coordinatorModel: "gpt-6.2-sol"
      });

      const boardWs = await manager.prepareWorkspace({
        swarmId: "sw-batch-merge",
        baseCwd: repoRoot,
        repoRoot,
        logicalName: "board",
        generation: 1,
        mode: "share",
        ownedPaths: []
      });
      const timerWs = await manager.prepareWorkspace({
        swarmId: "sw-batch-merge",
        baseCwd: repoRoot,
        repoRoot,
        logicalName: "timer",
        generation: 1,
        mode: "share",
        ownedPaths: []
      });

      fs.writeFileSync(
        path.join(boardWs.workspacePath, "src", "board.ts"),
        "export const boardReady = true;\n",
        "utf8"
      );
      gitSync(boardWs.workspacePath, ["add", "src/board.ts"]);
      gitSync(boardWs.workspacePath, ["commit", "-m", "feat: board"]);

      fs.writeFileSync(
        path.join(timerWs.workspacePath, "src", "timer.ts"),
        "export const timerReady = true;\n",
        "utf8"
      );
      gitSync(timerWs.workspacePath, ["add", "src/timer.ts"]);
      gitSync(timerWs.workspacePath, ["commit", "-m", "feat: timer"]);

      const preHead = gitSync(repoRoot, ["rev-parse", "HEAD"]);

      // 1. Failing acceptance_cmd rolls back ALL merged branches atomically
      await expect(
        manager.mergeWorkspacesBatch({
          swarmId: "sw-batch-merge",
          repoRoot,
          targetCwd: repoRoot,
          targets: [
            {
              sourceWorkspacePath: boardWs.workspacePath,
              sourceBranch: boardWs.gitBranch!,
              instanceId: "board#1",
              logicalName: "board"
            },
            {
              sourceWorkspacePath: timerWs.workspacePath,
              sourceBranch: timerWs.gitBranch!,
              instanceId: "timer#1",
              logicalName: "timer"
            }
          ],
          strategy: "merge-no-ff",
          acceptanceCmd: "exit 3"
        })
      ).rejects.toMatchObject({ code: "ACCEPTANCE_CMD_FAILED" });

      expect(gitSync(repoRoot, ["rev-parse", "HEAD"])).toBe(preHead);
      expect(gitSync(repoRoot, ["status", "--porcelain"])).toBe("");
      expect(fs.existsSync(path.join(repoRoot, "src", "board.ts"))).toBe(false);
      expect(fs.existsSync(path.join(repoRoot, "src", "timer.ts"))).toBe(false);

      // 2. Passing acceptance_cmd verifies integrated main ONCE and commits both branches
      const okBatch = await manager.mergeWorkspacesBatch({
        swarmId: "sw-batch-merge",
        repoRoot,
        targetCwd: repoRoot,
        targets: [
          {
            sourceWorkspacePath: boardWs.workspacePath,
            sourceBranch: boardWs.gitBranch!,
            instanceId: "board#1",
            logicalName: "board"
          },
          {
            sourceWorkspacePath: timerWs.workspacePath,
            sourceBranch: timerWs.gitBranch!,
            instanceId: "timer#1",
            logicalName: "timer"
          }
        ],
        strategy: "merge-no-ff",
        acceptanceCmd:
          process.platform === "win32"
            ? "if (-not (Test-Path 'src/board.ts') -or -not (Test-Path 'src/timer.ts')) { exit 1 }; exit 0"
            : "test -f src/board.ts && test -f src/timer.ts"
      });
      expect(okBatch.acceptanceExitCode).toBe(0);
      expect(okBatch.merged).toHaveLength(2);
      expect(okBatch.changedFiles.sort()).toEqual(["src/board.ts", "src/timer.ts"]);
      expect(fs.existsSync(path.join(repoRoot, "src", "board.ts"))).toBe(true);
      expect(fs.existsSync(path.join(repoRoot, "src", "timer.ts"))).toBe(true);

      // 3. Conflict on second branch rolls back the first branch too!
      const okSecondWs = await manager.prepareWorkspace({
        swarmId: "sw-batch-merge",
        baseCwd: repoRoot,
        repoRoot,
        logicalName: "clean-extra",
        generation: 1,
        mode: "share",
        ownedPaths: []
      });
      const conflictWs = await manager.prepareWorkspace({
        swarmId: "sw-batch-merge",
        baseCwd: repoRoot,
        repoRoot,
        logicalName: "conflict-extra",
        generation: 1,
        mode: "share",
        ownedPaths: []
      });

      fs.writeFileSync(path.join(okSecondWs.workspacePath, "src", "extra.ts"), "export const x = 1;\n", "utf8");
      gitSync(okSecondWs.workspacePath, ["add", "src/extra.ts"]);
      gitSync(okSecondWs.workspacePath, ["commit", "-m", "feat: extra"]);

      fs.writeFileSync(path.join(conflictWs.workspacePath, "README.md"), "# Conflict Side\n", "utf8");
      gitSync(conflictWs.workspacePath, ["add", "README.md"]);
      gitSync(conflictWs.workspacePath, ["commit", "-m", "feat: conflict readme"]);

      fs.writeFileSync(path.join(repoRoot, "README.md"), "# Main Updated\n", "utf8");
      gitSync(repoRoot, ["add", "README.md"]);
      gitSync(repoRoot, ["commit", "-m", "chore: main readme"]);

      const headBeforeConflictBatch = gitSync(repoRoot, ["rev-parse", "HEAD"]);

      await expect(
        manager.mergeWorkspacesBatch({
          swarmId: "sw-batch-merge",
          repoRoot,
          targetCwd: repoRoot,
          targets: [
            {
              sourceWorkspacePath: okSecondWs.workspacePath,
              sourceBranch: okSecondWs.gitBranch!,
              instanceId: "clean-extra#1",
              logicalName: "clean-extra"
            },
            {
              sourceWorkspacePath: conflictWs.workspacePath,
              sourceBranch: conflictWs.gitBranch!,
              instanceId: "conflict-extra#1",
              logicalName: "conflict-extra"
            }
          ],
          strategy: "merge-no-ff"
        })
      ).rejects.toMatchObject({ code: "MERGE_CONFLICT" });

      expect(gitSync(repoRoot, ["rev-parse", "HEAD"])).toBe(headBeforeConflictBatch);
      expect(gitSync(repoRoot, ["status", "--porcelain"])).toBe("");
      expect(fs.existsSync(path.join(repoRoot, "src", "extra.ts"))).toBe(false);
    } finally {
      store.close();
    }
  });
});
