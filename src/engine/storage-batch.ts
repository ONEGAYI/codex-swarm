import { randomUUID } from "node:crypto";
import { CLEANUP_PREVIEW_TTL_MS } from "../shared/constants.js";
import type { Library } from "./storage-libraries.js";
import type { CleanupItem, Plan, Scope, StorageManager } from "./storage-manager.js";
import type { CacheKind } from "./storage-cache.js";

export type Target = { library: Library; id: string };
type Batch = {
  batchToken: string;
  expires: number;
  scope: Scope;
  plans: (Plan & { library: Library })[];
  skipped: (Target & {
    status: "skipped";
    reason: string;
    observed?: Awaited<ReturnType<StorageManager["observeLockedCaches"]>>;
  })[];
};
export const message = (error: unknown) => (error instanceof Error ? error.message : "操作失败，请重新核验");

type Result = Target & {
  status: string;
  reason?: string;
  removedBytes?: number;
  caches?: number;
};
type Progress = {
  id: string;
  scope: Scope;
  stage: "verifying" | "checking" | "deleting" | "finished";
  teamIndex: number;
  teamCount: number;
  excludedTeams: number;
  team: (Target & { title: string }) | null;
  current: CleanupItem | null;
  total: number;
  completed: number;
  skipped: number;
  failed: number;
  remaining: number;
  remainingBytes: number;
  removedBytes: number;
  finishedAt?: number;
  results?: Result[];
};

function itemCount(plan: Plan) {
  return plan.workspaces.length + plan.threads.length + plan.caches.length + Number(plan.scope === "all");
}

// One owner-bound preview per chat across both libraries, not one ticket per row.
// The model sees only the manifest. Only the panel receives the execution token.
export class StorageBatch {
  private readonly tickets = new Map<string, Batch>();
  // The id identifies a read-only receipt. It cannot be used to confirm a deletion.
  private readonly jobs = new Map<string, { state: Progress; done: Promise<void> }>();
  private closing = false;
  constructor(private readonly get: (library: Library) => StorageManager) {}

  pending(owner: string) {
    for (const [key, value] of this.tickets) if (value.expires <= Date.now()) this.tickets.delete(key);
    return this.tickets.get(owner);
  }

  cancel(owner: string) {
    this.tickets.delete(owner);
  }

  invalidate(target: Target) {
    for (const [owner, ticket] of this.tickets)
      if (ticket.plans.some((p) => p.id === target.id && p.library === target.library)) this.cancel(owner);
  }

  async preview(owner: string, targets: Target[], scope: Scope, cacheKind?: CacheKind) {
    if (cacheKind && scope !== "cache") throw Error("仅缓存清理可以指定缓存类型");
    this.pending(owner);
    this.cancel(owner);
    const plans: Batch["plans"] = [],
      skipped: Batch["skipped"] = [];
    const inspect = async (target: Target) => {
      try {
        const plan = await this.get(target.library).plan(target.id, scope, cacheKind);
        return { plan: { ...plan, library: target.library } };
      } catch (e) {
        let observed;
        if (scope === "cache") {
          try {
            observed = await this.get(target.library).observeLockedCaches(target.id, cacheKind);
          } catch {
            /* Preserve the original refusal if the library or directory is unavailable. */
          }
        }
        return { skip: { ...target, status: "skipped" as const, reason: message(e), ...(observed ? { observed } : {}) } };
      }
    };
    // Previews are independent reads; confirmations still run one team at a time.
    for (let i = 0; i < targets.length; i += 3) {
      const group = await Promise.all(targets.slice(i, i + 3).map(inspect));
      for (const entry of group) {
        if (entry.plan) plans.push(entry.plan);
        else skipped.push(entry.skip);
      }
    }
    const manifest = { plans, skipped, scope, expires: Date.now() + CLEANUP_PREVIEW_TTL_MS };
    if (plans.length) this.tickets.set(owner, { ...manifest, batchToken: randomUUID() });
    return manifest;
  }

  progress(owner: string, id: string = "latest") {
    const state = this.jobs.get(owner)?.state;
    if (id !== "latest" && state?.id !== id) throw Error("清理进度不可用，请刷新存储核对结果");
    return state ? structuredClone(state) : null;
  }

  async stop() {
    this.closing = true;
    await Promise.all(Array.from(this.jobs.values(), (job) => job.done));
  }

  start(owner: string, token: string, discard: boolean) {
    if (this.closing) throw Error("服务正在关闭");
    const previous = this.jobs.get(owner);
    if (previous && previous.state.stage !== "finished") throw Error("此聊天已有清理任务，请查看进度");
    const ticket = this.pending(owner);
    if (!ticket || ticket.batchToken !== token) throw Error("确认已失效，请重新预览");
    if (!discard && ticket.plans.some((p) => p.workspaces.length))
      throw Error("请单独确认丢弃独立目录内的全部成果");
    this.cancel(owner);
    const total = ticket.plans.reduce((n, plan) => n + itemCount(plan), 0);
    const excluded = ticket.plans.reduce((n, plan) => n + plan.workspaceSkips.length, 0);
    const state: Progress = {
      id: randomUUID(),
      scope: ticket.scope,
      stage: "verifying",
      teamIndex: 0,
      teamCount: ticket.plans.length,
      excludedTeams: ticket.skipped.length,
      team: null,
      current: null,
      total: total + excluded,
      completed: 0,
      skipped: excluded,
      failed: 0,
      remaining: total,
      remainingBytes: ticket.plans.reduce((n, plan) => n + plan.bytes, 0),
      removedBytes: 0
    };
    const done = this.run(ticket, discard, state).then(() => {
      setTimeout(() => {
        if (this.jobs.get(owner)?.state === state) this.jobs.delete(owner);
      }, 600_000).unref();
    });
    this.jobs.set(owner, { state, done });
    return structuredClone(state);
  }

  // Existing clients still wait for a single final receipt.
  async commit(owner: string, token: string, discard: boolean) {
    this.start(owner, token, discard);
    const job = this.jobs.get(owner)!;
    await job.done;
    return { results: job.state.results! };
  }

  private async run(ticket: Batch, discard: boolean, state: Progress) {
    const results: Result[] = [...ticket.skipped];
    for (const { library, ...plan } of ticket.plans) {
      const target = { library, id: plan.id };
      state.team = { ...target, title: plan.title };
      state.teamIndex++;
      state.stage = "verifying";
      state.current = null;
      const before = state.completed;
      const bytesBefore = state.removedBytes;
      let started = false;
      try {
        const manager = this.get(library);
        const result = await manager.execute(
          plan,
          discard,
          () => {
            started = true;
            state.stage = "deleting";
          },
          (stage, item) => {
            if (stage === "checking") {
              state.stage = stage;
              state.current = item;
            } else {
              state.completed++;
              state.remaining--;
              state.removedBytes += item.bytes;
              state.remainingBytes -= item.bytes;
            }
          }
        );
        results.push({ ...target, status: plan.workspaceSkips.length ? "partial" : "ok", ...result });
      } catch (e) {
        // A failed team may already have removed some of its items. Keep those
        // successes, account for the failed item and skip the untouched tail.
        const completed = state.completed - before;
        const removedBytes = state.removedBytes - bytesBefore;
        const unprocessed = itemCount(plan) - completed;
        const failed = Number(started && unprocessed > 0);
        state.failed += failed;
        state.skipped += unprocessed - failed;
        state.remaining -= unprocessed;
        state.remainingBytes -= plan.bytes - removedBytes;
        results.push({
          ...target,
          status: started ? "failed" : "skipped",
          reason: message(e),
          removedBytes,
          ...(plan.scope === "cache" ? { caches: completed } : {})
        });
      }
    }
    state.stage = "finished";
    state.finishedAt = Date.now();
    state.current = null;
    state.results = results;
  }
}
