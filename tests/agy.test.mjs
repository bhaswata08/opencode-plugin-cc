// Tests for the agy (`antigravity CLI`) transport and backend selection.
// Style mirrors tests/process.test.mjs and tests/state.test.mjs:
// node:test + assert/strict, no external deps. Live `agy` calls are NOT
// made here; integration tests run against a fake `agy` shell script on
// PATH plus a fake HOME (auth token + settings).

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  agentToMode,
  msToGoDuration,
  buildPrintArgs,
  parseModelsOutput,
  parsePrintResult,
  withAgyPolicy,
  buildAgyPrompt,
  workspacePolicy,
  denyListPreflight,
  sandboxDecision,
  binaryUsesNixStore,
  AGY_TOOL_POLICY,
  AGY_BACKGROUND_RULE,
  AGY_SCOPED_ALLOWLIST,
  AGY_ALLOWLIST_DOC,
  createClient,
  getCapability,
  parseModelList,
  _resetAuthProbeCache,
  isServerRunning,
  ensureServer,
  connect,
  readAgySettings,
  DEFAULT_GEMINIIGNORE,
  ensureWorkspaceGeminiignore,
  waitForProcess,
  killWithEscalation,
  EXIT_DRAIN_GRACE_MS,
  runBinary,
  __test,
} from "../plugins/opencode/scripts/lib/agy-runner.mjs";
import {
  resolveBackendName,
  validateBackend,
  effectiveSessionId,
  createClient as backendCreateClient,
  connect as backendConnect,
} from "../plugins/opencode/scripts/lib/backend.mjs";
import { createClient as opencodeCreateClient } from "../plugins/opencode/scripts/lib/opencode-server.mjs";
import { autoHealJob } from "../plugins/opencode/scripts/lib/auto-heal.mjs";
import { loadState, upsertJob } from "../plugins/opencode/scripts/lib/state.mjs";
import { createTmpDir, cleanupTmpDir, setupTestEnv } from "./helpers.mjs";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const COMPANION_SCRIPT = path.join(TESTS_DIR, "..", "plugins", "opencode", "scripts", "opencode-companion.mjs");

// ---------------------------------------------------------------------------
// env save/restore
// ---------------------------------------------------------------------------

let savedEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
});

afterEach(() => {
  for (const k of Object.keys(process.env)) {
    if (!(k in savedEnv)) delete process.env[k];
  }
  Object.assign(process.env, savedEnv);
});

function setEnv(vars) {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

// ---------------------------------------------------------------------------
// pure units
// ---------------------------------------------------------------------------

describe("agy agentToMode", () => {
  it("maps plan to plan (read-only reviews)", () => {
    assert.equal(agentToMode("plan"), "plan");
  });

  it("maps build to accept-edits", () => {
    assert.equal(agentToMode("build"), "accept-edits");
  });

  it("omits the flag for missing or unknown agents", () => {
    assert.equal(agentToMode(undefined), undefined);
    assert.equal(agentToMode("rescue"), undefined);
  });

  it("forces plan mode when write is false regardless of agent", () => {
    assert.equal(agentToMode("coder", { write: false }), "plan");
    assert.equal(agentToMode("build", { write: false }), "plan");
    assert.equal(agentToMode(undefined, { write: false }), "plan");
    assert.equal(agentToMode("coder", { write: true }), "accept-edits");
    assert.equal(agentToMode("build", { write: true }), "accept-edits");
  });
});

describe("agy msToGoDuration", () => {
  it("converts ms to whole seconds", () => {
    assert.equal(msToGoDuration(61000), "61s");
    assert.equal(msToGoDuration(14_400_000), "14400s");
  });

  it("rounds up and floors at 1s", () => {
    assert.equal(msToGoDuration(1500), "2s");
    assert.equal(msToGoDuration(0), "1s");
  });
});

describe("agy buildPrintArgs", () => {
  it("places --print last with the prompt attached (flag-swallowing footgun)", () => {
    const args = buildPrintArgs("hello", { timeoutMs: 60000 });
    const printIdx = args.lastIndexOf("--print");
    assert.equal(printIdx, args.length - 2);
    assert.equal(args[args.length - 1], "hello");
  });

  it("puts --model and --output-format before --print", () => {
    const args = buildPrintArgs("hello", { model: "m-1", timeoutMs: 60000 });
    const printIdx = args.indexOf("--print");
    assert.ok(args.indexOf("--model") !== -1 && args.indexOf("--model") < printIdx);
    assert.ok(args.indexOf("--output-format") !== -1 && args.indexOf("--output-format") < printIdx);
  });

  it("maps agent plan to --mode plan", () => {
    const args = buildPrintArgs("hi", { agent: "plan", timeoutMs: 60000 });
    const i = args.indexOf("--mode");
    assert.ok(i !== -1);
    assert.equal(args[i + 1], "plan");
  });

  it("passes --sandbox only when asked, and before --print", () => {
    const off = buildPrintArgs("hi", { timeoutMs: 60000 });
    assert.equal(off.includes("--sandbox"), false);
    const on = buildPrintArgs("hi", { sandbox: true, timeoutMs: 60000 });
    const i = on.indexOf("--sandbox");
    assert.ok(i !== -1 && i < on.indexOf("--print"));
    assert.ok(on.includes("--dangerously-skip-permissions"));
  });

  it("omits --conversation for fresh sessions, adds it on resume", () => {
    const fresh = buildPrintArgs("hi", { timeoutMs: 60000 });
    assert.equal(fresh.includes("--conversation"), false);
    const resume = buildPrintArgs("hi", { conversationId: "conv-1", timeoutMs: 60000 });
    const i = resume.indexOf("--conversation");
    assert.ok(i !== -1 && i < resume.indexOf("--print"));
    assert.equal(resume[i + 1], "conv-1");
  });

  it("passes --json-schema and --effort through", () => {
    const args = buildPrintArgs("hi", {
      jsonSchema: '{"type":"object"}',
      effort: "low",
      timeoutMs: 60000,
    });
    assert.equal(args[args.indexOf("--json-schema") + 1], '{"type":"object"}');
    assert.equal(args[args.indexOf("--effort") + 1], "low");
  });

  it("honours AGY_PRINT_TIMEOUT_MS", () => {
    setEnv({ AGY_PRINT_TIMEOUT_MS: "61000", OPENCODE_PROMPT_TIMEOUT_MS: undefined });
    const args = buildPrintArgs("hi", {});
    assert.equal(args[args.indexOf("--print-timeout") + 1], "61s");
  });

  it("honours AGY_MODEL as the default model", () => {
    setEnv({ AGY_MODEL: "env-model" });
    const args = buildPrintArgs("hi", { timeoutMs: 60000 });
    assert.equal(args[args.indexOf("--model") + 1], "env-model");
  });
});

describe("agy parseModelsOutput", () => {
  it("parses tab-separated id/name rows", () => {
    const models = parseModelsOutput("model-a\tModel A\nmodel-b\tModel B\n");
    assert.deepEqual(models, [
      { id: "model-a", name: "Model A" },
      { id: "model-b", name: "Model B" },
    ]);
  });

  it("skips blanks and non-model lines", () => {
    const models = parseModelsOutput("\nFetching available models...\nmodel-a\tModel A\n");
    assert.deepEqual(models, [{ id: "model-a", name: "Model A" }]);
  });
});

describe("agy parsePrintResult", () => {
  it("parses a SUCCESS payload", () => {
    const data = parsePrintResult(
      '{"conversation_id":"c1","status":"SUCCESS","response":"hi\\n","duration_seconds":1.5,"num_turns":1,"usage":{}}',
    );
    assert.equal(data.conversation_id, "c1");
    assert.equal(data.status, "SUCCESS");
    assert.equal(data.response, "hi\n");
  });

  it("throws on empty, non-JSON, or status-less output", () => {
    assert.throws(() => parsePrintResult(""), /no output/);
    assert.throws(() => parsePrintResult("not json"), /not JSON/);
    assert.throws(() => parsePrintResult('{"response":"x"}'), /status/);
  });

  it("parses stream-json NDJSON payload extracting the terminal result event", () => {
    const ndjson = [
      '{"event":"init","conversation_id":"c-stream-1","init":{"cwd":"/workspace"}}',
      '{"event":"step_update","step_update":{"conversation_id":"c-stream-1","step_index":0,"state":"DONE","step_type":"user_input"}}',
      '{"event":"step_update","step_update":{"conversation_id":"c-stream-1","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"hello"}}',
      '{"event":"result","result":{"conversation_id":"c-stream-1","status":"SUCCESS","response":"hello\\n","duration_seconds":2.5,"num_turns":1,"usage":{"input_tokens":100,"output_tokens":20}}}',
    ].join("\n");
    const data = parsePrintResult(ndjson);
    assert.equal(data.conversation_id, "c-stream-1");
    assert.equal(data.status, "SUCCESS");
    assert.equal(data.response, "hello\n");
    assert.equal(data.duration_seconds, 2.5);
    assert.equal(data.usage?.input_tokens, 100);
  });
});

describe("agy policy and allow-list docs", () => {
  it("appends a one-command, no-chaining policy", () => {
    const full = withAgyPolicy("Do the thing.");
    assert.ok(full.startsWith("Do the thing."));
    assert.ok(full.includes("ONE shell command"));
    assert.ok(full.includes("&&"));
  });

  it("steers searches toward scoped rg rather than repo-wide Grep", () => {
    // agy's built-in Grep tool does not filter ignored folders like .venv.
    // Repo-wide searches hit internal deadlines and fail the whole session.
    // The policy directs models toward rg with a scoped path or glob instead.
    const full = withAgyPolicy("Find the bug.");
    assert.ok(full.includes("prefer the rg shell command over the Grep tool"));
    assert.ok(full.includes("never repo-wide"));
  });

  it("is idempotent", () => {
    assert.equal(withAgyPolicy(withAgyPolicy("x")), withAgyPolicy("x"));
  });

  it("workspacePolicy is empty with no directory, and idempotent with one", () => {
    assert.equal(workspacePolicy(undefined), "");
    assert.equal(withAgyPolicy("x"), `x\n\n${AGY_TOOL_POLICY}`);
    const withDir = withAgyPolicy("x", "/work/repo");
    assert.equal(withAgyPolicy(withDir, "/work/repo"), withDir);
  });

  it("P0: the workspace policy states the absolute directory and never says \"current working directory\"", () => {
    const full = withAgyPolicy("Do the thing.", "/work/repo");
    // The absolute path must be given explicitly, since relative paths in
    // file operations silently land in agy's scratch dir instead (P0 bug,
    // verified against the real binary).
    assert.ok(full.includes("/work/repo"));
    assert.match(full, /absolute path/i);
    // Verified: a prompt containing this exact phrase makes agy shell out to
    // pwd/readlink/ps to locate itself, all denied by the allow-list, which
    // fails the run. The policy text must never contain it.
    assert.ok(!full.toLowerCase().includes("current working directory"));
    assert.ok(!/\bpwd\b/.test(full));
  });

  it("the workspace policy also pins the working directory for shell commands", () => {
    // Verified against agy 1.1.19: `pwd` run from a prompt that does not name
    // the workspace returns the HOME directory, not the directory the runner
    // spawned agy in. Naming it in the prompt fixes it. Without this the file
    // writes land correctly while `npm test` runs in the wrong repository.
    const full = withAgyPolicy("Do the thing.", "/work/repo");
    assert.match(full, /shell command must also run/i);
    assert.match(full, /working directory/i);
    // The instruction is useless unless it carries the path.
    const afterCwdMention = full.slice(full.search(/shell command must also run/i));
    assert.ok(afterCwdMention.includes("/work/repo"));
  });

  it("ships a scoped allow-list and documents that deny is the floor", () => {
    assert.ok(AGY_SCOPED_ALLOWLIST.length > 0);
    for (const rule of AGY_SCOPED_ALLOWLIST) {
      assert.ok(rule.startsWith("command("), rule);
    }
    assert.ok(!AGY_SCOPED_ALLOWLIST.includes("--dangerously-skip-permissions"));
    assert.match(AGY_ALLOWLIST_DOC, /permissions\.deny is the only floor/);
    assert.ok(AGY_TOOL_POLICY.length > 0);
  });

  it("AGY_TOOL_POLICY requires absolute paths for write_to_file", () => {
    assert.match(AGY_TOOL_POLICY, /always pass an absolute path to write_to_file/);
    assert.match(AGY_TOOL_POLICY, /relative path is rejected before the write is attempted/);
    assert.match(AGY_TOOL_POLICY, /rejection wording misleadingly names an artifacts directory/);
  });

  it("passes --dangerously-skip-permissions but never --sandbox", () => {
    const args = buildPrintArgs("do it");
    assert.ok(args.includes("--dangerously-skip-permissions"));
    // With the skip flag set, a sandbox that fails to start is auto-approved
    // as a bypass and the command runs unsandboxed. Without the flag agy
    // fails closed. Verified against agy 1.1.19, where the sandbox server does
    // not start at all on this machine. The two must not ship together until
    // a startup check can gate them.
    assert.ok(!args.includes("--sandbox"));
    // --print must stay last: it swallows the next token as its prompt.
    assert.equal(args[args.length - 2], "--print");
  });

  it("denyListPreflight refuses to launch without a floor", () => {
    // No settings at all.
    assert.match(
      denyListPreflight({ exists: false, deny: [], path: "/nowhere/settings.json" }) ?? "",
      /Refusing to run/,
    );
    // Settings present but no deny rules: the dangerous case, because the
    // skip-permissions flag then permits everything.
    const empty = denyListPreflight({ exists: true, deny: [], path: "/s.json" });
    assert.match(empty ?? "", /no permissions\.deny rules/);
    // A real deny list is the only thing that makes launching safe.
    assert.equal(denyListPreflight({ exists: true, deny: ["command(sudo)"], path: "/s.json" }), null);
  });

});

describe("workspace .geminiignore management", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTmpDir("agy-geminiignore");
  });

  afterEach(() => {
    cleanupTmpDir(tmpDir);
  });

  it("creates .geminiignore with default set when absent", () => {
    // Heavy directories like .venv cause agy Grep to hit deadline timeouts.
    // The runner ensures a root .geminiignore exists before executing prompts.
    const target = path.join(tmpDir, ".geminiignore");
    assert.equal(fs.existsSync(target), false);
    const created = ensureWorkspaceGeminiignore(tmpDir);
    assert.equal(created, true);
    assert.equal(fs.existsSync(target), true);
    const content = fs.readFileSync(target, "utf8");
    assert.equal(content, `${DEFAULT_GEMINIIGNORE.join("\n")}\n`);
  });

  it("leaves an existing .geminiignore untouched", () => {
    // User configuration must win over defaults. Modifying or merging user
    // ignore rules can corrupt custom setups, which is worse than the bug.
    const target = path.join(tmpDir, ".geminiignore");
    const userRules = ".custom-env/\nbuild-output/\n";
    fs.writeFileSync(target, userRules, "utf8");
    const created = ensureWorkspaceGeminiignore(tmpDir);
    assert.equal(created, false);
    assert.equal(fs.readFileSync(target, "utf8"), userRules);
  });

  it("ships a default set containing .venv/, node_modules/, and .git/", () => {
    // These heavy trees represent common paths that Grep should avoid walking.
    assert.ok(DEFAULT_GEMINIIGNORE.includes(".venv/"));
    assert.ok(DEFAULT_GEMINIIGNORE.includes("node_modules/"));
    assert.ok(DEFAULT_GEMINIIGNORE.includes(".git/"));
  });

  it("gracefully handles invalid or missing workspace directory paths", () => {
    assert.equal(ensureWorkspaceGeminiignore(undefined), false);
    assert.equal(ensureWorkspaceGeminiignore(""), false);
    assert.equal(ensureWorkspaceGeminiignore(path.join(tmpDir, "does-not-exist")), false);
  });

  it("createSession ensures .geminiignore is created when absent", async () => {
    const target = path.join(tmpDir, ".geminiignore");
    assert.equal(fs.existsSync(target), false);
    const client = createClient({ directory: tmpDir });
    await client.createSession({ title: "Session title" });
    assert.equal(fs.existsSync(target), true);
    assert.equal(fs.readFileSync(target, "utf8"), `${DEFAULT_GEMINIIGNORE.join("\n")}\n`);
  });

  it("createSession leaves existing .geminiignore untouched", async () => {
    const target = path.join(tmpDir, ".geminiignore");
    const userRules = "dist/\n";
    fs.writeFileSync(target, userRules, "utf8");
    const client = createClient({ directory: tmpDir });
    await client.createSession({ title: "Session title" });
    assert.equal(fs.readFileSync(target, "utf8"), userRules);
  });
});

describe("backend selection", () => {
  it("defaults to opencode", () => {
    setEnv({ OPENCODE_BACKEND: undefined });
    assert.equal(resolveBackendName(), "opencode");
  });

  it("selects agy, case-insensitively", () => {
    setEnv({ OPENCODE_BACKEND: "agy" });
    assert.equal(resolveBackendName(), "agy");
    setEnv({ OPENCODE_BACKEND: "AGY" });
    assert.equal(resolveBackendName(), "agy");
  });

  it("throws on unknown values", () => {
    setEnv({ OPENCODE_BACKEND: "bogus" });
    assert.throws(() => resolveBackendName(), /Unknown OPENCODE_BACKEND/);
  });

  it("dispatches createClient per backend", async () => {
    setEnv({ OPENCODE_BACKEND: "agy" });
    const agyClient = backendCreateClient({ directory: "/tmp" });
    assert.equal(agyClient.backend, "agy");
    setEnv({ OPENCODE_BACKEND: "opencode" });
    const ocClient = backendCreateClient("http://127.0.0.1:4096");
    assert.equal(typeof ocClient.sendPrompt, "function");
    assert.equal(ocClient.backend, undefined);
  });

  it("validates backend names and throws on invalid values", () => {
    assert.equal(validateBackend("agy"), "agy");
    assert.equal(validateBackend("OPENCODE"), "opencode");
    assert.equal(validateBackend(undefined), undefined);
    assert.throws(
      () => validateBackend("unknown", "--backend"),
      /Unknown --backend="unknown" \(expected "opencode" or "agy" or "codex"\)/,
    );
  });

  it("connect dispatches per explicit backend option", async () => {
    const agyConn = await backendConnect({ cwd: "/tmp", backend: "agy" });
    assert.equal(agyConn.backend, "agy");
  });
});

describe("effectiveSessionId", () => {
  let tmpDir;
  const workspace = "/test/agy-workspace";

  beforeEach(() => {
    tmpDir = createTmpDir();
    setupTestEnv(tmpDir);
  });

  afterEach(() => {
    cleanupTmpDir(tmpDir);
  });

  it("is a no-op for opencode-shaped responses", () => {
    upsertJob(workspace, { id: "j1", status: "running", opencodeSessionId: "sess-1" });
    const out = effectiveSessionId(workspace, "j1", "sess-1", { info: {}, parts: [] });
    assert.equal(out, "sess-1");
    assert.equal(loadState(workspace).jobs[0].opencodeSessionId, "sess-1");
  });

  it("persists a newly learned agy conversation_id", () => {
    upsertJob(workspace, { id: "j2", status: "running", opencodeSessionId: null });
    const out = effectiveSessionId(workspace, "j2", null, { agy: { conversation_id: "conv-9" } });
    assert.equal(out, "conv-9");
    assert.equal(loadState(workspace).jobs[0].opencodeSessionId, "conv-9");
  });

  it("keeps a known id unchanged", () => {
    const out = effectiveSessionId(workspace, "j3", "conv-9", { agy: { conversation_id: "conv-9" } });
    assert.equal(out, "conv-9");
  });
});

describe("autoHealJob (CLI backends without opencodeSessionId)", () => {
  let tmpDir;
  const workspace = "/test/agy-heal";

  beforeEach(() => {
    tmpDir = createTmpDir();
    setupTestEnv(tmpDir);
  });

  afterEach(() => {
    cleanupTmpDir(tmpDir);
  });

  it("skips when the worker is still alive even with null opencodeSessionId", async () => {
    const job = { id: "alive-1", backend: "agy", opencodeSessionId: null, status: "running", pid: process.pid };
    const r = await autoHealJob(workspace, job);
    assert.equal(r.action, "skip");
  });

  it("fails a dead worker with a stale timestamp and null opencodeSessionId", async () => {
    const job = {
      id: "dead-1",
      backend: "agy",
      opencodeSessionId: null,
      status: "running",
      pid: 2_000_000_001,
      updatedAt: new Date(Date.now() - 600_000).toISOString(),
    };
    upsertJob(workspace, { ...job });
    const r = await autoHealJob(workspace, job);
    assert.equal(r.action, "healed-failed");
    assert.match(r.details.errorMessage, /agy backend/);
    assert.doesNotMatch(r.details.errorMessage, /answer was saved/);
    assert.equal(loadState(workspace).jobs[0].status, "failed");
  });

  it("respects fresh log activity before failing a dead CLI worker", async () => {
    const logFile = path.join(tmpDir, "fresh.log");
    fs.writeFileSync(logFile, "recent output\n", "utf8");
    const job = {
      id: "fresh-log-1",
      backend: "codex",
      opencodeSessionId: null,
      status: "running",
      pid: 2_000_000_001,
      logFile,
      updatedAt: new Date(Date.now() - 600_000).toISOString(),
    };
    const r = await autoHealJob(workspace, job);
    assert.equal(r.action, "skip");
    assert.match(r.reason, /idle/);
  });

  it("says the answer was kept when the worker died in the review loop", async () => {
    const job = {
      id: "dead-loop",
      backend: "agy",
      opencodeSessionId: null,
      status: "running",
      phase: "reviewing",
      agentOutput: "version is 2.4.1",
      pid: 2_000_000_001,
      updatedAt: new Date(Date.now() - 600_000).toISOString(),
    };
    upsertJob(workspace, { ...job });
    const r = await autoHealJob(workspace, job);
    assert.equal(r.action, "healed-failed");
    assert.match(r.details.errorMessage, /during the review loop.*answer was saved/);
    assert.equal(loadState(workspace).jobs[0].agentOutput, "version is 2.4.1");
  });

  it("dry-run reports without writing", async () => {
    const job = {
      id: "dead-2",
      backend: "agy",
      opencodeSessionId: null,
      status: "running",
      pid: 2_000_000_001,
      updatedAt: new Date(Date.now() - 600_000).toISOString(),
    };
    const r = await autoHealJob(workspace, job, { dryRun: true });
    assert.equal(r.action, "would-fail");
    assert.equal(loadState(workspace).jobs.length, 0);
  });
});

// ---------------------------------------------------------------------------
// fake-agy integration
// ---------------------------------------------------------------------------

const FAKE_SCRIPT = `#!/usr/bin/env bash
trap "exit 143" TERM
echo "$@" >> "$AGY_FAKE_LOG"
ALL_ARGS=" $* "
has_flag() { [[ "$ALL_ARGS" == *" $1 "* ]]; }
if has_flag "--version"; then echo "9.9.9-test"; exit 0; fi
if [[ "$1" == "models" ]]; then
  if [[ "$AGY_FAKE_MODELS" == "fail" ]]; then echo "not logged in" >&2; exit 1; fi
  if [[ "$AGY_FAKE_MODELS" == "empty" ]]; then echo "Fetching available models..."; exit 0; fi
  printf 'Fetching available models...\\nmodel-a\\tModel A\\nmodel-b\\tModel B\\n'; exit 0
fi
CONV=""; PROMPT=""; PREV=""
for a in "$@"; do
  if [[ "$PREV" == "--conversation" ]]; then CONV="$a"; fi
  if [[ "$PREV" == "--print" ]]; then PROMPT="$a"; fi
  PREV="$a"
done
CID="\${CONV:-fresh-conv-123}"
if has_flag "stream-json"; then
  if [[ "$PROMPT" == *"MAKE-ERROR"* ]]; then
    echo "{\\"event\\":\\"init\\",\\"conversation_id\\":\\"conv-err-1\\",\\"init\\":{}}"
    echo "{\\"event\\":\\"result\\",\\"result\\":{\\"conversation_id\\":\\"conv-err-1\\",\\"status\\":\\"ERROR\\",\\"response\\":\\"\\",\\"error\\":\\"boom\\"}}"; exit 0
  fi
  if [[ "$PROMPT" == *"MAKE-CANCELED"* ]]; then
    echo "{\\"event\\":\\"init\\",\\"conversation_id\\":\\"conv-can-1\\",\\"init\\":{}}"
    echo "{\\"event\\":\\"result\\",\\"result\\":{\\"conversation_id\\":\\"conv-can-1\\",\\"status\\":\\"CANCELED\\",\\"response\\":\\"\\"}}"; exit 0
  fi
  if [[ "$PROMPT" == *"MAKE-NONZERO-JSON"* ]]; then
    # Non-zero exit but a valid JSON body still on stdout - must NOT be
    # treated as "exited with no output"; the status field decides.
    echo "{\\"event\\":\\"init\\",\\"conversation_id\\":\\"conv-nz-1\\",\\"init\\":{}}"
    echo "{\\"event\\":\\"result\\",\\"result\\":{\\"conversation_id\\":\\"conv-nz-1\\",\\"status\\":\\"ERROR\\",\\"response\\":\\"\\",\\"error\\":\\"boom-nz\\"}}"; exit 3
  fi
  if [[ "$PROMPT" == *"MAKE-RECORDED-PAYLOAD"* ]]; then
    echo '{"event":"init","conversation_id":"b1b8bb65-394f-47ab-8ba2-9d6953511132","init":{}}'
    echo '{"event":"result","result":{"conversation_id":"b1b8bb65-394f-47ab-8ba2-9d6953511132","status":"ERROR","response":"### A) ... Result: Success ...\\n### C) ... Result: Error ...","error":"declaring permissions: cortex tool write_to_file: convert tool call for permissions: model output error: invalid tool call error (invalid_args) ./probe_c_delete_me.py must be an absolute path: path is not absolute","duration_seconds":14.45,"num_turns":1}}'; exit 0
  fi
  if [[ "$PROMPT" == *"MAKE-TOOL"* ]]; then
    echo "{\\"event\\":\\"init\\",\\"conversation_id\\":\\"$CID\\",\\"init\\":{\\"cwd\\":\\"/workspace\\"}}"
    echo "{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"conversation_id\\":\\"$CID\\",\\"step_index\\":1,\\"state\\":\\"ACTIVE\\",\\"step_type\\":\\"tool\\",\\"tool_name\\":\\"run_command\\",\\"tool_info\\":{\\"name\\":\\"run_command\\",\\"parameters\\":{\\"CommandLine\\":\\"git status\\"}}}}"
    echo "{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"conversation_id\\":\\"$CID\\",\\"step_index\\":1,\\"state\\":\\"DONE\\",\\"step_type\\":\\"tool\\",\\"tool_name\\":\\"run_command\\",\\"duration_seconds\\":0.05,\\"tool_info\\":{\\"name\\":\\"run_command\\",\\"parameters\\":{\\"CommandLine\\":\\"git status\\"},\\"output\\":\\"clean\\"}}}"
    echo "{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"conversation_id\\":\\"$CID\\",\\"step_index\\":2,\\"state\\":\\"ACTIVE\\",\\"step_type\\":\\"agent_response\\",\\"text_delta\\":\\"FAKE-TOOL-RESPONSE\\"}}"
    echo "{\\"event\\":\\"result\\",\\"result\\":{\\"conversation_id\\":\\"$CID\\",\\"status\\":\\"SUCCESS\\",\\"response\\":\\"FAKE-TOOL-RESPONSE\\",\\"duration_seconds\\":0.1,\\"num_turns\\":1,\\"usage\\":{}}}"
    exit 0
  fi
  if [[ "$PROMPT" == *"MAKE-IDLE-SILENT"* ]]; then
    echo "{\\"event\\":\\"init\\",\\"conversation_id\\":\\"$CID\\",\\"init\\":{\\"cwd\\":\\"/workspace\\"}}"
    echo "{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"conversation_id\\":\\"$CID\\",\\"step_index\\":1,\\"state\\":\\"ACTIVE\\",\\"step_type\\":\\"agent_response\\",\\"text_delta\\":\\"starting\\"}}"
    exec sleep 30
  fi
  if [[ "$PROMPT" == *"MAKE-CHILD-SLEEP"* ]]; then
    echo "{\\"event\\":\\"init\\",\\"conversation_id\\":\\"$CID\\",\\"init\\":{\\"cwd\\":\\"/workspace\\"}}"
    sleep 0.12 &
    wait $!
    echo "{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"conversation_id\\":\\"$CID\\",\\"step_index\\":1,\\"state\\":\\"ACTIVE\\",\\"step_type\\":\\"agent_response\\",\\"text_delta\\":\\"done-child\\"}}"
    echo "{\\"event\\":\\"result\\",\\"result\\":{\\"conversation_id\\":\\"$CID\\",\\"status\\":\\"SUCCESS\\",\\"response\\":\\"done-child\\",\\"duration_seconds\\":0.15,\\"num_turns\\":1,\\"usage\\":{}}}"
    exit 0
  fi
  if [[ "$PROMPT" == *"MAKE-TWO-SLOW-CHILDREN"* ]]; then
    echo "{\\"event\\":\\"init\\",\\"conversation_id\\":\\"$CID\\",\\"init\\":{\\"cwd\\":\\"/workspace\\"}}"
    for i in 1 2; do
      sleep 0.25 &
      wait $!
      echo "{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"conversation_id\\":\\"$CID\\",\\"step_index\\":$i,\\"state\\":\\"DONE\\",\\"step_type\\":\\"tool\\",\\"tool_name\\":\\"run_command\\"}}"
    done
    echo "{\\"event\\":\\"result\\",\\"result\\":{\\"conversation_id\\":\\"$CID\\",\\"status\\":\\"SUCCESS\\",\\"response\\":\\"both-done\\",\\"duration_seconds\\":0.2,\\"num_turns\\":1,\\"usage\\":{}}}"
    exit 0
  fi
  if [[ "$PROMPT" == *"MAKE-STREAM-ACTIVE"* ]]; then
    echo "{\\"event\\":\\"init\\",\\"conversation_id\\":\\"$CID\\",\\"init\\":{\\"cwd\\":\\"/workspace\\"}}"
    for i in 1 2 3 4; do
      sleep 0.03
      echo "{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"conversation_id\\":\\"$CID\\",\\"step_index\\":$i,\\"state\\":\\"ACTIVE\\",\\"step_type\\":\\"agent_response\\",\\"text_delta\\":\\"chunk-$i\\"}}"
    done
    echo "{\\"event\\":\\"result\\",\\"result\\":{\\"conversation_id\\":\\"$CID\\",\\"status\\":\\"SUCCESS\\",\\"response\\":\\"all-chunks-done\\",\\"duration_seconds\\":0.15,\\"num_turns\\":1,\\"usage\\":{}}}"
    exit 0
  fi
  if [[ "$PROMPT" == *"MAKE-WALLCLOCK-STDOUT"* ]]; then
    echo "{\\"event\\":\\"init\\",\\"conversation_id\\":\\"$CID\\",\\"init\\":{\\"cwd\\":\\"/workspace\\"}}"
    echo "{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"conversation_id\\":\\"$CID\\",\\"step_index\\":1,\\"state\\":\\"ACTIVE\\",\\"step_type\\":\\"agent_response\\",\\"text_delta\\":\\"some-output\\"}}"
    echo "{\\"event\\":\\"result\\",\\"result\\":{\\"conversation_id\\":\\"$CID\\",\\"status\\":\\"SUCCESS\\",\\"response\\":\\"early-partial\\",\\"duration_seconds\\":0.05,\\"num_turns\\":1,\\"usage\\":{}}}"
    exec sleep 30
  fi
  if [[ "$PROMPT" == *"MAKE-AGY-INTERRUPTED"* ]]; then
    echo "{\\"event\\":\\"init\\",\\"conversation_id\\":\\"$CID\\",\\"init\\":{\\"cwd\\":\\"/workspace\\"}}"
    sleep 0.08
    >&2 echo "error: interrupted"
    echo "{\"event\":\"result\",\"result\":{\"conversation_id\":\"$CID\",\"status\":\"ERROR\",\"response\":\"\",\"error\":\"interrupted\",\"duration_seconds\":0.08,\"num_turns\":1}}"
    exit 0
  fi
  if [[ "$PROMPT" == *"MAKE-SLEEP"* ]]; then
    if [[ -n "$AGY_FAKE_PIDFILE" ]]; then echo $$ > "$AGY_FAKE_PIDFILE"; fi
    # exec so SIGTERM lands directly on sleep (a trapped bash would wait it out).
    exec sleep 30
  fi
  echo "{\\"event\\":\\"init\\",\\"conversation_id\\":\\"$CID\\",\\"init\\":{\\"cwd\\":\\"/workspace\\"}}"
  echo "{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"conversation_id\\":\\"$CID\\",\\"step_index\\":0,\\"state\\":\\"DONE\\",\\"step_type\\":\\"user_input\\"}}"
  echo "{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"conversation_id\\":\\"$CID\\",\\"step_index\\":1,\\"state\\":\\"ACTIVE\\",\\"step_type\\":\\"agent_response\\",\\"text_delta\\":\\"FAKE-RESPONSE\\"}}"
  echo "{\\"event\\":\\"result\\",\\"result\\":{\\"conversation_id\\":\\"$CID\\",\\"status\\":\\"SUCCESS\\",\\"response\\":\\"FAKE-RESPONSE\\",\\"duration_seconds\\":0.1,\\"num_turns\\":1,\\"usage\\":{}}}"
  exit 0
fi
if [[ "$PROMPT" == *"MAKE-ERROR"* ]]; then
  echo '{"conversation_id":"conv-err-1","status":"ERROR","response":"","error":"boom"}'; exit 0
fi
if [[ "$PROMPT" == *"MAKE-CANCELED"* ]]; then
  echo '{"conversation_id":"conv-can-1","status":"CANCELED","response":""}'; exit 0
fi
if [[ "$PROMPT" == *"MAKE-NONZERO-JSON"* ]]; then
  # Non-zero exit but a valid JSON body still on stdout - must NOT be
  # treated as "exited with no output"; the status field decides.
  echo '{"conversation_id":"conv-nz-1","status":"ERROR","response":"","error":"boom-nz"}'; exit 3
fi
if [[ "$PROMPT" == *"MAKE-RECORDED-PAYLOAD"* ]]; then
  echo '{"conversation_id":"b1b8bb65-394f-47ab-8ba2-9d6953511132","status":"ERROR","response":"### A) ... Result: Success ...\\n### C) ... Result: Error ...","error":"declaring permissions: cortex tool write_to_file: convert tool call for permissions: model output error: invalid tool call error (invalid_args) ./probe_c_delete_me.py must be an absolute path: path is not absolute","duration_seconds":14.45,"num_turns":1}'; exit 0
fi
if [[ "$PROMPT" == *"MAKE-SLEEP"* ]]; then
  if [[ -n "$AGY_FAKE_PIDFILE" ]]; then echo $$ > "$AGY_FAKE_PIDFILE"; fi
  # exec so SIGTERM lands directly on sleep (a trapped bash would wait it out).
  exec sleep 30
fi
echo "{\\"conversation_id\\":\\"$CID\\",\\"status\\":\\"SUCCESS\\",\\"response\\":\\"FAKE-RESPONSE\\",\\"duration_seconds\\":0.1,\\"num_turns\\":1,\\"usage\\":{}}"
exit 0
`;

describe("agy client against fake binary", () => {
  let tmpDir;
  let fakeHome;
  let fakeBin;
  let fakeLog;
  let fakePidFile;

  beforeEach(() => {
    tmpDir = createTmpDir("agy-fake");
    setupTestEnv(tmpDir);
    fakeHome = path.join(tmpDir, "home");
    fakeBin = path.join(tmpDir, "bin");
    fs.mkdirSync(path.join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      "fake-token",
      "utf8",
    );
    // sendPrompt refuses to launch without a deny list, since it passes
    // --dangerously-skip-permissions. Give the fake home a minimal one so the
    // transport tests exercise the transport rather than the preflight; the
    // preflight has its own tests below.
    fs.writeFileSync(
      path.join(fakeHome, ".gemini", "antigravity-cli", "settings.json"),
      JSON.stringify({ permissions: { allow: ["command(ls)"], deny: ["command(sudo)"] } }),
      "utf8",
    );
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, "agy"), FAKE_SCRIPT, { mode: 0o755 });
    fakeLog = path.join(tmpDir, "agy-args.log");
    fakePidFile = path.join(tmpDir, "agy-sleep.pid");
    setEnv({
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
      HOME: fakeHome,
      AGY_FAKE_LOG: fakeLog,
      AGY_FAKE_PIDFILE: fakePidFile,
      AGY_PRINT_TIMEOUT_MS: undefined,
      OPENCODE_PROMPT_TIMEOUT_MS: undefined,
      AGY_IDLE_TIMEOUT_MS: undefined,
      AGY_MAX_IDLE_EXTENSIONS: undefined,
      OPENCODE_IDLE_TIMEOUT_MS: undefined,
      OPENCODE_MAX_IDLE_EXTENSIONS: undefined,
      AGY_MODEL: undefined,
      AGY_EFFORT: undefined,
      AGY_FAKE_MODELS: undefined,
    });
    _resetAuthProbeCache();
  });

  afterEach(() => {
    cleanupTmpDir(tmpDir);
  });

  const loggedArgs = () => fs.readFileSync(fakeLog, "utf8");
  const removeToken = () =>
    fs.rmSync(path.join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"));

  it("capability check passes with fake binary + token", async () => {
    const cap = await getCapability();
    assert.equal(cap.ok, true);
    assert.equal(cap.version, "9.9.9-test");
    assert.equal(cap.authPresent, true);
    assert.equal(await isServerRunning(), true);
  });

  it("capability with a token file does not probe agy models", async () => {
    await getCapability();
    assert.doesNotMatch(loggedArgs(), /^models/m);
  });

  it("capability passes on keyring login when the token file is missing", async () => {
    // agy 1.5.x stores its login in the system keyring, not a file.
    removeToken();
    const cap = await getCapability();
    assert.equal(cap.ok, true);
    assert.equal(cap.authPresent, true);
    assert.equal(await isServerRunning(), true);
    // The positive probe is cached: one `agy models` call for both checks.
    assert.equal(loggedArgs().match(/^models/gm).length, 1);
  });

  it("capability fails without a token when agy models fails", async () => {
    removeToken();
    setEnv({ AGY_FAKE_MODELS: "fail" });
    const cap = await getCapability();
    assert.equal(cap.ok, false);
    assert.equal(cap.authPresent, false);
    assert.equal(await isServerRunning(), false);
    await assert.rejects(() => ensureServer(), /not logged in/);
  });

  it("capability fails without a token when agy models lists nothing", async () => {
    removeToken();
    setEnv({ AGY_FAKE_MODELS: "empty" });
    const cap = await getCapability();
    assert.equal(cap.ok, false);
    assert.equal(cap.authPresent, false);
  });

  it("parseModelList keeps only tab-separated model lines", () => {
    assert.deepEqual(
      parseModelList("Fetching available models...\nmodel-a\tModel A\n\nmodel-b\tModel B\n"),
      ["model-a", "model-b"],
    );
    assert.deepEqual(parseModelList(""), []);
  });

  it("ensureServer/connect return the cli pseudo-url", async () => {
    const s = await ensureServer();
    assert.equal(s.url, "agy:cli");
    const c = await connect({ cwd: "/tmp" });
    assert.equal(c.serverInfo.url, "agy:cli");
    assert.equal(c.backend, "agy");
  });

  it("createSession is a no-op returning null id", async () => {
    const client = createClient({ directory: "/tmp" });
    const sess = await client.createSession({ title: "x" });
    assert.equal(sess.id, null);
  });

  it("sendPrompt returns opencode-shaped text plus agy metadata", async () => {
    const client = createClient({ directory: "/tmp" });
    const res = await client.sendPrompt(null, "hello-dire", {});
    assert.equal(res.parts[0].type, "text");
    assert.equal(res.parts[0].text, "FAKE-RESPONSE");
    assert.equal(res.info.role, "assistant");
    assert.equal(res.agy.conversation_id, "fresh-conv-123");
    assert.equal(res.agy.status, "SUCCESS");
  });

  it("sendPrompt forwards stream-json events to onProgress", async () => {
    const client = createClient({ directory: "/tmp" });
    const events = [];
    const res = await client.sendPrompt(null, "MAKE-TOOL please", {
      onProgress: (line) => events.push(line),
    });
    assert.equal(res.agy.status, "SUCCESS");
    assert.equal(res.parts[0].text, "FAKE-TOOL-RESPONSE");
    assert.ok(events.length >= 3);
    assert.ok(events.some((e) => e.includes("session started")));
    assert.ok(events.some((e) => e.includes("tool: run_command (git status)")));
    assert.ok(events.some((e) => e.includes("tool: run_command completed (0.05s)")));
    assert.ok(events.some((e) => e.includes("agent responding")));
  });

  it("sendPrompt sends the background-command rule on fresh and resumed write runs only", async () => {
    const client = createClient({ directory: "/tmp" });
    const count = () => loggedArgs().split(AGY_BACKGROUND_RULE).length - 1;
    await client.sendPrompt(null, "look", { write: false });
    assert.equal(count(), 0);
    await client.sendPrompt(null, "edit", { write: true });
    assert.equal(count(), 1);
    await client.sendPrompt("conv-resume-7", "edit more", { write: true });
    assert.equal(count(), 2);
  });

  it("sendPrompt resumes via --conversation when a session id is given", async () => {
    const client = createClient({ directory: "/tmp" });
    const res = await client.sendPrompt("conv-resume-7", "again", {});
    assert.equal(res.agy.conversation_id, "conv-resume-7");
    assert.ok(loggedArgs().includes("--conversation"));
    assert.ok(loggedArgs().includes("conv-resume-7"));
  });

  it("sendPrompt throws an actionable error on ERROR status", async () => {
    const client = createClient({ directory: "/tmp" });
    const err = await client.sendPrompt(null, "MAKE-ERROR please", {}).then(
      () => { throw new Error("should have thrown"); },
      (e) => e,
    );
    assert.match(err.message, /ERROR/);
    assert.match(err.message, /boom/);
    assert.match(err.message, /conv-err-1/);
  });

  it("sendPrompt treats a non-zero exit WITH a valid JSON body as a parseable result, not \"no output\"", async () => {
    // The fake binary always exits 0 on print runs elsewhere in this file, so
    // the `exitCode !== 0 && !stdout.trim()` branch never runs the "has
    // stdout" side. Real agy can exit non-zero while still printing a JSON
    // body (e.g. status ERROR); that must fall through to parsePrintResult
    // and toFailure, not be swallowed as an opaque "exited N with no output".
    const client = createClient({ directory: "/tmp" });
    const err = await client.sendPrompt(null, "MAKE-NONZERO-JSON please", {}).then(
      () => { throw new Error("should have thrown"); },
      (e) => e,
    );
    assert.match(err.message, /ERROR/);
    assert.match(err.message, /boom-nz/);
    assert.equal(err.conversationId, "conv-nz-1");
    assert.notEqual(err.agyStatus, "EXIT_NONZERO");
  });

  it("sendPrompt treats status ERROR with non-empty response as completed with warning", async () => {
    const client = createClient({ directory: "/tmp" });
    const res = await client.sendPrompt(null, "MAKE-RECORDED-PAYLOAD please", {});
    assert.equal(res.agy.status, "ERROR");
    assert.equal(res.agy.conversation_id, "b1b8bb65-394f-47ab-8ba2-9d6953511132");
    assert.match(res.parts[0].text, /Result: Success/);
    assert.match(res.parts[0].text, /Result: Error/);
    assert.match(res.warning, /must be an absolute path: path is not absolute/);
    assert.equal(res.agy.warning, res.warning);
  });

  it("sendPrompt flags CANCELED as a likely permission denial", async () => {
    const client = createClient({ directory: "/tmp" });
    const err = await client.sendPrompt(null, "MAKE-CANCELED please", {}).then(
      () => { throw new Error("should have thrown"); },
      (e) => e,
    );
    assert.equal(err.deniedLikely, true);
    assert.match(err.message, /permissions\.allow/);
  });

  it("client-side timeout kills a hung child with PRINT_TIMEOUT", async () => {
    const client = createClient({ directory: "/tmp" });
    const err = await client.sendPrompt(null, "MAKE-SLEEP please", { timeoutMs: 400 }).then(
      () => { throw new Error("should have thrown"); },
      (e) => e,
    );
    assert.equal(err.agyStatus, "PRINT_TIMEOUT");
    assert.match(err.message, /AGY_PRINT_TIMEOUT_MS=400/);
    assert.match(err.message, /wall-clock cap/);
  });

  it("(a) idle watchdog kills process that goes silent with no children (IDLE_TIMEOUT)", async () => {
    setEnv({ AGY_IDLE_TIMEOUT_MS: "60" });
    const client = createClient({ directory: "/tmp" });
    const err = await client.sendPrompt(null, "MAKE-IDLE-SILENT", { timeoutMs: 10_000 }).then(
      () => { throw new Error("should have thrown"); },
      (e) => e,
    );
    assert.equal(err.agyStatus, "IDLE_TIMEOUT");
    assert.match(err.message, /AGY_IDLE_TIMEOUT_MS=60/);
    assert.match(err.message, /with no stream activity/);
    assert.equal(err.conversationId, "fresh-conv-123");
  });

  it("(b) idle watchdog grants extension when child process is alive and succeeds on resumed output", async () => {
    setEnv({ AGY_IDLE_TIMEOUT_MS: "60", AGY_MAX_IDLE_EXTENSIONS: "2" });
    const progressLines = [];
    const client = createClient({ directory: "/tmp" });
    const res = await client.sendPrompt(null, "MAKE-CHILD-SLEEP", {
      timeoutMs: 10_000,
      onProgress: (line) => progressLines.push(line),
    });
    assert.equal(res.agy.status, "SUCCESS");
    assert.equal(res.parts[0].text, "done-child");
    assert.ok(
      progressLines.some((l) => l.includes("extension 1/2") || l.includes("idle extension")),
      `expected idle extension in progress lines, got: ${JSON.stringify(progressLines)}`,
    );
  });

  it("(b2) idle extensions reset on stream activity, so each slow command gets the allowance", async () => {
    // Each 250ms child outlasts the 150ms window once. With one extension per
    // run instead of per quiet stretch, the second child would be killed.
    setEnv({ AGY_IDLE_TIMEOUT_MS: "150", AGY_MAX_IDLE_EXTENSIONS: "1" });
    const client = createClient({ directory: "/tmp" });
    const res = await client.sendPrompt(null, "MAKE-TWO-SLOW-CHILDREN", { timeoutMs: 10_000 });
    assert.equal(res.agy.status, "SUCCESS");
    assert.equal(res.parts[0].text, "both-done");
  });

  it("(c) process that keeps emitting events past the idle window is not killed", async () => {
    // 50ms idle window, 0 extensions allowed. Emits chunks every 30ms over 120ms (> 50ms).
    setEnv({ AGY_IDLE_TIMEOUT_MS: "50", AGY_MAX_IDLE_EXTENSIONS: "0" });
    const client = createClient({ directory: "/tmp" });
    const res = await client.sendPrompt(null, "MAKE-STREAM-ACTIVE", { timeoutMs: 10_000 });
    assert.equal(res.agy.status, "SUCCESS");
    assert.equal(res.parts[0].text, "all-chunks-done");
  });

  it("(d) wall-clock kill with stdout present yields PRINT_TIMEOUT naming AGY_PRINT_TIMEOUT_MS", async () => {
    setEnv({ AGY_IDLE_TIMEOUT_MS: "0", AGY_PRINT_TIMEOUT_MS: "80" });
    const client = createClient({ directory: "/tmp" });
    const err = await client.sendPrompt(null, "MAKE-WALLCLOCK-STDOUT", { timeoutMs: 80 }).then(
      () => { throw new Error("should have thrown"); },
      (e) => e,
    );
    assert.equal(err.agyStatus, "PRINT_TIMEOUT");
    assert.match(err.message, /AGY_PRINT_TIMEOUT_MS=80/);
    assert.match(err.message, /wall-clock cap/);
    assert.equal(err.conversationId, "fresh-conv-123");
  });

  it("(e) agy own --print-timeout firing produces PRINT_TIMEOUT when ending near wall-clock deadline", async () => {
    setEnv({ AGY_IDLE_TIMEOUT_MS: "0", AGY_PRINT_TIMEOUT_MS: "100" });
    const client = createClient({ directory: "/tmp" });
    const err = await client.sendPrompt(null, "MAKE-AGY-INTERRUPTED", { timeoutMs: 100 }).then(
      () => { throw new Error("should have thrown"); },
      (e) => e,
    );
    assert.equal(err.agyStatus, "PRINT_TIMEOUT");
    assert.match(err.message, /AGY_PRINT_TIMEOUT_MS=100/);
    assert.match(err.message, /wall-clock cap/);
  });

  it("abortSession kills an in-flight prompt", async () => {
    const client = createClient({ directory: "/tmp" });
    const pending = client.sendPrompt(null, "MAKE-SLEEP please", { timeoutMs: 60_000 });
    // Give the fake time to spawn before aborting.
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(await client.abortSession(null), true);
    await assert.rejects(() => pending);
    assert.equal(await client.abortSession("no-such-conv"), false);
  });

  it("F1: aborting a resumed conversation kills the LIVE process, not a stale dead entry", async () => {
    const client = createClient({ directory: "/tmp" });

    // 1. Complete a run so a conversation id is learned (fake mints
    // "fresh-conv-123" for a fresh conversation).
    const first = await client.sendPrompt(null, "hello", {});
    const convId = first.agy.conversation_id;
    assert.equal(convId, "fresh-conv-123");

    // 2. Resume that same conversation with a long-running prompt.
    const pending = client.sendPrompt(convId, "MAKE-SLEEP please", { timeoutMs: 60_000 });
    // Give the fake time to spawn and record its pid before aborting.
    await new Promise((r) => setTimeout(r, 500));
    const pid = Number(fs.readFileSync(fakePidFile, "utf8").trim());
    assert.ok(pid > 0);
    // Confirm it's actually alive before we touch it.
    assert.doesNotThrow(() => process.kill(pid, 0));

    // 3. Abort by conversation id, exactly as backend.mjs/handleCancel do.
    const aborted = await client.abortSession(convId);
    assert.equal(aborted, true);
    await assert.rejects(() => pending);

    // The bug (F1): the old code re-indexed the FIRST run's already-dead
    // entry under conv:<id> and never removed it, so findEntry("conv:<id>")
    // returned that stale dead entry ahead of the live one under
    // req:<id> and abortSession killed nothing real. Assert the real,
    // live sleep process is actually gone.
    await new Promise((r) => setTimeout(r, 300));
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  });

  it("listProviders shapes agy models like opencode /provider", async () => {
    const client = createClient({ directory: "/tmp" });
    const providers = await client.listProviders();
    assert.deepEqual(providers.connected, ["model-a", "model-b"]);
    assert.equal(providers.all[0].name, "Model A");
  });

  it("getSessionDiff reuses git and returns {files:[{path}]}, including untracked new files (F4)", async () => {
    const repo = path.join(tmpDir, "repo");
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "a.txt"), "one\nmodified\n", "utf8");
    // b.txt is a brand-new file, never `git add`ed — `git diff --name-only`
    // alone would never report it (that was the bug: a task that only
    // creates files showed as an empty diff). getSessionDiff must include it.
    fs.writeFileSync(path.join(repo, "b.txt"), "two\n", "utf8");
    const client = createClient({ directory: repo });
    const diff = await client.getSessionDiff("ignored");
    const paths = diff.files.map((f) => f.path).sort();
    assert.deepEqual(paths, ["a.txt", "b.txt"]);
  });

  it("readAgySettings parses the allow and deny lists", async () => {
    const settingsPath = path.join(fakeHome, ".gemini", "antigravity-cli", "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        permissions: { allow: ["command(ls)", "command(cat)"], deny: ["command(sudo)", 7] },
      }),
      "utf8",
    );
    const s = readAgySettings();
    assert.equal(s.exists, true);
    assert.deepEqual(s.allow, ["command(ls)", "command(cat)"]);
    // Non-string entries are dropped rather than trusted as rules. The deny
    // list is the floor under --dangerously-skip-permissions, so a malformed
    // entry must not be counted as one.
    assert.deepEqual(s.deny, ["command(sudo)"]);
  });

  it("__test exposes the resolved print timeout", () => {
    setEnv({ AGY_PRINT_TIMEOUT_MS: "12345" });
    assert.equal(__test.printTimeoutMs(), 12345);
    assert.ok(__test.settingsDir().endsWith(path.join(".gemini", "antigravity-cli")));
  });

  it("__test exposes the resolved idle timeout and extension cap", () => {
    // Default
    setEnv({ AGY_IDLE_TIMEOUT_MS: undefined, OPENCODE_IDLE_TIMEOUT_MS: undefined });
    assert.equal(__test.idleTimeoutMs(), 600_000);

    // AGY_IDLE_TIMEOUT_MS
    setEnv({ AGY_IDLE_TIMEOUT_MS: "12345", OPENCODE_IDLE_TIMEOUT_MS: "999" });
    assert.equal(__test.idleTimeoutMs(), 12345);

    // Fallback to OPENCODE_IDLE_TIMEOUT_MS
    setEnv({ AGY_IDLE_TIMEOUT_MS: undefined, OPENCODE_IDLE_TIMEOUT_MS: "54321" });
    assert.equal(__test.idleTimeoutMs(), 54321);

    // Disabled with 0 or non-finite
    setEnv({ AGY_IDLE_TIMEOUT_MS: "0" });
    assert.equal(__test.idleTimeoutMs(), 0);
    setEnv({ AGY_IDLE_TIMEOUT_MS: "not-a-number" });
    assert.equal(__test.idleTimeoutMs(), 0);

    // Default max idle extensions
    setEnv({ AGY_MAX_IDLE_EXTENSIONS: undefined, OPENCODE_MAX_IDLE_EXTENSIONS: undefined });
    assert.equal(__test.maxIdleExtensions(), 2);

    // AGY_MAX_IDLE_EXTENSIONS
    setEnv({ AGY_MAX_IDLE_EXTENSIONS: "5", OPENCODE_MAX_IDLE_EXTENSIONS: "1" });
    assert.equal(__test.maxIdleExtensions(), 5);

    // Fallback to OPENCODE_MAX_IDLE_EXTENSIONS
    setEnv({ AGY_MAX_IDLE_EXTENSIONS: undefined, OPENCODE_MAX_IDLE_EXTENSIONS: "4" });
    assert.equal(__test.maxIdleExtensions(), 4);

    // 0 disables extensions
    setEnv({ AGY_MAX_IDLE_EXTENSIONS: "0" });
    assert.equal(__test.maxIdleExtensions(), 0);
  });

  it("__test.needsWindowsShell: only true on win32 for .cmd/.bat/.ps1 binaries", () => {
    // process.platform can't be reassigned directly; needsWindowsShell
    // already short-circuits to false off win32, so this only exercises
    // the non-win32 branch when tests run on Linux/macOS (the CI/dev
    // platform here). The extension check itself is platform-independent.
    assert.equal(__test.needsWindowsShell("agy"), false);
    if (process.platform !== "win32") {
      assert.equal(__test.needsWindowsShell("agy.cmd"), false);
    }
  });

  it("sendPrompt ensures .geminiignore exists before sending prompt", async () => {
    // Resumed sessions skip createSession entirely, so sendPrompt must
    // guarantee .geminiignore exists before the child process is spawned.
    const repoDir = path.join(tmpDir, "work-sendprompt-absent");
    fs.mkdirSync(repoDir, { recursive: true });
    const target = path.join(repoDir, ".geminiignore");
    assert.equal(fs.existsSync(target), false);
    const client = createClient({ directory: repoDir });
    await client.sendPrompt(null, "run task", {});
    assert.equal(fs.existsSync(target), true);
    assert.equal(fs.readFileSync(target, "utf8"), `${DEFAULT_GEMINIIGNORE.join("\n")}\n`);
  });

  it("sendPrompt leaves existing .geminiignore untouched", async () => {
    const repoDir = path.join(tmpDir, "work-sendprompt-present");
    fs.mkdirSync(repoDir, { recursive: true });
    const target = path.join(repoDir, ".geminiignore");
    const customContent = "my-vendor/\n";
    fs.writeFileSync(target, customContent, "utf8");
    const client = createClient({ directory: repoDir });
    await client.sendPrompt(null, "run task", {});
    assert.equal(fs.readFileSync(target, "utf8"), customContent);
  });
});

// ---------------------------------------------------------------------------
// F5: opencode `model` field invariant (review's "single most valuable
// missing test"). opencode-companion.mjs now passes `model: options.model`
// into sendPrompt for both the foreground and worker task paths, and
// opencode-server.mjs's sendPrompt does `if (opts.model) body.model =
// opts.model;`. Pin both directions directly against the request body so
// deleting/breaking that plumbing fails a test, not just a manual check.
// ---------------------------------------------------------------------------

describe("opencode sendPrompt model field (F5 invariant)", () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function installFetchCapture(capture) {
    global.fetch = async (url, init) => {
      if (init?.method === "POST" && String(url).endsWith("/message")) {
        capture.body = JSON.parse(init.body);
        return {
          ok: true,
          headers: { get: () => "application/json" },
          json: async () => ({
            info: { id: "msg-1", role: "assistant", time: { completed: Date.now() }, finish: "stop" },
            parts: [{ type: "text", text: "hi" }],
          }),
        };
      }
      throw new Error(`unexpected fetch: ${init?.method ?? "GET"} ${url}`);
    };
  }

  it("omits the model key from the request body when --model is absent", async () => {
    const capture = {};
    installFetchCapture(capture);
    const client = opencodeCreateClient("http://127.0.0.1:4096");
    await client.sendPrompt("sess-1", "hi", {});
    assert.ok(capture.body, "expected sendPrompt to POST a body");
    assert.equal("model" in capture.body, false);
  });

  it("sends the model as a providerID/modelID object when --model is supplied", async () => {
    const capture = {};
    installFetchCapture(capture);
    const client = opencodeCreateClient("http://127.0.0.1:4096");
    await client.sendPrompt("sess-1", "hi", { model: "openrouter/meta/muse-spark-1.3-contributor" });
    assert.deepEqual(capture.body.model, {
      providerID: "openrouter",
      modelID: "meta/muse-spark-1.3-contributor",
    });
  });

  it("rejects a model without a provider prefix instead of sending a payload the server 400s", async () => {
    const capture = {};
    installFetchCapture(capture);
    const client = opencodeCreateClient("http://127.0.0.1:4096");
    await assert.rejects(
      client.sendPrompt("sess-1", "hi", { model: "claude-x" }),
      /provider\/model/,
    );
    assert.equal(capture.body, undefined, "no request must be sent with an unshapable model");
  });
});

// ---------------------------------------------------------------------------
// Handler-level effectiveSessionId coverage: the unit tests above cover
// effectiveSessionId() in isolation, but nothing exercised the actual call
// site inside opencode-companion.mjs's handleTask - deleting that call site
// would still leave every other test green. Drive the real CLI entry point
// as a subprocess (as an end user would) against the fake agy binary and
// assert the learned conversation id actually lands in the job's persisted
// state.
// ---------------------------------------------------------------------------

describe("handler-level: agy task persists the learned session id", () => {
  let tmpDir;
  let workDir;
  let dataDir;
  let fakeHome;
  let fakeBin;

  beforeEach(() => {
    // stateRoot() (lib/state.mjs) only trusts CLAUDE_PLUGIN_DATA when its
    // basename matches /opencode/i (to avoid leaking state into an
    // unrelated plugin's data dir); the data dir name must contain
    // "opencode" for that check to pass when running from repo source.
    tmpDir = createTmpDir("agy-handler");
    workDir = path.join(tmpDir, "work");
    dataDir = path.join(tmpDir, "opencode-companion-data");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    fakeHome = path.join(tmpDir, "home");
    fs.mkdirSync(path.join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      "fake-token",
      "utf8",
    );
    // sendPrompt's deny-list preflight refuses to launch without one.
    fs.writeFileSync(
      path.join(fakeHome, ".gemini", "antigravity-cli", "settings.json"),
      JSON.stringify({ permissions: { allow: ["command(ls)"], deny: ["command(sudo)"] } }),
      "utf8",
    );

    fakeBin = path.join(tmpDir, "bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, "agy"), FAKE_SCRIPT, { mode: 0o755 });
  });

  afterEach(() => {
    cleanupTmpDir(tmpDir);
  });

  it("handleTask's foreground path persists response.agy.conversation_id via effectiveSessionId", () => {
    execFileSync(
      process.execPath,
      [COMPANION_SCRIPT, "task", "--write", "do something simple"],
      {
        cwd: workDir,
        env: {
          ...process.env,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
          HOME: fakeHome,
          OPENCODE_BACKEND: "agy",
          CLAUDE_PLUGIN_DATA: dataDir,
          OPENCODE_COMPANION_SESSION_ID: "handler-test-session",
          AGY_FAKE_LOG: path.join(tmpDir, "agy-args.log"),
        },
        encoding: "utf8",
      },
    );

    // loadState() resolves the state root from *this* process's env, not
    // the subprocess's — mirror the CLAUDE_PLUGIN_DATA we gave the
    // subprocess so we read back the same state dir it wrote to (restored
    // by the file-level env-save/restore beforeEach/afterEach).
    setEnv({ CLAUDE_PLUGIN_DATA: dataDir });
    const state = loadState(workDir);
    assert.equal(state.jobs.length, 1);
    const job = state.jobs[0];
    assert.equal(job.status, "completed");
    // This is the field effectiveSessionId() writes; the fake binary mints
    // "fresh-conv-123" for a brand-new conversation. If the call site in
    // handleTask were deleted, this would stay null (createSession's agy
    // no-op) and only this test would catch it.
    assert.equal(job.opencodeSessionId, "fresh-conv-123");
  });

  it("records the model each task ran on", () => {
    const run = (args, env) => {
      execFileSync(process.execPath, [COMPANION_SCRIPT, "task", "--write", ...args, "do something simple"], {
        cwd: workDir,
        env: {
          ...process.env,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
          HOME: fakeHome,
          CLAUDE_PLUGIN_DATA: dataDir,
          OPENCODE_COMPANION_SESSION_ID: "handler-test-session",
          AGY_FAKE_LOG: path.join(tmpDir, "agy-args.log"),
          AGY_MODEL: "",
          ...env,
        },
        encoding: "utf8",
      });
      setEnv({ CLAUDE_PLUGIN_DATA: dataDir });
      const { jobs } = loadState(workDir);
      return jobs.reduce((a, b) => (a.createdAt > b.createdAt ? a : b)).model;
    };
    assert.equal(run(["--backend", "agy"], { AGY_MODEL: "env-model" }), "env-model");
    assert.equal(run(["--backend", "agy", "--model", "flag-model"], { AGY_MODEL: "env-model" }), "flag-model");
    // agy picks from its own settings here, and does not report the result.
    assert.equal(run(["--backend", "agy"], {}), null);
  });
});

describe("agy process wait and grandchild pipe inheritance", () => {
  it("the reproduction above, now passing — companion process exits naturally without killing grandchild", async () => {
    // 1. Verify naive close-only wait hangs when grandchild holds pipes open.
    const naiveChild = spawn(
      process.execPath,
      [
        "-e",
        `import { spawn } from "node:child_process";
         const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
           detached: true,
           stdio: ["ignore", 1, 2]
         });
         gc.unref();
         console.log(JSON.stringify({ gcPid: gc.pid }));
         process.exit(0);`,
      ],
      { stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 },
    );
    let naiveGcPid = null;
    naiveChild.stdout.on("data", (chunk) => {
      try {
        const obj = JSON.parse(chunk.toString().trim());
        if (obj.gcPid) naiveGcPid = obj.gcPid;
      } catch {}
    });
    const closeOnlyWait = new Promise((resolve) => {
      naiveChild.on("close", (code) => resolve({ settled: true, code }));
    });
    try {
      await new Promise((resolve) => {
        if (naiveChild.exitCode !== null) resolve();
        else naiveChild.on("exit", resolve);
      });
      const closeResult = await Promise.race([
        closeOnlyWait,
        new Promise((resolve) => setTimeout(() => resolve({ settled: false }), 400)),
      ]);
      assert.equal(closeResult.settled, false, "close-only wait must NOT settle when child exits because pipes remain open");
    } finally {
      naiveChild.stdout?.destroy();
      naiveChild.stderr?.destroy();
      if (naiveGcPid) {
        try { process.kill(naiveGcPid, "SIGKILL"); } catch {}
      }
    }

    // 2. Now run waitForProcess inside a real Node subprocess that does NOT
    // call process.exit(): destroying stdio streams after graceMs lets the
    // Node process exit naturally while the detached grandchild is still alive.
    const cliProcessUrl = new URL("../plugins/opencode/scripts/lib/cli-process.mjs", import.meta.url).href;
    const companionScript = `
      import { spawn } from "node:child_process";
      import { waitForProcess } from ${JSON.stringify(cliProcessUrl)};
      const child = spawn(
        process.execPath,
        [
          "-e",
          \`import { spawn } from "node:child_process";
           const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
             detached: true,
             stdio: ["ignore", 1, 2]
           });
           gc.unref();
           console.log(JSON.stringify({ gcPid: gc.pid, msg: "child finished" }));
           process.exit(0);\`,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      child.stdout.on("data", (d) => process.stdout.write(d));
      const code = await waitForProcess(child, { timeoutMs: 10_000, graceMs: 200 });
      if (code !== 0) process.exitCode = code;
      // Deliberately no process.exit() here: event loop must drain on its own!
    `;
    const companion = spawn(process.execPath, ["--input-type=module", "-e", companionScript], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let gcPid = null;
    companion.stdout.on("data", (chunk) => {
      for (const line of chunk.toString().split("\n")) {
        try {
          const obj = JSON.parse(line.trim());
          if (obj.gcPid) gcPid = obj.gcPid;
        } catch {}
      }
    });
    try {
      const exited = await Promise.race([
        new Promise((resolve) => companion.on("close", (code) => resolve({ exited: true, code }))),
        new Promise((resolve) => setTimeout(() => resolve({ exited: false }), 3000)),
      ]);
      assert.equal(exited.exited, true, "companion process using waitForProcess must exit naturally without killing grandchild");
      assert.equal(exited.code, 0);
      assert.ok(gcPid, "expected gcPid from child output");
      // Grandchild is still alive at the moment companion exited.
      assert.doesNotThrow(() => process.kill(gcPid, 0), "test must not have killed grandchild before companion exited");
    } finally {
      try { companion.kill("SIGKILL"); } catch {}
      if (gcPid) {
        try { process.kill(gcPid, "SIGKILL"); } catch {}
      }
    }
  });

  it("exit before close resolves with the correct exit code", async () => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `import { spawn } from "node:child_process";
         const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
           detached: true,
           stdio: ["ignore", 1, 2]
         });
         gc.unref();
         console.log(JSON.stringify({ gcPid: gc.pid }));
         process.exit(42);`,
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      },
    );

    let gcPid = null;
    child.stdout.on("data", (chunk) => {
      try {
        const obj = JSON.parse(chunk.toString().trim());
        if (obj.gcPid) gcPid = obj.gcPid;
      } catch {}
    });

    try {
      const code = await waitForProcess(child, { timeoutMs: 10_000, graceMs: 200 });
      assert.equal(code, 42, "must resolve with the child process exit code (42)");
    } finally {
      if (gcPid) {
        try { process.kill(gcPid, "SIGKILL"); } catch {}
      }
    }
  });

  it("output already buffered when exit fires still reaches the caller and is not truncated", async () => {
    const expectedLines = [];
    for (let i = 0; i < 40; i++) {
      expectedLines.push(`{"index":${i},"payload":"data-chunk-${"x".repeat(30)}"}`);
    }
    const script = `import { spawn } from "node:child_process";
      const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: ["ignore", 1, 2]
      });
      gc.unref();
      console.log(JSON.stringify({ gcPid: gc.pid }));
      const lines = ${JSON.stringify(expectedLines)};
      for (const line of lines) {
        console.log(line);
      }
      process.exit(0);`;

    const child = spawn(
      process.execPath,
      ["-e", script],
      {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      },
    );

    let gcPid = null;
    let stdoutBuffer = "";
    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk.toString();
      try {
        const firstLine = stdoutBuffer.split("\n")[0].trim();
        const obj = JSON.parse(firstLine);
        if (obj.gcPid && !gcPid) gcPid = obj.gcPid;
      } catch {}
    });

    try {
      const code = await waitForProcess(child, { timeoutMs: 10_000, graceMs: 300 });
      assert.equal(code, 0);

      const receivedLines = stdoutBuffer
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);

      // Line 0 is gcPid, lines 1..40 are the expectedLines
      assert.ok(receivedLines.length >= expectedLines.length + 1);
      for (let i = 0; i < expectedLines.length; i++) {
        assert.equal(receivedLines[i + 1], expectedLines[i]);
      }
    } finally {
      if (gcPid) {
        try { process.kill(gcPid, "SIGKILL"); } catch {}
      }
    }
  });

  it("close arriving normally still resolves exactly once, unchanged", async () => {
    const start = Date.now();
    const child = spawn(
      process.execPath,
      ["-e", "console.log('clean-finish'); process.exit(0);"],
      {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      },
    );

    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d; });

    const code = await waitForProcess(child, { timeoutMs: 10_000, graceMs: 2_000 });
    const elapsed = Date.now() - start;

    assert.equal(code, 0);
    assert.equal(stdout.trim(), "clean-finish");
    // Normal close should resolve immediately without waiting out the 2000ms grace period
    assert.ok(elapsed < 1000, `expected normal close to settle fast, took ${elapsed}ms`);
  });

  it("the promise settles once, not twice, when both events fire", async () => {
    const child = spawn(
      process.execPath,
      ["-e", "process.exit(0);"],
      {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      },
    );

    let settleCount = 0;
    const waitPromise = waitForProcess(child, { timeoutMs: 10_000, graceMs: 200 });
    waitPromise.then(() => {
      settleCount++;
    });

    const code = await waitPromise;
    assert.equal(code, 0);

    // Wait past the grace period to ensure no duplicate resolution happens
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(settleCount, 1, "promise must settle exactly once");
  });

  it("a child that produces no output and never exits is still killed by the existing timeout path", async () => {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000);"],
      {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      },
    );

    const start = Date.now();
    const code = await waitForProcess(child, { timeoutMs: 300, graceMs: 100 });
    const elapsed = Date.now() - start;

    // Timeout killed child with SIGTERM, resolving non-zero exit code
    assert.notEqual(code, 0);
    assert.ok(elapsed >= 300, `expected timeout >= 300ms, took ${elapsed}ms`);
    assert.ok(elapsed < 2500, `expected prompt termination, took ${elapsed}ms`);

    // Verify child process is dead
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.throws(() => {
      process.kill(child.pid, 0);
    });
  });

  it("runBinary settles when process exits even if grandchild holds pipes open", async () => {
    setEnv({ AGY_BINARY: process.execPath });
    const script = `import { spawn } from "node:child_process";
      const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: ["ignore", 1, 2]
      });
      gc.unref();
      console.log("version-9.9.9-test " + gc.pid);
      process.exit(0);`;

    const start = Date.now();
    const res = await runBinary(["-e", script], { timeoutMs: 10_000 });
    const elapsed = Date.now() - start;

    assert.equal(res.exitCode, 0);
    assert.ok(res.stdout.includes("version-9.9.9-test"));
    // Must settle within grace period (~500ms), not hang for the 10000ms timeout
    assert.ok(elapsed < 2000, `runBinary must settle without hanging for grandchild, took ${elapsed}ms`);

    const parts = res.stdout.trim().split(" ");
    const gcPid = Number(parts[1]);
    if (gcPid) {
      try { process.kill(gcPid, "SIGKILL"); } catch {}
    }
  });
});


// ------------------------------------------------------------------
// Seat prompts on agy
//
// agy has no agent files: agentToMode() maps a seat name to --mode and
// discards everything else. buildAgyPrompt is what carries the seat's system
// prompt across, now that the coder seat's default transport is agy.
// ------------------------------------------------------------------

describe("buildAgyPrompt", () => {
  let seatTmp;
  let seatPreviousXdg;

  beforeEach(() => {
    seatTmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-seat-"));
    seatPreviousXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = seatTmp;
    const dir = path.join(seatTmp, "opencode", "agent");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "coder.md"),
      "---\nmodel: openrouter/x\n---\n\nYou are the implementation agent.\n",
    );
  });

  afterEach(() => {
    if (seatPreviousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = seatPreviousXdg;
    fs.rmSync(seatTmp, { recursive: true, force: true });
  });

  it("carries the coder seat's system prompt, which agy would otherwise drop", () => {
    const full = buildAgyPrompt("Fix the parser.", { agent: "coder" });
    assert.match(full, /You are the implementation agent\./);
    assert.match(full, /Fix the parser\./);
  });

  it("still appends the agy tool policy after the task text", () => {
    const full = buildAgyPrompt("Fix the parser.", { agent: "coder" });
    assert.ok(full.includes(AGY_TOOL_POLICY), "tool policy must survive");
    assert.ok(
      full.indexOf("You are the implementation agent.") < full.indexOf("Fix the parser."),
      "seat prompt precedes the task",
    );
  });

  it("adds nothing for a seat with no agent file", () => {
    assert.equal(buildAgyPrompt("Fix it.", { agent: "build" }), withAgyPolicy("Fix it."));
  });

  it("is idempotent, so a fallback retry does not stack the seat prompt", () => {
    const once = buildAgyPrompt("Fix the parser.", { agent: "coder" });
    assert.equal(buildAgyPrompt(once, { agent: "coder" }), once);
  });

  it("adds the background-command rule once to write runs, after the tool policy", () => {
    const opts = { agent: "coder", directory: "/work/repo", write: true };
    const full = buildAgyPrompt("Fix the parser.", opts);
    assert.equal(full.split(AGY_BACKGROUND_RULE).length - 1, 1);
    assert.ok(full.indexOf(AGY_TOOL_POLICY) < full.indexOf(AGY_BACKGROUND_RULE));
    assert.equal(buildAgyPrompt(full, opts), full);
  });

  it("leaves the background-command rule out of read-only runs", () => {
    for (const write of [false, undefined]) {
      assert.ok(!buildAgyPrompt("Look.", { agent: "coder", write }).includes(AGY_BACKGROUND_RULE));
    }
  });
});

describe("agy sandboxDecision", () => {
  const nixRule = { allow: ["command(ls)", "read_file(/nix/store)"] };
  const noRule = { allow: ["command(ls)"] };

  it("enables the sandbox on a Nix machine with read_file(/nix/store)", () => {
    const d = sandboxDecision(nixRule, { env: {}, nixStore: true });
    assert.equal(d.sandbox, true);
  });

  it("keeps it off on a Nix machine without the store mount rule", () => {
    const d = sandboxDecision(noRule, { env: {}, nixStore: true });
    assert.equal(d.sandbox, false);
    assert.match(d.reason, /read_file\(\/nix\/store\)/);
  });

  it("enables it on a non-Nix machine without any rule", () => {
    assert.equal(sandboxDecision(noRule, { env: {}, nixStore: false }).sandbox, true);
  });

  it("honours AGY_SANDBOX=0 and AGY_SANDBOX=1", () => {
    assert.equal(sandboxDecision(nixRule, { env: { AGY_SANDBOX: "0" }, nixStore: true }).sandbox, false);
    assert.equal(sandboxDecision(noRule, { env: { AGY_SANDBOX: "1" }, nixStore: true }).sandbox, true);
  });

  it("enables the sandbox for a non-Nix binary even when /nix/store exists, and checks binaryUsesNixStore", () => {
    const tmp = createTmpDir("agy-sbox-bin");
    try {
      const fhsBin = path.join(tmp, "agy-fhs");
      fs.writeFileSync(fhsBin, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
      assert.equal(binaryUsesNixStore(fhsBin, { PATH: tmp }), false);
      assert.equal(sandboxDecision(noRule, { env: { PATH: tmp }, binary: fhsBin }).sandbox, true);

      const nixWrapped = path.join(tmp, "agy-nix");
      fs.writeFileSync(nixWrapped, "#!/nix/store/00000000000000000000000000000000-bash/bin/bash\nexit 0\n", { mode: 0o755 });
      assert.equal(binaryUsesNixStore(nixWrapped, { PATH: tmp }), true);
      assert.equal(sandboxDecision(noRule, { env: { PATH: tmp }, binary: nixWrapped }).sandbox, false);
      assert.equal(sandboxDecision(nixRule, { env: { PATH: tmp }, binary: nixWrapped }).sandbox, true);
    } finally {
      cleanupTmpDir(tmp);
    }
  });
});

describe("agy terminal sandbox progress logging", () => {
  let tmpDir;
  let fakeHome;
  let fakeBin;

  beforeEach(() => {
    tmpDir = createTmpDir("agy-sbox-log");
    setupTestEnv(tmpDir);
    fakeHome = path.join(tmpDir, "home");
    fakeBin = path.join(tmpDir, "bin");
    fs.mkdirSync(path.join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      "fake-token",
      "utf8",
    );
    fs.writeFileSync(
      path.join(fakeHome, ".gemini", "antigravity-cli", "settings.json"),
      JSON.stringify({ permissions: { allow: ["command(ls)"], deny: ["command(sudo)"] } }),
      "utf8",
    );
    fs.mkdirSync(fakeBin, { recursive: true });
  });

  afterEach(() => {
    cleanupTmpDir(tmpDir);
  });

  it("logs sandbox as requested before agy confirms, never unconfirmed 'on'", async () => {
    const agyScript = `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "9.9.9-test"; exit 0; fi
echo '{"event":"init","conversation_id":"c-sbox-1","init":{}}'
echo '{"event":"result","result":{"conversation_id":"c-sbox-1","status":"SUCCESS","response":"ok"}}'
`;
    const binPath = path.join(fakeBin, "agy");
    fs.writeFileSync(binPath, agyScript, { mode: 0o755 });
    setEnv({ HOME: fakeHome, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, AGY_SANDBOX: "1" });
    _resetAuthProbeCache();

    const lines = [];
    const client = createClient({ directory: tmpDir });
    await client.sendPrompt(null, "hello", { onProgress: (l) => lines.push(l) });
    assert.ok(lines.some((l) => l.includes("agy terminal sandbox: requested")), `expected requested line: ${JSON.stringify(lines)}`);
    assert.equal(lines.some((l) => l.includes("agy terminal sandbox: on")), false, "must not claim sandbox is on before agy confirms");
  });

  it("logs denied when agy stderr reports sandbox failure and on when confirmed", async () => {
    const failScript = `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "9.9.9-test"; exit 0; fi
echo "connecting to sandbox server: connection reset by peer" >&2
echo '{"event":"result","result":{"conversation_id":"c-sbox-2","status":"SUCCESS","response":"ok"}}'
`;
    const binPath = path.join(fakeBin, "agy");
    fs.writeFileSync(binPath, failScript, { mode: 0o755 });
    setEnv({ HOME: fakeHome, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, AGY_SANDBOX: "1" });
    _resetAuthProbeCache();

    const deniedLines = [];
    const client = createClient({ directory: tmpDir });
    await client.sendPrompt(null, "hello", { onProgress: (l) => deniedLines.push(l) });
    assert.ok(deniedLines.some((l) => l.includes("agy terminal sandbox: requested")));
    assert.ok(deniedLines.some((l) => l.includes("agy terminal sandbox: denied")));

    const okScript = `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "9.9.9-test"; exit 0; fi
echo '{"event":"init","conversation_id":"c-sbox-3","init":{"sandbox":true}}'
echo '{"event":"result","result":{"conversation_id":"c-sbox-3","status":"SUCCESS","response":"ok"}}'
`;
    fs.writeFileSync(binPath, okScript, { mode: 0o755 });
    const okLines = [];
    await client.sendPrompt(null, "hello", { onProgress: (l) => okLines.push(l) });
    assert.ok(okLines.some((l) => l.includes("agy terminal sandbox: requested")));
    assert.ok(okLines.some((l) => l.includes("agy terminal sandbox: on (confirmed by agy)")));
  });
});

describe("CLI process group killing, --write gating, --task-file E2BIG, and --review-rounds 0", () => {
  let tmpDir;
  let workDir;
  let dataDir;
  let fakeHome;
  let fakeBin;
  let fakeLog;

  beforeEach(() => {
    tmpDir = createTmpDir("agy-fixes");
    workDir = path.join(tmpDir, "work");
    dataDir = path.join(tmpDir, "opencode-companion-data");
    fakeHome = path.join(tmpDir, "home");
    fakeBin = path.join(tmpDir, "bin");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      "fake-token",
      "utf8",
    );
    fs.writeFileSync(
      path.join(fakeHome, ".gemini", "antigravity-cli", "settings.json"),
      JSON.stringify({ permissions: { allow: ["command(ls)"], deny: ["command(sudo)"] } }),
      "utf8",
    );
    fs.mkdirSync(fakeBin, { recursive: true });
    fakeLog = path.join(tmpDir, "agy-args.log");
    fs.writeFileSync(path.join(fakeBin, "agy"), FAKE_SCRIPT, { mode: 0o755 });
  });

  afterEach(() => {
    cleanupTmpDir(tmpDir);
  });

  it("task --agent coder without --write runs agy in --mode plan; with --write runs accept-edits", () => {
    execFileSync(
      process.execPath,
      [COMPANION_SCRIPT, "task", "--backend", "agy", "--agent", "coder", "inspect repo"],
      {
        cwd: workDir,
        env: {
          ...process.env,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
          HOME: fakeHome,
          CLAUDE_PLUGIN_DATA: dataDir,
          OPENCODE_COMPANION_DATA: dataDir,
          AGY_FAKE_LOG: fakeLog,
        },
        encoding: "utf8",
      },
    );
    const readArgs = fs.readFileSync(fakeLog, "utf8");
    assert.match(readArgs, /--mode plan\b/, "without --write, coder must run in plan mode");
    assert.doesNotMatch(readArgs, /--mode accept-edits\b/);

    fs.writeFileSync(fakeLog, "", "utf8");
    execFileSync(
      process.execPath,
      [COMPANION_SCRIPT, "task", "--backend", "agy", "--agent", "coder", "--write", "--review-rounds", "0", "edit repo"],
      {
        cwd: workDir,
        env: {
          ...process.env,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
          HOME: fakeHome,
          CLAUDE_PLUGIN_DATA: dataDir,
          OPENCODE_COMPANION_DATA: dataDir,
          AGY_FAKE_LOG: fakeLog,
        },
        encoding: "utf8",
      },
    );
    const writeArgs = fs.readFileSync(fakeLog, "utf8");
    assert.match(writeArgs, /--mode accept-edits\b/, "with --write, coder keeps accept-edits mode");
  });

  it("killWithEscalation / sendPrompt timeout kills the CLI process group including grandchild commands", async () => {
    const gcPidFile = path.join(tmpDir, "gc.pid");
    const groupScript = `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "9.9.9-test"; exit 0; fi
sleep 30 &
echo $! > "${gcPidFile}"
wait
`;
    fs.writeFileSync(path.join(fakeBin, "agy"), groupScript, { mode: 0o755 });
    setEnv({
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
      HOME: fakeHome,
      AGY_IDLE_TIMEOUT_MS: "0",
    });
    _resetAuthProbeCache();

    const client = createClient({ directory: workDir });
    await assert.rejects(
      () => client.sendPrompt(null, "spawn grandchild", { timeoutMs: 250 }),
      /wall-clock cap/,
    );
    await new Promise((r) => setTimeout(r, 150));
    const gcPid = Number(fs.readFileSync(gcPidFile, "utf8").trim());
    assert.ok(gcPid > 0);
    assert.throws(() => process.kill(gcPid, 0), /ESRCH/, "grandchild must die with CLI process group on timeout");
  });

  it("--background --task-file handles >135KiB prompts without E2BIG and marks failed when worker spawn fails", async () => {
    // 1. 150KiB > Linux 128KiB MAX_ARG_STRLEN: handleTask must spawn task-worker
    // via --task-file (never --task-text on argv) so the worker starts cleanly.
    const bigFile = path.join(tmpDir, "big-task.txt");
    const bigPayload = "MARKER-START\n" + "x".repeat(150 * 1024) + "\nMARKER-END";
    fs.writeFileSync(bigFile, bigPayload, "utf8");

    const promptCapture = path.join(tmpDir, "captured-prompt.txt");
    const captureAgy = `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "9.9.9-test"; exit 0; fi
PREV=""
for a in "$@"; do
  if [[ "$PREV" == "--print" ]]; then printf '%s' "$a" > "${promptCapture}"; fi
  PREV="$a"
done
echo '{"event":"result","result":{"conversation_id":"conv-big-1","status":"SUCCESS","response":"BIG-OK"}}'
`;
    fs.writeFileSync(path.join(fakeBin, "agy"), captureAgy, { mode: 0o755 });

    const outBig = execFileSync(
      process.execPath,
      [COMPANION_SCRIPT, "task", "--background", "--backend", "agy", "--task-file", bigFile],
      {
        cwd: workDir,
        env: {
          ...process.env,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
          HOME: fakeHome,
          CLAUDE_PLUGIN_DATA: dataDir,
          OPENCODE_COMPANION_DATA: dataDir,
        },
        encoding: "utf8",
      },
    );
    assert.match(outBig, /OpenCode task started in background:/);
    const bigJobId = outBig.match(/background:\s*(\S+)/)[1];
    spawnSync(
      process.execPath,
      [COMPANION_SCRIPT, "wait-and-result", "--max-wait", "10", bigJobId],
      {
        cwd: workDir,
        env: {
          ...process.env,
          CLAUDE_PLUGIN_DATA: dataDir,
          OPENCODE_COMPANION_DATA: dataDir,
        },
        encoding: "utf8",
      },
    );
    setEnv({ CLAUDE_PLUGIN_DATA: dataDir, OPENCODE_COMPANION_DATA: dataDir });
    const bigJob = loadState(workDir).jobs.find((j) => j.id === bigJobId);
    assert.notEqual(bigJob.status, "queued", "worker must actually start rather than staying queued on E2BIG");
    const bigLog = fs.readFileSync(bigJob.logFile, "utf8");
    assert.match(bigLog, /Running task\.\.\./, "task-worker must have started and read the 150KiB --task-file");

    // 2. 100KiB --task-file completes end-to-end with full text delivered via prompt file.
    const medFile = path.join(tmpDir, "med-task.txt");
    const medPayload = "MED-START\n" + "y".repeat(100 * 1024) + "\nMED-END";
    fs.writeFileSync(medFile, medPayload, "utf8");
    const out = execFileSync(
      process.execPath,
      [COMPANION_SCRIPT, "task", "--background", "--backend", "agy", "--task-file", medFile],
      {
        cwd: workDir,
        env: {
          ...process.env,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
          HOME: fakeHome,
          CLAUDE_PLUGIN_DATA: dataDir,
          OPENCODE_COMPANION_DATA: dataDir,
        },
        encoding: "utf8",
      },
    );
    const jobId = out.match(/background:\s*(\S+)/)[1];
    execFileSync(
      process.execPath,
      [COMPANION_SCRIPT, "wait-and-result", "--max-wait", "10", jobId],
      {
        cwd: workDir,
        env: {
          ...process.env,
          CLAUDE_PLUGIN_DATA: dataDir,
          OPENCODE_COMPANION_DATA: dataDir,
        },
        encoding: "utf8",
      },
    );
    const medJob = loadState(workDir).jobs.find((j) => j.id === jobId);
    assert.equal(medJob.status, "completed");
    const captured = fs.readFileSync(promptCapture, "utf8");
    assert.ok(captured.includes("MED-START") && captured.includes("MED-END"));

    // 3. Spawn failure: PATH has no `node`, so spawnDetached("node", ...) fails with ENOENT.
    const emptyBin = path.join(tmpDir, "empty-bin");
    fs.mkdirSync(emptyBin, { recursive: true });
    const spawnRes = spawn(
      process.execPath,
      [COMPANION_SCRIPT, "task", "--background", "--backend", "agy", "should fail spawn"],
      {
        cwd: workDir,
        env: {
          HOME: fakeHome,
          PATH: emptyBin,
          CLAUDE_PLUGIN_DATA: dataDir,
          OPENCODE_COMPANION_DATA: dataDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const spawnCode = await new Promise((resolve) => spawnRes.on("close", resolve));
    assert.notEqual(spawnCode, 0, "spawn failure must exit non-zero");
    const jobsAfter = loadState(workDir).jobs;
    const failedJob = jobsAfter.find((j) => j.id !== bigJobId && j.id !== jobId);
    assert.ok(failedJob, "job record should exist");
    assert.equal(failedJob.status, "failed", "failed worker spawn must mark job failed instead of leaving queued");
    assert.match(failedJob.errorMessage, /Failed to spawn background worker/);
  });

  it("--review-rounds 0 skips before/after worktree snapshots and diffs entirely", () => {
    execFileSync("git", ["init"], { cwd: workDir });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: workDir });
    execFileSync("git", ["config", "user.name", "t"], { cwd: workDir });
    fs.writeFileSync(path.join(workDir, "a.txt"), "one\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: workDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: workDir });

    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const gitLog = path.join(tmpDir, "git-calls.log");
    const gitWrapper = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${gitLog}"
exec "${realGit}" "$@"
`;
    fs.writeFileSync(path.join(fakeBin, "git"), gitWrapper, { mode: 0o755 });

    execFileSync(
      process.execPath,
      [COMPANION_SCRIPT, "task", "--write", "--review-rounds", "0", "--backend", "agy", "edit something"],
      {
        cwd: workDir,
        env: {
          ...process.env,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
          HOME: fakeHome,
          CLAUDE_PLUGIN_DATA: dataDir,
          OPENCODE_COMPANION_DATA: dataDir,
          AGY_FAKE_LOG: fakeLog,
        },
        encoding: "utf8",
      },
    );

    const gitCalls = fs.readFileSync(gitLog, "utf8");
    assert.doesNotMatch(gitCalls, /\bwrite-tree\b/, "snapshotWorktree must not run when --review-rounds 0");
    assert.doesNotMatch(gitCalls, /\badd --all\b/, "snapshotWorktree must not stage into tmp index when --review-rounds 0");
    assert.doesNotMatch(gitCalls, /\bdiff --shortstat\b/, "diffTrees shortstat must not run when --review-rounds 0");
    assert.doesNotMatch(gitCalls, /\bdiff --name-only [0-9a-f]/, "diffTrees name-only must not run when --review-rounds 0");
  });
});
