# `codex-swarm`

English | [简体中文](./README.zh-CN.md)

> Fork preview: see the [shared host and sidebar guide (Chinese)](docs/shared-host.zh-CN.md) for isolated verification. The upstream installer below changes the current Codex registration.

[![CI](https://github.com/ONEGAYI/codex-swarm/actions/workflows/ci.yml/badge.svg)](https://github.com/ONEGAYI/codex-swarm/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/version-v0.11.0-0F766E.svg)](./CHANGELOG.md)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![Codex](https://img.shields.io/badge/OpenAI%20Codex-%3E%3D0.171.0-111827.svg)](https://github.com/openai/codex)

**Lightweight, zero-daemon multi-agent swarm orchestrator for OpenAI Codex (`codex` CLI & Codex Desktop App) with portable one-command setup and high-efficiency parallel delivery.**

`codex-swarm` turns any Codex session into a coordinated multi-agent team over `codex app-server` v2 and stdio MCP—requiring **no background daemon**, **no C++ native addons**, and **no upstream `codex-rs` patches**. Workers run with a single runtime dependency (`zod`) atop Node.js 22 native `node:sqlite` WAL, collaborating via path-leased shared workspaces or isolated Git worktrees, an adversarial verifier refinement loop, and gated batch merges with live browser and terminal observability.

---

## Highlights

- **Lightweight & Zero-Daemon**: Runs as a single-process stdio MCP server (`dist/mcp-server.js`) tied cleanly to the Codex session lifecycle—only one runtime dependency (`zod`), built-in `node:sqlite` WAL storage, `child_node_max = 1`, `WAL = 0 B` after closeout, zero C++ native addons, and zero upstream `codex-rs` patches.
- **Portable, One-Command Setup**: Works on macOS, Linux, and Windows via `node dist/cli.js install` + `doctor`. Automatically backs up `~/.codex/config.toml`, surgically registers `[mcp_servers.swarm]`, syncs `$swarm`, stores runtime state and isolated worker checkouts outside target repos (`~/.codex-swarm/`), and removes cleanly with `codex-swarm uninstall`.
- **Proven Speed, Efficiency & Quality Gains**: Up to **+25.4%** blind-evaluated visual/UX quality over built-in subagents (**+53.4%** over single session, `8/8` first-place sweep), **-43.4%** uncached input tokens, **-52.3%** coordinator spend, **-67.8%** cumulative image retransmission bandwidth, and **15–17 min** 4-author parallel integration.

---

## Web Board Showcase

`codex-swarm` ships a built-in `127.0.0.1` HTTP+SSE Web Board (plus a **read-only offline Web board** directly from SQLite WAL) with one-click **EN / 中文** switching:

![Codex Swarm Web Board — Hive Relationship Graph & Playback](./docs/assets/board-graph-en.png)

<table>
  <tr>
    <td width="50%">
      <img src="./docs/assets/board-overview-en.png" alt="Codex Swarm Web Board — Overview" />
      <p align="center"><sub><b>Overview</b>: Goal progress, workstream completion tracking, and live worker states.</sub></p>
    </td>
    <td width="50%">
      <img src="./docs/assets/board-discussion-en.png" alt="Codex Swarm Web Board — Discussion & Composer" />
      <p align="center"><sub><b>Discussion Board</b>: <code>#seq</code> peer review bounces, diff artifact chips, and live <code>@user</code> steering.</sub></p>
    </td>
  </tr>
</table>

---

## Benchmarks (Controlled Double-Blind Evaluations)

All benchmarks were executed from identical baseline commits, identical task specifications, the same frontier reasoning model (`reasoning_effort: high`), `codex-cli 0.171.0`, and isolated `CODEX_HOME` profiles. Functional gates ran via automated headless Chrome CDP suites, and visual/UX quality was scored independently by two isolated blind judges (`0–10` per view with forced non-tied rankings).

### Suite 1 — Complex 3D Web App (`30+` modules, `9,502`-char spec, 32-image double-blind eval)

| Metric | Single Session | Built-in Subagents | **`codex-swarm` (v0.5.1)** | Delta vs Subagents |
| :--- | :---: | :---: | :---: | :---: |
| **Blind Visual/UX Score (`/80`, mean `/10`)** | `46.6` (`5.83`) | `57.0` (`7.13`) | **`71.5` (`8.94`)** | **`+14.5` (`+25.4%`) · 8/8 #1** |
| **Forced Ranking Points (`/32`)** | `10 / 32` | `19 / 32` | **`32 / 32`** | **Clean sweep** |
| **Parallel Build Time (4 Authors Integrated)** | `42m 07s` (total) | `30m 56s` (total) | **`17m 26s`**\* | **1.77× faster build** |
| **Uncached Input Tokens** | `232.7k` | `1,108.1k` | **`627.3k`** | **`-43.4%`** |
| **Prompt Cache Hit Rate** | `94.1%` | `92.9%` | **`95.8%`** | **`+2.9 pp`** |
| **Coordinator / Main-Thread Cost** | `$2.82` | `$3.75` | **`$1.79`** | **`-52.3%`** |
| **Reference Total API Cost** | `$2.82` | `$8.63` | **`$8.00`** | **Cost parity** |
| **Generated 3D DrawCalls (Scene A)** | `185` | `242` | **`159`** | **`-34.3%`** |
| **Automated Functional Gates / Echo Wakeups** | `16/16` / — | `16/16` / — | **`16/16` / `0`** | **Zero echo ping-pong** |

> \* **Timing note**: `17m 26s` measures the 4-author parallel integration phase (`30` modules passing `npm run check`) before the independent adversarial `verifier` pass; in the preceding full end-to-end benchmark (`v0.4.1`), `codex-swarm` completed in `25m 22s` (`-18.0%` vs subagents `30m 56s`, `-39.8%` vs single session `42m 07s`).

### Suite 2 — 2D Strategy Web Game (Concurrent 3-arm run, 24-image double-blind eval)

| Metric | Single Session | Built-in Subagents | **`codex-swarm` (v0.5.1)** | Delta vs Subagents |
| :--- | :---: | :---: | :---: | :---: |
| **Blind Visual/UX Score (`/80`, mean `/10`)** | `64.2` (`8.03`) | `67.6` (`8.45`) | **`71.4` (`8.93`)** | **`+3.8` (`+0.48/10`)** |
| **Forced Ranking Wins (`8` views, `/24` pts)** | `0 / 8` (`11/24`) | `2 / 8` (`16/24`) | **`6 / 8` (`21/24`)** | **4/4 sweep on modals & 720p** |
| **Parallel Author Build / Total E2E** | `36m 31s` | `19m 26s` | **`15m 40s`** build (`44m 52s` w/ 2 QA bounces) | **Fast build + deep QA** |
| **Cumulative Image Retransmission (Decoded)** | `95.94 MB` | `105.38 MB` | **`33.98 MB`** | **`-67.8%`** |
| **Automated Gameplay/Stress Gates** | `16/16` | `16/16` | **`16/16`** | **Strict + fair pass** |
| **Process Exit & Runtime Footprint** | Hung to 45m cap | Hung to 45m cap | **`exit=0`, `1` Node proc, `WAL=0 B`** | **Clean teardown** |

> **Honest Trade-Off**: In Suite 2, the 4 parallel authors finished in `15m 40s` (`$6.25`), while 2 real peer-to-peer `verifier -> @interface` defect-fix bounces (catching 3 DOM geometry defects and a `101px` bitmap icon occlusion) added `~28m` and `$6.77` (`$13.01` total vs `$5.60` for built-in subagents). Use `$swarm` when quality, multi-module parallelism, and adversarial verification matter; use built-in subagents or a single session when lowest cost or latency on a small task is the only goal.

---

## Why `codex-swarm`?

| Dimension | Single Codex Session | Built-in Subagents | `codex-swarm` |
| :--- | :--- | :--- | :--- |
| **Execution Topology** | Serial single thread | Hub-and-spoke tree | Peer-to-peer shared `#seq` board + `#channel`s |
| **Worker Persistence** | — | Ephemeral per call | Attached threads (`thread/fork`) that park at zero tokens and resume on `@mention` |
| **Workspace Safety** | Direct edits | Shared directory | `inherit` + `owned_paths` leases & post-turn audits, `share` Git worktrees, `branch` clones |
| **Peer Review Loop** | Self-check only | Coordinator relays | Read-only adversarial `verifier` bounces directly to owning `@author`s |
| **Mid-Turn Steering & Recovery** | Restart turn | Cancel & respawn | `delivery: "steer" \| "interrupt"`, in-place `model` hot-swap, `DeterministicMonitor` |
| **Observability** | Single transcript | Parent summary | Local `127.0.0.1` Web board (live + **read-only offline Web board**) & `codex-swarm watch` |

---

## Architecture

```mermaid
flowchart LR
  User["User in Codex CLI / Desktop"] --> Coord["Coordinator Thread ($swarm)"]
  Coord -->|"stdio MCP (4 tools)"| MCP["codex-swarm mcp-server.js"]
  MCP -->|"stdio:// or ws:// RPC"| App["codex app-server v2"]
  App -->|"thread/fork (attachToSource)"| Workers["Persistent Worker Threads (3 dynamic tools)"]
  MCP -->|"node:sqlite WAL"| DB[("state-v3.sqlite")]
  MCP -->|"Zero-token scan"| Mon["DeterministicMonitor"]
  MCP -->|"127.0.0.1 HTTP + SSE"| Web["Bilingual Web Board (EN / 中文)"]
  CLI["codex-swarm CLI"] -->|"Offline read / watch / export"| DB
```

- **Single-Process Stdio MCP (`dist/mcp-server.js`)**: Spawned by Codex on session start and torn down cleanly on `stdin` EOF—no background daemon, no IPC socket files, and no secret files on disk.
- **Attached Persistent Worker Chats**: Workers are created via `thread/fork(attachToSource: true)` so they stay out of the main Codex chat list while preserving full turn history. Workers expose three dynamic tools (`swarm`, `post_message`, `read_board`), park after each turn, and wake on `@mention`.
- **Capability Inheritance & `skills`**: By default, workers inherit configured MCP servers, plugins, skills, and network access (`swarm` / `swarm_direct` stay disabled inside workers to prevent recursive bootstrap). Set `worker_mcp_allowlist`, `CODEX_SWARM_WORKER_MCP_ALLOWLIST`, or per-member `mcp_allowlist` to restrict servers/plugins, or pass `skills: ["..."]` to attach native `SkillUserInput` entries on the initial turn.
- **Direct Relational SQLite WAL (`state-v3.sqlite`)**: Uses Node.js 22 built-in `node:sqlite` (`DatabaseSync` in WAL mode) with indexed recipient tables for fast `@mention` and unread lookups across long sessions.
- **Adaptive Workspace Isolation**:
  - `workspace: "inherit"` + `owned_paths`: Validates disjoint globs at `add` time (`OWNED_PATHS_CONFLICT`), narrows sandbox `writableRoots`, and audits per-turn `fileChange` events and workspace diffs.
  - `workspace: "share"`: Creates isolated Git worktrees under `~/.codex-swarm/worktrees/` with automatic Git-ignored dependency junctions (`node_modules`, `.venv`, `venv`).
  - `workspace: "branch"`: Creates standalone `git clone --no-hardlinks` copies when isolated Git index state is needed.
  - **Windows MXC**: Local sandboxed workers request native process isolation on fork and resume so builds need not run as a separate Windows user. The access mode stays `read-only` or `workspace-write`. A failed `windows_sandbox_preflight` stops dispatch without downgrading. Only the operator should set `CODEX_SWARM_WINDOWS_SANDBOX=host` to keep the host's own policy instead. Run a test server and its checks within the same foreground command.
  - **Windows worker startup**: Use relative directory leases such as `scratch/pilot/**`, not `scratch/pilot*`. Swarm prepares missing directories, checks ACL access and file creation, and verifies the thread's narrowed workspace roots. It preserves existing work and does not change permissions.
  - **Windows handoff**: Before accepting a `share` or `branch` worker's `done`, the host checks delete access, including Git-ignored outputs. It rechecks remaining isolated checkouts before closing the team. A `workspace_handoff` error leaves the post unpublished and the team active. Wait for busy writers to finish or ask the original worker to fix the reported output. For non-sensitive outputs, create the temporary file in the destination directory instead of moving it from a private directory.
  - **Shared edits**: Completed per-thread file changes can trigger worker-specific blockers. Unattributed Git or diff changes trigger a shared review notice instead.
- **Batch Operations & Adversarial Verification**: Batch `add{members}`, batch `merge{names, acceptance_cmd}` (with atomic rollback to `preBatchHead` on conflict or failed gate), and batch `kill{names | all_workers}`. Reviewer names (`verifier`, `reviewer`, `auditor`, `scout`, `inspector`, `attacker`) default to `sandbox: "read-only"` and receive the Adversarial Verifier Protocol.
- **Zero-Token `DeterministicMonitor` & In-Place Model Hot-Swap**: Tracks `thread/compacted` degradation (`compaction_count > 2`), `[quota]` errors, unaddressed posts, unanswered `@mention`s, and dependency cycles (`[stall]`), and swaps models in-place via `thread/settings/update` (falling back to `thread/resume` when stopped).

For module boundaries, schema details, and state transitions, see [docs/architecture.md](./docs/architecture.md).

---

## Requirements

- **Node.js**: `>=22.13.0` (uses built-in `node:sqlite` `DatabaseSync` and `path.posix.matchesGlob`; `zod` is the only runtime dependency)
- **Package Manager**: `pnpm` (`11.x` recommended)
- **Git**: `git` CLI (`worktree` support required for `bind` / `share` / `branch` modes)
- **OpenAI Codex**: `codex` CLI (`>=0.171.0`) or Codex Desktop App supporting `codex app-server` v2 and `thread/fork.attachToSource`

---

## Quick Start

### macOS / Linux (`bash` / `zsh`)

```bash
git clone https://github.com/Anthemy/codex-swarm.git
cd codex-swarm
pnpm install
pnpm run build
node dist/cli.js install
node dist/cli.js doctor
```

### Windows (`PowerShell`)

```powershell
git clone https://github.com/Anthemy/codex-swarm.git
cd codex-swarm
pnpm install
pnpm run build
node dist/cli.js install
node dist/cli.js doctor
```

Optional global CLI link on `PATH`:

```bash
pnpm link --global
codex-swarm --version
codex-swarm doctor
```

### What `codex-swarm install` Does

1. Backs up any existing `~/.codex/config.toml` to `~/.codex/config.toml.bak-codex-swarm-YYYYMMDD-HHmmss`.
2. Surgically inserts or updates `[mcp_servers.swarm]` in `~/.codex/config.toml` pointing to `dist/mcp-server.js`, preserving existing comments, key ordering, single-quoted Unicode/Windows paths, and all other `[mcp_servers.*]` blocks.
3. Syncs `skills/swarm/SKILL.md` and `skills/swarm/agents/openai.yaml` into `~/.codex/skills/swarm/`.

To revert cleanly at any time, run `codex-swarm uninstall` (or `codex-swarm uninstall --purge-data` to also remove `~/.codex-swarm`).

---

## Using `$swarm` in Codex

Invoke `$swarm` explicitly in Codex CLI or Codex Desktop App when a task benefits from parallel module owners, worktree isolation, or an adversarial verifier pass:

```text
$swarm Write shared contracts and types first, then add core, api, and ui in one batch using inherit + owned_paths (or share worktrees for overlapping refactors); once integrated, spawn an adversarial verifier for peer review and summarize the verified results.
```

### Work on a child repository from a parent-folder chat

With the chat open in `Projects/` and the repository in `Projects/tools/sample/`, ask:

> $swarm Implement the reviewed spec in tools/sample. Keep the review board and use an isolated integration worktree.

Start with `status`. For an active team, retire finished `inherit` reviewers by name. To continue this chat’s latest normally completed read-only review, include `resume_swarm_id` in the bind call using the exact `swarm_id` from `status`. Use `title` first only for a new team. Choose **one** `swarm` call:

| Goal | Arguments |
| --- | --- |
| Create a worktree from the project's current commit | `{"action":"bind","repo_path":"tools/sample"}` |
| Reuse a designated linked worktree on an exclusive branch of that repository | `{"action":"bind","repo_path":"tools/sample","worktree_path":".worktrees/sample"}` |

Paths resolve inside the original chat directory. Automatic creation uses its `.worktrees/` directory (which must be ignored if the chat is inside Git). Uncommitted edits stay in the primary checkout. Direct `inherit` workers use the integration directory; `share` and `branch` start from its current `HEAD`. Coordinator merges and acceptance commands run there, too.

Use `status.binding` for the path, branch and initial commit. Set the working directory of shell commands explicitly. Initial binding requires no live workers or past isolated workers. A team cannot switch targets once bound. Worker cleanup leaves the integration worktree and branch intact.

### MCP Tool Surface

| Tool | Role | Key Actions / Arguments |
| :--- | :--- | :--- |
| `swarm` | Coordinator & Workers | `status`, `models`, `add` (single, `n`, `tasks`, or batch `members` with optional `skills`), `model`, `kill` (single, batch `names`, or `all_workers`), `title` and `bind` (coordinator-only), `channel`, `merge` (single or batch `names`) |
| `post_message` | Coordinator & Workers | Post to `main` or `#channel` with `kind` (`contract`, `decision`, `discovery`, `question`, `review`, `blocker`, `done`), `delivery` (`queue` default; `steer`/`interrupt` coordinator/parent-only), and structured `artifacts` |
| `read_board` | Coordinator & Workers | Incremental history (`since`), exact untruncated reads (`seqs`), `channel` / `kind` filters, `16 KB` pagination budget, and member cursors (`status: true`) |
| `swarm_wait` | Coordinator only | Event-driven wait from `since` (`wait_until: "mention" \| "all_idle"`) with 30s progress heartbeats and urgent interrupts |
| `swarm_manage` | Coordinator only | Cross-chat inventory, blockers, verified repair of stale coordinator flags on completed teams, archive, restore, protection, policy and deletion previews |

### Worker reasoning and speed

Call `swarm(action="models")` for each model's `supported_efforts` and `speeds`. Workers inherit their parent's settings unless overridden in `add` or `members[]`. To change a running worker, use e.g. `{"action":"model","name":"core","effort":"ultra","speed":"fast"}` if both are listed. Changes apply to subsequent steps and wakes. Multipliers are advertised speeds, not measured throughput. Check `settings.status` for host confirmation, not backend reasoning strength.

### Team archive and storage

Ask “Which teams have been idle for a week but cannot be archived? Show the affected conversations, reasons and next steps.” The current library defaults to seven idle days; the plugin's legacy library is opt-in. On startup and hourly, Swarm archives completed or verified disconnected teams without deleting data or changing the original Codex chat. Restore returns a team to completed, not running.

Use **Swarm → 存储管理** for filters and bulk operations. A coordinator can prepare a deletion manifest, but the user must confirm in the panel. The open storage view checks for new manifests every two seconds without rescanning workspaces. Each preview expires after 12 hours on the same connection. A replacement requires fresh confirmation. Discarding independent workspaces requires a separate acknowledgement. See the [storage guide (Chinese)](docs/shared-host.zh-CN.md#团队归档与清理).

To keep the checkout, select **清理缓存** instead: preview Cargo debug/release artifacts, local Node dependencies, or both. Only verified Git-ignored cache directories in isolated workspaces are eligible. Cache sizes are included in workspace totals. Archiving never clears caches.

On Windows, isolated workers avoid sandbox-owned HotSpot performance directories by default. A workspace-only preview identifies blocked paths and excludes those copies; inspect any partial result before retrying. Swarm does not change permissions or override Git worktree locks.

---

## Observability: Web Board & Terminal Watch

- **Live & Offline Web Board (`codex-swarm board`)**:
  - Opens a session-local `127.0.0.1` HTTP+SSE dashboard with **Overview** (goal, workstreams, completion tracking), **Board** (search, channel/kind filters, artifact previews, `@user` message composer with `queue`/`steer`/`interrupt`), **Members** (live streaming output & turn diffs), and **Graph** (Hive & Mentions views with timeline playback).
  - Built-in **English / 中文** switcher in the header (`?lang=en` or `?lang=zh-CN` supported; persisted in `localStorage`).
  - When no live MCP session is running, `codex-swarm board` automatically serves a **read-only offline Web board** directly from `state-v3.sqlite`.
- **Terminal Watch (`codex-swarm watch`)**:
  - Streams live SSE updates (with automatic reconnect and gap recovery) or falls back seamlessly to tailing SQLite WAL when offline.

---

## CLI Reference & Environment Overrides

```text
codex-swarm install                      Register [mcp_servers.swarm] and sync $swarm skill
codex-swarm uninstall [--purge-data]     Remove [mcp_servers.swarm] and $swarm skill
codex-swarm doctor                       Verify Node, node:sqlite, codex binary, config.toml, and skill
codex-swarm serve                        Run stdio MCP server directly
codex-swarm list [--all] [--json]        List swarms from SQLite WAL (offline-capable)
codex-swarm board [swarmId] [--no-open]  Open live Web board or serve read-only offline Web board
codex-swarm watch [swarmId]              Stream live SSE or tail SQLite WAL directly in terminal
codex-swarm export <swarmId>             Export board.jsonl and members.json from SQLite
codex-swarm clean <swarmId> [--force]    Clean attached worker chats, workspaces, and SQLite records
```

| Variable | Description |
| :--- | :--- |
| `CODEX_SWARM_HOME` | Override runtime state directory (defaults to `~/.codex-swarm`). |
| `CODEX_SWARM_CODEX_BIN` | Explicit path to the native `codex` / `codex.exe` binary. |
| `CODEX_SWARM_WINDOWS_SANDBOX` | Local Windows worker backend: `mxc` (default) or `host` (explicit host policy). For a local marketplace install, set this when building the plugin and reinstall it. |
| `CODEX_APP_SERVER_URL` | Optional `ws://` URL to connect to a shared `codex app-server --listen ws://...` instead of spawning `stdio://`. |
| `CODEX_HOME` | Override Codex configuration directory (defaults to `~/.codex`). |
| `CODEX_SWARM_WORKER_MCP_ALLOWLIST` | Comma-separated MCP server/plugin allowlist for workers (empty string disables inherited optional servers). |

---

## Security & Privacy Boundaries

- **Loopback-Only Web Server**: Binds strictly to `127.0.0.1` with a per-session random bearer token (`?token=...` / `X-Swarm-Ui-Token`), `Origin`/`Host` validation on mutations, and a strict Content Security Policy (`script-src 'self'`).
- **Allowlisted Artifact Serving**: `/api/swarms/:swarmId/frame` canonicalizes paths via `fs.realpathSync.native` and serves image extensions only inside the swarm's repo, worktree, or state directory.
- **Workspace & Dirty-Worktree Guards**: `owned_paths` bounds writable sandbox roots and audits post-turn diffs; non-force `kill` archives uncommitted worktree changes to `refs/swarm-archive/...` and rejects deletion with `DIRTY_WORKTREE_GUARD`.
- **Zero Telemetry**: All state stays local on your machine. See [SECURITY.md](./SECURITY.md) for reporting vulnerabilities.

---

## Development & Verification Suites

```bash
pnpm run typecheck      # Strict TypeScript NodeNext check across src/ and tests/
pnpm run build          # Compile dist/ and copy Web UI static assets
pnpm run test:unit      # Tier 1: unit, state-machine, workspace, installer, UI, and CLI tests
pnpm run test:contract  # Tier 2: single-process stdio MCP, SSE, WAL watch, and path-boundary tests
pnpm run test:ci        # Full CI gate: typecheck + build + test:unit + test:contract
pnpm run sync:protocol  # Check installed codex app-server protocol for drift (requires local Codex)
pnpm run test:e2e       # Tier 3: live codex app-server integration tests (requires local Codex)
```

---

## Contributing & License

- Contributions are welcome—see [CONTRIBUTING.md](./CONTRIBUTING.md) and [CHANGELOG.md](./CHANGELOG.md).
- Licensed under the [Apache License, Version 2.0](./LICENSE).
