import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ENGINES = Object.freeze(["agy", "codex", "claude", "dsh", "gemini", "opencode"]);

export const ENGINE_META = Object.freeze({
  agy: {
    id: "agy",
    label: "Antigravity CLI",
    bin: "agy",
    envBin: "AGY_BIN",
    defaultEffort: "medium",
    sandboxModel: "cli-mode",
    capabilities: Object.freeze({ collab: true, canSpawn: false, fork: false, resume: true, steer: false, readOnlyNetwork: true, streaming: true }),
  },
  codex: {
    id: "codex",
    label: "Codex",
    bin: "codex",
    envBin: "CODEX_BIN",
    defaultEffort: "medium",
    sandboxModel: "native-os-sandbox",
    capabilities: Object.freeze({ collab: true, canSpawn: true, fork: true, resume: true, steer: true, readOnlyNetwork: true, streaming: true }),
  },
  claude: {
    id: "claude",
    label: "Claude Code",
    bin: "claude",
    envBin: "CLAUDE_BIN",
    defaultEffort: "medium",
    sandboxModel: "tool-permission-mode",
    capabilities: Object.freeze({ collab: true, canSpawn: true, fork: true, resume: true, steer: false, readOnlyNetwork: true, streaming: true }),
  },
  dsh: {
    id: "dsh",
    label: "DSH",
    bin: "dsh",
    envBin: "DSH_BIN",
    defaultEffort: "medium",
    sandboxModel: "native-os-sandbox",
    capabilities: Object.freeze({ collab: true, canSpawn: false, fork: false, resume: true, steer: false, readOnlyNetwork: false, streaming: true }),
  },
  gemini: {
    id: "gemini",
    label: "Gemini CLI",
    bin: "gemini",
    envBin: "GEMINI_BIN",
    defaultEffort: "medium",
    sandboxModel: "approval-mode",
    capabilities: Object.freeze({ collab: true, canSpawn: false, fork: false, resume: true, steer: false, readOnlyNetwork: true, streaming: true }),
  },
  opencode: {
    id: "opencode",
    label: "OpenCode",
    bin: "opencode",
    envBin: "OPENCODE_BIN",
    defaultEffort: "medium",
    sandboxModel: "agent-permission",
    capabilities: Object.freeze({ collab: true, canSpawn: false, fork: false, resume: true, steer: false, readOnlyNetwork: true, streaming: true }),
  },
});

const ENGINE_ALIASES = Object.freeze({
  agy: "agy",
  antigravity: "agy",
  "antigravity-cli": "agy",
  codex: "codex",
  "codex-cli": "codex",
  openai: "codex",
  claude: "claude",
  "claude-code": "claude",
  anthropic: "claude",
  dsh: "dsh",
  deepseek: "dsh",
  "deepseek-harness": "dsh",
  gemini: "gemini",
  "gemini-cli": "gemini",
  google: "gemini",
  opencode: "opencode",
  "open-code": "opencode",
});

export const ENGINE_DEFAULT_EFFORT = Object.freeze(
  Object.fromEntries(ENGINES.map((id) => [id, ENGINE_META[id].defaultEffort]))
);

export const ENGINE_SANDBOX_MODEL = Object.freeze(
  Object.fromEntries(ENGINES.map((id) => [id, ENGINE_META[id].sandboxModel]))
);

const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const EFFORT_LEVELS = new Set(["off", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const SANDBOX_MODES = new Set(["read-only", "workspace-write", "danger-full-access"]);
export const HARNESS_SCHEMA_VERSION = 2;

export function defaultEffortForEngine(engine) {
  return ENGINE_DEFAULT_EFFORT[engine] || "medium";
}

function harnessConfigPath(dataDir) {
  return path.join(path.resolve(dataDir), "harnesses.json");
}

function normalizeStringArray(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const s = String(item ?? "").trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function normalizeEnvMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || "").trim();
    if (!key || v === null || v === undefined || v === "") continue;
    out[key] = String(v);
  }
  return out;
}

function emptyHarnessConfig() {
  return { schemaVersion: HARNESS_SCHEMA_VERSION, registered: [], overrides: {}, custom: {} };
}

export function loadHarnessConfig(dataDir) {
  if (!dataDir) return emptyHarnessConfig();
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(harnessConfigPath(dataDir), "utf8"));
  } catch {
    return emptyHarnessConfig();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyHarnessConfig();
  const hasRegistered = Array.isArray(parsed.registered);
  const registered = (Number(parsed.schemaVersion) >= HARNESS_SCHEMA_VERSION || hasRegistered)
    ? normalizeStringArray(parsed.registered).map((s) => s.toLowerCase()).filter((s) => Object.hasOwn(ENGINE_META, s))
    : [];
  return {
    schemaVersion: HARNESS_SCHEMA_VERSION,
    registered,
    overrides: parsed.overrides && typeof parsed.overrides === "object" && !Array.isArray(parsed.overrides) ? { ...parsed.overrides } : {},
    custom: parsed.custom && typeof parsed.custom === "object" && !Array.isArray(parsed.custom) ? { ...parsed.custom } : {},
  };
}

export function saveHarnessConfig(dataDir, cfg) {
  if (!dataDir) throw new Error("dataDir is required to save harnesses.json.");
  const file = harnessConfigPath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const normalized = {
    schemaVersion: HARNESS_SCHEMA_VERSION,
    registered: normalizeStringArray(cfg?.registered).map((s) => s.toLowerCase()).filter((s) => Object.hasOwn(ENGINE_META, s)),
    overrides: cfg?.overrides && typeof cfg.overrides === "object" && !Array.isArray(cfg.overrides) ? cfg.overrides : {},
    custom: cfg?.custom && typeof cfg.custom === "object" && !Array.isArray(cfg.custom) ? cfg.custom : {},
    updatedAt: new Date().toISOString(),
  };
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return normalized;
}

export function upsertHarnessOverride(dataDir, id, patch = {}) {
  const key = String(id || "").trim().toLowerCase();
  if (!key) throw new Error("Harness id is required.");
  const cfg = loadHarnessConfig(dataDir);
  const isBuiltin = Object.hasOwn(ENGINE_META, key);
  const isCustom = Object.hasOwn(cfg.custom, key);
  if (!isBuiltin && !isCustom) throw new Error(`Unknown harness "${id}".`);

  const cur = (cfg.overrides[key] && typeof cfg.overrides[key] === "object") ? { ...cfg.overrides[key] } : {};
  if (patch.enabled !== undefined) cur.enabled = Boolean(patch.enabled);
  if (patch.bin !== undefined) cur.bin = patch.bin ? String(patch.bin).trim() : null;
  if (patch.defaultModel !== undefined) cur.defaultModel = patch.defaultModel ? String(patch.defaultModel).trim() : null;
  if (patch.defaultEffort !== undefined) {
    const ef = patch.defaultEffort ? String(patch.defaultEffort).trim().toLowerCase() : null;
    if (ef && !EFFORT_LEVELS.has(ef)) throw new Error(`Invalid defaultEffort "${patch.defaultEffort}".`);
    cur.defaultEffort = ef;
  }
  if (patch.extraModels !== undefined) cur.extraModels = normalizeStringArray(patch.extraModels);
  if (patch.hiddenModels !== undefined) cur.hiddenModels = normalizeStringArray(patch.hiddenModels);
  if (patch.removeModel !== undefined) {
    const rm = String(patch.removeModel || "").trim();
    if (rm) {
      cur.extraModels = normalizeStringArray(cur.extraModels).filter((s) => s !== rm);
      cur.hiddenModels = normalizeStringArray([...(cur.hiddenModels || []), rm]);
      if (cur.defaultModel === rm) cur.defaultModel = null;
    }
  }
  if (patch.addModel !== undefined) {
    const add = String(patch.addModel || "").trim();
    if (add) {
      cur.extraModels = normalizeStringArray([...(cur.extraModels || []), add]);
      cur.hiddenModels = normalizeStringArray(cur.hiddenModels).filter((s) => s !== add);
    }
  }
  if (patch.canSpawn !== undefined) cur.canSpawn = (key === "dsh" || key === "agy") ? false : Boolean(patch.canSpawn);
  if (patch.defaultSandbox !== undefined) {
    const sb = patch.defaultSandbox ? String(patch.defaultSandbox).trim() : null;
    if (sb && !SANDBOX_MODES.has(sb)) throw new Error(`Invalid defaultSandbox "${patch.defaultSandbox}".`);
    cur.defaultSandbox = sb;
  }
  if (patch.defaultNetwork !== undefined) {
    cur.defaultNetwork = patch.defaultNetwork === null ? null : Boolean(patch.defaultNetwork);
  }
  if (patch.defaultCollab !== undefined) {
    cur.defaultCollab = patch.defaultCollab === null ? null : Boolean(patch.defaultCollab);
  }
  if (key === "agy") cur.canSpawn = false;
  if (key === "dsh") {
    cur.canSpawn = false;
    if (cur.defaultSandbox && cur.defaultSandbox !== "danger-full-access" && cur.defaultNetwork === true) {
      cur.defaultNetwork = false;
    }
  }
  if (patch.env !== undefined) cur.env = normalizeEnvMap(patch.env);

  cfg.overrides[key] = cur;
  saveHarnessConfig(dataDir, cfg);
  return cur;
}

export function registerBuiltins(dataDir, detectedMap) {
  const cfg = loadHarnessConfig(dataDir);
  const regSet = new Set(cfg.registered);
  const added = [];
  const detected = [];
  for (const id of ENGINES) {
    if (!detectedMap?.[id]?.available) continue;
    detected.push(id);
    if (!regSet.has(id)) {
      regSet.add(id);
      added.push(id);
      cfg.overrides[id] = { ...(cfg.overrides[id] || {}), enabled: true };
    }
  }
  cfg.registered = [...regSet];
  saveHarnessConfig(dataDir, cfg);
  return { added, detected, registered: cfg.registered };
}

export function removeHarness(dataDir, id) {
  const key = String(id || "").trim().toLowerCase();
  if (!key) throw new Error("Harness id is required.");
  const cfg = loadHarnessConfig(dataDir);
  if (Object.hasOwn(ENGINE_META, key)) {
    cfg.registered = cfg.registered.filter((s) => s !== key);
    saveHarnessConfig(dataDir, cfg);
    return { removed: key };
  }
  if (Object.hasOwn(cfg.custom, key)) {
    delete cfg.custom[key];
    delete cfg.overrides[key];
    saveHarnessConfig(dataDir, cfg);
    return { removed: key };
  }
  throw new Error(`Harness "${id}" not found.`);
}

function normalizeCustomHarnessSpec(spec, { existing = null } = {}) {
  if (!spec || typeof spec !== "object") throw new Error("Custom harness spec must be an object.");
  const id = String(spec.id ?? existing?.id ?? "").trim().toLowerCase();
  if (!CUSTOM_ID_RE.test(id)) throw new Error(`Invalid custom harness id "${id}". Use 1-24 lowercase alphanumeric, '-' or '_' characters.`);
  if (Object.hasOwn(ENGINE_META, id) || Object.hasOwn(ENGINE_ALIASES, id)) throw new Error(`Custom harness id "${id}" conflicts with a built-in harness or alias.`);
  const bin = String(spec.bin ?? existing?.bin ?? "").trim();
  if (!bin) throw new Error(`Custom harness "${id}" requires a non-empty "bin" command or path.`);
  const promptMode = spec.promptMode ?? existing?.promptMode ?? "stdin";
  if (promptMode !== "stdin" && promptMode !== "arg") throw new Error(`Invalid promptMode "${promptMode}". Expected "stdin" or "arg".`);
  const outputMode = spec.outputMode ?? existing?.outputMode ?? "text";
  if (outputMode !== "text" && outputMode !== "jsonl") throw new Error(`Invalid outputMode "${outputMode}". Expected "text" or "jsonl".`);
  const defaultEffortRaw = spec.defaultEffort !== undefined ? spec.defaultEffort : (existing?.defaultEffort ?? "medium");
  const defaultEffort = defaultEffortRaw ? String(defaultEffortRaw).trim().toLowerCase() : "medium";
  if (defaultEffort && !EFFORT_LEVELS.has(defaultEffort)) throw new Error(`Invalid defaultEffort "${defaultEffortRaw}".`);
  return {
    id,
    label: String(spec.label ?? existing?.label ?? id).trim() || id,
    bin,
    enabled: spec.enabled !== undefined ? Boolean(spec.enabled) : (existing?.enabled !== false),
    promptMode,
    outputMode,
    argsTemplate: Array.isArray(spec.argsTemplate) ? spec.argsTemplate.map(String) : (Array.isArray(existing?.argsTemplate) ? [...existing.argsTemplate] : []),
    modelFlag: spec.modelFlag !== undefined ? (spec.modelFlag ? String(spec.modelFlag).trim() : null) : (existing?.modelFlag ?? null),
    defaultModel: spec.defaultModel !== undefined ? (spec.defaultModel ? String(spec.defaultModel).trim() : null) : (existing?.defaultModel ?? null),
    defaultEffort,
    models: spec.models !== undefined ? normalizeStringArray(spec.models) : normalizeStringArray(existing?.models),
    env: spec.env !== undefined ? normalizeEnvMap(spec.env) : normalizeEnvMap(existing?.env),
    canSpawn: spec.canSpawn !== undefined ? Boolean(spec.canSpawn) : Boolean(existing?.canSpawn),
  };
}

export function upsertCustomHarness(dataDir, spec) {
  const cfg = loadHarnessConfig(dataDir);
  const rawId = String(spec?.id || "").trim().toLowerCase();
  const normalized = normalizeCustomHarnessSpec(spec, { existing: rawId && Object.hasOwn(cfg.custom, rawId) ? cfg.custom[rawId] : null });
  cfg.custom[normalized.id] = normalized;
  saveHarnessConfig(dataDir, cfg);
  return normalized;
}

export function deleteCustomHarness(dataDir, id) {
  const key = String(id || "").trim().toLowerCase();
  if (!key) throw new Error("Harness id is required.");
  if (Object.hasOwn(ENGINE_META, key)) throw new Error(`Cannot delete built-in harness "${key}". Disable it instead.`);
  const cfg = loadHarnessConfig(dataDir);
  if (!Object.hasOwn(cfg.custom, key)) throw new Error(`Custom harness "${key}" not found.`);
  delete cfg.custom[key];
  delete cfg.overrides[key];
  saveHarnessConfig(dataDir, cfg);
  return { deleted: key };
}

export function listAllEngineIds({ dataDir = null, customHarnesses = null } = {}) {
  const custom = customHarnesses || (dataDir ? loadHarnessConfig(dataDir).custom : {});
  return [...ENGINES, ...Object.keys(custom || {}).filter((id) => !ENGINES.includes(id))];
}

export function normalizeEngine(raw, fallback = "codex", { dataDir = null, customHarnesses = null } = {}) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") throw new Error(`Invalid engine "${raw}".`);
  const key = raw.trim().toLowerCase();
  if (ENGINE_ALIASES[key]) return ENGINE_ALIASES[key];
  const custom = customHarnesses || (dataDir ? loadHarnessConfig(dataDir).custom : null);
  if (custom && Object.hasOwn(custom, key)) return key;
  throw new Error(`Invalid engine "${raw}". Available harnesses: ${listAllEngineIds({ dataDir, customHarnesses: custom }).join(", ")}.`);
}

export function normalizeEffortForEngine(engine, effort) {
  const e = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  if (!e) return engine === "dsh" ? "low" : "medium";
  if (engine === "claude") {
    if (e === "ultra" || e === "persistent") return "max";
    if (e === "minimal" || e === "off" || e === "none") return "low";
    if (["low", "medium", "high", "xhigh", "max"].includes(e)) return e;
    return "medium";
  }
  if (engine === "dsh") {
    if (e === "none") return "off";
    if (e === "ultra" || e === "persistent") return "max";
    if (["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(e)) return e;
    return "low";
  }
  if (engine === "agy") {
    if (e === "off") return "none";
    if (e === "ultra" || e === "persistent") return "max";
    if (e === "minimal") return "low";
    if (["none", "low", "medium", "high", "xhigh", "max"].includes(e)) return e;
    return "medium";
  }
  if (engine === "codex") {
    if (["low", "medium", "high", "xhigh", "max", "ultra", "persistent"].includes(e)) return e;
    return "medium";
  }
  return e;
}

export function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(name) {
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, `${name}${ext}`);
      if (isExecutableFile(p)) return p;
    }
  }
  return null;
}

export function resolveBinary(binName, { explicit = null, envVar = null, extraPaths = [] } = {}) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (envVar && process.env[envVar]) candidates.push(process.env[envVar]);
  for (const c of candidates) {
    if (path.isAbsolute(c) || c.includes(path.sep)) {
      if (isExecutableFile(c)) return c;
    } else {
      const found = findInPath(c);
      if (found) return found;
    }
  }
  const fromPath = findInPath(binName);
  if (fromPath) return fromPath;
  const home = os.homedir();
  const fallbackDirs = [path.join(home, ".npm-global", "bin"), path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", ...extraPaths];
  for (const dir of fallbackDirs) {
    const p = path.join(dir, process.platform === "win32" ? `${binName}.exe` : binName);
    if (isExecutableFile(p)) return p;
  }
  return explicit || (envVar && process.env[envVar]) || binName;
}

export function detectEngines(overrides = {}, { dataDir = null } = {}) {
  const cfg = loadHarnessConfig(dataDir);
  const regSet = new Set(cfg.registered);
  const result = {};

  for (const id of ENGINES) {
    const meta = ENGINE_META[id];
    const ov = cfg.overrides[id] || {};
    const hiddenModels = normalizeStringArray(ov.hiddenModels);
    const hiddenSet = new Set(hiddenModels);
    const resolved = resolveBinary(meta.bin, { explicit: overrides[`${id}Bin`] || ov.bin || null, envVar: meta.envBin });
    const rawDefault = ov.defaultModel || null;
    result[id] = {
      id,
      label: meta.label,
      builtin: true,
      registered: regSet.has(id),
      enabled: ov.enabled !== undefined ? Boolean(ov.enabled) : true,
      available: isExecutableFile(resolved),
      bin: resolved,
      binOverride: ov.bin || null,
      defaultModel: rawDefault && !hiddenSet.has(rawDefault) ? rawDefault : null,
      defaultEffort: ov.defaultEffort || defaultEffortForEngine(id),
      extraModels: normalizeStringArray(ov.extraModels).filter((s) => !hiddenSet.has(s)),
      hiddenModels,
      defaultSandbox: ov.defaultSandbox || null,
      defaultNetwork: ov.defaultNetwork !== undefined ? ov.defaultNetwork : null,
      defaultCollab: ov.defaultCollab !== undefined ? ov.defaultCollab : null,
      sandboxModel: meta.sandboxModel,
      capabilities: { ...meta.capabilities, ...(ov.canSpawn !== undefined ? { canSpawn: (id === "dsh" || id === "agy") ? false : Boolean(ov.canSpawn) } : {}) },
      env: normalizeEnvMap(ov.env),
    };
  }

  for (const [id, spec] of Object.entries(cfg.custom || {})) {
    if (Object.hasOwn(result, id)) continue;
    const ov = cfg.overrides[id] || {};
    const hiddenModels = normalizeStringArray(ov.hiddenModels);
    const hiddenSet = new Set(hiddenModels);
    const resolved = resolveBinary(spec.bin || id, { explicit: overrides[`${id}Bin`] || ov.bin || spec.bin || null });
    const rawDefault = ov.defaultModel !== undefined ? ov.defaultModel : (spec.defaultModel || null);
    result[id] = {
      id,
      label: spec.label || id,
      builtin: false,
      registered: true,
      enabled: ov.enabled !== undefined ? Boolean(ov.enabled) : (spec.enabled !== false),
      available: isExecutableFile(resolved),
      bin: resolved,
      binOverride: ov.bin || spec.bin || null,
      defaultModel: rawDefault && !hiddenSet.has(rawDefault) ? rawDefault : null,
      defaultEffort: ov.defaultEffort || spec.defaultEffort || "medium",
      extraModels: normalizeStringArray([...(spec.models || []), ...(ov.extraModels || [])]).filter((s) => !hiddenSet.has(s)),
      hiddenModels,
      defaultSandbox: ov.defaultSandbox || null,
      defaultNetwork: ov.defaultNetwork !== undefined ? ov.defaultNetwork : null,
      defaultCollab: ov.defaultCollab !== undefined ? ov.defaultCollab : null,
      sandboxModel: "custom-cli",
      capabilities: {
        collab: true,
        canSpawn: ov.canSpawn !== undefined ? Boolean(ov.canSpawn) : Boolean(spec.canSpawn),
        fork: false,
        resume: Boolean(spec.argsTemplate?.some((a) => String(a).includes("{{sessionId}}"))),
        steer: false,
        readOnlyNetwork: true,
        streaming: true,
      },
      env: { ...normalizeEnvMap(spec.env), ...normalizeEnvMap(ov.env) },
      customSpec: spec,
    };
  }

  return result;
}
