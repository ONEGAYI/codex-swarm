# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `0.8.x` | Yes |
| `0.7.x` | Yes |
| `0.6.x` | Yes |
| `< 0.6.0` | No |

## Built-In Security & Isolation Model

`codex-swarm` is designed as a local-only developer orchestrator with the following boundaries:

- **Loopback Binding Only**: The HTTP+SSE Web Board binds exclusively to `127.0.0.1` on an ephemeral port and requires a per-session random bearer token (`?token=...` or `X-Swarm-Ui-Token`).
- **Mutation Origin Checks & Strict CSP**: State-changing HTTP endpoints verify `Origin` / `Host` against the local origin and serve static assets with `Content-Security-Policy: default-src 'self'; ...; script-src 'self'`.
- **Canonicalized Artifact Allowlist**: `/api/swarms/:swarmId/frame` resolves paths with `fs.realpathSync.native` and rejects any path outside the active swarm repository, managed worktrees, or swarm state directory, as well as non-image extensions.
- **Sandbox & Lease Enforcement**: Reviewer/verifier roles default to `sandbox: "read-only"`. Workers in `inherit` mode are constrained by `owned_paths` writable roots and audited via per-turn `fileChange` and `git diff` checks.
- **Dirty Worktree Archival**: Non-force `kill` archives uncommitted or unmerged changes to `refs/swarm-archive/...` and rejects destructive deletion unless `force: true` is passed.

## Reporting a Vulnerability

Please **do not** disclose security vulnerabilities in public GitHub issues or pull requests.

Instead, report vulnerabilities privately through **GitHub Security Advisories** (**Security -> Advisories -> Report a vulnerability** on the repository page) with:

1. A clear description of the vulnerability and affected component.
2. Minimal reproduction steps or proof-of-concept.
3. Potential impact (e.g., path traversal, auth bypass, arbitrary command execution, or cross-origin leak).

We aim to acknowledge reports promptly, investigate root causes, and coordinate a patched release before public disclosure.
