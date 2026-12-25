#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP bridge for DSH collab=true workers ONLY.
 * Exposes post_message, read_board, and artifact tools (DSH never receives spawn_dsh).
 */
import readline from "node:readline";
import { callBoardBridge } from "./board-bridge.mjs";

const SOCKET_PATH = process.env.SWARM2_BRIDGE_SOCK || "";
const TOKEN = process.env.SWARM2_BRIDGE_TOKEN || "";

const S = { type: "string" };
const B = { type: "boolean" };
const I = (minimum, maximum) => ({ type: "integer", minimum, ...(maximum ? { maximum } : {}) });

const BRIDGE_TOOLS = [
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
  },
  {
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
  },
];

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
        serverInfo: { name: "swarm2", version: "1.0.0" },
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
