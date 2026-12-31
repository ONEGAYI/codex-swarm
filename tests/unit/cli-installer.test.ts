import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import { CodexInstaller } from "../../src/installer/codex-installer.js";
import { CODEX_SWARM_VERSION } from "../../src/shared/constants.js";
import type { TuiWatchOptions } from "../../src/shared/contracts.js";
import { SwarmStore } from "../../src/store/swarm-store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const worktreeRepoRoot = path.resolve(__dirname, "..", "..");

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createCaptureStream(): { stream: PassThrough; read: () => string } {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer | string) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
  });
  return { stream, read: () => Buffer.concat(chunks).toString("utf8") };
}

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ server: http.Server; port: number; baseUrl: string }> {
  const server = http.createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
  return { server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("CodexInstaller (v0.4 zero-daemon)", () => {
  const existingConfigFixture = [
    "# Top-level user comment — keep me",
    'model = "gpt-5.4"',
    "",
    "[projects.'D:\\小说\\长篇测试']",
    'trust_level = "trusted"',
    "",
    "[mcp_servers.node_repl]",
    "command = 'C:\\Program Files\\nodejs\\node.exe'",
    "args = ['D:\\tools\\node-repl.js']",
    "# keep me inside node_repl",
    "",
    "# comment attached to openchatcut",
    "[mcp_servers.openchatcut]",
    "command = 'D:\\venv\\Scripts\\python.exe'",
    "args = ['-m', 'openchatcut']",
    ""
  ].join("\n");

  it("backs up config.toml, writes single-process [mcp_servers.swarm] preserving comments & Chinese paths, and syncs skill files", () => {
    const codexHome = makeTempDir("codex-home-install-");
    const swarmHome = makeTempDir("swarm-home-install-");
    const configPath = path.join(codexHome, "config.toml");
    fs.writeFileSync(configPath, existingConfigFixture, "utf8");

    const fakeNode = "C:\\Program Files\\nodejs\\node.exe";
    const installer = new CodexInstaller({
      codexHome,
      swarmHome,
      repoRoot: worktreeRepoRoot,
      nodeExecPath: fakeNode
    });

    const result = installer.install();
    expect(result.configPath).toBe(configPath);
    expect(result.backupPath).not.toBeNull();
    expect(path.basename(result.backupPath!)).toMatch(/^config\.toml\.bak-codex-swarm-\d{8}-\d{6}$/);
    expect(fs.readFileSync(result.backupPath!, "utf8")).toBe(existingConfigFixture);

    const updatedToml = fs.readFileSync(configPath, "utf8");
    expect(updatedToml).toContain("# Top-level user comment — keep me");
    expect(updatedToml).toContain("# keep me inside node_repl");
    expect(updatedToml).toContain("# comment attached to openchatcut");
    expect(updatedToml).toContain("[projects.'D:\\小说\\长篇测试']");

    const expectedServer = path.join(worktreeRepoRoot, "dist", "mcp-server.js");
    expect(updatedToml).toContain(`command = ${JSON.stringify(fakeNode)}`);
    expect(updatedToml).toContain(`args = ["--no-warnings=ExperimentalWarning", ${JSON.stringify(expectedServer)}]`);
    expect(updatedToml).toContain("startup_timeout_sec = 30");
    expect(updatedToml).toContain("tool_timeout_sec = 3600");
    expect(updatedToml).toContain("CODEX_APP_SERVER_URL");
    expect(updatedToml).toContain("CODEX_SWARM_WINDOWS_SANDBOX");

    const skillMdPath = path.join(codexHome, "skills", "swarm", "SKILL.md");
    const openaiYamlPath = path.join(codexHome, "skills", "swarm", "agents", "openai.yaml");
    expect(result.skillPath).toBe(skillMdPath);
    expect(fs.existsSync(skillMdPath)).toBe(true);
    expect(fs.existsSync(openaiYamlPath)).toBe(true);

    const skillContent = fs.readFileSync(skillMdPath, "utf8");
    expect(skillContent).toContain("name: swarm");
    expect(skillContent).toContain("`$swarm`");
    expect(skillContent).toContain("skills");
    expect(skillContent).not.toMatch(/100%|彻底|永不|零副作用|零污染/);
    const withoutFences = skillContent.replace(/```[\s\S]*?```/g, "");
    expect(withoutFences.replace(/`[^`\n]+`/g, "")).not.toContain("$");
  });

  it("creates fresh config.toml when absent and replaces mid-file [mcp_servers.swarm] + subtables cleanly", () => {
    const freshCodexHome = makeTempDir("codex-home-fresh-");
    const freshSwarmHome = makeTempDir("swarm-home-fresh-");
    const freshRes = new CodexInstaller({
      codexHome: freshCodexHome,
      swarmHome: freshSwarmHome,
      repoRoot: worktreeRepoRoot,
      nodeExecPath: "C:\\Program Files\\nodejs\\node.exe"
    }).install();
    expect(freshRes.backupPath).toBeNull();
    expect(fs.existsSync(freshRes.configPath)).toBe(true);

    const midCodexHome = makeTempDir("codex-home-mid-");
    const midConfigPath = path.join(midCodexHome, "config.toml");
    fs.writeFileSync(
      midConfigPath,
      [
        "[mcp_servers.alpha]",
        "command = 'alpha'",
        "",
        "[mcp_servers.swarm]",
        "command = 'legacy-node'",
        "",
        "[mcp_servers.swarm.env]",
        "LEGACY = '1'",
        "",
        "# Keep this comment for omega",
        "[mcp_servers.omega]",
        "command = 'omega'",
        ""
      ].join("\n"),
      "utf8"
    );

    new CodexInstaller({
      codexHome: midCodexHome,
      swarmHome: freshSwarmHome,
      repoRoot: worktreeRepoRoot,
      nodeExecPath: "C:\\NodeNew\\node.exe"
    }).install();

    const midPatched = fs.readFileSync(midConfigPath, "utf8");
    expect(midPatched).toContain("# Keep this comment for omega");
    expect(midPatched).not.toContain("[mcp_servers.swarm.env]");
    expect(midPatched).not.toContain("legacy-node");
    expect(midPatched).toContain('command = "C:\\\\NodeNew\\\\node.exe"');
  });

  it("is idempotent on repeated install() and cleanly uninstalls [mcp_servers.swarm] & skill dir", () => {
    const codexHome = makeTempDir("codex-home-idempotent-");
    const swarmHome = makeTempDir("swarm-home-idempotent-");
    const configPath = path.join(codexHome, "config.toml");
    fs.writeFileSync(configPath, existingConfigFixture, "utf8");
    fs.writeFileSync(path.join(swarmHome, "marker.txt"), "keep", "utf8");

    new CodexInstaller({ codexHome, swarmHome, repoRoot: worktreeRepoRoot, nodeExecPath: "C:\\NodeA\\node.exe" }).install();
    const installerB = new CodexInstaller({ codexHome, swarmHome, repoRoot: worktreeRepoRoot, nodeExecPath: "C:\\NodeB\\node.exe" });
    installerB.install();

    const afterSecond = fs.readFileSync(configPath, "utf8");
    expect(afterSecond.match(/^\[mcp_servers\.swarm\]$/gm) ?? []).toHaveLength(1);
    expect(afterSecond).not.toContain("NodeA");

    const uninstallRes = installerB.uninstall({ purgeData: false });
    expect(uninstallRes).toEqual({ configPath, removedSkill: true, purgedData: false });
    expect(fs.existsSync(path.join(codexHome, "skills", "swarm"))).toBe(false);
    expect(fs.existsSync(path.join(swarmHome, "marker.txt"))).toBe(true);
    const afterUninstall = fs.readFileSync(configPath, "utf8");
    expect(afterUninstall).not.toContain("[mcp_servers.swarm]");
    expect(afterUninstall).toContain("[mcp_servers.node_repl]");
    expect(afterUninstall).toContain("[mcp_servers.openchatcut]");

    expect(installerB.uninstall({ purgeData: true }).purgedData).toBe(true);
    expect(fs.existsSync(swarmHome)).toBe(false);
  });

  it("runs 5 doctor() checks (no daemon check required)", async () => {
    const codexHome = makeTempDir("codex-home-doctor-");
    const swarmHome = makeTempDir("swarm-home-doctor-");
    const installer = new CodexInstaller({ codexHome, swarmHome, repoRoot: worktreeRepoRoot });

    const pre = await installer.doctor({ codexBin: process.execPath });
    expect(pre.ok).toBe(false);

    installer.install();
    const post = await installer.doctor({ codexBin: process.execPath });
    expect(post.ok).toBe(true);
    expect(post.checks.map((c) => c.name)).toEqual([
      "node_version",
      "node_sqlite",
      "codex_binary",
      "config_toml",
      "skill_files"
    ]);
  });
});

describe("codex-swarm CLI (v0.4 zero-daemon)", () => {
  it("dispatches --version, install, doctor, and uninstall cleanly", async () => {
    const codexHome = makeTempDir("cli-codex-home-");
    const swarmHome = makeTempDir("cli-swarm-home-");

    const outVersion = createCaptureStream();
    expect(await runCli(["--version"], { codexHome, swarmHome, repoRoot: worktreeRepoRoot, stdout: outVersion.stream })).toBe(0);
    expect(outVersion.read().trim()).toBe(`codex-swarm ${CODEX_SWARM_VERSION}`);
    const pkgJson = JSON.parse(fs.readFileSync(path.join(worktreeRepoRoot, "package.json"), "utf8")) as { version: string };
    expect(pkgJson.version).toBe(CODEX_SWARM_VERSION);

    const outInstall = createCaptureStream();
    expect(
      await runCli(["install"], { codexHome, swarmHome, repoRoot: worktreeRepoRoot, codexBin: process.execPath, stdout: outInstall.stream })
    ).toBe(0);
    expect(outInstall.read()).toContain("config.toml");

    const outDoctor = createCaptureStream();
    expect(
      await runCli(["doctor"], { codexHome, swarmHome, repoRoot: worktreeRepoRoot, codexBin: process.execPath, stdout: outDoctor.stream })
    ).toBe(0);
    expect(outDoctor.read()).toContain("[OK]");

    const outUninstall = createCaptureStream();
    expect(await runCli(["uninstall"], { codexHome, swarmHome, repoRoot: worktreeRepoRoot, stdout: outUninstall.stream })).toBe(0);
    expect(fs.existsSync(path.join(codexHome, "skills", "swarm"))).toBe(false);
  });

  it("handles offline SQLite list, export, watch (WAL fallback & live SSE), board --no-open, and clean", async () => {
    const codexHome = makeTempDir("cli-zero-codex-");
    const swarmHome = makeTempDir("cli-zero-swarm-");
    const sqlitePath = path.join(swarmHome, "state-v3.sqlite");

    const store = new SwarmStore(sqlitePath);
    store.createSwarm({
      swarmId: "swarm-offline-1",
      cwd: "D:\\develop\\demo",
      repoRoot: null,
      title: "Offline Demo Swarm",
      coordinatorModel: "gpt-5.4"
    });
    store.appendMessage({
      swarmId: "swarm-offline-1",
      senderName: "coordinator",
      senderInstanceId: "coordinator#1",
      kind: "contract",
      text: "Exported contract"
    });
    store.close();

    // 1. Direct offline SQLite list
    const outList = createCaptureStream();
    expect(await runCli(["list"], { codexHome, swarmHome, repoRoot: worktreeRepoRoot, stdout: outList.stream })).toBe(0);
    expect(outList.read()).toContain("swarm-offline-1");
    expect(outList.read()).toContain("Offline Demo Swarm");

    // 2. Direct offline SQLite export
    expect(
      await runCli(["export", "swarm-offline-1"], {
        codexHome,
        swarmHome,
        repoRoot: worktreeRepoRoot,
        stdout: createCaptureStream().stream,
        stderr: createCaptureStream().stream
      })
    ).toBe(0);
    const exportDir = path.join(swarmHome, "swarms", "swarm-offline-1");
    expect(JSON.parse(fs.readFileSync(path.join(exportDir, "board.jsonl"), "utf8")).text).toBe("Exported contract");
    const membersExport = JSON.parse(fs.readFileSync(path.join(exportDir, "members.json"), "utf8")) as Array<{ role: string }>;
    expect(membersExport[0]!.role).toBe("coordinator");

    // 3. Offline watch falls back to direct SQLite WAL tailing (zero daemon!)
    let capturedSqliteWatch: { sqlitePath: string; swarmId: string } | null = null;
    expect(
      await runCli(["watch", "--swarm", "swarm-offline-1"], {
        codexHome,
        swarmHome,
        repoRoot: worktreeRepoRoot,
        sqliteWatchRunner: async (opts) => {
          capturedSqliteWatch = { sqlitePath: opts.sqlitePath, swarmId: opts.swarmId };
        },
        stdout: createCaptureStream().stream
      })
    ).toBe(0);
    expect(capturedSqliteWatch).toEqual({ sqlitePath, swarmId: "swarm-offline-1" });

    // 4. When a live session Web UI endpoint is persisted in SQLite, board & watch connect to it
    const mock = await startMockServer((req, res) => {
      if (req.url?.startsWith("/api/swarms?token=ui-tok-99")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ swarms: [] }));
        return;
      }
      res.writeHead(404).end();
    });
    const store2 = new SwarmStore(sqlitePath);
    const liveBoardUrl = `http://127.0.0.1:${mock.port}/board?swarm=swarm-offline-1&token=ui-tok-99`;
    store2.setSwarmBoardEndpoint("swarm-offline-1", liveBoardUrl, "ui-tok-99");
    store2.close();

    let openedUrl: string | null = null;
    const outBoard = createCaptureStream();
    expect(
      await runCli(["board", "--no-open"], {
        codexHome,
        swarmHome,
        repoRoot: worktreeRepoRoot,
        openBrowser: (url) => { openedUrl = url; },
        stdout: outBoard.stream
      })
    ).toBe(0);
    expect(outBoard.read().trim()).toBe(liveBoardUrl);
    expect(openedUrl).toBeNull();

    const capturedSseWatch: { opts?: TuiWatchOptions } = {};
    expect(
      await runCli(["watch", "--swarm", "swarm-offline-1"], {
        codexHome,
        swarmHome,
        repoRoot: worktreeRepoRoot,
        watchRunner: async (opts) => { capturedSseWatch.opts = opts; },
        stdout: createCaptureStream().stream
      })
    ).toBe(0);
    expect(capturedSseWatch.opts?.daemonUrl).toBe(`http://127.0.0.1:${mock.port}`);
    expect(capturedSseWatch.opts?.uiToken).toBe("ui-tok-99");

    // 5. Offline clean removes swarm directly from SQLite
    const outClean = createCaptureStream();
    expect(await runCli(["clean", "swarm-offline-1", "--force"], { codexHome, swarmHome, repoRoot: worktreeRepoRoot, stdout: outClean.stream })).toBe(0);
    const verifyStore = new SwarmStore(sqlitePath, { readOnly: true });
    expect(verifyStore.getSwarm("swarm-offline-1")).toBeNull();
    verifyStore.close();
  });
});
