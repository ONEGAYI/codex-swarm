import { randomUUID } from "node:crypto";
import type { Library } from "./storage-libraries.js";
import type { Plan, Scope, StorageManager } from "./storage-manager.js";
import { workspaceRisks } from "./storage-workspace.js";
import type { CacheKind } from "./storage-cache.js";

export type Target = { library: Library; id: string };
type Batch = {
  batchToken: string;
  expires: number;
  scope: Scope;
  plans: (Plan & { library: Library; risks: { member: string; warnings: string[] }[] })[];
  skipped: (Target & { status: "skipped"; reason: string })[];
};
export const message = (error: unknown) => (error instanceof Error ? error.message : "操作失败，请重新核验");

// One owner-bound preview per chat across both libraries, not one ticket per row.
// The model sees only the manifest. Only the panel receives the execution token.
export class StorageBatch {
  private readonly tickets = new Map<string, Batch>();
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
    for (const target of targets) {
      try {
        const plan = await this.get(target.library).plan(target.id, scope, cacheKind);
        const risks = [];
        for (const w of plan.workspaces)
          risks.push({ member: w.instance, warnings: await workspaceRisks(w) });
        plans.push({ ...plan, library: target.library, risks });
      } catch (e) {
        skipped.push({ ...target, status: "skipped", reason: message(e) });
      }
    }
    const manifest = { plans, skipped, scope, expires: Date.now() + 120000 };
    if (plans.length) this.tickets.set(owner, { ...manifest, batchToken: randomUUID() });
    return manifest;
  }

  async commit(owner: string, token: string, discard: boolean) {
    const ticket = this.pending(owner);
    if (!ticket || ticket.batchToken !== token) throw Error("确认已失效，请重新预览");
    if (!discard && ticket.plans.some((p) => p.workspaces.length))
      throw Error("请单独确认丢弃独立目录内的全部成果");
    this.cancel(owner);
    const results: (Target & { status: string; reason?: string; removedBytes?: number })[] = [
      ...ticket.skipped
    ];
    for (const { library, risks, ...plan } of ticket.plans) {
      const target = { library, id: plan.id };
      let started = false;
      try {
        const manager = this.get(library);
        const result = await manager.execute(
          plan,
          async (w) => {
            const previous = risks.find((r) => r.member === w.instance);
            if (!previous || (await workspaceRisks(w)).some((r) => !previous.warnings.includes(r)))
              throw Error("工作空间风险已变化，请重新预览");
          },
          () => {
            started = true;
          }
        );
        results.push({ ...target, status: "ok", ...result });
      } catch (e) {
        results.push({ ...target, status: started ? "failed" : "skipped", reason: message(e) });
      }
    }
    return { results };
  }
}
