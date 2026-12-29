import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildDashboardState, buildWorkerDetail, executeTool, TOOLS } from "../server/mcp-server.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";
import { AppServerClient } from "../server/engines/codex-driver.mjs";

const DASHBOARD_HTML = path.resolve(import.meta.dirname, "..", "ui", "dist", "dashboard.html");
const MOCK_APP_SERVER = path.resolve(import.meta.dirname, "mock-app-server.mjs");
const MOCK_DSH = path.resolve(import.meta.dirname, "mock-dsh.mjs");

function makeTempDir(t, prefix = "swarm2-ui-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("1. ui/dist/dashboard.html invariants (1 doctype, 0 <form>, no external CDN, < 10 MiB)", () => {
  assert.ok(fs.existsSync(DASHBOARD_HTML), "ui/dist/dashboard.html must exist");
  const stat = fs.statSync(DASHBOARD_HTML);
  assert.ok(stat.size > 1000, "dashboard.html should not be empty");
  assert.ok(stat.size < 10 * 1024 * 1024, `dashboard.html exceeds 10 MiB (${stat.size})`);

  const html = fs.readFileSync(DASHBOARD_HTML, "utf8");
  const doctypes = html.match(/<!doctype\s+html>/gi) || [];
  assert.equal(doctypes.length, 1, `expected exactly 1 doctype, found ${doctypes.length}`);

  const forms = html.match(/<form[\s>]/gi) || [];
  assert.equal(forms.length, 0, `expected 0 <form> tags, found ${forms.length}`);

  // No external CDN references in script/link/img/css url()
  assert.equal(/<script[^>]+src=["']https?:\/\//i.test(html), false, "no external script CDN allowed");
  assert.equal(/<link[^>]+href=["']https?:\/\//i.test(html), false, "no external stylesheet/font CDN allowed");
  assert.equal(/@import\s+(?:url\()?["']?https?:\/\//i.test(html), false, "no external CSS @import allowed");
  assert.equal(/fonts\.googleapis\.com|unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com/i.test(html), false, "no external CDN domains allowed");
});

test("2. buildDashboardState schema, buildWorkerDetail, and app-only tools", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });

  const rt = new SwarmRuntime(dataDir, { appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }) });
  t.after(async () => { await rt.close(); });

  const meta = rt.setTitle({ title: "Schema Check", cwd: workDir, contextId: "ctx-ui-1" });
  const swarmId = meta.swarmId;
  rt.board.createChannel(swarmId, { channel: "design", topic: "UI review" });
  const root = rt.postMessage(swarmId, { agent: "coordinator", channel: "design", text: "Header spacing?" });
  rt.postMessage(swarmId, { agent: "coordinator", replyTo: root.post.seq, text: "Keep it 44px single row." });
  rt.putArtifact(swarmId, { id: "spec-1", title: "Spec Doc", content: "# Spec\nOK\n", mimeType: "text/markdown" });

  const state = await buildDashboardState(rt, { contextId: "ctx-ui-1", swarmId });
  const requiredTop = [
    "schemaVersion", "generatedAt", "slots", "maxConcurrent", "maxConcurrentConfig",
    "quotaTier", "quotaTiers", "engines", "fleet", "recentAlerts",
    "activeSwarmId", "selectedSwarmId", "selectionSource", "contextId", "contextSwarmId",
    "totalSwarms", "swarmsTruncated", "swarms", "currentSwarm", "models",
  ];
  for (const key of requiredTop) {
    assert.ok(Object.hasOwn(state, key), `missing top-level dashboard key: ${key}`);
  }
  assert.equal(state.schemaVersion, 2);
  assert.ok(Array.isArray(state.models.codex));
  assert.ok(Array.isArray(state.models.claude));
  assert.ok(Array.isArray(state.models.dsh));
  assert.ok(Array.isArray(state.models.gemini));
  assert.ok(Array.isArray(state.models.opencode));
  assert.ok(state.globalPolicy && typeof state.globalPolicy === "object");
  assert.ok(state.harnesses && typeof state.harnesses === "object");

  const cs = state.currentSwarm;
  const requiredCurrent = [
    "meta", "channels", "members", "board", "totalBoardPosts", "boardTruncated",
    "threadSummaries", "pathLocks", "artifacts", "usageStatus", "reportedWorkers",
    "totalWorkers", "cumulativeUsage", "plan", "worktreeOverview", "stallState",
  ];
  for (const key of requiredCurrent) {
    assert.ok(Object.hasOwn(cs, key), `missing currentSwarm key: ${key}`);
  }
  assert.equal(cs.threadSummaries[String(root.post.seq)].replyCount, 1);
  assert.equal(cs.artifacts.length, 1);

  // Verify 12 model-facing tools + app-only tools exist
  const modelTools = TOOLS.filter((tool) => !tool._meta?.ui?.visibility?.includes("app") || tool._meta?.ui?.visibility?.includes("model"));
  assert.equal(modelTools.length, 12, `expected 12 model-facing tools, got ${modelTools.length}: ${modelTools.map((x) => x.name).join(", ")}`);

  const threadRes = await executeTool(rt, "app_read_thread", { swarmId, rootSeq: root.post.seq });
  assert.ok(JSON.stringify(threadRes).includes("Keep it 44px single row."));

  const artRes = await executeTool(rt, "app_read_artifact", { swarmId, id: "spec-1" });
  assert.ok(JSON.stringify(artRes).includes("# Spec"));

  const chRes = await executeTool(rt, "app_create_channel", { swarmId, channel: "perf", topic: "Perf notes" });
  assert.ok(JSON.stringify(chRes).includes("perf"));

  assert.throws(() => buildWorkerDetail(rt, { swarmId, name: "nonexistent" }), /not found/i);
});

test("3. buildDashboardState and buildWorkerDetail expose derived taskDone for live waiting workers", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });

  const rt = new SwarmRuntime(dataDir, { appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }) });
  t.after(async () => { await rt.close(); });

  const meta = rt.setTitle({ title: "TaskDone State Check", cwd: workDir, contextId: "ctx-td-1" });
  const swarmId = meta.swarmId;
  rt.board.addMemberRecord(swarmId, { name: "done-w", engine: "codex", collab: true, state: "waiting", turns: 1, channels: ["main"] });
  rt.board.addMemberRecord(swarmId, { name: "idle-w", engine: "codex", collab: true, state: "waiting", turns: 0, channels: ["main"] });
  rt.board.addMemberRecord(swarmId, { name: "pure-done", engine: "dsh", collab: false, pure: true, state: "waiting", turns: 1, channels: ["main"] });
  rt.board.appendPost(swarmId, { agent: "done-w", channel: "main", text: "[done] finished cleanly" });

  const dash = buildDashboardState(rt, { swarmId });
  const byName = Object.fromEntries(dash.currentSwarm.members.map((m) => [m.name, m]));
  assert.equal(byName["done-w"].taskDone, true);
  assert.equal(byName["idle-w"].taskDone, false);
  assert.equal(byName["pure-done"].taskDone, true);
  assert.equal(byName.coordinator.taskDone, false);

  const detail = buildWorkerDetail(rt, { swarmId, name: "done-w", includeGit: false });
  assert.equal(detail.member.taskDone, true);
});

test("4. empty swarm2_dashboard({}) stays unbound and exposes only aux_pane entrypoint", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });

  const rt = new SwarmRuntime(dataDir, { appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }) });
  t.after(async () => { await rt.close(); });

  const meta = rt.setTitle({ title: "Other Conversation Swarm", cwd: workDir, contextId: "ctx-other" });
  const swarmId = meta.swarmId;
  assert.equal(rt.board.getActiveSwarmId(), swarmId);

  for (const args of [{}, { swarmId: "  ", contextId: "" }]) {
    const st = buildDashboardState(rt, args);
    assert.equal(st.currentSwarm, null);
    assert.equal(st.selectedSwarmId, null);
    assert.equal(st.selectionSource, "unbound");
    assert.equal(st.selectionError, null);
  }

  const res = await executeTool(rt, "swarm2_dashboard", {});
  assert.match(res.text, /No swarm bound/i);
  assert.equal(res.structuredContent.currentSwarm, null);

  const explicit = buildDashboardState(rt, { swarmId });
  assert.equal(explicit.selectionSource, "explicit");
  assert.equal(explicit.currentSwarm?.meta?.swarmId, swarmId);

  const byCtx = buildDashboardState(rt, { contextId: "ctx-other" });
  assert.equal(byCtx.selectionSource, "context");
  assert.equal(byCtx.currentSwarm?.meta?.swarmId, swarmId);

  const dashTool = TOOLS.find((tool) => tool.name === "swarm2_dashboard");
  assert.deepEqual(
    dashTool._meta["com.google.antigravity/ui"].entrypoints,
    [{ type: "aux_pane", title: "Swarm²", hideFloatingComposer: true }]
  );
});

test("5. hostConversationId auto-binds per conversation, isolates new chats, and adopts legacy swarms", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });

  const rt = new SwarmRuntime(dataDir, { appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }) });
  t.after(async () => { await rt.close(); });

  // Conv A creates Swarm A with no explicit contextId
  const initA = await executeTool(rt, "swarm2_session", { action: "init", title: "Swarm A", cwd: workDir }, { hostConversationId: "conv-A" });
  const idA = initA.structuredContent.swarmId;
  const dashA1 = await executeTool(rt, "swarm2_dashboard", {}, { hostConversationId: "conv-A" });
  assert.equal(dashA1.structuredContent.selectionSource, "context");
  assert.equal(dashA1.structuredContent.currentSwarm?.meta?.swarmId, idA);

  // Conv B creates Swarm B with custom contextId -> both custom-b and conv-B bind, conv-A stays isolated
  const initB = await executeTool(rt, "swarm2_session", { action: "init", title: "Swarm B", cwd: workDir, contextId: "custom-b" }, { hostConversationId: "conv-B" });
  const idB = initB.structuredContent.swarmId;
  const dashB = await executeTool(rt, "swarm2_dashboard", {}, { hostConversationId: "conv-B" });
  assert.equal(dashB.structuredContent.selectionSource, "context");
  assert.equal(dashB.structuredContent.currentSwarm?.meta?.swarmId, idB);

  const dashA2 = await executeTool(rt, "swarm2_dashboard", {}, { hostConversationId: "conv-A" });
  assert.equal(dashA2.structuredContent.selectionSource, "context");
  assert.equal(dashA2.structuredContent.currentSwarm?.meta?.swarmId, idA);

  // Brand-new empty Conv C stays isolated (context_unbound)
  const dashC = await executeTool(rt, "swarm2_dashboard", {}, { hostConversationId: "conv-C" });
  assert.equal(dashC.structuredContent.selectionSource, "context_unbound");
  assert.equal(dashC.structuredContent.currentSwarm, null);

  // Legacy swarm with no contextId touched by Conv D auto-binds to conv-D
  const legacyMeta = rt.setTitle({ title: "Legacy Swarm", cwd: workDir, contextId: null, newSwarm: true });
  const legacyId = legacyMeta.swarmId;
  await executeTool(rt, "swarm2_read", { swarmId: legacyId }, { hostConversationId: "conv-D" });
  const dashD = await executeTool(rt, "swarm2_dashboard", {}, { hostConversationId: "conv-D" });
  assert.equal(dashD.structuredContent.selectionSource, "context");
  assert.equal(dashD.structuredContent.currentSwarm?.meta?.swarmId, legacyId);
});

test("6. root_conversation_id binds subagent swarms and unqualified status never hijacks", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });

  const rt = new SwarmRuntime(dataDir, { appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }) });
  t.after(async () => { await rt.close(); });

  // Subagent creates a swarm with hostRootConversationId -> root conversation resolves it
  const subInit = await executeTool(
    rt,
    "swarm2_session",
    { action: "init", title: "Subagent Swarm", cwd: workDir },
    { hostConversationId: "conv-sub", hostRootConversationId: "conv-root" }
  );
  const subSwarmId = subInit.structuredContent.swarmId;
  const rootDash = await executeTool(rt, "swarm2_dashboard", {}, { hostConversationId: "conv-root" });
  assert.equal(rootDash.structuredContent.selectionSource, "context");
  assert.equal(rootDash.structuredContent.currentSwarm?.meta?.swarmId, subSwarmId);

  // Fresh conversation calling unqualified status must NOT hijack another conversation's swarm
  await executeTool(rt, "swarm2_session", { action: "status" }, { hostConversationId: "conv-fresh" });
  const freshDash = await executeTool(rt, "swarm2_dashboard", {}, { hostConversationId: "conv-fresh" });
  assert.equal(freshDash.structuredContent.selectionSource, "context_unbound");
  assert.equal(freshDash.structuredContent.currentSwarm, null);
});

test("7. swarm2_session(action:'plan') writes plan.json, surfaces in dashboard state, and validates threads", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });

  const rt = new SwarmRuntime(dataDir, { appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }) });
  t.after(async () => { await rt.close(); });

  const init = await executeTool(rt, "swarm2_session", { action: "init", title: "Planned Swarm", cwd: workDir }, { hostConversationId: "conv-plan" });
  const sid = init.structuredContent.swarmId;

  const planRes = await executeTool(rt, "swarm2_session", {
    action: "plan",
    goal: { title: "Ship parser rewrite", line: "Refactor lexer, verify tests." },
    tasks: { parser: "Rewrite parser core", verifier: "Run regression tests" },
    threads: [
      { id: "t-parse", title: "Parser Core", goal: "Clean AST output.", tasks: ["parser", "verifier"] },
    ],
  }, { hostConversationId: "conv-plan" });
  assert.equal(planRes.structuredContent.swarmId, sid);
  assert.equal(planRes.structuredContent.plan.threads.length, 1);

  const dash = buildDashboardState(rt, { swarmId: sid });
  assert.deepEqual(dash.currentSwarm.plan, {
    goal: { title: "Ship parser rewrite", line: "Refactor lexer, verify tests." },
    tasks: { parser: "Rewrite parser core", verifier: "Run regression tests" },
    threads: [{ id: "t-parse", title: "Parser Core", goal: "Clean AST output.", tasks: ["parser", "verifier"] }],
  });

  // More than 6 threads must fail validation
  await assert.rejects(
    () => executeTool(rt, "swarm2_session", {
      action: "plan",
      goal: { title: "Too many" },
      tasks: {},
      threads: Array.from({ length: 7 }, (_, i) => ({ title: `T${i}`, tasks: [] })),
    }, { hostConversationId: "conv-plan" }),
    /at most 6/i
  );
});

test("8. swarm2_spawn thread/taskSummary, planHint, helper inheritance, and init goal/threads", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });

  const rt = new SwarmRuntime(dataDir, {
    appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }),
    dshBin: MOCK_DSH,
  });
  t.after(async () => { await rt.close(); });

  // init with goal + threads writes initial plan.json
  const init = await executeTool(rt, "swarm2_session", {
    action: "init",
    title: "Auto Plan Swarm",
    cwd: workDir,
    goal: { title: "Ship v2", line: "Refactor core and verify." },
    threads: [{ id: "core-api", title: "Core API", goal: "Clean core.", tasks: [] }],
  }, { hostConversationId: "conv-auto-plan" });
  const sid = init.structuredContent.swarmId;
  const initPlan = rt.board.loadPlan(sid);
  assert.deepEqual(initPlan, {
    goal: { title: "Ship v2", line: "Refactor core and verify." },
    tasks: {},
    threads: [{ id: "core-api", title: "Core API", goal: "Clean core.", tasks: [] }],
  });

  // spawn matching existing thread by title (case-insensitive) + taskSummary
  const sp1 = await executeTool(rt, "swarm2_spawn", {
    name: "core-lead",
    engine: "codex",
    sandbox: "read-only",
    canSpawn: true,
    collab: false,
    thread: "core api",
    taskSummary: "Lead core refactor",
    brief: "Lead the core API refactor.",
  }, { hostConversationId: "conv-auto-plan" });
  assert.equal(sp1.structuredContent.planHint, undefined);
  assert.equal(sp1.structuredContent.planWarning, undefined);

  // spawn matching existing thread by id dedupes into same thread
  await executeTool(rt, "swarm2_spawn", {
    name: "core-check",
    engine: "dsh",
    sandbox: "read-only",
    collab: false,
    thread: "core-api",
    brief: "Verify core API contract.",
  }, { hostConversationId: "conv-auto-plan" });
  let p = rt.board.loadPlan(sid);
  assert.equal(p.threads.length, 1);
  assert.deepEqual(p.threads[0].tasks, ["core-lead", "core-check"]);
  assert.equal(p.tasks["core-lead"], "Lead core refactor");
  assert.equal(p.tasks["core-check"], "Verify core API contract.");

  // Codex worker in a thread spawning a DSH helper inherits parent thread
  rt.spawnWorkers(sid, "core-lead", {
    name: "core-helper",
    engine: "dsh",
    sandbox: "read-only",
    collab: false,
    brief: "Helper scan of core symbols.",
  });
  p = rt.board.loadPlan(sid);
  assert.equal(p.threads.length, 1);
  assert.deepEqual(p.threads[0].tasks, ["core-lead", "core-check", "core-helper"]);

  // spawn without thread emits planHint reminding about "其他"
  const spUngrouped = await executeTool(rt, "swarm2_spawn", {
    name: "stray",
    engine: "dsh",
    sandbox: "read-only",
    collab: false,
    brief: "Ungrouped check.",
  }, { hostConversationId: "conv-auto-plan" });
  assert.match(spUngrouped.structuredContent.planHint || "", /其他/);
  assert.ok(spUngrouped.text.includes("其他"));

  // Fill remaining 5 threads up to cap (total 6)
  for (let i = 2; i <= 6; i++) {
    const r = await executeTool(rt, "swarm2_spawn", {
      name: `w-${i}`,
      engine: "dsh",
      sandbox: "read-only",
      collab: false,
      thread: `Group ${i}`,
      brief: `Work item ${i}.`,
    }, { hostConversationId: "conv-auto-plan" });
    assert.equal(r.structuredContent.planWarning, undefined);
  }
  assert.equal(rt.board.loadPlan(sid).threads.length, 6);

  // 7th distinct thread must NOT throw — returns non-blocking planWarning
  const sp7 = await executeTool(rt, "swarm2_spawn", {
    name: "w-7",
    engine: "dsh",
    sandbox: "read-only",
    collab: false,
    thread: "Overflow Group 7",
    brief: "Overflow work item.",
  }, { hostConversationId: "conv-auto-plan" });
  assert.match(sp7.structuredContent.planWarning || "", /already has 6 threads/i);
  assert.equal(rt.board.loadPlan(sid).threads.length, 6);
  assert.ok(sp7.text.includes("already has 6 threads"));
  await rt.waitForBoard(sid, { mode: "all_done", since: 0, timeoutSec: 10 });
});

test("9. app_export_svg writes sanitized SVG file to SWARM2_EXPORT_DIR and rejects invalid payloads", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const exportDir = path.join(dir, "exports");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  const prevExportDir = process.env.SWARM2_EXPORT_DIR;
  process.env.SWARM2_EXPORT_DIR = exportDir;
  t.after(() => {
    if (prevExportDir === undefined) delete process.env.SWARM2_EXPORT_DIR;
    else process.env.SWARM2_EXPORT_DIR = prevExportDir;
  });

  const rt = new SwarmRuntime(dataDir, {
    appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }),
  });
  t.after(async () => { await rt.close(); });

  const init = await executeTool(rt, "swarm2_session", {
    action: "init",
    title: "Export Test Swarm",
    cwd: workDir,
  }, { hostConversationId: "conv-export" });
  const sid = init.structuredContent.swarmId;

  const sampleSvg = '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#fff"/></svg>';
  const res = await executeTool(rt, "app_export_svg", {
    swarmId: sid,
    graphMode: "mentions",
    filename: "../../evil/path/my graph!.svg",
    svg: sampleSvg,
  });
  assert.ok(res.structuredContent.path.startsWith(exportDir + path.sep));
  assert.equal(path.dirname(res.structuredContent.path), exportDir);
  assert.ok(res.structuredContent.filename.endsWith(".svg"));
  assert.ok(!res.structuredContent.filename.includes(".."));
  assert.ok(!res.structuredContent.filename.includes("/"));
  assert.equal(fs.readFileSync(res.structuredContent.path, "utf8"), sampleSvg);
  assert.equal(res.structuredContent.bytes, Buffer.byteLength(sampleSvg, "utf8"));
  assert.ok(res.structuredContent.displayPath);

  await assert.rejects(
    () => executeTool(rt, "app_export_svg", { swarmId: sid, svg: "<html>not svg</html>" }),
    /missing <svg>/i
  );
  await assert.rejects(
    () => executeTool(rt, "app_export_svg", { swarmId: sid, svg: "   " }),
    /non-empty string/i
  );
});
