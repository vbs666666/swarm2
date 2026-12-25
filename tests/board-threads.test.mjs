import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BoardStore } from "../server/board.mjs";
import { AppServerClient } from "../server/engines/codex-driver.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";

const MOCK_APP_SERVER = path.resolve(import.meta.dirname, "mock-app-server.mjs");

function makeTempDir(t, prefix = "swarm2-board-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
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

function makeBoard(dataDir, workDir) {
  const board = new BoardStore(dataDir);
  const meta = board.createOrRenameSwarm({ title: "Board Thread Test", cwd: workDir, contextId: "ctx-board-1" });
  const swarmId = meta.swarmId;
  board.addMemberRecord(swarmId, { name: "alice", engine: "codex", collab: true, channels: ["main"] });
  board.addMemberRecord(swarmId, { name: "bob", engine: "dsh", collab: true, channels: ["main"] });
  board.addMemberRecord(swarmId, { name: "charlie", engine: "codex", collab: true, channels: ["main"] });
  board.addMemberRecord(swarmId, { name: "pure-w", engine: "dsh", collab: false, pure: true, channels: ["main"] });
  board.createChannel(swarmId, { channel: "design", topic: "Design discussions" });
  board.subscribeChannel(swarmId, { channel: "design", name: "alice" });
  board.subscribeChannel(swarmId, { channel: "design", name: "bob" });
  return { board, swarmId };
}

test("1. #main mention-only vs specialty channel auto-wake vs @#channel", (t) => {
  const dir = makeTempDir(t);
  const { board, swarmId } = makeBoard(path.join(dir, "data"), path.join(dir, "repo"));
  const session = board.resolveSwarm(swarmId);

  const mainMsg = board.appendPost(swarmId, { agent: "alice", channel: "main", text: "general status note" });
  assert.equal(board.doesPostWakeMember(session, "bob", mainMsg), false, "#main without mention must not wake bob");
  assert.equal(board.doesPostWakeMember(session, "coordinator", mainMsg), false, "#main without mention must not wake coordinator");
  assert.equal(board.doesPostWakeMember(session, "alice", mainMsg), false, "author never wakes self");

  const mainMention = board.appendPost(swarmId, { agent: "alice", channel: "main", text: "@bob please check" });
  assert.equal(board.doesPostWakeMember(session, "bob", mainMention), true);
  assert.equal(board.doesPostWakeMember(session, "charlie", mainMention), false);
  assert.equal(board.doesPostWakeMember(session, "coordinator", mainMention), false);

  // Specialty channel auto-wakes subscribed collab workers, NOT unsubscribed workers and NOT coordinator
  const designMsg = board.appendPost(swarmId, { agent: "alice", channel: "design", text: "updated layout tokens" });
  assert.equal(board.doesPostWakeMember(session, "bob", designMsg), true, "subscriber bob auto-wakes in #design");
  assert.equal(board.doesPostWakeMember(session, "charlie", designMsg), false, "non-subscriber charlie stays asleep");
  assert.equal(board.doesPostWakeMember(session, "coordinator", designMsg), false, "coordinator must NOT be woken by specialty channel chatter");

  // @#design wakes subscribers but NOT coordinator
  const chMention = board.appendPost(swarmId, { agent: "charlie", channel: "main", text: "@#design review contrast" });
  assert.equal(board.doesPostWakeMember(session, "alice", chMention), true);
  assert.equal(board.doesPostWakeMember(session, "bob", chMention), true);
  assert.equal(board.doesPostWakeMember(session, "coordinator", chMention), false, "@#channel must NOT wake coordinator");

  // Coordinator wakes only for explicit @coordinator or @all
  const pingCoord = board.appendPost(swarmId, { agent: "alice", channel: "design", text: "@coordinator ready for decision" });
  assert.equal(board.doesPostWakeMember(session, "coordinator", pingCoord), true);

  const pingAll = board.appendPost(swarmId, { agent: "alice", channel: "main", text: "@all release cut" });
  assert.equal(board.doesPostWakeMember(session, "coordinator", pingAll), true);
  assert.equal(board.doesPostWakeMember(session, "bob", pingAll), true);
  assert.equal(board.doesPostWakeMember(session, "pure-w", pingAll), false, "collab:false worker must NOT wake for @all");

  const directPure = board.appendPost(swarmId, { agent: "coordinator", channel: "main", text: "@pure-w run task" });
  assert.equal(board.doesPostWakeMember(session, "pure-w", directPure), true, "collab:false wakes only on direct mention");
});

test("2. replyTo thread participant auto-wake, channel forcing, and thread reads/summaries", (t) => {
  const dir = makeTempDir(t);
  const { board, swarmId } = makeBoard(path.join(dir, "data"), path.join(dir, "repo"));
  const session = board.resolveSwarm(swarmId);

  const root = board.appendPost(swarmId, { agent: "alice", channel: "design", text: "Kickoff topic @charlie" });
  assert.equal(root.replyTo, null);
  assert.equal(root.rootSeq, null);

  // Reply passing a different channel must be forced to target root's channel
  const r1 = board.appendPost(swarmId, { agent: "charlie", channel: "main", replyTo: root.seq, text: "I joined this thread" });
  assert.equal(r1.channel, "design", "replyTo must force channel to root's channel");
  assert.equal(r1.rootSeq, root.seq);
  assert.equal(r1.replyTo, root.seq);

  // Reply to a reply must keep rootSeq pointing to root
  const r2 = board.appendPost(swarmId, { agent: "alice", replyTo: r1.seq, text: "Thanks for joining" });
  assert.equal(r2.rootSeq, root.seq);
  assert.equal(r2.replyTo, r1.seq);
  assert.equal(r2.channel, "design");

  // Thread participants (alice, charlie) auto-wake on replies; non-participant bob is NOT woken by replyTo alone if we test a #main thread
  const mainRoot = board.appendPost(swarmId, { agent: "alice", channel: "main", text: "Main thread root @charlie" });
  const mainReply = board.appendPost(swarmId, { agent: "charlie", replyTo: mainRoot.seq, text: "sub-topic reply without mentions" });
  assert.equal(board.doesPostWakeMember(session, "alice", mainReply), true, "thread author alice auto-wakes on reply");
  assert.equal(board.doesPostWakeMember(session, "bob", mainReply), false, "non-participant bob stays asleep on #main thread reply");
  assert.equal(board.doesPostWakeMember(session, "coordinator", mainReply), false, "coordinator stays asleep on thread reply without @coordinator");

  const participants = board.getThreadParticipants(session, mainRoot.seq);
  assert.ok(participants.has("alice"));
  assert.ok(participants.has("charlie"));
  assert.ok(!participants.has("bob"));

  const threadData = board.getThreadPosts(swarmId, mainRoot.seq);
  assert.equal(threadData.root.seq, mainRoot.seq);
  assert.equal(threadData.replies.length, 1);
  assert.equal(threadData.channel, "main");

  const summaries = board.getThreadSummaries(swarmId);
  assert.equal(summaries[String(root.seq)].replyCount, 2);
  assert.equal(summaries[String(root.seq)].lastReplySeq, r2.seq);
  assert.equal(summaries[String(mainRoot.seq)].replyCount, 1);

  const topLevel = board.readPosts(swarmId, { viewer: "coordinator", topLevelOnly: true });
  assert.ok(topLevel.messages.every((p) => p.rootSeq == null));
  assert.equal(topLevel.messages.length, 2);

  const onlyThread = board.readPosts(swarmId, { viewer: "coordinator", threadRoot: root.seq });
  assert.deepEqual(onlyThread.messages.map((p) => p.seq), [root.seq, r1.seq, r2.seq]);
});

test("3. silent:true wakes nobody (even with @coordinator or @all)", (t) => {
  const dir = makeTempDir(t);
  const { board, swarmId } = makeBoard(path.join(dir, "data"), path.join(dir, "repo"));
  const session = board.resolveSwarm(swarmId);

  const p = board.appendPost(swarmId, {
    agent: "alice",
    channel: "design",
    silent: true,
    text: "@coordinator @bob @all silent FYI note",
  });
  assert.equal(p.silent, true);
  assert.equal(board.doesPostWakeMember(session, "coordinator", p), false);
  assert.equal(board.doesPostWakeMember(session, "bob", p), false);
  assert.equal(board.doesPostWakeMember(session, "charlie", p), false);
  assert.equal(board.doesPostWakeMember(session, "pure-w", p), false);
});

test("4. swarm2_wait(mode:'all_done') waits until all live workers finish and wakes coordinator once", async (t) => {
  const dir = makeTempDir(t);
  const dataDir = path.join(dir, "data");
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });

  const rt = new SwarmRuntime(dataDir, { appServer: new AppServerClient({ codexBin: MOCK_APP_SERVER }) });
  t.after(async () => { await rt.close(); });

  const meta = rt.setTitle({ title: "All Done Wait Test", cwd: workDir, contextId: "ctx-wait-1" });
  const swarmId = meta.swarmId;

  rt.spawnWorkers(swarmId, "coordinator", {
    name: "w-fast",
    engine: "codex",
    collab: true,
    brief: "Fast task [[DELAY:80]] [[REPLY:fast finished]]",
  });
  rt.spawnWorkers(swarmId, "coordinator", {
    name: "w-slow",
    engine: "codex",
    collab: true,
    brief: "Slow task [[DELAY:350]] [[REPLY:slow finished]]",
  });

  const t0 = Date.now();
  const res = await rt.waitForBoard(swarmId, { mode: "all_done", since: 0, timeoutSec: 10 });
  const elapsed = Date.now() - t0;

  assert.ok(elapsed >= 250, `expected all_done to wait for slower worker, elapsed=${elapsed}ms`);
  assert.equal(rt.board.resolveSwarm(swarmId).members["w-fast"].state, "waiting");
  assert.equal(rt.board.resolveSwarm(swarmId).members["w-slow"].state, "waiting");
  assert.ok(res, "waitForBoard must return consolidated result");
  const summaryText = JSON.stringify(res);
  assert.ok(summaryText.includes("w-fast"));
  assert.ok(summaryText.includes("w-slow"));
});

test("5. computeMemberTaskDone covers [done], self follow-up, re-wake reset, [blocked], standalone fast path, and swarm closeout", (t) => {
  const dir = makeTempDir(t);
  const { board, swarmId } = makeBoard(path.join(dir, "data"), path.join(dir, "repo"));
  const session = board.resolveSwarm(swarmId);

  // Initially waiting with no turns/posts -> false
  assert.equal(board.computeMemberTaskDone(session, "alice"), false);

  // [done] post while still live/waiting -> true
  board.appendPost(swarmId, { agent: "alice", channel: "main", text: "[done] finished part 1" });
  assert.equal(board.computeMemberTaskDone(session, "alice"), true);

  // Self follow-up without [done] stays true
  board.appendPost(swarmId, { agent: "alice", channel: "main", text: "@coordinator artifact ready" });
  assert.equal(board.computeMemberTaskDone(session, "alice"), true);

  // Subsequent coordinator mention resets completion -> false until new [done]
  board.appendPost(swarmId, { agent: "coordinator", channel: "main", text: "@alice please also check part 2" });
  assert.equal(board.computeMemberTaskDone(session, "alice"), false);
  board.appendPost(swarmId, { agent: "alice", channel: "main", text: "[done] part 2 complete" });
  assert.equal(board.computeMemberTaskDone(session, "alice"), true);

  // [blocked] after [done] resets completion -> false
  board.appendPost(swarmId, { agent: "alice", channel: "main", text: "[blocked] waiting on fixture" });
  assert.equal(board.computeMemberTaskDone(session, "alice"), false);

  // Standalone fast-path worker with 1 completed turn -> true
  board.updateMember(swarmId, "pure-w", { turns: 1, state: "waiting" });
  assert.equal(board.computeMemberTaskDone(session, "pure-w"), true);

  // Coordinator [done] closeout marks idle workers with turns>=1 & no error as done, keeps errored workers false
  board.updateMember(swarmId, "bob", { turns: 1, state: "waiting", lastError: null });
  board.updateMember(swarmId, "charlie", { turns: 1, state: "waiting", lastError: { code: "err", message: "boom" } });
  board.appendPost(swarmId, { agent: "coordinator", channel: "main", text: "[done] All wave tasks wrapped." });
  assert.ok(session.meta.doneAt);
  assert.equal(board.computeMemberTaskDone(session, "bob"), true);
  assert.equal(board.computeMemberTaskDone(session, "charlie"), false);
});
