import http from "node:http";
import { speedName } from "../engine/model-settings.js";
import type {
  BoardMessageView,
  SwarmMemberStatusView,
  SwarmSseEvent,
  TuiWatchOptions
} from "../shared/contracts.js";
import { SwarmStore, toBoardMessageView } from "../store/swarm-store.js";

function padCell(value: string, width: number): string {
  if (value.length >= width) {
    return value.slice(0, width - 1) + " ";
  }
  return value + " ".repeat(width - value.length);
}

function formatMessageLine(msg: BoardMessageView): string {
  const oneLine = msg.text.replace(/\s+/g, " ").trim();
  const clipped = oneLine.length > 120 ? oneLine.slice(0, 117) + "..." : oneLine;
  const deliverySuffix = msg.delivery !== "queue" ? ` (${msg.delivery})` : "";
  return `#${msg.seq} [${msg.channel}/${msg.kind}${deliverySuffix}] ${msg.agent}: ${clipped}`;
}

function renderDashboard(state: {
  swarmId: string;
  title: string;
  swarmStatus?: string;
  headSeq: number;
  members: SwarmMemberStatusView[];
  messages: BoardMessageView[];
  liveDeltas: Map<string, string>;
}): string {
  const lines: string[] = [];
  const statusTag = state.swarmStatus ? ` [${state.swarmStatus}]` : "";
  lines.push(
    `=== Codex Swarm Watch | ${state.title}${statusTag} (${state.swarmId}) | head #${state.headSeq} ===`
  );
  lines.push(
    padCell("MEMBER", 18) +
      padCell("ROLE", 13) +
      padCell("STATE", 10) +
      padCell("MODEL", 18) +
      padCell("SANDBOX", 17) +
      padCell("COMPACT", 9) +
      "CURSOR / WAKE"
  );
  lines.push("-".repeat(104));

  for (const m of state.members) {
    const wake = m.wake_mode ? ` w:${m.wake_mode}@#${m.wait_since ?? 0}` : "";
    const err = m.last_error_code ? ` ERR:${m.last_error_code}` : "";
    const settings = [m.effort, m.speed, m.speed_multiplier && m.speed_multiplier > 1 ? m.speed_multiplier + "×" : ""].filter(Boolean).join(" / ");
    const cursor = `r#${m.last_read_seq} p#${m.last_post_seq ?? "-"}${wake}${err}${settings ? " · " + settings : ""}`;
    lines.push(
      padCell(m.name, 18) +
        padCell(m.role, 13) +
        padCell(m.state, 10) +
        padCell(m.model, 18) +
        padCell(m.sandbox, 17) +
        padCell(String(m.compaction_count), 9) +
        cursor
    );
    const liveSnippet = state.liveDeltas.get(m.instance_id);
    if (liveSnippet && m.state === "working") {
      lines.push(`  -> ${liveSnippet}`);
    }
  }

  lines.push("");
  lines.push("--- Shared #seq Feed ---");
  if (state.messages.length === 0) {
    lines.push("(no messages yet)");
  } else {
    for (const msg of state.messages.slice(-18)) {
      lines.push(formatMessageLine(msg));
    }
  }
  lines.push("");
  return lines.join("\n");
}

function parseSseData(block: string): SwarmSseEvent | null {
  const lines = block.split(/\r?\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (!line || line.startsWith(":")) {
      continue;
    }
    if (line.startsWith("data:")) {
      const raw = line.slice("data:".length);
      dataLines.push(raw.startsWith(" ") ? raw.slice(1) : raw);
    }
  }
  if (dataLines.length === 0) {
    return null;
  }
  return JSON.parse(dataLines.join("\n")) as SwarmSseEvent;
}

async function fetchMessageGap(
  baseUrl: string,
  swarmId: string,
  uiToken: string,
  afterSeq: number,
  beforeSeq: number,
  signal?: AbortSignal
): Promise<{ messages: BoardMessageView[]; complete: boolean }> {
  const messages: BoardMessageView[] = [];
  let cursor = beforeSeq;
  while (cursor > afterSeq + 1) {
    const url = new URL(
      `/api/swarms/${encodeURIComponent(swarmId)}/messages`,
      baseUrl
    );
    url.searchParams.set("before", String(cursor));
    url.searchParams.set("limit", "200");
    url.searchParams.set("token", uiToken);
    const response = await fetch(url, { signal });
    if (!response.ok) {
      throw new Error(`message history returned HTTP ${response.status}`);
    }
    const page = (await response.json()) as {
      messages?: BoardMessageView[];
      hasMore?: boolean;
    };
    const pageMessages = (page.messages ?? []).filter(
      (message) => message.seq > afterSeq && message.seq < beforeSeq
    );
    messages.push(...pageMessages);
    if (!page.hasMore || pageMessages.length === 0) {
      break;
    }
    const nextCursor = Math.min(...pageMessages.map((message) => message.seq));
    if (nextCursor >= cursor) {
      break;
    }
    cursor = nextCursor;
  }
  const ordered = [...new Map(messages.map((message) => [message.seq, message])).values()]
    .sort((a, b) => a.seq - b.seq);
  let expectedSeq = afterSeq + 1;
  for (const message of ordered) {
    if (message.seq !== expectedSeq) {
      return { messages: ordered, complete: false };
    }
    expectedSeq++;
  }
  return { messages: ordered, complete: expectedSeq === beforeSeq };
}

export async function runTuiWatch(options: TuiWatchOptions): Promise<void> {
  const output = options.output ?? process.stdout;
  const signal = options.signal;
  if (signal?.aborted) {
    return;
  }

  const isTty = Boolean((output as { isTTY?: boolean }).isTTY);
  const baseUrl = options.daemonUrl.replace(/\/+$/, "");
  const targetUrl = new URL(
    `/api/swarms/${encodeURIComponent(options.swarmId)}/events?token=${encodeURIComponent(options.uiToken)}`,
    baseUrl
  );

  const state = {
    swarmId: options.swarmId,
    title: options.swarmId,
    swarmStatus: undefined as string | undefined,
    headSeq: 0,
    members: [] as SwarmMemberStatusView[],
    messages: [] as BoardMessageView[],
    liveDeltas: new Map<string, string>()
  };
  const seenMessageSeqs = new Set<number>();
  const maxReconnectAttempts = 5;
  let hasReceivedSnapshot = false;
  let lastSeenSeq = 0;

  let deltaRedrawTimer: ReturnType<typeof setTimeout> | null = null;
  const clearDeltaTimer = (): void => {
    if (deltaRedrawTimer) {
      clearTimeout(deltaRedrawTimer);
      deltaRedrawTimer = null;
    }
  };
  const redrawTty = (): void => {
    clearDeltaTimer();
    output.write("\x1b[2J\x1b[H" + renderDashboard(state));
  };
  const scheduleDeltaRedrawTty = (): void => {
    if (deltaRedrawTimer || signal?.aborted) {
      return;
    }
    deltaRedrawTimer = setTimeout(() => {
      deltaRedrawTimer = null;
      if (!signal?.aborted) {
        output.write("\x1b[2J\x1b[H" + renderDashboard(state));
      }
    }, 80);
    deltaRedrawTimer.unref?.();
  };

  const connectOnce = (): Promise<"ended" | "failed" | "aborted"> => new Promise((resolve, reject) => {
    let settled = false;
    const eventQueue: SwarmSseEvent[] = [];
    let drainingEvents = false;
    const finishOk = (): void => {
      if (settled) return;
      settled = true;
      clearDeltaTimer();
      signal?.removeEventListener("abort", onAbort);
      resolve(signal?.aborted ? "aborted" : "ended");
    };
    const finishErr = (err: unknown): void => {
      if (settled) return;
      clearDeltaTimer();
      if (signal?.aborted) {
        finishOk();
        return;
      }
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const processEvent = async (evt: SwarmSseEvent): Promise<void> => {
      switch (evt.type) {
        case "snapshot": {
          const previousMembers = new Map(
            state.members.map((member) => [member.instance_id, member])
          );
          const snapshotMessages = [...evt.recentMessages].sort((a, b) => a.seq - b.seq);
          let gapMessages: BoardMessageView[] = [];
          let gapWarning: string | null = null;
          if (
            hasReceivedSnapshot &&
            snapshotMessages.length > 0 &&
            lastSeenSeq + 1 < snapshotMessages[0]!.seq
          ) {
            const gapStart = lastSeenSeq + 1;
            const gapEnd = snapshotMessages[0]!.seq - 1;
            try {
              const result = await fetchMessageGap(
                baseUrl,
                options.swarmId,
                options.uiToken,
                lastSeenSeq,
                snapshotMessages[0]!.seq,
                signal
              );
              gapMessages = result.messages;
              if (!result.complete) {
                gapWarning = `Message history gap #${gapStart}-#${gapEnd} could not be fully recovered.`;
              }
            } catch (err) {
              if (!signal?.aborted) {
                gapWarning = `Message history gap #${gapStart}-#${gapEnd} could not be recovered: ${err instanceof Error ? err.message : String(err)}`;
              }
            }
          }
          const refreshedMessages = [...gapMessages, ...snapshotMessages]
            .sort((a, b) => a.seq - b.seq)
            .filter((message, index, all) => index === 0 || message.seq !== all[index - 1]!.seq);
          const unseenMessages = refreshedMessages.filter(
            (message) => !seenMessageSeqs.has(message.seq)
          );
          state.title = evt.status.title;
          state.swarmStatus = (evt as { swarmStatus?: string }).swarmStatus ?? state.swarmStatus;
          state.headSeq = evt.status.head_seq;
          state.members = [...evt.status.members];
          state.messages = refreshedMessages.slice(-50);
          for (const message of refreshedMessages) {
            seenMessageSeqs.add(message.seq);
            lastSeenSeq = Math.max(lastSeenSeq, message.seq);
          }
          state.liveDeltas.clear();
          if (isTty) {
            redrawTty();
          } else if (!hasReceivedSnapshot) {
            output.write(renderDashboard(state) + "\n");
          } else {
            for (const member of state.members) {
              const previous = previousMembers.get(member.instance_id);
              if (previous && previous.state !== member.state) {
                output.write(`[member] ${member.name} (${member.instance_id}) -> ${member.state}\n`);
              }
            }
            for (const message of unseenMessages) {
              output.write(formatMessageLine(message) + "\n");
            }
            if (gapWarning) {
              output.write(`[watch] ${gapWarning}\n`);
            }
          }
          hasReceivedSnapshot = true;
          break;
        }
        case "message_posted": {
          if (seenMessageSeqs.has(evt.message.seq)) break;
          seenMessageSeqs.add(evt.message.seq);
          lastSeenSeq = Math.max(lastSeenSeq, evt.message.seq);
          state.headSeq = Math.max(state.headSeq, evt.message.seq);
          state.messages.push(evt.message);
          state.messages.sort((a, b) => a.seq - b.seq);
          if (state.messages.length > 50) {
            state.messages.splice(0, state.messages.length - 50);
          }
          if (isTty) redrawTty();
          else output.write(formatMessageLine(evt.message) + "\n");
          break;
        }
        case "member_updated": {
          const idx = state.members.findIndex((m) => m.instance_id === evt.member.instance_id);
          if (idx >= 0) state.members[idx] = evt.member;
          else state.members.push(evt.member);
          if (evt.member.state !== "working") state.liveDeltas.delete(evt.member.instance_id);
          if (isTty) redrawTty();
          else output.write(`[member] ${evt.member.name} (${evt.member.instance_id}) -> ${evt.member.state}\n`);
          break;
        }
        case "agent_delta": {
          const prev = state.liveDeltas.get(evt.instanceId) ?? "";
          const merged = (prev + evt.delta).replace(/\s+/g, " ").trim();
          state.liveDeltas.set(evt.instanceId, merged.length > 76 ? "..." + merged.slice(-73) : merged);
          if (isTty) scheduleDeltaRedrawTty();
          break;
        }
        case "plan_updated": {
          state.title = evt.title;
          if (isTty) redrawTty();
          break;
        }
        default:
          break;
      }
    };
    const drainEventQueue = async (): Promise<void> => {
      if (drainingEvents) return;
      drainingEvents = true;
      try {
        while (eventQueue.length > 0 && !signal?.aborted) {
          await processEvent(eventQueue.shift()!);
        }
      } catch (err) {
        finishErr(err);
      } finally {
        drainingEvents = false;
        if (eventQueue.length > 0 && !signal?.aborted) void drainEventQueue();
      }
    };

    const req = http.request(
      {
        hostname: targetUrl.hostname,
        port: Number.parseInt(targetUrl.port, 10),
        path: targetUrl.pathname + targetUrl.search,
        method: "GET",
        headers: {
          Accept: "text/event-stream"
        }
      },
      (res) => {
        const statusCode = res.statusCode ?? 500;
        if (statusCode < 200 || statusCode >= 300) {
          res.resume();
          finishErr(new Error(`Swarm watch SSE returned HTTP ${statusCode}.`));
          return;
        }

        res.setEncoding("utf8");
        let buffer = "";
        const delimiter = /\r?\n\r?\n/;

        res.on("data", (chunk: string) => {
          if (signal?.aborted) {
            return;
          }
          buffer += chunk;
          let match: RegExpExecArray | null;
          while ((match = delimiter.exec(buffer)) !== null) {
            const rawBlock = buffer.slice(0, match.index);
            buffer = buffer.slice(match.index + match[0].length);

            let evt: SwarmSseEvent | null = null;
            try {
              evt = parseSseData(rawBlock);
            } catch {
              evt = null;
            }
            if (!evt) {
              continue;
            }

            eventQueue.push(evt);
            void drainEventQueue();
          }
        });

        res.on("end", () => {
          if (!signal?.aborted) {
            output.write(`[watch] Live SSE stream ended for swarm "${options.swarmId}".\n`);
          }
          finishOk();
        });
        res.on("error", finishErr);
      }
    );

    const onAbort = (): void => {
      req.destroy();
      finishOk();
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("socket", (socket) => {
      socket.setNoDelay(true);
    });
    req.on("error", finishErr);
    req.end();
  });

  for (let attempt = 0; attempt <= maxReconnectAttempts; attempt++) {
    if (signal?.aborted) {
      clearDeltaTimer();
      return;
    }
    try {
      const outcome = await connectOnce();
      if (outcome === "aborted") return;
      if (attempt === maxReconnectAttempts) return;
    } catch (err) {
      if (signal?.aborted) return;
      if (attempt === maxReconnectAttempts) {
        output.write(`[watch] Live SSE reconnect failed for swarm "${options.swarmId}": ${err instanceof Error ? err.message : String(err)}\n`);
        return;
      }
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, Math.min(100 * 2 ** attempt, 1_000));
      timer.unref?.();
      if (signal?.aborted) finish();
      else signal?.addEventListener("abort", finish, { once: true });
    });
  }
}

export async function runSqliteTuiWatch(options: {
  sqlitePath: string;
  swarmId: string;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  output?: NodeJS.WritableStream;
}): Promise<void> {
  const output = options.output ?? process.stdout;
  const signal = options.signal;
  if (signal?.aborted) return;

  const isTty = Boolean((output as { isTTY?: boolean }).isTTY);
  const store = new SwarmStore(options.sqlitePath, { readOnly: true });
  let lastRenderedSeq = -1;
  let lastMemberHash = "";
  let lastSwarmMeta = "";
  const prevMemberStates = new Map<string, string>();
  let lastErrorMsg = "";

  const pollOnce = (initial: boolean): "ok" | "missing" => {
    const swarm = store.getSwarm(options.swarmId);
    if (!swarm) {
      output.write(
        initial
          ? `[watch] Swarm "${options.swarmId}" not found.\n`
          : `[watch] Swarm "${options.swarmId}" was removed.\n`
      );
      return "missing";
    }
    const members: SwarmMemberStatusView[] = store.listMembers(swarm.swarmId, { includeKilled: true }).map((m) => ({
      instance_id: m.instanceId,
      name: m.logicalName,
      generation: m.generation,
      role: m.role,
      parent: m.parentInstanceId,
      model: m.model,
      model_provider: m.modelProvider,
      effort: m.effort,
      speed: speedName(m.serviceTier),
      service_tier: m.serviceTier,
      speed_multiplier: m.speedMultiplier,
      state: m.phase === "KILLED" ? "killed" : m.runState,
      sandbox: m.sandboxMode,
      workspace_mode: m.workspaceMode,
      workspace_path: m.workspacePath,
      owned_paths: m.ownedPaths,
      channels: m.channels,
      compaction_count: m.compactionCount,
      last_read_seq: m.lastReadSeq,
      last_post_seq: m.lastPostSeq,
      last_error_code: m.lastErrorCode,
      wake_mode: m.wakeMode,
      wait_since: m.waitSince
    }));
    const messages = store
      .queryMessages({ swarmId: swarm.swarmId, limit: 50, channel: "*", includeBriefBodies: false })
      .map((m) => toBoardMessageView(m, false));
    const memberHash = members
      .map(
        (m) =>
          `${m.instance_id}:${m.state}:${m.last_read_seq}:${m.last_post_seq ?? "-"}:${m.compaction_count}:${m.model}:${m.effort}:${m.speed}:${m.last_error_code ?? ""}:${m.wake_mode ?? ""}:${m.wait_since ?? ""}`
      )
      .join("|");
    const swarmMeta = `${swarm.title}|${swarm.status}`;
    if (
      !initial &&
      swarm.headSeq === lastRenderedSeq &&
      memberHash === lastMemberHash &&
      swarmMeta === lastSwarmMeta
    ) {
      return "ok";
    }

    const prevSeq = lastRenderedSeq;
    lastRenderedSeq = swarm.headSeq;
    lastMemberHash = memberHash;
    lastSwarmMeta = swarmMeta;

    if (isTty || initial) {
      for (const m of members) {
        prevMemberStates.set(m.instance_id, m.state);
      }
      const rendered = renderDashboard({
        swarmId: swarm.swarmId,
        title: swarm.title,
        swarmStatus: swarm.status,
        headSeq: swarm.headSeq,
        members,
        messages,
        liveDeltas: new Map()
      });
      output.write((isTty ? "\x1b[2J\x1b[H" : "") + rendered + (isTty ? "" : "\n"));
    } else {
      for (const m of members) {
        const prevState = prevMemberStates.get(m.instance_id);
        if (prevState !== m.state) {
          prevMemberStates.set(m.instance_id, m.state);
          output.write(`[member] ${m.name} (${m.instance_id}) -> ${m.state}\n`);
        }
      }
      for (const msg of messages.filter((m) => m.seq > prevSeq)) {
        output.write(formatMessageLine(msg) + "\n");
      }
    }
    return "ok";
  };

  try {
    if (pollOnce(true) === "missing") {
      return;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setInterval> | null = null;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (timer) clearInterval(timer);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      timer = setInterval(() => {
        if (signal?.aborted || done) return;
        try {
          lastErrorMsg = "";
          if (pollOnce(false) === "missing") {
            finish();
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg !== lastErrorMsg) {
            lastErrorMsg = msg;
            output.write(`[watch] SQLite poll error: ${msg}\n`);
          }
        }
      }, options.pollIntervalMs ?? 400);
      timer.unref?.();
      if (signal?.aborted) finish();
      else signal?.addEventListener("abort", finish, { once: true });
    });
  } finally {
    store.close();
  }
}
