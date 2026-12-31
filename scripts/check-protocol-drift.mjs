import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
import ts from "typescript";

function findCodexBinary() {
  if (process.env.CODEX_SWARM_CODEX_BIN && fs.existsSync(process.env.CODEX_SWARM_CODEX_BIN)) {
    return process.env.CODEX_SWARM_CODEX_BIN;
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
    const archPkg = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
    const npmExe = path.join(
      appData,
      "npm",
      "node_modules",
      "@openai",
      "codex",
      "node_modules",
      `@openai`,
      `codex-win32-${process.arch === "arm64" ? "arm64" : "x64"}`,
      "vendor",
      archPkg,
      "bin",
      "codex.exe"
    );
    if (fs.existsSync(npmExe)) {
      return npmExe;
    }
    if (process.env.CODEX_CLI_PATH && fs.existsSync(process.env.CODEX_CLI_PATH)) {
      return process.env.CODEX_CLI_PATH;
    }
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    const desktopBinRoot = path.join(localAppData, "OpenAI", "Codex", "bin");
    if (fs.existsSync(desktopBinRoot)) {
      const subdirs = fs
        .readdirSync(desktopBinRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => path.join(desktopBinRoot, d.name, "codex.exe"))
        .filter((p) => fs.existsSync(p))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      if (subdirs.length > 0) {
        return subdirs[0];
      }
    }
  }
  return "codex";
}


const methods = {
  "config/read": ["ConfigReadParams", ["includeLayers"]],
  "thread/start": ["ThreadStartParams", ["cwd", "model", "modelProvider", "sandbox", "approvalPolicy", "config", "dynamicTools", "ephemeral", "historyMode", "developerInstructions"]],
  "thread/resume": ["ThreadResumeParams", ["threadId", "config", "runtimeWorkspaceRoots", "excludeTurns", "developerInstructions", "serviceTier"]],
  "thread/fork": ["ThreadForkParams", ["threadId", "lastTurnId", "attachToSource", "config", "runtimeWorkspaceRoots", "excludeTurns", "serviceTier"]],
  "thread/settings/update": ["ThreadSettingsUpdateParams", ["threadId", "model", "effort", "sandboxPolicy", "serviceTier"]],
  "thread/inject_items": ["ThreadInjectItemsParams", ["threadId", "items"]],
  "skills/list": ["SkillsListParams", ["cwds"]],
  "thread/list": ["ThreadListParams", ["cwd", "sortKey"]],
  "thread/read": ["ThreadReadParams", ["threadId", "includeTurns"]],
  "thread/turns/list": ["ThreadTurnsListParams", ["threadId", "limit"]],
  "thread/unsubscribe": ["ThreadUnsubscribeParams", ["threadId"]],
  "thread/delete": ["ThreadDeleteParams", ["threadId"]],
  "thread/compact/start": ["ThreadCompactStartParams", ["threadId"]],
  "turn/start": ["TurnStartParams", ["threadId", "input", "model", "effort", "serviceTier"]],
  "turn/settings/update": ["TurnSettingsUpdateParams", ["threadId", "turnId", "model", "effort", "serviceTier"]],
  "turn/steer": ["TurnSteerParams", ["threadId", "input", "expectedTurnId"]],
  "turn/interrupt": ["TurnInterruptParams", ["threadId", "turnId"]],
  "model/list": ["ModelListParams", ["limit", "includeHidden", "cursor", "modelProvider"]]
};
const notifications = ["turn/started", "turn/completed", "item/completed", "item/agentMessage/delta", "turn/diff/updated", "thread/compacted", "thread/settings/updated"];
const output = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-protocol-"));
function source(file) {
  const raw = fs.readFileSync(path.join(output, file + ".ts"), "utf8");
  return ts.createSourceFile(file + ".ts", raw, ts.ScriptTarget.Latest, true);
}
function assertMethod(file, method) {
  const raw = source(file).getFullText();
  if (!raw.includes(JSON.stringify(method))) throw new Error(file + " dropped " + method);
}
function assertFields(file, fields) {
  const found = new Set();
  const visit = node => {
    if (ts.isPropertySignature(node)) found.add(node.name.getText().replaceAll('"', ""));
    ts.forEachChild(node, visit);
  };
  visit(source(file));
  for (const name of fields) if (!found.has(name)) throw new Error(file + " dropped " + name);
}
try {
  const exe = findCodexBinary();
  const generated = spawnSync(exe, ["app-server", "generate-ts", "--experimental", "--out", output], { cwd: repoRoot, encoding: "utf8", windowsHide: true });
  if (generated.error) throw generated.error;
  if (generated.status !== 0) throw new Error(generated.stderr || generated.stdout);
  for (const [method, [type, fields]] of Object.entries(methods)) {
    assertMethod("ClientRequest", method);
    assertFields("v2/" + type, fields);
  }
  for (const method of notifications) assertMethod("ServerNotification", method);
  assertMethod("ServerRequest", "item/tool/call");
  assertFields("v2/DynamicToolCallParams", ["threadId", "turnId", "callId", "namespace", "tool", "arguments"]);
  assertFields("v2/DynamicToolCallResponse", ["contentItems", "success"]);
  assertFields("v2/DynamicToolFunctionSpec", ["name", "description", "inputSchema"]);
  assertFields("v2/DynamicToolCallOutputContentItem", ["type", "text"]);
  assertFields("v2/ThreadTurnsListResponse", ["data"]);
  assertFields("v2/Model", ["supportedReasoningEfforts", "serviceTiers", "defaultServiceTier"]);
  assertFields("v2/ThreadSettings", ["model", "effort", "serviceTier"]);
  assertFields("v2/TurnSettingsUpdateResponse", ["status"]);
  for (const file of ["ThreadResumeResponse", "ThreadForkResponse"])
    assertFields("v2/" + file, ["model", "reasoningEffort", "serviceTier", "runtimeWorkspaceRoots"]);
  console.log("Protocol drift check passed: " + Object.keys(methods).length + " requests, " + notifications.length + " notifications, and dynamic tool callback.");
} finally {
  fs.rmSync(output, { recursive: true, force: true });
}
