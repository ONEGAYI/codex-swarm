import { isSyntheticRolloutUserText } from "./worker-transport.js";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { anyPathWithinRoot, isPathWithinRoots } from "../shared/paths.js";
import type { SwarmStore } from "../store/swarm-store.js";
import type { IAppServerClient, MemberRecord, SwarmRecord } from "../shared/contracts.js";
import { CLEANUP_PREVIEW_TTL_MS, getSwarmPaths } from "../shared/constants.js";
import { disconnectBlock } from "./storage-recovery.js";
import { ArchiveReview, ThreadNotIdle, DAY, lastActivity, memberBlocks } from "./storage-archive.js";
import { WorkspaceInventory } from "./storage-inventory.js";
import { assertRemovable, describeIssues, RemovalBlocked, type RemovalIssue } from "./removal-check.js";
import { HistoryRepair, repairCandidate } from "./storage-repair.js";
import { inspectWorkspace, assertCachePath, type CacheEntry, type CacheKind } from "./storage-cache.js";
import {
  verifyCache,
  checkWorkspaceRemoval,
  workspaceTarget,
  measure,
  ownedDir,
  removeWorkspace,
  workspaceRisks,
  directoryIdentity,
  type WorkspaceTarget
} from "./storage-workspace.js";

export const scopes = ["workspace", "history", "all", "cache"] as const;
export type Scope = (typeof scopes)[number];
export type CleanupItem = {
  kind: Exclude<Scope, "all"> | "board";
  name: string;
  instance?: string;
  bytes: number;
};
type ReportItem = (stage: "checking" | "removed", item: CleanupItem) => void;
type ThreadTarget = { id: string; file: string; bytes: number; modified: number; parent: string | null };
export type Plan = {
  id: string;
  scope: Scope;
  title: string;
  projectPath: string;
  originId: string | null;
  revision: number;
  protectionRevision: number;
  status: SwarmRecord["status"];
  changed: number | null;
  messages: number;
  workspaces: (WorkspaceTarget & {
    bytes: number;
    files: number;
    instance: string;
    threadId: string | null;
    identity: string;
    lastChange: number;
  })[];
  risks: { member: string; warnings: string[] }[];
  workspaceSkips: { instance: string; threadId: string | null; issues: RemovalIssue[] }[];
  cacheKind?: CacheKind;
  caches: CacheEntry[];
  cacheSkips: string[];
  threads: ThreadTarget[];
  bytes: number;
};
type Ticket = { owner: string; expires: number; plan: Plan };
type IndexRow = {
  archived: number;
  id: string;
  rollout_path: string;
  cwd: string;
  attached_thread_parent_id: string | null;
};
const entries = (dir: string) =>
  fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()
    ? fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(dir, e.name))
    : [];
function reason(team: SwarmRecord, members: MemberRecord[]) {
  if (team.status !== "COMPLETED" && team.status !== "ARCHIVED") return "删除工作区或会话前请先归档或结束团队";
  const first = memberBlocks(members)[0];
  if (first) return first.member + " · " + first.reason;
  return "";
}

export class StorageManager {
  private readonly archive: ArchiveReview;
  private readonly repair: HistoryRepair;
  private readonly tickets = new Map<string, Ticket>();
  private readonly recovery = new Map<
    string,
    { owner: string; id: string; expires: number; snapshot: string; unloaded: string[] }
  >();
  private readonly busy = new Set<string>();
  constructor(
    private readonly store: SwarmStore,
    private readonly host: Pick<IAppServerClient, "request">,
    private readonly home: string,
    private readonly codexHome: string,
    private readonly deps: {
      inventory?: WorkspaceInventory;
      other?: () => SwarmStore | undefined;
      owned?: ReadonlySet<string>;
      write?: () => SwarmStore;
    } = {}
  ) {
    this.archive = new ArchiveReview(store, deps.owned, (id) => this.readIdle(id));
    this.repair = new HistoryRepair(
      store,
      host,
      () => deps.other?.(),
      () => this.writable()
    );
  }

  async reviewRepair(owner: string, id: string) {
    if (this.busy.has(id)) throw Error("团队正在处理，请稍后再试");
    return this.repair.verify(owner, id);
  }

  async applyRepair(owner: string, id: string, reviewId: string) {
    if (this.busy.has(id)) throw Error("团队正在处理，请稍后再试");
    this.busy.add(id);
    try {
      return await this.repair.apply(owner, id, reviewId);
    } finally {
      this.busy.delete(id);
    }
  }

  async transition(
    id: string,
    action: "archive" | "restore",
    scheduled?: { cutoff: number; enabled: () => boolean }
  ) {
    if (this.busy.has(id)) throw Error("团队正在处理，请稍后再试");
    const team = this.store.getSwarm(id);
    if (!team) throw Error("团队不存在，请刷新");
    const restore = action === "restore";
    if (restore !== (team.status === "ARCHIVED")) throw Error(restore ? "团队尚未归档" : "团队已经归档");
    const members = this.store.listMembers(id);
    const changed = this.store.archiveTime(id);
    if (scheduled && Math.max(lastActivity(team, members), changed ?? 0) > scheduled.cutoff)
      return { status: "skipped" as const, reason: "尚未达到空闲期限" };
    const snapshot = JSON.stringify([team, members, changed]);
    this.busy.add(id);
    try {
      if (!restore) {
        const review = await this.archive.inspect(team, members);
        if (!review.canArchive) return { status: "skipped" as const, blockers: review.blockers };
        if (scheduled && !review.canAutoArchive)
          return { status: "skipped" as const, blockers: review.autoBlockers };
        if (team.status === "ACTIVE") {
          const block = await disconnectBlock(team, members, !!this.deps.owned?.has(id));
          if (block || this.deps.owned?.has(id)) throw Error(block?.reason ?? "当前服务已接管团队，请刷新");
        }
      }
      if (scheduled && !scheduled.enabled()) throw Error("自动归档策略已变更");
      this.writable().changeArchive(id, snapshot, restore);
      return { status: "ok" as const };
    } finally {
      this.busy.delete(id);
    }
  }

  async sweep(days: number, enabled: () => boolean) {
    const cutoff = Date.now() - days * DAY;
    const failures: string[] = [];
    for (const team of this.store.listSwarms(false)) {
      if (!enabled()) break;
      const id = team.swarmId;
      if (team.updatedAtMs > cutoff) continue;
      try {
        await this.transition(id, "archive", { cutoff, enabled });
      } catch (e) {
        failures.push(id + "：" + (e instanceof Error ? e.message : "请重新核验"));
      }
    }
    return failures;
  }
  private writable() {
    return this.deps.write?.() ?? this.store;
  }
  private stores() {
    const other = this.deps.other?.();
    return other ? [this.store, other] : [this.store];
  }
  private async verifyLost(id: string) {
    const team = this.store.getSwarm(id);
    if (!team) throw Error("团队不存在");
    const members = this.store.listMembers(id);
    if (team.status !== "ACTIVE") throw Error("该团队已经结束");
    const { blockers, unloaded } = await this.archive.inspect(team, members);
    if (blockers.length)
      throw Error(
        blockers
          .map((b) => b.member + " · " + (b.threadId ?? "会话未登记") + "：" + b.reason + "。" + b.suggestion)
          .join("；")
      );
    const workers = members.filter((m) => m.role === "worker" && m.phase !== "KILLED");
    return { team, count: workers.length, unloaded, snapshot: JSON.stringify([team, members]) };
  }
  async reviewLost(owner: string, id: string) {
    const { team, count, snapshot, unloaded } = await this.verifyLost(id);
    const token = randomUUID();
    for (const [key, t] of this.recovery)
      if (t.expires <= Date.now() || t.owner === owner) this.recovery.delete(key);
    this.recovery.set(token, { owner, id, snapshot, unloaded, expires: Date.now() + 120000 });
    return {
      id,
      token,
      scope: "recover",
      unloaded,
      title: team.title,
      projectPath: team.repoRoot ?? team.cwd,
      originId: team.coordinatorThreadId,
      count,
      updated: team.updatedAtMs,
      knownPid: team.ownerPid != null
    };
  }

  protect(id: string, days: -1 | 0 | 7 | 30) {
    if (this.busy.has(id)) throw Error("清理中，请稍后再试");
    if (![-1, 0, 7, 30].includes(days)) throw Error("无效保留期限");
    const team = this.store.getSwarm(id);
    if (!team || reason(team, this.store.listMembers(id))) throw Error("请先结束团队");
    const until = days > 0 ? Date.now() + days * 86400000 : days;
    this.writable().protectStorage(id, until);
    for (const [key, t] of this.tickets) if (t.plan.id === id) this.tickets.delete(key);
    return { protectedUntil: until };
  }
  private team(id: string, scope: Scope) {
    this.store.assertNotProtected(id);
    const team = this.store.getSwarm(id);
    if (!team) throw Error("团队不存在，请刷新");
    const members = this.store.listMembers(id, { includeKilled: true });
    // Only a cache plan can keep a disconnected registration intact. The
    // asynchronous disconnect check is performed at preview and at each write.
    const detachedCache = scope === "cache" && team.status === "ACTIVE";
    const lock = detachedCache ? memberBlocks(members)[0]?.reason : reason(team, members);
    if (lock) throw Error(lock);
    return { team, members, workers: members.filter((m) => m.role === "worker") };
  }
  private assertExclusive(id: string, dir: string) {
    const paths = this.stores().flatMap((db) => db.workspaceReferences(db === this.store ? id : null));
    if (anyPathWithinRoot(new Set(paths), dir)) throw Error("其他团队或共享项目仍在使用此目录");
  }
  private index() {
    const file = path.join(this.codexHome, "state_5.sqlite");
    if (!fs.existsSync(file)) return null;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT id, rollout_path, cwd, attached_thread_parent_id, archived FROM threads")
        .all() as unknown as IndexRow[];
      return new Map(rows.map((r) => [r.id, r]));
    } finally {
      db.close();
    }
  }
  private rollout(file: string, id: string) {
    if (
      !path.isAbsolute(file) ||
      !isPathWithinRoots(
        file,
        ["sessions", "archived_sessions"].map((d) => path.join(this.codexHome, d))
      ) ||
      !path.basename(file).endsWith("-" + id + ".jsonl") ||
      !fs.lstatSync(file).isFile()
    )
      throw Error("无法核对会话文件 " + id);
    return fs.statSync(file);
  }
  async scan(reuseMeasurements = false) {
    const roots = getSwarmPaths(this.home);
    let index: ReturnType<StorageManager["index"]> = null;
    try {
      index = this.index();
    } catch {
      /* Missing or incompatible index: never guess sizes. */
    }
    const known = new Set<string>(),
      registered = new Set<string>();
    const teams = [];
    const jobs: { dir: string; instance: string; team: number }[] = [];
    const rows = this.store.listSwarms(true).map((team, index) => {
      const members = this.store.listMembers(team.swarmId, { includeKilled: true });
      const workers = members.filter((m) => m.role === "worker");
      let pathProblem = false;
      let count = 0;
      for (const m of workers) {
        try {
          const dir = ownedDir(this.home, team.swarmId, m);
          if (!dir) continue;
          known.add(dir);
          count++;
          jobs.push({ dir, instance: m.instanceId, team: index });
        } catch {
          pathProblem = true;
        }
      }
      return { team, members, workers, count, pathProblem };
    });
    // Let dedicated readers walk the trees while the host checks sessions.
    const measurements = (this.deps.inventory ?? new WorkspaceInventory(false)).scan(jobs, reuseMeasurements);
    for (const { team, members, workers, count, pathProblem } of rows) {
      const id = team.swarmId;
      const ids = workers.flatMap((m) => (m.threadId ? [m.threadId] : []));
      if (team.workerTemplateThreadId) ids.push(team.workerTemplateThreadId);
      let historyBytes = 0, unknown = 0;
      let locked = reason(team, members);
      const review = await this.archive.inspect(team, members);
      for (const tid of ids) {
        registered.add(tid);
        const row = index?.get(tid);
        try {
          if (!row) unknown++;
          else historyBytes += this.rollout(row.rollout_path, tid).size;
        } catch {
          unknown++;
        }
      }
      const protectedUntil = this.store.protectedUntil(id);
      if (!locked && (protectedUntil === -1 || protectedUntil > Date.now()))
        locked =
          protectedUntil === -1
            ? "永久保留"
            : "保留至 " + new Date(protectedUntil).toLocaleDateString("zh-CN");
      // Discover by the plugin registry. An archived/missing chat is metadata, never a prerequisite.
      const projectPath = team.repoRoot ?? team.cwd;
      const originId = team.coordinatorThreadId;
      const origin = originId && index?.get(originId);
      const originState =
        !index || !originId ? "unknown" : !origin ? "missing" : origin.archived ? "archived" : "present";
      const projectMissing = !(await fs.promises.stat(projectPath).catch(() => null))?.isDirectory();
      teams.push({
        id,
        projectPath,
        originId,
        originState,
        workers: workers.map((m) => ({ member: m.instanceId, threadId: m.threadId })),
        projectMissing,
        pathProblem,
        ...review,
        canCleanCache: !locked || (team.status === "ACTIVE" && review.canArchive),
        repairCandidate: repairCandidate(team, members),
        reminder: review.archivedAt !== null && Date.now() - review.archivedAt >= 30 * DAY && !locked,
        protectedUntil,
        title: team.title,
        status: team.status,
        locked,
        bytes: 0,
        caches: [] as CacheEntry[],
        cacheBytes: 0,
        count,
        historyBytes,
        unknown,
        threads: ids.length,
        messages: team.headSeq
      });
    }
    const dirs = [roots.worktreesDir, roots.clonesDir];
    const orphans = dirs
      .flatMap(entries)
      .flatMap(entries)
      .filter((d) => !known.has(d));
    const checked = new Map<string, boolean>();
    for (const row of index?.values() ?? []) {
      if (!row.attached_thread_parent_id || registered.has(row.id) || !row.cwd) continue;
      if (!checked.has(row.cwd)) checked.set(row.cwd, isPathWithinRoots(row.cwd, dirs));
      if (checked.get(row.cwd)) orphans.push("附属线程 " + row.id);
    }
    const readings = await measurements;
    for (const [i, job] of jobs.entries()) {
      const row = teams[job.team]!;
      const reading = readings[i];
      if (!reading) row.pathProblem = true;
      else {
        row.bytes += reading.bytes;
        row.caches.push(...reading.caches);
        row.cacheBytes += reading.caches.reduce((n, c) => n + c.bytes, 0);
      }
    }
    const boardBytes = [roots.sqlitePath, roots.sqlitePath + "-wal"].reduce(
      (n, f) => n + (fs.statSync(f, { throwIfNoEntry: false })?.size ?? 0),
      0
    );
    return { teams, orphans, boardBytes };
  }

  private async readIdle(id: string) {
    const { thread } = await this.host.request<{
      thread: { id: string; path: string; attachedToThreadId: string | null; status: { type: string } };
    }>("thread/read", { threadId: id, includeTurns: false });
    if (thread.id !== id) throw new ThreadNotIdle("会话 ID 与宿主记录不匹配：" + id);
    if (!["notLoaded", "idle"].includes(thread.status.type))
      throw new ThreadNotIdle((thread.status.type === "active" ? "会话仍在运行：" : "会话状态未知：") + id);
    return thread;
  }
  private async thread(id: string, template: boolean, allowed: Set<string>) {
    const thread = await this.readIdle(id);
    const parent = thread.attachedToThreadId;
    if (template ? parent != null : !parent || parent === id || !allowed.has(parent))
      throw Error("无法核对附属线程归属：" + id);
    const stat = this.rollout(thread.path, id);
    if (template) {
      // A template is a private, synthetic Codex thread, not the user's chat.
      const text = await fs.promises.readFile(thread.path, "utf8");
      let marker = false;
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        const { type, payload } = JSON.parse(line);
        if (type === "event_msg" && payload?.type === "user_message") throw Error("模板含用户会话，禁止清理");
        if (type !== "response_item" || payload?.type !== "message") continue;
        if (
          payload.role === "user" &&
          payload.content.some(
            (c: { text?: string }) => typeof c.text !== "string" || !isSyntheticRolloutUserText(c.text)
          )
        )
          throw Error("模板含用户会话，禁止清理");
        if (
          payload.role === "developer" &&
          payload.content?.some(
            (c: { type: string; text: string }) =>
              c.type === "input_text" && c.text === "Codex Swarm worker template."
          )
        )
          marker = true;
      }
      if (!marker) throw Error("缺少 Swarm 模板标识");
    }
    return { id, file: thread.path, bytes: stat.size, modified: stat.mtimeMs, parent };
  }

  // Display-only inventory for skipped teams, never an execution ticket.
  async observeLockedCaches(id: string, kind?: CacheKind) {
    const team = this.store.getSwarm(id);
    if (!team) return;
    const members = this.store.listMembers(id);
    const until = this.store.protectedUntil(id);
    if (!reason(team, members) && until !== -1 && until <= Date.now()) return;
    const caches: CacheEntry[] = [];
    for (const worker of members) {
      if (worker.role !== "worker") continue;
      const root = ownedDir(this.home, id, worker);
      if (root) {
        const inventory = await inspectWorkspace(root, worker.instanceId);
        caches.push(...inventory.caches.filter((c) => !kind || c.kind === kind));
      }
    }
    if (!caches.length) return;
    return {
      title: team.title,
      originId: team.coordinatorThreadId,
      caches,
      bytes: caches.reduce((n, c) => n + c.bytes, 0)
    };
  }

  private async cachePlan(id: string, workers: MemberRecord[], cacheKind?: CacheKind) {
    const caches: CacheEntry[] = [];
    const cacheSkips: string[] = [];
    const inspect = async (m: MemberRecord) => {
      const accepted: CacheEntry[] = [], skipped: string[] = [];
      try {
        const dir = ownedDir(this.home, id, m);
        if (!dir) return;
        const candidates = (await inspectWorkspace(dir, m.instanceId)).caches.filter(
          (c) => !cacheKind || c.kind === cacheKind
        );
        if (!candidates.length) return;
        this.assertExclusive(id, dir);
        if (m.threadId) await this.readIdle(m.threadId);
        for (const entry of candidates) {
          try {
            await verifyCache(dir, entry);
            await assertRemovable(entry.dir);
            accepted.push(entry);
          } catch (e) {
            skipped.push(
              m.instanceId + " · " + entry.dir + "：" + (e instanceof Error ? e.message : "无法核验缓存")
            );
          }
        }
      } catch (e) {
        skipped.push(m.instanceId + "：" + (e instanceof Error ? e.message : "无法核验工作区"));
      }
      return { accepted, skipped };
    };
    for (let i = 0; i < workers.length; i += 3) {
      const rows = await Promise.all(workers.slice(i, i + 3).map(inspect));
      for (const row of rows) if (row) {
        caches.push(...row.accepted);
        cacheSkips.push(...row.skipped);
      }
    }
    if (!caches.length) throw Error(cacheSkips.join("；") || "没有符合条件的独立构建缓存");
    return { caches, cacheSkips };
  }

  async plan(id: string, scope: Scope, cacheKind?: CacheKind): Promise<Plan> {
    if (!scopes.includes(scope) || (cacheKind !== undefined && scope !== "cache"))
      throw Error("无效清理范围");
    const { team, workers, members } = this.team(id, scope);
    if (team.status === "ACTIVE") {
      const review = await this.archive.inspect(team, members);
      if (!review.canArchive) throw Error("团队尚未结束：" + review.blockers[0]?.reason);
    }
    const protectionRevision = this.store.protectionRevision(id);
    const changed = this.store.archiveTime(id);
    const risks: Plan["risks"] = [];
    const workspaceSkips: Plan["workspaceSkips"] = [];
    const workspaces: Plan["workspaces"] = [];
    const threads: ThreadTarget[] = [];
    const { caches, cacheSkips } =
      scope === "cache" ? await this.cachePlan(id, workers, cacheKind) : { caches: [], cacheSkips: [] };
    if (scope === "workspace" || scope === "all") {
      const inspect = async (m: MemberRecord) => {
        if (scope === "workspace" && m.threadId && m.workspaceMode !== "inherit")
          await this.readIdle(m.threadId);
        const target = workspaceTarget(this.home, team, m);
        if (!target) return;
        this.assertExclusive(id, target.dir);
        try {
          await checkWorkspaceRemoval(target);
        } catch (error) {
          // Full cleanup must never forget a workspace that could not be removed.
          if (!(error instanceof RemovalBlocked) || scope !== "workspace") throw error;
          return { skip: { instance: m.instanceId, threadId: m.threadId, issues: error.issues } };
        }
        const warnings = await workspaceRisks(target);
        const workspace = { ...target, ...(await measure(target.dir)), instance: m.instanceId, threadId: m.threadId };
        return { risk: { member: m.instanceId, warnings }, workspace };
      };
      // Only read-only preflight overlaps. Keep the original member order in
      // the manifest and leave last-moment checks and removals sequential.
      for (let i = 0; i < workers.length; i += 4) {
        const group = await Promise.allSettled(workers.slice(i, i + 4).map(inspect));
        for (const result of group) {
          if (result.status === "rejected") throw result.reason;
          if (!result.value) continue;
          if (result.value.skip) {
            workspaceSkips.push(result.value.skip);
            continue;
          }
          risks.push(result.value.risk);
          workspaces.push(result.value.workspace);
        }
      }
    }
    if (scope === "history" || scope === "all") {
      const ids = this.store.listWorkerThreadIdsForCleanup(id);
      const template = team.workerTemplateThreadId;
      if (ids.length && !template) throw Error("无模板关联，不能安全清理旧版线程");
      if (template) ids.push(template);
      const allowed = new Set(ids);
      if (allowed.size !== ids.length) throw Error("会话标识冲突");
      for (const db of this.stores())
        for (const s of db.listSwarms(true)) {
          if (
            (s.coordinatorThreadId && allowed.has(s.coordinatorThreadId)) ||
            ((db !== this.store || s.swarmId !== id) &&
              ((s.workerTemplateThreadId && allowed.has(s.workerTemplateThreadId)) ||
                db.listWorkerThreadIdsForCleanup(s.swarmId).some((t) => allowed.has(t))))
          )
            throw Error("会话被其他团队或主聊天引用");
        }
      const index = this.index();
      for (const row of index?.values() ?? []) {
        if (
          row.attached_thread_parent_id &&
          allowed.has(row.attached_thread_parent_id) &&
          !allowed.has(row.id)
        )
          throw Error("存在未登记的附属线程");
      }
      for (const tid of ids) {
        const target = await this.thread(tid, tid === template, allowed);
        if (index && (!index.has(tid) || index.get(tid)?.attached_thread_parent_id !== target.parent))
          throw Error("线程与本机索引不匹配");
        if (target.parent && !ids.slice(ids.indexOf(tid) + 1).includes(target.parent))
          throw Error("线程依赖顺序异常");
        threads.push(target);
      }
    }
    if (workspaceSkips.length && !workspaces.length)
      throw Error(workspaceSkips.map(describeWorkspaceSkip).join("；"));
    if (scope !== "all" && !threads.length && !workspaces.length && !caches.length)
      throw Error("没有可清理的项目");
    return {
      id,
      scope,
      title: team.title,
      projectPath: team.repoRoot ?? team.cwd,
      originId: team.coordinatorThreadId,
      revision: team.updatedAtMs,
      status: team.status,
      changed,
      protectionRevision,
      risks,
      workspaceSkips,
      messages: team.headSeq,
      workspaces,
      threads,
      ...(cacheKind ? { cacheKind } : {}),
      caches,
      cacheSkips,
      bytes: [...workspaces, ...threads, ...caches].reduce((n, t) => n + t.bytes, 0)
    };
  }

  async preview(owner: string, id: string, scope: Scope, cacheKind?: CacheKind) {
    const plan = await this.plan(id, scope, cacheKind);
    const token = randomUUID();
    for (const [key, t] of this.tickets)
      if (t.expires <= Date.now() || t.owner === owner) this.tickets.delete(key);
    const expires = Date.now() + CLEANUP_PREVIEW_TTL_MS;
    this.tickets.set(token, { owner, plan, expires });
    return { ...plan, token, expires };
  }
  async confirm(owner: string, token: string, discardWorkspaces = false) {
    const lost = this.recovery.get(token);
    if (lost) {
      if (lost.owner !== owner || lost.expires <= Date.now()) throw Error("核验已失效");
      this.recovery.delete(token);
      const fresh = await this.verifyLost(lost.id);
      if (fresh.snapshot !== lost.snapshot || !isDeepStrictEqual(fresh.unloaded, lost.unloaded))
        throw Error("团队状态已变化，请重新核验");
      this.writable().endDisconnected(lost.id, lost.snapshot);
      return { ended: true, removedBytes: 0, workspaces: 0, threads: 0, boardRemoved: false };
    }
    const ticket = this.tickets.get(token);
    if (!ticket || ticket.owner !== owner || ticket.expires <= Date.now())
      throw Error("确认已失效，请重新预览");
    if (ticket.plan.workspaces.length && !discardWorkspaces)
      throw Error("请单独确认丢弃独立目录内的全部成果");
    this.tickets.delete(token);
    return this.execute(ticket.plan, discardWorkspaces);
  }

  private unchanged(plan: Plan) {
    const data = this.team(plan.id, plan.scope);
    if (
      data.team.status !== plan.status ||
      data.team.updatedAtMs !== plan.revision ||
      this.store.archiveTime(plan.id) !== plan.changed ||
      this.store.protectionRevision(plan.id) !== plan.protectionRevision
    )
      throw Error("团队状态或保护期已变更，请重新预览");
    return data;
  }

  private cacheOwner(plan: Plan, entry: CacheEntry) {
    const { workers } = this.unchanged(plan);
    const worker = workers.find((m) => m.instanceId === entry.instance);
    const root = worker && ownedDir(this.home, plan.id, worker);
    if (!root) throw Error("工作区或团队状态已变更");
    this.assertExclusive(plan.id, root);
    assertCachePath(root, entry);
    return { root, thread: worker.threadId };
  }

  private async clearCaches(plan: Plan, onWrite?: () => void, report?: ReportItem) {
    // Only server-discovered directories, never a workspace or thread removal.
    let removedBytes = 0;
    for (const entry of plan.caches) {
      const item: CleanupItem = { kind: "cache", name: entry.dir, instance: entry.instance, bytes: entry.bytes };
      report?.("checking", item);
      const owner = this.cacheOwner(plan, entry);
      if (owner.thread) await this.readIdle(owner.thread);
      await assertRemovable(entry.dir);
      // An earlier directory or host round trip may have taken seconds. Recheck
      // this exact subtree and Git index, then synchronously validate ownership.
      const current = await inspectWorkspace(entry.dir, entry.instance);
      if (!isDeepStrictEqual(current.caches, [entry])) throw Error("缓存内容已变更，请重新预览");
      await verifyCache(owner.root, entry);
      if (plan.status === "ACTIVE") {
        const { team, members } = this.unchanged(plan);
        const block = await disconnectBlock(team, members, !!this.deps.owned?.has(plan.id));
        if (block || this.deps.owned?.has(plan.id)) throw Error(block?.reason ?? "服务已接管团队");
        const latest = this.unchanged(plan);
        if (!isDeepStrictEqual(team, latest.team) || !isDeepStrictEqual(members, latest.members))
          throw Error("团队状态已变更，请重新预览");
      }
      if (!isDeepStrictEqual(this.cacheOwner(plan, entry), owner)) throw Error("工作区归属已变更");
      this.deps.inventory?.invalidate(owner.root);
      onWrite?.();
      await fs.promises.rm(entry.dir, { recursive: true, force: false });
      removedBytes += entry.bytes;
      report?.("removed", item);
    }
    return { removedBytes, workspaces: 0, threads: 0, caches: plan.caches.length, boardRemoved: false };
  }

  async execute(plan: Plan, discardWorkspaces: boolean, onWrite?: () => void, report?: ReportItem) {
    const { id, scope } = plan;
    if (this.busy.has(id)) throw Error("正在清理该团队");
    this.busy.add(id);
    let removedBytes = 0;
    try {
      if (plan.workspaces.length && !discardWorkspaces) throw Error("请单独确认丢弃独立目录内的全部成果");
      const freshPlan = await this.plan(id, scope, plan.cacheKind);
      if (!isDeepStrictEqual(plan, freshPlan)) {
        const detail = freshPlan.workspaceSkips.map(describeWorkspaceSkip).join("；");
        throw Error("预览后目标已变，请重新检查" + (detail ? "：" + detail : ""));
      }
      if (scope === "cache") return await this.clearCaches(freshPlan, onWrite, report);
      for (const item of freshPlan.workspaces) {
        const { bytes, files, instance, identity, lastChange, threadId, ...target } = item;
        const step: CleanupItem = { kind: "workspace", name: target.dir, instance, bytes };
        report?.("checking", step);
        const validate = () => {
          const { team, workers } = this.unchanged(plan);
          const worker = workers.find((w) => w.instanceId === instance);
          if (
            !worker ||
            worker.threadId !== threadId ||
            !isDeepStrictEqual(target, workspaceTarget(this.home, team, worker)) ||
            directoryIdentity(target.dir) !== identity
          )
            throw Error("工作区已变更");
          this.assertExclusive(id, target.dir);
        };
        validate();
        await removeWorkspace(target, async () => {
          if (threadId) await this.readIdle(threadId);
          validate();
          await assertRemovable(target.dir);
          const risk = plan.risks.find((r) => r.member === instance);
          if (
            !isDeepStrictEqual(risk?.warnings, await workspaceRisks(target)) ||
            !isDeepStrictEqual({ bytes, files, identity, lastChange }, await measure(target.dir))
          )
            throw Error("工作空间内容或风险已变更，请重新预览");
          validate();
          this.deps.inventory?.invalidate(target.dir);
          onWrite?.();
        });
        removedBytes += bytes;
        report?.("removed", step);
      }
      for (const item of plan.threads) {
        const step: CleanupItem = { kind: "history", name: item.id, bytes: item.bytes };
        report?.("checking", step);
        const fresh = await this.thread(item.id, !item.parent, new Set(plan.threads.map((t) => t.id)));
        if (!isDeepStrictEqual(fresh, item)) throw Error("会话已变更，请刷新");
        this.unchanged(plan);
        const writer = this.writable();
        onWrite?.();
        await this.host.request("thread/delete", { threadId: item.id });
        if (fs.existsSync(item.file)) throw Error("会话文件仍存在，停止清理");
        writer.forgetDeletedThread(id, item.id);
        removedBytes += item.bytes;
        report?.("removed", step);
      }
      if (scope === "all") {
        const step: CleanupItem = { kind: "board", name: plan.title || id, bytes: 0 };
        report?.("checking", step);
        this.unchanged(plan);
        onWrite?.();
        this.writable().deleteSwarm(id);
        report?.("removed", step);
      }
      return {
        removedBytes,
        workspaces: plan.workspaces.length,
        ...(plan.workspaceSkips.length ? {
          workspaceSkips: plan.workspaceSkips,
          reason: plan.workspaceSkips.map(describeWorkspaceSkip).join("；")
        } : {}),
        threads: plan.threads.length,
        boardRemoved: scope === "all"
      };
    } finally {
      this.busy.delete(id);
    }
  }
}

function describeWorkspaceSkip(item: Plan["workspaceSkips"][number]) {
  return [item.instance, item.threadId, describeIssues(item.issues)].filter(Boolean).join(" · ");
}
