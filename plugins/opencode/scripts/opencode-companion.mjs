#!/usr/bin/env node

// OpenCode Companion - Main entry point for the Claude Code plugin.
// Mirrors the codex-plugin-cc codex-companion.mjs architecture but uses
// OpenCode's HTTP REST API instead of JSON-RPC over stdin/stdout.

import path from "node:path";
import process from "node:process";
import fs from "node:fs";

import { parseArgs, extractTaskText } from "./lib/args.mjs";
import { spawnDetached, runCommand, getProcessStartTime, verifyProcessIdentity, collectDescendants, terminateProcessTree } from "./lib/process.mjs";
import { isServerRunning, ensureServer, createClient, connect, resolveBackendName, validateBackend, effectiveSessionId, recordModel, isBackendInstalled, getBackendVersion, isCliBackend, backendLabel } from "./lib/backend.mjs";
import { resolveWorkspace } from "./lib/workspace.mjs";
import { loadState, updateState, upsertJob, generateJobId, jobDataPath, jobLogPath, jobPromptPath, listActiveJobs, hasWorkspaceState, stateRoot, withAdmissionLock } from "./lib/state.mjs";
import { buildStatusSnapshot, resolveResultJob, resolveCancelableJob, enrichJob, matchJobReference } from "./lib/job-control.mjs";
import { createJobRecord, runTrackedJob, getClaudeSessionId } from "./lib/tracked-jobs.mjs";
import { renderStatus, renderResult, renderReview, renderSetup, renderClear } from "./lib/render.mjs";
import { buildReviewPrompt, buildTaskPrompt, buildFixPrompt, buildVerifyPrompt, buildTreeContext } from "./lib/prompts.mjs";
import { getDiff, getStatus as getGitStatus, parseShortstat, snapshotWorktree, diffTrees, TASK_DIFF_EXCLUDES } from "./lib/git.mjs";
import { readJson } from "./lib/fs.mjs";
import { autoHealJob, autoHealJobs, getSessionLastActivity, isHealableJob } from "./lib/auto-heal.mjs";
import { ensureOpencodeConfig, readOpencodeConfig, missingPermissions, resolveConfigPath } from "./lib/opencode-config.mjs";
import { getCapability, readAgySettings } from "./lib/agy-runner.mjs";
import { getCapability as getCodexCapability } from "./lib/codex-runner.mjs";
import { resolveJobTimeoutMs, installWorkerTerminationHandlers } from "./lib/cli-process.mjs";
import { runWithFallback, resolveSeatDefault, resolveCommandRoute, resolveFallback } from "./lib/fallback.mjs";
import { sendWithIdleResume } from "./lib/idle-resume.mjs";
import { shouldRunLoop, runReviewLoop, renderLoopOutcome } from "./lib/review-loop.mjs";

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(import.meta.dirname, "..");

// ------------------------------------------------------------------
// Subcommand dispatch
// ------------------------------------------------------------------

const [subcommand, ...argv] = process.argv.slice(2);

const handlers = {
  setup: handleSetup,
  review: handleReview,
  "adversarial-review": handleAdversarialReview,
  task: handleTask,
  "task-worker": handleTaskWorker,
  "task-resume-candidate": handleTaskResumeCandidate,
  status: handleStatus,
  result: handleResult,
  "wait-and-result": handleWaitAndResult,
  cancel: handleCancel,
  "mark-killed": handleMarkKilled,
  clear: handleClear,
  heal: handleHeal,
  doctor: handleDoctor,
  config: handleConfig,
};

const handler = handlers[subcommand];
if (!handler) {
  console.error(`Unknown subcommand: ${subcommand}`);
  console.error(`Available: ${Object.keys(handlers).join(", ")}`);
  process.exit(1);
}

handler(argv).catch((err) => {
  console.error(`Error in ${subcommand}: ${err.message}`);
  process.exit(1);
});

// ------------------------------------------------------------------
// Setup
// ------------------------------------------------------------------

async function handleSetup(argv) {
  const { options } = parseArgs(argv, {
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate"],
  });

  const installed = await isBackendInstalled();
  const version = installed ? await getBackendVersion() : null;
  const backend = resolveBackendName();

  let serverRunning = false;
  let providers = [];

  if (installed) {
    serverRunning = await isServerRunning();

    if (serverRunning) {
      try {
        const client = createClient("http://127.0.0.1:4096");
        const providerList = await client.listProviders();
        if (Array.isArray(providerList?.connected)) {
          // Current opencode API: GET /provider returns {all, default, connected}.
          providers = providerList.connected;
        } else if (Array.isArray(providerList)) {
          // Older opencode API: GET /provider returned a bare array of providers.
          providers = providerList.map((p) => p.id ?? p.name).filter(Boolean);
        }
      } catch {
        // Server may not be fully ready
      }
    }
  }

  // Handle review gate toggle
  const workspace = await resolveWorkspace();
  let reviewGate = false;

  if (options["enable-review-gate"]) {
    updateState(workspace, (state) => {
      state.config = state.config || {};
      state.config.reviewGate = true;
    });
    reviewGate = true;
  } else if (options["disable-review-gate"]) {
    updateState(workspace, (state) => {
      state.config = state.config || {};
      state.config.reviewGate = false;
    });
    reviewGate = false;
  } else {
    const state = loadState(workspace);
    reviewGate = state.config?.reviewGate ?? false;
  }

  const status = { backend, installed, version, serverRunning, providers, reviewGate };

  if (options.json) {
    console.log(JSON.stringify(status, null, 2));
  } else {
    console.log(renderSetup(status));
  }
}

// ------------------------------------------------------------------
// Review
// ------------------------------------------------------------------

async function handleReview(argv) {
  const { options } = parseArgs(argv, {
    valueOptions: ["base", "scope"],
    booleanOptions: ["wait", "background"],
  });

  const workspace = await resolveWorkspace();
  const job = createJobRecord(workspace, "review", { base: options.base });

  try {
    const result = await runTrackedJob(workspace, job, async ({ report, log }) => {
      const prompt = await buildReviewPrompt(workspace, {
        base: options.base,
        adversarial: false,
      }, PLUGIN_ROOT);

      report("reviewing", "Running review...");
      log(`Prompt length: ${prompt.length} chars`);

      let activeClient;
      let activeSessionId;
      const deadline = Date.now() + resolveJobTimeoutMs();

      const connectSession = async (backend) => {
        report("starting", `Connecting to ${backendLabel(backend)} server...`);
        const client = await connect({ cwd: workspace, backend });
        report("reviewing", "Creating review session...");
        const session = await client.createSession({ title: `Code Review ${job.id}` });
        upsertJob(workspace, { id: job.id, opencodeSessionId: session.id, backend, sessionBackend: backend });
        activeClient = client;
        activeSessionId = session.id;
        return { client, session };
      };

      const route = resolveCommandRoute("reviewer");
      const { value, handoff } = await runWithFallback({
        agent: "reviewer",
        ...route,
        deadline,
        log,
        connect: connectSession,
        attempt: async (sel, ctx) => {
          recordModel(workspace, job.id, sel);
          const client = ctx?.client ?? activeClient;
          const session = ctx?.session ?? { id: activeSessionId };
          const response = await client.sendPrompt(session.id, prompt, {
            agent: sel.agent,
            model: sel.model,
            effort: sel.effort,
            write: false,
            deadline,
            onProgress: (line) => log(line),
          });
          // Agy backend: learn the real conversation_id (createSession is a
          // no-op there). No-op for opencode.
          activeSessionId = effectiveSessionId(workspace, job.id, session.id, response);
          const t = extractResponseText(response);
          return { text: t, value: { text: t, response } };
        },
      });
      if (handoff) {
        upsertJob(workspace, { id: job.id, handoff });
        throw new Error(
          `reviewer unreachable (${handoff.reason}). Fallback needs a ` +
            `${handoff.handoff} on ${handoff.model}; run it from Claude Code.`,
        );
      }
      const response = value.response;

      report("finalizing", "Processing review output...");

      // Try to parse structured output
      const text = value.text;
      let structured = tryParseJson(text);

      return {
        rendered: structured ? renderReview(structured) : text,
        raw: response,
        structured,
      };
    });

    console.log(result.rendered);
  } catch (err) {
    console.error(`Review failed: ${err.message}`);
    process.exit(1);
  }
}

async function handleAdversarialReview(argv) {
  const { options, positional } = parseArgs(argv, {
    valueOptions: ["base", "scope"],
    booleanOptions: ["wait", "background"],
  });

  const focus = positional.join(" ").trim();
  const workspace = await resolveWorkspace();
  const job = createJobRecord(workspace, "adversarial-review", {
    base: options.base,
    focus,
  });

  try {
    const result = await runTrackedJob(workspace, job, async ({ report, log }) => {
      const prompt = await buildReviewPrompt(workspace, {
        base: options.base,
        adversarial: true,
        focus,
      }, PLUGIN_ROOT);

      report("reviewing", "Running adversarial review...");
      log(`Prompt length: ${prompt.length} chars, focus: ${focus || "(none)"}`);

      let activeClient;
      let activeSessionId;
      const deadline = Date.now() + resolveJobTimeoutMs();

      const connectSession = async (backend) => {
        report("starting", `Connecting to ${backendLabel(backend)} server...`);
        const client = await connect({ cwd: workspace, backend });
        report("reviewing", "Creating adversarial review session...");
        const session = await client.createSession({ title: `Adversarial Review ${job.id}` });
        upsertJob(workspace, { id: job.id, opencodeSessionId: session.id, backend, sessionBackend: backend });
        activeClient = client;
        activeSessionId = session.id;
        return { client, session };
      };

      const route = resolveCommandRoute("adversary");
      const { value, handoff } = await runWithFallback({
        agent: "adversary",
        ...route,
        deadline,
        log,
        connect: connectSession,
        attempt: async (sel, ctx) => {
          recordModel(workspace, job.id, sel);
          const client = ctx?.client ?? activeClient;
          const session = ctx?.session ?? { id: activeSessionId };
          const response = await client.sendPrompt(session.id, prompt, {
            agent: sel.agent,
            model: sel.model,
            effort: sel.effort,
            write: false,
            deadline,
            onProgress: (line) => log(line),
          });
          // Agy backend: learn the real conversation_id (createSession is a
          // no-op there). No-op for opencode.
          activeSessionId = effectiveSessionId(workspace, job.id, session.id, response);
          const t = extractResponseText(response);
          return { text: t, value: { text: t, response } };
        },
      });
      if (handoff) {
        upsertJob(workspace, { id: job.id, handoff });
        throw new Error(`adversary unreachable (${handoff.reason}).`);
      }
      const response = value.response;

      report("finalizing", "Processing review output...");

      const text = value.text;
      let structured = tryParseJson(text);

      return {
        rendered: structured ? renderReview(structured) : text,
        raw: response,
        structured,
      };
    });

    console.log(result.rendered);
  } catch (err) {
    console.error(`Adversarial review failed: ${err.message}`);
    process.exit(1);
  }
}

// ------------------------------------------------------------------
// Task (rescue delegation)
// ------------------------------------------------------------------

// Seats that spend a coding allowance. Review seats are excluded: they run a
// handful of times a week and are already serialised by their provider.
const CODING_AGENTS = new Set(["coder", "build"]);

// Ceiling on coding jobs in flight at once, across every workspace on this
// machine. A six-way fan-out once drained a five-hour provider window in
// thirty-five minutes, and roughly half of that overlap came from separate
// Claude Code sessions in the same repo, so no per-session rule can see it.
// Set OPENCODE_MAX_CONCURRENT to override this for a single run.
const MAX_CONCURRENT_CODING = Number(process.env.OPENCODE_MAX_CONCURRENT) || 6;

/**
 * Message explaining why this job may not start, or null when it may.
 * Checked before any model is contacted, so a refusal costs nothing.
 *
 * @param {string} workspace
 * @param {string} agentName
 * @returns {string|null}
 */
function concurrencyRefusal(workspace, agentName) {
  if (!CODING_AGENTS.has(String(agentName))) return null;
  if (MAX_CONCURRENT_CODING <= 0) return null;

  const active = listActiveJobs(workspace).filter((j) =>
    CODING_AGENTS.has(String(j.agent)),
  );
  if (active.length < MAX_CONCURRENT_CODING) return null;

  const lines = active.map(
    (j) => `  ${j.id}  ${j.status}  ${j.workspacePath}`,
  );
  return [
    `Refusing to start: ${active.length} coding job(s) already in flight, ` +
      `cap is ${MAX_CONCURRENT_CODING}.`,
    ...lines,
    "",
    "Wait for one to finish, cancel one with `cancel <id>`, or raise the cap",
    "for this run with OPENCODE_MAX_CONCURRENT=<n>.",
  ].join("\n");
}

function stripGeminiignoreStatus(statusText) {
  return String(statusText ?? "")
    .split("\n")
    .filter((line) => line.trim() && !line.trim().endsWith(" .geminiignore") && line.trim() !== "?? .geminiignore")
    .join("\n");
}

async function checkDirtyTreeBeforeFallback(workspace, baselineTree, baselineStatus = null) {
  if (baselineTree) {
    const currentTree = await snapshotWorktree(workspace);
    if (!currentTree) return null;
    const changed = (await diffTrees(workspace, baselineTree, currentTree, "name-only", { exclude: TASK_DIFF_EXCLUDES }))
      .split("\n")
      .filter(Boolean);
    if (changed.length > 0) {
      return `working tree already modified by primary attempt (${changed.slice(0, 5).join(", ")}${changed.length > 5 ? `, +${changed.length - 5} more` : ""})`;
    }
    return null;
  }
  if (baselineStatus !== null) {
    const currentStatus = stripGeminiignoreStatus(await getGitStatus(workspace).catch(() => ""));
    if (currentStatus !== stripGeminiignoreStatus(baselineStatus)) {
      return "working tree already modified by primary attempt";
    }
  }
  return null;
}

/**
 * Reviewer -> coder loop for a write dispatch that has just finished.
 *
 * Runs INSIDE the caller already-tracked job on purpose: the job holds one
 * coding-concurrency slot, and the loop must hold that same slot for its whole
 * life rather than releasing it between rounds. A loop that re-acquired per
 * round would multiply a two-job cap into a six-job fan-out.
 *
 * Returns null when the trigger policy says not to run, so the caller output
 * is unchanged for the dispatches that should not pay for a review.
 *
 * @returns {Promise<{summary: string, loop: object}|null>}
 */
async function maybeRunReviewLoop({
  workspace,
  jobId,
  isWrite,
  resumed,
  rounds,
  coderClient,
  coderSessionId,
  coderRoute,
  baselineTree,
  deadline,
  report,
  log,
}) {
  if (!isWrite) return null;
  if (rounds === 0) {
    log("Review loop skipped: disabled by --review-rounds 0.");
    return null;
  }
  // Without a baseline the only diff available is against HEAD, which
  // counts every uncommitted change already in the tree as the task's.
  // Reviewing someone else's work is worse than not reviewing at all.
  if (!baselineTree) {
    log("Review loop skipped: no pre-task snapshot of the working tree (not a git repo, or the snapshot failed).");
    return null;
  }

  // Read the size from git, never from the coder own account of what it
  // did, and only what changed since the task started.
  const headTree = (await snapshotWorktree(workspace)) ?? baselineTree;
  const stat = parseShortstat(await diffTrees(workspace, baselineTree, headTree, "shortstat", { exclude: TASK_DIFF_EXCLUDES }));
  const changedFiles = (await diffTrees(workspace, baselineTree, headTree, "name-only", { exclude: TASK_DIFF_EXCLUDES }))
    .split("\n")
    .filter(Boolean);

  const decision = shouldRunLoop({
    isWrite,
    changedFiles,
    changedLines: stat.lines,
    resumed,
    rounds,
  });
  if (!decision.run) {
    log(`Review loop skipped: ${decision.reason}.`);
    return null;
  }
  log(`Review loop starting: ${decision.reason}.`);

  // The reviewer seat is resolved from its own seat default rather than from
  // OPENCODE_BACKEND, which the coder dispatch has just pinned to its own
  // transport. A coder sent to opencode must not drag the review with it.
  const reviewerSeat = resolveSeatDefault("reviewer");
  const reviewerBackend = reviewerSeat?.backend ?? "opencode";

  const runReviewPass = async ({ round, previousFindings }) => {
    report("reviewing", round === 1 ? "Reviewing the change..." : "Verifying the fix...");

    const prompt =
      round === 1
        ? await buildReviewPrompt(workspace, { adversarial: false, baseTree: baselineTree }, PLUGIN_ROOT)
        : buildVerifyPrompt(previousFindings, await buildTreeContext(workspace, { baseTree: baselineTree }));

    let reviewClient;
    let reviewSessionId;
    const { value, usedFallback, handoff } = await runWithFallback({
      agent: "reviewer",
      backend: reviewerBackend,
      model: reviewerSeat?.model,
      effort: reviewerSeat?.effort,
      deadline,
      log,
      connect: async (backend) => {
        const client = await connect({ cwd: workspace, backend });
        const session = await client.createSession({
          title: `Review loop ${jobId} round ${round}`,
        });
        reviewClient = client;
        reviewSessionId = session.id;
        return { client, session };
      },
      attempt: async (sel, ctx) => {
        const client = ctx?.client ?? reviewClient;
        const session = ctx?.session ?? { id: reviewSessionId };
        const response = await client.sendPrompt(session.id, prompt, {
          agent: sel.agent,
          model: sel.model,
          effort: sel.effort,
          write: false,
          deadline,
          onProgress: (line) => log(line),
        });
        const t = extractResponseText(response);
        return { text: t, value: t };
      },
    });

    if (handoff) return { handoff };

    const structured = tryParseJson(value);
    const validReview =
      structured &&
      typeof structured === "object" &&
      !Array.isArray(structured) &&
      (Array.isArray(structured.findings) || typeof structured.verdict === "string");
    if (!validReview) {
      // An unparseable review cannot be partitioned by severity and must never
      // be counted as a verified-clean pass or fed to the coder as findings.
      log("Review loop: reviewer returned unparseable output; stopping without marking clean.");
      return { unparsed: true, usedFallback, raw: value };
    }
    return { findings: structured.findings ?? [], usedFallback, raw: value };
  };

  const runFixPass = async ({ findings }) => {
    report("editing", `Sending ${findings.length} finding(s) back to the coder...`);
    const prompt = buildFixPrompt(findings);

    const { usedFallback, handoff } = await runWithFallback({
      ...coderRoute,
      deadline,
      log,
      attempt: async (sel) => {
        // The fix has to land in the coder's own session, which lives on
        // the backend that completed the task. The loop halts if the fix
        // would have to move that session to another backend.
        if (sel.backend !== coderRoute.backend) {
          throw new Error(
            `the fix round cannot move the coder's ${coderRoute.backend} session to ${sel.backend}`,
          );
        }
        const response = await sendWithIdleResume(coderClient, coderSessionId, prompt, {
          agent: sel.agent,
          model: sel.model,
          effort: sel.effort,
          write: true,
          deadline,
          onProgress: (line) => log(line),
        }, { log });
        const t = extractResponseText(response);
        return { text: t, value: t };
      },
    });
    return { usedFallback, handoff };
  };

  const loop = await runReviewLoop({
    review: runReviewPass,
    fix: runFixPass,
    maxRounds: rounds > 0 ? rounds : undefined,
    deadline,
    log,
  });

  // The marker the stop-time review gate reads, so the same change is not
  // reviewed twice by two different mechanisms.
  upsertJob(workspace, {
    id: jobId,
    reviewLoop: {
      status: loop.status,
      reason: loop.reason,
      fixRounds: loop.fixRounds,
      openFindings: loop.findings.length,
      advisoryFindings: loop.advisory.length,
      ...(loop.rawOutput != null ? { rawOutput: loop.rawOutput } : {}),
      completedAt: new Date().toISOString(),
    },
  });

  return { summary: renderLoopOutcome(loop), loop };
}

/** The command that continues this task by hand, for error messages. */
function taskResumeHint(agentName, isWrite) {
  return `opencode-companion.mjs task --resume-last --agent ${agentName}${isWrite ? " --write" : ""} "<follow-up>"`;
}

async function handleTask(argv) {
  let options, positional;
  try {
    ({ options, positional } = parseArgs(argv, {
      valueOptions: ["model", "agent", "task-file", "backend", "review-rounds"],
      booleanOptions: ["write", "background", "wait", "resume-last", "fresh"],
      rejectUnknown: true,
    }));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const taskFile = options["task-file"];
  const positionalText = positional.join(" ").trim();

  if (taskFile && positionalText) {
    console.error("Cannot combine --task-file with positional task text.");
    process.exit(1);
  }

  let taskText;
  if (taskFile) {
    if (typeof taskFile !== "string" || taskFile === "") {
      console.error("--task-file requires a file path.");
      process.exit(1);
    }
    const resolvedPath = path.resolve(process.cwd(), taskFile);
    let content;
    try {
      content = fs.readFileSync(resolvedPath, "utf8");
    } catch (err) {
      console.error(`Cannot read task file '${taskFile}': ${err.message}`);
      process.exit(1);
    }
    if (!content || content.trim().length === 0) {
      console.error(`Task file '${taskFile}' is empty.`);
      process.exit(1);
    }
    taskText = content;
  } else {
    taskText = positionalText;
  }

  if (!taskText) {
    console.error("No task text provided.");
    process.exit(1);
  }

  let explicitBackend;
  if (options.backend !== undefined) {
    try {
      explicitBackend = validateBackend(options.backend, "--backend");
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
  }

  // --review-rounds: 0 turns the loop off, N caps it. Absent means the
  // trigger policy decides from the size of the diff.
  let reviewRounds;
  if (options["review-rounds"] !== undefined) {
    reviewRounds = Number(options["review-rounds"]);
    if (!Number.isInteger(reviewRounds) || reviewRounds < 0) {
      console.error("--review-rounds needs a non-negative integer.");
      process.exit(1);
    }
  }

  const workspace = await resolveWorkspace();
  // Read-only unless asked. Upstream defaulted to write, which turned a
  // question ("what version is in package.json?") into a build-agent run
  // with the review loop armed.
  const isWrite = options.write === true;
  const agentName = options.agent ?? (isWrite ? "build" : "plan");

  // A seat can pin its own default transport (coder -> agy). An explicit
  // --backend always wins; only an unpinned dispatch falls through to it.
  const seatDefault = explicitBackend === undefined ? resolveSeatDefault(agentName) : null;
  let initialBackend = explicitBackend ?? seatDefault?.backend ?? resolveBackendName();
  let initialModel = options.model ?? seatDefault?.model;
  let initialEffort = options.model === undefined ? seatDefault?.effort : undefined;

  // Check for resume
  let resumeSessionId = null;
  let resumeBackend = null;
  let resumeWarning = null;
  if (options["resume-last"]) {
    const state = loadState(workspace);
    const sessionId = getClaudeSessionId();
    const lastTask = state.jobs
      ?.filter((j) => j.type === "task" && j.opencodeSessionId)
      ?.filter((j) => !sessionId || j.sessionId === sessionId)
      ?.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))?.[0];

    if (lastTask?.opencodeSessionId) {
      const ownerBackend = lastTask.sessionBackend ?? lastTask.backend ?? "opencode";
      if (explicitBackend !== undefined && explicitBackend !== ownerBackend) {
        resumeWarning = `Warning: last session ${lastTask.opencodeSessionId} belongs to ${ownerBackend}, not ${explicitBackend}; starting a fresh session.`;
        console.error(resumeWarning);
      } else {
        resumeSessionId = lastTask.opencodeSessionId;
        resumeBackend = ownerBackend;
        if (ownerBackend !== initialBackend) {
          initialBackend = ownerBackend;
          if (options.model === undefined) {
            const fb = resolveFallback(agentName);
            if (seatDefault?.backend === ownerBackend) {
              initialModel = seatDefault.model;
              initialEffort = seatDefault.effort;
            } else if (fb?.backend === ownerBackend) {
              initialModel = fb.model;
              initialEffort = fb.effort;
            } else {
              initialModel = undefined;
              initialEffort = undefined;
            }
          }
        }
      }
    }
  }

  // Keep OPENCODE_BACKEND consistent with what this dispatch actually runs
  // on, including a seat default picked implicitly or resume backend, so any
  // later resolveBackendName() call in this process agrees with it.
  process.env.OPENCODE_BACKEND = initialBackend;

  const request = {
    taskText,
    agentName,
    isWrite,
    resumeSessionId,
    resumeBackend,
    model: initialModel,
    backend: initialBackend,
  };

  const enforceAdmission = CODING_AGENTS.has(String(agentName)) && MAX_CONCURRENT_CODING > 0;
  const admit = () => {
    const refusalMsg = concurrencyRefusal(workspace, agentName);
    if (refusalMsg) return { refusal: refusalMsg, job: null };
    const created = createJobRecord(workspace, "task", {
      agent: agentName,
      resumeSessionId,
      ...(resumeBackend ? { sessionBackend: resumeBackend } : {}),
      request,
      backend: initialBackend,
    });
    return { refusal: null, job: created };
  };
  const { refusal, job } = enforceAdmission ? withAdmissionLock(workspace, admit) : admit();
  if (refusal) {
    console.error(refusal);
    process.exit(1);
  }

  // Background mode: spawn a detached worker
  if (options.background) {
    const logFile = job.logFile || jobLogPath(workspace, job.id);
    const promptFile = jobPromptPath(workspace, job.id);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(promptFile, taskText, "utf8");
    upsertJob(workspace, {
      id: job.id,
      status: "queued",
      phase: "queued",
      logFile,
      request,
      backend: initialBackend,
    });

    const workerArgs = [
      path.join(PLUGIN_ROOT, "scripts", "opencode-companion.mjs"),
      "task-worker",
      "--job-id", job.id,
      "--workspace", workspace,
      "--task-file", promptFile,
      "--agent", agentName,
    ];
    if (isWrite) workerArgs.push("--write");
    if (resumeSessionId) workerArgs.push("--resume-session", resumeSessionId);
    if (resumeBackend) workerArgs.push("--resume-backend", resumeBackend);
    if (initialModel) workerArgs.push("--model", initialModel);
    if (initialEffort) workerArgs.push("--effort", initialEffort);
    if (reviewRounds !== undefined) {
      workerArgs.push("--review-rounds", String(reviewRounds));
    }
    // Always forward the resolved backend, including one picked implicitly by
    // a seat default, so the worker doesn't have to re-derive it and cannot
    // disagree with what was just reported to the caller.
    workerArgs.push("--backend", initialBackend);

    let child;
    try {
      child = spawnDetached("node", workerArgs, {
        cwd: workspace,
        logFile,
        env: { OPENCODE_BACKEND: initialBackend },
      });
      child.ref?.();
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      child.unref?.();
    } catch (err) {
      try { fs.rmSync(promptFile, { force: true }); } catch {}
      upsertJob(workspace, {
        id: job.id,
        status: "failed",
        phase: "failed",
        completedAt: new Date().toISOString(),
        errorMessage: `Failed to spawn background worker: ${err.message}`,
      });
      console.error(`Failed to start background task: ${err.message}`);
      process.exit(1);
    }

    const pidStartTime = getProcessStartTime(child.pid);
    upsertJob(workspace, {
      id: job.id,
      pid: child.pid,
      ...(pidStartTime ? { pidStartTime } : {}),
    });
    console.log(`OpenCode task started in background: ${job.id}`);
    console.log("Check `/opencode:status` for progress.");
    return;
  }

  // Foreground mode
  if (explicitBackend) {
    process.env.OPENCODE_BACKEND = explicitBackend;
  }

  try {
    const result = await runTrackedJob(workspace, job, async ({ report, log }) => {
      const deadline = Date.now() + resolveJobTimeoutMs();
      const prompt = buildTaskPrompt(taskText, { write: isWrite });
      const baselineTree = isWrite && reviewRounds !== 0 ? await snapshotWorktree(workspace) : null;
      const baselineStatus = isWrite && reviewRounds === 0 ? await getGitStatus(workspace).catch(() => null) : null;

      report("investigating", "Sending task to OpenCode...");
      if (resumeWarning) log(resumeWarning);
      log(`Agent: ${agentName}, Backend: ${initialBackend}, Write: ${isWrite}, Prompt: ${prompt.length} chars`);

      let activeClient;
      let activeSessionId;

      const connectSession = async (backend) => {
        report("starting", `Connecting to ${backendLabel(backend)} server...`);
        const client = await connect({ cwd: workspace, backend });
        let session;
        if (resumeSessionId && backend === (resumeBackend ?? initialBackend)) {
          report("starting", `Resuming OpenCode session ${resumeSessionId}...`);
          session = { id: resumeSessionId };
        } else {
          report("starting", "Creating new OpenCode session...");
          session = await client.createSession({ title: `Task ${job.id}` });
        }
        upsertJob(workspace, { id: job.id, opencodeSessionId: session.id, backend, sessionBackend: backend });
        activeClient = client;
        activeSessionId = session.id;
        return { client, session };
      };

      const { value, usedFallback, handoff } = await runWithFallback({
        agent: agentName,
        model: initialModel,
        effort: initialEffort,
        backend: initialBackend,
        deadline,
        beforeFallback: isWrite && (baselineTree || baselineStatus !== null)
          ? () => checkDirtyTreeBeforeFallback(workspace, baselineTree, baselineStatus)
          : undefined,
        log,
        connect: connectSession,
        attempt: async (sel, ctx) => {
          recordModel(workspace, job.id, sel);
          const client = ctx?.client ?? activeClient;
          const session = ctx?.session ?? { id: activeSessionId };
          const response = await sendWithIdleResume(client, session.id, prompt, {
            agent: sel.agent,
            model: sel.model,
            effort: sel.effort,
            write: isWrite,
            deadline,
            onProgress: (line) => log(line),
            resumeHint: taskResumeHint(agentName, isWrite),
          }, {
            log,
            onResume: (id) => {
              activeSessionId = id;
              upsertJob(workspace, { id: job.id, opencodeSessionId: id, sessionBackend: "agy" });
            },
          });
          // Agy backend: learn the real conversation_id (createSession is a
          // no-op there). No-op for opencode.
          activeSessionId = effectiveSessionId(workspace, job.id, session.id, response);
          const t = extractResponseText(response);
          return { text: t, value: { text: t, response, route: sel } };
        },
      });

      if (handoff) {
        upsertJob(workspace, { id: job.id, handoff });
        throw new Error(
          `${agentName} unreachable (${handoff.reason}). Fallback needs a ` +
            `${handoff.handoff} on ${handoff.model}; run it from Claude Code.`,
        );
      }
      if (usedFallback) upsertJob(workspace, { id: job.id, usedFallback: true });

      report("finalizing", "Processing task output...");

      const text = value.text;
      // Persist the answer before the review loop: the loop can run for
      // minutes, and a worker killed inside it must not take the answer
      // with it. auto-heal and `result` surface it on a failed job.
      upsertJob(workspace, { id: job.id, agentOutput: text });

      const loopResult = await maybeRunReviewLoop({
        workspace,
        jobId: job.id,
        isWrite,
        resumed: Boolean(resumeSessionId),
        rounds: reviewRounds,
        coderClient: activeClient,
        coderSessionId: activeSessionId,
        coderRoute: value.route,
        baselineTree,
        deadline,
        report,
        log,
      });

      // Read the changed files AFTER the loop: a fix round edits the same
      // session, so a list taken before it would miss whatever the fix touched.
      let changedFiles = [];
      if (isWrite && activeClient) {
        try {
          const diff = await activeClient.getSessionDiff(activeSessionId);
          if (diff?.files) {
            changedFiles = diff.files.map((f) => f.path || f.name).filter(Boolean);
          }
        } catch {
          // diff endpoint may not be available
        }
      }

      return {
        rendered: loopResult ? `${text}\n\n---\n\n${loopResult.summary}` : text,
        messages: value.response,
        changedFiles,
        reviewLoop: loopResult?.loop ?? null,
        summary: text.slice(0, 500),
      };
    });

    console.log(result.rendered);
  } catch (err) {
    console.error(`Task failed: ${err.message}`);
    process.exit(1);
  }
}

async function handleTaskWorker(argv) {
  // The CLI child is detached into its own process group, so a bare SIGTERM
  // to this worker would orphan it. Abort tracked CLI groups, then exit.
  installWorkerTerminationHandlers();
  const { options } = parseArgs(argv, {
    valueOptions: ["job-id", "workspace", "task-text", "task-file", "agent", "model", "effort", "resume-session", "resume-backend", "backend", "review-rounds"],
    booleanOptions: ["write"],
  });

  const workspace = options.workspace;
  const jobId = options["job-id"];
  const taskFile = options["task-file"];
  let taskText = options["task-text"];
  if (!taskText && typeof taskFile === "string" && taskFile) {
    try {
      taskText = fs.readFileSync(taskFile, "utf8");
    } finally {
      if (workspace && taskFile.startsWith(stateRoot(workspace))) {
        try { fs.rmSync(taskFile, { force: true }); } catch {}
      }
    }
  }
  const agentName = options.agent ?? "build";
  const isWrite = !!options.write;
  const resumeSessionId = options["resume-session"];
  const resumeBackend = options["resume-backend"];
  const reviewRounds =
    options["review-rounds"] !== undefined ? Number(options["review-rounds"]) : undefined;

  if (!workspace || !jobId || !taskText) {
    process.exit(1);
  }

  let explicitBackend;
  if (options.backend !== undefined) {
    try {
      explicitBackend = validateBackend(options.backend, "--backend");
      process.env.OPENCODE_BACKEND = explicitBackend;
    } catch {
      process.exit(1);
    }
  }
  const initialBackend = explicitBackend ?? resolveBackendName();

  try {
    await runTrackedJob(workspace, { id: jobId, backend: initialBackend }, async ({ report, log }) => {
      const deadline = Date.now() + resolveJobTimeoutMs();
      const prompt = buildTaskPrompt(taskText, { write: isWrite });
      const baselineTree = isWrite && reviewRounds !== 0 ? await snapshotWorktree(workspace) : null;
      const baselineStatus = isWrite && reviewRounds === 0 ? await getGitStatus(workspace).catch(() => null) : null;
      report("investigating", "Running task...");

      let activeClient;
      let activeSessionId;

      const connectSession = async (backend) => {
        report("starting", `Background worker connecting to ${backendLabel(backend)}...`);
        const client = await connect({ cwd: workspace, backend });
        let session;
        if (resumeSessionId && backend === (resumeBackend ?? initialBackend)) {
          session = { id: resumeSessionId };
          report("starting", `Resuming session ${resumeSessionId}...`);
        } else {
          session = await client.createSession({ title: `Task ${jobId}` });
          report("starting", `Created session ${session.id}`);
        }
        upsertJob(workspace, { id: jobId, opencodeSessionId: session.id, backend, sessionBackend: backend });
        activeClient = client;
        activeSessionId = session.id;
        return { client, session };
      };

      const { value, usedFallback, handoff } = await runWithFallback({
        agent: agentName,
        model: options.model,
        effort: options.effort,
        backend: initialBackend,
        deadline,
        beforeFallback: isWrite && (baselineTree || baselineStatus !== null)
          ? () => checkDirtyTreeBeforeFallback(workspace, baselineTree, baselineStatus)
          : undefined,
        log,
        connect: connectSession,
        attempt: async (sel, ctx) => {
          recordModel(workspace, jobId, sel);
          const client = ctx?.client ?? activeClient;
          const session = ctx?.session ?? { id: activeSessionId };
          const response = await sendWithIdleResume(client, session.id, prompt, {
            agent: sel.agent,
            model: sel.model,
            effort: sel.effort,
            write: isWrite,
            deadline,
            onProgress: (line) => log(line),
            resumeHint: taskResumeHint(agentName, isWrite),
          }, {
            log,
            onResume: (id) => {
              activeSessionId = id;
              upsertJob(workspace, { id: jobId, opencodeSessionId: id, sessionBackend: "agy" });
            },
          });
          // Agy backend: learn the real conversation_id (createSession is a
          // no-op there). No-op for opencode.
          activeSessionId = effectiveSessionId(workspace, jobId, session.id, response);
          const text = extractResponseText(response);
          return { text, value: { text, route: sel } };
        },
      });

      if (handoff) {
        // The plugin cannot reach this model. Record what the orchestrator
        // needs to run it instead, and fail loudly rather than returning an
        // empty result that reads like the agent had nothing to say.
        upsertJob(workspace, { id: jobId, handoff });
        throw new Error(
          `${agentName} unreachable (${handoff.reason}). Fallback needs a ` +
            `${handoff.handoff} on ${handoff.model}; run it from Claude Code.`,
        );
      }

      const { text } = value;
      if (usedFallback) upsertJob(workspace, { id: jobId, usedFallback: true });
      // See the foreground path: keep the answer if the loop dies.
      upsertJob(workspace, { id: jobId, agentOutput: text });

      const loopResult = await maybeRunReviewLoop({
        workspace,
        jobId,
        isWrite,
        resumed: Boolean(resumeSessionId),
        rounds: reviewRounds,
        coderClient: activeClient,
        coderSessionId: activeSessionId,
        coderRoute: value.route,
        baselineTree,
        deadline,
        report,
        log,
      });

      report("finalizing", usedFallback ? "Done (on fallback model)" : "Done");

      const rendered = loopResult ? `${text}\n\n---\n\n${loopResult.summary}` : text;
      return { rendered, summary: text.slice(0, 500) };
    });
  } catch (err) {
    // Error is already logged by runTrackedJob
    process.exit(1);
  }
}

async function handleTaskResumeCandidate(argv) {
  const { options } = parseArgs(argv, { booleanOptions: ["json"] });

  const workspace = await resolveWorkspace();
  let state = loadState(workspace);
  const sessionId = getClaudeSessionId();

  // Heal first so "latest completed" reflects session reality, not a stale
  // "running" flag from a dead worker.
  const healable = (state.jobs ?? []).filter(
    (j) => j.type === "task" && isHealableJob(j),
  );
  if (healable.length > 0) {
    await autoHealJobs(workspace, healable);
    state = loadState(workspace);
  }

  const lastTask = state.jobs
    ?.filter((j) => j.type === "task" && j.opencodeSessionId)
    // A failed run with a session id (an idle kill, say) is resumable too, and
    // --resume-last already accepts it.
    ?.filter((j) => ["completed", "running", "failed"].includes(j.status))
    ?.filter((j) => !sessionId || j.sessionId === sessionId)
    ?.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))?.[0];

  const result = {
    available: !!lastTask,
    jobId: lastTask?.id ?? null,
    status: lastTask?.status ?? null,
    opencodeSessionId: lastTask?.opencodeSessionId ?? null,
    backend: lastTask ? (lastTask.sessionBackend ?? lastTask.backend ?? "opencode") : null,
  };

  if (options.json) {
    console.log(JSON.stringify(result));
  } else {
    console.log(result.available ? `Resumable session: ${result.opencodeSessionId}` : "No resumable session.");
  }
}

// ------------------------------------------------------------------
// Status / Result / Cancel
// ------------------------------------------------------------------

async function handleStatus(argv) {
  const { options, positional } = parseArgs(argv ?? [], {
    booleanOptions: ["json", "all"],
  });

  const workspace = await resolveWorkspace();
  let state = loadState(workspace);
  const sessionId = getClaudeSessionId();
  // Auto-heal stuck jobs before building the snapshot so `status` never lies
  // about completion. Safe on ECONNREFUSED (probe returns reachable:false).
  const healable = (state.jobs ?? []).filter((j) => isHealableJob(j));
  if (healable.length > 0) {
    await autoHealJobs(workspace, healable);
    state = loadState(workspace);
  }
  const jobs = state.jobs ?? [];
  const wantJson = !!options.json;
  // --all widens the snapshot filter to every session's jobs; without --all we
  // still filter to the current Claude session for the existing markdown UX.
  const sessionFilter = options.all ? undefined : sessionId;
  const ref = positional?.[0];

  // Single-task query — `status <tid> [--json]`.
  if (ref) {
    const { job, ambiguous } = matchJobReference(jobs, ref);
    if (ambiguous) {
      if (wantJson) {
        console.log(JSON.stringify({ workspaceRoot: workspace, job: null, error: "ambiguous" }));
      } else {
        console.error(`Ambiguous job reference "${ref}". Please provide a more specific ID prefix.`);
      }
      process.exit(ambiguous ? 2 : 0);
      return;
    }
    if (wantJson) {
      const enriched = job ? enrichJob(job, workspace) : null;
      console.log(JSON.stringify({ workspaceRoot: workspace, job: enriched }));
      return;
    }
    if (!job) {
      console.log(`No job found for "${ref}" in workspace ${workspace}.`);
      return;
    }
    console.log(renderStatus({ running: [], latestFinished: null, recent: [enrichJob(job, workspace)] }));
    return;
  }

  const snapshot = buildStatusSnapshot(jobs, workspace, { sessionId: sessionFilter });

  // Enrich running jobs with a live breadcrumb from the opencode session —
  // gives newcomers a human-legible "running — bash: docker exec ..." line
  // instead of a stale "investigating" phase from state.json. Runs in parallel
  // and gracefully falls back if the server is unreachable.
  if (snapshot.running.length > 0) {
    const baseUrl = "http://127.0.0.1:4096";
    await Promise.all(snapshot.running.map(async (job) => {
      if (!job.opencodeSessionId) return;
      // CLI backends (agy, codex): no server session to probe for live
      // activity; the job phase from state.json is the breadcrumb.
      if (isCliBackend(job.backend ?? "opencode")) return;
      const act = await getSessionLastActivity(baseUrl, job.opencodeSessionId);
      if (!act) return;
      const age = act.ageSec != null ? `${act.ageSec}s ago` : "";
      if (act.kind === "tool") {
        const head = act.command ? `: ${act.command}` : "";
        job.breadcrumb = `running — ${act.tool}${head}${age ? ` (${age})` : ""}`.trim();
      } else if (act.kind === "text") {
        job.breadcrumb = `running — "${act.text}"${age ? ` (${age})` : ""}`;
      }
    }));
  }

  if (wantJson) {
    // Machine-readable shape mirrors the single-task case so callers can treat
    // both uniformly: a `.job` field is present for single-task, otherwise
    // `.running`/`.recent` arrays describe the whole workspace snapshot.
    console.log(JSON.stringify({
      workspaceRoot: workspace,
      running: snapshot.running,
      latestFinished: snapshot.latestFinished,
      recent: snapshot.recent,
    }));
    return;
  }

  console.log(renderStatus(snapshot));
}

async function handleResult(argv) {
  const { positional } = parseArgs(argv, {});
  const ref = positional[0];

  const workspace = await resolveWorkspace();
  let state = loadState(workspace);
  // Auto-heal before resolving so that if the caller asks for the latest
  // result, we don't return "no finished job" while a silently-completed
  // session is waiting to be reconciled.
  const healable = (state.jobs ?? []).filter((j) => isHealableJob(j));
  if (healable.length > 0) {
    await autoHealJobs(workspace, healable);
    state = loadState(workspace);
  }

  const { job, ambiguous } = resolveResultJob(state.jobs ?? [], ref);

  if (ambiguous) {
    console.error("Ambiguous job reference. Please provide a more specific ID prefix.");
    process.exit(1);
  }

  if (!job) {
    console.log("No finished job found.");
    return;
  }

  const enriched = enrichJob(job, workspace);

  // Try to load detailed result data
  const dataFile = jobDataPath(workspace, job.id);
  const resultData = readJson(dataFile);

  console.log(renderResult(enriched, resultData));
}

async function handleWaitAndResult(argv) {
  const { options, positional } = parseArgs(argv, {
    valueOptions: ["max-wait"],
    booleanOptions: ["json"],
  });

  const ref = positional[0];
  if (!ref) {
    console.error("No task ID provided.");
    process.exit(1);
  }

  const maxWait = parseInt(options["max-wait"] ?? "480", 10);
  if (isNaN(maxWait) || maxWait < 1 || maxWait > 600) {
    console.error("--max-wait must be between 1 and 600 seconds.");
    process.exit(1);
  }

  const workspace = await resolveWorkspace();
  const state = loadState(workspace);
  const jobs = state.jobs ?? [];

  const { job, ambiguous } = matchJobReference(jobs, ref);
  if (ambiguous) {
    console.error(`Ambiguous job reference "${ref}". Please provide a more specific ID.`);
    process.exit(1);
  }
  if (!job) {
    console.error(`No job found for "${ref}".`);
    process.exit(1);
  }

  const startTime = Date.now();
  const pollInterval = 250;
  const maxWaitMs = maxWait * 1000;
  const logFile = jobLogPath(workspace, job.id);

  const terminalStatuses = ["completed", "failed", "cancelled"];

  const isTerminal = (j) => terminalStatuses.includes(j?.status);

  if (isTerminal(job)) {
    const enriched = enrichJob(job, workspace);
    const dataFile = jobDataPath(workspace, job.id);
    const resultData = readJson(dataFile);
    console.log(renderResult(enriched, resultData));
    process.exit(0);
  }

  while (Date.now() - startTime < maxWaitMs) {
    await new Promise((r) => setTimeout(r, pollInterval));

    const currentState = loadState(workspace);
    const { job: currentJob } = matchJobReference(currentState.jobs ?? [], ref);
    if (isTerminal(currentJob)) {
      const enriched = enrichJob(currentJob, workspace);
      const dataFile = jobDataPath(workspace, currentJob.id);
      const resultData = readJson(dataFile);
      console.log(renderResult(enriched, resultData));
      process.exit(0);
    }
  }

  const elapsedSec = Math.floor((Date.now() - startTime) / 1000);
  const timeoutOutput = {
    status: "running",
    elapsed: elapsedSec,
    task_id: job.id,
    log_file: logFile,
  };

  if (options.json) {
    console.log(JSON.stringify(timeoutOutput));
  } else {
    console.log(JSON.stringify(timeoutOutput));
  }
  process.exit(2);
}

/**
 * Resolve the workspace a command should act on.
 *
 * The all-workspaces view of the TUI lists jobs from every repository on the
 * machine, so a command driven from there has to name the workspace the job
 * belongs to rather than inherit the caller cwd. An explicit path is taken
 * literally when it already holds companion state, and otherwise resolved to
 * its git root, so either a worktree path or a subdirectory of one works.
 *
 * @param {string|boolean|undefined} option - the raw --workspace value
 * @param {string} flagLabel - how to name the flag in errors
 * @returns {Promise<string>} exits the process when the path names no state
 */
async function resolveWorkspaceOption(option, flagLabel = "--workspace") {
  if (option === undefined) return resolveWorkspace();

  if (typeof option !== "string" || option.trim() === "") {
    console.error(`${flagLabel} requires a directory path.`);
    process.exit(1);
  }

  const literal = path.resolve(option);
  if (hasWorkspaceState(literal)) return literal;

  const gitRoot = await resolveWorkspace(option);
  if (hasWorkspaceState(gitRoot)) return gitRoot;

  console.error(`No companion state found for workspace: ${gitRoot}`);
  process.exit(1);
}

async function handleCancel(argv) {
  const { options, positional } = parseArgs(argv, { valueOptions: ["workspace"] });
  const ref = positional[0];

  const workspace = await resolveWorkspaceOption(options.workspace);
  const state = loadState(workspace);

  const { job, ambiguous } = resolveCancelableJob(state.jobs ?? [], ref);

  if (ambiguous) {
    console.error("Multiple running jobs. Please specify a job ID prefix.");
    process.exit(1);
  }

  if (!job) {
    console.log("No active job to cancel.");
    return;
  }

  // Abort the OpenCode session if we have one
  if (job.opencodeSessionId && !isCliBackend(job.backend ?? "opencode")) {
    try {
      const client = createClient("http://127.0.0.1:4096", { backend: job.backend ?? "opencode" });
      await client.abortSession(job.opencodeSessionId);
    } catch {
      // Server may not be running
    }
  }

  // Kill the process if we have a PID and verified identity
  if (job.pid) {
    const identity = verifyProcessIdentity(job.pid, job);
    if (!identity.match && identity.alive) {
      upsertJob(workspace, {
        id: job.id,
        status: "failed",
        completedAt: new Date().toISOString(),
        errorMessage: `Canceled by user (stale PID ${job.pid}: ${identity.reason}; process not signaled)`,
      });
      console.log(`Marked stale job ${job.id} as failed without signaling PID ${job.pid}: ${identity.reason}`);
      return;
    }
    if (identity.match) {
      // Snapshot the descendant tree BEFORE signalling the worker: once it
      // dies its children reparent to init and can no longer be found. The
      // CLI runs detached in its own process group, so a worker that dies
      // without running its SIGTERM handler would otherwise orphan it.
      // CLI jobs only: an opencode-backend worker may have started the shared
      // opencode server as a child, which must survive a cancel.
      const tree = isCliBackend(job.backend ?? "opencode") ? collectDescendants(job.pid) : [];
      try {
        process.kill(job.pid, "SIGTERM");
      } catch {
        // Process may already be gone
      }
      // CLI backends (agy, codex): the worker's child is the CLI process itself
      // (no server-side session to abort). The worker was spawned detached so
      // it leads its own process group — signal the group so the CLI child
      // dies with it instead of running orphaned. Guarded to CLI jobs only so
      // opencode cancel behaviour is unchanged.
      if (isCliBackend(job.backend ?? "opencode")) {
        try {
          process.kill(-job.pid, "SIGTERM");
        } catch {
          // Not a group leader (e.g. foreground job) or already gone
        }
      }
      await terminateProcessTree(tree);
    }
  }

  upsertJob(workspace, {
    id: job.id,
    status: "failed",
    completedAt: new Date().toISOString(),
    errorMessage: "Canceled by user",
  });

  console.log(`Canceled job: ${job.id}`);
}

// ------------------------------------------------------------------
// Mark killed
// ------------------------------------------------------------------

const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "cancelled", "canceled"]);

/**
 * Record that an external actor (the oco TUI) killed a job's process tree.
 * Sets the job to failed under the normal state lock, but only when it is
 * still non-terminal. Does not signal anything.
 */
async function handleMarkKilled(argv) {
  const { options, positional } = parseArgs(argv ?? [], {
    valueOptions: ["workspace"],
    booleanOptions: ["json", "help"],
  });

  if (options.help) {
    console.log("Usage: opencode-companion.mjs mark-killed <job-id> [--workspace <path>] [--json]");
    return;
  }

  const ref = positional[0];
  if (!ref) {
    console.error("mark-killed requires a job id.");
    process.exit(1);
  }

  const workspace = await resolveWorkspaceOption(options.workspace);
  const { job, ambiguous } = matchJobReference(loadState(workspace).jobs ?? [], ref);
  if (ambiguous) {
    console.error(`Ambiguous job reference "${ref}". Please provide a more specific ID prefix.`);
    process.exit(1);
  }
  if (!job) {
    console.error(`Job not found: ${ref}`);
    process.exit(1);
  }

  let marked = false;
  let finalStatus = job.status;
  const now = new Date().toISOString();
  updateState(workspace, (state) => {
    // Re-evaluated on every mutator run (the lock protocol may retry it).
    marked = false;
    const current = (state.jobs ?? []).find((j) => j.id === job.id);
    if (!current) return;
    finalStatus = current.status;
    if (TERMINAL_JOB_STATUSES.has(String(current.status).toLowerCase())) return;
    Object.assign(current, {
      status: "failed",
      phase: "failed",
      errorMessage: "Killed from oco",
      completedAt: now,
      updatedAt: now,
    });
    finalStatus = "failed";
    marked = true;
  });

  if (options.json) {
    console.log(JSON.stringify({ jobId: job.id, marked, status: finalStatus }));
  } else if (marked) {
    console.log(`Marked job ${job.id} as killed.`);
  } else {
    console.log(`Job ${job.id} is already ${finalStatus}; no change.`);
  }
}

// ------------------------------------------------------------------
// Clear
// ------------------------------------------------------------------

async function handleClear(argv) {
  const { options } = parseArgs(argv ?? [], {
    valueOptions: ["keep", "workspace"],
    booleanOptions: ["json", "dry-run", "help"],
  });

  if (options.help) {
    console.log(
      "Usage: opencode-companion.mjs clear [--keep <n>] [--workspace <path>] [--dry-run] [--json]"
    );
    return;
  }

  let keepCount = 0;
  if (options.keep !== undefined) {
    if (options.keep === true || options.keep === "") {
      console.error("--keep requires a numeric argument.");
      process.exit(1);
    }
    keepCount = parseInt(options.keep, 10);
    if (isNaN(keepCount) || keepCount < 0) {
      console.error("--keep must be a non-negative integer.");
      process.exit(1);
    }
  }

  const dryRun = Boolean(options["dry-run"]);
  const wantJson = Boolean(options.json);

  if (options.workspace !== undefined) {
    if (typeof options.workspace !== "string" || options.workspace.trim() === "") {
      console.error("--workspace requires a directory path.");
      process.exit(1);
    }
  }

  let workspace;
  if (options.workspace !== undefined) {
    const resolvedLiteral = path.resolve(options.workspace);
    if (hasWorkspaceState(resolvedLiteral)) {
      workspace = resolvedLiteral;
    } else {
      const gitRootWorkspace = await resolveWorkspace(options.workspace);
      if (hasWorkspaceState(gitRootWorkspace)) {
        workspace = gitRootWorkspace;
      } else {
        console.error(`No companion state found for workspace: ${gitRootWorkspace}`);
        process.exit(1);
      }
    }
  } else {
    workspace = await resolveWorkspace();
  }

  const state = loadState(workspace);
  const jobs = state.jobs ?? [];

  // In-flight work (starting, investigating, running, finalizing, queued) must
  // never be pruned. Only terminal jobs can be safely purged.
  const isTerminal = (status) =>
    status === "completed" || status === "failed" || status === "cancelled";

  const terminalJobs = jobs.filter((j) => isTerminal(j.status));

  // Sorting terminal jobs by most recently updated allows the newest records
  // to be preserved when a keep limit is requested.
  const sortedTerminal = [...terminalJobs].sort(
    (a, b) =>
      new Date(b.updatedAt || b.createdAt || 0).getTime() -
      new Date(a.updatedAt || a.createdAt || 0).getTime()
  );

  const keptJobs = sortedTerminal.slice(0, keepCount);
  const toClear = sortedTerminal.slice(keepCount);
  const clearedIds = toClear.map((j) => j.id);
  const kept = keptJobs.length;

  if (!dryRun && toClear.length > 0) {
    const toClearSet = new Set(clearedIds);
    updateState(workspace, (s) => {
      s.jobs = (s.jobs ?? []).filter((j) => !toClearSet.has(j.id));
    });

    // Associated log and data files are deleted to free disk space.
    // Missing files are ignored because jobs may fail before logs are flushed.
    for (const id of clearedIds) {
      const logFile = jobLogPath(workspace, id);
      const dataFile = jobDataPath(workspace, id);
      const promptFile = jobPromptPath(workspace, id);
      for (const file of [logFile, dataFile, promptFile]) {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          // Missing file is not an error
        }
      }
    }
  }

  if (wantJson) {
    console.log(
      JSON.stringify({
        workspaceRoot: workspace,
        cleared: clearedIds,
        kept,
        dryRun,
      })
    );
    return;
  }

  console.log(renderClear({ cleared: clearedIds, kept, dryRun }));
}

// ------------------------------------------------------------------
// Heal (batch auto-reconcile stuck jobs)
// ------------------------------------------------------------------

async function handleHeal(argv) {
  const { options } = parseArgs(argv ?? [], {
    booleanOptions: ["json", "dry-run", "all"],
  });

  const workspace = await resolveWorkspace();
  const state = loadState(workspace);
  const sessionId = getClaudeSessionId();
  const dryRun = !!options["dry-run"];

  let jobs = state.jobs ?? [];
  if (!options.all && sessionId) {
    jobs = jobs.filter((j) => !j.sessionId || j.sessionId === sessionId);
  }

  const healable = jobs.filter((j) => isHealableJob(j));

  const { actions } = await autoHealJobs(workspace, healable, { dryRun });

  if (options.json) {
    console.log(JSON.stringify({
      workspaceRoot: workspace,
      dryRun,
      scanned: healable.length,
      actions,
    }, null, 2));
    return;
  }

  console.log(`## Auto-Heal ${dryRun ? "(dry-run)" : ""}\n`);
  console.log(`- Workspace: ${workspace}`);
  console.log(`- Scanned stuck jobs: ${healable.length}`);
  if (actions.length === 0) {
    console.log(`- No actions needed.`);
    return;
  }
  console.log(`- Actions: ${actions.length}\n`);
  for (const a of actions) {
    const det = a.details ? ` — ${JSON.stringify(a.details)}` : "";
    console.log(`- **${a.id}**: ${a.action}${det}`);
  }
}

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

/**
 * Extract text from an OpenCode API response.
 * @param {any} response
 * @returns {string}
 */
function extractResponseText(response) {
  if (typeof response === "string") return response;

  // Response shape: { info: { ... }, parts: [ { type: "text", text: "..." }, ... ] }
  if (response?.parts) {
    return response.parts
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("\n");
  }

  // Fallback: try info.content or just stringify
  if (response?.info?.content) {
    if (typeof response.info.content === "string") return response.info.content;
    if (Array.isArray(response.info.content)) {
      return response.info.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n");
    }
  }

  return JSON.stringify(response, null, 2);
}

// ------------------------------------------------------------------
// Doctor (onboarding self-test + optional auto-repair)
// ------------------------------------------------------------------

async function handleDoctor(argv) {
  const { options } = parseArgs(argv ?? [], {
    booleanOptions: ["json", "fix", "verbose"],
  });
  const fix = !!options.fix;
  const wantJson = !!options.json;
  const verbose = !!options.verbose;
  const IS_WINDOWS = process.platform === "win32";

  const checks = [];
  const push = (name, status, detail, hint) => checks.push({ name, status, detail, hint });

  const backend = resolveBackendName();
  push("backend", "PASS", `active transport: ${backend} (OPENCODE_BACKEND=${process.env.OPENCODE_BACKEND ?? "(unset, default opencode)"})`, null);

  if (backend === "agy") {
    await doctorAgyChecks(push);
  } else if (backend === "codex") {
    await doctorCodexChecks(push);
  } else {
    await doctorOpencodeChecks(push, { fix });
  }

  // 5. CLAUDE_PLUGIN_DATA sanity check
  const envData = process.env.CLAUDE_PLUGIN_DATA;
  if (envData && !/opencode/i.test(path.basename(envData))) {
    push("plugin-data-env", "WARN",
      `CLAUDE_PLUGIN_DATA=${envData} — basename lacks "opencode"`,
      "State will self-derive from script path; env is ignored to avoid cross-plugin leak.");
  } else {
    push("plugin-data-env", "PASS", envData ? envData : "(unset — self-derived)", null);
  }

  // 6. resolved state dir
  const workspace = await resolveWorkspace();
  const sRoot = stateRoot(workspace);
  push("state-dir", "PASS", sRoot, null);

  // 7. stuck jobs for this workspace
  const state = loadState(workspace);
  const sessionId = getClaudeSessionId();
  const jobs = (state.jobs ?? []).filter((j) => !sessionId || j.sessionId === sessionId);
  const healable = jobs.filter((j) => isHealableJob(j));
  if (healable.length === 0) {
    push("stuck-jobs", "PASS", "none", null);
  } else if (fix) {
    const { actions } = await autoHealJobs(workspace, healable);
    push("stuck-jobs", "PASS", `healed ${actions.length}/${healable.length}`, null);
  } else {
    push("stuck-jobs", "WARN", `${healable.length} in non-terminal state`,
      "Run: companion heal  (or companion doctor --fix)");
  }

  // 8. disk free on state-dir parent
  if (IS_WINDOWS) {
    push("disk-free", "PASS", "N/A (Windows)", null);
  } else {
    // Walk up to the first existing ancestor — stateRoot may not exist yet.
    let probe = sRoot;
    while (probe && probe !== "/" && !fs.existsSync(probe)) probe = path.dirname(probe);
    const df = await runCommand("df", ["-h", probe]).catch(() => ({ exitCode: 1, stdout: "" }));
    const lines = (df.stdout || "").split("\n").filter(Boolean);
    const last = lines[lines.length - 1] || "";
    if (last && last !== lines[0]) {
      push("disk-free", "PASS", last.split(/\s+/).slice(0, 5).join(" "), null);
    } else {
      push("disk-free", "WARN", "df unavailable", null);
    }
  }

  // Summary
  const nFail = checks.filter((c) => c.status === "FAIL").length;
  const nWarn = checks.filter((c) => c.status === "WARN").length;
  const summary = nFail + nWarn === 0
    ? "All good"
    : `${nWarn} warnings, ${nFail} failures${!fix ? " — run with --fix to repair" : ""}`;

  if (wantJson) {
    console.log(JSON.stringify({
      summary: { failures: nFail, warnings: nWarn, fix },
      checks,
      workspace,
      stateRoot: sRoot,
    }, null, 2));
    return;
  }

  // Compact text output — ~1 line per check
  for (const c of checks) {
    const tag = c.status === "PASS" ? "PASS" : c.status === "WARN" ? "WARN" : "FAIL";
    console.log(`[${tag}] ${c.name} — ${c.detail}`);
    if (verbose && c.hint) console.log(`       ${c.hint}`);
    else if (c.status !== "PASS" && c.hint) console.log(`       ${c.hint}`);
  }
  console.log(`\n${nFail + nWarn === 0 ? "OK" : "!! "} ${summary}`);
  if (nFail > 0 && !fix) process.exit(1);
}

// Moved verbatim from handleDoctor so the opencode self-test path stays
// identical now that doctor branches per backend.
async function doctorOpencodeChecks(push, { fix }) {
  // 1. opencode binary in PATH
  const which = await runCommand("which", ["opencode"]).catch(() => ({ exitCode: 1, stdout: "" }));
  if (which.exitCode === 0 && which.stdout.trim()) {
    push("opencode-binary", "PASS", which.stdout.trim(), null);
  } else {
    push("opencode-binary", "FAIL", "not in PATH",
      "Install: npm i -g opencode-ai  OR  brew install opencode");
  }

  // 2. opencode version
  const ver = await runCommand("opencode", ["--version"]).catch(() => ({ exitCode: 1, stdout: "" }));
  if (ver.exitCode === 0) {
    push("opencode-version", "PASS", ver.stdout.trim() || "(unknown)", null);
  } else {
    push("opencode-version", "WARN", "could not resolve version", null);
  }

  // 3. opencode.json permissions (HEADLESS-SAFE — biggest footgun)
  const cfg = readOpencodeConfig();
  const missing = missingPermissions(cfg.data);
  if (cfg.exists && missing.length === 0) {
    push("opencode-config", "PASS", `${cfg.path} (all permissions allow)`, null);
  } else {
    const detail = cfg.exists
      ? `${cfg.path} — missing: ${missing.join(", ")}`
      : `${cfg.path} — file missing`;
    if (fix) {
      const r = ensureOpencodeConfig({ silent: true });
      push("opencode-config", r.changed ? "PASS" : "WARN",
        r.changed ? `fixed: ${r.path}` : detail, null);
    } else {
      push("opencode-config", "FAIL", detail,
        "Run with --fix (or set: permission.{bash,edit,webfetch,external_directory} = \"allow\")");
    }
  }

  // 4. server reachable
  const serverUrl = "http://127.0.0.1:4096";
  let reachable = false;
  try {
    const r = await fetch(`${serverUrl}/global/health`, { signal: AbortSignal.timeout(2000) });
    reachable = r.ok;
  } catch {
    reachable = false;
  }
  if (reachable) {
    push("opencode-server", "PASS", `${serverUrl} reachable`, null);
  } else {
    push("opencode-server", "WARN", `${serverUrl} not reachable`,
      "Start it: opencode serve --port 4096 &");
  }
}

// Agy-backend analogue of the opencode checks above: binary, auth token,
// and the permissions.allow list (headless agy auto-denies tool calls that
// are not allow-listed — the agy equivalent of the opencode.json footgun).
async function doctorAgyChecks(push) {
  const cap = await getCapability();

  if (cap.version) {
    push("agy-binary", "PASS", `${cap.binary} ${cap.version}`, null);
  } else {
    push("agy-binary", "FAIL", "not usable",
      cap.problems[0] ?? "Install agy and ensure it is on PATH");
  }

  if (cap.authPresent) {
    push("agy-auth", "PASS", "logged in", null);
  } else {
    push("agy-auth", "FAIL",
      cap.problems.find((p) => /not logged in/.test(p)) ?? "agy is not logged in",
      "Run agy interactively once to authenticate");
  }

  const settings = readAgySettings();
  if (settings.allow.length > 0) {
    push("agy-allowlist", "PASS",
      `${settings.path} (${settings.allow.length} allow rules)`, null);
  } else {
    push("agy-allowlist", "WARN",
      settings.exists
        ? `${settings.path} — permissions.allow is empty`
        : `${settings.path} — file missing`,
      "Headless agy auto-denies tool calls without allow rules; add scoped command(...) rules (never --dangerously-skip-permissions)");
  }
}

async function doctorCodexChecks(push) {
  const cap = await getCodexCapability();

  if (cap.version) {
    push("codex-binary", "PASS", `${cap.binary} ${cap.version}`, null);
  } else {
    push("codex-binary", "FAIL", "not usable",
      cap.problems[0] ?? "Install codex and ensure it is on PATH");
  }

  if (cap.authPresent) {
    push("codex-auth", "PASS", "logged in", null);
  } else {
    push("codex-auth", "FAIL",
      cap.problems.find((p) => /not logged in/.test(p)) ?? "codex is not logged in",
      "Run \"codex login\" to authenticate");
  }
}

// ------------------------------------------------------------------
// Config (resolved settings dump — easier onboarding than reading source)
// ------------------------------------------------------------------

async function handleConfig(argv) {
  const { options } = parseArgs(argv ?? [], { booleanOptions: ["json"] });
  const wantJson = !!options.json;

  const envSpec = [
    ["OPENCODE_BACKEND",          "opencode", "Transport backend: opencode | agy | codex"],
    ["AGY_BINARY",                "agy", "agy binary override"],
    ["AGY_MODEL",                 "(unset)", "Default agy model (per-call --model wins)"],
    ["AGY_EFFORT",                "(unset)", "Default agy reasoning effort: low|medium|high"],
    ["AGY_PRINT_TIMEOUT_MS",      "(OPENCODE_PROMPT_TIMEOUT_MS)", "agy --print absolute cap"],
    ["AGY_IDLE_TIMEOUT_MS",       "(OPENCODE_IDLE_TIMEOUT_MS)", "agy idle watchdog (no stream activity → abort)"],
    ["AGY_MAX_IDLE_EXTENSIONS",   "(OPENCODE_MAX_IDLE_EXTENSIONS)", "agy idle watchdog extensions when child running"],
    ["CODEX_BINARY",              "codex", "codex binary override"],
    ["CODEX_MODEL",               "(unset)", "Default codex model (per-call --model wins)"],
    ["CODEX_EFFORT",              "(unset)", "Default codex reasoning effort: low|medium|high|xhigh|max"],
    ["CODEX_EXEC_TIMEOUT_MS",     "(OPENCODE_PROMPT_TIMEOUT_MS)", "codex exec absolute cap"],
    ["CODEX_IDLE_TIMEOUT_MS",     "(OPENCODE_IDLE_TIMEOUT_MS)", "codex idle watchdog (no stream activity → abort)"],
    ["CODEX_MAX_IDLE_EXTENSIONS", "(OPENCODE_MAX_IDLE_EXTENSIONS)", "codex idle watchdog extensions when child running"],
    ["OPENCODE_REQUEST_TIMEOUT_MS", "1800000", "Per-HTTP-request abort timeout"],
    ["OPENCODE_PROMPT_TIMEOUT_MS",  "14400000", "sendPrompt absolute cap (race against server 5min body-close)"],
    ["OPENCODE_JOB_TIMEOUT_MS",     "(max per-backend cap)", "Whole-job deadline spanning fallback and review rounds"],
    ["OPENCODE_IDLE_TIMEOUT_MS",    "900000", "Session idle watchdog (no activity → abort)"],
    ["OPENCODE_PGREP_MISS_THRESHOLD","3", "Consecutive pgrep-misses before declaring bash tool stuck"],
    ["OPENCODE_COMPLETION_POLL_MS", "5000", "Watcher poll interval during sendPrompt"],
    ["OPENCODE_MONITOR_RESULT_CHARS","(hook)", "Monitor hook: max chars per tool-result snippet"],
    ["OPENCODE_MONITOR_HEARTBEAT_POLLS","(hook)", "Monitor hook: polls between heartbeat pings"],
    ["OPENCODE_COMPANION_DATA",     "(self-derived)", "Override for plugin data dir"],
    ["OPENCODE_SERVER_PASSWORD",    "(unset)", "HTTP Basic auth password"],
    ["OPENCODE_SERVER_USERNAME",    "opencode", "HTTP Basic auth username"],
  ];
  const envRows = envSpec.map(([name, dflt, desc]) => {
    const v = process.env[name];
    return {
      name,
      value: v != null ? v : dflt,
      source: v != null ? "env" : (dflt.startsWith("(") ? "default" : "default"),
      description: desc,
    };
  });

  const workspace = await resolveWorkspace();
  const sRoot = stateRoot(workspace);
  const cfg = readOpencodeConfig();
  const missing = missingPermissions(cfg.data);
  // CLI backends (agy, codex) have no server: report the capability check
  // instead of the opencode health endpoint. Opencode path below is untouched.
  const backend = resolveBackendName();
  const serverUrl = backend === "agy" ? "agy:cli" : backend === "codex" ? "codex:cli" : "http://127.0.0.1:4096";
  let serverReachable = false;
  if (isCliBackend(backend)) {
    serverReachable = await isServerRunning();
  } else {
    try {
      const r = await fetch(`${serverUrl}/global/health`, { signal: AbortSignal.timeout(2000) });
      serverReachable = r.ok;
    } catch {}
  }

  const out = {
    backend,
    env: envRows,
    workspace,
    stateRoot: sRoot,
    opencodeConfig: {
      path: cfg.path,
      exists: cfg.exists,
      permissionsOk: missing.length === 0,
      missing,
    },
    server: { url: serverUrl, reachable: serverReachable },
  };

  if (wantJson) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  console.log("## OpenCode Companion Config\n");
  console.log(`- Backend: ${backend} (OPENCODE_BACKEND)`);
  console.log(`- Workspace: ${workspace}`);
  console.log(`- State dir: ${sRoot}`);
  console.log(`- Config file: ${cfg.path} (${cfg.exists ? "exists" : "missing"}${missing.length ? ", missing: " + missing.join(",") : ", permissions OK"})`);
  console.log(`- Server: ${serverUrl} (${serverReachable ? "reachable" : "unreachable"})`);
  console.log("\n### Environment variables\n");
  for (const r of envRows) {
    const src = r.source === "env" ? "env" : "default";
    console.log(`- ${r.name} = ${r.value} [${src}] — ${r.description}`);
  }
}

/**
 * Try to parse a string as JSON, returning null on failure.
 * @param {string} text
 * @returns {object|null}
 */
function tryParseJson(text) {
  // Look for JSON in the text (may be wrapped in markdown code blocks)
  const jsonMatch = text.match(/```(?:json)?\s*\n([\s\S]*?)\n```/);
  const candidate = jsonMatch ? jsonMatch[1] : text;
  try {
    return JSON.parse(candidate.trim());
  } catch {
    return null;
  }
}
