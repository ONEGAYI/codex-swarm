# Contributing to `codex-swarm`

Thanks for your interest in contributing to `codex-swarm`!

## Prerequisites

- **Node.js** `>=22.13.0` (built-in `node:sqlite` and `path.posix.matchesGlob`)
- **pnpm** `11.x`
- **Git** (`worktree` support)
- **Windows builds**: .NET Framework 4.8 with the system C# compiler. Build before running the Windows native probe tests.
- **OpenAI Codex** (`>=0.171.0`) for local Tier 3 E2E and protocol drift checks

## Local Setup

```bash
git clone https://github.com/Anthemy/codex-swarm.git
cd codex-swarm
pnpm install
pnpm run test:ci
```

## Verification Tiers

| Command | Scope | Requires Local Codex? |
| :--- | :--- | :--- |
| `pnpm run typecheck` | Strict `tsc --noEmit` across `src/` and `tests/` | No |
| `pnpm run build` | Compiles `dist/` and copies `src/ui/static/` assets | No |
| `pnpm run test:unit` | Tier 1 unit, state-machine, workspace, installer, and Web UI tests | No |
| `pnpm run test:contract` | Tier 2 stdio MCP server, SSE/HTTP Web board, and WAL watch contract tests | No |
| `pnpm run test:ci` | Runs `typecheck`, `build`, `test:unit`, and `test:contract` | No |
| `pnpm run sync:protocol` | Verifies `codex app-server generate-ts --experimental` protocol parity | Yes |
| `pnpm run test:e2e` | Tier 3 live `codex` app-server integration tests | Yes |

## Engineering Guidelines

1. **Zero Native C++ Addons & Minimal Dependencies**: Rely on Node 22 built-ins (`node:sqlite`, `node:http`, `node:crypto`, `path.posix.matchesGlob`) and keep runtime dependencies minimal.
2. **Schema & Documentation Parity**: Changes to MCP tools (`src/mcp/tool-schemas.ts`) or `$swarm` coordinator behavior (`skills/swarm/SKILL.md`) must keep `tests/unit/v052-schemas-skill.test.ts` green and update both `README.md` and `README.zh-CN.md` when user-facing behavior changes.
3. **Web Board CSP & Zero-Build Static Assets**: `src/ui/web-server.ts` enforces `script-src 'self'`. Any client assets under `src/ui/static/` must work as plain ES modules without inline scripts, and remain safe to import in Node.js for `tests/unit/board-ui.test.ts`.
4. **Cross-Platform Path Hygiene**: Avoid hardcoded drive letters, OS-specific shells, or personal paths in `src/` and new tests. Use `canonicalizePath` and `isPathWithinRoots` from `src/shared/paths.ts` for filesystem boundary checks.
5. **Commit Messages**: Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`) are recommended.
