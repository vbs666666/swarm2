import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const BUSY_COOLDOWN_MS = 60 * 1000;

const _memThrottle = new Map();
const _busyThrottle = new Map();

export function isAutoUpdateDisabled(env = process.env) {
  return ["0", "false", "off"].includes(String(env.SWARM2_AUTO_UPDATE || "").trim().toLowerCase());
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function hasActiveSlots(dataDir) {
  if (!dataDir) return false;
  try {
    const raw = fs.readFileSync(path.join(dataDir, ".slots.json"), "utf8");
    const parsed = JSON.parse(raw);
    const slots = parsed?.slots && typeof parsed.slots === "object" ? Object.values(parsed.slots) : [];
    return slots.some((slot) => isPidAlive(slot?.pid));
  } catch {
    return false;
  }
}

function execGit(repoDir, args, { env = process.env, timeoutMs = 25000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", repoDir, ...args],
      {
        env: {
          ...env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_SSH_COMMAND: env.GIT_SSH_COMMAND || "ssh -o BatchMode=yes -o ConnectTimeout=8",
        },
        timeout: timeoutMs,
      },
      (err, stdout, stderr) => {
        if (err) {
          err.stderr = stderr;
          return reject(err);
        }
        resolve({ stdout: String(stdout || "").trim(), stderr: String(stderr || "").trim() });
      }
    );
  });
}

function writeStamp(dataDir, now = Date.now()) {
  if (!dataDir) return;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, ".update-check"), `${now}\n`, "utf8");
  } catch {}
}

export async function runUpdate(repoDir, { dataDir = null, skipIfBusy = false, env = process.env } = {}) {
  const root = path.resolve(repoDir);
  if (!fs.existsSync(path.join(root, ".git"))) {
    return { status: "skipped", reason: "not-git" };
  }
  if (skipIfBusy && dataDir && hasActiveSlots(dataDir)) {
    return { status: "skipped", reason: "busy" };
  }

  let branch = "";
  try {
    const res = await execGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], { env });
    branch = res.stdout;
  } catch {
    return { status: "skipped", reason: "detached-head" };
  }
  if (!branch) return { status: "skipped", reason: "detached-head" };

  try {
    const status = await execGit(root, ["status", "--porcelain", "-uno"], { env });
    if (status.stdout) return { status: "skipped", reason: "dirty", branch };
  } catch (err) {
    return { status: "error", branch, error: String(err?.stderr || err?.message || err).trim() };
  }

  let remote = "origin";
  try {
    const res = await execGit(root, ["config", "--get", `branch.${branch}.remote`], { env });
    if (res.stdout) remote = res.stdout;
  } catch {}

  let before = "";
  try {
    before = (await execGit(root, ["rev-parse", "--short", "HEAD"], { env })).stdout;
  } catch (err) {
    return { status: "error", branch, error: String(err?.stderr || err?.message || err).trim() };
  }

  try {
    await execGit(
      root,
      ["-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=10", "pull", "--no-rebase", "--ff-only", remote, branch],
      { env }
    );
  } catch (err) {
    return { status: "error", branch, before, error: String(err?.stderr || err?.message || err).trim() };
  }

  let after = before;
  try {
    after = (await execGit(root, ["rev-parse", "--short", "HEAD"], { env })).stdout || before;
  } catch {}

  writeStamp(dataDir);
  return { status: before === after ? "up-to-date" : "updated", branch, before, after };
}

export function maybeTriggerAutoUpdate({
  repoDir,
  dataDir,
  intervalMs = DEFAULT_UPDATE_INTERVAL_MS,
  env = process.env,
} = {}) {
  try {
    if (isAutoUpdateDisabled(env)) return { triggered: false, reason: "disabled" };
    if (String(env.SWARM2_AUTO_UPDATE || "").trim() !== "1" && (Boolean(env.NODE_TEST_CONTEXT) || process.execArgv.includes("--test"))) {
      return { triggered: false, reason: "test-env" };
    }
    const root = path.resolve(repoDir);
    if (!fs.existsSync(path.join(root, ".git"))) return { triggered: false, reason: "not-git" };

    const now = Date.now();
    const key = `${root}\0${dataDir || ""}`;
    const memLast = _memThrottle.get(key);
    if (memLast !== undefined && now - memLast < intervalMs) {
      return { triggered: false, reason: "throttled" };
    }

    if (dataDir) {
      const stampPath = path.join(dataDir, ".update-check");
      try {
        const raw = fs.readFileSync(stampPath, "utf8").trim();
        const lastMs = Number.parseInt(raw, 10);
        if (Number.isFinite(lastMs) && now - lastMs < intervalMs) {
          _memThrottle.set(key, lastMs);
          return { triggered: false, reason: "throttled" };
        }
      } catch {}

      const busyLast = _busyThrottle.get(key);
      if (busyLast !== undefined && now - busyLast < BUSY_COOLDOWN_MS) {
        return { triggered: false, reason: "busy" };
      }
      if (hasActiveSlots(dataDir)) {
        _busyThrottle.set(key, now);
        return { triggered: false, reason: "busy" };
      }
      _busyThrottle.delete(key);
    }

    _memThrottle.set(key, now);
    writeStamp(dataDir, now);

    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--bg", root, dataDir || ""], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env,
    });
    child.on("error", () => {});
    child.unref();
    return { triggered: true };
  } catch {
    return { triggered: false, reason: "error" };
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainEntry() && process.argv[2] === "--bg") {
  const repoDir = process.argv[3] || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const dataDir = process.argv[4] || null;
  runUpdate(repoDir, { dataDir, skipIfBusy: true }).catch(() => {});
}
