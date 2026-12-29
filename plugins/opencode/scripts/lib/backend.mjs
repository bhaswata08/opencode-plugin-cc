// Backend selection for the companion's transport layer.
//
// One explicit mechanism: the OPENCODE_BACKEND env var ("opencode" default,
// "agy" or "codex" alternatives). Everything above the transport (companion
// handlers, hooks, tracked jobs, state, render, prompts, git) stays shared;
// only the four transport entry points dispatched here differ per backend.
//
// Usage in the three former opencode-server.mjs importers:
//   import { isServerRunning, ensureServer, createClient, connect } from "./lib/backend.mjs";
// Signatures are unchanged, so those call sites work for all backends.

import { upsertJob } from "./state.mjs";
import { isOpencodeInstalled, getOpencodeVersion } from "./process.mjs";
import * as opencode from "./opencode-server.mjs";
import * as agy from "./agy-runner.mjs";
import * as codex from "./codex-runner.mjs";

export const BACKENDS = ["opencode", "agy", "codex"];
export const DEFAULT_BACKEND = "opencode";

/**
 * True when `name` is a CLI-per-prompt transport with no HTTP server ("agy" or "codex").
 * @param {string|undefined|null} name
 * @returns {boolean}
 */
export function isCliBackend(name) {
  const v = String(name ?? "").trim().toLowerCase();
  return v === "agy" || v === "codex";
}

/**
 * Human-readable label for progress/status lines.
 * @param {string|undefined|null} name
 * @returns {string}
 */
export function backendLabel(name) {
  const v = String(name ?? "").trim().toLowerCase();
  if (v === "agy") return "Agy";
  if (v === "codex") return "Codex";
  return "OpenCode";
}

/**
 * Model a prompt on `backend` will run on, or undefined when only the backend
 * itself knows (an opencode agent file, agy's settings).
 * @param {string} backend
 * @param {string} [model] - explicit model for this prompt
 * @returns {string|undefined}
 */
export function effectiveModel(backend, model) {
  if (backend === "agy") return agy.effectiveModel(model);
  if (backend === "codex") return codex.effectiveModel(model);
  return model;
}

/**
 * Record the model an attempt runs on. Called per attempt, so a fallback
 * replaces the primary's model; null means the backend picks its own.
 * @param {string} workspace
 * @param {string} jobId
 * @param {{backend?: string, model?: string}} sel
 */
export function recordModel(workspace, jobId, sel) {
  upsertJob(workspace, { id: jobId, model: effectiveModel(sel.backend, sel.model) ?? null });
}

/**
 * Resolve the active backend name. Throws on unknown values so a typo
 * fails fast instead of silently running the wrong backend mid-A/B test.
 * @param {string} [override]
 * @returns {"opencode"|"agy"|"codex"}
 */
export function resolveBackendName(override) {
  const raw = override ?? process.env.OPENCODE_BACKEND ?? DEFAULT_BACKEND;
  const v = String(raw).trim().toLowerCase();
  if (BACKENDS.includes(v)) return v;
  const expected = BACKENDS.map((b) => JSON.stringify(b)).join(" or ");
  throw new Error(
    `Unknown OPENCODE_BACKEND=${JSON.stringify(String(raw))} (expected ${expected})`,
  );
}

/**
 * Validate a backend name from CLI flag or options.
 * @param {string|undefined} raw
 * @param {string} [flagName]
 * @returns {"opencode"|"agy"|"codex"|undefined}
 */
export function validateBackend(raw, flagName = "--backend") {
  if (raw === undefined || raw === null) return undefined;
  const v = String(raw).trim().toLowerCase();
  if (BACKENDS.includes(v)) return v;
  const expected = BACKENDS.map((b) => JSON.stringify(b)).join(" or ");
  throw new Error(
    `Unknown ${flagName}=${JSON.stringify(String(raw))} (expected ${expected})`,
  );
}

function impl(backend) {
  const name = resolveBackendName(backend);
  if (name === "agy") return agy;
  if (name === "codex") return codex;
  return opencode;
}

export async function isServerRunning(opts = {}, ...args) {
  return impl(opts?.backend).isServerRunning(opts, ...args);
}

export async function ensureServer(opts = {}, ...args) {
  return impl(opts?.backend).ensureServer(opts, ...args);
}

export function createClient(...args) {
  const backend = args[0]?.backend ?? args[1]?.backend;
  return impl(backend).createClient(...args);
}

export async function connect(opts = {}) {
  return impl(opts?.backend).connect(opts);
}

/** Backend-aware "is the CLI installed" for setup/doctor output. */
export async function isBackendInstalled(backend) {
  const name = resolveBackendName(backend);
  if (name === "agy") return agy.isAgyInstalled();
  if (name === "codex") return codex.isCodexInstalled();
  return isOpencodeInstalled();
}

/** Backend-aware version string for setup/doctor output. */
export async function getBackendVersion(backend) {
  const name = resolveBackendName(backend);
  if (name === "agy") return agy.getAgyVersion();
  if (name === "codex") return codex.getCodexVersion();
  return getOpencodeVersion();
}

/**
 * Learn the real session id after an agy or codex prompt.
 *
 * Both createSession calls are no-ops ({id: null}) because agy mints
 * conversation_id on the first --print and codex mints thread_id on the first
 * exec. After sendPrompt, the response carries it at
 * response.agy.conversation_id or response.codex.thread_id; persist it to
 * the job record so resume/cancel/heal keep working. Returns the effective id.
 *
 * No-op for opencode responses (no .agy/.codex metadata): returns prevId
 * unchanged and writes nothing, so opencode behaviour is byte-for-byte
 * identical.
 *
 * @param {string} workspace
 * @param {string} jobId
 * @param {string|null} prevId
 * @param {any} response
 * @returns {string|null}
 */
export function effectiveSessionId(workspace, jobId, prevId, response) {
  const sessionBackend = response?.agy ? "agy" : response?.codex ? "codex" : undefined;
  const cid = response?.agy?.conversation_id ?? response?.codex?.thread_id;
  if (cid && cid !== prevId) {
    try {
      upsertJob(workspace, {
        id: jobId,
        opencodeSessionId: cid,
        ...(sessionBackend ? { sessionBackend } : {}),
      });
    } catch {
      // State write failure must not fail the job that just succeeded.
    }
    return cid;
  }
  return prevId;
}
