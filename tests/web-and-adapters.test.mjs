import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AppServerClient } from "../server/engines/codex-driver.mjs";
import { installHost, removeTomlMcpSection, uninstallHost, upsertTomlMcpSection } from "../server/host-adapters.mjs";
import { executeTool, loadDashboardHtml } from "../server/mcp-server.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";
import { readLiveWebUi, WebDashboardServer } from "../server/web-server.mjs";

const MOCK_APP_SERVER = path.resolve(import.meta.dirname, "mock-app-server.mjs");
const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");

function makeTempDir(t, prefix = "swarm2-web-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("1. WebDashboardServer serves injected HTML, enforces token/Origin/allowlist, and handles API calls", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });

  const rt = new SwarmRuntime(dataDir, { appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }) });
  const web = new WebDashboardServer({ runtime: rt, executeTool, loadDashboardHtml, port: 0, dataDir });
  const info = await web.ensureStarted();
  t.after(async () => {
    await web.close();
    await rt.close();
  });

  assert.ok(readLiveWebUi(dataDir)?.url === info.url, "web-ui.json should record live URL");

  const health = await fetch(`${info.url}api/health`).then((r) => r.json());
  assert.equal(health.ok, true);

  const html = await fetch(info.url).then((r) => r.text());
  assert.ok(html.includes("window.__SWARM2_WEB__"), "HTML must inject __SWARM2_WEB__ bootstrap");

  // Missing token -> 401
  const noTok = await fetch(`${info.url}api/tool`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "app_get_state", arguments: {} }),
  });
  assert.equal(noTok.status, 401);

  // Cross-origin -> 403
  const cross = await fetch(`${info.url}api/tool`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Origin": "https://evil.example", "X-Swarm2-Token": info.token },
    body: JSON.stringify({ name: "app_get_state", arguments: {} }),
  });
  assert.equal(cross.status, 403);

  // Disallowed tool -> 403
  const banned = await fetch(`${info.url}api/tool`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Swarm2-Token": info.token },
    body: JSON.stringify({ name: "swarm2_spawn", arguments: { name: "x", brief: "y" } }),
  });
  assert.equal(banned.status, 403);

  // Create swarm via Web API and verify fallbackLatest returns it
  const initResp = await fetch(`${info.url}api/tool`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Swarm2-Token": info.token },
    body: JSON.stringify({ name: "app_init_swarm", arguments: { title: "Web Swarm", cwd: workDir, defaultEngine: "claude" } }),
  }).then((r) => r.json());
  assert.equal(initResp.ok, true);
  assert.equal(initResp.structuredContent.defaultEngine, "claude");

  const stateResp = await fetch(`${info.url}api/tool`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Swarm2-Token": info.token },
    body: JSON.stringify({ name: "app_get_state", arguments: { fallbackLatest: true } }),
  }).then((r) => r.json());
  assert.equal(stateResp.ok, true);
  assert.equal(stateResp.structuredContent.selectionSource, "latest_web");
  assert.equal(stateResp.structuredContent.currentSwarm.meta.swarmId, initResp.structuredContent.swarmId);

  // Non-Antigravity MCP host gets webUrl + latest swarm; Antigravity MCP host stays unbound
  const nonAg = await executeTool(rt, "swarm2_dashboard", {}, { clientSupportsMcpApps: false, ensureWebUi: () => info });
  assert.ok(nonAg.structuredContent.webUrl?.startsWith(info.url));
  assert.equal(nonAg.structuredContent.selectionSource, "latest_web");
  assert.equal(nonAg.structuredContent.currentSwarm?.meta?.swarmId, initResp.structuredContent.swarmId);
  assert.ok(nonAg.text.includes("Web Dashboard:"));

  const ag = await executeTool(rt, "swarm2_dashboard", {}, { clientSupportsMcpApps: true, ensureWebUi: () => { throw new Error("should not call"); } });
  assert.equal(ag.structuredContent.webUrl, undefined);
  assert.equal(ag.structuredContent.currentSwarm, null);
  assert.equal(ag.structuredContent.selectionSource, "unbound");
});

test("2. Host adapters install/uninstall cleanly across Claude, Codex TOML, Cursor, Windsurf, Gemini, and OpenCode", (t) => {
  const home = makeTempDir(t, "swarm2-home-");
  const proj = path.join(home, "proj");
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".codex", "config.toml"),
    `# User comment preserved\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "echo"\nargs = ["hi"]\n`,
    "utf8"
  );

  for (const host of ["claude", "codex", "cursor", "windsurf", "gemini", "opencode"]) {
    const res = installHost(host, { scope: "user", cwd: proj, pluginRoot: PLUGIN_ROOT, homeDir: home });
    assert.equal(res.status, "installed", `${host} should install`);
    assert.ok(fs.existsSync(res.configPath), `${host} config must exist`);
  }

  // Codex TOML must preserve comments & other server
  const toml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  assert.ok(toml.includes("# User comment preserved"));
  assert.ok(toml.includes("[mcp_servers.other]"));
  assert.ok(toml.includes("[mcp_servers.swarm2]"));

  // Idempotent update does not duplicate section
  const toml2 = upsertTomlMcpSection(toml, "swarm2", { command: "node", args: ["/new/path/mcp-server.mjs"] });
  assert.equal((toml2.match(/\[mcp_servers\.swarm2\]/g) || []).length, 1);
  const removed = removeTomlMcpSection(toml2, "swarm2");
  assert.equal(removed.changed, true);
  assert.ok(removed.text.includes("[mcp_servers.other]"));
  assert.ok(!removed.text.includes("[mcp_servers.swarm2]"));

  // Claude skill copied
  assert.ok(fs.existsSync(path.join(home, ".claude", "skills", "swarm2", "SKILL.md")));

  // OpenCode uses mcp.servers.swarm2 with command array
  const oc = JSON.parse(fs.readFileSync(path.join(home, ".config", "opencode", "opencode.json"), "utf8"));
  assert.equal(oc.mcp.servers.swarm2.type, "local");
  assert.ok(Array.isArray(oc.mcp.servers.swarm2.command));

  // Uninstall removes cleanly
  for (const host of ["claude", "codex", "cursor", "windsurf", "gemini", "opencode"]) {
    const u = uninstallHost(host, { scope: "user", cwd: proj, homeDir: home });
    assert.equal(u.status, "removed", `${host} should uninstall`);
  }
});

async function listToolsForClient(dataDir, clientInfo, capabilities = {}) {
  const serverPath = path.join(PLUGIN_ROOT, "server", "mcp-server.mjs");
  const child = spawn(process.execPath, [serverPath, "--data-dir", dataDir], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const pending = new Map();
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  const call = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 5000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  try {
    await call(1, "initialize", { protocolVersion: "2025-03-26", capabilities, clientInfo });
    const res = await call(2, "tools/list", {});
    return res.result.tools;
  } finally {
    child.stdin.end();
    await new Promise((r) => child.once("close", r));
  }
}

test("3. MCP tools/list exposes only 12 swarm2_* tools to non-Antigravity hosts and includes app_* for Antigravity", async (t) => {
  const dataDir = makeTempDir(t, "swarm2-mcp-tools-");
  const claudeTools = await listToolsForClient(dataDir, { name: "claude-code", version: "1.0.0" });
  assert.equal(claudeTools.length, 12);
  assert.ok(claudeTools.every((tool) => tool.name.startsWith("swarm2_")));
  assert.ok(claudeTools.every((tool) => !tool.name.startsWith("app_")));

  const agTools = await listToolsForClient(dataDir, { name: "Antigravity", version: "1.0.0" });
  assert.ok(agTools.length > 12);
  assert.ok(agTools.some((tool) => tool.name.startsWith("app_")));
});
