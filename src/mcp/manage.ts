import { z } from "zod";
import { DAY } from "../engine/storage-archive.js";
import { ARCHIVE_DAYS } from "../shared/constants.js";
import { message } from "../engine/storage-batch.js";
import type { StorageLibraries } from "../engine/storage-libraries.js";
import { scopes } from "../engine/storage-manager.js";

const libraries = ["current", "legacy"] as const;
const statuses = ["ACTIVE", "COMPLETED", "ARCHIVED"] as const;
export const cacheKind = z.enum(["rust", "node"]).optional();
const retention = [-1, 0, 7, 30];
const library = z.enum(libraries);
const target = z.object({ library, id: z.string().trim().min(1) }).strict();
export const targets = z
  .array(target)
  .min(1)
  .max(100)
  .refine(
    (rows) => new Set(rows.map((t) => JSON.stringify([t.library, t.id]))).size === rows.length,
    "重复的团队"
  );
const request = z.discriminatedUnion("action", [
  z.object({ action: z.literal("verify_repair"), ...target.shape }).strict(),
  z.object({ action: z.literal("repair"), ...target.shape, reviewId: z.string().uuid() }).strict(),
  z
    .object({
      action: z.literal("list"),
      library: library.optional(),
      search: z.string().optional(),
      status: z.enum(statuses).optional(),
      minIdleDays: z.number().int().nonnegative().optional(),
      blockedOnly: z.boolean().optional(),
      offset: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(100).optional()
    })
    .strict(),
  z.object({ action: z.literal("archive"), targets }).strict(),
  z.object({ action: z.literal("restore"), targets }).strict(),
  z
    .object({
      action: z.literal("protect"),
      targets,
      days: z.union([z.literal(-1), z.literal(0), z.literal(7), z.literal(30)])
    })
    .strict(),
  z
    .object({
      action: z.literal("policy"),
      library,
      days: z
        .number()
        .int()
        .refine((n) => ARCHIVE_DAYS.includes(n))
    })
    .strict(),
  z.object({ action: z.literal("preview_delete"), targets, scope: z.enum(scopes), cacheKind }).strict()
]);

export const manageTool = {
  name: "swarm_manage",
  description:
    "协调者跨会话管理 Swarm 存储。list 查询、统计并诊断，默认返回 30 项。verify_repair 用 library 和 id 核验已结束团队的协调者异常，只有 repairable=true 且用户明确授权时才能用 repair 修复。仅按用户授权修改：archive 逻辑归档（会结束经核验的失联团队），restore 恢复到已结束，protect 保护 -1 永久/0 解除/7/30 天，policy 设置指定库空闲归档天数（0 关闭）。preview_delete 仅准备删除清单；调用 swarm_dashboard，用户在存储管理中核对并确认。不可代替用户确认或用 CLI 绕过。操作目标须使用 list 返回的 library 和 id。",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["list", "archive", "restore", "protect", "policy", "preview_delete", "verify_repair", "repair"]
      },
      library: { type: "string", enum: libraries },
      id: {
        type: "string",
        description: "仅用于历史核验与修复：单个已结束团队的完整 ID，须同时传 library。"
      },
      reviewId: {
        type: "string",
        description:
          "仅 repair：用户授权后使用同一连接、同一团队 verify_repair 返回的单次核验凭证。修复只改协调者状态，不归档、不删除。"
      },
      targets: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        items: {
          type: "object",
          properties: {
            library: { type: "string", enum: libraries },
            id: { type: "string" }
          },
          required: ["library", "id"],
          additionalProperties: false
        }
      },
      scope: {
        type: "string",
        enum: scopes,
        description:
          "cache 仅清理已核验的构建缓存，保留仓库和会话。workspace 删除整个独立目录，history 删除附属会话，all 两者及团队看板。"
      },
      cacheKind: {
        type: "string",
        enum: ["rust", "node"],
        description:
          "仅 scope=cache：rust 为 Cargo 编译目录，node 为本地 node_modules，不填则两者。list 返回的 cacheBytes 已包含于 workspaceBytes，预览时核验 Git。"
      },
      days: { type: "integer", enum: [...new Set([...retention, ...ARCHIVE_DAYS])] },
      search: { type: "string", description: "团队名、项目路径、团队或会话 ID、阻塞成员" },
      status: { type: "string", enum: statuses },
      blockedOnly: {
        type: "boolean",
        description: "包括仅限制自动归档的 autoBlockers。手动归档看 canArchive，缓存清理看 canCleanCache。"
      },
      minIdleDays: { type: "integer", minimum: 0 },
      offset: { type: "integer", minimum: 0 },
      limit: { type: "integer", minimum: 1, maximum: 100 }
    },
    required: ["action"],
    additionalProperties: false
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  _meta: { ui: { visibility: ["app", "model"] } }
};

export async function manage(storage: StorageLibraries, owner: string, args: unknown) {
  const input = request.parse(args);
  if (input.action === "verify_repair")
    return { library: input.library, ...(await storage.get(input.library).reviewRepair(owner, input.id)) };
  if (input.action === "repair") {
    const result = await storage.get(input.library).applyRepair(owner, input.id, input.reviewId);
    storage.batch.invalidate({ id: input.id, library: input.library });
    return { library: input.library, ...result };
  }
  if (input.action === "policy") return { policy: storage.setPolicy(input.library, input.days) };
  if (input.action === "list") {
    const { teams, policy, warning, sizes, orphans } = await storage.scan();
    const now = Date.now();
    const term = input.search?.trim().toLowerCase();
    const matches = teams.filter(
      (t) =>
        (!input.library || t.library === input.library) &&
        (!input.status || t.status === input.status) &&
        (!input.blockedOnly || t.blockers.length || t.autoBlockers.length) &&
        now - t.updated >= (input.minIdleDays ?? 0) * DAY &&
        (!term ||
          [
            t.id,
            t.title,
            t.projectPath,
            t.originId,
            ...t.workers.flatMap((w) => [w.member, w.threadId]),
            ...[...t.blockers, ...t.autoBlockers].flatMap((b) => [b.threadId, b.member])
          ].some((v) => v?.toLowerCase().includes(term)))
    );
    const start = input.offset ?? 0,
      end = start + (input.limit ?? 30);
    const cacheByKind = { rust: 0, node: 0 };
    for (const t of matches) for (const c of t.caches) cacheByKind[c.kind] += c.bytes;
    return {
      policy,
      warning,
      now,
      matched: matches.length,
      workspaceBytes: matches.reduce((n, t) => n + t.bytes, 0),
      cacheByKind,
      cacheBytes: cacheByKind.rust + cacheByKind.node,
      historyBytes: matches.reduce((n, t) => n + t.historyBytes, 0),
      unknownThreads: matches.reduce((n, t) => n + t.unknown, 0),
      databaseBytes: sizes,
      orphanCount: orphans.length,
      nextOffset: end < matches.length ? end : null,
      teams: matches.slice(start, end)
    };
  }
  if (input.action === "preview_delete") {
    const manifest = await storage.batch.preview(owner, input.targets, input.scope, input.cacheKind);
    return {
      ...manifest,
      next: manifest.plans.length
        ? "请打开 swarm_dashboard → 存储管理 → 查看待确认清单。未执行删除。"
        : "没有可删除项。"
    };
  }
  const results = [];
  for (const target of input.targets) {
    try {
      const manager = storage.get(target.library);
      const outcome =
        input.action === "protect"
          ? { status: "ok", ...manager.protect(target.id, input.days) }
          : await manager.transition(target.id, input.action);
      if (input.action === "protect") storage.batch.invalidate(target);
      results.push({ ...target, ...outcome });
    } catch (error) {
      results.push({ ...target, status: "skipped", reason: message(error) });
    }
  }
  return { results };
}
