#!/usr/bin/env node
/**
 * Deterministic mock Gemini CLI (`gemini -p "" --output-format stream-json ...`).
 */
import crypto from "node:crypto";
import fs from "node:fs";

const argv = process.argv.slice(2);
const argVal = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};

const model = argVal("--model") || "gemini-2.5-pro";
const approvalMode = argVal("--approval-mode") || "plan";
const resumeId = argVal("--resume");
const sessionId = resumeId || `gem-${crypto.randomBytes(4).toString("hex")}`;
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const prompt = Buffer.concat(chunks).toString("utf8");

if (process.env.MOCK_GEMINI_LOG) {
  fs.appendFileSync(process.env.MOCK_GEMINI_LOG, JSON.stringify({
    argv,
    sessionId,
    resumeId,
    model,
    approvalMode,
    settingsPath: process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || null,
    prompt,
  }) + "\n");
}

const replyMatch = prompt.match(/\[\[REPLY:([\s\S]*?)\]\]/);
const finalText = replyMatch ? replyMatch[1] : `GEMINI_DONE(${model}/${approvalMode})`;

emit({ type: "init", session_id: sessionId, model });
emit({ type: "message", role: "assistant", content: finalText, delta: true });
emit({ type: "result", status: "success", response: finalText, stats: { prompt_tokens: 80, response_tokens: 20, cached_tokens: 5, total_tokens: 100 } });
