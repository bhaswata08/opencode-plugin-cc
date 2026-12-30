// Idle kill of an agy run that was waiting on a background command: error text,
// the single automatic resume, and offering the killed run for a manual one.

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { __test } from "../plugins/opencode/scripts/lib/agy-runner.mjs";
import { sendWithIdleResume } from "../plugins/opencode/scripts/lib/idle-resume.mjs";
import { isTransportFailure } from "../plugins/opencode/scripts/lib/fallback.mjs";
import { loadState, upsertJob } from "../plugins/opencode/scripts/lib/state.mjs";
import { createTmpDir, cleanupTmpDir, setupTestEnv } from "./helpers.mjs";

const COMPANION = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..", "plugins", "opencode", "scripts", "opencode-companion.mjs",
);

// Stalls behind a live child on a fresh conversation. A resumed one answers,
// unless AGY_FAKE_STALL=always.
const FAKE_AGY = `#!/usr/bin/env bash
trap "exit 143" TERM
if [[ "$1" == "--version" ]]; then echo "9.9.9-test"; exit 0; fi
if [[ "$1" == "models" ]]; then printf 'model-a\\tModel A\\n'; exit 0; fi
printf '%s\\n' "$*" >> "$AGY_FAKE_LOG"
echo "RUN" >> "$AGY_FAKE_LOG.runs"
echo '{"event":"init","conversation_id":"conv-bg","init":{}}'
if [[ -n "$AGY_FAKE_STEP" ]]; then echo "$AGY_FAKE_STEP"; sleep 30 & wait $!; fi
if [[ " $* " != *" --conversation "* || "$AGY_FAKE_STALL" == "always" ]]; then
  >&2 echo "root agent idle; waiting up to 1h59m52s for 1 background task(s)"
  sleep 30 &
  wait $!
fi
echo '{"event":"result","result":{"conversation_id":"conv-bg","status":"SUCCESS","response":"RESUMED-OK"}}'
`;

const idleError = (extra = {}) =>
  Object.assign(new Error("agy run killed"), {
    agyStatus: "IDLE_TIMEOUT",
    backend: "agy",
    conversationId: "conv-bg",
    backgroundCommand: true,
    ...extra,
  });

describe("idle-timeout error message", () => {
  const base = { type: "IDLE_TIMEOUT", durationMs: 600_000, conversationId: "c1", stderr: "error: interrupted" };

  it("reports the real silent time, the extensions and the resume command", () => {
    const err = __test.makeTimeoutError({
      ...base,
      silentMs: 1_800_123,
      extensionsUsed: 2,
      maxExtensions: 2,
      resumeHint: 'task --resume-last --write "<follow-up>"',
    });
    // oco-tui reads the single word after "killed after".
    assert.match(err.message, /killed after 30m with no stream activity/);
    assert.match(err.message, /AGY_IDLE_TIMEOUT_MS=600000, 2 of 2 idle extensions used/);
    assert.match(err.message, /\[resume: task --resume-last --write "<follow-up>"\] \[stderr:/);
    assert.equal(isTransportFailure(err), false);
  });

  it("omits the resume command when there is no conversation to resume", () => {
    const err = __test.makeTimeoutError({ ...base, conversationId: null, resumeHint: "task --resume-last" });
    assert.doesNotMatch(err.message, /resume-last/);
  });
});

describe("sendWithIdleResume", () => {
  function fakeClient(...outcomes) {
    const calls = [];
    return {
      calls,
      sendPrompt: async (id, prompt, opts) => {
        calls.push({ id, prompt, opts });
        const o = outcomes.shift();
        if (o instanceof Error) throw o;
        return o;
      },
    };
  }

  it("continues the same conversation once and says the command was killed", async () => {
    const client = fakeClient(idleError(), "ok");
    const sessions = [];
    const res = await sendWithIdleResume(client, null, "do it", { write: true, model: "m" }, {
      onResume: (id) => sessions.push(id),
    });
    assert.equal(res, "ok");
    assert.deepEqual(client.calls.map((c) => c.id), [null, "conv-bg"]);
    assert.match(client.calls[1].prompt, /was killed/);
    assert.match(client.calls[1].prompt, /git status/);
    assert.equal(client.calls[1].opts.model, "m");
    assert.deepEqual(sessions, ["conv-bg"]);
  });

  it("does not resume a second time", async () => {
    const second = idleError();
    const client = fakeClient(idleError(), second, "never");
    await assert.rejects(() => sendWithIdleResume(client, null, "x", { write: true }), (e) => e === second);
    assert.equal(client.calls.length, 2);
  });

  for (const [name, err, opts] of [
    ["read-only runs", idleError(), { write: false }],
    ["silence with no command running", idleError({ backgroundCommand: false }), { write: true }],
    ["wall-clock kills", idleError({ agyStatus: "PRINT_TIMEOUT" }), { write: true }],
    ["a kill with no conversation id", idleError({ conversationId: undefined }), { write: true }],
    ["an expired job deadline", idleError(), { write: true, deadline: Date.now() - 1 }],
    ["codex", Object.assign(new Error("x"), { codexStatus: "IDLE_TIMEOUT", conversationId: "t" }), { write: true }],
  ]) {
    it(`leaves ${name} alone`, async () => {
      const client = fakeClient(err, "never");
      await assert.rejects(() => sendWithIdleResume(client, null, "x", opts), (e) => e === err);
      assert.equal(client.calls.length, 1);
    });
  }
});

describe("companion: idle kill behind a background command", () => {
  let tmp, work, env, log;

  beforeEach(() => {
    tmp = createTmpDir("idle-resume");
    setupTestEnv(tmp);
    work = path.join(tmp, "work");
    const home = path.join(tmp, "home");
    const settings = path.join(home, ".gemini", "antigravity-cli");
    fs.mkdirSync(work, { recursive: true });
    fs.mkdirSync(settings, { recursive: true });
    fs.writeFileSync(path.join(settings, "settings.json"), JSON.stringify({ permissions: { deny: ["command(sudo)"] } }));
    const bin = path.join(tmp, "agy");
    fs.writeFileSync(bin, FAKE_AGY, { mode: 0o755 });
    log = path.join(tmp, "agy.log");
    env = {
      ...process.env,
      HOME: home,
      AGY_BINARY: bin,
      AGY_FAKE_LOG: log,
      AGY_IDLE_TIMEOUT_MS: "400",
      AGY_MAX_IDLE_EXTENSIONS: "1",
      OPENCODE_COMPANION_SESSION_ID: "idle-sess",
    };
  });
  afterEach(() => cleanupTmpDir(tmp));

  const run = (args, extra = {}) =>
    spawnSync(process.execPath, [COMPANION, ...args], { cwd: work, env: { ...env, ...extra }, encoding: "utf8" });
  const runs = () => fs.readFileSync(`${log}.runs`, "utf8").trim().split("\n").length;
  const task = ["task", "--write", "--backend", "agy", "--review-rounds", "0", "do the build"];

  it("foreground write task resumes itself and completes", () => {
    const r = run(task);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /RESUMED-OK/);
    assert.equal(runs(), 2);
    assert.match(fs.readFileSync(log, "utf8"), /--conversation conv-bg/);
    const job = loadState(work).jobs[0];
    assert.equal(job.status, "completed");
    assert.match(fs.readFileSync(job.logFile, "utf8"), /resuming conversation conv-bg once/i);
  });

  it("background worker resumes itself and completes", () => {
    upsertJob(work, { id: "task-w1", type: "task", status: "queued" });
    const r = run([
      "task-worker", "--job-id", "task-w1", "--workspace", work, "--task-text", "do the build",
      "--agent", "build", "--write", "--backend", "agy", "--review-rounds", "0",
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(runs(), 2);
    assert.equal(loadState(work).jobs[0].status, "completed");
  });

  const step = (state) => JSON.stringify({
    event: "step_update",
    step_update: { conversation_id: "conv-bg", step_index: 3, state, step_type: "tool", tool_name: "run_command" },
  });

  it("resumes when the stream stopped at an unfinished command", () => {
    run(task, { AGY_FAKE_STEP: step("ACTIVE") });
    assert.equal(runs(), 2);
  });

  it("does not resume a stall with live children but no unfinished command", () => {
    // agy keeps helper processes alive, so live children prove nothing.
    const r = run(task, { AGY_FAKE_STEP: step("DONE") });
    assert.equal(r.status, 1);
    assert.equal(runs(), 1);
  });

  it("a second kill fails with the resume command, and the run is offered for resume", () => {
    const r = run(task, { AGY_FAKE_STALL: "always" });
    assert.equal(r.status, 1);
    assert.equal(runs(), 2);
    assert.match(r.stderr, /1 of 1 idle extensions used/);
    assert.match(r.stderr, /task --resume-last --agent build --write/);
    assert.match(r.stderr, /automatic resume already tried/);

    const c = JSON.parse(run(["task-resume-candidate", "--json"]).stdout);
    assert.equal(c.available, true);
    assert.equal(c.opencodeSessionId, "conv-bg");
    assert.equal(c.status, "failed");
    assert.equal(c.backend, "agy");
  });
});
