import { randomUUID } from "node:crypto";
import type { CallerContext } from "../shared/contracts.js";

type Coordinator = Extract<CallerContext, { role: "coordinator" }>;
type Lease = { bridgeId: string; threadId: string | null; end: AbortController };
export const LEASE = "codex/connection-lease";

function identifier(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing connection identity");
  return value.trim();
}

// Leases belong to the transport. Only the host's thread ID survives reconnects.
export class Sessions {
  private readonly leases = new Map<string, Lease>();
  private negotiated = false;
  constructor(private readonly privateCaller: Coordinator) {}

  negotiate() {
    this.negotiated = true;
  }

  open(value: unknown) {
    const id = identifier(value);
    if (this.leases.has(id)) throw new Error("Duplicate connection lease");
    this.negotiated = true;
    this.leases.set(id, { bridgeId: randomUUID(), threadId: null, end: new AbortController() });
  }

  release(value: unknown) {
    const id = identifier(value);
    this.leases.get(id)?.end.abort();
    this.leases.delete(id);
  }

  resolve(meta: Record<string, unknown>): { caller: Coordinator; signal?: AbortSignal } {
    const key = meta["codex/connectionLease"];
    const thread = meta.threadId == null ? null : identifier(meta.threadId);
    if (!this.negotiated && key == null) {
      return { caller: { ...this.privateCaller, codexThreadId: thread ?? this.privateCaller.codexThreadId } };
    }
    const lease = this.leases.get(identifier(key));
    if (!lease) throw new Error("Unknown or released connection lease");
    if (thread && lease.threadId && thread !== lease.threadId)
      throw new Error("Thread changed on an existing lease");
    lease.threadId ??= thread;
    return {
      caller: {
        role: "coordinator",
        cwd: this.privateCaller.cwd,
        bridgeSessionId: lease.bridgeId,
        codexThreadId: lease.threadId
      },
      signal: lease.end.signal
    };
  }
}
