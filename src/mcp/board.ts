import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { z } from "zod/v4";
import type { CallerContext, SwarmSseEvent, SwarmRecord } from "../shared/contracts.js";
import type { LifecycleManager } from "../engine/lifecycle-manager.js";
import type { SwarmStore } from "../store/swarm-store.js";
import { isSwarmError } from "../shared/errors.js";
import { resolveBoardFrame } from "../ui/web-server.js";
import { parseSwarmToolInput, parseWebPostMessageInput } from "./tool-schemas.js";
import { resource } from "./panel.js";

const id = z.string().min(1);
const sequence = z.number().int().positive();
const request = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("watch"), id: id.optional(), cursor: z.string().optional() }),
  z.strictObject({ action: z.literal("history"), id, before: sequence }),
  z.strictObject({ action: z.literal("brief"), id, seq: sequence }),
  z.strictObject({ action: z.literal("frame"), id, path: id }),
  z.strictObject({
    action: z.literal("post"),
    id,
    text: id,
    channel: id,
    delivery: z.enum(["queue", "steer", "interrupt"])
  }),
  z.strictObject({ action: z.literal("stop"), id, instance: id, force: z.boolean() })
]);
const appOnly = { ui: { visibility: ["app"], resourceUri: resource.uri } };
const key = { type: "string" };
export const boardTools = [
  {
    name: "swarm_board",
    description: "读取本聊天的看板、实时事件、历史和图片。",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["watch", "history", "brief", "frame"] },
        id: key,
        cursor: key,
        before: { type: "integer" },
        seq: { type: "integer" },
        path: key
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: appOnly
  },
  {
    name: "swarm_board_action",
    description: "在当前团队发送人工消息或停止指定成员。",
    inputSchema: {
      type: "object",
      required: ["action", "id"],
      properties: {
        action: { type: "string", enum: ["post", "stop"] },
        id: key,
        text: key,
        channel: key,
        delivery: key,
        instance: key,
        force: { type: "boolean" }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    _meta: appOnly
  }
];

type Coordinator = Extract<CallerContext, { role: "coordinator" }>;
type Update = Exclude<SwarmSseEvent, { type: "snapshot" }>;

// A cursor only identifies a position, never authorizes access. Reconnects outside
// the short replay window get a new snapshot rather than silently losing messages.
class Feed {
  epoch = randomUUID();
  seq = 0;
  bytes = 0;
  queue: { event: Update; bytes: number }[] = [];
  waiters = new Set<() => void>();
  touched = Date.now();
  get cursor() {
    return this.epoch + ":" + this.seq;
  }
  after(cursor?: string) {
    const [epoch, pos] = cursor?.split(":") ?? [];
    const offset = Number(pos) - this.seq + this.queue.length;
    if (epoch !== this.epoch || !Number.isSafeInteger(offset) || offset < 0 || offset > this.queue.length)
      return null;
    return this.queue.slice(offset).map((item) => item.event);
  }
  push(event: SwarmSseEvent) {
    if (event.type === "snapshot") {
      this.epoch = randomUUID();
      this.queue = [];
      this.bytes = 0;
    } else {
      const bytes = Buffer.byteLength(JSON.stringify(event));
      this.seq++;
      this.queue.push({ event, bytes });
      this.bytes += bytes;
      while (this.queue.length > 512 || this.bytes > 2 * 1024 * 1024) this.bytes -= this.queue.shift()!.bytes;
    }
    this.wake();
  }
  wake() {
    for (const fn of this.waiters) fn();
  }
  wait(signal: AbortSignal) {
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.waiters.delete(finish);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, 4000);
      this.waiters.add(finish);
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted) finish();
    });
  }
}

export class BoardBridge {
  private feeds = new Map<string, Feed>();
  private unsubscribe: () => void;
  private prune = setInterval(() => {
    for (const [key, f] of this.feeds)
      if (Date.now() - f.touched > 60000 && !f.waiters.size) this.feeds.delete(key);
  }, 30000).unref();
  constructor(
    private store: SwarmStore,
    private lifecycle: LifecycleManager,
    private owned: ReadonlySet<string>
  ) {
    this.unsubscribe = lifecycle.onSseEvent((event) => this.feeds.get(event.swarmId)?.push(event));
  }
  close() {
    this.unsubscribe();
    clearInterval(this.prune);
    for (const feed of this.feeds.values()) feed.wake();
    this.feeds.clear();
  }
  private snapshot(team: SwarmRecord, feed: Feed) {
    const { status, recentMessages, plan, latestTurnDiffs, completedMembers, hasMoreMessages } =
      this.lifecycle.getSwarmSnapshot(team.swarmId);
    const { board_url: _, ...safe } = status;
    return {
      id: team.swarmId,
      cursor: feed.cursor,
      snapshot: {
        status: safe,
        recentMessages,
        plan,
        latestTurnDiffs,
        completedMembers,
        hasMoreMessages,
        swarmStatus: team.status,
        cwd: team.cwd,
        readOnly: team.status !== "ACTIVE" || !this.owned.has(team.swarmId)
      }
    };
  }
  private async run(caller: Coordinator, name: string, args: unknown, signal: AbortSignal) {
    const input = request.parse(args);
    const writes = input.action === "post" || input.action === "stop";
    if (name !== (writes ? "swarm_board_action" : "swarm_board")) throw Error("不支持此看板操作。");
    const team = this.store.findCoordinatorSwarm(caller, true);
    if (input.action === "watch") {
      if (!team) return { empty: true };
      const key = team.swarmId;
      const feed = this.feeds.get(key) ?? new Feed();
      this.feeds.set(key, feed);
      feed.touched = Date.now();
      if (key !== input.id || !this.owned.has(key) || team.status !== "ACTIVE")
        return this.snapshot(team, feed);
      if (feed.after(input.cursor)?.length === 0) await feed.wait(signal);
      signal.throwIfAborted();
      const now = this.store.findCoordinatorSwarm(caller, true);
      if (!now || now.swarmId !== key) return { reset: true };
      const events = feed.after(input.cursor);
      if (
        !events ||
        now.status !== team.status ||
        (now.headSeq !== team.headSeq &&
          !events.some((e) => e.type === "message_posted" && e.message.seq === now.headSeq))
      )
        return this.snapshot(now, feed);
      return { id: key, cursor: feed.cursor, events };
    }
    if (!team || input.id !== team.swarmId) throw Error("当前聊天的团队已变化，请刷新看板。");
    const swarmId = team.swarmId;
    if (input.action === "history") {
      const rows = this.lifecycle.listMessagesBefore(swarmId, input.before, 101);
      return { messages: rows.slice(-100), hasMore: rows.length > 100 };
    }
    if (input.action === "brief") return { fullText: this.lifecycle.getFullBrief(swarmId, input.seq) };
    if (input.action === "frame") {
      const frame = resolveBoardFrame(this.lifecycle, swarmId, input.path);
      if ("error" in frame) throw Error(frame.error);
      if (frame.size > 8 * 1024 * 1024) throw Error("图片超过 8 MiB，请在项目中打开。");
      return { src: "data:" + frame.contentType + ";base64," + fs.readFileSync(frame.realPath, "base64") };
    }
    if (team.status !== "ACTIVE" || !this.owned.has(swarmId)) throw Error("该团队已结束或由其他服务管理。");
    const user = { role: "user" as const, swarmId, cwd: team.cwd };
    if (input.action === "post") {
      const { text, channel, delivery } = input;
      return this.lifecycle.handlePostMessage(user, parseWebPostMessageInput({ text, channel, delivery }));
    }
    const m = this.store.getMemberByInstanceId(swarmId, input.instance);
    if (!m || m.role !== "worker" || m.phase === "KILLED" || !m.instanceId.includes("#"))
      throw Error("该成员不存在或已经离开。");
    await this.lifecycle.handleSwarmTool(
      user,
      parseSwarmToolInput({ action: "kill", name: m.instanceId, force: input.force })
    );
    return { stopped: m.instanceId };
  }
  async call(caller: Coordinator, name: string, args: unknown, signal: AbortSignal) {
    try {
      return {
        structuredContent: await this.run(caller, name, args, signal),
        content: [{ type: "text", text: "Swarm" }]
      };
    } catch (error) {
      const text = error instanceof Error ? error.message : "看板请求失败";
      return {
        isError: true,
        content: [{ type: "text", text }],
        structuredContent: { code: isSwarmError(error) ? error.code : "BOARD_ERROR" }
      };
    }
  }
}
