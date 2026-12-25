# Swarm²

Lean dual-engine (`codex` + `dsh` / DeepSeek Harness) multi-agent orchestration plugin for Antigravity.

## Core Design

- **Dual engine only**: routes between `codex` and `dsh` based on task determinism, not read-only vs write.
  - `codex`: ambiguous design, cross-module refactors, complex debugging, and delegating deterministic subtasks.
  - `dsh`: well-specified tasks with clear verification criteria (scans, edits, tests, scripts).
- **Orthogonal 4-axis permissions** (real resource boundaries, no role presets):
  - `sandbox`: `"read-only"` | `"workspace-write"` | `"danger-full-access"` (writers lock `ownedPaths`; omitted = `["*"]`; `danger-full-access` with explicit `ownedPaths: []` skips the local write lock).
  - `network`: `true` | `false` (default `false`; coerced `true` for `danger-full-access`). Remote/WSL read-only audits use `engine: "codex"`, `sandbox: "read-only"`, `network: true` (`pure: false`) without escalating to `danger-full-access`. DSH disables web plugins when `network: false` and rejects `network: true` unless `sandbox: "danger-full-access"`.
  - `collab`: `true` (board + `artifact` tools) | `false` (no board bridge; fast zero-overhead path for DSH).
  - `canSpawn`: `true` | `false` (Codex-only; grants `spawn_dsh` and `manage_helpers` to delegate DSH sub-workers within parent's `sandbox`, `network`, and `ownedPaths`).
- **Shared workspace by default**: disjoint `ownedPaths` writers execute in parallel in the same checkout; overlapping writers serialize automatically (`path_lock_conflict`). Git worktrees are **never auto-created** — pass `workspace: "worktree"` only when explicitly requested.
- **Feishu-style board**: `#main` (mention-only), specialty channels (auto-wake subscribers), `replyTo` sub-topic threads (auto-wake participants), and `silent: true` notes. Coordinator wakes only on explicit `@coordinator`/`@all`, errors, stalls, or `all_done`.
- **Shared artifacts**: `swarm2_artifact` (`put`/`get`/`list`, up to 2 MiB) keeps board posts concise. Large unposted worker outputs automatically spill into `artifact://<id>` with a short preview.
- **`all_done` wait**: `swarm2_wait(mode: "all_done")` sleeps until target live workers finish (or an urgent alert arrives) and returns a consolidated summary.
- **Outcome-based `plan.json` grouping**: pass `thread` (and optional `taskSummary`) directly on `swarm2_spawn` to auto-create/update up to 6 outcome-based threads for Overview & Hive (Codex-spawned DSH helpers inherit their parent's thread automatically), or call `swarm2_session({ action: "plan", goal, tasks, threads })` (also supported on `init`). Unassigned workers appear under `其他`.
- **Native Swarm UI**: 4-tab dashboard (`概览` / `看板` / `成员` / `关系图`) with an Antigravity-style Overview (`目标` / `运行中` / `工作流` / `团队成员`), Feishu-style multi-channel & thread board, scrollable Members + Inspector, Hive outcome-based honeycomb (uniform gray hex borders, animated working bees) + Mentions (`@`) graph with playback scrubber, slide-over utility drawer (`⚙`), and automatic per-conversation isolation via host conversation ID.

## Installation

### Antigravity Plugin

```bash
git clone https://github.com/vbs666666/swarm2.git ~/.gemini/config/plugins/swarm2
```

The repository includes the prebuilt `ui/dist/dashboard.html`, so no build step is required unless you modify `ui/src/`.

### Other MCP Hosts (Claude Code, Codex CLI, Cursor, etc.)

All 12 orchestration tools run over stdio in any MCP host; the `swarm2_dashboard` side pane uses Antigravity MCP Apps (`ui://`), and CLI mode works anywhere via `--cli`.

```json
{
  "mcpServers": {
    "swarm2": {
      "command": "node",
      "args": ["/path/to/swarm2/server/mcp-server.mjs"]
    }
  }
}
```

## Setup

Build the UI bundle (only needed when editing `ui/src/`):

```bash
cd ui && npm install && npm run build
```

Run tests:

```bash
node --test tests/*.test.mjs
```

Quick CLI usage:

```bash
node server/mcp-server.mjs --cli discover
node server/mcp-server.mjs --cli swarm2_session '{"action":"status","listAll":true}'
node server/mcp-server.mjs --cli set_concurrency 12
node server/mcp-server.mjs --cli rules '{"action":"get"}'
node server/mcp-server.mjs --cli telemetry '{"days":7}'
```

## MCP Tools

Model-facing (12 tools):
`swarm2_session`, `swarm2_spawn`, `swarm2_worker`, `swarm2_post`, `swarm2_read`, `swarm2_wait`, `swarm2_channel`, `swarm2_artifact`, `swarm2_worktree`, `swarm2_rules`, `swarm2_telemetry`, `swarm2_dashboard`.

App-only (used by `ui/dist/dashboard.html`):
`app_get_state`, `app_read_worker`, `app_read_thread`, `app_read_artifact`, `app_post_message`, `app_create_channel`, `app_worker_action`, `app_set_concurrency`, `app_set_tier`, `app_delete_swarm`, `app_get_rules`, `app_save_rules`.

## Environment Variables

- `SWARM2_DATA_DIR`: override runtime data directory (default `<plugin>/.data`).
- `SWARM2_RULES_FILE`: override personal rules path (default `rules/AGENTS.local.md`).
- `SWARM2_TIER`: quota tier (`plus`, `pro100`, `pro200`, `pro500`, `unlimited`).
- `SWARM2_MAX_CONCURRENT`: global concurrency cap (`1..64`).
- `SWARM2_PURE`: default pure zero-memory mode (`true`/`false`).
- `SWARM2_ARTIFACT_SPILL_CHARS`: threshold for auto-spilling unposted final outputs to artifacts (default `4000`).
- `SWARM2_MAX_PEER_WAKES`: peer ping-pong circuit breaker threshold (default `6`).
- `SWARM2_COMPRESS_MIN_BYTES`: minimum bytes before gzipping telemetry/transcript logs.
- `CODEX_BIN` / `DSH_BIN`: explicit binary overrides.

## License

MIT — see [LICENSE](LICENSE).
