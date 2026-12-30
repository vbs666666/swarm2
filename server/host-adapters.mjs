import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HOST_TARGETS = Object.freeze(["claude", "codex", "cursor", "windsurf", "gemini", "opencode", "antigravity"]);

function mcpEntryStdio(pluginRoot) {
  const serverPath = path.join(path.resolve(pluginRoot), "server", "mcp-server.mjs");
  return { command: "node", args: [serverPath] };
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new Error(`Existing JSON file is malformed and will not be overwritten: ${filePath}`);
  }
}

function writeJsonFile(filePath, data, dryRun) {
  if (dryRun) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function copySkillFile(pluginRoot, destPath, dryRun) {
  const src = path.join(path.resolve(pluginRoot), "skills", "swarm2", "SKILL.md");
  if (!fs.existsSync(src)) return null;
  if (!dryRun) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    try { fs.rmSync(destPath, { force: true }); } catch {}
    try {
      fs.symlinkSync(src, destPath);
    } catch {
      fs.copyFileSync(src, destPath);
    }
  }
  return destPath;
}

function escapeTomlString(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function upsertTomlMcpSection(tomlText, serverName, entry) {
  const header = `[mcp_servers.${serverName}]`;
  const blockLines = [
    header,
    `command = "${escapeTomlString(entry.command)}"`,
    `args = [${entry.args.map((a) => `"${escapeTomlString(a)}"`).join(", ")}]`,
  ];
  const block = blockLines.join("\n");
  const lines = String(tomlText || "").split(/\r?\n/);
  const headerRe = new RegExp(`^\\s*\\[mcp_servers\\.(?:"${serverName}"|'${serverName}'|${serverName})\\]\\s*$`);
  const anySectionRe = /^\s*\[.*\]\s*$/;

  const start = lines.findIndex((l) => headerRe.test(l));
  if (start === -1) {
    const trimmed = String(tomlText || "").replace(/\s+$/, "");
    return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (anySectionRe.test(lines[i])) {
      end = i;
      break;
    }
  }
  const before = lines.slice(0, start);
  const after = lines.slice(end);
  const nextLines = [...before, ...blockLines, ...(after.length && after[0].trim() !== "" ? [""] : []), ...after];
  return nextLines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s*$/, "\n");
}

export function removeTomlMcpSection(tomlText, serverName) {
  const lines = String(tomlText || "").split(/\r?\n/);
  const headerRe = new RegExp(`^\\s*\\[mcp_servers\\.(?:"${serverName}"|'${serverName}'|${serverName})\\]\\s*$`);
  const anySectionRe = /^\s*\[.*\]\s*$/;
  const start = lines.findIndex((l) => headerRe.test(l));
  if (start === -1) return { changed: false, text: String(tomlText || "") };
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (anySectionRe.test(lines[i])) {
      end = i;
      break;
    }
  }
  const kept = [...lines.slice(0, start), ...lines.slice(end)];
  const text = kept.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\s+/, "").replace(/\s*$/, "\n");
  return { changed: true, text: text.trim() ? text : "" };
}

export function resolveHostPaths(target, { scope = "user", cwd = process.cwd(), homeDir = os.homedir() } = {}) {
  const key = String(target || "").trim().toLowerCase();
  const isProj = scope === "project";
  switch (key) {
    case "claude":
      return {
        configPath: isProj ? path.join(cwd, ".mcp.json") : path.join(homeDir, ".claude.json"),
        skillPath: isProj ? path.join(cwd, ".claude", "skills", "swarm2", "SKILL.md") : path.join(homeDir, ".claude", "skills", "swarm2", "SKILL.md"),
        format: "mcpServers",
      };
    case "codex":
      return {
        configPath: isProj ? path.join(cwd, ".codex", "config.toml") : path.join(homeDir, ".codex", "config.toml"),
        skillPath: path.join(homeDir, ".agents", "skills", "swarm2", "SKILL.md"),
        format: "toml",
      };
    case "cursor":
      return {
        configPath: isProj ? path.join(cwd, ".cursor", "mcp.json") : path.join(homeDir, ".cursor", "mcp.json"),
        skillPath: null,
        format: "mcpServers",
      };
    case "windsurf":
      return {
        configPath: path.join(homeDir, ".codeium", "windsurf", "mcp_config.json"),
        skillPath: null,
        format: "mcpServers",
      };
    case "gemini":
      return {
        configPath: isProj ? path.join(cwd, ".gemini", "settings.json") : path.join(homeDir, ".gemini", "settings.json"),
        skillPath: null,
        format: "mcpServers",
      };
    case "opencode":
      return {
        configPath: isProj ? path.join(cwd, "opencode.json") : path.join(homeDir, ".config", "opencode", "opencode.json"),
        skillPath: null,
        format: "opencode",
      };
    case "antigravity":
      return {
        configPath: path.join(homeDir, ".gemini", "config", "plugins", "swarm2", "plugin.json"),
        skillPath: null,
        format: "antigravity",
      };
    default:
      throw new Error(`Unknown host target "${target}". Expected one of: ${HOST_TARGETS.join(", ")}, all.`);
  }
}

export function detectHosts({ homeDir = os.homedir() } = {}) {
  const checks = [
    { id: "claude", dir: path.join(homeDir, ".claude") },
    { id: "codex", dir: path.join(homeDir, ".codex") },
    { id: "cursor", dir: path.join(homeDir, ".cursor") },
    { id: "windsurf", dir: path.join(homeDir, ".codeium", "windsurf") },
    { id: "gemini", dir: path.join(homeDir, ".gemini") },
    { id: "opencode", dir: path.join(homeDir, ".config", "opencode") },
    { id: "antigravity", dir: path.join(homeDir, ".gemini", "config", "plugins", "swarm2") },
  ];
  return checks.map((c) => {
    const p = resolveHostPaths(c.id, { scope: "user", homeDir });
    let installed = false;
    try {
      if (c.id === "antigravity") installed = fs.existsSync(p.configPath);
      else if (fs.existsSync(p.configPath)) {
        const txt = fs.readFileSync(p.configPath, "utf8");
        installed = /swarm2/.test(txt);
      }
    } catch {}
    return {
      id: c.id,
      detected: fs.existsSync(c.dir) || fs.existsSync(p.configPath),
      installed,
      configPath: p.configPath,
    };
  });
}

export function installHost(target, { scope = "user", cwd = process.cwd(), pluginRoot, dryRun = false, homeDir = os.homedir() } = {}) {
  const key = String(target || "").trim().toLowerCase();
  if (key === "all") {
    const detected = detectHosts({ homeDir }).filter((h) => h.detected && h.id !== "antigravity");
    return detected.map((h) => installHost(h.id, { scope, cwd, pluginRoot, dryRun, homeDir }));
  }
  const paths = resolveHostPaths(key, { scope, cwd, homeDir });
  const entry = mcpEntryStdio(pluginRoot);

  if (paths.format === "antigravity") {
    return { host: key, status: fs.existsSync(paths.configPath) ? "already-installed" : "manual", configPath: paths.configPath, dryRun };
  }

  if (paths.format === "toml") {
    const prev = fs.existsSync(paths.configPath) ? fs.readFileSync(paths.configPath, "utf8") : "";
    const next = upsertTomlMcpSection(prev, "swarm2", entry);
    if (!dryRun) {
      fs.mkdirSync(path.dirname(paths.configPath), { recursive: true });
      fs.writeFileSync(paths.configPath, next, "utf8");
    }
    const skill = paths.skillPath ? copySkillFile(pluginRoot, paths.skillPath, dryRun) : null;
    return { host: key, status: dryRun ? "dry-run" : "installed", configPath: paths.configPath, skillPath: skill, dryRun };
  }

  if (paths.format === "opencode") {
    const obj = readJsonSafe(paths.configPath);
    obj.mcp = obj.mcp && typeof obj.mcp === "object" ? obj.mcp : {};
    obj.mcp.servers = obj.mcp.servers && typeof obj.mcp.servers === "object" ? obj.mcp.servers : {};
    obj.mcp.servers.swarm2 = {
      type: "local",
      command: [entry.command, ...entry.args],
      enabled: true,
    };
    writeJsonFile(paths.configPath, obj, dryRun);
    return { host: key, status: dryRun ? "dry-run" : "installed", configPath: paths.configPath, skillPath: null, dryRun };
  }

  // Standard mcpServers JSON format (claude, cursor, windsurf, gemini)
  const obj = readJsonSafe(paths.configPath);
  obj.mcpServers = obj.mcpServers && typeof obj.mcpServers === "object" ? obj.mcpServers : {};
  obj.mcpServers.swarm2 = entry;
  writeJsonFile(paths.configPath, obj, dryRun);
  const skill = paths.skillPath ? copySkillFile(pluginRoot, paths.skillPath, dryRun) : null;
  return { host: key, status: dryRun ? "dry-run" : "installed", configPath: paths.configPath, skillPath: skill, dryRun };
}

export function uninstallHost(target, { scope = "user", cwd = process.cwd(), dryRun = false, homeDir = os.homedir() } = {}) {
  const key = String(target || "").trim().toLowerCase();
  const paths = resolveHostPaths(key, { scope, cwd, homeDir });
  if (paths.format === "antigravity") {
    return { host: key, status: "manual", configPath: paths.configPath, dryRun };
  }
  if (!fs.existsSync(paths.configPath)) {
    return { host: key, status: "not-found", configPath: paths.configPath, dryRun };
  }
  if (paths.format === "toml") {
    const prev = fs.readFileSync(paths.configPath, "utf8");
    const res = removeTomlMcpSection(prev, "swarm2");
    if (res.changed && !dryRun) fs.writeFileSync(paths.configPath, res.text, "utf8");
    return { host: key, status: res.changed ? (dryRun ? "dry-run" : "removed") : "not-found", configPath: paths.configPath, dryRun };
  }
  const obj = readJsonSafe(paths.configPath);
  let changed = false;
  if (paths.format === "opencode") {
    if (obj.mcp?.servers && Object.hasOwn(obj.mcp.servers, "swarm2")) {
      delete obj.mcp.servers.swarm2;
      changed = true;
    }
  } else if (obj.mcpServers && Object.hasOwn(obj.mcpServers, "swarm2")) {
    delete obj.mcpServers.swarm2;
    changed = true;
  }
  if (changed && !dryRun) writeJsonFile(paths.configPath, obj, false);
  return { host: key, status: changed ? (dryRun ? "dry-run" : "removed") : "not-found", configPath: paths.configPath, dryRun };
}

export function printHostConfig(target, { pluginRoot } = {}) {
  const entry = mcpEntryStdio(pluginRoot);
  const key = String(target || "mcpServers").trim().toLowerCase();
  if (key === "codex" || key === "toml") {
    return `[mcp_servers.swarm2]\ncommand = "${escapeTomlString(entry.command)}"\nargs = ["${escapeTomlString(entry.args[0])}"]\n`;
  }
  if (key === "opencode") {
    return JSON.stringify({ mcp: { servers: { swarm2: { type: "local", command: [entry.command, ...entry.args], enabled: true } } } }, null, 2);
  }
  return JSON.stringify({ mcpServers: { swarm2: entry } }, null, 2);
}
