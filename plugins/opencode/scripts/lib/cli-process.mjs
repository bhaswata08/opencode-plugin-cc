// Shared child-process, timeout, watchdog, and inflight-tracking helpers for
// CLI-per-prompt transports (agy-runner.mjs, codex-runner.mjs).

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";

const IS_WINDOWS = process.platform === "win32";

export const EXIT_DRAIN_GRACE_MS = 500;

const groupOwnedProcs = new WeakSet();

function isProcessGroupLeader(pid) {
  if (!pid || IS_WINDOWS) return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const rparen = stat.lastIndexOf(")");
    if (rparen === -1) return false;
    const fields = stat.slice(rparen + 2).trim().split(/\s+/);
    const pgrp = Number(fields[2]);
    return pgrp === pid;
  } catch {
    return false;
  }
}

function isGroupOwned(proc) {
  if (!proc || IS_WINDOWS || !proc.pid) return false;
  return groupOwnedProcs.has(proc) || isProcessGroupLeader(proc.pid);
}

function signalProcessOrGroup(proc, sig, isGroup = isGroupOwned(proc)) {
  if (!IS_WINDOWS && proc?.pid && isGroup) {
    try {
      process.kill(-proc.pid, sig);
      return true;
    } catch {
      // Group may already be gone or not a group leader; fall back below.
    }
  }
  try {
    proc.kill(sig);
    return true;
  } catch {
    return false;
  }
}

function destroyStdioStreams(proc) {
  try { proc?.stdin?.destroy(); } catch {}
  try { proc?.stdout?.destroy(); } catch {}
  try { proc?.stderr?.destroy(); } catch {}
}

/**
 * Spawn a CLI child process in its own process group on POSIX so signals
 * target the CLI and any shell grandchildren together.
 * @param {string} bin
 * @param {string[]} args
 * @param {import("node:child_process").SpawnOptions} [opts]
 * @returns {import("node:child_process").ChildProcess}
 */
export function spawnCli(bin, args, opts = {}) {
  const detached = opts.detached ?? !IS_WINDOWS;
  const proc = spawn(bin, args, { ...opts, detached });
  if (detached && !IS_WINDOWS) {
    groupOwnedProcs.add(proc);
  }
  return proc;
}

/**
 * Largest prompt passed as one argv element. Linux caps a single argument at
 * 128 KiB (MAX_ARG_STRLEN), whatever ARG_MAX says, and spawn fails with E2BIG
 * past it. Anything bigger goes over stdin.
 */
export const ARGV_PROMPT_MAX_BYTES = 120_000;

/** @param {string} promptText */
export function promptNeedsStdin(promptText) {
  return Buffer.byteLength(promptText, "utf8") > ARGV_PROMPT_MAX_BYTES;
}

/**
 * Write the prompt to a child's stdin and close it. A CLI that exits before
 * reading everything (quota, bad flag) raises EPIPE here; its own output and
 * exit code already report the failure, so the pipe error is dropped.
 * @param {import("node:child_process").ChildProcess} proc
 * @param {string} promptText
 */
export function writePromptToStdin(proc, promptText) {
  proc.stdin.on("error", () => {});
  proc.stdin.end(promptText);
}

/**
 * Resolve the whole-job deadline budget in milliseconds.
 * Honors OPENCODE_JOB_TIMEOUT_MS if set; otherwise takes the max of any
 * configured per-backend caps, defaulting to 14,400,000ms (4h).
 * @param {number} [defaultMs]
 * @returns {number}
 */
export function resolveJobTimeoutMs(defaultMs = 14_400_000) {
  const explicit = Number(process.env.OPENCODE_JOB_TIMEOUT_MS);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const configured = [
    process.env.AGY_PRINT_TIMEOUT_MS,
    process.env.CODEX_EXEC_TIMEOUT_MS,
    process.env.OPENCODE_PROMPT_TIMEOUT_MS,
  ]
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v > 0);
  return configured.length > 0 ? Math.max(...configured) : defaultMs;
}

/**
 * Compute remaining time up to `deadline` capped by `capMs`.
 * @param {number|undefined} deadline
 * @param {number} capMs
 * @returns {{ timeoutMs: number, expired: boolean }}
 */
export function remainingFromDeadline(deadline, capMs) {
  if (!Number.isFinite(deadline)) return { timeoutMs: capMs, expired: false };
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { timeoutMs: 0, expired: true };
  return { timeoutMs: Math.min(capMs, remaining), expired: false };
}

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
 * Send SIGTERM to `proc` (or its process group when detached) and escalate to
 * SIGKILL after 10s.
 * @param {import("node:child_process").ChildProcess} proc
 * @param {(() => void)|null} [onHardKill]
 * @returns {() => void} cancel escalation timer
 */
export function killWithEscalation(proc, onHardKill = null) {
  const isGroup = isGroupOwned(proc);
  signalProcessOrGroup(proc, "SIGTERM", isGroup);
  // Escalate so a wedged child cannot outlive the timeout. Unref'd:
  // the primary close/error handlers below already settle the wait.
  const esc = setTimeout(() => {
    signalProcessOrGroup(proc, "SIGKILL", isGroup);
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
  const isGroup = isGroupOwned(proc);
  return new Promise((resolve) => {
    let settled = false;
    let exitCode = null;
    let timer = null;
    let graceTimer = null;

    function settle(code, { killGroup = false } = {}) {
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
      if (killGroup && !IS_WINDOWS && isGroup && proc?.pid) {
        try { process.kill(-proc.pid, "SIGKILL"); } catch { /* already gone */ }
      }
      destroyStdioStreams(proc);
      resolve(code ?? 1);
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        try { onTimeout?.(); } catch {}
        killWithEscalation(proc, () => settle(1, { killGroup: true }));
      }, timeoutMs);
    }

    if (proc.exitCode !== null || proc.signalCode !== null) {
      exitCode = proc.exitCode ?? (proc.signalCode ? 1 : 0);
      graceTimer = setTimeout(() => {
        settle(exitCode, { killGroup: true });
      }, graceMs);
      graceTimer.unref?.();
    } else {
      proc.on("exit", (code, signal) => {
        exitCode = code ?? (signal ? 1 : 0);
        graceTimer = setTimeout(() => {
          settle(exitCode, { killGroup: true });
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
    const proc = spawnCli(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: needsWindowsShell(bin),
    });
    const isGroup = isGroupOwned(proc);
    let stdout = "";
    let stderr = "";
    let settled = false;
    let exitCode = null;
    let graceTimer = null;

    const timer = setTimeout(() => {
      signalProcessOrGroup(proc, "SIGKILL", isGroup);
      settle(1, `${stderr}\n(timed out after ${timeoutMs}ms)`, { killGroup: true });
    }, timeoutMs);

    function settle(code, errText, { killGroup = false } = {}) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (killGroup && !IS_WINDOWS && isGroup && proc?.pid) {
        try { process.kill(-proc.pid, "SIGKILL"); } catch { /* already gone */ }
      }
      destroyStdioStreams(proc);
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
      graceTimer = setTimeout(() => settle(exitCode, undefined, { killGroup: true }), EXIT_DRAIN_GRACE_MS);
      graceTimer.unref?.();
    } else {
      proc.on("exit", (code, signal) => {
        exitCode = code ?? (signal ? 1 : 0);
        graceTimer = setTimeout(() => settle(exitCode, undefined, { killGroup: true }), EXIT_DRAIN_GRACE_MS);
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
 * @param {{ idleTimeout?: number, maxExtensions?: number, label?: string, onProgress?: ((msg: string) => void)|null, onIdleKill?: ((info: {silentMs: number, extensionsUsed: number}) => void)|null }} [opts]
 */
export function createIdleWatchdog(proc, {
  idleTimeout = 0,
  maxExtensions = 0,
  label = "cli",
  onProgress = null,
  onIdleKill = null,
} = {}) {
  let lastActivity = Date.now();
  // Unlike lastActivity, not moved by an extension: when output last arrived.
  let lastOutput = lastActivity;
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
      try {
        onIdleKill?.({
          silentMs: now - lastOutput,
          extensionsUsed: idleExtensionsUsed,
        });
      } catch {}
      killWithEscalation(proc);
    }
  }

  if (idleTimeout > 0) {
    idleTimer = setTimeout(checkIdle, idleTimeout);
    idleTimer.unref?.();
  }

  return {
    touchStdout() {
      lastActivity = lastOutput = Date.now();
      // Extensions are per quiet stretch, not per run: a long job may run
      // many slow commands, and each one gets the full allowance.
      idleExtensionsUsed = 0;
    },
    touchStderr() {
      lastActivity = lastOutput = Date.now();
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
const allTrackers = new Set();

/**
 * SIGTERM every tracked in-flight CLI (its whole process group when it leads
 * one). Returns the signalled { proc, isGroup } entries so a caller that is
 * about to exit can escalate itself; the per-abort escalation timers are
 * unref'd and would never fire once the process exits.
 * @returns {Array<{ proc: import("node:child_process").ChildProcess, isGroup: boolean }>}
 */
export function abortAllTracked() {
  const out = [];
  for (const tracker of allTrackers) {
    for (const entry of tracker.entries()) {
      const isGroup = isGroupOwned(entry.proc);
      if (signalProcessOrGroup(entry.proc, "SIGTERM", isGroup)) {
        out.push({ proc: entry.proc, isGroup });
      }
    }
  }
  return out;
}

function groupOrProcAlive(proc, isGroup) {
  if (!proc?.pid) return false;
  try {
    process.kill(isGroup ? -proc.pid : proc.pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Install SIGTERM/SIGINT handlers for a worker process: abort tracked CLI
 * process groups (the CLI is detached into its own group, so a bare SIGTERM to
 * the worker would orphan it), escalate to SIGKILL after `graceMs`, then exit.
 * @param {{ graceMs?: number, exit?: (code: number) => void }} [opts]
 */
export function installWorkerTerminationHandlers({ graceMs = 3_000, exit = (c) => process.exit(c) } = {}) {
  let terminating = false;
  const onSignal = (sig) => {
    if (terminating) return;
    terminating = true;
    const code = sig === "SIGINT" ? 130 : 143;
    const targets = abortAllTracked();
    if (targets.length === 0) {
      exit(code);
      return;
    }
    const started = Date.now();
    const poll = setInterval(() => {
      const alive = targets.filter((t) => groupOrProcAlive(t.proc, t.isGroup));
      if (alive.length === 0) {
        clearInterval(poll);
        exit(code);
      } else if (Date.now() - started >= graceMs) {
        clearInterval(poll);
        for (const t of alive) signalProcessOrGroup(t.proc, "SIGKILL", t.isGroup);
        exit(code);
      }
    }, 50);
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
}

export function createProcTracker() {
  const inflight = new Map();
  const tracker = {
    entries() {
      return [...inflight.values()];
    },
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
      const isGroup = isGroupOwned(entry.proc);
      if (!signalProcessOrGroup(entry.proc, "SIGTERM", isGroup)) return false;
      const esc = setTimeout(() => {
        signalProcessOrGroup(entry.proc, "SIGKILL", isGroup);
      }, 5_000);
      esc.unref?.();
      return true;
    },
  };
  allTrackers.add(tracker);
  return tracker;
}
