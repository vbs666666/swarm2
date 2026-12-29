import { execFile } from "node:child_process";
import { normalizeEffortForEngine, resolveBinary } from "./index.mjs";
import {
  BaseCliDriver, buildBridgeMcpEntry, createStreamJsonHandler, mergeModelsList,
  promptWithInstructions, resolveWorktreeGitDirs, writeTempBridgeConfig,
} from "./cli-runner.mjs";

const AGY_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
const EFFORT_ORDER = new Map(AGY_EFFORTS.map((e, i) => [e, i]));
const BAKED_EFFORT_RE = /-(none|low|medium|high|xhigh|max)$/i;
const DISPLAY_EFFORT_RE = /\s*\((?:none|low|medium|high|xhigh|max)\)\s*$/i;
const MODEL_SLUG_RE = /^[a-z0-9][a-z0-9._:/-]*$/i;

export function hasBakedEffortSuffix(model) {
  return Boolean(model && BAKED_EFFORT_RE.test(String(model).trim()));
}

export function parseAgyModelsOutput(stdout) {
  const grouped = new Map();
  const order = [];
  for (const rawLine of String(stdout || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split(/\r?\n/)) {
    const line = rawLine.split("\r").pop().trim();
    if (!line || /fetching available models/i.test(line) || /^(error|warning|usage):/i.test(line)) continue;
    const tab = line.indexOf("\t");
    const m = tab > 0 ? [null, line.slice(0, tab), line.slice(tab + 1)] : line.match(/^([a-z0-9][a-z0-9._:/-]*)\s{2,}(.+)$/i);
    const slug = (m ? m[1] : (MODEL_SLUG_RE.test(line) ? line : "")).trim();
    const rawName = (m ? m[2] : slug).trim();
    if (!slug || !MODEL_SLUG_RE.test(slug)) continue;

    const effMatch = slug.match(BAKED_EFFORT_RE);
    const baseSlug = effMatch ? slug.slice(0, -effMatch[0].length) : slug;
    const effort = effMatch ? effMatch[1].toLowerCase() : null;
    const baseName = (effMatch ? rawName.replace(DISPLAY_EFFORT_RE, "") : rawName).trim() || baseSlug;

    let entry = grouped.get(baseSlug);
    if (!entry) {
      entry = { slug: baseSlug, name: baseName, displayName: baseName, isDefault: false, reasoningLevels: [], variantSlugs: {}, defaultEffort: null };
      grouped.set(baseSlug, entry);
      order.push(baseSlug);
    }
    if (effort) {
      entry.variantSlugs[effort] = slug;
      if (!entry.reasoningLevels.includes(effort)) entry.reasoningLevels.push(effort);
    }
  }

  const models = order.map((baseSlug) => {
    const entry = grouped.get(baseSlug);
    entry.reasoningLevels.sort((a, b) => (EFFORT_ORDER.get(a) ?? 99) - (EFFORT_ORDER.get(b) ?? 99));
    if (entry.reasoningLevels.length) {
      entry.defaultEffort = entry.reasoningLevels.includes("high")
        ? "high"
        : (entry.reasoningLevels.includes("medium") ? "medium" : entry.reasoningLevels[0]);
      entry.defaultReasoningEffort = entry.defaultEffort;
    } else {
      delete entry.variantSlugs;
    }
    return entry;
  });
  if (models.length) models[0].isDefault = true;
  return models;
}

export function resolveAgyModelTarget(model, effort, cachedModels = []) {
  const m = typeof model === "string" ? model.trim() : "";
  const e = effort ? normalizeEffortForEngine("agy", effort) : null;
  if (!m) return { modelSlug: null, passEffort: Boolean(e && AGY_EFFORTS.includes(e)), effort: e };

  const match = Array.isArray(cachedModels) ? cachedModels.find((x) => x?.slug === m) : null;
  if (match?.variantSlugs && typeof match.variantSlugs === "object") {
    const pick = (e && match.variantSlugs[e])
      ? match.variantSlugs[e]
      : (match.defaultEffort && match.variantSlugs[match.defaultEffort])
        ? match.variantSlugs[match.defaultEffort]
        : Object.values(match.variantSlugs)[0];
    return { modelSlug: pick || m, passEffort: false, effort: null };
  }
  if (hasBakedEffortSuffix(m)) return { modelSlug: m, passEffort: false, effort: null };
  return { modelSlug: m, passEffort: Boolean(e && AGY_EFFORTS.includes(e)), effort: e };
}

export function buildAgyArgs({ sandbox = "read-only", model = null, effort = null, cachedModels = null, pure = false, resumeSessionId = null, settingsPath = null, additionalDirs = [] }) {
  const args = ["-p", "--output-format", "stream-json"];
  const target = resolveAgyModelTarget(model, effort, cachedModels || []);
  if (target.modelSlug) args.push("--model", target.modelSlug);
  if (target.passEffort && target.effort && AGY_EFFORTS.includes(target.effort)) args.push("--effort", target.effort);
  if (!pure && resumeSessionId) args.push("--conversation", resumeSessionId);
  if (pure) args.push("--disable-slash-commands");
  if (sandbox === "danger-full-access") args.push("--dangerously-skip-permissions");
  else args.push("--mode", sandbox === "workspace-write" ? "accept-edits" : "plan", "--sandbox");
  if (settingsPath) args.push("--settings", settingsPath);
  for (const dir of additionalDirs) if (dir) args.push("--add-dir", dir);
  return args;
}

export class AgyDriver extends BaseCliDriver {
  constructor(opts = {}) {
    super("agy", { bridgeSuffix: "agy-settings.json" });
    this.bin = resolveBinary("agy", { explicit: opts.agyBin, envVar: "AGY_BIN" });
    this._cachedModels = null;
  }

  async refreshModels({ timeoutMs = 20_000, env = null } = {}) {
    const models = await new Promise((resolve) => {
      execFile(this.bin, ["models"], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, ...(env || {}) } }, (err, stdout) => {
        resolve(err && !String(stdout || "").trim() ? [] : parseAgyModelsOutput(stdout));
      });
    });
    if (models.length || !this._cachedModels) this._cachedModels = models;
    return this._cachedModels;
  }

  listModels({ extraModels = [], hiddenModels = [], defaultModelOverride = null } = {}) {
    const baseModels = Array.isArray(this._cachedModels) ? this._cachedModels : [];
    return mergeModelsList({ engine: "agy", baseModels, fallbackDefault: baseModels[0]?.slug || null, defaultModelOverride, extraModels, hiddenModels, reasoningLevels: [] });
  }

  async runTurn({ workerKey, sessionDir, workerName, cwd, workspace, sandbox = "read-only", model = null, effort = null, pure = false, enableBridge = false, canSpawn = false, prompt, instructions = null, threadId = null, bridgeSocketPath = null, bridgeToken = null, env: extraEnv = null, signal = null, onEvent = null }) {
    const settingsPath = ((enableBridge || canSpawn) && !pure && bridgeSocketPath && bridgeToken)
      ? writeTempBridgeConfig({ sessionDir, workerName, filename: this.bridgeSuffix, payload: { mcpServers: { swarm2: buildBridgeMcpEntry({ enableBridge, canSpawn, bridgeSocketPath, bridgeToken }) } } })
      : null;
    const resumeSessionId = pure ? null : (threadId || null);
    const { state, handleLine } = createStreamJsonHandler({ prefix: "agy", sessionId: resumeSessionId, model, onEvent });
    return this.runProcess({
      workerKey, bin: this.bin, cwd, signal, label: "agy", cleanupPaths: settingsPath ? [settingsPath] : [],
      args: buildAgyArgs({ sandbox, model, effort, cachedModels: this._cachedModels || [], pure: Boolean(pure), resumeSessionId, settingsPath, additionalDirs: resolveWorktreeGitDirs(workspace, sandbox) }),
      env: { ...process.env, ...(extraEnv || {}) },
      stdinText: promptWithInstructions(prompt, instructions, !resumeSessionId || pure),
      onLine: handleLine, state,
    });
  }
}
