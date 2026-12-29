#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP bridge for Swarm² CLI workers (DSH, Claude, Gemini, OpenCode, Custom).
 * Exposes tools dynamically based on SWARM2_COLLAB and SWARM2_CAN_SPAWN.
 */
import readline from "node:readline";
import { callBoardBridge } from "./board-bridge.mjs";

const SOCKET_PATH = process.env.SWARM2_BRIDGE_SOCK || "";
const TOKEN = process.env.SWARM2_BRIDGE_TOKEN || "";
const ENABLE_COLLAB = process.env.SWARM2_COLLAB !== "0" && process.env.SWARM2_COLLAB !== "false";
const ENABLE_CAN_SPAWN = process.env.SWARM2_CAN_SPAWN === "1" || process.env.SWARM2_CAN_SPAWN === "true";

const S = { type: "string" };
const B = { type: "boolean" };
const I = (minimum, maximum) => ({ type: "integer", minimum, ...(maximum ? { maximum } : {}) });

const BRIDGE_TOOLS = [];

if (ENABLE_COLLAB) {
  BRIDGE_TOOLS.push(
    {
      name: "post_message",
      description: "Post to the Feishu-style Swarm² board. Use replyTo to stay in a sub-topic thread, or silent=true to record a note without waking anyone.",
      inputSchema: {
        type: "object",
        properties: { text: S, channel: S, replyTo: I(1), silent: B },
        required: ["text"],
      },
    },
    {
      name: "read_board",
      description: "Read board messages oldest-first (by since, seqs, channel, threadRoot, or topLevelOnly), or set status=true for the live member table.",
      inputSchema: {
        type: "object",
        properties: {
          since: I(0),
          seqs: { type: "array", items: I(1) },
          limit: I(1, 200),
          channel: S,
          threadRoot: I(1),
          topLevelOnly: B,
          status: B,
        },
      },
    }
  );
}

BRIDGE_TOOLS.push({
  name: "artifact",
  description: "Store or retrieve large shared artifacts (put/get/list) to keep board messages concise.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["put", "get", "list"] },
      id: S,
      title: S,
      content: S,
      mimeType: S,
      maxChars: I(1),
    },
    required: ["action"],
  },
});

if (ENABLE_CAN_SPAWN) {
  const spawnProps = {
    name: S,
    brief: S,
    engine: S,
    n: I(1, 64),
    tasks: { type: "array", items: S },
    sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] },
    network: B,
    ownedPaths: { type: "array", items: S },
    collab: B,
    pure: B,
    model: S,
    effort: S,
    channels: { type: "array", items: S },
    workspace: { type: "string", enum: ["shared", "worktree"] },
  };
  BRIDGE_TOOLS.push(
    {
      name: "spawn_helper",
      description: "Delegate subtask(s) to helper worker(s) within your sandbox, network, and ownedPaths permissions. Child canSpawn is forced to false.",
      inputSchema: { type: "object", properties: spawnProps, required: ["name", "brief"] },
    },
    {
      name: "spawn_dsh",
      description: "Delegate deterministic subtask(s) to DSH helper worker(s) (engine forced to 'dsh') within your sandbox, network, and ownedPaths.",
      inputSchema: { type: "object", properties: spawnProps, required: ["name", "brief"] },
    },
    {
      name: "manage_helpers",
      description: "Inspect, interrupt, or permanently kill helper worker(s) you spawned.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["status", "interrupt", "kill"] },
          name: S,
        },
        required: ["action"],
      },
    }
  );
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "swarm2", version: "2.0.0" },
      },
    });
    return;
  }
  if (method === "notifications/initialized" || method === "notifications/cancelled") return;
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: BRIDGE_TOOLS } });
  if (method === "tools/call") {
    const tool = params?.name || "";
    const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
    try {
      const res = await callBoardBridge({ socketPath: SOCKET_PATH, token: TOKEN, tool, arguments: args });
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: String(res?.text ?? "") }], isError: !res?.success },
      });
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `Error: ${err?.message || String(err)}` }], isError: true },
      });
    }
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  void handleRequest(msg);
});
rl.on("close", () => process.exit(0));
