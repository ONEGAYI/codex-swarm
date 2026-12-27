import { z } from "zod";
import type { StorageLibraries } from "../engine/storage-libraries.js";
import { resource } from "./panel.js";
import { manage, manageTool, targets, cacheKind } from "./manage.js";
import { scopes } from "../engine/storage-manager.js";

const library = z.enum(["current", "legacy"]).default("current");
const field = { type: "string", enum: ["current", "legacy"] };
const preview = z
  .object({ library, id: z.string().min(1), scope: z.enum([...scopes, "recover"]), cacheKind })
  .strict();
const protect = z
  .object({
    library,
    id: z.string().min(1),
    days: z.union([z.literal(-1), z.literal(0), z.literal(7), z.literal(30)])
  })
  .strict();
const confirm = z
  .object({ library, token: z.string().uuid(), discardWorkspaces: z.boolean().default(false) })
  .strict();
const pendingQuery = z.object({ pendingOnly: z.literal(true), batchToken: z.string().uuid().optional() }).strict();
const cancelQuery = z.object({ cancelBatch: z.literal(true), batchToken: z.string().uuid().optional() }).strict();
const appOnly = { ui: { visibility: ["app"], resourceUri: resource.uri } };
export const storageTools = [
  manageTool,
  {
    name: "swarm_storage",
    description: "查看团队存储或预览清理范围。",
    inputSchema: {
      type: "object",
      properties: {
        library: field,
        id: { type: "string" },
        scope: { type: "string", enum: [...scopes, "recover"] },
        cacheKind: manageTool.inputSchema.properties.cacheKind,
        targets: manageTool.inputSchema.properties.targets,
        pendingOnly: { type: "boolean", description: "仅读取当前聊天的待确认清单，不扫描存储。" },
        reuseMeasurements: { type: "boolean", description: "面板可复用一分钟内未收到变更通知的目录统计。手动刷新始终重新读取。" },
        batchToken: { type: "string", description: "面板已显示的清单凭证。用于跳过未变清单，或只取消这一份清单。" },
        cancelBatch: { type: "boolean" },
        progress: { type: "string", description: "只读查询此聊天的清理进度：latest 或任务 ID。" }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: appOnly
  },
  {
    name: "swarm_protect",
    description: "设置或解除已结束团队的清理保护期。",
    inputSchema: {
      type: "object",
      properties: { library: field, id: { type: "string" }, days: { type: "integer", enum: [-1, 0, 7, 30] } },
      required: ["id", "days"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: appOnly
  },
  {
    name: "swarm_cleanup",
    description: "执行侧栏已确认的结束失联团队或清理操作。",
    inputSchema: {
      type: "object",
      properties: {
        library: field,
        token: { type: "string" },
        batchToken: { type: "string" },
        track: { type: "boolean" },
        discardWorkspaces: { type: "boolean" }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    _meta: appOnly
  }
];
export async function storageCall(
  storage: StorageLibraries,
  owner: string,
  name: string,
  args: unknown,
  thread: string | null = null
) {
  try {
    storage.checkCaller(thread);
    if (name === "swarm_manage") {
      const data = await manage(storage, owner, args);
      return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
    }
    const run = async () => {
      if (name === "swarm_protect") {
        const { library, id, days } = protect.parse(args);
        const result = storage.get(library).protect(id, days);
        storage.batch.invalidate({ library, id });
        return result;
      }
      if (name === "swarm_cleanup") {
        const batch = z
          .object({
            batchToken: z.string().uuid(),
            discardWorkspaces: z.boolean().default(false),
            track: z.boolean().optional()
          })
          .strict()
          .safeParse(args);
        if (batch.success) {
          const { batchToken, discardWorkspaces, track } = batch.data;
          if (track) return { progress: storage.batch.start(owner, batchToken, discardWorkspaces) };
          return storage.batch.commit(owner, batchToken, discardWorkspaces);
        }
        const { library, token, discardWorkspaces } = confirm.parse(args);
        return storage.get(library).confirm(owner, token, discardWorkspaces);
      }
      if (name !== "swarm_storage") throw Error("未知存储操作");
      const query = pendingQuery.safeParse(args);
      if (query.success) {
        const pending = storage.batch.pending(owner);
        if (pending && pending.batchToken === query.data.batchToken) return { unchanged: true };
        return { pending: pending ?? null };
      }
      const progress = z
        .object({ progress: z.union([z.literal("latest"), z.string().uuid()]) })
        .strict()
        .safeParse(args);
      if (progress.success) return { progress: storage.batch.progress(owner, progress.data.progress) };
      const inventory = z.object({ reuseMeasurements: z.boolean().optional() }).strict().safeParse(args);
      if (inventory.success)
        return { ...(await storage.scan(inventory.data.reuseMeasurements)), pending: storage.batch.pending(owner) };
      const cancel = cancelQuery.safeParse(args);
      if (cancel.success) {
        // An agent can publish a new manifest while an earlier preview is open.
        if (cancel.data.batchToken && storage.batch.pending(owner)?.batchToken !== cancel.data.batchToken)
          return { cancelled: false };
        storage.batch.cancel(owner);
        return { cancelled: true };
      }
      const batch = z
        .object({ targets, scope: z.enum(scopes), cacheKind })
        .strict()
        .safeParse(args);
      if (batch.success) {
        const plan = await storage.batch.preview(
          owner,
          batch.data.targets,
          batch.data.scope,
          batch.data.cacheKind
        );
        return storage.batch.pending(owner) ?? plan;
      }
      const { library, id, scope, cacheKind: selected } = preview.parse(args);
      if (selected && scope !== "cache") throw Error("仅缓存清理可以指定缓存类型");
      const manager = storage.get(library);
      if (scope === "recover") return manager.reviewLost(owner, id);
      return manager.preview(owner, id, scope, selected);
    };
    return { structuredContent: await run(), content: [{ type: "text", text: "已更新存储视图" }] };
  } catch (error) {
    const text =
      error instanceof z.ZodError
        ? "参数无效，请重新预览。"
        : error instanceof Error
          ? error.message
          : "存储操作未完成";
    return { isError: true, content: [{ type: "text", text }] };
  }
}
