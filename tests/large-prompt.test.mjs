// Prompts too big for one argv element (Linux: MAX_ARG_STRLEN, 128 KiB) must
// reach the CLI over stdin. Before this, a review of a large diff died with
// `spawn E2BIG`. The CLIs here are fakes that record argv and stdin.

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createClient as createCodex } from "../plugins/opencode/scripts/lib/codex-runner.mjs";
import {
  createClient as createAgy,
  AGY_MAX_PROMPT_BYTES,
} from "../plugins/opencode/scripts/lib/agy-runner.mjs";
import { ARGV_PROMPT_MAX_BYTES } from "../plugins/opencode/scripts/lib/cli-process.mjs";
import { isTransportFailure } from "../plugins/opencode/scripts/lib/fallback.mjs";
import { createTmpDir, cleanupTmpDir, setupTestEnv } from "./helpers.mjs";

const fakeCli = (reply, { readStdin = true } = {}) => `#!/usr/bin/env node
const fs = require("node:fs");
const stdin = ${readStdin} ? fs.readFileSync(0, "utf8") : "";
fs.writeFileSync(process.env.FAKE_CAPTURE, JSON.stringify({ argv: process.argv.slice(2), stdin }));
for (const evt of ${JSON.stringify(reply)}) console.log(JSON.stringify(evt));
`;

const CODEX_REPLY = [
  { type: "thread.started", thread_id: "t-1" },
  { type: "turn.started" },
  { type: "item.completed", item: { id: "i", type: "agent_message", text: "OK" } },
  { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
];
const AGY_REPLY = [
  { event: "init", conversation_id: "c-1", init: {} },
  { event: "result", result: { conversation_id: "c-1", status: "SUCCESS", response: "OK" } },
];

let savedEnv;
let tmpDir;
let capture;

beforeEach(() => {
  savedEnv = { ...process.env };
  tmpDir = createTmpDir("large-prompt");
  setupTestEnv(tmpDir);
  capture = path.join(tmpDir, "capture.json");
  const home = path.join(tmpDir, "home");
  const agyDir = path.join(home, ".gemini", "antigravity-cli");
  fs.mkdirSync(agyDir, { recursive: true });
  fs.writeFileSync(
    path.join(agyDir, "settings.json"),
    JSON.stringify({ permissions: { deny: ["command(sudo)"] } }),
  );
  Object.assign(process.env, {
    HOME: home,
    CODEX_HOME: path.join(tmpDir, "codex-home"),
    AGY_SANDBOX: "0",
    FAKE_CAPTURE: capture,
  });
});

afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  cleanupTmpDir(tmpDir);
});

function install(envVar, reply, opts) {
  const bin = path.join(tmpDir, envVar.toLowerCase());
  fs.writeFileSync(bin, fakeCli(reply, opts), { mode: 0o755 });
  process.env[envVar] = bin;
}
const captured = () => JSON.parse(fs.readFileSync(capture, "utf8"));
const bigPrompt = (bytes) => `HEAD${"x".repeat(bytes)}TAIL`;

describe("large prompts: codex", () => {
  it("sends a new-session prompt over stdin", async () => {
    install("CODEX_BINARY", CODEX_REPLY);
    const prompt = bigPrompt(300_000);
    const res = await createCodex({ directory: tmpDir }).sendPrompt(null, prompt, { agent: "reviewer" });
    assert.equal(res.parts[0].text, "OK");
    const { argv, stdin } = captured();
    assert.deepEqual(argv.slice(-2), ["--", "-"]);
    assert.ok(stdin.endsWith(prompt), "the whole prompt arrives");
  });

  it("sends a resumed prompt over stdin", async () => {
    install("CODEX_BINARY", CODEX_REPLY);
    const prompt = bigPrompt(300_000);
    await createCodex({ directory: tmpDir }).sendPrompt("t-1", prompt, { agent: "reviewer" });
    const { argv, stdin } = captured();
    assert.deepEqual(argv.slice(-3), ["--", "t-1", "-"]);
    assert.ok(stdin.endsWith(prompt));
  });

  it("counts bytes, not characters", async () => {
    install("CODEX_BINARY", CODEX_REPLY);
    const prompt = "€".repeat(60_000); // 60k chars, 180k bytes
    await createCodex({ directory: tmpDir }).sendPrompt(null, prompt, {});
    assert.ok(captured().stdin.endsWith(prompt));
  });

  it("keeps small prompts in argv with nothing on stdin", async () => {
    install("CODEX_BINARY", CODEX_REPLY);
    await createCodex({ directory: tmpDir }).sendPrompt(null, "small", {});
    const { argv, stdin } = captured();
    assert.ok(argv.at(-1).endsWith("small"));
    assert.equal(stdin, "");
  });

  it("survives a CLI that exits without reading stdin", async () => {
    install("CODEX_BINARY", [{ type: "turn.failed", error: { message: "usage limit" } }], { readStdin: false });
    await assert.rejects(
      createCodex({ directory: tmpDir }).sendPrompt(null, bigPrompt(900_000), {}),
      /usage limit/,
    );
  });
});

describe("large prompts: agy", () => {
  it("sends the prompt over stdin and omits --print", async () => {
    install("AGY_BINARY", AGY_REPLY);
    const prompt = bigPrompt(ARGV_PROMPT_MAX_BYTES + 30_000);
    const res = await createAgy({ directory: tmpDir }).sendPrompt("c-1", prompt, { agent: "reviewer" });
    assert.equal(res.parts[0].text, "OK");
    const { argv, stdin } = captured();
    assert.equal(argv.includes("--print"), false);
    assert.equal(argv[argv.indexOf("--conversation") + 1], "c-1");
    assert.ok(stdin.includes(prompt));
  });

  it("keeps small prompts on --print with nothing on stdin", async () => {
    install("AGY_BINARY", AGY_REPLY);
    await createAgy({ directory: tmpDir }).sendPrompt(null, "small", {});
    const { argv, stdin } = captured();
    assert.equal(argv.at(-2), "--print");
    assert.equal(stdin, "");
  });

  it("refuses a prompt agy would silently truncate, without spawning", async () => {
    install("AGY_BINARY", AGY_REPLY);
    const err = await createAgy({ directory: tmpDir })
      .sendPrompt(null, bigPrompt(AGY_MAX_PROMPT_BYTES), {})
      .then(() => assert.fail("should reject"), (e) => e);
    assert.match(err.message, /prompt too large for agy/);
    assert.equal(isTransportFailure(err), false);
    assert.equal(fs.existsSync(capture), false);
  });
});
