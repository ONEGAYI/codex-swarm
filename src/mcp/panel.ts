import fs from "node:fs";
import type { CallerContext } from "../shared/contracts.js";
import type { SwarmStore } from "../store/swarm-store.js";

const uri = "ui://swarm/dashboard.html";
export const resource = {
  uri,
  name: "Swarm",
  mimeType: "text/html;profile=mcp-app",
  _meta: { ui: { prefersBorder: false } }
};
export const dashboard = {
  name: "swarm_dashboard",
  title: "Swarm",
  description: "Open the Swarm side panel for this chat.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _meta: {
    ui: { resourceUri: uri, surface: "swarm", visibility: ["app", "model"] },
    "openai/ui": { entrypoints: [{ type: "thread" }] }
  }
};
// A leased server may outlive its installation directory during a plugin upgrade.
// Keep this process's own HTML, even if its first panel opens after replacement.
const panelPath = new URL("../ui/static/swarm-app.html", import.meta.url);
const packagedPanel = import.meta.url.endsWith(".ts")
  ? null
  : fs.existsSync(panelPath) ? fs.readFileSync(panelPath, "utf8") : undefined;
export async function readPanel() {
  if (packagedPanel === null) {
    const { bundlePanel } = await import("../ui/panel-bundle.js");
    return bundlePanel();
  }
  return packagedPanel ?? fs.readFileSync(panelPath, "utf8");
}

// Read snapshots directly: opening or refreshing the panel is not a heartbeat
// and must not create a team, advance read cursors or export the Web UI token.
export function panelSnapshot(store: SwarmStore, caller: Extract<CallerContext, { role: "coordinator" }>) {
  const current = store.findCoordinatorSwarm(caller, true);
  if (!current) return { title: "", status: "EMPTY", members: [], messages: [] };
  const { swarmId, title, status, headSeq } = current;
  return {
    title,
    status,
    headSeq,
    members: store.listMembers(swarmId).map((m) => ({ name: m.logicalName, state: m.runState, role: m.role })),
    messages: store
      .listMessagesBefore(swarmId, headSeq + 1, 30)
      .reverse()
      .map((m) => ({
        seq: m.seq,
        author: m.senderName,
        channel: m.channel,
        text: m.bodyText.slice(0, 1800),
        time: m.createdAtMs
      }))
  };
}
