// OpenAI Codex CLI (`codex`) transport.
//
// Selectable alternative to the OpenCode HTTP transport in
// opencode-server.mjs and the agy CLI transport in agy-runner.mjs. There is
// NO codex HTTP server here, so this module shells out to `codex exec --json`
// (and `codex exec resume --json` for follow-ups) per prompt.
//
// Verified against codex-cli 0.172.0:
//   - New session:
//       codex exec --json -C <workspace> -s <sandbox> [-m <model>]
//         [-c model_reasoning_effort=<effort>] --skip-git-repo-check -- <prompt>
//   - Resume:
//       codex exec resume --json [-m <model>]
//         [-c model_reasoning_effort=<effort>] --skip-git-repo-check
//         -- <SESSION_ID> <prompt>
//     (`codex exec resume` does not accept -C or -s; cwd is set on spawn and
//     the sandbox goes in as `-c sandbox_mode="<policy>"`.)
//   - A write seat with a deny floor (see readDenyFloor) runs with
//     --dangerously-bypass-approvals-and-sandbox instead of -s / sandbox_mode;
//     both `exec` and `exec resume` accept it (verified on 0.177.4).
//   - stdin MUST be ignored (/dev/null) when the prompt is in argv, or codex
//     blocks reading it. A prompt too big for argv is passed as `-` and
//     written to stdin instead. codex itself rejects input over 1048576
//     characters (verified on 0.177.4).
//   - Exit code stays 0 even when a turn fails; failure is signalled in JSONL
//     via `turn.failed` or a top-level `error` event with no later `turn.completed`.
//   - `codex debug models` prints JSON `{"models":[{slug, display_name, visibility, ...}]}`.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  EXIT_DRAIN_GRACE_MS,
  needsWindowsShell,
  resolveCapTimeoutMs,
  resolveIdleTimeoutMs,
  resolveMaxIdleExtensions,
  remainingFromDeadline,
  spawnCli,
  promptNeedsStdin,
  writePromptToStdin,
  tailLines,
  countChildren,
  killWithEscalation,
  formatTimeoutDuration,
  waitForProcess,
  runCliBinary,
  createIdleWatchdog,
  createProcTracker,
} from "./cli-process.mjs";
import { getChangedFiles, getUntrackedFiles } from "./git.mjs";
import { singleLine } from "./progress.mjs";
import { withSeatPrompt } from "./seat-prompt.mjs";

// ---------------------------------------------------------------------------
// Env conventions (mirror agy-runner.mjs / OPENCODE_*_TIMEOUT_MS)
// ---------------------------------------------------------------------------

function codexBinary() {
  return process.env.CODEX_BINARY || "codex";
}

function defaultModel() {
  return process.env.CODEX_MODEL || undefined;
}

/**
 * Model a codex run will use: the -m value, else the top-level `model` key in
 * config.toml, which codex applies as written.
 * @param {string} [model]
 * @returns {string|undefined}
 */
export function effectiveModel(model) {
  const passed = model ?? defaultModel();
  if (passed) return passed;
  try {
    const config = fs.readFileSync(path.join(codexHome(), "config.toml"), "utf8");
    // Top-level keys end at the first table header.
    const topLevel = config.split(/^\s*\[/m)[0];
    return topLevel.match(/^\s*model\s*=\s*(["'])(.+?)\1/m)?.[2];
  } catch {
    return undefined;
  }
}

const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

function defaultEffort() {
  const e = process.env.CODEX_EFFORT;
  return VALID_EFFORTS.has(e) ? e : undefined;
}

function execTimeoutMs(opts = {}) {
  return resolveCapTimeoutMs(
    opts.timeoutMs,
    ["CODEX_EXEC_TIMEOUT_MS", "OPENCODE_PROMPT_TIMEOUT_MS"],
    14_400_000,
  );
}

function idleTimeoutMs(opts = {}) {
  return resolveIdleTimeoutMs(
    opts.idleTimeoutMs,
    ["CODEX_IDLE_TIMEOUT_MS", "OPENCODE_IDLE_TIMEOUT_MS"],
    600_000,
  );
}

function maxIdleExtensions(opts = {}) {
  return resolveMaxIdleExtensions(
    opts.maxIdleExtensions,
    ["CODEX_MAX_IDLE_EXTENSIONS", "OPENCODE_MAX_IDLE_EXTENSIONS"],
    2,
  );
}

// ---------------------------------------------------------------------------
// Sandbox & prompt assembly
// ---------------------------------------------------------------------------

const READ_ONLY_AGENTS = new Set([
  "plan",
  "reviewer",
  "adversary",
  "reviewer-fallback",
  "adversary-fallback",
]);
const WRITE_AGENTS = new Set(["build", "coder"]);

// Why a write seat leaves the sandbox. Probed under `codex sandbox` with
// sandbox_mode="workspace-write" on 0.177.4 (2026-12-22): every write to .git
// fails (git add, commit, stash, branch: "Unable to create .git/index.lock"),
// DNS and even loopback TCP are refused, ~ outside the workspace is a
// read-only filesystem, and the nix daemon, docker and the systemd user bus
// sockets are "Operation not permitted". So a sandboxed coder could not
// build (gradle, nix) or commit, and in `codex exec` there is nobody to grant
// an escalation. agy's coder already runs with its sandbox off and
// permissions.deny as the floor; this mirrors that.
export const FULL_ACCESS = "danger-full-access";

/**
 * Map an opencode agent seat name to a codex sandbox policy.
 * Read-only seats and unknown/missing agents default to "read-only" (safer
 * than agy's edit-capable default). Known write seats get FULL_ACCESS when
 * `opts.fullAccess` is set (the caller checked the deny floor) and
 * "workspace-write" otherwise. When `opts.write` (or `opts.isWrite`) is
 * explicitly false, always return "read-only" regardless of agent.
 * @param {string|undefined} agent
 * @param {{ write?: boolean, isWrite?: boolean, fullAccess?: boolean }} [opts]
 * @returns {"read-only"|"workspace-write"|"danger-full-access"}
 */
export function agentToSandbox(agent, opts = {}) {
  if (opts?.write === false || opts?.isWrite === false) return "read-only";
  if (!agent) return "read-only";
  const a = String(agent).trim().toLowerCase();
  if (READ_ONLY_AGENTS.has(a)) return "read-only";
  if (WRITE_AGENTS.has(a)) return opts?.fullAccess ? FULL_ACCESS : "workspace-write";
  return "read-only";
}

/** True for the seats that may leave the sandbox (before the floor check). */
export function isWriteSeat(agent, opts = {}) {
  return agentToSandbox(agent, { ...opts, fullAccess: true }) === FULL_ACCESS;
}

const FORBIDDEN_RULE = /^\s*prefix_rule\s*\(.*decision\s*=\s*"forbidden"/;

/**
 * Count `decision="forbidden"` prefix rules in a codex .rules file body.
 * @param {string} text
 * @returns {number}
 */
export function countForbiddenRules(text) {
  return String(text ?? "").split("\n").filter((l) => FORBIDDEN_RULE.test(l)).length;
}

/**
 * The codex counterpart of agy's permissions.deny: forbidden prefix rules in
 * $CODEX_HOME/rules/*.rules. They still apply with the sandbox bypassed
 * (verified on 0.177.4: a forbidden `touch x` came back "policy forbids
 * commands starting with `touch x`", also inside `bash -lc '...'`), so they
 * are the floor a full-access coder runs on. nixcfg installs them from the
 * same list as agy's deny rules. Never throws.
 * @param {string} [home]
 * @returns {{ dir: string, forbidden: number }}
 */
export function readDenyFloor(home = codexHome()) {
  const dir = path.join(home, "rules");
  let forbidden = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".rules")) continue;
      try {
        forbidden += countForbiddenRules(fs.readFileSync(path.join(dir, name), "utf8"));
      } catch {
        // unreadable file: contributes nothing
      }
    }
  } catch {
    // no rules dir: no floor
  }
  return { dir, forbidden };
}

/**
 * Assemble the prompt for a codex run by prepending the seat system prompt
 * (if an agent file exists for `opts.agent`).
 * @param {string} promptText
 * @param {{ agent?: string }} [opts]
 * @returns {string}
 */
export function buildCodexPrompt(promptText, opts = {}) {
  return withSeatPrompt(promptText, opts.agent);
}

/**
 * Build argv for `codex exec` (new session) or `codex exec resume` (existing session).
 * Never passes `--ephemeral` so sessions persist for resume.
 * A prompt too big for argv becomes `-`; the caller writes it to stdin.
 * @param {string} promptText
 * @param {object} [opts]
 * @param {string} [opts.directory]
 * @param {string} [opts.cwd]
 * @param {string} [opts.model]
 * @param {string} [opts.effort] - low|medium|high|xhigh|max
 * @param {string} [opts.agent]
 * @param {string} [opts.sandbox] - explicit sandbox override
 * @param {boolean} [opts.fullAccess] - write seats bypass the sandbox (caller checked the deny floor)
 * @param {string} [opts.sessionId] - thread_id to resume
 * @param {string} [opts.threadId] - alias for sessionId
 * @param {string} [opts.conversationId] - alias for sessionId
 * @returns {string[]}
 */
export function buildExecArgs(promptText, opts = {}) {
  const promptArg = promptNeedsStdin(promptText) ? "-" : promptText;
  const model = opts.model ?? defaultModel();
  const rawEffort = opts.effort ?? defaultEffort();
  const effort = VALID_EFFORTS.has(rawEffort) ? rawEffort : undefined;
  const directory = opts.directory ?? opts.cwd;
  const sessionId = opts.sessionId ?? opts.threadId ?? opts.conversationId;
  const sandbox = opts.sandbox ?? agentToSandbox(opts.agent, {
    write: opts.write ?? opts.isWrite,
    fullAccess: opts.fullAccess,
  });

  const sandboxArgs = sandbox === FULL_ACCESS
    ? ["--dangerously-bypass-approvals-and-sandbox"]
    : null;

  if (sessionId) {
    // `resume` rejects -s, and without a sandbox it runs read-only, so a
    // resumed coder answers BLOCKED. The config override carries it instead
    // (verified on 0.172.0: without it the write is refused, with it it lands).
    const args = ["exec", "resume", "--json"];
    args.push(...(sandboxArgs ?? ["-c", `sandbox_mode="${sandbox}"`]));
    if (model) args.push("-m", model);
    if (effort) args.push("-c", `model_reasoning_effort=${effort}`);
    args.push("--skip-git-repo-check");
    args.push("--", sessionId, promptArg);
    return args;
  }

  const args = ["exec", "--json"];
  if (directory) args.push("-C", directory);
  args.push(...(sandboxArgs ?? ["-s", sandbox]));
  if (model) args.push("-m", model);
  if (effort) args.push("-c", `model_reasoning_effort=${effort}`);
  args.push("--skip-git-repo-check");
  args.push("--", promptArg);
  return args;
}

// ---------------------------------------------------------------------------
// Output & model parsing (pure, unit-tested)
// ---------------------------------------------------------------------------

/**
 * Parse `codex debug models` JSON output, returning only models with
 * visibility === "list" as [{ id, name }].
 * @param {string} stdout
 * @returns {{ id: string, name: string }[]}
 */
export function parseModelsOutput(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) return [];
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`codex debug models output was not JSON: ${err.message}`);
  }
  const models = Array.isArray(data?.models) ? data.models : null;
  if (!models) {
    throw new Error("codex debug models output missing models array");
  }
  return models
    .filter((m) => m && typeof m === "object" && m.visibility === "list" && typeof m.slug === "string" && m.slug.trim())
    .map((m) => ({
      id: m.slug,
      name: typeof m.display_name === "string" && m.display_name.trim() ? m.display_name.trim() : m.slug,
    }));
}

function formatItemSummary(phase, item) {
  if (!item || typeof item !== "object") return null;
  const type = typeof item.type === "string" ? item.type : "item";

  if (type === "agent_message") {
    if (phase === "started") return "agent responding";
    const text = singleLine(item.text);
    return text ? `agent: ${text}` : "agent message";
  }

  if (type === "command_execution") {
    const cmd = singleLine(item.command);
    if (phase === "started") {
      return cmd ? singleLine(`tool: command (${cmd})`) : "tool: command";
    }
    const hasExit = typeof item.exit_code === "number";
    const verb = hasExit && item.exit_code !== 0 ? "failed" : "completed";
    if (hasExit && cmd) return singleLine(`tool: command ${verb} (exit ${item.exit_code}: ${cmd})`);
    if (hasExit) return `tool: command ${verb} (exit ${item.exit_code})`;
    if (cmd) return singleLine(`tool: command ${verb} (${cmd})`);
    return `tool: command ${verb}`;
  }

  if (type === "error") {
    const msg = singleLine(item.message || item.error?.message || item.text || "warning");
    return `warning: ${msg || "warning"}`;
  }

  if (type === "file_change") {
    let files = "";
    if (Array.isArray(item.changes)) {
      files = item.changes.map((c) => (typeof c === "string" ? c : c?.path)).filter(Boolean).join(", ");
    } else {
      files = item.path || item.file || "";
    }
    const detail = singleLine(files || item.status || "");
    return detail ? singleLine(`patch: ${detail}`) : `patch (${phase})`;
  }

  if (type === "mcp_tool_call") {
    const toolName = singleLine(item.tool || item.name || item.server || "mcp") || "mcp";
    if (phase === "started") return `tool: ${toolName}`;
    if (item.error) {
      const errMsg = singleLine(item.error?.message || item.error || "unknown error");
      return singleLine(`tool: ${toolName} failed: ${errMsg}`);
    }
    return `tool: ${toolName} completed`;
  }

  if (type === "web_search") {
    const q = singleLine(item.query || item.action || "");
    if (phase === "started") return q ? singleLine(`tool: web_search (${q})`) : "tool: web_search";
    return q ? singleLine(`tool: web_search completed (${q})`) : "tool: web_search completed";
  }

  if (type === "reasoning") {
    if (phase === "started") return "agent thinking";
    const text = singleLine(item.text || item.summary);
    return text ? `reasoning: ${text}` : "agent thinking completed";
  }

  if (type === "todo_list") {
    const count = Array.isArray(item.items) ? item.items.length : null;
    return count !== null ? `todo_list (${count} items)` : `todo_list (${phase})`;
  }

  // Generic summary for any unknown future item type.
  const kind = singleLine(type) || "item";
  const detail = singleLine(
    item.text || item.message || item.command || item.query || item.path || item.title || item.name || item.status || "",
  );
  return detail ? singleLine(`${kind} (${phase}): ${detail}`) : `${kind} (${phase})`;
}

/**
 * Format a single Codex JSONL event into a one-line progress summary, or null
 * for events that do not carry a progress line. Never throws on unknown shapes.
 * @param {object} evt
 * @returns {string|null}
 */
export function formatCodexProgressEvent(evt) {
  if (!evt || typeof evt !== "object") return null;

  if (evt.type === "thread.started") {
    return evt.thread_id ? `session started (${evt.thread_id})` : "session started";
  }
  if (evt.type === "item.started") {
    return formatItemSummary("started", evt.item);
  }
  if (evt.type === "item.completed") {
    return formatItemSummary("completed", evt.item);
  }
  if (evt.type === "error") {
    const msg = singleLine(evt.message || evt.error?.message || "unknown error");
    return `error: ${msg || "unknown error"}`;
  }
  if (evt.type === "turn.failed") {
    const msg = singleLine(evt.error?.message || evt.message || "unknown error");
    return `turn failed: ${msg || "unknown error"}`;
  }
  return null;
}

/**
 * Parse `codex exec --json` JSONL stdout.
 *
 * - Final response is the text of the LAST `agent_message` item.
 * - `thread_id` is captured from `thread.started` (or any event with `thread_id`).
 * - `item.completed` with `item.type === "error"` is collected as a warning only.
 * - `turn.failed` or a top-level `error` with no later `turn.completed` throws.
 *
 * @param {string} stdout
 * @returns {{ thread_id: string|null, response: string, usage: object|null, warnings: string[], turnCompleted: boolean }}
 */
export function parseCodexOutput(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) {
    throw new Error("codex produced no output (empty stdout)");
  }

  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  let parsedCount = 0;
  let threadId = null;
  let lastAgentMessage = null;
  const warnings = [];
  let usage = null;
  let turnCompleted = false;
  let pendingError = null;
  let turnFailedMessage = null;

  for (const line of lines) {
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (!evt || typeof evt !== "object") continue;
    parsedCount++;

    if (typeof evt.thread_id === "string" && evt.thread_id && !threadId) {
      threadId = evt.thread_id;
    }

    if (evt.type === "turn.started") {
      turnCompleted = false;
      turnFailedMessage = null;
    } else if (evt.type === "item.completed" && evt.item && typeof evt.item === "object") {
      if (evt.item.type === "agent_message" && typeof evt.item.text === "string") {
        lastAgentMessage = evt.item.text;
      } else if (evt.item.type === "error") {
        const warnMsg = evt.item.message || evt.item.text || "codex warning";
        warnings.push(String(warnMsg));
      }
    } else if (evt.type === "error") {
      pendingError = evt.error?.message || evt.message || JSON.stringify(evt);
    } else if (evt.type === "turn.failed") {
      turnFailedMessage = evt.error?.message || evt.message || "codex turn failed";
    } else if (evt.type === "turn.completed") {
      turnCompleted = true;
      pendingError = null;
      turnFailedMessage = null;
      if (evt.usage && typeof evt.usage === "object") {
        usage = evt.usage;
      }
    }
  }

  if (parsedCount === 0) {
    throw new Error(`codex output was not JSON: ${text.slice(0, 200)}`);
  }

  if (turnFailedMessage) {
    const err = new Error(turnFailedMessage);
    err.codexStatus = "TURN_FAILED";
    if (threadId) {
      err.conversationId = threadId;
      err.threadId = threadId;
    }
    throw err;
  }

  if (pendingError && !turnCompleted) {
    const err = new Error(pendingError);
    err.codexStatus = "ERROR";
    if (threadId) {
      err.conversationId = threadId;
      err.threadId = threadId;
    }
    throw err;
  }

  return {
    thread_id: threadId,
    response: lastAgentMessage ?? "",
    usage,
    warnings,
    turnCompleted,
  };
}

// ---------------------------------------------------------------------------
// Capability check (analogue of isServerRunning/ensureServer)
// ---------------------------------------------------------------------------

function codexHome() {
  const envHome = process.env.CODEX_HOME;
  if (envHome && envHome.length > 0) return envHome;
  return path.join(os.homedir(), ".codex");
}

function authFilePresent() {
  try {
    const st = fs.statSync(path.join(codexHome(), "auth.json"));
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function envApiKeyPresent() {
  return Boolean(process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim().length > 0);
}

const confirmedAuthKeys = new Set();

async function loginStatusPresent(bin) {
  const key = `${bin}\0${codexHome()}`;
  if (confirmedAuthKeys.has(key)) return true;
  const r = await runCliBinary(bin, ["login", "status"], { timeoutMs: 30_000 });
  if (r.exitCode === 0) {
    confirmedAuthKeys.add(key);
    return true;
  }
  return false;
}

/** Test hook: forget cached login-status probe results. */
export function _resetAuthProbeCache() {
  confirmedAuthKeys.clear();
}

export function runBinary(args, opts) {
  return runCliBinary(codexBinary(), args, opts);
}

/**
 * Check the codex backend is usable: binary present, version resolvable, and
 * authenticated (OPENAI_API_KEY, ~/.codex/auth.json, or `codex login status`).
 * Never throws - returns a capability object.
 * @returns {Promise<{ ok: boolean, binary: string, version: string|null, authPresent: boolean, problems: string[] }>}
 */
export async function getCapability() {
  const bin = codexBinary();
  const problems = [];
  const r = await runCliBinary(bin, ["--version"]);
  const version = r.exitCode === 0 && r.stdout.trim() ? r.stdout.trim().split("\n")[0].trim() : null;
  if (!version) {
    problems.push(
      `codex binary not usable ("${bin} --version" failed${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 200)}` : ""}). Install codex and ensure it is on PATH.`,
    );
  }
  const authPresent =
    envApiKeyPresent() ||
    authFilePresent() ||
    (version !== null && (await loginStatusPresent(bin)));
  if (!authPresent && version !== null) {
    problems.push(
      `codex is not logged in: no auth.json at ${path.join(codexHome(), "auth.json")}, no OPENAI_API_KEY, and "${bin} login status" failed. Run "codex login" to authenticate.`,
    );
  }
  return { ok: problems.length === 0, binary: bin, version, authPresent, problems };
}

/** @returns {Promise<boolean>} */
export async function isCodexInstalled() {
  const cap = await getCapability();
  return cap.version !== null;
}

/** @returns {Promise<string|null>} */
export async function getCodexVersion() {
  const cap = await getCapability();
  return cap.version;
}

/**
 * Capability-check analogue of isServerRunning.
 * @returns {Promise<boolean>}
 */
export async function isServerRunning() {
  return (await getCapability()).ok;
}

/**
 * Capability-check analogue of ensureServer. Throws with actionable guidance
 * when codex is missing or unauthenticated.
 */
export async function ensureServer() {
  const cap = await getCapability();
  if (!cap.ok) {
    throw new Error(`codex backend not ready: ${cap.problems.join(" ")}`);
  }
  return { url: "codex:cli", alreadyRunning: true, backend: "codex", capability: cap };
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

const tracker = createProcTracker();

export function makeTimeoutError({ type, durationMs, stderr = "", threadId = null }) {
  let msg;
  if (type === "IDLE_TIMEOUT") {
    msg = `codex run killed after ${formatTimeoutDuration(durationMs)} with no stream activity (CODEX_IDLE_TIMEOUT_MS=${durationMs})`;
  } else if (type === "JOB_TIMEOUT") {
    msg = `codex run skipped: whole-job deadline exceeded (${formatTimeoutDuration(durationMs)})`;
  } else {
    msg = `codex run hit the wall-clock cap of ${formatTimeoutDuration(durationMs)} (CODEX_EXEC_TIMEOUT_MS=${durationMs})`;
  }
  if (threadId) {
    msg += ` [thread ${threadId}]`;
  }
  if (stderr && stderr.trim()) {
    msg += ` [stderr: ${tailLines(stderr, 5).slice(0, 500)}]`;
  }
  const err = new Error(msg);
  err.codexStatus = type;
  err.backend = "codex";
  if (threadId) {
    err.conversationId = threadId;
    err.threadId = threadId;
  }
  return err;
}

/**
 * Create a codex client. Accepts (opts) or (baseUrl, opts) so the shared
 * backend.mjs dispatcher can forward opencode-shaped call sites unchanged;
 * the string baseUrl is ignored (there is no server).
 */
export function createClient(baseUrlOrOpts, maybeOpts) {
  const opts = typeof baseUrlOrOpts === "object" && baseUrlOrOpts !== null
    ? baseUrlOrOpts
    : (maybeOpts ?? {});
  const directory = opts.directory ?? opts.cwd;
  const defaultOnProgress = opts.onProgress ?? opts.log;

  return {
    backend: "codex",
    directory,

    /**
     * No-op: codex mints thread_id on the first `codex exec`, so there is
     * nothing to create up front. Callers learn the real id from sendPrompt's
     * response (`codex.thread_id`) and backend.mjs effectiveSessionId persists it.
     */
    createSession: async (sessOpts = {}) => ({
      id: null,
      title: sessOpts.title ?? null,
      backend: "codex",
      pending: true,
    }),

    /**
     * Spawn `codex exec --json` (or `codex exec resume --json`) and return
     * the result in the opencode message shape ({info, parts:[{type:"text"}]})
     * with raw codex metadata under `.codex`.
     */
    sendPrompt: async (sessionId, promptText, promptOpts = {}) => {
      const fullPrompt = buildCodexPrompt(promptText, {
        agent: promptOpts.agent,
      });
      const backendCap = execTimeoutMs(promptOpts);
      const { timeoutMs, expired } = remainingFromDeadline(promptOpts.deadline, backendCap);
      if (expired) {
        throw makeTimeoutError({
          type: "JOB_TIMEOUT",
          durationMs: backendCap,
          threadId: sessionId ?? null,
        });
      }
      const idleTimeout = idleTimeoutMs(promptOpts);
      const maxExtensions = maxIdleExtensions(promptOpts);
      const writeFlag = promptOpts.write ?? promptOpts.isWrite;
      let fullAccess = false;
      if (!promptOpts.sandbox && isWriteSeat(promptOpts.agent, { write: writeFlag })) {
        const floor = readDenyFloor();
        fullAccess = floor.forbidden > 0;
        if (!fullAccess) {
          const cb = promptOpts.onProgress ?? promptOpts.log ?? defaultOnProgress;
          try {
            cb?.(
              `codex: no forbidden rules in ${floor.dir}; the coder stays in workspace-write ` +
                "(no git writes, network, nix or ~/.gradle). Install the deny floor to lift it.",
            );
          } catch { /* ignore logging failures */ }
        }
      }
      const args = buildExecArgs(fullPrompt, {
        directory,
        model: promptOpts.model,
        effort: promptOpts.effort,
        agent: promptOpts.agent,
        write: writeFlag,
        sandbox: promptOpts.sandbox,
        fullAccess,
        sessionId: sessionId ?? undefined,
      });

      const bin = codexBinary();
      const viaStdin = promptNeedsStdin(fullPrompt);
      const proc = spawnCli(bin, args, {
        // Unless it carries the prompt, stdin MUST be closed/ignored, or codex
        // prints "Reading additional input from stdin..." and waits.
        stdio: [viaStdin ? "pipe" : "ignore", "pipe", "pipe"],
        cwd: directory,
        env: { ...process.env },
        shell: needsWindowsShell(bin),
      });
      const entry = tracker.track(sessionId ?? null, proc);
      if (viaStdin) writePromptToStdin(proc, fullPrompt);
      let stdout = "";
      let stderr = "";
      let stdoutBuffer = "";
      let learnedThreadId = sessionId ?? null;
      const progressCb = promptOpts.onProgress ?? promptOpts.log ?? defaultOnProgress;

      let killedBy = null;
      const watchdog = createIdleWatchdog(proc, {
        idleTimeout,
        maxExtensions,
        label: "codex",
        onProgress: progressCb,
        onIdleKill: () => {
          killedBy = "IDLE_TIMEOUT";
        },
      });

      function handleJsonLine(trimmed) {
        if (!trimmed) return;
        try {
          const evt = JSON.parse(trimmed);
          if (evt?.thread_id && !learnedThreadId) {
            learnedThreadId = evt.thread_id;
          }
          if (progressCb) {
            const msg = formatCodexProgressEvent(evt);
            if (msg) {
              try { progressCb(msg, evt); } catch { /* ignore logging failures */ }
            }
          }
        } catch {
          // Partial or non-JSON line, continue buffering
        }
      }

      proc.stdout.on("data", (chunk) => {
        watchdog.touchStdout();
        const str = chunk.toString();
        stdout += str;
        stdoutBuffer += str;

        const lines = stdoutBuffer.split("\n");
        stdoutBuffer = lines.pop() ?? "";
        for (const line of lines) {
          handleJsonLine(line.trim());
        }
      });
      proc.stderr.on("data", (d) => {
        watchdog.touchStderr();
        stderr += d;
      });

      const exitCode = await waitForProcess(proc, {
        timeoutMs,
        onTimeout: () => {
          if (!killedBy) killedBy = "EXEC_TIMEOUT";
          // Stop the idle check during the kill's grace window, or it can
          // fire and relabel a wall-clock kill as IDLE_TIMEOUT.
          watchdog.stop();
        },
      });
      watchdog.stop();
      tracker.untrack(entry);

      if (stdoutBuffer.trim()) {
        handleJsonLine(stdoutBuffer.trim());
      }

      if (killedBy) {
        const durationMs = killedBy === "IDLE_TIMEOUT" ? idleTimeout : timeoutMs;
        throw makeTimeoutError({
          type: killedBy,
          durationMs,
          stderr,
          threadId: learnedThreadId,
        });
      }

      if (exitCode !== 0 && !stdout.trim()) {
        const err = new Error(
          `codex exited ${exitCode} with no output` +
            (stderr.trim() ? `: ${tailLines(stderr, 5).slice(0, 500)}` : ""),
        );
        err.codexStatus = "EXIT_NONZERO";
        err.backend = "codex";
        if (learnedThreadId) {
          err.conversationId = learnedThreadId;
          err.threadId = learnedThreadId;
        }
        throw err;
      }

      let data;
      try {
        data = parseCodexOutput(stdout);
      } catch (err) {
        if (stderr.trim()) {
          err.message += ` [stderr: ${tailLines(stderr, 5).slice(0, 500)}]`;
        }
        err.backend = "codex";
        if (learnedThreadId && !err.conversationId) {
          err.conversationId = learnedThreadId;
          err.threadId = learnedThreadId;
        }
        throw err;
      }

      const text = typeof data.response === "string" ? data.response : "";
      const tid = data.thread_id || learnedThreadId;

      if (exitCode !== 0 && !data.turnCompleted) {
        const partial = text.trim();
        const err = new Error(
          `codex exited ${exitCode} without completing turn` +
            (stderr.trim() ? `: ${tailLines(stderr, 5).slice(0, 500)}` : "") +
            (partial ? ` [partial: ${partial.slice(0, 500)}]` : ""),
        );
        err.codexStatus = "EXIT_NONZERO";
        err.backend = "codex";
        if (partial) {
          err.partialText = text;
        }
        if (tid) {
          err.conversationId = tid;
          err.threadId = tid;
        }
        throw err;
      }

      const warning = data.warnings.length > 0 ? data.warnings.join("; ") : undefined;

      return {
        info: {
          id: tid,
          role: "assistant",
          backend: "codex",
          ...(warning ? { warning } : {}),
        },
        parts: [{ type: "text", text }],
        codex: {
          thread_id: tid,
          usage: data.usage,
          ...(data.warnings.length > 0 ? { warnings: data.warnings } : {}),
          ...(warning ? { warning } : {}),
        },
        ...(warning ? { warning } : {}),
      };
    },

    getSessionDiff: async () => {
      if (!directory) {
        throw new Error("codex client has no directory set; cannot compute git diff");
      }
      const [changed, untracked] = await Promise.all([
        getChangedFiles(directory),
        getUntrackedFiles(directory),
      ]);
      const files = [...new Set([...changed, ...untracked])];
      return {
        files: files.map((p) => ({ path: p })),
        source: "git-working-tree",
      };
    },

    abortSession: async (id) => tracker.abort(id),

    listProviders: async () => {
      const r = await runBinary(["debug", "models"]);
      if (r.exitCode !== 0) {
        throw new Error(`codex debug models failed: ${tailLines(r.stderr, 5).slice(0, 300)}`);
      }
      const models = parseModelsOutput(r.stdout);
      return {
        all: models,
        default: null,
        connected: models.map((m) => m.id),
      };
    },
  };
}

/**
 * Connect analogue: capability-check, then create a client bound to cwd.
 */
export async function connect(opts = {}) {
  const info = await ensureServer();
  const client = createClient({
    directory: opts.cwd ?? opts.directory,
    onProgress: opts.onProgress ?? opts.log,
  });
  return { ...client, serverInfo: { url: "codex:cli", backend: "codex", capability: info.capability } };
}

export const __test = {
  execTimeoutMs,
  idleTimeoutMs,
  maxIdleExtensions,
  countChildren,
  formatTimeoutDuration,
  makeTimeoutError,
  killWithEscalation,
  codexHome,
  needsWindowsShell,
  waitForProcess,
  EXIT_DRAIN_GRACE_MS,
  runBinary,
};
