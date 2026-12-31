import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as permissions from "../../src/engine/windows-directory-access.js";
import { workerSandbox } from "../../src/engine/windows-sandbox.js";
import { AuthTokenService } from "../../src/engine/auth-tokens.js";
import { LifecycleManager } from "../../src/engine/lifecycle-manager.js";
import { MentionRouter } from "../../src/engine/mention-router.js";
import {
  buildWorkerAssignmentHeader,
  WorkerTransport,
  buildWorkerDeveloperInstructions
} from "../../src/engine/worker-transport.js";
import { WorkspaceManager } from "../../src/engine/workspace-manager.js";
import { WorkspaceOps } from "../../src/engine/workspace-ops.js";
import { AppServerClient } from "../../src/protocol/app-server-client.js";
import type { TransportAdapter } from "../../src/protocol/transport.js";
import type {
  CallerContext,
  IAppServerClient,
  IWorkspaceManager,
  SwarmSseEvent
} from "../../src/shared/contracts.js";
import { SwarmError } from "../../src/shared/errors.js";
import { canonicalizePath, deriveOwnedWritableRoots, hasPathTraversal } from "../../src/shared/paths.js";
import { SwarmStore } from "../../src/store/swarm-store.js";

class MockAppServer implements IAppServerClient {
  public sandboxBackend = "mxc";
  public reportedRoots?: string[] | null;
  public shellPolicy?: { set?: Record<string, string> };
  public readonly calls: Array<{ method: string; params: unknown }> = [];
  public readonly threads: Array<{ id: string; cwd: string; source: string; turns?: unknown[] }> = [];
  public failForkNoRolloutForThread = new Set<string>();
  public failDeleteOnceForThread = new Set<string>();
  public delayRpcMethod = new Map<string, () => Promise<void>>();
  private templateSeq = 0;
  private threadSeq = 0;
  private turnSeq = 0;
  private notifListeners = new Set<(n: any) => void>();

  public async start(): Promise<void> {}
  public async close(): Promise<void> {}
  public isConnected(): boolean {
    return true;
  }

  public emit(n: any): void {
    for (const l of this.notifListeners) l(n);
  }

  public async request<TResponse = unknown>(method: string, params?: unknown): Promise<TResponse> {
    this.calls.push({ method, params });
    const delay = this.delayRpcMethod.get(method);
    if (delay) await delay();
    const p = (params ?? {}) as Record<string, unknown>;

    if (method === "config/read") {
      return { config: { windows: { sandbox: this.sandboxBackend }, mcp_servers: { swarm: {} }, plugins: {}, shell_environment_policy: this.shellPolicy } } as TResponse;
    }
    if (method === "model/list") {
      return { data: [{ id: "gpt-5.4", isDefault: true }] } as TResponse;
    }
    if (method === "thread/list") {
      return { data: this.threads } as TResponse;
    }
    if (method === "thread/read") {
      const tid = String(p.threadId ?? "");
      const found = this.threads.find((t) => t.id === tid);
      return { thread: found ?? { id: tid, turns: [] } } as TResponse;
    }
    if (method === "thread/turns/list") {
      const tid = String(p.threadId ?? "");
      const found = this.threads.find((t) => t.id === tid);
      return { data: [...(found?.turns ?? [])].reverse() } as TResponse;
    }
    if (method === "thread/start") {
      this.templateSeq += 1;
      return { thread: { id: `worker-template-${this.templateSeq}` } } as TResponse;
    }
    if (method === "thread/fork") {
      const src = String(p.threadId ?? "");
      if (this.failForkNoRolloutForThread.has(src)) {
        this.failForkNoRolloutForThread.delete(src);
        throw new SwarmError(
          "APP_SERVER_RPC_ERROR",
          `codex app-server RPC "thread/fork" failed (-32600): no rollout found for thread id ${src}`,
          { method: "thread/fork", rpcCode: -32600, rpcMessage: `no rollout found for thread id ${src}` }
        );
      }
      this.threadSeq += 1;
      return {
        runtimeWorkspaceRoots: this.reportedRoots === undefined ? p.runtimeWorkspaceRoots : this.reportedRoots,
        thread: { id: `worker-thread-${this.threadSeq}`, attachedToThreadId: src }
      } as TResponse;
    }
    if (method === "thread/resume") {
      return { runtimeWorkspaceRoots: this.reportedRoots === undefined ? p.runtimeWorkspaceRoots : this.reportedRoots } as TResponse;
    }
    if (method === "turn/start") {
      this.turnSeq += 1;
      return { turn: { id: `turn-${this.turnSeq}` } } as TResponse;
    }
    if (method === "turn/interrupt") {
      const tid = String(p.threadId ?? "");
      const turnId = String(p.turnId ?? "");
      if (tid && turnId) {
        queueMicrotask(() => {
          this.emit({
            method: "turn/completed",
            params: { threadId: tid, turn: { id: turnId, status: "interrupted", error: null } }
          });
        });
      }
      return {} as TResponse;
    }
    if (method === "thread/delete") {
      const tid = String(p.threadId ?? "");
      if (this.failDeleteOnceForThread.has(tid)) {
        this.failDeleteOnceForThread.delete(tid);
        throw new SwarmError("APP_SERVER_RPC_ERROR", `transient delete error for ${tid}`);
      }
      return {} as TResponse;
    }
    return {} as TResponse;
  }

  public onNotification(h: (n: any) => void): () => void {
    this.notifListeners.add(h);
    return () => this.notifListeners.delete(h);
  }
  public onUnexpectedExit(): () => void {
    return () => undefined;
  }
  public onBlockedInteractiveRequest(): () => void {
    return () => undefined;
  }
}

class StubWorkspaceManager implements IWorkspaceManager {
  public dirtyFiles: string[] = [];
  public auditOutOfBounds: string[] = [];
  public async detectGitRepoRoot(cwd: string): Promise<string | null> {
    return cwd;
  }
  public async listDirtyFiles(): Promise<string[]> {
    return [...this.dirtyFiles];
  }
  public async prepareWorkspace(params: { baseCwd: string }): Promise<{ workspacePath: string; gitBranch: string | null }> {
    return { workspacePath: params.baseCwd, gitBranch: null };
  }
  public async inspectAndArchiveBeforeKill(_params: { instanceId: string }) {
    return { dirtyFiles: [], unmergedCount: 0, archiveRef: null, workspaceRemoved: false };
  }
  public async mergeWorkspace(): Promise<never> {
    throw new Error("unused");
  }
  public async mergeWorkspacesBatch(): Promise<never> {
    throw new Error("unused");
  }
  public async auditOwnedPathsDiff() {
    return { outOfBoundsFiles: [...this.auditOutOfBounds] };
  }
  public async cleanupSwarmWorkspaces(): Promise<void> {}
}

describe("v0.5.2 transport, sandbox, roster, workspace-ops & protocol fixes", () => {
  let tmpDir: string;
  let repoDir: string;
  let store: SwarmStore;
  let appServer: MockAppServer;
  let workspaces: StubWorkspaceManager;
  let manager: LifecycleManager;
  let coordCaller: Extract<CallerContext, { role: "coordinator" }>;

  beforeEach(() => {
    tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-v052-tw-")));
    repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(path.join(repoDir, "src", "sub"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# demo\n", "utf8");
    store = new SwarmStore(path.join(tmpDir, "state-v3.sqlite"));
    appServer = new MockAppServer();
    workspaces = new StubWorkspaceManager();
    manager = new LifecycleManager({
      store,
      appServer,
      auth: new AuthTokenService(),
      router: new MentionRouter(store),
      workspaces,
      getDaemonBaseUrl: () => "http://127.0.0.1:0",
      swarmHome: tmpDir,
      batchTurnStaggerMs: 0
    });
    coordCaller = {
      role: "coordinator",
      bridgeSessionId: "bridge-1",
      codexThreadId: "coord-A",
      cwd: repoDir
    };
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await manager.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe.runIf(process.platform === "win32")("Windows sandbox selection", () => {
    it("probes only the local default and rejects unknown overrides", () => {
      expect(workerSandbox({}, repoDir, false)).toMatchObject({mode:"mxc", probe:expect.any(Function)});
      expect(workerSandbox({CODEX_SWARM_WINDOWS_SANDBOX:"host"}, repoDir, false)).toEqual({mode:"host"});
      expect(workerSandbox({}, repoDir, true)).toEqual({mode:"host"});
      expect(() => workerSandbox({CODEX_SWARM_WINDOWS_SANDBOX:"bad"}, repoDir, false))
        .toThrow(/CODEX_SWARM_WINDOWS_SANDBOX/);
    });

    async function setup(mode: "mxc" | "host", probe: () => Promise<void>) {
      await manager.shutdown();
      manager = new LifecycleManager({
        store, appServer, workspaces, auth: new AuthTokenService(), router: new MentionRouter(store),
        swarmHome: tmpDir, batchTurnStaggerMs: 0, getDaemonBaseUrl: () => "",
        windowsSandbox: mode === "mxc" ? { mode, probe } : { mode },
        transientRetryDelayMs: 5, wakeupDebounceMs: 5
      });
    }

    it("blocks dispatch if the app-server still selects a legacy backend even when the CLI supports MXC", async () => {
      const probe = vi.fn(async () => {});
      await setup("mxc", probe);
      appServer.sandboxBackend = "elevated";
      const prepare = vi.spyOn(workspaces, "prepareWorkspace");
      await expect(manager.handleSwarmTool(coordCaller, {action:"add", workspace:"share", name:"dev", brief:"Build"}))
        .rejects.toMatchObject({code:"PERMISSION_DENIED", details:{stage:"windows_sandbox_preflight", observed:"elevated"}});
      expect(prepare).not.toHaveBeenCalled();
      expect(appServer.calls.some(c => c.method === "thread/fork" || c.method === "turn/start")).toBe(false);
    });

    it("stops before workspace creation on MXC failure, then retries and shares the successful probe", async () => {
      const probe = vi.fn(async () => {}).mockRejectedValueOnce(new Error("unsupported"));
      const prepare = vi.spyOn(workspaces, "prepareWorkspace");
      await setup("mxc", probe);
      const add = (name: string) => manager.handleSwarmTool(coordCaller, {
        action: "add", name, n: 2, workspace: "share", brief: "Build"
      });
      await expect(add("builder")).rejects.toMatchObject({
        code: "PERMISSION_DENIED", details: { stage: "windows_sandbox_preflight" }
      });
      expect(prepare).not.toHaveBeenCalled();
      expect(appServer.calls.some(c => ["thread/start", "thread/fork", "turn/start"].includes(c.method))).toBe(false);
      const team = await add("builder");
      if (!("added" in team)) throw Error("expected workers");
      expect(team.added.map(m => m.windows_sandbox_request)).toEqual(["mxc", "mxc"]);
      const turn = appServer.calls.find(c => c.method === "turn/start")!.params;
      expect(JSON.stringify(turn)).toMatch(/MXC.*foreground/);
      await add("more");
      expect(probe).toHaveBeenCalledTimes(2);
    });

    it("keeps explicit host policy on fork and resume and never forces unelevated", async () => {
      const probe = vi.fn(async () => {});
      await setup("host", probe);
      const team = await manager.handleSwarmTool(coordCaller, { action: "add", name: "dev", brief: "Build" });
      if (!("added" in team)) throw Error("expected worker");
      expect(team.added[0]).toMatchObject({sandbox: "workspace-write", windows_sandbox_request: "host"});
      expect(JSON.stringify(appServer.calls.find(c => c.method === "turn/start")!.params)).not.toMatch(/MXC/);
      store.updateMemberRuntime(team.swarm_id, "dev#1", { runState: "stopped", activeTurnId: null });
      await manager.handleSwarmTool(coordCaller, {action:"model", name:"dev", model:"gpt-5.4-mini"});
      expect(probe).not.toHaveBeenCalled();
      const starts = appServer.calls.filter(c => ["thread/start","thread/fork","thread/resume"].includes(c.method));
      expect(starts.map(c => c.method)).toContain("thread/resume");
      for (const { params } of starts) {
        expect((params as {config: Record<string,unknown>}).config["windows.sandbox"]).toBeUndefined();
      }
    });

    it("does not apply MXC to an explicit full access worker", async () => {
      const probe = vi.fn(async () => {});
      await setup("mxc", probe);
      await manager.handleSwarmTool(coordCaller, {action:"add", name:"dev", brief:"Build", sandbox:"danger-full-access"});
      expect(probe).not.toHaveBeenCalled();
      const fork = appServer.calls.find(c => c.method === "thread/fork")!.params as {config: Record<string,unknown>};
      expect(fork.config["windows.sandbox"]).toBeUndefined();
    });

    it("stops a transient retry after a lease mismatch and revalidates on the next wake", async () => {
      await setup("mxc", async () => {});
      vi.spyOn(permissions, "probeDirectoryAccess").mockResolvedValue([]);
      const team = await manager.handleSwarmTool(coordCaller, {
        action:"add", name:"dev", brief:"Build", owned_paths:["src/sub/**"]
      });
      if (!("added" in team)) throw Error("expected worker");
      const member = () => store.getActiveMemberByName(team.swarm_id, "dev")!;
      const id = member().threadId;
      appServer.delayRpcMethod.set("turn/start", async () => {
        appServer.delayRpcMethod.delete("turn/start");
        throw Error("thread not found");
      });
      appServer.reportedRoots = [repoDir];
      appServer.emit({method:"turn/completed", params:{threadId:id, turn:{
        id:member().activeTurnId, status:"failed", error:{
          message:"exceeded retry limit, last status: 429 Too Many Requests",
          codexErrorInfo:{response_too_many_failed_attempts:{http_status_code:429}}
        }
      }}});
      await vi.waitFor(() => expect(member().runState).toBe("stopped"));
      expect(appServer.calls.some(c => c.method === "thread/unsubscribe" &&
        (c.params as {threadId: string}).threadId === id)).toBe(true);
      appServer.reportedRoots = undefined;
      await manager.handlePostMessage(coordCaller, {kind:"question",text:"@dev Retry"});
      await vi.waitFor(() => expect(member().activeTurnId).not.toBeNull());
      expect(appServer.calls.filter(c => c.method === "thread/resume")).toHaveLength(2);
      expect(member().threadId).toBe(id);
    });

    it("rejects an expanded or missing runtime root before a leased worker can start or resume", async () => {
      vi.spyOn(permissions, "probeDirectoryAccess").mockResolvedValue([]);
      const request = { action: "add", name: "dev", brief: "Scoped", owned_paths: ["src/sub/**"] } as const;
      const add = () => manager.handleSwarmTool(coordCaller, {...request, owned_paths: [...request.owned_paths]});
      appServer.reportedRoots = [repoDir];
      await expect(add()).rejects.toMatchObject({ code: "PERMISSION_DENIED", details: { stage: "owned_paths_preflight" } });
      expect(appServer.calls.some(c => c.method === "turn/start")).toBe(false);
      appServer.reportedRoots = undefined;
      const team = await add();
      if (!("added" in team)) throw Error("expected worker");
      const worker = store.getActiveMemberByName(team.swarm_id, "dev")!;
      store.updateMemberRuntime(team.swarm_id, worker.instanceId, {
        runState: "stopped", activeTurnId: null, lastErrorCode: "usageLimitExceeded"
      });
      appServer.reportedRoots = null;
      await expect(manager.handleSwarmTool(coordCaller, {action:"model", name:"dev", model:"gpt-5.4-mini"}))
        .rejects.toMatchObject({ code: "PERMISSION_DENIED", details: { stage: "owned_paths_preflight" } });
      expect(appServer.calls.filter(c => c.method === "turn/start")).toHaveLength(1);
    });
  });

  describe("Windows JVM performance directory prevention", () => {
    const key = "shell_environment_policy.set.JAVA_TOOL_OPTIONS";
    const commands = (method: string) => appServer.calls.filter(c => c.method === method)
      .map(c => (c.params as { config: Record<string, unknown> }).config);
    beforeEach(() => {
      for (const name of ["JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS"]) vi.stubEnv(name, undefined);
    });

    it.each(["share", "branch", "inherit"] as const)("scopes %s settings to fork and resume", async workspace => {
      const result = await manager.handleSwarmTool(coordCaller, {
        action: "add", name: "builder", workspace, brief: "Run the build"
      });
      if (!("added" in result)) throw Error("expected worker");
      const team = store.getSwarm(result.swarm_id)!;
      const member = store.getActiveMemberByName(team.swarmId, "builder")!;
      await new WorkerTransport(appServer, store, async () => "coord-A").resume(team, member);
      expect(commands("thread/start")[0]?.[key]).toBeUndefined();
      const expected = process.platform === "win32" && workspace !== "inherit"
        ? "-XX:+PerfDisableSharedMem" : undefined;
      for (const method of ["thread/fork", "thread/resume"]) {
        const [config] = commands(method);
        expect(config![key]).toBe(expected);
        expect(config!["shell_environment_policy.set.TEMP"]).toBeUndefined();
        expect(config!["shell_environment_policy.set.TMP"]).toBeUndefined();
      }
      expect(process.env.JAVA_TOOL_OPTIONS).toBeUndefined();
    });

    it.each(["host", "policy", "explicit-perf", "config-error"])("respects %s JVM settings", async source => {
      if (source === "host") vi.stubEnv("JAVA_TOOL_OPTIONS", "-Dtest.keep=1");
      if (source === "policy") appServer.shellPolicy = { set: { Java_Tool_Options: "-Dtest.keep=1" } };
      if (source === "explicit-perf") appServer.shellPolicy = { set: { _JAVA_OPTIONS: "-XX:-PerfDisableSharedMem" } };
      if (source === "config-error") appServer.delayRpcMethod.set("config/read", async () => { throw Error("offline"); });
      await manager.handleSwarmTool(coordCaller, {
        action: "add", name: "builder", workspace: "share", brief: "Build"
      });
      const [config] = commands("thread/fork");
      expect(config![key]).toBeUndefined();
      expect(JSON.stringify(config)).not.toContain("test.keep");
    });
  });

  it("reports every blocked worker and all successful siblings on a mixed kill", async () => {
    const team = await manager.handleSwarmTool(coordCaller, {
      action: "add", workspace: "branch", name: "builder", n: 3, brief: "Build"
    });
    if (!("added" in team)) throw Error("expected workers");
    vi.spyOn(workspaces, "inspectAndArchiveBeforeKill").mockImplementation(async ({ instanceId }) => {
      if (instanceId !== "builder-2#1")
        throw new SwarmError("PERMISSION_DENIED", "目录被占用", { path: instanceId, suggestion: "关闭程序" });
      return { dirtyFiles: [], unmergedCount: 0, archiveRef: null, workspaceRemoved: true };
    });
    await expect(manager.handleSwarmTool(coordCaller, { action: "kill", all_workers: true }))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED", details: {
        killed: [expect.objectContaining({ instance_id: "builder-2#1" })],
        failures: [
          expect.objectContaining({ instance_id:"builder-1#1", thread_id: team.added[0]!.thread_id }),
          expect.objectContaining({ instance_id:"builder-3#1", thread_id: team.added[2]!.thread_id })
        ]
      }});
    expect(store.getActiveMemberByName(team.swarm_id, "builder-1")?.runState).toBe("stopped");
    expect(store.getActiveMemberByName(team.swarm_id, "builder-2")).toBeNull();
  });

  it.runIf(process.platform === "win32")(
    "prepares owned directories on the host before fork and resume",
    async () => {
      const dir = path.join(repoDir, "scratch", "译制 pilot");
      const allowed = ["scratch/译制 pilot/**", "output/docs/report.txt", "src/sub/*.md"];
      let existedAtFork = false;
      appServer.delayRpcMethod.set("thread/fork", async () => {
        existedAtFork = fs.existsSync(dir);
      });
      const result = await manager.handleSwarmTool(coordCaller, {
        action: "add",
        name: "pilot",
        brief: "Verify first launch",
        owned_paths: allowed
      });
      if (!("added" in result)) throw Error("expected worker");
      expect(existedAtFork).toBe(true);
      expect(fs.readdirSync(dir)).toEqual([]);
      expect(fs.readdirSync(path.join(repoDir, "output/docs"))).toEqual([]);
      expect(appServer.calls.find((c) => c.method === "thread/settings/update")?.params).toMatchObject({
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [dir, path.join(repoDir, "output/docs"), path.join(repoDir, "src/sub")]
        }
      });
      const team = store.getSwarm(result.swarm_id)!;
      const member = store.getActiveMemberByName(team.swarmId, "pilot")!;
      const transport = new WorkerTransport(appServer, store, async () => "coord-A");
      fs.rmdirSync(dir);
      let existedAtResume = false;
      appServer.delayRpcMethod.set("thread/resume", async () => {
        existedAtResume = fs.existsSync(dir);
      });
      await transport.resume(team, member);
      expect(existedAtResume).toBe(true);
      for (const method of ["thread/fork", "thread/resume"]) {
        expect(appServer.calls.find(c => c.method === method)?.params).toMatchObject({
          cwd: repoDir, sandbox: "workspace-write", approvalPolicy: "never",
          runtimeWorkspaceRoots: [dir, path.join(repoDir, "output/docs"), path.join(repoDir, "src/sub")]
        });
      }
      fs.rmdirSync(dir);
      fs.writeFileSync(dir, "existing artifact");
      await expect(transport.resume(team, member)).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        details: { path: dir }
      });
      expect(appServer.calls.filter((c) => c.method === "thread/resume")).toHaveLength(1);
      expect(fs.readFileSync(dir, "utf8")).toBe("existing artifact");
    }
  );

  it.runIf(process.platform === "win32")(
    "detects WRITE_DAC denial even on a writable existing folder without changing it",
    async () => {
      const dir = path.join(repoDir, "pilot");
      fs.mkdirSync(dir);
      vi.spyOn(permissions, "probeDirectoryAccess").mockResolvedValue([{ index: 0, error: 5, access: "WRITE_DAC" }]);
      fs.writeFileSync(path.join(dir, "result.txt"), "keep");
      await expect(
        manager.handleSwarmTool(coordCaller, {
          action: "add",
          name: "pilot",
          brief: "Locked ACL",
          owned_paths: ["pilot/**"]
        })
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        message: expect.stringContaining("WRITE_DAC"),
        details: { path: dir, win32Error: 5 }
      });
      expect(appServer.calls.some((c) => ["thread/fork", "turn/start"].includes(c.method))).toBe(false);
      expect(fs.readFileSync(path.join(dir, "result.txt"), "utf8")).toBe("keep");
      expect(permissions.probeDirectoryAccess).toHaveBeenCalledWith([dir]);
    }
  );

  it.runIf(process.platform === "win32")(
    "checks an existing literal directory, not its unleased parent",
    async () => {
      const scoped = path.join(repoDir, "src", "sub");
      const check = vi.spyOn(permissions, "probeDirectoryAccess").mockResolvedValue([]);
      await manager.handleSwarmTool(coordCaller, {
        action: "add",
        name: "scoped",
        brief: "Use one existing folder",
        owned_paths: ["src/sub"]
      });
      expect(check).toHaveBeenCalledWith([scoped]);
    }
  );

  it.runIf(process.platform === "win32")(
    "stops before resume when the workspace itself was replaced by a junction",
    async () => {
      const outside = path.join(tmpDir, "outside");
      fs.mkdirSync(outside);
      const result = await manager.handleSwarmTool(coordCaller, {
        action: "add",
        name: "pilot",
        brief: "check workspace",
        owned_paths: ["scratch/pilot/**"]
      });
      if (!("added" in result)) throw Error("expected worker");
      const member = store.getActiveMemberByName(result.swarm_id, "pilot")!;
      const transport = new WorkerTransport(appServer, store, async () => "coord-A");
      fs.symlinkSync(outside, path.join(tmpDir, "replaced"), "junction");
      await expect(
        transport.resume(store.getSwarm(result.swarm_id)!, {
          ...member,
          workspacePath: path.join(tmpDir, "replaced")
        })
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(fs.readdirSync(outside)).toEqual([]);
    }
  );

  it.runIf(process.platform === "win32")(
    "never follows a junction or reclaims a failed worker's tree",
    async () => {
      const outside = path.join(tmpDir, "external");
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(repoDir, "linked"), "junction");
      let reclaimed = false;
      const cleanup = workspaces.inspectAndArchiveBeforeKill.bind(workspaces);
      workspaces.inspectAndArchiveBeforeKill = async (params) => {
        reclaimed = true;
        return cleanup(params);
      };
      await expect(
        manager.handleSwarmTool(coordCaller, {
          action: "add",
          workspace: "share",
          name: "pilot",
          brief: "Protect other roots",
          owned_paths: ["linked/missing/**"]
        })
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(reclaimed).toBe(false);
      expect(fs.readdirSync(outside)).toEqual([]);
      expect(fs.lstatSync(path.join(repoDir, "linked")).isSymbolicLink()).toBe(true);
      expect(appServer.calls.some((c) => c.method === "thread/fork")).toBe(false);
      const retry = await manager.handleSwarmTool(coordCaller, {
        action: "add",
        workspace: "share",
        name: "pilot",
        brief: "New generation",
        owned_paths: ["safe/**"]
      });
      expect(retry).toMatchObject({ added: [{ generation: 2 }] });
    }
  );

  it.runIf(process.platform === "win32")(
    "does not create guesses for read-only, root files or partial globs",
    async () => {
      await manager.handleSwarmTool(coordCaller, {
        action: "add",
        name: "reviewer",
        sandbox: "read-only",
        brief: "review",
        owned_paths: ["review/**"]
      });
      await manager.handleSwarmTool(coordCaller, {
        action: "add",
        name: "writer",
        workspace: "share",
        brief: "edit",
        owned_paths: ["out*.ts", "NOTES", "*.md"]
      });
      expect(fs.readdirSync(repoDir).sort()).toEqual(["README.md", "src"]);
    }
  );

  it.each(["share", "branch"] as const)(
    "preserves an existing %s workspace on a directory collision",
    async (mode) => {
      execFileSync("git", ["init", "-q"], { cwd: repoDir });
      const wm = new WorkspaceManager({ store, swarmHome: tmpDir });
      const dir = path.join(tmpDir, mode === "share" ? "worktrees" : "clones", "demo", "pilot-1");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "result.txt"), "keep");
      await expect(
        wm.prepareWorkspace({
          swarmId: "demo",
          baseCwd: repoDir,
          repoRoot: repoDir,
          logicalName: "pilot",
          generation: 1,
          mode,
          ownedPaths: ["scratch/pilot/**"]
        })
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(fs.readFileSync(path.join(dir, "result.txt"), "utf8")).toBe("keep");
    }
  );

  it("does not reset an existing worker branch on worktree add retry", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: "pipe" }).trim();
    git("init", "-q");
    const commit = () =>
      git(
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "baseline"
      );
    commit();
    const branch = "swarm/demo/pilot-1";
    git("branch", branch);
    const saved = git("rev-parse", branch);
    commit();
    const wm = new WorkspaceManager({ store, swarmHome: tmpDir });
    await expect(
      wm.prepareWorkspace({
        swarmId: "demo",
        baseCwd: repoDir,
        repoRoot: repoDir,
        logicalName: "pilot",
        generation: 1,
        mode: "share",
        ownedPaths: ["scratch/pilot/**"]
      })
    ).rejects.toThrow();
    expect(git("rev-parse", branch)).toBe(saved);
  });

  it.runIf(process.platform === "win32")(
    "rejects absolute owned paths before any worker starts",
    async () => {
      const outside = path.join(tmpDir, "outside");
      await expect(
        manager.handleSwarmTool(coordCaller, {
          action: "add",
          name: "bad",
          brief: "invalid path",
          owned_paths: [outside + "/**"]
        })
      ).rejects.toMatchObject({ code: "INVALID_NAME" });
      expect(fs.existsSync(outside)).toBe(false);
      expect(appServer.calls.some((c) => c.method === "thread/fork")).toBe(false);
    }
  );

  it.runIf(process.platform === "win32")(
    "keeps explicit directory leases and checks exactly the applied roots",
    async () => {
      const probe = vi.spyOn(permissions, "probeDirectoryAccess").mockResolvedValue([]);
      const result = await manager.handleSwarmTool(coordCaller, {
        action: "add",
        name: "pilot",
        brief: "Keep directory intent",
        owned_paths: ["pilot/", "nested\\draft\\", "src/report-*.md"]
      });
      if (!("added" in result)) throw Error("expected worker");
      const expected = ["pilot", "nested/draft", "src"].map((dir) => path.join(repoDir, dir));
      expect(probe).toHaveBeenCalledWith(expected);
      expect(expected.every((dir) => fs.statSync(dir).isDirectory())).toBe(true);
      expect(fs.existsSync(path.join(repoDir, "src/report-"))).toBe(false);
      const worker = store.getActiveMemberByName(result.swarm_id, "pilot")!;
      expect(worker.ownedPaths).toEqual(["pilot/", "nested/draft/", "src/report-*.md"]);
      fs.rmdirSync(expected[0]!);
      await new WorkerTransport(appServer, store, async () => "coord-A").resume(
        store.getSwarm(result.swarm_id)!,
        worker
      );
      expect(fs.statSync(expected[0]!).isDirectory()).toBe(true);
      const policies = appServer.calls.filter((c) => c.method === "thread/settings/update");
      expect(policies).toHaveLength(2);
      for (const policy of policies)
        expect(policy.params).toMatchObject({ sandboxPolicy: { writableRoots: expected } });
    }
  );

  it.runIf(process.platform === "win32").each(["/rooted/**", "\\rooted\\**", "\\\\server\\share\\**"])(
    "rejects %s before normalizing or preparing the workspace",
    async (pattern) => {
      const prepare = vi.spyOn(workspaces, "prepareWorkspace");
      await expect(
        manager.handleSwarmTool(coordCaller, {
          action: "add",
          name: "pilot",
          brief: "Reject rooted leases",
          owned_paths: [pattern]
        })
      ).rejects.toMatchObject({ code: "INVALID_NAME" });
      expect(prepare).not.toHaveBeenCalled();
      expect(fs.readdirSync(repoDir).sort()).toEqual(["README.md", "src"]);
    }
  );

  it.runIf(process.platform === "win32")(
    "will not widen a lease if a prechecked directory changes before fork completes",
    async () => {
      const dir = path.join(repoDir, "pilot");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "result.txt"), "preserved");
      const saved = path.join(repoDir, "saved");
      vi.spyOn(permissions, "probeDirectoryAccess").mockResolvedValue([]);
      appServer.delayRpcMethod.set("thread/fork", async () => {
        fs.renameSync(dir, saved);
        fs.symlinkSync(tmpDir, dir, "junction");
      });
      const cleanup = vi.spyOn(workspaces, "inspectAndArchiveBeforeKill");
      await expect(
        manager.handleSwarmTool(coordCaller, {
          action: "add",
          name: "pilot",
          brief: "No fallback",
          owned_paths: ["pilot/**"]
        })
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(cleanup).not.toHaveBeenCalled();
      expect(appServer.calls.some((c) => ["thread/settings/update", "turn/start"].includes(c.method))).toBe(
        false
      );
      expect(fs.readFileSync(path.join(saved, "result.txt"), "utf8")).toBe("preserved");
    }
  );

  it("does not start a quota recovery turn if the sandbox policy could not be applied", async () => {
    const result = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "pilot",
      brief: "Test recovery",
      sandbox: "workspace-write",
      owned_paths: ["src/sub/**"]
    });
    if (!("added" in result)) throw Error("expected worker");
    store.updateMemberRuntime(result.swarm_id, "pilot#1", {
      runState: "stopped",
      activeTurnId: null,
      lastErrorCode: "usageLimitExceeded"
    });
    appServer.calls.length = 0;
    appServer.delayRpcMethod.set("thread/settings/update", async () => {
      throw Error("settings unavailable");
    });
    await expect(
      manager.handleSwarmTool(coordCaller, { action: "model", name: "pilot", model: "replacement" })
    ).rejects.toThrow("settings unavailable");
    expect(appServer.calls.some((c) => c.method === "turn/start")).toBe(false);
  });

  it("keeps literal bracketed path segments and only drops wildcard file names", () => {
    expect(deriveOwnedWritableRoots(repoDir, ["notes/[draft]/chapter.md", "src/report-*.md"])).toEqual([
      path.join(repoDir, "notes", "[draft]"),
      path.join(repoDir, "src")
    ]);
  });

  it("falls back to workspacePath in applyOwnedPathsSandbox for root files & leading wildcards while rejecting path traversal", async () => {
    expect(hasPathTraversal("../outside.txt")).toBe(true);
    expect(hasPathTraversal("src/../outside.txt")).toBe(true);
    expect(hasPathTraversal("src/sub/file.ts")).toBe(false);
    expect(deriveOwnedWritableRoots(repoDir, ["README.md"])).toBeNull();
    expect(deriveOwnedWritableRoots(repoDir, ["*.md"])).toBeNull();
    expect(deriveOwnedWritableRoots(repoDir, ["../outside.txt"])).toBeNull();

    const added = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      members: [
        { name: "docs", owned_paths: ["README.md"], brief: "Update README" },
        { name: "scoped", owned_paths: ["src/sub/**"], brief: "Update subdir" }
      ]
    });
    expect(added).toMatchObject({ status: "added" });
    if (!("added" in added)) throw new Error("expected added");

    await manager.handleSwarmTool(coordCaller, { action: "kill", name: "docs", force: true });
    await manager.handleSwarmTool(coordCaller, { action: "kill", name: "scoped", force: true });

    const globAdded = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "globber",
      owned_paths: ["*.json"],
      brief: "Update root configs"
    });
    expect(globAdded).toMatchObject({ status: "added" });
    if (!("added" in globAdded)) throw new Error("expected added");

    const settingsCalls = appServer.calls.filter((c) => c.method === "thread/settings/update");
    const byThread = new Map(
      settingsCalls.map((c) => {
        const p = c.params as { threadId: string; sandboxPolicy: { writableRoots?: string[]; networkAccess?: boolean } };
        return [p.threadId, p.sandboxPolicy];
      })
    );
    const docsMember = added.added.find((m) => m.name === "docs")!;
    const globberMember = globAdded.added[0]!;
    const scopedMember = added.added.find((m) => m.name === "scoped")!;

    expect(byThread.get(docsMember.thread_id)).toMatchObject({
      writableRoots: [canonicalizePath(repoDir)],
      networkAccess: true
    });
    expect(byThread.get(globberMember.thread_id)).toMatchObject({
      writableRoots: [canonicalizePath(repoDir)],
      networkAccess: true
    });
    expect(byThread.get(scopedMember.thread_id)).toMatchObject({
      writableRoots: [path.resolve(canonicalizePath(repoDir), "src", "sub")],
      networkAccess: true
    });

    await manager.handleSwarmTool(coordCaller, { action: "kill", name: "globber", force: true });

    await expect(
      manager.handleSwarmTool(coordCaller, {
        action: "add",
        name: "escaper",
        owned_paths: ["../secret.txt"],
        brief: "Should fail"
      })
    ).rejects.toMatchObject({ code: "INVALID_NAME" });
  });

  it("passes model/modelProvider to createWorkerTemplate and self-heals once when template rollout is missing", async () => {
    const first = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "alpha",
      model: "gpt-5.4",
      model_provider: "custom-prov",
      brief: "Alpha work"
    });
    expect(first).toMatchObject({ status: "added" });

    const templateStarts = appServer.calls.filter((c) => c.method === "thread/start");
    expect(templateStarts).toHaveLength(1);
    expect(templateStarts[0]!.params).toMatchObject({
      model: "gpt-5.4",
      modelProvider: "custom-prov"
    });

    // Simulate the persisted template rollout disappearing before next worker spawn
    appServer.failForkNoRolloutForThread.add("worker-template-1");
    const second = await manager.handleSwarmTool(coordCaller, {
      action: "add",
      name: "beta",
      model: "gpt-5.4",
      model_provider: "custom-prov",
      brief: "Beta work"
    });
    expect(second).toMatchObject({ status: "added" });
    expect(appServer.calls.filter((c) => c.method === "thread/start")).toHaveLength(2);

    // Persisted SQLite workerTemplateThreadId is updated to the recreated live template ID
    if (!("swarm_id" in first)) throw new Error("expected swarm_id");
    expect(store.getSwarm(first.swarm_id)!.workerTemplateThreadId).toBe("worker-template-2");

    // Cleaning the swarm deletes the persisted replacement template even after a transient delete failure retry
    appServer.failDeleteOnceForThread.add("worker-template-2");
    await expect(manager.cleanSwarm(first.swarm_id, true)).rejects.toThrow(/transient delete error/);
    expect(store.getSwarm(first.swarm_id)!.workerTemplateThreadId).toBe("worker-template-2");

    await manager.cleanSwarm(first.swarm_id, true);
    const deletedIds = appServer.calls
      .filter((c) => c.method === "thread/delete")
      .map((c) => (c.params as { threadId: string }).threadId);
    expect(deletedIds).toContain("worker-template-2");
    expect(store.getSwarm(first.swarm_id)).toBeNull();
  });

  it("keeps static developer instructions byte-identical and generalizes verifier addendum without FPS jargon", () => {
    const devA = buildWorkerDeveloperInstructions();
    const devB = buildWorkerDeveloperInstructions();
    expect(devA).toBe(devB);
    expect(devA).toContain("reply directly to @<reviewer> citing #seq");
    expect(devA).toContain("close resolved blockers with a done post citing #seq");
    expect(devA).not.toContain("verifier");

    const verifierHeader = buildWorkerAssignmentHeader({
      briefSeq: 5,
      logicalName: "verifier",
      instanceId: "verifier#1",
      parentName: "coordinator",
      workspaceMode: "inherit",
      workspacePath: repoDir,
      sandboxMode: "read-only",
      ownedPaths: [],
      channels: ["main"]
    });
    expect(verifierHeader).toContain("Adversarial Verifier Protocol");
    expect(verifierHeader).toContain("Mandatory Top-3 Defect Gate");
    expect(verifierHeader).toContain("For web/UI/interactive visual deliverables:");
    expect(verifierHeader).toContain("<= 4 total JPEG images");
    expect(verifierHeader).toContain("640x360");
    expect(verifierHeader).toContain("1440x900");
    expect(verifierHeader).toContain("1280x720");
    for (const fpsJargon of ["reticle", "hand/weapon seams", "slope collisions", "pre-lock"]) {
      expect(verifierHeader).not.toContain(fpsJargon);
    }
  });

  it.runIf(process.platform === "win32")(
    "checks nested patch destinations even when another lease names a root file",
    async () => {
      const probe = vi.spyOn(permissions, "probeDirectoryAccess").mockResolvedValue([]);
      const dir = path.join(repoDir, "evidence", "rtl");
      await manager.handleSwarmTool(coordCaller, {
        action: "add",
        name: "rtl",
        brief: "Mixed destinations",
        owned_paths: ["README.md", "evidence/rtl/**"]
      });
      expect(probe).toHaveBeenCalledWith([repoDir, dir]);
      expect(appServer.calls.find((c) => c.method === "thread/settings/update")?.params).toMatchObject({
        sandboxPolicy: { writableRoots: [repoDir] }
      });
    }
  );

  it.runIf(process.platform === "win32")(
    "checks patch creation separately from sandbox ACL refresh and lists every denied root",
    async () => {
      const dirs = ["rtl", "trace"].map((n) => path.join(repoDir, "evidence", n));
      vi.spyOn(permissions, "probeDirectoryAccess").mockResolvedValue([
        { index: 0, error: 5, access: "FILE_ADD_FILE" },
        { index: 1, error: 5, access: "WRITE_DAC" }
      ]);
      await expect(
        manager.handleSwarmTool(coordCaller, {
          action: "add",
          name: "pilot",
          brief: "Test patch access",
          owned_paths: ["evidence/rtl/**", "evidence/trace/**"]
        })
      ).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
        message: expect.stringMatching(/apply_patch.*FILE_ADD_FILE.*WRITE_DAC/),
        details: {
          failures: [
            { path: dirs[0], access: "FILE_ADD_FILE" },
            { path: dirs[1], access: "WRITE_DAC" }
          ]
        }
      });
      expect(appServer.calls.some((c) => c.method === "thread/fork")).toBe(false);
    }
  );

  it("reports shared-only changes once without calling them a worker violation", async () => {
    const { swarm } = store.createSwarm({
      swarmId: "ambiguous",
      cwd: repoDir,
      repoRoot: repoDir,
      coordinatorModel: "offline"
    });
    const workers = ["rtl", "review"].map((name) =>
      store.addMember({
        swarmId: swarm.swarmId,
        logicalName: name,
        parentInstanceId: "coordinator#1",
        threadId: "thread-" + name,
        model: "offline",
        sandboxMode: "workspace-write",
        workspaceMode: "inherit",
        workspacePath: repoDir,
        ownedPaths: ["evidence/" + name + "/**"]
      })
    );
    const alerts: string[] = [];
    const ops = new WorkspaceOps(store, workspaces, async (_, msg) => {
      alerts.push(msg);
    });
    const [a, b] = workers;
    ops.recordDiff(a!.threadId!, "+++ b/coordinator.md\n");
    await ops.auditTurn(a!);
    workspaces.auditOutOfBounds = ["coordinator.md"];
    await ops.auditTurn(b!);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("coordinator.md");
    expect(alerts[0]).not.toMatch(/blocker|Worker |@coordinator/);
    ops.recordFileChange(swarm.swarmId, a!.instanceId, ["evidence/review/b.txt"]);
    ops.recordDiff(a!.threadId!, "+++ b/another-shared.md\n");
    await ops.auditTurn(a!);
    const blockers = alerts.filter((x) => x.includes("[blocker]"));
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toContain("evidence/review/b.txt");
    expect(blockers[0]).not.toContain("another-shared.md");
    expect(alerts.some((s) => s.includes("another-shared.md"))).toBe(true);
  });

  it("explains directory patterns to workers when a file prefix is leased", () => {
    const header = buildWorkerAssignmentHeader({
      briefSeq: 1,
      logicalName: "stats",
      instanceId: "stats#1",
      parentName: "coordinator",
      workspaceMode: "inherit",
      workspacePath: repoDir,
      sandboxMode: "workspace-write",
      ownedPaths: ["scripts/stats*"],
      channels: ["main"]
    });
    expect(header).toContain("scripts/stats/**");
    expect(header).toContain("not a directory lease");
  });

  it.runIf(process.platform === "win32")("explains safe publishing and failed handoff to Windows isolated workers", () => {
    const header = (workspaceMode: "share" | "branch" | "inherit") => buildWorkerAssignmentHeader({
      briefSeq: 1, logicalName: "builder", instanceId: "builder#1", parentName: "coordinator",
      workspaceMode, workspacePath: repoDir, sandboxMode: "workspace-write", ownedPaths: [], channels: ["main"]
    });
    for (const mode of ["share", "branch"] as const) {
      expect(header(mode)).toContain("mkstemp");
      expect(header(mode)).toMatch(/workspace_handoff.*blocker/);
    }
    expect(header("inherit")).not.toContain("workspace_handoff");
  });

  it("separates per-worker recordFileChange from shared-tree recordDiff, exposes getLatestDiffsForSwarm, and caps OOB alerts at 10 paths", async () => {
    const { swarm } = store.createSwarm({
      swarmId: "ops-1",
      cwd: repoDir,
      repoRoot: repoDir,
      coordinatorModel: "gpt-5.4"
    });
    const wA = store.addMember({
      swarmId: "ops-1",
      logicalName: "alpha",
      parentInstanceId: "coordinator#1",
      threadId: "thr-a",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: repoDir,
      ownedPaths: ["src/a/**"]
    });
    store.addMember({
      swarmId: "ops-1",
      logicalName: "beta",
      parentInstanceId: "coordinator#1",
      threadId: "thr-b",
      model: "gpt-5.4",
      sandboxMode: "workspace-write",
      workspaceMode: "inherit",
      workspacePath: repoDir,
      ownedPaths: ["src/b/**"]
    });

    const systemAlerts: string[] = [];
    const ops = new WorkspaceOps(store, workspaces, async (_sid, text) => {
      systemAlerts.push(text);
    });

    workspaces.dirtyFiles = ["baseline-dirty.txt"];
    await ops.refreshBaseline(swarm);

    // 1. Shared-tree recordDiff containing baseline + sibling owned path must NOT false-positive
    const sharedDiff = [
      "diff --git a/src/a/ok.ts b/src/a/ok.ts",
      "+++ b/src/a/ok.ts",
      "diff --git a/src/b/sibling.ts b/src/b/sibling.ts",
      "+++ b/src/b/sibling.ts",
      "diff --git a/baseline-dirty.txt b/baseline-dirty.txt",
      "+++ b/baseline-dirty.txt"
    ].join("\n");
    ops.recordDiff("ops-1", wA.instanceId, sharedDiff);
    expect(ops.getLatestDiff("ops-1", wA.instanceId)).toBe(sharedDiff);
    expect(ops.getLatestDiffsForSwarm("ops-1")).toEqual({ [wA.instanceId]: sharedDiff });

    await ops.auditTurn(wA);
    expect(systemAlerts).toHaveLength(0);

    // 2. Direct per-worker recordFileChange into sibling's owned path MUST alert (never subtracted)
    ops.recordFileChange("ops-1", wA.instanceId, ["src/b/sibling.ts"]);
    await ops.auditTurn(wA);
    expect(systemAlerts).toHaveLength(1);
    expect(systemAlerts[0]).toContain("src/b/sibling.ts");

    // 3. More than 10 out-of-bounds files are capped to first 10 + (+N more)
    const manyPaths = Array.from({ length: 14 }, (_, i) => `extra/f-${String(i + 1).padStart(2, "0")}.ts`);
    ops.recordFileChange("ops-1", wA.instanceId, manyPaths);
    await ops.auditTurn(wA);
    expect(systemAlerts).toHaveLength(2);
    expect(systemAlerts[1]).toContain("extra/f-01.ts");
    expect(systemAlerts[1]).toContain("extra/f-10.ts");
    expect(systemAlerts[1]).not.toContain("extra/f-11.ts");
    expect(systemAlerts[1]).toContain("(+4 more)");

    ops.clearSwarm("ops-1", [wA]);
    expect(ops.getLatestDiff("ops-1", wA.instanceId)).toBeNull();
    expect(ops.getLatestDiffsForSwarm("ops-1")).toEqual({});
  });

  it("keeps same-name workers independent when two teams share a repository", async () => {
    const other: CallerContext = {role:"coordinator", codexThreadId:"coord-B", bridgeSessionId:"bridge-2", cwd:repoDir};
    const [a,b] = await Promise.all([coordCaller, other].map(caller =>
      manager.handleSwarmTool(caller, {action:"add", name:"dev", brief:"Independent task"})
    ));
    if (!("added" in a!) || !("added" in b!)) throw Error("Missing team");
    expect(a.swarm_id).not.toBe(b.swarm_id);
    expect(a.added[0]!.thread_id).not.toBe(b.added[0]!.thread_id);
    await manager.handleSwarmTool(coordCaller, {action:"kill", name:"dev", force:true});
    expect(store.getMemberByInstanceId(b.swarm_id,b.added[0]!.instance_id)?.phase).toBe("RUNNING");
  });

  it("prevents cross-thread swarm hijacking on the same cwd and excludes other active coordinator threads", async () => {
    const first = await manager.handleSwarmTool(coordCaller, {
      action: "title",
      title: "Session A Swarm"
    });
    if (!("swarm_id" in first)) throw new Error("expected titled");

    const coordB: CallerContext = {
      role: "coordinator",
      bridgeSessionId: "bridge-2",
      codexThreadId: "coord-B",
      cwd: repoDir
    };
    const second = await manager.handleSwarmTool(coordB, {
      action: "title",
      title: "Session B Swarm"
    });
    if (!("swarm_id" in second)) throw new Error("expected titled");

    expect(second.swarm_id).not.toBe(first.swarm_id);
    expect(store.getSwarm(first.swarm_id)!.title).toBe("Session A Swarm");
    expect(store.getSwarm(second.swarm_id)!.title).toBe("Session B Swarm");

    // A third session without CODEX_THREAD_ID resolving via thread/list skips active coord-A & coord-B
    appServer.threads.push(
      { id: "coord-A", cwd: canonicalizePath(repoDir), source: "cli" },
      { id: "coord-B", cwd: canonicalizePath(repoDir), source: "cli" },
      {
        id: "coord-C",
        cwd: canonicalizePath(repoDir),
        source: "cli",
        turns: [{ id: "t1", status: "completed", items: [{ type: "userMessage", content: [{ type: "text", text: "Spec C" }] }] }]
      }
    );
    const swarmC = store.createSwarm({
      swarmId: "swarm-c",
      cwd: canonicalizePath(repoDir),
      repoRoot: canonicalizePath(repoDir),
      coordinatorModel: "gpt-5.4",
      coordinatorThreadId: null,
      bridgeSessionId: "bridge-3"
    });
    const addedC = await manager.handleSwarmTool(
      { role: "coordinator", bridgeSessionId: "bridge-3", codexThreadId: null, cwd: repoDir, swarmId: swarmC.swarm.swarmId },
      { action: "add", name: "worker-c", fork: "coordinator", brief: "Work C" }
    );
    expect(addedC).toMatchObject({ status: "added" });
    expect(store.getSwarm(swarmC.swarm.swarmId)!.coordinatorThreadId).toBe("coord-C");
  });

  it("emits both message_posted and channels_updated SSE events on channel lifecycle mutations", async () => {
    const events: SwarmSseEvent[] = [];
    const unsub = manager.onSseEvent((ev) => events.push(ev));
    try {
      await manager.handleSwarmTool(coordCaller, { action: "title", title: "Channel SSE Test" });
      await manager.handleSwarmTool(coordCaller, { action: "add", name: "dev", brief: "Dev work" });
      events.length = 0;

      await manager.handleSwarmTool(coordCaller, {
        action: "channel",
        op: "create",
        channel: "backend",
        topic: "API"
      });
      expect(events.map((e) => e.type)).toEqual(["message_posted", "channels_updated"]);
      const chEv = events[1] as Extract<SwarmSseEvent, { type: "channels_updated" }>;
      expect(chEv.channels.some((c) => c.name === "backend")).toBe(true);

      // Idempotent create does not emit duplicate SSE
      events.length = 0;
      await manager.handleSwarmTool(coordCaller, { action: "channel", op: "create", channel: "backend" });
      expect(events).toHaveLength(0);

      // Subscribe emits member_updated + message_posted + channels_updated
      await manager.handleSwarmTool(coordCaller, {
        action: "channel",
        op: "subscribe",
        channel: "backend",
        name: "dev"
      });
      expect(events.map((e) => e.type)).toEqual(["member_updated", "message_posted", "channels_updated"]);

      // Archive emits message_posted + channels_updated
      events.length = 0;
      await manager.handleSwarmTool(coordCaller, { action: "channel", op: "archive", channel: "backend" });
      expect(events.map((e) => e.type)).toEqual(["message_posted", "channels_updated"]);
    } finally {
      unsub();
    }
  });

  it("serializes concurrent add and kill via withRosterLock and populates diagnostic member status fields", async () => {
    const first = await manager.handleSwarmTool(coordCaller, { action: "add", name: "w1", brief: "Initial" });
    if (!("added" in first)) throw new Error("expected added");

    const status = await manager.handleSwarmTool(coordCaller, { action: "status" });
    if (!("members" in status)) throw new Error("expected status");
    const w1View = status.members.find((m) => m.name === "w1")!;
    expect(w1View).toMatchObject({
      last_error_message: null,
      last_delivered_seq: expect.any(Number),
      git_branch: null,
      skills: [],
      thread_id: first.added[0]!.thread_id
    });
    expect(typeof w1View.active_turn_started_at_ms).toBe("number");

    // Slow down turn/interrupt during kill so concurrent add(w1) waits for kill to finish instead of throwing NAME_ALREADY_ACTIVE
    appServer.delayRpcMethod.set("turn/interrupt", () => new Promise((r) => setTimeout(r, 40)));
    const [killRes, addRes] = await Promise.all([
      manager.handleSwarmTool(coordCaller, { action: "kill", name: "w1", force: true }),
      new Promise((r) => setTimeout(r, 5)).then(() =>
        manager.handleSwarmTool(coordCaller, { action: "add", name: "w1", brief: "Replacement" })
      )
    ]);
    expect(killRes).toMatchObject({ status: "killed" });
    expect(addRes).toMatchObject({ status: "added" });
    if (!("added" in (addRes as any))) throw new Error("expected added");
    expect((addRes as any).added[0].generation).toBe(2);
  });

  it("resolves an addressed done after the preceding add has registered its target", async () => {
    await manager.handleSwarmTool(coordCaller, { action: "title", title: "Routing" });
    let resume!: () => void;
    const preparing = new Promise<void>(resolve => { resume = resolve; });
    const prepared = vi.spyOn(workspaces, "prepareWorkspace").mockImplementationOnce(async () => {
      await preparing;
      return { workspacePath: repoDir, gitBranch: null };
    });
    const adding = manager.handleSwarmTool(coordCaller, { action: "add", name: "dev", brief: "Build" });
    await vi.waitFor(() => expect(prepared).toHaveBeenCalledOnce());
    const sent = manager.handlePostMessage(coordCaller, { kind: "done", text: "@dev [done] Inputs ready" });
    resume();
    const [team, post] = await Promise.all([adding, sent]);
    if (!("added" in team)) throw new Error("expected added");
    expect(store.getSwarm(team.swarm_id)?.status).toBe("ACTIVE");
    expect(store.getMessagesBySeqs(team.swarm_id, [post.seq])[0]?.mentions[0]?.targetInstanceId).toBe("dev#1");
  });

  it("rejects dispatch and quota recovery queued behind a successful handoff", async () => {
    const team = await manager.handleSwarmTool(coordCaller, { action: "add", name: "dev", workspace: "share", brief: "Build" });
    if (!("added" in team)) throw new Error("expected added");
    store.updateMemberRuntime(team.swarm_id, "dev#1", {
      runState: "stopped", activeTurnId: null, lastErrorCode: "usageLimitExceeded"
    });
    let resume!: () => void;
    const check = new Promise<void>(resolve => { resume = resolve; });
    const preflightHandoff = vi.fn(() => check);
    Object.assign(workspaces, { preflightHandoff });
    const close = manager.handlePostMessage(coordCaller, { kind: "done", text: "[done] Integrated" });
    await vi.waitFor(() => expect(preflightHandoff).toHaveBeenCalledOnce());
    const queued = manager.handleSwarmTool(coordCaller, { action: "add", name: "late", workspace: "branch", brief: "Too late" });
    const recover = manager.handleSwarmTool(coordCaller, { action: "model", name: "dev", model: "gpt-5.4-mini" });
    resume();
    await Promise.all([close, ...[queued, recover].map(p => expect(p).rejects.toMatchObject({ code: "MEMBER_NOT_FOUND" }))]);
    expect(store.getSwarm(team.swarm_id)?.status).toBe("COMPLETED");
    expect(store.getMemberByInstanceId(team.swarm_id, "late#1")).toBeNull();
    expect(appServer.calls.filter(c => c.method === "turn/start")).toHaveLength(1);
  });

  it.runIf(process.platform === "win32")("requires a stable idle window for isolated writers and checks retained generations", async () => {
    const team = await manager.handleSwarmTool(coordCaller, { action: "add", name: "dev", workspace: "share", brief: "Build" });
    if (!("added" in team)) throw new Error("expected added");
    const id = team.swarm_id;
    const head = store.getSwarm(id)!.headSeq;
    const done = () => manager.handlePostMessage(coordCaller, { kind: "done", text: "[done] Close" });
    const probe = vi.fn(async () => {});
    Object.assign(workspaces, { preflightHandoff: probe });
    await expect(done()).rejects.toMatchObject({ code: "MEMBER_NOT_IDLE" });
    expect(appServer.calls.some(c => c.method === "turn/interrupt")).toBe(false);
    store.updateMemberRuntime(id, "dev#1", { runState: "waiting", activeTurnId: null });
    probe.mockImplementationOnce(async () => {
      store.updateMemberRuntime(id, "dev#1", { lastCompletedTurnId: "later-turn" });
    });
    await expect(done()).rejects.toMatchObject({ code: "MEMBER_NOT_IDLE" });
    store.markMemberKilled({ swarmId: id, instanceId: "dev#1" });
    probe.mockRejectedValueOnce(new SwarmError("PERMISSION_DENIED", "retained workspace"));
    await expect(done()).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(store.getSwarm(id)).toMatchObject({ status: "ACTIVE", headSeq: head });
    await done();
    expect(store.getSwarm(id)?.status).toBe("COMPLETED");
  });

  it.runIf(process.platform === "win32")("does not treat an unavailable handoff check as success", async () => {
    const team = await manager.handleSwarmTool(coordCaller, { action: "add", name: "dev", workspace: "branch", brief: "Build" });
    if (!("added" in team)) throw new Error("expected added");
    store.updateMemberRuntime(team.swarm_id, "dev#1", { runState: "waiting", activeTurnId: null });
    await expect(manager.handlePostMessage(coordCaller, { kind: "done", text: "[done] Close" }))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED", details: { stage: "workspace_handoff" } });
    expect(store.getSwarm(team.swarm_id)?.status).toBe("ACTIVE");
  });

  it("reminds worker to inspect existing edits on quota model switch and stops lingering members on closeout", async () => {
    const added = await manager.handleSwarmTool(coordCaller, { action: "add", name: "builder", brief: "Build" });
    if (!("added" in added)) throw new Error("expected added");
    const swarmId = added.swarm_id;
    const workerId = added.added[0]!.instance_id;

    store.updateMemberRuntime(swarmId, workerId, {
      runState: "stopped",
      activeTurnId: null,
      lastErrorCode: "usageLimitExceeded",
      lastErrorMessage: "Quota"
    });
    await manager.handleSwarmTool(coordCaller, { action: "model", name: "builder", model: "gpt-5.4-mini" });
    const resumeTurn = appServer.calls.filter((c) => c.method === "turn/start").at(-1)!;
    const promptText = (resumeTurn.params as { input: Array<{ text: string }> }).input[0]!.text;
    expect(promptText).toContain("First inspect existing workspace edits and git status");

    await manager.handlePostMessage(coordCaller, { kind: "done", text: "[done] Integrated" });
    expect(store.getSwarm(swarmId)!.status).toBe("COMPLETED");
    expect(store.getMemberByInstanceId(swarmId, "coordinator#1")!.runState).toBe("stopped");
    expect(store.getMemberByInstanceId(swarmId, workerId)!.runState).toBe("stopped");
  });

  it("closes leaked transport when AppServerClient.initialize fails", async () => {
    let closed = false;
    const fakeTransport: TransportAdapter = {
      async start() {},
      send() {
        throw new Error("simulated init write failure");
      },
      isOpen: () => !closed,
      getStderrTail: () => "",
      async close() {
        closed = true;
      }
    };

    const client = new AppServerClient({ autoReconnect: false, maxReconnectAttempts: 0 });
    (client as unknown as { createTransport: () => TransportAdapter }).createTransport = () => fakeTransport;

    await expect(client.start()).rejects.toThrow(/simulated init write failure/);
    expect(closed).toBe(true);
    expect(client.isConnected()).toBe(false);
  });

  it("settles acceptance_cmd timeout cleanly and rolls back target repo", async () => {
    const gitRepo = path.join(tmpDir, "git-repo");
    fs.mkdirSync(gitRepo, { recursive: true });
    execFileSync("git", ["init"], { cwd: gitRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "tester"], { cwd: gitRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: gitRepo, stdio: "ignore" });
    fs.writeFileSync(path.join(gitRepo, "a.txt"), "base\n", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: gitRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: gitRepo, stdio: "ignore" });

    const wm = new WorkspaceManager({ store, swarmHome: tmpDir, acceptanceTimeoutMs: 250 });
    const prep = await wm.prepareWorkspace({
      swarmId: "s-timeout",
      baseCwd: gitRepo,
      repoRoot: gitRepo,
      logicalName: "w1",
      generation: 1,
      mode: "share",
      ownedPaths: []
    });
    fs.writeFileSync(path.join(prep.workspacePath, "a.txt"), "worker-change\n", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: prep.workspacePath, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "worker edit"], { cwd: prep.workspacePath, stdio: "ignore" });

    const sleepCmd = process.platform === "win32" ? "Start-Sleep -Seconds 15" : "sleep 15";
    await expect(
      wm.mergeWorkspace({
        swarmId: "s-timeout",
        repoRoot: gitRepo,
        targetCwd: gitRepo,
        sourceWorkspacePath: prep.workspacePath,
        sourceBranch: prep.gitBranch!,
        instanceId: "w1#1",
        logicalName: "w1",
        strategy: "merge-no-ff",
        acceptanceCmd: sleepCmd
      })
    ).rejects.toMatchObject({ code: "ACCEPTANCE_CMD_FAILED", details: { timedOut: true } });

    expect(fs.readFileSync(path.join(gitRepo, "a.txt"), "utf8").trim()).toBe("base");
    await wm.cleanupSwarmWorkspaces("s-timeout", gitRepo);
  });

  it("preserves concurrent direct @mentions posted between batch brief insertion and turn/start", async () => {
    const first = await manager.handleSwarmTool(coordCaller, { action: "title", title: "Batch Cursor" });
    if (!("swarm_id" in first)) throw new Error("expected swarm_id");

    // Inject a direct @w1 message right as w1's brief SSE fires (before postBatchHead is snapshotted)
    let injectedSeq = 0;
    const unsub = manager.onSseEvent((ev) => {
      if (ev.type === "message_posted" && ev.message.kind === "brief" && ev.message.text.includes("@w1") && !injectedSeq) {
        const w1 = store.getActiveMemberByName(first.swarm_id, "w1")!;
        const msg = store.appendMessage({
          swarmId: first.swarm_id,
          senderInstanceId: "coordinator#1",
          senderName: "coordinator",
          kind: "question",
          text: "@w1 urgent addendum",
          mentions: [{ targetInstanceId: w1.instanceId, mentionToken: "@w1" }]
        });
        injectedSeq = msg.seq;
      }
    });
    try {
      const added = await manager.handleSwarmTool(coordCaller, {
        action: "add",
        members: [
          { name: "w1", brief: "Work 1" },
          { name: "w2", brief: "Work 2" }
        ]
      });
      expect(added).toMatchObject({ status: "added" });
      expect(injectedSeq).toBeGreaterThan(0);
      const w1 = store.getActiveMemberByName(first.swarm_id, "w1")!;
      expect(w1.lastDeliveredSeq).toBe(injectedSeq - 1);
      const pending = store.getPendingWakeMessages({
        swarmId: first.swarm_id,
        instanceId: w1.instanceId,
        role: "worker",
        since: w1.lastDeliveredSeq,
        mentionsOnly: true
      });
      expect(pending.some((m) => m.seq === injectedSeq)).toBe(true);
    } finally {
      unsub();
    }
  });
});
