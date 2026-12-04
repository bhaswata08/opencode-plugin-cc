// Shared child-process, timeout, watchdog, and inflight-tracking helpers for
// CLI-per-prompt transports (agy-runner.mjs, codex-runner.mjs).

import { spawn, spawnSync } from "node:child_process";

const IS_WINDOWS = process.platform === "win32";

export const EXIT_DRAIN_GRACE_MS = 500;

/**
 * Return true on Windows when `bin` is a script shim (.cmd/.bat/.ps1) that
 * requires a shell to execute. Native binaries are spawned directly so argv
 * quoting and process killing work reliably.
 * @param {string} bin
 * @returns {boolean}
 */
export function needsWindowsShell(bin) {
  if (process.platform !== "win32") return false;
  return /\.(cmd|bat|ps1)$/i.test(bin);
}

/**
 * Resolve a positive millisecond cap from an explicit option or ordered env vars.
 * @param {unknown} optVal
 * @param {string[]} envNames
 * @param {number} defaultMs
 * @returns {number}
 */
export function resolveCapTimeoutMs(optVal, envNames, defaultMs) {
  if (optVal !== undefined) {
    const v = Number(optVal);
    if (Number.isFinite(v) && v > 0) return v;
  }
  for (const name of envNames) {
    const v = Number(process.env[name]);
    if (Number.isFinite(v) && v > 0) return v;
  }
  return defaultMs;
}

/**
 * Resolve an idle timeout (0 or non-finite disables the watchdog).
 * @param {unknown} optVal
 * @param {string[]} envNames
 * @param {number} defaultMs
 * @returns {number}
 */
export function resolveIdleTimeoutMs(optVal, envNames, defaultMs) {
  if (optVal !== undefined) {
    const v = Number(optVal);
    return Number.isFinite(v) && v > 0 ? v : 0;
  }
  for (const name of envNames) {
    if (process.env[name] !== undefined) {
      const v = Number(process.env[name]);
      return Number.isFinite(v) && v > 0 ? v : 0;
    }
  }
  return defaultMs;
}

/**
 * Resolve maximum idle extensions (0 disables extensions).
 * @param {unknown} optVal
 * @param {string[]} envNames
 * @param {number} defaultMax
 * @returns {number}
 */
export function resolveMaxIdleExtensions(optVal, envNames, defaultMax) {
  if (optVal !== undefined) {
    const v = Number(optVal);
    return Number.isFinite(v) && v >= 0 ? v : 0;
  }
  for (const name of envNames) {
    if (process.env[name] !== undefined) {
      const v = Number(process.env[name]);
      return Number.isFinite(v) && v >= 0 ? v : 0;
    }
  }
  return defaultMax;
}

/**
 * Return the last `n` non-blank lines of `text`.
 * @param {string} text
 * @param {number} [n]
 * @returns {string}
 */
export function tailLines(text, n = 10) {
  const lines = String(text ?? "").split("\n").filter((l) => l.trim() !== "");
  return lines.slice(-n).join("\n");
}

/**
 * Count descendant child processes of `pid`. Returns:
 *   -1 — feature unavailable (Windows, pgrep missing, etc.) — caller should skip check
 *    0 — no children
 *   >0 — that many children
 * @param {number|undefined} pid
 * @returns {number}
 */
export function countChildren(pid) {
  if (!pid || IS_WINDOWS) return -1;
  try {
    const queue = [String(pid)];
    const visited = new Set([String(pid)]);
    let total = 0;
    while (queue.length > 0) {
      const parent = queue.shift();
      const r = spawnSync("pgrep", ["-P", parent], {
        encoding: "utf8",
        timeout: 2000,
      });
      if (r.error) return total > 0 ? total : -1;
      const out = (r.stdout || "").trim();
      if (!out) continue;
      const pids = out.split("\n").map((l) => l.trim()).filter(Boolean);
      for (const childPid of pids) {
        if (!visited.has(childPid)) {
          visited.add(childPid);
          queue.push(childPid);
          total++;
        }
      }
    }
    return total;
  } catch {
    return -1;
  }
}

/**
 * Send SIGTERM to `proc` and escalate to SIGKILL after 10s.
 * @param {import("node:child_process").ChildProcess} proc
 * @param {(() => void)|null} [onHardKill]
 * @returns {() => void} cancel escalation timer
 */
export function killWithEscalation(proc, onHardKill = null) {
  try { proc.kill("SIGTERM"); } catch { /* already gone */ }
  // Escalate so a wedged child cannot outlive the timeout. Unref'd:
  // the primary close/error handlers below already settle the wait.
  const esc = setTimeout(() => {
    try { proc.kill("SIGKILL"); } catch { /* already gone */ }
    if (onHardKill) {
      const hard = setTimeout(onHardKill, 2_000);
      hard.unref?.();
    }
  }, 10_000);
  esc.unref?.();
  return () => clearTimeout(esc);
}

/**
 * Format milliseconds into a compact human-readable duration string.
 * @param {number} ms
 * @returns {string}
 */
export function formatTimeoutDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "0ms";
  if (n >= 3_600_000 && n % 3_600_000 === 0) {
    return `${n / 3_600_000}h`;
  }
  if (n >= 60_000 && n % 60_000 === 0) {
    return `${n / 60_000}m`;
  }
  if (n >= 1000 && n % 1000 === 0) {
    return `${n / 1000}s`;
  }
  if (n >= 3_600_000) {
    const hours = (n / 3_600_000).toFixed(1).replace(/\.0$/, "");
    return `${hours}h`;
  }
  if (n >= 60_000) {
    const mins = (n / 60_000).toFixed(1).replace(/\.0$/, "");
    return `${mins}m`;
  }
  if (n >= 1000) {
    const secs = (n / 1000).toFixed(1).replace(/\.0$/, "");
    return `${secs}s`;
  }
  return `${n}ms`;
}

/**
 * Wait for a spawned child process to exit, draining buffered stdio briefly if
 * a detached grandchild keeps pipes open after exit.
 * @param {import("node:child_process").ChildProcess} proc
 * @param {{ timeoutMs?: number, graceMs?: number, onTimeout?: (() => void)|null }} [opts]
 * @returns {Promise<number>}
 */
export function waitForProcess(proc, {
  timeoutMs = 14_400_000,
  graceMs = EXIT_DRAIN_GRACE_MS,
  onTimeout = null,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let exitCode = null;
    let timer = null;
    let graceTimer = null;

    function settle(code) {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      resolve(code ?? 1);
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        try { onTimeout?.(); } catch {}
        killWithEscalation(proc, () => settle(1));
      }, timeoutMs);
    }

    if (proc.exitCode !== null || proc.signalCode !== null) {
      exitCode = proc.exitCode ?? (proc.signalCode ? 1 : 0);
      graceTimer = setTimeout(() => {
        settle(exitCode);
      }, graceMs);
      graceTimer.unref?.();
    } else {
      proc.on("exit", (code, signal) => {
        exitCode = code ?? (signal ? 1 : 0);
        graceTimer = setTimeout(() => {
          settle(exitCode);
        }, graceMs);
        graceTimer.unref?.();
      });
    }

    proc.on("close", (code) => {
      settle(code ?? exitCode ?? 0);
    });

    proc.on("error", () => {
      settle(1);
    });
  });
}

/**
 * Run a short-lived CLI binary invocation with stdin closed and bounded timeout.
 * @param {string} bin
 * @param {string[]} args
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<{ stdout: string, stderr: string, exitCode: number }>}
 */
export function runCliBinary(bin, args, { timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    const proc = spawn(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: needsWindowsShell(bin),
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let exitCode = null;
    let graceTimer = null;

    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch { /* already gone */ }
      settle(1, `${stderr}\n(timed out after ${timeoutMs}ms)`);
    }, timeoutMs);

    function settle(code, errText) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      resolve({
        stdout,
        stderr: errText !== undefined ? errText : stderr,
        exitCode: code ?? 1,
      });
    }

    proc.stdout.on("data", (d) => (stdout += d));
    proc.stderr.on("data", (d) => (stderr += d));

    if (proc.exitCode !== null || proc.signalCode !== null) {
      exitCode = proc.exitCode ?? (proc.signalCode ? 1 : 0);
      graceTimer = setTimeout(() => settle(exitCode), EXIT_DRAIN_GRACE_MS);
      graceTimer.unref?.();
    } else {
      proc.on("exit", (code, signal) => {
        exitCode = code ?? (signal ? 1 : 0);
        graceTimer = setTimeout(() => settle(exitCode), EXIT_DRAIN_GRACE_MS);
        graceTimer.unref?.();
      });
    }

    proc.on("close", (code) => {
      settle(code ?? exitCode ?? 0);
    });

    proc.on("error", (err) => {
      settle(1, String(err));
    });
  });
}

/**
 * Watch a long-running CLI child for stream inactivity, granting bounded
 * extensions while descendant child processes are alive.
 * @param {import("node:child_process").ChildProcess} proc
 * @param {{ idleTimeout?: number, maxExtensions?: number, label?: string, onProgress?: ((msg: string) => void)|null, onIdleKill?: (() => void)|null }} [opts]
 */
export function createIdleWatchdog(proc, {
  idleTimeout = 0,
  maxExtensions = 0,
  label = "cli",
  onProgress = null,
  onIdleKill = null,
} = {}) {
  let lastActivity = Date.now();
  let idleExtensionsUsed = 0;
  let idleTimer = null;
  let stopped = false;

  function checkIdle() {
    if (stopped) return;
    const now = Date.now();
    const timeSinceActivity = now - lastActivity;
    if (timeSinceActivity < idleTimeout) {
      const remaining = Math.max(1, idleTimeout - timeSinceActivity);
      idleTimer = setTimeout(checkIdle, remaining);
      idleTimer.unref?.();
      return;
    }

    const rawChildren = countChildren(proc.pid);
    const liveChildren = Math.max(0, rawChildren);
    if (liveChildren > 0 && idleExtensionsUsed < maxExtensions) {
      idleExtensionsUsed++;
      lastActivity = Date.now();
      const quietSec = Math.max(1, Math.floor(timeSinceActivity / 1000));
      const msg = `${label} idle watchdog: quiet for ${quietSec}s, but child process(es) alive (${liveChildren}); idle extension ${idleExtensionsUsed}/${maxExtensions}`;
      if (onProgress) {
        try { onProgress(msg); } catch {}
      }
      idleTimer = setTimeout(checkIdle, idleTimeout);
      idleTimer.unref?.();
    } else {
      stopped = true;
      try { onIdleKill?.(); } catch {}
      killWithEscalation(proc);
    }
  }

  if (idleTimeout > 0) {
    idleTimer = setTimeout(checkIdle, idleTimeout);
    idleTimer.unref?.();
  }

  return {
    touchStdout() {
      lastActivity = Date.now();
      // Extensions are per quiet stretch, not per run: a long job may run
      // many slow commands, and each one gets the full allowance.
      idleExtensionsUsed = 0;
    },
    touchStderr() {
      lastActivity = Date.now();
    },
    stop() {
      stopped = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    },
  };
}

/**
 * Track in-flight CLI child processes keyed by requested session id so
 * abortSession can terminate the live process without stale-entry shadowing.
 */
export function createProcTracker() {
  const inflight = new Map();
  return {
    track(key, proc) {
      const entry = { proc, requestedId: key, startedAt: Date.now() };
      inflight.set(`req:${key ?? ""}`, entry);
      return entry;
    },
    untrack(entry) {
      for (const [k, v] of inflight) {
        if (v === entry) inflight.delete(k);
      }
    },
    abort(id) {
      const entry = inflight.get(`req:${id ?? ""}`) ?? null;
      if (!entry) return false;
      try { entry.proc.kill("SIGTERM"); } catch { return false; }
      const esc = setTimeout(() => { try { entry.proc.kill("SIGKILL"); } catch { /* already gone */ } }, 5_000);
      esc.unref?.();
      return true;
    },
  };
}
