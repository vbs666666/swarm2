import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ARTIFACT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
export const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024; // 2 MiB per shared artifact

function extForMime(mimeType = "") {
  const m = String(mimeType).toLowerCase();
  if (m.includes("json")) return "json";
  if (m.includes("markdown") || m.includes("md")) return "md";
  if (m.includes("html")) return "html";
  if (m.includes("csv")) return "csv";
  if (m.includes("diff") || m.includes("patch")) return "patch";
  return "txt";
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, "utf8")) : fallback;
  } catch {
    return fallback;
  }
}

function makePreview(text, maxChars = 240) {
  const compact = String(text || "").replace(/\r\n/g, "\n").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars).trimEnd()}…`;
}

export class ArtifactStore {
  constructor(boardStore) {
    this.board = boardStore;
  }

  #dirFor(swarmId) {
    const session = this.board.resolveSwarm(swarmId);
    return path.join(session.dir, "artifacts");
  }

  #indexPath(swarmId) {
    return path.join(this.#dirFor(swarmId), "index.json");
  }

  #readIndex(swarmId) {
    const idx = readJsonSafe(this.#indexPath(swarmId), { schemaVersion: 1, items: [] });
    return Array.isArray(idx?.items) ? idx.items : [];
  }

  put(swarmId, { id = null, title, content, author = "coordinator", mimeType = "text/markdown", channel = "main", seq = null, autoSpill = false } = {}) {
    if (typeof content !== "string") throw new Error("Artifact content must be a string.");
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_ARTIFACT_BYTES) {
      throw new Error(`Artifact exceeds ${MAX_ARTIFACT_BYTES} bytes (${bytes} bytes).`);
    }
    const dir = this.#dirFor(swarmId);
    fs.mkdirSync(dir, { recursive: true });
    const items = this.#readIndex(swarmId);

    const artId = id && ARTIFACT_ID_RE.test(String(id))
      ? String(id).toLowerCase()
      : `art-${crypto.randomBytes(4).toString("hex")}`;
    const ext = extForMime(mimeType);
    const fileName = `${artId}.${ext}`;
    const filePath = path.join(dir, fileName);
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, filePath);

    const lines = content ? content.replace(/\r\n/g, "\n").split("\n").length : 0;
    const now = new Date().toISOString();
    const record = {
      id: artId,
      uri: `artifact://${artId}`,
      title: (typeof title === "string" && title.trim()) ? title.trim().slice(0, 140) : artId,
      author,
      mimeType,
      fileName,
      bytes,
      lines,
      channel: channel || "main",
      seq: Number.isInteger(seq) ? seq : null,
      autoSpill: Boolean(autoSpill),
      preview: makePreview(content, 240),
      createdAt: now,
      updatedAt: now,
    };

    const existingIdx = items.findIndex((x) => x.id === artId);
    if (existingIdx >= 0) {
      record.createdAt = items[existingIdx].createdAt || now;
      items[existingIdx] = record;
    } else {
      items.push(record);
    }
    writeJsonAtomic(this.#indexPath(swarmId), { schemaVersion: 1, items });
    return record;
  }

  get(swarmId, id, { maxChars = 0 } = {}) {
    const cleanId = String(id || "").replace(/^artifact:\/\//i, "").trim().toLowerCase();
    if (!ARTIFACT_ID_RE.test(cleanId)) throw new Error(`Invalid artifact id "${id}".`);
    const dir = this.#dirFor(swarmId);
    const items = this.#readIndex(swarmId);
    const meta = items.find((x) => x.id === cleanId);
    if (!meta) throw new Error(`Artifact "${cleanId}" not found.`);
    const filePath = path.join(dir, path.basename(meta.fileName));
    if (!fs.existsSync(filePath)) throw new Error(`Artifact file missing for "${cleanId}".`);
    const full = fs.readFileSync(filePath, "utf8");
    const cap = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 0;
    const truncated = cap > 0 && full.length > cap;
    return {
      ...meta,
      content: truncated ? full.slice(0, cap) : full,
      truncated,
      totalChars: full.length,
    };
  }

  list(swarmId) {
    return this.#readIndex(swarmId)
      .slice()
      .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  }
}
