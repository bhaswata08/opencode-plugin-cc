// Antigravity CLI (`agy`) transport.
//
// Selectable alternative to the OpenCode HTTP transport in
// opencode-server.mjs. There is NO agy server (no `serve` subcommand, no REST
// API, no health endpoint), so this module shells out to `agy --print` per
// prompt instead of speaking HTTP+SSE.
//
// Backend selection lives in backend.mjs (OPENCODE_BACKEND env var, default
// "opencode"). This module only implements the agy side behind the same
// function names (isServerRunning / ensureServer / createClient / connect)
// plus the five client methods the plugin uses:
//   sendPrompt / createSession / listProviders / getSessionDiff / abortSession
//
// Verified against agy 1.1.19 (see report):
//   - `agy --output-format json --print "..."`
//       -> {"conversation_id","status","response","duration_seconds",
//           "num_turns","usage"}; status is SUCCESS, ERROR or CANCELED.
//       Exit code stays 0 even on ERROR/CANCELED, so the `status` field (not
//       the exit code) decides success.
//   - `--conversation <id>` resumes; `--continue` resumes the most recent.
//     A fresh UUID passed to --conversation is NOT adopted (agy warns
//     "conversation not found" and mints a new id), so createSession is a
//     no-op and the conversation_id is learned from the first --print.
//   - `--model` and `--output-format` MUST precede `-p`/`--print`: the print
//     flag swallows the next token as its prompt value (hard error since
//     1.1.18). buildPrintArgs() always appends --print last.
//   - Without --print, agy reads the prompt from piped stdin and still runs
//     headless, new or resumed (verified on 1.5.29). Used for prompts too big
//     for argv. See AGY_MAX_PROMPT_BYTES for the ceiling.
//   - `agy models` prints `<id>\t<Name>` lines on stdout (progress spinner
//     on stderr). `agy agents` returns empty (treated as unsupported).
//   - Sessions persist as sqlite at
//     ~/.gemini/antigravity-cli/conversations/<id>.db.
//
// Permissions (verified): headless agy denies every tool call by default.
// Workspace trust does NOT change this. The permissions.allow list in
// ~/.gemini/antigravity-cli/settings.json DOES apply in print mode, matching
// on `command(<...>)` rules with argument-prefix semantics, but chained
// commands (`&&`, `;`) are always denied. So:
//   1. Users need a scoped allow-list (AGY_SCOPED_ALLOWLIST below), NOT
//      --dangerously-skip-permissions.
//   2. AGY_TOOL_POLICY (appended to every prompt) tells the model to issue
//      ONE command per tool call and never chain.
//   3. Denials surface as status CANCELED (empty response) or ERROR with an
//      "error" field; sendPrompt throws an actionable error in both cases
//      instead of returning empty text that looks like a hang.
//
// Flags used below - all verified against the real binary, agy 1.1.19, not
// only unit-tested against a fake: --effort, --mode accept-edits,
// --print-timeout, and --json-schema all work as used here. --json-schema in
// particular was checked end to end: it correctly returned a
// structured_output field shaped {"ok":true} for a trivial schema. Do not
// re-flag these as unverified without testing against the real binary.
//
// Working directory (verified against the real binary, not a fake): headless
// `agy --print` has NO working-directory concept. `spawn(..., {cwd})` sets
// the child's process cwd, but a RELATIVE path in a file write still lands
// in `~/.gemini/antigravity-cli/scratch/`, never that cwd. None of
// `trustedWorkspaces`, `--add-dir .`, or `--project <abspath>` change this;
// only an ABSOLUTE path in the file operation itself works. Left unfixed,
// agy silently writes into its scratch dir, `getSessionDiff` runs git diff
// on an untouched repo, and the job reports success having changed nothing.
// Fix: withAgyPolicy(promptText, directory) appends a workspace-root
// instruction giving that absolute path, so every file operation the model
// issues is absolute. Also verified: a prompt must never say "the current
// working directory" - that phrasing makes agy shell out to `pwd`, then
// `readlink -f /proc/$PPID/cwd`, then a `ps` self-lookup to find itself, all
// denied by the allow-list, failing the run. The workspace policy text below
// states the absolute root directly instead and never uses that phrasing.

import { spawnSync } from "node:child_process";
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
// Progress-line formatters live in the shared progress.mjs so the opencode
// transport emits the same line shapes. Re-exported here so existing
// importers keep working without edits.
import { formatToolDetail, formatProgressEvent } from "./progress.mjs";
import { withSeatPrompt } from "./seat-prompt.mjs";

export {
  formatToolDetail,
  formatProgressEvent,
  EXIT_DRAIN_GRACE_MS,
  countChildren,
  killWithEscalation,
  formatTimeoutDuration,
  waitForProcess,
};

// ---------------------------------------------------------------------------
// Env conventions (mirror the OPENCODE_*_TIMEOUT_MS pattern)
// ---------------------------------------------------------------------------

function agyBinary() {
  return process.env.AGY_BINARY || "agy";
}

// Absolute safety cap for one --print invocation. Defaults to the opencode
// prompt cap so both backends share one knob; AGY_PRINT_TIMEOUT_MS overrides
// per-backend. Passed to agy as --print-timeout AND enforced client-side by
// killing the child. The wall-clock cap is now a loose backstop; the idle
// watchdog is the stall detector.
function printTimeoutMs(opts = {}) {
  return resolveCapTimeoutMs(
    opts.timeoutMs,
    ["AGY_PRINT_TIMEOUT_MS", "OPENCODE_PROMPT_TIMEOUT_MS"],
    14_400_000,
  );
}

// Idle timeout for an agy run: how long without ANY stream output before
// we consider the run wedged. AGY_IDLE_TIMEOUT_MS overrides; falls back to
// OPENCODE_IDLE_TIMEOUT_MS; defaults to 10 minutes (600_000 ms).
// A value of 0 or non-finite disables the idle watchdog.
function idleTimeoutMs(opts = {}) {
  return resolveIdleTimeoutMs(
    opts.idleTimeoutMs,
    ["AGY_IDLE_TIMEOUT_MS", "OPENCODE_IDLE_TIMEOUT_MS"],
    600_000,
  );
}

// Maximum consecutive idle extensions granted when agy has live descendant
// processes. Prevents a child process (e.g. build, tests) from suppressing
// the idle timeout forever while giving long tool commands headroom.
// AGY_MAX_IDLE_EXTENSIONS overrides; falls back to OPENCODE_MAX_IDLE_EXTENSIONS;
// defaults to 2. A value of 0 disables extensions.
function maxIdleExtensions(opts = {}) {
  return resolveMaxIdleExtensions(
    opts.maxIdleExtensions,
    ["AGY_MAX_IDLE_EXTENSIONS", "OPENCODE_MAX_IDLE_EXTENSIONS"],
    2,
  );
}

function defaultModel() {
  return process.env.AGY_MODEL || undefined;
}

/**
 * Model an agy run will use, when it is known. Without a --model, agy reads
 * `model` from its own settings.json and may resolve that label to a different
 * model, and its stream does not say which. That case is reported as unknown.
 * @param {string} [model]
 * @returns {string|undefined}
 */
export function effectiveModel(model) {
  return model ?? defaultModel();
}

function defaultEffort() {
  const e = process.env.AGY_EFFORT;
  return e === "low" || e === "medium" || e === "high" ? e : undefined;
}

// ---------------------------------------------------------------------------
// Prompt policy + allow-list docs
// ---------------------------------------------------------------------------

// Appended (not prepended) to every prompt so the task's own format
// instructions keep recency... no: appended LAST gives it the final word on
// tool mechanics while the explicit "output format unchanged" line keeps
// review JSON / task text intact for A/B fairness.
//
// agy's built-in Grep tool ignores .gitignore and the fileFiltering settings
// key. On repos whose trees carry heavy directories like .venv (such as a 4.6 GB
// virtualenv with 18,000+ torch-wheel files), an unscoped Grep scans all of it,
// hits an internal per-Grep deadline, and fails the whole run with status ERROR
// ("context deadline exceeded").
//
// Verified end to end on 2026-09-07: agy's Grep DOES honor a .geminiignore
// file at the workspace root. Adding .venv/ dropped the reproduction run from
// dying at 1m50s to completing in 30s with correct matches. The settings key
// alone does nothing; the file is the actual mechanism.
//
// The runner guarantees a .geminiignore exists at the workspace root before
// sending a prompt by writing a small default set (.venv/, node_modules/, .git/)
// if the file is absent. If the file already exists, the runner leaves it
// untouched because the user's own rules must win. Appending to a user file, or
// merging, could corrupt user configuration, which is worse than the bug. This
// means a workspace with an existing but partial .geminiignore that omits heavy
// directories can still die of the bug. For those repositories, the policy
// rule below directing the model toward scoped rg is the remaining defense.
export const AGY_TOOL_POLICY = [
  "Headless-runner tool policy (mechanics only; the requested output format above is unchanged):",
  "issue exactly ONE shell command per run_command tool call,",
  "never chain commands with && or ; (chained calls are auto-denied),",
  "prefer the rg shell command over the Grep tool, always with a scoped path or --glob, never repo-wide,",
  "always pass an absolute path to write_to_file and never a relative one (a relative path is rejected before the write is attempted, and the rejection wording misleadingly names an artifacts directory),",
  "and if a tool call is denied, do not retry the same call: continue with other work",
  "and note the denial briefly in your final summary.",
].join(" ");

// Added to write runs only, so the agent keeps working its turn instead of
// ending it while a command it backgrounded is still running. This does NOT
// feed the idle watchdog: agy 1.6.2 emits stream-json steps in order, so a
// backgrounded run_command holds back every later event, polls included, until
// it finishes. The last sentence is needed because AGY_TOOL_POLICY forbids
// chaining.
export const AGY_BACKGROUND_RULE = [
  "Never end your turn or go idle while a command runs in the background.",
  "Send its output to a log file, then keep checking that log with short foreground commands",
  "(for example `sleep 80; tail -3 <log>`) until the command has finished.",
  "That polling command is the one exception to the no-chaining rule above.",
].join(" ");

/**
 * Workspace-root instruction (P0 fix): headless agy has no working-directory
 * concept, so a relative path in a file read/write/edit lands in agy's own
 * scratch directory, not the task's files (verified against the real
 * binary). Give the model the absolute workspace root directly and tell it
 * to use it for every file operation. Deliberately never says "the current
 * working directory" (see header comment) - that phrasing alone makes agy
 * shell out to pwd/readlink/ps to locate itself, all denied by the
 * allow-list, failing the run.
 * @param {string|undefined} directory
 * @returns {string} empty string when no directory is known
 */
export function workspacePolicy(directory) {
  if (!directory) return "";
  return [
    "Every file read, write, and edit in this task must use an absolute path",
    `rooted at exactly: ${directory}`,
    "A relative path in a file operation is silently lost (it lands outside",
    `this task entirely), so always use ${directory} itself or an absolute`,
    `path built from it (e.g. ${directory}/src/foo.js) - you already know`,
    "the location, so there is no need to look it up first.",
    "File reads and writes need no allow-list rule; only shell commands go",
    "through permissions.allow.",
    "Every shell command must also run with its working directory set to",
    `exactly ${directory}. That working directory defaults to the home`,
    "directory, not to this task's files, so a command left at the default",
    "runs in the wrong place and reports a failure that looks unrelated",
    "(a test runner finds no project, a build finds no sources).",
  ].join(" ");
}

export function withAgyPolicy(promptText, directory) {
  const ws = workspacePolicy(directory);
  const fullPolicy = ws ? `${AGY_TOOL_POLICY}\n\n${ws}` : AGY_TOOL_POLICY;
  if (!promptText) return fullPolicy;
  if (promptText.includes(AGY_TOOL_POLICY)) return promptText;
  return `${promptText}\n\n${fullPolicy}`;
}

/**
 * Assemble the full prompt for an agy run: the seat system prompt, the task,
 * then the tool policy, then (write runs only) AGY_BACKGROUND_RULE.
 *
 * agy has no agent files. agentToMode() turns a seat name into a --mode and
 * discards the rest, so without this the coder seat runs with none of
 * coder.md behind it - which matters now that agy is that seat default
 * transport rather than its rare fallback. The frontmatter still cannot cross
 * (agy takes its model from --model and has no variant or temperature flag);
 * the prompt can.
 *
 * @param {string} promptText
 * @param {{agent?: string, directory?: string, write?: boolean}} [opts]
 * @returns {string}
 */
export function buildAgyPrompt(promptText, opts = {}) {
  const full = withAgyPolicy(withSeatPrompt(promptText, opts.agent), opts.directory);
  if (!opts.write || full.includes(AGY_BACKGROUND_RULE)) return full;
  return `${full}\n\n${AGY_BACKGROUND_RULE}`;
}

// ---------------------------------------------------------------------------
// Workspace ignore defaults (.geminiignore)
// ---------------------------------------------------------------------------

// Minimal set of heavy directory trees agy Grep must never scan. agy Grep
// ignores .gitignore and fileFiltering settings, but honors a .geminiignore
// file at the workspace root.
export const DEFAULT_GEMINIIGNORE = [
  ".venv/",
  "node_modules/",
  ".git/",
];

/**
 * Ensure a .geminiignore file exists at the workspace root before a prompt is
 * sent to agy. If the file is absent, writes the default ignore set. If the
 * file exists, leaves it completely untouched so user rules win.
 *
 * @param {string|undefined} directory
 * @returns {boolean} true if created, false if already present or invalid directory
 */
export function ensureWorkspaceGeminiignore(directory) {
  if (!directory) return false;
  try {
    const st = fs.statSync(directory);
    if (!st.isDirectory()) return false;
  } catch {
    return false;
  }
  const target = path.join(directory, ".geminiignore");
  if (fs.existsSync(target)) return false;
  fs.writeFileSync(target, `${DEFAULT_GEMINIIGNORE.join("\n")}\n`, "utf8");
  return true;
}

// Starting point for the user's permissions.allow list in
// ~/.gemini/antigravity-cli/settings.json. Rules use `command(<...>)`
// syntax with argument-prefix matching (verified: rule `command(ls -la)`
// covers `ls -la /tmp` but NOT `ls -la && echo CHAINED`). Extend with the
// exact commands your tasks need; keep it scoped, never a blanket rule.
export const AGY_SCOPED_ALLOWLIST = [
  "command(ls)",
  "command(cat)",
  "command(rg)",
  "command(head)",
  "command(tail)",
  "command(git status)",
  "command(git diff)",
  "command(git log)",
  "command(git rev-parse)",
];

export const AGY_ALLOWLIST_DOC = [
  "Headless agy denies every tool call until allow-listed in",
  "  ~/.gemini/antigravity-cli/settings.json  ->  permissions.allow",
  "Add scoped rules (argument-prefix match, no chaining):",
  ...AGY_SCOPED_ALLOWLIST.map((r) => `  "${r}",`),
  "This runner passes --dangerously-skip-permissions, so the allow list is",
  "inert while that holds and permissions.deny is the only floor. A deny rule",
  "beats the flag (verified against agy 1.1.19); an allow rule is what the",
  "flag makes redundant. Keep the allow list current anyway: dropping the flag",
  "restores it, and it documents what the agent actually needs.",
  "See AGY_SCOPED_ALLOWLIST and denyListPreflight in lib/agy-runner.mjs.",
].join("\n");

// ---------------------------------------------------------------------------
// arg building / output parsing (pure, unit-tested)
// ---------------------------------------------------------------------------

// Seats that must never write. On the opencode backend they are held to that
// by `tools: {write: false, edit: false, patch: false}` in their agent file;
// agy has no equivalent, and its only read-only mode is plan. Anything not
// listed here gets agy's edit-capable default, so a new read-only seat that
// is not added here would silently gain write access on this backend.
const READ_ONLY_AGENTS = new Set(["plan", "reviewer", "adversary", "reviewer-fallback", "adversary-fallback"]);

/**
 * Map an opencode agent name to an agy --mode. agy has two modes that matter:
 * plan (read-only) and accept-edits. Unknown agents omit the flag and take
 * agy's default. When `opts.write` (or `opts.isWrite`) is explicitly false,
 * always return "plan" regardless of agent so a read-only dispatch cannot edit.
 * @param {string|undefined} agent
 * @param {{ write?: boolean, isWrite?: boolean }} [opts]
 * @returns {string|undefined}
 */
export function agentToMode(agent, opts = {}) {
  if (opts?.write === false || opts?.isWrite === false) return "plan";
  if (!agent) return undefined;
  const a = String(agent).toLowerCase();
  if (READ_ONLY_AGENTS.has(a)) return "plan";
  if (a === "build" || a === "coder") return "accept-edits";
  return undefined;
}

/**
 * Convert milliseconds to a Go duration string for --print-timeout.
 * @param {number} ms
 * @returns {string}
 */
export function msToGoDuration(ms) {
  const sec = Math.max(1, Math.ceil(Number(ms) / 1000));
  return `${sec}s`;
}

/**
 * Largest prompt agy gets. agy cuts user input at about 191.5 KB before it
 * reaches the model and reports nothing (measured on 1.5.29). A review would
 * silently cover part of the diff, and the tool policy at the end of the
 * prompt would be lost, so sendPrompt refuses instead.
 */
export const AGY_MAX_PROMPT_BYTES = 190_000;

/**
 * Build argv for `agy --print`. --print is ALWAYS last because it swallows
 * the next token as its prompt value. A prompt too big for argv leaves --print
 * out; the caller writes it to stdin.
 * @param {string} promptText - full prompt (policy already applied by caller)
 * @param {object} [opts]
 * @param {string} [opts.model]
 * @param {string} [opts.effort] - low|medium|high
 * @param {string} [opts.agent] - opencode agent name, mapped to --mode
 * @param {string} [opts.mode] - explicit agy mode, wins over agent mapping
 * @param {string} [opts.conversationId] - resume via --conversation
 * @param {string} [opts.jsonSchema] - raw --json-schema value
 * @param {number} [opts.timeoutMs]
 * @param {boolean} [opts.sandbox] - pass --sandbox (see sandboxDecision)
 * @returns {string[]}
 */
export function buildPrintArgs(promptText, opts = {}) {
  const args = [];
  const model = opts.model ?? defaultModel();
  if (model) args.push("--model", model);
  const effort = opts.effort ?? defaultEffort();
  if (effort) args.push("--effort", effort);
  const mode = opts.mode ?? agentToMode(opts.agent, { write: opts.write ?? opts.isWrite });
  if (mode) args.push("--mode", mode);
  const outputFormat = opts.outputFormat ?? "stream-json";
  args.push("--output-format", outputFormat);
  // Headless agy cannot prompt, so without this every command that is not
  // allow-listed cancels the whole run. The floor is permissions.deny, which
  // this flag does NOT override (verified against 1.1.19), and
  // denyListPreflight refuses to launch when that list is empty.
  args.push("--dangerously-skip-permissions");
  // The terminal sandbox, when sandboxDecision() says it can start. Verified
  // against agy 1.5.21 with this flag set (2026-12-10): commands get their own
  // network namespace behind agy's proxy, ~/.ssh, ~/.config, credentials and
  // agy's own state are masked, and the deny list still applies. $HOME stays
  // writable under the skip flag, which agy widens the mounts for.
  //
  // If the sandbox fails to start while the skip flag is set, agy
  // auto-approves running the command unsandboxed, so a broken sandbox costs
  // nothing over omitting the flag. sandboxDecision() keeps it off where it is
  // known not to start, so the job log does not claim isolation it lacks.
  if (opts.sandbox) args.push("--sandbox");
  args.push("--print-timeout", msToGoDuration(opts.timeoutMs ?? printTimeoutMs()));
  if (opts.conversationId) args.push("--conversation", opts.conversationId);
  if (opts.jsonSchema) args.push("--json-schema", opts.jsonSchema);
  // --print last: it swallows the next token as the prompt.
  if (!promptNeedsStdin(promptText)) args.push("--print", promptText);
  return args;
}

/**
 * Parse one `agy models` stdout into [{id, name}]. Skips blank lines and
 * anything that is not an `<id><TAB|2+ spaces><Name>` row.
 * @param {string} stdout
 * @returns {{ id: string, name: string }[]}
 */
export function parseModelsOutput(stdout) {
  const out = [];
  for (const line of String(stdout ?? "").split("\n")) {
    const m = line.match(/^(\S+)(?:\t|\s{2,})(.+)$/);
    if (!m) continue;
    const id = m[1].trim();
    const name = m[2].trim();
    if (!id || !name) continue;
    if (/^fetching$/i.test(id)) continue;
    out.push({ id, name });
  }
  return out;
}

/**
 * Parse `agy --output-format stream-json --print` (or legacy json) stdout.
 * @param {string} stdout
 * @returns {{ conversation_id: string, status: string, response: string, error?: string, duration_seconds?: number, num_turns?: number, usage?: object }}
 */
export function parsePrintResult(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) throw new Error("agy produced no output (empty stdout)");

  // 1. Try parsing whole text first (single JSON document).
  try {
    const data = JSON.parse(text);
    if (data && typeof data === "object") {
      if (data.event === "result" && data.result && typeof data.result.status === "string") {
        return data.result;
      }
      if (typeof data.status === "string") {
        return data;
      }
      throw new Error(`agy output missing status field: ${text.slice(0, 200)}`);
    }
  } catch (err) {
    if (err.message.includes("missing status field")) throw err;
  }

  // 2. Parse as NDJSON (stream-json emits one JSON object per line).
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  let foundJson = false;

  for (let i = lines.length - 1; i >= 0; i--) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
      foundJson = true;
    } catch {
      continue;
    }
    if (parsed && typeof parsed === "object") {
      if (parsed.event === "result" && parsed.result && typeof parsed.result.status === "string") {
        return parsed.result;
      }
      if (typeof parsed.status === "string") {
        return parsed;
      }
    }
  }

  if (!foundJson) {
    throw new Error(`agy output was not JSON: ${text.slice(0, 200)}`);
  }
  throw new Error(`agy output missing status field: ${text.slice(0, 200)}`);
}

// ---------------------------------------------------------------------------
// Capability check (analogue of isServerRunning/ensureServer)
// ---------------------------------------------------------------------------

function settingsDir() {
  return path.join(os.homedir(), ".gemini", "antigravity-cli");
}

/**
 * Read the agy settings.json permission lists (never throws).
 * @returns {{ path: string, exists: boolean, allow: string[], deny: string[] }}
 */
export function readAgySettings() {
  const p = path.join(settingsDir(), "settings.json");
  const strings = (v) => (Array.isArray(v) ? v.filter((r) => typeof r === "string") : []);
  try {
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    return {
      path: p,
      exists: true,
      allow: strings(data?.permissions?.allow),
      deny: strings(data?.permissions?.deny),
    };
  } catch {
    return { path: p, exists: fs.existsSync(p), allow: [], deny: [] };
  }
}

/**
 * The runner passes --dangerously-skip-permissions, so the deny list is the
 * only thing left standing between the agent and `sudo`, `git push` or
 * `rm -rf`. Verified against agy 1.1.19: a deny rule beats that flag, which is
 * what makes the trade viable at all.
 *
 * That inverts the usual failure direction. An empty allow list produced a
 * loud, harmless denial; an empty DENY list produces a silent, unrestricted
 * run. So refuse to launch rather than run with no floor. The allow list had
 * exactly this trap - AGY_SCOPED_ALLOWLIST was documentation nothing
 * installed - and it cost three failed runs to notice.
 *
 * @param {{ exists: boolean, deny: string[], path: string }} settings
 * @returns {string|null} error message, or null when it is safe to launch
 */
export function denyListPreflight(settings) {
  if (!settings.exists) {
    return `agy settings not found at ${settings.path}. Refusing to run with --dangerously-skip-permissions and no deny list.`;
  }
  if (!settings.deny.length) {
    return (
      `agy settings at ${settings.path} declare no permissions.deny rules. ` +
      "Refusing to run: this runner passes --dangerously-skip-permissions, so " +
      "an empty deny list means every command is permitted, including sudo, " +
      "git push and rm -rf."
    );
  }
  return null;
}

function resolveBinaryOnPath(bin, env = process.env) {
  if (!bin) return null;
  if (bin.includes("/") || bin.includes("\\")) {
    const resolved = path.resolve(bin);
    try {
      return fs.statSync(resolved).isFile() ? resolved : null;
    } catch {
      return null;
    }
  }
  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      const st = fs.statSync(candidate);
      if (st.isFile()) return candidate;
    } catch {
      // keep searching
    }
  }
  return null;
}

function elfInterpFromHeader(buf) {
  // ELF magic: 0x7f 'E' 'L' 'F', little-endian (buf[5] === 1)
  if (buf.length < 64 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
    return null;
  }
  if (buf[5] !== 1) return null;
  const eiClass = buf[4];
  let phoff, phentsize, phnum;
  if (eiClass === 2) {
    // ELF64
    phoff = Number(buf.readBigUInt64LE(32));
    phentsize = buf.readUInt16LE(54);
    phnum = buf.readUInt16LE(56);
  } else if (eiClass === 1) {
    // ELF32
    phoff = buf.readUInt32LE(28);
    phentsize = buf.readUInt16LE(42);
    phnum = buf.readUInt16LE(44);
  } else {
    return null;
  }
  if (!phoff || !phentsize || !phnum) return null;
  for (let i = 0; i < phnum; i++) {
    const off = phoff + i * phentsize;
    if (off + phentsize > buf.length) break;
    const pType = buf.readUInt32LE(off);
    if (pType !== 3) continue; // PT_INTERP
    const pOffset = eiClass === 2 ? Number(buf.readBigUInt64LE(off + 8)) : buf.readUInt32LE(off + 4);
    const pFilesz = eiClass === 2 ? Number(buf.readBigUInt64LE(off + 32)) : buf.readUInt32LE(off + 16);
    if (pOffset + pFilesz <= buf.length && pFilesz > 0) {
      return buf.subarray(pOffset, pOffset + pFilesz).toString("utf8").replace(/\0+$/, "");
    }
  }
  return null;
}

/**
 * Return true only when `bin` itself lives in `/nix/store` (via realpath) or
 * references `/nix/store` (shebang wrapper, ELF PT_INTERP, or dynamic linker).
 * @param {string} bin
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function binaryUsesNixStore(bin, env = process.env) {
  const resolved = resolveBinaryOnPath(bin, env);
  if (!resolved) return false;
  let realPath = resolved;
  try {
    realPath = fs.realpathSync(resolved);
  } catch {
    // use resolved path as fallback
  }
  if (realPath.startsWith("/nix/store/")) return true;

  let buf;
  try {
    const fd = fs.openSync(realPath, "r");
    try {
      const tmp = Buffer.allocUnsafe(65536);
      const n = fs.readSync(fd, tmp, 0, tmp.length, 0);
      buf = tmp.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }

  if (buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21) {
    // Script wrapper (#!)
    return buf.toString("utf8").includes("/nix/store/");
  }

  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    const interp = elfInterpFromHeader(buf);
    if (interp && interp.startsWith("/nix/store/")) return true;
    if (fs.existsSync("/nix/store")) {
      const r = spawnSync("ldd", [realPath], { encoding: "utf8", timeout: 2000 });
      if (r.stdout && r.stdout.includes("/nix/store/")) return true;
    }
  }

  return false;
}

/**
 * Decide whether to pass --sandbox.
 *
 * agy's sandbox builds a new root from FHS paths (/bin, /usr, /lib64, /etc)
 * and re-execs agy inside it. When the agy binary itself lives in or links
 * against /nix/store, /nix/store is not mounted in the sandbox, so the re-exec
 * dies with `sbox: exec /proc/self/exe: ENOENT` and agy reports "connecting to
 * sandbox server: connection reset by peer". A `read_file(/nix/store)` allow
 * rule becomes a read-only bind mount and fixes it, so when the agy binary
 * uses /nix/store, the sandbox is used only when that rule is present.
 *
 * AGY_SANDBOX=0 turns it off; AGY_SANDBOX=1 forces it on.
 *
 * @param {{ allow: string[] }} settings
 * @param {{ env?: NodeJS.ProcessEnv, nixStore?: boolean, binaryUsesNixStore?: boolean, binary?: string }} [ctx]
 * @returns {{ sandbox: boolean, reason: string }}
 */
export function sandboxDecision(settings, ctx = {}) {
  const env = ctx.env ?? process.env;
  const flag = String(env.AGY_SANDBOX ?? "").trim().toLowerCase();
  if (["0", "false", "off", "no"].includes(flag)) {
    return { sandbox: false, reason: "disabled by AGY_SANDBOX" };
  }
  if (["1", "true", "on", "yes"].includes(flag)) {
    return { sandbox: true, reason: "forced by AGY_SANDBOX" };
  }
  const needsNixStore =
    ctx.binaryUsesNixStore ??
    ctx.nixStore ??
    binaryUsesNixStore(ctx.binary ?? agyBinary(), env);
  if (needsNixStore && !settings.allow.some((r) => /^read_file\(\/nix\/store\/?\)$/.test(r))) {
    return {
      sandbox: false,
      reason: "agy binary uses /nix/store but permissions.allow lacks read_file(/nix/store); the sandbox cannot start",
    };
  }
  return { sandbox: true, reason: "enabled" };
}

function authTokenPresent() {
  try {
    const st = fs.statSync(path.join(settingsDir(), "antigravity-oauth-token"));
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

/**
 * Parse `agy models` output into model ids. Each model line is
 * "<id>\t<display name>"; status lines such as "Fetching available
 * models..." have no tab and are skipped.
 * @param {string} stdout
 * @returns {string[]}
 */
export function parseModelList(stdout) {
  return String(stdout || "")
    .split("\n")
    .map((l) => l.match(/^(\S+)\t/))
    .filter(Boolean)
    .map((m) => m[1]);
}

// A positive keyring probe holds for the life of the process, so repeated
// getCapability() calls (isServerRunning, then ensureServer) pay the ~4s
// `agy models` round trip once. Failures are not cached: the user may log
// in between calls.
let keyringAuthConfirmed = false;

/**
 * agy 1.5.x keeps its login in the system keyring and writes no token file,
 * so a missing file does not mean "logged out". Ask agy itself: `agy models`
 * lists models only with a valid login and spends no generation quota.
 * @returns {Promise<boolean>}
 */
async function keyringAuthPresent() {
  if (keyringAuthConfirmed) return true;
  const r = await runBinary(["models"], { timeoutMs: 30_000 });
  if (r.exitCode === 0 && parseModelList(r.stdout).length > 0) {
    keyringAuthConfirmed = true;
    return true;
  }
  return false;
}

/** Test hook: forget a cached keyring probe result. */
export function _resetAuthProbeCache() {
  keyringAuthConfirmed = false;
}

export function runBinary(args, opts) {
  return runCliBinary(agyBinary(), args, opts);
}

/**
 * Check the agy backend is usable: binary present, version resolvable, and
 * logged in (token file, or a keyring login that `agy models` confirms).
 * Never throws - returns a capability object.
 * @returns {Promise<{ ok: boolean, binary: string, version: string|null, authPresent: boolean, problems: string[] }>}
 */
export async function getCapability() {
  const bin = agyBinary();
  const problems = [];
  const r = await runBinary(["--version"]);
  const version = r.exitCode === 0 && r.stdout.trim() ? r.stdout.trim().split("\n")[0].trim() : null;
  if (!version) {
    problems.push(
      `agy binary not usable ("${bin} --version" failed${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 200)}` : ""}). Install agy and ensure it is on PATH.`,
    );
  }
  // Probe the keyring only when the binary works; otherwise the binary
  // problem above is the one to report.
  const authPresent = authTokenPresent() || (version !== null && (await keyringAuthPresent()));
  if (!authPresent && version !== null) {
    problems.push(
      `agy is not logged in: no auth token file at ${path.join(settingsDir(), "antigravity-oauth-token")}, and "${bin} models" listed no models. Run agy interactively once to authenticate.`,
    );
  }
  return { ok: problems.length === 0, binary: bin, version, authPresent, problems };
}

/** @returns {Promise<boolean>} */
export async function isAgyInstalled() {
  const cap = await getCapability();
  return cap.version !== null;
}

/** @returns {Promise<string|null>} */
export async function getAgyVersion() {
  const cap = await getCapability();
  return cap.version;
}

/**
 * Capability-check analogue of isServerRunning. Ignores host/port args so
 * the shared call sites compile unchanged.
 * @returns {Promise<boolean>}
 */
export async function isServerRunning() {
  return (await getCapability()).ok;
}

/**
 * Capability-check analogue of ensureServer. Throws with actionable guidance
 * when agy is missing or unauthenticated.
 */
export async function ensureServer() {
  const cap = await getCapability();
  if (!cap.ok) {
    throw new Error(`agy backend not ready: ${cap.problems.join(" ")}`);
  }
  return { url: "agy:cli", alreadyRunning: true, backend: "agy", capability: cap };
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

// In-flight agy children, keyed by the id sendPrompt was CALLED with (the
// resumed conversation id, or "" for a fresh conversation whose id is only
// known from the final --print output). Lets abortSession kill a running
// --print from the same process (e.g. tests, library use). Cross-process
// cancel is covered by handleCancel killing the worker's process group.
//
// F1 fix: a conversation_id learned only AFTER the process has already
// exited and been untracked is useless for aborting a running process - by
// the time it's known, there is nothing left to abort. The old code
// re-inserted the finished (dead) entry under `conv:<id>` anyway, which then
// (a) leaked forever, since nothing ever deleted that key, and (b) shadowed
// the LIVE entry the next resume of that same conversation created under
// `req:<id>`, because findEntry checked `conv:` first: abortSession on a
// resumed conversation would find the stale dead entry, report success, and
// leave the real process running. Fix: track only by the requested id, one
// entry per key, so a finished run is fully gone once untracked and a
// resume's live entry is the only thing `req:<id>` can ever point at.
const tracker = createProcTracker();

function deniedHint() {
  return (
    "Headless agy auto-denies tool calls that are not allow-listed " +
    `(settings.json -> permissions.allow). ${AGY_ALLOWLIST_DOC.split("\n").slice(0, 2).join(" ")}`
  );
}

function toFailure(data, stderrText, learnedCid) {
  const cid = data?.conversation_id || learnedCid || null;
  const status = data?.status || "UNKNOWN";
  const agyErr = data?.error ? `: ${data.error}` : "";
  const emptyResponse = !data?.response;
  const hint = status === "CANCELED" && emptyResponse
    // CANCELED + empty response is the observed signature of a permission
    // auto-denial (a tool needed approval headless mode cannot prompt for).
    ? ` Likely a permission denial - ${deniedHint()}`
    : "";
  const err = new Error(
    `agy run ${status}${agyErr}${hint}` +
      (cid ? ` [conversation ${cid}]` : "") +
      (stderrText.trim() ? ` [stderr: ${tailLines(stderrText, 5).slice(0, 500)}]` : ""),
  );
  err.conversationId = cid;
  err.agyStatus = status;
  err.backend = "agy";
  err.deniedLikely = status === "CANCELED" && emptyResponse;
  return err;
}

/**
 * For IDLE_TIMEOUT, durationMs is the configured window while silentMs is how
 * long the run was really silent, extensions included. oco-tui parses the
 * single word after "killed after", so keep that a bare duration.
 */
export function makeTimeoutError({
  type,
  durationMs,
  stderr = "",
  conversationId = null,
  silentMs = durationMs,
  extensionsUsed = 0,
  maxExtensions = 0,
  resumeHint,
}) {
  let msg;
  if (type === "IDLE_TIMEOUT") {
    const extensions = maxExtensions > 0 ? `, ${extensionsUsed} of ${maxExtensions} idle extensions used` : "";
    msg = `agy run killed after ${formatTimeoutDuration(silentMs)} with no stream activity (AGY_IDLE_TIMEOUT_MS=${durationMs}${extensions})`;
  } else if (type === "JOB_TIMEOUT") {
    msg = `agy run skipped: whole-job deadline exceeded (${formatTimeoutDuration(durationMs)})`;
  } else {
    msg = `agy run hit the wall-clock cap of ${formatTimeoutDuration(durationMs)} (AGY_PRINT_TIMEOUT_MS=${durationMs})`;
  }
  if (conversationId) {
    msg += ` [conversation ${conversationId}]`;
    if (type === "IDLE_TIMEOUT" && resumeHint) msg += ` [resume: ${resumeHint}]`;
  }
  if (stderr && stderr.trim()) {
    msg += ` [stderr: ${tailLines(stderr, 5).slice(0, 500)}]`;
  }
  const err = new Error(msg);
  err.agyStatus = type;
  err.backend = "agy";
  if (conversationId) {
    err.conversationId = conversationId;
  }
  return err;
}

/**
 * Create an agy client. Accepts (opts) or (baseUrl, opts) so the shared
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
    backend: "agy",
    directory,

    /**
     * No-op: agy mints conversation_id on the first --print (a client-made
     * UUID is NOT adopted), so there is nothing to create up front. Callers
     * learn the real id from sendPrompt's response (see agy.conversation_id)
     * and backend.mjs effectiveSessionId persists it to the job record.
     */
    createSession: async (sessOpts = {}) => {
      if (directory) ensureWorkspaceGeminiignore(directory);
      return {
        id: null,
        title: sessOpts.title ?? null,
        backend: "agy",
        pending: true,
      };
    },

    /**
     * Spawn `agy --print` and return the result in the opencode message
     * shape ({info, parts:[{type:"text"}]}) the existing consumers
     * (extractResponseText, tryParseJson, renderReview) already expect,
     * with raw agy metadata under `.agy`.
     */
    sendPrompt: async (sessionId, promptText, promptOpts = {}) => {
      // Fail closed before spawning: buildPrintArgs passes
      // --dangerously-skip-permissions, and permissions.deny is the only floor
      // left under it.
      const agySettings = readAgySettings();
      const preflightError = denyListPreflight(agySettings);
      if (preflightError) throw new Error(preflightError);
      const sandbox = sandboxDecision(agySettings);

      if (directory) ensureWorkspaceGeminiignore(directory);

      const fullPrompt = buildAgyPrompt(promptText, {
        agent: promptOpts.agent,
        directory,
        write: promptOpts.write ?? promptOpts.isWrite,
      });
      const promptBytes = Buffer.byteLength(fullPrompt, "utf8");
      if (promptBytes > AGY_MAX_PROMPT_BYTES) {
        throw new Error(
          `prompt too large for agy: ${promptBytes} bytes, and agy silently truncates past ` +
            `${AGY_MAX_PROMPT_BYTES}. Use --backend codex, or review a smaller diff.`,
        );
      }
      const backendCap = printTimeoutMs(promptOpts);
      const { timeoutMs, expired } = remainingFromDeadline(promptOpts.deadline, backendCap);
      if (expired) {
        throw makeTimeoutError({
          type: "JOB_TIMEOUT",
          durationMs: backendCap,
          conversationId: sessionId ?? null,
        });
      }
      const idleTimeout = idleTimeoutMs(promptOpts);
      const maxExtensions = maxIdleExtensions(promptOpts);
      const args = buildPrintArgs(fullPrompt, {
        model: promptOpts.model,
        effort: promptOpts.effort,
        agent: promptOpts.agent,
        mode: promptOpts.mode,
        write: promptOpts.write ?? promptOpts.isWrite,
        conversationId: sessionId ?? undefined,
        jsonSchema: promptOpts.jsonSchema,
        outputFormat: promptOpts.outputFormat,
        timeoutMs,
        sandbox: sandbox.sandbox,
      });

      const startedAt = Date.now();
      const bin = agyBinary();
      const viaStdin = promptNeedsStdin(fullPrompt);
      const proc = spawnCli(bin, args, {
        // Unless it carries the prompt, stdin is /dev/null: older agy builds
        // blocked on piped stdin.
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
      let learnedConversationId = sessionId ?? null;
      let sandboxOutcome = null;
      const seenSteps = new Set();
      // run_command steps started but not finished.
      const openCommands = new Set();
      const progressCb = promptOpts.onProgress ?? promptOpts.log ?? defaultOnProgress;
      if (progressCb) {
        try {
          progressCb(
            `agy terminal sandbox: ${sandbox.sandbox ? "requested" : "off"} (${sandbox.reason})`,
          );
        } catch { /* ignore logging failures */ }
      }

      let killedBy = null;
      let idleKill = null;
      const watchdog = createIdleWatchdog(proc, {
        idleTimeout,
        maxExtensions,
        label: "agy",
        onProgress: progressCb,
        onIdleKill: (info) => {
          killedBy = "IDLE_TIMEOUT";
          idleKill = info;
        },
      });

      proc.stdout.on("data", (chunk) => {
        watchdog.touchStdout();
        const str = chunk.toString();
        stdout += str;
        stdoutBuffer += str;

        const lines = stdoutBuffer.split("\n");
        stdoutBuffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const evt = JSON.parse(trimmed);
            if (evt?.conversation_id && !learnedConversationId) {
              learnedConversationId = evt.conversation_id;
            } else if (evt?.init?.conversation_id && !learnedConversationId) {
              learnedConversationId = evt.init.conversation_id;
            } else if (evt?.result?.conversation_id && !learnedConversationId) {
              learnedConversationId = evt.result.conversation_id;
            }
            const step = evt?.step_update;
            if (step?.tool_name === "run_command") {
              if (step.state === "ACTIVE") openCommands.add(step.step_index);
              else openCommands.delete(step.step_index);
            }
            if (typeof evt?.init?.sandbox === "boolean") sandboxOutcome = evt.init.sandbox;
            else if (typeof evt?.sandbox === "boolean") sandboxOutcome = evt.sandbox;
            if (progressCb) {
              const msg = formatProgressEvent(evt, seenSteps);
              if (msg) {
                try { progressCb(msg, evt); } catch { /* ignore logging failures */ }
              }
            }
          } catch {
            // Partial or non-JSON line, continue buffering
          }
        }
      });
      proc.stderr.on("data", (d) => {
        watchdog.touchStderr();
        stderr += d;
      });

      const exitCode = await waitForProcess(proc, {
        timeoutMs,
        onTimeout: () => {
          if (!killedBy) killedBy = "PRINT_TIMEOUT";
          // Stop the idle check during the kill's grace window, or it can
          // fire and relabel a wall-clock kill as IDLE_TIMEOUT.
          watchdog.stop();
        },
      });
      watchdog.stop();
      tracker.untrack(entry);

      // Process any trailing buffered line after process exit
      if (stdoutBuffer.trim()) {
        try {
          const evt = JSON.parse(stdoutBuffer.trim());
          if (evt?.conversation_id && !learnedConversationId) {
            learnedConversationId = evt.conversation_id;
          } else if (evt?.result?.conversation_id && !learnedConversationId) {
            learnedConversationId = evt.result.conversation_id;
          }
          if (typeof evt?.init?.sandbox === "boolean") sandboxOutcome = evt.init.sandbox;
          else if (typeof evt?.sandbox === "boolean") sandboxOutcome = evt.sandbox;
          if (progressCb) {
            const msg = formatProgressEvent(evt, seenSteps);
            if (msg) {
              try { progressCb(msg, evt); } catch { /* ignore logging failures */ }
            }
          }
        } catch {
          // ignore
        }
      }

      let parsedData = null;
      try {
        parsedData = parsePrintResult(stdout);
        if (parsedData?.conversation_id && !learnedConversationId) {
          learnedConversationId = parsedData.conversation_id;
        }
        if (typeof parsedData?.sandbox === "boolean") sandboxOutcome = parsedData.sandbox;
      } catch {}

      if (sandbox.sandbox && progressCb) {
        const sandboxDenied =
          sandboxOutcome === false ||
          /connecting to sandbox server|sbox:\s*exec|sandbox.*(?:fail|error|disabled|unavailable|bypass|unsandboxed)/i.test(stderr) ||
          (parsedData && typeof parsedData.error === "string" && /sandbox/i.test(parsedData.error));
        const sandboxConfirmed =
          !sandboxDenied &&
          (sandboxOutcome === true || /\bsandbox\s+(?:enabled|started|active)\b/i.test(stderr));
        try {
          if (sandboxDenied) {
            progressCb("agy terminal sandbox: denied (agy failed to start sandbox)");
          } else if (sandboxConfirmed) {
            progressCb("agy terminal sandbox: on (confirmed by agy)");
          }
        } catch { /* ignore logging failures */ }
      }

      // agy's own --print-timeout firing produces "error: interrupted"
      const elapsed = Date.now() - startedAt;
      const isNearWallClock = timeoutMs >= 10_000
        ? elapsed >= timeoutMs - 5_000
        : elapsed >= timeoutMs * 0.7;

      const hasInterrupted =
        /error:\s*interrupted/i.test(stderr) ||
        /^\s*interrupted\s*$/i.test(stderr) ||
        (parsedData && typeof parsedData.error === "string" && /interrupted/i.test(parsedData.error));

      if (!killedBy && isNearWallClock && hasInterrupted) {
        killedBy = "PRINT_TIMEOUT";
      }

      if (killedBy) {
        const durationMs = killedBy === "IDLE_TIMEOUT" ? idleTimeout : timeoutMs;
        const err = makeTimeoutError({
          type: killedBy,
          durationMs,
          stderr,
          conversationId: learnedConversationId,
          ...(idleKill ? { ...idleKill, maxExtensions } : {}),
          resumeHint: promptOpts.resumeHint,
        });
        // Was a command still running? Read by idle-resume.mjs. Live children
        // do not answer that: agy keeps helper processes of its own.
        err.backgroundCommand = Boolean(
          idleKill &&
            (openCommands.size > 0 || /waiting up to .* background task/i.test(stderr)),
        );
        throw err;
      }

      if (exitCode !== 0 && !stdout.trim()) {
        const err = new Error(
          `agy exited ${exitCode} with no output` +
            (stderr.trim() ? `: ${tailLines(stderr, 5).slice(0, 500)}` : ""),
        );
        err.agyStatus = "EXIT_NONZERO";
        err.backend = "agy";
        if (learnedConversationId) err.conversationId = learnedConversationId;
        throw err;
      }

      let data;
      try {
        data = parsedData || parsePrintResult(stdout);
      } catch (err) {
        err.message += stderr.trim() ? ` [stderr: ${tailLines(stderr, 5).slice(0, 500)}]` : "";
        err.backend = "agy";
        if (learnedConversationId && !err.conversationId) {
          err.conversationId = learnedConversationId;
        }
        throw err;
      }

      const text = typeof data.response === "string" ? data.response : "";
      const cid = data.conversation_id || learnedConversationId;
      const hasResponse = Boolean(text && text.trim().length > 0);

      // agy sets status ERROR when any single tool call inside the run fails
      // argument validation (such as a relative path passed to write_to_file),
      // even when the model observed the error and completed the rest of the
      // task with a usable response. We treat ERROR with a non-empty response
      // as a completed run, attaching the error as a warning field so callers
      // and the job log can show it. Throw only when ERROR comes with an empty response.
      if (data.status !== "SUCCESS") {
        if (data.status !== "ERROR" || !hasResponse) {
          throw toFailure(data, stderr, learnedConversationId);
        }
      }

      const warning = data.status === "ERROR" && data.error ? data.error : undefined;

      return {
        info: {
          id: cid,
          role: "assistant",
          backend: "agy",
          ...(warning ? { warning } : {}),
        },
        parts: [{ type: "text", text }],
        agy: {
          conversation_id: cid,
          status: data.status,
          duration_seconds: data.duration_seconds,
          num_turns: data.num_turns,
          usage: data.usage,
          denied: false,
          ...(warning ? { warning } : {}),
        },
        ...(warning ? { warning } : {}),
      };
    },

    /**
     * No agy diff endpoint exists; plan mode writes outside the repo anyway.
     * Reuse lib/git.mjs: report working-tree changes in the
     * {files:[{path}]} shape handleTask already consumes. Includes
     * untracked files (F4): `git diff --name-only` alone only reports
     * tracked modifications, so a task that creates a new file would
     * otherwise report nothing for it, unlike the opencode session diff.
     */
    getSessionDiff: async () => {
      if (!directory) {
        throw new Error("agy client has no directory set; cannot compute git diff");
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

    /**
     * Kill the in-flight --print for this conversation, if tracked in this
     * process. Cross-process cancel also kills the worker's process group
     * (see handleCancel), which covers the agy grandchild.
     * @param {string|null} id - conversation_id (may be null for never-started)
     */
    abortSession: async (id) => tracker.abort(id),

    /** `agy models`, shaped like opencode GET /provider ({connected:[ids]}). */
    listProviders: async () => {
      const r = await runBinary(["models"]);
      if (r.exitCode !== 0) {
        throw new Error(`agy models failed: ${tailLines(r.stderr, 5).slice(0, 300)}`);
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
  return { ...client, serverInfo: { url: "agy:cli", backend: "agy", capability: info.capability } };
}

// Test-only escape hatch (lets tests assert the timeout knob resolution).
export const __test = {
  printTimeoutMs,
  idleTimeoutMs,
  maxIdleExtensions,
  countChildren,
  formatTimeoutDuration,
  makeTimeoutError,
  killWithEscalation,
  settingsDir,
  needsWindowsShell,
  waitForProcess,
  EXIT_DRAIN_GRACE_MS,
  runBinary,
};
