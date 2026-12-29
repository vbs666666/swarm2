#!/usr/bin/env node
/**
 * Deterministic mock Claude Code CLI (`claude -p --output-format stream-json --verbose ...`)
 * Supports MCP bridge calls ([[SPAWN_HELPER:{...}]], [[POST:...]]),
 * [[EDIT:relpath=content]], and [[REPLY:...]].
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
const argVal = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};

const model = argVal("--model") || "sonnet";
const effort = argVal("--effort") || "medium";
const resumeId = argVal("--resume");
const forkSession = argv.includes("--fork-session");
const mcpCfgPath = argVal("--mcp-config");
const permissionMode = argVal("--permission-mode") || "dontAsk";
const mcpCfg = mcpCfgPath && fs.existsSync(mcpCfgPath) ? JSON.parse(fs.readFileSync(mcpCfgPath, "utf8")) : null;
const mcpSwarm = mcpCfg?.mcpServers?.swarm2 || null;

const sessionId = resumeId && !forkSession ? resumeId : `claude-${crypto.randomBytes(4).toString("hex")}`;
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const prompt = Buffer.concat(chunks).toString("utf8");

if (process.env.MOCK_CLAUDE_LOG) {
  fs.appendFileSync(process.env.MOCK_CLAUDE_LOG, JSON.stringify({
    argv,
    sessionId,
    resumeId,
    forkSession,
    model,
    effort,
    permissionMode,
    hasMcp: Boolean(mcpSwarm),
    mcpEnv: mcpSwarm?.env || null,
    prompt,
  }) + "\n");
}

async function callMcpTool(tool, args) {
  if (!mcpSwarm) throw new Error("No swarm2 MCP server configured");
  return new Promise((resolve, reject) => {
    const child = spawn(mcpSwarm.command, mcpSwarm.args || [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(mcpSwarm.env || {}) },
    });
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (l) => {
      if (!l.trim()) return;
      try {
        const m = JSON.parse(l);
        if (m.id === 1) {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } }) + "\n");
        } else if (m.id === 2) {
          const out = m.result?.content?.[0]?.text || "";
          child.stdin.end();
          resolve({ isError: Boolean(m.result?.isError), text: out });
        }
      } catch {}
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "mock-claude", version: "1.0" } },
    }) + "\n");
  });
}

emit({ type: "system", subtype: "init", session_id: sessionId, model, cwd: process.cwd() });

for (const m of prompt.matchAll(/\[\[EDIT:([^=\]]+)=([^\]]*)\]\]/g)) {
  const target = path.resolve(process.cwd(), m[1].trim());
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, m[2], "utf8");
  const id = `tu-${crypto.randomBytes(3).toString("hex")}`;
  emit({ type: "assistant", session_id: sessionId, message: { content: [{ type: "tool_use", id, name: "Edit", input: { file_path: target } }] } });
  emit({ type: "user", session_id: sessionId, message: { content: [{ type: "tool_result", tool_use_id: id, content: `Edited ${m[1]}` }] } });
}

for (const m of prompt.matchAll(/\[\[SPAWN_HELPER:(\{[\s\S]*?\})\]\]/g)) {
  const args = JSON.parse(m[1]);
  const id = `tu-${crypto.randomBytes(3).toString("hex")}`;
  emit({ type: "assistant", session_id: sessionId, message: { content: [{ type: "tool_use", id, name: "mcp__swarm2__spawn_helper", input: args }] } });
  const res = await callMcpTool("spawn_helper", args);
  emit({ type: "user", session_id: sessionId, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: res.isError, content: res.text }] } });
}

for (const m of prompt.matchAll(/\[\[POST:([\s\S]*?)\]\]/g)) {
  const id = `tu-${crypto.randomBytes(3).toString("hex")}`;
  emit({ type: "assistant", session_id: sessionId, message: { content: [{ type: "tool_use", id, name: "mcp__swarm2__post_message", input: { text: m[1] } }] } });
  const res = await callMcpTool("post_message", { text: m[1] });
  emit({ type: "user", session_id: sessionId, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: res.isError, content: res.text }] } });
}

const replyMatch = prompt.match(/\[\[REPLY:([\s\S]*?)\]\]/);
const finalText = replyMatch ? replyMatch[1] : `CLAUDE_DONE(${model}/${effort})`;

emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: finalText } } });
emit({ type: "assistant", session_id: sessionId, message: { content: [{ type: "text", text: finalText }], usage: { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 10 } } });
emit({ type: "result", session_id: sessionId, subtype: "success", is_error: false, result: finalText, usage: { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 10 } });
