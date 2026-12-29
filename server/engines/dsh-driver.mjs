import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeEffortForEngine, resolveBinary } from "./index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_MCP_PATH = path.resolve(__dirname, "..", "bridge-mcp.mjs");

const API_KEY_PROVIDER = "deepseek-official";
const ACCOUNT_PROVIDER = "deepseek-account";
const DEFAULT_MODEL = "deepseek-flash";

const DSH_NATIVE_EFFORTS = Object.freeze(["off", "low", "high", "max"]);
const DSH_MODELS = Object.freeze([
  { slug: "deepseek-flash", name: "DeepSeek Flash", isDefault: true, reasoningLevels: DSH_NATIVE_EFFORTS, defaultReasoningEffort: "high" },
  { slug: "deepseek-v4-flash", name: "DeepSeek V4 Flash", isDefault: false, reasoningLevels: DSH_NATIVE_EFFORTS, defaultReasoningEffort: "high" },
  { slug: "deepseek-v4-pro", name: "DeepSeek V4 Pro", isDefault: false, reasoningLevels: DSH_NATIVE_EFFORTS, defaultReasoningEffort: "high" },
]);

const DSH_EFFORT_FALLBACKS = Object.freeze({
  off: ["none"],
  none: ["off"],
  minimal: ["low", "medium", "high"],
  low: ["minimal", "medium", "high"],
  medium: ["high", "low", "max"],
  high: ["medium", "max", "low"],
  xhigh: ["max", "high", "medium"],
  max: ["xhigh", "high", "medium"],
  ultra: ["max", "xhigh", "high"],
  persistent: ["max", "xhigh", "high"],
});

function pickDefaultDshEffort(efforts) {
  if (!Array.isArray(efforts) || !efforts.length) return undefined;
  if (efforts.includes("high")) return "high";
  if (efforts.includes("medium")) return "medium";
  return efforts.find((x) => x !== "off" && x !== "none") || efforts[0];
}

function normalizeDshNativeEffort(raw) {
  const e = normalizeEffortForEngine("dsh", raw);
  if (e === "off" || e === "none") return "off";
  if (e === "minimal" || e === "low" || e === "medium") return "low";
  if (e === "high") return "high";
  if (e === "xhigh" || e === "max" || e === "ultra" || e === "persistent") return "max";
  return "low";
}

export function resolveDshEffortForModel(rawEffort, provider, model, profileInfo) {
  const e = typeof rawEffort === "string" ? rawEffort.trim().toLowerCase() : "";
  if (!e || e === "default") return null;
  if (NATIVE_PROVIDERS.has(provider)) return normalizeDshNativeEffort(e);
  const custom = profileInfo?.customModels?.find((m) => m.provider === provider && m.id === model);
  const supported = Array.isArray(custom?.reasoningEfforts) ? custom.reasoningEfforts : [];
  if (!supported.length) return null;
  if (supported.includes(e)) return e;
  for (const cand of DSH_EFFORT_FALLBACKS[e] || []) {
    if (supported.includes(cand)) return cand;
  }
  return supported.find((x) => x !== "off" && x !== "none") || supported[0];
}

const NATIVE_PROVIDERS = new Set([API_KEY_PROVIDER, ACCOUNT_PROVIDER]);
const BRIDGE_TOOL_PREFIXES = ["mcp__swarm2__", "mcp__swarm__"];
export const DSH_WEB_PLUGIN_IDS = Object.freeze([
  "tool-web",
  "web-fetch-http",
  "web-search-deepseek",
  "web-deepseek-api",
]);

function stripBridgePrefix(name) {
  for (const prefix of BRIDGE_TOOL_PREFIXES) {
    if (name.startsWith(prefix)) return { stripped: true, tool: name.slice(prefix.length) };
  }
  return { stripped: false, tool: name };
}

function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"') { i++; continue; }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseAgentDefaultModel(lines) {
  const start = lines.findIndex((line) => /^\s*(?:-\s*)?id:\s*["']?agent-default-model["']?\s*(?:#.*)?$/.test(line));
  if (start < 0) return null;
  const baseIndent = (lines[start].match(/^(\s*)/) || ["", ""])[1].length;
  const readKey = (line, key) => {
    const m = line.match(new RegExp(`(?:^|[{,\\s])["']?${key}["']?\\s*:\\s*["']?([^\\s"',}#]+)["']?`));
    return m ? m[1] : null;
  };
  let provider = null, model = null;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (i > start) {
      const indent = (line.match(/^(\s*)/) || ["", ""])[1].length;
      if (indent < baseIndent) break;
      if (indent === baseIndent && (/^-(?:\s|$)/.test(trimmed) || /^id:/.test(trimmed))) break;
    }
    const content = stripYamlComment(line);
    provider ??= readKey(content, "provider");
    model ??= readKey(content, "model");
    if (provider && model) break;
  }
  return (provider || model) ? { provider: provider || null, model: model || null } : null;
}

function parseLlmPiAiModels(lines) {
  const customModels = [];
  const start = lines.findIndex((line) => /^\s*(?:-\s*)?id:\s*["']?llm-pi-ai["']?\s*(?:#.*)?$/.test(line));
  if (start < 0) return customModels;
  const baseIndent = (lines[start].match(/^(\s*)/) || ["", ""])[1].length;
  let curProvider = null;
  let inProviders = false;
  let providersIndent = -1;
  let providerIndent = -1;
  let inModels = false;
  let modelsIndent = -1;
  let curModel = null;
  let inEffortsMap = false;
  let effortsIndent = -1;
  const flushModel = () => {
    if (curModel && curProvider) customModels.push({ provider: curProvider, ...curModel });
    curModel = null;
    inEffortsMap = false;
    effortsIndent = -1;
  };
  for (let i = start + 1; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = (rawLine.match(/^(\s*)/) || ["", ""])[1].length;
    if (indent < baseIndent) break;
    if (indent === baseIndent && (/^-(?:\s|$)/.test(trimmed) || /^id:/.test(trimmed))) break;
    const line = stripYamlComment(rawLine).trimEnd();
    const content = line.trim();
    if (!content) continue;
    if (!inProviders) {
      if (/^providers:\s*$/.test(content)) {
        inProviders = true;
        providersIndent = indent;
      }
      continue;
    }
    if (indent <= providersIndent) {
      flushModel();
      inProviders = false;
      inModels = false;
      curProvider = null;
      continue;
    }
    if (providerIndent < 0 || indent === providerIndent) {
      const provMatch = content.match(/^([A-Za-z0-9_-]+):\s*$/);
      if (provMatch) {
        flushModel();
        providerIndent = indent;
        curProvider = provMatch[1];
        inModels = false;
        modelsIndent = -1;
        continue;
      }
    }
    if (!curProvider) continue;
    if (indent > providerIndent && /^models:\s*$/.test(content)) {
      flushModel();
      inModels = true;
      modelsIndent = indent;
      continue;
    }
    if (inModels) {
      if (indent <= modelsIndent) {
        flushModel();
        inModels = false;
        continue;
      }
      const idMatch = content.match(/^-\s+id:\s*["']?([^\s"']+)["']?$/);
      if (idMatch) {
        flushModel();
        curModel = { id: idMatch[1], name: idMatch[1], reasoningEfforts: [] };
        continue;
      }
      if (!curModel) continue;
      const nameMatch = content.match(/^name:\s*["']?(.+?)["']?\s*$/);
      if (nameMatch) { curModel.name = nameMatch[1]; continue; }
      const reInline = content.match(/^reasoningEfforts:\s*\[([^\]]*)\]/);
      if (reInline) {
        inEffortsMap = false;
        curModel.reasoningEfforts = reInline[1].split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
        continue;
      }
      if (/^reasoningEfforts:\s*$/.test(content)) {
        inEffortsMap = true;
        effortsIndent = indent;
        continue;
      }
      if (inEffortsMap) {
        if (indent <= effortsIndent) {
          inEffortsMap = false;
        } else {
          const kMatch = content.match(/^([A-Za-z0-9_-]+):/);
          if (kMatch && !curModel.reasoningEfforts.includes(kMatch[1])) curModel.reasoningEfforts.push(kMatch[1]);
        }
      }
    }
  }
  flushModel();
  return customModels;
}

export function readHeadlessProfileInfo() {
  const result = { default: null, customModels: [] };
  try {
    const dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
    const p = path.join(dshHome, "profiles", "headless", "cordis.patch.yml");
    if (!fs.existsSync(p)) return result;
    const lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
    result.default = parseAgentDefaultModel(lines);
    result.customModels = parseLlmPiAiModels(lines);
  } catch {}
  return result;
}

export function readHeadlessProfileDefault() {
  return readHeadlessProfileInfo().default;
}

function supportsReasoningEffort(provider, model, profileInfo) {
  if (NATIVE_PROVIDERS.has(provider)) return true;
  const custom = profileInfo?.customModels?.find((m) => m.provider === provider && m.id === model);
  return Boolean(custom && Array.isArray(custom.reasoningEfforts) && custom.reasoningEfforts.length > 0);
}

function resolveDefaultProvider() {
  if (process.env.DEEPSEEK_API_KEY && process.env.DEEPSEEK_API_KEY.trim()) {
    return API_KEY_PROVIDER;
  }
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  if (fs.existsSync(path.join(dshHome, ".credentials.yaml"))) {
    return ACCOUNT_PROVIDER;
  }
  return API_KEY_PROVIDER;
}

export function splitProviderModel(rawModel, profileInfo = null) {
  const profileDef = (profileInfo || readHeadlessProfileInfo()).default;
  const defaultProvider = profileDef?.provider || resolveDefaultProvider();
  const defaultModel = profileDef?.model || DEFAULT_MODEL;
  if (!rawModel || typeof rawModel !== "string") return { provider: defaultProvider, model: defaultModel };
  const trimmed = rawModel.trim();
  if (!trimmed) return { provider: defaultProvider, model: defaultModel };
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
  }
  const isBuiltInModel = DSH_MODELS.some((m) => m.slug === trimmed);
  return { provider: isBuiltInModel ? resolveDefaultProvider() : defaultProvider, model: trimmed };
}

function accumulateDshUsage(prev, raw) {
  if (!raw || typeof raw !== "object") return prev;
  const inputTokens = Number(raw.inputTokens || 0);
  const cachedInputTokens = Number(raw.cacheReadTokens || 0);
  const outputTokens = Number(raw.outputTokens || 0);
  const reasoningOutputTokens = Number(raw.reasoningTokens || 0);
  const totalTokens = Number(raw.totalTokens || (inputTokens + outputTokens));
  if (!prev) {
    return { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens };
  }
  return {
    inputTokens: prev.inputTokens + inputTokens,
    cachedInputTokens: prev.cachedInputTokens + cachedInputTokens,
    outputTokens: prev.outputTokens + outputTokens,
    reasoningOutputTokens: prev.reasoningOutputTokens + reasoningOutputTokens,
    totalTokens: prev.totalTokens + totalTokens,
  };
}

function writeDshPatchOverlay({
  sessionDir,
  workerName,
  model,
  effort,
  pure,
  network = false,
  enableBridge = false,
  bridgeSocketPath,
  bridgeToken,
}) {
  const dir = path.join(sessionDir, "bridge");
  fs.mkdirSync(dir, { recursive: true });
  const patchPath = path.join(dir, `${workerName}.dsh-patch.yml`);

  const entries = [];
  const profileInfo = readHeadlessProfileInfo();
  const pm = splitProviderModel(model, profileInfo);
  const explicitEffort = resolveDshEffortForModel(effort, pm.provider, pm.model, profileInfo);
  const canUseEffort = Boolean(explicitEffort);

  if (pm.provider === ACCOUNT_PROVIDER) {
    entries.push(
      { id: "authorization", disabled: false },
      { id: "deepseek-account", disabled: false },
      { id: "credentials", disabled: false }
    );
  } else if (pm.provider !== API_KEY_PROVIDER) {
    entries.push({ id: "credentials", disabled: false });
  }
  const matchesProfileDefault = Boolean(
    profileInfo.default
    && profileInfo.default.provider === pm.provider
    && profileInfo.default.model === pm.model
  );
  if (model || canUseEffort || (pm.provider !== API_KEY_PROVIDER && !matchesProfileDefault)) {
    const cfg = { provider: pm.provider, model: pm.model };
    if (canUseEffort) cfg.reasoningEffort = explicitEffort;
    entries.push({ id: "agent-default-model", config: cfg });
  }

  // Only inject mcp-swarm when explicitly running a collab turn with an active bridge.
  // Omitting it on the non-collab fast path avoids spawning the MCP child process entirely.
  if (enableBridge === true && !pure && bridgeSocketPath && bridgeToken) {
    entries.push({
      insert: [
        {
          id: "mcp-swarm",
          name: "@deepseek-ai/dsh-mcp-client",
          config: {
            transport: "stdio",
            serverName: "swarm2",
            command: process.execPath,
            args: [BRIDGE_MCP_PATH],
            env: {
              SWARM2_BRIDGE_SOCK: bridgeSocketPath,
              SWARM2_BRIDGE_TOKEN: bridgeToken,
            },
            failOnStartupError: true,
          },
        },
      ],
    });
  }

  if (!network) {
    for (const id of DSH_WEB_PLUGIN_IDS) {
      entries.push({ id, disabled: true });
    }
  }

  if (pure) {
    for (const id of [
      "agent-instructions",
      "skill",
      "skill-filesystem",
      "tool-skill",
      "session-persistence-jsonl",
    ]) {
      entries.push({ id, disabled: true });
    }
  }

  fs.writeFileSync(patchPath, JSON.stringify(entries, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  return patchPath;
}

function resolveWorktreeGitDirs(workspace, sandbox) {
  if (sandbox !== "workspace-write" || workspace?.mode !== "worktree" || !workspace.repoRoot) return [];
  const gitPath = path.join(workspace.repoRoot, ".git");
  try {
    if (fs.existsSync(gitPath)) return [fs.realpathSync(gitPath)];
  } catch {}
  return [];
}

function buildDshArgs({
  sandbox,
  resumeSessionId,
  patchPath,
  additionalDirs = [],
}) {
  const permissionMode = sandbox === "danger-full-access"
    ? "danger-full-access"
    : sandbox === "workspace-write"
      ? "workspace-write"
      : "read-only";

  const args = [
    "--profile", "headless",
    "--patch", patchPath,
    "--json",
    "--permission-mode", permissionMode,
    "--approval-policy", "never",
  ];
  if (resumeSessionId) args.push("--session-id", resumeSessionId);
  for (const dir of additionalDirs) {
    if (dir) args.push("--add-dir", dir);
  }
  args.push("-");
  return args;
}

export class DshDriver {
  constructor(opts = {}) {
    this.engine = "dsh";
    this.bin = resolveBinary("dsh", { explicit: opts.dshBin, envVar: "DSH_BIN" });
    this.activeProcs = new Map();
  }

  listModels({ all = false } = {}) {
    const info = readHeadlessProfileInfo();
    const profDef = info.default;
    const defaultProvider = profDef?.provider || resolveDefaultProvider();
    const defaultModel = profDef?.model || DEFAULT_MODEL;
    const seen = new Set();
    const models = [];
    const pushModel = (m) => {
      if (!m?.slug || seen.has(m.slug)) return;
      seen.add(m.slug);
      models.push(m);
    };

    if (profDef && profDef.provider && !NATIVE_PROVIDERS.has(profDef.provider)) {
      const defCustom = info.customModels.find((c) => c.provider === profDef.provider && c.id === profDef.model);
      const defEfforts = defCustom?.reasoningEfforts || [];
      const defEffort = pickDefaultDshEffort(defEfforts);
      pushModel({
        slug: profDef.model || defaultModel,
        name: defCustom?.name || profDef.model || defaultModel,
        isDefault: true,
        reasoningLevels: defEfforts,
        ...(defEffort ? { defaultReasoningEffort: defEffort } : {}),
      });
      for (const c of info.customModels) {
        const slug = c.provider === profDef.provider ? c.id : `${c.provider}/${c.id}`;
        const effs = c.reasoningEfforts || [];
        const dEff = pickDefaultDshEffort(effs);
        pushModel({
          slug,
          name: c.name || c.id,
          isDefault: false,
          reasoningLevels: effs,
          ...(dEff ? { defaultReasoningEffort: dEff } : {}),
        });
      }
      if (all) {
        for (const m of DSH_MODELS) {
          pushModel({ ...m, slug: `${API_KEY_PROVIDER}/${m.slug}`, isDefault: false });
        }
      }
    } else {
      if (profDef?.model && !DSH_MODELS.some((m) => m.slug === profDef.model)) {
        pushModel({
          slug: profDef.model,
          name: profDef.model,
          isDefault: true,
          reasoningLevels: DSH_NATIVE_EFFORTS,
          defaultReasoningEffort: "high",
        });
      }
      for (const m of DSH_MODELS) {
        pushModel({ ...m, isDefault: m.slug === defaultModel });
      }
      for (const c of info.customModels) {
        const effs = c.reasoningEfforts || [];
        const dEff = pickDefaultDshEffort(effs);
        pushModel({
          slug: `${c.provider}/${c.id}`,
          name: c.name || c.id,
          isDefault: false,
          reasoningLevels: effs,
          ...(dEff ? { defaultReasoningEffort: dEff } : {}),
        });
      }
    }

    return {
      engine: "dsh",
      provider: defaultProvider,
      defaultModel,
      models,
    };
  }

  steer(_workerKey, _text) {
    // dsh --profile headless is one-shot per turn; runtime coalesces queued follow-ups into one resumed turn.
    return false;
  }

  interrupt(workerKey) {
    const entry = this.activeProcs.get(workerKey);
    if (!entry || entry.settled) return false;
    entry.interrupted = true;
    try { entry.child.kill("SIGINT"); } catch {}
    const t = setTimeout(() => {
      try { if (!entry.settled) entry.child.kill("SIGKILL"); } catch {}
    }, 1500);
    t.unref?.();
    return true;
  }

  cleanupWorker(workerKey, { sessionDir, workerName } = {}) {
    this.interrupt(workerKey);
    if (sessionDir && workerName) {
      try { fs.unlinkSync(path.join(sessionDir, "bridge", `${workerName}.dsh-patch.yml`)); } catch {}
    }
  }

  async runTurn({
    workerKey,
    sessionDir,
    workerName,
    cwd,
    workspace,
    sandbox,
    network = false,
    model,
    effort,
    pure,
    enableBridge = false,
    prompt,
    instructions,
    threadId,
    bridgeSocketPath,
    bridgeToken,
    signal,
    onEvent,
  }) {
    const resumeSessionId = pure ? null : (threadId || null);
    const patchPath = writeDshPatchOverlay({
      sessionDir,
      workerName,
      model,
      effort,
      pure,
      network: Boolean(network),
      enableBridge: Boolean(enableBridge),
      bridgeSocketPath,
      bridgeToken,
    });
    const additionalDirs = resolveWorktreeGitDirs(workspace, sandbox);
    const args = buildDshArgs({
      sandbox,
      resumeSessionId,
      patchPath,
      additionalDirs,
    });

    const child = spawn(this.bin, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });
    child.stdin.on("error", () => {});

    const entry = { child, settled: false, interrupted: false };
    this.activeProcs.set(workerKey, entry);

    let buf = "";
    let stderr = "";
    let finalSessionId = threadId || null;
    const resolvedModel = splitProviderModel(model).model;
    let finalAnswer = "";
    let lastAssistantText = "";
    let usage = null;
    let resultError = null;
    let sawFinal = false;
    let textIdx = 0;
    const toolCalls = new Map();

    const emit = (ev) => {
      try { onEvent?.(ev); } catch {}
    };
    emit({ type: "resolvedModel", model: resolvedModel });

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try { msg = JSON.parse(trimmed); } catch { return; }

      if (msg.type === "session" && msg.sessionId) {
        if (msg.sessionId !== finalSessionId) {
          finalSessionId = msg.sessionId;
          emit({ type: "threadStarted", threadId: finalSessionId, model: resolvedModel });
        }
        return;
      }

      if (msg.type === "text" && typeof msg.text === "string" && msg.text.trim()) {
        lastAssistantText = msg.text;
        emit({ type: "delta", itemId: `dsh-txt-${textIdx++}`, delta: msg.text });
        emit({ type: "item", phase: "completed", item: { type: "agentMessage", text: msg.text, phase: "commentary" } });
        return;
      }

      if (msg.type === "tool_call") {
        const tname = String(msg.tool || "");
        const input = (msg.input && typeof msg.input === "object") ? msg.input : {};
        if (msg.callId) toolCalls.set(msg.callId, { name: tname, input });
        if (/^(bash|pwsh|shell)$/i.test(tname)) {
          emit({
            type: "item",
            phase: "started",
            item: { type: "commandExecution", command: String(input.command || input.cmd || "") },
          });
        } else if (/^(edit|write|apply_patch|multi_edit)$/i.test(tname)) {
          const fp = input.file_path || input.path || input.filePath || "";
          emit({
            type: "item",
            phase: "started",
            item: { type: "fileChange", status: "in_progress", changes: fp ? [{ path: fp, kind: tname.toLowerCase(), diff: "" }] : [] },
          });
        } else {
          const { tool: displayTool } = stripBridgePrefix(tname);
          emit({
            type: "item",
            phase: "started",
            item: { type: "dynamicToolCall", tool: displayTool, arguments: input },
          });
        }
        return;
      }

      if (msg.type === "tool_result") {
        const call = toolCalls.get(msg.callId);
        if (!call) return;
        const isErr = msg.status === "error" || Boolean(msg.error);
        const textOut = typeof msg.result === "string" ? msg.result : (msg.error?.message || "");
        const tname = String(call.name || "");
        if (/^(bash|pwsh|shell)$/i.test(tname)) {
          emit({
            type: "item",
            phase: "completed",
            item: {
              type: "commandExecution",
              command: String(call.input?.command || call.input?.cmd || ""),
              status: isErr ? "failed" : "completed",
              exitCode: isErr ? 1 : 0,
              aggregatedOutput: textOut,
            },
          });
        } else if (/^(edit|write|apply_patch|multi_edit)$/i.test(tname)) {
          const fp = call.input?.file_path || call.input?.path || call.input?.filePath || "";
          emit({
            type: "item",
            phase: "completed",
            item: {
              type: "fileChange",
              status: isErr ? "failed" : "completed",
              changes: fp ? [{ path: fp, kind: tname.toLowerCase(), diff: textOut.slice(0, 2000) }] : [],
            },
          });
        } else {
          const { stripped, tool: displayTool } = stripBridgePrefix(tname);
          emit({
            type: "item",
            phase: "completed",
            item: {
              type: "dynamicToolCall",
              tool: displayTool,
              arguments: call.input,
              status: isErr ? "failed" : "completed",
              success: !isErr,
              contentItems: [{ type: "text", text: textOut.slice(0, stripped ? 1000 : 400) }],
            },
          });
        }
        return;
      }

      if (msg.type === "status") {
        if (msg.phase === "step_end" && msg.usage) {
          usage = accumulateDshUsage(usage, msg.usage);
          emit({ type: "usage", usage });
        } else if (msg.phase === "turn_end" && msg.reason?.kind === "error") {
          const e = msg.reason.error || {};
          resultError = {
            message: e.message || `dsh turn failed (${e.code || "error"})`,
            code: e.code || "dsh_error",
          };
        }
        return;
      }

      if (msg.type === "error") {
        resultError = {
          message: msg.message || "dsh headless error",
          code: msg.code || "dsh_error",
        };
        return;
      }

      if (msg.type === "final") {
        sawFinal = true;
        if (msg.sessionId && msg.sessionId !== finalSessionId) {
          finalSessionId = msg.sessionId;
          emit({ type: "threadStarted", threadId: finalSessionId, model: resolvedModel });
        }
        if (typeof msg.text === "string" && msg.text.trim()) {
          finalAnswer = msg.text;
          if (msg.text.trim() !== lastAssistantText.trim()) {
            emit({ type: "item", phase: "completed", item: { type: "agentMessage", text: msg.text, phase: "final_answer" } });
          }
        }
        if (msg.reason?.kind === "error") {
          const e = msg.reason.error || {};
          resultError = {
            message: e.message || `dsh turn failed (${e.code || "error"})`,
            code: e.code || "dsh_error",
          };
        }
      }
    };

    const onAbort = () => this.interrupt(workerKey);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      for (let nl; (nl = buf.indexOf("\n")) !== -1; ) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleLine(line);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });

    const taskText = (!resumeSessionId || pure) && instructions
      ? `${instructions}\n\n${String(prompt || "")}`
      : String(prompt || "");
    try {
      child.stdin.end(taskText, "utf8");
    } catch {}

    return await new Promise((resolve) => {
      const finish = (res) => {
        if (entry.settled) return;
        entry.settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (this.activeProcs.get(workerKey) === entry) this.activeProcs.delete(workerKey);
        resolve(res);
      };
      child.on("error", (err) => {
        finish({
          status: entry.interrupted || signal?.aborted ? "interrupted" : "failed",
          error: { message: `Failed to spawn dsh (${this.bin}): ${err.message}` },
          finalAnswer: finalAnswer || lastAssistantText,
          threadId: finalSessionId,
          resolvedModel,
          usage,
        });
      });
      child.on("close", (code, sig) => {
        if (buf.trim()) {
          const tail = buf;
          buf = "";
          handleLine(tail);
        }
        if (entry.interrupted || signal?.aborted) {
          finish({
            status: "interrupted",
            error: null,
            finalAnswer: finalAnswer || lastAssistantText,
            threadId: finalSessionId,
            resolvedModel,
            usage,
          });
          return;
        }
        if (resultError) {
          finish({
            status: "failed",
            error: resultError,
            finalAnswer: finalAnswer || lastAssistantText,
            threadId: finalSessionId,
            resolvedModel,
            usage,
          });
          return;
        }
        if (sawFinal && (code === 0 || code === null)) {
          finish({
            status: "completed",
            error: null,
            finalAnswer: finalAnswer || lastAssistantText,
            threadId: finalSessionId,
            resolvedModel,
            usage,
          });
          return;
        }
        const msg = stderr.trim() || `dsh exited with code ${code}${sig ? ` (${sig})` : ""}`;
        finish({
          status: "failed",
          error: { message: msg },
          finalAnswer: finalAnswer || lastAssistantText,
          threadId: finalSessionId,
          resolvedModel,
          usage,
        });
      });
    });
  }

  async close() {
    for (const key of [...this.activeProcs.keys()]) {
      this.interrupt(key);
    }
    this.activeProcs.clear();
  }
}
