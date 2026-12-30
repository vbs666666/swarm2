---
trigger: always_on
---

# Swarm² Rules

## Subagent Selection & Personal Rules

- Always discover currently enabled Subagents via `swarm2_session({ action: "discover" })` and read the user's personal routing/permission overrides via `swarm2_rules({ action: "get" })` (`rules/AGENTS.local.md`, edited in `⚙ → 规则`).
- Only spawn enabled Subagents, and respect each Subagent's configured defaults in `⚙ → Subagent` (`<dataDir>/harnesses.json`).

## Orthogonal 4-Axis Permissions & Policies

Configure all four axes independently on `swarm2_spawn` (and adjust idle workers later via `swarm2_worker(action:"config")` or the Worker Inspector UI):

1. **`sandbox`**: `"read-only"` | `"workspace-write"` | `"danger-full-access"`.
   - Writers lock `ownedPaths` (omitted = `["*"]` exclusive lock; `danger-full-access` with explicit `ownedPaths: []` skips local write lock).
2. **`network`**: `true` | `false` (default `false`; defaults to `true` for `danger-full-access`; can still be disabled explicitly).
   - Combining `network: true` + write access + `collab: true` emits a **Lethal Trifecta** warning.
3. **`collab`**: `true` (board + `artifact` tools) | `false` (standalone fast path).
4. **`canSpawn`**: available only on harnesses with `capabilities.canSpawn`. Helpers cannot exceed the parent's `sandbox`, `network`, or `ownedPaths`.

Global and per-swarm permission policies (`maxSandbox`, `allowNetwork`, `allowCanSpawn`, `allowWorktree`, `allowedEngines`, `protectedPaths`) are enforced on spawn and reconfigure.

## Shared Workspace & Manual Worktrees

- **Default to `workspace: "shared"`**. Only pass `workspace: "worktree"` when explicitly requested.
- After manual worktrees finish, run `swarm2_worktree(action:"check")` before `swarm2_worktree(action:"integrate")`.

## Feishu-Style Board, Overview & Dashboard

- `#main` is mention-only; specialty channels and `replyTo` threads wake participants without interrupting `@coordinator`.
- Use `silent: true` to log context without waking anyone.
- Prefer `swarm2_wait(mode:"all_done", since)` over polling.
- Pass `thread` and optional `taskSummary` on `swarm2_spawn` (or `swarm2_session(action:"plan")`) to keep Overview & Hive organized into 1–6 outcome-based threads. Keep `thread` / `threads[].title` short for Hive hexagons (4–8 CJK chars or 2–4 English words); put details in `goal`, `taskSummary`, or `brief`.
- In Antigravity, `swarm2_dashboard` opens the native side pane isolated per conversation via host conversation ID. In other coding agents, `swarm2_dashboard` starts a local `127.0.0.1` Web UI and returns its URL (also available via `node bin/swarm2.mjs ui`).
