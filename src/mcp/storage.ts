import { z } from "zod";
import type { StorageLibraries } from "../engine/storage-libraries.js";
import { resource } from "./panel.js";

const library = z.enum(["current", "legacy"]).default("current");
const field = { type: "string", enum: ["current", "legacy"] };
const preview = z
  .object({ library, id: z.string().min(1), scope: z.enum(["workspace", "history", "all", "recover"]) })
  .strict();
const protect = z
  .object({
    library,
    id: z.string().min(1),
    days: z.union([z.literal(-1), z.literal(0), z.literal(7), z.literal(30)])
  })
  .strict();
const confirm = z.object({ library, token: z.string().uuid() }).strict();
const appOnly = { ui: { visibility: ["app"], resourceUri: resource.uri } };
export const storageTools = [
  {
    name: "swarm_storage",
    description: "查看团队存储或预览清理范围。",
    inputSchema: {
      type: "object",
      properties: {
        library: field,
        id: { type: "string" },
        scope: { type: "string", enum: ["workspace", "history", "all", "recover"] }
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
      properties: { library: field, token: { type: "string" } },
      required: ["token"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    _meta: appOnly
  }
];
export async function storageCall(storage: StorageLibraries, owner: string, name: string, args: unknown) {
  try {
    const run = async () => {
      if (name === "swarm_protect") {
        const { library, id, days } = protect.parse(args);
        return storage.get(library).protect(id, days);
      }
      if (name === "swarm_cleanup") {
        const { library, token } = confirm.parse(args);
        return storage.get(library).confirm(owner, token);
      }
      if (z.object({}).strict().safeParse(args).success) return storage.scan();
      const { library, id, scope } = preview.parse(args);
      const manager = storage.get(library);
      if (scope === "recover") return manager.reviewLost(owner, id);
      return manager.preview(owner, id, scope);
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
