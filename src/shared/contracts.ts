import type { DynamicToolCallParams, DynamicToolCallResponse, ServerNotification } from "../protocol/types.js";

export type SwarmErrorCode =
  | "INVALID_NAME"
  | "NAME_ALREADY_ACTIVE"
  | "MEMBER_NOT_FOUND"
  | "MEMBER_KILLED"
  | "MEMBER_NOT_IDLE"
  | "PERMISSION_DENIED"
  | "CHANNEL_NOT_FOUND"
  | "CHANNEL_ARCHIVED"
  | "CHANNEL_IMMUTABLE"
  | "INVALID_CHANNEL_MENTION"
  | "OWNED_PATHS_CONFLICT"
  | "INVALID_OWNED_PATHS"
  | "DIRTY_WORKTREE_GUARD"
  | "ACCEPTANCE_CMD_FAILED"
  | "MERGE_CONFLICT"
  | "FORK_SOURCE_NO_COMPLETED_TURN"
  | "COORDINATOR_THREAD_UNRESOLVED"
  | "QUOTA_EXHAUSTED"
  | "APP_SERVER_RPC_ERROR";

export type SwarmAction =
  | "status"
  | "bind"
  | "models"
  | "add"
  | "model"
  | "kill"
  | "title"
  | "channel"
  | "merge";

export type SwarmStatus = "ACTIVE" | "COMPLETED" | "ARCHIVED";
export type MemberRole = "coordinator" | "worker";
export type CallerRole = "coordinator" | "worker" | "user";
export type MemberPhase = "RUNNING" | "KILLED";
export type MemberRunState = "waiting" | "working" | "stopped" | "killed";
export type WakeMode = "mentions" | "anything";
export type WorkspaceMode = "inherit" | "share" | "branch";
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";
// The app-server catalog, not a client-side enum, defines the available levels.
export type EffortLevel = string;
export interface SpeedOption {
  speed: string;
  service_tier: string;
  description: string;
  multiplier: number | null;
}
export interface SettingsReceipt {
  status: "verified" | "applied" | "unverified";
  source: string;
  requested: { model: string; effort: string | null; service_tier: string | null };
  observed?: { model?: string; effort?: string | null; service_tier?: string };
}
export interface WorkerSettingsView {
  speed?: string | null;
  speed_multiplier?: number | null;
  service_tier?: string | null;
  settings?: SettingsReceipt;
}

export type PostableMessageKind = "contract" | "decision" | "discovery" | "question" | "review" | "blocker" | "done";
export type MessageKind = PostableMessageKind | "brief" | "control" | "message";
export type DeliveryMode = "queue" | "steer" | "interrupt";
export type ChannelOp = "create" | "subscribe" | "unsubscribe" | "archive" | "list";
export type MergeStrategy = "fast-forward" | "merge-no-ff" | "cherry-pick" | "squash";

export type MonitorAlertKind =
  | "unaddressed_post"
  | "unanswered_mention"
  | "quota_failed"
  | "dependency_cycle"
  | "idle_unfinished"
  | "compaction";

export type CallerContext =
  | {
      role: "worker";
      swarmId: string;
      instanceId: string;
      logicalName: string;
      generation: number;
      parentInstanceId: string;
    }
  | {
      role: "coordinator";
      bridgeSessionId: string;
      useThreadWorkspace?: boolean;
      codexThreadId: string | null;
      cwd: string;
      swarmId?: string;
    }
  | {
      role: "user";
      swarmId: string;
      cwd: string;
    };

export interface SwarmPlan {
  goal: { title: string; line?: string };
  tasks?: Record<string, string>;
  threads?: Array<{ id: string; title: string; goal?: string; tasks: string[] }>;
}

export interface GitWorkspaceBinding {
  /** Older receipts have no discriminator. */
  kind?: "git";
  repo_path: string;
  workspace_path: string;
  /** Present only if a subdirectory, not the whole Git tree, was selected. */
  checkout_path?: string;
  directory_id?: string;
  git_branch: string;
  base_commit: string;
}

export interface DirectoryBinding {
  kind: "directory";
  workspace_path: string;
  directory_id: string;
  repo_path?: never;
  git_branch?: never;
  base_commit?: never;
  checkout_path?: never;
}

export type WorkspaceBinding = GitWorkspaceBinding | DirectoryBinding;

export interface SwarmRecord {
  swarmId: string;
  /** Original chat directory, independent of the checkout used for development. */
  cwd: string;
  repoRoot: string | null;
  binding?: WorkspaceBinding;
  pendingBinding?: GitWorkspaceBinding;
  title: string;
  status: SwarmStatus;
  coordinatorThreadId: string | null;
  workerTemplateThreadId?: string | null;
  bridgeSessionId: string | null;
  headSeq: number;
  plan: SwarmPlan | null;
  boardUrl?: string | null;
  ownerPid?: number | null;
  uiToken?: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ChannelRecord {
  swarmId: string;
  channelName: string;
  topic: string;
  createdBy: string;
  archived: boolean;
  createdAtSeq: number;
  archivedAtSeq: number | null;
  subscriberCount: number;
}

export interface ChannelEventRecord {
  eventId: number;
  swarmId: string;
  atSeq: number;
  op: Exclude<ChannelOp, "list">;
  channelName: string;
  actorInstanceId: string;
  targetInstanceId: string | null;
  topic: string | null;
  createdAtMs: number;
}

export interface MemberRecord {
  swarmId: string;
  instanceId: string;
  logicalName: string;
  generation: number;
  isCurrentAlias: boolean;
  role: MemberRole;
  parentInstanceId: string | null;
  threadId: string | null;
  phase: MemberPhase;
  runState: MemberRunState;
  activeTurnId: string | null;
  lastCompletedTurnId: string | null;
  wakeMode: WakeMode;
  waitSince: number;
  lastReadSeq: number;
  lastDeliveredSeq: number;
  lastPostSeq: number | null;
  lastPostAtMs: number | null;
  model: string;
  modelProvider: string | null;
  effort: EffortLevel | null;
  serviceTier?: string | null;
  speedMultiplier?: number | null;
  sandboxMode: SandboxMode;
  workspaceMode: WorkspaceMode;
  workspacePath: string;
  gitBranch: string | null;
  archiveRef: string | null;
  ownedPaths: string[];
  channels: string[];
  skills: string[];
  mcpAllowlist?: string[];
  compactionCount: number;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  idleSinceMs: number | null;
  joinedAfterSeq?: number;
  leftAfterSeq?: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface MessageArtifact {
  kind: "file" | "commit" | "diff" | "screenshot" | "log";
  path?: string;
  commit?: string;
  summary?: string;
  additions?: number;
  deletions?: number;
}

export interface MessageMentionRecord {
  targetInstanceId: string;
  mentionToken: string;
}

export interface BoardMessageRecord {
  swarmId: string;
  seq: number;
  channel: string;
  senderInstanceId: string;
  senderName: string;
  kind: MessageKind;
  bodyText: string;
  fullBriefText: string | null;
  briefCharCount: number | null;
  artifacts: MessageArtifact[];
  deliveryMode: DeliveryMode;
  mentions: MessageMentionRecord[];
  createdAtMs: number;
}

export interface BoardMessageView {
  seq: number;
  agent: string;
  instance_id: string;
  channel: string;
  kind: MessageKind;
  text: string;
  artifacts: MessageArtifact[];
  delivery: DeliveryMode;
  time: string;
  brief_char_count?: number;
  /** Web snapshots and events only: recipients resolved at post time. */
  target_ids?: string[];
}

export interface MonitorAlertRecord {
  swarmId: string;
  fingerprint: string;
  alertKind: MonitorAlertKind;
  strikeCount: number;
  firstSeenMs: number;
  lastAlertedMs: number;
  lastHeadSeq: number;
  resolvedAtMs?: number | null;
}

export interface SwarmAddMemberSpec {
  name: string;
  brief: string;
  fork?: string;
  workspace?: WorkspaceMode;
  sandbox?: SandboxMode;
  owned_paths?: string[];
  channels?: string[];
  skills?: string[];
  mcp_allowlist?: string[];
  model?: string;
  model_provider?: string;
  effort?: EffortLevel;
  speed?: string;
}

export interface WorkspaceSelection {
  workspace_path?: string;
  repo_path?: string;
  worktree_path?: string;
}

export interface SwarmToolInput extends WorkspaceSelection {
  action: SwarmAction;
  resume_swarm_id?: string;
  name?: string;
  names?: string[];
  members?: SwarmAddMemberSpec[];
  all_workers?: boolean;
  brief?: string;
  fork?: string;
  workspace?: WorkspaceMode;
  sandbox?: SandboxMode;
  owned_paths?: string[];
  n?: number;
  tasks?: string[];
  channels?: string[];
  skills?: string[];
  mcp_allowlist?: string[];
  model?: string;
  model_provider?: string;
  effort?: EffortLevel;
  speed?: string;
  all?: boolean;
  cascade?: boolean;
  force?: boolean;
  title?: string;
  plan?: SwarmPlan;
  op?: ChannelOp;
  channel?: string;
  topic?: string;
  strategy?: MergeStrategy;
  acceptance_cmd?: string;
}

export interface SwarmChannelStatusView {
  name: string;
  topic: string;
  archived: boolean;
  subscriber_count: number;
}

export type ChannelView = SwarmChannelStatusView;

export interface SwarmMemberStatusView extends WorkerSettingsView {
  windows_sandbox_request?: "mxc" | "host";
  instance_id: string;
  name: string;
  generation: number;
  role: MemberRole;
  parent: string | null;
  model: string;
  model_provider: string | null;
  effort: EffortLevel | null;
  state: MemberRunState;
  sandbox: SandboxMode;
  workspace_mode: WorkspaceMode;
  workspace_path: string;
  owned_paths: string[];
  channels: string[];
  compaction_count: number;
  last_read_seq: number;
  last_post_seq: number | null;
  last_error_code: string | null;
  last_error_message?: string | null;
  last_delivered_seq?: number;
  git_branch?: string | null;
  skills?: string[];
  thread_id?: string | null;
  active_turn_started_at_ms?: number | null;
  last_done_seq?: number | null;
  wake_mode?: WakeMode;
  wait_since?: number;
  /** Web replay boundaries. Timestamps are fallbacks for pre-history records. */
  joined_after_seq?: number;
  left_after_seq?: number;
  created_at_ms?: number;
  last_updated_at_ms?: number;
}

export interface SwarmStatusOutput {
  swarm_id: string;
  swarm_status?: SwarmStatus;
  binding?: WorkspaceBinding;
  title: string;
  board_url: string;
  head_seq: number;
  channels: SwarmChannelStatusView[];
  members: SwarmMemberStatusView[];
}

export interface SwarmModelsOutput {
  current_model: string;
  models: Array<{
    id: string;
    display_name: string;
    default_effort: string;
    supported_efforts: string[];
    speeds: SpeedOption[];
    default_speed: string;
    is_default: boolean;
  }>;
  rate_limits: {
    primary_used_pct: number | null;
    secondary_used_pct: number | null;
    resets_at: number | null;
    spend_control_reached: boolean | null;
  } | null;
}

export interface SwarmAddedMemberView extends WorkerSettingsView {
  windows_sandbox_request?: "mxc" | "host";
  instance_id: string;
  name: string;
  generation: number;
  thread_id: string;
  model: string;
  effort: EffortLevel | null;
  sandbox: SandboxMode;
  workspace_mode: WorkspaceMode;
  workspace_path: string;
  brief_seq: number;
}

export interface SwarmAddOutput {
  status: "added";
  swarm_id: string;
  board_url: string;
  added: SwarmAddedMemberView[];
}

export interface SwarmModelUpdateOutput extends WorkerSettingsView {
  status: "model_updated";
  instance_id: string;
  name: string;
  previous_model: string;
  applied_model: string;
  effort: EffortLevel | null;
  auto_resumed: boolean;
}

export interface SwarmKillOutput {
  status: "killed";
  killed: Array<{
    instance_id: string;
    name: string;
    archive_ref: string | null;
    workspace_removed: boolean;
  }>;
}

export interface SwarmTitleOutput {
  status: "titled";
  swarm_id: string;
  title: string;
  board_url: string;
  plan_updated: boolean;
}

export interface SwarmChannelOutput {
  status: "ok";
  op: ChannelOp;
  channel: string | null;
  control_seq: number | null;
  channels?: SwarmChannelStatusView[];
}

export interface SwarmMergedEntryView {
  name: string;
  instance_id: string;
  source_branch: string;
  merged_commit_sha: string;
}

export interface SwarmMergeOutput {
  status: "merged";
  name: string;
  instance_id: string;
  strategy: MergeStrategy;
  source_branch: string;
  target_cwd: string;
  merged_commit_sha: string;
  changed_files: string[];
  acceptance_exit_code: number | null;
  merged: SwarmMergedEntryView[];
}

export type SwarmBindOutput = WorkspaceBinding & {
  status: "bound";
  swarm_id: string;
};

export type SwarmToolOutput =
  | SwarmStatusOutput
  | SwarmBindOutput
  | SwarmModelsOutput
  | SwarmAddOutput
  | SwarmModelUpdateOutput
  | SwarmKillOutput
  | SwarmTitleOutput
  | SwarmChannelOutput
  | SwarmMergeOutput;

export interface PostMessageInput {
  text: string;
  channel?: string;
  kind?: PostableMessageKind;
  artifacts?: MessageArtifact[];
  delivery?: DeliveryMode;
}

export interface PostMessageUnreadMentionView {
  seq: number;
  channel: string;
  kind: MessageKind;
  sender: string;
  text: string;
}

export interface PostMessageOutput {
  status: "posted";
  seq: number;
  channel: string;
  kind: MessageKind;
  woken_targets: string[];
  steered_targets: string[];
  interrupted_targets: string[];
  queued_targets: string[];
  unread_mentions?: PostMessageUnreadMentionView[];
  warning?: string;
}

export interface ReadBoardInput {
  since?: number;
  limit?: number;
  seqs?: number[];
  channel?: string;
  kind?: MessageKind;
  include_brief_bodies?: boolean;
  status?: boolean;
}

export interface ReadBoardMessagesOutput {
  pinned: PinnedBoardMessage[];
  swarm_id: string;
  head_seq: number;
  messages: BoardMessageView[];
  note?: string;
}

export interface PinnedBoardMessage {
  seq: number;
  agent: string;
  channel: string;
  kind: "contract" | "blocker";
  summary: string;
}

export type ReadBoardOutput = ReadBoardMessagesOutput | SwarmStatusOutput;

export type SwarmWaitUntil = "mention" | "all_idle";

export interface SwarmWaitInput {
  since: number;
  mentions_only?: boolean;
  wait_until?: SwarmWaitUntil;
}

export interface SwarmWaitWokenOutput {
  status: "woken";
  head_seq: number;
  messages: BoardMessageView[];
  working_members?: string[];
  waiting_members?: string[];
  stopped_members?: string[];
  other_unread_seqs?: number[];
}

export interface SwarmWaitParkedOutput {
  status: "parked";
  wait_since: number;
  wake_mode: WakeMode;
  directive: string;
}

export interface SwarmWaitLeaseRenewOutput {
  status: "lease_renew_needed";
  head_seq: number;
  working_members: string[];
  note: string;
}

export type SwarmWaitOutput =
  | SwarmWaitWokenOutput
  | SwarmWaitParkedOutput
  | SwarmWaitLeaseRenewOutput;

export type ProgressReporter = (progress: {
  message: string;
  current?: number;
  total?: number;
}) => void;

export interface SwarmSnapshot {
  swarm: SwarmRecord;
  status: SwarmStatusOutput;
  recentMessages: BoardMessageView[];
  plan: SwarmPlan | null;
  swarmStatus?: SwarmStatus;
  cwd?: string;
  hasMoreMessages?: boolean;
  latestTurnDiffs?: Record<string, string>;
  completedMembers?: Record<string, number>;
}

export type SwarmSseEvent =
  | {
      type: "snapshot";
      swarmId: string;
      status: SwarmStatusOutput;
      recentMessages: BoardMessageView[];
      plan: SwarmPlan | null;
      swarmStatus?: SwarmStatus;
      cwd?: string;
      hasMoreMessages?: boolean;
      latestTurnDiffs?: Record<string, string>;
      completedMembers?: Record<string, number>;
    }
  | {
      type: "message_posted";
      swarmId: string;
      message: BoardMessageView;
    }
  | {
      type: "member_updated";
      swarmId: string;
      member: SwarmMemberStatusView;
    }
  | {
      type: "channels_updated";
      swarmId: string;
      channels: SwarmChannelStatusView[];
    }
  | {
      type: "agent_delta";
      swarmId: string;
      instanceId: string;
      name: string;
      turnId: string;
      delta: string;
    }
  | {
      type: "turn_diff";
      swarmId: string;
      instanceId: string;
      name: string;
      turnId: string;
      diff: string;
    }
  | {
      type: "plan_updated";
      swarmId: string;
      title: string;
      plan: SwarmPlan | null;
    };

export type SwarmEvent = SwarmSseEvent;

export interface IAppServerClient {
  start(): Promise<void>;
  close(): Promise<void>;
  isConnected(): boolean;
  request<TResponse = unknown>(method: string, params?: unknown): Promise<TResponse>;
  onDynamicToolCall?(handler: (call: DynamicToolCallParams) => Promise<DynamicToolCallResponse>): void;
  onFileChangeApproval?(
    handler: (info: { threadId: string; paths: string[] }) => Promise<"accept" | "decline">
  ): void;
  onNotification(handler: (notification: ServerNotification) => void): () => void;
  onUnexpectedExit(
    handler: (code: number | null, signal: NodeJS.Signals | null) => void
  ): () => void;
  onBlockedInteractiveRequest(
    handler: (info: { threadId: string; method: string }) => void
  ): () => void;
}

export interface IAuthTokenService {
  getUiToken(): string;
  verifyUiToken(candidate: string | undefined): boolean;
}

export interface IMentionRouter {
  extractMentionTokens(text: string): {
    names: string[];
    channels: string[];
    all: boolean;
  };
  resolveRecipients(params: {
    swarmId: string;
    senderInstanceId: string;
    channel: string;
    text: string;
  }): Array<{ member: MemberRecord; mentionToken: string }>;
  canMemberSeeMessage(params: {
    swarmId: string;
    instanceId: string;
    role: CallerRole;
    message: BoardMessageRecord;
  }): boolean;
}

export interface IWorkspaceManager {
  detectGitRepoRoot(cwd: string): Promise<string | null>;
  /** Resolve an existing binding without retargeting it, or prepare the first one. */
  resolveBinding?(swarm: SwarmRecord, selection: WorkspaceSelection | string, worktreePath?: string): Promise<WorkspaceBinding>;
  prepareWorkspace(params: {
    swarmId: string;
    baseCwd: string;
    repoRoot: string | null;
    logicalName: string;
    generation: number;
    mode: WorkspaceMode;
    ownedPaths: string[];
  }): Promise<{ workspacePath: string; gitBranch: string | null }>;
  auditOwnedPathsDiff(params: {
    workspacePath: string;
    ownedPaths: string[];
  }): Promise<{ outOfBoundsFiles: string[] }>;
  listDirtyFiles?(workspacePath: string): Promise<string[]>;
  preflightHandoff?(member: MemberRecord): Promise<void>;
  inspectAndArchiveBeforeKill(params: {
    swarmId: string;
    repoRoot: string | null;
    instanceId: string;
    logicalName: string;
    generation: number;
    mode: WorkspaceMode;
    workspacePath: string;
    gitBranch: string | null;
    force: boolean;
  }): Promise<{
    dirtyFiles: string[];
    unmergedCount: number;
    archiveRef: string | null;
    workspaceRemoved: boolean;
  }>;
  mergeWorkspace(params: {
    swarmId: string;
    repoRoot: string;
    targetCwd: string;
    sourceWorkspacePath: string;
    sourceBranch: string;
    instanceId: string;
    logicalName: string;
    strategy: MergeStrategy;
    acceptanceCmd?: string;
  }): Promise<{
    mergedCommitSha: string;
    changedFiles: string[];
    acceptanceExitCode: number | null;
  }>;
  mergeWorkspacesBatch(params: {
    swarmId: string;
    repoRoot: string;
    targetCwd: string;
    targets: Array<{
      sourceWorkspacePath: string;
      sourceBranch: string;
      instanceId: string;
      logicalName: string;
    }>;
    strategy: MergeStrategy;
    acceptanceCmd?: string;
  }): Promise<{
    mergedCommitSha: string;
    changedFiles: string[];
    acceptanceExitCode: number | null;
    merged: Array<{
      name: string;
      instanceId: string;
      sourceBranch: string;
      mergedCommitSha: string;
    }>;
  }>;
  preflightSwarmCleanup?(swarmId: string, repoRoot: string | null, registry?: string): Promise<void>;
  cleanupSwarmWorkspaces(swarmId: string, repoRoot: string | null, registry?: string): Promise<void>;
}

export interface IDeterministicMonitor {
  setCoordinatorWaiting?(swarmId: string, inWait: boolean): void;
  recordCoordinatorActivity?(swarmId: string, nowMs?: number): void;
  start(): void;
  stop(): void;
  runScanOnce(nowMs?: number): Promise<void>;
  onThreadCompacted(threadId: string): Promise<void>;
  onTurnFailedQuota(
    member: MemberRecord,
    errorCode: string,
    errorMessage: string
  ): Promise<void>;
}

export interface ILifecycleManager extends ISwarmOrchestrator {}

export interface ISwarmOrchestrator {
  getBoardUrl(swarmId: string): string;
  handleSwarmTool(caller: CallerContext, input: SwarmToolInput): Promise<SwarmToolOutput>;
  handlePostMessage(
    caller: CallerContext,
    input: PostMessageInput
  ): Promise<PostMessageOutput>;
  handleReadBoard(caller: CallerContext, input: ReadBoardInput): Promise<ReadBoardOutput>;
  handleSwarmWait(
    caller: CallerContext,
    input: SwarmWaitInput,
    onProgress?: ProgressReporter,
    abortSignal?: AbortSignal
  ): Promise<SwarmWaitOutput>;
  listSwarms(includeArchived?: boolean): SwarmRecord[];
  getSwarmSnapshot(swarmId: string): SwarmSnapshot;
  listMessagesBefore?(swarmId: string, beforeSeq: number, limit: number): BoardMessageView[];
  getFullBrief(swarmId: string, seq: number): string | null;
  getAllowedRootsForSwarm(swarmId: string): string[];
  cleanSwarm(
    swarmId: string,
    force?: boolean
  ): Promise<{ deletedThreads: number; swarmId: string }>;
  onSseEvent(listener: (event: SwarmSseEvent) => void): () => void;
  shutdown(): Promise<void>;
}

export interface TuiWatchOptions {
  daemonUrl: string;
  uiToken: string;
  swarmId: string;
  signal?: AbortSignal;
  output?: NodeJS.WritableStream;
}
