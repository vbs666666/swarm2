import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AgyDriver, buildAgyArgs, buildAgySettings, parseAgyModelsOutput, resolveAgyModelTarget } from "../server/engines/agy-driver.mjs";
import { ClaudeDriver } from "../server/engines/claude-driver.mjs";
import { DshDriver, readHeadlessProfileInfo, resolveDshEffortForModel } from "../server/engines/dsh-driver.mjs";
import { GeminiDriver } from "../server/engines/gemini-driver.mjs";
import { OpenCodeDriver } from "../server/engines/opencode-driver.mjs";
import { AppServerClient } from "../server/engines/codex-driver.mjs";
import { ENGINES, HARNESS_SCHEMA_VERSION, loadHarnessConfig, normalizeEngine } from "../server/engines/index.mjs";
import { executeTool } from "../server/mcp-server.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";

const MOCK_APP_SERVER = path.resolve(import.meta.dirname, "mock-app-server.mjs");
const MOCK_AGY = path.resolve(import.meta.dirname, "mock-agy.mjs");
const MOCK_CLAUDE = path.resolve(import.meta.dirname, "mock-claude.mjs");
const MOCK_DSH = path.resolve(import.meta.dirname, "mock-dsh.mjs");

function makeTempDir(t, prefix = "swarm2-agy-") {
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

test("1. agy driver: aliases, buildAgyArgs flags, models parsing & error fallback", async (t) => {
  assert.ok(ENGINES.includes("agy"));
  assert.equal(normalizeEngine("agy"), "agy");
  assert.equal(normalizeEngine("antigravity"), "agy");
  assert.equal(normalizeEngine("antigravity-cli"), "agy");

  // Grouped base model + effort combines into the real variant slug without conflicting --effort
  const parsed = parseAgyModelsOutput([
    "\r⠋ Fetching available models...\rFetching available models...",
    "gemini-4-neon-low\tGemini Neon (Low)",
    "gemini-4-neon-medium\tGemini Neon (Medium)",
    "gemini-4-neon-high\tGemini Neon (High)",
    "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
    "gemini-4-carbon-low\tGemini Carbon (Low)",
    "gemini-4-carbon-high\tGemini Carbon (High)",
    "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
    "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
    "gemini-pro-orchestrator\tOrchestrator (Carbon)",
  ].join("\n"));
  assert.equal(parsed.length, 4);
  const neon = parsed.find((m) => m.slug === "gemini-4-neon");
  assert.deepEqual(neon.reasoningLevels, ["low", "medium", "high", "xhigh"]);
  assert.equal(neon.name, "Gemini Neon");
  assert.equal(neon.isDefault, true);
  assert.deepEqual(parsed.find((m) => m.slug === "gemini-4-carbon").reasoningLevels, ["low", "high"]);
  assert.deepEqual(parsed.find((m) => m.slug === "claude-opus-5-5").reasoningLevels, ["low", "high"]);
  assert.deepEqual(parsed.find((m) => m.slug === "gemini-pro-orchestrator").reasoningLevels, []);

  assert.deepEqual(resolveAgyModelTarget("gemini-4-neon", "xhigh", parsed), { modelSlug: "gemini-4-neon-xhigh", passEffort: false, effort: null });
  // Models without variantSlugs (or orchestrator models even when uncached) must NEVER pass --effort
  assert.deepEqual(resolveAgyModelTarget("gemini-pro-orchestrator", "medium", parsed), { modelSlug: "gemini-pro-orchestrator", passEffort: false, effort: null });
  assert.deepEqual(resolveAgyModelTarget("gemini-pro-orchestrator-neon", "medium", []), { modelSlug: "gemini-pro-orchestrator-neon", passEffort: false, effort: null });

  const netDeny = ["read_url(*)", "execute_url(*)", "download_url(*)"];
  const roDenyJson = JSON.stringify({ toolPermission: "proceed-in-sandbox", permissions: { deny: ["write_file(*)", ...netDeny] } });
  const roNetJson = JSON.stringify({ toolPermission: "proceed-in-sandbox", permissions: { deny: ["write_file(*)"] } });
  const denyJson = JSON.stringify({ permissions: { deny: netDeny } });

  const groupedArgs = buildAgyArgs({ sandbox: "read-only", network: false, model: "gemini-4-neon", effort: "xhigh", cachedModels: parsed, resumeSessionId: "conv-1" });
  assert.deepEqual(groupedArgs, ["--input-format", "stream-json", "--output-format", "stream-json", "--model", "gemini-4-neon-xhigh", "--conversation", "conv-1", "--sandbox", "--settings", roDenyJson]);
  assert.ok(!groupedArgs.includes("-p"));
  assert.ok(!groupedArgs.includes("plan"), "read-only must not pass --mode plan");

  // Already-suffixed slug stays untouched without conflicting --effort; network=true keeps write_file(*) deny only
  const roArgs = buildAgyArgs({ sandbox: "read-only", network: true, model: "gemini-4-neon-high", effort: "high", resumeSessionId: "conv-1" });
  assert.deepEqual(roArgs, ["--input-format", "stream-json", "--output-format", "stream-json", "--model", "gemini-4-neon-high", "--conversation", "conv-1", "--sandbox", "--settings", roNetJson]);

  // Model without variant suffix keeps --effort
  const noSuffixArgs = buildAgyArgs({ sandbox: "read-only", network: false, model: "custom-agy", effort: "high" });
  assert.deepEqual(noSuffixArgs, ["--input-format", "stream-json", "--output-format", "stream-json", "--model", "custom-agy", "--effort", "high", "--sandbox", "--settings", roDenyJson]);

  const wwDir = makeTempDir(t, "swarm2-agy-ww-");
  const realWwDir = fs.realpathSync(wwDir);
  const wwPureArgs = buildAgyArgs({ sandbox: "workspace-write", network: false, cwd: wwDir, ownedPaths: ["src"], effort: "ultra", pure: true, resumeSessionId: "conv-2" });
  const wwExpected = JSON.stringify({
    toolPermission: "proceed-in-sandbox",
    permissions: {
      allow: [`read_file(${realWwDir})`, `write_file(${path.join(realWwDir, "src")})`],
      deny: netDeny,
    },
  });
  assert.deepEqual(wwPureArgs, ["--input-format", "stream-json", "--output-format", "stream-json", "--effort", "max", "--disable-slash-commands", "--mode", "accept-edits", "--sandbox", "--settings", wwExpected]);

  const fullArgs = buildAgyArgs({ sandbox: "danger-full-access", network: true, effort: "none" });
  assert.deepEqual(fullArgs, ["--input-format", "stream-json", "--output-format", "stream-json", "--effort", "none", "--dangerously-skip-permissions"]);

  const fullNoNetArgs = buildAgyArgs({ sandbox: "danger-full-access", network: false, effort: "low" });
  assert.deepEqual(fullNoNetArgs, ["--input-format", "stream-json", "--output-format", "stream-json", "--effort", "low", "--dangerously-skip-permissions", "--settings", denyJson]);
  assert.equal(buildAgySettings({ sandbox: "danger-full-access", network: true }), null);
  assert.equal(buildAgySettings({ sandbox: "workspace-write", network: true, cwd: wwDir }), JSON.stringify({
    toolPermission: "proceed-in-sandbox",
    permissions: { allow: [`read_file(${realWwDir})`, `write_file(${realWwDir})`] },
  }));

  // Verify factual efforts across Claude, DSH, Gemini, and OpenCode
  const clModels = new ClaudeDriver().listModels().models;
  assert.deepEqual(clModels.find((m) => m.slug === "haiku")?.reasoningLevels, ["low", "medium", "high"]);
  assert.deepEqual(clModels.find((m) => m.slug === "opus")?.reasoningLevels, ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(clModels.find((m) => m.slug === "fable")?.reasoningLevels, ["low", "medium", "high", "xhigh", "max"]);

  const dshModels = new DshDriver().listModels({ all: true }).models;
  const dsNative = dshModels.find((m) => m.slug.endsWith("deepseek-flash"));
  assert.deepEqual(dsNative?.reasoningLevels, ["off", "low", "high", "max"]);

  assert.ok(new GeminiDriver().listModels().models.every((m) => m.reasoningLevels.length === 0));
  assert.ok(new OpenCodeDriver().listModels().models.every((m) => m.reasoningLevels.length === 0));

  const binDir = makeTempDir(t, "swarm2-agy-bin-");
  const agyBin = makeWrapper(binDir, "agy-mock", MOCK_AGY);
  const drv = new AgyDriver({ agyBin });
  assert.deepEqual(drv.listModels().models, []);

  const refreshed = await drv.refreshModels();
  assert.equal(refreshed.length, 3);
  assert.equal(drv.listModels().models.length, 3);
  assert.deepEqual(refreshed[0].reasoningLevels, ["medium", "high"]);

  // Failure falls back cleanly to [] when uncached
  const drvFail = new AgyDriver({ agyBin: path.join(binDir, "nonexistent-agy") });
  drvFail.bin = path.join(binDir, "nonexistent-agy");
  assert.deepEqual(await drvFail.refreshModels(), []);
  assert.deepEqual(drvFail.listModels().models, []);

  process.env.MOCK_AGY_MODELS_FAIL = "1";
  t.after(() => delete process.env.MOCK_AGY_MODELS_FAIL);
  const drvErr = new AgyDriver({ agyBin });
  assert.deepEqual(await drvErr.refreshModels(), []);
});

test("2. agy driver runTurn: real stream-json protocol, usage, scopeViolations, resume, and canSpawn disabled", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(workDir, { recursive: true });
  const agyLog = path.join(dir, "agy.log");
  process.env.MOCK_AGY_LOG = agyLog;
  t.after(() => delete process.env.MOCK_AGY_LOG);

  const rt = new SwarmRuntime(dataDir, {
    appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }),
    agyBin: makeWrapper(binDir, "agy-mock", MOCK_AGY),
  });
  t.after(async () => { await rt.close(); });

  const meta = rt.setTitle({ title: "Agy RunTurn", cwd: workDir, contextId: "ctx-agy" });
  const sid = meta.swarmId;

  // agy has no per-worker MCP server injection flag, so canSpawn:true must be rejected
  assert.throws(() => rt.spawnWorkers(sid, "coordinator", {
    name: "agy-bad-spawn",
    engine: "agy",
    canSpawn: true,
    brief: "should fail",
  }), /canSpawn/i);

  rt.spawnWorkers(sid, "coordinator", {
    name: "agy-lead",
    engine: "agy",
    model: "gemini-4-neon-high",
    effort: "high",
    sandbox: "workspace-write",
    network: false,
    ownedPaths: ["src"],
    collab: true,
    brief: "Lead [[EDIT:outside/x.js=oops]] [[REPLY:agy ok]]",
  });

  await waitFor(() => {
    const ms = rt.board.resolveSwarm(sid).members;
    return ms["agy-lead"]?.turns >= 1 && ms["agy-lead"].state === "waiting";
  });

  const s = rt.board.resolveSwarm(sid);
  assert.equal(s.members["agy-lead"].engine, "agy");
  assert.equal(s.members["agy-lead"].resolvedModel, "gemini-4-neon-high");
  assert.equal(s.members["agy-lead"].usage?.reasoningOutputTokens, 18);
  assert.equal(s.members["agy-lead"].usage?.cachedInputTokens, 60);
  assert.ok(s.members["agy-lead"].scopeViolations.length >= 1, "agy replace_file_content outside ownedPaths records scopeViolation");
  assert.ok(rt.readBoard(sid, { since: 0 }).messages.some((m) => m.agent === "agy-lead" && m.text.includes("agy ok")), "final answer auto-posted to board");

  // Follow-up resumes via --conversation
  rt.postMessage(sid, { agent: "coordinator", text: "@agy-lead followup [[REPLY:resumed ok]]" });
  await waitFor(() => s.members["agy-lead"].turns >= 2 && s.members["agy-lead"].state === "waiting");

  const logs = fs.readFileSync(agyLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const realWork = fs.realpathSync(workDir);
  assert.equal(logs[0].mode, "accept-edits");
  assert.equal(logs[0].hasSandbox, true);
  assert.equal(logs[0].settings?.toolPermission, "proceed-in-sandbox");
  assert.deepEqual(logs[0].settings?.permissions?.allow, [`read_file(${realWork})`, `write_file(${path.join(realWork, "src")})`]);
  assert.deepEqual(logs[0].settings?.permissions?.deny, ["read_url(*)", "execute_url(*)", "download_url(*)"]);
  assert.equal(logs[1].resumeId, logs[0].sessionId);
  assert.ok(!logs[0].argv.includes("-p"));
});

test("3. harnesses.json schemaVersion 2: empty initial registered:[], auto_detect, remove, and model deletion/re-add", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(dataDir, { recursive: true });

  // Missing harnesses.json defaults to schemaVersion 2 & registered: []
  const emptyCfg = loadHarnessConfig(dataDir);
  assert.equal(emptyCfg.schemaVersion, HARNESS_SCHEMA_VERSION);
  assert.deepEqual(emptyCfg.registered, []);

  // Legacy schemaVersion 1 file without registered also defaults to registered: []
  fs.writeFileSync(path.join(dataDir, "harnesses.json"), JSON.stringify({ schemaVersion: 1, overrides: {}, custom: {} }));
  assert.deepEqual(loadHarnessConfig(dataDir).registered, []);

  const rt = new SwarmRuntime(dataDir, {
    appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }),
    agyBin: makeWrapper(binDir, "agy-mock", MOCK_AGY),
    claudeBin: makeWrapper(binDir, "claude-mock", MOCK_CLAUDE),
    dshBin: makeWrapper(binDir, "dsh-mock", MOCK_DSH),
    geminiBin: path.join(binDir, "missing-gemini"),
    opencodeBin: path.join(binDir, "missing-opencode"),
  });
  t.after(async () => { await rt.close(); });

  const initRes = await executeTool(rt, "app_get_harnesses", { fresh: true });
  assert.equal(initRes.structuredContent.engines.agy.registered, false);
  assert.equal(initRes.structuredContent.engines.claude.registered, false);
  assert.deepEqual(initRes.structuredContent.engines.claude.hiddenModels, []);

  // Add a custom CLI first; auto_detect must preserve it
  await executeTool(rt, "app_save_harness", {
    action: "add_custom",
    spec: { id: "my-custom", label: "My Custom", bin: MOCK_AGY, models: ["c-model-1", "c-model-2"], defaultModel: "c-model-1" },
  });
  assert.equal(rt.getEngines({ fresh: true })["my-custom"].registered, true);

  // auto_detect registers installed built-ins cleanly without pre-dumping models into extraModels
  const autoRes = await executeTool(rt, "app_save_harness", { action: "auto_detect" });
  const sc = autoRes.structuredContent;
  assert.ok(sc.detected.includes("agy"));
  assert.ok(sc.added.includes("agy"));
  assert.equal(sc.engines.agy.registered, true);
  assert.equal(sc.engines.agy.enabled, true);
  assert.deepEqual(sc.engines.agy.extraModels, []);
  assert.equal(sc.engines["my-custom"].registered, true);
  assert.deepEqual(sc.fetchedModels.agy, undefined);

  // fetch_models populates catalog and fetchedModels.agy on demand (grouped by base model)
  const fetchRes = await executeTool(rt, "app_save_harness", { action: "fetch_models", id: "agy" });
  assert.ok(fetchRes.structuredContent.catalog.some((m) => m.slug === "gemini-4-neon"), "fetch_models should group agy models by base slug");
  assert.ok(fetchRes.structuredContent.fetchedModels.agy.some((m) => m.slug === "gemini-4-neon"));

  const savedCfg = JSON.parse(fs.readFileSync(path.join(dataDir, "harnesses.json"), "utf8"));
  assert.equal(savedCfg.schemaVersion, 2);
  assert.ok(savedCfg.registered.includes("agy"));

  // Delete an auto-detected agy model and a built-in claude model, then re-add
  const rmAgy = await executeTool(rt, "app_save_harness", { action: "override", id: "agy", patch: { removeModel: "gemini-4-neon" } });
  assert.ok(!rmAgy.structuredContent.models.agy.some((m) => m.slug === "gemini-4-neon"));
  assert.ok(rmAgy.structuredContent.engines.agy.hiddenModels.includes("gemini-4-neon"));

  const rmClaude = await executeTool(rt, "app_save_harness", { action: "override", id: "claude", patch: { defaultModel: "opus", removeModel: "opus" } });
  assert.ok(!rmClaude.structuredContent.models.claude.some((m) => m.slug === "opus"));
  assert.equal(rmClaude.structuredContent.engines.claude.defaultModel, null);

  const reAddClaude = await executeTool(rt, "app_save_harness", { action: "override", id: "claude", patch: { addModel: "opus" } });
  assert.ok(reAddClaude.structuredContent.models.claude.some((m) => m.slug === "opus"));
  assert.ok(!reAddClaude.structuredContent.engines.claude.hiddenModels.includes("opus"));

  // Delete custom harness model (including its defaultModel)
  const rmCustModel = await executeTool(rt, "app_save_harness", { action: "override", id: "my-custom", patch: { removeModel: "c-model-1" } });
  assert.ok(!rmCustModel.structuredContent.models["my-custom"].some((m) => m.slug === "c-model-1"));
  assert.equal(rmCustModel.structuredContent.engines["my-custom"].defaultModel, null);
  assert.ok(rmCustModel.structuredContent.models["my-custom"].some((m) => m.slug === "c-model-2"));

  // Per-Subagent default permissions persist and apply in spawnWorkers
  await executeTool(rt, "app_save_harness", {
    action: "override",
    id: "claude",
    patch: { defaultSandbox: "workspace-write", defaultNetwork: true, defaultCollab: false },
  });
  await executeTool(rt, "app_save_harness", {
    action: "override",
    id: "dsh",
    patch: { defaultSandbox: "read-only", defaultNetwork: true, canSpawn: true },
  });
  const dshMeta = rt.getEngines({ fresh: true }).dsh;
  assert.equal(dshMeta.defaultNetwork, false, "DSH must clamp defaultNetwork=false outside danger-full-access");
  assert.equal(dshMeta.capabilities.canSpawn, false, "DSH must never have canSpawn=true");

  const permSwarm = rt.setTitle({ title: "Per-agent perms", cwd: dir, newSwarm: true }).swarmId;
  const spClaude = rt.spawnWorkers(permSwarm, "coordinator", { name: "cl-def", engine: "claude", brief: "hi" });
  assert.equal(spClaude.members[0].sandbox, "workspace-write");
  assert.equal(spClaude.members[0].network, true);
  assert.equal(spClaude.members[0].collab, false);
  await rt.killWorkers(permSwarm, "coordinator", { name: "cl-def" });

  // remove built-in unregisters it; remove custom deletes it
  const remAgy = await executeTool(rt, "app_save_harness", { action: "remove", id: "agy" });
  assert.equal(remAgy.structuredContent.removed, "agy");
  assert.equal(remAgy.structuredContent.engines.agy.registered, false);

  const remCust = await executeTool(rt, "app_save_harness", { action: "remove", id: "my-custom" });
  assert.equal(remCust.structuredContent.removed, "my-custom");
  assert.equal(remCust.structuredContent.engines["my-custom"], undefined);
});

test("4. DSH custom model compat + reasoningEfforts parsing, effort fallback, and effort='off' overlay", async (t) => {
  const dir = makeTempDir(t, "swarm2-dsh-eff-");
  const dshHome = path.join(dir, "dsh-home");
  const headlessDir = path.join(dshHome, "profiles", "headless");
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  const binDir = path.join(dir, "bin");
  const logFile = path.join(dir, "mock-dsh.log");
  fs.mkdirSync(headlessDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  fs.writeFileSync(path.join(headlessDir, "cordis.patch.yml"), [
    "- id: agent-default-model",
    "  config:",
    "    provider: bailian",
    "    model: deepseek-v4.1-flash-1214",
    "- id: llm-pi-ai",
    "  config:",
    "    providers:",
    "      bailian:",
    "        api: openai-completions",
    "        baseURL: https://dashscope.aliyuncs.com/compatible-mode/v1",
    "        models:",
    "          - id: deepseek-v4.1-flash-1214",
    "            name: deepseek-v4.1-flash-1214",
    "            compat:",
    "              thinkingFormat: qwen",
    "              supportsReasoningEffort: true",
    "            reasoningEfforts:",
    "              off: null",
    "              low: low",
    "              high: high",
    "              max: max",
    "          - id: plain-model",
    "            name: plain-model",
    "",
  ].join("\n"));

  const prevHome = process.env.DSH_HOME;
  const prevLog = process.env.MOCK_DSH_LOG;
  process.env.DSH_HOME = dshHome;
  process.env.MOCK_DSH_LOG = logFile;
  t.after(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    if (prevLog === undefined) delete process.env.MOCK_DSH_LOG;
    else process.env.MOCK_DSH_LOG = prevLog;
  });

  const info = readHeadlessProfileInfo();
  const models = new DshDriver().listModels({ all: false }).models;
  const bailian = models.find((m) => m.slug === "deepseek-v4.1-flash-1214");
  const plain = models.find((m) => m.slug === "plain-model");
  assert.deepEqual(bailian?.reasoningLevels, ["off", "low", "high", "max"]);
  assert.equal(bailian?.defaultReasoningEffort, "high");
  assert.deepEqual(plain?.reasoningLevels, []);
  assert.equal(plain?.defaultReasoningEffort, undefined);

  assert.equal(resolveDshEffortForModel("off", "bailian", "deepseek-v4.1-flash-1214", info), "off");
  assert.equal(resolveDshEffortForModel("low", "bailian", "deepseek-v4.1-flash-1214", info), "low");
  assert.equal(resolveDshEffortForModel("high", "bailian", "deepseek-v4.1-flash-1214", info), "high");
  assert.equal(resolveDshEffortForModel("max", "bailian", "deepseek-v4.1-flash-1214", info), "max");
  assert.equal(resolveDshEffortForModel("medium", "bailian", "deepseek-v4.1-flash-1214", info), "high");
  assert.equal(resolveDshEffortForModel("high", "bailian", "plain-model", info), null);

  const dshBin = makeWrapper(binDir, "dsh-mock", MOCK_DSH);
  const rt = new SwarmRuntime(dataDir, {
    appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }),
    dshBin,
  });
  t.after(async () => { await rt.close(); });

  const swarmId = rt.setTitle({ title: "DSH Off Test", cwd: workDir, contextId: "ctx-dsh-off" }).swarmId;
  rt.spawnWorkers(swarmId, "coordinator", {
    name: "dsh-off",
    engine: "dsh",
    model: "deepseek-v4.1-flash-1214",
    effort: "off",
    collab: false,
    brief: "No thinking [[REPLY:ok]]",
  });
  await waitFor(() => {
    const m = rt.board.resolveSwarm(swarmId).members["dsh-off"];
    return m.turns >= 1 && m.state === "waiting";
  });

  const logs = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(logs.length, 1);
  const adm = logs[0].patchEntries.find((e) => e.id === "agent-default-model");
  assert.equal(adm?.config?.reasoningEffort, "off");
});

test("5. model-cache.json persists agy metadata across restarts and rejects extraModels-only stub poisoning", async (t) => {
  const dir = makeTempDir(t, "swarm2-mcache-");
  const dataDir = path.join(dir, "data");
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(dataDir, { recursive: true });
  const agyBin = makeWrapper(binDir, "agy-mock", MOCK_AGY);

  // 1) Transient failure on uncached runtime with extraModels MUST NOT poison _fetchedCatalog or model-cache.json
  process.env.MOCK_AGY_MODELS_FAIL = "1";
  const rtFail = new SwarmRuntime(dataDir, {
    appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }),
    agyBin,
  });
  await executeTool(rtFail, "app_save_harness", { action: "override", id: "agy", patch: { addModel: "gemini-4-neon", defaultModel: "gemini-4-neon" } });
  const failFetch = await executeTool(rtFail, "app_save_harness", { action: "fetch_models", id: "agy" });
  assert.deepEqual(failFetch.structuredContent.catalog, []);
  assert.equal(failFetch.structuredContent.fetchedModels.agy, undefined);
  assert.equal(fs.existsSync(path.join(dataDir, "model-cache.json")), false);
  await rtFail.close();
  delete process.env.MOCK_AGY_MODELS_FAIL;

  // 2) Successful fetch writes model-cache.json with full reasoningLevels and variantSlugs
  const rt1 = new SwarmRuntime(dataDir, {
    appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }),
    agyBin,
  });
  const okFetch = await executeTool(rt1, "app_save_harness", { action: "fetch_models", id: "agy" });
  const neon1 = okFetch.structuredContent.catalog.find((m) => m.slug === "gemini-4-neon");
  assert.deepEqual(neon1?.reasoningLevels, ["medium", "high"]);
  assert.ok(neon1?.variantSlugs?.medium === "gemini-4-neon-medium");
  assert.ok(fs.existsSync(path.join(dataDir, "model-cache.json")));
  await rt1.close();

  // 3) Brand-new runtime (simulated restart) hydrates immediately WITHOUT calling agy models
  process.env.MOCK_AGY_MODELS_FAIL = "1";
  t.after(() => delete process.env.MOCK_AGY_MODELS_FAIL);
  const rt2 = new SwarmRuntime(dataDir, {
    appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }),
    agyBin,
  });
  t.after(async () => { await rt2.close(); });

  const neonCached = rt2.getCachedModels("agy").find((m) => m.slug === "gemini-4-neon");
  const neonFetched = rt2.getFetchedModels().agy.find((m) => m.slug === "gemini-4-neon");
  assert.deepEqual(neonCached?.reasoningLevels, ["medium", "high"]);
  assert.deepEqual(neonFetched?.reasoningLevels, ["medium", "high"]);
  assert.equal(rt2.drivers.agy._cachedModels.find((m) => m.slug === "gemini-4-neon")?.variantSlugs?.high, "gemini-4-neon-high");

  // Transient failure on hydrated runtime MUST preserve existing cached catalog
  const failAfterCache = await executeTool(rt2, "app_save_harness", { action: "fetch_models", id: "agy" });
  assert.deepEqual(failAfterCache.structuredContent.catalog.find((m) => m.slug === "gemini-4-neon")?.reasoningLevels, ["medium", "high"]);

  // 4) removeModel hides from getFetchedModels; addModel restores with full metadata
  await executeTool(rt2, "app_save_harness", { action: "override", id: "agy", patch: { removeModel: "gemini-4-neon" } });
  assert.equal(rt2.getFetchedModels().agy.some((m) => m.slug === "gemini-4-neon"), false);
  await executeTool(rt2, "app_save_harness", { action: "override", id: "agy", patch: { addModel: "gemini-4-neon" } });
  const restored = rt2.getFetchedModels().agy.find((m) => m.slug === "gemini-4-neon");
  assert.deepEqual(restored?.reasoningLevels, ["medium", "high"]);
  assert.equal(restored?.variantSlugs?.medium, "gemini-4-neon-medium");
});
