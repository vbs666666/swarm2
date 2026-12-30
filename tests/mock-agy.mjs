#!/usr/bin/env node
/**
 * Deterministic mock Antigravity CLI (`agy`) matching real agy 1.6.5 stream-json protocol.
 * - `agy models` -> prints `Fetching available models...` + `<slug>\t<displayName>` lines
 * - Rejects `-p --output-format ...` and `--settings` containing unknown `mcpServers`
 * - Accepts `--input-format stream-json --output-format stream-json` with NDJSON user events
 *   and emits `{ event: "init" | "step_update" | "result" }` with `thinking_tokens` & `cache_read_tokens`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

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

const pIdx = argv.indexOf("-p");
if (pIdx >= 0 && pIdx + 1 < argv.length && argv[pIdx + 1].startsWith("--")) {
  process.stderr.write(`Error: -p took "${argv[pIdx + 1]}" as its prompt, so the intended prompt was left as an argument and ignored.\n`);
  process.exit(1);
}

const argVal = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};

const inputFormat = argVal("--input-format");
const outputFormat = argVal("--output-format");
if (inputFormat !== "stream-json" || outputFormat !== "stream-json") {
  process.stderr.write("Error: mock-agy requires --input-format stream-json --output-format stream-json\n");
  process.exit(1);
}

const settingsRaw = argVal("--settings");
let settingsObj = null;
if (settingsRaw) {
  settingsObj = settingsRaw.trim().startsWith("{")
    ? JSON.parse(settingsRaw)
    : JSON.parse(fs.readFileSync(settingsRaw, "utf8"));
  if (settingsObj && Object.hasOwn(settingsObj, "mcpServers")) {
    process.stderr.write('Error: --settings: unknown setting "mcpServers"\n');
    process.exit(1);
  }
}

const model = argVal("--model") || "gemini-4-neon-medium";
const effort = argVal("--effort") || "medium";
const mode = argVal("--mode") || null;
const resumeId = argVal("--conversation");
const pure = argv.includes("--disable-slash-commands");
const hasSandbox = argv.includes("--sandbox");
const skipPerms = argv.includes("--dangerously-skip-permissions");

const sessionId = resumeId && !pure ? resumeId : `agy-${crypto.randomBytes(4).toString("hex")}`;
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const rawStdin = Buffer.concat(chunks).toString("utf8").trim();
const firstLine = rawStdin.split(/\r?\n/).find((l) => l.trim());
let prompt = "";
if (firstLine) {
  const msg = JSON.parse(firstLine);
  if (msg.event !== "user" || !msg.message) {
    process.stderr.write("Error: expected user event on stdin\n");
    process.exit(1);
  }
  prompt = typeof msg.message.content === "string"
    ? msg.message.content
    : (Array.isArray(msg.message.content) ? msg.message.content.map((b) => b.text || "").join("") : "");
}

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
    settings: settingsObj,
    prompt,
  }) + "\n");
}

emit({
  event: "init",
  conversation_id: sessionId,
  init: { model, cwd: process.cwd(), permission_mode: skipPerms ? "always-proceed" : (settingsObj?.toolPermission || "request-review") },
});

let stepIdx = 0;
emit({ event: "step_update", step_update: { conversation_id: sessionId, step_index: stepIdx++, state: "DONE", step_type: "user_input" } });

for (const m of prompt.matchAll(/\[\[EDIT:([^=\]]+)=([^\]]*)\]\]/g)) {
  const target = path.resolve(process.cwd(), m[1].trim());
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, m[2], "utf8");
  const si = stepIdx++;
  emit({
    event: "step_update",
    step_update: {
      conversation_id: sessionId,
      step_index: si,
      state: "ACTIVE",
      step_type: "tool",
      tool_name: "replace_file_content",
      tool_info: { name: "replace_file_content", parameters: { TargetFile: target } },
    },
  });
  emit({
    event: "step_update",
    step_update: {
      conversation_id: sessionId,
      step_index: si,
      state: "DONE",
      step_type: "tool",
      tool_name: "replace_file_content",
      tool_info: { name: "replace_file_content", parameters: { TargetFile: target }, output: `Edited ${m[1]}` },
    },
  });
}

const replies = [...prompt.matchAll(/\[\[REPLY:([^\]]*)\]\]/g)].map((m) => m[1]);
const finalText = replies.length ? replies[replies.length - 1] : `mock-agy ok: ${prompt.slice(0, 40)}`;
const usage = { input_tokens: 120, output_tokens: 30, thinking_tokens: 18, cache_read_tokens: 60, total_tokens: 150 };
const ansIdx = stepIdx++;
emit({
  event: "step_update",
  step_update: { conversation_id: sessionId, step_index: ansIdx, state: "ACTIVE", step_type: "agent_response", text_delta: finalText },
});
emit({
  event: "step_update",
  step_update: { conversation_id: sessionId, step_index: ansIdx, state: "DONE", step_type: "agent_response", text_delta: "\n", usage },
});
emit({
  event: "result",
  result: {
    conversation_id: sessionId,
    status: "SUCCESS",
    response: `${finalText}\n`,
    duration_seconds: 0.12,
    num_turns: resumeId && !pure ? 2 : 1,
    usage,
  },
});
