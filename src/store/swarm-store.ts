import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  ARCHIVE_DAYS,
  BRIEF_SUMMARY_MAX_CHARS,
  COORDINATOR_INSTANCE_ID,
  COORDINATOR_LOGICAL_NAME,
  MAIN_CHANNEL_NAME,
  validateChannelName,
  validateLogicalMemberName
} from "../shared/constants.js";
import type {
  BoardMessageRecord,
  BoardMessageView,
  CallerContext,
  CallerRole,
  ChannelEventRecord,
  ChannelRecord,
  DeliveryMode,
  EffortLevel,
  GitWorkspaceBinding,
  MemberRecord,
  MemberRole,
  MemberRunState,
  MessageArtifact,
  MessageKind,
  MessageMentionRecord,
  MonitorAlertKind,
  MonitorAlertRecord,
  SandboxMode,
  SwarmPlan,
  SwarmRecord,
  SwarmStatus,
  WorkspaceBinding,
  WorkspaceMode
} from "../shared/contracts.js";
import { SwarmError } from "../shared/errors.js";
import { ALLOWED_FRAME_EXTENSIONS, boundGitRoot, normalizeOwnedPattern } from "../shared/paths.js";

type ChannelActor = {
  swarmId: string;
  channelName: string;
  actorInstanceId: string;
  actorName: string;
  nowMs?: number;
};

type MessageInput = {
  swarmId: string;
  channelName?: string;
  senderInstanceId: string;
  senderName: string;
  kind: MessageKind;
  text: string;
  briefTargetName?: string;
  artifacts?: MessageArtifact[];
  deliveryMode?: DeliveryMode;
  mentions?: MessageMentionRecord[];
  nowMs?: number;
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS swarms (
  swarm_id TEXT PRIMARY KEY,
  cwd TEXT NOT NULL,
  repo_root TEXT,
  binding_json TEXT,
  pending_binding_json TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  coordinator_thread_id TEXT,
  worker_template_thread_id TEXT,
  bridge_session_id TEXT,
  head_seq INTEGER NOT NULL DEFAULT 0,
  plan_json TEXT,
  board_url TEXT,
  ui_token TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS storage_protection (
  swarm_id TEXT PRIMARY KEY REFERENCES swarms(swarm_id) ON DELETE CASCADE,
  until_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS storage_policy (
  library TEXT PRIMARY KEY,
  idle_days INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  swarm_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  logical_name TEXT NOT NULL,
  generation INTEGER NOT NULL,
  is_current_alias INTEGER NOT NULL DEFAULT 1,
  role TEXT NOT NULL,
  parent_instance_id TEXT,
  thread_id TEXT,
  phase TEXT NOT NULL DEFAULT 'RUNNING',
  run_state TEXT NOT NULL,
  active_turn_id TEXT,
  last_completed_turn_id TEXT,
  wake_mode TEXT NOT NULL DEFAULT 'mentions',
  wait_since INTEGER NOT NULL DEFAULT 0,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  last_delivered_seq INTEGER NOT NULL DEFAULT 0,
  last_post_seq INTEGER,
  last_post_at_ms INTEGER,
  model TEXT NOT NULL,
  model_provider TEXT,
  effort TEXT,
  service_tier TEXT,
  speed_multiplier REAL,
  sandbox_mode TEXT NOT NULL,
  workspace_mode TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  git_branch TEXT,
  archive_ref TEXT,
  owned_paths_json TEXT NOT NULL DEFAULT '[]',
  channels_json TEXT NOT NULL DEFAULT '["main"]',
  skills_json TEXT NOT NULL DEFAULT '[]',
  mcp_allowlist_json TEXT,
  compaction_count INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  last_error_message TEXT,
  idle_since_ms INTEGER,
  joined_after_seq INTEGER,
  left_after_seq INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (swarm_id, instance_id)
);
CREATE INDEX IF NOT EXISTS idx_members_thread ON members(thread_id);
CREATE INDEX IF NOT EXISTS idx_members_swarm_phase ON members(swarm_id, phase);

CREATE TABLE IF NOT EXISTS channels (
  swarm_id TEXT NOT NULL,
  channel_name TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at_seq INTEGER NOT NULL DEFAULT 0,
  archived_at_seq INTEGER,
  PRIMARY KEY (swarm_id, channel_name)
);

CREATE TABLE IF NOT EXISTS channel_events (
  swarm_id TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  at_seq INTEGER NOT NULL,
  op TEXT NOT NULL,
  channel_name TEXT NOT NULL,
  actor_instance_id TEXT NOT NULL,
  target_instance_id TEXT,
  topic TEXT,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (swarm_id, event_id)
);

CREATE TABLE IF NOT EXISTS messages (
  swarm_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  channel TEXT NOT NULL,
  sender_instance_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  body_text TEXT NOT NULL,
  full_brief_text TEXT,
  brief_char_count INTEGER,
  artifacts_json TEXT NOT NULL DEFAULT '[]',
  delivery_mode TEXT NOT NULL DEFAULT 'queue',
  mentions_json TEXT NOT NULL DEFAULT '[]',
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (swarm_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_messages_kind ON messages(swarm_id, kind, seq);
CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(swarm_id, channel, seq);

CREATE TABLE IF NOT EXISTS monitor_alerts (
  swarm_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  alert_kind TEXT NOT NULL,
  strike_count INTEGER NOT NULL,
  first_seen_ms INTEGER NOT NULL,
  last_alerted_ms INTEGER NOT NULL,
  last_head_seq INTEGER NOT NULL,
  resolved_at_ms INTEGER,
  PRIMARY KEY (swarm_id, fingerprint)
);
`;

type SqlRow = Record<string, unknown>;

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToSwarm(r: SqlRow): SwarmRecord {
  return {
    swarmId: String(r.swarm_id),
    cwd: String(r.cwd),
    repoRoot: (r.repo_root as string | null) ?? null,
    ...(r.binding_json ? { binding: JSON.parse(String(r.binding_json)) as WorkspaceBinding } : {}),
    ...(r.pending_binding_json ? { pendingBinding: JSON.parse(String(r.pending_binding_json)) as GitWorkspaceBinding } : {}),
    title: String(r.title),
    status: r.status as SwarmStatus,
    coordinatorThreadId: (r.coordinator_thread_id as string | null) ?? null,
    workerTemplateThreadId: (r.worker_template_thread_id as string | null) ?? null,
    bridgeSessionId: (r.bridge_session_id as string | null) ?? null,
    headSeq: Number(r.head_seq),
    plan: parseJson<SwarmPlan | null>(r.plan_json, null),
    ownerPid: (r.owner_pid as number | null) ?? null,
    boardUrl: (r.board_url as string | null) ?? null,
    uiToken: (r.ui_token as string | null) ?? null,
    createdAtMs: Number(r.created_at_ms),
    updatedAtMs: Number(r.updated_at_ms)
  };
}

function rowToMember(r: SqlRow): MemberRecord {
  return {
    swarmId: String(r.swarm_id),
    instanceId: String(r.instance_id),
    logicalName: String(r.logical_name),
    generation: Number(r.generation),
    isCurrentAlias: Boolean(r.is_current_alias),
    role: r.role as MemberRole,
    parentInstanceId: (r.parent_instance_id as string | null) ?? null,
    threadId: (r.thread_id as string | null) ?? null,
    phase: r.phase as MemberRecord["phase"],
    runState: r.run_state as MemberRunState,
    activeTurnId: (r.active_turn_id as string | null) ?? null,
    lastCompletedTurnId: (r.last_completed_turn_id as string | null) ?? null,
    wakeMode: r.wake_mode as MemberRecord["wakeMode"],
    waitSince: Number(r.wait_since),
    lastReadSeq: Number(r.last_read_seq),
    lastDeliveredSeq: Number(r.last_delivered_seq),
    lastPostSeq: r.last_post_seq == null ? null : Number(r.last_post_seq),
    lastPostAtMs: r.last_post_at_ms == null ? null : Number(r.last_post_at_ms),
    model: String(r.model),
    modelProvider: (r.model_provider as string | null) ?? null,
    effort: (r.effort as EffortLevel | null) ?? null,
    serviceTier: (r.service_tier as string | null) ?? null,
    speedMultiplier: r.speed_multiplier == null ? null : Number(r.speed_multiplier),
    sandboxMode: r.sandbox_mode as SandboxMode,
    workspaceMode: r.workspace_mode as WorkspaceMode,
    workspacePath: String(r.workspace_path),
    gitBranch: (r.git_branch as string | null) ?? null,
    archiveRef: (r.archive_ref as string | null) ?? null,
    ownedPaths: parseJson<string[]>(r.owned_paths_json, []),
    channels: parseJson<string[]>(r.channels_json, [MAIN_CHANNEL_NAME]),
    skills: parseJson<string[]>(r.skills_json, []),
    mcpAllowlist: r.mcp_allowlist_json == null ? undefined : parseJson<string[]>(r.mcp_allowlist_json, []),
    compactionCount: Number(r.compaction_count),
    lastErrorCode: (r.last_error_code as string | null) ?? null,
    lastErrorMessage: (r.last_error_message as string | null) ?? null,
    idleSinceMs: r.idle_since_ms == null ? null : Number(r.idle_since_ms),
    joinedAfterSeq: r.joined_after_seq == null ? undefined : Number(r.joined_after_seq),
    leftAfterSeq: r.left_after_seq == null ? undefined : Number(r.left_after_seq),
    createdAtMs: Number(r.created_at_ms),
    updatedAtMs: Number(r.updated_at_ms)
  };
}

function rowToMessage(r: SqlRow, includeBriefBodies = true): BoardMessageRecord {
  return {
    swarmId: String(r.swarm_id),
    seq: Number(r.seq),
    channel: String(r.channel),
    senderInstanceId: String(r.sender_instance_id),
    senderName: String(r.sender_name),
    kind: r.kind as MessageKind,
    bodyText: String(r.body_text),
    fullBriefText: includeBriefBodies ? ((r.full_brief_text as string | null) ?? null) : null,
    briefCharCount: r.brief_char_count == null ? null : Number(r.brief_char_count),
    artifacts: parseJson<MessageArtifact[]>(r.artifacts_json, []),
    deliveryMode: r.delivery_mode as DeliveryMode,
    mentions: parseJson<MessageMentionRecord[]>(r.mentions_json, []),
    createdAtMs: Number(r.created_at_ms)
  };
}

export function toBoardMessageView(record: BoardMessageRecord, expandBrief = false): BoardMessageView {
  const view: BoardMessageView = {
    seq: record.seq,
    agent: record.senderName,
    instance_id: record.senderInstanceId,
    channel: record.channel,
    kind: record.kind,
    text: expandBrief && record.kind === "brief" && record.fullBriefText ? record.fullBriefText : record.bodyText,
    artifacts: record.artifacts,
    delivery: record.deliveryMode,
    time: new Date(record.createdAtMs).toISOString()
  };
  if (record.kind === "brief" && record.briefCharCount !== null) view.brief_char_count = record.briefCharCount;
  return view;
}

export function toWebMessageView(record: BoardMessageRecord): BoardMessageView {
  return { ...toBoardMessageView(record), target_ids: record.mentions.map((m) => m.targetInstanceId) };
}

export class SwarmStore {
  private readonly db: DatabaseSync;
  private readonly readOnly: boolean;

  public constructor(sqlitePath: string, options?: { readOnly?: boolean; existingOnly?: boolean }) {
    this.readOnly = options?.readOnly ?? false;
    if (!this.readOnly && !options?.existingOnly) {
      fs.mkdirSync(path.dirname(path.resolve(sqlitePath)), { recursive: true });
    }
    if (options?.existingOnly && !fs.lstatSync(sqlitePath).isFile()) throw Error("存储库不可用");
    this.db = new DatabaseSync(sqlitePath, this.readOnly ? { readOnly: true } : {});
    this.db.exec("PRAGMA busy_timeout=5000;");
    if (!this.readOnly && !options?.existingOnly) {
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
      this.db.exec(SCHEMA_SQL);
      this.tx(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS message_mentions (
            swarm_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            target_instance_id TEXT NOT NULL,
            mention_token TEXT NOT NULL,
            PRIMARY KEY (swarm_id, seq, target_instance_id),
            FOREIGN KEY (swarm_id, seq) REFERENCES messages(swarm_id, seq) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_message_mentions_target
            ON message_mentions(swarm_id, target_instance_id, seq);
        `);
        const members = this.db.prepare("PRAGMA table_info(members)").all();
        if (!members.some((column) => column.name === "service_tier")) {
          this.db.exec("ALTER TABLE members ADD COLUMN service_tier TEXT;");
        }
        if (!members.some((column) => column.name === "speed_multiplier")) {
          this.db.exec("ALTER TABLE members ADD COLUMN speed_multiplier REAL;");
        }
        if (!members.some((column) => column.name === "mcp_allowlist_json")) {
          this.db.exec("ALTER TABLE members ADD COLUMN mcp_allowlist_json TEXT;");
        }
        if (!members.some((column) => column.name === "joined_after_seq")) {
          this.db.exec("ALTER TABLE members ADD COLUMN joined_after_seq INTEGER;");
        }
        if (!members.some((column) => column.name === "left_after_seq")) {
          this.db.exec("ALTER TABLE members ADD COLUMN left_after_seq INTEGER;");
        }
        const swarms = this.db.prepare("PRAGMA table_info(swarms)").all();
        if (!swarms.some((column) => column.name === "binding_json")) {
          this.db.exec("ALTER TABLE swarms ADD COLUMN binding_json TEXT;");
        }
        if (!swarms.some((column) => column.name === "pending_binding_json")) {
          this.db.exec("ALTER TABLE swarms ADD COLUMN pending_binding_json TEXT;");
        }
        if (!swarms.some((column) => column.name === "owner_pid")) this.db.exec("ALTER TABLE swarms ADD COLUMN owner_pid INTEGER;");
        if (!swarms.some((column) => column.name === "worker_template_thread_id")) {
          this.db.exec("ALTER TABLE swarms ADD COLUMN worker_template_thread_id TEXT;");
        }
        const monitorAlerts = this.db.prepare("PRAGMA table_info(monitor_alerts)").all();
        if (!monitorAlerts.some((column) => column.name === "resolved_at_ms")) {
          this.db.exec("ALTER TABLE monitor_alerts ADD COLUMN resolved_at_ms INTEGER;");
        }

        // Backfill the recipient index in the same transaction as the migration.
        // INSERT OR IGNORE keeps this safe across interrupted/retried upgrades.
        this.db.exec(
          `INSERT OR IGNORE INTO message_mentions(swarm_id,seq,target_instance_id,mention_token)
           SELECT m.swarm_id, m.seq,
                  json_extract(j.value, '$.targetInstanceId'),
                  json_extract(j.value, '$.mentionToken')
           FROM messages AS m,
                json_each(CASE WHEN json_valid(m.mentions_json) THEN m.mentions_json ELSE '[]' END) AS j
           WHERE json_extract(j.value, '$.targetInstanceId') IS NOT NULL`
        );
      });
    }
  }

  public checkpoint(mode: "PASSIVE" | "TRUNCATE" = "TRUNCATE"): void {
    if (this.readOnly) return;
    try {
      this.db.exec(`PRAGMA wal_checkpoint(${mode});`);
    } catch {
      // Ignore read-only/busy errors during checkpoint.
    }
  }

  public close(): void {
    this.checkpoint();
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  private requireSwarm(swarmId: string): SwarmRecord {
    const swarm = this.getSwarm(swarmId);
    if (!swarm) throw new Error("Swarm not found: " + swarmId);
    return swarm;
  }

  private requireMember(swarmId: string, instanceId: string): MemberRecord {
    const member = this.getMemberByInstanceId(swarmId, instanceId);
    if (!member) {
      throw new SwarmError("MEMBER_NOT_FOUND", `Member "${instanceId}" not found.`, { swarmId, instanceId });
    }
    return member;
  }

  private requireChannel(swarmId: string, channelName: string, allowArchived: boolean): ChannelRecord {
    const channel = this.getChannel(swarmId, channelName);
    if (!channel) {
      throw new SwarmError("CHANNEL_NOT_FOUND", `Channel "${channelName}" does not exist.`, { channel: channelName });
    }
    if (channel.archived && !allowArchived) {
      throw new SwarmError("CHANNEL_ARCHIVED", `Channel "${channelName}" is archived.`, { channel: channelName });
    }
    return channel;
  }

  public createSwarm(params: {
    swarmId: string;
    cwd: string;
    repoRoot: string | null;
    title?: string;
    coordinatorModel: string;
    coordinatorModelProvider?: string | null;
    coordinatorEffort?: EffortLevel | null;
    coordinatorThreadId?: string | null;
    bridgeSessionId?: string | null;
    boardUrl?: string | null;
    uiToken?: string | null;
    nowMs?: number;
  }): { swarm: SwarmRecord; coordinator: MemberRecord } {
    const now = params.nowMs ?? Date.now();
    const title = params.title?.trim() || "Untitled Swarm";
    return this.tx(() => {
      if (this.getSwarm(params.swarmId)) {
        throw new Error("Swarm already exists: " + params.swarmId);
      }
      this.db.prepare(
        `INSERT INTO swarms(swarm_id,cwd,repo_root,title,status,coordinator_thread_id,bridge_session_id,head_seq,plan_json,board_url,ui_token,created_at_ms,updated_at_ms)
         VALUES(?,?,?,?, 'ACTIVE', ?,?, 0, NULL, ?,?,?,?)`
      ).run(
        params.swarmId,
        params.cwd,
        params.repoRoot,
        title,
        params.coordinatorThreadId ?? null,
        params.bridgeSessionId ?? null,
        params.boardUrl ?? null,
        params.uiToken ?? null,
        now,
        now
      );
      this.db.prepare(
        `INSERT INTO channels(swarm_id,channel_name,topic,created_by,archived,created_at_seq,archived_at_seq)
         VALUES(?,?, 'Global swarm channel', 'system', 0, 0, NULL)`
      ).run(params.swarmId, MAIN_CHANNEL_NAME);
      this.db.prepare(
        `INSERT INTO members(swarm_id,instance_id,logical_name,generation,is_current_alias,role,parent_instance_id,thread_id,phase,run_state,
         wake_mode,wait_since,last_read_seq,last_delivered_seq,model,model_provider,effort,sandbox_mode,workspace_mode,workspace_path,
         owned_paths_json,channels_json,skills_json,compaction_count,created_at_ms,updated_at_ms)
         VALUES(?,?,?,1,1,'coordinator',NULL,?,'RUNNING','working','mentions',0,0,0,?,?,?,'workspace-write','inherit',?,'[]',?,'[]',0,?,?)`
      ).run(
        params.swarmId,
        COORDINATOR_INSTANCE_ID,
        COORDINATOR_LOGICAL_NAME,
        params.coordinatorThreadId ?? null,
        params.coordinatorModel,
        params.coordinatorModelProvider ?? null,
        params.coordinatorEffort ?? null,
        params.cwd,
        JSON.stringify([MAIN_CHANNEL_NAME]),
        now,
        now
      );
      return {
        swarm: this.getSwarm(params.swarmId)!,
        coordinator: this.getMemberByInstanceId(params.swarmId, COORDINATOR_INSTANCE_ID)!
      };
    });
  }

  public getSwarm(swarmId: string): SwarmRecord | null {
    const row = this.db.prepare("SELECT * FROM swarms WHERE swarm_id=?").get(swarmId) as SqlRow | undefined;
    return row ? rowToSwarm(row) : null;
  }

  // Check both before creating a checkout and inside the write transaction.
  public assertCanBind(swarmId: string, resume?: Extract<CallerContext, { role: "coordinator" }>): void {
    const team = this.requireSwarm(swarmId);
    if (team.status !== (resume ? "COMPLETED" : "ACTIVE") || team.binding) {
      throw new SwarmError("PERMISSION_DENIED", "Team state changed. Check status before binding.");
    }
    const workers = this.listMembers(swarmId).filter(m => m.role === "worker");
    if (resume) {
      const coordinator = this.requireMember(swarmId, COORDINATOR_INSTANCE_ID);
      if (this.findCoordinatorSwarm(resume, true)?.swarmId !== swarmId ||
          coordinator.runState !== "stopped" || coordinator.activeTurnId || !this.closingPostTime(team) ||
          workers.some(m => m.sandboxMode !== "read-only")) {
        throw new SwarmError("PERMISSION_DENIED", "Only the latest normally completed read-only review in this chat can resume.");
      }
      this.assertNotProtected(swarmId);
    }
    const live = workers.filter(m => m.phase !== "KILLED" && !(resume && m.runState === "stopped" && !m.activeTurnId));
    if (live.length) {
      throw new SwarmError("MEMBER_NOT_IDLE", "Finish and retire active workers before binding. Review history is retained.",
        { workers: live.map(m => m.instanceId) });
    }
    // Old isolated branches, archives and cleanup must keep their original Git repository.
    if (workers.some(m => m.workspaceMode !== "inherit")) {
      throw new SwarmError("PERMISSION_DENIED", "Cannot redirect a team with existing isolated workspace history.");
    }
  }

  public reserveBinding(swarmId: string, intent: GitWorkspaceBinding): void {
    const result = this.db.prepare(`UPDATE swarms SET pending_binding_json=?
      WHERE swarm_id=? AND binding_json IS NULL AND pending_binding_json IS NULL`).run(JSON.stringify(intent), swarmId);
    if (!result.changes) throw new SwarmError("PERMISSION_DENIED", "Another bind is in progress. Check status and retry.");
  }

  public bindWorkspace(swarmId: string, binding: WorkspaceBinding, resume?: Extract<CallerContext, { role: "coordinator" }>): MemberRecord {
    return this.tx(() => {
      this.assertCanBind(swarmId, resume);
      const now = Date.now();
      if (resume) {
        // Preserve the review generations for replay, but never wake them in the old directory.
        this.db.prepare(`UPDATE members SET phase='KILLED', is_current_alias=0, run_state='killed',
          left_after_seq=?, updated_at_ms=? WHERE swarm_id=? AND role='worker' AND phase='RUNNING'`)
          .run(this.requireSwarm(swarmId).headSeq, now, swarmId);
        this.db.prepare("UPDATE members SET run_state='working' WHERE swarm_id=? AND instance_id=?")
          .run(swarmId, COORDINATOR_INSTANCE_ID);
        this.db.prepare("UPDATE swarms SET status='ACTIVE', bridge_session_id=? WHERE swarm_id=?")
          .run(resume.bridgeSessionId, swarmId);
      }
      const receipt = JSON.stringify(binding);
      // A subdirectory's filesystem identity is only available after worktree add.
      const { directory_id: _identity, ...intent } = binding;
      const repoRoot = boundGitRoot(binding);
      const result = this.db.prepare(`UPDATE swarms SET repo_root=?, binding_json=?, pending_binding_json=NULL, updated_at_ms=?
        WHERE swarm_id=? AND (pending_binding_json IS NULL OR pending_binding_json=?)`)
        .run(repoRoot, receipt, now, swarmId, JSON.stringify(intent));
      if (!result.changes) throw new SwarmError("PERMISSION_DENIED", "The pending workspace changed. Retry the original bind.");
      this.db.prepare("UPDATE members SET workspace_path=?, git_branch=?, updated_at_ms=? WHERE swarm_id=? AND instance_id=?")
        .run(binding.workspace_path, binding.git_branch ?? null, now, swarmId, COORDINATOR_INSTANCE_ID);
      return this.requireMember(swarmId, COORDINATOR_INSTANCE_ID);
    });
  }

  // A checkout can host many chats. A path is never evidence of ownership.
  public findCoordinatorSwarm(
    { codexThreadId, bridgeSessionId }: Extract<CallerContext, { role: "coordinator" }>,
    includeHistory: boolean
  ): SwarmRecord | null {
    const active = codexThreadId ? this.findActiveSwarmByCoordinatorThread(codexThreadId) : null;
    if (active) return active;
    const bound = this.findActiveSwarmByBridgeSession(bridgeSessionId);
    if (bound && (!bound.coordinatorThreadId || bound.coordinatorThreadId === codexThreadId)) return bound;
    if (!includeHistory) return null;
    if (codexThreadId) return this.findLatestSwarmByCoordinatorThread(codexThreadId);
    const latest = this.findLatestSwarmByBridgeSession(bridgeSessionId);
    return latest?.coordinatorThreadId ? null : latest;
  }

  public findActiveSwarmByCoordinatorThread(threadId: string): SwarmRecord | null {
    const row = this.db.prepare(
      "SELECT * FROM swarms WHERE status='ACTIVE' AND coordinator_thread_id=? ORDER BY updated_at_ms DESC LIMIT 1"
    ).get(threadId) as SqlRow | undefined;
    return row ? rowToSwarm(row) : null;
  }

  public findActiveSwarmByBridgeSession(bridgeSessionId: string): SwarmRecord | null {
    const row = this.db.prepare(
      "SELECT * FROM swarms WHERE status='ACTIVE' AND bridge_session_id=? ORDER BY updated_at_ms DESC LIMIT 1"
    ).get(bridgeSessionId) as SqlRow | undefined;
    return row ? rowToSwarm(row) : null;
  }

  public findLatestSwarmByCoordinatorThread(threadId: string): SwarmRecord | null {
    const row = this.db.prepare(
      "SELECT * FROM swarms WHERE coordinator_thread_id=? ORDER BY updated_at_ms DESC LIMIT 1"
    ).get(threadId) as SqlRow | undefined;
    return row ? rowToSwarm(row) : null;
  }

  public findLatestSwarmByBridgeSession(bridgeSessionId: string): SwarmRecord | null {
    const row = this.db.prepare(
      "SELECT * FROM swarms WHERE bridge_session_id=? ORDER BY updated_at_ms DESC LIMIT 1"
    ).get(bridgeSessionId) as SqlRow | undefined;
    return row ? rowToSwarm(row) : null;
  }

  public listSwarms(includeArchived = false): SwarmRecord[] {
    const rows = (includeArchived
      ? this.db.prepare("SELECT * FROM swarms ORDER BY updated_at_ms DESC").all()
      : this.db.prepare("SELECT * FROM swarms WHERE status!='ARCHIVED' ORDER BY updated_at_ms DESC").all()
    ) as SqlRow[];
    return rows.map(rowToSwarm);
  }

  public setSwarmBoardEndpoint(swarmId: string, boardUrl: string | null, uiToken: string | null): void {
    this.db.prepare("UPDATE swarms SET board_url=?, ui_token=?, owner_pid=? WHERE swarm_id=?").run(boardUrl, uiToken, boardUrl ? process.pid : 0, swarmId);
  }

  public updateSwarmTitleAndPlan(params: {
    swarmId: string;
    title?: string;
    plan?: SwarmPlan | null;
    nowMs?: number;
  }): SwarmRecord {
    const now = params.nowMs ?? Date.now();
    return this.tx(() => {
      const prev = this.requireSwarm(params.swarmId);
      const title = params.title?.trim() ?? prev.title;
      const plan = params.plan === undefined ? prev.plan : params.plan;
      this.db.prepare("UPDATE swarms SET title=?, plan_json=?, updated_at_ms=? WHERE swarm_id=?").run(
        title,
        plan ? JSON.stringify(plan) : null,
        now,
        params.swarmId
      );
      return this.getSwarm(params.swarmId)!;
    });
  }

  public setCoordinatorThread(
    swarmId: string,
    coordinatorThreadId: string,
    bridgeSessionId?: string | null,
    now = Date.now()
  ): void {
    this.tx(() => {
      const prev = this.requireSwarm(swarmId);
      this.db.prepare(
        "UPDATE swarms SET coordinator_thread_id=?, bridge_session_id=?, updated_at_ms=? WHERE swarm_id=?"
      ).run(coordinatorThreadId, bridgeSessionId ?? prev.bridgeSessionId, now, swarmId);
      this.db.prepare(
        "UPDATE members SET thread_id=?, updated_at_ms=? WHERE swarm_id=? AND instance_id=?"
      ).run(coordinatorThreadId, now, swarmId, COORDINATOR_INSTANCE_ID);
    });
  }

  public setSwarmStatus(swarmId: string, status: SwarmStatus, now = Date.now()): void {
    this.requireSwarm(swarmId);
    this.db.prepare("UPDATE swarms SET status=?, updated_at_ms=? WHERE swarm_id=?").run(status, now, swarmId);
  }

  public setWorkerTemplateThread(swarmId: string, threadId: string, force = false): string {
    return this.tx(() => {
      if (force) {
        this.db.prepare(
          "UPDATE swarms SET worker_template_thread_id=? WHERE swarm_id=?"
        ).run(threadId, swarmId);
      } else {
        this.db.prepare(
          "UPDATE swarms SET worker_template_thread_id=? WHERE swarm_id=? AND worker_template_thread_id IS NULL"
        ).run(threadId, swarmId);
      }
      return this.requireSwarm(swarmId).workerTemplateThreadId!;
    });
  }

  public protectedUntil(swarmId: string): number {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_protection'").get()) return 0;
    const row = this.db.prepare("SELECT until_ms FROM storage_protection WHERE swarm_id=?").get(swarmId);
    return Number(row?.until_ms ?? 0);
  }

  public isStorageChild(threadId: string): boolean {
    return (
      !!this.db.prepare("SELECT 1 FROM members WHERE role='worker' AND thread_id=? LIMIT 1").get(threadId) ||
      (this.db
        .prepare("PRAGMA table_info(swarms)")
        .all()
        .some((c) => c.name === "worker_template_thread_id") &&
        !!this.db.prepare("SELECT 1 FROM swarms WHERE worker_template_thread_id=? LIMIT 1").get(threadId))
    );
  }

  public archiveDays(library: "current" | "legacy"): number {
    const row = this.db.prepare("SELECT idle_days FROM storage_policy WHERE library=?").get(library);
    return row ? Number(row.idle_days) : library === "current" ? 7 : 0;
  }

  public setArchiveDays(library: "current" | "legacy", days: number) {
    if (!ARCHIVE_DAYS.includes(days)) throw Error("无效的自动归档期限");
    this.db
      .prepare("INSERT OR REPLACE INTO storage_policy(library,idle_days) VALUES (?,?)")
      .run(library, days);
  }

  // Storage transitions must not reorder a chat's teams or masquerade as board activity.
  public archiveTime(id: string) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_archive'").get())
      return null;
    const row = this.db.prepare("SELECT changed_at_ms FROM storage_archive WHERE swarm_id=?").get(id);
    return row ? Number(row.changed_at_ms) : null;
  }

  public changeArchive(id: string, snapshot: string, restore: boolean) {
    this.tx(() => {
      const team = this.requireSwarm(id);
      const members = this.listMembers(id);
      if (
        JSON.stringify([team, members, this.archiveTime(id)]) !== snapshot ||
        restore !== (team.status === "ARCHIVED")
      )
        throw Error("团队状态已变化，请重新核验");
      if (!restore) this.assertNotProtected(id);
      if (team.status === "ACTIVE") {
        // Only the verified disconnect path may close a team. No interrupts or filesystem calls.
        this.db
          .prepare(
            "UPDATE members SET run_state='stopped',idle_since_ms=NULL WHERE swarm_id=? AND phase!='KILLED'"
          )
          .run(id);
        this.db.prepare("UPDATE swarms SET board_url=NULL,ui_token=NULL WHERE swarm_id=?").run(id);
      }
      this.db
        .prepare("UPDATE swarms SET status=? WHERE swarm_id=?")
        .run(restore ? "COMPLETED" : "ARCHIVED", id);
      this.db.exec(
        "CREATE TABLE IF NOT EXISTS storage_archive (swarm_id TEXT PRIMARY KEY REFERENCES swarms(swarm_id) ON DELETE CASCADE, changed_at_ms INTEGER NOT NULL)"
      );
      this.db
        .prepare("INSERT OR REPLACE INTO storage_archive(swarm_id,changed_at_ms) VALUES (?,?)")
        .run(id, Date.now());
    });
  }

  // A protection toggle must revoke earlier previews even after restoring the
  // same deadline, including work queued in another process.
  public protectionRevision(swarmId: string): number {
    const columns = this.db.prepare("PRAGMA table_info(storage_protection)").all();
    if (!columns.some(c => c.name === "revision")) return 0;
    const row = this.db.prepare("SELECT revision FROM storage_protection WHERE swarm_id=?").get(swarmId);
    return Number(row?.revision ?? 0);
  }

  public protectStorage(swarmId: string, until: number): void {
    this.tx(() => {
      this.requireSwarm(swarmId);
      this.db.exec("CREATE TABLE IF NOT EXISTS storage_protection (swarm_id TEXT PRIMARY KEY REFERENCES swarms(swarm_id) ON DELETE CASCADE, until_ms INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0)");
      if (!this.db.prepare("PRAGMA table_info(storage_protection)").all().some(c => c.name === "revision"))
        this.db.exec("ALTER TABLE storage_protection ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
      this.db.prepare(`INSERT INTO storage_protection(swarm_id,until_ms,revision) VALUES (?,?,1)
        ON CONFLICT(swarm_id) DO UPDATE SET until_ms=excluded.until_ms,revision=revision+1`).run(swarmId, until);
    });
  }

  public assertNotProtected(swarmId: string): void {
    const until = this.protectedUntil(swarmId);
    if (until === -1 || until > Date.now()) throw new Error("团队处于保留期，请先在存储管理中解除保护");
  }

  private closingPostTime(team: SwarmRecord): number | null {
    const done = this.db.prepare(
      `SELECT created_at_ms FROM messages WHERE swarm_id=? AND seq=? AND kind='done'
       AND sender_instance_id=? AND mentions_json='[]'
       AND NOT EXISTS (SELECT 1 FROM messages WHERE swarm_id=? AND seq>?)`
    ).get(team.swarmId, team.headSeq, COORDINATOR_INSTANCE_ID, team.swarmId, team.headSeq);
    return done ? Number(done.created_at_ms) : null;
  }

  // Keep this snapshot internal: the team record may contain the live board token.
  public repairState(id: string) {
    const team = this.requireSwarm(id);
    return {
      team, members: this.listMembers(id), doneAt: this.closingPostTime(team),
      protection: this.protectionRevision(id), until: this.protectedUntil(id), archive: this.archiveTime(id),
      reused: !!team.coordinatorThreadId && !!this.findActiveSwarmByCoordinatorThread(team.coordinatorThreadId)
    };
  }

  public repairStoppedCoordinator(id: string, snapshot: string) {
    this.tx(() => {
      const state = this.repairState(id);
      this.assertNotProtected(id);
      if (state.team.status !== "COMPLETED" || !state.doneAt || state.reused ||
          JSON.stringify(state) !== snapshot) throw Error("团队状态已变化，请重新核验");
      // Historical bookkeeping only: don't move the team's activity clock or cursors.
      const result = this.db.prepare(
        `UPDATE members SET run_state='stopped' WHERE swarm_id=? AND instance_id=?
         AND role='coordinator' AND thread_id=? AND active_turn_id IS NULL
         AND run_state IN ('working','waiting') AND wait_since=? AND last_post_seq=?`
      ).run(id, COORDINATOR_INSTANCE_ID, state.team.coordinatorThreadId, state.team.headSeq, state.team.headSeq);
      if (result.changes !== 1) throw Error("协调者状态不符，未修复");
    });
  }

  public endDisconnected(id:string, snapshot:string):void {
    this.tx(()=>{
      const team=this.requireSwarm(id);
      const members=this.listMembers(id);
      this.assertNotProtected(id);
      if(team.status!=="ACTIVE" || members.some(m=>m.activeTurnId) ||
        JSON.stringify([team,members])!==snapshot)throw Error("团队状态已变化，请重新核验");
      const now=Date.now();
      this.db.prepare("UPDATE members SET run_state='stopped',updated_at_ms=? WHERE swarm_id=? AND phase!='KILLED'").run(now,id);
      this.db.prepare("UPDATE swarms SET status='COMPLETED',board_url=NULL,ui_token=NULL,updated_at_ms=? WHERE swarm_id=?").run(now,id);
    });
  }

  public forgetDeletedThread(swarmId:string,threadId:string):void{
    this.tx(()=>{
      const team=this.requireSwarm(swarmId);
      if(team.status==="ACTIVE")throw new Error("不能清理运行中的团队");
      this.db.prepare("UPDATE members SET thread_id=NULL WHERE swarm_id=? AND role='worker' AND thread_id=?").run(swarmId,threadId);
      this.db.prepare("UPDATE swarms SET worker_template_thread_id=NULL WHERE swarm_id=? AND worker_template_thread_id=?").run(swarmId,threadId);
    });
  }

  public deleteSwarm(swarmId: string): void {
    this.tx(() => {
      this.assertNotProtected(swarmId);
      for (const table of [
        "storage_archive",
        "storage_protection",
        "monitor_alerts",
        "message_mentions",
        "messages",
        "channel_events",
        "channels",
        "members",
        "swarms"
      ]) {
        if (
          table.startsWith("storage_") &&
          !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
        )
          continue;
        this.db.prepare(`DELETE FROM ${table} WHERE swarm_id=?`).run(swarmId);
      }
    });
  }

  public addMember(params: {
    swarmId: string;
    logicalName: string;
    role?: MemberRole;
    parentInstanceId: string | null;
    threadId?: string | null;
    runState?: MemberRunState;
    model: string;
    modelProvider?: string | null;
    effort?: EffortLevel | null;
    serviceTier?: string | null;
    speedMultiplier?: number | null;
    sandboxMode: SandboxMode;
    workspaceMode: WorkspaceMode;
    workspacePath: string;
    gitBranch?: string | null;
    ownedPaths?: string[];
    channels?: string[];
    skills?: string[];
    mcpAllowlist?: string[];
    initialCursorSeq?: number;
    nowMs?: number;
  }): MemberRecord {
    const role = params.role ?? "worker";
    const now = params.nowMs ?? Date.now();
    const runState = params.runState ?? "working";
    if (role === "worker") validateLogicalMemberName(params.logicalName);

    return this.tx(() => {
      const swarm = this.requireSwarm(params.swarmId);
      if (this.getActiveMemberByName(params.swarmId, params.logicalName)) {
        throw new SwarmError("NAME_ALREADY_ACTIVE", `Member "${params.logicalName}" is already active.`, {
          logicalName: params.logicalName
        });
      }
      const maxGenRow = this.db.prepare(
        "SELECT COALESCE(MAX(generation), 0) AS max_gen FROM members WHERE swarm_id=? AND logical_name=?"
      ).get(params.swarmId, params.logicalName) as { max_gen: number };
      const generation = Number(maxGenRow.max_gen) + 1;
      const instanceId = `${params.logicalName}#${generation}`;
      const channels = [...new Set([MAIN_CHANNEL_NAME, ...(params.channels ?? []).filter(Boolean)])].sort();
      for (const ch of channels) this.requireChannel(params.swarmId, ch, false);

      const cursor = params.initialCursorSeq ?? swarm.headSeq;
      const ownedPaths = [...new Set((params.ownedPaths ?? []).map(normalizeOwnedPattern).filter(Boolean))];
      const skills = [...new Set((params.skills ?? []).map((s) => s.trim()).filter(Boolean))];
      const mcpAllowlist =
        params.mcpAllowlist === undefined
          ? null
          : JSON.stringify([...new Set(params.mcpAllowlist.map((name) => name.trim()).filter(Boolean))]);

      this.db.prepare(
        `INSERT INTO members(swarm_id,instance_id,logical_name,generation,is_current_alias,role,parent_instance_id,thread_id,
         phase,run_state,wake_mode,wait_since,last_read_seq,last_delivered_seq,model,model_provider,effort,service_tier,speed_multiplier,sandbox_mode,
         workspace_mode,workspace_path,git_branch,owned_paths_json,channels_json,skills_json,mcp_allowlist_json,compaction_count,idle_since_ms,created_at_ms,updated_at_ms,joined_after_seq)
         VALUES(?,?,?,?,1,?,?,?,'RUNNING',?,'mentions',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?)`
      ).run(
        params.swarmId,
        instanceId,
        params.logicalName,
        generation,
        role,
        params.parentInstanceId,
        params.threadId ?? null,
        runState,
        cursor,
        cursor,
        cursor,
        params.model,
        params.modelProvider ?? null,
        params.effort ?? null,
        params.serviceTier ?? null,
        params.speedMultiplier ?? null,
        params.sandboxMode,
        params.workspaceMode,
        params.workspacePath,
        params.gitBranch ?? null,
        JSON.stringify(ownedPaths),
        JSON.stringify(channels),
        JSON.stringify(skills),
        mcpAllowlist,
        runState === "waiting" ? now : null,
        now,
        now,
        swarm.headSeq
      );
      this.db.prepare("UPDATE swarms SET updated_at_ms=? WHERE swarm_id=?").run(now, params.swarmId);
      return this.getMemberByInstanceId(params.swarmId, instanceId)!;
    });
  }

  public getMemberByInstanceId(swarmId: string, instanceId: string): MemberRecord | null {
    const row = this.db.prepare(
      "SELECT * FROM members WHERE swarm_id=? AND instance_id=?"
    ).get(swarmId, instanceId) as SqlRow | undefined;
    return row ? rowToMember(row) : null;
  }

  public getActiveMemberByName(swarmId: string, logicalName: string): MemberRecord | null {
    const row = this.db.prepare(
      "SELECT * FROM members WHERE swarm_id=? AND logical_name=? AND phase='RUNNING' AND is_current_alias=1 LIMIT 1"
    ).get(swarmId, logicalName) as SqlRow | undefined;
    return row ? rowToMember(row) : null;
  }

  public resolveMemberRef(swarmId: string, nameOrInstanceId: string): MemberRecord | null {
    if (nameOrInstanceId.includes("#")) {
      return this.getMemberByInstanceId(swarmId, nameOrInstanceId);
    }
    const active = this.getActiveMemberByName(swarmId, nameOrInstanceId);
    if (active) return active;
    const row = this.db.prepare(
      "SELECT * FROM members WHERE swarm_id=? AND logical_name=? ORDER BY generation DESC LIMIT 1"
    ).get(swarmId, nameOrInstanceId) as SqlRow | undefined;
    return row ? rowToMember(row) : null;
  }

  public getActiveMembersByGroupPrefix(swarmId: string, prefix: string): MemberRecord[] {
    const base = prefix + "-";
    return this.listMembers(swarmId, { includeKilled: false })
      .filter((m) => m.logicalName.startsWith(base) && /^\d+$/.test(m.logicalName.slice(base.length)))
      .sort((a, b) => a.logicalName.localeCompare(b.logicalName));
  }

  public findMemberByThreadId(threadId: string): MemberRecord | null {
    const row = this.db.prepare(
      "SELECT * FROM members WHERE thread_id=? ORDER BY updated_at_ms DESC LIMIT 1"
    ).get(threadId) as SqlRow | undefined;
    return row ? rowToMember(row) : null;
  }

  public listMembers(swarmId: string, { includeKilled = true } = {}): MemberRecord[] {
    const rows = (includeKilled
      ? this.db.prepare("SELECT * FROM members WHERE swarm_id=? ORDER BY created_at_ms ASC, instance_id ASC").all(swarmId)
      : this.db.prepare("SELECT * FROM members WHERE swarm_id=? AND phase='RUNNING' ORDER BY created_at_ms ASC, instance_id ASC").all(swarmId)
    ) as SqlRow[];
    return rows.map(rowToMember);
  }

  public listWorkerThreadIdsForCleanup(swarmId: string): string[] {
    return this.db.prepare(
      "SELECT thread_id FROM members WHERE swarm_id=? AND role='worker' AND thread_id IS NOT NULL ORDER BY rowid DESC"
    ).all(swarmId).map((row) => String(row.thread_id));
  }

  // Read the current references in one statement, including killed members
  // and archived teams. Only this library's own independent copies are exempt.
  public workspaceReferences(owner: string | null): string[] {
    return this.db.prepare(`
      SELECT cwd AS location FROM swarms
      UNION SELECT repo_root FROM swarms WHERE repo_root IS NOT NULL
      UNION SELECT workspace_path FROM members
        WHERE ? IS NULL OR swarm_id <> ? OR workspace_mode = 'inherit'
    `).all(owner, owner).map((row) => String(row.location));
  }

  public listDescendants(swarmId: string, ancestorInstanceId: string, { onlyAlive = false } = {}): MemberRecord[] {
    const members = this.listMembers(swarmId);
    const descendants = members.filter((m) => m.parentInstanceId === ancestorInstanceId);
    for (const parent of descendants) {
      descendants.push(...members.filter((m) => m.parentInstanceId === parent.instanceId));
    }
    return onlyAlive ? descendants.filter((m) => m.phase === "RUNNING") : descendants;
  }

  public isAncestorOf(swarmId: string, candidateAncestorId: string, targetInstanceId: string): boolean {
    let parentId = this.getMemberByInstanceId(swarmId, targetInstanceId)?.parentInstanceId;
    while (parentId) {
      if (parentId === candidateAncestorId) return true;
      parentId = this.getMemberByInstanceId(swarmId, parentId)?.parentInstanceId;
    }
    return false;
  }

  public updateMemberRuntime(
    swarmId: string,
    instanceId: string,
    patch: Partial<
      Pick<
        MemberRecord,
        | "threadId"
        | "runState"
        | "activeTurnId"
        | "lastCompletedTurnId"
        | "wakeMode"
        | "waitSince"
        | "lastReadSeq"
        | "lastDeliveredSeq"
        | "model"
        | "modelProvider"
        | "effort"
        | "serviceTier"
        | "speedMultiplier"
        | "lastErrorCode"
        | "lastErrorMessage"
        | "idleSinceMs"
        | "archiveRef"
      >
    >,
    now = Date.now()
  ): MemberRecord {
    const columnMap: Record<string, string> = {
      threadId: "thread_id",
      runState: "run_state",
      activeTurnId: "active_turn_id",
      lastCompletedTurnId: "last_completed_turn_id",
      wakeMode: "wake_mode",
      waitSince: "wait_since",
      lastReadSeq: "last_read_seq",
      lastDeliveredSeq: "last_delivered_seq",
      model: "model",
      modelProvider: "model_provider",
      effort: "effort",
      serviceTier: "service_tier",
      speedMultiplier: "speed_multiplier",
      lastErrorCode: "last_error_code",
      lastErrorMessage: "last_error_message",
      idleSinceMs: "idle_since_ms",
      archiveRef: "archive_ref"
    };
    return this.tx(() => {
      const member = this.requireMember(swarmId, instanceId);
      // Completion can race a pending wait's wakeup or cancellation, even in
      // another process. Check inside the same write transaction.
      if (instanceId === COORDINATOR_INSTANCE_ID &&
          (patch.runState === "waiting" || patch.runState === "working") &&
          this.requireSwarm(swarmId).status !== "ACTIVE") return member;
      const sets: string[] = ["updated_at_ms=?"];
      const vals: SQLInputValue[] = [now];
      for (const [k, v] of Object.entries(patch)) {
        if (v !== undefined && columnMap[k]) {
          sets.push(`${columnMap[k]}=?`);
          vals.push(v as SQLInputValue);
        }
      }
      vals.push(swarmId, instanceId);
      this.db.prepare(`UPDATE members SET ${sets.join(", ")} WHERE swarm_id=? AND instance_id=?`).run(...vals);
      this.db.prepare("UPDATE swarms SET updated_at_ms=? WHERE swarm_id=?").run(now, swarmId);
      return this.getMemberByInstanceId(swarmId, instanceId)!;
    });
  }

  public incrementMemberCompaction(swarmId: string, instanceId: string, now = Date.now()): number {
    return this.tx(() => {
      const prev = this.requireMember(swarmId, instanceId);
      const next = prev.compactionCount + 1;
      this.db.prepare("UPDATE members SET compaction_count=?, updated_at_ms=? WHERE swarm_id=? AND instance_id=?").run(
        next,
        now,
        swarmId,
        instanceId
      );
      return next;
    });
  }

  public markMemberKilled(params: {
    swarmId: string;
    instanceId: string;
    archiveRef?: string | null;
    nowMs?: number;
  }): MemberRecord {
    const now = params.nowMs ?? Date.now();
    return this.tx(() => {
      const prev = this.requireMember(params.swarmId, params.instanceId);
      this.db.prepare(
        `UPDATE members SET phase='KILLED', is_current_alias=0, run_state='killed', active_turn_id=NULL,
         idle_since_ms=NULL, archive_ref=?, updated_at_ms=?, left_after_seq=COALESCE(left_after_seq, ?)
         WHERE swarm_id=? AND instance_id=?`
      ).run(params.archiveRef ?? prev.archiveRef, now, this.requireSwarm(params.swarmId).headSeq, params.swarmId, params.instanceId);
      this.db.prepare("UPDATE swarms SET updated_at_ms=? WHERE swarm_id=?").run(now, params.swarmId);
      return this.getMemberByInstanceId(params.swarmId, params.instanceId)!;
    });
  }

  public deleteUnstartedMember(swarmId: string, instanceId: string): boolean {
    return this.tx(() => {
      const result = this.db
        .prepare("DELETE FROM members WHERE swarm_id=? AND instance_id=? AND thread_id IS NULL")
        .run(swarmId, instanceId);
      const deleted = Number(result.changes) > 0;
      if (deleted) {
        this.db.prepare("DELETE FROM channel_events WHERE swarm_id=? AND target_instance_id=?").run(swarmId, instanceId);
        this.db.prepare("UPDATE swarms SET updated_at_ms=? WHERE swarm_id=?").run(Date.now(), swarmId);
      }
      return deleted;
    });
  }

  public createChannel(params: ChannelActor & { topic?: string }): { channel: ChannelRecord; controlSeq: number } {
    const { swarmId, channelName, actorInstanceId } = params;
    if (channelName === MAIN_CHANNEL_NAME) throw new SwarmError("CHANNEL_IMMUTABLE", "The main channel already exists.");
    validateChannelName(channelName);
    return this.tx(() => {
      const existing = this.getChannel(swarmId, channelName);
      if (existing) return { channel: existing, controlSeq: existing.createdAtSeq };
      const topic = params.topic?.trim() ?? "";
      const msg = this.insertMessageRow({
        swarmId,
        channelName: MAIN_CHANNEL_NAME,
        senderInstanceId: actorInstanceId,
        senderName: params.actorName,
        kind: "control",
        text: `[channel:create] #${channelName}${topic ? ` (${topic})` : ""}`,
        nowMs: params.nowMs
      });
      this.db.prepare(
        `INSERT INTO channels(swarm_id,channel_name,topic,created_by,archived,created_at_seq,archived_at_seq)
         VALUES(?,?,?,?,0,?,NULL)`
      ).run(swarmId, channelName, topic, actorInstanceId, msg.seq);
      this.insertChannelEvent(swarmId, msg.seq, "create", channelName, actorInstanceId, null, topic, msg.createdAtMs);
      return { channel: this.getChannel(swarmId, channelName)!, controlSeq: msg.seq };
    });
  }

  public subscribeChannel(params: ChannelActor & { targetInstanceId: string }): { controlSeq: number } {
    return this.changeSubscription(params, "subscribe");
  }

  public unsubscribeChannel(params: ChannelActor & { targetInstanceId: string }): { controlSeq: number } {
    return this.changeSubscription(params, "unsubscribe");
  }

  private changeSubscription(
    params: ChannelActor & { targetInstanceId: string },
    op: "subscribe" | "unsubscribe"
  ): { controlSeq: number } {
    const { swarmId, channelName, targetInstanceId } = params;
    const joining = op === "subscribe";
    if (!joining && channelName === MAIN_CHANNEL_NAME) {
      throw new SwarmError("CHANNEL_IMMUTABLE", "Cannot unsubscribe from main.");
    }
    return this.tx(() => {
      this.requireChannel(swarmId, channelName, !joining);
      const member = this.requireMember(swarmId, targetInstanceId);
      const verb = joining ? " joined #" : " left #";
      const msg = this.insertMessageRow({
        swarmId,
        channelName,
        senderInstanceId: params.actorInstanceId,
        senderName: params.actorName,
        kind: "control",
        text: `[channel:${op}] ${member.logicalName}${verb}${channelName}`,
        nowMs: params.nowMs
      });
      const nextChannels = joining
        ? [...new Set([...member.channels, channelName])].sort()
        : member.channels.filter((c) => c !== channelName);
      this.db.prepare("UPDATE members SET channels_json=?, updated_at_ms=? WHERE swarm_id=? AND instance_id=?").run(
        JSON.stringify(nextChannels),
        msg.createdAtMs,
        swarmId,
        targetInstanceId
      );
      this.insertChannelEvent(swarmId, msg.seq, op, channelName, params.actorInstanceId, targetInstanceId, null, msg.createdAtMs);
      return { controlSeq: msg.seq };
    });
  }

  public archiveChannel(params: ChannelActor): { controlSeq: number } {
    const { swarmId, channelName } = params;
    if (channelName === MAIN_CHANNEL_NAME) throw new SwarmError("CHANNEL_IMMUTABLE", "Cannot archive main.");
    return this.tx(() => {
      const ch = this.requireChannel(swarmId, channelName, true);
      if (ch.archived) return { controlSeq: ch.archivedAtSeq! };
      const msg = this.insertMessageRow({
        swarmId,
        channelName,
        senderInstanceId: params.actorInstanceId,
        senderName: params.actorName,
        kind: "control",
        text: `[channel:archive] #${channelName} archived`,
        nowMs: params.nowMs
      });
      this.db.prepare("UPDATE channels SET archived=1, archived_at_seq=? WHERE swarm_id=? AND channel_name=?").run(
        msg.seq,
        swarmId,
        channelName
      );
      this.insertChannelEvent(swarmId, msg.seq, "archive", channelName, params.actorInstanceId, null, null, msg.createdAtMs);
      return { controlSeq: msg.seq };
    });
  }

  private insertChannelEvent(
    swarmId: string,
    seq: number,
    op: ChannelEventRecord["op"],
    channelName: string,
    actorInstanceId: string,
    targetInstanceId: string | null,
    topic: string | null,
    nowMs: number
  ): void {
    this.db.prepare(
      `INSERT INTO channel_events(swarm_id,event_id,at_seq,op,channel_name,actor_instance_id,target_instance_id,topic,created_at_ms)
       VALUES(?,?,?,?,?,?,?,?,?)`
    ).run(swarmId, seq, seq, op, channelName, actorInstanceId, targetInstanceId, topic, nowMs);
  }

  public getChannel(swarmId: string, channelName: string): ChannelRecord | null {
    const row = this.db.prepare(
      "SELECT * FROM channels WHERE swarm_id=? AND channel_name=?"
    ).get(swarmId, channelName) as SqlRow | undefined;
    if (!row) return null;
    return {
      swarmId: String(row.swarm_id),
      channelName: String(row.channel_name),
      topic: String(row.topic),
      createdBy: String(row.created_by),
      archived: Boolean(row.archived),
      createdAtSeq: Number(row.created_at_seq),
      archivedAtSeq: row.archived_at_seq == null ? null : Number(row.archived_at_seq),
      subscriberCount: this.getSubscribedMembersForChannel(swarmId, channelName).length
    };
  }

  public listChannels(swarmId: string): ChannelRecord[] {
    const rows = this.db.prepare("SELECT * FROM channels WHERE swarm_id=? ORDER BY created_at_seq ASC").all(swarmId) as SqlRow[];
    const counts = new Map<string, number>();
    for (const member of this.listMembers(swarmId, { includeKilled: false })) {
      for (const ch of member.channels) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    }
    return rows.map((row) => ({
      swarmId: String(row.swarm_id),
      channelName: String(row.channel_name),
      topic: String(row.topic),
      createdBy: String(row.created_by),
      archived: Boolean(row.archived),
      createdAtSeq: Number(row.created_at_seq),
      archivedAtSeq: row.archived_at_seq == null ? null : Number(row.archived_at_seq),
      subscriberCount: counts.get(String(row.channel_name)) ?? 0
    }));
  }

  public listChannelEvents(swarmId: string): ChannelEventRecord[] {
    const rows = this.db.prepare(
      "SELECT * FROM channel_events WHERE swarm_id=? ORDER BY event_id ASC"
    ).all(swarmId) as SqlRow[];
    return rows.map((r) => ({
      eventId: Number(r.event_id),
      swarmId: String(r.swarm_id),
      atSeq: Number(r.at_seq),
      op: r.op as ChannelEventRecord["op"],
      channelName: String(r.channel_name),
      actorInstanceId: String(r.actor_instance_id),
      targetInstanceId: (r.target_instance_id as string | null) ?? null,
      topic: (r.topic as string | null) ?? null,
      createdAtMs: Number(r.created_at_ms)
    }));
  }

  public getSubscribedMembersForChannel(swarmId: string, channelName: string): MemberRecord[] {
    return this.listMembers(swarmId, { includeKilled: false }).filter((m) => m.channels.includes(channelName));
  }

  private insertMessageRow(params: MessageInput): BoardMessageRecord {
    const channel = params.channelName ?? MAIN_CHANNEL_NAME;
    const swarm = this.requireSwarm(params.swarmId);
    this.requireChannel(params.swarmId, channel, params.kind === "control");
    const seq = swarm.headSeq + 1;
    const now = params.nowMs ?? Date.now();
    const mentions = [...new Map((params.mentions ?? []).map((m) => [m.targetInstanceId, m])).values()];
    const brief = params.kind === "brief";
    // Legacy relative image references belong to the original chat forever.
    // Freeze new ones at publication so replay and live delivery agree after a bind.
    let artifacts = params.artifacts ?? [];
    if (swarm.binding && artifacts.length) {
      const base = this.getMemberByInstanceId(swarm.swarmId, params.senderInstanceId)?.workspacePath
        ?? swarm.binding.workspace_path;
      artifacts = artifacts.map(item => {
        const file = item.path;
        if (!file || path.isAbsolute(file) || !ALLOWED_FRAME_EXTENSIONS.has(path.extname(file).toLowerCase())) return item;
        return { ...item, path: path.resolve(base, file.replace(/\\/g, "/")) };
      });
    }
    let bodyText = params.text;
    if (brief && params.text.length > 400) {
      const target = params.briefTargetName ?? mentions[0]?.mentionToken.replace(/^@/, "") ?? "worker";
      const line = params.text.replace(/\s+/g, " ").trim();
      const snippet = line.length > BRIEF_SUMMARY_MAX_CHARS ? line.slice(0, BRIEF_SUMMARY_MAX_CHARS) + "..." : line;
      const stub = `[brief -> @${target} | ${params.text.length} chars | call read_board{seqs:[${seq}]} for full brief] ${snippet}`;
      if (stub.length < params.text.length) {
        bodyText = stub;
      }
    }

    this.db.prepare(
      `INSERT INTO messages(swarm_id,seq,channel,sender_instance_id,sender_name,kind,body_text,full_brief_text,brief_char_count,artifacts_json,delivery_mode,mentions_json,created_at_ms)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      params.swarmId,
      seq,
      channel,
      params.senderInstanceId,
      params.senderName,
      params.kind,
      bodyText,
      brief ? params.text : null,
      brief ? params.text.length : null,
      JSON.stringify(artifacts),
      params.deliveryMode ?? "queue",
      JSON.stringify(mentions),
      now
    );
    for (const mention of mentions) {
      this.db.prepare(
        `INSERT OR IGNORE INTO message_mentions(swarm_id,seq,target_instance_id,mention_token)
         VALUES(?,?,?,?)`
      ).run(params.swarmId, seq, mention.targetInstanceId, mention.mentionToken);
    }

    this.db.prepare("UPDATE swarms SET head_seq=?, updated_at_ms=? WHERE swarm_id=?").run(seq, now, params.swarmId);
    if (params.kind !== "control") {
      this.db.prepare(
        `UPDATE members SET last_post_seq=MAX(COALESCE(last_post_seq, 0), ?), last_post_at_ms=?,
         updated_at_ms=? WHERE swarm_id=? AND instance_id=?`
      ).run(seq, now, now, params.swarmId, params.senderInstanceId);
    }

    return {
      swarmId: params.swarmId,
      seq,
      channel,
      senderInstanceId: params.senderInstanceId,
      senderName: params.senderName,
      kind: params.kind,
      bodyText,
      fullBriefText: brief ? params.text : null,
      briefCharCount: brief ? params.text.length : null,
      artifacts,
      deliveryMode: params.deliveryMode ?? "queue",
      mentions,
      createdAtMs: now
    };
  }

  public appendMessage(params: MessageInput): BoardMessageRecord {
    const record = this.tx(() => this.insertMessageRow(params));
    if (record.seq % 15 === 0) {
      this.checkpoint("PASSIVE");
    }
    return record;
  }

  public getFullBrief(swarmId: string, seq: number): string | null {
    const row = this.db.prepare(
      "SELECT full_brief_text FROM messages WHERE swarm_id=? AND seq=?"
    ).get(swarmId, seq) as { full_brief_text: string | null } | undefined;
    return row?.full_brief_text ?? null;
  }

  public listBoardMessages(swarmId: string): BoardMessageRecord[] {
    const rows = this.db.prepare("SELECT * FROM messages WHERE swarm_id=? ORDER BY seq ASC").all(swarmId) as SqlRow[];
    return rows.map((r) => rowToMessage(r, true));
  }

  public listMessagesBefore(swarmId: string, beforeSeq: number, limit: number): BoardMessageRecord[] {
    const clamped = Math.min(Math.max(Math.trunc(limit), 1), 250);
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE swarm_id=? AND seq<? ORDER BY seq DESC LIMIT ?")
      .all(swarmId, beforeSeq, clamped) as SqlRow[];
    return rows.map((r) => rowToMessage(r, false)).reverse();
  }

  public listCompletedMemberDoneSeqs(swarmId: string): Record<string, number> {
    const rows = this.db
      .prepare("SELECT sender_name, MAX(seq) AS last_done_seq FROM messages WHERE swarm_id=? AND kind='done' GROUP BY sender_name")
      .all(swarmId) as Array<{ sender_name: string; last_done_seq: number }>;
    const result: Record<string, number> = {};
    for (const row of rows) {
      result[String(row.sender_name)] = Number(row.last_done_seq);
    }
    return result;
  }

  public listPinEvents(swarmId: string): BoardMessageRecord[] {
    const rows = this.db.prepare(
      "SELECT * FROM messages WHERE swarm_id=? AND kind IN ('contract','blocker','done') ORDER BY seq ASC"
    ).all(swarmId) as SqlRow[];
    return rows.map((r) => rowToMessage(r, false));
  }

  public getMessagesBySeqs(swarmId: string, seqs: readonly number[]): BoardMessageRecord[] {
    const unique = [...new Set(seqs)].filter((n) => Number.isInteger(n) && n >= 1).sort((a, b) => a - b);
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT * FROM messages WHERE swarm_id=? AND seq IN (${placeholders}) ORDER BY seq ASC`
    ).all(swarmId, ...unique) as SqlRow[];
    return rows.map((r) => rowToMessage(r, true));
  }

  private appendWorkerVisibilityWhere(
    swarmId: string,
    viewerInstanceId: string,
    where: string[],
    args: SQLInputValue[]
  ): void {
    const clauses: string[] = [
      "channel=?",
      "sender_instance_id=?",
      "EXISTS (SELECT 1 FROM message_mentions AS mm WHERE mm.swarm_id=messages.swarm_id AND mm.seq=messages.seq AND mm.target_instance_id=?)"
    ];
    args.push(MAIN_CHANNEL_NAME, viewerInstanceId, viewerInstanceId);

    const member = this.getMemberByInstanceId(swarmId, viewerInstanceId);
    if (member) {
      const eventRows = this.db.prepare(
        "SELECT channel_name, op, at_seq FROM channel_events WHERE swarm_id=? AND target_instance_id=? AND op IN ('subscribe','unsubscribe') ORDER BY event_id ASC"
      ).all(swarmId, viewerInstanceId) as Array<{ channel_name: string; op: string; at_seq: number }>;

      const eventsByChannel = new Map<string, Array<{ op: string; atSeq: number }>>();
      for (const row of eventRows) {
        if (row.channel_name === MAIN_CHANNEL_NAME) continue;
        const list = eventsByChannel.get(row.channel_name) ?? [];
        list.push({ op: row.op, atSeq: Number(row.at_seq) });
        eventsByChannel.set(row.channel_name, list);
      }

      const initialVisibleSeq = member.joinedAfterSeq ?? member.waitSince;
      const staticChannels = member.channels.filter(
        (ch) => ch !== MAIN_CHANNEL_NAME && !eventsByChannel.has(ch)
      );
      if (staticChannels.length > 0) {
        const placeholders = staticChannels.map(() => "?").join(",");
        clauses.push(`(channel IN (${placeholders}) AND seq>=?)`);
        args.push(...staticChannels, initialVisibleSeq);
      }

      for (const [ch, events] of eventsByChannel) {
        let openFrom: number | null = events[0]!.op === "unsubscribe" ? initialVisibleSeq : null;
        for (const ev of events) {
          if (ev.op === "subscribe" && openFrom === null) {
            openFrom = ev.atSeq;
          } else if (ev.op === "unsubscribe" && openFrom !== null) {
            if (openFrom < ev.atSeq) {
              clauses.push("(channel=? AND seq>=? AND seq<?)");
              args.push(ch, openFrom, ev.atSeq);
            }
            openFrom = null;
          }
        }
        if (openFrom !== null) {
          clauses.push("(channel=? AND seq>=?)");
          args.push(ch, openFrom);
        }
      }
    }

    where.push(`(${clauses.join(" OR ")})`);
  }

  public queryMessages(params: {
    swarmId: string;
    since?: number;
    limit?: number;
    channel?: string;
    kind?: MessageKind;
    includeBriefBodies?: boolean;
    viewer?: { instanceId: string; role: CallerRole };
  }): BoardMessageRecord[] {
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 200);
    const where: string[] = ["swarm_id=?"];
    const args: SQLInputValue[] = [params.swarmId];
    if (params.since !== undefined) {
      where.push("seq>?");
      args.push(params.since);
    }
    if (params.kind) {
      where.push("kind=?");
      args.push(params.kind);
    }
    if (params.channel && params.channel !== "*") {
      where.push("channel=?");
      args.push(params.channel);
    }
    if (params.viewer?.role === "worker" && params.channel !== MAIN_CHANNEL_NAME) {
      this.appendWorkerVisibilityWhere(params.swarmId, params.viewer.instanceId, where, args);
    }
    const order = params.since === undefined ? "DESC" : "ASC";
    const rows = this.db.prepare(
      `SELECT * FROM messages WHERE ${where.join(" AND ")} ORDER BY seq ${order} LIMIT ?`
    ).all(...args, limit) as SqlRow[];

    const records = rows.map((r) => rowToMessage(r, params.includeBriefBodies ?? false));
    return params.since === undefined ? records.reverse() : records;
  }

  public getPendingWakeMessages(params: {
    swarmId: string;
    instanceId: string;
    role: MemberRole;
    since: number;
    mentionsOnly: boolean;
  }): BoardMessageRecord[] {
    this.requireSwarm(params.swarmId);
    const channels = this.getMemberByInstanceId(params.swarmId, params.instanceId)?.channels ?? [];
    const archivedChannels = new Set(
      this.listChannels(params.swarmId).filter((c) => c.archived).map((c) => c.channelName)
    );
    const directClause = `EXISTS (
      SELECT 1 FROM message_mentions AS mm
      WHERE mm.swarm_id=messages.swarm_id AND mm.seq=messages.seq AND mm.target_instance_id=?
    )`;
    const coordinatorClause = params.role === "coordinator"
      ? "(kind IN ('blocker','question') OR sender_instance_id IN ('user','system'))"
      : "0";
    const canUseTargetIndex = params.mentionsOnly || params.role === "coordinator";
    const sql = canUseTargetIndex
      ? `SELECT * FROM messages
         WHERE swarm_id=? AND seq>? AND kind!='control' AND sender_instance_id!=?
           AND (${directClause} OR ${coordinatorClause}) ORDER BY seq ASC`
      : "SELECT * FROM messages WHERE swarm_id=? AND seq>? AND kind!='control' AND sender_instance_id!=? ORDER BY seq ASC";
    const args: SQLInputValue[] = canUseTargetIndex
      ? [params.swarmId, params.since, params.instanceId, params.instanceId]
      : [params.swarmId, params.since, params.instanceId];
    const rows = this.db.prepare(sql).all(...args) as SqlRow[];
    return rows
      .map((r) => rowToMessage(r, false))
      .filter(
        (msg) =>
          msg.mentions.some((m) => m.targetInstanceId === params.instanceId) ||
          (params.role === "coordinator" &&
            (msg.kind === "blocker" ||
              msg.kind === "question" ||
              msg.senderInstanceId === "user" ||
              msg.senderInstanceId === "system")) ||
          (!params.mentionsOnly &&
            (params.role === "coordinator" ||
              (channels.includes(msg.channel) && !archivedChannels.has(msg.channel))))
      );
  }

  public advanceReadCursor(swarmId: string, instanceId: string, seq: number, now = Date.now()): void {
    this.tx(() => {
      this.requireMember(swarmId, instanceId);
      this.db.prepare(
        "UPDATE members SET last_read_seq=MAX(last_read_seq, ?), updated_at_ms=? WHERE swarm_id=? AND instance_id=?"
      ).run(seq, now, swarmId, instanceId);
    });
  }

  public listActiveOwnedPathLeases(
    swarmId: string,
    excludeInstanceId?: string
  ): Array<{ instanceId: string; patterns: string[] }> {
    return this.listMembers(swarmId, { includeKilled: false })
      .filter((m) => m.instanceId !== excludeInstanceId && m.ownedPaths.length > 0)
      .map((m) => ({ instanceId: m.instanceId, patterns: [...m.ownedPaths].sort() }))
      .sort((a, b) => a.instanceId.localeCompare(b.instanceId));
  }

  public getMonitorAlert(
    swarmId: string,
    fingerprint: string,
    options?: { includeResolved?: boolean }
  ): MonitorAlertRecord | null {
    const sql = options?.includeResolved
      ? "SELECT * FROM monitor_alerts WHERE swarm_id=? AND fingerprint=?"
      : "SELECT * FROM monitor_alerts WHERE swarm_id=? AND fingerprint=? AND resolved_at_ms IS NULL";
    const row = this.db.prepare(sql).get(swarmId, fingerprint) as SqlRow | undefined;
    if (!row) return null;
    return {
      swarmId: String(row.swarm_id),
      fingerprint: String(row.fingerprint),
      alertKind: row.alert_kind as MonitorAlertKind,
      strikeCount: Number(row.strike_count),
      firstSeenMs: Number(row.first_seen_ms),
      lastAlertedMs: Number(row.last_alerted_ms),
      lastHeadSeq: Number(row.last_head_seq),
      resolvedAtMs: row.resolved_at_ms == null ? null : Number(row.resolved_at_ms)
    };
  }

  public listMonitorAlerts(
    swarmId: string,
    options?: { includeResolved?: boolean }
  ): MonitorAlertRecord[] {
    const sql = options?.includeResolved
      ? "SELECT * FROM monitor_alerts WHERE swarm_id=? ORDER BY first_seen_ms ASC, fingerprint ASC"
      : "SELECT * FROM monitor_alerts WHERE swarm_id=? AND resolved_at_ms IS NULL ORDER BY first_seen_ms ASC, fingerprint ASC";
    const rows = this.db.prepare(sql).all(swarmId) as SqlRow[];
    return rows.map((row) => ({
      swarmId: String(row.swarm_id),
      fingerprint: String(row.fingerprint),
      alertKind: row.alert_kind as MonitorAlertKind,
      strikeCount: Number(row.strike_count),
      firstSeenMs: Number(row.first_seen_ms),
      lastAlertedMs: Number(row.last_alerted_ms),
      lastHeadSeq: Number(row.last_head_seq),
      resolvedAtMs: row.resolved_at_ms == null ? null : Number(row.resolved_at_ms)
    }));
  }

  public upsertMonitorAlert(params: {
    swarmId: string;
    fingerprint: string;
    alertKind: MonitorAlertKind;
    headSeq: number;
    nowMs?: number;
  }): MonitorAlertRecord {
    const now = params.nowMs ?? Date.now();
    return this.tx(() => {
      const prev = this.getMonitorAlert(params.swarmId, params.fingerprint);
      const strikeCount = (prev?.strikeCount ?? 0) + 1;
      const firstSeenMs = prev?.firstSeenMs ?? now;
      const alertKind = prev?.alertKind ?? params.alertKind;
      this.db.prepare(
        `INSERT INTO monitor_alerts(swarm_id,fingerprint,alert_kind,strike_count,first_seen_ms,last_alerted_ms,last_head_seq,resolved_at_ms)
         VALUES(?,?,?,?,?,?,?,NULL)
         ON CONFLICT(swarm_id,fingerprint) DO UPDATE SET
           alert_kind=excluded.alert_kind,
           strike_count=excluded.strike_count,
           first_seen_ms=excluded.first_seen_ms,
           last_alerted_ms=excluded.last_alerted_ms,
           last_head_seq=excluded.last_head_seq,
           resolved_at_ms=NULL`
      ).run(params.swarmId, params.fingerprint, alertKind, strikeCount, firstSeenMs, now, params.headSeq);
      return {
        swarmId: params.swarmId,
        fingerprint: params.fingerprint,
        alertKind,
        strikeCount,
        firstSeenMs,
        lastAlertedMs: now,
        lastHeadSeq: params.headSeq,
        resolvedAtMs: null
      };
    });
  }

  public clearMonitorAlertsForSwarm(swarmId: string, nowMs = Date.now()): void {
    this.db
      .prepare("UPDATE monitor_alerts SET resolved_at_ms=? WHERE swarm_id=? AND resolved_at_ms IS NULL")
      .run(nowMs, swarmId);
  }

  public resolveMonitorAlertsOnPost(
    swarmId: string,
    senderInstanceId: string,
    nowMs = Date.now()
  ): void {
    this.tx(() => {
      this.db
        .prepare(
          `UPDATE monitor_alerts
           SET resolved_at_ms=?
           WHERE swarm_id=? AND resolved_at_ms IS NULL
             AND alert_kind IN ('idle_unfinished', 'dependency_cycle')`
        )
        .run(nowMs, swarmId);
      if (senderInstanceId === COORDINATOR_INSTANCE_ID) {
        this.db
          .prepare(
            `UPDATE monitor_alerts
             SET resolved_at_ms=?
             WHERE swarm_id=? AND resolved_at_ms IS NULL AND alert_kind='unaddressed_post'`
          )
          .run(nowMs, swarmId);
      } else {
        // Resolve unanswered_mention alerts only for the member that actually posted
        // (exact prefix match so "_" in worker logical names is never treated as a LIKE wildcard)
        const prefix = `unanswered:${senderInstanceId}:`;
        this.db
          .prepare(
            `UPDATE monitor_alerts
             SET resolved_at_ms=?
             WHERE swarm_id=? AND resolved_at_ms IS NULL
               AND alert_kind='unanswered_mention'
               AND substr(fingerprint, 1, ?) = ?`
          )
          .run(nowMs, swarmId, prefix.length, prefix);
      }
    });
  }
}
