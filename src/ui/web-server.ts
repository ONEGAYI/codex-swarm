import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ZodError } from "zod/v4";
import { parseWebPostMessageInput, parseSwarmToolInput } from "../mcp/tool-schemas.js";
import type {
  BoardMessageView,
  IAuthTokenService,
  ISwarmOrchestrator,
  MemberRecord,
  SwarmMemberStatusView,
  SwarmPlan,
  SwarmRecord,
  SwarmSseEvent,
  SwarmStatus,
  SwarmStatusOutput
} from "../shared/contracts.js";
import { getSwarmPaths } from "../shared/constants.js";
import { speedName } from "../engine/model-settings.js";
import { isSwarmError, SwarmError } from "../shared/errors.js";
import { ALLOWED_FRAME_EXTENSIONS, canonicalizePath, isPathWithinRoots } from "../shared/paths.js";
import { type SwarmStore, toWebMessageView } from "../store/swarm-store.js";

export interface SwarmWebServerOptions {
  orchestrator?: ISwarmOrchestrator;
  store?: SwarmStore;
  readOnly?: boolean;
  swarmHome?: string;
  getBaseUrl?: () => string;
  auth: IAuthTokenService;
  staticDir?: string;
  keepAliveIntervalMs?: number;
}

type ExtendedSnapshot = ReturnType<ISwarmOrchestrator["getSwarmSnapshot"]> & {
  swarmStatus?: SwarmStatus;
  cwd?: string;
  hasMoreMessages?: boolean;
  latestTurnDiffs?: Record<string, string>;
  completedMembers?: Record<string, number>;
};

type OrchestratorWithPagination = ISwarmOrchestrator & {
  listMessagesBefore?: (swarmId: string, beforeSeq: number, limit: number) => BoardMessageView[];
};

const BOARD_CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";

const MAX_POST_BYTES = 1024 * 1024;

const STATIC_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif"
};

function readHeader(req: IncomingMessage, name: string): string | undefined {
  const val = req.headers[name.toLowerCase()];
  return Array.isArray(val) ? val[0] : val;
}

function extractBearer(req: IncomingMessage): string | undefined {
  const raw = readHeader(req, "authorization");
  if (!raw) {
    return undefined;
  }
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return m?.[1]?.trim();
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_POST_BYTES) {
      throw new Error("Request body exceeds limit.");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.trim() ? JSON.parse(raw) : {};
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) {
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": Buffer.byteLength(body, "utf8")
  });
  res.end(body);
}

function writeSseEvent(res: ServerResponse, event: SwarmSseEvent | Record<string, unknown>): boolean {
  if (res.writableEnded || res.destroyed) {
    return false;
  }
  try {
    const type =
      typeof (event as { type?: unknown }).type === "string"
        ? (event as { type: string }).type
        : "message";
    res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function toOfflineMemberStatusView(m: MemberRecord): SwarmMemberStatusView & Record<string, unknown> {
  const view: SwarmMemberStatusView & Record<string, unknown> = {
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
    last_error_message: m.lastErrorMessage,
    last_delivered_seq: m.lastDeliveredSeq,
    git_branch: m.gitBranch,
    skills: m.skills,
    thread_id: m.threadId,
    wake_mode: m.wakeMode,
    wait_since: m.waitSince
  };
  if (m.joinedAfterSeq != null) view.joined_after_seq = m.joinedAfterSeq;
  else view.created_at_ms = m.createdAtMs;
  if (m.leftAfterSeq != null) view.left_after_seq = m.leftAfterSeq;
  else if (m.phase === "KILLED") view.last_updated_at_ms = m.updatedAtMs;
  return view;
}

function queryStoreMessagesBefore(
  store: SwarmStore,
  swarmId: string,
  beforeSeq: number,
  limit: number
): BoardMessageView[] {
  const storeWithHelper = store as SwarmStore & {
    listMessagesBefore?: (id: string, before: number, lim: number) => ReturnType<SwarmStore["listBoardMessages"]>;
  };
  if (typeof storeWithHelper.listMessagesBefore === "function") {
    return storeWithHelper.listMessagesBefore(swarmId, beforeSeq, limit).map(toWebMessageView);
  }
  return store
    .listBoardMessages(swarmId)
    .filter((m) => m.seq < beforeSeq)
    .slice(-limit)
    .map(toWebMessageView);
}

function queryStoreCompletedMembers(store: SwarmStore, swarmId: string): Record<string, number> {
  const storeWithHelper = store as SwarmStore & {
    listCompletedMemberDoneSeqs?: (id: string) => Record<string, number>;
  };
  if (typeof storeWithHelper.listCompletedMemberDoneSeqs === "function") {
    return storeWithHelper.listCompletedMemberDoneSeqs(swarmId);
  }
  const done: Record<string, number> = {};
  for (const msg of store.listBoardMessages(swarmId)) {
    if (msg.kind === "done") {
      done[msg.senderName] = msg.seq;
    }
  }
  return done;
}

function createReadOnlyStoreOrchestrator(
  store: SwarmStore,
  auth: IAuthTokenService,
  getBaseUrl?: () => string,
  swarmHome?: string
): OrchestratorWithPagination {
  const rejectReadOnly = (): never => {
    throw new SwarmError("PERMISSION_DENIED", "Web board is running in offline read-only mode.");
  };
  const getBoardUrl = (swarmId: string): string => {
    const base = getBaseUrl?.() || "http://127.0.0.1:0";
    return `${base}/board?swarm=${encodeURIComponent(swarmId)}&token=${encodeURIComponent(auth.getUiToken())}`;
  };
  return {
    getBoardUrl,
    handleSwarmTool: async () => rejectReadOnly(),
    handlePostMessage: async () => rejectReadOnly(),
    handleReadBoard: async () => rejectReadOnly(),
    handleSwarmWait: async () => rejectReadOnly(),
    listSwarms: (includeArchived = false): SwarmRecord[] => store.listSwarms(includeArchived),
    getSwarmSnapshot: (swarmId: string): ExtendedSnapshot => {
      const swarm = store.getSwarm(swarmId);
      if (!swarm) {
        throw new SwarmError("MEMBER_NOT_FOUND", `Swarm "${swarmId}" does not exist.`, { swarmId });
      }
      const members = store.listMembers(swarmId, { includeKilled: true }).map(toOfflineMemberStatusView);
      const channels = store.listChannels(swarmId).map((ch) => ({
        name: ch.channelName,
        topic: ch.topic,
        archived: ch.archived,
        subscriber_count: ch.subscriberCount
      }));
      const status: SwarmStatusOutput = {
        swarm_id: swarm.swarmId,
        swarm_status: swarm.status,
        ...(swarm.binding ? { binding: swarm.binding } : {}),
        title: swarm.title,
        board_url: getBoardUrl(swarm.swarmId),
        head_seq: swarm.headSeq,
        channels,
        members
      };
      const recent = store
        .queryMessages({ swarmId, limit: 100, channel: "*", includeBriefBodies: false })
        .map(toWebMessageView);
      const hasMoreMessages = recent.length > 0 && recent[0]!.seq > 1;
      const completedMembers = queryStoreCompletedMembers(store, swarmId);
      return {
        swarm,
        status,
        recentMessages: recent,
        plan: swarm.plan as SwarmPlan | null,
        swarmStatus: swarm.status,
        cwd: swarm.cwd,
        hasMoreMessages,
        latestTurnDiffs: {},
        completedMembers
      };
    },
    listMessagesBefore: (swarmId: string, beforeSeq: number, limit: number): BoardMessageView[] => {
      const swarm = store.getSwarm(swarmId);
      if (!swarm) {
        throw new SwarmError("MEMBER_NOT_FOUND", `Swarm "${swarmId}" does not exist.`, { swarmId });
      }
      return queryStoreMessagesBefore(store, swarmId, beforeSeq, limit);
    },
    getFullBrief: (swarmId: string, seq: number): string | null => store.getFullBrief(swarmId, seq),
    getAllowedRootsForSwarm: (swarmId: string): string[] => {
      const swarm = store.getSwarm(swarmId);
      if (!swarm) {
        throw new SwarmError("MEMBER_NOT_FOUND", `Swarm "${swarmId}" does not exist.`, { swarmId });
      }
      const roots = new Set<string>([canonicalizePath(swarm.cwd)]);
      if (swarm.repoRoot && !swarm.binding) roots.add(canonicalizePath(swarm.repoRoot));
      if (swarmHome) {
        const paths = getSwarmPaths(swarmHome);
        roots.add(path.join(paths.worktreesDir, swarmId));
        roots.add(path.join(paths.clonesDir, swarmId));
      }
      for (const m of store.listMembers(swarmId, { includeKilled: true })) {
        roots.add(canonicalizePath(m.workspacePath));
      }
      return Array.from(roots);
    },
    cleanSwarm: async () => rejectReadOnly(),
    onSseEvent: () => () => undefined,
    shutdown: async () => undefined
  };
}

function isWindowsOrPosixAbsolute(p: string): boolean {
  return path.isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p);
}

export function resolveBoardFrame(orchestrator: ISwarmOrchestrator, swarmId: string, rawPath: string):
  { error: string; status: number } | { realPath: string; contentType: string; size: number } {
  if (!rawPath || rawPath.includes("\0")) {
    return { error: "Missing or invalid path parameter", status: 400 };
  }

  const { swarm } = orchestrator.getSwarmSnapshot(swarmId);
  const baseCwd = swarm.binding?.workspace_path ?? swarm.cwd;
  const allowedRoots = orchestrator.getAllowedRootsForSwarm(swarmId);

  const resolvedCandidate = isWindowsOrPosixAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(baseCwd, rawPath.replace(/\\/g, "/"));

  if (!isPathWithinRoots(resolvedCandidate, allowedRoots)) {
    return { error: "Path is outside allowed swarm roots", status: 403 };
  }

  const candidateExt = path.extname(resolvedCandidate).toLowerCase();
  if (!ALLOWED_FRAME_EXTENSIONS.has(candidateExt)) {
    return { error: "Disallowed frame file extension", status: 403 };
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync.native(resolvedCandidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { error: "Frame file not found", status: 404 };
    }
    return { error: "Unable to resolve frame path", status: 403 };
  }

  if (!isPathWithinRoots(realPath, allowedRoots)) {
    return { error: "Resolved symlink escapes allowed swarm roots", status: 403 };
  }

  const realExt = path.extname(realPath).toLowerCase();
  if (!ALLOWED_FRAME_EXTENSIONS.has(realExt)) {
    return { error: "Disallowed resolved file extension", status: 403 };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return { error: "Frame file not found", status: 404 };
  }
  if (!stat.isFile()) {
    return { error: "Frame path is not a regular file", status: 403 };
  }

  const contentType = STATIC_MIME_TYPES[realExt] ?? "application/octet-stream";
  return { contentType, realPath, size: stat.size };
}

export class SwarmWebServer {
  private readonly orchestrator: OrchestratorWithPagination;
  private readonly store?: SwarmStore;
  private readonly readOnly: boolean;
  private readonly auth: IAuthTokenService;
  private readonly staticDir: string;
  private readonly keepAliveIntervalMs: number;
  private readonly activeSseCleanups = new Set<() => void>();

  public constructor(options: SwarmWebServerOptions) {
    if (!options.orchestrator && !options.store) {
      throw new Error("SwarmWebServer requires either an orchestrator or a store.");
    }
    this.store = options.store;
    this.readOnly = options.readOnly ?? !options.orchestrator;
    this.auth = options.auth;
    this.orchestrator =
      options.orchestrator ??
      createReadOnlyStoreOrchestrator(options.store!, options.auth, options.getBaseUrl, options.swarmHome);
    this.staticDir =
      options.staticDir ??
      path.join(path.dirname(fileURLToPath(import.meta.url)), "static");
    this.keepAliveIntervalMs = options.keepAliveIntervalMs ?? 15_000;
  }

  public close(): void {
    for (const cleanup of Array.from(this.activeSseCleanups)) {
      cleanup();
    }
    this.activeSseCleanups.clear();
  }

  public async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";

    if (rawUrl.startsWith("/static/")) {
      const rawPathOnly = rawUrl.split("?")[0] ?? "";
      let decodedRaw = rawPathOnly;
      try {
        decodedRaw = decodeURIComponent(rawPathOnly);
      } catch {
        sendJson(res, 400, { error: "Malformed static asset path" });
        return true;
      }
      if (decodedRaw.includes("\0") || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(decodedRaw)) {
        sendJson(res, 403, { error: "Forbidden static path" });
        return true;
      }
    }

    const url = new URL(rawUrl, "http://127.0.0.1");

    if (method === "GET" && (url.pathname === "/board" || url.pathname === "/board/")) {
      this.handleBoardPage(req, res, url);
      return true;
    }

    if (method === "GET" && url.pathname.startsWith("/static/")) {
      this.handleStaticAsset(res, url);
      return true;
    }

    if (method === "GET" && url.pathname === "/api/swarms") {
      this.handleListSwarms(req, res, url);
      return true;
    }

    const swarmRouteMatch = /^\/api\/swarms\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
    if (swarmRouteMatch) {
      let swarmId: string;
      try {
        swarmId = decodeURIComponent(swarmRouteMatch[1]!);
      } catch {
        sendJson(res, 400, { error: "Malformed swarmId" });
        return true;
      }
      const subPath = swarmRouteMatch[2] ?? "";
      await this.handleSwarmSubroute(req, res, url, method, swarmId, subPath);
      return true;
    }

    return false;
  }

  private verifyReadAuth(req: IncomingMessage, url: URL): boolean {
    const bearer = extractBearer(req);
    if (bearer && this.auth.verifyUiToken(bearer)) {
      return true;
    }
    const headerUi = readHeader(req, "x-swarm-ui-token")?.trim();
    if (headerUi && this.auth.verifyUiToken(headerUi)) {
      return true;
    }
    const queryUi = url.searchParams.get("token")?.trim();
    if (queryUi && this.auth.verifyUiToken(queryUi)) {
      return true;
    }
    return false;
  }

  private verifyMutatingAuth(req: IncomingMessage): { ok: true } | { ok: false; status: 401 | 403; error: string } {
    const localPort = req.socket.localPort;
    const allowedOrigins = localPort
      ? new Set([`http://127.0.0.1:${localPort}`, `http://localhost:${localPort}`])
      : null;
    const origin = readHeader(req, "origin")?.trim();

    const bearer = extractBearer(req);
    if (bearer && this.auth.verifyUiToken(bearer)) {
      if (origin && allowedOrigins && !allowedOrigins.has(origin)) {
        return { ok: false, status: 403, error: "Forbidden origin" };
      }
      return { ok: true };
    }

    const uiToken = readHeader(req, "x-swarm-ui-token")?.trim();
    if (!uiToken || !this.auth.verifyUiToken(uiToken)) {
      return { ok: false, status: 401, error: "Unauthorized" };
    }

    if (!origin || (allowedOrigins && !allowedOrigins.has(origin))) {
      return { ok: false, status: 403, error: "Forbidden origin" };
    }

    return { ok: true };
  }

  private handleBoardPage(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (!this.verifyReadAuth(req, url)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    const indexHtmlPath = path.join(this.staticDir, "index.html");
    if (!fs.existsSync(indexHtmlPath)) {
      sendJson(res, 500, { error: "Board UI index.html not found" });
      return;
    }

    const html = fs.readFileSync(indexHtmlPath);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": BOARD_CSP,
      "Content-Length": html.length
    });
    res.end(html);
  }

  private handleStaticAsset(res: ServerResponse, url: URL): void {
    let relativeAsset: string;
    try {
      relativeAsset = decodeURIComponent(url.pathname.slice("/static/".length));
    } catch {
      sendJson(res, 400, { error: "Malformed static asset URI" });
      return;
    }

    if (
      !relativeAsset ||
      relativeAsset.includes("\0") ||
      /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(relativeAsset)
    ) {
      sendJson(res, 403, { error: "Forbidden static path" });
      return;
    }

    const candidatePath = path.resolve(this.staticDir, relativeAsset);
    if (!isPathWithinRoots(candidatePath, [this.staticDir])) {
      sendJson(res, 403, { error: "Forbidden static path" });
      return;
    }

    if (!fs.existsSync(candidatePath) || !fs.statSync(candidatePath).isFile()) {
      sendJson(res, 404, { error: "Asset not found" });
      return;
    }

    const ext = path.extname(candidatePath).toLowerCase();
    const contentType = STATIC_MIME_TYPES[ext] ?? "application/octet-stream";
    const data = fs.readFileSync(candidatePath);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Content-Length": data.length
    });
    res.end(data);
  }

  private handleListSwarms(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (!this.verifyReadAuth(req, url)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    const includeArchived =
      url.searchParams.get("all") === "true" ||
      url.searchParams.get("all") === "1" ||
      url.searchParams.get("includeArchived") === "true";

    const swarms = this.orchestrator.listSwarms(includeArchived);
    sendJson(res, 200, { swarms });
  }

  private async handleSwarmSubroute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: string,
    swarmId: string,
    subPath: string
  ): Promise<void> {
    if (subPath === "" && method === "DELETE") {
      const authCheck = this.verifyMutatingAuth(req);
      if (!authCheck.ok) {
        sendJson(res, authCheck.status, { error: authCheck.error });
        return;
      }
      if (this.readOnly) {
        sendJson(res, 403, {
          error_code: "PERMISSION_DENIED",
          error: "Web board is running in offline read-only mode.",
          message: "Web board is running in offline read-only mode."
        });
        return;
      }

      const force =
        url.searchParams.get("force") === "true" ||
        url.searchParams.get("force") === "1";

      try {
        const cleaned = await this.orchestrator.cleanSwarm(swarmId, force);
        sendJson(res, 200, { ok: true, ...cleaned });
      } catch (err) {
        this.sendDomainError(res, err);
      }
      return;
    }

    if (subPath === "snapshot" && method === "GET") {
      if (!this.verifyReadAuth(req, url)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      try {
        const snapshot = this.orchestrator.getSwarmSnapshot(swarmId) as ExtendedSnapshot;
        sendJson(res, 200, {
          ...snapshot,
          swarmStatus: snapshot.swarmStatus ?? snapshot.swarm.status,
          cwd: snapshot.cwd ?? snapshot.swarm.cwd,
          hasMoreMessages:
            snapshot.hasMoreMessages ??
            (snapshot.recentMessages.length > 0 && snapshot.recentMessages[0]!.seq > 1),
          readOnly: this.readOnly
        });
      } catch (err) {
        this.sendDomainError(res, err);
      }
      return;
    }

    if (subPath === "messages" && method === "GET") {
      if (!this.verifyReadAuth(req, url)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      this.handleListMessagesBefore(res, url, swarmId);
      return;
    }

    if (subPath.startsWith("briefs/") && method === "GET") {
      if (!this.verifyReadAuth(req, url)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      const seqRaw = subPath.slice("briefs/".length);
      const seq = Number.parseInt(seqRaw, 10);
      if (!Number.isInteger(seq) || seq < 1 || String(seq) !== seqRaw) {
        sendJson(res, 400, { error: "Invalid brief sequence number" });
        return;
      }
      try {
        const fullText = this.orchestrator.getFullBrief(swarmId, seq);
        if (fullText === null) {
          sendJson(res, 404, { error: "Brief not found", swarmId, seq });
          return;
        }
        sendJson(res, 200, { swarmId, seq, fullText });
      } catch (err) {
        this.sendDomainError(res, err);
      }
      return;
    }

    if (subPath === "events" && method === "GET") {
      if (!this.verifyReadAuth(req, url)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      this.handleSseEvents(req, res, swarmId);
      return;
    }

    if (subPath === "messages" && method === "POST") {
      const authCheck = this.verifyMutatingAuth(req);
      if (!authCheck.ok) {
        sendJson(res, authCheck.status, { error: authCheck.error });
        return;
      }
      if (this.readOnly) {
        sendJson(res, 403, {
          error_code: "PERMISSION_DENIED",
          error: "Web board is running in offline read-only mode.",
          message: "Web board is running in offline read-only mode."
        });
        return;
      }
      await this.handleUserPostMessage(req, res, swarmId);
      return;
    }

    if (subPath === "actions" && method === "POST") {
      const authCheck = this.verifyMutatingAuth(req);
      if (!authCheck.ok) {
        sendJson(res, authCheck.status, { error: authCheck.error });
        return;
      }
      if (this.readOnly) {
        sendJson(res, 403, {
          error_code: "PERMISSION_DENIED",
          error: "Web board is running in offline read-only mode.",
          message: "Web board is running in offline read-only mode."
        });
        return;
      }
      await this.handleUserSwarmAction(req, res, swarmId);
      return;
    }

    if (subPath === "frame" && method === "GET") {
      if (!this.verifyReadAuth(req, url)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      this.handleFrameRead(res, url, swarmId);
      return;
    }

    sendJson(res, 404, { error: "Not Found" });
  }

  private handleListMessagesBefore(res: ServerResponse, url: URL, swarmId: string): void {
    const beforeRaw = url.searchParams.get("before");
    const limitRaw = url.searchParams.get("limit");

    let beforeSeq: number | null = null;
    if (beforeRaw !== null) {
      const parsed = Number.parseInt(beforeRaw, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || String(parsed) !== beforeRaw) {
        sendJson(res, 400, { error: "Invalid before sequence number" });
        return;
      }
      beforeSeq = parsed;
    }

    let limit = 100;
    if (limitRaw !== null) {
      const parsedLimit = Number.parseInt(limitRaw, 10);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || String(parsedLimit) !== limitRaw) {
        sendJson(res, 400, { error: "Invalid limit parameter" });
        return;
      }
      limit = Math.min(200, parsedLimit);
    }

    try {
      const effectiveBefore =
        beforeSeq ?? this.orchestrator.getSwarmSnapshot(swarmId).status.head_seq + 1;
      let raw: BoardMessageView[];
      if (typeof this.orchestrator.listMessagesBefore === "function") {
        raw = this.orchestrator.listMessagesBefore(swarmId, effectiveBefore, limit + 1);
      } else if (this.store) {
        if (!this.store.getSwarm(swarmId)) {
          throw new SwarmError("MEMBER_NOT_FOUND", `Swarm "${swarmId}" does not exist.`, { swarmId });
        }
        raw = queryStoreMessagesBefore(this.store, swarmId, effectiveBefore, limit + 1);
      } else {
        const snap = this.orchestrator.getSwarmSnapshot(swarmId);
        raw = snap.recentMessages.filter((m) => m.seq < effectiveBefore).slice(-(limit + 1));
      }
      const hasMore = raw.length > limit;
      const messages = hasMore ? raw.slice(raw.length - limit) : raw;
      sendJson(res, 200, { swarmId, messages, hasMore });
    } catch (err) {
      this.sendDomainError(res, err);
    }
  }

  private handleSseEvents(
    req: IncomingMessage,
    res: ServerResponse,
    swarmId: string
  ): void {
    let snap: ExtendedSnapshot;
    try {
      snap = this.orchestrator.getSwarmSnapshot(swarmId) as ExtendedSnapshot;
    } catch (err) {
      this.sendDomainError(res, err);
      return;
    }

    req.socket?.setNoDelay(true);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.flushHeaders?.();

    const initialEvent = {
      type: "snapshot" as const,
      swarmId,
      status: snap.status,
      recentMessages: snap.recentMessages,
      plan: snap.plan,
      swarmStatus: snap.swarmStatus ?? snap.swarm.status,
      cwd: snap.cwd ?? snap.swarm.cwd,
      hasMoreMessages:
        snap.hasMoreMessages ??
        (snap.recentMessages.length > 0 && snap.recentMessages[0]!.seq > 1),
      latestTurnDiffs: snap.latestTurnDiffs,
      completedMembers: snap.completedMembers,
      readOnly: this.readOnly
    };

    let cleaned = false;
    let unsubscribe = (): void => undefined;
    let keepAliveTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      if (keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
      unsubscribe();
      this.activeSseCleanups.delete(cleanup);
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // Ignore write-after-close socket errors
        }
      }
    };

    this.activeSseCleanups.add(cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    req.on("error", cleanup);

    if (!writeSseEvent(res, initialEvent)) {
      cleanup();
      return;
    }

    unsubscribe = this.orchestrator.onSseEvent((evt) => {
      if (evt.swarmId === swarmId && !cleaned) {
        if (!writeSseEvent(res, evt)) {
          cleanup();
        }
      }
    });

    keepAliveTimer = setInterval(() => {
      if (cleaned || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(": keepalive\n\n");
      } catch {
        cleanup();
      }
    }, this.keepAliveIntervalMs);
    keepAliveTimer.unref();
  }

  private async handleUserPostMessage(
    req: IncomingMessage,
    res: ServerResponse,
    swarmId: string
  ): Promise<void> {
    let snap: ReturnType<ISwarmOrchestrator["getSwarmSnapshot"]>;
    try {
      snap = this.orchestrator.getSwarmSnapshot(swarmId);
    } catch (err) {
      this.sendDomainError(res, err);
      return;
    }

    try {
      const rawBody = await readJsonBody(req);
      const input = parseWebPostMessageInput(rawBody);
      const output = await this.orchestrator.handlePostMessage(
        {
          role: "user",
          swarmId,
          cwd: snap.swarm.cwd
        },
        input
      );
      sendJson(res, 200, output);
    } catch (err) {
      this.sendDomainError(res, err);
    }
  }

  private async handleUserSwarmAction(
    req: IncomingMessage,
    res: ServerResponse,
    swarmId: string
  ): Promise<void> {
    let snap: ReturnType<ISwarmOrchestrator["getSwarmSnapshot"]>;
    try {
      snap = this.orchestrator.getSwarmSnapshot(swarmId);
    } catch (err) {
      this.sendDomainError(res, err);
      return;
    }

    try {
      const rawBody = await readJsonBody(req);
      const input = parseSwarmToolInput(rawBody);
      if (input.action === "add" || input.action === "merge" || input.action === "bind") {
        sendJson(res, 403, {
          error_code: "PERMISSION_DENIED",
          message: `Action "${input.action}" is disallowed from Web UI.`,
          details: { action: input.action }
        });
        return;
      }
      const output = await this.orchestrator.handleSwarmTool(
        {
          role: "user",
          swarmId,
          cwd: snap.swarm.cwd
        },
        input
      );
      sendJson(res, 200, output);
    } catch (err) {
      this.sendDomainError(res, err);
    }
  }

  private handleFrameRead(res: ServerResponse, url: URL, swarmId: string): void {
    const rawPath = url.searchParams.get("path")?.trim() ?? "";
    try {
      const frame = resolveBoardFrame(this.orchestrator, swarmId, rawPath);
      if ("error" in frame) return sendJson(res, frame.status, { error: frame.error });
      const { contentType, realPath } = frame;
      const bytes = fs.readFileSync(realPath);
      res.writeHead(200, {
        "Content-Type": contentType,
        "Cache-Control": "private, max-age=60",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
        "Content-Length": bytes.length
      });
      res.end(bytes);
    } catch (err) {
      this.sendDomainError(res, err);
    }
  }

  private sendDomainError(res: ServerResponse, err: unknown): void {
    if (isSwarmError(err)) {
      const status =
        err.code === "MEMBER_NOT_FOUND" || err.code === "CHANNEL_NOT_FOUND"
          ? 404
          : err.code === "PERMISSION_DENIED"
            ? 403
            : err.code === "DIRTY_WORKTREE_GUARD"
              ? 409
              : 400;
      sendJson(res, status, err.toPayload());
      return;
    }
    if (err instanceof ZodError) {
      sendJson(res, 400, {
        error_code: "INVALID_PARAMS",
        message: err.issues.map((i) => i.message).join("; "),
        details: { issues: err.issues }
      });
      return;
    }
    sendJson(res, 500, {
      error: err instanceof Error ? err.message : String(err)
    });
  }
}
