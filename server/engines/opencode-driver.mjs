import os from "node:os";
import path from "node:path";
import { resolveBinary } from "./index.mjs";
import { BaseCliDriver, accumulateUsage, buildBridgeMcpEntry, emitToolEvent, mergeModelsList, promptWithInstructions, readJsonQuiet } from "./cli-runner.mjs";

const OPENCODE_MODELS = Object.freeze([
  { slug: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5", isDefault: true, reasoningLevels: [] },
  { slug: "openai/gpt-5", name: "GPT-5", isDefault: false, reasoningLevels: [] },
]);

export function buildOpenCodeConfigContent({ sandbox = "read-only", enableBridge = false, canSpawn = false, pure = false, bridgeSocketPath = null, bridgeToken = null }) {
  const cfg = {};
  if (sandbox === "read-only") cfg.permission = { edit: "deny", bash: "deny" };
  else if (sandbox === "workspace-write") cfg.permission = { edit: "allow", bash: "allow" };
  if ((enableBridge || canSpawn) && !pure && bridgeSocketPath && bridgeToken) {
    cfg.mcp = { servers: { swarm2: buildBridgeMcpEntry({ enableBridge, canSpawn, bridgeSocketPath, bridgeToken, type: "local", commandAsArray: true, envKey: "environment", extra: { enabled: true } }) } };
  }
  return Object.keys(cfg).length ? JSON.stringify(cfg) : null;
}

export class OpenCodeDriver extends BaseCliDriver {
  constructor(opts = {}) {
    super("opencode");
    this.bin = resolveBinary("opencode", { explicit: opts.opencodeBin, envVar: "OPENCODE_BIN" });
  }

  listModels({ extraModels = [], hiddenModels = [], defaultModelOverride = null } = {}) {
    const raw = readJsonQuiet(path.join(os.homedir(), ".config", "opencode", "opencode.json"));
    const settingsDefault = typeof raw?.model === "string" && raw.model.trim() ? raw.model.trim() : null;
    return mergeModelsList({ engine: "opencode", baseModels: OPENCODE_MODELS, fallbackDefault: OPENCODE_MODELS[0].slug, settingsDefault, defaultModelOverride, extraModels, hiddenModels, reasoningLevels: [] });
  }

  async runTurn({ workerKey, cwd, sandbox = "read-only", model = null, pure = false, enableBridge = false, canSpawn = false, prompt, instructions = null, threadId = null, bridgeSocketPath = null, bridgeToken = null, env: extraEnv = null, signal = null, onEvent = null }) {
    const resumeSessionId = pure ? null : (threadId || null);
    const taskText = promptWithInstructions(prompt, instructions, !resumeSessionId || pure);
    const args = ["run", "--format", "json", ...(model ? ["--model", model] : []), ...(resumeSessionId ? ["--session", resumeSessionId] : [])];
    const passAsArg = Buffer.byteLength(taskText, "utf8") <= 32 * 1024;
    if (passAsArg) args.push(taskText);
    const cfgContent = buildOpenCodeConfigContent({ sandbox, enableBridge, canSpawn, pure: Boolean(pure), bridgeSocketPath, bridgeToken });
    const state = { sessionId: resumeSessionId, resolvedModel: model || null, usage: null, resultError: null, lastAssistantText: "", getAnswer() { return this.lastAssistantText; } };
    let txtIdx = 0;
    const emit = (ev) => { try { onEvent?.(ev); } catch {} };
    if (state.resolvedModel) emit({ type: "resolvedModel", model: state.resolvedModel });
    const handleLine = (line) => {
      const t = line.trim();
      if (!t) return;
      let msg;
      try { msg = JSON.parse(t); } catch { return; }
      const sid = msg.sessionID || msg.session_id || msg.part?.sessionID;
      if (sid && sid !== state.sessionId) { state.sessionId = sid; emit({ type: "threadStarted", threadId: sid, model: state.resolvedModel }); }
      if (msg.type === "text") {
        const text = typeof msg.part?.text === "string" ? msg.part.text : (typeof msg.text === "string" ? msg.text : "");
        if (text) { state.lastAssistantText = text; emit({ type: "delta", itemId: `oc-t-${txtIdx++}`, delta: text }); emit({ type: "item", phase: "completed", item: { type: "agentMessage", text, phase: "commentary" } }); }
      } else if (msg.type === "tool_use") {
        const part = msg.part || msg, st = part.state || {};
        emitToolEvent(emit, { phase: "completed", name: part.tool || part.name || "", input: st.input, output: typeof st.output === "string" ? st.output : (st.error ? String(st.error) : ""), isError: st.status === "error" || Boolean(st.error) });
      } else if (msg.type === "step_finish" && msg.part?.tokens) {
        state.usage = accumulateUsage(state.usage, msg.part.tokens);
        emit({ type: "usage", usage: state.usage });
      } else if (msg.type === "error") {
        state.resultError = { message: String(msg.error?.message || msg.error?.data?.message || msg.message || "opencode error"), code: msg.error?.name || msg.code || "opencode_error" };
      }
    };
    return this.runProcess({
      workerKey, bin: this.bin, args, cwd, signal, label: "opencode", onLine: handleLine, state,
      env: { ...process.env, ...(extraEnv || {}), ...(cfgContent ? { OPENCODE_CONFIG_CONTENT: cfgContent } : {}) },
      stdinText: passAsArg ? null : taskText,
    });
  }
}
