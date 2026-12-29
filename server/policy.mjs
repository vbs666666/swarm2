import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeOwnedPaths, pathsOverlap } from "./path-lock.mjs";

export const SANDBOX_RANK = Object.freeze({ "read-only": 0, "workspace-write": 1, "danger-full-access": 2 });

export const DEFAULT_POLICY = Object.freeze({
  defaultSandbox: "read-only",
  defaultNetwork: false,
  defaultCollab: true,
  defaultCanSpawn: false,
  defaultWorkspace: "shared",
  maxSandbox: "danger-full-access",
  allowNetwork: true,
  allowCanSpawn: true,
  allowWorktree: true,
  allowedEngines: Object.freeze([]),
  protectedPaths: Object.freeze([]),
});

function readSettings(dataDir) {
  if (!dataDir) return {};
  const file = path.join(path.resolve(dataDir), "settings.json");
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw err;
  }
  const settings = JSON.parse(raw);
  return settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
}

function writeSettings(dataDir, settings) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(path.resolve(dataDir), "settings.json");
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function normalizeStringList(raw) {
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

export function normalizePolicy(raw, base = DEFAULT_POLICY) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const b = base && typeof base === "object" ? base : DEFAULT_POLICY;
  const pickSandbox = (val, fallback) => {
    const s = typeof val === "string" ? val.trim() : "";
    if (!s) return fallback;
    if (!Object.hasOwn(SANDBOX_RANK, s)) throw new Error(`Invalid sandbox policy "${val}".`);
    return s;
  };
  const pickWs = (val, fallback) => {
    const s = typeof val === "string" ? val.trim() : "";
    if (!s) return fallback;
    if (s !== "shared" && s !== "worktree") throw new Error(`Invalid defaultWorkspace "${val}".`);
    return s;
  };
  return {
    defaultSandbox: pickSandbox(src.defaultSandbox, b.defaultSandbox || "read-only"),
    defaultNetwork: src.defaultNetwork !== undefined ? Boolean(src.defaultNetwork) : Boolean(b.defaultNetwork),
    defaultCollab: src.defaultCollab !== undefined ? Boolean(src.defaultCollab) : (b.defaultCollab !== false),
    defaultCanSpawn: src.defaultCanSpawn !== undefined ? Boolean(src.defaultCanSpawn) : Boolean(b.defaultCanSpawn),
    defaultWorkspace: pickWs(src.defaultWorkspace, b.defaultWorkspace || "shared"),
    maxSandbox: pickSandbox(src.maxSandbox, b.maxSandbox || "danger-full-access"),
    allowNetwork: src.allowNetwork !== undefined ? Boolean(src.allowNetwork) : (b.allowNetwork !== false),
    allowCanSpawn: src.allowCanSpawn !== undefined ? Boolean(src.allowCanSpawn) : (b.allowCanSpawn !== false),
    allowWorktree: src.allowWorktree !== undefined ? Boolean(src.allowWorktree) : (b.allowWorktree !== false),
    allowedEngines: src.allowedEngines !== undefined
      ? normalizeStringList(src.allowedEngines).map((x) => x.toLowerCase())
      : normalizeStringList(b.allowedEngines).map((x) => x.toLowerCase()),
    protectedPaths: src.protectedPaths !== undefined
      ? normalizeStringList(src.protectedPaths)
      : normalizeStringList(b.protectedPaths),
  };
}

export function getGlobalPolicy(dataDir) {
  const settings = readSettings(dataDir);
  return normalizePolicy(settings.policy || {}, DEFAULT_POLICY);
}

export function setGlobalPolicy(dataDir, patch) {
  const current = readSettings(dataDir);
  const nextPolicy = normalizePolicy(patch, normalizePolicy(current.policy || {}, DEFAULT_POLICY));
  const next = { ...current, policy: nextPolicy, updatedAt: new Date().toISOString() };
  writeSettings(dataDir, next);
  return nextPolicy;
}

export function resolveEffectivePolicy(dataDir, swarmPolicy = null) {
  const global = getGlobalPolicy(dataDir);
  if (!swarmPolicy || typeof swarmPolicy !== "object" || Array.isArray(swarmPolicy)) {
    return global;
  }
  return normalizePolicy(swarmPolicy, global);
}

export function enforcePolicy(policy, spec = {}, baseCwd = process.cwd()) {
  if (!policy || typeof policy !== "object") return;
  const maxSandbox = policy.maxSandbox || "danger-full-access";
  if (spec.sandbox && Object.hasOwn(SANDBOX_RANK, spec.sandbox) && Object.hasOwn(SANDBOX_RANK, maxSandbox)) {
    if (SANDBOX_RANK[spec.sandbox] > SANDBOX_RANK[maxSandbox]) {
      throw new Error(`Policy violation: sandbox="${spec.sandbox}" exceeds maxSandbox="${maxSandbox}".`);
    }
  }
  if (spec.network && policy.allowNetwork === false) {
    throw new Error(`Policy violation: network=true is disabled by permission policy.`);
  }
  if (spec.canSpawn && policy.allowCanSpawn === false) {
    throw new Error(`Policy violation: canSpawn=true is disabled by permission policy.`);
  }
  if (spec.workspace === "worktree" && policy.allowWorktree === false) {
    throw new Error(`Policy violation: workspace="worktree" is disabled by permission policy.`);
  }
  if (Array.isArray(policy.allowedEngines) && policy.allowedEngines.length > 0 && spec.engine) {
    if (!policy.allowedEngines.includes(String(spec.engine).toLowerCase())) {
      throw new Error(`Policy violation: harness "${spec.engine}" is not in allowedEngines [${policy.allowedEngines.join(", ")}].`);
    }
  }
  const protectedList = Array.isArray(policy.protectedPaths) ? policy.protectedPaths : [];
  if (
    protectedList.length > 0 &&
    (spec.sandbox === "workspace-write" || spec.sandbox === "danger-full-access") &&
    Array.isArray(spec.ownedPaths) &&
    spec.ownedPaths.length > 0 &&
    !spec.ownedPaths.includes("*")
  ) {
    let normProtected = [];
    try {
      normProtected = normalizeOwnedPaths(protectedList, baseCwd);
    } catch {
      normProtected = protectedList;
    }
    const check = pathsOverlap(spec.ownedPaths, normProtected);
    if (check.overlap) {
      const hit = check.pairs.map(([a, b]) => `${a} ↔ ${b}`).join(", ");
      throw new Error(`Policy violation: ownedPaths overlaps protectedPaths (${hit}).`);
    }
  }
}
