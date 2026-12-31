export type RequestId = number | string;

export type ThreadSourceKind =
  | "cli"
  | "vscode"
  | "exec"
  | "appServer"
  | "subAgent"
  | "subAgentReview"
  | "subAgentCompact"
  | "subAgentThreadSpawn"
  | "subAgentOther"
  | "unknown";

export interface ThreadTurnItem {
  type?: string;
  text?: string;
  content?: Array<{ type?: string; text?: string }>;
}

export interface ThreadTurnSummary {
  id: string;
  status: string;
  items?: ThreadTurnItem[];
}

export interface ThreadTurnsListResponse {
  data?: ThreadTurnSummary[];
}

export interface InitializeParams {
  clientInfo: { name: string; title: string; version: string };
  capabilities: { experimentalApi: boolean; requestAttestation: boolean };
}

export interface ConfigReadResponse {
  config: {
    mcp_servers?: Record<string, unknown>;
    plugins?: Record<string, unknown>;
    worker_mcp_allowlist?: string[];
    worker_keep_skill_descriptions?: boolean;
    shell_environment_policy?: { set?: Record<string, string> };
    windows?: { sandbox?: string };
    model_reasoning_effort?: string | null;
    service_tier?: string | null;
  };
}

export interface SkillMetadataEntry {
  name: string;
  path: string;
  scope?: string;
  description?: string;
}

export interface SkillsListResponse {
  data: Array<{
    cwd?: string;
    skills: SkillMetadataEntry[];
  }>;
}

export interface DynamicToolSpec {
  type: "function";
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface DynamicToolCallParams {
  threadId: string;
  turnId: string;
  callId: string;
  namespace: string | null;
  tool: string;
  arguments: unknown;
}

export interface DynamicToolCallResponse {
  success: boolean;
  contentItems: Array<{ type: "inputText"; text: string }>;
}

type Turn = {
  id: string;
  status: "inProgress" | "completed" | "interrupted" | "failed";
  error?: { codexErrorInfo?: unknown; message: string } | null;
};

type ThreadItem = {
  type: "fileChange";
  status: "inProgress" | "completed" | "failed" | "declined";
  changes: Array<{ path: string; kind?: { type: "add" | "delete" | "update"; move_path?: string | null } }>;
};

export type ServerNotification =
  | { method: "thread/settings/updated"; params: { threadId: string; threadSettings: {
      model: string; effort: string | null; serviceTier: string | null;
    } } }
  | { method: "turn/started" | "turn/completed"; params: { threadId: string; turn: Turn } }
  | { method: "item/completed"; params: { threadId: string; turnId?: string; item: ThreadItem } }
  | { method: "item/agentMessage/delta"; params: { threadId: string; turnId: string; delta: string } }
  | { method: "turn/diff/updated"; params: { threadId: string; turnId: string; diff: string } }
  | { method: "thread/compacted"; params: { threadId: string } };
