#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { maybeTriggerAutoUpdate, runUpdate } from "../server/auto-update.mjs";
import { detectHosts, installHost, printHostConfig, uninstallHost } from "../server/host-adapters.mjs";
import { executeTool, loadDashboardHtml, resolveDataDir, startMcpServer } from "../server/mcp-server.mjs";
import { SwarmRuntime } from "../server/runtime.mjs";
import { readLiveWebUi, WebDashboardServer } from "../server/web-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function getFlag(args, name) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return args[i + 1] ?? true;
    if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
  }
  return undefined;
}

function hasFlag(args, name) {
  return args.includes(name);
}

function openBrowser(url) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const cmdArgs = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(cmd, cmdArgs, { stdio: "ignore", detached: true });
    child.unref();
  } catch {}
}

function printHelp() {
  console.log(`Swarm² CLI v2.0.0

Usage:
  swarm2 mcp [--data-dir <dir>]                 Run Swarm² MCP stdio server
  swarm2 ui [--port <N>] [--no-open] [--standalone] [--data-dir <dir>]
                                                Open standalone Web Dashboard
  swarm2 install <target|all> [--scope user|project] [--cwd <dir>] [--dry-run]
                                                Install Swarm² into claude/codex/cursor/windsurf/gemini/opencode/all
  swarm2 uninstall <target> [--scope user|project] [--cwd <dir>] [--dry-run]
                                                Remove Swarm² from a host config
  swarm2 print-config [claude|codex|cursor|windsurf|gemini|opencode]
                                                Print MCP config snippet
  swarm2 doctor [--data-dir <dir>]              Inspect installed harnesses & host integrations
  swarm2 update [--quiet] [--data-dir <dir>]    Fast-forward Swarm² from git origin
  swarm2 cli <tool> [<json>] [--data-dir <dir>] Run a Swarm² tool directly`);
}

async function main() {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  const rest = argv.slice(1);
  const dataDir = resolveDataDir(typeof getFlag(argv, "--data-dir") === "string" ? getFlag(argv, "--data-dir") : undefined);

  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    printHelp();
    return;
  }

  if (sub === "mcp") {
    startMcpServer(dataDir);
    return;
  }

  if (sub === "print-config") {
    console.log(printHostConfig(rest[0] || "mcpServers", { pluginRoot: PLUGIN_ROOT }));
    return;
  }

  if (sub === "install") {
    const target = rest[0] && !rest[0].startsWith("-") ? rest[0] : "all";
    const scope = typeof getFlag(rest, "--scope") === "string" ? getFlag(rest, "--scope") : "user";
    const cwd = typeof getFlag(rest, "--cwd") === "string" ? path.resolve(getFlag(rest, "--cwd")) : process.cwd();
    const dryRun = hasFlag(rest, "--dry-run");
    const res = installHost(target, { scope, cwd, pluginRoot: PLUGIN_ROOT, dryRun });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (sub === "uninstall") {
    const target = rest[0];
    if (!target || target.startsWith("-")) throw new Error("Specify a host target to uninstall.");
    const scope = typeof getFlag(rest, "--scope") === "string" ? getFlag(rest, "--scope") : "user";
    const cwd = typeof getFlag(rest, "--cwd") === "string" ? path.resolve(getFlag(rest, "--cwd")) : process.cwd();
    const dryRun = hasFlag(rest, "--dry-run");
    const res = uninstallHost(target, { scope, cwd, dryRun });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (sub === "update") {
    const quiet = hasFlag(rest, "--quiet");
    const res = await runUpdate(PLUGIN_ROOT, { dataDir });
    if (res.status === "error") {
      if (!quiet) console.error(`Update failed: ${res.error}`);
      process.exitCode = 1;
    } else if (!quiet) {
      if (res.status === "updated") console.log(`Updated Swarm² (${res.branch}: ${res.before} -> ${res.after})`);
      else if (res.status === "up-to-date") console.log(`Swarm² is up to date (${res.branch}: ${res.after})`);
      else console.log(`Skipped update (${res.reason})`);
    }
    return;
  }

  if (sub === "doctor") {
    maybeTriggerAutoUpdate({ repoDir: PLUGIN_ROOT, dataDir });
    const rt = new SwarmRuntime(dataDir, { cliMode: true });
    try {
      const env = await rt.discoverEnvironment({ fresh: true });
      const hosts = detectHosts();
      console.log("Harnesses:");
      for (const e of env.engines) {
        const cap = e.capabilities?.canSpawn ? " canSpawn" : "";
        console.log(`  - ${e.id} (${e.label}): ${e.available ? "ready" : "missing"}${e.enabled === false ? " [disabled]" : ""}${cap}${e.bin ? ` bin=${e.bin}` : ""}`);
      }
      console.log("\nHosts:");
      for (const h of hosts) {
        console.log(`  - ${h.id}: ${h.installed ? "configured" : (h.detected ? "detected (not configured)" : "not detected")} (${h.configPath})`);
      }
      const liveUi = readLiveWebUi(dataDir);
      console.log(`\nWeb UI: ${liveUi ? `running at ${liveUi.url} (pid ${liveUi.pid})` : "not running"}`);
    } finally {
      await rt.close();
    }
    return;
  }

  if (sub === "ui") {
    maybeTriggerAutoUpdate({ repoDir: PLUGIN_ROOT, dataDir });
    const standalone = hasFlag(rest, "--standalone");
    const noOpen = hasFlag(rest, "--no-open");
    const portRaw = getFlag(rest, "--port");
    const port = typeof portRaw === "string" ? Number.parseInt(portRaw, 10) : (Number.parseInt(process.env.SWARM2_WEB_PORT || "0", 10) || 0);

    if (!standalone) {
      const existing = readLiveWebUi(dataDir);
      if (existing?.url) {
        console.log(`Swarm² Web UI is already running: ${existing.url}`);
        if (!noOpen) openBrowser(existing.url);
        return;
      }
    }

    const rt = new SwarmRuntime(dataDir, { cliMode: true });
    const web = new WebDashboardServer({
      runtime: rt,
      executeTool,
      loadDashboardHtml,
      port,
      dataDir,
    });
    const info = await web.ensureStarted();
    console.log(`Swarm² Web UI listening at ${info.url}`);
    console.log(`Data directory: ${dataDir}`);
    if (!noOpen) openBrowser(info.url);

    const stop = async () => {
      await web.close().catch(() => {});
      await rt.close().catch(() => {});
      process.exit(0);
    };
    process.on("SIGINT", () => void stop());
    process.on("SIGTERM", () => void stop());
    return;
  }

  if (sub === "cli") {
    const mcpBin = path.join(PLUGIN_ROOT, "server", "mcp-server.mjs");
    const args = ["--data-dir", dataDir, "--cli", ...rest];
    const child = spawn(process.execPath, [mcpBin, ...args], { stdio: "inherit" });
    child.on("exit", (code) => process.exit(code ?? 0));
    return;
  }

  throw new Error(`Unknown command "${sub}". Run "swarm2 --help" for usage.`);
}

main().catch((err) => {
  console.error(`Error: ${err?.message || String(err)}`);
  process.exit(1);
});
