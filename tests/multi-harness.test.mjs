import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AppServerClient } from "../server/engines/codex-driver.mjs";
import { BoardStore } from "../server/board.mjs";
import { executeTool } from "../server/mcp-server.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";

const MOCK_APP_SERVER = path.resolve(import.meta.dirname, "mock-app-server.mjs");
const MOCK_DSH = path.resolve(import.meta.dirname, "mock-dsh.mjs");
const MOCK_CLAUDE = path.resolve(import.meta.dirname, "mock-claude.mjs");
const MOCK_GEMINI = path.resolve(import.meta.dirname, "mock-gemini.mjs");
const MOCK_OPENCODE = path.resolve(import.meta.dirname, "mock-opencode.mjs");

function makeTempDir(t, prefix = "swarm2-mh-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeWrapper(dir, name, scriptPath) {
  fs.mkdirSync(dir, { recursive: true });
  const wrapper = path.join(dir, name);
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  return wrapper;
}

async function waitFor(fn, timeoutMs = 12_000, stepMs = 30) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

test("1. Multi-harness execution: Claude (with spawn_helper + scopeViolations), Gemini, and OpenCode drivers", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(workDir, { recursive: true });

  const claudeLog = path.join(dir, "claude.log");
  const gemLog = path.join(dir, "gemini.log");
  const ocLog = path.join(dir, "opencode.log");
  process.env.MOCK_CLAUDE_LOG = claudeLog;
  process.env.MOCK_GEMINI_LOG = gemLog;
  process.env.MOCK_OPENCODE_LOG = ocLog;
  t.after(() => {
    delete process.env.MOCK_CLAUDE_LOG;
    delete process.env.MOCK_GEMINI_LOG;
    delete process.env.MOCK_OPENCODE_LOG;
  });

  const rt = new SwarmRuntime(dataDir, {
    appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }),
    dshBin: makeWrapper(binDir, "dsh-mock", MOCK_DSH),
    claudeBin: makeWrapper(binDir, "claude-mock", MOCK_CLAUDE),
    geminiBin: makeWrapper(binDir, "gemini-mock", MOCK_GEMINI),
    opencodeBin: makeWrapper(binDir, "opencode-mock", MOCK_OPENCODE),
  });
  t.after(async () => { await rt.close(); });

  const meta = rt.setTitle({ title: "Multi-Harness Test", cwd: workDir, contextId: "ctx-mh" });
  const sid = meta.swarmId;

  const helperSpec = JSON.stringify({
    name: "sub-dsh",
    engine: "dsh",
    sandbox: "workspace-write",
    ownedPaths: ["src/api/helper.js"],
    brief: "Write helper [[REPLY:helper ok]]",
  });

  rt.spawnWorkers(sid, "coordinator", {
    name: "claude-lead",
    engine: "claude",
    model: "opus",
    sandbox: "workspace-write",
    ownedPaths: ["src/api"],
    collab: true,
    canSpawn: true,
    brief: `Lead [[EDIT:outside/bad.js=boom]] [[SPAWN_HELPER:${helperSpec}]] [[REPLY:claude ok]]`,
  });

  rt.spawnWorkers(sid, "coordinator", {
    name: "gem-worker",
    engine: "gemini",
    model: "gemini-2.5-flash",
    sandbox: "read-only",
    collab: true,
    brief: "Check [[REPLY:gemini ok]]",
  });

  rt.spawnWorkers(sid, "coordinator", {
    name: "oc-worker",
    engine: "opencode",
    model: "openai/gpt-5",
    sandbox: "workspace-write",
    ownedPaths: ["docs"],
    collab: true,
    brief: "Docs [[REPLY:opencode ok]]",
  });

  await waitFor(() => {
    const ms = rt.board.resolveSwarm(sid).members;
    return ["claude-lead", "sub-dsh", "gem-worker", "oc-worker"].every((n) => ms[n] && ms[n].turns >= 1 && ms[n].state === "waiting");
  });

  const s = rt.board.resolveSwarm(sid);
  assert.equal(s.members["claude-lead"].engine, "claude");
  assert.equal(s.members["claude-lead"].resolvedModel, "opus");
  assert.ok(s.members["claude-lead"].scopeViolations.length >= 1, "Claude Edit outside ownedPaths must record scopeViolation");
  assert.equal(s.members["sub-dsh"].engine, "dsh");
  assert.equal(s.members["sub-dsh"].addedBy, "claude-lead");
  assert.equal(s.members["gem-worker"].engine, "gemini");
  assert.equal(s.members["oc-worker"].engine, "opencode");

  // Reloading BoardStore must preserve non-codex/dsh engines without coercing them to codex
  const reloaded = new BoardStore(dataDir, { normalizeOnLoad: false });
  assert.equal(reloaded.resolveSwarm(sid).members["claude-lead"].engine, "claude");
  assert.equal(reloaded.resolveSwarm(sid).members["gem-worker"].engine, "gemini");
  assert.equal(reloaded.resolveSwarm(sid).members["oc-worker"].engine, "opencode");

  const cLines = fs.readFileSync(claudeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(cLines[0].mcpEnv.SWARM2_CAN_SPAWN, "1");
  assert.equal(cLines[0].permissionMode, "acceptEdits");
  const gLines = fs.readFileSync(gemLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(gLines[0].approvalMode, "plan");
  assert.ok(gLines[0].settingsPath, "Gemini collab worker should receive GEMINI_CLI_SYSTEM_SETTINGS_PATH");
  const oLines = fs.readFileSync(ocLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(oLines[0].configContent?.mcp?.servers?.swarm2, "OpenCode collab worker should receive OPENCODE_CONFIG_CONTENT MCP server");
});

test("2. Custom CLI harness registration, execution, and deletion", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });

  const customScript = path.join(dir, "custom-agent.mjs");
  fs.writeFileSync(customScript, `#!/usr/bin/env node
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const p = Buffer.concat(chunks).toString("utf8");
console.log("CUSTOM_OK:" + (process.argv.includes("--model") ? process.argv[process.argv.indexOf("--model")+1] : "none") + ":" + p.includes("ping"));
`, { mode: 0o755 });

  const rt = new SwarmRuntime(dataDir, { appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }) });
  t.after(async () => { await rt.close(); });

  const added = await executeTool(rt, "app_save_harness", {
    action: "add_custom",
    spec: {
      id: "my-cli",
      label: "My Custom CLI",
      bin: customScript,
      promptMode: "stdin",
      outputMode: "text",
      modelFlag: "--model",
      models: ["my-m1"],
      defaultModel: "my-m1",
    },
  });
  assert.equal(added.structuredContent.harness.id, "my-cli");

  const meta = rt.setTitle({ title: "Custom Harness", cwd: workDir, contextId: "ctx-cust" });
  const sid = meta.swarmId;
  rt.spawnWorkers(sid, "coordinator", {
    name: "cust-w",
    engine: "my-cli",
    collab: false,
    brief: "ping custom harness",
  });
  await waitFor(() => {
    const m = rt.board.resolveSwarm(sid).members["cust-w"];
    return m.turns >= 1 && m.state === "waiting";
  });

  const post = rt.board.resolveSwarm(sid).posts.find((p) => p.agent === "cust-w");
  assert.ok(post?.text?.includes("CUSTOM_OK:my-m1:true"), `Expected custom output, got: ${post?.text}`);

  const del = await executeTool(rt, "app_save_harness", { action: "delete_custom", id: "my-cli" });
  assert.equal(del.structuredContent.deleted, "my-cli");
});

test("3. Worker config hot-update (harness/model/permissions/channels) and permission policy guardrails", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });

  const rt = new SwarmRuntime(dataDir, {
    appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }),
    dshBin: makeWrapper(path.join(dir, "bin"), "dsh-mock", MOCK_DSH),
    claudeBin: makeWrapper(path.join(dir, "bin"), "claude-mock", MOCK_CLAUDE),
  });
  t.after(async () => { await rt.close(); });

  const meta = rt.setTitle({ title: "Policy & Config", cwd: workDir, contextId: "ctx-pol" });
  const sid = meta.swarmId;
  rt.board.createChannel(sid, { channel: "api", topic: "API work" });

  // Save restrictive swarm policy
  await executeTool(rt, "app_save_policy", {
    scope: "swarm",
    swarmId: sid,
    policy: {
      defaultSandbox: "read-only",
      maxSandbox: "workspace-write",
      allowNetwork: false,
      allowCanSpawn: false,
      allowWorktree: false,
      allowedEngines: ["claude", "dsh"],
      protectedPaths: ["secrets", ".github/workflows"],
    },
  });

  // Violations must throw
  assert.throws(() => rt.spawnWorkers(sid, "coordinator", { name: "w1", engine: "codex", brief: "no" }), /allowedEngines/i);
  assert.throws(() => rt.spawnWorkers(sid, "coordinator", { name: "w2", engine: "claude", sandbox: "danger-full-access", brief: "no" }), /maxSandbox/i);
  assert.throws(() => rt.spawnWorkers(sid, "coordinator", { name: "w3", engine: "claude", sandbox: "read-only", network: true, brief: "no" }), /network=true/i);
  assert.throws(() => rt.spawnWorkers(sid, "coordinator", { name: "w4", engine: "claude", canSpawn: true, brief: "no" }), /canSpawn=true/i);
  assert.throws(() => rt.spawnWorkers(sid, "coordinator", { name: "w5", engine: "claude", workspace: "worktree", brief: "no" }), /worktree/i);
  assert.throws(() => rt.spawnWorkers(sid, "coordinator", { name: "w6", engine: "claude", sandbox: "workspace-write", ownedPaths: ["secrets/key.txt"], brief: "no" }), /protectedPaths/i);

  // Valid worker spawns and finishes turn 1
  rt.spawnWorkers(sid, "coordinator", {
    name: "flex-w",
    engine: "dsh",
    sandbox: "read-only",
    collab: true,
    brief: "Initial [[REPLY:ok]]",
  });
  await waitFor(() => {
    const m = rt.board.resolveSwarm(sid).members["flex-w"];
    return m.turns >= 1 && m.state === "waiting";
  });

  // Reconfigure idle worker across harness, model, sandbox, ownedPaths, and channels
  const upd = await executeTool(rt, "app_update_worker", {
    swarmId: sid,
    name: "flex-w",
    engine: "claude",
    model: "haiku",
    effort: "high",
    sandbox: "workspace-write",
    ownedPaths: ["src/api"],
    channels: ["main", "api"],
  });
  assert.equal(upd.structuredContent.engineChanged, true);
  assert.equal(upd.structuredContent.resetThread, true);
  const m = rt.board.resolveSwarm(sid).members["flex-w"];
  assert.equal(m.engine, "claude");
  assert.equal(m.model, "haiku");
  assert.equal(m.effort, "high");
  assert.equal(m.sandbox, "workspace-write");
  assert.deepEqual(m.ownedPaths, ["src/api"]);
  assert.deepEqual(m.channels, ["main", "api"]);
});
