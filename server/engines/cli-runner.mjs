import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BRIDGE_MCP_PATH = path.resolve(__dirname, "..", "bridge-mcp.mjs");
const BRIDGE_PREFIXES = ["mcp__swarm2__", "mcp__swarm__"];
const DEFAULT_EFFORTS = ["low", "medium", "high"];
const CMD_RE = /^(run_command|run_shell_command|bash|shell|pwsh)$/i;
const EDIT_RE = /^(edit|write|multi_?edit|notebookedit|replace|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|sed_file|patch|apply_patch)$/i;

export function stripBridgePrefix(name) {
  const s = String(name || "");
  for (const p of BRIDGE_PREFIXES) if (s.startsWith(p)) return { stripped: true, tool: s.slice(p.length) };
  return { stripped: false, tool: s };
}

export const unlinkQuiet = (p) => { if (p) try { fs.unlinkSync(p); } catch {} };
export const readJsonQuiet = (p) => { try { return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null; } catch { return null; } };
export const formatToolOutput = (c) => Array.isArray(c) ? c.map((x) => (typeof x === "string" ? x : (x?.text || ""))).join("\n") : String(c ?? "");
export const promptWithInstructions = (prompt, instructions, include = true) => (include && instructions ? `${instructions}\n\n${String(prompt || "")}` : String(prompt || ""));

export function buildBridgeMcpEntry({ enableBridge, canSpawn, bridgeSocketPath, bridgeToken, type = null, commandAsArray = false, envKey = "env", extra = {} }) {
  const entry = {
    ...(type ? { type } : {}),
    ...(commandAsArray ? { command: [process.execPath, BRIDGE_MCP_PATH] } : { command: process.execPath, args: [BRIDGE_MCP_PATH] }),
    ...extra,
  };
  entry[envKey] = {
    SWARM2_BRIDGE_SOCK: bridgeSocketPath,
    SWARM2_BRIDGE_TOKEN: bridgeToken,
    SWARM2_COLLAB: enableBridge ? "1" : "0",
    SWARM2_CAN_SPAWN: canSpawn ? "1" : "0",
  };
  return entry;
}

export function writeTempBridgeConfig({ sessionDir, workerName, filename, payload }) {
  const dir = path.join(sessionDir, "bridge");
  fs.mkdirSync(dir, { recursive: true });
  const cfgPath = path.join(dir, `${workerName}.${filename}`);
  fs.writeFileSync(cfgPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  return cfgPath;
}

export function resolveWorktreeGitDirs(workspace, sandbox) {
  if (sandbox !== "workspace-write" || workspace?.mode !== "worktree" || !workspace.repoRoot) return [];
  try {
    const gitPath = path.join(workspace.repoRoot, ".git");
    return fs.existsSync(gitPath) ? [fs.realpathSync(gitPath)] : [];
  } catch { return []; }
}

export function accumulateUsage(prev, raw) {
  if (!raw || typeof raw !== "object") return prev;
  const inputTokens = Number(raw.input_tokens || raw.inputTokens || raw.prompt_tokens || raw.input || 0);
  const cachedInputTokens = Number(raw.cache_read_input_tokens || raw.cache_read_tokens || raw.cachedInputTokens || raw.cached_tokens || raw.cached || raw.cache?.read || 0);
  const outputTokens = Number(raw.output_tokens || raw.outputTokens || raw.response_tokens || raw.output || 0);
  const reasoningOutputTokens = Number(raw.reasoning_tokens || raw.thinking_tokens || raw.reasoningOutputTokens || raw.reasoning || 0);
  const totalTokens = Number(raw.total_tokens || raw.totalTokens || (inputTokens + outputTokens));
  if (!prev) return { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens };
  return {
    inputTokens: prev.inputTokens + inputTokens,
    cachedInputTokens: prev.cachedInputTokens + cachedInputTokens,
    outputTokens: prev.outputTokens + outputTokens,
    reasoningOutputTokens: prev.reasoningOutputTokens + reasoningOutputTokens,
    totalTokens: prev.totalTokens + totalTokens,
  };
}

export function mergeModelsList({ engine, baseModels = [], fallbackDefault = null, settingsDefault = null, defaultModelOverride = null, extraModels = [], hiddenModels = [], reasoningLevels = DEFAULT_EFFORTS }) {
  const hidden = new Set(Array.isArray(hiddenModels) ? hiddenModels.map((s) => String(s || "").trim()).filter(Boolean) : []);
  const defaultModel = [defaultModelOverride, settingsDefault, fallbackDefault].map((s) => String(s || "").trim()).find((s) => s && !hidden.has(s)) || null;
  const seen = new Set();
  const models = [];
  const push = (m) => {
    const slug = typeof m === "string" ? m.trim() : String(m?.slug || m?.id || "").trim();
    if (!slug || hidden.has(slug) || seen.has(slug)) return;
    seen.add(slug);
    models.push(typeof m === "string"
      ? { slug, name: slug, displayName: slug, isDefault: slug === defaultModel, reasoningLevels }
      : { ...m, slug, isDefault: slug === defaultModel, reasoningLevels: m.reasoningLevels?.length ? m.reasoningLevels : reasoningLevels });
  };
  for (const item of [...baseModels, defaultModelOverride, settingsDefault, ...extraModels]) if (item) push(item);
  if (defaultModel) {
    const idx = models.findIndex((m) => m.slug === defaultModel);
    if (idx > 0) models.unshift(models.splice(idx, 1)[0]);
  }
  return { engine, defaultModel: models.some((m) => m.slug === defaultModel) ? defaultModel : (models[0]?.slug || defaultModel), models };
}

export function emitToolEvent(emit, { phase, name, input = {}, output = "", isError = false }) {
  const tname = String(name || "");
  const args = input && typeof input === "object" ? input : {};
  const done = phase === "completed";
  if (CMD_RE.test(tname)) {
    emit({ type: "item", phase, item: { type: "commandExecution", command: String(args.command || args.cmd || args.CommandLine || ""), ...(done ? { status: isError ? "failed" : "completed", exitCode: isError ? 1 : 0, aggregatedOutput: output } : {}) } });
  } else if (EDIT_RE.test(tname)) {
    const fp = args.filePath || args.file_path || args.path || args.notebook_path || args.absolute_path || args.Path || args.TargetFile || args.AbsolutePath || "";
    emit({ type: "item", phase, item: { type: "fileChange", status: done ? (isError ? "failed" : "completed") : "in_progress", changes: fp ? [{ path: fp, kind: tname.toLowerCase(), diff: done ? output.slice(0, 2000) : "" }] : [] } });
  } else {
    const { stripped, tool } = stripBridgePrefix(tname);
    emit({ type: "item", phase, item: { type: "dynamicToolCall", tool, arguments: args, ...(done ? { status: isError ? "failed" : "completed", success: !isError, contentItems: [{ type: "text", text: output.slice(0, stripped ? 1000 : 400) }] } : {}) } });
  }
}

/** Shared NDJSON state + parser for Anthropic/Gemini/Antigravity stream-json CLIs. */
export function createStreamJsonHandler({ prefix, sessionId = null, model = null, onEvent = null, requireAnswerOrResult = true }) {
  const state = {
    sessionId, resolvedModel: model || null, usage: null, resultError: null,
    sawResult: false, requireAnswerOrResult, finalAnswer: "", lastAssistantText: "",
    getAnswer() { return this.finalAnswer || this.lastAssistantText; },
  };
  const toolCalls = new Map();
  const agyTextByStep = new Map();
  const agyStartedTools = new Set();
  let idx = 0;
  const emit = (ev) => { try { onEvent?.(ev); } catch {} };
  if (state.resolvedModel) emit({ type: "resolvedModel", model: state.resolvedModel });

  const noteSession = (msg, forceEmitModel = false) => {
    const sid = msg.conversation_id || msg.conversationId || msg.session_id || msg.sessionId;
    if (msg.model) state.resolvedModel = msg.model;
    if (sid && sid !== state.sessionId) {
      state.sessionId = sid;
      emit({ type: "threadStarted", threadId: sid, model: state.resolvedModel });
    } else if (forceEmitModel && msg.model) {
      emit({ type: "resolvedModel", model: state.resolvedModel });
    }
  };
  const startTool = (id, name, input) => {
    const args = input && typeof input === "object" ? input : {};
    toolCalls.set(id || `${prefix}-tc-${toolCalls.size + 1}`, { name: String(name || ""), input: args });
    emitToolEvent(emit, { phase: "started", name, input: args });
  };
  const endTool = (id, output, isError) => {
    const call = toolCalls.get(id);
    if (call) emitToolEvent(emit, { phase: "completed", name: call.name, input: call.input, output, isError });
  };

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }

    // Antigravity CLI (`agy`) stream-json uses { event: "init" | "step_update" | "result", ... }
    if (msg.event === "init") {
      const init = msg.init || {};
      return noteSession({ conversation_id: msg.conversation_id || init.conversation_id, model: init.model || msg.model }, true);
    }
    if (msg.event === "step_update") {
      const su = msg.step_update || {};
      noteSession(su);
      if (su.step_type === "agent_response") {
        const sIdx = su.step_index ?? idx;
        if (typeof su.text_delta === "string" && su.text_delta) {
          const prev = agyTextByStep.get(sIdx) || "";
          agyTextByStep.set(sIdx, prev + su.text_delta);
          state.lastAssistantText = prev + su.text_delta;
          emit({ type: "delta", itemId: `${prefix}-s-${sIdx}`, delta: su.text_delta });
        }
        if (su.state === "DONE") {
          const full = agyTextByStep.get(sIdx) || "";
          if (full.trim()) emit({ type: "item", phase: "completed", item: { type: "agentMessage", text: full, phase: "commentary" } });
        }
        if (su.usage && typeof su.usage === "object") {
          state.usage = accumulateUsage(state.usage, su.usage);
          emit({ type: "usage", usage: state.usage });
        }
      } else if (su.step_type === "tool") {
        const stepKey = `${prefix}-step-${su.step_index ?? toolCalls.size + 1}`;
        const info = su.tool_info || {};
        const tName = su.tool_name || info.name || "";
        const tParams = info.parameters || {};
        if (su.state === "ACTIVE" && !agyStartedTools.has(stepKey)) {
          agyStartedTools.add(stepKey);
          startTool(stepKey, tName, tParams);
        } else if (su.state === "DONE" || su.state === "ERROR") {
          if (!agyStartedTools.has(stepKey)) {
            agyStartedTools.add(stepKey);
            startTool(stepKey, tName, tParams);
          }
          const isErr = su.state === "ERROR" || Boolean(info.error);
          const out = isErr
            ? String(info.error?.message || info.error || "")
            : formatToolOutput(info.output ?? info.result ?? "");
          endTool(stepKey, out, isErr);
        }
      }
      return;
    }
    if (msg.event === "result") {
      const r = msg.result || {};
      noteSession(r);
      state.sawResult = true;
      if (r.usage && typeof r.usage === "object") {
        state.usage = accumulateUsage(null, r.usage);
        emit({ type: "usage", usage: state.usage });
      }
      const text = typeof r.response === "string" ? r.response : "";
      if (text.trim()) {
        state.finalAnswer = text;
        if (text.trim() !== state.lastAssistantText.trim()) emit({ type: "item", phase: "completed", item: { type: "agentMessage", text, phase: "final_answer" } });
      }
      if ((r.status && r.status !== "SUCCESS") || r.error) {
        state.resultError = { message: String(r.error?.message || r.error || text || `${prefix} turn failed (${r.status || "error"})`), code: r.status || r.error?.code || `${prefix}_error` };
      } else if (!text.trim() && Array.isArray(r.denied_actions) && r.denied_actions.length > 0) {
        const names = r.denied_actions.map((a) => a?.display_name || a?.action || String(a)).join(", ");
        state.resultError = { message: `${prefix} produced no output because headless mode auto-denied permission(s): ${names}`, code: "permission_denied" };
      }
      return;
    }

    if ((msg.type === "system" && msg.subtype === "init") || msg.type === "init") return noteSession(msg, true);
    noteSession(msg);

    const deltaText = (msg.type === "stream_event" && msg.event?.delta?.type === "text_delta" && msg.event.delta.text)
      || (msg.type === "content_block_delta" && msg.delta?.text);
    if (deltaText) return emit({ type: "delta", itemId: `${prefix}-d-${idx}`, delta: deltaText });

    if (msg.type === "message" && msg.role === "assistant" && typeof msg.content === "string") {
      if (msg.delta) {
        state.lastAssistantText += msg.content;
        emit({ type: "delta", itemId: `${prefix}-d-${idx}`, delta: msg.content });
      } else if (msg.content.trim()) {
        state.lastAssistantText = msg.content;
        emit({ type: "delta", itemId: `${prefix}-d-${++idx}`, delta: msg.content });
        emit({ type: "item", phase: "completed", item: { type: "agentMessage", text: msg.content, phase: "commentary" } });
      }
    } else if (msg.type === "assistant" && msg.message) {
      for (const b of Array.isArray(msg.message.content) ? msg.message.content : []) {
        if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
          state.lastAssistantText = b.text;
          idx++;
          emit({ type: "item", phase: "completed", item: { type: "agentMessage", text: b.text, phase: "commentary" } });
        } else if (b?.type === "tool_use") startTool(b.id, b.name, b.input);
      }
      if (msg.message.usage) { state.usage = accumulateUsage(state.usage, msg.message.usage); emit({ type: "usage", usage: state.usage }); }
    } else if (msg.type === "user" && msg.message) {
      for (const b of Array.isArray(msg.message.content) ? msg.message.content : []) {
        if (b?.type === "tool_result") endTool(b.tool_use_id, formatToolOutput(b.content), Boolean(b.is_error));
      }
    } else if (msg.type === "text") {
      const text = typeof msg.text === "string" ? msg.text : (typeof msg.part?.text === "string" ? msg.part.text : "");
      if (text) {
        state.lastAssistantText = text;
        emit({ type: "delta", itemId: `${prefix}-t-${idx++}`, delta: text });
        emit({ type: "item", phase: "completed", item: { type: "agentMessage", text, phase: "commentary" } });
      }
    } else if (msg.type === "tool_use") {
      startTool(msg.tool_id || msg.id, msg.tool_name || msg.name, msg.parameters || msg.input);
    } else if (msg.type === "tool_result") {
      endTool(msg.tool_id || msg.tool_use_id, typeof msg.output === "string" ? msg.output : (msg.error?.message || formatToolOutput(msg.content)), msg.status === "error" || Boolean(msg.is_error) || Boolean(msg.error));
    } else if (msg.type === "error") {
      state.resultError = { message: String(msg.message || msg.error?.message || msg.error || `${prefix} error`), code: msg.code || `${prefix}_error` };
    } else if (msg.type === "result") {
      state.sawResult = true;
      const rawUsage = msg.usage || msg.stats;
      if (rawUsage && typeof rawUsage === "object") { state.usage = accumulateUsage(null, rawUsage); emit({ type: "usage", usage: state.usage }); }
      const text = typeof msg.result === "string" ? msg.result : (typeof msg.response === "string" ? msg.response : "");
      if (text.trim()) {
        state.finalAnswer = text;
        if (text.trim() !== state.lastAssistantText.trim()) emit({ type: "item", phase: "completed", item: { type: "agentMessage", text, phase: "final_answer" } });
      }
      if (msg.is_error || msg.status === "error" || msg.error || (typeof msg.subtype === "string" && msg.subtype.startsWith("error"))) {
        state.resultError = { message: String(msg.error?.message || msg.error || text || `${prefix} turn failed (${msg.subtype || "error"})`), code: msg.subtype || msg.error?.code || `${prefix}_error` };
      }
    }
  };
  return { state, handleLine, emit };
}

export class BaseCliDriver {
  constructor(engine, { bridgeSuffix = null } = {}) {
    this.engine = engine;
    this.bridgeSuffix = bridgeSuffix;
    this.activeProcs = new Map();
  }

  steer() { return false; }

  interrupt(workerKey) {
    const entry = this.activeProcs.get(workerKey);
    if (!entry || entry.settled) return false;
    entry.interrupted = true;
    try { entry.child.kill("SIGINT"); } catch {}
    const t = setTimeout(() => { try { if (!entry.settled) entry.child.kill("SIGKILL"); } catch {} }, 1500);
    t.unref?.();
    return true;
  }

  cleanupWorker(workerKey, { sessionDir, workerName } = {}) {
    this.interrupt(workerKey);
    if (this.bridgeSuffix && sessionDir && workerName) unlinkQuiet(path.join(sessionDir, "bridge", `${workerName}.${this.bridgeSuffix}`));
  }

  async close() {
    for (const key of [...this.activeProcs.keys()]) this.interrupt(key);
    this.activeProcs.clear();
  }

  async runProcess({ workerKey, bin, args, cwd, env, stdinText = null, signal = null, mode = "jsonl", label = null, cleanupPaths = [], onLine = null, onChunk = null, state = null }) {
    const child = spawn(bin, args, { cwd, stdio: ["pipe", "pipe", "pipe"], env });
    child.stdin.on("error", () => {});
    const entry = { child, settled: false, interrupted: false };
    this.activeProcs.set(workerKey, entry);

    let buf = "";
    let stderr = "";
    const onAbort = () => this.interrupt(workerKey);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (mode !== "jsonl") return onChunk?.(chunk);
      buf += chunk;
      for (let nl; (nl = buf.indexOf("\n")) !== -1; ) { onLine?.(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8000); });
    try { stdinText !== null && stdinText !== undefined ? child.stdin.end(String(stdinText), "utf8") : child.stdin.end(); } catch {}

    const name = label || this.engine;
    return await new Promise((resolve) => {
      const snap = () => ({ finalAnswer: state?.getAnswer ? state.getAnswer() : "", threadId: state?.sessionId ?? null, resolvedModel: state?.resolvedModel ?? null, usage: state?.usage ?? null });
      const finish = (res) => {
        if (entry.settled) return;
        entry.settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (this.activeProcs.get(workerKey) === entry) this.activeProcs.delete(workerKey);
        for (const p of cleanupPaths) unlinkQuiet(p);
        resolve(res);
      };
      child.on("error", (err) => finish({ status: entry.interrupted || signal?.aborted ? "interrupted" : "failed", error: { message: `Failed to spawn ${name} (${bin}): ${err.message}` }, ...snap() }));
      child.on("close", (code, sig) => {
        if (mode === "jsonl" && buf.trim()) { onLine?.(buf); buf = ""; }
        const s = snap();
        if (entry.interrupted || signal?.aborted) return finish({ status: "interrupted", error: null, ...s });
        if (state?.resultError) return finish({ status: "failed", error: state.resultError, ...s });
        const ok = state?.requireAnswerOrResult ? ((state.sawResult || s.finalAnswer.trim()) && (code === 0 || code === null)) : (code === 0 || code === null);
        if (ok) return finish({ status: "completed", error: null, ...s });
        finish({ status: "failed", error: { message: stderr.trim() || `${name} exited with code ${code}${sig ? ` (${sig})` : ""}` }, ...s });
      });
    });
  }
}
