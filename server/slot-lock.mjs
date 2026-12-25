import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { formatConflictPaths, isPathSubset, pathsOverlap } from "./path-lock.mjs";
import { getMaxConcurrent } from "./quota-tiers.mjs";

const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_MS = 5_000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function normalizeSlotOwnedPaths(isWriter, ownedPaths) {
  if (!isWriter) return [];
  if (Array.isArray(ownedPaths) && ownedPaths.length > 0) return [...ownedPaths];
  return ["*"];
}

/**
 * Cross-process atomic mkdir file lock with dead-owner reclamation.
 */
export function withFileLock(lockPath, fn) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  const token = crypto.randomBytes(8).toString("hex");
  const ownerFile = path.join(lockPath, "owner.json");
  let acquired = false;

  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockPath);
      fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token, ts: Date.now() }), "utf8");
      acquired = true;
      break;
    } catch (err) {
      if (err?.code === "EEXIST") {
        try {
          const stat = fs.statSync(lockPath);
          const owner = readJsonSafe(ownerFile);
          const ownerAlive = owner?.pid ? isPidAlive(owner.pid) : false;
          const corruptAndStale = !owner?.pid && Date.now() - stat.mtimeMs > LOCK_STALE_MS;
          if ((owner?.pid && !ownerAlive) || corruptAndStale) {
            const claim = path.join(lockPath, ".reaping");
            try {
              fs.mkdirSync(claim);
            } catch (claimErr) {
              if (claimErr?.code === "EEXIST" && Date.now() - fs.statSync(claim).mtimeMs > LOCK_STALE_MS) {
                try { fs.rmdirSync(claim); } catch {}
              }
              sleepSync(20);
              continue;
            }
            const fresh = readJsonSafe(ownerFile);
            if (fs.statSync(lockPath).ino === stat.ino && fresh?.token === owner?.token && !isPidAlive(fresh?.pid)) {
              const retired = `${lockPath}.${token}.stale`;
              fs.renameSync(lockPath, retired);
              fs.rmSync(retired, { recursive: true, force: true });
            } else {
              try { fs.rmdirSync(claim); } catch {}
            }
            continue;
          }
        } catch {
          continue;
        }
        sleepSync(20);
        continue;
      }
      throw err;
    }
  }

  if (!acquired) {
    throw Object.assign(new Error(`Timed out acquiring lock: ${lockPath}`), { code: "LOCK_TIMEOUT" });
  }

  try {
    return fn();
  } finally {
    try {
      const currentOwner = readJsonSafe(ownerFile);
      if (currentOwner?.token === token) {
        fs.rmSync(lockPath, { recursive: true, force: true });
      }
    } catch { /* ignore */ }
  }
}

/**
 * Cross-process concurrency & shared-workspace path-scope lock registry
 * backed by `.budget.lock` + `.slots.json`.
 */
export class CrossProcessSlotPool {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.lockPath = path.join(this.dataDir, ".budget.lock");
    this.slotsFile = path.join(this.dataDir, ".slots.json");
    this.localActive = new Set();
    this.waiters = [];
    this._pollTimer = null;
  }

  max() {
    return getMaxConcurrent(this.dataDir);
  }

  _readLiveSlotsLocked() {
    const raw = readJsonSafe(this.slotsFile, { slots: {} });
    const slots = raw?.slots && typeof raw.slots === "object" ? { ...raw.slots } : {};
    let pruned = false;
    for (const [k, entry] of Object.entries(slots)) {
      if (!entry || !isPidAlive(entry.pid)) {
        delete slots[k];
        pruned = true;
      }
    }
    if (pruned) writeJsonAtomic(this.slotsFile, { schemaVersion: 1, slots, updatedAt: new Date().toISOString() });
    return slots;
  }

  _writeSlotsLocked(slots) {
    writeJsonAtomic(this.slotsFile, { schemaVersion: 1, slots, updatedAt: new Date().toISOString() });
  }

  listGlobalSlots() {
    try {
      return withFileLock(this.lockPath, () => Object.values(this._readLiveSlotsLocked()));
    } catch {
      return [];
    }
  }

  listActivePathLocks(swarmId = null) {
    return this.listGlobalSlots()
      .filter((s) => s.isWriter && s.workspaceMode === "shared" && (swarmId == null || s.swarmId === swarmId))
      .map((s) => ({
        key: s.key,
        pid: s.pid,
        swarmId: s.swarmId,
        name: s.name,
        addedBy: s.addedBy ?? null,
        workspaceMode: s.workspaceMode,
        checkoutRoot: s.checkoutRoot,
        ownedPaths: Array.isArray(s.ownedPaths) ? [...s.ownedPaths] : ["*"],
        startedAt: s.startedAt,
      }));
  }

  findActiveWriterConflict(canonicalRoot, { excludeKey = null, ownedPaths = ["*"], swarmId = null, addedBy = null } = {}) {
    if (!canonicalRoot) return null;
    try {
      return withFileLock(this.lockPath, () => {
        const slots = this._readLiveSlotsLocked();
        for (const [key, s] of Object.entries(slots)) {
          if (excludeKey && key === excludeKey) continue;
          if (!s.isWriter || s.workspaceMode !== "shared" || s.checkoutRoot !== canonicalRoot) continue;
          if (addedBy && s.swarmId === swarmId && s.name === addedBy && isPathSubset(ownedPaths, s.ownedPaths)) {
            continue;
          }
          const check = pathsOverlap(ownedPaths, s.ownedPaths);
          if (check.overlap) {
            return { ...s, conflictingPaths: formatConflictPaths(check.pairs) };
          }
        }
        return null;
      });
    } catch {
      return null;
    }
  }

  stats() {
    const globalSlots = this.listGlobalSlots();
    const max = this.max();
    return {
      active: globalSlots.length,
      localActive: this.localActive.size,
      max,
      queued: this.waiters.length,
    };
  }

  _tryClaim(entry) {
    return withFileLock(this.lockPath, () => {
      const slots = this._readLiveSlotsLocked();
      if (slots[entry.key] && slots[entry.key].pid === process.pid) {
        return { claimed: true, reason: null, blockingWorker: null, conflictingPaths: [] };
      }
      const cap = this.max();
      if (Object.keys(slots).length >= cap) {
        return { claimed: false, reason: "global_capacity", blockingWorker: null, conflictingPaths: [] };
      }

      const isWriter = Boolean(entry.isWriter);
      const workspaceMode = entry.workspaceMode || "shared";
      const checkoutRoot = entry.checkoutRoot || null;
      const ownedPaths = normalizeSlotOwnedPaths(isWriter, entry.ownedPaths);
      const addedBy = entry.addedBy || null;
      const swarmId = entry.swarmId || null;

      if (isWriter && workspaceMode === "shared" && checkoutRoot) {
        for (const [k, s] of Object.entries(slots)) {
          if (k === entry.key) continue;
          if (!s.isWriter || s.workspaceMode !== "shared" || s.checkoutRoot !== checkoutRoot) continue;
          // Allow parent -> child sub-lease when child's ownedPaths is strictly within its spawning parent's scope.
          if (addedBy && s.swarmId === swarmId && s.name === addedBy && isPathSubset(ownedPaths, s.ownedPaths)) {
            continue;
          }
          const { overlap, pairs } = pathsOverlap(ownedPaths, s.ownedPaths);
          if (overlap) {
            return {
              claimed: false,
              reason: "path_lock_conflict",
              blockingWorker: s.name || k,
              conflictingPaths: formatConflictPaths(pairs),
            };
          }
        }
      }

      slots[entry.key] = {
        key: entry.key,
        pid: process.pid,
        swarmId,
        name: entry.name || null,
        addedBy,
        isWriter,
        workspaceMode,
        checkoutRoot,
        ownedPaths,
        startedAt: new Date().toISOString(),
      };
      this._writeSlotsLocked(slots);
      this.localActive.add(entry.key);
      return { claimed: true, reason: null, blockingWorker: null, conflictingPaths: [] };
    });
  }

  acquire(key, signal, meta = {}) {
    if (signal?.aborted) return Promise.reject(new Error("Aborted"));
    const descriptor = { key, ...meta };
    let initialAttempt = null;
    if (!this.waiters.length) {
      initialAttempt = this._tryClaim(descriptor);
      if (initialAttempt.claimed) return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry = {
        ...descriptor,
        signal,
        reason: initialAttempt?.reason || "global_capacity",
        blockingWorker: initialAttempt?.blockingWorker ?? null,
        conflictingPaths: Array.isArray(initialAttempt?.conflictingPaths) ? initialAttempt.conflictingPaths : [],
        resolve,
        onAbort: () => {
          this.waiters = this.waiters.filter((w) => w !== entry);
          this._syncPollTimer();
          reject(new Error("Aborted"));
        },
      };
      signal?.addEventListener("abort", entry.onAbort, { once: true });
      this.waiters.push(entry);
      if (this.waiters.length > 1) this.drain();
      this._syncPollTimer();
    });
  }

  release(key) {
    this.localActive.delete(key);
    try {
      withFileLock(this.lockPath, () => {
        const slots = this._readLiveSlotsLocked();
        if (slots[key] && slots[key].pid === process.pid) {
          delete slots[key];
          this._writeSlotsLocked(slots);
        }
      });
    } catch { /* ignore */ }
    this.drain();
  }

  releaseAllLocal() {
    if (!this.localActive.size) return;
    const keys = [...this.localActive];
    this.localActive.clear();
    try {
      withFileLock(this.lockPath, () => {
        const slots = this._readLiveSlotsLocked();
        let changed = false;
        for (const k of keys) {
          if (slots[k] && slots[k].pid === process.pid) {
            delete slots[k];
            changed = true;
          }
        }
        if (changed) this._writeSlotsLocked(slots);
      });
    } catch { /* ignore */ }
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  queueInfoFor(key) {
    const w = this.waiters.find((entry) => entry.key === key);
    if (!w) return null;
    return {
      reason: w.reason || "global_capacity",
      blockingWorker: w.blockingWorker ?? null,
      conflictingPaths: Array.isArray(w.conflictingPaths) ? [...w.conflictingPaths] : [],
    };
  }

  queueReasonFor(key) {
    const info = this.queueInfoFor(key);
    return info ? info.reason : null;
  }

  drain() {
    if (!this.waiters.length) {
      this._syncPollTimer();
      return;
    }
    const remaining = [];
    for (const entry of this.waiters) {
      if (entry.signal?.aborted) continue;
      let attempt;
      try {
        attempt = this._tryClaim(entry);
      } catch {
        attempt = { claimed: false, reason: "lock_timeout", blockingWorker: null, conflictingPaths: [] };
      }
      if (attempt.claimed) {
        entry.signal?.removeEventListener("abort", entry.onAbort);
        entry.resolve();
      } else {
        entry.reason = attempt.reason || "global_capacity";
        entry.blockingWorker = attempt.blockingWorker ?? null;
        entry.conflictingPaths = Array.isArray(attempt.conflictingPaths) ? attempt.conflictingPaths : [];
        remaining.push(entry);
      }
    }
    this.waiters = remaining;
    this._syncPollTimer();
  }

  _syncPollTimer() {
    if (this.waiters.length && !this._pollTimer) {
      this._pollTimer = setInterval(() => this.drain(), 400);
      this._pollTimer.unref?.();
    } else if (!this.waiters.length && this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }
}
