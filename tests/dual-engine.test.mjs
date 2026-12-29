import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { classifyTurnError, AppServerClient } from "../server/engines/codex-driver.mjs";
import { buildClaudeArgs } from "../server/engines/claude-driver.mjs";
import { DSH_WEB_PLUGIN_IDS } from "../server/engines/dsh-driver.mjs";
import { executeTool } from "../server/mcp-server.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";
import { addCustomRule, getCustomRules, removeCustomRule, resetCustomRules, resolveCustomRulesPath, setCustomRules } from "../server/rules.mjs";
import { compactHistoricalLogs, summarizeTelemetry } from "../server/telemetry.mjs";

const MOCK_APP_SERVER = path.resolve(import.meta.dirname, "mock-app-server.mjs");
const MOCK_DSH = path.resolve(import.meta.dirname, "mock-dsh.mjs");

function makeTempDir(t, prefix = "swarm2-dual-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeExecutableWrapper(dir, name, scriptPath) {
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

function readDshLogs(logFile) {
  if (!fs.existsSync(logFile)) return [];
  const raw = fs.readFileSync(logFile, "utf8").trim();
  return raw ? raw.split("\n").map((l) => JSON.parse(l)) : [];
}

test("1. Permission rules: DSH cannot have canSpawn=true; Codex canSpawn=true spawns DSH sub-worker inside ownedPaths & rejects escalation", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(workDir, { recursive: true });
  const dshBin = makeExecutableWrapper(binDir, "dsh-mock", MOCK_DSH);

  const rt = new SwarmRuntime(dataDir, {
    appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }),
    dshBin,
  });
  t.after(async () => { await rt.close(); });

  const meta = rt.setTitle({ title: "Sub-spawn Test", cwd: workDir, contextId: "ctx-sub-1" });
  const swarmId = meta.swarmId;

  // DSH with canSpawn=true must be rejected
  assert.throws(() => {
    rt.spawnWorkers(swarmId, "coordinator", {
      name: "bad-dsh",
      engine: "dsh",
      canSpawn: true,
      brief: "should fail",
    });
  }, /codex|cannot spawn|canSpawn/i);

  // Codex parent spawns DSH helper inside parent ownedPaths; child runs without deadlock!
  const goodSpawn = JSON.stringify({
    name: "dsh-sub1",
    ownedPaths: ["src/api/routes.js"],
    sandbox: "workspace-write",
    brief: "Write route file",
  });
  // Attempt to spawn a Codex child (must fail)
  const badEngine = JSON.stringify({
    name: "codex-sub",
    engine: "codex",
    brief: "illegal",
  });
  // Attempt to escalate ownedPaths outside parent scope (must fail)
  const badPath = JSON.stringify({
    name: "dsh-escape",
    sandbox: "workspace-write",
    ownedPaths: ["other/secret.js"],
    brief: "illegal",
  });
  // Attempt to escalate sandbox above parent workspace-write (must fail)
  const badSandbox = JSON.stringify({
    name: "dsh-root",
    sandbox: "danger-full-access",
    ownedPaths: ["src/api/x.js"],
    brief: "illegal",
  });

  rt.spawnWorkers(swarmId, "coordinator", {
    name: "codex-lead",
    engine: "codex",
    sandbox: "workspace-write",
    ownedPaths: ["src/api"],
    collab: true,
    canSpawn: true,
    brief: `Lead [[TOOL:spawn_dsh:${goodSpawn}]] [[TOOL:spawn_dsh:${badEngine}]] [[TOOL:spawn_dsh:${badPath}]] [[TOOL:spawn_dsh:${badSandbox}]] [[DELAY:400]] [[REPLY:lead done]]`,
  });

  await waitFor(() => {
    const m = rt.board.resolveSwarm(swarmId).members["dsh-sub1"];
    return m && m.turns >= 1 && m.state === "waiting";
  });
  await waitFor(() => {
    const m = rt.board.resolveSwarm(swarmId).members["codex-lead"];
    return m && m.turns >= 1 && m.state === "waiting";
  });

  const session = rt.board.resolveSwarm(swarmId);
  assert.ok(session.members["dsh-sub1"], "sub-worker dsh-sub1 should be spawned");
  assert.equal(session.members["dsh-sub1"].engine, "dsh");
  assert.equal(session.members["dsh-sub1"].canSpawn, false);
  assert.equal(session.members["dsh-sub1"].addedBy, "codex-lead");
  assert.deepEqual(session.members["dsh-sub1"].ownedPaths, ["src/api/routes.js"]);

  assert.equal(session.members["codex-sub"], undefined, "DSH spawn_dsh must reject engine='codex'");
  assert.equal(session.members["dsh-escape"], undefined, "DSH spawn_dsh must reject escaping ownedPaths");
  assert.equal(session.members["dsh-root"], undefined, "DSH spawn_dsh must reject sandbox escalation");
});

test("2. DSH collab:false omits mcp-swarm (zero-bridge fast path); collab:true injects bridge, supports replyTo/silent & artifacts", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  const binDir = path.join(dir, "bin");
  const logFile = path.join(dir, "dsh.log");
  fs.mkdirSync(workDir, { recursive: true });
  const prevLog = process.env.MOCK_DSH_LOG;
  process.env.MOCK_DSH_LOG = logFile;
  t.after(() => {
    if (prevLog === undefined) delete process.env.MOCK_DSH_LOG;
    else process.env.MOCK_DSH_LOG = prevLog;
  });

  const dshBin = makeExecutableWrapper(binDir, "dsh-mock", MOCK_DSH);
  const rt = new SwarmRuntime(dataDir, { dshBin });
  t.after(async () => { await rt.close(); });

  const meta = rt.setTitle({ title: "DSH Fast Path & Bridge", cwd: workDir, contextId: "ctx-dsh-fp" });
  const swarmId = meta.swarmId;

  // Non-collab fast path: zero mcp-swarm injection
  rt.spawnWorkers(swarmId, "coordinator", {
    name: "dsh-fast",
    engine: "dsh",
    collab: false,
    brief: "Pure compute [[REPLY:fast result]]",
  });
  await waitFor(() => {
    const m = rt.board.resolveSwarm(swarmId).members["dsh-fast"];
    return m.turns >= 1 && m.state === "waiting";
  });

  const logsAfterFast = readDshLogs(logFile);
  assert.equal(logsAfterFast.length, 1);
  assert.equal(logsAfterFast[0].bridgeInjected, false, "collab:false DSH worker must omit mcp-swarm from --patch overlay");

  // Collab DSH worker: posts replyTo + silent and puts shared artifact
  const rootPost = rt.postMessage(swarmId, { agent: "coordinator", channel: "main", text: "Topic root for DSH" });
  const replyJson = JSON.stringify({ text: "Thread reply note", replyTo: rootPost.post.seq, silent: true });
  const artJson = JSON.stringify({ id: "dsh-report", title: "DSH Report", content: "# Report\nAll checks passed.\n", mimeType: "text/markdown" });

  rt.spawnWorkers(swarmId, "coordinator", {
    name: "dsh-collab",
    engine: "dsh",
    collab: true,
    brief: `Collab [[ARTIFACT_PUT:${artJson}]] [[POST_JSON:${replyJson}]] [[REPLY:collab done]]`,
  });
  await waitFor(() => {
    const m = rt.board.resolveSwarm(swarmId).members["dsh-collab"];
    return m.turns >= 1 && m.state === "waiting";
  });

  const logsAfterCollab = readDshLogs(logFile);
  const collabLog = logsAfterCollab.find((l) => l.prompt.includes("ARTIFACT_PUT"));
  assert.equal(collabLog.bridgeInjected, true, "collab:true DSH worker must inject mcp-swarm bridge");

  const replyPost = rt.board.resolveSwarm(swarmId).posts.find((p) => p.agent === "dsh-collab" && p.text.includes("Thread reply note"));
  assert.ok(replyPost, "DSH should post reply via bridge");
  assert.equal(replyPost.rootSeq, rootPost.post.seq);
  assert.equal(replyPost.silent, true);

  const art = rt.getArtifact(swarmId, "dsh-report");
  assert.equal(art.id, "dsh-report");
  assert.ok(art.content.includes("All checks passed."));
});

test("3. DSH busy-turn incoming messages coalesce into 1 resumed --session-id turn & large final output auto-spills to artifact", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  const binDir = path.join(dir, "bin");
  const logFile = path.join(dir, "dsh-coalesce.log");
  fs.mkdirSync(workDir, { recursive: true });
  const prevLog = process.env.MOCK_DSH_LOG;
  const prevSpill = process.env.SWARM2_ARTIFACT_SPILL_CHARS;
  process.env.MOCK_DSH_LOG = logFile;
  process.env.SWARM2_ARTIFACT_SPILL_CHARS = "500";
  t.after(() => {
    if (prevLog === undefined) delete process.env.MOCK_DSH_LOG;
    else process.env.MOCK_DSH_LOG = prevLog;
    if (prevSpill === undefined) delete process.env.SWARM2_ARTIFACT_SPILL_CHARS;
    else process.env.SWARM2_ARTIFACT_SPILL_CHARS = prevSpill;
  });

  const dshBin = makeExecutableWrapper(binDir, "dsh-mock", MOCK_DSH);
  const rt = new SwarmRuntime(dataDir, { dshBin });
  t.after(async () => { await rt.close(); });

  const meta = rt.setTitle({ title: "Coalesce & Spill", cwd: workDir, contextId: "ctx-coalesce" });
  const swarmId = meta.swarmId;

  rt.spawnWorkers(swarmId, "coordinator", {
    name: "dsh-busy",
    engine: "dsh",
    collab: true,
    brief: "First slow turn [[SLOW:350]] [[REPLY_REPEAT:A:1200]]",
  });

  // Wait until turn 1 has launched mock-dsh
  await waitFor(() => readDshLogs(logFile).length === 1);

  // Send 2 rapid follow-ups while busy — they must coalesce into ONE resumed turn
  rt.postMessage(swarmId, { agent: "coordinator", text: "@dsh-busy followup-one" });
  rt.postMessage(swarmId, { agent: "coordinator", text: "@dsh-busy followup-two" });

  await waitFor(() => readDshLogs(logFile).length >= 2);
  await waitFor(() => {
    const m = rt.board.resolveSwarm(swarmId).members["dsh-busy"];
    return m.turns >= 2 && m.state === "waiting";
  });
  // Give a brief window to ensure no extra 3rd turn fires
  await new Promise((r) => setTimeout(r, 150));

  const logs = readDshLogs(logFile);
  assert.equal(logs.length, 2, `expected 2 total DSH turns (1 initial + 1 coalesced), got ${logs.length}`);
  assert.equal(logs[1].resumeId, logs[0].sessionId, "coalesced turn must resume original --session-id");
  assert.ok(logs[1].prompt.includes("followup-one") && logs[1].prompt.includes("followup-two"), "coalesced prompt must include both follow-ups");

  // Large final output must have auto-spilled to an artifact
  const artifacts = rt.listArtifacts(swarmId);
  assert.ok(artifacts.length >= 1, "large DSH output should auto-spill to an artifact");
  const spillArt = artifacts.find((a) => a.autoSpill);
  assert.ok(spillArt, "artifact should be marked autoSpill=true");
  const spillPost = rt.board.resolveSwarm(swarmId).posts.find((p) => p.agent === "dsh-busy" && p.text.includes(`artifact://${spillArt.id}`));
  assert.ok(spillPost, "board post should reference artifact:// URI");
});

test("4. Hard-quota 0-retry fail-fast & peer ping-pong circuit breaker", async (t) => {
  // Unit check on classifyTurnError
  assert.equal(classifyTurnError({ message: "You've hit your usage limit", codexErrorInfo: "usageLimitExceeded" }).retryable, false);
  assert.equal(classifyTurnError({ message: "insufficient_quota" }).kind, "hard_quota");
  assert.equal(classifyTurnError({ message: "502 bad gateway", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } }).retryable, true);

  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const prevPeerCap = process.env.SWARM2_MAX_PEER_WAKES;
  process.env.SWARM2_MAX_PEER_WAKES = "3";
  t.after(() => {
    if (prevPeerCap === undefined) delete process.env.SWARM2_MAX_PEER_WAKES;
    else process.env.SWARM2_MAX_PEER_WAKES = prevPeerCap;
  });

  const rt = new SwarmRuntime(dataDir, { appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }) });
  t.after(async () => { await rt.close(); });
  const meta = rt.setTitle({ title: "Quota & Breaker", cwd: workDir, contextId: "ctx-qb" });
  const swarmId = meta.swarmId;

  // Hard quota must stop immediately with retryCount === 0
  rt.spawnWorkers(swarmId, "coordinator", {
    name: "quota-w",
    engine: "codex",
    brief: "Hit quota [[FAIL:usageLimitExceeded]]",
  });
  await waitFor(() => rt.board.resolveSwarm(swarmId).members["quota-w"].state === "waiting" && rt.board.resolveSwarm(swarmId).members["quota-w"].lastError);
  const qw = rt.board.resolveSwarm(swarmId).members["quota-w"];
  assert.equal(qw.retryCount, 0, "hard quota must do 0 retries");
  assert.equal(qw.retrying, false);

  // Peer ping-pong circuit breaker: 4th consecutive peer wakeup with SWARM2_MAX_PEER_WAKES=3 trips the breaker
  rt.spawnWorkers(swarmId, "coordinator", {
    name: "ping",
    engine: "codex",
    collab: true,
    brief: "Ping [[REPLY:ready]]",
  });
  rt.spawnWorkers(swarmId, "coordinator", {
    name: "pong",
    engine: "codex",
    collab: true,
    brief: "Pong [[REPLY:ready]]",
  });
  await waitFor(() => {
    const ms = rt.board.resolveSwarm(swarmId).members;
    return ms.ping.turns >= 1 && ms.ping.state === "waiting" && ms.pong.turns >= 1 && ms.pong.state === "waiting";
  });
  let broken = false;
  for (let i = 1; i <= 5; i++) {
    const r = rt.postMessage(swarmId, { agent: "ping", text: `@pong bounce ${i}` });
    if (r.circuitBroken?.includes("pong")) broken = true;
  }
  assert.equal(broken, true, "expected circuitBroken to include pong");
  assert.ok(
    rt.board.resolveSwarm(swarmId).posts.some((p) => /circuit breaker|ping-pong/i.test(p.text) && p.kind === "stall"),
    "expected stall circuit breaker alert post"
  );
});

test("5. swarm2_rules CRUD & swarm2_telemetry summary/compact", (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const prevRules = process.env.SWARM2_RULES_FILE;
  process.env.SWARM2_RULES_FILE = path.join(dir, "AGENTS.local.md");
  t.after(() => {
    if (prevRules === undefined) delete process.env.SWARM2_RULES_FILE;
    else process.env.SWARM2_RULES_FILE = prevRules;
  });

  const initial = getCustomRules();
  assert.ok(initial.path.endsWith("AGENTS.local.md"));
  assert.equal(initial.body, "");
  assert.equal(initial.exists, false);
  addCustomRule({ rule: "Never auto git push." });
  const afterAdd = getCustomRules();
  assert.ok(afterAdd.content.includes("Never auto git push."));
  setCustomRules({ content: "# Custom Title\n- Rule one\n- Rule two\n" });
  assert.ok(getCustomRules().content.includes("Rule two"));
  removeCustomRule({ match: "Rule one" });
  assert.ok(!getCustomRules().content.includes("Rule one"));
  resetCustomRules();
  assert.equal(getCustomRules().body, "");
  assert.equal(getCustomRules().exists, false);

  // Default rules path resolves to personal rules/AGENTS.local.md when SWARM2_RULES_FILE is unset
  delete process.env.SWARM2_RULES_FILE;
  assert.ok(resolveCustomRulesPath().endsWith(path.join("rules", "AGENTS.local.md")));

  // Telemetry summary + compact check
  const summary = summarizeTelemetry(dataDir);
  assert.ok(summary && typeof summary === "object");
  const compacted = compactHistoricalLogs(dataDir);
  assert.ok(compacted && typeof compacted === "object");
});

test("6. Network permission enforcement: DSH disables web plugins, rejects read-only+network, Codex pure rejects read-only+network, parent network=false blocks child network=true", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  const binDir = path.join(dir, "bin");
  const logFile = path.join(dir, "dsh-net.log");
  fs.mkdirSync(workDir, { recursive: true });
  const prevLog = process.env.MOCK_DSH_LOG;
  process.env.MOCK_DSH_LOG = logFile;
  t.after(() => {
    if (prevLog === undefined) delete process.env.MOCK_DSH_LOG;
    else process.env.MOCK_DSH_LOG = prevLog;
  });

  const dshBin = makeExecutableWrapper(binDir, "dsh-mock", MOCK_DSH);
  const rt = new SwarmRuntime(dataDir, {
    appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }),
    dshBin,
  });
  t.after(async () => { await rt.close(); });

  const meta = rt.setTitle({ title: "Network Guards", cwd: workDir, contextId: "ctx-net-guard" });
  const swarmId = meta.swarmId;

  // DSH read-only + network:true must throw clear error
  assert.throws(() => {
    rt.spawnWorkers(swarmId, "coordinator", {
      name: "bad-dsh-net",
      engine: "dsh",
      sandbox: "read-only",
      network: true,
      brief: "should fail",
    });
  }, /DSH does not natively enforce network/i);

  // Codex pure + read-only + network:true must throw clear error
  assert.throws(() => {
    rt.spawnWorkers(swarmId, "coordinator", {
      name: "bad-codex-pure-net",
      engine: "codex",
      pure: true,
      sandbox: "read-only",
      network: true,
      brief: "should fail",
    });
  }, /pure=true Codex exec does not support/i);

  // DSH network:false disables all 4 web plugins in --patch overlay
  rt.spawnWorkers(swarmId, "coordinator", {
    name: "dsh-offline",
    engine: "dsh",
    sandbox: "read-only",
    network: false,
    collab: false,
    brief: "Offline [[REPLY:ok]]",
  });
  await waitFor(() => {
    const m = rt.board.resolveSwarm(swarmId).members["dsh-offline"];
    return m.turns >= 1 && m.state === "waiting";
  });
  const logs = readDshLogs(logFile);
  assert.equal(logs.length, 1);
  const disabledIds = new Set(logs[0].patchEntries.filter((e) => e.disabled === true).map((e) => e.id));
  for (const id of ["tool-web", "web-fetch-http", "web-search-deepseek", "web-deepseek-api"]) {
    assert.ok(disabledIds.has(id), `expected DSH --patch to disable ${id} when network=false`);
  }

  // Codex parent with network=false cannot spawn helper with network=true
  const badNetChild = JSON.stringify({
    name: "dsh-net-esc",
    sandbox: "danger-full-access",
    network: true,
    ownedPaths: [],
    brief: "illegal escalation",
  });
  rt.spawnWorkers(swarmId, "coordinator", {
    name: "codex-offline-lead",
    engine: "codex",
    sandbox: "workspace-write",
    network: false,
    ownedPaths: ["src"],
    canSpawn: true,
    brief: `Lead [[TOOL:spawn_dsh:${badNetChild}]] [[REPLY:lead done]]`,
  });
  await waitFor(() => {
    const m = rt.board.resolveSwarm(swarmId).members["codex-offline-lead"];
    return m.turns >= 1 && m.state === "waiting";
  });
  assert.equal(rt.board.resolveSwarm(swarmId).members["dsh-net-esc"], undefined, "network=false parent must not spawn network=true child");
});

test("7. danger-full-access defaults network=true but allows explicitly disabling network across DSH, Claude, and updateWorkerConfig", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  const binDir = path.join(dir, "bin");
  const logFile = path.join(dir, "dsh-full-offline.log");
  fs.mkdirSync(workDir, { recursive: true });
  const prevLog = process.env.MOCK_DSH_LOG;
  process.env.MOCK_DSH_LOG = logFile;
  t.after(() => {
    if (prevLog === undefined) delete process.env.MOCK_DSH_LOG;
    else process.env.MOCK_DSH_LOG = prevLog;
  });

  // buildClaudeArgs respects network=false even under danger-full-access
  const claudeOff = buildClaudeArgs({ sandbox: "danger-full-access", network: false });
  assert.ok(claudeOff.includes("--dangerously-skip-permissions"));
  const disIdx = claudeOff.indexOf("--disallowedTools");
  assert.ok(disIdx >= 0 && claudeOff[disIdx + 1] === "WebFetch,WebSearch");
  const claudeOn = buildClaudeArgs({ sandbox: "danger-full-access", network: true });
  assert.ok(claudeOn.includes("--dangerously-skip-permissions"));
  assert.equal(claudeOn.includes("--disallowedTools"), false);

  const dshBin = makeExecutableWrapper(binDir, "dsh-mock", MOCK_DSH);
  const rt = new SwarmRuntime(dataDir, {
    appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }),
    dshBin,
  });
  t.after(async () => { await rt.close(); });

  // DSH saved with defaultSandbox=danger-full-access & defaultNetwork=false persists and spawns offline
  await executeTool(rt, "app_save_harness", {
    action: "override",
    id: "dsh",
    patch: { defaultSandbox: "danger-full-access", defaultNetwork: false },
  });
  assert.equal(rt.getEngines({ fresh: true }).dsh.defaultNetwork, false);

  const meta = rt.setTitle({ title: "Full Offline", cwd: workDir, contextId: "ctx-full-offline" });
  const swarmId = meta.swarmId;
  const spDsh = rt.spawnWorkers(swarmId, "coordinator", {
    name: "dsh-full-off",
    engine: "dsh",
    collab: false,
    brief: "Offline full [[REPLY:ok]]",
  });
  assert.equal(spDsh.members[0].sandbox, "danger-full-access");
  assert.equal(spDsh.members[0].network, false);
  await waitFor(() => {
    const m = rt.board.resolveSwarm(swarmId).members["dsh-full-off"];
    return m.turns >= 1 && m.state === "waiting";
  });
  const logs = readDshLogs(logFile);
  assert.equal(logs.length, 1);
  const disabledIds = new Set(logs[0].patchEntries.filter((e) => e.disabled === true).map((e) => e.id));
  for (const id of DSH_WEB_PLUGIN_IDS) {
    assert.ok(disabledIds.has(id), `expected DSH --patch to disable ${id} when danger-full-access + network=false`);
  }

  // updateWorkerConfig: read-only -> danger-full-access auto-enables network, then explicit false disables it
  rt.spawnWorkers(swarmId, "coordinator", {
    name: "codex-toggle",
    engine: "codex",
    sandbox: "read-only",
    network: false,
    collab: false,
    brief: "Initial [[REPLY:ok]]",
  });
  await waitFor(() => {
    const m = rt.board.resolveSwarm(swarmId).members["codex-toggle"];
    return m.turns >= 1 && m.state === "waiting";
  });
  const promoted = await rt.updateWorkerConfig(swarmId, "codex-toggle", { sandbox: "danger-full-access" });
  assert.equal(promoted.member.sandbox, "danger-full-access");
  assert.equal(promoted.member.network, true, "switching read-only -> danger-full-access without explicit network should auto-enable network");
  const disabled = await rt.updateWorkerConfig(swarmId, "codex-toggle", { sandbox: "danger-full-access", network: false });
  assert.equal(disabled.member.sandbox, "danger-full-access");
  assert.equal(disabled.member.network, false, "explicit network=false on danger-full-access must persist");
});
