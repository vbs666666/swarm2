import path from "node:path";

const toPosix = (p) => String(p || "").replace(/\\/g, "/");

function normalizeSinglePath(raw, repoRoot) {
  if (typeof raw !== "string") throw new Error(`Invalid ownedPath entry: ${String(raw)}`);
  let s = toPosix(raw).trim();
  if (!s) return null;
  if (s === "*" || s === "." || s === "./") return "*";

  if (path.isAbsolute(s) || /^[A-Za-z]:\//.test(s)) {
    if (!repoRoot) throw new Error(`Absolute ownedPath "${s}" requires a workspace root.`);
    const rel = toPosix(path.relative(path.resolve(repoRoot), path.resolve(s)));
    if (!rel || rel === ".") return "*";
    if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) {
      throw new Error(`ownedPath "${raw}" escapes workspace root "${repoRoot}".`);
    }
    s = rel;
  }

  // Normalize POSIX segments cleanly and reject traversal escaping workspace.
  const norm = path.posix.normalize(s).replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!norm || norm === ".") return "*";
  if (norm === ".." || norm.startsWith("../")) {
    throw new Error(`ownedPath "${raw}" escapes workspace root.`);
  }
  return norm;
}

export function parseOwnedPathsInput(raw) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed;
      } catch {}
    }
    return trimmed.split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
  }
  throw new Error("ownedPaths must be an array of paths or a comma/newline-separated string.");
}

export function normalizeOwnedPaths(raw, repoRoot = null, { emptyMeansNone = false } = {}) {
  const list = parseOwnedPathsInput(raw);
  if (!list.length) return emptyMeansNone ? [] : ["*"];
  const normalized = [];
  for (const entry of list) {
    const p = normalizeSinglePath(entry, repoRoot);
    if (!p) continue;
    if (p === "*") return ["*"];
    if (!normalized.includes(p)) normalized.push(p);
  }
  if (!normalized.length) return emptyMeansNone ? [] : ["*"];

  // Collapse redundant child paths when a parent directory is already owned.
  normalized.sort((a, b) => a.length - b.length || a.localeCompare(b));
  const collapsed = [];
  for (const p of normalized) {
    if (!collapsed.some((parent) => p === parent || p.startsWith(`${parent}/`))) {
      collapsed.push(p);
    }
  }
  return collapsed;
}

export function singlePathsOverlap(a, b) {
  if (a === "*" || b === "*") return true;
  if (a === b) return true;
  return b.startsWith(`${a}/`) || a.startsWith(`${b}/`);
}

export function pathsOverlap(pathsA, pathsB) {
  const listA = Array.isArray(pathsA) && pathsA.length ? pathsA : ["*"];
  const listB = Array.isArray(pathsB) && pathsB.length ? pathsB : ["*"];
  const pairs = [];
  for (const a of listA) {
    for (const b of listB) {
      if (singlePathsOverlap(a, b)) pairs.push([a, b]);
    }
  }
  return { overlap: pairs.length > 0, pairs };
}

export function isPathCoveredBy(childPath, parentPaths) {
  const listP = Array.isArray(parentPaths) && parentPaths.length ? parentPaths : ["*"];
  if (listP.includes("*")) return true;
  if (childPath === "*") return false;
  return listP.some((p) => childPath === p || childPath.startsWith(`${p}/`));
}

export function isPathSubset(childPaths, parentPaths) {
  const listC = Array.isArray(childPaths) && childPaths.length ? childPaths : ["*"];
  const listP = Array.isArray(parentPaths) && parentPaths.length ? parentPaths : ["*"];
  if (listP.includes("*")) return true;
  return listC.every((c) => isPathCoveredBy(c, listP));
}

export function isFileWithinOwnedPaths(filePath, repoRoot, ownedPaths) {
  const list = Array.isArray(ownedPaths) && ownedPaths.length ? ownedPaths : ["*"];
  if (list.includes("*")) return true;
  const raw = toPosix(filePath).trim();
  if (!raw) return true;
  let rel = raw;
  if (repoRoot && (path.isAbsolute(raw) || /^[A-Za-z]:\//.test(raw))) {
    rel = toPosix(path.relative(path.resolve(repoRoot), path.resolve(raw)));
  }
  const norm = path.posix.normalize(rel).replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!norm || norm === ".") return true;
  if (norm === ".." || norm.startsWith("../")) return false;
  return list.some((p) => norm === p || norm.startsWith(`${p}/`));
}

export function formatConflictPaths(pairs) {
  return pairs.map(([a, b]) => (a === b ? a : `${a} ↔ ${b}`));
}
