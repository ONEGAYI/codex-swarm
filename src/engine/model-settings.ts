import fs from "node:fs";
import path from "node:path";
import type { IAppServerClient, MemberRecord, SettingsReceipt, SpeedOption, SwarmModelsOutput } from "../shared/contracts.js";
import { SwarmError } from "../shared/errors.js";
import { isPathWithinRoots } from "../shared/paths.js";

export type ModelOption = SwarmModelsOutput["models"][number];
type RawModel = {
  id: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
  defaultReasoningEffort?: string;
  serviceTiers?: { id: string; name: string; description: string }[];
  additionalSpeedTiers?: string[];
  defaultServiceTier?: string | null;
};
type Host = Pick<IAppServerClient, "request">;
type Selection = Pick<MemberRecord, "model" | "effort" | "serviceTier">;

export const speedName = (tier?: string | null) =>
  !tier ? null : tier === "default" ? "standard" : tier === "priority" ? "fast" : tier;

function speeds(m: RawModel): SpeedOption[] {
  const options: SpeedOption[] = [
    { speed: "standard", service_tier: "default", description: "Standard", multiplier: 1 }
  ];
  const tiers = m.serviceTiers ?? (m.additionalSpeedTiers ?? []).map(name => ({
    id: name === "fast" ? "priority" : name, name, description: ""
  }));
  for (const { id, description = "" } of tiers) {
    const speed = speedName(id);
    if (!speed || options.some(o => o.speed === speed)) continue;
    // A pricing multiplier is not a speed. Never assign a universal ratio to Fast.
    const ratio = /(?:^|\s)(\d+(?:\.\d+)?)\s*[x×]\s*(?:speed|faster|速度)/i.exec(description);
    options.push({ speed, service_tier: id, description, multiplier: ratio ? Number(ratio[1]) : null });
  }
  return options;
}

export async function modelCatalog(host: Host, provider?: string | null, includeHidden = false) {
  const models: ModelOption[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await host.request<{ data?: RawModel[]; nextCursor?: string | null }>("model/list", {
      ...(provider ? { modelProvider: provider } : {}),
      ...(includeHidden ? { includeHidden: true } : {}),
      ...(cursor ? { cursor } : {})
    });
    for (const m of page.data ?? []) {
      if (m.hidden && !includeHidden) continue;
      models.push({
        id: m.id,
        display_name: m.displayName ?? m.id,
        default_effort: m.defaultReasoningEffort ?? "medium",
        supported_efforts: (m.supportedReasoningEfforts ?? []).map(e => e.reasoningEffort),
        speeds: speeds(m),
        default_speed: speedName(m.defaultServiceTier) ?? "standard",
        is_default: Boolean(m.isDefault)
      });
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor && cursors.has(cursor)) throw new SwarmError("APP_SERVER_RPC_ERROR", "Repeated model/list cursor");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return models;
}

// One fresh catalog per provider per operation. Old or private providers may not
// advertise capabilities; preserve classic settings there, never guess new tiers.
export function settingsResolver(host: Host) {
  const catalogs = new Map<string, Promise<ModelOption[]>>();
  return async (model: string, provider: string | null, requested?: string | null, speed?: string | null) => {
    const key = provider ?? "";
    if (!catalogs.has(key)) catalogs.set(key, modelCatalog(host, provider, true).catch(() => []));
    const entry = (await catalogs.get(key)!).find(m => m.id === model);
    const advertised = entry?.supported_efforts;
    const levels = advertised?.length ? advertised : ["none", "minimal", "low", "medium", "high", "xhigh"];
    // Preserve the classic default where supported. An explicit or inherited
    // choice must never be substituted, even on a model change.
    const effort = requested !== undefined ? requested :
      levels.includes("high") ? "high" : entry?.default_effort ?? null;
    if (effort && !levels.includes(effort)) {
      const reason = advertised?.length
        ? model + " 未列出思考档位 " + effort + "。可选：" + levels.join(", ")
        : "模型目录缺少 " + model + " 的档位信息，无法核验思考档位 " + effort;
      throw new SwarmError("APP_SERVER_RPC_ERROR", reason, { model, effort, catalog: !!entry });
    }
    if (!speed) return { effort, serviceTier: null, speedMultiplier: null };
    const name = speed.toLowerCase();
    const choices = entry?.speeds ?? [{ speed: "standard", service_tier: "default", multiplier: 1 }];
    const ratio = /^(\d+(?:\.\d+)?)[x×]$/.exec(name);
    const matches = choices.filter(o => ratio ? o.multiplier === Number(ratio[1]) :
      o.speed === name || o.service_tier === name);
    if (matches.length !== 1) {
      const reason = entry
        ? model + " 未唯一匹配速度 " + speed + "。可选：" + choices.map(s => s.speed).join(", ")
        : "模型目录缺少 " + model + " 的档位信息，无法核验速度 " + speed;
      throw new SwarmError("APP_SERVER_RPC_ERROR", reason, { model, speed, catalog: !!entry });
    }
    return { effort, serviceTier: matches[0]!.service_tier, speedMultiplier: matches[0]!.multiplier };
  };
}

// thread/read can omit the service tier. Read only the matching host settings
// event from the tail of this chat's own local rollout, never another chat by cwd.
async function savedTier(home: string | undefined, file: string | undefined, id: string) {
  if (!home || !file || !path.basename(file).endsWith("-" + id + ".jsonl") ||
      !isPathWithinRoots(file, ["sessions","archived_sessions"].map(dir => path.join(home, dir)))) return;
  const handle = await fs.promises.open(file, "r");
  try {
    let offset = (await handle.stat()).size;
    let suffix = Buffer.alloc(0);
    while (offset > 0) {
      const size = Math.min(64 * 1024, offset);
      offset -= size;
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buffer, 0, size, offset);
      if (bytesRead !== size) return;
      const chunk = Buffer.concat([buffer, suffix]);
      let end = chunk.length;
      while (end > 0) {
        const start = chunk.lastIndexOf(10, end - 1) + 1;
        if (start === 0 && offset > 0) break;
        const line = chunk.subarray(start, end);
        if (line.includes('"thread_settings_applied"')) {
          const { type, payload } = JSON.parse(line.toString("utf8"));
          if (type === "event_msg" && payload?.type === "thread_settings_applied" && payload.thread_id === id)
            return payload.thread_settings?.service_tier ?? "default";
        }
        end = start - 1;
      }
      suffix = end > 0 ? chunk.subarray(0, Math.min(end, 65536)) : Buffer.alloc(0);
    }
  } finally {
    await handle.close();
  }
}

export async function parentDefaults(host: Host, parent: MemberRecord, home?: string) {
  if (parent.role === "worker" || !parent.threadId)
    return { effort: parent.effort, serviceTier: parent.serviceTier };
  const { threadId } = parent;
  const data = await host.request<{ thread?: {
    id: string; reasoningEffort?: string | null; serviceTier?: string | null; path?: string;
  } }>("thread/read", { threadId, includeTurns: false }).catch(() => null);
  const thread = data?.thread;
  if (!thread || thread.id !== threadId) return { effort: parent.effort, serviceTier: parent.serviceTier };
  const tier = thread.serviceTier !== undefined ? thread.serviceTier ?? "default" :
    await savedTier(home, thread.path, threadId).catch(() => undefined);
  return { effort: thread.reasoningEffort ?? parent.effort, serviceTier: tier ?? parent.serviceTier };
}

export function turnSettings(member: Selection) {
  return {
    model: member.model,
    effort: member.effort ?? undefined,
    ...(member.serviceTier ? { serviceTier: member.serviceTier } : {})
  };
}

export type HostSettings = {
  model?: string | null;
  reasoningEffort?: string | null;
  effort?: string | null;
  serviceTier?: string | null;
};

export function checkSettings(member: Selection, source: string, response?: HostSettings): SettingsReceipt {
  const requested = { model: member.model, effort: member.effort, service_tier: member.serviceTier ?? null };
  const observed = {
    model: response?.model ?? undefined,
    effort: response?.reasoningEffort === undefined ? response?.effort : response.reasoningEffort,
    service_tier: response?.serviceTier === undefined ? undefined : response.serviceTier ?? "default"
  };
  let verified = true;
  for (const key of ["model", "effort", "service_tier"] as const) {
    if (requested[key] == null) continue;
    if (observed[key] === undefined) verified = false;
    else if (observed[key] !== requested[key]) {
      throw new SwarmError("APP_SERVER_RPC_ERROR",
        source + " 返回的 " + key + " 为 " + observed[key] + "，请求值为 " + requested[key],
        { requested, observed, source });
    }
  }
  return { status: verified ? "verified" : "unverified", source, requested, observed };
}
