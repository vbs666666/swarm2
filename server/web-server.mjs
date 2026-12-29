import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { isPidAlive } from "./slot-lock.mjs";

export const WEB_ALLOWED_TOOLS = new Set([
  "app_get_state",
  "app_read_worker",
  "app_read_thread",
  "app_read_artifact",
  "app_post_message",
  "app_create_channel",
  "app_worker_action",
  "app_spawn_worker",
  "app_update_worker",
  "app_init_swarm",
  "app_update_swarm_config",
  "app_get_harnesses",
  "app_save_harness",
  "app_save_policy",
  "app_set_concurrency",
  "app_set_tier",
  "app_delete_swarm",
  "app_get_rules",
  "app_save_rules",
  "app_export_svg",
]);

const MAX_BODY_BYTES = 12 * 1024 * 1024;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function webUiFilePath(dataDir) {
  return path.join(path.resolve(dataDir), "web-ui.json");
}

export function readLiveWebUi(dataDir) {
  if (!dataDir) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(webUiFilePath(dataDir), "utf8"));
    if (raw && Number.isInteger(raw.pid) && isPidAlive(raw.pid) && typeof raw.url === "string" && raw.url.startsWith("http://127.0.0.1:")) {
      return raw;
    }
  } catch {}
  return null;
}

function isAllowedOrigin(origin) {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Payload too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

export class WebDashboardServer {
  constructor({ runtime, executeTool, loadDashboardHtml, port = 0, dataDir = null }) {
    this.runtime = runtime;
    this.executeTool = executeTool;
    this.loadDashboardHtml = loadDashboardHtml;
    this.requestedPort = Number.isInteger(Number(port)) && Number(port) >= 0 ? Number(port) : 0;
    this.dataDir = dataDir || runtime.dataDir;
    this.token = crypto.randomBytes(24).toString("hex");
    this.server = null;
    this.port = null;
    this.url = null;
    this._starting = null;
  }

  async ensureStarted() {
    if (this.server && this.url) return { url: this.url, port: this.port, token: this.token };
    if (this._starting) return this._starting;
    this._starting = this.#start().finally(() => { this._starting = null; });
    return this._starting;
  }

  async #start() {
    const server = http.createServer((req, res) => {
      void this.#handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, err?.status || 500, { ok: false, error: err?.message || String(err) });
        }
      });
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    this.server = server;
    this.port = addr && typeof addr === "object" ? addr.port : this.requestedPort;
    this.url = `http://127.0.0.1:${this.port}/`;
    server.unref?.();

    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(
        webUiFilePath(this.dataDir),
        JSON.stringify({ pid: process.pid, port: this.port, url: this.url, startedAt: new Date().toISOString() }, null, 2) + "\n",
        { encoding: "utf8", mode: 0o600 }
      );
    } catch {}

    return { url: this.url, port: this.port, token: this.token };
  }

  async #handleRequest(req, res) {
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) {
      return sendJson(res, 403, { ok: false, error: "Forbidden cross-origin request." });
    }
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = reqUrl.pathname;

    if (req.method === "GET" && pathname === "/api/health") {
      return sendJson(res, 200, { ok: true, pid: process.pid, port: this.port, dataDir: this.dataDir });
    }

    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const html = this.loadDashboardHtml();
      const bootScript = `<script>window.__SWARM2_WEB__=${JSON.stringify({ token: this.token, mode: "web", dataDir: this.dataDir })};</script>`;
      const injected = html.includes("</head>") ? html.replace("</head>", `${bootScript}\n</head>`) : `${bootScript}\n${html}`;
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(injected);
      return;
    }

    if (req.method === "POST" && pathname === "/api/tool") {
      const supplied = String(req.headers["x-swarm2-token"] || "");
      const a = Buffer.from(supplied, "utf8");
      const b = Buffer.from(this.token, "utf8");
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return sendJson(res, 401, { ok: false, error: "Unauthorized: invalid X-Swarm2-Token." });
      }
      const body = await readJsonBody(req);
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      const args = body?.arguments && typeof body.arguments === "object" ? body.arguments : {};
      if (!WEB_ALLOWED_TOOLS.has(name)) {
        return sendJson(res, 403, { ok: false, error: `Tool "${name}" is not allowed over the Web UI API.` });
      }
      try {
        const raw = await this.executeTool(this.runtime, name, args, {});
        const text = typeof raw === "string" ? raw : (raw?.text || "");
        const structuredContent = raw && typeof raw === "object" ? (raw.structuredContent ?? null) : null;
        return sendJson(res, 200, { ok: true, text, structuredContent });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
      }
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  }

  async close() {
    const srv = this.server;
    this.server = null;
    this.port = null;
    this.url = null;
    if (this.dataDir) {
      try {
        const file = webUiFilePath(this.dataDir);
        const cur = JSON.parse(fs.readFileSync(file, "utf8"));
        if (cur?.pid === process.pid) fs.unlinkSync(file);
      } catch {}
    }
    if (srv) {
      await new Promise((resolve) => {
        try { srv.close(() => resolve()); } catch { resolve(); }
      });
    }
  }
}
