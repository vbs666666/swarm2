---
name: swarm2
description: Cross-agent multi-harness swarm orchestration with orthogonal 4-axis permissions, policy guardrails, shared-workspace ownedPaths locking, Feishu-style board/threads, shared artifacts, all_done waits, and native + Web dashboard UI.
---

# Swarm² Playbook

Use Swarm² MCP tools (`swarm2_*`) to coordinate workers across whichever CLI harnesses the user enabled in `⚙ → Subagent` (`<dataDir>/harnesses.json`). Do not assume any specific vendor CLI is installed.

User-specific agent routing and permission preferences live in `rules/AGENTS.local.md` (edited with one-click presets in `⚙ → 规则`, readable via `swarm2_rules({ "action": "get" })`).

## Quick Start

1. Check enabled Subagents and read user personal rules (`rules/AGENTS.local.md`):
   ```json
   swarm2_session({ "action": "discover" })
   swarm2_rules({ "action": "get" })
   ```
2. Initialize a session bound to the project root:
   ```json
   swarm2_session({ "action": "init", "title": "Feature X", "cwd": "/abs/repo/path", "defaultEngine": "<enabled-engine>" })
   ```
3. Spawn workers following `rules/AGENTS.local.md` and the user's configured defaults:
   ```json
   swarm2_spawn({
     "name": "lead",
     "engine": "<enabled-lead-engine>",
     "sandbox": "workspace-write",
     "ownedPaths": ["src/core"],
     "collab": true,
     "canSpawn": true,
     "thread": "Core API",
     "taskSummary": "Refactor core API",
     "brief": "Refactor core API and delegate well-specified subtasks via spawn_helper."
   })
   ```
4. Wait cleanly with zero polling:
   ```json
   swarm2_wait({ "mode": "all_done", "since": 0, "timeoutSec": 120 })
   ```
5. Open dashboard:
   - In Antigravity: `swarm2_dashboard({ "swarmId": "<id>" })` opens the side pane.
   - In other coding agents: `swarm2_dashboard({ "swarmId": "<id>" })` (or `openWeb: true`) starts a local `127.0.0.1` Web UI and returns the URL.

## Tool Reference (12 Model-Facing Tools)

| Tool | Actions / Purpose |
| --- | --- |
| `swarm2_session` | `init`, `rename`, `config`, `plan`, `status`, `models`, `discover`, `harnesses` (`get`/`override`/`add_custom`/`delete_custom`), `policy` (`global`/`swarm`), `concurrency` (1..64), `tier`, `delete` |
| `swarm2_spawn` | Spawn worker(s) on any enabled harness with 4-axis permissions and optional short `thread` label (4–8 CJK chars / 2–4 words; details in `taskSummary`/`brief`) |
| `swarm2_worker` | `model` (hot-swap model/effort), `config` (update harness/model/effort/permissions/channels while idle), `interrupt`, `kill` |
| `swarm2_post` | Post to board with optional `channel`, `replyTo`, and `silent: true` |
| `swarm2_read` | Read by `since`, `seqs`, `channel`, `threadRoot`, `topLevelOnly`, `limit`, or `status: true` |
| `swarm2_wait` | `mode`: `"all_done"`, `"mentions"`, or `"any"` |
| `swarm2_channel` | `create`, `subscribe`, `unsubscribe`, `list`, `archive` |
| `swarm2_artifact` | `put`, `get`, `list` shared files (`artifact://<id>`) |
| `swarm2_worktree` | Manual Git worktree `check` and `integrate` |
| `swarm2_rules` | `get`, `add`, `set`, `remove`, `reset` personal rules in `rules/AGENTS.local.md` |
| `swarm2_telemetry` | `summary`, `compact` |
| `swarm2_dashboard` | Open Antigravity side pane or start/return standalone Web UI URL (`openWeb: true` for browser) |

## Cross-Host Installation

```bash
node bin/swarm2.mjs install all       # installs into all detected coding agents
node bin/swarm2.mjs install claude    # ~/.claude.json + ~/.claude/skills/swarm2/SKILL.md
node bin/swarm2.mjs install codex     # ~/.codex/config.toml + ~/.agents/skills/swarm2/SKILL.md
node bin/swarm2.mjs install cursor    # ~/.cursor/mcp.json
node bin/swarm2.mjs install windsurf  # ~/.codeium/windsurf/mcp_config.json
node bin/swarm2.mjs install gemini    # ~/.gemini/settings.json
node bin/swarm2.mjs install opencode  # ~/.config/opencode/opencode.json
node bin/swarm2.mjs ui                # standalone browser dashboard
```
