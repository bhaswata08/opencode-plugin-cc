// Per-agent model fallback.
//
// Each seat names a second model that takes over when the first one cannot be
// reached. The point is availability, not a second opinion: a fallback fires
// because the provider failed, never because the agent did its work and the
// work was wrong.
//
// That distinction is the whole design. A job that ends "failed" because the
// tests the coder wrote did not pass is a real result. Re-running it on another
// model wastes a long turn and, in write mode, layers a second model's edits on
// top of the first one's on the same worktree. So isTransportFailure() below
// lists what counts, and everything not listed is left alone.

import { readAgySettings } from "./agy-runner.mjs";

/**
 * Fallback per agent seat. `backend` names the transport to retry on, so a
 * seat can fall across backends; `agent` swaps the whole agent file, which
 * carries model, variant and system prompt together. `model` and `effort`
 * override those settings on the selected agent.
 *
 * `handoff` asks the orchestrator to run the fallback, such as launching a
 * Claude Code subagent for a detached worker.
 *
 * The default routes use the user's ChatGPT Plus and agy plans. The short
 * read-only seats use Astra and long coder turns use agy. Each default
 * fallback crosses providers and all default routes are subscription-backed.
 */
export const FALLBACKS = {
  coder: { backend: "codex", model: "gpt-6.2-sol", effort: "high" },
  // "build" is opencode's built-in write agent, not the coder seat: it carries
  // none of coder.md's model, variant, temperature, or system prompt. It is mapped
  // here only so a dispatch that reached build anyway still falls back somewhere
  // sane. Do not treat build and coder as interchangeable.
  build: { backend: "agy", model: "gemini-4-hydrogen-high" },

  reviewer: { backend: "agy", model: "gemini-4-hydrogen-xhigh" },
  adversary: { backend: "agy", model: "gemini-4-hydrogen-xhigh" },
};

/**
 * Default backend, model, and effort for each seat. Under the user's ChatGPT
 * Plus plan, short read-only turns use the expensive Astra model and long
 * coder turns stay on agy. Each fallback crosses providers, and all default
 * routes avoid metered billing.
 *
 * agy pins Hydrogen because the account's Google plan includes no other
 * Gemini 4 model: Neon and Carbon need a paid Google AI Pro or Ultra plan, and
 * `--model` rejects them as unknown. agy encodes effort in the model id, so
 * agy routes never set `effort`; codex takes it separately.
 */
export const SEAT_DEFAULTS = {
  coder: { backend: "agy", model: "gemini-4-hydrogen-high" },
  reviewer: { backend: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
  adversary: { backend: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
};

/**
 * Backend, model, and effort for standalone review and adversarial review.
 * An OPENCODE_BACKEND set in the environment leaves the model and effort to
 * that backend's configuration. Otherwise the seat default applies.
 * @param {string} agent
 * @returns {{backend: string|undefined, model: string|undefined, effort: string|undefined}}
 */
export function resolveCommandRoute(agent) {
  const envBackend = process.env.OPENCODE_BACKEND;
  if (envBackend) return { backend: envBackend, model: undefined, effort: undefined };
  const seat = resolveSeatDefault(agent);
  return { backend: seat?.backend, model: seat?.model, effort: seat?.effort };
}

/**
 * Look up the fallback for an agent seat.
 * @param {string|undefined} agent
 * @returns {{backend?: string, agent?: string, model?: string, effort?: string, handoff?: string}|null}
 */
export function resolveFallback(agent) {
  if (!agent) return null;
  return FALLBACKS[String(agent).trim().toLowerCase()] ?? null;
}

/**
 * Look up the seat default for an agent, honored only when the caller did not
 * pin a backend explicitly.
 * @param {string|undefined} agent
 * @returns {{backend: string, model?: string, effort?: string}|null}
 */
export function resolveSeatDefault(agent) {
  if (!agent) return null;
  return SEAT_DEFAULTS[String(agent).trim().toLowerCase()] ?? null;
}

// Failures that mean "this model was not reachable". Matched against the error
// message, because every transport funnels its own error shapes through
// classifyError into a string before it reaches here.
const TRANSPORT_PATTERNS = [
  // socket-level
  /\bECONNREFUSED\b|\bECONNRESET\b|\bETIMEDOUT\b|\bENOTFOUND\b|\bEPIPE\b/i,
  /socket hang up/i,
  /fetch failed/i,
  // the CLI itself is missing, unauthenticated, or will not start
  /spawn\s+\S+\s+ENOENT/i,
  /\bEACCES\b/i,
  /backend not ready/i,
  /not logged in/i,
  /\bunauthenticated\b|not authenticated/i,
  /binary not usable/i,
  // provider said no: auth, quota, overload, or the model does not exist
  /returned\s+(401|403|404|408|409|410|429|5\d\d)\b/,
  /\b(401|403|429|500|502|503|504)\b.*\b(unauthorized|forbidden|rate|quota|overloaded|unavailable|internal)\b/i,
  /rate[\s_-]?limit/i,
  // Codex's ChatGPT plan message ("You've hit your usage limit. Upgrade to
  // Pro ..."), captured live 2026-12-14 and confirmed to fall back.
  /usage limit/i,
  /\bquota\b/i,
  // HTTP 429's reason phrase. The AI SDK's AI_APICallError carries only the
  // status text, so synthetic's 429 arrives as "Too Many Requests" with no code.
  /too many requests/i,
  /overloaded/i,
  /model[^.]{0,40}\b(not found|unavailable|unsupported|not supported|does not exist|unknown)\b/i,
  /no such model/i,
  // retired model: the provider reports end-of-life and refuses to serve it
  /end of life/i,
  /no longer available/i,
  // timeouts: prompt-level deadline or session stall
  /prompt timeout/i,
  /session idle/i,
  /stream stall/i,
  /stream error/i,
  // the run produced nothing at all
  /no output produced/i,
  /empty response/i,
];

// Exhaustion specifically: the credential is fine and the model exists, but
// there is no allowance left on it. Unlike a socket blip, retrying the same
// target cannot help, because the allowance is attached to the account rather
// than to the connection.
const EXHAUSTION_PATTERNS = [
  /rate[\s_-]?limit/i,
  /usage limit/i,
  /\bquota\b/i,
  /\b429\b/,
  /returned\s+429\b/,
  /too many requests/i,
];

/**
 * Is this failure "no allowance left" rather than "could not reach it"?
 * @param {any} err
 * @returns {boolean}
 */
export function isExhaustionFailure(err) {
  if (!err) return false;
  const msg = String(err.message ?? err);
  return EXHAUSTION_PATTERNS.some((re) => re.test(msg));
}

const NON_TRANSPORT_CLI_STATUSES = new Set([
  "IDLE_TIMEOUT",
  "PRINT_TIMEOUT",
  "EXEC_TIMEOUT",
  "JOB_TIMEOUT",
]);

/**
 * Does this failure mean the model was unreachable, rather than that the agent
 * ran and produced a bad result?
 * @param {any} err
 * @returns {boolean}
 */
export function isTransportFailure(err) {
  if (!err) return false;
  if (NON_TRANSPORT_CLI_STATUSES.has(err.agyStatus) || NON_TRANSPORT_CLI_STATUSES.has(err.codexStatus)) {
    return false;
  }
  // A caller-side timeout means we never got an answer, whoever's fault it is.
  if (err.name === "AbortError") return true;
  const code = err.code || err.cause?.code || "";
  if (/^E[A-Z]+$/.test(String(code))) return true;
  // Classify on the terminal error only, ignoring trailing diagnostic
  // [stderr: ...] / [partial: ...] blocks so an earlier socket blip in stderr
  // never turns an idle timeout or bad result into a fallback.
  const msg = String(err.message ?? err)
    .replace(/\s*\[(?:stderr|partial):[\s\S]*$/i, "");
  return TRANSPORT_PATTERNS.some((re) => re.test(msg));
}

/**
 * A response that arrived but carries no text is a failed turn, not a result.
 * @param {string|undefined} text
 * @returns {boolean}
 */
export function isEmptyResult(text) {
  return !text || String(text).trim().length === 0;
}

/**
 * Why a fallback was refused, or null when it may run. Kept separate from
 * resolveFallback so the reason can be logged rather than silently dropped.
 * @param {{backend?: string, handoff?: string}} fb
 * @returns {string|null}
 */
export function fallbackBlockedReason(fb) {
  if (!fb) return "no fallback configured for this agent";
  if (fb.handoff) {
    return `fallback is a ${fb.handoff} handoff, which a background worker cannot spawn`;
  }
  if (fb.backend === "agy") {
    const settings = readAgySettings();
    if (!settings.exists) {
      return `agy fallback needs ${settings.path}, which does not exist`;
    }
    if (!settings.deny.length) {
      return "agy fallback refused: permissions.deny is empty, and it is the only floor under --dangerously-skip-permissions";
    }
  }
  return null;
}

/**
 * Run `attempt` on the primary seat, and once more on the fallback if the
 * first failure was a transport failure.
 *
 * @param {object} opts
 * @param {string} opts.agent - agent seat name
 * @param {(sel: {agent: string, model?: string, effort?: string, backend?: string}, ctx?: any) => Promise<{text: string, value: any}>} opts.attempt
 * @param {string} [opts.model] - primary model override
 * @param {string} [opts.effort] - primary reasoning effort override
 * @param {string} [opts.backend] - primary backend name (defaults to OPENCODE_BACKEND or "opencode")
 * @param {(backend: string) => Promise<any>} [opts.connect] - connects and creates session for the given backend
 * @param {(msg: string) => void} [opts.log]
 * @returns {Promise<{value: any, usedFallback: boolean, handoff: object|null}>}
 */
export async function runWithFallback({
  agent,
  attempt,
  model,
  effort,
  backend,
  connect,
  beforeFallback,
  deadline,
  log = () => {},
}) {
  const primaryBackend = backend ?? process.env.OPENCODE_BACKEND ?? "opencode";
  const primary = { agent, model, effort, backend: primaryBackend };
  let firstError;

  try {
    let primaryCtx;
    if (connect) {
      primaryCtx = await connect(primaryBackend);
    }
    const res = await attempt(primary, primaryCtx);
    if (!isEmptyResult(res?.text)) {
      return { value: res.value, usedFallback: false, handoff: null };
    }
    firstError = new Error("empty response from the primary model");
  } catch (err) {
    firstError = err;
  }

  const fb = resolveFallback(agent);

  if (!isTransportFailure(firstError)) {
    log(`No fallback: ${firstError.message} is a result, not a transport failure.`);
    throw firstError;
  }

  if (fb && beforeFallback) {
    const refuseReason = await beforeFallback();
    if (refuseReason) {
      const msg = `No fallback: ${refuseReason}; refusing to run fallback after primary failed (${firstError.message}).`;
      log(msg);
      const err = new Error(msg);
      err.cause = firstError;
      if (firstError.conversationId) err.conversationId = firstError.conversationId;
      if (firstError.threadId) err.threadId = firstError.threadId;
      if (firstError.backend) err.backend = firstError.backend;
      throw err;
    }
  }

  if (fb && Number.isFinite(deadline) && Date.now() >= deadline) {
    const msg = `No fallback: whole-job deadline exceeded after primary failed (${firstError.message}).`;
    log(msg);
    const err = new Error(msg);
    err.cause = firstError;
    if (firstError.conversationId) err.conversationId = firstError.conversationId;
    if (firstError.threadId) err.threadId = firstError.threadId;
    if (firstError.backend) err.backend = firstError.backend;
    throw err;
  }

  const blocked = fallbackBlockedReason(fb);
  if (blocked) {
    if (fb?.handoff) {
      // Not a silent drop: the job carries the handoff so the orchestrator can
      // run the fallback itself and knows which model to use.
      log(`Primary unreachable (${firstError.message}). Handing off to ${fb.handoff}.`);
      return {
        value: null,
        usedFallback: false,
        handoff: { ...fb, agent, reason: firstError.message },
      };
    }
    log(`Primary unreachable (${firstError.message}), but ${blocked}.`);
    throw firstError;
  }

  const fallbackBackend = fb.backend ?? primaryBackend;
  const fallbackModel = fb.model ?? (fallbackBackend === primaryBackend ? model : undefined);
  const fallbackEffort = fb.effort ?? (fallbackBackend === primaryBackend ? effort : undefined);

  // A fallback that lands on the same backend and model the primary just used
  // is not a fallback. It draws on the same allowance and fails the same way,
  // which is what happened to jobs dispatched with --backend agy: the primary
  // hit the agy account quota and the fallback, also agy gemini, reported the
  // identical "Individual quota reached". Only refuse for exhaustion, because
  // a socket blip on the same target really is worth one retry. An `agent`
  // swap is always allowed through: it carries a different model with it.
  // Same precedence as the runners: an explicit model beats the env default.
  const primaryModel =
    primaryBackend === "agy"
      ? model || process.env.AGY_MODEL
      : primaryBackend === "codex"
        ? model || process.env.CODEX_MODEL
        : model;
  if (
    !fb.agent &&
    fallbackBackend === primaryBackend &&
    (fallbackModel ?? primaryModel) === primaryModel &&
    isExhaustionFailure(firstError)
  ) {
    log(
      `No fallback: ${fallbackModel ?? "the fallback"} is the same ${fallbackBackend} ` +
        `target the primary just exhausted.`,
    );
    throw firstError;
  }

  const previousBackend = process.env.OPENCODE_BACKEND;
  if (fb.backend) process.env.OPENCODE_BACKEND = fb.backend;
  const previousAgyModel = process.env.AGY_MODEL;
  if (fb.backend === "agy" && fb.model) process.env.AGY_MODEL = fb.model;
  const previousCodexModel = process.env.CODEX_MODEL;
  if (fb.backend === "codex" && fb.model) process.env.CODEX_MODEL = fb.model;

  log(
    `Primary unreachable (${firstError.message}). Falling back to ` +
      `${fb.agent ?? agent} on ${fb.backend ?? "the same backend"}` +
      `${fb.model ? ` (${fb.model})` : ""}.`,
  );

  try {
    let fallbackCtx;
    if (connect) {
      fallbackCtx = await connect(fallbackBackend);
    }
    const res = await attempt(
      { agent: fb.agent ?? agent, model: fallbackModel, effort: fallbackEffort, backend: fallbackBackend },
      fallbackCtx,
    );
    if (!isEmptyResult(res?.text)) {
      return { value: res.value, usedFallback: true, handoff: null };
    }
    throw new Error("empty response from the fallback model");
  } catch (err) {
    // Report the failure the user actually needs to fix: the primary went
    // down, and the backup did not cover for it.
    const e = new Error(
      `Both models failed. Primary (${agent}): ${firstError.message}. ` +
        `Fallback (${fb.agent ?? fb.model}): ${err.message}`,
    );
    e.cause = err;
    throw e;
  } finally {
    // Restore the environment in case other callers or subprocesses read it,
    // so leaving it switched does not silently move later work onto the fallback.
    if (previousBackend === undefined) delete process.env.OPENCODE_BACKEND;
    else process.env.OPENCODE_BACKEND = previousBackend;
    if (previousAgyModel === undefined) delete process.env.AGY_MODEL;
    else process.env.AGY_MODEL = previousAgyModel;
    if (previousCodexModel === undefined) delete process.env.CODEX_MODEL;
    else process.env.CODEX_MODEL = previousCodexModel;
  }
}
