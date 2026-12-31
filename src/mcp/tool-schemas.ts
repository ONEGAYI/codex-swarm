import { z } from "zod/v4";
import type {
  PostMessageInput,
  ReadBoardInput,
  SwarmToolInput,
  SwarmWaitInput
} from "../shared/contracts.js";

export interface McpToolDefinition {
  name: "swarm" | "post_message" | "read_board" | "swarm_wait";
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: boolean;
  };
}

const swarmActionEnum = z.enum([
  "status",
  "bind",
  "models",
  "add",
  "model",
  "kill",
  "title",
  "channel",
  "merge"
]);

const workspaceModeEnum = z.enum(["inherit", "share", "branch"]);
const sandboxModeEnum = z.enum(["read-only", "workspace-write", "danger-full-access"]);
const settingId = z.string().trim().min(1).max(96).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
const speedId = z.string().trim().min(1).max(96).regex(/^(?:[a-zA-Z][a-zA-Z0-9_.-]*|\d+(?:\.\d+)?[xX×])$/);
const channelOpEnum = z.enum(["create", "subscribe", "unsubscribe", "archive", "list"]);
const mergeStrategyEnum = z.enum(["fast-forward", "merge-no-ff", "cherry-pick", "squash"]);

const MEMBER_FIELD_DESC = {
  fork: "Optional member name, instance_id, or 'coordinator' to fork worker state or replay coordinator user spec verbatim.",
  workspace: "Workspace mode for action='add': 'inherit' (default; path-leased shared workspace), 'share' (Git worktree from HEAD), or 'branch' (isolated clone from HEAD).",
  sandbox: "Codex access mode. Defaults to 'read-only' for verifier/reviewer/auditor/scout/inspector/attacker roles and 'workspace-write' otherwise. Local Windows workers use MXC by default; never widen access to bypass windows_sandbox_preflight.",
  owned_paths: "Repo-relative write patterns (e.g. ['src/parser/**']). Swarm checks shared leases for overlap, narrows writable directories, and audits file changes. Windows directory leases also set runtimeWorkspaceRoots on fork and resume.",
  channels: "Additional channels to subscribe new worker(s) to alongside 'main'.",
  skills: "Optional skill names (global or repo-scoped) to explicitly attach to new worker(s) on initial turn via SkillUserInput.",
  mcp_allowlist: "Restrict new worker(s) to these MCP servers or plugins on action='add'. Omit to inherit configured MCP servers, plugins, skills, and multi-agent features. Passing [] or a non-empty list restricts to that allowlist and also disables built-in multi-agent and skill descriptions (unless worker_keep_skill_descriptions=true). 'swarm' and 'swarm_direct' are always disabled for workers.",
  model: "Model ID override for this worker (omit to inherit parent/coordinator model).",
  model_provider: "Optional model provider identifier.",
  effort: "Reasoning mode from action=models for this model (e.g. high, xhigh, max, ultra, persistent). Omit on add to inherit, or specify inherit. On model, omission keeps the target setting.",
  speed: "Speed from action=models (standard, fast, ultrafast or a unique advertised multiplier such as 1.5x). Independent of effort. Omit on add to inherit. Faster tiers may increase usage."
} as const;

const swarmPlanSchema = z
  .object({
    goal: z
      .object({
        title: z.string().min(1).describe("Short top-level goal title for the swarm."),
        line: z.string().optional().describe("Optional one-line goal summary or scope boundary.")
      })
      .strict()
      .describe("Top-level swarm goal shown on the board."),
    tasks: z
      .record(z.string(), z.string())
      .optional()
      .describe("Map of { '<worker_name>': '<task description>' }. Keys MUST match worker logical names (or instance_ids) so Web UI completion tracks automatically from their [done] posts."),
    threads: z
      .array(
        z
          .object({
            id: z.string().min(1).describe("Unique workstream identifier."),
            title: z.string().min(1).describe("Workstream display title."),
            goal: z.string().optional().describe("Optional workstream goal."),
            tasks: z.array(z.string()).describe("Task keys from plan.tasks (matching worker logical names) belonging to this workstream.")
          })
          .strict()
      )
      .optional()
      .describe("Optional workstream groupings displayed on the swarm board.")
  })
  .strict();

const swarmAddMemberSchema = z
  .object({
    name: z.string().min(1).describe("Unique worker logical name (lowercase a-z0-9_- up to 24 chars; not reserved)."),
    brief: z.string().min(1).describe("Assignment brief posted publicly on the board for this worker."),
    fork: z.string().min(1).optional().describe(MEMBER_FIELD_DESC.fork),
    workspace: workspaceModeEnum.optional().describe(MEMBER_FIELD_DESC.workspace),
    sandbox: sandboxModeEnum.optional().describe(MEMBER_FIELD_DESC.sandbox),
    owned_paths: z.array(z.string().min(1)).optional().describe(MEMBER_FIELD_DESC.owned_paths),
    channels: z.array(z.string().min(1)).optional().describe(MEMBER_FIELD_DESC.channels),
    skills: z.array(z.string().min(1)).optional().describe(MEMBER_FIELD_DESC.skills),
    mcp_allowlist: z.array(z.string().min(1)).optional().describe(MEMBER_FIELD_DESC.mcp_allowlist),
    model: z.string().min(1).optional().describe(MEMBER_FIELD_DESC.model),
    model_provider: z.string().min(1).optional().describe(MEMBER_FIELD_DESC.model_provider),
    effort: settingId.optional().describe(MEMBER_FIELD_DESC.effort),
    speed: speedId.optional().describe(MEMBER_FIELD_DESC.speed)
  })
  .strict();

const swarmSchema = z
  .object({
    action: swarmActionEnum.describe("Operation to perform on the swarm."),
    workspace_path: z.string().trim().min(1).optional().describe("For bind only, by itself: any user-authorized local directory, absolute or relative to the original chat (including ../ and other drives). Isolate a primary Git checkout at HEAD, reuse a linked worktree, or bind a plain directory directly. Subdirectories and plain directories support inherit only."),
    repo_path: z.string().trim().min(1).optional().describe("For bind only: exact primary Git root anywhere, absolute or relative to the original chat. Create an isolated integration tree from HEAD unless worktree_path is supplied."),
    worktree_path: z.string().trim().min(1).optional().describe("For bind only: reuse an existing linked Git worktree anywhere, absolute or relative to the original chat. Optionally supply repo_path to verify its owner. Never the primary checkout."),
    resume_swarm_id: z.string().trim().min(1).optional().describe("For bind only: explicitly continue this chat's latest COMPLETED read-only review. Pass the exact swarm_id from status instead of starting a new team."),
    name: z.string().min(1).optional().describe("Target member logical name (or base prefix when n > 1 or tasks is set). Mutually exclusive with members/names."),
    names: z.array(z.string().min(1)).min(1).max(16).optional().describe("Batch list of target member names for action='merge' or action='kill' (1..16). Mutually exclusive with name."),
    members: z.array(swarmAddMemberSchema).min(1).max(16).optional().describe("Batch heterogeneous member specifications to spawn in one action='add' call (1..16). Mutually exclusive with name, n, and tasks."),
    all_workers: z.boolean().optional().describe("When action='kill', terminate all active workers (or caller's descendants if called by a worker). Mutually exclusive with name and names."),
    brief: z.string().optional().describe("Assignment brief posted publicly on the board for action='add'."),
    fork: z.string().min(1).optional().describe(MEMBER_FIELD_DESC.fork),
    workspace: workspaceModeEnum.optional().describe(MEMBER_FIELD_DESC.workspace),
    sandbox: sandboxModeEnum.optional().describe(MEMBER_FIELD_DESC.sandbox),
    owned_paths: z.array(z.string().min(1)).optional().describe(MEMBER_FIELD_DESC.owned_paths),
    n: z.number().int().min(1).max(16).optional().describe("Number of homogeneous copies (<name>-1..<name>-n) to spawn. Mutually exclusive with tasks."),
    tasks: z.array(z.string().min(1)).min(1).max(16).optional().describe("Per-worker task slices (<name>-1..<name>-k) combined with brief. Mutually exclusive with n."),
    channels: z.array(z.string().min(1)).optional().describe(MEMBER_FIELD_DESC.channels),
    skills: z.array(z.string().min(1)).optional().describe(MEMBER_FIELD_DESC.skills),
    mcp_allowlist: z.array(z.string().min(1)).optional().describe(MEMBER_FIELD_DESC.mcp_allowlist),
    model: z.string().min(1).optional().describe("Model ID for action='add', action='model', or optional hint on action='title'."),
    model_provider: z.string().min(1).optional().describe("Optional model provider identifier for action='add', action='model', or action='title'."),
    effort: settingId.optional().describe(MEMBER_FIELD_DESC.effort),
    speed: speedId.optional().describe(MEMBER_FIELD_DESC.speed),
    all: z.boolean().optional().describe("When action='models', include all accepted models instead of defaults."),
    cascade: z.boolean().optional().describe("When action='kill', recursively kill descendants spawned by target (default true)."),
    force: z.boolean().optional().describe("When action='kill', remove worktree/clone even if dirty or unmerged after snapshot archiving."),
    title: z.string().optional().describe("Swarm title for action='title' (coordinator only)."),
    plan: swarmPlanSchema.optional().describe("Optional structured swarm goal and task plan for action='title' (may be called again mid-swarm to update plan). Keys in plan.tasks and entries in plan.threads[].tasks MUST match worker logical names (e.g. {'parser': 'Build parser', 'verifier': 'Adversarial QA'}) so completion tracks automatically."),
    op: channelOpEnum.optional().describe("Channel sub-operation when action='channel'."),
    channel: z.string().min(1).optional().describe("Target channel name when action='channel'."),
    topic: z.string().optional().describe("Channel topic description when action='channel' and op='create'."),
    strategy: mergeStrategyEnum.optional().describe("Git merge strategy for action='merge' (default 'merge-no-ff')."),
    acceptance_cmd: z.string().optional().describe("Optional verification command executed once on the integrated target workspace after merging; rolls back cleanly on failure.")
  })
  .strict();

export const swarmToolInputSchema = swarmSchema
  .superRefine((val, ctx) => {
    if (val.action === "bind") {
      if (Boolean(val.workspace_path) === Boolean(val.repo_path || val.worktree_path) ||
          Object.keys(val).some(k => !["action", "workspace_path", "repo_path", "worktree_path", "resume_swarm_id"].includes(k))) {
        ctx.addIssue({ code: "custom", message: "Use workspace_path alone or repo_path and/or worktree_path for bind. No worker or merge options." });
      }
    } else if (val.workspace_path !== undefined || val.repo_path !== undefined || val.worktree_path !== undefined || val.resume_swarm_id !== undefined) {
      ctx.addIssue({ code: "custom", message: "workspace_path, repo_path, worktree_path and resume_swarm_id are only valid for bind." });
    }
    if (val.speed !== undefined && val.action !== "add" && val.action !== "model") {
      ctx.addIssue({code:"custom", path:["speed"], message:"Speed is only valid for add and model."});
    }
    if (val.n !== undefined && val.tasks !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["tasks"],
        message: "Parameters 'n' and 'tasks' are mutually exclusive."
      });
    }
    if (
      val.members !== undefined &&
      (val.name !== undefined || val.n !== undefined || val.tasks !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["members"],
        message: "Parameter 'members' is mutually exclusive with 'name', 'n', and 'tasks'."
      });
    }
    if (val.names !== undefined && val.name !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["names"],
        message: "Parameters 'names' and 'name' are mutually exclusive."
      });
    }
    if (
      val.all_workers === true &&
      (val.name !== undefined || val.names !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["all_workers"],
        message: "Parameter 'all_workers' is mutually exclusive with 'name' and 'names'."
      });
    }
  })
  .transform((val): SwarmToolInput => {
    const out: SwarmToolInput = { ...val };
    if (val.action === "add" && out.members === undefined && out.workspace === undefined) {
      out.workspace = "inherit";
    }
    if (val.action === "models" && out.all === undefined) {
      out.all = false;
    }
    if (val.action === "kill") {
      if (out.cascade === undefined) {
        out.cascade = true;
      }
      if (out.force === undefined) {
        out.force = false;
      }
    }
    if (val.action === "merge" && out.strategy === undefined) {
      out.strategy = "merge-no-ff";
    }
    return out;
  });

const postableMessageKindEnum = z.enum(["contract", "decision", "discovery", "question", "review", "blocker", "done"]);

const readableMessageKindEnum = z.enum([...postableMessageKindEnum.options, "brief", "control", "message"]);

const deliveryModeEnum = z.enum(["queue", "steer", "interrupt"]);

const messageArtifactSchema = z
  .object({
    kind: z.enum(["file", "commit", "diff", "screenshot", "log"]),
    path: z.string().optional(),
    commit: z.string().optional(),
    summary: z.string().optional(),
    additions: z.number().int().nonnegative().optional(),
    deletions: z.number().int().nonnegative().optional()
  })
  .strict();

export const postMessageInputSchema = z
  .object({
    text: z.string().min(1).max(32768).refine((text) => text.trim().length > 0, "Message text must contain non-whitespace characters.").describe("Message body. Close a blocker with a done post citing its #seq."),
    channel: z.string().min(1).optional().describe("Target channel name (defaults to caller's primary active channel or 'main')."),
    kind: postableMessageKindEnum.describe("Use contract, decision, discovery, question, review, blocker or done. Use done with a #seq reference to close a blocker."),
    artifacts: z.array(messageArtifactSchema).optional().describe("Optional structured file, commit, diff, screenshot, or log attachments."),
    delivery: deliveryModeEnum.default("queue").describe("Delivery mode for running recipients: 'queue' (default; required for peer worker messages), 'steer' (live mid-turn guidance; coordinator or parent-to-helper only), or 'interrupt' (coordinator or parent-to-helper only).")
  })
  .strict();

export const readBoardInputSchema = z
  .object({
    since: z.number().int().nonnegative().optional().describe("Exclusive lower bound: return oldest messages with seq > since. Omit to read most recent messages."),
    limit: z.number().int().min(1).max(200).default(20).describe("Maximum messages to return (default 20). Range queries enforce a 16 KB UTF-8 budget and return a note with the next since=X when truncated."),
    seqs: z.array(z.number().int().min(1)).min(1).max(50).optional().describe("Fetch exact message sequence numbers (always expands full brief text when matched)."),
    channel: z.string().min(1).optional().describe("Filter by channel name, or '*' for all channels."),
    kind: readableMessageKindEnum.optional().describe("Optional filter by message kind."),
    include_brief_bodies: z.boolean().default(false).describe("Include full brief text in range queries instead of compact headers (default false)."),
    status: z.boolean().default(false).describe("Return swarm roster and member cursor snapshot instead of messages (default false).")
  })
  .strict();

const swarmWaitUntilEnum = z.enum(["mention", "all_idle"]);

export const swarmWaitInputSchema = z
  .object({
    since: z.number().int().nonnegative().describe("Highest message sequence number already read by caller."),
    mentions_only: z.boolean().default(true).describe("Wake only on @<your-name>, @<group>, @#<subscribed-channel>, or @all (default true). Pass false to wake on any visible channel post."),
    wait_until: swarmWaitUntilEnum.default("mention").describe("Coordinator convergence mode (default 'mention'). Pass 'all_idle' to stay parked while other workers are still working and wake once all workers become idle (urgent [blocker], question, [quota], [stall], [compaction], and @user messages still wake immediately).")
  })
  .strict();

export function parseSwarmToolInput(raw: unknown): SwarmToolInput {
  return swarmToolInputSchema.parse(raw ?? {});
}

const webPostMessageInputSchema = postMessageInputSchema.extend({ kind: postableMessageKindEnum.optional() });

export function parseWebPostMessageInput(raw: unknown): PostMessageInput {
  return webPostMessageInputSchema.parse(raw);
}

export function parsePostMessageInput(raw: unknown): PostMessageInput {
  return postMessageInputSchema.parse(raw ?? {});
}

export function parseReadBoardInput(raw: unknown): ReadBoardInput {
  return readBoardInputSchema.parse(raw ?? {});
}

export function parseSwarmWaitInput(raw: unknown): SwarmWaitInput {
  return swarmWaitInputSchema.parse(raw ?? {});
}

const WORKER_SWARM_TOOL_DESCRIPTION =
  "Manage helper workers, channels, and models in the Codex swarm. Actions: status, models, add (spawn helpers when genuinely split into independent subtasks), model (self or helpers), kill (your helpers only; clean up before posting [done]), channel, merge (direct helpers only). 'title' is coordinator-only.";

export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  defineTool("swarm", "Manage the Codex swarm roster, channels, models, and workspaces. Actions: status, models, title, bind (coordinator only; workspace_path anywhere before add, or resume a completed review with resume_swarm_id), add, model, kill, channel, merge.", swarmSchema),
  defineTool("post_message", "Post a sequenced message to the shared swarm board. Use @<name>, @<groupPrefix>, @#<channel>, or @all to wake recipients. On Windows workspace_handoff failure, done was not posted. Resolve with the original worker and retry, or report a blocker.", postMessageInputSchema),
  defineTool("read_board", "Read sequenced messages from the shared swarm board in ascending #seq order, or inspect member cursor status. Range queries enforce a 16 KB UTF-8 budget and return a note with next since=X when truncated (seqs:[N] exact reads are untruncated). Member cursors advance only on contiguous, unfiltered reads.", readBoardInputSchema),
  defineTool("swarm_wait", "Coordinator async wait for new board messages after the highest seq you have read (supports wait_until='all_idle' convergence with progress heartbeats). When calling via an outer code_mode/exec wrapper, pass a long yield_time_ms (e.g. 60000) to the outer wrapper—NEVER pass yield_time_ms inside swarm_wait arguments (strict schema rejects unknown keys)—and never micro-poll with 1000ms. Workers park automatically when their turn ends and do not need swarm_wait.", swarmWaitInputSchema)
];

export const WORKER_MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = MCP_TOOL_DEFINITIONS
  .filter((tool) => tool.name !== "swarm_wait")
  .map((tool) =>
    tool.name === "swarm"
      ? defineTool("swarm", WORKER_SWARM_TOOL_DESCRIPTION, swarmSchema.omit({ workspace_path: true, repo_path: true, worktree_path: true, resume_swarm_id: true }).extend({
          action: swarmActionEnum.exclude(["bind"]).describe("Operation to perform on the swarm.")
        }))
      : tool
  );

function defineTool(name: McpToolDefinition["name"], description: string, schema: z.ZodType): McpToolDefinition {
  const { $schema, ...inputSchema } = z.toJSONSchema(schema, { io: "input", target: "draft-7" });
  return { name, description, inputSchema: inputSchema as McpToolDefinition["inputSchema"] };
}
