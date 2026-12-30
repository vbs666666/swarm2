import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { normalizeEffortForEngine, resolveBinary } from "./index.mjs";
import {
  BaseCliDriver, createStreamJsonHandler, mergeModelsList,
  promptWithInstructions, resolveWorktreeGitDirs,
} from "./cli-runner.mjs";

const AGY_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];
const EFFORT_ORDER = new Map(AGY_EFFORTS.map((e, i) => [e, i]));
const BAKED_EFFORT_RE = /-(none|low|medium|high|xhigh|max)$/i;
const DISPLAY_EFFORT_RE = /\s*\((?:none|low|medium|high|xhigh|max)\)\s*$/i;
const MODEL_SLUG_RE = /^[a-z0-9][a-z0-9._:/-]*$/i;
const DENY_NETWORK_RULES = Object.freeze(["read_url(*)", "execute_url(*)", "download_url(*)"]);

export function hasBakedEffortSuffix(model) {
  return Boolean(model && BAKED_EFFORT_RE.test(String(model).trim()));
}

function resolveRealPath(targetPath) {
  const abs = path.resolve(String(targetPath || ""));
  const tail = [];
  let cur = abs;
  while (true) {
    if (fs.existsSync(cur)) {
      try {
        const real = fs.realpathSync(cur);
        return tail.length ? path.join(real, ...tail.reverse()) : real;
      } catch {
        return abs;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    tail.push(path.basename(cur));
    cur = parent;
  }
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
  if (match) {
    if (match.variantSlugs && typeof match.variantSlugs === "object") {
      const pick = (e && match.variantSlugs[e])
        ? match.variantSlugs[e]
        : (match.defaultEffort && match.variantSlugs[match.defaultEffort])
          ? match.variantSlugs[match.defaultEffort]
          : Object.values(match.variantSlugs)[0];
      return { modelSlug: pick || m, passEffort: false, effort: null };
    }
    return { modelSlug: m, passEffort: false, effort: null };
  }
  if (hasBakedEffortSuffix(m) || /orchestrator/i.test(m)) {
    return { modelSlug: m, passEffort: false, effort: null };
  }
  return { modelSlug: m, passEffort: Boolean(e && AGY_EFFORTS.includes(e)), effort: e };
}

export function buildAgySettings({ sandbox = "read-only", network = false, cwd = null, ownedPaths = [], additionalDirs = [] } = {}) {
  const cfg = {};
  const allow = [];
  const deny = [];
  const pushUnique = (list, rule) => { if (rule && !list.includes(rule)) list.push(rule); };

  if (sandbox === "read-only") {
    cfg.toolPermission = "proceed-in-sandbox";
    if (cwd) pushUnique(allow, `read_file(${resolveRealPath(cwd)})`);
    pushUnique(deny, "write_file(*)");
  } else if (sandbox === "workspace-write") {
    cfg.toolPermission = "proceed-in-sandbox";
    if (cwd) {
      const realCwd = resolveRealPath(cwd);
      pushUnique(allow, `read_file(${realCwd})`);
      const writeRoots = (Array.isArray(ownedPaths) && ownedPaths.length > 0 && !ownedPaths.includes("*"))
        ? ownedPaths.filter(Boolean).map((p) => resolveRealPath(path.isAbsolute(p) ? p : path.join(cwd, p)))
        : [realCwd];
      for (const dir of additionalDirs) if (dir) writeRoots.push(resolveRealPath(dir));
      for (const root of writeRoots) pushUnique(allow, `write_file(${root})`);
    }
  }

  if (!network) {
    for (const r of DENY_NETWORK_RULES) pushUnique(deny, r);
  }
  if (allow.length || deny.length) {
    cfg.permissions = {
      ...(allow.length ? { allow } : {}),
      ...(deny.length ? { deny } : {}),
    };
  }
  return Object.keys(cfg).length ? JSON.stringify(cfg) : null;
}

export function buildAgyArgs({ sandbox = "read-only", network = false, cwd = null, ownedPaths = [], model = null, effort = null, cachedModels = null, pure = false, resumeSessionId = null, settingsJson = undefined, additionalDirs = [] }) {
  const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
  const target = resolveAgyModelTarget(model, effort, cachedModels || []);
  if (target.modelSlug) args.push("--model", target.modelSlug);
  if (target.passEffort && target.effort && AGY_EFFORTS.includes(target.effort)) args.push("--effort", target.effort);
  if (!pure && resumeSessionId) args.push("--conversation", resumeSessionId);
  if (pure) args.push("--disable-slash-commands");
  if (sandbox === "danger-full-access") args.push("--dangerously-skip-permissions");
  else if (sandbox === "workspace-write") args.push("--mode", "accept-edits", "--sandbox");
  else args.push("--sandbox");
  const effectiveSettings = settingsJson === undefined ? buildAgySettings({ sandbox, network, cwd, ownedPaths, additionalDirs }) : settingsJson;
  if (effectiveSettings) args.push("--settings", effectiveSettings);
  for (const dir of additionalDirs) if (dir) args.push("--add-dir", dir);
  return args;
}

export class AgyDriver extends BaseCliDriver {
  constructor(opts = {}) {
    super("agy");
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

  async runTurn({ workerKey, cwd, workspace, sandbox = "read-only", network = false, ownedPaths = [], model = null, effort = null, pure = false, prompt, instructions = null, threadId = null, env: extraEnv = null, signal = null, onEvent = null }) {
    const resumeSessionId = pure ? null : (threadId || null);
    const taskText = promptWithInstructions(prompt, instructions, !resumeSessionId || pure);
    const { state, handleLine } = createStreamJsonHandler({ prefix: "agy", sessionId: resumeSessionId, model, onEvent });
    return this.runProcess({
      workerKey, bin: this.bin, cwd, signal, label: "agy",
      args: buildAgyArgs({ sandbox, network: Boolean(network), cwd, ownedPaths, model, effort, cachedModels: this._cachedModels || [], pure: Boolean(pure), resumeSessionId, additionalDirs: resolveWorktreeGitDirs(workspace, sandbox) }),
      env: { ...process.env, ...(extraEnv || {}) },
      stdinText: `${JSON.stringify({ event: "user", message: { content: taskText } })}\n`,
      onLine: handleLine, state,
    });
  }
}
