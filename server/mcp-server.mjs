#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { maybeTriggerAutoUpdate } from "./auto-update.mjs";
import { WebDashboardServer } from "./web-server.mjs";
import {
  getMaxConcurrentConfig,
  getQuotaTierConfig,
  listQuotaTiers,
  MAX_CONCURRENT_LIMIT,
  QUOTA_TIERS,
} from "./quota-tiers.mjs";
import {
  addCustomRule,
  getCustomRules,
  MAX_WORKER_RULES_BYTES,
  removeCustomRule,
  resetCustomRules,
  setCustomRules,
} from "./rules.mjs";
import { SANDBOX_RANK, SwarmRuntime } from "./runtime.mjs";
import {
  compactHistoricalLogs,
  formatTelemetrySummary,
  recordOpTelemetry,
  summarizeTelemetry,
} from "./telemetry.mjs";
import { captureGitSnapshot } from "./worktree.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "..");

const SERVER_NAME = "swarm2";
const SERVER_VERSION = "1.0.0";
export const APP_URI = "ui://swarm2/dashboard.html";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";
const PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2026-01-26"]);

const S = { type: "string" }, B = { type: "boolean" };
const I = (minimum, maximum) => ({ type: "integer", minimum, ...(maximum ? { maximum } : {}) });
const QUOTA_TIER = { type: "string", enum: Object.keys(QUOTA_TIERS) };
const ENGINE_DESC = "agy, codex, claude, dsh, gemini, opencode, or custom harness ID";
const SANDBOX_ENUM = { type: "string", enum: Object.keys(SANDBOX_RANK) };
const APP_ONLY = { ui: { visibility: ["app"] } };
const toolDef = (name, description, properties, required, extra) => ({
  name, description, inputSchema: { type: "object", properties, ...(required ? { required } : {}) }, ...extra,
});

export const TOOLS = [
  toolDef(
    "swarm2_session",
    `Manage a Swarm² multi-harness (${ENGINE_DESC}) session: init (create), rename, config (update defaults/policy), plan (write outcome-based goal/tasks/threads to plan.json for Overview & Hive graph; keep threads[].title short, 4–8 CJK chars / 2–4 words, details in goal), status (roster/slots/pathLocks or listAll), models (engine=<id>), discover (installed harnesses + personal rules status), harnesses (get/override/add_custom/delete_custom/auto_detect/remove), policy (get/set global or swarm permission policy), concurrency (1..64 or reset=true), tier (plus/pro100/pro200/pro500/unlimited), or delete.`,
    {
      action: { type: "string", enum: ["init", "rename", "config", "plan", "status", "models", "discover", "harnesses", "policy", "concurrency", "tier", "delete"] },
      swarmId: S, contextId: S, title: S, cwd: S, newSwarm: B,
      defaultEngine: S, engine: S, defaultModel: S, defaultEffort: S, defaultPure: B,
      tier: S, maxConcurrent: I(1, MAX_CONCURRENT_LIMIT), reset: B,
      planPath: S, listAll: B, all: B,
      harnessOp: { type: "string", enum: ["get", "override", "add_custom", "delete_custom", "auto_detect", "remove"] },
      harnessId: S,
      harness: { type: "object" },
      policyScope: { type: "string", enum: ["global", "swarm"] },
      policy: { type: "object" },
      goal: { type: "object", properties: { title: S, line: S } },
      tasks: { type: "object", additionalProperties: S },
      threads: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: S,
            title: S,
            goal: S,
            tasks: { type: "array", items: S },
          },
          required: ["title", "tasks"],
        },
      },
    },
    ["action"]
  ),
  toolDef(
    "swarm2_spawn",
    `Spawn worker(s) with determinism-based harness routing (${ENGINE_DESC}) and orthogonal 4-axis permissions: sandbox ('read-only' | 'workspace-write' | 'danger-full-access'), network (true/false; default false, defaults to true for danger-full-access and can be explicitly disabled; DSH requires danger-full-access for network=true), ownedPaths (disjoint paths run in parallel in shared workspace; omitted = ['*'] exclusive lock; danger-full-access with explicit [] skips local write lock), collab (true=board+artifact, false=fast standalone), canSpawn (available on spawn-capable harnesses such as codex/claude; grants spawn_helper, spawn_dsh & manage_helpers). Optionally pass thread (short Hive group label, 4–8 CJK chars / 2–4 words, up to 6 threads) and taskSummary (short task label; put details in taskSummary/brief). Default workspace is 'shared' — pass workspace='worktree' ONLY when explicitly requested. Supports single, n copies (1..${MAX_CONCURRENT_LIMIT}), or tasks array.`,
    {
      swarmId: S, contextId: S, name: S, brief: S, cwd: S,
      engine: S,
      n: I(1, MAX_CONCURRENT_LIMIT),
      tasks: { type: "array", items: S },
      fork: S,
      channels: { type: "array", items: S },
      workspace: { type: "string", enum: ["shared", "worktree"] },
      sandbox: SANDBOX_ENUM,
      network: B,
      ownedPaths: { type: "array", items: S },
      collab: B,
      canSpawn: B,
      pure: B,
      model: S,
      effort: S,
      thread: S,
      taskSummary: S,
    },
    ["name", "brief"]
  ),
  toolDef(
    "swarm2_worker",
    "Control worker(s): model (hot-swap model/effort preserving session), config (reconfigure harness/model/effort/sandbox/network/ownedPaths/collab/canSpawn/channels while idle), interrupt (stop active turn), or kill (permanent termination + cleanup).",
    {
      action: { type: "string", enum: ["model", "config", "interrupt", "kill"] },
      swarmId: S, contextId: S, name: S, engine: S, model: S, effort: S,
      sandbox: SANDBOX_ENUM, network: B, ownedPaths: { type: "array", items: S },
      collab: B, canSpawn: B, channels: { type: "array", items: S }, resume: B, reason: S,
    },
    ["action", "name"]
  ),
  toolDef(
    "swarm2_post",
    "Post to the Feishu-style Swarm² board. Use replyTo to post inside a sub-topic thread (auto-wakes thread participants), channel for specialty channels, or silent=true to record context without waking anyone. Coordinator wakes only on explicit @coordinator/@all.",
    {
      swarmId: S, contextId: S, text: S, channel: S, replyTo: I(1), silent: B,
    },
    ["text"]
  ),
  toolDef(
    "swarm2_read",
    "Read board messages oldest-first (by since, seqs, channel, threadRoot, topLevelOnly, or latest limit), or set status=true for the live member cursor table.",
    {
      swarmId: S, contextId: S, since: I(0), seqs: { type: "array", items: I(1) },
      limit: I(1, 200), channel: S, threadRoot: I(1), topLevelOnly: B, status: B,
    }
  ),
  toolDef(
    "swarm2_wait",
    "Event-driven zero-polling sleep. mode='all_done' waits until target live workers finish (or urgent coordinator alert/timeout) and returns a consolidated summary; mode='mentions' wakes only on explicit @coordinator/@all; mode='any' wakes on any non-silent post after since.",
    {
      swarmId: S, contextId: S,
      mode: { type: "string", enum: ["all_done", "mentions", "any"] },
      since: I(0),
      workers: { type: "array", items: S },
      timeoutSec: I(1, 145),
    },
    ["since"]
  ),
  toolDef(
    "swarm2_channel",
    "Manage Feishu-style specialty channels: create, subscribe, unsubscribe, list, or archive.",
    {
      action: { type: "string", enum: ["create", "subscribe", "unsubscribe", "list", "archive"] },
      swarmId: S, contextId: S, channel: S, topic: S, fromSeq: I(1), name: S,
    },
    ["action"]
  ),
  toolDef(
    "swarm2_artifact",
    "Store or retrieve shared artifacts (put/get/list, up to 2 MiB) to keep board messages concise.",
    {
      action: { type: "string", enum: ["put", "get", "list"] },
      swarmId: S, contextId: S, id: S, title: S, content: S, mimeType: S, channel: S, maxChars: I(1),
    },
    ["action"]
  ),
  toolDef(
    "swarm2_worktree",
    "Check or integrate manual Git worktrees (only for workers spawned with explicit workspace='worktree').",
    {
      action: { type: "string", enum: ["check", "integrate"] },
      swarmId: S, contextId: S,
      workers: { type: "array", items: S },
      dryRun: B, includeUntracked: B, strategy: S,
    },
    ["action"]
  ),
  toolDef(
    "swarm2_rules",
    "Read, add, replace, remove, or reset personal rules stored in gitignored rules/AGENTS.local.md.",
    {
      action: { type: "string", enum: ["get", "add", "set", "remove", "reset"] },
      rule: S, title: S, scope: { type: "string", enum: ["coordinator", "worker"] },
      content: S, index: I(1, 500), match: S,
    },
    ["action"]
  ),
  toolDef(
    "swarm2_telemetry",
    "Inspect dual-engine turn/ops telemetry summary or compact large JSONL logs to .gz.",
    {
      action: { type: "string", enum: ["summary", "compact"] },
      days: I(0, 365), dryRun: B, minBytes: I(1024), format: { type: "string", enum: ["text", "json"] },
    }
  ),
  toolDef(
    "swarm2_dashboard",
    "Open or refresh the Swarm² dashboard. In Antigravity it opens the native side pane isolated per conversation via host conversation ID; in non-Antigravity hosts (Claude Code, Codex CLI, Cursor, Gemini CLI, OpenCode, etc.) or when openWeb=true it starts a local 127.0.0.1 Web UI and returns the URL.",
    { swarmId: S, contextId: S, swarmLimit: I(1, 200), openWeb: B }, null,
    {
      title: "Swarm²",
      _meta: {
        ui: { resourceUri: APP_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Swarm²", hideFloatingComposer: true },
          ],
        },
      },
    }
  ),

  // --- App-Only UI Tools ---
  toolDef("app_get_state", "Fetch Swarm² dashboard state snapshot (app-only).", { swarmId: S, contextId: S, swarmLimit: I(1, 200), fallbackLatest: B }, null, { _meta: APP_ONLY }),
  toolDef("app_init_swarm", "Create a new swarm session from the Web UI (app-only).", {
    title: S, cwd: S, defaultEngine: S, defaultModel: S, defaultEffort: S, defaultPure: B,
  }, ["title"], { _meta: APP_ONLY }),
  toolDef("app_update_swarm_config", "Update swarm default harness/model/effort/pure/policy from the UI (app-only).", {
    swarmId: { type: "string", minLength: 1 }, title: S, defaultEngine: S, defaultModel: { type: ["string", "null"] },
    defaultEffort: { type: ["string", "null"] }, defaultPure: B, policy: { type: ["object", "null"] },
  }, ["swarmId"], { _meta: APP_ONLY }),
  toolDef("app_spawn_worker", "Spawn a new worker from the UI with harness, model, effort, and 4-axis permissions (app-only).", {
    swarmId: { type: "string", minLength: 1 }, name: S, brief: S, engine: S, model: S, effort: S,
    sandbox: SANDBOX_ENUM, network: B, ownedPaths: { type: "array", items: S }, collab: B, canSpawn: B,
    pure: B, workspace: { type: "string", enum: ["shared", "worktree"] }, channels: { type: "array", items: S },
    thread: S, taskSummary: S,
  }, ["swarmId", "name", "brief"], { _meta: APP_ONLY }),
  toolDef("app_update_worker", "Reconfigure an idle worker's harness, model, effort, sandbox, network, ownedPaths, collab, canSpawn, or channels (app-only).", {
    swarmId: { type: "string", minLength: 1 }, name: S, engine: S, model: { type: ["string", "null"] },
    effort: { type: ["string", "null"] }, sandbox: SANDBOX_ENUM, network: B, ownedPaths: { type: "array", items: S },
    collab: B, canSpawn: B, channels: { type: "array", items: S }, resume: B, reason: S,
  }, ["swarmId", "name"], { _meta: APP_ONLY }),
  toolDef("app_get_harnesses", "List built-in and custom harnesses plus cached/discovered models (app-only).", { fresh: B }, null, { _meta: APP_ONLY }),
  toolDef("app_save_harness", "Update harness override, add/update custom CLI harness, delete custom harness, auto-detect installed CLIs, fetch models for one harness, or remove a registered harness (app-only).", {
    action: { type: "string", enum: ["override", "add_custom", "delete_custom", "auto_detect", "remove", "fetch_models"] },
    id: S, patch: { type: "object" }, spec: { type: "object" },
  }, ["action"], { _meta: APP_ONLY }),
  toolDef("app_save_policy", "Save global or per-swarm permission policy from the UI (app-only).", {
    scope: { type: "string", enum: ["global", "swarm"] }, swarmId: S, policy: { type: ["object", "null"] },
  }, ["scope"], { _meta: APP_ONLY }),
  toolDef("app_read_worker", "Fetch live output, transcript, and optional Git snapshot for one worker (app-only).", { swarmId: S, name: S, includeGit: B }, ["name"], { _meta: APP_ONLY }),
  toolDef("app_read_thread", "Fetch root post, replies, and participants for a sub-topic thread (app-only).", { swarmId: { type: "string", minLength: 1 }, rootSeq: I(1) }, ["swarmId", "rootSeq"], { _meta: APP_ONLY }),
  toolDef("app_read_artifact", "Fetch full content and metadata of one shared artifact (app-only).", { swarmId: { type: "string", minLength: 1 }, id: S, maxChars: I(1) }, ["swarmId", "id"], { _meta: APP_ONLY }),
  toolDef("app_post_message", "Post a coordinator board message from the UI supporting channel, replyTo, and silent (app-only).", {
    swarmId: { type: "string", minLength: 1 }, channel: S, replyTo: I(1), silent: B, text: S,
  }, ["swarmId", "text"], { _meta: APP_ONLY }),
  toolDef("app_create_channel", "Create a new specialty channel from the UI (app-only).", {
    swarmId: { type: "string", minLength: 1 }, channel: S, topic: S, fromSeq: I(1),
  }, ["swarmId", "channel"], { _meta: APP_ONLY }),
  toolDef("app_worker_action", "Kill, interrupt, or hot-swap model/effort for a worker from the UI (app-only).", {
    swarmId: { type: "string", minLength: 1 },
    action: { type: "string", enum: ["kill", "model", "interrupt"] },
    name: S, model: { type: ["string", "null"] }, effort: { type: ["string", "null"] },
  }, ["swarmId", "action", "name"], { _meta: APP_ONLY }),
  toolDef("app_set_concurrency", "Update global concurrency cap (1..64) or reset to tier default from the UI (app-only).", {
    maxConcurrent: I(1, MAX_CONCURRENT_LIMIT), reset: B,
  }, null, { _meta: APP_ONLY }),
  toolDef("app_set_tier", "Update global concurrency quota tier from the UI (app-only).", { tier: QUOTA_TIER }, ["tier"], { _meta: APP_ONLY }),
  toolDef("app_delete_swarm", "Delete a swarm session and clean up its workers/worktrees from the UI (app-only).", { swarmId: { type: "string", minLength: 1 } }, ["swarmId"], { _meta: APP_ONLY }),
  toolDef("app_get_rules", "Fetch personal custom rules from rules/AGENTS.local.md (app-only).", {}, null, { _meta: APP_ONLY }),
  toolDef("app_save_rules", "Save, add, or reset personal custom rules in rules/AGENTS.local.md from the UI (app-only).", {
    content: S, action: S, rule: S, title: S, scope: S,
  }, null, { _meta: APP_ONLY }),
  toolDef("app_export_svg", "Save an exported graph SVG to ~/Downloads (or plugin exports dir) (app-only).", {
    swarmId: S, graphMode: S, svg: S, filename: S,
  }, ["svg"], { _meta: APP_ONLY }),
];

export const MODEL_TOOLS = TOOLS.filter(
  (t) => !t._meta?.ui?.visibility?.includes("app") || t._meta?.ui?.visibility?.includes("model")
);

export function resolveDataDir(explicitDir) {
  return path.resolve(explicitDir || process.env.SWARM2_DATA_DIR || path.join(PLUGIN_ROOT, ".data"));
}

function parseDataDirArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--data-dir=")) return argv[i].slice("--data-dir=".length);
    if (argv[i] === "--data-dir" && argv[i + 1]) return argv[i + 1];
  }
  return undefined;
}

let _cachedDashboardHtml = { path: null, mtimeMs: -1, size: -1, text: null };
export function loadDashboardHtml() {
  const htmlPath = process.env.SWARM2_APP_HTML || path.join(PLUGIN_ROOT, "ui", "dist", "dashboard.html");
  if (!fs.existsSync(htmlPath)) throw new Error(`Dashboard HTML not found at ${htmlPath}. Run 'npm run build' in ui/.`);
  const st = fs.statSync(htmlPath);
  if (_cachedDashboardHtml.path === htmlPath && _cachedDashboardHtml.mtimeMs === st.mtimeMs && _cachedDashboardHtml.size === st.size && _cachedDashboardHtml.text !== null) {
    return _cachedDashboardHtml.text;
  }
  const text = fs.readFileSync(htmlPath, "utf8");
  _cachedDashboardHtml = { path: htmlPath, mtimeMs: st.mtimeMs, size: st.size, text };
  return text;
}

function computeUsageSummary(members) {
  const workers = members.filter((m) => m.role !== "coordinator");
  let reportedWorkers = 0;
  let inputTokens = 0, cachedInputTokens = 0, outputTokens = 0, reasoningOutputTokens = 0, totalTokens = 0;
  let allComplete = workers.length > 0;
  for (const w of workers) {
    const u = w.usage;
    const has = Boolean(w.usageReported || (u && (u.inputTokens > 0 || u.outputTokens > 0 || u.totalTokens > 0)));
    if (has) {
      reportedWorkers++;
      inputTokens += Number(u?.inputTokens || 0);
      cachedInputTokens += Number(u?.cachedInputTokens || 0);
      outputTokens += Number(u?.outputTokens || 0);
      reasoningOutputTokens += Number(u?.reasoningOutputTokens || 0);
      totalTokens += Number(u?.totalTokens || ((u?.inputTokens || 0) + (u?.outputTokens || 0)));
      if (!w.usageComplete) allComplete = false;
    } else {
      allComplete = false;
    }
  }
  const usageStatus = reportedWorkers === 0 ? "pending" : (reportedWorkers === workers.length && allComplete) ? "reported" : "partial";
  return {
    usageStatus,
    reportedWorkers,
    totalWorkers: workers.length,
    cumulativeUsage: reportedWorkers > 0
      ? { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens }
      : null,
  };
}

export function buildDashboardState(runtime, { swarmId, contextId, swarmLimit = 60, fallbackLatest = false } = {}) {
  const quotaTier = getQuotaTierConfig(runtime.dataDir);
  const maxConcurrentConfig = getMaxConcurrentConfig(runtime.dataDir, quotaTier);
  const maxConcurrent = maxConcurrentConfig.maxConcurrent;
  const activeSwarmId = runtime.board.getActiveSwarmId();
  let sel = runtime.board.selectSwarm({ swarmId, contextId });
  if (fallbackLatest && !sel.session && !sel.requestedSwarmId && !sel.contextId && activeSwarmId) {
    sel = runtime.board.selectSwarm({ swarmId: activeSwarmId });
    sel.selectionSource = "latest_web";
  }
  const session = sel.session;
  const allSwarms = runtime.board.listSwarms();
  const limit = Number.isInteger(swarmLimit) && swarmLimit > 0 ? swarmLimit : 60;
  const includedIds = new Set([session?.swarmId, sel.contextSwarmId].filter(Boolean));
  const swarms = [];
  for (const s of allSwarms) {
    if (includedIds.has(s.swarmId) || swarms.length < limit) swarms.push(s);
  }
  const { fleet, alerts } = runtime.getGlobalFleet();

  const rawWt = session ? runtime.getWorktreeOverview(session.swarmId) : null;
  const worktreeOverview = rawWt ? {
    status: rawWt.status,
    baseCommit: rawWt.baseCommit ?? null,
    overlaps: (rawWt.overlaps || []).slice(0, 20).map((o) => ({ a: o.a, b: o.b, paths: (o.paths || []).slice(0, 12) })),
    manualReviewRequired: Array.isArray(rawWt.manualReviewRequired) ? rawWt.manualReviewRequired.slice(0, 20) : Boolean(rawWt.manualReviewRequired),
  } : null;

  let currentSwarm = null;
  if (session) {
    const members = Object.values(session.members).map(({ threadId: _t, threadPendingDelete: _p, ...m }) => {
      const key = `${session.swarmId}:${m.name}`;
      const liveQueueInfo = typeof runtime.slots.queueInfoFor === "function" ? runtime.slots.queueInfoFor(key) : null;
      const queueInfo = liveQueueInfo || m.queueInfo || null;
      const queued = runtime.isWorkerQueued(session.swarmId, m.name) || Boolean(liveQueueInfo);
      return {
        ...m,
        channels: Array.isArray(m.channels) ? [...m.channels] : ["main"],
        ownedPaths: Array.isArray(m.ownedPaths) ? [...m.ownedPaths] : [],
        scopeViolations: Array.isArray(m.scopeViolations) ? m.scopeViolations : [],
        queued,
        taskDone: runtime.board.computeMemberTaskDone(session, { ...m, queueInfo }, { queued }),
        queueInfo,
        queueReason: queueInfo?.reason || (typeof runtime.slots.queueReasonFor === "function" ? runtime.slots.queueReasonFor(key) : null) || null,
      };
    });
    const usageMeta = computeUsageSummary(members);
    const totalBoardPosts = session.posts.length;
    const board = session.posts.slice(-200).map((p) => ({
      ...p,
      text: p.text.length > 2000 ? `${p.text.slice(0, 2000)}... [truncated]` : p.text,
    }));
    const threadSummaries = typeof runtime.board.getThreadSummaries === "function"
      ? runtime.board.getThreadSummaries(session.swarmId)
      : {};
    const pathLocks = typeof runtime.slots.listActivePathLocks === "function"
      ? runtime.slots.listActivePathLocks(session.swarmId)
      : [];
    const artifacts = runtime.listArtifacts(session.swarmId);

    currentSwarm = {
      meta: session.meta,
      policy: session.meta.policy || null,
      effectivePolicy: runtime.getPolicy(session.swarmId).effectivePolicy,
      channels: runtime.board.listChannels(session.swarmId),
      members,
      board,
      totalBoardPosts,
      boardTruncated: totalBoardPosts > board.length,
      threadSummaries,
      pathLocks,
      artifacts,
      ...usageMeta,
      plan: runtime.board.loadPlan(session.swarmId),
      worktreeOverview,
      stallState: runtime.getStallState(session.swarmId),
    };
  }

  const slots = runtime.slots.stats();
  const engines = runtime.getEngines();
  const globalPolicy = runtime.getPolicy().globalPolicy;
  return {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    slots,
    maxConcurrent,
    maxConcurrentConfig,
    quotaTier,
    quotaTiers: listQuotaTiers(),
    globalPolicy,
    engines,
    harnesses: engines,
    fleet,
    recentAlerts: alerts,
    activeSwarmId,
    selectedSwarmId: session?.swarmId ?? null,
    selectionSource: sel.selectionSource,
    selectionError: sel.selectionError,
    requestedSwarmId: sel.requestedSwarmId,
    contextId: sel.contextId,
    contextSwarmId: sel.contextSwarmId,
    totalSwarms: allSwarms.length,
    swarmsTruncated: allSwarms.length > swarms.length,
    swarms,
    currentSwarm,
    models: runtime.getCachedModels(),
    fetchedModels: runtime.getFetchedModels(),
  };
}

export function buildWorkerDetail(runtime, { swarmId, name, includeGit = true } = {}) {
  const session = runtime.board.resolveSwarm(swarmId);
  const member = session.members[name];
  if (!member) throw new Error(`Member "@${name}" not found in swarm "${session.swarmId}".`);
  let git = null;
  if (includeGit !== false) {
    try { git = captureGitSnapshot(member.workspace || session.meta.cwd); } catch {}
  }
  const { threadId: _t, threadPendingDelete: _p, ...safe } = member;
  const key = `${session.swarmId}:${name}`;
  const liveQueueInfo = typeof runtime.slots.queueInfoFor === "function" ? runtime.slots.queueInfoFor(key) : null;
  const queueInfo = liveQueueInfo || safe.queueInfo || null;
  const queued = runtime.isWorkerQueued(session.swarmId, name) || Boolean(liveQueueInfo);
  return {
    swarmId: session.swarmId,
    member: {
      ...safe,
      channels: Array.isArray(safe.channels) ? [...safe.channels] : ["main"],
      ownedPaths: Array.isArray(safe.ownedPaths) ? [...safe.ownedPaths] : [],
      scopeViolations: Array.isArray(safe.scopeViolations) ? safe.scopeViolations : [],
      queued,
      taskDone: runtime.board.computeMemberTaskDone(session, { ...safe, queueInfo }, { queued }),
      queueInfo,
      queueReason: queueInfo?.reason || (typeof runtime.slots.queueReasonFor === "function" ? runtime.slots.queueReasonFor(key) : null) || null,
    },
    liveText: runtime.getLiveText(session.swarmId, name),
    transcript: runtime.board.readTranscript(session.swarmId, name, 120),
    git,
  };
}

function formatCursorRow(m) {
  const qReason = m.queueInfo?.reason || m.queueReason || "";
  const state = m.retrying ? `retrying(${m.retryCount})` : m.queued ? `${m.state}(queued${qReason ? `:${qReason}` : ""})` : m.state;
  const parked = m.parked_on ? `${m.parked_on.mode}@#${m.parked_on.since}` : "-";
  const lastPost = m.last_post_seq ? `#${m.last_post_seq} (${(m.last_post_time || "").slice(11, 19)})` : "—";
  const ws = m.workspace?.mode === "worktree" ? ` wt:${m.workspace.branch || "detached"}` : "";
  const engTag = m.role === "coordinator" ? "" : ` engine=${m.engine || "codex"}`;
  const permTags = m.role === "coordinator"
    ? ""
    : ` ${m.sandbox}${m.ownedPaths?.length ? `(${m.ownedPaths.join(",")})` : ""}${m.network === true ? " net" : ""}${m.collab === false ? " no-collab" : ""}${m.canSpawn ? " canSpawn" : ""}${m.pure ? " pure" : ""}`;
  const mdl = `${m.resolvedModel || m.model || "default"}${m.effort ? `/${m.effort}` : ""}`;
  const err = m.lastError ? ` !${m.lastError.code}` : "";
  const viol = m.scopeViolations?.length ? ` !scope(${m.scopeViolations.length})` : "";
  const act = m.lastActivity ? ` | ${m.lastActivity.replace(/\n/g, " ").slice(0, 90)}` : "";
  return `- @${m.name} [${state}]${engTag}${permTags} model=${mdl} ch=[${(m.channels || []).join(",")}]${ws} parked=${parked} read=#${m.read_seq || 0} post=${lastPost}${err}${viol}${act}`;
}

const formatPosts = (posts) =>
  posts.map((p) => {
    const threadTag = p.replyTo ? ` replyTo=#${p.replyTo}` : p.rootSeq ? ` thread=#${p.rootSeq}` : "";
    const silentTag = p.silent ? " (silent)" : "";
    const autoTag = p.autoPosted ? " (auto)" : "";
    return `#${p.seq} [${(p.ts || "").slice(11, 19)}] #${p.channel}${threadTag} @${p.agent}${silentTag}${autoTag}: ${p.text}`;
  });

function formatSlotHeader({ quotaTier, maxConcurrentConfig, slots }) {
  const capLabel = maxConcurrentConfig?.source === "settings"
    ? `custom ${slots.max}`
    : maxConcurrentConfig?.source === "env"
      ? `env ${slots.max}`
      : `cap ${slots.max}`;
  return `Tier: ${quotaTier.id} (${capLabel}) | Slots: ${slots.active}/${slots.max}${slots.queued ? ` (+${slots.queued} queued)` : ""}`;
}

function parseStringList(val, splitNewlines = false) {
  if (val == null || Array.isArray(val)) return val;
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try { const parsed = JSON.parse(trimmed); if (Array.isArray(parsed)) return parsed.map(String); } catch {}
  }
  return trimmed.split(splitNewlines ? /\r?\n/ : /[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

const rulesOptionsFor = (runtime) => (runtime?.rulesFile ? { rulesFile: runtime.rulesFile } : {});

function formatCustomRulesResult(action, res) {
  if (action === "get") {
    const status = res.exists ? "active" : "not configured";
    const lines = [
      `Custom rules: ${res.path} (${status}, ${res.bytes}/${res.maxBytes} bytes${res.items.length ? `, ${res.items.length} rule(s)` : ""})`,
      ...res.items.map((it) => `  ${it.index}. [${it.section}] ${it.text}`),
    ];
    if (res.workerRules) lines.push(`Worker rules: ${res.workerRules.split("\n").length} line(s), ${Buffer.byteLength(res.workerRules, "utf8")}/${MAX_WORKER_RULES_BYTES} bytes`);
    if (!res.items.length && res.body) lines.push("--- body ---", res.body);
    return lines.join("\n");
  }
  if (action === "add") {
    return res.duplicate
      ? `Duplicate rule ignored (already present in ${res.path}).`
      : `Added rule to ${res.path} (${res.items.length} rule(s), ${res.bytes}/${res.maxBytes} bytes).`;
  }
  if (action === "set") {
    return res.deleted
      ? `Custom rules cleared (${res.path} removed).`
      : `Saved custom rules to ${res.path} (${res.bytes}/${res.maxBytes} bytes).`;
  }
  if (action === "remove") {
    return `Removed rule "${res.removed}" (${res.items.length} remaining; ${res.exists ? `${res.bytes}/${res.maxBytes} bytes` : "file deleted"}).`;
  }
  if (action === "reset") return `Custom rules reset (${res.path} removed).`;
  return JSON.stringify(res);
}

async function handleSessionTool(runtime, args) {
  switch (args.action) {
    case "init":
    case "rename": {
      const meta = runtime.setTitle({
        ...args,
        newSwarm: args.action === "init" ? (args.newSwarm ?? true) : Boolean(args.newSwarm),
        quotaTier: args.quotaTier ?? args.tier,
      });
      if (args.action === "init" && (args.goal !== undefined || args.threads !== undefined)) {
        runtime.setPlan(meta.swarmId, {
          goal: args.goal ?? { title: meta.title, line: "" },
          tasks: args.tasks || {},
          threads: args.threads || [],
        });
      }
      return {
        text: `Swarm² "${meta.title}" (${meta.swarmId})\ncwd: ${meta.cwd}\ndefaultEngine: ${meta.defaultEngine || "codex"}${meta.defaultPure ? "\ndefaultPure: true" : ""}${meta.contextId ? `\ncontextId: ${meta.contextId}` : ""}\nDashboard: swarm2_dashboard({ swarmId: "${meta.swarmId}" })`,
        structuredContent: meta,
      };
    }
    case "plan": {
      const res = runtime.setPlan(args.swarmId, {
        contextId: args.contextId,
        goal: args.goal,
        tasks: args.tasks,
        threads: args.threads,
        plan: args.plan,
      });
      return {
        text: `Updated plan for ${res.swarmId}: "${res.plan.goal.title}" (${res.plan.threads.length} thread(s), ${Object.keys(res.plan.tasks).length} task(s))`,
        structuredContent: res,
      };
    }
    case "status": {
      const st = runtime.getStatus(args.swarmId, { contextId: args.contextId, listAll: Boolean(args.listAll) });
      const slotLine = formatSlotHeader(st);
      if (args.listAll) {
        if (!st.swarms.length) return `${slotLine}\nNo swarms recorded yet.`;
        return [slotLine, ...st.swarms.map((s) => `- ${s.swarmId} "${s.title}" cwd=${s.cwd} live=${s.liveCount} working=${s.workingCount} head=#${s.head}${s.defaultPure ? " [pure]" : ""}${s.doneAt ? " [done]" : ""}`)].join("\n");
      }
      const chLine = `Channels: ${st.channels.map((c) => `#${c.name}(${c.subscriberCount}${c.archived ? ",archived" : ""})`).join(" ")}`;
      const lockLine = st.pathLocks?.length ? `PathLocks: ${st.pathLocks.map((l) => `@${l.name}:[${(l.ownedPaths || []).join(",")}]`).join(" ")}` : null;
      const wt = st.worktreeOverview;
      const wtLine = wt ? `Worktrees: ${wt.status}${wt.overlaps.length ? ` (${wt.overlaps.length} overlap)` : ""}` : null;
      const hdr = `Swarm²: "${st.meta.title}" (${st.swarmId}) | cwd=${st.meta.cwd} | head=#${st.head} | killed=${st.killedCount}${st.meta.defaultPure ? " [PURE]" : ""}${st.meta.doneAt ? " [DONE]" : ""}`;
      return [slotLine, hdr, chLine, ...(lockLine ? [lockLine] : []), ...(wtLine ? [wtLine] : []), ...st.members.map(formatCursorRow)].join("\n");
    }
    case "models": {
      const res = await runtime.listModels({ all: Boolean(args.all), engine: args.engine || null });
      const eSummary = res.engines
        ? Object.values(res.engines).map((e) => `${e.id}:${e.available ? "ready" : "missing"}`).join(", ")
        : "";
      const lines = [
        ...(eSummary ? [`Engines: ${eSummary}`] : []),
        `Default model (${res.engine || "codex"}): ${res.defaultModel || "(default)"}`,
      ];
      if (res.error) lines.push(`Note: ${res.error}`);
      if (res.rateLimits) lines.push(`Rate limits: ${JSON.stringify(res.rateLimits)}`);
      else if (res.quotaNote) lines.push(`Quota note: ${res.quotaNote}`);
      for (const m of res.models || []) {
        lines.push(`- ${m.slug}${m.isDefault ? " (default)" : ""}${m.isGroup ? " [group]" : ""}${m.reasoningLevels?.length ? ` effort=[${m.reasoningLevels.join(",")}]` : ""}`);
      }
      return { text: lines.join("\n"), structuredContent: res };
    }
    case "discover": {
      const res = await runtime.discoverEnvironment({ fresh: true });
      const lines = [
        `Harness Discovery (${res.readyEngines.length}/${res.engines.length} ready):`,
        ...res.engines.map((e) => (
          e.available
            ? `- ${e.id} (${e.label}): ready${e.enabled === false ? " [disabled]" : ""} | defaultModel=${e.defaultModel || "(default)"} | defaultEffort=${e.defaultEffort} | canSpawn=${Boolean(e.capabilities?.canSpawn)} | sandbox=${e.sandboxModel}${e.error ? ` | note=${e.error}` : ""}`
            : `- ${e.id} (${e.label}): missing`
        )),
        `Personal rules: ${res.rules.path} (${
          res.rules.hasRoutingRules
            ? `configured, ${res.rules.ruleCount} rule(s)`
            : res.rules.hasPersonalRules
              ? `${res.rules.ruleCount} rule(s), no engine routing rule yet`
              : "not configured"
        })`,
      ];
      return { text: lines.join("\n"), structuredContent: res };
    }
    case "config": {
      const meta = runtime.updateSwarmConfig(args.swarmId, args);
      return {
        text: `Updated swarm ${meta.swarmId}: defaultEngine=${meta.defaultEngine || "codex"} model=${meta.defaultModel || "default"} effort=${meta.defaultEffort || "medium"}`,
        structuredContent: meta,
      };
    }
    case "harnesses": {
      const op = args.harnessOp || "get";
      if (op === "get") {
        const engines = runtime.getEngines({ fresh: true });
        return { text: JSON.stringify(engines, null, 2), structuredContent: { engines, models: runtime.getCachedModels() } };
      }
      if (op === "override") {
        const id = args.harnessId || args.engine || args.harness?.id;
        const res = runtime.updateHarness(id, args.harness || {});
        return { text: `Updated harness override for "${res.id}".`, structuredContent: res };
      }
      if (op === "add_custom") {
        const res = runtime.addCustomHarness(args.harness || {});
        return { text: `Saved custom harness "${res.harness.id}".`, structuredContent: res };
      }
      if (op === "delete_custom") {
        const res = runtime.deleteCustomHarness(args.harnessId || args.engine);
        return { text: `Deleted custom harness "${res.deleted}".`, structuredContent: res };
      }
      if (op === "auto_detect") {
        const res = await runtime.autoDetectHarnesses();
        return { text: `Detected ${res.detected.length} harness(es), added ${res.added.length}.`, structuredContent: res };
      }
      if (op === "remove") {
        const res = runtime.removeHarness(args.harnessId || args.engine || args.id);
        return { text: `Removed harness "${res.removed}".`, structuredContent: res };
      }
      throw new Error(`Unsupported harnessOp "${op}".`);
    }
    case "policy": {
      if (args.policy !== undefined) {
        const scope = args.policyScope || (args.swarmId ? "swarm" : "global");
        const res = runtime.updatePolicy({ scope, swarmId: args.swarmId, contextId: args.contextId, policy: args.policy });
        return { text: `Updated ${scope} permission policy.`, structuredContent: res };
      }
      const res = runtime.getPolicy(args.swarmId, { contextId: args.contextId });
      return { text: JSON.stringify(res, null, 2), structuredContent: res };
    }
    case "tier": {
      const res = runtime.setTier(args.tier);
      const note = res.quotaTier.source === "env" ? ` (saved ${res.quotaTier.savedTier}; SWARM2_TIER env active)` : "";
      return { text: `Quota tier: ${res.quotaTier.id} (cap ${res.maxConcurrent})${note}`, structuredContent: res };
    }
    case "concurrency": {
      if (!args.reset && args.maxConcurrent === undefined) {
        throw new Error(`Specify maxConcurrent (1-${MAX_CONCURRENT_LIMIT}) or reset=true.`);
      }
      const res = runtime.setConcurrency(args.reset ? null : args.maxConcurrent);
      const cfg = res.maxConcurrentConfig;
      const mode = cfg.source === "settings" ? `custom cap ${res.maxConcurrent}` : cfg.source === "env" ? `env cap ${res.maxConcurrent}` : `tier default ${res.maxConcurrent} (${res.quotaTier.id})`;
      return { text: `Global concurrency limit: ${mode}`, structuredContent: res };
    }
    case "delete": {
      const res = await runtime.deleteSwarm(args.swarmId);
      return { text: `Deleted swarm ${res.deleted}${res.nextActiveSwarmId ? ` (active -> ${res.nextActiveSwarmId})` : " (no swarms remaining)"}`, structuredContent: res };
    }
    default:
      throw new Error(`Unsupported swarm2_session action "${args.action}".`);
  }
}

export function extractHostConversationId(meta) {
  if (!meta || typeof meta !== "object") return null;
  for (const key of [
    "antigravity.google/conversation_id",
    "conversationId",
    "conversation_id",
    "com.google.antigravity/conversation_id",
    "com.google.antigravity/conversationId",
  ]) {
    const val = meta[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

export function extractHostRootConversationId(meta) {
  if (!meta || typeof meta !== "object") return null;
  for (const key of [
    "antigravity.google/root_conversation_id",
    "rootConversationId",
    "root_conversation_id",
    "com.google.antigravity/root_conversation_id",
    "com.google.antigravity/rootConversationId",
  ]) {
    const val = meta[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

const HOST_BOUND_TOOLS = new Set([
  "swarm2_spawn",
  "swarm2_worker",
  "swarm2_post",
  "swarm2_read",
  "swarm2_wait",
  "swarm2_channel",
  "swarm2_artifact",
  "swarm2_worktree",
]);

export async function executeTool(runtime, name, rawArgs = {}, opts = {}) {
  const { allowLongWait = false, hostConversationId = null, hostRootConversationId = null } = opts;
  const merged = rawArgs?.options && typeof rawArgs.options === "object" ? { ...rawArgs.options, ...rawArgs } : { ...rawArgs };
  if (typeof merged.tasks === "string") merged.tasks = parseStringList(merged.tasks, true);
  if (typeof merged.channels === "string") merged.channels = parseStringList(merged.channels, false);
  if (typeof merged.workers === "string") merged.workers = parseStringList(merged.workers, false);
  if (typeof merged.ownedPaths === "string") merged.ownedPaths = parseStringList(merged.ownedPaths, false);
  const args = merged;

  const hostCtx = typeof hostConversationId === "string" && hostConversationId.trim() ? hostConversationId.trim() : null;
  const hostRootCtx = typeof hostRootConversationId === "string" && hostRootConversationId.trim() ? hostRootConversationId.trim() : null;
  const hasExplicitSwarm = typeof args.swarmId === "string" && args.swarmId.trim().length > 0;
  const hasExplicitCtx = typeof args.contextId === "string" && args.contextId.trim().length > 0;
  const resolveBoundHostContext = () => {
    if (hostCtx && runtime.board.getContextSwarmId(hostCtx)) return hostCtx;
    if (hostRootCtx && hostRootCtx !== hostCtx && runtime.board.getContextSwarmId(hostRootCtx)) return hostRootCtx;
    return null;
  };
  const boundHostCtx = resolveBoundHostContext();
  const bindHostContext = (sid) => {
    if ((!hostCtx && !hostRootCtx) || typeof sid !== "string" || !sid.trim()) return;
    const sess = runtime.board.sessions.get(sid.trim());
    if (!sess) return;
    if (hostCtx) runtime.board.setContextSwarmId(hostCtx, sess.swarmId, sess.meta?.cwd || null);
    if (hostRootCtx && hostRootCtx !== hostCtx) runtime.board.setContextSwarmId(hostRootCtx, sess.swarmId, sess.meta?.cwd || null);
  };

  if (HOST_BOUND_TOOLS.has(name) && !hasExplicitSwarm && !hasExplicitCtx && boundHostCtx) {
    args.contextId = boundHostCtx;
  }

  if (["app_post_message", "app_worker_action", "app_delete_swarm", "app_read_thread", "app_read_artifact", "app_create_channel", "app_update_swarm_config", "app_spawn_worker", "app_update_worker"].includes(name) &&
      (typeof args.swarmId !== "string" || !args.swarmId.trim())) {
    throw new Error(`swarmId is required for ${name}.`);
  }

  const finishBound = (res, { allowImplicitAdopt = true } = {}) => {
    if (!hostCtx && !hostRootCtx) return res;
    let sid = res?.structuredContent?.swarmId || res?.structuredContent?.meta?.swarmId || (hasExplicitSwarm ? args.swarmId.trim() : null);
    if (!sid) {
      try { sid = runtime.board.resolveSwarm(args.swarmId, { contextId: args.contextId }).swarmId; } catch {}
    }
    if (!sid) return res;
    if (!hasExplicitSwarm && !hasExplicitCtx && !boundHostCtx) {
      if (!allowImplicitAdopt) {
        const sess = runtime.board.sessions.get(sid);
        if (!sess || sess.meta?.contextId != null) return res;
      }
    }
    bindHostContext(sid);
    return res;
  };

  switch (name) {
    case "swarm2_session": {
      if (args.action === "init" && !hasExplicitCtx && (hostCtx || hostRootCtx)) {
        args.contextId = hostCtx || hostRootCtx;
      } else if ((args.action === "rename" || args.action === "plan" || (args.action === "status" && !args.listAll)) &&
                 !hasExplicitSwarm && !hasExplicitCtx && boundHostCtx) {
        args.contextId = boundHostCtx;
      }
      const res = await handleSessionTool(runtime, args);
      if ((hostCtx || hostRootCtx) && (
        args.action === "init" ||
        args.action === "rename" ||
        args.action === "plan" ||
        (args.action === "status" && !args.listAll && (hasExplicitSwarm || hasExplicitCtx || boundHostCtx))
      )) {
        let sid = res?.structuredContent?.swarmId || res?.structuredContent?.meta?.swarmId || (hasExplicitSwarm ? args.swarmId.trim() : null);
        if (!sid && args.action === "status" && !args.listAll) {
          try { sid = runtime.board.resolveSwarm(args.swarmId, { contextId: args.contextId }).swarmId; } catch {}
        }
        bindHostContext(sid);
      }
      return res;
    }
    case "swarm2_spawn": {
      const res = runtime.spawnWorkers(args.swarmId, "coordinator", args);
      const rows = res.members.map((m, i) =>
        `- @${m.name} (#${res.briefSeqs[i]} in #${res.channel}) engine=${m.engine} sandbox=${m.sandbox}${m.network === true ? " net=true" : ""}${m.ownedPaths?.length ? ` owned=[${m.ownedPaths.join(",")}]` : ""} collab=${m.collab} canSpawn=${m.canSpawn}${m.pure ? " pure" : ""}${m.workspace?.mode === "worktree" ? ` wt=${m.workspace.branch || "detached"}` : ""}`
      );
      return finishBound({
        text: [
          `Spawned ${res.members.length} worker(s) in swarm ${res.swarmId}:`,
          ...rows,
          ...(res.trifectaWarning ? [res.trifectaWarning] : []),
          ...(res.planWarning ? [res.planWarning] : []),
          ...(res.planHint ? [res.planHint] : []),
        ].join("\n"),
        structuredContent: res,
      });
    }
    case "swarm2_worker": {
      if (args.action === "model") {
        const res = runtime.switchModel(args.swarmId, "coordinator", args);
        return finishBound({ text: `Switched model for [${res.updated.join(", ")}] in ${res.swarmId} -> ${res.model || "default"}${res.effort ? ` (effort=${res.effort})` : ""}`, structuredContent: res });
      }
      if (args.action === "config") {
        const res = runtime.updateWorkerConfig(args.swarmId, "coordinator", args);
        const m = res.member;
        return finishBound({
          text: [
            `Reconfigured @${m.name} in ${res.swarmId}: engine=${m.engine} model=${m.model || "default"}${m.effort ? `/${m.effort}` : ""} sandbox=${m.sandbox} net=${Boolean(m.network)} collab=${Boolean(m.collab)} canSpawn=${Boolean(m.canSpawn)}${res.resetThread ? " (session reset)" : ""}`,
            ...(res.trifectaWarning ? [res.trifectaWarning] : []),
          ].join("\n"),
          structuredContent: res,
        });
      }
      if (args.action === "interrupt") {
        const res = await runtime.interruptWorker(args.swarmId, "coordinator", args);
        return finishBound({ text: `Interrupted [${res.interrupted.join(", ") || "none"}] in ${res.swarmId}`, structuredContent: res });
      }
      if (args.action === "kill") {
        const res = await runtime.killWorkers(args.swarmId, "coordinator", args);
        const orphan = res.orphanedHelpers.length ? `\nNote: orphaned helpers still live: ${res.orphanedHelpers.map((n) => `@${n}`).join(", ")}` : "";
        return finishBound({ text: `Killed [${res.killed.join(", ")}] in ${res.swarmId}${orphan}`, structuredContent: res });
      }
      throw new Error(`Unsupported swarm2_worker action "${args.action}".`);
    }
    case "swarm2_post": {
      const res = runtime.postMessage(args.swarmId, {
        agent: "coordinator",
        channel: args.channel,
        replyTo: args.replyTo ?? null,
        silent: Boolean(args.silent),
        text: args.text,
        contextId: args.contextId,
      });
      const notes = [
        res.post.replyTo && `replyTo=#${res.post.replyTo}`,
        res.post.silent && "silent",
        res.woken.length && `woken=${res.woken.join(",")}`,
        res.steered.length && `steered=${res.steered.join(",")}`,
        res.queued.length && `queued=${res.queued.join(",")}`,
        res.skippedPure?.length && `skippedPure=${res.skippedPure.join(",")}`,
        res.circuitBroken?.length && `circuitBroken=${res.circuitBroken.join(",")}`,
      ].filter(Boolean).join(" ");
      return finishBound({ text: `Posted #${res.post.seq} in #${res.post.channel} (${res.swarmId})${notes ? ` | ${notes}` : ""}`, structuredContent: res });
    }
    case "swarm2_read": {
      const res = runtime.readBoard(args.swarmId, { ...args, viewer: "coordinator" });
      if (args.status) {
        return finishBound({
          text: [`Swarm² "${res.title}" (${res.swarmId}) | head=#${res.head} | live=${res.members.length} killed=${res.killedCount}${res.doneAt ? " [DONE]" : ""}`, ...res.members.map(formatCursorRow)].join("\n"),
          structuredContent: res,
        }, { allowImplicitAdopt: false });
      }
      return finishBound({
        text: [`Board (${res.swarmId}) | head=#${res.head} | showing ${res.messages.length} post(s)${res.hasMore ? " (more available)" : ""}:`, ...(res.messages.length ? formatPosts(res.messages) : ["(no matching posts)"])].join("\n"),
        structuredContent: res,
      }, { allowImplicitAdopt: false });
    }
    case "swarm2_wait": {
      const res = await runtime.waitForBoard(args.swarmId, {
        ...args,
        mode: args.mode || "mentions",
        maxTimeoutSec: allowLongWait ? 3600 : 145,
      });
      const workerLines = Array.isArray(res.workers) && res.workers.length
        ? [
            "Workers:",
            ...res.workers.map((w) => {
              const viol = w.scopeViolations?.length ? ` !scope(${w.scopeViolations.length})` : "";
              const err = w.lastError ? ` !${w.lastError.code}` : "";
              const art = w.artifacts?.length ? ` artifacts=[${w.artifacts.map((a) => a.uri).join(",")}]` : "";
              return `- @${w.name} [${w.state}] engine=${w.engine} turns=${w.turns} last_post=${w.last_post_seq ? `#${w.last_post_seq}` : "—"}${err}${viol}${art}`;
            }),
          ]
        : [];
      const working = (res.status?.members || []).filter((m) => m.role !== "coordinator" && m.state === "working").map((m) => m.name);
      const header = `swarm2_wait(${res.mode}) ${res.timedOut ? "TIMED OUT" : `WOKE (${res.reason})`} | swarm=${res.swarmId} head=#${res.head} | working=[${working.join(",")}]`;
      return finishBound({
        text: [header, ...workerLines, ...(res.messages.length ? formatPosts(res.messages) : ["(no new matching posts)"])].join("\n"),
        structuredContent: res,
      });
    }
    case "swarm2_channel": {
      const op = args.action || "list";
      const res = runtime.channelOp(args.swarmId, "coordinator", { ...args, op });
      if (op === "list") {
        return finishBound({
          text: res.channels.map((c) => `- #${c.name} subs=${c.subscriberCount} posts=${c.postCount}${c.archived ? " [archived]" : ""}${c.fromSeq ? ` from=#${c.fromSeq}` : ""}${c.topic ? ` — ${c.topic}` : ""}`).join("\n"),
          structuredContent: res,
        });
      }
      return finishBound({ text: `Channel ${op} ok: ${JSON.stringify(res)}`, structuredContent: res });
    }
    case "swarm2_artifact": {
      const action = args.action || "list";
      if (action === "list") {
        const items = runtime.listArtifacts(args.swarmId, { contextId: args.contextId });
        const lines = items.length
          ? items.map((a) => `- ${a.uri} "${a.title}" by @${a.author} (${a.bytes}B, ${a.lines}L)${a.autoSpill ? " [auto-spill]" : ""}`)
          : ["(no artifacts)"];
        return finishBound({ text: lines.join("\n"), structuredContent: { items } });
      }
      if (action === "get") {
        const art = runtime.getArtifact(args.swarmId, args.id, { maxChars: args.maxChars, contextId: args.contextId });
        return finishBound({ text: `${art.uri} "${art.title}" (${art.bytes}B${art.truncated ? `, truncated ${art.content.length}/${art.totalChars}` : ""})\n\n${art.content}`, structuredContent: art });
      }
      if (action === "put") {
        const art = runtime.putArtifact(args.swarmId, {
          id: args.id,
          title: args.title,
          content: args.content,
          author: "coordinator",
          mimeType: args.mimeType || "text/markdown",
          channel: args.channel || "main",
        }, { contextId: args.contextId });
        return finishBound({ text: `Stored ${art.uri} "${art.title}" (${art.bytes}B, ${art.lines}L)`, structuredContent: art });
      }
      throw new Error(`Unsupported swarm2_artifact action "${action}".`);
    }
    case "swarm2_worktree": {
      if (args.action === "check") {
        const report = runtime.runMergeCheck(args.swarmId, args);
        return finishBound({ text: JSON.stringify(report, null, 2), structuredContent: report });
      }
      if (args.action === "integrate") {
        const report = runtime.runIntegrate(args.swarmId, args);
        return finishBound({ text: JSON.stringify(report, null, 2), structuredContent: report });
      }
      throw new Error(`Unsupported swarm2_worktree action "${args.action}".`);
    }
    case "swarm2_rules": {
      const rulesOpts = rulesOptionsFor(runtime);
      const action = args.action || "get";
      let res;
      if (action === "get") res = getCustomRules(rulesOpts);
      else if (action === "add") res = addCustomRule({ rule: args.rule, title: args.title, scope: args.scope || "coordinator" }, rulesOpts);
      else if (action === "set") res = setCustomRules({ content: args.content }, rulesOpts);
      else if (action === "remove") res = removeCustomRule({ index: args.index, match: args.match }, rulesOpts);
      else if (action === "reset") res = resetCustomRules(rulesOpts);
      else throw new Error(`Unsupported swarm2_rules action "${action}".`);
      return { text: formatCustomRulesResult(action, res), structuredContent: res };
    }
    case "swarm2_telemetry": {
      const action = args.action || "summary";
      if (action === "compact") {
        const res = compactHistoricalLogs(runtime.dataDir, { minBytes: args.minBytes ?? undefined, dryRun: Boolean(args.dryRun) });
        const mb = (b) => `${(b / (1024 * 1024)).toFixed(2)} MB`;
        return {
          text: `${res.dryRun ? "[dry-run] " : ""}Scanned ${res.scanned} raw log files (skipped ${res.skippedActive} active): ${res.compressed} compacted, ${mb(res.rawBytes)} -> ${mb(res.compressedBytes)} (saved ${mb(res.savedBytes)}).`,
          structuredContent: res,
        };
      }
      const summary = summarizeTelemetry(runtime.dataDir, { days: args.days ?? 7 });
      return { text: args.format === "json" ? JSON.stringify(summary, null, 2) : formatTelemetrySummary(summary), structuredContent: summary };
    }
    case "swarm2_dashboard": {
      const effectiveCtx = (!hasExplicitSwarm && !hasExplicitCtx) ? (boundHostCtx || hostCtx || hostRootCtx) : null;
      const effectiveArgs = {
        ...(effectiveCtx ? { ...args, contextId: effectiveCtx } : args),
        ...(opts.clientSupportsMcpApps === false && !hasExplicitSwarm && !hasExplicitCtx && !effectiveCtx ? { fallbackLatest: true } : {}),
      };
      const state = buildDashboardState(runtime, effectiveArgs);
      if (state.currentSwarm?.meta?.swarmId) bindHostContext(state.currentSwarm.meta.swarmId);
      const cur = state.currentSwarm;
      const lines = [formatSlotHeader(state)];
      let webUrl = null;
      if (typeof opts.ensureWebUi === "function" && (args.openWeb === true || opts.clientSupportsMcpApps === false)) {
        try {
          const info = await opts.ensureWebUi();
          if (info?.url) {
            webUrl = cur?.meta?.swarmId
              ? `${info.url}?swarmId=${encodeURIComponent(cur.meta.swarmId)}`
              : info.url;
            state.webUrl = webUrl;
            lines.push(`Web Dashboard: ${webUrl}`);
          }
        } catch (err) {
          lines.push(`Web Dashboard unavailable: ${err?.message || String(err)}`);
        }
      }
      if (cur) {
        const live = cur.members.filter((m) => !m.killed && m.role !== "coordinator");
        lines.push(`Active: "${cur.meta.title}" (${cur.meta.swarmId}) | head=#${cur.board.at(-1)?.seq || 0} | live=${live.length}`, ...live.map(formatCursorRow));
      } else if (state.selectionError === "SWARM_NOT_FOUND") {
        lines.push(`Swarm ${state.requestedSwarmId} not found.`);
      } else if (state.selectionSource === "context_unbound") {
        lines.push(`No swarm bound to context ${state.contextId}.`);
      } else if (state.selectionSource === "unbound") {
        lines.push("No swarm bound to this view. Pass swarmId or contextId to open a conversation's swarm.");
      } else {
        lines.push("No active Swarm² sessions yet.");
      }
      return { text: lines.join("\n"), structuredContent: state };
    }

    // --- App-only handlers ---
    case "app_get_state": {
      const effectiveCtx = (!hasExplicitSwarm && !hasExplicitCtx) ? (boundHostCtx || hostCtx || hostRootCtx) : null;
      const effectiveArgs = effectiveCtx ? { ...args, contextId: effectiveCtx } : args;
      const state = buildDashboardState(runtime, effectiveArgs);
      return { text: `State (${state.slots.active}/${state.slots.max} slots)`, structuredContent: state };
    }
    case "app_init_swarm": {
      const meta = runtime.setTitle({
        title: args.title,
        cwd: args.cwd || process.cwd(),
        defaultEngine: args.defaultEngine,
        defaultModel: args.defaultModel,
        defaultEffort: args.defaultEffort,
        defaultPure: args.defaultPure,
        newSwarm: true,
      });
      return { text: `Created swarm "${meta.title}" (${meta.swarmId})`, structuredContent: meta };
    }
    case "app_update_swarm_config": {
      const meta = runtime.updateSwarmConfig(args.swarmId, args);
      return { text: `Updated swarm "${meta.title}" (${meta.swarmId})`, structuredContent: meta };
    }
    case "app_spawn_worker": {
      const res = runtime.spawnWorkers(args.swarmId, "coordinator", args);
      return {
        text: `Spawned ${res.members.length} worker(s) in ${res.swarmId}${res.trifectaWarning ? ` (${res.trifectaWarning})` : ""}`,
        structuredContent: res,
      };
    }
    case "app_update_worker": {
      const res = runtime.updateWorkerConfig(args.swarmId, "coordinator", args);
      return {
        text: `Updated @${res.member.name}${res.resetThread ? " (session reset)" : ""}`,
        structuredContent: res,
      };
    }
    case "app_get_harnesses": {
      const engines = runtime.getEngines({ fresh: Boolean(args.fresh) });
      const models = runtime.getCachedModels();
      const fetchedModels = runtime.getFetchedModels();
      return { text: `Loaded ${Object.keys(engines).length} harness(es)`, structuredContent: { engines, harnesses: engines, models, fetchedModels } };
    }
    case "app_save_harness": {
      if (args.action === "override") {
        const res = runtime.updateHarness(args.id, args.patch || {});
        return { text: `Saved harness "${res.id}"`, structuredContent: { ...res, models: runtime.getCachedModels(), fetchedModels: runtime.getFetchedModels() } };
      }
      if (args.action === "add_custom") {
        const res = runtime.addCustomHarness(args.spec || {});
        return { text: `Saved custom harness "${res.harness.id}"`, structuredContent: { ...res, models: runtime.getCachedModels(), fetchedModels: runtime.getFetchedModels() } };
      }
      if (args.action === "delete_custom") {
        const res = runtime.deleteCustomHarness(args.id);
        return { text: `Deleted custom harness "${res.deleted}"`, structuredContent: { ...res, models: runtime.getCachedModels(), fetchedModels: runtime.getFetchedModels() } };
      }
      if (args.action === "auto_detect") {
        const res = await runtime.autoDetectHarnesses();
        return { text: `Detected ${res.detected.length} harness(es), added ${res.added.length}`, structuredContent: { ...res, models: runtime.getCachedModels(), fetchedModels: runtime.getFetchedModels() } };
      }
      if (args.action === "fetch_models") {
        const res = await runtime.fetchModelsForHarness(args.id);
        return { text: `Fetched ${res.catalog.length} model(s) for "${res.id}"`, structuredContent: res };
      }
      if (args.action === "remove") {
        const res = runtime.removeHarness(args.id);
        return { text: `Removed harness "${res.removed}"`, structuredContent: { ...res, models: runtime.getCachedModels(), fetchedModels: runtime.getFetchedModels() } };
      }
      throw new Error(`Unsupported app_save_harness action "${args.action}".`);
    }
    case "app_save_policy": {
      const res = runtime.updatePolicy({ scope: args.scope || "global", swarmId: args.swarmId || null, policy: args.policy });
      return { text: `Saved ${args.scope || "global"} policy`, structuredContent: res };
    }
    case "app_read_worker": {
      const detail = buildWorkerDetail(runtime, { swarmId: args.swarmId, name: args.name, includeGit: args.includeGit });
      return { text: `Worker @${detail.member.name} [${detail.member.state}]`, structuredContent: detail };
    }
    case "app_read_thread": {
      const thread = runtime.readThread(args.swarmId, args.rootSeq);
      return { text: `Thread #${args.rootSeq} (${thread.replies.length} replies)`, structuredContent: thread };
    }
    case "app_read_artifact": {
      const art = runtime.getArtifact(args.swarmId, args.id, { maxChars: args.maxChars });
      return { text: `Artifact ${art.uri}`, structuredContent: art };
    }
    case "app_post_message": {
      const res = runtime.postMessage(args.swarmId, {
        agent: "coordinator",
        channel: args.channel,
        replyTo: args.replyTo ?? null,
        silent: Boolean(args.silent),
        text: args.text,
      });
      return { text: `Posted #${res.post.seq}`, structuredContent: res };
    }
    case "app_create_channel": {
      const res = runtime.createChannel(args.swarmId, {
        channel: args.channel,
        topic: args.topic,
        fromSeq: args.fromSeq,
        creator: "coordinator",
      });
      return { text: `Created #${args.channel}`, structuredContent: res };
    }
    case "app_worker_action": {
      const res = args.action === "kill" ? await runtime.killWorkers(args.swarmId, "coordinator", { name: args.name })
        : args.action === "interrupt" ? await runtime.interruptWorker(args.swarmId, "coordinator", { name: args.name })
          : args.action === "model" ? runtime.switchModel(args.swarmId, "coordinator", args)
            : (() => { throw new Error(`Unsupported app_worker_action "${args.action}".`); })();
      return { text: `${args.action} @${args.name} ok`, structuredContent: res };
    }
    case "app_set_tier": {
      const res = runtime.setTier(args.tier);
      return { text: `Quota tier: ${res.quotaTier.id} (cap ${res.maxConcurrent})`, structuredContent: res };
    }
    case "app_set_concurrency": {
      if (!args.reset && args.maxConcurrent === undefined) {
        throw new Error(`Specify maxConcurrent (1-${MAX_CONCURRENT_LIMIT}) or reset=true.`);
      }
      const res = runtime.setConcurrency(args.reset ? null : args.maxConcurrent);
      return { text: `Global concurrency cap: ${res.maxConcurrent}`, structuredContent: res };
    }
    case "app_delete_swarm": {
      const res = await runtime.deleteSwarm(args.swarmId);
      return { text: `Deleted swarm ${res.deleted}`, structuredContent: res };
    }
    case "app_get_rules": {
      const res = getCustomRules(rulesOptionsFor(runtime));
      return { text: `Custom rules (${res.exists ? `${res.bytes}/${res.maxBytes} bytes` : "not configured"})`, structuredContent: res };
    }
    case "app_save_rules": {
      const rulesOpts = rulesOptionsFor(runtime);
      const action = args.action || (args.rule !== undefined ? "add" : "set");
      let res;
      if (action === "reset") res = resetCustomRules(rulesOpts);
      else if (action === "add") res = addCustomRule({ rule: args.rule, title: args.title, scope: args.scope || "coordinator" }, rulesOpts);
      else if (action === "set" || action === "save") res = setCustomRules({ content: args.content }, rulesOpts);
      else throw new Error(`Unsupported app_save_rules action "${action}".`);
      return { text: formatCustomRulesResult(action === "save" ? "set" : action, res), structuredContent: res };
    }
    case "app_export_svg": {
      const svg = args.svg;
      if (typeof svg !== "string" || !svg.trim()) {
        throw new Error("svg content must be a non-empty string.");
      }
      const bytes = Buffer.byteLength(svg, "utf8");
      if (bytes > 10 * 1024 * 1024) {
        throw new Error(`SVG payload exceeds 10 MiB limit (${bytes} bytes).`);
      }
      if (!svg.includes("<svg")) {
        throw new Error("Invalid SVG payload: missing <svg> root element.");
      }

      const d = new Date();
      const pad2 = (n) => String(n).padStart(2, "0");
      const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
      const modeSlug = String(args.graphMode || "graph").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "graph";
      let swarmSlug = "swarm2";
      if (args.swarmId && runtime.board.sessions.has(args.swarmId)) {
        const title = runtime.board.sessions.get(args.swarmId)?.meta?.title || args.swarmId;
        swarmSlug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || String(args.swarmId).replace(/[^a-z0-9_-]+/gi, "-");
      }

      let filename = "";
      if (typeof args.filename === "string" && args.filename.trim()) {
        const base = args.filename.replace(/\\/g, "/").split("/").pop() || "";
        const sanitized = base.replace(/\.\.+/g, ".").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[.-]+/, "");
        if (sanitized) filename = sanitized.toLowerCase().endsWith(".svg") ? sanitized : `${sanitized}.svg`;
      }
      if (!filename) filename = `${swarmSlug}-${modeSlug}-${stamp}.svg`;

      const home = os.homedir();
      const candidates = [];
      if (process.env.SWARM2_EXPORT_DIR && process.env.SWARM2_EXPORT_DIR.trim()) {
        candidates.push(path.resolve(process.env.SWARM2_EXPORT_DIR.trim()));
      } else {
        candidates.push(path.join(home, "Downloads"));
        candidates.push(path.join(runtime.dataDir, "exports"));
      }

      let savedPath = null;
      let lastErr = null;
      for (const dir of candidates) {
        try {
          fs.mkdirSync(dir, { recursive: true });
          const target = path.join(dir, filename);
          fs.writeFileSync(target, svg, "utf8");
          savedPath = target;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!savedPath) {
        throw new Error(`Failed to write SVG export: ${lastErr?.message || String(lastErr)}`);
      }
      const displayPath = home && savedPath.startsWith(home + path.sep)
        ? `~${savedPath.slice(home.length)}`
        : savedPath;
      return {
        text: `Saved SVG to ${displayPath}`,
        structuredContent: { path: savedPath, displayPath, filename, bytes },
      };
    }
    default:
      throw new Error(`Unknown tool "${name}".`);
  }
}

async function executeToolTracked(runtime, name, rawArgs = {}, opts = {}) {
  maybeTriggerAutoUpdate({ repoDir: PLUGIN_ROOT, dataDir: runtime.dataDir });
  const start = Date.now();
  const skipLog = name === "swarm2_telemetry";
  try {
    const raw = await executeTool(runtime, name, rawArgs, opts);
    if (!skipLog) {
      const text = typeof raw === "string" ? raw : (raw?.text || "");
      const sc = raw && typeof raw === "object" ? raw.structuredContent : null;
      recordOpTelemetry(runtime.dataDir, {
        tool: name,
        durationMs: Date.now() - start,
        ok: true,
        args: rawArgs,
        resultMeta: {
          ...(sc && typeof sc === "object" ? {
            swarmId: sc.selectedSwarmId ?? sc.swarmId,
            contextId: sc.contextId,
            selectionSource: sc.selectionSource,
            selectionError: sc.selectionError,
            maxConcurrent: sc.maxConcurrent,
            mergeCheckStatus: sc.status,
            overlapCount: Array.isArray(sc.overlaps) ? sc.overlaps.length : undefined,
          } : {}),
          hostConversationId: opts.hostConversationId || null,
          hostMetaKeys: Array.isArray(opts.hostMetaKeys) ? opts.hostMetaKeys : [],
        },
        responseBytes: Buffer.byteLength(text, "utf8"),
      });
    }
    return raw;
  } catch (err) {
    if (!skipLog) {
      recordOpTelemetry(runtime.dataDir, {
        tool: name,
        durationMs: Date.now() - start,
        ok: false,
        errorCode: err?.code || "ERROR",
        args: rawArgs,
        resultMeta: {
          hostConversationId: opts.hostConversationId || null,
          hostMetaKeys: Array.isArray(opts.hostMetaKeys) ? opts.hostMetaKeys : [],
        },
        responseBytes: 0,
      });
    }
    throw err;
  }
}

// --- Zero-Dependency MCP Stdio Server (NDJSON & Content-Length framing) ---

export function startMcpServer(dataDir) {
  const runtime = new SwarmRuntime(dataDir);
  let useContentLength = false, buf = Buffer.alloc(0), pending = 0, stdinEnded = false, closing = false;
  let clientSupportsMcpApps = null;
  let webServer = null;

  const ensureWebUi = async () => {
    if (!webServer) {
      webServer = new WebDashboardServer({
        runtime,
        executeTool: executeToolTracked,
        loadDashboardHtml,
        port: Number.parseInt(process.env.SWARM2_WEB_PORT || "0", 10) || 0,
        dataDir: runtime.dataDir,
      });
    }
    return webServer.ensureStarted();
  };

  const send = (obj) => {
    const json = JSON.stringify(obj);
    process.stdout.write(useContentLength ? `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}` : `${json}\n`);
  };
  const shutdown = async (immediate = false) => {
    if (closing) return;
    closing = true;
    const force = setTimeout(() => process.exit(0), 500);
    force.unref?.();
    await Promise.allSettled([
      webServer?.close?.(),
      runtime.close(),
    ]);
    if (immediate) return process.exit(0);
    process.stdout.end(() => process.exit(0));
  };
  const maybeExit = () => { if (stdinEnded && pending === 0) void shutdown(false); };

  const handleMessage = async (msg) => {
    if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null) return;
    const { id, method, params } = msg;
    try {
      if (method === "initialize") {
        const ver = PROTOCOL_VERSIONS.has(params?.protocolVersion) ? params.protocolVersion : "2025-03-26";
        const clientName = String(params?.clientInfo?.name || "");
        const hasUiExt = Boolean(params?.capabilities?.extensions?.["io.modelcontextprotocol/ui"]);
        clientSupportsMcpApps = hasUiExt || /antigravity/i.test(clientName);
        return send({ jsonrpc: "2.0", id, result: { protocolVersion: ver, capabilities: { tools: {}, resources: {} }, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION } } });
      }
      if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
      if (method === "resources/list") {
        return send({ jsonrpc: "2.0", id, result: { resources: [{ uri: APP_URI, name: "Swarm² Dashboard", description: "Native Swarm² Overview, Feishu-style Board & Thread Drawer, Workers Execution Stream, and Utility Drawer.", mimeType: APP_MIME_TYPE, _meta: { ui: { prefersBorder: false } } }] } });
      }
      if (method === "resources/read") {
        if (params?.uri !== APP_URI) return send({ jsonrpc: "2.0", id, error: { code: -32002, message: `Resource not found: ${params?.uri}` } });
        return send({ jsonrpc: "2.0", id, result: { contents: [{ uri: APP_URI, mimeType: APP_MIME_TYPE, text: loadDashboardHtml(), _meta: { ui: { prefersBorder: false } } }] } });
      }
      if (method === "tools/list") {
        const tools = clientSupportsMcpApps === false ? MODEL_TOOLS : TOOLS;
        return send({ jsonrpc: "2.0", id, result: { tools } });
      }
      if (method === "tools/call") {
        try {
          const rawMeta = (params?._meta && typeof params._meta === "object")
            ? params._meta
            : (msg?._meta && typeof msg._meta === "object")
              ? msg._meta
              : null;
          const hostConversationId = extractHostConversationId(rawMeta);
          const hostRootConversationId = extractHostRootConversationId(rawMeta);
          const hostMetaKeys = rawMeta ? Object.keys(rawMeta) : [];
          const raw = await executeToolTracked(runtime, params?.name, params?.arguments || {}, {
            hostConversationId,
            hostRootConversationId,
            hostMetaKeys,
            clientSupportsMcpApps,
            ensureWebUi,
          });
          const result = { content: [{ type: "text", text: typeof raw === "string" ? raw : raw.text }], isError: false };
          if (raw && typeof raw === "object" && raw.structuredContent !== undefined) result.structuredContent = raw.structuredContent;
          return send({ jsonrpc: "2.0", id, result });
        } catch (err) {
          return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error: ${err?.message || String(err)}` }], isError: true } });
        }
      }
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (err) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: err?.message || String(err) } });
    }
  };

  const dispatch = (msg) => { pending++; Promise.resolve(handleMessage(msg)).catch(() => {}).finally(() => { pending--; maybeExit(); }); };

  const drainBuffer = () => {
    while (buf.length > 0) {
      if (/^Content-Length:/i.test(buf.subarray(0, Math.min(buf.length, 64)).toString("utf8"))) {
        useContentLength = true;
        const headerEnd = buf.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const m = buf.subarray(0, headerEnd).toString("utf8").match(/Content-Length:\s*(\d+)/i);
        if (!m) { buf = buf.subarray(headerEnd + 4); continue; }
        const len = Number.parseInt(m[1], 10), start = headerEnd + 4;
        if (buf.length < start + len) return;
        const body = buf.subarray(start, start + len).toString("utf8");
        buf = buf.subarray(start + len);
        try { dispatch(JSON.parse(body)); } catch {}
      } else {
        const nl = buf.indexOf("\n");
        if (nl === -1) return;
        const line = buf.subarray(0, nl).toString("utf8").trim();
        buf = buf.subarray(nl + 1);
        if (line) try { dispatch(JSON.parse(line)); } catch {}
      }
    }
  };

  process.stdin.on("data", (chunk) => { buf = Buffer.concat([buf, chunk]); drainBuffer(); });
  process.stdin.on("end", () => { stdinEnded = true; maybeExit(); });
  process.stdout.on("error", () => void shutdown(true));
  process.on("SIGTERM", () => void shutdown(true));
  process.on("SIGINT", () => void shutdown(true));
  return runtime;
}

async function runCli(dataDir, argv) {
  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(
      [
        `${SERVER_NAME} v${SERVER_VERSION} CLI`,
        "Usage:",
        "  node server/mcp-server.mjs [--data-dir <dir>] --cli <tool> [<json> | --stdin | --file <path>]",
        "  node server/mcp-server.mjs --cli discover",
        "  node server/mcp-server.mjs --cli status ['{\"listAll\":true}']",
        "  node server/mcp-server.mjs --cli tier pro200",
        "  node server/mcp-server.mjs --cli concurrency 16",
        "  node server/mcp-server.mjs --cli concurrency auto",
        "  node server/mcp-server.mjs --cli rules '{\"action\":\"get\"}'",
        "  node server/mcp-server.mjs --cli telemetry '{\"days\":7}'",
        "  node server/mcp-server.mjs --cli swarm2_wait '{\"mode\":\"all_done\",\"since\":0,\"timeoutSec\":300}'",
      ].join("\n")
    );
    return;
  }
  const rest = argv.slice(1);
  let parsed = {};
  if (rest[0] === "--stdin") { const raw = fs.readFileSync(0, "utf8").trim(); parsed = raw ? JSON.parse(raw) : {}; }
  else if (rest[0] === "--file" && rest[1]) parsed = JSON.parse(fs.readFileSync(path.resolve(rest[1]), "utf8"));
  else if ((cmd === "tier" || cmd === "set_tier") && rest.length === 1 && !rest[0].trimStart().startsWith("{")) parsed = { tier: rest[0] };
  else if ((cmd === "concurrency" || cmd === "set_concurrency") && rest.length === 1 && !rest[0].trimStart().startsWith("{")) {
    const val = rest[0].trim().toLowerCase();
    parsed = ["auto", "tier", "default", "reset", "null"].includes(val) ? { reset: true } : { maxConcurrent: Number.parseInt(val, 10) };
  } else if (rest[0]) parsed = JSON.parse(rest.join(" "));

  const runtime = new SwarmRuntime(dataDir, { cliMode: true });
  try {
    let toolName = cmd;
    let toolArgs = parsed;
    if (cmd === "tier" || cmd === "set_tier") { toolName = "swarm2_session"; toolArgs = { action: "tier", tier: parsed.tier }; }
    else if (cmd === "concurrency" || cmd === "set_concurrency") { toolName = "swarm2_session"; toolArgs = { action: "concurrency", ...parsed }; }
    else if (cmd === "status") { toolName = "swarm2_session"; toolArgs = { action: "status", ...parsed }; }
    else if (cmd === "discover") { toolName = "swarm2_session"; toolArgs = { action: "discover", ...parsed }; }
    else if (cmd === "models") { toolName = "swarm2_session"; toolArgs = { action: "models", ...parsed }; }
    else if (cmd === "rules") { toolName = "swarm2_rules"; toolArgs = { action: "get", ...parsed }; }
    else if (cmd === "telemetry") { toolName = "swarm2_telemetry"; toolArgs = { action: "summary", ...parsed }; }
    else if (cmd === "compact_logs") { toolName = "swarm2_telemetry"; toolArgs = { action: "compact", ...parsed }; }
    const out = await executeToolTracked(runtime, toolName, toolArgs, { allowLongWait: true });
    console.log(typeof out === "string" ? out : out.text);
  } finally {
    await runtime.close();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
if (isMain) {
  const rawArgs = process.argv.slice(2);
  const dataDir = resolveDataDir(parseDataDirArg(rawArgs));
  const cliIdx = rawArgs.indexOf("--cli");
  if (cliIdx !== -1) {
    runCli(dataDir, rawArgs.slice(cliIdx + 1)).catch((err) => { console.error(`Error: ${err?.message || String(err)}`); process.exit(1); });
  } else startMcpServer(dataDir);
}
