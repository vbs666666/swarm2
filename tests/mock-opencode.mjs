#!/usr/bin/env node
/**
 * Deterministic mock OpenCode CLI (`opencode run --format json ...`).
 */
import crypto from "node:crypto";
import fs from "node:fs";

const argv = process.argv.slice(2);
const argVal = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};

const model = argVal("--model") || "anthropic/claude-sonnet-4-5";
const resumeId = argVal("--session");
const sessionId = resumeId || `ses_${crypto.randomBytes(4).toString("hex")}`;
const prompt = argv.at(-1) || "";
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

if (process.env.MOCK_OPENCODE_LOG) {
  fs.appendFileSync(process.env.MOCK_OPENCODE_LOG, JSON.stringify({
    argv,
    sessionId,
    resumeId,
    model,
    configContent: process.env.OPENCODE_CONFIG_CONTENT ? JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) : null,
    prompt,
  }) + "\n");
}

const replyMatch = prompt.match(/\[\[REPLY:([\s\S]*?)\]\]/);
const finalText = replyMatch ? replyMatch[1] : `OPENCODE_DONE(${model})`;

emit({ type: "text", sessionID: sessionId, part: { sessionID: sessionId, text: finalText } });
emit({ type: "step_finish", sessionID: sessionId, part: { tokens: { input: 90, output: 30, cache: { read: 10 }, reasoning: 0 } } });
