---
trigger: always_on
---

# Swarm² Rules

## Engine Selection: Codex vs DSH (Determinism, Not Read vs Write)

Swarm² runs exactly two engines: `codex` and `dsh` (DeepSeek Harness). Pick the engine by **task determinism**, never by read-only vs write:

- Use **`codex`** for ambiguous design, cross-module refactors, architecture tradeoffs, tricky debugging, or delegating work to DSH helpers.
- Use **`dsh`** for well-specified, deterministic tasks with clear inputs and verification criteria (targeted scans, boilerplate edits, unit tests, log parsing, mechanical conversions). DSH handles both `read-only` and `workspace-write` cleanly.

Do not invent fixed role presets (`scout`, `author`, `reviewer`). Describe each worker by its concrete task, `engine`, `sandbox`, `ownedPaths`, `collab`, and `canSpawn`.

## Orthogonal 4-Axis Permissions (Permissions, Not Job Titles)

Group workers by real resource boundaries rather than fake job titles, and configure all four permission axes independently on `swarm2_spawn`:

1. **`sandbox`**: `"read-only"` (default) | `"workspace-write"` | `"danger-full-access"`.
   - For `workspace-write`, set explicit `ownedPaths` (relative paths/directories). Omitting `ownedPaths` takes an exclusive full-workspace lock (`["*"]`).
   - For `danger-full-access`, omitting `ownedPaths` still takes an exclusive lock (`["*"]`). Pass explicit `ownedPaths: []` ONLY when the worker performs remote/external operations without modifying the local checkout.
   - For `read-only`, `ownedPaths` is ignored (`[]`).
2. **`network`**: `true` | `false` (default `false`; coerced `true` for `danger-full-access`).
   - For remote/WSL read-only audits (`ssh`, HTTP inspection), use `engine: "codex"`, `sandbox: "read-only"`, `network: true` (`pure: false`) — do NOT escalate to `danger-full-access` or copy remote trees into `.agent_runs`.
   - Codex enforces `networkAccess` natively in `app-server` `SandboxPolicy` (and `pure: true` does not support `read-only` + `network: true`).
   - DSH has no native sandbox network flag: `network: false` disables DSH web plugins (`tool-web`, `web-fetch-http`, `web-search-deepseek`, `web-deepseek-api`), and `network: true` with `sandbox !== "danger-full-access"` is rejected.
   - Be careful with the **Lethal Trifecta** (`network: true` + write access + `collab: true`); `spawnWorkers` emits a non-blocking warning when all three are combined.
3. **`collab`**: `true` | `false`.
   - Coordinator-spawned non-pure workers default to `true` (board + `artifact` tools).
   - Pure workers (`pure: true`) and Codex-spawned DSH helpers default to `false` (no board bridge; DSH omits MCP bridge startup completely for faster turns).
4. **`canSpawn`**: `true` | `false` (default `false`).
   - **Codex-only**: only `codex` workers can be granted `canSpawn: true`. DSH workers can never spawn sub-workers.
   - A `canSpawn: true` Codex worker gets `spawn_dsh` and `manage_helpers` to delegate deterministic subtasks to DSH helpers.
   - Helpers cannot exceed the parent's `sandbox` rank, `network` permission, or `ownedPaths` scope (sub-leases inside the parent's `ownedPaths` are allowed without deadlocking).

## Shared Workspace & Manual Worktrees

- **Default to `workspace: "shared"`**. Disjoint `ownedPaths` writers run in parallel in the same checkout; overlapping writers serialize automatically (`path_lock_conflict`).
- **Never auto-create Git worktrees.** Only pass `workspace: "worktree"` when the user explicitly requests or approves isolated worktrees.
- After manual worktrees finish, run `swarm2_worktree(action:"check")` before `swarm2_worktree(action:"integrate")`.

## Feishu-Style Board, Threads & Silent Notes

- `#main` is for announcements, final outcomes, and coordinator decisions (mention-only wakes).
- Specialty channels (via `swarm2_channel`) auto-wake subscribed `collab: true` workers.
- Replies using `replyTo` stay in a sub-topic thread and auto-wake thread participants (`rootSeq`).
- Use `silent: true` to record context without waking anyone.
- The coordinator is only woken by explicit `@coordinator` / `@all` mentions (or errors/stalls) — specialty channel chatter and thread replies do not interrupt the coordinator.

## Waiting & Large Outputs

- Prefer **`swarm2_wait(mode:"all_done", since)`** when waiting for a batch of workers to finish; it returns once all target live workers become idle (or on urgent coordinator alert/timeout) with a consolidated summary.
- Use `mode:"mentions"` when collaborating interactively, or `mode:"any"` to observe every new post.
- Keep board messages concise. Store large reports, diffs, or logs in **`swarm2_artifact(action:"put")`** and share the `artifact://<id>` link. DSH workers automatically spill large unposted final answers into artifacts.

## Overview & Hive Plan

- Pass `thread` (outcome group title/id) and optional `taskSummary` directly on `swarm2_spawn` to auto-create/update `plan.json` (up to 6 outcome-based `threads`; Codex-spawned DSH helpers inherit their parent's thread automatically).
- Use `swarm2_session({ action: "plan", goal: { title, line }, tasks: { "<worker>": "<short task>" }, threads: [{ id, title, goal, tasks: ["<worker>", ...] }] })` to set or reorganize the full goal, task summaries, and 1–6 outcome-based `threads` (you can also pass `goal`/`threads` on `init`). Never group by communication channel or execution mode; unassigned workers appear under `其他`.

## Opening the Dashboard

- Antigravity automatically isolates and binds each conversation via its host conversation ID (empty `{}` shows this conversation's bound swarm, or an empty unbound view on new conversations). Call `swarm2_dashboard({ swarmId })` once after `swarm2_session(action:"init")` so the side pane auto-opens right away.
