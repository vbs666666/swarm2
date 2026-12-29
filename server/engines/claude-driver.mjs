import os from "node:os";
import path from "node:path";
import { normalizeEffortForEngine, resolveBinary } from "./index.mjs";
import {
  BaseCliDriver, buildBridgeMcpEntry, createStreamJsonHandler, mergeModelsList,
  readJsonQuiet, resolveWorktreeGitDirs, writeTempBridgeConfig,
} from "./cli-runner.mjs";

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const HAIKU_EFFORTS = ["low", "medium", "high"];
const effortsForClaudeModel = (slug) => (/haiku/i.test(String(slug || "")) ? HAIKU_EFFORTS : CLAUDE_EFFORTS);
const CLAUDE_MODELS = Object.freeze([
  { slug: "sonnet", name: "Claude Sonnet (alias)", isDefault: true, reasoningLevels: CLAUDE_EFFORTS },
  { slug: "opus", name: "Claude Opus (alias)", isDefault: false, reasoningLevels: CLAUDE_EFFORTS },
  { slug: "fable", name: "Claude Fable (alias)", isDefault: false, reasoningLevels: CLAUDE_EFFORTS },
  { slug: "haiku", name: "Claude Haiku (alias)", isDefault: false, reasoningLevels: HAIKU_EFFORTS },
]);

export function buildClaudeArgs({ sandbox = "read-only", network = false, model = null, effort = null, pure = false, resumeSessionId = null, forkSession = false, instructions = null, mcpConfigPath = null, additionalDirs = [] }) {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
  if (!pure && resumeSessionId) { args.push("--resume", resumeSessionId); if (forkSession) args.push("--fork-session"); }
  if (pure) { args.push("--no-session-persistence", "--disable-slash-commands"); if (process.env.SWARM2_CLAUDE_BARE === "1") args.push("--bare"); }
  if ((!resumeSessionId || pure || forkSession) && instructions) args.push("--append-system-prompt", instructions);
  if (model) args.push("--model", model);
  const e = effort ? normalizeEffortForEngine("claude", effort) : null;
  if (e && CLAUDE_EFFORTS.includes(e)) args.push("--effort", e);
  if (mcpConfigPath) args.push("--mcp-config", mcpConfigPath);

  if (sandbox === "danger-full-access") {
    args.push("--permission-mode", "bypassPermissions", "--dangerously-skip-permissions");
    if (!network) args.push("--disallowedTools", "WebFetch,WebSearch");
  } else {
    const rw = sandbox === "workspace-write";
    const allowed = ["Read", "Glob", "Grep", "LS", ...(rw ? ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"] : []), ...(mcpConfigPath ? ["mcp__swarm2__*"] : []), ...(network ? ["WebFetch", "WebSearch"] : [])];
    const disallowed = [...(rw ? [] : ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"]), ...(network ? [] : ["WebFetch", "WebSearch"])];
    args.push("--permission-mode", rw ? "acceptEdits" : "dontAsk", "--allowedTools", allowed.join(","));
    if (disallowed.length) args.push("--disallowedTools", disallowed.join(","));
  }
  for (const dir of additionalDirs) if (dir) args.push("--add-dir", dir);
  return args;
}

export class ClaudeDriver extends BaseCliDriver {
  constructor(opts = {}) {
    super("claude", { bridgeSuffix: "claude-mcp.json" });
    this.bin = resolveBinary("claude", { explicit: opts.claudeBin, envVar: "CLAUDE_BIN" });
  }

  listModels({ extraModels = [], hiddenModels = [], defaultModelOverride = null } = {}) {
    const raw = readJsonQuiet(path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "settings.json"));
    const settingsDefault = typeof raw?.model === "string" && raw.model.trim() ? raw.model.trim() : null;
    const env = raw?.env && typeof raw.env === "object" ? raw.env : {};
    const envKeys = [
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_DEFAULT_FABLE_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME",
      "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME",
      "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME",
      "CLAUDE_CODE_SUBAGENT_MODEL",
    ];
    const baseModels = [...CLAUDE_MODELS];
    const seen = new Set(baseModels.map((m) => m.slug));
    for (const k of envKeys) {
      const val = typeof env[k] === "string" ? env[k].trim() : "";
      if (!val || seen.has(val)) continue;
      seen.add(val);
      baseModels.push({ slug: val, name: val, isDefault: false, reasoningLevels: effortsForClaudeModel(val) });
    }
    return mergeModelsList({ engine: "claude", baseModels, fallbackDefault: "sonnet", settingsDefault, defaultModelOverride, extraModels, hiddenModels, reasoningLevels: CLAUDE_EFFORTS });
  }

  async runTurn({ workerKey, sessionDir, workerName, cwd, workspace, sandbox = "read-only", network = false, model = null, effort = null, pure = false, enableBridge = false, canSpawn = false, prompt, instructions = null, threadId = null, forkSession = false, bridgeSocketPath = null, bridgeToken = null, env: extraEnv = null, signal = null, onEvent = null }) {
    const mcpConfigPath = ((enableBridge || canSpawn) && !pure && bridgeSocketPath && bridgeToken)
      ? writeTempBridgeConfig({ sessionDir, workerName, filename: this.bridgeSuffix, payload: { mcpServers: { swarm2: buildBridgeMcpEntry({ enableBridge, canSpawn, bridgeSocketPath, bridgeToken, type: "stdio" }) } } })
      : null;
    const resumeSessionId = pure ? null : (threadId || null);
    const { state, handleLine } = createStreamJsonHandler({ prefix: "claude", sessionId: resumeSessionId && !forkSession ? resumeSessionId : null, model, onEvent });
    return this.runProcess({
      workerKey, bin: this.bin, cwd, signal, label: "claude", cleanupPaths: mcpConfigPath ? [mcpConfigPath] : [],
      args: buildClaudeArgs({ sandbox, network: Boolean(network), model, effort, pure: Boolean(pure), resumeSessionId, forkSession: Boolean(forkSession && resumeSessionId), instructions, mcpConfigPath, additionalDirs: resolveWorktreeGitDirs(workspace, sandbox) }),
      env: { ...process.env, ...(extraEnv || {}) },
      stdinText: String(prompt || ""),
      onLine: handleLine, state,
    });
  }
}
