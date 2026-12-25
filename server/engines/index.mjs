import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ENGINES = Object.freeze(["codex", "dsh"]);

export const ENGINE_META = Object.freeze({
  codex: { id: "codex", label: "Codex", bin: "codex", envBin: "CODEX_BIN" },
  dsh: { id: "dsh", label: "DSH", bin: "dsh", envBin: "DSH_BIN" },
});

const ENGINE_ALIASES = Object.freeze({
  codex: "codex",
  "codex-cli": "codex",
  openai: "codex",
  dsh: "dsh",
  deepseek: "dsh",
  "deepseek-harness": "dsh",
});

export const ENGINE_DEFAULT_EFFORT = Object.freeze({
  codex: "medium",
  dsh: "medium",
});

export const ENGINE_SANDBOX_MODEL = Object.freeze({
  codex: "native-os-sandbox",
  dsh: "native-os-sandbox",
});

export function defaultEffortForEngine(engine) {
  return ENGINE_DEFAULT_EFFORT[engine] || "medium";
}

export function normalizeEngine(raw, fallback = "codex") {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") {
    throw new Error(`Invalid engine "${raw}". Expected one of: ${ENGINES.join(", ")}.`);
  }
  const key = raw.trim().toLowerCase();
  const resolved = ENGINE_ALIASES[key];
  if (!resolved) {
    throw new Error(`Invalid engine "${raw}". Swarm² supports only: ${ENGINES.join(", ")}.`);
  }
  return resolved;
}

export function normalizeEffortForEngine(engine, effort) {
  const e = typeof effort === "string" ? effort.trim().toLowerCase() : "medium";
  if (!e) return "medium";
  if (engine === "dsh") {
    if (e === "ultra") return "max";
    if (["low", "medium", "high", "xhigh", "max"].includes(e)) return e;
    return "medium";
  }
  return e;
}

function isExecutableFile(filePath) {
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
  const pathEnv = process.env.PATH || "";
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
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
  const fallbackDirs = [
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...extraPaths,
  ];
  for (const dir of fallbackDirs) {
    const p = path.join(dir, process.platform === "win32" ? `${binName}.exe` : binName);
    if (isExecutableFile(p)) return p;
  }
  return explicit || (envVar && process.env[envVar]) || binName;
}

export function detectEngines(overrides = {}) {
  const result = {};
  for (const id of ENGINES) {
    const meta = ENGINE_META[id];
    const explicit = overrides[`${id}Bin`] || null;
    const resolved = resolveBinary(meta.bin, { explicit, envVar: meta.envBin });
    const available = isExecutableFile(resolved);
    result[id] = {
      id,
      label: meta.label,
      available,
      bin: resolved,
      defaultEffort: defaultEffortForEngine(id),
      sandboxModel: ENGINE_SANDBOX_MODEL[id],
    };
  }
  return result;
}
