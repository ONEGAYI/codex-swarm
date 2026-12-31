import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MCP_TOOL_DEFINITIONS,
  WORKER_MCP_TOOL_DEFINITIONS,
  parseSwarmToolInput,
  parseSwarmWaitInput
} from "../../src/mcp/tool-schemas.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

type JsonSchemaObject = {
  description?: string;
  properties?: Record<string, JsonSchemaObject>;
  items?: JsonSchemaObject;
};

describe("v0.5.2 tool schemas, worker tool surface, and skill/doc parity", () => {
  it("rejects yield_time_ms inside swarm_wait strict args and clarifies outer wrapper usage in description", () => {
    expect(() =>
      parseSwarmWaitInput({ since: 5, wait_until: "all_idle", yield_time_ms: 60000 })
    ).toThrow();

    expect(parseSwarmWaitInput({ since: 5, wait_until: "all_idle" })).toEqual({
      since: 5,
      mentions_only: true,
      wait_until: "all_idle"
    });

    const waitTool = MCP_TOOL_DEFINITIONS.find((t) => t.name === "swarm_wait")!;
    expect(waitTool.description).toMatch(/outer.*wrapper/i);
    expect(waitTool.description).toMatch(/NEVER pass yield_time_ms inside swarm_wait/i);
  });

  it("documents every field in swarmAddMemberSchema and swarmPlanSchema", () => {
    const swarmTool = MCP_TOOL_DEFINITIONS.find((t) => t.name === "swarm")!;
    const props = swarmTool.inputSchema.properties as Record<string, JsonSchemaObject>;

    const memberProps = props.members?.items?.properties ?? {};
    const expectedMemberFields = [
      "name",
      "brief",
      "fork",
      "workspace",
      "sandbox",
      "owned_paths",
      "channels",
      "skills",
      "mcp_allowlist",
      "model",
      "model_provider",
      "effort",
      "speed"
    ];
    for (const field of expectedMemberFields) {
      expect(memberProps[field]?.description?.trim().length ?? 0).toBeGreaterThan(10);
    }

    expect(memberProps.mcp_allowlist?.description).toMatch(/Omit to inherit/i);
    expect(memberProps.mcp_allowlist?.description).toMatch(/multi-agent/i);
    expect(props.mcp_allowlist?.description).toBe(memberProps.mcp_allowlist?.description);

    const planProp = props.plan!;
    expect(planProp.description).toMatch(/mid-swarm/i);
    expect(planProp.description).toMatch(/worker logical names/i);

    const planProps = planProp.properties ?? {};
    expect(planProps.goal?.properties?.title?.description?.trim().length ?? 0).toBeGreaterThan(5);
    expect(planProps.tasks?.description).toMatch(/worker logical names/i);
    expect(planProps.threads?.items?.properties?.tasks?.description).toMatch(/worker logical names/i);

    // Ensure valid plan & batch member parsing remains intact
    const parsed = parseSwarmToolInput({
      action: "title",
      title: "Build pipeline",
      plan: {
        goal: { title: "Ship parser and API" },
        tasks: { parser: "Build parser", verifier: "Run adversarial checks" },
        threads: [{ id: "core", title: "Core", tasks: ["parser", "verifier"] }]
      }
    });
    expect(parsed.plan?.tasks).toEqual({
      parser: "Build parser",
      verifier: "Run adversarial checks"
    });
  });

  it("accepts catalog effort and speed names at both levels without hard-coded model ceilings", () => {
    const settings = { effort: "persistent", speed: "fast" };
    const input = { action: "add", ...settings, members: [
      { name: "first", brief: "test", effort: "ultra", speed: "standard" },
      { name: "second", brief: "test", effort: "max", speed: "ultrafast" },
      { name: "third", brief: "test", effort: "future-depth", speed: "1.5x" }
    ] };
    expect(parseSwarmToolInput(input)).toMatchObject(input);
    expect(parseSwarmToolInput({action:"model",speed:"1.5×"}).speed).toBe("1.5×");
    expect(() => parseSwarmToolInput({action:"status",speed:"fast"})).toThrow();
    expect(parseSwarmToolInput({action: "model", name: "first", ...settings})).toMatchObject(settings);
    for (const invalid of [{effort:" "}, {speed:1.5}, {speed:"fast\nother"}]) {
      expect(() => parseSwarmToolInput({action:"add",name:"probe",brief:"test",...invalid})).toThrow();
    }
    for (const tool of [MCP_TOOL_DEFINITIONS, WORKER_MCP_TOOL_DEFINITIONS]) {
      const props = tool.find(t => t.name === "swarm")!.inputSchema.properties as Record<string, JsonSchemaObject>;
      expect(props.effort).not.toHaveProperty("enum");
      expect(props.speed?.description).toBe(props.members.items?.properties?.speed.description);
    }
  });

  it("keeps integration binding coordinator-only and its examples executable", () => {
    const input = { action: "bind", repo_path: "tools/sample" };
    const existing = { ...input, worktree_path: ".worktrees/sample" };
    const anywhere = { action: "bind", workspace_path: "../food" };
    const linked = { action: "bind", worktree_path: "../../build/food" };
    expect(parseSwarmToolInput(anywhere)).toEqual(anywhere);
    expect(parseSwarmToolInput(linked)).toEqual(linked);
    expect(parseSwarmToolInput(input)).toEqual(input);
    expect(parseSwarmToolInput(existing)).toEqual(existing);
    for (const invalid of [
      { action: "bind" }, { ...input, repo_path: " " }, { ...input, worktree_path: " " },
      { ...anywhere, workspace_path: " " }, { ...anywhere, repo_path: "foo" }, { ...linked, workspace_path: "foo" },
      { ...anywhere, action: "add" }, { ...anywhere, owned_paths: ["foo"] },
      { ...input, workspace: "inherit" }, { ...input, force: true }, { ...existing, action: "add" },
      { action: "status", worktree_path: "wrong" }, { action: "title", resume_swarm_id: "wrong" }
    ]) expect(() => parseSwarmToolInput(invalid)).toThrow();
    const props = MCP_TOOL_DEFINITIONS.find(t => t.name === "swarm")!.inputSchema.properties;
    const worker = WORKER_MCP_TOOL_DEFINITIONS.find(t => t.name === "swarm")!.inputSchema.properties;
    expect(props.action).toMatchObject({ enum: expect.arrayContaining(["bind"]) });
    expect(worker.action).not.toMatchObject({ enum: expect.arrayContaining(["bind"]) });
    for (const field of ["workspace_path", "repo_path", "worktree_path", "resume_swarm_id"]) {
      expect(props).toHaveProperty(field);
      expect(worker).not.toHaveProperty(field);
    }
    for (const file of ["skills/swarm/SKILL.md", "README.md", "README.zh-CN.md"]) {
      const body = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
      expect(body).toContain("resume_swarm_id");
      const examples = body.match(/\{\s*"action"\s*:\s*"bind"[^{}]*\}/g) ?? [];
      expect(examples.map(line => parseSwarmToolInput(JSON.parse(line))), file).toEqual([anywhere, linked, input, existing]);
    }
  });

  it("distinguishes MXC from the worker access mode in the tool and guides", () => {
    for (const tools of [MCP_TOOL_DEFINITIONS, WORKER_MCP_TOOL_DEFINITIONS]) {
      const props = tools.find(t => t.name === "swarm")!.inputSchema.properties as Record<string, JsonSchemaObject>;
      expect(props.sandbox.description).toMatch(/read-only.*workspace-write.*MXC/);
      expect(props.members.items?.properties?.sandbox.description).toBe(props.sandbox.description);
    }
    for (const file of ["skills/swarm/SKILL.md", "README.md", "README.zh-CN.md", "docs/shared-host.zh-CN.md"]) {
      const text = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
      expect(text.includes("MXC") && text.includes("windows_sandbox_preflight"), file).toBe(true);
    }
  });

  it("explains workspace_handoff failures to both ends of post_message and in the guides", () => {
    for (const tools of [MCP_TOOL_DEFINITIONS, WORKER_MCP_TOOL_DEFINITIONS]) {
      const post = tools.find(t => t.name === "post_message")!;
      expect(post.description).toMatch(/workspace_handoff.*done.*not posted/i);
    }
    for (const file of ["skills/swarm/SKILL.md", "README.md", "README.zh-CN.md", "docs/shared-host.zh-CN.md"]) {
      expect(fs.readFileSync(path.join(REPO_ROOT, file), "utf8").includes("workspace_handoff"), file).toBe(true);
    }
  });

  it("documents read_board 16 KB pagination and contiguous cursor semantics", () => {
    const readTool = MCP_TOOL_DEFINITIONS.find((t) => t.name === "read_board")!;
    const props = readTool.inputSchema.properties as Record<string, JsonSchemaObject>;
    expect(readTool.description).toMatch(/16 KB/);
    expect(readTool.description).toMatch(/contiguous, unfiltered reads/i);
    expect(props.since?.description).toMatch(/Exclusive/i);
  });

  it("exposes a worker-accurate static swarm tool description in WORKER_MCP_TOOL_DEFINITIONS", () => {
    expect(WORKER_MCP_TOOL_DEFINITIONS.map((t) => t.name)).toEqual([
      "swarm",
      "post_message",
      "read_board"
    ]);
    const coordSwarm = MCP_TOOL_DEFINITIONS.find((t) => t.name === "swarm")!;
    const workerSwarm = WORKER_MCP_TOOL_DEFINITIONS.find((t) => t.name === "swarm")!;

    expect(workerSwarm.description).not.toBe(coordSwarm.description);
    expect(workerSwarm.description).toMatch(/'title' is coordinator-only/i);
    expect(workerSwarm.description).toMatch(/helpers/i);
    expect(workerSwarm.description).not.toMatch(/Actions:[^.]*\btitle\b/);
  });

  it("keeps SKILL.md, openai.yaml, and README.md aligned with runtime behavior", () => {
    const skillMd = fs.readFileSync(path.join(REPO_ROOT, "skills/swarm/SKILL.md"), "utf8");
    const openaiYaml = fs.readFileSync(
      path.join(REPO_ROOT, "skills/swarm/agents/openai.yaml"),
      "utf8"
    );
    const readmeMd = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");

    // SKILL.md general-purpose & protocol parity
    expect(skillMd).not.toContain("weapons-ui");
    expect(skillMd).not.toContain("bumpMap");
    expect(skillMd).not.toContain("hand/weapon seams");
    expect(skillMd).toContain("For web/UI/interactive visual deliverables");
    expect(skillMd).toContain("<= 4");
    expect(skillMd).toContain("<= 2");
    expect(skillMd).toContain("Mandatory Top-3 Defect Gate");
    expect(skillMd).toMatch(/plan\.tasks.*MUST match worker logical names/i);
    expect(skillMd).toMatch(/swarm\{action:"status"\}/);
    expect(skillMd).toMatch(/Materialize large pasted specs/i);
    expect(skillMd).toMatch(/kill.*compacted worker first/i);
    expect(skillMd).toMatch(/never inside `swarm_wait` arguments/i);

    // openai.yaml parity
    expect(openaiYaml).not.toMatch(/\(v0\.\d+\.\d+\)/);
    expect(openaiYaml).toContain("allow_implicit_invocation: false");

    // README.md parity
    expect(readmeMd).not.toContain("## Architecture (`v0.4.0`)");
    expect(readmeMd).not.toContain("item/fileChange/requestApproval");
    expect(readmeMd).not.toContain("preventive `fileChange` approval checks");
    expect(readmeMd).not.toContain("spawn board, timer, stats, and verifier in one batch");
    expect(readmeMd).toMatch(/read-only offline Web board/i);
  });
});
