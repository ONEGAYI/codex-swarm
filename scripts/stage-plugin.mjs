// Run after a clean build. Keep the local marketplace self-contained.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = path.join(root, "dist");
const out = path.join(dist, "plugin");
const entries = fs.readdirSync(dist).filter((name) => name !== "plugin");
const copy = (src, dest) =>
  fs.cpSync(path.join(root, src), path.join(out, dest), { recursive: true, dereference: true });
copy("plugin", ".");
// The manifest has no env_vars. Package only local paths and an explicit backend choice.
const backend = process.env.CODEX_SWARM_WINDOWS_SANDBOX?.trim().toLowerCase();
if (backend && !["mxc", "host"].includes(backend)) throw Error("CODEX_SWARM_WINDOWS_SANDBOX must be mxc or host");
const configPath = path.join(out, "mcp.json");
const manifest = JSON.parse(fs.readFileSync(configPath, "utf8"));
manifest.mcpServers.swarm.env = {
  ...(backend ? { CODEX_SWARM_WINDOWS_SANDBOX: backend } : {}),
  CODEX_SWARM_HOME: path.resolve(
    process.env.CODEX_SWARM_HOME || path.join(os.homedir(), ".codex-swarm"),
    "swarm-local"
  ),
  CODEX_HOME: path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"))
};
fs.writeFileSync(configPath, JSON.stringify(manifest, null, 2));
for (const entry of entries) copy("dist/" + entry, "dist/" + entry);
copy("LICENSE", "LICENSE");
copy("skills/swarm", "skills/swarm");
copy("node_modules/zod", "node_modules/zod");
fs.writeFileSync(path.join(out, "package.json"), JSON.stringify({ private: true, type: "module" }));
