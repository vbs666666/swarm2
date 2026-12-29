import { resolveBinary } from "./index.mjs";
import { BRIDGE_MCP_PATH, BaseCliDriver, mergeModelsList, promptWithInstructions } from "./cli-runner.mjs";

const substituteTemplate = (tpl, vars) => String(tpl).replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");

export class CustomCliDriver extends BaseCliDriver {
  constructor() { super("custom"); }

  listModels({ spec = null, extraModels = [], hiddenModels = [], defaultModelOverride = null } = {}) {
    return mergeModelsList({ engine: spec?.id || "custom", baseModels: spec?.models || [], fallbackDefault: spec?.defaultModel || null, defaultModelOverride, extraModels, hiddenModels });
  }

  async runTurn({ workerKey, swarmId = null, workerName = "", cwd, sandbox = "read-only", network = false, ownedPaths = [], model = null, effort = "medium", pure = false, enableBridge = false, canSpawn = false, prompt, instructions = null, threadId = null, bridgeSocketPath = null, bridgeToken = null, customSpec = null, env: extraEnv = null, signal = null, onEvent = null }) {
    if (!customSpec?.bin) return { status: "failed", error: { message: "Custom harness spec missing bin." }, finalAnswer: "", threadId, resolvedModel: model, usage: null };
    const bin = resolveBinary(customSpec.bin, { explicit: customSpec.bin });
    const fullPrompt = promptWithInstructions(prompt, instructions, !threadId || pure);
    const vars = { prompt: fullPrompt, model: model || customSpec.defaultModel || "", effort: effort || customSpec.defaultEffort || "medium", cwd: cwd || process.cwd(), sandbox: sandbox || "read-only", sessionId: threadId || "" };
    const tpl = customSpec.argsTemplate || [];
    const hasModel = tpl.some((a) => String(a).includes("{{model}}"));
    const hasPrompt = tpl.some((a) => String(a).includes("{{prompt}}"));
    const args = tpl.map((a) => substituteTemplate(a, vars));
    if (customSpec.modelFlag && !hasModel && vars.model) args.push(customSpec.modelFlag, vars.model);
    if (customSpec.promptMode === "arg" && !hasPrompt) args.push(fullPrompt);

    const childEnv = {
      ...process.env, ...(customSpec.env || {}), ...(extraEnv || {}),
      SWARM2_SANDBOX: sandbox || "read-only", SWARM2_NETWORK: network ? "1" : "0",
      SWARM2_OWNED_PATHS: JSON.stringify(Array.isArray(ownedPaths) ? ownedPaths : []),
      SWARM2_WORKER_NAME: workerName || "", SWARM2_SWARM_ID: swarmId || "",
      ...((enableBridge || canSpawn) && !pure && bridgeSocketPath && bridgeToken ? {
        SWARM2_BRIDGE_SOCK: bridgeSocketPath, SWARM2_BRIDGE_TOKEN: bridgeToken,
        SWARM2_BRIDGE_MCP_PATH: BRIDGE_MCP_PATH, SWARM2_COLLAB: enableBridge ? "1" : "0", SWARM2_CAN_SPAWN: canSpawn ? "1" : "0",
      } : {}),
    };

    const isJsonl = customSpec.outputMode === "jsonl";
    const state = { sessionId: threadId || null, resolvedModel: vars.model || null, usage: null, resultError: null, finalAnswer: "", stdout: "", getAnswer() { return isJsonl ? this.finalAnswer : this.stdout.trim(); } };
    let lineIdx = 0;
    const emit = (ev) => { try { onEvent?.(ev); } catch {} };
    if (state.resolvedModel) emit({ type: "resolvedModel", model: state.resolvedModel });
    return this.runProcess({
      workerKey, bin, args, cwd, env: childEnv, stdinText: (customSpec.promptMode === "arg" || hasPrompt) ? null : fullPrompt,
      signal, mode: isJsonl ? "jsonl" : "text", label: customSpec.id, state,
      onChunk: (chunk) => { state.stdout += chunk; emit({ type: "delta", itemId: "cust-out", delta: chunk }); },
      onLine: (line) => {
        const t = line.trim();
        if (!t) return;
        try {
          const msg = JSON.parse(t);
          const sid = msg.sessionId || msg.session_id;
          if (sid && sid !== state.sessionId) { state.sessionId = sid; emit({ type: "threadStarted", threadId: sid, model: state.resolvedModel }); }
          const txt = typeof msg.text === "string" ? msg.text : (typeof msg.result === "string" ? msg.result : (typeof msg.output === "string" ? msg.output : ""));
          if (txt) { state.finalAnswer = (msg.type === "final" || msg.type === "result") ? txt : `${state.finalAnswer}${state.finalAnswer ? "\n" : ""}${txt}`; emit({ type: "delta", itemId: `cust-${lineIdx++}`, delta: txt }); }
        } catch { state.finalAnswer = `${state.finalAnswer}${state.finalAnswer ? "\n" : ""}${t}`; emit({ type: "delta", itemId: `cust-${lineIdx++}`, delta: `${t}\n` }); }
      },
    });
  }
}
