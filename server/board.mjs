import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const RESERVED_NAMES = new Set(["all", "coordinator", "system", "monitor"]);

const SWARM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MENTION_RE = /(?<![A-Za-z0-9_.-])@(#?)([a-z0-9][a-z0-9_-]{0,31})(?![A-Za-z0-9_-])/gi;
const TRANSCRIPT_CACHE_MAX = 240;
let tmpCounter = 0;

const nowIso = () => new Date().toISOString();
export const defaultUsage = () => ({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 });
const mainChannel = (ts) => ({
  name: "main", topic: "Swarm-wide announcements, decisions, and cross-area coordination",
  creator: "coordinator", fromSeq: null, createdAt: ts, archived: false, archivedAt: null,
});

const mentionsMemberOnly = (m, member) =>
  m.members.includes(member.name) || Boolean(member.group && m.members.includes(member.group));
const mentionsDirect = (m, member) => m.all || mentionsMemberOnly(m, member);

export function validateName(name) {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new Error(`Invalid member name "${name}".`);
  if (RESERVED_NAMES.has(name) || name.startsWith("coordinator-")) throw new Error(`Member name "${name}" is reserved.`);
  return name;
}

export function validateChannel(channel) {
  if (typeof channel !== "string" || !CHANNEL_RE.test(channel)) throw new Error(`Invalid channel name "${channel}".`);
  return channel;
}

export function parseMentions(text) {
  const members = new Set(), channels = new Set();
  let all = false;
  if (typeof text === "string" && text) {
    MENTION_RE.lastIndex = 0;
    for (let m; (m = MENTION_RE.exec(text)) !== null; ) {
      const token = m[2].toLowerCase();
      if (m[1] === "#") { if (token === "main") throw new Error("Cannot mention @#main; use @all instead."); channels.add(token); }
      else if (token === "all") all = true;
      else members.add(token);
    }
  }
  return { all, members: [...members], channels: [...channels] };
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${++tmpCounter}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

const readJsonSafe = (filePath) => { try { return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, "utf8")) : null; } catch { return null; } };

function readJsonlText(text) {
  const items = [];
  for (const line of String(text || "").split(/\r?\n/)) if (line.trim()) try { items.push(JSON.parse(line)); } catch {}
  return items;
}

function readJsonlMaybeGz(filePath) {
  if (fs.existsSync(filePath)) return readJsonlText(fs.readFileSync(filePath, "utf8"));
  const gzPath = `${filePath}.gz`;
  if (fs.existsSync(gzPath)) {
    try { return readJsonlText(zlib.gunzipSync(fs.readFileSync(gzPath)).toString("utf8")); } catch { return []; }
  }
  return [];
}

function readJsonlTailMaybeGz(filePath, maxTailBytes = 512 * 1024) {
  if (fs.existsSync(filePath)) {
    const st = fs.statSync(filePath);
    if (st.size <= maxTailBytes) return readJsonlText(fs.readFileSync(filePath, "utf8"));
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(maxTailBytes);
      const read = fs.readSync(fd, buf, 0, maxTailBytes, st.size - maxTailBytes);
      const raw = buf.toString("utf8", 0, read);
      const firstNl = raw.indexOf("\n");
      return readJsonlText(firstNl >= 0 ? raw.slice(firstNl + 1) : raw);
    } finally {
      fs.closeSync(fd);
    }
  }
  return readJsonlMaybeGz(filePath);
}

function appendJsonl(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const gzPath = `${filePath}.gz`;
  if (!fs.existsSync(filePath) && fs.existsSync(gzPath)) {
    try {
      const raw = zlib.gunzipSync(fs.readFileSync(gzPath));
      fs.writeFileSync(filePath, raw);
      fs.unlinkSync(gzPath);
    } catch { /* ignore */ }
  }
  fs.appendFileSync(filePath, JSON.stringify(value) + "\n", "utf8");
}

function normalizePostRecord(post) {
  return {
    ...post,
    channel: post.channel || "main",
    replyTo: Number.isInteger(post.replyTo) ? post.replyTo : null,
    rootSeq: Number.isInteger(post.rootSeq) ? post.rootSeq : null,
    silent: Boolean(post.silent),
    autoPosted: Boolean(post.autoPosted),
    mentions: post.mentions && typeof post.mentions === "object"
      ? {
          all: Boolean(post.mentions.all),
          members: Array.isArray(post.mentions.members) ? post.mentions.members : [],
          channels: Array.isArray(post.mentions.channels) ? post.mentions.channels : [],
        }
      : { all: false, members: [], channels: [] },
    artifacts: Array.isArray(post.artifacts) ? post.artifacts : [],
  };
}

function defaultBackendForEngine(engine, pure) {
  if (engine === "agy") return pure ? "agy-pure" : "agy-stream";
  if (engine === "dsh") return pure ? "dsh-pure" : "dsh-headless";
  if (engine === "claude") return pure ? "claude-pure" : "claude-stream";
  if (engine === "gemini") return pure ? "gemini-pure" : "gemini-stream";
  if (engine === "opencode") return pure ? "opencode-pure" : "opencode-json";
  if (engine === "codex") return pure ? "exec" : "app-server";
  return "custom-cli";
}

function buildMember(spec, channels, ts) {
  const isCoord = spec.role === "coordinator";
  const engine = (typeof spec.engine === "string" && spec.engine.trim()) ? spec.engine.trim().toLowerCase() : "codex";
  const pure = Boolean(spec.pure);
  const sandbox = spec.sandbox || (isCoord ? "danger-full-access" : "read-only");
  const network = typeof spec.network === "boolean" ? spec.network : sandbox === "danger-full-access";
  const collab = isCoord ? true : (typeof spec.collab === "boolean" ? spec.collab : !pure);
  const canSpawn = isCoord ? true : Boolean(spec.canSpawn);
  const readSeq = Number.isInteger(spec.read_seq) ? spec.read_seq : 0;
  return {
    name: spec.name,
    role: spec.role || "worker",
    group: spec.group ?? null,
    engine,
    addedBy: spec.addedBy ?? (isCoord ? null : "coordinator"),
    forkParent: spec.forkParent ?? null,
    forkPending: Boolean(spec.forkPending),
    threadId: spec.threadId ?? null,
    threadPendingDelete: Boolean(spec.threadPendingDelete),
    state: spec.state || "waiting",
    killed: Boolean(spec.killed),
    model: spec.model ?? null,
    resolvedModel: spec.resolvedModel ?? null,
    effort: spec.effort ?? null,
    sandbox,
    network,
    ownedPaths: Array.isArray(spec.ownedPaths) ? [...spec.ownedPaths] : [],
    collab,
    canSpawn,
    pure,
    backend: spec.backend || defaultBackendForEngine(engine, pure),
    workspace: spec.workspace ?? null,
    channels,
    read_seq: readSeq,
    last_post_seq: Number.isInteger(spec.last_post_seq) ? spec.last_post_seq : 0,
    last_post_time: spec.last_post_time ?? null,
    parked_on: spec.parked_on ?? { mode: "mentions", since: readSeq },
    turns: spec.turns ?? 0,
    peerWakeStreak: spec.peerWakeStreak ?? 0,
    scopeViolations: Array.isArray(spec.scopeViolations) ? [...spec.scopeViolations] : [],
    usage: spec.usage ? { ...defaultUsage(), ...spec.usage } : defaultUsage(),
    usageReported: Boolean(spec.usageReported || (spec.usage && (spec.usage.inputTokens > 0 || spec.usage.outputTokens > 0 || spec.usage.totalTokens > 0))),
    usageComplete: spec.usageComplete ?? false,
    lastActivity: spec.lastActivity ?? null,
    lastProgressAt: spec.lastProgressAt ?? null,
    queueInfo: spec.queueInfo ?? null,
    lastError: spec.lastError ?? null,
    retrying: Boolean(spec.retrying),
    retryCount: spec.retryCount ?? 0,
    nextRetryAt: spec.nextRetryAt ?? null,
    createdAt: spec.createdAt || ts,
    killedAt: spec.killedAt ?? null,
  };
}

function stripChannelHash(ch) {
  return typeof ch === "string" ? ch.trim().replace(/^#+/, "") : ch;
}

function normalizeChannels(session, rawChannels, { checkArchived = true } = {}) {
  const out = ["main"];
  for (const rawCh of Array.isArray(rawChannels) ? rawChannels : []) {
    const ch = stripChannelHash(rawCh);
    if (ch === "main") continue;
    validateChannel(ch);
    const rec = session.channels[ch];
    if (!rec) throw new Error(`Channel "#${ch}" does not exist.`);
    if (checkArchived && rec.archived) throw new Error(`Channel "#${ch}" is archived.`);
    if (!out.includes(ch)) out.push(ch);
  }
  return out;
}

const defaultCoordinator = (ts) => buildMember({ name: "coordinator", role: "coordinator" }, ["main"], ts);

export class BoardStore extends EventEmitter {
  constructor(dataDir, { normalizeOnLoad = true } = {}) {
    super();
    this.dataDir = path.resolve(dataDir);
    this.swarmsDir = path.join(this.dataDir, "swarms");
    this.contextsDir = path.join(this.dataDir, "contexts");
    this.activeFile = path.join(this.dataDir, "active.json");
    this.normalizeOnLoad = normalizeOnLoad;
    this.sessions = new Map();
    this.activeSwarmId = null;
    fs.mkdirSync(this.swarmsDir, { recursive: true });
    this.#loadFromDisk();
  }

  #save(session, file, value) { writeJsonAtomic(path.join(session.dir, file), value); }
  #requireChannel(session, ch) {
    const rec = session.channels[ch];
    if (!rec) throw new Error(`Channel "#${ch}" does not exist.`);
    return rec;
  }

  contextFilePath(contextId) {
    const hash = crypto.createHash("sha256").update(String(contextId)).digest("hex").slice(0, 32);
    return path.join(this.contextsDir, `${hash}.json`);
  }

  getContextSwarmId(contextId) {
    if (typeof contextId !== "string" || !contextId.trim()) return null;
    const ctx = readJsonSafe(this.contextFilePath(contextId));
    if (ctx?.swarmId && this.sessions.has(ctx.swarmId)) return ctx.swarmId;
    return null;
  }

  setContextSwarmId(contextId, swarmId, cwd = null) {
    if (typeof contextId !== "string" || !contextId.trim() || !swarmId) return;
    writeJsonAtomic(this.contextFilePath(contextId), {
      schemaVersion: 1,
      contextId: String(contextId),
      swarmId,
      cwd: cwd || null,
      updatedAt: nowIso(),
    });
  }

  #cleanupContextBindings(swarmId) {
    if (!fs.existsSync(this.contextsDir)) return;
    for (const f of fs.readdirSync(this.contextsDir)) {
      if (!f.endsWith(".json")) continue;
      const full = path.join(this.contextsDir, f);
      const ctx = readJsonSafe(full);
      if (ctx?.swarmId === swarmId) {
        try { fs.unlinkSync(full); } catch {}
      }
    }
  }

  #loadFromDisk() {
    const active = readJsonSafe(this.activeFile);
    const savedId = typeof active?.swarmId === "string" ? active.swarmId : typeof active?.latestSwarmId === "string" ? active.latestSwarmId : null;
    if (savedId) this.activeSwarmId = savedId;
    for (const entry of fs.readdirSync(this.swarmsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(this.swarmsDir, entry.name), read = (f) => readJsonSafe(path.join(dir, f));
      const meta = read("meta.json");
      if (!meta || typeof meta.swarmId !== "string") continue;
      const ts = meta.createdAt || nowIso(), channels = read("channels.json") || {}, members = read("members.json") || {};
      channels.main ??= mainChannel(ts);
      let dirty = !members.coordinator;
      members.coordinator ??= defaultCoordinator(ts);
      for (const m of Object.values(members)) {
        if (!Array.isArray(m.channels) || !m.channels.includes("main")) {
          m.channels = ["main", ...(Array.isArray(m.channels) ? m.channels.filter((c) => c !== "main") : [])];
          dirty = true;
        }
        if (typeof m.engine !== "string" || !m.engine.trim()) { m.engine = "codex"; dirty = true; }
        if (!Array.isArray(m.ownedPaths)) { m.ownedPaths = []; dirty = true; }
        if (!Array.isArray(m.scopeViolations)) { m.scopeViolations = []; dirty = true; }
        if (typeof m.collab !== "boolean") { m.collab = m.role === "coordinator" ? true : !m.pure; dirty = true; }
        if (typeof m.canSpawn !== "boolean") { m.canSpawn = m.role === "coordinator"; dirty = true; }
        if (typeof m.network !== "boolean") { m.network = m.sandbox === "danger-full-access"; dirty = true; }
        if (m.queueInfo === undefined) { m.queueInfo = null; dirty = true; }
        if (this.normalizeOnLoad && !m.killed && (m.state === "working" || m.retrying)) {
          Object.assign(m, { state: m.state === "working" ? "stopped" : m.state, retrying: false, nextRetryAt: null, queueInfo: null });
          dirty = true;
        }
      }
      if (this.normalizeOnLoad && dirty) writeJsonAtomic(path.join(dir, "members.json"), members);
      const posts = readJsonlMaybeGz(path.join(dir, "board.jsonl")).map(normalizePostRecord);
      const head = posts.reduce((max, p) => Math.max(max, Number(p.seq) || 0), 0);
      this.sessions.set(meta.swarmId, { swarmId: meta.swarmId, dir, meta, channels, members, posts, head, transcripts: new Map() });
    }
    if (this.activeSwarmId && !this.sessions.has(this.activeSwarmId)) this.activeSwarmId = null;
  }

  syncSwarmFromDisk(swarmId) {
    const session = this.resolveSwarm(swarmId), read = (f) => readJsonSafe(path.join(session.dir, f));
    const meta = read("meta.json"), channels = read("channels.json"), members = read("members.json");
    if (meta && typeof meta.swarmId === "string") session.meta = meta;
    if (channels && typeof channels === "object") session.channels = { main: session.channels.main, ...channels };
    if (members && typeof members === "object") session.members = { coordinator: session.members.coordinator, ...members };
    const newPosts = readJsonlMaybeGz(path.join(session.dir, "board.jsonl"))
      .filter((p) => Number(p.seq) > session.head)
      .sort((a, b) => a.seq - b.seq)
      .map(normalizePostRecord);
    for (const post of newPosts) { session.posts.push(post); session.head = post.seq; }
    for (const post of newPosts) this.emit("post", { swarmId: session.swarmId, post });
    return newPosts;
  }

  getActiveSwarmId(contextId = null) {
    if (contextId !== null && contextId !== undefined) {
      return this.getContextSwarmId(contextId);
    }
    if (this.activeSwarmId && this.sessions.has(this.activeSwarmId)) return this.activeSwarmId;
    let latest = null;
    for (const s of this.sessions.values()) if (!latest || (s.meta.updatedAt || "") > (latest.meta.updatedAt || "")) latest = s;
    return latest?.swarmId ?? null;
  }

  setActiveSwarmId(swarmId, { contextId = null, cwd = null } = {}) {
    if (!this.sessions.has(swarmId)) throw new Error(`Swarm "${swarmId}" not found.`);
    if (typeof contextId === "string" && contextId.trim()) {
      this.setContextSwarmId(contextId, swarmId, cwd);
    }
    this.activeSwarmId = swarmId;
    writeJsonAtomic(this.activeFile, { swarmId, latestSwarmId: swarmId, updatedAt: nowIso() });
    return swarmId;
  }

  deleteSwarm(swarmId) {
    const session = this.resolveSwarm(swarmId);
    const id = session.swarmId;
    this.sessions.delete(id);
    this.#cleanupContextBindings(id);
    try { fs.rmSync(session.dir, { recursive: true, force: true }); } catch {}
    if (this.activeSwarmId === id) {
      const next = this.getActiveSwarmId();
      this.activeSwarmId = next;
      if (next) writeJsonAtomic(this.activeFile, { swarmId: next, latestSwarmId: next, updatedAt: nowIso() });
      else try { fs.rmSync(this.activeFile, { force: true }); } catch {}
    }
    this.emit("swarm", { action: "deleted", swarmId: id });
    return { deleted: id, nextActiveSwarmId: this.getActiveSwarmId() };
  }

  listSwarms() {
    const activeId = this.getActiveSwarmId();
    return [...this.sessions.values()].sort((a, b) => {
      const aRun = Object.values(a.members).some((m) => m.role !== "coordinator" && !m.killed && m.state === "working");
      const bRun = Object.values(b.members).some((m) => m.role !== "coordinator" && !m.killed && m.state === "working");
      if (aRun !== bRun) return bRun ? 1 : -1;
      return (b.meta.updatedAt || "").localeCompare(a.meta.updatedAt || "");
    }).map((s) => {
      const workers = Object.values(s.members).filter((m) => m.role !== "coordinator"), live = workers.filter((m) => !m.killed);
      return {
        swarmId: s.swarmId, title: s.meta.title, cwd: s.meta.cwd, contextId: s.meta.contextId ?? null,
        defaultEngine: s.meta.defaultEngine || "codex",
        defaultPure: Boolean(s.meta.defaultPure),
        createdAt: s.meta.createdAt, updatedAt: s.meta.updatedAt, doneAt: s.meta.doneAt,
        head: s.head, memberCount: workers.length, liveCount: live.length,
        workingCount: live.filter((m) => m.state === "working").length,
        channelCount: Object.keys(s.channels).length, active: s.swarmId === activeId,
      };
    });
  }

  selectSwarm({ swarmId = undefined, contextId = undefined } = {}) {
    const cleanSwarmId = typeof swarmId === "string" ? swarmId.trim() : "";
    const cleanContextId = typeof contextId === "string" ? contextId.trim() : "";
    const hasExplicit = Boolean(cleanSwarmId);
    const hasContext = Boolean(cleanContextId);
    const contextSwarmId = hasContext ? this.getContextSwarmId(cleanContextId) : null;
    if (hasExplicit) {
      const session = this.sessions.get(cleanSwarmId) || null;
      return {
        session,
        selectionSource: session ? "explicit" : "explicit_missing",
        selectionError: session ? null : "SWARM_NOT_FOUND",
        requestedSwarmId: cleanSwarmId,
        contextId: hasContext ? cleanContextId : null,
        contextSwarmId,
      };
    }
    if (hasContext) {
      const session = contextSwarmId ? this.sessions.get(contextSwarmId) || null : null;
      return {
        session,
        selectionSource: session ? "context" : "context_unbound",
        selectionError: null,
        requestedSwarmId: null,
        contextId: cleanContextId,
        contextSwarmId,
      };
    }
    return {
      session: null,
      selectionSource: "unbound",
      selectionError: null,
      requestedSwarmId: null,
      contextId: null,
      contextSwarmId: null,
    };
  }

  resolveSwarm(swarmId, { contextId = null } = {}) {
    if (swarmId !== undefined && swarmId !== null) {
      if (this.sessions.has(swarmId)) return this.sessions.get(swarmId);
      throw Object.assign(new Error(`Swarm "${swarmId}" not found.`), { code: "SWARM_NOT_FOUND" });
    }
    if (contextId !== null && contextId !== undefined) {
      const ctxId = this.getContextSwarmId(contextId);
      if (ctxId && this.sessions.has(ctxId)) return this.sessions.get(ctxId);
      throw Object.assign(
        new Error(`No Swarm² session bound to context "${contextId}". Call swarm2_session(action:"init") or pass an explicit swarmId.`),
        { code: "CONTEXT_UNBOUND" }
      );
    }
    const id = this.getActiveSwarmId();
    if (!id || !this.sessions.has(id)) throw new Error("No active swarm exists.");
    return this.sessions.get(id);
  }

  createOrRenameSwarm(opts = {}) {
    const { swarmId, title, cwd, contextId = null, newSwarm = false } = opts, ts = nowIso();
    const currentId = !newSwarm ? (swarmId !== undefined && swarmId !== null ? swarmId : this.getActiveSwarmId(contextId)) : null;
    if (currentId !== null && currentId !== undefined && !this.sessions.has(currentId)) {
      throw Object.assign(new Error(`Swarm "${currentId}" not found.`), { code: "SWARM_NOT_FOUND" });
    }
    let session = currentId ? this.sessions.get(currentId) : null;
    if (!session) {
      let id = swarmId;
      if (id && (typeof id !== "string" || !SWARM_ID_RE.test(id))) throw new Error(`Invalid swarmId "${id}".`);
      if (id && this.sessions.has(id)) throw new Error(`Swarm "${id}" already exists.`);
      while (!id || this.sessions.has(id)) id = `sw-${crypto.randomBytes(4).toString("hex")}`;
      const dir = path.join(this.swarmsDir, id);
      fs.mkdirSync(dir, { recursive: true });
      const meta = {
        schemaVersion: 1,
        swarmId: id,
        title: "Untitled swarm",
        cwd: process.cwd(),
        contextId: typeof contextId === "string" && contextId.trim() ? contextId : null,
        defaultEngine: "codex",
        defaultModel: null,
        defaultEffort: "medium",
        defaultPure: false,
        quotaTier: null,
        policy: null,
        createdAt: ts,
        updatedAt: ts,
        doneAt: null,
        planPath: null,
      };
      const channels = { main: mainChannel(ts) }, members = { coordinator: defaultCoordinator(ts) };
      session = { swarmId: id, dir, meta, channels, members, posts: [], head: 0, transcripts: new Map() };
      this.#save(session, "channels.json", channels);
      this.#save(session, "members.json", members);
      this.sessions.set(id, session);
    }
    if (typeof title === "string" && title.trim()) session.meta.title = title.trim();
    if (typeof cwd === "string" && cwd.trim()) session.meta.cwd = path.resolve(cwd);
    if (typeof contextId === "string" && contextId.trim()) session.meta.contextId = contextId;
    for (const k of ["quotaTier", "defaultEngine", "defaultModel", "defaultEffort", "defaultPure", "planPath", "policy"]) {
      if (opts[k] !== undefined) session.meta[k] = opts[k];
    }
    session.meta.updatedAt = ts;
    this.#save(session, "meta.json", session.meta);
    this.setActiveSwarmId(session.swarmId, { contextId: session.meta.contextId, cwd: session.meta.cwd });
    this.emit("swarm", { swarmId: session.swarmId, created: !currentId, meta: session.meta });
    return session;
  }

  updateSwarmMeta(swarmId, patch = {}) {
    const session = this.resolveSwarm(swarmId);
    const ts = nowIso();
    if (typeof patch.title === "string" && patch.title.trim()) session.meta.title = patch.title.trim();
    for (const k of ["quotaTier", "defaultEngine", "defaultModel", "defaultEffort", "defaultPure", "planPath", "policy"]) {
      if (patch[k] !== undefined) session.meta[k] = patch[k];
    }
    session.meta.updatedAt = ts;
    this.#save(session, "meta.json", session.meta);
    this.emit("swarm", { swarmId: session.swarmId, created: false, meta: session.meta });
    return session.meta;
  }

  createChannel(swarmId, { channel, topic = "", fromSeq = null, creator = "coordinator" }) {
    const session = this.resolveSwarm(swarmId);
    validateChannel(channel);
    if (session.channels[channel]) throw new Error(`Channel "#${channel}" already exists.`);
    if (fromSeq != null && (!Number.isInteger(fromSeq) || fromSeq < 1)) throw new Error("fromSeq must be a positive integer.");
    const record = { name: channel, topic: typeof topic === "string" ? topic.trim() : "", creator: creator || "coordinator", fromSeq: fromSeq ?? null, createdAt: nowIso(), archived: false, archivedAt: null };
    session.channels[channel] = record;
    this.#save(session, "channels.json", session.channels);
    this.emit("channel", { swarmId: session.swarmId, op: "create", channel: record });
    return record;
  }

  listChannels(swarmId) {
    const session = this.resolveSwarm(swarmId), live = Object.values(session.members).filter((m) => !m.killed), counts = new Map();
    for (const p of session.posts) counts.set(p.channel, (counts.get(p.channel) || 0) + 1);
    return Object.values(session.channels)
      .sort((a, b) => (a.name === "main" ? -1 : b.name === "main" ? 1 : a.name.localeCompare(b.name)))
      .map((ch) => ({
        ...ch, fromSeq: ch.fromSeq ?? null, archived: Boolean(ch.archived), archivedAt: ch.archivedAt ?? null,
        subscriberCount: live.filter((m) => m.channels.includes(ch.name)).length, postCount: counts.get(ch.name) || 0,
      }));
  }

  #setSubscription(swarmId, { channel, name }, subscribe) {
    const session = this.resolveSwarm(swarmId);
    if (!subscribe && channel === "main") throw new Error("Cannot unsubscribe from #main.");
    const ch = this.#requireChannel(session, channel);
    if (subscribe && ch.archived) throw new Error(`Channel "#${channel}" is archived.`);
    const member = session.members[name];
    if (!member || member.killed) throw new Error(`Live member "@${name}" not found.`);
    const idx = member.channels.indexOf(channel);
    if (subscribe && idx === -1) { member.channels.push(channel); this.#save(session, "members.json", session.members); }
    else if (!subscribe && idx !== -1) { member.channels.splice(idx, 1); this.#save(session, "members.json", session.members); }
    this.emit("channel", { swarmId: session.swarmId, op: subscribe ? "subscribe" : "unsubscribe", channel, name });
    return { channel, name, channels: [...member.channels] };
  }

  subscribeChannel(swarmId, args) { return this.#setSubscription(swarmId, args, true); }
  unsubscribeChannel(swarmId, args) { return this.#setSubscription(swarmId, args, false); }

  archiveChannel(swarmId, { channel }) {
    const session = this.resolveSwarm(swarmId);
    if (channel === "main") throw new Error("Cannot archive #main.");
    const ch = this.#requireChannel(session, channel);
    if (!ch.archived) {
      Object.assign(ch, { archived: true, archivedAt: nowIso() });
      this.#save(session, "channels.json", session.channels);
      this.emit("channel", { swarmId: session.swarmId, op: "archive", channel: ch });
    }
    return ch;
  }

  addMemberRecord(swarmId, member) {
    const session = this.resolveSwarm(swarmId);
    if (!member || typeof member !== "object") throw new Error("Member descriptor is required.");
    if (member.name !== "coordinator") validateName(member.name);
    if (session.members[member.name]) throw new Error(`Member "@${member.name}" already exists in this swarm.`);
    const ts = member.createdAt || nowIso();
    const record = buildMember(member, normalizeChannels(session, member.channels), ts);
    session.members[record.name] = record;
    session.meta.updatedAt = ts;
    this.#save(session, "members.json", session.members);
    this.#save(session, "meta.json", session.meta);
    this.emit("member", { swarmId: session.swarmId, op: "add", member: record });
    return record;
  }

  updateMember(swarmId, name, patch) {
    const session = this.resolveSwarm(swarmId);
    const member = session.members[name];
    if (!member) throw new Error(`Member "@${name}" not found.`);
    const { name: _ignored, ...next } = patch || {};
    if (next.channels !== undefined) next.channels = normalizeChannels(session, next.channels, { checkArchived: false });
    if (next.ownedPaths !== undefined) next.ownedPaths = Array.isArray(next.ownedPaths) ? [...next.ownedPaths] : [];
    if (next.scopeViolations !== undefined) next.scopeViolations = Array.isArray(next.scopeViolations) ? [...next.scopeViolations] : [];
    if (next.usage) {
      next.usage = { ...defaultUsage(), ...member.usage, ...next.usage };
      if (next.usage.inputTokens > 0 || next.usage.outputTokens > 0 || next.usage.totalTokens > 0) {
        next.usageReported = true;
      }
    }
    Object.assign(member, next);
    this.#save(session, "members.json", session.members);
    this.emit("member", { swarmId: session.swarmId, op: "update", member });
    return member;
  }

  appendPost(swarmId, { agent = "coordinator", channel = "main", replyTo = null, silent = false, text, kind = "post", autoPosted = false, artifacts = [] }) {
    const session = this.resolveSwarm(swarmId);
    if (typeof text !== "string" || !text.trim()) throw new Error("Post text cannot be empty.");

    let resolvedReplyTo = null;
    let resolvedRootSeq = null;
    let chName = stripChannelHash(channel) || "main";

    if (replyTo !== null && replyTo !== undefined) {
      const targetSeq = Number(replyTo);
      if (!Number.isInteger(targetSeq) || targetSeq < 1) throw new Error("replyTo must be a positive integer post seq.");
      const target = session.posts.find((p) => p.seq === targetSeq);
      if (!target) throw new Error(`Cannot reply to missing post #${targetSeq}.`);
      resolvedReplyTo = target.seq;
      resolvedRootSeq = target.rootSeq ?? target.seq;
      chName = target.channel;
    }

    if (this.#requireChannel(session, chName).archived) {
      throw new Error(`Channel "#${chName}" is archived; no more posts allowed.`);
    }

    const mentions = parseMentions(text);
    const seq = ++session.head;
    const ts = nowIso();
    const post = {
      seq,
      ts,
      agent,
      channel: chName,
      replyTo: resolvedReplyTo,
      rootSeq: resolvedRootSeq,
      silent: Boolean(silent),
      text,
      kind,
      autoPosted: Boolean(autoPosted),
      mentions,
      artifacts: Array.isArray(artifacts) ? [...artifacts] : [],
    };
    appendJsonl(path.join(session.dir, "board.jsonl"), post);
    session.posts.push(post);
    const sender = session.members[agent];
    if (sender) {
      Object.assign(sender, { last_post_seq: seq, last_post_time: ts });
      if ((sender.read_seq || 0) >= seq - 1) sender.read_seq = seq;
      this.#save(session, "members.json", session.members);
    }
    const hasMention = mentions.all || mentions.members.length > 0 || mentions.channels.length > 0;
    if (!post.silent && agent === "coordinator" && /^\[done\](?:\s|$)/i.test(text.trim()) && !hasMention) {
      session.meta.doneAt = ts;
    } else if (!post.silent && session.meta.doneAt && kind !== "stall") {
      session.meta.doneAt = null;
    }
    session.meta.updatedAt = ts;
    this.#save(session, "meta.json", session.meta);
    this.emit("post", { swarmId: session.swarmId, post });
    return post;
  }

  getThreadParticipants(sessionOrId, rootSeq) {
    const session = typeof sessionOrId === "string" ? this.resolveSwarm(sessionOrId) : sessionOrId;
    const rSeq = Number(rootSeq);
    const participants = new Set();
    if (!Number.isInteger(rSeq) || rSeq < 1) return participants;

    const addIfLive = (name) => {
      const m = session.members[name];
      if (m && !m.killed) participants.add(m.name);
    };
    const addMentions = (post) => {
      const list = post?.mentions?.members;
      if (!Array.isArray(list) || !list.length) return;
      for (const token of list) {
        addIfLive(token);
        for (const m of Object.values(session.members)) {
          if (!m.killed && m.group && m.group === token) participants.add(m.name);
        }
      }
    };

    for (const p of session.posts) {
      if (p.seq === rSeq || p.rootSeq === rSeq) {
        addIfLive(p.agent);
        addMentions(p);
      }
    }
    return participants;
  }

  getThreadPosts(swarmId, rootSeq) {
    const session = this.resolveSwarm(swarmId);
    const requested = Number(rootSeq);
    if (!Number.isInteger(requested) || requested < 1) {
      throw new Error("rootSeq must be a positive integer.");
    }
    const target = session.posts.find((p) => p.seq === requested);
    if (!target) throw new Error(`Thread root post #${requested} not found.`);
    const actualRootSeq = target.rootSeq ?? target.seq;
    const root = actualRootSeq === target.seq ? target : (session.posts.find((p) => p.seq === actualRootSeq) || target);
    const replies = session.posts.filter((p) => p.rootSeq === root.seq);
    const participants = [...this.getThreadParticipants(session, root.seq)];
    return { root, replies, participants, channel: root.channel };
  }

  getThreadSummaries(swarmId) {
    const session = this.resolveSwarm(swarmId);
    const map = {};
    for (const p of session.posts) {
      if (p.rootSeq == null) continue;
      const key = String(p.rootSeq);
      if (!map[key]) {
        map[key] = {
          rootSeq: p.rootSeq,
          replyCount: 0,
          participants: [],
          lastReplySeq: p.seq,
          lastReplyAt: p.ts,
        };
      }
      const s = map[key];
      s.replyCount++;
      if (p.seq >= s.lastReplySeq) {
        s.lastReplySeq = p.seq;
        s.lastReplyAt = p.ts;
      }
    }
    for (const key of Object.keys(map)) {
      map[key].participants = [...this.getThreadParticipants(session, map[key].rootSeq)];
    }
    return map;
  }

  isPostVisibleTo(sessionOrId, memberName, post) {
    const session = typeof sessionOrId === "string" ? this.resolveSwarm(sessionOrId) : sessionOrId;
    if (memberName === "coordinator" || memberName === "monitor") return true;
    const member = session.members[memberName];
    if (!member) return post.channel === "main";
    if (post.channel === "main" || post.agent === memberName || member.channels.includes(post.channel)) return true;
    const m = post.mentions || { all: false, members: [], channels: [] };
    if (mentionsDirect(m, member)) return true;
    if (m.channels.some((ch) => session.channels[ch] && !session.channels[ch].archived && member.channels.includes(ch))) return true;
    const threadRoot = post.rootSeq ?? post.seq;
    if (threadRoot != null && this.getThreadParticipants(session, threadRoot).has(memberName)) return true;
    return false;
  }

  doesPostWakeMember(sessionOrId, memberOrName, post, { mentionsOnly = true } = {}) {
    const session = typeof sessionOrId === "string" ? this.resolveSwarm(sessionOrId) : sessionOrId;
    const member = typeof memberOrName === "string" ? session.members[memberOrName] : memberOrName;
    if (!member || member.killed || post.agent === member.name || post.silent === true) return false;
    const m = post.mentions || { all: false, members: [], channels: [] };
    const activeChannels = m.channels.filter((ch) => session.channels[ch] && !session.channels[ch].archived);

    // Coordinator is NEVER woken by @#channel, specialty channel posts, or thread replies
    // unless @coordinator or @all is explicitly mentioned (or mentionsOnly is false).
    if (member.role === "coordinator" || member.name === "coordinator") {
      return Boolean(!mentionsOnly || m.all || m.members.includes("coordinator"));
    }

    // Non-collab workers ONLY wake on explicit direct mention (never @all, @#channel, or thread auto-wake).
    if (!member.collab) {
      return mentionsMemberOnly(m, member);
    }

    // Collab workers wake on direct mention, @all, subscribed @#channel, thread participation,
    // subscribed specialty channel posts, or any visible post when mentionsOnly is false.
    if (mentionsDirect(m, member)) return true;
    if (activeChannels.some((ch) => member.channels.includes(ch))) return true;
    if (post.rootSeq != null && this.getThreadParticipants(session, post.rootSeq).has(member.name)) return true;
    if (post.channel !== "main" && member.channels.includes(post.channel)) return true;
    return Boolean(!mentionsOnly && this.isPostVisibleTo(session, member.name, post));
  }

  computeMemberTaskDone(sessionOrId, memberOrName, { queued = false } = {}) {
    const session = typeof sessionOrId === "string" ? this.resolveSwarm(sessionOrId) : sessionOrId;
    const member = typeof memberOrName === "string" ? session?.members?.[memberOrName] : memberOrName;
    if (!session || !member || member.role === "coordinator") return false;
    if (member.killed || member.state === "killed") return true;
    if (member.state === "working" || member.retrying || queued || Boolean(member.queueInfo) || Boolean(member.lastError)) return false;
    if (member.state === "done" || member.state === "completed") return true;

    let lastDoneSeq = 0;
    let lastBlockedSeq = 0;
    for (const p of session.posts) {
      if (p.agent !== member.name || p.silent) continue;
      const text = String(p.text || "");
      if (/\[done\]/i.test(text)) lastDoneSeq = p.seq;
      if (/\[blocked\]/i.test(text)) lastBlockedSeq = p.seq;
    }

    const hasWakeAfter = (seq) => session.posts.some((p) => {
      if (p.seq <= seq || p.agent === member.name || p.agent === "monitor" || p.silent || p.kind === "stall") return false;
      if (p.agent === "coordinator" && /^\[done\](?:\s|$)/i.test(String(p.text || "").trim())) return false;
      return this.doesPostWakeMember(session, member, p, { mentionsOnly: true });
    });

    if (lastDoneSeq > 0 && lastDoneSeq > lastBlockedSeq && !hasWakeAfter(lastDoneSeq)) return true;
    if ((member.pure || member.collab === false) && (member.turns || 0) >= 1 && lastBlockedSeq <= lastDoneSeq) {
      return !hasWakeAfter(member.last_post_seq || member.read_seq || 0);
    }
    if (Boolean(session.meta?.doneAt) && (member.turns || 0) >= 1 && lastBlockedSeq <= lastDoneSeq) return true;
    return false;
  }

  readPosts(swarmId, { viewer = "coordinator", since, seqs, limit = 20, channel, threadRoot, topLevelOnly = false } = {}) {
    const session = this.resolveSwarm(swarmId);
    const chFilter = channel && channel !== "*" ? stripChannelHash(channel) : channel;
    if (chFilter && chFilter !== "*") this.#requireChannel(session, chFilter);
    const hasThreadRoot = threadRoot !== undefined && threadRoot !== null;
    const rootNum = hasThreadRoot ? Number(threadRoot) : null;
    if (hasThreadRoot && (!Number.isInteger(rootNum) || rootNum < 1)) {
      throw new Error("threadRoot must be a positive integer.");
    }
    const cap = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 20));
    const inScope = (p) => {
      if (hasThreadRoot && p.seq !== rootNum && p.rootSeq !== rootNum) return false;
      if (topLevelOnly && p.rootSeq != null) return false;
      if (chFilter === "*") return true;
      if (chFilter) return p.channel === chFilter;
      return this.isPostVisibleTo(session, viewer, p);
    };

    let messages, hasMore = false;
    if (Array.isArray(seqs) && seqs.length > 0) {
      const wanted = new Set(seqs.map(Number).filter((n) => Number.isInteger(n) && n > 0));
      messages = session.posts.filter((p) => {
        if (!wanted.has(p.seq)) return false;
        if (hasThreadRoot && p.seq !== rootNum && p.rootSeq !== rootNum) return false;
        if (topLevelOnly && p.rootSeq != null) return false;
        if (chFilter && chFilter !== "*" && p.channel !== chFilter) return false;
        return true;
      });
    } else {
      const hasSince = since !== undefined && since !== null, after = hasSince ? Number(since) : -1;
      if (hasSince && (!Number.isInteger(after) || after < 0)) throw new Error("since must be a non-negative integer.");
      const filtered = session.posts.filter((p) => (!hasSince || p.seq > after) && inScope(p));
      hasMore = filtered.length > cap;
      messages = hasSince ? filtered.slice(0, cap) : filtered.slice(-cap);
    }

    const isUnfiltered = !(Array.isArray(seqs) && seqs.length) && (!chFilter || chFilter === "*") && !hasThreadRoot && !topLevelOnly;
    const reader = session.members[viewer];
    if (isUnfiltered && reader && messages.length && messages[messages.length - 1].seq > (reader.read_seq || 0)) {
      reader.read_seq = messages[messages.length - 1].seq;
      this.#save(session, "members.json", session.members);
    }
    return { swarmId: session.swarmId, head: session.head, messages, hasMore };
  }

  getStatusTable(swarmId) {
    const session = this.resolveSwarm(swarmId);
    const all = Object.values(session.members);
    const live = all.filter((m) => !m.killed)
      .sort((a, b) => (a.role === "coordinator" ? -1 : b.role === "coordinator" ? 1 : (a.createdAt || "").localeCompare(b.createdAt || "")));
    return {
      swarmId: session.swarmId, title: session.meta.title, head: session.head, doneAt: session.meta.doneAt,
      killedCount: all.length - live.length, channels: this.listChannels(session.swarmId),
      members: live.map(({ threadId: _t, threadPendingDelete: _p, killed: _k, killedAt: _ka, ...m }) => ({
        ...m,
        channels: [...m.channels],
        ownedPaths: Array.isArray(m.ownedPaths) ? [...m.ownedPaths] : [],
        scopeViolations: Array.isArray(m.scopeViolations) ? [...m.scopeViolations] : [],
        queueInfo: m.queueInfo ? { ...m.queueInfo } : null,
        parked_on: m.parked_on ? { ...m.parked_on } : null,
      })),
    };
  }

  loadPlan(swarmId) {
    const session = this.resolveSwarm(swarmId), isObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
    const raw = readJsonSafe(session.meta.planPath || path.join(session.dir, "plan.json"));
    if (!isObj(raw)) return null;
    const g = raw.goal;
    const goal = typeof g === "string" && g.trim() ? { title: g.trim(), line: "" }
      : isObj(g) && typeof g.title === "string" && g.title.trim() ? { title: g.title.trim(), line: typeof g.line === "string" ? g.line.trim() : "" } : null;
    if (!goal || !isObj(raw.tasks) || !Array.isArray(raw.threads)) return null;
    if (raw.threads.some((t) => !isObj(t) || typeof t.title !== "string" || !Array.isArray(t.tasks))) return null;
    return {
      goal, tasks: Object.fromEntries(Object.entries(raw.tasks).filter(([, v]) => typeof v === "string")),
      threads: raw.threads.map((t, i) => ({ id: typeof t.id === "string" ? t.id : `thread-${i + 1}`, title: t.title, goal: typeof t.goal === "string" ? t.goal : "", tasks: t.tasks.filter((x) => typeof x === "string") })),
    };
  }

  savePlan(swarmId, rawPlan) {
    const session = this.resolveSwarm(swarmId);
    const isObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
    if (!isObj(rawPlan)) throw new Error("Invalid plan payload: expected an object.");

    let goal;
    if (rawPlan.goal == null) {
      goal = { title: session.meta.title || "Swarm²", line: "" };
    } else if (typeof rawPlan.goal === "string" && rawPlan.goal.trim()) {
      goal = { title: rawPlan.goal.trim(), line: "" };
    } else if (isObj(rawPlan.goal) && typeof rawPlan.goal.title === "string" && rawPlan.goal.title.trim()) {
      goal = {
        title: rawPlan.goal.title.trim(),
        line: typeof rawPlan.goal.line === "string" ? rawPlan.goal.line.trim() : "",
      };
    } else {
      throw new Error("Invalid plan.goal: expected { title, line? } or non-empty string.");
    }

    let tasks = {};
    if (rawPlan.tasks !== undefined && rawPlan.tasks !== null) {
      if (!isObj(rawPlan.tasks)) {
        throw new Error("Invalid plan.tasks: expected an object mapping worker names to short descriptions.");
      }
      for (const [k, v] of Object.entries(rawPlan.tasks)) {
        if (typeof v === "string" && v.trim()) tasks[k] = v.trim();
      }
    }

    if (!Array.isArray(rawPlan.threads)) {
      throw new Error("Invalid plan.threads: expected an array of 0-6 outcome-based thread groups.");
    }
    if (rawPlan.threads.length > 6) {
      throw new Error(`Invalid plan.threads: at most 6 threads allowed (got ${rawPlan.threads.length}).`);
    }
    const threads = rawPlan.threads.map((t, i) => {
      if (!isObj(t) || typeof t.title !== "string" || !t.title.trim() || !Array.isArray(t.tasks)) {
        throw new Error(`Invalid plan.threads[${i}]: expected { id?, title, goal?, tasks: string[] }.`);
      }
      return {
        id: typeof t.id === "string" && t.id.trim() ? t.id.trim() : `thread-${i + 1}`,
        title: t.title.trim(),
        goal: typeof t.goal === "string" ? t.goal.trim() : "",
        tasks: t.tasks.map((x) => String(x).trim()).filter(Boolean),
      };
    });

    const normalized = { goal, tasks, threads };
    const planFile = session.meta.planPath || path.join(session.dir, "plan.json");
    writeJsonAtomic(planFile, normalized);
    session.meta.updatedAt = nowIso();
    this.#save(session, "meta.json", session.meta);
    this.emit("plan", { swarmId: session.swarmId, plan: normalized });
    return normalized;
  }

  findWorkerPlanThread(swarmId, memberName, group = null) {
    const plan = this.loadPlan(swarmId);
    if (!plan || !Array.isArray(plan.threads)) return null;
    for (const t of plan.threads) {
      if (t.tasks.includes(memberName) || (group && (t.tasks.includes(group) || t.id === group))) {
        return t;
      }
    }
    return null;
  }

  assignWorkersToPlanThread(swarmId, { thread, workers = [], taskSummaries = {} } = {}) {
    const session = this.resolveSwarm(swarmId);
    const existing = this.loadPlan(swarmId);
    const goal = existing ? { ...existing.goal } : { title: session.meta.title || "Swarm²", line: "" };
    const tasks = existing ? { ...existing.tasks } : {};
    const threads = existing ? existing.threads.map((t) => ({ ...t, tasks: [...t.tasks] })) : [];

    let tasksUpdated = false;
    if (taskSummaries && typeof taskSummaries === "object") {
      for (const [k, v] of Object.entries(taskSummaries)) {
        if (typeof v === "string" && v.trim()) {
          tasks[k] = v.trim();
          tasksUpdated = true;
        }
      }
    }

    const cleanWorkers = [...new Set((Array.isArray(workers) ? workers : []).map((w) => String(w || "").trim()).filter(Boolean))];
    const rawThread = typeof thread === "string" ? thread.trim() : "";
    if (!rawThread) {
      const plan = (existing || tasksUpdated) ? this.savePlan(swarmId, { goal, tasks, threads }) : null;
      return { plan, assigned: false, threadId: null, warning: null };
    }

    const needle = rawThread.toLowerCase();
    let target = threads.find((t) => t.id.toLowerCase() === needle || t.title.toLowerCase() === needle) || null;
    if (target) {
      for (const w of cleanWorkers) {
        if (!target.tasks.includes(w)) target.tasks.push(w);
      }
    } else if (threads.length < 6) {
      const usedIds = new Set(threads.map((t) => t.id.toLowerCase()));
      let baseSlug = rawThread.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
      if (!baseSlug) baseSlug = "thread";
      let slug = baseSlug;
      let idx = 2;
      while (usedIds.has(slug.toLowerCase())) {
        const suffix = `-${idx++}`;
        slug = `${baseSlug.slice(0, Math.max(1, 32 - suffix.length))}${suffix}`;
      }
      target = { id: slug, title: rawThread, goal: "", tasks: cleanWorkers };
      threads.push(target);
    } else {
      const plan = existing ? this.savePlan(swarmId, { goal, tasks, threads }) : null;
      return {
        plan,
        assigned: false,
        threadId: null,
        warning: 'plan.json already has 6 threads; newly spawned worker(s) stay in "其他" until reorganized via swarm2_session({ action: "plan", ... }).',
      };
    }

    const plan = this.savePlan(swarmId, { goal, tasks, threads });
    return { plan, assigned: true, threadId: target.id, warning: null };
  }

  transcriptFilePath(swarmId, workerName) {
    const session = this.resolveSwarm(swarmId);
    if (workerName !== "coordinator" && !NAME_RE.test(workerName)) throw new Error(`Invalid transcript worker name "${workerName}".`);
    return path.join(session.dir, "transcripts", `${workerName}.jsonl`);
  }

  appendTranscript(swarmId, workerName, entry) {
    const session = this.resolveSwarm(swarmId), filePath = this.transcriptFilePath(swarmId, workerName);
    const body = entry && typeof entry === "object" ? entry : { text: String(entry ?? "") };
    const record = { ...body, ts: body.ts || nowIso() };
    appendJsonl(filePath, record);
    const cache = session.transcripts.get(workerName);
    if (!cache) session.transcripts.set(workerName, readJsonlTailMaybeGz(filePath).slice(-TRANSCRIPT_CACHE_MAX));
    else { cache.push(record); if (cache.length > TRANSCRIPT_CACHE_MAX) cache.splice(0, cache.length - TRANSCRIPT_CACHE_MAX); }
    this.emit("transcript", { swarmId: session.swarmId, workerName, entry: record });
    return record;
  }

  readTranscript(swarmId, workerName, limit = 120) {
    const session = this.resolveSwarm(swarmId), filePath = this.transcriptFilePath(swarmId, workerName);
    const cap = Math.max(1, Math.min(500, Number.isInteger(limit) ? limit : 120));
    const cache = session.transcripts.get(workerName);
    if (cache && (cap <= TRANSCRIPT_CACHE_MAX || cache.length < TRANSCRIPT_CACHE_MAX)) return cache.slice(-cap);
    const loaded = readJsonlTailMaybeGz(filePath);
    session.transcripts.set(workerName, loaded.slice(-TRANSCRIPT_CACHE_MAX));
    return loaded.slice(-cap);
  }
}
