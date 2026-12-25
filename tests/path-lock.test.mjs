import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AppServerClient } from "../server/engines/codex-driver.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";
import { CrossProcessSlotPool } from "../server/slot-lock.mjs";

const MOCK_APP_SERVER = path.resolve(import.meta.dirname, "mock-app-server.mjs");

function makeTempDir(t, prefix = "swarm2-lock-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Tester");
  fs.writeFileSync(path.join(dir, "README.md"), "# base\n", "utf8");
  git("add", ".");
  git("commit", "-m", "initial");
}

async function waitFor(fn, timeoutMs = 10_000, stepMs = 30) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

test("1. CrossProcessSlotPool: disjoint parallel writes, overlap serialization, omitted wildcard exclusive lock, and parent->child sub-lease", async (t) => {
  const dir = makeTempDir(t);
  const pool = new CrossProcessSlotPool(path.join(dir, "locks"), () => 8);
  const root = path.resolve(dir, "repo");

  // Disjoint writes claim simultaneously
  const a = pool._tryClaim({
    key: "s1:a",
    pid: process.pid,
    swarmId: "s1",
    name: "a",
    addedBy: "coordinator",
    isWriter: true,
    workspaceMode: "shared",
    checkoutRoot: root,
    ownedPaths: ["src/a"],
  });
  assert.equal(a.claimed, true);

  const b = pool._tryClaim({
    key: "s1:b",
    pid: process.pid,
    swarmId: "s1",
    name: "b",
    addedBy: "coordinator",
    isWriter: true,
    workspaceMode: "shared",
    checkoutRoot: root,
    ownedPaths: ["src/b"],
  });
  assert.equal(b.claimed, true, "disjoint ownedPaths must run in parallel");

  // Overlapping write is rejected with path_lock_conflict
  const c = pool._tryClaim({
    key: "s1:c",
    pid: process.pid,
    swarmId: "s1",
    name: "c",
    addedBy: "coordinator",
    isWriter: true,
    workspaceMode: "shared",
    checkoutRoot: root,
    ownedPaths: ["src/a/sub.js"],
  });
  assert.equal(c.claimed, false);
  assert.equal(c.reason, "path_lock_conflict");
  assert.equal(c.blockingWorker, "a");
  assert.ok(Array.isArray(c.conflictingPaths) && c.conflictingPaths.length > 0);

  // Omitted ownedPaths = ["*"] = full exclusive lock, blocked by active writer "a"
  const wildcard = pool._tryClaim({
    key: "s1:wild",
    pid: process.pid,
    swarmId: "s1",
    name: "wild",
    addedBy: "coordinator",
    isWriter: true,
    workspaceMode: "shared",
    checkoutRoot: root,
    ownedPaths: ["*"],
  });
  assert.equal(wildcard.claimed, false);
  assert.equal(wildcard.reason, "path_lock_conflict");

  // Parent -> child sub-lease inside parent's ownedPaths succeeds without deadlock!
  const child1 = pool._tryClaim({
    key: "s1:child1",
    pid: process.pid,
    swarmId: "s1",
    name: "child1",
    addedBy: "a",
    isWriter: true,
    workspaceMode: "shared",
    checkoutRoot: root,
    ownedPaths: ["src/a/part1"],
  });
  assert.equal(child1.claimed, true, "parent->child sub-lease must succeed without deadlock");

  // Overlapping sibling under same parent serializes!
  const child2 = pool._tryClaim({
    key: "s1:child2",
    pid: process.pid,
    swarmId: "s1",
    name: "child2",
    addedBy: "a",
    isWriter: true,
    workspaceMode: "shared",
    checkoutRoot: root,
    ownedPaths: ["src/a/part1/file.js"],
  });
  assert.equal(child2.claimed, false);
  assert.equal(child2.reason, "path_lock_conflict");
  assert.equal(child2.blockingWorker, "child1");

  // Child escaping parent's ownedPaths into b's scope fails with path_lock_conflict
  const badChild = pool._tryClaim({
    key: "s1:bad",
    pid: process.pid,
    swarmId: "s1",
    name: "bad",
    addedBy: "a",
    isWriter: true,
    workspaceMode: "shared",
    checkoutRoot: root,
    ownedPaths: ["src/b/hack.js"],
  });
  assert.equal(badChild.claimed, false);
  assert.equal(badChild.reason, "path_lock_conflict");

  // Active path locks listing
  const active = pool.listActivePathLocks("s1");
  assert.equal(active.length, 3); // a, b, child1

  // Release slots cleanly
  pool.release("s1:child1");
  pool.release("s1:a");
  pool.release("s1:b");
  assert.equal(pool.listActivePathLocks("s1").length, 0);
});

test("2. Runtime scopeViolation watchdog detects fileChange outside ownedPaths and warns @coordinator once per path", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });

  const rt = new SwarmRuntime(dataDir, { appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }) });
  t.after(async () => { await rt.close(); });

  const meta = rt.setTitle({ title: "Scope Watchdog", cwd: workDir, contextId: "ctx-scope-1" });
  const swarmId = meta.swarmId;

  rt.spawnWorkers(swarmId, "coordinator", {
    name: "scoped-w",
    engine: "codex",
    sandbox: "workspace-write",
    ownedPaths: ["src/allowed"],
    collab: true,
    brief: "Edit files [[FILECHANGE:src/allowed/ok.js=1]] [[FILECHANGE:src/forbidden/oops.js=2]] [[FILECHANGE:src/forbidden/oops.js=3]] [[REPLY:done]]",
  });

  await waitFor(() => {
    const m = rt.board.resolveSwarm(swarmId).members["scoped-w"];
    return m.turns >= 1 && m.state === "waiting";
  });

  const member = rt.board.resolveSwarm(swarmId).members["scoped-w"];
  assert.ok(Array.isArray(member.scopeViolations) && member.scopeViolations.length === 1,
    `expected 1 deduped scopeViolation, got ${JSON.stringify(member.scopeViolations)}`);
  assert.ok(JSON.stringify(member.scopeViolations[0]).includes("src/forbidden/oops.js"));

  const warningPosts = rt.board.resolveSwarm(swarmId).posts.filter((p) =>
    p.agent === "monitor" && p.kind === "system" && p.text.includes("src/forbidden/oops.js")
  );
  assert.equal(warningPosts.length, 1, "coordinator warning should be posted once (deduped per worker+path)");
});

test("3. Default workspace is shared (never auto-creates worktrees); manual workspace:'worktree' + check/integrate", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  initGitRepo(workDir);

  const rt = new SwarmRuntime(dataDir, { appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }) });
  t.after(async () => { await rt.close(); });

  const meta = rt.setTitle({ title: "Worktree Policy", cwd: workDir, contextId: "ctx-wt-1" });
  const swarmId = meta.swarmId;

  // Default shared workspace writer
  rt.spawnWorkers(swarmId, "coordinator", {
    name: "shared-w",
    engine: "codex",
    sandbox: "workspace-write",
    ownedPaths: ["docs"],
    brief: "Shared write [[REPLY:ok]]",
  });
  await waitFor(() => {
    const m = rt.board.resolveSwarm(swarmId).members["shared-w"];
    return m.turns >= 1 && m.state === "waiting";
  });
  const sharedMember = rt.board.resolveSwarm(swarmId).members["shared-w"];
  assert.equal(sharedMember.workspace.mode, "shared");
  assert.equal(fs.realpathSync(sharedMember.workspace.actualCwd), fs.realpathSync(workDir));
  const wtListAfterShared = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: workDir, encoding: "utf8" });
  assert.equal((wtListAfterShared.match(/^worktree /gm) || []).length, 1, "default shared writer must NEVER create a git worktree");

  // Explicit manual worktree writers (2 required for mergeCheck)
  rt.spawnWorkers(swarmId, "coordinator", {
    name: "wt-w",
    engine: "codex",
    sandbox: "workspace-write",
    workspace: "worktree",
    brief: "Worktree write [[FILECHANGE:wt-file.txt=from worktree\n]] [[REPLY:wt ok]]",
  });
  rt.spawnWorkers(swarmId, "coordinator", {
    name: "wt-w2",
    engine: "codex",
    sandbox: "workspace-write",
    workspace: "worktree",
    brief: "Worktree write 2 [[FILECHANGE:wt-file-2.txt=from worktree 2\n]] [[REPLY:wt2 ok]]",
  });
  await waitFor(() => {
    const ms = rt.board.resolveSwarm(swarmId).members;
    return ms["wt-w"].turns >= 1 && ms["wt-w"].state === "waiting" && ms["wt-w2"].turns >= 1 && ms["wt-w2"].state === "waiting";
  });
  const wtMember = rt.board.resolveSwarm(swarmId).members["wt-w"];
  const wtMember2 = rt.board.resolveSwarm(swarmId).members["wt-w2"];
  assert.equal(wtMember.workspace.mode, "worktree");
  assert.notEqual(path.resolve(wtMember.workspace.actualCwd), path.resolve(workDir));

  // Commit inside both worktrees so merge check & integrate work cleanly
  execFileSync("git", ["add", "wt-file.txt"], { cwd: wtMember.workspace.actualCwd });
  execFileSync("git", ["commit", "-m", "add wt-file"], { cwd: wtMember.workspace.actualCwd });
  execFileSync("git", ["add", "wt-file-2.txt"], { cwd: wtMember2.workspace.actualCwd });
  execFileSync("git", ["commit", "-m", "add wt-file-2"], { cwd: wtMember2.workspace.actualCwd });

  const check = await rt.runMergeCheck(swarmId);
  assert.ok(check, "runMergeCheck should return overview");
  const integrate = await rt.runIntegrate(swarmId, { workers: ["wt-w", "wt-w2"] });
  assert.ok(integrate, "runIntegrate should succeed");
  assert.ok(fs.existsSync(path.join(workDir, "wt-file.txt")), "integrated file should appear in base repo");
  assert.ok(fs.existsSync(path.join(workDir, "wt-file-2.txt")), "integrated file 2 should appear in base repo");
});

test("4. Network axis & danger-full-access ownedPaths:[] decoupling", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  const logFile = path.join(dir, "app.log");
  fs.mkdirSync(workDir, { recursive: true });
  const prevLog = process.env.MOCK_APP_LOG;
  process.env.MOCK_APP_LOG = logFile;
  t.after(() => {
    if (prevLog === undefined) delete process.env.MOCK_APP_LOG;
    else process.env.MOCK_APP_LOG = prevLog;
  });

  const rt = new SwarmRuntime(dataDir, { appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }) });
  t.after(async () => { await rt.close(); });
  const meta = rt.setTitle({ title: "Network & Full Lock", cwd: workDir, contextId: "ctx-net-1" });
  const swarmId = meta.swarmId;

  // Codex read-only + network:true sends networkAccess:true and holds NO write lock
  const netSpawn = rt.spawnWorkers(swarmId, "coordinator", {
    name: "net-audit",
    engine: "codex",
    sandbox: "read-only",
    network: true,
    brief: "Remote read [[DELAY:250]] [[REPLY:ok]]",
  });
  assert.equal(netSpawn.members[0].network, true);
  assert.deepEqual(netSpawn.members[0].ownedPaths, []);

  // Two danger-full-access workers with explicit ownedPaths:[] run in parallel without write lock
  const full1 = rt.spawnWorkers(swarmId, "coordinator", {
    name: "remote-1",
    engine: "codex",
    sandbox: "danger-full-access",
    ownedPaths: [],
    brief: "Remote op 1 [[DELAY:250]] [[REPLY:ok1]]",
  });
  const full2 = rt.spawnWorkers(swarmId, "coordinator", {
    name: "remote-2",
    engine: "codex",
    sandbox: "danger-full-access",
    ownedPaths: [],
    brief: "Remote op 2 [[DELAY:250]] [[REPLY:ok2]]",
  });
  assert.equal(full1.members[0].network, true);
  assert.deepEqual(full1.members[0].ownedPaths, []);
  assert.deepEqual(full2.members[0].ownedPaths, []);
  assert.ok(full1.trifectaWarning, "danger-full-access + collab=true should emit Lethal Trifecta warning");

  // Omitted ownedPaths on danger-full-access still takes exclusive ["*"] lock
  const fullLock = rt.spawnWorkers(swarmId, "coordinator", {
    name: "local-full",
    engine: "codex",
    sandbox: "danger-full-access",
    brief: "Local full [[REPLY:ok3]]",
  });
  assert.deepEqual(fullLock.members[0].ownedPaths, ["*"]);

  await waitFor(() => {
    const ms = rt.board.resolveSwarm(swarmId).members;
    return ["net-audit", "remote-1", "remote-2", "local-full"].every((n) => ms[n].turns >= 1 && ms[n].state === "waiting");
  });

  const logs = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const roLog = logs.find((l) => l.sandbox === "read-only");
  assert.ok(roLog, "expected read-only turn/start log");
  assert.deepEqual(roLog.sandboxPolicy, { type: "readOnly", networkAccess: true });

  // Direct CrossProcessSlotPool check: danger-full-access with omitted ownedPaths serializes against local writer
  const pool = new CrossProcessSlotPool(path.join(dir, "locks"), () => 8);
  const root = path.resolve(dir, "repo");
  assert.equal(pool._tryClaim({
    key: "s:w1", pid: process.pid, swarmId: "s", name: "w1", addedBy: "coordinator",
    isWriter: true, workspaceMode: "shared", checkoutRoot: root, ownedPaths: ["src"],
  }).claimed, true);
  assert.equal(pool._tryClaim({
    key: "s:r1", pid: process.pid, swarmId: "s", name: "r1", addedBy: "coordinator",
    isWriter: false, workspaceMode: "shared", checkoutRoot: root, ownedPaths: [],
  }).claimed, true, "detached full-access (isWriter:false) must run in parallel with local writer");
  const blocked = pool._tryClaim({
    key: "s:full", pid: process.pid, swarmId: "s", name: "full", addedBy: "coordinator",
    isWriter: true, workspaceMode: "shared", checkoutRoot: root, ownedPaths: ["*"],
  });
  assert.equal(blocked.claimed, false, "omitted ownedPaths (['*']) must serialize against local writer");
  pool.release("s:r1");
  pool.release("s:w1");
});
