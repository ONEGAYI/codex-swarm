import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveCodexBinary } from "../protocol/binary-resolver.js";
import { resolveSwarmHome } from "../shared/constants.js";

const execFileAsync = promisify(execFile);

export interface InstallerOptions {
  codexHome?: string;
  swarmHome?: string;
  repoRoot: string;
  nodeExecPath?: string;
}

export interface DoctorCheckItem {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorOptions {
  codexBin?: string;
}

function formatTomlString(value: string): string {
  return JSON.stringify(value);
}

function formatBackupTimestamp(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

function parseTableHeader(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) return null;
  const match = /^\[\[?\s*([^\]#]+?)\s*\]\]?(?:\s*(?:#.*)?)?$/.exec(trimmed);
  if (!match) return null;
  return match[1]!.replace(/['"]/g, "").trim();
}

function isSwarmTable(tableName: string): boolean {
  return tableName === "mcp_servers.swarm" || tableName.startsWith("mcp_servers.swarm.");
}

function stripSwarmSections(lines: string[]): { lines: string[]; insertAt: number | null } {
  const out: string[] = [];
  let skipping = false;
  let firstRemovedLine: number | null = null;
  let trailingComments: string[] = [];

  for (const line of lines) {
    const header = parseTableHeader(line);
    if (header !== null) {
      if (isSwarmTable(header)) {
        skipping = true;
        trailingComments = [];
        if (firstRemovedLine === null) firstRemovedLine = out.length;
        continue;
      }
      if (skipping && trailingComments.length > 0) {
        out.push(...trailingComments);
        trailingComments = [];
      }
      skipping = false;
    }
    if (skipping) {
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#")) {
        trailingComments.push(line);
      } else {
        trailingComments = [];
      }
      continue;
    }
    out.push(line);
  }
  return { lines: out, insertAt: firstRemovedLine };
}

function buildSwarmSectionLines(nodeExecPath: string, serverScriptPath: string): string[] {
  return [
    "[mcp_servers.swarm]",
    `command = ${formatTomlString(nodeExecPath)}`,
    `args = ["--no-warnings=ExperimentalWarning", ${formatTomlString(serverScriptPath)}]`,
    `env_vars = ["CODEX_THREAD_ID", "CODEX_SWARM_HOME", "CODEX_SWARM_CODEX_BIN", "CODEX_SWARM_WINDOWS_SANDBOX", "CODEX_SWARM_WORKER_MCP_ALLOWLIST", "CODEX_HOME", "CODEX_CLI_PATH", "CODEX_APP_SERVER_URL", "SYSTEMROOT", "COMSPEC", "PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA"]`,
    "startup_timeout_sec = 30",
    "tool_timeout_sec = 3600"
  ];
}

function patchConfigTomlForInstall(
  existingContent: string,
  nodeExecPath: string,
  serverScriptPath: string
): string {
  const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
  const section = buildSwarmSectionLines(nodeExecPath, serverScriptPath);
  if (existingContent.trim().length === 0) {
    return section.join(eol) + eol;
  }

  const rawLines = existingContent.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const { lines, insertAt } = stripSwarmSections(rawLines);

  if (insertAt !== null) {
    const before = lines.slice(0, insertAt);
    const after = lines.slice(insertAt);
    while (before.length > 0 && before[before.length - 1]!.trim() === "") before.pop();
    while (after.length > 0 && after[0]!.trim() === "") after.shift();
    const merged: string[] = [...before];
    if (merged.length > 0) merged.push("");
    merged.push(...section);
    if (after.length > 0) {
      merged.push("");
      merged.push(...after);
    }
    return merged.join(eol) + eol;
  }

  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  if (lines.length > 0) lines.push("");
  lines.push(...section);
  return lines.join(eol) + eol;
}

function patchConfigTomlForUninstall(existingContent: string): string {
  if (existingContent.trim().length === 0) return existingContent;
  const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
  const rawLines = existingContent.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const { lines, insertAt } = stripSwarmSections(rawLines);
  if (insertAt === null) return existingContent;

  const compacted: string[] = [];
  for (const line of lines) {
    if (line.trim() === "" && (compacted.length === 0 || compacted[compacted.length - 1]!.trim() === "")) {
      continue;
    }
    compacted.push(line);
  }
  while (compacted.length > 0 && compacted[compacted.length - 1]!.trim() === "") compacted.pop();
  return compacted.length > 0 ? compacted.join(eol) + eol : "";
}

function writeFileAtomicUtf8(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  fs.writeFileSync(tempPath, content, "utf8");
  fs.renameSync(tempPath, targetPath);
}

function copyDirectorySync(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) copyDirectorySync(srcPath, dstPath);
    else if (entry.isFile()) fs.copyFileSync(srcPath, dstPath);
  }
}

function checkNodeFloor(): DoctorCheckItem {
  const [major = 0, minor = 0] = process.versions.node.split(".").map((n) => Number.parseInt(n, 10));
  const ok = major > 22 || (major === 22 && minor >= 13);
  return {
    name: "node_version",
    ok,
    detail: ok
      ? `Node.js v${process.versions.node} (>= 22.13.0)`
      : `Node.js v${process.versions.node} is below required >= 22.13.0`
  };
}

async function checkNodeSqlite(): Promise<DoctorCheckItem> {
  try {
    const sqlite = await import("node:sqlite");
    const db = new sqlite.DatabaseSync(":memory:");
    db.exec("SELECT 1;");
    db.close();
    return { name: "node_sqlite", ok: true, detail: "Built-in node:sqlite available" };
  } catch (err) {
    return { name: "node_sqlite", ok: false, detail: `Failed to load node:sqlite: ${(err as Error).message}` };
  }
}

function extractSwarmSectionBody(rawToml: string): string | null {
  const lines = rawToml.replace(/\r\n/g, "\n").split("\n");
  let inside = false;
  const collected: string[] = [];
  for (const line of lines) {
    const header = parseTableHeader(line);
    if (header !== null) {
      if (header === "mcp_servers.swarm") {
        inside = true;
        continue;
      }
      if (inside) break;
    } else if (inside) {
      collected.push(line);
    }
  }
  return collected.length > 0 ? collected.join("\n") : null;
}

export class CodexInstaller {
  private readonly codexHome: string;
  private readonly swarmHome: string;
  private readonly repoRoot: string;
  private readonly nodeExecPath: string;

  public constructor(options: InstallerOptions) {
    this.codexHome = options.codexHome
      ? path.resolve(options.codexHome)
      : process.env.CODEX_HOME?.trim()
        ? path.resolve(process.env.CODEX_HOME.trim())
        : path.join(os.homedir(), ".codex");
    this.swarmHome = options.swarmHome ? path.resolve(options.swarmHome) : resolveSwarmHome();
    this.repoRoot = path.resolve(options.repoRoot);
    this.nodeExecPath = options.nodeExecPath ?? process.execPath;
  }

  public install(): { backupPath: string | null; configPath: string; skillPath: string } {
    fs.mkdirSync(this.codexHome, { recursive: true });
    const configPath = path.join(this.codexHome, "config.toml");
    const serverScriptPath = path.join(this.repoRoot, "dist", "mcp-server.js");

    let backupPath: string | null = null;
    let existingContent = "";
    if (fs.existsSync(configPath)) {
      existingContent = fs.readFileSync(configPath, "utf8");
      backupPath = path.join(this.codexHome, `config.toml.bak-codex-swarm-${formatBackupTimestamp()}`);
      fs.writeFileSync(backupPath, existingContent, "utf8");
    }

    const nextToml = patchConfigTomlForInstall(existingContent, this.nodeExecPath, serverScriptPath);
    if (!extractSwarmSectionBody(nextToml)) {
      throw new Error("TOML validation failed: [mcp_servers.swarm] missing after patch.");
    }
    writeFileAtomicUtf8(configPath, nextToml);

    const skillSrcDir = path.join(this.repoRoot, "skills", "swarm");
    if (!fs.existsSync(path.join(skillSrcDir, "SKILL.md"))) {
      throw new Error(`Skill source missing at ${skillSrcDir}`);
    }
    const skillDstDir = path.join(this.codexHome, "skills", "swarm");
    copyDirectorySync(skillSrcDir, skillDstDir);

    return { backupPath, configPath, skillPath: path.join(skillDstDir, "SKILL.md") };
  }

  public uninstall(options?: {
    purgeData?: boolean;
  }): { configPath: string; removedSkill: boolean; purgedData: boolean } {
    const configPath = path.join(this.codexHome, "config.toml");
    if (fs.existsSync(configPath)) {
      const nextToml = patchConfigTomlForUninstall(fs.readFileSync(configPath, "utf8"));
      if (extractSwarmSectionBody(nextToml)) {
        throw new Error("TOML validation failed: [mcp_servers.swarm] still present after uninstall.");
      }
      writeFileAtomicUtf8(configPath, nextToml);
    }

    const skillDstDir = path.join(this.codexHome, "skills", "swarm");
    const removedSkill = fs.existsSync(skillDstDir);
    if (removedSkill) fs.rmSync(skillDstDir, { recursive: true, force: true });

    let purgedData = false;
    if (options?.purgeData === true && fs.existsSync(this.swarmHome)) {
      fs.rmSync(this.swarmHome, { recursive: true, force: true });
      purgedData = true;
    }

    return { configPath, removedSkill, purgedData };
  }

  public async doctor(options?: DoctorOptions): Promise<{ ok: boolean; checks: DoctorCheckItem[] }> {
    const checks: DoctorCheckItem[] = [checkNodeFloor(), await checkNodeSqlite()];

    let codexPath = options?.codexBin?.trim() || "";
    try {
      if (!codexPath) codexPath = resolveCodexBinary();
    } catch {
      codexPath = "";
    }
    if (!codexPath || (path.isAbsolute(codexPath) && !fs.existsSync(codexPath))) {
      checks.push({
        name: "codex_binary",
        ok: false,
        detail: `Codex executable not found${codexPath ? ` (${codexPath})` : ""}`
      });
    } else {
      let versionDetail = codexPath;
      let runnable = true;
      try {
        const { stdout, stderr } = await execFileAsync(codexPath, ["--version"], {
          timeout: 4_000,
          windowsHide: true
        });
        const ver = (stdout || stderr).trim().split(/\r?\n/)[0]?.trim();
        if (ver) versionDetail = `${codexPath} (${ver})`;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") runnable = false;
      }
      checks.push({ name: "codex_binary", ok: runnable, detail: versionDetail });
    }

    const configPath = path.join(this.codexHome, "config.toml");
    if (!fs.existsSync(configPath)) {
      checks.push({ name: "config_toml", ok: false, detail: `Missing ${configPath}` });
    } else {
      const section = extractSwarmSectionBody(fs.readFileSync(configPath, "utf8"));
      const ok = Boolean(section && /\bcommand\s*=/.test(section) && /mcp-server\.js/.test(section));
      checks.push({
        name: "config_toml",
        ok,
        detail: ok
          ? `[mcp_servers.swarm] registered (single-process mcp-server.js) in ${configPath}`
          : `[mcp_servers.swarm] missing or not pointing to mcp-server.js in ${configPath}`
      });
    }

    const skillMdPath = path.join(this.codexHome, "skills", "swarm", "SKILL.md");
    const openaiYamlPath = path.join(this.codexHome, "skills", "swarm", "agents", "openai.yaml");
    if (!fs.existsSync(skillMdPath) || !fs.existsSync(openaiYamlPath)) {
      checks.push({
        name: "skill_files",
        ok: false,
        detail: `Missing skill files under ${path.join(this.codexHome, "skills", "swarm")}`
      });
    } else {
      const hasFrontmatter = /^---\r?\n[\s\S]*?name:\s*swarm\b[\s\S]*?\r?\n---/.test(
        fs.readFileSync(skillMdPath, "utf8")
      );
      checks.push({
        name: "skill_files",
        ok: hasFrontmatter,
        detail: hasFrontmatter
          ? `Synced ${skillMdPath} and agents/openai.yaml`
          : `SKILL.md at ${skillMdPath} is missing valid frontmatter`
      });
    }

    return { ok: checks.every((c) => c.ok), checks };
  }
}
