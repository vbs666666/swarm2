import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

export const TELEMETRY_SCHEMA_VERSION = 1;
export const DEFAULT_COMPRESS_MIN_BYTES = 256 * 1024;
const STARTUP_RITUAL_RE = /\bRTK\.md\b|mem-search|claude-mem/i;
const INTERACTIVE_CMD_RE = /\bpython3?\b[^\n]*\s-i\b|for\s+\w+\s+in\s+sys\.stdin\b|\bstty\s+-echo\b/i;
const BENIGN_WARNING_RE = /under-development features enabled:/i;

let cachedBuildInfo = null;

export function getBuildInfo() {
  if (cachedBuildInfo) return cachedBuildInfo;
  let pluginVersion = "unknown";
  let gitHead = null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8"));
    if (pkg?.version) pluginVersion = String(pkg.version);
  } catch { /* ignore */ }
  try {
    gitHead = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: PLUGIN_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    }).trim() || null;
  } catch { /* ignore */ }
  cachedBuildInfo = Object.freeze({ pluginVersion, gitHead });
  return cachedBuildInfo;
}

export function telemetryDir(dataDir) {
  return path.join(dataDir, "telemetry");
}

function utcDateStamp(isoOrDate = new Date()) {
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function appendJsonlBestEffort(filePath, record) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function resolveEventsFile(eventsFile) {
  if (!eventsFile) return null;
  if (fs.existsSync(eventsFile)) {
    return { path: eventsFile, compressed: eventsFile.endsWith(".gz") };
  }
  const gz = eventsFile.endsWith(".gz") ? eventsFile : `${eventsFile}.gz`;
  if (fs.existsSync(gz)) return { path: gz, compressed: true };
  return null;
}

export function readEventsBuffer(eventsFile) {
  const found = resolveEventsFile(eventsFile);
  if (!found) return null;
  const raw = fs.readFileSync(found.path);
  const buffer = found.compressed ? zlib.gunzipSync(raw) : raw;
  return { buffer, path: found.path, compressed: found.compressed, diskBytes: raw.length };
}

export function readBufferPageUtf8(buffer, { offsetBytes = 0, maxBytes = 16384 } = {}) {
  const totalBytes = buffer.length;
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  let start = Math.max(0, Math.min(Number(offsetBytes) || 0, totalBytes));
  while (start < totalBytes && (buffer[start] & 0xc0) === 0x80) start++;
  let end = Math.min(totalBytes, start + Math.max(1, Number(maxBytes) || 16384));
  if (end < totalBytes) {
    while (end > start && (buffer[end] & 0xc0) === 0x80) end--;
  }
  return {
    content: buffer.subarray(start, end).toString("utf8"),
    offsetBytes: start,
    nextOffsetBytes: end,
    totalBytes,
    eof: end >= totalBytes,
    sha256,
  };
}

export function getCompressMinBytes() {
  const raw = process.env.SWARM2_COMPRESS_MIN_BYTES;
  if (raw === undefined) return DEFAULT_COMPRESS_MIN_BYTES;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0) return DEFAULT_COMPRESS_MIN_BYTES;
  return parsed;
}

export function compressEventsFile(eventsFile, { minBytes = getCompressMinBytes() } = {}) {
  if (!eventsFile || minBytes === 0 || eventsFile.endsWith(".gz")) {
    return { compressed: false, reason: "disabled" };
  }
  let stat;
  try {
    stat = fs.statSync(eventsFile);
  } catch {
    return { compressed: false, reason: "missing" };
  }
  if (!stat.isFile() || stat.size < minBytes) {
    return { compressed: false, reason: "below_threshold", rawBytes: stat.size };
  }
  const gzPath = `${eventsFile}.gz`;
  const tmpPath = `${gzPath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    const raw = fs.readFileSync(eventsFile);
    const gz = zlib.gzipSync(raw, { level: 6 });
    if (gz.length < 18 || gz[0] !== 0x1f || gz[1] !== 0x8b) {
      throw new Error("Invalid gzip output");
    }
    fs.writeFileSync(tmpPath, gz, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmpPath, gzPath);
    fs.unlinkSync(eventsFile);
    return {
      compressed: true,
      path: gzPath,
      rawBytes: raw.length,
      compressedBytes: gz.length,
      savedBytes: Math.max(0, raw.length - gz.length),
    };
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    return { compressed: false, reason: "error", error: err.message };
  }
}

export function analyzeEventsText(text) {
  let eventCount = 0;
  let commandCount = 0;
  let startupRitualCount = 0;
  let warningCount = 0;
  let benignWarningCount = 0;
  let reconnectCount = 0;
  let turnFailedEvents = 0;
  let turnCompletedEvents = 0;
  let usage = null;
  const activeCommands = new Map();
  let earlyStarts = 0;

  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let ev;
    try { ev = JSON.parse(trimmed); } catch { continue; }
    eventCount++;
    if (ev.type === "error") {
      const msg = String(ev.message || "");
      if (/reconnecting/i.test(msg)) reconnectCount++;
      else if (BENIGN_WARNING_RE.test(msg)) benignWarningCount++;
      else warningCount++;
    } else if (ev.type === "turn.failed") {
      turnFailedEvents++;
    } else if (ev.type === "turn.completed") {
      turnCompletedEvents++;
      if (ev.usage) usage = ev.usage;
    } else if (ev.type === "item.started" && ev.item) {
      const it = ev.item;
      if (it.type === "command_execution" || it.type === "mcp_tool_call") {
        earlyStarts++;
        const probe = it.type === "command_execution"
          ? String(it.command || "")
          : `${it.server || ""} ${it.tool || ""}`;
        if (earlyStarts <= 5 && STARTUP_RITUAL_RE.test(probe)) startupRitualCount++;
      }
      if (it.type === "command_execution") {
        commandCount++;
        activeCommands.set(it.id || `cmd-${commandCount}`, String(it.command || ""));
      }
    } else if (ev.type === "item.completed" && ev.item) {
      const it = ev.item;
      if (it.type === "command_execution") {
        if (it.id && activeCommands.has(it.id)) activeCommands.delete(it.id);
        else if (!it.id) commandCount++;
      } else if (it.type === "error") {
        const msg = String(it.message || "");
        if (BENIGN_WARNING_RE.test(msg)) benignWarningCount++;
        else warningCount++;
      }
    } else if (ev.type === "swarm.retry") {
      activeCommands.clear();
    }
  }

  const unclosedCommands = [...activeCommands.values()];
  const interactiveHangSuspected = unclosedCommands.some((cmd) => INTERACTIVE_CMD_RE.test(cmd));
  return {
    eventCount,
    commandCount,
    unclosedCommandCount: unclosedCommands.length,
    interactiveHangSuspected,
    startupRitualCount,
    warningCount,
    benignWarningCount,
    reconnectCount,
    turnFailedEvents,
    turnCompletedEvents,
    usage,
  };
}

function fileSizeSafe(p) {
  if (!p) return 0;
  try { return fs.statSync(p).size; } catch { return 0; }
}

function msBetween(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const a = Date.parse(startIso);
  const b = Date.parse(endIso);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, b - a);
}

function computeCacheHitRate(usage) {
  const input = Number(usage?.input_tokens || 0);
  const cached = Number(usage?.cached_input_tokens || 0);
  if (input <= 0) return null;
  return Number((cached / input).toFixed(4));
}

export function recordRuntimeTurnTelemetry(dataDir, {
  swarmId, contextId = null, workerName, turn = 1, threadId = null,
  engine = "codex", backend = "app-server", pure = false, model = null, effort = "medium",
  sandbox = "read-only", worktree = false, collab = true, canSpawn = false,
  dispatchOrigin = "direct_add", outcome = "succeeded", errorKind = null, retryCount = 0,
  queuedAt = null, startedAt = null, firstProgressAt = null, finishedAt = null,
  promptBytes = 0, commandCount = 0, startupRitualCount = 0, interactiveHangSuspected = false,
  peerWakeStreak = 0, usage = null, usageComplete = false, transcriptFile = null, compress = true,
} = {}) {
  try {
    if (!dataDir || !swarmId || !workerName) return null;
    const build = getBuildInfo();
    const doneAt = finishedAt || new Date().toISOString();
    const normUsage = usage ? {
      input_tokens: Number(usage.input_tokens ?? usage.inputTokens ?? 0),
      cached_input_tokens: Number(usage.cached_input_tokens ?? usage.cachedInputTokens ?? 0),
      output_tokens: Number(usage.output_tokens ?? usage.outputTokens ?? 0),
      reasoning_output_tokens: Number(usage.reasoning_output_tokens ?? usage.reasoningOutputTokens ?? 0),
    } : null;
    let eventsBytes = fileSizeSafe(transcriptFile);
    let eventsDiskBytes = eventsBytes;
    let eventsCompressed = false;
    if (compress && transcriptFile && fs.existsSync(transcriptFile)) {
      const res = compressEventsFile(transcriptFile);
      if (res.compressed) {
        eventsCompressed = true;
        eventsBytes = res.rawBytes;
        eventsDiskBytes = res.compressedBytes;
      }
    }
    const entry = {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      ts: doneAt,
      pluginVersion: build.pluginVersion,
      gitHead: build.gitHead,
      swarmId,
      contextId,
      workerName,
      turn,
      threadId,
      engine: engine || "codex",
      backend,
      dispatchOrigin,
      mode: backend === "exec" ? "exec" : backend || "app-server",
      model,
      reasoningEffort: effort,
      sandbox,
      worktree: Boolean(worktree),
      collab: Boolean(collab),
      canSpawn: Boolean(canSpawn),
      pure: Boolean(pure),
      queuedAt,
      startedAt,
      firstProgressAt,
      finishedAt: doneAt,
      queueDelayMs: msBetween(queuedAt, startedAt),
      durationMs: msBetween(startedAt, doneAt),
      timeToFirstProgressMs: msBetween(startedAt, firstProgressAt),
      promptBytes: Number(promptBytes) || 0,
      eventsBytes,
      eventsDiskBytes,
      eventsCompressed,
      commandCount: Number(commandCount) || 0,
      startupRitualCount: Number(startupRitualCount) || 0,
      interactiveHangSuspected: Boolean(interactiveHangSuspected),
      peerWakeStreak: Number(peerWakeStreak) || 0,
      outcome,
      errorKind: outcome === "succeeded" ? null : errorKind,
      retryCount: Number(retryCount) || 0,
      usage: normUsage,
      usageComplete: Boolean(usageComplete && normUsage),
      cacheHitRate: computeCacheHitRate(normUsage),
    };
    const file = path.join(telemetryDir(dataDir), `turns-${utcDateStamp(doneAt)}.jsonl`);
    appendJsonlBestEffort(file, entry);
    return entry;
  } catch {
    return null;
  }
}

export function recordOpTelemetry(dataDir, {
  tool,
  durationMs,
  ok = true,
  errorCode = null,
  args = {},
  resultMeta = {},
  responseBytes = 0,
} = {}) {
  try {
    if (!dataDir || !tool) return false;
    const ts = new Date().toISOString();
    const build = getBuildInfo();
    const entry = {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      ts,
      pluginVersion: build.pluginVersion,
      gitHead: build.gitHead,
      tool,
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
      ok: Boolean(ok),
      errorCode: ok ? null : (errorCode || "ERROR"),
      swarmId: resultMeta.swarmId ?? (typeof args.swarmId === "string" ? args.swarmId : null),
      contextId: resultMeta.contextId ?? (typeof args.contextId === "string" ? args.contextId : null),
      action: typeof args.action === "string" ? args.action : null,
      maxConcurrent: resultMeta.maxConcurrent ?? undefined,
      selectionSource: resultMeta.selectionSource ?? undefined,
      selectionError: resultMeta.selectionError ?? undefined,
      mergeCheckStatus: resultMeta.mergeCheckStatus ?? undefined,
      overlapCount: resultMeta.overlapCount ?? undefined,
      hostConversationId: typeof resultMeta.hostConversationId === "string" && resultMeta.hostConversationId.trim()
        ? resultMeta.hostConversationId.trim()
        : undefined,
      hostMetaKeys: Array.isArray(resultMeta.hostMetaKeys) && resultMeta.hostMetaKeys.length > 0
        ? resultMeta.hostMetaKeys
        : undefined,
      responseBytes: Number(responseBytes) || 0,
    };
    const file = path.join(telemetryDir(dataDir), `ops-${utcDateStamp(ts)}.jsonl`);
    return appendJsonlBestEffort(file, entry);
  } catch {
    return false;
  }
}

function readJsonSafeLocal(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

function readJsonlFile(filePath) {
  const out = [];
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { out.push(JSON.parse(trimmed)); } catch { /* ignore */ }
  }
  return out;
}

export function compactHistoricalLogs(dataDir, { minBytes = getCompressMinBytes(), dryRun = false } = {}) {
  const swarmsRoot = path.join(dataDir, "swarms");
  if (!fs.existsSync(swarmsRoot)) {
    return { dryRun, scanned: 0, compressed: 0, skippedActive: 0, savedBytes: 0, rawBytes: 0, compressedBytes: 0 };
  }
  let scanned = 0;
  let compressed = 0;
  let skippedActive = 0;
  let rawBytes = 0;
  let compressedBytes = 0;
  let savedBytes = 0;

  for (const swarmId of fs.readdirSync(swarmsRoot)) {
    const sDir = path.join(swarmsRoot, swarmId);
    const transcriptsDir = path.join(sDir, "transcripts");
    if (!fs.existsSync(transcriptsDir)) continue;
    const members = readJsonSafeLocal(path.join(sDir, "members.json")) || {};
    for (const f of fs.readdirSync(transcriptsDir)) {
      if (!f.endsWith(".jsonl")) continue;
      const wName = f.slice(0, -".jsonl".length);
      scanned++;
      const member = members[wName];
      if (member && !member.killed && (member.state === "working" || member.retrying)) {
        skippedActive++;
        continue;
      }
      const full = path.join(transcriptsDir, f);
      const size = fileSizeSafe(full);
      if (size < minBytes) continue;
      if (dryRun) {
        compressed++;
        rawBytes += size;
        const estGz = Math.round(size * 0.16);
        compressedBytes += estGz;
        savedBytes += Math.max(0, size - estGz);
      } else {
        const res = compressEventsFile(full, { minBytes });
        if (res.compressed) {
          compressed++;
          rawBytes += res.rawBytes;
          compressedBytes += res.compressedBytes;
          savedBytes += res.savedBytes;
        }
      }
    }
  }
  return { dryRun, scanned, compressed, skippedActive, rawBytes, compressedBytes, savedBytes };
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function countBy(items, fn) {
  const map = {};
  for (const item of items) {
    const k = fn(item);
    const key = k === null || k === undefined || k === "" ? "unset" : String(k);
    map[key] = (map[key] || 0) + 1;
  }
  return map;
}

function scanDiskFootprint(dataDir) {
  let totalBytes = 0;
  let rawEventsBytes = 0;
  let gzEventsBytes = 0;
  let rawEventsFiles = 0;
  let gzEventsFiles = 0;
  if (!fs.existsSync(dataDir)) {
    return { totalBytes, rawEventsBytes, gzEventsBytes, rawEventsFiles, gzEventsFiles };
  }
  const stack = [dataDir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "worktrees") continue;
        stack.push(full);
      } else if (ent.isFile()) {
        const sz = fileSizeSafe(full);
        totalBytes += sz;
        if (cur.endsWith(`${path.sep}transcripts`) && ent.name.endsWith(".jsonl")) {
          rawEventsBytes += sz; rawEventsFiles++;
        } else if (cur.endsWith(`${path.sep}transcripts`) && ent.name.endsWith(".jsonl.gz")) {
          gzEventsBytes += sz; gzEventsFiles++;
        }
      }
    }
  }
  return { totalBytes, rawEventsBytes, gzEventsBytes, rawEventsFiles, gzEventsFiles };
}

export function summarizeTelemetry(dataDir, { days = 7 } = {}) {
  const tDir = telemetryDir(dataDir);
  const cutoffMs = days > 0 ? Date.now() - days * 86_400_000 : 0;
  const turnsByKey = new Map();
  const ops = [];

  if (fs.existsSync(tDir)) {
    const files = fs.readdirSync(tDir).sort();
    for (const f of files) {
      if (f.startsWith("turns-") && f.endsWith(".jsonl")) {
        for (const rec of readJsonlFile(path.join(tDir, f))) {
          const tsMs = Date.parse(rec.ts || rec.finishedAt || rec.startedAt || "");
          if (cutoffMs && Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
          const key = `${rec.swarmId}::${rec.workerName}::${rec.turn}`;
          turnsByKey.set(key, rec);
        }
      } else if (f.startsWith("ops-") && f.endsWith(".jsonl")) {
        for (const rec of readJsonlFile(path.join(tDir, f))) {
          const tsMs = Date.parse(rec.ts || "");
          if (cutoffMs && Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
          ops.push(rec);
        }
      }
    }
  }

  const turns = [...turnsByKey.values()];
  const swarms = new Set(turns.map((t) => t.swarmId));
  const workers = new Set(turns.map((t) => `${t.swarmId}::${t.workerName}`));
  const durations = turns.map((t) => t.durationMs).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const firstProg = turns.map((t) => t.timeToFirstProgressMs).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const queueDelays = turns.map((t) => t.queueDelayMs).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);

  let inputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let startupRitualTurns = 0;
  let interactiveHangTurns = 0;
  let stallTurns = 0;
  let benignWarningTurns = 0;
  let totalRetries = 0;
  let retriedTurns = 0;
  let retriedRecovered = 0;

  for (const t of turns) {
    if (t.usage) {
      inputTokens += Number(t.usage.input_tokens || 0);
      cachedTokens += Number(t.usage.cached_input_tokens || 0);
      outputTokens += Number(t.usage.output_tokens || 0);
      reasoningTokens += Number(t.usage.reasoning_output_tokens || 0);
    }
    if ((t.startupRitualCount || 0) > 0) startupRitualTurns++;
    if (t.interactiveHangSuspected) interactiveHangTurns++;
    if ((t.stallCount || 0) > 0 || (t.maxSilenceSec || 0) >= 300) stallTurns++;
    if ((t.benignWarningCount || 0) > 0) benignWarningTurns++;
    if ((t.retryCount || 0) > 0) {
      retriedTurns++;
      totalRetries += t.retryCount;
      if (t.outcome === "succeeded") retriedRecovered++;
    }
  }

  const outcomes = countBy(turns, (t) => t.outcome);
  const errorKinds = countBy(turns.filter((t) => t.errorKind), (t) => t.errorKind);
  const engines = countBy(turns, (t) => t.engine || "codex");
  const efforts = countBy(turns, (t) => t.reasoningEffort);
  const sandboxes = countBy(turns, (t) => t.sandbox);
  const origins = countBy(turns, (t) => t.dispatchOrigin);
  const worktreeCount = turns.filter((t) => t.worktree).length;
  const pureCount = turns.filter((t) => t.pure).length;

  const opTools = countBy(ops, (o) => o.tool);
  const opErrors = ops.filter((o) => !o.ok).length;
  const dashboardOps = ops.filter((o) => o.tool === "swarm2_dashboard" || o.tool === "app_get_state");
  const selectionSources = countBy(dashboardOps.filter((o) => o.selectionSource), (o) => o.selectionSource);
  const disk = scanDiskFootprint(dataDir);

  const anomalies = [];
  if (turns.length && startupRitualTurns / turns.length >= 0.25) {
    anomalies.push(`High startup ritual rate: ${startupRitualTurns}/${turns.length} turns ran RTK/mem-search/claude-mem probes.`);
  }
  if (interactiveHangTurns > 0) {
    anomalies.push(`Interactive command hangs suspected in ${interactiveHangTurns} turn(s) (python -i / sys.stdin).`);
  }
  if ((errorKinds.hard_quota || 0) > 0) {
    anomalies.push(`Hard quota errors observed in ${errorKinds.hard_quota} turn(s).`);
  }
  if (disk.rawEventsBytes > 100 * 1024 * 1024) {
    anomalies.push(`Uncompressed transcript footprint is ${(disk.rawEventsBytes / (1024 * 1024)).toFixed(1)} MB (${disk.rawEventsFiles} files); run compact.`);
  }
  if (dashboardOps.length >= 10 && (selectionSources.explicit_missing || 0) + (selectionSources.context_unbound || 0) > dashboardOps.length * 0.2) {
    anomalies.push(`Dashboard unbound/missing rate exceeds 20% (${JSON.stringify(selectionSources)}).`);
  }

  return {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    windowDays: days,
    counts: {
      turns: turns.length,
      swarms: swarms.size,
      workers: workers.size,
      ops: ops.length,
      opErrors,
    },
    outcomes,
    errorKinds,
    retries: { totalRetries, retriedTurns, retriedRecovered },
    latencyMs: {
      totalWorkerSec: Math.round(durations.reduce((s, v) => s + v, 0) / 1000),
      durationP50: percentile(durations, 50),
      durationP90: percentile(durations, 90),
      durationP95: percentile(durations, 95),
      durationMax: durations.length ? durations[durations.length - 1] : null,
      coldStartP50: percentile(firstProg, 50),
      coldStartP90: percentile(firstProg, 90),
      queueDelayP50: percentile(queueDelays, 50),
      queueDelayP90: percentile(queueDelays, 90),
    },
    tokens: {
      inputTokens,
      cachedTokens,
      uncachedInputTokens: Math.max(0, inputTokens - cachedTokens),
      outputTokens,
      reasoningTokens,
      cacheHitRate: inputTokens > 0 ? Number((cachedTokens / inputTokens).toFixed(4)) : null,
    },
    hygiene: {
      startupRitualTurns,
      interactiveHangTurns,
      stallTurns,
      benignWarningTurns,
    },
    adoption: {
      engines,
      efforts,
      sandboxes,
      origins,
      worktreeTurns: worktreeCount,
      pureTurns: pureCount,
    },
    ops: {
      byTool: opTools,
      dashboardSelectionSources: selectionSources,
    },
    disk,
    anomalies,
  };
}

export function formatTelemetrySummary(s) {
  const mb = (b) => `${(b / (1024 * 1024)).toFixed(1)} MB`;
  const sec = (ms) => (ms == null ? "—" : `${(ms / 1000).toFixed(1)}s`);
  const pct = (n, d) => (d > 0 ? `${((n / d) * 100).toFixed(1)}%` : "—");
  const lines = [
    `Swarm² Telemetry Summary (window=${s.windowDays > 0 ? `${s.windowDays}d` : "all"})`,
    `- Volume: ${s.counts.turns} turns across ${s.counts.swarms} swarms / ${s.counts.workers} workers | ${s.counts.ops} MCP ops (${s.counts.opErrors} errors)`,
    `- Outcomes: ${JSON.stringify(s.outcomes)} | ErrorKinds: ${JSON.stringify(s.errorKinds)} | Retries: ${s.retries.totalRetries} (${s.retries.retriedRecovered}/${s.retries.retriedTurns} turns recovered)`,
    `- Latency: compute=${(s.latencyMs.totalWorkerSec / 3600).toFixed(2)}h | p50=${sec(s.latencyMs.durationP50)} p90=${sec(s.latencyMs.durationP90)} p95=${sec(s.latencyMs.durationP95)} max=${sec(s.latencyMs.durationMax)} | coldStart p50=${sec(s.latencyMs.coldStartP50)} | queueDelay p50=${sec(s.latencyMs.queueDelayP50)}`,
    `- Tokens: in=${s.tokens.inputTokens.toLocaleString()} (cache=${s.tokens.cacheHitRate != null ? `${(s.tokens.cacheHitRate * 100).toFixed(2)}%` : "—"}, uncached=${s.tokens.uncachedInputTokens.toLocaleString()}) out=${s.tokens.outputTokens.toLocaleString()}`,
    `- Hygiene: startupRituals=${s.hygiene.startupRitualTurns} (${pct(s.hygiene.startupRitualTurns, s.counts.turns)}), interactiveHangs=${s.hygiene.interactiveHangTurns}, stalls=${s.hygiene.stallTurns}`,
    `- Adoption: engines=${JSON.stringify(s.adoption.engines || { codex: s.counts.turns })} | efforts=${JSON.stringify(s.adoption.efforts)} | sandboxes=${JSON.stringify(s.adoption.sandboxes)} | worktree=${s.adoption.worktreeTurns} | pure=${s.adoption.pureTurns}`,
    `- Ops: dashboardSelection=${JSON.stringify(s.ops.dashboardSelectionSources)} | tools=${JSON.stringify(s.ops.byTool)}`,
    `- Disk: total=${mb(s.disk.totalBytes)} | rawTranscripts=${mb(s.disk.rawEventsBytes)} (${s.disk.rawEventsFiles} files) | gzTranscripts=${mb(s.disk.gzEventsBytes)} (${s.disk.gzEventsFiles} files)`,
  ];
  if (s.anomalies.length) {
    lines.push("- Anomalies:");
    for (const a of s.anomalies) lines.push(`  ! ${a}`);
  } else {
    lines.push("- Anomalies: none");
  }
  return lines.join("\n");
}
