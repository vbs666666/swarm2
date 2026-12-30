import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ArtifactStore } from "./artifacts.mjs";
import { BoardBridge } from "./board-bridge.mjs";
import { BoardStore, validateChannel, validateName } from "./board.mjs";
import {
  AppServerClient,
  classifyTurnError,
  isRoutingGroupModel,
  listLocalModels,
  normalizeModelSelection,
  resolvePureMode,
  runPureExecTurn,
  toSandboxPolicy,
} from "./engines/codex-driver.mjs";
import { AgyDriver } from "./engines/agy-driver.mjs";
import { ClaudeDriver } from "./engines/claude-driver.mjs";
import { CustomCliDriver } from "./engines/custom-driver.mjs";
import { DshDriver } from "./engines/dsh-driver.mjs";
import { GeminiDriver } from "./engines/gemini-driver.mjs";
import { OpenCodeDriver } from "./engines/opencode-driver.mjs";
import {
  defaultEffortForEngine,
  deleteCustomHarness,
  detectEngines,
  EFFORT_LEVELS,
  ENGINE_META,
  ENGINE_SANDBOX_MODEL,
  ENGINES,
  normalizeEngine,
  registerBuiltins,
  removeHarness,
  upsertCustomHarness,
  upsertHarnessOverride,
} from "./engines/index.mjs";
import {
  isFileWithinOwnedPaths,
  isPathSubset,
  normalizeOwnedPaths,
} from "./path-lock.mjs";
import {
  DEFAULT_POLICY,
  enforcePolicy,
  getGlobalPolicy,
  normalizePolicy,
  resolveEffectivePolicy,
  SANDBOX_RANK as POLICY_SANDBOX_RANK,
  setGlobalPolicy,
} from "./policy.mjs";
import {
  getMaxConcurrentConfig,
  getQuotaTierConfig,
  MAX_CONCURRENT_LIMIT,
  setMaxConcurrent,
  setQuotaTier,
} from "./quota-tiers.mjs";
import { getCustomRules } from "./rules.mjs";
import { CrossProcessSlotPool } from "./slot-lock.mjs";
import { recordRuntimeTurnTelemetry } from "./telemetry.mjs";
import {
  createWorktree,
  getGitCheckoutIdentity,
  integrateWorktrees,
  isWriteSandbox,
  mergeCheck,
  removeWorktree,
  resolveCanonicalPath,
} from "./worktree.mjs";

export const SANDBOX_RANK = POLICY_SANDBOX_RANK;
const RETRY_CAPS_MS = [3_000, 8_000, 18_000, 36_000, 72_000, 144_000];
const DEFAULT_SPILL_CHARS = 4_000;
const SPILL_PREVIEW_CHARS = 600;
const ENGINE_ROUTING_RULE_RE = /\b(?:agy|antigravity|codex|claude|dsh|deepseek|gemini|opencode|engine|harness|routing|onboarding|canSpawn|ownedPaths)\b|路由|冷启动|初始化|派活/i;
const STARTUP_RITUAL_RE = /\bRTK\.md\b|mem-search|claude-mem/i;
const INTERACTIVE_CMD_RE = /\bpython3?\b[^\n]*\s-i\b|for\s+\w+\s+in\s+sys\.stdin\b|\bstty\s+-echo\b/i;
const RESUME_RETRY_PROMPT =
  "[System Auto-Retry] Your previous turn was interrupted by a transient upstream error. " +
  "Continue from current workspace state and finish your assignment without repeating completed work.";

const nowIso = () => new Date().toISOString();
const workerKey = (swarmId, name) => `${swarmId}:${name}`;
const defaultCh = (session, m) => m?.channels?.find((c) => c !== "main" && session?.channels?.[c] && !session.channels[c].archived) || "main";
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const envInt = (name, fallback, min = 0, max = Infinity) => {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isInteger(n) && n >= min ? Math.min(n, max) : fallback;
};

function hasEngineRoutingRule(rules) {
  const raw = Array.isArray(rules?.items) && rules.items.length
    ? rules.items.map((it) => it.text).join("\n")
    : String(rules?.body || "").replace(/^#+\s.*$/gm, "");
  return ENGINE_ROUTING_RULE_RE.test(raw.replace(/\bswarm2\b/gi, ""));
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

function formatPosts(posts) {
  return posts.map((p) => {
    const threadTag = p.replyTo ? ` replyTo=#${p.replyTo}` : p.rootSeq ? ` thread=#${p.rootSeq}` : "";
    const silentTag = p.silent ? " (silent)" : "";
    return `#${p.seq} [#${p.channel}${threadTag}] @${p.agent}${silentTag}: ${p.text}`;
  }).join("\n\n");
}

function isWildcardOwned(paths) {
  return !Array.isArray(paths) || paths.length === 0 || paths.includes("*");
}

function retryDelayMs(attempt) {
  const base = envInt("SWARM2_RETRY_BASE_MS", -1, 0);
  if (base >= 0) return base * attempt;
  const cap = RETRY_CAPS_MS[Math.min(attempt - 1, RETRY_CAPS_MS.length - 1)];
  return 1_000 + Math.floor(Math.random() * Math.max(1, cap - 1_000));
}

function abortableSleep(ms, signal) {
  if (!ms || ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); };
    const t = setTimeout(done, ms);
    t.unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
}

function backendFor(engine, pure) {
  if (engine === "agy") return pure ? "agy-pure" : "agy-stream";
  if (engine === "dsh") return pure ? "dsh-pure" : "dsh-headless";
  if (engine === "claude") return pure ? "claude-pure" : "claude-stream";
  if (engine === "gemini") return pure ? "gemini-pure" : "gemini-stream";
  if (engine === "opencode") return pure ? "opencode-pure" : "opencode-json";
  if (engine === "codex") return pure ? "exec" : "app-server";
  return "custom-cli";
}

function makeSpillPreview(text, maxChars = SPILL_PREVIEW_CHARS) {
  const trimmed = String(text || "").replace(/\r\n/g, "\n").trim();
  if (trimmed.length <= maxChars) return trimmed;
  const slice = trimmed.slice(0, maxChars);
  const lastBreak = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "));
  return `${(lastBreak > maxChars * 0.6 ? slice.slice(0, lastBreak) : slice).trimEnd()}…`;
}

function summarizeBriefForPlan(brief) {
  const lines = String(brief || "").replace(/\r\n/g, "\n").split("\n");
  const first = lines.find((l) => l.trim()) || "";
  const cleaned = first
    .replace(/^[#>*\-\s]+/, "")
    .replace(/[`*]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 120 ? `${cleaned.slice(0, 117).trimEnd()}...` : cleaned;
}

const S = { type: "string" }, B = { type: "boolean" };
const I = (minimum, maximum) => ({ type: "integer", minimum, ...(maximum ? { maximum } : {}) });
const fnTool = (name, description, properties, required) => ({
  type: "function", name, description, inputSchema: { type: "object", properties, ...(required ? { required } : {}) },
});

const TOOL_POST_MESSAGE = fnTool(
  "post_message",
  "Post to the Feishu-style Swarm² board. Use replyTo to stay in a sub-topic thread, or silent=true to record a note without waking anyone. Prefix completion posts with [done].",
  { text: S, channel: S, replyTo: I(1), silent: B },
  ["text"]
);

const TOOL_READ_BOARD = fnTool(
  "read_board",
  "Read board messages oldest-first (since, seqs, channel, threadRoot, topLevelOnly, limit), or set status=true for the live member table.",
  {
    since: I(0),
    seqs: { type: "array", items: I(1) },
    limit: I(1, 200),
    channel: S,
    threadRoot: I(1),
    topLevelOnly: B,
    status: B,
  }
);

const TOOL_ARTIFACT = fnTool(
  "artifact",
  "Store or retrieve large shared artifacts (put/get/list) to keep board messages concise.",
  {
    action: { type: "string", enum: ["put", "get", "list"] },
    id: S,
    title: S,
    content: S,
    mimeType: S,
    maxChars: I(1),
  },
  ["action"]
);

const TOOL_SPAWN_HELPER = fnTool(
  "spawn_helper",
  "Delegate subtask(s) to helper worker(s) within your sandbox, network, and ownedPaths permissions. Child canSpawn is forced to false.",
  {
    name: S,
    brief: S,
    engine: S,
    n: I(1, MAX_CONCURRENT_LIMIT),
    tasks: { type: "array", items: S, minItems: 1, maxItems: MAX_CONCURRENT_LIMIT },
    sandbox: { type: "string", enum: Object.keys(SANDBOX_RANK) },
    network: B,
    ownedPaths: { type: "array", items: S },
    collab: B,
    pure: B,
    model: S,
    effort: { type: "string", enum: [...EFFORT_LEVELS] },
    channels: { type: "array", items: S },
    workspace: { type: "string", enum: ["shared", "worktree"] },
  },
  ["name", "brief"]
);

const TOOL_SPAWN_DSH = fnTool(
  "spawn_dsh",
  "Delegate deterministic subtask(s) to DSH helper worker(s). Child engine is forced to 'dsh', canSpawn is forced to false, sandbox/network cannot exceed yours, and writer ownedPaths must stay within your ownedPaths.",
  {
    name: S,
    brief: S,
    n: I(1, MAX_CONCURRENT_LIMIT),
    tasks: { type: "array", items: S, minItems: 1, maxItems: MAX_CONCURRENT_LIMIT },
    sandbox: { type: "string", enum: Object.keys(SANDBOX_RANK) },
    network: B,
    ownedPaths: { type: "array", items: S },
    collab: B,
    pure: B,
    model: S,
    effort: { type: "string", enum: [...EFFORT_LEVELS] },
    channels: { type: "array", items: S },
    workspace: { type: "string", enum: ["shared", "worktree"] },
  },
  ["name", "brief"]
);

const TOOL_MANAGE_HELPERS = fnTool(
  "manage_helpers",
  "Inspect, interrupt, or permanently kill helper worker(s) you spawned.",
  {
    action: { type: "string", enum: ["status", "interrupt", "kill"] },
    name: S,
  },
  ["action"]
);

export function buildCodexWorkerTools({ collab = true, canSpawn = false } = {}) {
  const tools = [];
  if (collab) {
    tools.push(TOOL_POST_MESSAGE, TOOL_READ_BOARD);
  }
  tools.push(TOOL_ARTIFACT);
  if (canSpawn) {
    tools.push(TOOL_SPAWN_HELPER, TOOL_SPAWN_DSH, TOOL_MANAGE_HELPERS);
  }
  return tools;
}

function buildWorkerInstructions(session, m, opts = {}) {
  const adder = m.addedBy || "coordinator";
  const engine = m.engine || "codex";
  const eLabel = ENGINE_META[engine]?.label || engine;
  const networkEnabled = Boolean(m.network);
  const netLabel = networkEnabled ? "enabled" : "disabled";
  const detachedFull = m.sandbox === "danger-full-access" && Array.isArray(m.ownedPaths) && m.ownedPaths.length === 0;
  const scopeText = detachedFull
    ? "ownedPaths: [] (no local write lock; remote/external ops)"
    : isWriteSandbox(m.sandbox)
      ? (isWildcardOwned(m.ownedPaths) ? "ownedPaths: [*] (full exclusive checkout lock)" : `ownedPaths: [${m.ownedPaths.join(", ")}] (edit ONLY files inside these paths)`)
      : "ownedPaths: [] (read-only)";
  const ws = m.workspace?.mode === "worktree"
    ? `Manual Git worktree: ${m.workspace.actualCwd} (branch: ${m.workspace.branch || "detached"}, base: ${(m.workspace.baseCommit || "").slice(0, 8)}).`
    : `Shared workspace: ${m.workspace?.actualCwd || session.meta.cwd} | ${scopeText}.`;

  if (m.pure || !m.collab || engine === "agy") {
    const toolNote = (engine === "codex" || m.canSpawn)
      ? `Tools: \`artifact\` (put/get/list)${m.canSpawn ? ", `spawn_helper`, `spawn_dsh` (delegate helpers within your sandbox/network/ownedPaths), `manage_helpers` (status/interrupt/kill)" : ""}. No board bridge.`
      : "No board bridge (fast standalone execution). Your final answer will be returned directly (and auto-spilled to an artifact if large).";
    return `You are @${m.name}, a ${m.pure ? "pure zero-memory " : "non-collab "}${eLabel} worker in Swarm² "${session.meta.title}". Added by: @${adder} | Sandbox: ${m.sandbox} | Network: ${netLabel}
${ws}
${toolNote}
- Start immediately; skip redundant startup rituals. Never run interactive stdin loops, REPLs, python3 -i, for line in sys.stdin, stty, or pagers; use one-shot commands only.
- Deliver a complete, evidence-backed final answer citing exact file paths, commands run, and results.`;
  }

  const toolNames = engine === "codex"
    ? `Tools: \`post_message\`, \`read_board\`, \`artifact\` (put/get/list)${m.canSpawn ? ", `spawn_helper`, `spawn_dsh`, `manage_helpers`" : ""}.`
    : `MCP tools: \`post_message\`, \`read_board\`, \`artifact\` (put/get/list)${m.canSpawn ? ", `spawn_helper`, `spawn_dsh`, `manage_helpers`" : ""}.`;
  const spawnNote = m.canSpawn
    ? "\n- You may delegate subtasks to helper workers via `spawn_helper` (or `spawn_dsh` for deterministic DSH helpers). Keep their sandbox, `network`, and `ownedPaths` inside yours, and `kill` finished helpers before reporting done."
    : "";
  const base = `You are @${m.name}, a ${eLabel} worker in Swarm² "${session.meta.title}". Added by: @${adder} | Sandbox: ${m.sandbox} | Network: ${netLabel} | Channels: ${(m.channels || ["main"]).map((c) => `#${c}`).join(", ")}
${ws}
${toolNames}${spawnNote}
- Start immediately; never post greetings and skip redundant startup rituals. Never run interactive stdin loops, REPLs, python3 -i, for line in sys.stdin, stty, or pagers; use one-shot commands only.
- Keep board posts concise. Put large reports, diffs, or logs in \`artifact(action:"put")\` and link \`artifact://<id>\`.
- Use \`replyTo\` to stay inside a sub-topic thread and \`silent: true\` for context notes that should not wake anyone.
- Tag ONLY the next peer (@peer) or @${adder} via \`post_message\`; prefix completion posts with \`[done]\`, then END your turn.
- Ending your turn parks you at zero cost until woken again; never poll \`read_board\`. Cite posts by \`#seq\`.`;

  let workerRules = "";
  try {
    ({ workerRules } = getCustomRules({ rulesFile: opts.rulesFile }));
  } catch {}
  return workerRules ? `${base}\n\n## Custom Worker Rules (from AGENTS.local.md)\n${workerRules}` : base;
}

export class SwarmRuntime {
  constructor(dataDir, opts = {}) {
    this.dataDir = path.resolve(dataDir);
    this.cliMode = Boolean(opts.cliMode);
    this.rulesFile = opts.rulesFile ? path.resolve(opts.rulesFile) : null;
    this.board = new BoardStore(this.dataDir, { normalizeOnLoad: !this.cliMode });
    this.artifacts = new ArtifactStore(this.board);
    this.slots = new CrossProcessSlotPool(this.dataDir);
    this.appServer = opts.appServer || new AppServerClient({
      codexBin: opts.codexBin,
      codexHome: opts.codexHome,
      onToolCall: (p) => this._handleDynamicToolCall(p),
    });
    if (opts.appServer && !opts.appServer.onToolCall) {
      this.appServer.onToolCall = (p) => this._handleDynamicToolCall(p);
    }
    this.bridge = new BoardBridge({
      onToolCall: (req) => this._handleWorkerToolCall(req.swarmId, req.workerName, req.tool, req.arguments),
    });
    this.drivers = {
      agy: opts.agyDriver || opts.drivers?.agy || new AgyDriver({ agyBin: opts.agyBin }),
      dsh: opts.dshDriver || opts.drivers?.dsh || new DshDriver({ dshBin: opts.dshBin }),
      claude: opts.claudeDriver || opts.drivers?.claude || new ClaudeDriver({ claudeBin: opts.claudeBin }),
      gemini: opts.geminiDriver || opts.drivers?.gemini || new GeminiDriver({ geminiBin: opts.geminiBin }),
      opencode: opts.opencodeDriver || opts.drivers?.opencode || new OpenCodeDriver({ opencodeBin: opts.opencodeBin }),
      custom: opts.customDriver || opts.drivers?.custom || new CustomCliDriver(),
    };
    this.dshDriver = this.drivers.dsh;
    this.binOverrides = {
      agyBin: opts.agyBin || null,
      codexBin: opts.codexBin || null,
      claudeBin: opts.claudeBin || null,
      dshBin: opts.dshBin || null,
      geminiBin: opts.geminiBin || null,
      opencodeBin: opts.opencodeBin || null,
    };
    Object.assign(this, {
      threadIndex: new Map(),
      workers: new Map(),
      coordWaiters: new Map(),
      stallState: new Map(),
      stallTimers: new Map(),
      closed: false,
      _cachedCodexModels: null,
      _fetchedCatalog: {},
      _enginesCache: null,
      _lastRouting: null,
    });
    this._loadModelCache();
    for (const s of this.board.sessions.values()) {
      for (const m of Object.values(s.members)) {
        if (m.threadId) this.threadIndex.set(m.threadId, { swarmId: s.swarmId, name: m.name });
      }
    }
    this._bindEvents();
  }

  _ws(swarmId, name) {
    const key = workerKey(swarmId, name);
    let ws = this.workers.get(key);
    if (!ws) {
      ws = {
        active: null,
        wakeups: new Set(),
        pendingWakeMeta: [],
        initialPrompt: null,
        initialReplyContext: null,
        queuedAt: null,
        loop: null,
        abort: null,
        modelReset: false,
      };
      this.workers.set(key, ws);
    }
    return ws;
  }

  _live(session) {
    return Object.values(session.members).filter((m) => m.role !== "coordinator" && !m.killed);
  }

  _activeFor(tid) {
    const r = this.threadIndex.get(tid);
    return r ? (this.workers.get(workerKey(r.swarmId, r.name))?.active || null) : null;
  }

  _memberOf(a) {
    return a ? this.board.sessions.get(a.swarmId)?.members[a.name] : null;
  }

  _normModel(model) {
    return normalizeModelSelection(model, { codexHome: this.appServer.codexHome });
  }

  _localModels() {
    return listLocalModels({ codexHome: this.appServer.codexHome });
  }

  _bindEvents() {
    this.board.on("post", ({ swarmId, post }) => {
      if (this.cliMode) return;
      if (post.kind !== "stall") this._ensureStallTimer(swarmId);
      if (post.kind !== "brief") this._routePost(swarmId, post);
    });
    const listeners = {
      "item/agentMessage/delta": (p) => {
        const a = this._activeFor(p?.threadId);
        if (!a) return;
        const now = nowIso();
        if (!a.firstProgressAt) a.firstProgressAt = now;
        const id = p.itemId || "_default";
        const next = (a.deltas.get(id) || "") + (p.delta || "");
        a.deltas.set(id, next);
        a.lastItemId = id;
        const line = next.trim().split(/\r?\n/).at(-1)?.slice(0, 110);
        const m = this._memberOf(a);
        if (m) {
          if (line) m.lastActivity = line;
          m.lastProgressAt = now;
        }
      },
      "item/started": (p) => this._onItemEvent(this._activeFor(p?.threadId), "started", p?.item),
      "item/completed": (p) => this._onItemEvent(this._activeFor(p?.threadId), "completed", p?.item),
      "thread/tokenUsage/updated": (p) => {
        const ref = this.threadIndex.get(p?.threadId);
        const t = p?.tokenUsage?.total;
        if (!ref || !t) return;
        const a = this._activeFor(p?.threadId);
        if (a) a.turnUsage = t;
        this.board.updateMember(ref.swarmId, ref.name, { usage: t, usageReported: true, usageComplete: true });
      },
      error: (p) => {
        const a = this._activeFor(p?.threadId);
        if (!a || !p?.willRetry) return;
        const msg = p?.error?.message || "Reconnecting...";
        const m = this._memberOf(a);
        if (m) m.lastActivity = msg.slice(0, 110);
        this.board.appendTranscript(a.swarmId, a.name, { type: "retry", code: "internal_retry", message: msg });
      },
      "turn/completed": (p) => this._activeFor(p?.threadId)?.finish({ status: p?.turn?.status || "completed", error: p?.turn?.error || null }),
      exit: ({ reason }) => {
        const error = { message: `codex app-server disconnected (${reason})`, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } };
        for (const ws of this.workers.values()) ws.active?.finish({ status: "failed", error });
      },
    };
    for (const [ev, fn] of Object.entries(listeners)) this.appServer.on(ev, fn);
  }

  _driverFor(engine) {
    if (engine === "codex") return null;
    return this.drivers[engine] || this.drivers.custom;
  }

  _normalizeEngine(raw, fallback = "codex") {
    return normalizeEngine(raw, fallback, { dataDir: this.dataDir });
  }

  setTitle({ swarmId, contextId = null, title, cwd, newSwarm = false, quotaTier, defaultEngine, defaultModel, defaultEffort, defaultPure, planPath, policy }) {
    assert(typeof title === "string" && title.trim(), "title is required.");
    assert(!defaultEffort || EFFORT_LEVELS.has(defaultEffort), `Invalid defaultEffort "${defaultEffort}".`);
    assert(defaultPure === undefined || typeof defaultPure === "boolean", "defaultPure must be a boolean.");
    const normEngine = defaultEngine !== undefined ? this._normalizeEngine(defaultEngine) : undefined;
    const activeId = !swarmId && !newSwarm ? this.board.getActiveSwarmId(contextId) : null;
    const active = activeId ? this.board.sessions.get(activeId) : null;
    const existing = (!newSwarm && swarmId) ? this.board.sessions.get(swarmId) : active;
    const createNew = Boolean(newSwarm) || Boolean(active && cwd && path.resolve(cwd) !== path.resolve(active.meta.cwd));
    const effectiveDefaultEngine = normEngine ?? (createNew ? null : existing?.meta?.defaultEngine) ?? "codex";
    const engineChanged = normEngine !== undefined && normEngine !== (existing?.meta?.defaultEngine ?? "codex");
    const nextDefaultEffort = defaultEffort !== undefined
      ? defaultEffort
      : (!existing || createNew || engineChanged)
        ? defaultEffortForEngine(effectiveDefaultEngine)
        : undefined;
    const model = defaultModel !== undefined
      ? (effectiveDefaultEngine === "codex" ? this._normModel(defaultModel) : (defaultModel ? String(defaultModel).trim() : null))
      : undefined;
    const normPolicy = policy !== undefined
      ? (policy === null ? null : normalizePolicy(policy, getGlobalPolicy(this.dataDir)))
      : undefined;
    return this.board.createOrRenameSwarm({
      swarmId,
      contextId,
      title,
      cwd,
      newSwarm: createNew,
      quotaTier,
      ...(normEngine !== undefined ? { defaultEngine: normEngine } : {}),
      defaultModel: model,
      ...(nextDefaultEffort !== undefined ? { defaultEffort: nextDefaultEffort } : {}),
      ...(defaultPure !== undefined ? { defaultPure } : {}),
      ...(normPolicy !== undefined ? { policy: normPolicy } : {}),
      planPath,
    }).meta;
  }

  updateSwarmConfig(swarmId, { title, defaultEngine, defaultModel, defaultEffort, defaultPure, policy, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    assert(defaultEffort === undefined || defaultEffort === null || EFFORT_LEVELS.has(defaultEffort), `Invalid defaultEffort "${defaultEffort}".`);
    assert(defaultPure === undefined || typeof defaultPure === "boolean", "defaultPure must be a boolean.");
    const patch = {};
    if (typeof title === "string" && title.trim()) patch.title = title.trim();
    if (defaultEngine !== undefined) {
      patch.defaultEngine = this._normalizeEngine(defaultEngine);
    }
    const effectiveEngine = patch.defaultEngine || session.meta.defaultEngine || "codex";
    if (defaultModel !== undefined) {
      patch.defaultModel = defaultModel
        ? (effectiveEngine === "codex" ? this._normModel(defaultModel) : String(defaultModel).trim())
        : null;
    }
    if (defaultEffort !== undefined) patch.defaultEffort = defaultEffort || defaultEffortForEngine(effectiveEngine);
    if (defaultPure !== undefined) patch.defaultPure = Boolean(defaultPure);
    if (policy !== undefined) {
      patch.policy = policy === null ? null : normalizePolicy(policy, getGlobalPolicy(this.dataDir));
    }
    return this.board.updateSwarmMeta(session.swarmId, patch);
  }

  getPolicy(swarmId = null, { contextId = null } = {}) {
    const globalPolicy = getGlobalPolicy(this.dataDir);
    if (!swarmId && !contextId) {
      return { globalPolicy, swarmPolicy: null, effectivePolicy: globalPolicy };
    }
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const swarmPolicy = session.meta.policy || null;
    return {
      swarmId: session.swarmId,
      globalPolicy,
      swarmPolicy,
      effectivePolicy: resolveEffectivePolicy(this.dataDir, swarmPolicy),
    };
  }

  updatePolicy({ scope = "global", swarmId = null, contextId = null, policy } = {}) {
    if (scope === "swarm") {
      const session = this.board.resolveSwarm(swarmId, { contextId });
      const next = policy === null ? null : normalizePolicy(policy, getGlobalPolicy(this.dataDir));
      this.board.updateSwarmMeta(session.swarmId, { policy: next });
      return this.getPolicy(session.swarmId);
    }
    const saved = setGlobalPolicy(this.dataDir, policy || {});
    return { globalPolicy: saved, swarmPolicy: null, effectivePolicy: saved };
  }

  updateHarness(id, patch = {}) {
    const saved = upsertHarnessOverride(this.dataDir, id, patch);
    this._enginesCache = null;
    const key = String(id || "").trim().toLowerCase();
    if (patch.bin !== undefined && this.drivers[key] && key !== "custom" && ENGINE_META[key]) {
      const nextBin = this.getEngines({ fresh: true })[key]?.bin || this.drivers[key].bin;
      if (nextBin !== this.drivers[key].bin && key === "agy") this.drivers[key]._cachedModels = null;
      this.drivers[key].bin = nextBin;
    }
    const engines = this.getEngines({ fresh: true });
    return { id: key, override: saved, engines, models: this.getCachedModels() };
  }

  addCustomHarness(spec) {
    const saved = upsertCustomHarness(this.dataDir, spec);
    this._enginesCache = null;
    const engines = this.getEngines({ fresh: true });
    return { harness: saved, engines, models: this.getCachedModels() };
  }

  deleteCustomHarness(id) {
    const res = deleteCustomHarness(this.dataDir, id);
    this._enginesCache = null;
    const engines = this.getEngines({ fresh: true });
    return { ...res, engines, models: this.getCachedModels() };
  }

  removeHarness(id) {
    const res = removeHarness(this.dataDir, id);
    this._enginesCache = null;
    const engines = this.getEngines({ fresh: true });
    return { ...res, engines, models: this.getCachedModels() };
  }

  _modelCachePath() {
    return path.join(this.dataDir, "model-cache.json");
  }

  _loadModelCache() {
    if (!this.dataDir) return;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this._modelCachePath(), "utf8"));
    } catch {
      return;
    }
    const catalogs = parsed && typeof parsed.catalogs === "object" && !Array.isArray(parsed.catalogs)
      ? parsed.catalogs
      : null;
    if (!catalogs) return;
    for (const [id, list] of Object.entries(catalogs)) {
      if (Array.isArray(list) && list.length > 0) this._fetchedCatalog[id] = list;
    }
    if (Array.isArray(this._fetchedCatalog.agy) && this._fetchedCatalog.agy.length > 0 && this.drivers?.agy) {
      this.drivers.agy._cachedModels = this._fetchedCatalog.agy;
    }
    if (Array.isArray(this._fetchedCatalog.codex) && this._fetchedCatalog.codex.length > 0) {
      this._cachedCodexModels = this._fetchedCatalog.codex;
    }
  }

  _saveModelCache() {
    if (!this.dataDir) return;
    const file = this._modelCachePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    const payload = {
      schemaVersion: 1,
      catalogs: this._fetchedCatalog,
      updatedAt: new Date().toISOString(),
    };
    try {
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  _filterCatalogByHidden(id, list, engines = null) {
    if (!Array.isArray(list)) return [];
    const em = (engines || this.getEngines())[id];
    const hidden = new Set(Array.isArray(em?.hiddenModels) ? em.hiddenModels.map((s) => String(s || "").trim()).filter(Boolean) : []);
    if (!hidden.size) return [...list];
    return list.filter((m) => {
      const slug = typeof m === "string" ? m.trim() : String(m?.slug || m?.id || "").trim();
      return slug && !hidden.has(slug);
    });
  }

  getFetchedModels() {
    const engines = this.getEngines();
    const out = {};
    for (const [id, list] of Object.entries(this._fetchedCatalog)) {
      out[id] = this._filterCatalogByHidden(id, list, engines);
    }
    return out;
  }

  async fetchModelsForHarness(id, { timeoutMs = 25_000 } = {}) {
    const key = this._normalizeEngine(id);
    const engines = this.getEngines({ fresh: true });
    const em = engines[key];
    let rawModels = [];
    if (key === "agy") {
      const driver = this.drivers.agy;
      if (driver && typeof driver.refreshModels === "function") {
        driver.bin = em?.bin || driver.bin;
        rawModels = await driver.refreshModels({ timeoutMs, env: em?.env }).catch(() => []);
      }
      if (!rawModels.length) {
        const existing = Array.isArray(this._fetchedCatalog.agy) && this._fetchedCatalog.agy.length > 0
          ? this._filterCatalogByHidden("agy", this._fetchedCatalog.agy, engines)
          : [];
        return { id: key, catalog: existing, fetchedModels: this.getFetchedModels(), engines, models: this.getCachedModels() };
      }
    } else if (key === "codex") {
      const localModels = Array.isArray(this._localModels()?.models) ? this._localModels().models : [];
      let rpcModels = [];
      try {
        const res = await withTimeout(this.appServer.listModels({ all: true }), Math.min(timeoutMs, 6_000), "codex listModels");
        rpcModels = Array.isArray(res?.models) ? res.models : [];
      } catch {}
      const bySlug = new Map();
      const put = (m) => {
        const slug = typeof m === "string" ? m.trim() : String(m?.slug || m?.id || "").trim();
        if (!slug) return;
        const prev = bySlug.get(slug);
        const curEff = Array.isArray(m?.reasoningLevels) ? m.reasoningLevels : (Array.isArray(m?.supportedReasoningEfforts) ? m.supportedReasoningEfforts : []);
        const prevEff = Array.isArray(prev?.reasoningLevels) ? prev.reasoningLevels : (Array.isArray(prev?.supportedReasoningEfforts) ? prev.supportedReasoningEfforts : []);
        if (!prev || curEff.length > prevEff.length) bySlug.set(slug, m);
      };
      localModels.forEach(put);
      rpcModels.forEach(put);
      rawModels = [...bySlug.values()];
      if (rawModels.length) this._cachedCodexModels = rawModels;
    } else {
      const driver = this._driverFor(key);
      const listed = driver.listModels({
        all: true,
        extraModels: em?.extraModels || [],
        hiddenModels: em?.hiddenModels || [],
        defaultModelOverride: em?.defaultModel || null,
        spec: em?.customSpec || null,
      });
      rawModels = Array.isArray(listed?.models) ? listed.models : [];
    }

    const seen = new Set();
    const fullCatalog = [];
    for (const m of rawModels) {
      const slug = typeof m === "string" ? m.trim() : String(m?.slug || m?.id || "").trim();
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      fullCatalog.push(typeof m === "string"
        ? { slug, name: slug, displayName: slug, reasoningLevels: [] }
        : {
            slug,
            name: m.name || m.displayName || slug,
            displayName: m.displayName || m.name || slug,
            reasoningLevels: Array.isArray(m.reasoningLevels)
              ? m.reasoningLevels
              : (Array.isArray(m.supportedReasoningEfforts)
                  ? m.supportedReasoningEfforts.map((r) => (typeof r === "string" ? r : r?.reasoningEffort || r?.effort)).filter(Boolean)
                  : []),
            ...(m.defaultReasoningEffort || m.defaultEffort ? { defaultReasoningEffort: m.defaultReasoningEffort || m.defaultEffort } : {}),
            ...(m.variantSlugs ? { variantSlugs: m.variantSlugs } : {}),
          });
    }
    if (fullCatalog.length > 0) {
      this._fetchedCatalog[key] = fullCatalog;
      this._saveModelCache();
    }
    const filteredCatalog = this._filterCatalogByHidden(key, fullCatalog.length > 0 ? fullCatalog : (this._fetchedCatalog[key] || []), engines);
    return { id: key, catalog: filteredCatalog, fetchedModels: this.getFetchedModels(), engines, models: this.getCachedModels() };
  }

  async autoDetectHarnesses() {
    this._enginesCache = null;
    const scanned = this.getEngines({ fresh: true });
    const { added, detected } = registerBuiltins(this.dataDir, scanned);
    this._enginesCache = null;
    const engines = this.getEngines({ fresh: true });
    return { added, detected, engines, models: this.getCachedModels(), fetchedModels: this.getFetchedModels() };
  }

  setPlan(swarmId, { contextId = null, goal, tasks, threads, plan } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const payload = (plan && typeof plan === "object" && !Array.isArray(plan))
      ? plan
      : { goal, tasks, threads };
    const saved = this.board.savePlan(session.swarmId, payload);
    return { swarmId: session.swarmId, plan: saved };
  }

  setTier(tier) {
    const quotaTier = setQuotaTier(this.dataDir, tier);
    const maxConcurrentConfig = getMaxConcurrentConfig(this.dataDir, quotaTier);
    this.slots.drain();
    return { quotaTier, maxConcurrent: maxConcurrentConfig.maxConcurrent, maxConcurrentConfig };
  }

  setConcurrency(raw) {
    const maxConcurrentConfig = setMaxConcurrent(this.dataDir, raw);
    const quotaTier = getQuotaTierConfig(this.dataDir);
    this.slots.drain();
    return { quotaTier, maxConcurrent: maxConcurrentConfig.maxConcurrent, maxConcurrentConfig };
  }

  getEngines({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && this._enginesCache && now - this._enginesCache.at < 30_000) {
      return this._enginesCache.value;
    }
    const value = detectEngines(this.binOverrides, { dataDir: this.dataDir });
    this._enginesCache = { at: now, value };
    return value;
  }

  _mergeExtraModels(baseModels, engineMeta) {
    const hidden = new Set(Array.isArray(engineMeta?.hiddenModels) ? engineMeta.hiddenModels.map((s) => String(s || "").trim()).filter(Boolean) : []);
    const seen = new Set();
    const out = [];
    const push = (m) => {
      const slug = typeof m === "string" ? m.trim() : String(m?.slug || m?.id || "").trim();
      if (!slug || hidden.has(slug) || seen.has(slug)) return;
      seen.add(slug);
      out.push(typeof m === "string"
        ? { slug, name: slug, displayName: slug, isDefault: engineMeta?.defaultModel === slug, reasoningLevels: [] }
        : { ...m, slug, isDefault: engineMeta?.defaultModel ? engineMeta.defaultModel === slug : Boolean(m.isDefault) });
    };
    for (const m of Array.isArray(baseModels) ? baseModels : []) push(m);
    if (engineMeta?.defaultModel) push(engineMeta.defaultModel);
    for (const s of Array.isArray(engineMeta?.extraModels) ? engineMeta.extraModels : []) push(s);
    if (engineMeta?.defaultModel) {
      const idx = out.findIndex((m) => m.slug === engineMeta.defaultModel);
      if (idx > 0) out.unshift(out.splice(idx, 1)[0]);
    }
    return out;
  }

  async listModels({ all = false, engine = null, fresh = false } = {}) {
    const engines = this.getEngines({ fresh });
    if (engine) {
      const e = this._normalizeEngine(engine);
      const em = engines[e];
      if (e !== "codex") {
        const driver = this._driverFor(e);
        if (e === "agy" && (fresh || driver._cachedModels === null) && em?.available && typeof driver.refreshModels === "function") {
          driver.bin = em.bin || driver.bin;
          await driver.refreshModels({ env: em.env }).catch(() => []);
        }
        const listed = driver.listModels({
          all,
          extraModels: em?.extraModels || [],
          hiddenModels: em?.hiddenModels || [],
          defaultModelOverride: em?.defaultModel || null,
          spec: em?.customSpec || null,
        });
        return { engine: e, ...listed, models: this._mergeExtraModels(listed.models, em), engines };
      }
    }
    const res = await this.appServer.listModels({ all });
    if (!all && Array.isArray(res?.models) && res.models.length) this._cachedCodexModels = res.models;
    const codexModels = this._mergeExtraModels(res?.models || [], engines.codex);
    return { engine: "codex", ...res, models: codexModels, engines };
  }

  getCachedModels(engine = null) {
    const engines = this.getEngines();
    const loadFor = (id) => {
      const em = engines[id];
      if (id === "codex") return this._mergeExtraModels(this._cachedCodexModels || this._localModels().models || [], em);
      try {
        const driver = this._driverFor(id);
        const listed = driver.listModels({
          all: false,
          extraModels: em?.extraModels || [],
          hiddenModels: em?.hiddenModels || [],
          defaultModelOverride: em?.defaultModel || null,
          spec: em?.customSpec || null,
        });
        return this._mergeExtraModels(listed?.models || [], em);
      } catch {
        return this._mergeExtraModels([], em);
      }
    };
    if (engine) return loadFor(engine);
    const out = {};
    for (const id of Object.keys(engines)) out[id] = loadFor(id);
    return out;
  }

  async discoverEnvironment({ fresh = true, timeoutMs = 4000 } = {}) {
    const detected = this.getEngines({ fresh });
    const ids = Object.keys(detected);
    const entries = await Promise.all(
      ids.map(async (id) => {
        const meta = detected[id] || { id, label: ENGINE_META[id]?.label || id, available: false, bin: null };
        const base = {
          id,
          label: meta.label,
          builtin: Boolean(meta.builtin),
          enabled: meta.enabled !== false,
          available: Boolean(meta.available),
          bin: meta.bin || null,
          defaultEffort: meta.defaultEffort || defaultEffortForEngine(id),
          sandboxModel: meta.sandboxModel || ENGINE_SANDBOX_MODEL[id] || "custom-cli",
          capabilities: meta.capabilities || {},
        };
        if (!base.available) return base;
        try {
          let listed;
          if (id === "codex") {
            try {
              listed = await withTimeout(this.appServer.listModels({ all: false }), timeoutMs, "codex listModels");
            } catch {
              listed = this._localModels();
            }
          } else {
            const driver = this._driverFor(id);
            if (id === "agy" && fresh && typeof driver.refreshModels === "function") {
              driver.bin = meta.bin || driver.bin;
              await driver.refreshModels({ timeoutMs, env: meta.env }).catch(() => []);
            }
            listed = driver.listModels({
              all: false,
              extraModels: meta.extraModels || [],
              hiddenModels: meta.hiddenModels || [],
              defaultModelOverride: meta.defaultModel || null,
              spec: meta.customSpec || null,
            });
          }
          const merged = this._mergeExtraModels(listed?.models || [], meta);
          return {
            ...base,
            defaultModel: meta.defaultModel || listed?.defaultModel || null,
            modelCount: merged.length,
            ...(listed?.error ? { error: listed.error } : {}),
          };
        } catch (err) {
          return { ...base, defaultModel: meta.defaultModel || null, modelCount: 0, error: err?.message || String(err) };
        }
      })
    );
    const rules = getCustomRules(this.rulesFile ? { rulesFile: this.rulesFile } : {});
    const rulesBody = String(rules.body || "").trim();
    const hasPersonalRules = Boolean(rules.exists && rulesBody);
    const hasRoutingRules = hasPersonalRules && hasEngineRoutingRule(rules);
    return {
      engines: entries,
      readyEngines: entries.filter((e) => e.available).map((e) => e.id),
      missingEngines: entries.filter((e) => !e.available).map((e) => e.id),
      rules: {
        exists: Boolean(rules.exists),
        path: rules.path,
        ruleCount: Array.isArray(rules.items) ? rules.items.length : 0,
        hasPersonalRules,
        hasRoutingRules,
      },
      onboardingRecommended: !hasRoutingRules,
    };
  }

  _enrichMember(swarmId, m) {
    const key = workerKey(swarmId, m.name);
    const liveQueueInfo = typeof this.slots.queueInfoFor === "function" ? this.slots.queueInfoFor(key) : null;
    const queueInfo = liveQueueInfo || m.queueInfo || null;
    const queueReason = queueInfo?.reason || (typeof this.slots.queueReasonFor === "function" ? this.slots.queueReasonFor(key) : null) || null;
    const queued = this.isWorkerQueued(swarmId, m.name) || Boolean(liveQueueInfo);
    return {
      ...m,
      channels: Array.isArray(m.channels) ? [...m.channels] : ["main"],
      ownedPaths: Array.isArray(m.ownedPaths) ? [...m.ownedPaths] : [],
      scopeViolations: Array.isArray(m.scopeViolations) ? m.scopeViolations : [],
      queued,
      taskDone: this.board.computeMemberTaskDone(swarmId, { ...m, queueInfo }, { queued }),
      queueInfo,
      queueReason,
    };
  }

  getGlobalFleet() {
    const fleet = [];
    const alerts = [];
    for (const s of this.board.sessions.values()) {
      for (const m of this._live(s)) {
        const em = this._enrichMember(s.swarmId, m);
        if (em.state === "working" || em.retrying || em.queued) {
          fleet.push({
            swarmId: s.swarmId,
            swarmTitle: s.meta.title,
            name: em.name,
            state: em.state,
            engine: em.engine || "codex",
            model: em.model,
            resolvedModel: em.resolvedModel,
            effort: em.effort,
            sandbox: em.sandbox,
            network: Boolean(em.network),
            ownedPaths: em.ownedPaths,
            collab: Boolean(em.collab),
            canSpawn: Boolean(em.canSpawn),
            pure: Boolean(em.pure),
            workspace: em.workspace,
            turns: em.turns || 0,
            retrying: Boolean(em.retrying),
            retryCount: em.retryCount || 0,
            nextRetryAt: em.nextRetryAt || null,
            queued: em.queued,
            queueInfo: em.queueInfo,
            queueReason: em.queueReason,
            lastActivity: em.lastActivity,
            lastProgressAt: em.lastProgressAt,
            lastError: em.lastError,
            usage: em.usage,
            usageReported: Boolean(em.usageReported),
          });
        }
        if (em.lastError) {
          alerts.push({
            swarmId: s.swarmId,
            swarmTitle: s.meta.title,
            name: em.name,
            kind: "error",
            message: em.lastError.message || em.lastError.code,
            timestamp: em.lastError.at || s.meta.updatedAt,
          });
        }
        if (em.scopeViolations.length) {
          const last = em.scopeViolations.at(-1);
          alerts.push({
            swarmId: s.swarmId,
            swarmTitle: s.meta.title,
            name: em.name,
            kind: "scope",
            message: `Edited ${last.path} outside ownedPaths [${(em.ownedPaths || []).join(", ")}]`,
            timestamp: last.at || s.meta.updatedAt,
          });
        }
      }
    }
    alerts.sort((a, b) => (b.timestamp || "").localeCompare(a.timestamp || ""));
    return { fleet, alerts: alerts.slice(0, 30) };
  }

  getStatus(swarmId, { contextId = null, listAll = false } = {}) {
    const quotaTier = getQuotaTierConfig(this.dataDir);
    const maxConcurrentConfig = getMaxConcurrentConfig(this.dataDir, quotaTier);
    const slots = this.slots.stats();
    if (listAll) return { quotaTier, maxConcurrentConfig, slots, swarms: this.board.listSwarms() };
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const table = this.board.getStatusTable(session.swarmId);
    const pathLocks = typeof this.slots.listActivePathLocks === "function" ? this.slots.listActivePathLocks(session.swarmId) : [];
    return {
      swarmId: session.swarmId,
      meta: session.meta,
      quotaTier,
      maxConcurrentConfig,
      slots,
      head: table.head,
      killedCount: table.killedCount,
      channels: table.channels,
      pathLocks,
      members: table.members.map((m) => this._enrichMember(session.swarmId, m)),
      worktreeOverview: this.getWorktreeOverview(session.swarmId),
      stall: this.getStallState(session.swarmId),
    };
  }

  createChannel(swarmId, { channel, topic, fromSeq, creator = "coordinator", contextId = null }) {
    return this.channelOp(swarmId, creator, { op: "create", channel, topic, fromSeq, contextId });
  }

  channelOp(swarmId, caller, { op, channel, topic, fromSeq, name, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    if (op === "list") return { swarmId: session.swarmId, channels: this.board.listChannels(session.swarmId) };
    if (op === "create") {
      assert(channel && channel !== "main", "Provide a non-main channel name.");
      return this.board.createChannel(session.swarmId, { channel, topic, fromSeq, creator: caller });
    }
    if (op === "archive") {
      const ch = session.channels[channel];
      assert(!ch || caller === "coordinator" || ch.creator === caller, `Permission denied: cannot archive #${channel}.`);
      return this.board.archiveChannel(session.swarmId, { channel });
    }
    assert(op === "subscribe" || op === "unsubscribe", `Unsupported channel op "${op}".`);
    const target = name || caller;
    this._assertCanManageMember(session, caller, target, { allowSelf: true });
    return this.board[op === "subscribe" ? "subscribeChannel" : "unsubscribeChannel"](session.swarmId, { channel, name: target });
  }

  readThread(swarmId, rootSeq, { contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const parsedRoot = Number(rootSeq);
    assert(Number.isInteger(parsedRoot) && parsedRoot >= 1, "rootSeq must be a positive integer.");
    const res = this.board.getThreadPosts(session.swarmId, parsedRoot);
    return { swarmId: session.swarmId, ...res };
  }

  listArtifacts(swarmId, { contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    return this.artifacts.list(session.swarmId);
  }

  putArtifact(swarmId, args = {}, { contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    return this.artifacts.put(session.swarmId, args);
  }

  getArtifact(swarmId, id, { maxChars = 0, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    return this.artifacts.get(session.swarmId, id, { maxChars });
  }

  spawnWorkers(swarmId, caller, args = {}) {
    const {
      name,
      brief,
      n,
      tasks,
      fork,
      channels,
      workspace = "shared",
      cwd,
      engine,
      model,
      effort,
      sandbox,
      network: explicitNetwork,
      role,
      ownedPaths,
      collab: explicitCollab,
      canSpawn: explicitCanSpawn,
      pure: explicitPure,
      thread,
      taskSummary,
      contextId = null,
      profile = null,
    } = args;

    assert(typeof brief === "string" && brief.trim(), "brief is required.");
    assert(thread === undefined || thread === null || typeof thread === "string", "thread must be a string.");
    assert(taskSummary === undefined || taskSummary === null || typeof taskSummary === "string", "taskSummary must be a string.");
    assert(!(n !== undefined && tasks !== undefined), "Specify either n or tasks, not both.");
    assert(n === undefined || (Number.isInteger(n) && n >= 1 && n <= MAX_CONCURRENT_LIMIT), `n must be 1..${MAX_CONCURRENT_LIMIT}.`);
    assert(
      tasks === undefined || (Array.isArray(tasks) && tasks.length >= 1 && tasks.length <= MAX_CONCURRENT_LIMIT && tasks.every((t) => typeof t === "string" && t.trim())),
      `tasks must be 1..${MAX_CONCURRENT_LIMIT} non-empty strings.`
    );
    assert(!effort || EFFORT_LEVELS.has(effort), `Invalid effort "${effort}".`);
    assert(explicitPure === undefined || explicitPure === null || typeof explicitPure === "boolean", "pure must be a boolean.");
    assert(explicitCollab === undefined || explicitCollab === null || typeof explicitCollab === "boolean", "collab must be a boolean.");
    assert(explicitCanSpawn === undefined || explicitCanSpawn === null || typeof explicitCanSpawn === "boolean", "canSpawn must be a boolean.");
    assert(explicitNetwork === undefined || explicitNetwork === null || typeof explicitNetwork === "boolean", "network must be a boolean.");

    const isWorkerCaller = caller !== "coordinator";
    const existingSwarmId = swarmId ?? this.board.getActiveSwarmId(contextId);
    const existingSession = existingSwarmId ? this.board.sessions.get(existingSwarmId) : null;
    assert(!isWorkerCaller || existingSession, "No active swarm exists.");

    const callerMember = existingSession?.members?.[caller] || null;
    if (isWorkerCaller) {
      assert(callerMember && !callerMember.killed, `Unknown or killed caller "@${caller}".`);
      const callerEngine = callerMember.engine || "codex";
      const callerCaps = this.getEngines()[callerEngine]?.capabilities || {};
      assert(callerMember.canSpawn === true && callerCaps.canSpawn === true,
        `Permission denied: @${caller} (${callerEngine}) cannot spawn helpers (requires canSpawn=true on a spawn-capable harness).`);
      assert(explicitCanSpawn !== true, "Helper workers cannot be granted canSpawn=true.");
    }

    const enginesMap = this.getEngines();
    const defaultHelperEngine = enginesMap.dsh?.available !== false ? "dsh" : (callerMember?.engine || "codex");
    const effectiveEngine = isWorkerCaller
      ? this._normalizeEngine(engine ?? defaultHelperEngine)
      : this._normalizeEngine(engine ?? existingSession?.meta?.defaultEngine ?? "codex");
    const engineMeta = enginesMap[effectiveEngine];
    assert(engineMeta, `Unknown harness "${effectiveEngine}".`);
    assert(engineMeta.enabled !== false, `Harness "${effectiveEngine}" is disabled in Swarm² settings.`);

    const policy = resolveEffectivePolicy(this.dataDir, existingSession?.meta?.policy || null);
    const effectiveCanSpawn = isWorkerCaller
      ? false
      : (explicitCanSpawn !== undefined && explicitCanSpawn !== null ? Boolean(explicitCanSpawn) : Boolean(policy.defaultCanSpawn && engineMeta.capabilities?.canSpawn));

    // Only harnesses with capabilities.canSpawn may be granted canSpawn=true (configurable in harness settings).
    if (effectiveCanSpawn && !engineMeta.capabilities?.canSpawn) {
      throw new Error(`Only spawn-capable harnesses can be granted canSpawn=true; "${effectiveEngine}" has canSpawn disabled (enable it in Harness settings or use codex/claude).`);
    }

    const prePure = resolvePureMode({ explicit: explicitPure, swarm: existingSession?.meta });
    if (prePure) {
      assert(!profile, "Cannot combine pure=true (--ignore-user-config) with profile (-p).");
      assert(!fork, "Cannot fork into a pure=true zero-memory worker.");
      if (effectiveEngine === "codex" && model) {
        const norm = this._normModel(model);
        assert(!isRoutingGroupModel(norm), `Routing group model "${norm}" cannot be used with pure=true. Pass a direct model slug or omit model.`);
      }
    }

    const session = existingSession || this.board.createOrRenameSwarm({
      title: `Swarm (${name})`,
      cwd: cwd || process.cwd(),
      contextId,
    });

    const pure = resolvePureMode({ explicit: explicitPure, swarm: session.meta });
    if (pure) {
      assert(!profile, "Cannot combine pure=true (--ignore-user-config) with profile (-p).");
      assert(!fork, "Cannot fork into a pure=true zero-memory worker.");
    }

    const liveCaller = session.members[caller] || null;
    assert(!isWorkerCaller || cwd === undefined, "Permission denied: workers cannot override cwd.");

    const wsMode = workspace === "inherit" || workspace === undefined || workspace === null || workspace === ""
      ? (policy.defaultWorkspace || "shared")
      : workspace;
    assert(wsMode === "shared" || wsMode === "worktree", `Invalid workspace "${workspace}". Expected "shared" or "worktree".`);

    const effectiveSandbox = sandbox || engineMeta.defaultSandbox || policy.defaultSandbox || "read-only";
    assert(Object.hasOwn(SANDBOX_RANK, effectiveSandbox), `Invalid sandbox "${effectiveSandbox}".`);
    const usesEngineSandbox = !sandbox || sandbox === engineMeta.defaultSandbox;
    const hasEngineNet = usesEngineSandbox && engineMeta.defaultNetwork !== null && engineMeta.defaultNetwork !== undefined;
    const defaultNet = hasEngineNet
      ? Boolean(engineMeta.defaultNetwork)
      : (effectiveSandbox === "danger-full-access" ? true : Boolean(policy.defaultNetwork));
    const effectiveNetwork = explicitNetwork !== undefined && explicitNetwork !== null
      ? Boolean(explicitNetwork)
      : (effectiveEngine === "dsh" && effectiveSandbox !== "danger-full-access" ? false : defaultNet);
    if (effectiveEngine === "dsh" && effectiveNetwork && effectiveSandbox !== "danger-full-access") {
      throw new Error(
        `DSH does not natively enforce network=true inside sandbox="${effectiveSandbox}". ` +
        `Use engine="codex" (pure=false) for read-only/workspace-write with network access, or switch to sandbox="danger-full-access" explicitly.`
      );
    }
    if (effectiveEngine === "codex" && pure && effectiveSandbox === "read-only" && effectiveNetwork) {
      throw new Error(
        `pure=true Codex exec does not support sandbox="read-only" with network=true. ` +
        `Use pure=false (persistent app-server) instead.`
      );
    }
    if (isWorkerCaller && liveCaller) {
      assert(
        SANDBOX_RANK[effectiveSandbox] <= SANDBOX_RANK[liveCaller.sandbox],
        `Permission denied: @${caller} (${liveCaller.sandbox}) cannot spawn "${effectiveSandbox}" helper.`
      );
      const parentNetwork = Boolean(liveCaller.network);
      assert(
        !effectiveNetwork || parentNetwork,
        `Permission denied: @${caller} (network=false) cannot spawn a network=true helper.`
      );
    }

    const baseCwd = path.resolve(cwd || (isWorkerCaller ? liveCaller?.workspace?.actualCwd : null) || session.meta.cwd);
    assert(fs.existsSync(baseCwd), `Working directory does not exist: ${baseCwd}`);

    // Orthogonal ownedPaths calculation & worker delegation subset check.
    // Decouple local write lock for danger-full-access ONLY when caller explicitly passes ownedPaths: [].
    const explicitEmptyOwned = Array.isArray(ownedPaths) && ownedPaths.length === 0;
    const holdsWriteLock = effectiveSandbox === "workspace-write" || (effectiveSandbox === "danger-full-access" && !explicitEmptyOwned);
    let effectiveOwnedPaths = [];
    if (holdsWriteLock) {
      const hasExplicitOwned = ownedPaths !== undefined && ownedPaths !== null && !explicitEmptyOwned && !(typeof ownedPaths === "string" && !ownedPaths.trim());
      if (isWorkerCaller && liveCaller) {
        const parentDetachedFull = liveCaller.sandbox === "danger-full-access" && Array.isArray(liveCaller.ownedPaths) && liveCaller.ownedPaths.length === 0;
        if (parentDetachedFull) {
          throw new Error(`Permission denied: @${caller} holds no local write lock (ownedPaths=[]), so it cannot grant local write locks to a helper.`);
        }
        const parentOwned = isWriteSandbox(liveCaller.sandbox)
          ? (Array.isArray(liveCaller.ownedPaths) && liveCaller.ownedPaths.length ? liveCaller.ownedPaths : ["*"])
          : [];
        if (!hasExplicitOwned) {
          effectiveOwnedPaths = [...parentOwned];
        } else {
          effectiveOwnedPaths = normalizeOwnedPaths(ownedPaths, baseCwd);
          if (!isWildcardOwned(parentOwned)) {
            assert(
              isPathSubset(effectiveOwnedPaths, parentOwned),
              `Permission denied: child ownedPaths [${effectiveOwnedPaths.join(", ")}] exceeds parent @${caller} ownedPaths [${parentOwned.join(", ")}].`
            );
          }
        }
      } else {
        effectiveOwnedPaths = hasExplicitOwned ? normalizeOwnedPaths(ownedPaths, baseCwd) : ["*"];
      }
    }

    // Orthogonal collab axis default:
    // - pure:true -> default false
    // - worker-spawned helper -> default false (zero-bridge fast path)
    // - coordinator-spawned non-pure worker -> policy.defaultCollab (default true)
    const defaultCollabForEngine = engineMeta.defaultCollab !== null && engineMeta.defaultCollab !== undefined
      ? Boolean(engineMeta.defaultCollab)
      : (policy.defaultCollab !== false);
    const effectiveCollab = typeof explicitCollab === "boolean"
      ? (pure ? false : explicitCollab)
      : (pure || isWorkerCaller)
        ? false
        : defaultCollabForEngine;

    enforcePolicy(policy, {
      engine: effectiveEngine,
      sandbox: effectiveSandbox,
      network: effectiveNetwork,
      ownedPaths: effectiveOwnedPaths,
      collab: effectiveCollab,
      canSpawn: effectiveCanSpawn,
      workspace: wsMode,
    }, baseCwd);

    const forkSource = fork ? session.members[fork] : null;
    if (fork) {
      assert(fork !== "coordinator", "Cannot fork coordinator. Reference #seq posts instead.");
      assert(engineMeta.capabilities?.fork === true, `Engine "${effectiveEngine}" does not support session fork; spawn a fresh worker and reference #seq posts instead.`);
      assert(forkSource && !forkSource.killed && forkSource.threadId, `Fork source "@${fork}" must be a live worker with an active session.`);
      assert((forkSource.engine || "codex") === effectiveEngine, `Cannot fork ${forkSource.engine || "codex"} worker "@${fork}" into engine "${effectiveEngine}".`);
      assert(!forkSource.pure, `Cannot fork pure zero-memory worker "@${fork}".`);
      assert(forkSource.state !== "working", `Cannot fork "@${fork}" while it is working.`);
    }

    const inherited = isWorkerCaller && liveCaller
      ? (liveCaller.channels || ["main"]).filter((c) => c !== "main" && session.channels[c] && !session.channels[c].archived)
      : [];
    const extraCh = (channels ?? inherited).filter((c) => c !== "main");
    for (const ch of extraCh) {
      validateChannel(ch);
      assert(session.channels[ch] && !session.channels[ch].archived, `Channel "#${ch}" does not exist or is archived.`);
    }
    const postChannel = extraCh[0] || "main";

    const specs = tasks
      ? tasks.map((t, i) => ({ name: `${name}-${i + 1}`, group: name, slice: t, brief: `${brief}\n\nAssigned slice: ${t}` }))
      : n && n > 1
        ? Array.from({ length: n }, (_, i) => ({ name: `${name}-${i + 1}`, group: name, slice: null, brief }))
        : [{ name, group: null, slice: null, brief }];
    for (const s of specs) {
      validateName(s.name);
      assert(!session.members[s.name], `Member "@${s.name}" already exists (killed names cannot be reused).`);
    }

    const sameAsSwarmDefaultEngine = effectiveEngine === (session.meta.defaultEngine || "codex");
    let resolvedModel = model !== undefined
      ? (effectiveEngine === "codex" ? this._normModel(model) : (model ? String(model).trim() : null))
      : (sameAsSwarmDefaultEngine ? (session.meta.defaultModel || engineMeta.defaultModel || null) : (engineMeta.defaultModel || null));
    if (pure && effectiveEngine === "codex") {
      if (model && isRoutingGroupModel(resolvedModel)) {
        throw new Error(`Routing group model "${resolvedModel}" cannot be used with pure=true.`);
      }
      if (!model && isRoutingGroupModel(resolvedModel)) {
        resolvedModel = null;
      }
    }
    const resolvedEffort = effort ?? (sameAsSwarmDefaultEngine ? session.meta.defaultEffort : null) ?? engineMeta.defaultEffort ?? defaultEffortForEngine(effectiveEngine);

    // Workspace policy: ALWAYS shared by default; createWorktree ONLY on explicit workspace: "worktree".
    const workspaces = [];
    try {
      for (const s of specs) {
        workspaces.push(
          wsMode === "worktree"
            ? createWorktree({ dataDir: this.dataDir, swarmId: session.swarmId, name: s.name, baseCwd })
            : { mode: "shared", actualCwd: baseCwd }
        );
      }
    } catch (err) {
      for (const ws of workspaces) if (ws.mode === "worktree") try { removeWorktree(ws); } catch {}
      throw err;
    }

    const briefPosts = specs.map((s) => this.board.appendPost(session.swarmId, {
      agent: caller,
      channel: postChannel,
      text: `@${s.name} ${s.brief}`,
      kind: "brief",
      silent: !effectiveCollab,
    }));
    const batchHead = briefPosts.at(-1).seq;

    const created = specs.map((s, i) => {
      const rec = this.board.addMemberRecord(session.swarmId, {
        name: s.name,
        role: role || "worker",
        group: s.group,
        engine: effectiveEngine,
        addedBy: caller,
        forkParent: forkSource?.name || null,
        forkPending: Boolean(forkSource && effectiveEngine !== "codex"),
        model: resolvedModel,
        effort: resolvedEffort,
        sandbox: effectiveSandbox,
        network: effectiveNetwork,
        ownedPaths: effectiveOwnedPaths,
        collab: effectiveCollab,
        canSpawn: effectiveCanSpawn,
        pure,
        backend: backendFor(effectiveEngine, pure),
        channels: ["main", ...extraCh],
        workspace: workspaces[i],
        read_seq: batchHead,
      });
      const ws = this._ws(session.swarmId, rec.name);
      ws.initialPrompt = `Your assignment (board #${briefPosts[i].seq} in #${postChannel}):\n\n${s.brief}`;
      ws.initialReplyContext = { channel: postChannel, replyTo: null, rootSeq: null };
      ws.queuedAt = nowIso();
      this._scheduleWorker(session.swarmId, rec.name);
      return rec;
    });
    const taskSummaries = {};
    const trimmedSummary = typeof taskSummary === "string" ? taskSummary.trim() : "";
    for (let i = 0; i < created.length; i++) {
      const m = created[i];
      const spec = specs[i];
      if (trimmedSummary) {
        if (spec.slice) taskSummaries[m.name] = `${trimmedSummary} — ${spec.slice.trim()}`;
        else if (created.length > 1) taskSummaries[m.name] = `${trimmedSummary} (#${i + 1})`;
        else taskSummaries[m.name] = trimmedSummary;
      } else if (spec.slice) {
        taskSummaries[m.name] = spec.slice.trim().slice(0, 140);
      } else {
        const sText = summarizeBriefForPlan(spec.brief);
        if (sText) taskSummaries[m.name] = sText;
      }
    }

    let planWarning = null;
    let planHint = null;
    let targetThread = typeof thread === "string" && thread.trim() ? thread.trim() : null;
    if (!targetThread && isWorkerCaller && liveCaller) {
      const parentThread = this.board.findWorkerPlanThread(session.swarmId, liveCaller.name, liveCaller.group);
      if (parentThread) targetThread = parentThread.id;
    }
    if (targetThread) {
      const assignRes = this.board.assignWorkersToPlanThread(session.swarmId, {
        thread: targetThread,
        workers: created.map((m) => m.name),
        taskSummaries,
      });
      if (assignRes.warning) planWarning = assignRes.warning;
    } else if (!isWorkerCaller) {
      const existingPlan = this.board.loadPlan(session.swarmId);
      if (trimmedSummary && existingPlan) {
        this.board.savePlan(session.swarmId, {
          ...existingPlan,
          tasks: { ...existingPlan.tasks, ...taskSummaries },
        });
      }
      const ungrouped = created.filter((m) => !this.board.findWorkerPlanThread(session.swarmId, m.name, m.group));
      if (ungrouped.length > 0) {
        planHint = `Plan: ${ungrouped.map((m) => `@${m.name}`).join(", ")} are currently in "其他" (ungrouped). Pass thread="<outcome group>" on swarm2_spawn or call swarm2_session({ action: "plan", goal, tasks, threads }) to organize Overview & Hive.`;
      }
    }

    this._ensureStallTimer(session.swarmId);
    const trifectaWarning = effectiveNetwork && effectiveSandbox !== "read-only" && effectiveCollab
      ? "Warning (Lethal Trifecta): worker combines network=true, write access, and collab=true. Review risk before processing untrusted external content."
      : null;
    return {
      swarmId: session.swarmId,
      channel: postChannel,
      members: created,
      briefSeqs: briefPosts.map((p) => p.seq),
      ...(trifectaWarning ? { trifectaWarning } : {}),
      ...(planWarning ? { planWarning } : {}),
      ...(planHint ? { planHint } : {}),
    };
  }

  switchModel(swarmId, caller, { name, model, effort, reason, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    assert(effort == null || effort === "" || EFFORT_LEVELS.has(effort), `Invalid effort "${effort}".`);
    const targetName = name || (caller !== "coordinator" ? caller : null);
    assert(targetName, "name is required for action='model'.");
    const targets = this._resolveTargets(session, caller, targetName, { allowSelf: true });
    for (const m of targets) {
      assert(!m.pure, `Worker @${m.name} is pure zero-memory and cannot hot-swap/resume. Spawn a new worker instead.`);
      assert((m.state !== "working" && !m.retrying) || m.name === caller, `Cannot switch model of @${m.name} while it is ${m.retrying ? "retrying" : "working"}.`);
    }
    const hasModel = model !== undefined;
    let lastNormalized;
    for (const m of targets) {
      const e = m.engine || "codex";
      const normalized = hasModel ? (model ? (e === "codex" ? this._normModel(model) : String(model).trim()) : null) : undefined;
      lastNormalized = normalized;
      const hadError = Boolean(m.lastError);
      const ws = this._ws(session.swarmId, m.name);
      const patch = {
        lastError: null,
        ...(hasModel ? { model: normalized } : {}),
        ...(effort !== undefined ? { effort: effort || null } : {}),
      };
      this.board.updateMember(session.swarmId, m.name, patch);
      ws.modelReset = true;
      if (m.name !== caller && (hadError || ws.wakeups.size > 0)) {
        const nextM = hasModel ? normalized : m.model;
        const nextE = effort !== undefined ? (effort || null) : m.effort;
        ws.initialPrompt = `[System] Model config updated (${nextM || "default"}${nextE ? `/${nextE}` : ""})${reason ? ` (${reason})` : ""}. Resume your unfinished work from where you left off.`;
        ws.queuedAt = nowIso();
        this._scheduleWorker(session.swarmId, m.name);
      }
    }
    return {
      swarmId: session.swarmId,
      updated: targets.map((m) => m.name),
      model: hasModel ? lastNormalized : undefined,
      effort: effort !== undefined ? (effort || null) : undefined,
    };
  }

  updateWorkerConfig(swarmId, caller, args = {}) {
    const {
      name,
      engine,
      model,
      effort,
      sandbox,
      network,
      ownedPaths,
      collab,
      canSpawn,
      channels,
      reason,
      resume = false,
      contextId = null,
    } = args;
    const session = this.board.resolveSwarm(swarmId, { contextId });
    assert(effort == null || effort === "" || EFFORT_LEVELS.has(effort), `Invalid effort "${effort}".`);
    const targetName = name || (caller !== "coordinator" ? caller : null);
    assert(targetName, "name is required for action='config'.");
    const targets = this._resolveTargets(session, caller, targetName, { allowSelf: caller === targetName });
    assert(targets.length === 1, "action='config' updates one worker at a time.");
    const m = targets[0];
    assert(!m.killed, `Worker @${m.name} is killed.`);
    assert((m.state !== "working" && !m.retrying) || m.name === caller,
      `Cannot reconfigure @${m.name} while it is ${m.retrying ? "retrying" : "working"}. Interrupt it first.`);

    const enginesMap = this.getEngines();
    const prevEngine = m.engine || "codex";
    const nextEngine = engine !== undefined && engine !== null && engine !== ""
      ? this._normalizeEngine(engine)
      : prevEngine;
    const engineMeta = enginesMap[nextEngine];
    assert(engineMeta, `Unknown harness "${nextEngine}".`);
    assert(engineMeta.enabled !== false, `Harness "${nextEngine}" is disabled in Swarm² settings.`);
    const engineChanged = nextEngine !== prevEngine;

    const nextPure = Boolean(m.pure);
    assert(!engineChanged || !nextPure, `Pure zero-memory worker @${m.name} cannot switch harness. Spawn a new worker instead.`);

    const nextSandbox = sandbox !== undefined && sandbox !== null && sandbox !== "" ? sandbox : m.sandbox;
    assert(Object.hasOwn(SANDBOX_RANK, nextSandbox), `Invalid sandbox "${nextSandbox}".`);
    const nextNetwork = network !== undefined && network !== null
      ? Boolean(network)
      : (nextSandbox === "danger-full-access" && m.sandbox !== "danger-full-access"
          ? true
          : (nextEngine === "dsh" && nextSandbox !== "danger-full-access" ? false : Boolean(m.network)));
    if (nextEngine === "dsh" && nextNetwork && nextSandbox !== "danger-full-access") {
      throw new Error(`DSH does not natively enforce network=true inside sandbox="${nextSandbox}". Use another harness or danger-full-access.`);
    }
    if (nextEngine === "codex" && nextPure && nextSandbox === "read-only" && nextNetwork) {
      throw new Error(`pure=true Codex exec does not support sandbox="read-only" with network=true.`);
    }

    const nextCollab = nextPure
      ? false
      : (collab !== undefined && collab !== null ? Boolean(collab) : Boolean(m.collab));
    const nextCanSpawn = canSpawn !== undefined && canSpawn !== null ? Boolean(canSpawn) : Boolean(m.canSpawn);
    if (nextCanSpawn && !engineMeta.capabilities?.canSpawn) {
      throw new Error(`Harness "${nextEngine}" has canSpawn disabled (enable it in Harness settings or use codex/claude).`);
    }

    const baseCwd = m.workspace?.actualCwd || session.meta.cwd;
    const explicitEmptyOwned = Array.isArray(ownedPaths) && ownedPaths.length === 0;
    const holdsWriteLock = nextSandbox === "workspace-write" || (nextSandbox === "danger-full-access" && !(explicitEmptyOwned || (ownedPaths === undefined && m.sandbox === "danger-full-access" && Array.isArray(m.ownedPaths) && m.ownedPaths.length === 0)));
    let nextOwnedPaths = [];
    if (holdsWriteLock) {
      if (ownedPaths !== undefined && ownedPaths !== null) {
        nextOwnedPaths = explicitEmptyOwned ? ["*"] : normalizeOwnedPaths(ownedPaths, baseCwd);
      } else {
        nextOwnedPaths = Array.isArray(m.ownedPaths) && m.ownedPaths.length > 0 ? [...m.ownedPaths] : ["*"];
      }
    }

    const policy = resolveEffectivePolicy(this.dataDir, session.meta.policy || null);
    enforcePolicy(policy, {
      engine: nextEngine,
      sandbox: nextSandbox,
      network: nextNetwork,
      ownedPaths: nextOwnedPaths,
      collab: nextCollab,
      canSpawn: nextCanSpawn,
      workspace: m.workspace?.mode === "worktree" ? "worktree" : "shared",
    }, baseCwd);

    let nextModel = m.model;
    if (model !== undefined) {
      nextModel = model ? (nextEngine === "codex" ? this._normModel(model) : String(model).trim()) : null;
    } else if (engineChanged) {
      nextModel = engineMeta.defaultModel || null;
    }
    const nextEffort = effort !== undefined
      ? (effort || defaultEffortForEngine(nextEngine))
      : (engineChanged ? (engineMeta.defaultEffort || defaultEffortForEngine(nextEngine)) : m.effort);

    const nextChannels = channels !== undefined ? channels : m.channels;
    const toolSurfaceChanged = Boolean(nextCollab !== Boolean(m.collab) || nextCanSpawn !== Boolean(m.canSpawn));
    const resetThread = engineChanged || (nextEngine === "codex" && toolSurfaceChanged);

    const ws = this._ws(session.swarmId, m.name);
    const key = workerKey(session.swarmId, m.name);
    if (resetThread) {
      if (m.threadId) this.threadIndex.delete(m.threadId);
      if (prevEngine !== "codex") {
        try { this._driverFor(prevEngine)?.cleanupWorker?.(key, { sessionDir: session.dir, workerName: m.name }); } catch {}
      }
      ws.modelReset = false;
    } else {
      ws.modelReset = true;
    }

    const patch = {
      engine: nextEngine,
      backend: backendFor(nextEngine, nextPure),
      model: nextModel,
      ...(resetThread ? { threadId: null, resolvedModel: null, forkPending: false } : {}),
      effort: nextEffort,
      sandbox: nextSandbox,
      network: nextNetwork,
      ownedPaths: nextOwnedPaths,
      collab: nextCollab,
      canSpawn: nextCanSpawn,
      channels: nextChannels,
      lastError: null,
    };
    const updated = this.board.updateMember(session.swarmId, m.name, patch);
    this.board.appendTranscript(session.swarmId, m.name, {
      type: "configUpdate",
      engine: nextEngine,
      model: nextModel,
      effort: nextEffort,
      sandbox: nextSandbox,
      network: nextNetwork,
      ownedPaths: nextOwnedPaths,
      collab: nextCollab,
      canSpawn: nextCanSpawn,
      resetThread,
      reason: reason || null,
    });

    const trifectaWarning = nextNetwork && nextSandbox !== "read-only" && nextCollab
      ? "Warning (Lethal Trifecta): worker combines network=true, write access, and collab=true."
      : null;

    if (m.name !== caller && (resume || (m.lastError && ws.wakeups.size > 0))) {
      ws.initialPrompt = `[System] Worker config updated (engine=${nextEngine}, model=${nextModel || "default"}/${nextEffort || "medium"}, sandbox=${nextSandbox}, network=${nextNetwork})${reason ? ` (${reason})` : ""}. Resume your unfinished work from where you left off.`;
      ws.queuedAt = nowIso();
      this._scheduleWorker(session.swarmId, m.name);
    }

    return {
      swarmId: session.swarmId,
      member: this._enrichMember(session.swarmId, updated),
      engineChanged,
      resetThread,
      ...(trifectaWarning ? { trifectaWarning } : {}),
    };
  }

  async _interruptActive(swarmId, m) {
    const key = workerKey(swarmId, m.name);
    const ws = this.workers.get(key);
    ws?.abort?.abort();
    const active = ws?.active;
    if (!active) return false;
    const e = m.engine || "codex";
    if (e === "codex") {
      if (!m.pure && active.turnId && m.threadId) {
        await this.appServer.interruptTurn({ threadId: m.threadId, turnId: active.turnId }).catch(() => {});
      } else {
        active.finish({ status: "interrupted", error: null });
      }
    } else {
      await Promise.resolve(this._driverFor(e)?.interrupt?.(key)).catch(() => {});
    }
    return true;
  }

  async interruptWorker(swarmId, caller, { name, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const interrupted = [];
    for (const m of this._resolveTargets(session, caller, name, { allowSelf: false })) {
      if (await this._interruptActive(session.swarmId, m)) interrupted.push(m.name);
    }
    return { swarmId: session.swarmId, interrupted };
  }

  async killWorkers(swarmId, caller, { name, contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    assert(name, "name is required for action='kill'.");
    const targets = this._resolveTargets(session, caller, name, { allowSelf: false });
    const killed = [];
    const orphans = new Set();
    for (const m of targets) {
      const key = workerKey(session.swarmId, m.name);
      const ws = this.workers.get(key);
      this.board.updateMember(session.swarmId, m.name, {
        killed: true,
        state: "killed",
        killedAt: nowIso(),
        retrying: false,
        nextRetryAt: null,
        queueInfo: null,
      });
      if (ws) {
        ws.wakeups.clear();
        ws.pendingWakeMeta = [];
        ws.initialPrompt = null;
        ws.initialReplyContext = null;
        ws.modelReset = false;
      }
      await this._interruptActive(session.swarmId, m);
      ws?.active?.finish({ status: "interrupted", error: null });
      this.bridge.revokeWorker(session.swarmId, m.name);
      if ((m.engine || "codex") !== "codex") {
        try { this._driverFor(m.engine)?.cleanupWorker?.(key, { sessionDir: session.dir, workerName: m.name }); } catch {}
      }
      this.slots.release(key);
      if (m.workspace?.mode === "worktree") {
        try { removeWorktree(m.workspace); } catch {}
      }
      await this._tryDeleteThreadTree(session.swarmId, m);
      killed.push(m.name);
      for (const o of Object.values(session.members)) {
        if (!o.killed && o.addedBy === m.name) orphans.add(o.name);
      }
    }
    for (const k of killed) orphans.delete(k);
    return { swarmId: session.swarmId, killed, orphanedHelpers: [...orphans] };
  }

  async deleteSwarm(swarmId) {
    const session = this.board.resolveSwarm(swarmId);
    const id = session.swarmId;
    const timer = this.stallTimers.get(id);
    if (timer) clearInterval(timer);
    this.stallTimers.delete(id);
    this.stallState.delete(id);
    const liveWorkers = Object.values(session.members).filter((m) => m.role !== "coordinator" && !m.killed);
    if (liveWorkers.length) await this.killWorkers(id, "coordinator", { name: "all" });
    for (const key of [...this.workers.keys()]) if (key.startsWith(`${id}:`)) this.workers.delete(key);
    for (const [tid, ref] of [...this.threadIndex.entries()]) if (ref.swarmId === id) this.threadIndex.delete(tid);
    this.bridge.revokeSwarm(id);
    try { fs.rmSync(path.join(this.dataDir, "worktrees", id), { recursive: true, force: true }); } catch {}
    return this.board.deleteSwarm(id);
  }

  async _tryDeleteThreadTree(swarmId, member) {
    const session = this.board.sessions.get(swarmId);
    if (!session || !member?.threadId) return;
    if (member.pure) {
      this.threadIndex.delete(member.threadId);
      this.board.updateMember(swarmId, member.name, { threadId: null, threadPendingDelete: false });
      return;
    }
    if (Object.values(session.members).some((c) => c.forkParent === member.name && (!c.killed || Boolean(c.threadId)))) {
      return void this.board.updateMember(swarmId, member.name, { threadPendingDelete: true });
    }
    const tid = member.threadId;
    if ((member.engine || "codex") === "codex" && (this.appServer.ready || this.appServer.loadedThreads.has(tid))) {
      await this.appServer.deleteThread(tid).catch(() => {});
    }
    this.threadIndex.delete(tid);
    this.board.updateMember(swarmId, member.name, { threadId: null, threadPendingDelete: false });
    const parent = member.forkParent ? session.members[member.forkParent] : null;
    if (parent?.threadPendingDelete && parent.threadId) await this._tryDeleteThreadTree(swarmId, parent);
  }

  postMessage(swarmId, { agent = "coordinator", channel, replyTo = null, silent = false, text, kind = "post", autoPosted = false, artifacts = [], contextId = null }) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    const targetCh = channel || (agent !== "coordinator" ? defaultCh(session, session.members[agent]) : "main");
    const routing = { woken: [], steered: [], queued: [], skippedPure: [], circuitBroken: [] };
    this._lastRouting = routing;
    try {
      const post = this.board.appendPost(session.swarmId, {
        agent,
        channel: targetCh,
        replyTo,
        silent: Boolean(silent),
        text,
        kind,
        autoPosted,
        artifacts,
      });
      return { swarmId: session.swarmId, post, ...routing };
    } finally {
      this._lastRouting = null;
    }
  }

  readBoard(swarmId, opts = {}) {
    const id = this.board.resolveSwarm(swarmId, { contextId: opts.contextId }).swarmId;
    return opts.status ? this.board.getStatusTable(id) : this.board.readPosts(id, opts);
  }

  waitForBoard(swarmId, { mode = "mentions", since = 0, workers = null, timeoutSec = 120, maxTimeoutSec = 145, contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    if (this.cliMode) this.board.syncSwarmFromDisk?.(session.swarmId);
    assert(Number.isInteger(since) && since >= 0, "since must be a non-negative integer.");
    assert(mode === "all_done" || mode === "mentions" || mode === "any", `Invalid wait mode "${mode}". Expected "all_done", "mentions", or "any".`);
    const waitMs = Math.max(1, Math.min(Number(timeoutSec) || 120, Math.max(1, Number(maxTimeoutSec) || 145))) * 1000;

    const targetNames = Array.isArray(workers) && workers.length
      ? new Set(workers.map((w) => String(w).trim().replace(/^@/, "")).filter(Boolean))
      : null;

    const isWorkerBusy = (w) => Boolean(w && !w.killed && (w.state === "working" || w.retrying || this.isWorkerQueued(session.swarmId, w.name)));
    const isUrgentPost = (p) => {
      if (!p || p.agent === "coordinator" || p.silent) return false;
      if (p.kind === "stall" || p.kind === "system" || /\[(?:error|stall|blocked|scope)\]/i.test(p.text || "")) return true;
      if (p.autoPosted) return false;
      if (this.board.doesPostWakeMember(session, "coordinator", p, { mentionsOnly: true })) return true;
      return false;
    };
    const wakesCoord = (p) => {
      if (mode === "all_done") return isUrgentPost(p);
      return this.board.doesPostWakeMember(session, "coordinator", p, { mentionsOnly: mode === "mentions" });
    };

    const getTargetMembers = () => {
      const all = Object.values(session.members).filter((m) => m.role !== "coordinator");
      if (!targetNames) return all.filter((m) => !m.killed);
      return all.filter((m) => targetNames.has(m.name));
    };

    const buildWorkerSummaries = () => getTargetMembers().map((w) => ({
      name: w.name,
      state: w.state,
      engine: w.engine || "codex",
      turns: w.turns || 0,
      last_post_seq: w.last_post_seq || 0,
      lastError: w.lastError || null,
      scopeViolations: Array.isArray(w.scopeViolations) ? w.scopeViolations : [],
      artifacts: this.artifacts.list(session.swarmId).filter((a) => a.author === w.name).map((a) => ({ id: a.id, uri: a.uri, title: a.title })),
    }));

    const reply = (timedOut, reason, messages) => {
      const coord = session.members.coordinator;
      const allNew = session.posts.filter((p) => p.seq > since);
      const resultMsgs = mode === "all_done" ? allNew : messages;
      if (!this.cliMode && resultMsgs.length && resultMsgs.at(-1).seq > (coord.read_seq || 0)) {
        this.board.updateMember(session.swarmId, "coordinator", { read_seq: resultMsgs.at(-1).seq });
      }
      return {
        swarmId: session.swarmId,
        mode,
        timedOut,
        reason,
        head: session.head,
        messages: resultMsgs,
        ...(mode === "all_done" ? { workers: buildWorkerSummaries() } : {}),
        status: this.board.getStatusTable(session.swarmId),
      };
    };

    const checkImmediate = () => {
      if (mode === "all_done") {
        const targets = getTargetMembers();
        const anyBusy = targets.some((w) => !w.killed && isWorkerBusy(w));
        if (!anyBusy) return { done: true, reason: "all_done", messages: session.posts.filter((p) => p.seq > since) };
        const urgent = session.posts.filter((p) => p.seq > since && isUrgentPost(p));
        if (urgent.length) return { done: true, reason: "urgent", messages: urgent };
        return { done: false };
      }
      const matching = session.posts.filter((p) => p.seq > since && wakesCoord(p));
      if (matching.length) return { done: true, reason: mode, messages: matching };
      return { done: false };
    };

    const imm = checkImmediate();
    if (imm.done) return Promise.resolve(reply(false, imm.reason, imm.messages));

    if (!this.cliMode) {
      this.board.updateMember(session.swarmId, "coordinator", {
        state: "waiting",
        parked_on: { mode, since, ...(targetNames ? { workers: [...targetNames] } : {}) },
      });
      this._ensureStallTimer(session.swarmId);
    }

    return new Promise((resolve) => {
      const waiters = this.coordWaiters.get(session.swarmId) || new Set();
      this.coordWaiters.set(session.swarmId, waiters);
      let settled = false;
      let watcher = null;

      const done = (timedOut, reason, msgs) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.board.off("post", onPost);
        this.board.off("member", onMember);
        waiters.delete(cancel);
        try { watcher?.close(); } catch {}
        resolve(reply(timedOut, reason, msgs));
      };

      const cancel = () => done(true, "timeout", session.posts.filter((p) => p.seq > since && wakesCoord(p)));
      const recheck = () => {
        const res = checkImmediate();
        if (res.done) done(false, res.reason, res.messages);
      };
      const onPost = ({ swarmId: sid }) => { if (sid === session.swarmId) queueMicrotask(recheck); };
      const onMember = ({ swarmId: sid }) => { if (sid === session.swarmId && mode === "all_done") queueMicrotask(recheck); };

      const timer = setTimeout(cancel, waitMs);
      waiters.add(cancel);
      this.board.on("post", onPost);
      this.board.on("member", onMember);

      if (this.cliMode) {
        try {
          watcher = fs.watch(session.dir, () => {
            try {
              this.board.syncSwarmFromDisk?.(session.swarmId);
              recheck();
            } catch {}
          });
          watcher.on("error", () => {});
        } catch {}
        try { this.board.syncSwarmFromDisk?.(session.swarmId); recheck(); } catch {}
      }
    });
  }

  _routePost(swarmId, post) {
    const session = this.board.sessions.get(swarmId);
    if (!session || post.silent) return;
    const isCoordPost = post.agent === "coordinator";
    const isPeerPost = !isCoordPost && post.agent !== "monitor";
    const maxPeerWakes = envInt("SWARM2_MAX_PEER_WAKES", 6, 1, 50);

    for (const w of this._live(session)) {
      if (!this.board.doesPostWakeMember(session, w, post, { mentionsOnly: w.parked_on?.mode !== "anything" })) continue;
      if (w.pure && (w.turns || 0) >= 1) {
        this._lastRouting?.skippedPure.push(w.name);
        continue;
      }
      if (isCoordPost && w.peerWakeStreak) {
        this.board.updateMember(swarmId, w.name, { peerWakeStreak: 0 });
      } else if (isPeerPost) {
        const nextStreak = (w.peerWakeStreak || 0) + 1;
        if (nextStreak > maxPeerWakes) {
          this._lastRouting?.circuitBroken.push(w.name);
          this.board.appendPost(swarmId, {
            agent: "monitor",
            channel: defaultCh(session, w),
            kind: "stall",
            text: `@coordinator [stall] peer ping-pong circuit breaker tripped for @${w.name} (${maxPeerWakes} consecutive peer wakeups without coordinator input, triggered by #${post.seq} from @${post.agent}). Intervene or send a coordinator post to reset.`,
          });
          continue;
        }
        this.board.updateMember(swarmId, w.name, { peerWakeStreak: nextStreak });
      }

      const ws = this._ws(swarmId, w.name);
      const enqueue = () => {
        ws.wakeups.add(post.seq);
        ws.pendingWakeMeta.push({
          seq: post.seq,
          channel: post.channel || "main",
          replyTo: post.replyTo ?? null,
          rootSeq: post.rootSeq ?? (post.replyTo != null ? post.replyTo : null),
        });
        if (!ws.queuedAt) ws.queuedAt = nowIso();
        this._scheduleWorker(swarmId, w.name);
      };

      const e = w.engine || "codex";
      const steerText = `[Board update]\n${formatPosts([post])}`;
      const canSteer = e === "codex" && !w.pure && w.state === "working" && !w.retrying && !ws.modelReset && ws.active?.turnId;
      // Non-steering CLI harnesses coalesce multiple wakeups arriving while working
      // into ONE single resumed turn (preserving replyTo/rootSeq & channel).
      if (canSteer) {
        this._lastRouting?.steered.push(w.name);
        const markRead = () => { if (post.seq > (w.read_seq || 0)) this.board.updateMember(swarmId, w.name, { read_seq: post.seq }); };
        void this.appServer.steerTurn({ threadId: w.threadId, expectedTurnId: ws.active.turnId, text: steerText }).then(markRead, enqueue);
      } else {
        const stats = this.slots.stats();
        const wasBusy = w.state === "working" || stats.active >= stats.max || Boolean(ws.loop);
        enqueue();
        (wasBusy ? this._lastRouting?.queued : this._lastRouting?.woken)?.push(w.name);
      }
    }
  }

  isWorkerQueued(swarmId, name) {
    const key = workerKey(swarmId, name);
    const m = this.board.sessions.get(swarmId)?.members[name];
    const ws = this.workers.get(key);
    if (!m || m.killed || m.state === "working") return false;
    return Boolean(
      (ws && (ws.wakeups.size > 0 || ws.initialPrompt || ws.inAcquire)) ||
      (typeof this.slots.queueInfoFor === "function" && this.slots.queueInfoFor(key))
    );
  }

  getLiveText(swarmId, name) {
    const a = this.workers.get(workerKey(swarmId, name))?.active;
    return a?.lastItemId ? (a.deltas.get(a.lastItemId) || "") : "";
  }

  _scheduleWorker(swarmId, name) {
    const ws = this._ws(swarmId, name);
    if (this.closed || ws.loop) return;
    ws.loop = (async () => {
      while (!this.closed) {
        const session = this.board.sessions.get(swarmId);
        const m = session?.members[name];
        if (!m || m.killed || (!ws.initialPrompt && !ws.wakeups.size)) return;

        const intro = ws.initialPrompt;
        const introCtx = ws.initialReplyContext;
        ws.initialPrompt = null;
        ws.initialReplyContext = null;
        const queuedAt = ws.queuedAt;
        ws.queuedAt = null;
        const triggers = new Set(ws.wakeups);
        ws.wakeups.clear();
        const metaBatch = ws.pendingWakeMeta.splice(0);

        const prevRead = m.read_seq || 0;
        const posts = triggers.size
          ? session.posts.filter((p) => p.agent !== name && ((p.seq > prevRead && this.board.isPostVisibleTo(session, name, p)) || triggers.has(p.seq)))
          : [];
        if (posts.length && posts.at(-1).seq > prevRead) {
          this.board.updateMember(swarmId, name, { read_seq: posts.at(-1).seq });
        }

        // Preserve triggering replyTo/rootSeq & channel context for this turn.
        const latestThreadMeta = [...metaBatch].reverse().find((x) => x.rootSeq != null);
        const latestMeta = metaBatch.at(-1);
        const replyContext = latestThreadMeta
          ? { channel: latestThreadMeta.channel, replyTo: latestThreadMeta.rootSeq, rootSeq: latestThreadMeta.rootSeq }
          : latestMeta
            ? { channel: latestMeta.channel, replyTo: null, rootSeq: null }
            : (introCtx || { channel: defaultCh(session, m), replyTo: null, rootSeq: null });

        const threadHint = replyContext.rootSeq != null
          ? `[Context: reply inside thread root #${replyContext.rootSeq} in #${replyContext.channel}]`
          : "";
        const prompt = [
          intro,
          posts.length ? `New board message(s) for @${name}${posts.length > 1 ? ` (${posts.length} coalesced)` : ""}:\n\n${formatPosts(posts)}` : "",
          threadHint,
        ].filter(Boolean).join("\n\n");
        if (!prompt) continue;
        await this._executeTurnWithRetry(swarmId, name, ws, prompt, { queuedAt, replyContext });
      }
    })().finally(() => {
      ws.loop = null;
      if (!this.closed && this.isWorkerQueued(swarmId, name)) this._scheduleWorker(swarmId, name);
    });
  }

  _handleFinalAnswerPost(session, fresh, out, replyContext) {
    if (out.postedDuringTurn || !out.finalAnswer || !out.finalAnswer.trim()) return;
    const trimmed = out.finalAnswer.trim();
    const spillChars = envInt("SWARM2_ARTIFACT_SPILL_CHARS", DEFAULT_SPILL_CHARS, 100);
    const targetCh = replyContext?.channel && session.channels[replyContext.channel] && !session.channels[replyContext.channel].archived
      ? replyContext.channel
      : defaultCh(session, fresh);
    const replyTo = replyContext?.rootSeq ?? replyContext?.replyTo ?? null;
    const targetMention = `@${fresh.addedBy || "coordinator"}`;

    if (trimmed.length > spillChars) {
      const art = this.artifacts.put(session.swarmId, {
        title: `${fresh.name} output (turn ${fresh.turns || 1})`,
        content: trimmed,
        author: fresh.name,
        mimeType: "text/markdown",
        channel: targetCh,
        autoSpill: true,
      });
      const preview = makeSpillPreview(trimmed, SPILL_PREVIEW_CHARS);
      const body = `${targetMention} [done] Output spilled (${trimmed.length} chars) -> ${art.uri}\n\n${preview}`;
      try {
        this.postMessage(session.swarmId, {
          agent: fresh.name,
          channel: targetCh,
          replyTo,
          text: body,
          autoPosted: true,
          artifacts: [art.id],
        });
      } catch {}
      return;
    }

    const safe = trimmed.replace(/(?<![A-Za-z0-9_.-])@#main(?![A-Za-z0-9_-])/gi, "@all");
    const hasAt = /(?<![A-Za-z0-9_.-])@#?[a-z0-9][a-z0-9_-]{0,31}(?![A-Za-z0-9_-])/i.test(safe);
    try {
      this.postMessage(session.swarmId, {
        agent: fresh.name,
        channel: targetCh,
        replyTo,
        text: hasAt || replyTo != null ? safe : `${targetMention} ${safe}`,
        autoPosted: true,
      });
    } catch {}
  }

  async _executeTurnWithRetry(swarmId, name, ws, initialPrompt, { queuedAt = null, replyContext = null } = {}) {
    const key = workerKey(swarmId, name);
    const maxRetries = envInt("SWARM2_MAX_RETRIES", 3, 0, 6);
    const idlePatch = { state: "waiting", retrying: false, nextRetryAt: null, queueInfo: null };
    const turnStartedAt = nowIso();
    let hadProgress = false;
    let firstProgressAt = null;
    let commandCount = 0;
    let startupRitualCount = 0;
    let interactiveHangSuspected = false;

    for (let attempt = 0, prompt = initialPrompt; ; attempt++) {
      const session = this.board.sessions.get(swarmId);
      const m = session?.members[name];
      if (!m || m.killed || this.closed) return;
      ws.abort = new AbortController();
      const cwd = m.workspace?.actualCwd || session.meta.cwd;
      const checkoutId = getGitCheckoutIdentity(cwd);
      const holdsWriteLock = m.sandbox === "workspace-write" || (m.sandbox === "danger-full-access" && Array.isArray(m.ownedPaths) && m.ownedPaths.length > 0);
      const slotMeta = {
        swarmId,
        name,
        addedBy: m.addedBy || "coordinator",
        isWriter: holdsWriteLock,
        workspaceMode: m.workspace?.mode === "worktree" ? "worktree" : "shared",
        checkoutRoot: m.workspace?.mode === "worktree"
          ? resolveCanonicalPath(m.workspace.worktreeRoot || cwd)
          : (checkoutId.topLevel || checkoutId.canonicalPath),
        ownedPaths: holdsWriteLock ? (Array.isArray(m.ownedPaths) && m.ownedPaths.length ? m.ownedPaths : ["*"]) : [],
      };
      ws.inAcquire = true;
      try {
        await this.slots.acquire(key, ws.abort.signal, slotMeta);
      } catch {
        ws.abort = null;
        return;
      } finally {
        ws.inAcquire = false;
      }

      let out;
      try {
        const liveM = this.board.sessions.get(swarmId)?.members[name];
        if (!liveM || liveM.killed || this.closed) return;
        const e = liveM.engine || "codex";
        if (e === "codex") {
          out = liveM.pure
            ? await this._runPureCodexTurn(session, liveM, ws, prompt, replyContext)
            : await this._runCodexTurn(session, liveM, ws, prompt, replyContext);
        } else {
          out = await this._runCliDriverTurn(session, liveM, ws, prompt, replyContext, this._driverFor(e));
        }
        if (out.firstProgressAt && !firstProgressAt) firstProgressAt = out.firstProgressAt;
        commandCount += out.commandCount || 0;
        startupRitualCount += out.startupRitualCount || 0;
        interactiveHangSuspected ||= Boolean(out.interactiveHangSuspected);
      } catch (err) {
        out = { status: "failed", error: { message: err.message }, finalAnswer: "", postedDuringTurn: false, progressItems: 0 };
      } finally {
        this.slots.release(key);
        ws.active = null;
        ws.abort = null;
      }

      const fresh = this.board.sessions.get(swarmId)?.members[name];
      if (!fresh || fresh.killed || this.closed) return;
      hadProgress ||= out.progressItems > 0;
      const emitTelemetry = (outcome, errorKind = null) => {
        recordRuntimeTurnTelemetry(this.dataDir, {
          swarmId,
          contextId: session.meta.contextId || null,
          workerName: name,
          turn: fresh.turns || 1,
          threadId: fresh.threadId || null,
          engine: fresh.engine || "codex",
          backend: fresh.backend || backendFor(fresh.engine || "codex", fresh.pure),
          pure: Boolean(fresh.pure),
          model: fresh.resolvedModel || fresh.model || null,
          effort: fresh.effort || defaultEffortForEngine(fresh.engine || "codex"),
          sandbox: fresh.sandbox,
          worktree: fresh.workspace?.mode === "worktree",
          collab: Boolean(fresh.collab),
          canSpawn: Boolean(fresh.canSpawn),
          outcome,
          errorKind,
          retryCount: attempt,
          queuedAt,
          startedAt: turnStartedAt,
          firstProgressAt,
          finishedAt: nowIso(),
          promptBytes: Buffer.byteLength(initialPrompt || "", "utf8"),
          commandCount,
          startupRitualCount,
          interactiveHangSuspected,
          peerWakeStreak: fresh.peerWakeStreak || 0,
          usage: out.usage || fresh.usage,
          usageComplete: Boolean(fresh.usageComplete || out.usage),
          transcriptFile: this.board.transcriptFilePath(swarmId, name),
          compress: true,
        });
      };

      if (out.status === "completed") {
        this.board.updateMember(swarmId, name, {
          ...idlePatch,
          retryCount: 0,
          lastError: null,
          parked_on: { mode: "mentions", since: fresh.read_seq || 0 },
        });
        this._handleFinalAnswerPost(session, fresh, out, replyContext);
        emitTelemetry("succeeded", null);
        return;
      }
      if (out.status === "interrupted") {
        this.board.updateMember(swarmId, name, { ...idlePatch, state: fresh.killed ? "killed" : "waiting" });
        emitTelemetry(fresh.killed ? "killed" : "paused", null);
        return;
      }

      const cls = classifyTurnError(out.error);
      // Hard-quota 0-retry fail-fast; transient backoff retry.
      if (cls.retryable && attempt < maxRetries && !fresh.killed && !this.closed) {
        const delayMs = retryDelayMs(attempt + 1);
        this.board.updateMember(swarmId, name, {
          state: "waiting",
          retrying: true,
          retryCount: attempt + 1,
          nextRetryAt: new Date(Date.now() + delayMs).toISOString(),
          lastActivity: `Retrying (${attempt + 1}/${maxRetries}, ${cls.kind}): ${cls.message.slice(0, 100)}`,
        });
        this.board.appendTranscript(swarmId, name, { type: "retry", code: cls.code, attempt: attempt + 1, maxRetries, message: `${cls.message} (${delayMs}ms)` });
        ws.abort = new AbortController();
        await abortableSleep(delayMs, ws.abort.signal);
        ws.abort = null;
        prompt = !fresh.pure && hadProgress ? RESUME_RETRY_PROMPT : initialPrompt;
        continue;
      }

      this.board.updateMember(swarmId, name, {
        ...idlePatch,
        lastError: { code: cls.code, kind: cls.kind, message: cls.message, retryable: cls.retryable, at: nowIso() },
        lastActivity: `Failed (${cls.kind}): ${cls.message.slice(0, 120)}`,
      });
      this.board.appendTranscript(swarmId, name, { type: "error", code: cls.code, kind: cls.kind, message: cls.message });
      this.postMessage(swarmId, {
        agent: "monitor",
        channel: defaultCh(session, fresh),
        kind: "system",
        text: `@${fresh.addedBy || "coordinator"} [error] worker ${name} turn failed (${cls.code}/${cls.kind}): ${cls.message.slice(0, 220)}.${fresh.pure ? "" : ` Switch model with swarm2_worker{action:"model"} or re-ping to retry.`}`,
      });
      emitTelemetry("failed", cls.kind || cls.code);
      return;
    }
  }

  async _runCliDriverTurn(session, member, ws, text, replyContext, driver) {
    const swarmId = session.swarmId;
    const name = member.name;
    const engine = member.engine || "dsh";
    const key = workerKey(swarmId, name);
    const cwd = member.workspace?.actualCwd || session.meta.cwd;
    const instructions = buildWorkerInstructions(session, member, { rulesFile: this.rulesFile });
    const enableBridge = Boolean(member.collab && !member.pure && engine !== "agy");
    const canSpawn = Boolean(member.canSpawn && !member.pure && engine !== "agy");
    const engineMeta = this.getEngines()[engine] || {};
    const eLabel = engineMeta.label || ENGINE_META[engine]?.label || engine;

    // Zero-bridge fast path: ONLY start bridge & issue token when collab or canSpawn is enabled.
    let bridgeSocketPath = null;
    let bridgeToken = null;
    if (enableBridge || canSpawn) {
      bridgeSocketPath = await this.bridge.ensureStarted();
      bridgeToken = this.bridge.issueToken(swarmId, name);
    }

    const modelReset = Boolean(ws.modelReset);
    ws.modelReset = false;

    const forkParentMember = member.forkPending && member.forkParent ? session.members[member.forkParent] : null;
    const forkSession = Boolean(forkParentMember?.threadId);
    const startThreadId = forkSession ? forkParentMember.threadId : (member.threadId || null);

    const active = {
      swarmId,
      name,
      engine,
      threadId: startThreadId,
      turnId: `${engine}-${Date.now()}`,
      replyContext,
      postedDuringTurn: false,
      progressItems: 0,
      commandCount: 0,
      startupRitualCount: 0,
      interactiveHangSuspected: false,
      firstProgressAt: null,
      turnUsage: null,
      deltas: new Map(),
      lastItemId: null,
      finalAnswer: "",
      lastAgentText: "",
      scopeViolationPaths: new Set((member.scopeViolations || []).map((v) => v.path)),
      finish: () => { ws.abort?.abort(); },
    };
    ws.active = active;
    this.board.updateMember(swarmId, name, {
      state: "working",
      retrying: false,
      nextRetryAt: null,
      queueInfo: null,
      turns: (member.turns || 0) + 1,
      lastActivity: `Starting ${member.pure ? "pure " : ""}${eLabel}...`,
      ...(forkSession ? { forkPending: false } : {}),
    });

    const res = await driver.runTurn({
      workerKey: key,
      swarmId,
      sessionDir: session.dir,
      workerName: name,
      cwd,
      workspace: member.workspace,
      sandbox: member.sandbox,
      network: Boolean(member.network),
      ownedPaths: Array.isArray(member.ownedPaths) ? [...member.ownedPaths] : [],
      model: member.model || null,
      effort: member.effort || defaultEffortForEngine(engine),
      pure: Boolean(member.pure),
      enableBridge,
      canSpawn,
      prompt: text,
      instructions,
      threadId: startThreadId,
      forkSession,
      modelReset,
      bridgeSocketPath,
      bridgeToken,
      customSpec: engineMeta.customSpec || null,
      env: engineMeta.env || null,
      signal: ws.abort?.signal,
      onEvent: (ev) => {
        if (ev.type === "threadStarted" && ev.threadId) {
          active.threadId = ev.threadId;
          if (!member.pure) this.threadIndex.set(ev.threadId, { swarmId, name });
          this.board.updateMember(swarmId, name, {
            threadId: ev.threadId,
            ...(ev.model ? { resolvedModel: ev.model } : {}),
          });
        } else if (ev.type === "resolvedModel" && ev.model) {
          this.board.updateMember(swarmId, name, { resolvedModel: ev.model });
        } else if (ev.type === "delta" && typeof ev.delta === "string") {
          const now = nowIso();
          if (!active.firstProgressAt) active.firstProgressAt = now;
          const id = ev.itemId || "_default";
          const next = (active.deltas.get(id) || "") + ev.delta;
          active.deltas.set(id, next);
          active.lastItemId = id;
          const line = next.trim().split(/\r?\n/).at(-1)?.slice(0, 110);
          const m = this._memberOf(active);
          if (m) {
            if (line) m.lastActivity = line;
            m.lastProgressAt = now;
          }
        } else if (ev.type === "usage" && ev.usage) {
          active.turnUsage = ev.usage;
          this.board.updateMember(swarmId, name, { usage: ev.usage, usageReported: true, usageComplete: true });
        } else if (ev.type === "item") {
          this._onItemEvent(active, ev.phase, ev.item);
        }
      },
    });

    if (res.threadId && res.threadId !== active.threadId) {
      if (!member.pure) this.threadIndex.set(res.threadId, { swarmId, name });
      this.board.updateMember(swarmId, name, { threadId: res.threadId });
    }
    if (res.resolvedModel) {
      this.board.updateMember(swarmId, name, { resolvedModel: res.resolvedModel });
    }
    return {
      status: res.status || "failed",
      error: res.error || null,
      postedDuringTurn: active.postedDuringTurn,
      progressItems: active.progressItems,
      firstProgressAt: active.firstProgressAt,
      commandCount: active.commandCount,
      startupRitualCount: active.startupRitualCount,
      interactiveHangSuspected: active.interactiveHangSuspected,
      usage: res.usage || active.turnUsage,
      finalAnswer: res.finalAnswer || active.finalAnswer || active.lastAgentText || [...active.deltas.values()].join(""),
    };
  }

  _runDshTurn(session, member, ws, text, replyContext) {
    return this._runCliDriverTurn(session, member, ws, text, replyContext, this.drivers.dsh);
  }

  async _runPureCodexTurn(session, member, ws, text, replyContext) {
    const swarmId = session.swarmId;
    const name = member.name;
    const cwd = member.workspace?.actualCwd || session.meta.cwd;
    const instructions = buildWorkerInstructions(session, member, { rulesFile: this.rulesFile });
    const fullPrompt = `${instructions}\n\n${text}`;
    const lastMessageFile = path.join(session.dir, "pure", `${name}-t${(member.turns || 0) + 1}.last.md`);
    const checkoutId = getGitCheckoutIdentity(cwd);
    const active = {
      swarmId,
      name,
      engine: "codex",
      threadId: null,
      turnId: null,
      replyContext,
      postedDuringTurn: false,
      progressItems: 0,
      commandCount: 0,
      startupRitualCount: 0,
      interactiveHangSuspected: false,
      firstProgressAt: null,
      deltas: new Map(),
      lastItemId: null,
      finalAnswer: "",
      lastAgentText: "",
      scopeViolationPaths: new Set((member.scopeViolations || []).map((v) => v.path)),
      finish: () => { ws.abort?.abort(); },
    };
    ws.active = active;
    this.board.updateMember(swarmId, name, {
      state: "working",
      retrying: false,
      nextRetryAt: null,
      queueInfo: null,
      turns: (member.turns || 0) + 1,
      lastActivity: "Starting pure Codex...",
    });
    const res = await runPureExecTurn({
      codexBin: this.appServer.codexBin,
      cwd,
      sandbox: member.sandbox,
      network: Boolean(member.network),
      model: member.model || null,
      effort: member.effort || defaultEffortForEngine("codex"),
      prompt: fullPrompt,
      lastMessageFile,
      skipGitRepoCheck: !checkoutId.isGit,
      signal: ws.abort?.signal,
      onEvent: (ev) => {
        if (ev.type === "threadStarted" && ev.threadId) {
          this.board.updateMember(swarmId, name, { threadId: ev.threadId });
        } else if (ev.type === "usage" && ev.usage) {
          this.board.updateMember(swarmId, name, { usage: ev.usage, usageReported: true, usageComplete: true });
        } else if (ev.type === "item") {
          this._onItemEvent(active, ev.phase, ev.item);
        }
      },
    });
    return {
      ...res,
      firstProgressAt: active.firstProgressAt,
      commandCount: active.commandCount,
      startupRitualCount: active.startupRitualCount,
      interactiveHangSuspected: active.interactiveHangSuspected,
    };
  }

  async _runCodexTurn(session, member, ws, text, replyContext) {
    const swarmId = session.swarmId;
    const name = member.name;
    const cwd = member.workspace?.actualCwd || session.meta.cwd;
    let threadId = member.threadId;
    if (!threadId) {
      const instructions = buildWorkerInstructions(session, member, { rulesFile: this.rulesFile });
      const dynamicTools = buildCodexWorkerTools({ collab: Boolean(member.collab), canSpawn: Boolean(member.canSpawn) });
      const opened = member.forkParent
        ? await this.appServer.forkThread({ threadId: session.members[member.forkParent].threadId, cwd, sandbox: member.sandbox, model: member.model, developerInstructions: instructions })
        : await this.appServer.startThread({ cwd, sandbox: member.sandbox, model: member.model, developerInstructions: instructions, dynamicTools });
      threadId = opened.threadId;
      this.threadIndex.set(threadId, { swarmId, name });
      this.board.updateMember(swarmId, name, { threadId, resolvedModel: opened.model || member.model || null });
    } else if (!this.appServer.loadedThreads.has(threadId) || ws.modelReset) {
      const swapModel = ws.modelReset ? (member.model || this._localModels().defaultModel || null) : member.model;
      const resumed = await this.appServer.resumeThread({ threadId, cwd, sandbox: member.sandbox, model: swapModel, forceModelSwap: ws.modelReset });
      ws.modelReset = false;
      if (resumed.model) this.board.updateMember(swarmId, name, { resolvedModel: resumed.model });
    }
    const cur = this.board.sessions.get(swarmId)?.members[name];
    if (this.closed || !cur || cur.killed) {
      if (cur?.killed && cur.threadId) await this._tryDeleteThreadTree(swarmId, cur);
      return { status: "interrupted", error: null, postedDuringTurn: false, progressItems: 0, finalAnswer: "" };
    }
    let resolveDone;
    const donePromise = new Promise((r) => { resolveDone = r; });
    const active = {
      swarmId,
      name,
      engine: "codex",
      threadId,
      turnId: null,
      replyContext,
      postedDuringTurn: false,
      progressItems: 0,
      commandCount: 0,
      startupRitualCount: 0,
      interactiveHangSuspected: false,
      firstProgressAt: null,
      turnUsage: null,
      deltas: new Map(),
      lastItemId: null,
      finalAnswer: "",
      lastAgentText: "",
      scopeViolationPaths: new Set((cur.scopeViolations || []).map((v) => v.path)),
      finish: (p) => { if (!active.finished) { active.finished = true; resolveDone(p); } },
    };
    ws.active = active;
    this.board.updateMember(swarmId, name, {
      state: "working",
      retrying: false,
      nextRetryAt: null,
      queueInfo: null,
      turns: (cur.turns || 0) + 1,
      lastActivity: "Starting turn...",
    });
    const started = await this.appServer.startTurn({
      threadId,
      text,
      model: cur.model || null,
      effort: cur.effort || defaultEffortForEngine("codex"),
      sandboxPolicy: toSandboxPolicy(cur.sandbox, cwd, { network: Boolean(cur.network) }),
    });
    active.turnId = started.turnId;
    if (active.finished || this.closed || this.board.sessions.get(swarmId)?.members[name]?.killed) {
      if (active.turnId) void this.appServer.interruptTurn({ threadId, turnId: active.turnId }).catch(() => {});
      active.finish({ status: "interrupted", error: null });
    }
    const completed = await donePromise;
    return {
      status: completed.status || "failed",
      error: completed.error || null,
      postedDuringTurn: active.postedDuringTurn,
      progressItems: active.progressItems,
      firstProgressAt: active.firstProgressAt,
      commandCount: active.commandCount,
      startupRitualCount: active.startupRitualCount,
      interactiveHangSuspected: active.interactiveHangSuspected,
      usage: active.turnUsage,
      finalAnswer: active.finalAnswer || active.lastAgentText || [...active.deltas.values()].join(""),
    };
  }

  _onItemEvent(active, phase, item) {
    if (!active || !item) return;
    const now = nowIso();
    if (!active.firstProgressAt && item.type !== "userMessage") active.firstProgressAt = now;
    const m = this._memberOf(active);
    const log = (entry) => this.board.appendTranscript(active.swarmId, active.name, entry);
    if (m && item.type !== "userMessage") m.lastProgressAt = now;
    if (phase === "completed" && item.type !== "userMessage") active.progressItems++;

    if (item.type === "agentMessage" && phase === "completed" && typeof item.text === "string") {
      active.lastAgentText = item.text;
      if (item.phase === "final_answer") active.finalAnswer = item.text;
      log({ type: "agentMessage", text: item.text, phase: item.phase || null });
      if (m) m.lastActivity = item.text.trim().split(/\r?\n/)[0].slice(0, 110);
    } else if (item.type === "commandExecution") {
      const cmd = String(item.command || "");
      if (phase === "started") {
        active.commandCount++;
        if (active.commandCount <= 5 && STARTUP_RITUAL_RE.test(cmd)) active.startupRitualCount++;
        if (INTERACTIVE_CMD_RE.test(cmd)) active.interactiveHangSuspected = true;
      }
      if (m) m.lastActivity = `${phase === "started" ? "Running" : "Ran"}: ${cmd.slice(0, 90)}`;
      if (phase === "completed") {
        log({
          type: "commandExecution",
          command: cmd,
          status: item.status,
          exitCode: item.exitCode ?? null,
          aggregatedOutput: String(item.aggregatedOutput || "").slice(0, 4000),
        });
      }
    } else if (item.type === "fileChange" && phase === "completed") {
      const changes = (item.changes || []).map((c) => ({ path: c.path, kind: c.kind, diff: String(c.diff || "").slice(0, 3000) }));
      if (m) m.lastActivity = `Edited ${changes.map((c) => c.path).join(", ").slice(0, 90)}`;
      log({ type: "fileChange", status: item.status, changes });
      this._checkScopeViolations(active, m, changes, now);
    } else if (item.type === "dynamicToolCall") {
      const a = item.arguments || {};
      const detail = a.file_path || a.path || a.pattern || a.query || a.text || "";
      if (m) m.lastActivity = `${item.tool || "tool"}${detail ? `: ${String(detail).replace(/\s+/g, " ").slice(0, 80)}` : ""}`;
      if (phase === "completed") {
        log({
          type: "dynamicToolCall",
          tool: item.tool,
          arguments: item.arguments,
          status: item.status,
          success: item.success,
          contentItems: item.contentItems,
        });
      }
    }
  }

  _checkScopeViolations(active, m, changes, now) {
    if (!m || !isWriteSandbox(m.sandbox) || m.workspace?.mode === "worktree") return;
    const session = this.board.sessions.get(active.swarmId);
    const repoRoot = m.workspace?.actualCwd || session?.meta?.cwd;
    const policy = resolveEffectivePolicy(this.dataDir, session?.meta?.policy || null);
    const protectedPaths = Array.isArray(policy.protectedPaths) ? policy.protectedPaths : [];
    const checkOwned = !isWildcardOwned(m.ownedPaths);
    if (!checkOwned && protectedPaths.length === 0) return;
    if (!active.scopeViolationPaths) active.scopeViolationPaths = new Set((m.scopeViolations || []).map((v) => v.path));
    const added = [];
    for (const c of changes) {
      const p = String(c?.path || "").trim();
      if (!p) continue;
      const hitProtected = protectedPaths.length > 0 && isFileWithinOwnedPaths(p, repoRoot, protectedPaths);
      const outsideOwned = checkOwned && !isFileWithinOwnedPaths(p, repoRoot, m.ownedPaths);
      if (!hitProtected && !outsideOwned) continue;
      if (active.scopeViolationPaths.has(p)) continue;
      active.scopeViolationPaths.add(p);
      const rec = {
        path: p,
        kind: hitProtected ? "protected" : (c.kind || "modify"),
        ownedPaths: [...m.ownedPaths],
        ...(hitProtected ? { protectedPaths: [...protectedPaths] } : {}),
        at: now,
      };
      added.push(rec);
      this.board.appendTranscript(active.swarmId, active.name, { type: "scopeViolation", ...rec });
    }
    if (!added.length) return;
    const nextViolations = [...(Array.isArray(m.scopeViolations) ? m.scopeViolations : []), ...added];
    this.board.updateMember(active.swarmId, active.name, { scopeViolations: nextViolations });
    for (const v of added) {
      try {
        const msg = v.kind === "protected"
          ? `@coordinator [scope] worker ${active.name} edited protected path "${v.path}" (protectedPaths: [${protectedPaths.join(", ")}]).`
          : `@coordinator [scope] worker ${active.name} edited "${v.path}" outside its ownedPaths [${m.ownedPaths.join(", ")}].`;
        this.postMessage(active.swarmId, {
          agent: "monitor",
          channel: "main",
          kind: "system",
          text: msg,
        });
      } catch {}
    }
  }

  async _handleDynamicToolCall(params) {
    const ref = this.threadIndex.get(params?.threadId);
    if (!ref) return { success: false, text: "Unknown or killed worker thread." };
    return this._handleWorkerToolCall(ref.swarmId, ref.name, params.tool, params.arguments);
  }

  async _handleWorkerToolCall(swarmId, name, tool, rawArgs) {
    const worker = this.board.sessions.get(swarmId)?.members[name];
    if (!worker || worker.killed) return { success: false, text: "Unknown or killed worker thread." };
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    const ok = (data) => ({ success: true, text: JSON.stringify(data) });
    try {
      if (tool === "post_message") {
        assert(worker.collab && !worker.pure, `Permission denied: @${name} has collab=false and cannot post to the board.`);
        const r = this.postMessage(swarmId, {
          agent: name,
          channel: args.channel,
          replyTo: args.replyTo ?? null,
          silent: Boolean(args.silent),
          text: args.text,
        });
        const active = this.workers.get(workerKey(swarmId, name))?.active;
        if (active) active.postedDuringTurn = true;
        return ok({ seq: r.post.seq, channel: r.post.channel, replyTo: r.post.replyTo ?? null, rootSeq: r.post.rootSeq ?? null, silent: Boolean(r.post.silent), woken: r.woken, steered: r.steered, queued: r.queued });
      }
      if (tool === "read_board") {
        assert(worker.collab && !worker.pure, `Permission denied: @${name} has collab=false and cannot read the board.`);
        return ok(this.readBoard(swarmId, { ...args, viewer: name }));
      }
      if (tool === "artifact") {
        const action = args.action || "list";
        if (action === "list") return ok(this.artifacts.list(swarmId));
        if (action === "get") return ok(this.artifacts.get(swarmId, args.id, { maxChars: args.maxChars }));
        if (action === "put") {
          return ok(this.artifacts.put(swarmId, {
            id: args.id,
            title: args.title,
            content: args.content,
            author: name,
            mimeType: args.mimeType || "text/markdown",
            channel: defaultCh(this.board.sessions.get(swarmId), worker),
          }));
        }
        throw new Error(`Unsupported artifact action "${action}".`);
      }
      if (tool === "spawn_helper" || tool === "spawn_dsh") {
        const wEngine = worker.engine || "codex";
        const wCaps = this.getEngines()[wEngine]?.capabilities || {};
        assert(worker.canSpawn === true && wCaps.canSpawn === true,
          `Permission denied: @${name} (${wEngine}) cannot call ${tool}.`);
        if (tool === "spawn_dsh" && args.engine !== undefined && this._normalizeEngine(args.engine) !== "dsh") {
          throw new Error('spawn_dsh only spawns DSH helpers (engine="dsh"). Use spawn_helper to choose another harness.');
        }
        const childEngine = tool === "spawn_dsh" ? "dsh" : (args.engine || undefined);
        const r = this.spawnWorkers(swarmId, name, { ...args, ...(childEngine ? { engine: childEngine } : {}), canSpawn: false });
        return ok({
          added: r.members.map((m) => ({ name: m.name, engine: m.engine, sandbox: m.sandbox, ownedPaths: m.ownedPaths, collab: m.collab })),
          channel: r.channel,
          briefSeqs: r.briefSeqs,
        });
      }
      if (tool === "manage_helpers") {
        const wEngine = worker.engine || "codex";
        const wCaps = this.getEngines()[wEngine]?.capabilities || {};
        assert(worker.canSpawn === true && wCaps.canSpawn === true,
          `Permission denied: @${name} (${wEngine}) cannot call manage_helpers.`);
        const action = args.action || "status";
        if (action === "status") {
          const session = this.board.sessions.get(swarmId);
          const helpers = this._live(session).filter((m) => m.addedBy === name).map((m) => {
            const em = this._enrichMember(swarmId, m);
            return { name: em.name, state: em.state, engine: em.engine, sandbox: em.sandbox, ownedPaths: em.ownedPaths, turns: em.turns || 0, last_post_seq: em.last_post_seq || 0, lastActivity: em.lastActivity, lastError: em.lastError, queued: em.queued, queueReason: em.queueReason };
          });
          return ok({ helpers });
        }
        if (action === "interrupt") return ok(await this.interruptWorker(swarmId, name, { name: args.name }));
        if (action === "kill") return ok(await this.killWorkers(swarmId, name, { name: args.name }));
        throw new Error(`Unsupported manage_helpers action "${action}".`);
      }
      return { success: false, text: `Unknown worker tool "${tool}".` };
    } catch (err) {
      return { success: false, text: `Error: ${err.message}` };
    }
  }

  _worktreeMembers(session, names) {
    if (!Array.isArray(names) || !names.length) return this._live(session).filter((m) => m.workspace?.mode === "worktree");
    return names.map((n) => {
      const m = session.members[n];
      assert(m && !m.killed, `Live worker "@${n}" not found.`);
      return m;
    });
  }

  runMergeCheck(swarmId, { workers, contextId = null } = {}) {
    return mergeCheck(this._worktreeMembers(this.board.resolveSwarm(swarmId, { contextId }), workers));
  }

  runIntegrate(swarmId, { workers, dryRun = false, includeUntracked = true, strategy = "patch", contextId = null } = {}) {
    const session = this.board.resolveSwarm(swarmId, { contextId });
    return integrateWorktrees({
      baseCwd: session.meta.cwd,
      members: this._worktreeMembers(session, workers),
      dryRun,
      includeUntracked,
      strategy,
    });
  }

  getWorktreeOverview(swarmId) {
    const session = this.board.sessions.get(swarmId);
    const wt = session ? this._worktreeMembers(session) : [];
    if (wt.length < 2 || wt.some((m) => m.state === "working")) return null;
    try { return mergeCheck(wt); } catch { return null; }
  }

  _ensureStallTimer(swarmId) {
    if (this.closed || this.cliMode || this.stallTimers.has(swarmId)) return;
    const timer = setInterval(() => { try { this.checkStall(swarmId); } catch {} }, envInt("SWARM2_STALL_INTERVAL_MS", 90_000, 20));
    timer.unref?.();
    this.stallTimers.set(swarmId, timer);
  }

  getStallState(swarmId) {
    const st = this.stallState.get(swarmId);
    return { dormant: !this.stallTimers.has(swarmId), lastAlertSeq: st?.lastAlertSeq ?? null, alertCount: st?.alertCount ?? 0 };
  }

  checkStall(swarmId, { now = Date.now(), ignoreGrace = false } = {}) {
    const session = this.board.sessions.get(swarmId);
    if (!session) return null;
    const live = this._live(session);
    if (session.meta.doneAt || !live.length) {
      clearInterval(this.stallTimers.get(swarmId));
      this.stallTimers.delete(swarmId);
      return null;
    }
    let st = this.stallState.get(swarmId);
    if (!st) this.stallState.set(swarmId, (st = { tick: 0, lastSig: null, alertCount: 0, lastAlertTick: -99, lastAlertSeq: null, quietTicks: 0, repinged: new Set() }));
    st.tick++;
    if (live.some((w) => w.state === "working" || w.retrying || this.isWorkerQueued(swarmId, w.name))) { st.quietTicks = 0; return null; }

    const parked = (this.coordWaiters.get(swarmId)?.size || 0) > 0;
    const envGrace = envInt("SWARM2_STALL_GRACE_MS", -1, 0);
    const graceMs = parked ? Math.min(envGrace >= 0 ? envGrace : 15_000, 15_000) : (envGrace >= 0 ? envGrace : 180_000);
    const nonStall = session.posts.filter((p) => p.kind !== "stall");
    const lastReal = nonStall.at(-1);
    if (!ignoreGrace && now - Math.max(Date.parse(lastReal?.ts || 0) || 0, Date.parse(session.meta.createdAt || 0) || 0) < graceMs) return null;

    const sinceTime = (lastReal?.ts || session.meta.createdAt || nowIso()).slice(11, 19);
    const diag = this._diagnoseStall(session, live, session.members.coordinator, nonStall, sinceTime, st);
    const sig = `${diag.caseId}:${diag.target}:${lastReal?.seq || 0}:${live.map((w) => `${w.name}:${w.state}:${w.last_post_seq || 0}`).join(",")}`;
    if (st.lastSig === sig) {
      if (st.alertCount >= 3) {
        if (++st.quietTicks >= 5) { clearInterval(this.stallTimers.get(swarmId)); this.stallTimers.delete(swarmId); }
        return null;
      }
      if (st.tick - st.lastAlertTick < 3) return null;
    } else Object.assign(st, { lastSig: sig, alertCount: 0, quietTicks: 0 });
    if (diag.markReping) st.repinged.add(diag.markReping);
    const res = this.postMessage(swarmId, { agent: "monitor", channel: diag.channel || "main", text: diag.text, kind: "stall" });
    Object.assign(st, { alertCount: st.alertCount + 1, lastAlertTick: st.tick, lastAlertSeq: res.post.seq });
    return { caseId: diag.caseId, post: res.post };
  }

  _diagnoseStall(session, live, coord, posts, sinceTime, st) {
    const coordRead = coord.read_seq || 0;
    const wakes = (t, p) => this.board.doesPostWakeMember(session, t, p, { mentionsOnly: true });
    const hit = (caseId, target, text, extra) => ({ caseId, target, text, ...extra });
    const unanswered = new Map();
    const lastByAgent = new Map();
    const lastByCh = new Map();
    const unaddressed = [];
    const unreadCoord = [];

    for (const p of posts) {
      if (p.silent) continue;
      lastByAgent.set(p.agent, p);
      lastByCh.set(p.channel, p);
      for (const w of live) {
        if (!w.pure && w.collab && p.seq > (w.last_post_seq || 0) && wakes(w, p)) unanswered.set(w.name, p);
      }
      if (p.seq > coordRead && p.agent !== "coordinator" && p.agent !== "monitor") {
        if (wakes(coord, p)) unreadCoord.push(p);
        else if (!live.some((w) => wakes(w, p)) && p.channel === "main" && p.rootSeq == null) unaddressed.push(p);
      }
    }
    if (unaddressed.length) return hit("unaddressed", "coordinator", `@coordinator [stall] ${unaddressed.map((p) => `#${p.seq} (${p.agent} in #${p.channel})`).join(", ")} posted to nobody; everyone waiting since ${sinceTime}.`);
    if (unreadCoord.length) return hit("unread_coord", "coordinator", `@coordinator [stall] unread post(s) ${unreadCoord.map((p) => `#${p.seq}`).join(", ")}; all workers waiting since ${sinceTime}.`);

    const waitEdge = new Map();
    for (const w of live) {
      const own = lastByAgent.get(w.name);
      const targets = own && !/\[done\]/i.test(own.text) ? live.filter((o) => o.name !== w.name && wakes(o, own)).map((o) => o.name) : [];
      if (targets.length) waitEdge.set(w.name, { seq: own.seq, targets });
    }
    const findCycle = (cur, stk = []) => {
      const i = stk.indexOf(cur);
      if (i !== -1) return stk.slice(i);
      for (const nxt of waitEdge.get(cur)?.targets || []) {
        const c = findCycle(nxt, [...stk, cur]);
        if (c) return c;
      }
      return null;
    };
    for (const start of waitEdge.keys()) {
      const cyc = findCycle(start);
      if (cyc) return hit("chain", [...cyc].sort().join("<->"), `@coordinator [stall] chain deadlock: ${cyc.map((n) => `${n} (#${waitEdge.get(n).seq})`).join(" -> ")} -> ${cyc[0]}, waiting since ${sinceTime}.`);
    }
    for (const [wName, post] of unanswered) {
      const tag = `${wName}:${post.seq}`;
      const w = session.members[wName];
      const repingCh = session.channels[post.channel] && !session.channels[post.channel].archived ? post.channel : "main";
      if (!st.repinged.has(tag)) return hit("reping", wName, `@${wName} [stall] #${post.seq} is for you.`, { markReping: tag, channel: repingCh });
      return hit("escalate", wName, `@coordinator [stall] worker ${wName} did not respond to #${post.seq} after re-ping${w.lastError ? ` (lastError: ${w.lastError.code})` : ""}; consider swarm2_worker{action:"model"} or reassigning.`);
    }
    for (const ch of Object.values(session.channels)) {
      if (ch.name === "main" || ch.archived) continue;
      const subs = live.filter((w) => (w.channels || []).includes(ch.name));
      const last = lastByCh.get(ch.name);
      if (subs.length >= 2 && last && !/\[done\]/i.test(last.text) && subs.every((w) => waitEdge.has(w.name))) {
        return hit("channel_chain", ch.name, `@coordinator [stall] channel #${ch.name} stalled (members: ${subs.map((w) => w.name).join(", ")}, last #${last.seq} at ${sinceTime}).`);
      }
    }
    return hit("idle", "coordinator", `@coordinator [stall] all ${live.length} live worker(s) waiting since ${sinceTime} (${live.map((w) => `${w.name}:${w.last_post_seq ? `#${w.last_post_seq}` : "—"}`).join(", ")}); waiting on next step or [done].`);
  }

  _assertCanManageMember(session, caller, targetName, { allowSelf = false } = {}) {
    const m = session.members[targetName];
    assert(m && !m.killed, `Live member "@${targetName}" not found.`);
    assert(caller === "coordinator" || (allowSelf && targetName === caller) || m.addedBy === caller, `Permission denied: @${caller} may only manage helpers it added (not @${targetName}).`);
    return m;
  }

  _resolveTargets(session, caller, name, { allowSelf = false } = {}) {
    const live = this._live(session);
    if (name === "all") {
      const list = caller === "coordinator" ? live : live.filter((m) => m.addedBy === caller);
      assert(list.length > 0, "No matching live workers.");
      return list;
    }
    if (session.members[name]) return [this._assertCanManageMember(session, caller, name, { allowSelf })];
    const group = live.filter((m) => m.group === name);
    assert(group.length > 0, `Live worker or group "@${name}" not found.`);
    return group.map((m) => this._assertCanManageMember(session, caller, m.name, { allowSelf }));
  }

  async close() {
    this.closed = true;
    for (const t of this.stallTimers.values()) clearInterval(t);
    this.stallTimers.clear();
    for (const ws of this.workers.values()) {
      ws.abort?.abort();
      ws.active?.finish({ status: "interrupted", error: null });
    }
    for (const waiters of this.coordWaiters.values()) for (const fn of [...waiters]) fn();
    this.coordWaiters.clear();
    this.slots.releaseAllLocal();
    await Promise.allSettled([
      this.bridge.close(),
      this.appServer.close(),
      ...Object.values(this.drivers).map((d) => d.close?.()),
    ]);
  }
}
