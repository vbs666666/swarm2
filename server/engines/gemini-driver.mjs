import os from "node:os";
import path from "node:path";
import { resolveBinary } from "./index.mjs";
import {
  BaseCliDriver, buildBridgeMcpEntry, createStreamJsonHandler, mergeModelsList,
  promptWithInstructions, readJsonQuiet, writeTempBridgeConfig,
} from "./cli-runner.mjs";

const GEMINI_MODELS = Object.freeze([
  { slug: "gemini-2.5-pro", name: "Gemini 2.5 Pro", isDefault: true, reasoningLevels: [] },
  { slug: "gemini-2.5-flash", name: "Gemini 2.5 Flash", isDefault: false, reasoningLevels: [] },
  { slug: "gemini-3-pro-preview", name: "Gemini 3 Pro Preview", isDefault: false, reasoningLevels: [] },
  { slug: "gemini-3-flash-preview", name: "Gemini 3 Flash Preview", isDefault: false, reasoningLevels: [] },
]);

export function buildGeminiArgs({ sandbox = "read-only", model = null, resumeSessionId = null }) {
  const args = ["-p", "", "--output-format", "stream-json", "--approval-mode", sandbox === "danger-full-access" ? "yolo" : sandbox === "workspace-write" ? "auto_edit" : "plan"];
  if (model) args.push("--model", model);
  if (resumeSessionId) args.push("--resume", resumeSessionId);
  return args;
}

export class GeminiDriver extends BaseCliDriver {
  constructor(opts = {}) {
    super("gemini", { bridgeSuffix: "gemini-settings.json" });
    this.bin = resolveBinary("gemini", { explicit: opts.geminiBin, envVar: "GEMINI_BIN" });
  }

  listModels({ extraModels = [], hiddenModels = [], defaultModelOverride = null } = {}) {
    const raw = readJsonQuiet(path.join(os.homedir(), ".gemini", "settings.json"));
    const m = typeof raw?.model === "string" ? raw.model : raw?.model?.name;
    return mergeModelsList({ engine: "gemini", baseModels: GEMINI_MODELS, fallbackDefault: "gemini-2.5-pro", settingsDefault: typeof m === "string" && m.trim() ? m.trim() : null, defaultModelOverride, extraModels, hiddenModels, reasoningLevels: [] });
  }

  async runTurn({ workerKey, sessionDir, workerName, cwd, sandbox = "read-only", model = null, pure = false, enableBridge = false, canSpawn = false, prompt, instructions = null, threadId = null, bridgeSocketPath = null, bridgeToken = null, env: extraEnv = null, signal = null, onEvent = null }) {
    const settingsPath = ((enableBridge || canSpawn) && !pure && bridgeSocketPath && bridgeToken)
      ? writeTempBridgeConfig({ sessionDir, workerName, filename: this.bridgeSuffix, payload: { mcpServers: { swarm2: buildBridgeMcpEntry({ enableBridge, canSpawn, bridgeSocketPath, bridgeToken }) } } })
      : null;
    const resumeSessionId = pure ? null : (threadId || null);
    const childEnv = { ...process.env, ...(extraEnv || {}), ...(settingsPath ? { GEMINI_CLI_SYSTEM_SETTINGS_PATH: settingsPath } : {}) };
    const { state, handleLine } = createStreamJsonHandler({ prefix: "gemini", sessionId: resumeSessionId, model, onEvent });
    return this.runProcess({
      workerKey, bin: this.bin, args: buildGeminiArgs({ sandbox, model, resumeSessionId }), cwd, env: childEnv,
      stdinText: promptWithInstructions(prompt, instructions, !resumeSessionId || pure),
      signal, label: "gemini", cleanupPaths: settingsPath ? [settingsPath] : [], onLine: handleLine, state,
    });
  }
}
