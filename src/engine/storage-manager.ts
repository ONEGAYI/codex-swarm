import { isSyntheticRolloutUserText } from "./worker-transport.js";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isPathWithinRoots } from "../shared/paths.js";
import type { SwarmStore } from "../store/swarm-store.js";
import type { IAppServerClient, MemberRecord, SwarmRecord } from "../shared/contracts.js";
import { getSwarmPaths } from "../shared/constants.js";
import { inspectGit, measure, ownedDir, removeChecked, type WorkspaceTarget } from "./storage-workspace.js";

type Scope = "workspace" | "history" | "all";
type ThreadTarget = { id: string; file: string; bytes: number; modified: number; parent: string | null };
type Plan = {
  id: string;
  scope: Scope;
  title: string;
  projectPath: string;
  originId: string | null;
  revision: number;
  messages: number;
  workspaces: (WorkspaceTarget & { bytes: number; files: number; instance: string })[];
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
  if (team.status !== "COMPLETED" && team.status !== "ARCHIVED") return "团队尚未结束，等待中的团队也受保护";
  if (members.some((m) => m.activeTurnId || !["stopped", "killed"].includes(m.runState)))
    return "成员仍在运行或等待";
  return "";
}

export class StorageManager {
  private readonly tickets = new Map<string, Ticket>();
  private readonly busy = new Set<string>();
  constructor(
    private readonly store: SwarmStore,
    private readonly host: Pick<IAppServerClient, "request">,
    private readonly home: string,
    private readonly codexHome: string
  ) {}

  protect(id: string, days: -1 | 0 | 7 | 30) {
    if (this.busy.has(id)) throw Error("清理中，请稍后再试");
    if (![-1, 0, 7, 30].includes(days)) throw Error("无效保留期限");
    const team = this.store.getSwarm(id);
    if (!team || reason(team, this.store.listMembers(id))) throw Error("请先结束团队");
    const until = days > 0 ? Date.now() + days * 86400000 : days;
    this.store.protectStorage(id, until);
    for (const [key, t] of this.tickets) if (t.plan.id === id) this.tickets.delete(key);
    return { protectedUntil: until };
  }
  private team(id: string) {
    this.store.assertNotProtected(id);
    const team = this.store.getSwarm(id);
    if (!team) throw Error("团队不存在，请刷新");
    const members = this.store.listMembers(id, { includeKilled: true });
    const lock = reason(team, members);
    if (lock) throw Error(lock);
    return { team, workers: members.filter((m) => m.role === "worker") };
  }
  private assertExclusive(id: string, dir: string) {
    for (const team of this.store.listSwarms(true)) {
      const paths = [
        team.cwd,
        team.repoRoot,
        ...this.store
          .listMembers(team.swarmId, { includeKilled: true })
          .filter((m) => team.swarmId !== id || m.workspaceMode === "inherit")
          .map((m) => m.workspacePath)
      ];
      if (paths.some((p) => p && isPathWithinRoots(p, [dir]))) throw Error("其他团队或共享项目仍在使用此目录");
    }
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
  async scan() {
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
    for (const team of this.store.listSwarms(true)) {
      const id = team.swarmId;
      const members = this.store.listMembers(id, { includeKilled: true });
      const workers = members.filter((m) => m.role === "worker");
      const ids = workers.flatMap((m) => (m.threadId ? [m.threadId] : []));
      if (team.workerTemplateThreadId) ids.push(team.workerTemplateThreadId);
      let bytes = 0,
        historyBytes = 0,
        count = 0,
        unknown = 0;
      let locked = reason(team, members);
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
      for (const m of workers) {
        try {
          const dir = ownedDir(this.home, id, m);
          if (!dir) continue;
          known.add(dir);
          count++;
          bytes += (await measure(dir)).bytes;
        } catch {
          locked = "目录归属或容量待核实";
        }
      }
      const protectedUntil = this.store.protectedUntil(id);
      if (!locked && (protectedUntil === -1 || protectedUntil > Date.now()))
        locked =
          protectedUntil === -1 ? "永久保留" : "保留至 " + new Date(protectedUntil).toLocaleDateString("zh-CN");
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
        projectMissing,
        protectedUntil,
        title: team.title,
        status: team.status,
        updated: team.updatedAtMs,
        locked,
        bytes,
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
    for (const row of index?.values() ?? []) {
      if (
        row.attached_thread_parent_id &&
        !registered.has(row.id) &&
        row.cwd &&
        isPathWithinRoots(row.cwd, dirs)
      )
        orphans.push("附属线程 " + row.id);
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
    if (thread.id !== id || !["notLoaded", "idle"].includes(thread.status.type))
      throw Error("会话仍在运行或状态未知：" + id);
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

  private async plan(id: string, scope: Scope): Promise<Plan> {
    const { team, workers } = this.team(id);
    const workspaces: Plan["workspaces"] = [];
    const threads: ThreadTarget[] = [];
    for (const m of workers) {
      if (scope === "workspace" && m.threadId && m.workspaceMode !== "inherit") await this.readIdle(m.threadId);
      const target = await inspectGit(this.home, team, m);
      if (target) this.assertExclusive(id, target.dir);
      if (target && scope !== "history")
        workspaces.push({ ...target, ...(await measure(target.dir)), instance: m.instanceId });
    }
    if (scope !== "workspace") {
      const ids = this.store.listWorkerThreadIdsForCleanup(id);
      const template = team.workerTemplateThreadId;
      if (ids.length && !template) throw Error("无模板关联，不能安全清理旧版线程");
      if (template) ids.push(template);
      const allowed = new Set(ids);
      if (allowed.size !== ids.length) throw Error("会话标识冲突");
      for (const s of this.store.listSwarms(true)) {
        if (
          (s.coordinatorThreadId && allowed.has(s.coordinatorThreadId)) ||
          (s.swarmId !== id &&
            ((s.workerTemplateThreadId && allowed.has(s.workerTemplateThreadId)) ||
              this.store.listWorkerThreadIdsForCleanup(s.swarmId).some((t) => allowed.has(t))))
        )
          throw Error("会话被其他团队或主聊天引用");
      }
      const index = this.index();
      for (const row of index?.values() ?? []) {
        if (row.attached_thread_parent_id && allowed.has(row.attached_thread_parent_id) && !allowed.has(row.id))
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
    if (scope !== "all" && !threads.length && !workspaces.length) throw Error("没有可清理的项目");
    return {
      id,
      scope,
      title: team.title,
      projectPath: team.repoRoot ?? team.cwd,
      originId: team.coordinatorThreadId,
      revision: team.updatedAtMs,
      messages: team.headSeq,
      workspaces,
      threads,
      bytes: [...workspaces, ...threads].reduce((n, t) => n + t.bytes, 0)
    };
  }

  async preview(owner: string, id: string, scope: Scope) {
    if (!["workspace", "history", "all"].includes(scope)) throw Error("请选择清理范围");
    const plan = await this.plan(id, scope);
    const token = randomUUID();
    for (const [key, t] of this.tickets)
      if (t.expires <= Date.now() || t.owner === owner) this.tickets.delete(key);
    this.tickets.set(token, { owner, plan, expires: Date.now() + 120000 });
    return { ...plan, token };
  }
  async confirm(owner: string, token: string) {
    const ticket = this.tickets.get(token);
    if (!ticket || ticket.owner !== owner || ticket.expires <= Date.now())
      throw Error("确认已失效，请重新预览");
    this.tickets.delete(token);
    const { plan } = ticket;
    const { id, scope } = plan;
    if (this.busy.has(id)) throw Error("正在清理该团队");
    this.busy.add(id);
    let removedBytes = 0;
    try {
      if (!isDeepStrictEqual(plan, await this.plan(id, scope))) throw Error("预览后状态已变，请重新检查");
      for (const item of plan.workspaces) {
        const { team, workers } = this.team(id);
        const m = workers.find((w) => w.instanceId === item.instance);
        const { bytes, files, instance, ...target } = item;
        if (m?.threadId) await this.readIdle(m.threadId);
        if (!m || !isDeepStrictEqual(target, await inspectGit(this.home, team, m))) throw Error("工作区已变更");
        this.team(id);
        this.assertExclusive(id, target.dir);
        await removeChecked(target);
        removedBytes += bytes;
      }
      for (const item of plan.threads) {
        const fresh = await this.thread(item.id, !item.parent, new Set(plan.threads.map((t) => t.id)));
        if (!isDeepStrictEqual(fresh, item)) throw Error("会话已变更，请刷新");
        this.team(id);
        await this.host.request("thread/delete", { threadId: item.id });
        if (fs.existsSync(item.file)) throw Error("会话文件仍存在，停止清理");
        this.store.forgetDeletedThread(id, item.id);
        removedBytes += item.bytes;
      }
      if (scope === "all") {
        this.team(id);
        this.store.deleteSwarm(id);
      }
      return {
        removedBytes,
        workspaces: plan.workspaces.length,
        threads: plan.threads.length,
        boardRemoved: scope === "all"
      };
    } finally {
      this.busy.delete(id);
    }
  }
}
