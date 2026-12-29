import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { effectiveModel } from "../plugins/opencode/scripts/lib/backend.mjs";

describe("effectiveModel", () => {
  const saved = {};
  let home;

  beforeEach(() => {
    for (const k of ["AGY_MODEL", "CODEX_MODEL", "CODEX_HOME"]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    home = fs.mkdtempSync(path.join(os.tmpdir(), "effective-model-"));
    process.env.CODEX_HOME = home;
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("prefers the explicit model, then the backend's env override", () => {
    process.env.AGY_MODEL = "agy-env";
    process.env.CODEX_MODEL = "codex-env";
    assert.equal(effectiveModel("agy", "explicit"), "explicit");
    assert.equal(effectiveModel("agy"), "agy-env");
    assert.equal(effectiveModel("codex", "explicit"), "explicit");
    assert.equal(effectiveModel("codex"), "codex-env");
  });

  it("reads codex's top-level config model and ignores table keys", () => {
    const config = path.join(home, "config.toml");
    fs.writeFileSync(config, 'model_reasoning_effort = "xhigh"\nmodel = "gpt-x"\n');
    assert.equal(effectiveModel("codex"), "gpt-x");
    fs.writeFileSync(config, '[profiles.other]\nmodel = "gpt-y"\n');
    assert.equal(effectiveModel("codex"), undefined);
  });

  it("is unknown when only the backend can tell", () => {
    assert.equal(effectiveModel("agy"), undefined);
    assert.equal(effectiveModel("codex"), undefined);
    assert.equal(effectiveModel("opencode"), undefined);
  });
});
