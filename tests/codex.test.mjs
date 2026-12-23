// Tests for the codex (`OpenAI Codex CLI`) transport and backend wiring.
// Style mirrors tests/agy.test.mjs: node:test + assert/strict, no external
// deps. Live `codex` calls are NEVER made here; integration tests run against
// a fake script via CODEX_BINARY plus a fake CODEX_HOME.

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  FULL_ACCESS,
  countForbiddenRules,
  readDenyFloor,
  agentToSandbox,
  buildCodexPrompt,
  buildExecArgs,
  parseModelsOutput,
  parseCodexOutput,
  formatCodexProgressEvent,
  createClient,
  getCapability,
  _resetAuthProbeCache,
  isServerRunning,
  ensureServer,
  connect,
  __test,
} from "../plugins/opencode/scripts/lib/codex-runner.mjs";
import {
  BACKENDS,
  isCliBackend,
  backendLabel,
  resolveBackendName,
  validateBackend,
  effectiveSessionId,
  createClient as backendCreateClient,
  connect as backendConnect,
} from "../plugins/opencode/scripts/lib/backend.mjs";
import { autoHealJob } from "../plugins/opencode/scripts/lib/auto-heal.mjs";
import { isTransportFailure, runWithFallback } from "../plugins/opencode/scripts/lib/fallback.mjs";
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

describe("codex agentToSandbox", () => {
  it("maps read-only seats to read-only", () => {
    for (const seat of ["plan", "reviewer", "adversary", "reviewer-fallback", "adversary-fallback"]) {
      assert.equal(agentToSandbox(seat), "read-only");
    }
  });

  it("maps write-capable seats to workspace-write", () => {
    assert.equal(agentToSandbox("build"), "workspace-write");
    assert.equal(agentToSandbox("coder"), "workspace-write");
    assert.equal(agentToSandbox("CODER"), "workspace-write");
  });

  it("defaults missing or unknown agents to read-only (safer than agy)", () => {
    assert.equal(agentToSandbox(undefined), "read-only");
    assert.equal(agentToSandbox(""), "read-only");
    assert.equal(agentToSandbox("rescue"), "read-only");
    assert.equal(agentToSandbox("unknown-seat"), "read-only");
  });

  it("forces read-only when write is false regardless of agent", () => {
    assert.equal(agentToSandbox("coder", { write: false }), "read-only");
    assert.equal(agentToSandbox("build", { write: false }), "read-only");
    assert.equal(agentToSandbox("coder", { write: true }), "workspace-write");
    const execArgs = buildExecArgs("inspect", { directory: "/repo", agent: "coder", write: false });
    assert.equal(execArgs[execArgs.indexOf("-s") + 1], "read-only");
    const resumeArgs = buildExecArgs("follow", { agent: "coder", write: false, sessionId: "t-1" });
    assert.ok(resumeArgs.includes('sandbox_mode="read-only"'));
  });
});

describe("codex full-access coder", () => {
  it("gives write seats full access only when the caller says the floor holds", () => {
    assert.equal(agentToSandbox("coder", { fullAccess: true }), FULL_ACCESS);
    assert.equal(agentToSandbox("build", { fullAccess: true }), FULL_ACCESS);
    assert.equal(agentToSandbox("coder", { fullAccess: false }), "workspace-write");
    assert.equal(agentToSandbox("reviewer", { fullAccess: true }), "read-only");
    assert.equal(agentToSandbox("unknown", { fullAccess: true }), "read-only");
    assert.equal(agentToSandbox("coder", { write: false, fullAccess: true }), "read-only");
  });

  it("passes the bypass flag instead of -s or sandbox_mode, new and resumed", () => {
    const args = buildExecArgs("go", { directory: "/repo", agent: "coder", fullAccess: true });
    assert.ok(args.includes("--dangerously-bypass-approvals-and-sandbox"));
    assert.equal(args.includes("-s"), false);
    const resume = buildExecArgs("go", { agent: "coder", fullAccess: true, sessionId: "t-1" });
    assert.ok(resume.includes("--dangerously-bypass-approvals-and-sandbox"));
    assert.equal(resume.some((a) => a.startsWith("sandbox_mode=")), false);
    assert.ok(resume.indexOf("--dangerously-bypass-approvals-and-sandbox") < resume.indexOf("--"));
  });

  it("never bypasses for a read-only seat", () => {
    const args = buildExecArgs("x", { directory: "/repo", agent: "reviewer", fullAccess: true });
    assert.equal(args.includes("--dangerously-bypass-approvals-and-sandbox"), false);
    assert.equal(args[args.indexOf("-s") + 1], "read-only");
  });

  it("counts only forbidden prefix rules", () => {
    const text = [
      'prefix_rule(pattern=["git", "push"], decision="forbidden")',
      '  prefix_rule(pattern=["sudo"], decision = "forbidden", justification="x")',
      'prefix_rule(pattern=["ls"], decision="allow")',
      '# prefix_rule(pattern=["rm"], decision="forbidden")',
    ].join("\n");
    assert.equal(countForbiddenRules(text), 2);
    assert.equal(countForbiddenRules(""), 0);
  });

  it("reads the floor from CODEX_HOME/rules/*.rules and tolerates a missing dir", () => {
    const home = fs.mkdtempSync(path.join(path.dirname(process.env.CODEX_HOME), "floor-"));
    assert.equal(readDenyFloor(home).forbidden, 0);
    fs.mkdirSync(path.join(home, "rules"));
    fs.writeFileSync(path.join(home, "rules", "deny.rules"), 'prefix_rule(pattern=["sudo"], decision="forbidden")\n');
    fs.writeFileSync(path.join(home, "rules", "notes.txt"), 'prefix_rule(pattern=["x"], decision="forbidden")\n');
    assert.deepEqual(readDenyFloor(home), { dir: path.join(home, "rules"), forbidden: 1 });
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe("codex buildExecArgs", () => {
  it("builds new-session args with -C, -s, --skip-git-repo-check, and prompt last", () => {
    const args = buildExecArgs("hello world", {
      directory: "/work/repo",
      agent: "coder",
    });
    assert.equal(args[0], "exec");
    assert.ok(args.includes("--json"));
    assert.equal(args[args.indexOf("-C") + 1], "/work/repo");
    assert.equal(args[args.indexOf("-s") + 1], "workspace-write");
    assert.ok(args.includes("--skip-git-repo-check"));
    assert.equal(args.includes("--ephemeral"), false);
    assert.equal(args[args.length - 2], "--");
    assert.equal(args[args.length - 1], "hello world");
  });

  it("uses -s read-only for read-only and unknown seats", () => {
    const planArgs = buildExecArgs("review", { directory: "/repo", agent: "reviewer" });
    assert.equal(planArgs[planArgs.indexOf("-s") + 1], "read-only");

    const unknownArgs = buildExecArgs("inspect", { directory: "/repo", agent: "unknown" });
    assert.equal(unknownArgs[unknownArgs.indexOf("-s") + 1], "read-only");
  });

  it("builds resume args without -C or -s and places sessionId before prompt", () => {
    const args = buildExecArgs("follow up", {
      directory: "/work/repo",
      agent: "coder",
      model: "gpt-6.2-sol",
      effort: "high",
      sessionId: "01a23fae-7688-7b53-bb5e-c1f906dbacad",
    });
    assert.equal(args[0], "exec");
    assert.equal(args[1], "resume");
    assert.ok(args.includes("--json"));
    assert.equal(args.includes("-C"), false, "codex exec resume does not accept -C");
    assert.equal(args.includes("-s"), false, "codex exec resume does not accept -s");
    assert.equal(args[args.indexOf("-m") + 1], "gpt-6.2-sol");
    assert.ok(args.includes("model_reasoning_effort=high"));
    assert.ok(
      args.includes('sandbox_mode="workspace-write"'),
      "a resumed coder must keep workspace-write via -c, or it runs read-only",
    );
    assert.ok(args.includes("--skip-git-repo-check"));
    assert.equal(args.includes("--ephemeral"), false);
    assert.equal(args[args.length - 3], "--");
    assert.equal(args[args.length - 2], "01a23fae-7688-7b53-bb5e-c1f906dbacad");
    assert.equal(args[args.length - 1], "follow up");
  });

  it("honours CODEX_MODEL and CODEX_EFFORT (low|medium|high|xhigh|max) and ignores invalid effort", () => {
    setEnv({ CODEX_MODEL: "gpt-env", CODEX_EFFORT: "xhigh" });
    const args = buildExecArgs("hi", { directory: "/repo" });
    assert.equal(args[args.indexOf("-m") + 1], "gpt-env");
    assert.equal(args[args.indexOf("-c") + 1], "model_reasoning_effort=xhigh");

    setEnv({ CODEX_EFFORT: "max" });
    const maxArgs = buildExecArgs("hi", { directory: "/repo" });
    assert.equal(maxArgs[maxArgs.indexOf("-c") + 1], "model_reasoning_effort=max");

    setEnv({ CODEX_EFFORT: "bogus" });
    const invalidArgs = buildExecArgs("hi", { directory: "/repo" });
    assert.equal(invalidArgs.includes("-c"), false);
  });

  it("keeps multi-line or dash-prefixed prompts as one positional argv element", () => {
    const prompt = "---\n--flag-like line 1\nline 2";
    const args = buildExecArgs(prompt, { directory: "/repo" });
    assert.equal(args[args.length - 2], "--");
    assert.equal(args[args.length - 1], prompt);
  });
});

describe("codex parseModelsOutput", () => {
  it("keeps only models with visibility === 'list'", () => {
    const raw = JSON.stringify({
      models: [
        { slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol", visibility: "list" },
        { slug: "internal-hidden", display_name: "Hidden", visibility: "hide" },
        { slug: "gpt-5.3-codex", display_name: "GPT-5.3-Codex", visibility: "list" },
      ],
    });
    assert.deepEqual(parseModelsOutput(raw), [
      { id: "gpt-6.2-sol", name: "GPT-6.2-Sol" },
      { id: "gpt-5.3-codex", name: "GPT-5.3-Codex" },
    ]);
  });

  it("throws on invalid JSON or missing models array", () => {
    assert.throws(() => parseModelsOutput("not json"), /not JSON/);
    assert.throws(() => parseModelsOutput('{"other":[]}'), /missing models/);
  });
});

describe("codex parseCodexOutput", () => {
  it("captures thread_id and uses the LAST agent_message as final answer", () => {
    const jsonl = [
      '{"type":"thread.started","thread_id":"01a23fae-7688-7b53-bb5e-c1f906dbacad"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"I\'ll list the directory, then create `b.txt`."}}',
      '{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"/bin/bash -lc ls","aggregated_output":"","exit_code":null,"status":"in_progress"}}',
      '{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"/bin/bash -lc ls","aggregated_output":"a.txt\\n","exit_code":0,"status":"completed"}}',
      '{"type":"item.completed","item":{"id":"item_3","type":"agent_message","text":"DONE"}}',
      '{"type":"turn.completed","usage":{"input_tokens":55364,"cached_input_tokens":50304,"output_tokens":78}}',
    ].join("\n");

    const data = parseCodexOutput(jsonl);
    assert.equal(data.thread_id, "01a23fae-7688-7b53-bb5e-c1f906dbacad");
    assert.equal(data.response, "DONE");
    assert.equal(data.turnCompleted, true);
    assert.equal(data.usage?.output_tokens, 78);
    assert.deepEqual(data.warnings, []);
  });

  it("throws on turn.failed and preserves thread_id", () => {
    const jsonl = [
      '{"type":"thread.started","thread_id":"01a23fae-9fb4-7ea0-9cb9-439f844a750e"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata not found."}}',
      '{"type":"turn.started"}',
      '{"type":"error","message":"The \'nonexistent-model\' model is not supported when using Codex with a ChatGPT account."}',
      '{"type":"turn.failed","error":{"message":"The \'nonexistent-model\' model is not supported when using Codex with a ChatGPT account."}}',
    ].join("\n");

    let caught;
    try {
      parseCodexOutput(jsonl);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught);
    assert.match(caught.message, /nonexistent-model.*not supported/);
    assert.equal(caught.conversationId, "01a23fae-9fb4-7ea0-9cb9-439f844a750e");
    assert.equal(caught.threadId, "01a23fae-9fb4-7ea0-9cb9-439f844a750e");
  });

  it("throws on top-level error with no later turn.completed, but succeeds if turn.completed follows", () => {
    const failed = [
      '{"type":"thread.started","thread_id":"t-err"}',
      '{"type":"turn.started"}',
      '{"type":"error","message":"fatal stream error"}',
    ].join("\n");
    assert.throws(() => parseCodexOutput(failed), /fatal stream error/);

    const recovered = [
      '{"type":"thread.started","thread_id":"t-rec"}',
      '{"type":"turn.started"}',
      '{"type":"error","message":"transient reconnect warning"}',
      '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"RECOVERED"}}',
      '{"type":"turn.completed","usage":{"output_tokens":5}}',
    ].join("\n");
    const data = parseCodexOutput(recovered);
    assert.equal(data.response, "RECOVERED");
    assert.equal(data.turnCompleted, true);
  });

  it("treats item.completed of type error as a warning only and does not fail", () => {
    const jsonl = [
      '{"type":"thread.started","thread_id":"t-warn"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Fallback metadata used"}}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"ALL GOOD"}}',
      '{"type":"turn.completed"}',
    ].join("\n");
    const data = parseCodexOutput(jsonl);
    assert.equal(data.response, "ALL GOOD");
    assert.deepEqual(data.warnings, ["Fallback metadata used"]);
  });

  it("tolerates unknown and extra item types without crashing", () => {
    const jsonl = [
      '{"type":"thread.started","thread_id":"t-unk"}',
      '{"type":"item.completed","item":{"id":"i1","type":"reasoning","text":"thinking"}}',
      '{"type":"item.completed","item":{"id":"i2","type":"file_change","changes":[{"path":"a.js","kind":"modify"}]}}',
      '{"type":"item.completed","item":{"id":"i3","type":"mcp_tool_call","server":"srv","tool":"lookup"}}',
      '{"type":"item.completed","item":{"id":"i4","type":"web_search","query":"codex cli"}}',
      '{"type":"item.completed","item":{"id":"i5","type":"todo_list","items":[{"text":"step 1","completed":true}]}}',
      '{"type":"item.completed","item":{"id":"i6","type":"brand_new_future_item","foo":{"bar":1}}}',
      '{"type":"item.completed","item":{"id":"i7","type":"agent_message","text":"FINAL"}}',
      '{"type":"turn.completed"}',
    ].join("\n");
    const data = parseCodexOutput(jsonl);
    assert.equal(data.response, "FINAL");
  });

  it("throws on empty or non-JSON stdout", () => {
    assert.throws(() => parseCodexOutput(""), /empty stdout/);
    assert.throws(() => parseCodexOutput("plain text output"), /not JSON/);
  });
});

describe("codex formatCodexProgressEvent", () => {
  it("formats thread.started, commands with exit codes, agent messages, warnings, and unknown items", () => {
    assert.equal(
      formatCodexProgressEvent({ type: "thread.started", thread_id: "t-1" }),
      "session started (t-1)",
    );
    assert.equal(
      formatCodexProgressEvent({
        type: "item.started",
        item: { type: "command_execution", command: "ls -la" },
      }),
      "tool: command (ls -la)",
    );
    assert.equal(
      formatCodexProgressEvent({
        type: "item.completed",
        item: { type: "command_execution", command: "ls -la", exit_code: 0 },
      }),
      "tool: command completed (exit 0: ls -la)",
    );
    assert.equal(
      formatCodexProgressEvent({
        type: "item.completed",
        item: { type: "command_execution", command: "npm test", exit_code: 1 },
      }),
      "tool: command failed (exit 1: npm test)",
    );
    assert.equal(
      formatCodexProgressEvent({
        type: "item.completed",
        item: { type: "agent_message", text: "Hello\nworld" },
      }),
      "agent: Hello world",
    );
    assert.equal(
      formatCodexProgressEvent({
        type: "item.completed",
        item: { type: "error", message: "minor warning" },
      }),
      "warning: minor warning",
    );
    assert.match(
      formatCodexProgressEvent({
        type: "item.completed",
        item: { type: "file_change", changes: [{ path: "src/a.js" }] },
      }),
      /^patch: src\/a\.js/,
    );
    assert.match(
      formatCodexProgressEvent({
        type: "item.started",
        item: { type: "mcp_tool_call", tool: "search_docs" },
      }),
      /^tool: search_docs/,
    );
    assert.match(
      formatCodexProgressEvent({
        type: "item.completed",
        item: { type: "web_search", query: "node test" },
      }),
      /web_search completed \(node test\)/,
    );
    assert.match(
      formatCodexProgressEvent({
        type: "item.completed",
        item: { type: "todo_list", items: [1, 2, 3] },
      }),
      /todo_list \(3 items\)/,
    );
    assert.match(
      formatCodexProgressEvent({
        type: "item.completed",
        item: { type: "mystery_item", status: "ok" },
      }),
      /mystery_item \(completed\): ok/,
    );
    assert.equal(formatCodexProgressEvent({ type: "item.completed", item: null }), null);
    assert.equal(formatCodexProgressEvent({ type: "turn.completed" }), null);
  });
});

describe("codex backend wiring", () => {
  it("includes codex in BACKENDS, validateBackend, resolveBackendName, and isCliBackend", () => {
    assert.deepEqual(BACKENDS, ["opencode", "agy", "codex"]);
    assert.equal(validateBackend("codex"), "codex");
    assert.equal(validateBackend("CODEX"), "codex");
    setEnv({ OPENCODE_BACKEND: "codex" });
    assert.equal(resolveBackendName(), "codex");

    assert.equal(isCliBackend("agy"), true);
    assert.equal(isCliBackend("codex"), true);
    assert.equal(isCliBackend("CODEX"), true);
    assert.equal(isCliBackend("opencode"), false);
    assert.equal(isCliBackend(undefined), false);

    assert.equal(backendLabel("agy"), "Agy");
    assert.equal(backendLabel("codex"), "Codex");
    assert.equal(backendLabel("opencode"), "OpenCode");

    const client = backendCreateClient({ directory: "/tmp" });
    assert.equal(client.backend, "codex");
  });

  it("effectiveSessionId persists codex thread_id without altering opencode or agy", () => {
    const tmpDir = createTmpDir("codex-sess");
    try {
      setupTestEnv(tmpDir);
      const workspace = "/test/codex-ws";
      upsertJob(workspace, { id: "j-codex", status: "running", opencodeSessionId: null });
      const out = effectiveSessionId(workspace, "j-codex", null, {
        codex: { thread_id: "thread-42" },
      });
      assert.equal(out, "thread-42");
      assert.equal(loadState(workspace).jobs[0].opencodeSessionId, "thread-42");
    } finally {
      cleanupTmpDir(tmpDir);
    }
  });

  it("autoHealJob reconciles dead codex jobs via CLI path without server probe", async () => {
    const tmpDir = createTmpDir("codex-heal");
    try {
      setupTestEnv(tmpDir);
      const workspace = "/test/codex-heal";
      const job = {
        id: "dead-codex-1",
        backend: "codex",
        opencodeSessionId: "thread-1",
        status: "running",
        pid: 2_000_000_001,
        updatedAt: new Date(Date.now() - 600_000).toISOString(),
      };
      upsertJob(workspace, { ...job });
      const r = await autoHealJob(workspace, job);
      assert.equal(r.action, "healed-failed");
      assert.match(r.details.errorMessage, /codex backend/);
    } finally {
      cleanupTmpDir(tmpDir);
    }
  });

  it("isTransportFailure recognises codex unsupported model error", () => {
    assert.equal(
      isTransportFailure(
        new Error("The 'nonexistent-model' model is not supported when using Codex with a ChatGPT account."),
      ),
      true,
    );
  });

  it("runWithFallback deduplicates exhausted CODEX_MODEL targets without throwing away env", async () => {
    setEnv({ OPENCODE_BACKEND: "codex", CODEX_MODEL: "gpt-6.2-sol" });
    let calls = 0;
    const err = new Error("You've hit your usage limit. Try again in 3 hours.");
    await assert.rejects(
      runWithFallback({
        agent: "coder",
        backend: "codex",
        attempt: async () => {
          calls++;
          throw err;
        },
      }),
      (error) => error === err,
    );
    assert.equal(calls, 1);
    assert.equal(process.env.CODEX_MODEL, "gpt-6.2-sol");
    assert.equal(process.env.OPENCODE_BACKEND, "codex");
  });
});

// ---------------------------------------------------------------------------
// fake-codex integration (CODEX_BINARY points at a test script; never real codex)
// ---------------------------------------------------------------------------

const FAKE_CODEX_SCRIPT = `#!/usr/bin/env bash
trap "exit 143" TERM
printf '%s\\n' "$*" >> "$CODEX_FAKE_LOG"

# Verify stdin is closed/ignored (/dev/null) when running exec; fail loudly if
# stdin is a pipe/tty that could block real codex.
if [[ "$1" == "exec" ]]; then
  if [[ -t 0 ]] || [[ -p /dev/stdin ]]; then
    echo '{"type":"turn.failed","error":{"message":"stdin was not closed"}}'
    exit 0
  fi
fi

if [[ "$1" == "--version" ]]; then
  echo "codex-cli 0.172.0-test"
  exit 0
fi

if [[ "$1" == "login" && "$2" == "status" ]]; then
  if [[ "$CODEX_FAKE_AUTH" == "fail" ]]; then
    echo "Not logged in" >&2
    exit 1
  fi
  echo "Logged in using ChatGPT"
  exit 0
fi

if [[ "$1" == "debug" && "$2" == "models" ]]; then
  cat <<'EOF'
{"models":[{"slug":"gpt-6.2-sol","display_name":"GPT-6.2-Sol","visibility":"list"},{"slug":"hidden-model","display_name":"Hidden","visibility":"hide"}]}
EOF
  exit 0
fi

PROMPT="\${@: -1}"
THREAD_ID="01a23fae-7688-7b53-bb5e-c1f906dbacad"
if [[ "$2" == "resume" ]]; then
  # Args end with: -- <SESSION_ID> <PROMPT>
  ARGS=("$@")
  COUNT=\${#ARGS[@]}
  THREAD_ID="\${ARGS[$((COUNT - 2))]}"
fi

if [[ "$PROMPT" == *"MAKE-TURN-FAILED"* ]]; then
  echo '{"type":"thread.started","thread_id":"01a23fae-9fb4-7ea0-9cb9-439f844a750e"}'
  echo '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata warning"}}'
  echo '{"type":"turn.started"}'
  echo '{"type":"error","message":"The '\''nonexistent-model'\'' model is not supported when using Codex with a ChatGPT account."}'
  echo '{"type":"turn.failed","error":{"message":"The '\''nonexistent-model'\'' model is not supported when using Codex with a ChatGPT account."}}'
  exit 0
fi

if [[ "$PROMPT" == *"MAKE-WARN-ONLY"* ]]; then
  echo "{\\"type\\":\\"thread.started\\",\\"thread_id\\":\\"$THREAD_ID\\"}"
  echo '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Non-fatal metadata notice"}}'
  echo '{"type":"turn.started"}'
  echo '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"WARN-OK"}}'
  echo '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}'
  exit 0
fi

if [[ "$PROMPT" == *"MAKE-UNKNOWN-ITEMS"* ]]; then
  echo "{\\"type\\":\\"thread.started\\",\\"thread_id\\":\\"$THREAD_ID\\"}"
  echo '{"type":"turn.started"}'
  echo '{"type":"item.completed","item":{"id":"i1","type":"reasoning","text":"analyzing"}}'
  echo '{"type":"item.completed","item":{"id":"i2","type":"file_change","changes":[{"path":"foo.txt","kind":"add"}]}}'
  echo '{"type":"item.started","item":{"id":"i3","type":"mcp_tool_call","tool":"docs"}}'
  echo '{"type":"item.completed","item":{"id":"i4","type":"web_search","query":"codex"}}'
  echo '{"type":"item.completed","item":{"id":"i5","type":"todo_list","items":[{"text":"one"}]}}'
  echo '{"type":"item.completed","item":{"id":"i6","type":"exotic_future_event","payload":123}}'
  echo '{"type":"item.completed","item":{"id":"i7","type":"agent_message","text":"FIRST"}}'
  echo '{"type":"item.completed","item":{"id":"i8","type":"agent_message","text":"LAST-ANSWER"}}'
  echo '{"type":"turn.completed","usage":{"input_tokens":20,"output_tokens":8}}'
  exit 0
fi

if [[ "$PROMPT" == *"MAKE-NONZERO-PARTIAL"* ]]; then
  echo "{\\"type\\":\\"thread.started\\",\\"thread_id\\":\\"$THREAD_ID\\"}"
  echo '{"type":"turn.started"}'
  echo '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"working partial output"}}'
  exit 1
fi

if [[ "$PROMPT" == *"MAKE-IDLE-SILENT"* ]]; then
  echo "{\\"type\\":\\"thread.started\\",\\"thread_id\\":\\"$THREAD_ID\\"}"
  echo '{"type":"turn.started"}'
  exec sleep 30
fi

if [[ "$PROMPT" == *"MAKE-SLEEP"* ]]; then
  if [[ -n "$CODEX_FAKE_PIDFILE" ]]; then echo $$ > "$CODEX_FAKE_PIDFILE"; fi
  exec sleep 30
fi

echo "{\\"type\\":\\"thread.started\\",\\"thread_id\\":\\"$THREAD_ID\\"}"
echo '{"type":"turn.started"}'
echo '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Working on it."}}'
echo '{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"/bin/bash -lc ls","exit_code":null,"status":"in_progress"}}'
echo '{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"/bin/bash -lc ls","exit_code":0,"status":"completed"}}'
echo '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"FAKE-CODEX-DONE"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":12}}'
exit 0
`;

describe("codex client against fake binary", () => {
  let tmpDir;
  let fakeHome;
  let fakeBinPath;
  let fakeLog;
  let fakePidFile;

  beforeEach(() => {
    tmpDir = createTmpDir("codex-fake");
    setupTestEnv(tmpDir);
    fakeHome = path.join(tmpDir, "codex-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.writeFileSync(path.join(fakeHome, "auth.json"), '{"tokens":{}}', "utf8");

    fakeBinPath = path.join(tmpDir, "fake-codex");
    fs.writeFileSync(fakeBinPath, FAKE_CODEX_SCRIPT, { mode: 0o755 });
    fakeLog = path.join(tmpDir, "codex-args.log");
    fakePidFile = path.join(tmpDir, "codex-sleep.pid");

    setEnv({
      CODEX_BINARY: fakeBinPath,
      CODEX_HOME: fakeHome,
      OPENAI_API_KEY: undefined,
      CODEX_FAKE_LOG: fakeLog,
      CODEX_FAKE_PIDFILE: fakePidFile,
      CODEX_FAKE_AUTH: undefined,
      CODEX_MODEL: undefined,
      CODEX_EFFORT: undefined,
      CODEX_EXEC_TIMEOUT_MS: undefined,
      CODEX_IDLE_TIMEOUT_MS: undefined,
      CODEX_MAX_IDLE_EXTENSIONS: undefined,
      OPENCODE_PROMPT_TIMEOUT_MS: undefined,
      OPENCODE_IDLE_TIMEOUT_MS: undefined,
      OPENCODE_MAX_IDLE_EXTENSIONS: undefined,
    });
    _resetAuthProbeCache();
  });

  afterEach(() => {
    cleanupTmpDir(tmpDir);
  });

  const loggedArgs = () => fs.readFileSync(fakeLog, "utf8");

  it("capability check passes with auth.json and login status fallback, fails when unauthenticated", async () => {
    const cap = await getCapability();
    assert.equal(cap.ok, true);
    assert.equal(cap.version, "codex-cli 0.172.0-test");
    assert.equal(cap.authPresent, true);
    assert.equal(await isServerRunning(), true);

    fs.rmSync(path.join(fakeHome, "auth.json"));
    _resetAuthProbeCache();
    assert.equal((await getCapability()).ok, true);

    setEnv({ CODEX_FAKE_AUTH: "fail" });
    _resetAuthProbeCache();
    const failCap = await getCapability();
    assert.equal(failCap.ok, false);
    assert.equal(failCap.authPresent, false);
    await assert.rejects(() => ensureServer(), /not logged in/);
  });

  it("connect and createSession follow the CLI transport contract", async () => {
    const conn = await backendConnect({ cwd: "/tmp", backend: "codex" });
    assert.equal(conn.backend, "codex");
    assert.equal(conn.serverInfo.url, "codex:cli");
    const sess = await conn.createSession({ title: "t" });
    assert.equal(sess.id, null);
    assert.equal(sess.backend, "codex");
    assert.equal(sess.pending, true);
  });

  it("sendPrompt runs codex exec with stdin closed, captures thread_id and last agent_message, and forwards progress", async () => {
    const client = createClient({ directory: tmpDir });
    const progress = [];
    const res = await client.sendPrompt(null, "do work", {
      agent: "coder",
      onProgress: (line) => progress.push(line),
    });

    assert.equal(res.parts[0].text, "FAKE-CODEX-DONE");
    assert.equal(res.info.backend, "codex");
    assert.equal(res.codex.thread_id, "01a23fae-7688-7b53-bb5e-c1f906dbacad");
    assert.ok(progress.some((l) => l.includes("session started (01a23fae-7688-7b53-bb5e-c1f906dbacad)")));
    assert.ok(progress.some((l) => l.includes("tool: command (/bin/bash -lc ls)")));
    assert.ok(progress.some((l) => l.includes("tool: command completed (exit 0: /bin/bash -lc ls)")));
    assert.ok(progress.some((l) => l.includes("agent: FAKE-CODEX-DONE")));
  });

  it("sendPrompt resumes via codex exec resume without -C or -s", async () => {
    const client = createClient({ directory: tmpDir });
    const res = await client.sendPrompt("thread-resume-99", "continue", { agent: "coder" });
    assert.equal(res.codex.thread_id, "thread-resume-99");
    const log = loggedArgs();
    const resumeLine = log.split("\n").find((l) => l.startsWith("exec resume --json"));
    assert.ok(resumeLine, `expected exec resume line in log: ${log}`);
    assert.ok(resumeLine.includes("thread-resume-99"));
    assert.equal(resumeLine.includes(" -s "), false);
    assert.equal(resumeLine.includes(" -C "), false);
    assert.ok(resumeLine.includes('sandbox_mode="workspace-write"'));
  });

  it("a resumed read-only seat stays read-only", () => {
    const args = buildExecArgs("again", { agent: "reviewer", sessionId: "t-1" });
    assert.ok(args.includes('sandbox_mode="read-only"'));
  });

  it("sendPrompt throws on turn.failed (exit 0) and records thread_id on error", async () => {
    const client = createClient({ directory: tmpDir });
    const err = await client.sendPrompt(null, "MAKE-TURN-FAILED", {}).then(
      () => { throw new Error("should have thrown"); },
      (e) => e,
    );
    assert.match(err.message, /nonexistent-model.*not supported/);
    assert.equal(err.conversationId, "01a23fae-9fb4-7ea0-9cb9-439f844a750e");
  });

  it("sendPrompt treats item.completed error as warning only and tolerates unknown item types", async () => {
    const client = createClient({ directory: tmpDir });
    const progress = [];
    const warnRes = await client.sendPrompt(null, "MAKE-WARN-ONLY", {
      onProgress: (l) => progress.push(l),
    });
    assert.equal(warnRes.parts[0].text, "WARN-OK");
    assert.match(warnRes.warning, /Non-fatal metadata notice/);
    assert.ok(progress.some((l) => l.includes("warning: Non-fatal metadata notice")));

    const unkRes = await client.sendPrompt(null, "MAKE-UNKNOWN-ITEMS", {
      onProgress: (l) => progress.push(l),
    });
    assert.equal(unkRes.parts[0].text, "LAST-ANSWER");
    assert.ok(progress.some((l) => l.includes("exotic_future_event")));
  });

  it("listProviders returns models from codex debug models with visibility === 'list'", async () => {
    const client = createClient({ directory: tmpDir });
    const providers = await client.listProviders();
    assert.deepEqual(providers.connected, ["gpt-6.2-sol"]);
    assert.deepEqual(providers.all, [{ id: "gpt-6.2-sol", name: "GPT-6.2-Sol" }]);
  });

  it("getSessionDiff uses git working tree including untracked files", async () => {
    const repo = path.join(tmpDir, "repo");
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "a.txt"), "one\ntwo\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "new\n", "utf8");

    const client = createClient({ directory: repo });
    const diff = await client.getSessionDiff("ignored");
    assert.deepEqual(diff.files.map((f) => f.path).sort(), ["a.txt", "b.txt"]);
  });

  it("abortSession kills an in-flight process", async () => {
    const client = createClient({ directory: tmpDir });
    const pending = client.sendPrompt(null, "MAKE-SLEEP", { timeoutMs: 60_000 });
    await new Promise((r) => setTimeout(r, 400));
    const pid = Number(fs.readFileSync(fakePidFile, "utf8").trim());
    assert.ok(pid > 0);
    assert.equal(await client.abortSession(null), true);
    await assert.rejects(() => pending);
    await new Promise((r) => setTimeout(r, 300));
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
    assert.equal(await client.abortSession("no-such-thread"), false);
  });

  it("idle watchdog kills silent codex process with IDLE_TIMEOUT", async () => {
    setEnv({ CODEX_IDLE_TIMEOUT_MS: "60" });
    const client = createClient({ directory: tmpDir });
    const err = await client.sendPrompt(null, "MAKE-IDLE-SILENT", { timeoutMs: 10_000 }).then(
      () => { throw new Error("should have thrown"); },
      (e) => e,
    );
    assert.equal(err.codexStatus, "IDLE_TIMEOUT");
    assert.match(err.message, /CODEX_IDLE_TIMEOUT_MS=60/);
    assert.equal(err.conversationId, "01a23fae-7688-7b53-bb5e-c1f906dbacad");
  });

  it("buildCodexPrompt prepends seat prompt when available", () => {
    const seatTmp = fs.mkdtempSync(path.join(tmpDir, "seat-"));
    setEnv({ XDG_CONFIG_HOME: seatTmp });
    const dir = path.join(seatTmp, "opencode", "agent");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "coder.md"), "---\nmodel: x\n---\n\nBe thorough.\n");
    const full = buildCodexPrompt("Fix bug.", { agent: "coder" });
    assert.match(full, /Be thorough\./);
    assert.match(full, /Fix bug\./);
    assert.ok(full.indexOf("Be thorough.") < full.indexOf("Fix bug."));
  });

  it("handler-level: companion task --backend codex persists thread_id via effectiveSessionId", () => {
    const workDir = path.join(tmpDir, "work");
    const dataDir = path.join(tmpDir, "opencode-companion-data");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const stdout = execFileSync(
      process.execPath,
      [COMPANION_SCRIPT, "task", "--backend", "codex", "--write", "do something simple"],
      {
        cwd: workDir,
        env: {
          ...process.env,
          CODEX_BINARY: fakeBinPath,
          CODEX_HOME: fakeHome,
          CODEX_FAKE_LOG: fakeLog,
          CLAUDE_PLUGIN_DATA: dataDir,
          OPENCODE_COMPANION_DATA: dataDir,
          OPENCODE_COMPANION_SESSION_ID: "codex-handler-test",
        },
        encoding: "utf8",
      },
    );

    assert.match(stdout, /FAKE-CODEX-DONE/);
    setEnv({ CLAUDE_PLUGIN_DATA: dataDir, OPENCODE_COMPANION_DATA: dataDir });
    const state = loadState(workDir);
    assert.equal(state.jobs.length, 1);
    const job = state.jobs[0];
    assert.equal(job.status, "completed");
    assert.equal(job.backend, "codex");
    assert.equal(job.opencodeSessionId, "01a23fae-7688-7b53-bb5e-c1f906dbacad");
    const logText = fs.readFileSync(job.logFile, "utf8");
    assert.match(logText, /Connecting to Codex/);
  });

  it("handler-level: detached reviewer and adversary tasks use Codex Astra at xhigh", () => {
    setEnv({
      OPENCODE_BACKEND: undefined,
      CLAUDE_PLUGIN_ROOT: undefined,
      AGY_BINARY: path.join(tmpDir, "missing-agy"),
    });
    for (const agent of ["reviewer", "adversary"]) {
      const workDir = path.join(tmpDir, agent);
      fs.mkdirSync(workDir);
      const opts = {
        cwd: workDir,
        stdio: ["ignore", "ignore", "inherit"],
        timeout: 5000,
      };
      execFileSync(
        process.execPath,
        [COMPANION_SCRIPT, "task", "--background", "--agent", agent, `check ${agent}`],
        opts,
      );
      const queuedJob = loadState(workDir).jobs[0];
      assert.ok(queuedJob, `missing ${agent} job`);
      execFileSync(
        process.execPath,
        [COMPANION_SCRIPT, "wait-and-result", "--max-wait", "3", queuedJob.id],
        opts,
      );
      const job = loadState(workDir).jobs.find((entry) => entry.id === queuedJob.id);
      assert.equal(job.status, "completed", job.errorMessage);
      assert.equal(job.backend, "codex");
      const execLine = loggedArgs().split("\n").find((line) => line.startsWith(`exec --json -C ${workDir} `));
      assert.match(execLine, /-s read-only -m gpt-6\.3-astra -c model_reasoning_effort=xhigh(?: |$)/);
    }
  });

  it("__test exposes resolved timeout knobs", () => {
    setEnv({ CODEX_EXEC_TIMEOUT_MS: "12345", CODEX_IDLE_TIMEOUT_MS: "2345", CODEX_MAX_IDLE_EXTENSIONS: "3" });
    assert.equal(__test.execTimeoutMs(), 12345);
    assert.equal(__test.idleTimeoutMs(), 2345);
    assert.equal(__test.maxIdleExtensions(), 3);
  });

  it("nonzero exit without turn.completed is an error even with intermediate agent_message, keeping partial text", async () => {
    const client = createClient({ directory: tmpDir });
    const err = await client.sendPrompt(null, "MAKE-NONZERO-PARTIAL", {}).then(
      () => { throw new Error("should have thrown"); },
      (e) => e,
    );
    assert.equal(err.codexStatus, "EXIT_NONZERO");
    assert.equal(err.partialText, "working partial output");
    assert.match(err.message, /exited 1 without completing turn/);
    assert.match(err.message, /working partial output/);
    assert.equal(err.conversationId, "01a23fae-7688-7b53-bb5e-c1f906dbacad");
  });

  it("handler-level: task --backend codex --agent coder without --write runs read-only", () => {
    const workDir = path.join(tmpDir, "ro-work");
    const dataDir = path.join(tmpDir, "opencode-companion-data-ro");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    execFileSync(
      process.execPath,
      [COMPANION_SCRIPT, "task", "--backend", "codex", "--agent", "coder", "read only check"],
      {
        cwd: workDir,
        env: {
          ...process.env,
          CODEX_BINARY: fakeBinPath,
          CODEX_HOME: fakeHome,
          CODEX_FAKE_LOG: fakeLog,
          CLAUDE_PLUGIN_DATA: dataDir,
          OPENCODE_COMPANION_DATA: dataDir,
        },
        encoding: "utf8",
      },
    );
    const log = loggedArgs();
    assert.match(log, /-s read-only\b/, "without --write, coder must run codex read-only");
    assert.doesNotMatch(log, /-s workspace-write\b/);
  });

  it("handler-level: --resume-last resumes on the fallback backend that owns session id and never crosses backends", () => {
    const workDir = path.join(tmpDir, "resume-work");
    const dataDir = path.join(tmpDir, "opencode-companion-data-res");
    const agyHome = path.join(tmpDir, "agy-home");
    const agyBinDir = path.join(tmpDir, "agy-bin");
    const agyLog = path.join(tmpDir, "agy-resume.log");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(agyHome, ".gemini", "antigravity-cli"), { recursive: true });
    fs.writeFileSync(
      path.join(agyHome, ".gemini", "antigravity-cli", "settings.json"),
      JSON.stringify({ permissions: { allow: ["command(ls)"], deny: ["command(sudo)"] } }),
      "utf8",
    );
    fs.mkdirSync(agyBinDir, { recursive: true });
    const fakeAgy = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${agyLog}"
if [[ "$1" == "--version" ]]; then echo "9.9.9-test"; exit 0; fi
if [[ "$1" == "models" ]]; then
  if [[ "$AGY_FAKE_AUTH" == "fail" ]]; then echo "not logged in" >&2; exit 1; fi
  printf 'model-a\\tModel A\\n'; exit 0
fi
echo '{"event":"result","result":{"conversation_id":"agy-fresh-conv","status":"SUCCESS","response":"AGY-OK"}}'
`;
    const fakeAgyPath = path.join(agyBinDir, "agy");
    fs.writeFileSync(fakeAgyPath, fakeAgy, { mode: 0o755 });

    const baseEnv = {
      ...process.env,
      HOME: agyHome,
      AGY_BINARY: fakeAgyPath,
      CODEX_BINARY: fakeBinPath,
      CODEX_HOME: fakeHome,
      CODEX_FAKE_LOG: fakeLog,
      CLAUDE_PLUGIN_DATA: dataDir,
      OPENCODE_COMPANION_DATA: dataDir,
      OPENCODE_COMPANION_SESSION_ID: "resume-fb-sess",
      OPENCODE_BACKEND: undefined,
    };

    // 1. Coder primary (agy) fails not logged in -> falls back to codex.
    execFileSync(
      process.execPath,
      [COMPANION_SCRIPT, "task", "--write", "--review-rounds", "0", "--agent", "coder", "initial work"],
      {
        cwd: workDir,
        env: { ...baseEnv, AGY_FAKE_AUTH: "fail" },
        encoding: "utf8",
      },
    );
    setEnv({ CLAUDE_PLUGIN_DATA: dataDir, OPENCODE_COMPANION_DATA: dataDir });
    const firstJob = loadState(workDir).jobs[0];
    assert.equal(firstJob.backend, "codex");
    assert.equal(firstJob.sessionBackend, "codex");
    assert.equal(firstJob.opencodeSessionId, "01a23fae-7688-7b53-bb5e-c1f906dbacad");

    // 2. --resume-last without --backend (agy now healthy): must resume on codex, NOT pass codex thread id to agy.
    fs.writeFileSync(agyLog, "", "utf8");
    fs.writeFileSync(fakeLog, "", "utf8");
    execFileSync(
      process.execPath,
      [COMPANION_SCRIPT, "task", "--resume-last", "--write", "--review-rounds", "0", "--agent", "coder", "follow up"],
      {
        cwd: workDir,
        env: { ...baseEnv, AGY_FAKE_AUTH: undefined },
        encoding: "utf8",
      },
    );
    const codexResumeLog = fs.readFileSync(fakeLog, "utf8");
    assert.match(codexResumeLog, /exec resume --json.*01a23fae-7688-7b53-bb5e-c1f906dbacad/);
    assert.equal(fs.readFileSync(agyLog, "utf8").includes("01a23fae-7688-7b53-bb5e-c1f906dbacad"), false);

    // 3. --resume-last with explicit --backend agy: must warn and start fresh without passing codex thread id.
    fs.writeFileSync(agyLog, "", "utf8");
    execFileSync(
      process.execPath,
      [COMPANION_SCRIPT, "task", "--resume-last", "--backend", "agy", "fresh on agy"],
      {
        cwd: workDir,
        env: { ...baseEnv, AGY_FAKE_AUTH: undefined },
        encoding: "utf8",
      },
    );
    const agyArgs = fs.readFileSync(agyLog, "utf8");
    assert.equal(agyArgs.includes("01a23fae-7688-7b53-bb5e-c1f906dbacad"), false, "must never pass codex thread id to agy");
    assert.equal(agyArgs.includes("--conversation"), false, "explicit mismatched backend must start fresh");
  });
});
