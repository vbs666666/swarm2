---
name: swarm2
description: Orchestrate lean dual-engine (Codex + DeepSeek Harness) swarms with determinism-based routing, orthogonal 4-axis permissions (sandbox, network, collab, canSpawn), shared-workspace ownedPaths locking, Feishu-style channels and replyTo threads, shared artifacts, and all_done waits.
---

# Swarm² Playbook

Use Swarm² MCP tools (`swarm2_*`) to coordinate `codex` and `dsh` workers in parallel without bloat or unnecessary worktrees.

## Quick Start

1. Check installed engines and personal rules:
   ```json
   swarm2_session({ "action": "discover" })
   ```
2. Initialize a session bound to the project root:
   ```json
   swarm2_session({ "action": "init", "title": "Feature X", "cwd": "/abs/repo/path", "defaultEngine": "codex" })
   ```
3. Spawn workers using **determinism-based routing** (not read vs write) and **orthogonal 4-axis permissions** (real resource boundaries, not job titles). Pass `thread` (and optional `taskSummary`) on `swarm2_spawn` to auto-create/update Overview & Hive `plan.json` (up to 6 outcome-based threads; DSH helpers inherit their parent's thread automatically):
   - **Codex** for ambiguous architecture, tricky debugging, cross-module refactors, remote/WSL read-only audits (`sandbox: "read-only", network: true`), or delegating deterministic helpers (`canSpawn: true`).
   - **DSH** for well-specified tasks with clear inputs and verification criteria (both read-only scans and scoped edits/tests).
   ```json
   swarm2_spawn({
     "name": "core",
     "engine": "codex",
     "sandbox": "workspace-write",
     "ownedPaths": ["src/core"],
     "collab": true,
     "canSpawn": true,
     "thread": "Core API & tests",
     "taskSummary": "Refactor core API",
     "brief": "Refactor core API and delegate deterministic unit tests to DSH helpers via spawn_dsh."
   })
   ```
   ```json
   swarm2_spawn({
     "name": "ui-tests",
     "engine": "dsh",
     "sandbox": "workspace-write",
     "ownedPaths": ["tests/ui"],
     "collab": false,
     "thread": "Core API & tests",
     "taskSummary": "Write and run UI unit tests",
     "brief": "Write and run unit tests for UI helpers; return exact pass/fail output."
   })
   ```
4. Refine or reorganize the Overview & Hive plan (1–6 outcome-based threads, never by channel or execution mode; you can also pass `goal`/`threads` on `init`):
   ```json
   swarm2_session({
     "action": "plan",
     "goal": { "title": "Feature X", "line": "Refactor core API and verify UI tests." },
     "tasks": { "core": "Refactor core API", "ui-tests": "Write and run UI unit tests" },
     "threads": [{ "id": "t-core", "title": "Core API & tests", "goal": "Green API refactor and unit tests.", "tasks": ["core", "ui-tests"] }]
   })
   ```
5. Wait cleanly with zero polling:
   ```json
   swarm2_wait({ "mode": "all_done", "since": 0, "timeoutSec": 120 })
   ```

## Tool Reference (12 Tools)

| Tool | Actions / Purpose |
| --- | --- |
| `swarm2_session` | `init`, `rename`, `plan` (write outcome-based `goal`/`tasks`/`threads` to `plan.json` for Overview & Hive), `status`, `models`, `discover`, `concurrency` (1..64), `tier`, `delete` |
| `swarm2_spawn` | Launch single worker, `n` copies, or `tasks` batch with `engine`, `sandbox`, `network`, `ownedPaths`, `collab`, `canSpawn`, `pure`, `workspace`, plus optional `thread` and `taskSummary` for `plan.json` grouping |
| `swarm2_worker` | `model` (hot-swap model/effort), `interrupt`, `kill` |
| `swarm2_post` | Post to board with optional `channel`, `replyTo` (sub-topic thread), and `silent: true` |
| `swarm2_read` | Read by `since`, `seqs`, `channel`, `threadRoot`, `topLevelOnly`, `limit`, or `status: true` |
| `swarm2_wait` | `mode`: `"all_done"` (wait until target live workers finish), `"mentions"`, or `"any"` |
| `swarm2_channel` | `create`, `subscribe`, `unsubscribe`, `list`, `archive` |
| `swarm2_artifact` | `put`, `get`, `list` shared files up to 2 MiB (`artifact://<id>`) |
| `swarm2_worktree` | Manual Git worktree `check` and `integrate` (only after user requests `workspace:"worktree"`) |
| `swarm2_rules` | `get`, `add`, `set`, `remove`, `reset` local rules in `rules/AGENTS.local.md` |
| `swarm2_telemetry` | `summary`, `compact` |
| `swarm2_dashboard` | Open/refresh the Swarm² UI in the side pane; Antigravity automatically isolates/binds per conversation via host conversation ID. Call with `{ swarmId }` once after `init` to auto-open the pane (empty `{}` shows this conversation's bound swarm or an empty unbound view on new chats) |

## Permission & Locking Rules

- **No role presets**: specify what the worker owns and what done looks like directly in `brief`.
- **`sandbox` vs `ownedPaths`**: writers default to `["*"]` (exclusive lock over the checkout) if `ownedPaths` is omitted. Always pass disjoint `ownedPaths` for parallel writers in the shared workspace. Overlapping writers queue automatically on `path_lock_conflict`. For `danger-full-access` remote/external ops that do not edit the local checkout, pass explicit `ownedPaths: []` to skip the local write lock.
- **`network` axis**: default `false` (coerced `true` for `danger-full-access`). For remote/WSL read-only audits (`ssh`), use `engine: "codex", sandbox: "read-only", network: true` (`pure: false`) instead of escalating to `danger-full-access` or copying remote trees into `.agent_runs`. DSH disables web plugins when `network: false` and rejects `network: true` unless `sandbox: "danger-full-access"`. Combining `network: true` + write access + `collab: true` emits a **Lethal Trifecta** warning.
- **Runtime scope watchdog**: if a shared-workspace writer edits outside its explicit `ownedPaths`, Swarm² records `scopeViolations` and warns `@coordinator`.
- **`canSpawn` delegation**: only `codex` workers may have `canSpawn: true`. Their `spawn_dsh` tool always creates `engine: "dsh"`, `canSpawn: false` helpers within the parent's `sandbox` rank, `network`, and `ownedPaths` (sub-lease allowed).
- **`collab: false` fast path**: skips the DSH MCP bridge completely (zero child-process overhead). Unposted large final answers automatically spill into `swarm2_artifact` with a short preview posted to the board.
- **Worktrees are opt-in**: keep `workspace: "shared"` by default. Ask the user before passing `workspace: "worktree"`.

## Feishu-Style Channels & Threads

- Create a specialty channel with `swarm2_channel({ "action": "create", "channel": "api", "topic": "API design" })` so subscribed `collab: true` workers auto-wake on posts in `#api` without waking `@coordinator`.
- Pass `replyTo: <seq>` on `swarm2_post` to start or continue a sub-topic thread; only thread participants auto-wake (plus explicit `@mentions`).
- Pass `silent: true` to log context on the board without waking any worker or the coordinator.
- When a worker finishes a batch and you need a consolidated check, call `swarm2_wait({ "mode": "all_done", "since": <lastSeq> })`.
