// Process utilities for the OpenCode companion.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";

const IS_WINDOWS = process.platform === "win32";

/**
 * Resolve the full path to the `opencode` binary.
 * @returns {Promise<string|null>}
 */
export async function resolveOpencodeBinary() {
  return new Promise((resolve) => {
    // `which` isn't a native Windows binary; `where` is the equivalent.
    const proc = spawn(IS_WINDOWS ? "where" : "which", ["opencode"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    proc.stdout.on("data", (d) => (out += d));
    proc.on("close", (code) => resolve(code === 0 ? out.trim().split(/\r?\n/)[0] : null));
    proc.on("error", () => resolve(null));
  });
}

/**
 * Check if `opencode` CLI is available.
 * @returns {Promise<boolean>}
 */
export async function isOpencodeInstalled() {
  const bin = await resolveOpencodeBinary();
  return bin !== null;
}

/**
 * Get the installed opencode version.
 * @returns {Promise<string|null>}
 */
export async function getOpencodeVersion() {
  return new Promise((resolve) => {
    // Windows npm shims are .cmd/.ps1; spawn() only resolves those via a shell.
    const proc = spawn("opencode", ["--version"], {
      stdio: ["ignore", "pipe", "ignore"],
      shell: IS_WINDOWS,
    });
    let out = "";
    proc.stdout.on("data", (d) => (out += d));
    proc.on("close", (code) => resolve(code === 0 ? out.trim() : null));
    proc.on("error", () => resolve(null));
  });
}

/**
 * Run a command and return { stdout, stderr, exitCode }.
 * @param {string} cmd
 * @param {string[]} args
 * @param {object} [opts]
 * @returns {Promise<{ stdout: string, stderr: string, exitCode: number }>}
 */
export function runCommand(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      shell: IS_WINDOWS,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => (stdout += d));
    proc.stderr.on("data", (d) => (stderr += d));
    proc.on("close", (exitCode) => resolve({ stdout, stderr, exitCode: exitCode ?? 1 }));
    proc.on("error", (err) => resolve({ stdout: "", stderr: String(err), exitCode: 1 }));
  });
}

/**
 * Spawn a detached background process.
 * @param {string} cmd
 * @param {string[]} args
 * @param {object} opts
 * @returns {import("node:child_process").ChildProcess}
 */
export function spawnDetached(cmd, args, opts = {}) {
  const logFd = opts.logFile ? fs.openSync(opts.logFile, "a") : null;
  let child;
  try {
    child = spawn(cmd, args, {
      stdio: logFd === null ? "ignore" : ["ignore", logFd, logFd],
      detached: true,
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      shell: IS_WINDOWS,
    });
  } finally {
    if (logFd !== null) fs.closeSync(logFd);
  }
  child.unref();
  return child;
}

/**
 * Read the Linux `/proc/<pid>/stat` start time (field 22, ticks since boot).
 * Returns null off Linux or when the process does not exist.
 * @param {number|undefined|null} pid
 * @returns {string|null}
 */
export function getProcessStartTime(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0 || IS_WINDOWS) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const rparen = stat.lastIndexOf(")");
    if (rparen === -1) return null;
    const fields = stat.slice(rparen + 2).trim().split(/\s+/);
    const starttime = fields[19];
    return starttime && /^\d+$/.test(starttime) ? starttime : null;
  } catch {
    return null;
  }
}

/**
 * Read `/proc/<pid>/cmdline` on Linux (or `ps` fallback) as a space-joined string.
 * @param {number|undefined|null} pid
 * @returns {string|null}
 */
export function getProcessCmdline(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0 || IS_WINDOWS) return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return raw.replace(/\0+/g, " ").trim();
  } catch {
    // /proc may not exist (macOS) or process exited
    if (!fs.existsSync("/proc")) {
      try {
        const r = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
          encoding: "utf8",
          timeout: 2000,
        });
        if (r.status === 0) return (r.stdout || "").trim();
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Verify that `pid` still belongs to `job` before signaling it (guards against
 * OS PID reuse after a worker exited).
 * @param {number|undefined|null} pid
 * @param {object} [job]
 * @returns {{ match: boolean, alive: boolean, reason?: string }}
 */
export function verifyProcessIdentity(pid, job = {}) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return { match: false, alive: false, reason: "invalid PID" };
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err?.code !== "EPERM") {
      return { match: false, alive: false, reason: "process is no longer running" };
    }
  }

  if (IS_WINDOWS) {
    return { match: true, alive: true };
  }

  if (job?.pidStartTime) {
    const actualStart = getProcessStartTime(pid);
    if (actualStart !== null) {
      if (String(actualStart) !== String(job.pidStartTime)) {
        return {
          match: false,
          alive: true,
          reason: `PID start time mismatch (recorded ${job.pidStartTime}, current ${actualStart})`,
        };
      }
      return { match: true, alive: true };
    }
  }

  const cmdline = getProcessCmdline(pid);
  if (cmdline !== null) {
    if (
      cmdline.includes("opencode-companion.mjs") ||
      (job?.id && cmdline.includes(job.id))
    ) {
      return { match: true, alive: true };
    }
    return {
      match: false,
      alive: true,
      reason: `process cmdline (${cmdline.slice(0, 120) || "empty"}) does not match companion worker`,
    };
  }

  return { match: false, alive: false, reason: "process identity could not be read" };
}

/**
 * Parse `/proc/<pid>/stat` into { ppid, pgrp, startTime } (null when unreadable).
 * @param {number} pid
 * @returns {{ ppid: number, pgrp: number, startTime: string } | null}
 */
function readProcStat(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const rparen = stat.lastIndexOf(")");
    if (rparen === -1) return null;
    const fields = stat.slice(rparen + 2).trim().split(/\s+/);
    // fields[0]=state, [1]=ppid, [2]=pgrp, [19]=starttime
    const ppid = Number(fields[1]);
    const pgrp = Number(fields[2]);
    const startTime = fields[19];
    if (!Number.isInteger(ppid) || !Number.isInteger(pgrp) || !/^\d+$/.test(startTime ?? "")) {
      return null;
    }
    return { ppid, pgrp, startTime };
  } catch {
    return null;
  }
}

/**
 * Collect every descendant of `rootPid` by walking /proc ppid links (Linux).
 * Detached children (own process group/session) are still found because the
 * walk follows parentage, not groups. Returns [] off Linux or when /proc is
 * unreadable. The root itself is not included.
 * @param {number} rootPid
 * @returns {Array<{ pid: number, pgrp: number, startTime: string }>}
 */
export function collectDescendants(rootPid) {
  if (IS_WINDOWS || !Number.isInteger(rootPid) || rootPid <= 1) return [];
  let names;
  try {
    names = fs.readdirSync("/proc");
  } catch {
    return [];
  }
  const children = new Map();
  const info = new Map();
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const st = readProcStat(pid);
    if (!st) continue;
    info.set(pid, st);
    if (!children.has(st.ppid)) children.set(st.ppid, []);
    children.get(st.ppid).push(pid);
  }
  const out = [];
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const child of children.get(cur) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      const st = info.get(child);
      out.push({ pid: child, pgrp: st.pgrp, startTime: st.startTime });
      queue.push(child);
    }
  }
  return out;
}

/**
 * Signal a collected process tree. Each member is re-checked against its
 * recorded start time immediately before the signal so a recycled pid is never
 * hit. Process groups led by a member (pgrp === pid) are signalled too, except
 * the caller's own group. Never signals the caller's own pid.
 * @param {Array<{ pid: number, pgrp: number, startTime: string }>} tree
 * @param {NodeJS.Signals} signal
 * @returns {number} how many members were signalled
 */
export function signalProcessTree(tree, signal) {
  let signalled = 0;
  const ownGroup = readProcStat(process.pid)?.pgrp;
  for (const member of tree) {
    if (member.pid <= 1 || member.pid === process.pid) continue;
    const st = readProcStat(member.pid);
    if (!st || st.startTime !== member.startTime) continue;
    if (st.pgrp === member.pid && member.pid !== ownGroup) {
      try { process.kill(-member.pid, signal); } catch { /* gone */ }
    }
    try {
      process.kill(member.pid, signal);
      signalled++;
    } catch { /* gone */ }
  }
  return signalled;
}

/**
 * SIGTERM a collected tree, wait up to `graceMs` for it to go away, then
 * SIGKILL whatever is still alive with a matching start time.
 * @param {Array<{ pid: number, pgrp: number, startTime: string }>} tree
 * @param {{ graceMs?: number }} [opts]
 * @returns {Promise<void>}
 */
export async function terminateProcessTree(tree, { graceMs = 3000 } = {}) {
  if (tree.length === 0) return;
  signalProcessTree(tree, "SIGTERM");
  const alive = () => tree.some((m) => readProcStat(m.pid)?.startTime === m.startTime);
  const deadline = Date.now() + graceMs;
  while (alive() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (alive()) signalProcessTree(tree, "SIGKILL");
}
