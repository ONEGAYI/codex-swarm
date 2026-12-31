# `codex-swarm` Architecture Reference

This document describes the runtime architecture, module boundaries, persistence model, and safety invariants of `codex-swarm` (`v0.12.0`).

---

## 1. Repository Layout

```text
src/
├── cli.ts                          # CLI entrypoint (install, uninstall, doctor, serve, list, board, watch, export, clean)
├── mcp-server.ts                   # Single-process stdio MCP server & coordinator/worker dynamic tool router
├── installer/
│   └── codex-installer.ts          # Backup-safe ~/.codex/config.toml & ~/.codex/skills/swarm sync + doctor
├── protocol/
│   ├── binary-resolver.ts          # Cross-platform native codex / codex.exe resolution (bypasses .cmd/.ps1)
│   ├── transport.ts                # StdioTransport (NDJSON lines) & WebSocketTransport
│   ├── app-server-client.ts        # JSON-RPC 2.0 client with bounded startup retry & server-request handling
│   └── types.ts                    # Typed codex app-server v2 protocol definitions
├── shared/
│   ├── constants.ts                # Version, timeouts, reserved names, home path resolution
│   ├── contracts.ts                # Shared domain interfaces & DTOs
│   ├── errors.ts                   # Structured SwarmError & error codes
│   └── paths.ts                    # Canonicalization, root allowlists, glob overlap & writableRoots derivation
├── store/
│   └── swarm-store.ts              # Direct node:sqlite WAL database with transactional migrations & recipient index
├── engine/
│   ├── auth-tokens.ts              # Per-session UI bearer tokens & HMAC capability helpers
│   ├── board-engine.ts             # Message posting, byte-budgeted read_board, & swarm_wait coordination
│   ├── deterministic-monitor.ts    # Zero-token stall, unanswered mention, compaction, & cycle detector
│   ├── git-worktrees.ts           # NUL-delimited Git registrations, branch ownership & lock state
│   ├── lifecycle-manager.ts        # High-level orchestrator facade wiring store, transport, monitor, & workspaces
│   ├── mention-router.ts           # Code-block-safe @member, @#channel, and @all mention resolution
│   ├── model-settings.ts           # Provider catalogs, parent defaults, speed selection and host readback
│   ├── owned-directories.ts        # Windows lease directory creation, preflight and identity checks
│   ├── removal-check.ts            # Read-only Windows delete-access checks at handoff and teardown
│   ├── roster-manager.ts           # Batch add, model hot-swap, cascade kill and handoff under the roster lock
│   ├── storage-archive.ts           # Manual eligibility vs. unattended archive diagnostics
│   ├── storage-recovery.ts          # Disconnected host checks
│   ├── storage-repair.ts            # Evidence and one-shot review for stale coordinator flags on closed teams
│   ├── storage-libraries.ts         # Current and legacy catalogs, scheduling and policy
│   ├── storage-inventory.ts         # Bounded metadata readers and watched, display-only directory measurements
│   ├── storage-manager.ts           # Inventory, revisions and cleanup execution
│   ├── storage-rollout.ts           # Physical session files, template validation and deletion checks
│   ├── storage-batch.ts             # Chat-scoped previews, per-item cleanup progress and team receipts
│   ├── storage-cache.ts             # Cargo and Node directory identification
│   ├── storage-workspace.ts         # Managed directory, Git and removal checks
│   ├── turn-driver.ts              # Turn execution, streaming deltas/diffs, compaction/quota handling
│   ├── wakeup-scheduler.ts         # Micro-batched debounced mention wakeups & coordinator wait notifications
│   ├── windows-access.cs           # Win32 handle checks, precompiled once per Windows build
│   ├── windows-access.ts           # Short-lived readers with independent lease and removal queues
│   ├── windows-directory-access.ts # Per-directory WRITE_DAC and FILE_ADD_FILE results
│   ├── windows-sandbox.ts          # Local Windows worker backend selection and managed MXC startup probe
│   ├── worker-transport.ts         # Codex thread/fork/resume config, sandbox policy, & Adversarial Verifier prompt
│   ├── workspace-binding.ts        # Project selection, integration creation and binding identity checks
│   ├── workspace-manager.ts        # Inherit leases, share worktrees + dependency junctions, branch clones, batch merge
│   └── workspace-ops.ts            # Per-turn fileChange & diff auditing against owned_paths leases
├── mcp/
│   ├── manage.ts                   # Coordinator storage queries and management
│   ├── panel.ts                    # MCP App entrypoint and per-process snapshot of the packaged HTML
│   ├── storage.ts                  # Panel previews, confirmation and storage tool routing
│   ├── tool-schemas.ts             # Strict schemas for core coordinator and worker tools
│   └── tool-dispatch.ts            # MCP tools/call dispatcher & structured error payload formatter
└── ui/
    ├── web-server.ts               # 127.0.0.1 HTTP+SSE server (live + offline read-only modes) & CSP/frame guards
    ├── tui-watch.ts                # Terminal watch view (live SSE with reconnect + SQLite WAL fallback)
    └── static/                     # Zero-build ES module Web UI + bilingual i18n (en / zh-CN)
```

---

## 2. Single-Process Execution Model

1. Codex spawns `node --no-warnings=ExperimentalWarning dist/mcp-server.js` over stdio.
2. `mcp-server.ts` opens `~/.codex-swarm/state-v3.sqlite` in WAL mode, starts the session-local `127.0.0.1` HTTP+SSE server (when enabled), and initializes `LifecycleManager` + `DeterministicMonitor`.
3. `AppServerClient` is wrapped lazily (`createLazyAppServerClient`) so read-only MCP inspection does not spawn `codex app-server` until a live thread operation is needed.
4. On `stdin` EOF/close, `SIGINT`, or `SIGTERM`, the server aborts in-flight MCP calls, clears `board_url`, checkpoints the SQLite WAL, closes active worker/app-server handles, and exits cleanly.

---

## 3. Worker Lifecycle & Forking Strategy

- **Coordinator Template & Forking**: When `fork: "coordinator"` is requested, `WorkerTransport` resolves the coordinator rollout/history (excluding known prior swarm worker threads), bootstraps an ephemeral template thread if needed, and calls `thread/fork(attachToSource: true)` so worker chats remain attached to the swarm rather than cluttering Codex's main chat list.
- **Worker-to-Worker Forking**: `fork: "<member>"` forks directly from the target worker's thread after waiting for any active turn wind-down barrier.
- **Model settings**: Resolve the parent settings and validate the entire batch against one paginated `model/list` per provider before forking. If `thread/read` omits speed, consult the parent thread's own local settings event. Fork, resume, and subsequent turns carry the chosen settings. Only worker threads enable `features.step_model_switching`. A live `turn/settings/update` affects subsequent steps; idle changes use `thread/settings/update` with notification/readback. Receipts are connection-local host evidence, not inference telemetry.
- **Capability & Skill Control**:
  - Default worker config inherits configured MCP servers, plugins, skills, and network access while forcing `mcp_servers.swarm.enabled = false` and `mcp_servers.swarm_direct.enabled = false`.
  - When `worker_mcp_allowlist`, `CODEX_SWARM_WORKER_MCP_ALLOWLIST`, or member `mcp_allowlist` is set, only allowlisted entries stay enabled and built-in `multi_agent` is disabled.
  - Passing `skills: [...]` resolves installed skill metadata via `skills/list` and attaches native `SkillUserInput` items on the initial turn.
- **Parking & Resumption**: Workers do not call `swarm_wait`. When a worker finishes its turn, it transitions to `waiting` (`RUNNING` phase, zero token burn) and wakes via `turn/start` on the next `@mention`. If a worker was evicted/stopped (`thread/unsubscribe`), the next wakeup calls `thread/resume` and re-injects sandbox, `cwd`, and `developerInstructions`.

The shared path planner keeps explicit directory markers when storing leases. Before a Windows `workspace-write` worker starts or resumes, the host prepares its directories and checks the effective roots with Win32 handles. It never writes an ACL. The transport verifies directory identity again before sending the policy. A failed preflight retains the worker generation and its workspace for inspection.

Windows builds compile the read-only helper once with the system .NET Framework compiler. Builds made elsewhere include the same C# source for Windows PowerShell. Each operation has a separate queue: concurrent requests share a short-lived reader, not permission results. The reader checks fresh handles for every request and exits after idle or EOF. Startup or protocol failure rejects the queued batch; a later call can open a fresh reader. The per-request limits remain 15 seconds for a lease and 30 seconds for a removal scan.

---

## 4. Relational SQLite WAL & Message Board

`SwarmStore` (`src/store/swarm-store.ts`) manages `state-v3.sqlite` with `PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout = 5000`, and `PRAGMA foreign_keys = ON`. Core tables:

- `swarms`: Swarm metadata, `cwd`, `repo_root`, `binding_json`, `status` (`ACTIVE` | `COMPLETED` | `ARCHIVED`), `head_seq`, `plan_json`, `board_url`, `ui_token`, `worker_template_thread_id`.
- `members`: `instance_id` (`<logicalName>#<generation>`), `role`, `phase`, `run_state`, `model`, `effort`, `service_tier`, `speed_multiplier` (advertised, nullable), `workspace_mode`, `workspace_path`, `git_branch`, `owned_paths_json`, `channels_json`, `last_read_seq`, `last_delivered_seq`, `compaction_count`, `joined_after_seq`, `left_after_seq`.
- `channels` & `channel_events`: `main` (immutable) plus topic channels and membership events.
- `messages` & `message_recipients`: Sequenced `#seq` posts with `kind`, `delivery_mode`, `artifacts_json`, `full_brief_text`, and normalized recipient rows (`message_recipients(swarm_id, target_instance_id, msg_seq)`) for O(matching messages) unread queries.
- `monitor_alerts`: Active/resolved stall, compaction, and dependency-cycle tracking keys.
- `storage_policy` holds per-library idle thresholds in the current database. `storage_protection` and `storage_archive` are local to the owning library. The latter records the last archive/restore time independently of board activity.

MCP startup and hourly sweeps share the panel's archive assessment. Historical member labels do not establish liveness. A missing coordinator registration or unloaded thread restricts unattended archival only. Manual archival checks service ownership, outstanding turns, host activity and explicit retention. The final SQLite transaction rechecks the snapshot before closing a disconnected registration or archiving a completed team. No automatic path deletes data or archives Codex chats.

`swarm_manage` prepares manifests; only the panel receives the one-use confirmation token scoped to its connection and thread. Single and batch cleanup previews expire 12 hours after generation. Reading a pending manifest does not renew it. Cache-only cleanup can target disconnected registrations without ending them. It rechecks the service before each removal. Workspace, history and full deletion still require a completed or archived team.

Codex can retain a logical `.jsonl` path after compression. History inventory and cleanup resolve the exact thread file in `sessions` or `archived_sessions`, recording its on-disk path and size. Compressed templates are decoded in memory for the same marker and user-message checks. Only the host deletes threads. Both the plain and compressed files must be absent before Swarm drops a registration.

The visible storage view checks `swarm_storage` with `pendingOnly: true` every two seconds. A matching `batchToken` avoids retransmitting the manifest. A new token invalidates an open confirmation without replacing its contents. When cancelling, the panel supplies the displayed token so a newer batch survives. Directory reads and independent workspace preflights run in bounded groups. Ownership queries read distinct registered paths from both stores at each check.

After confirmation, a multi-team batch with at least 12 history entries can use up to two additional local stdio app servers for the lifetime of the job. The primary host rechecks every thread and handles loaded ones itself. Only unloaded threads may be deleted on a helper. Remote and injected clients stay on their original connection. There is no retry of an issued delete. Groups of up to three teams keep separate counters and preserve receipt order. Workspace removals do not overlap within the batch; thread removal within a team is sequential, children before parents and the board last.

Both libraries share up to 14 short-lived Node worker threads for large inventories, reserving two logical CPUs for the host. Concurrent requests can share in-flight measurements. On Windows and macOS, passive panel updates can reuse directory totals for up to one minute while a recursive watcher is active. Notifications, watcher errors, cleanup and timeout invalidate those results. Manual refresh and agent queries request a full scan. Previews and final verification do not consume display measurements.

With `track: true`, the panel submits the batch once via `swarm_cleanup` and reads the progress of that job via `swarm_storage`. A progress ID grants no write access. State is scoped to the same connection and thread. A remounted panel can reattach using `progress: "latest"`. Only verified removals count as completed; failed and skipped items are accounted for separately. The latest receipt expires after ten minutes or when superseded. Shutdown waits for accepted work before closing the app server and databases.

### Hybrid Pull & Byte Budgets

- `read_board` enforces a `16 KB` UTF-8 budget across both pinned items (`contract`, `decision`, `blocker`) and sequential messages, returning explicit continuation metadata (`next_since` / pinned truncation notes) while keeping exact `seqs: [N]` reads untruncated.
- `post_message` piggybacks `unread_mentions` queued during the caller's active turn so peers process follow-up mentions in-turn without redundant cold wakeups.
- `mention-router.ts` strips fenced code blocks and inline backticks before parsing `@member` and `@#channel` tokens so code snippets never accidentally wake peers.

---

## 5. Workspace Modes & Enforcement

On Windows, Swarm sets `windows.sandbox=mxc` on its private stdio App Server as well as sandboxed worker forks and resumes. A thread override alone may not supersede a legacy process default. The global config and the user's coordinator process stay unchanged. Dispatch checks `config/read` and runs a read-only CLI probe using the same binary and managed requirements. Successful probes are shared until the connection resets; failures are retryable and never authorize a legacy backend. Explicit host mode and external servers delegate backend selection to the host. The worker's reported request is not runtime attestation.

For Windows directory leases, `thread/fork` and `thread/resume` carry `runtimeWorkspaceRoots`. The transport verifies the returned roots before applying `sandboxPolicy.writableRoots`: the latter alone may leave the checkout root writable. A lease requiring root-level access still relies on the post-turn audit for exact filenames.

The coordinator's `bind` keeps `swarms.cwd` as the original chat identity and relative-path base, not a containment boundary. `workspace_path` selects an existing local directory. The resolver checks Git metadata before deciding that a directory is plain. A primary checkout creates a separate integration worktree; a linked checkout must match its primary's registration and own its branch exclusively. An explicit `repo_path` requires a primary, and `worktree_path` requires a linked checkout. Neither falls back to directory mode.

Before automatic creation, `pending_binding_json` pins the project, target, branch, scope and commit. A retry uses that exact location. Non-Git parent chats and compatible ignored paths keep their local `.worktrees/` location. A separate Git chat needs no ignore edits: the default integration directory is a sibling of the state directory with an `-integrations` suffix. Worker cleanup does not own either location.

One SQLite transaction publishes `repo_root`, `binding_json` and the coordinator's path and branch, then clears the intent. Whole Git bindings retain their original receipt shape. A Git subdirectory records the integration root as `checkout_path` and the selected folder as `workspace_path`. Plain directories record `kind: "directory"` with a null database Git root. Both scopes pin the selected directory's filesystem identity and allow only `inherit`. Shared worker wakes and resumes recheck the binding.

Storage listings show the selected folder. Shared changes are compared to a baseline relative to the inherited directory, even for an unbound chat below a repository root. After binding, relative image attachments are anchored to the sender's workspace when posted. Earlier relative references keep resolving from the original chat, so a same-named file cannot replace an older review image.

An active team must retire its workers before binding. With an explicit `resume_swarm_id`, the same chat can continue its latest normally completed, unprotected read-only review. The store retires stopped reviewers without rewriting their paths and reactivates the coordinator in the binding transaction. A team with prior isolated workers cannot switch repositories.

`add` and `merge` re-read the binding under the same lock and check Git registration and exclusive branch ownership. The branch may advance. Direct worker forks inherit the integration path; isolated checkouts start at its current `HEAD`. Coordinator merges, acceptance and rollback use this target. Worker cleanup only owns the managed worker directories and branch namespace, not the project’s integration worktree. For bound teams, registration and lock checks use the primary repository even when the integration directory has moved. If the registration cannot be verified, retain the worker checkout.

On Windows, independent workers use `-XX:+PerfDisableSharedMem` at fork and resume unless the host or shell policy already configures JVM options. This avoids sandbox-owned HotSpot performance directories without modifying the global environment. The removal reader checks DELETE access via OPEN_EXISTING, never sets a deletion disposition, and skips reparse point traversal. Only workspace-only previews may omit blocked workspaces; full cleanup must retain the registry if any workspace is blocked. A rejected Git removal does not authorize recursive filesystem fallback.

On Windows the host runs the same read-only probe on the managed checkout before a `share` or `branch` worker posts `done`, and again on each remaining checkout (including retained failed starts) before an unaddressed coordinator `done`. The roster lock covers routing, validation and publication. Closeout requires an idle window: a pending wake or a worker change during the scan invalidates the result. A failed `workspace_handoff` does not append a message, resolve alerts or stop threads. Queued `add` and `model` requests recheck team status under that lock. An earlier handoff does not replace the removal check at deletion time.

In a shared checkout, only completed per-thread file changes (including rename destinations) identify the author. Failed and declined patches are not writes. Diff and Git fallback paths outside known leases are reported once per team as unattributed changes, not worker blockers.

| Mode | Creation | Isolation Mechanism | Integration / Teardown |
| :--- | :--- | :--- | :--- |
| `inherit` | Reuses the parent's `workspace_path` | Add-time `owned_paths` glob overlap check (`OWNED_PATHS_CONFLICT`), narrowed sandbox `writableRoots`, post-turn `fileChange` + `git diff` audit (`WorkspaceOps`) | Direct edits; coordinator or `verifier` validates integrated tree |
| `share` | `git worktree add` under `~/.codex-swarm/worktrees/<swarmId>/` | Separate working directory + branch (`swarm/<swarmId>/<name>-<gen>`); auto-links Git-ignored `node_modules`, `.venv`, `venv` | `swarm{action:"merge", names, strategy, acceptance_cmd}` with rollback to `preBatchHead`; dirty `kill` archives to `refs/swarm-archive/...` |
| `branch` | `git clone --no-hardlinks` under `~/.codex-swarm/clones/<swarmId>/` | Independent Git repository & index state | Same gated batch `merge` & archive-protected `kill` |

---

## 6. Deterministic Monitor & Observability

`DeterministicMonitor` runs a single non-overlapping scan loop (`MONITOR_SCAN_INTERVAL_MS = 15_000`) per owned active swarm, posting `@coordinator` alerts only when actionable:

- `[stall]`: All workers idle with unresolved posts, unanswered actionable `@mention`s, or DFS mention dependency cycles.
- `[compaction]`: Worker `compaction_count > 2`.
- `[quota]`: Handled on turn failure by transitioning the worker to `stopped` and notifying `@coordinator` so an in-place `swarm{action:"model"}` hot-swap preserves thread context.

The Web Board (`src/ui/web-server.ts` + `src/ui/static/`) and terminal watcher (`src/ui/tui-watch.ts`) share the same snapshot and SSE contract (`snapshot`, `message_posted`, `member_updated`, `channels_updated`, `plan_updated`, `agent_delta`, `turn_diff`), with offline read-only fallback backed directly by `SwarmStore(..., { readOnly: true })`.
