#!/usr/bin/env node
/**
 * Deterministic mock Antigravity CLI (`agy`).
 * Supports:
 * - `agy models` -> prints `Fetching available models...` + `<slug>\t<displayName>` lines
 * - `agy -p --output-format stream-json ...` -> supports [[EDIT:relpath=content]],
 *   [[SPAWN_HELPER:{...}]], [[POST:...]], and [[REPLY:...]].
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);

if (argv[0] === "models") {
  if (process.env.MOCK_AGY_MODELS_FAIL === "1") {
    process.stderr.write("failed to fetch models\n");
    process.exit(1);
  }
  process.stdout.write([
    "\r⠋ Fetching available models...\rFetching available models...",
    "gemini-4-neon-high\tGemini Neon (High)",
    "gemini-4-neon-medium\tGemini Neon (Medium)",
    "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
    "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
    "",
  ].join("\n"));
  process.exit(0);
}

const argVal = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};

const model = argVal("--model") || "gemini-4-neon-medium";
const effort = argVal("--effort") || "medium";
const mode = argVal("--mode") || null;
const resumeId = argVal("--conversation");
const settingsPath = argVal("--settings");
const pure = argv.includes("--disable-slash-commands");
const hasSandbox = argv.includes("--sandbox");
const skipPerms = argv.includes("--dangerously-skip-permissions");
const settingsCfg = settingsPath && fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, "utf8")) : null;
const mcpSwarm = settingsCfg?.mcpServers?.swarm2 || null;

const sessionId = resumeId && !pure ? resumeId : `agy-${crypto.randomBytes(4).toString("hex")}`;
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const prompt = Buffer.concat(chunks).toString("utf8");

if (process.env.MOCK_AGY_LOG) {
  fs.appendFileSync(process.env.MOCK_AGY_LOG, JSON.stringify({
    argv,
    sessionId,
    resumeId,
    model,
    effort,
    mode,
    pure,
    hasSandbox,
    skipPerms,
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
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "mock-agy", version: "1.0" } },
    }) + "\n");
  });
}

emit({ type: "system", subtype: "init", conversation_id: sessionId, model, cwd: process.cwd() });

for (const m of prompt.matchAll(/\[\[EDIT:([^=\]]+)=([^\]]*)\]\]/g)) {
  const target = path.resolve(process.cwd(), m[1].trim());
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, m[2], "utf8");
  const id = `tu-${crypto.randomBytes(3).toString("hex")}`;
  emit({ type: "assistant", conversation_id: sessionId, message: { content: [{ type: "tool_use", id, name: "edit_file", input: { file_path: target } }] } });
  emit({ type: "user", conversation_id: sessionId, message: { content: [{ type: "tool_result", tool_use_id: id, content: `Edited ${m[1]}` }] } });
}

for (const m of prompt.matchAll(/\[\[SPAWN_HELPER:(\{[\s\S]*?\})\]\]/g)) {
  const args = JSON.parse(m[1]);
  const id = `tu-${crypto.randomBytes(3).toString("hex")}`;
  emit({ type: "assistant", conversation_id: sessionId, message: { content: [{ type: "tool_use", id, name: "mcp__swarm2__spawn_helper", input: args }] } });
  const res = await callMcpTool("spawn_helper", args);
  emit({ type: "user", conversation_id: sessionId, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: res.isError, content: res.text }] } });
}

for (const m of prompt.matchAll(/\[\[POST:([\s\S]*?)\]\]/g)) {
  const id = `tu-${crypto.randomBytes(3).toString("hex")}`;
  emit({ type: "assistant", conversation_id: sessionId, message: { content: [{ type: "tool_use", id, name: "mcp__swarm2__post_message", input: { text: m[1] } }] } });
  const res = await callMcpTool("post_message", { text: m[1] });
  emit({ type: "user", conversation_id: sessionId, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: res.isError, content: res.text }] } });
}

const replyMatch = prompt.match(/\[\[REPLY:([\s\S]*?)\]\]/);
const finalText = replyMatch ? replyMatch[1] : `AGY_DONE(${model}/${effort})`;

emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: finalText } } });
emit({ type: "assistant", conversation_id: sessionId, message: { content: [{ type: "text", text: finalText }], usage: { input_tokens: 80, output_tokens: 20, cache_read_input_tokens: 5 } } });
emit({ type: "result", conversation_id: sessionId, subtype: "success", is_error: false, result: finalText, usage: { input_tokens: 80, output_tokens: 20, cache_read_input_tokens: 5 } });
