import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { saveState, loadState } from "../plugins/opencode/scripts/lib/state.mjs";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const COMPANION_SCRIPT = path.join(
  TESTS_DIR,
  "..",
  "plugins",
  "opencode",
  "scripts",
  "opencode-companion.mjs",
);

let tmpDir;
let here;
let elsewhere;

beforeEach(() => {
  tmpDir = createTmpDir("cancel-test");
  process.env.OPENCODE_COMPANION_DATA = tmpDir;

  // Two workspaces with state of their own, as the all-workspaces view sees.
  here = path.join(tmpDir, "here");
  elsewhere = path.join(tmpDir, "elsewhere");
  fs.mkdirSync(here, { recursive: true });
  fs.mkdirSync(elsewhere, { recursive: true });

  saveState(here, {
    jobs: [{ id: "job-here", type: "task", status: "running", workspacePath: here }],
  });
  saveState(elsewhere, {
    jobs: [{ id: "job-far", type: "task", status: "running", workspacePath: elsewhere }],
  });
});

afterEach(() => {
  cleanupTmpDir(tmpDir);
});

function runCancel(args, cwd = here) {
  return spawnSync(process.execPath, [COMPANION_SCRIPT, "cancel", ...args], {
    cwd,
    env: { ...process.env, OPENCODE_COMPANION_DATA: tmpDir, CLAUDE_PLUGIN_DATA: tmpDir },
    encoding: "utf8",
  });
}

describe("cancel --workspace", () => {
  it("cancels a job in another workspace when that workspace is named", () => {
    const res = runCancel(["--workspace", elsewhere, "job-far"]);
    assert.equal(res.status, 0, res.stderr);

    // cancel marks the job failed with an explicit reason rather than
    // inventing a "cancelled" status; what matters here is that the job in the
    // NAMED workspace stopped being active.
    const job = loadState(elsewhere).jobs.find((j) => j.id === "job-far");
    assert.equal(job.status, "failed");
    assert.match(job.errorMessage, /Canceled by user/);
  });

  it("leaves the current workspace's jobs alone when another is named", () => {
    runCancel(["--workspace", elsewhere, "job-far"]);
    assert.equal(loadState(here).jobs.find((j) => j.id === "job-here").status, "running");
  });

  it("without --workspace it still only sees the current workspace", () => {
    const res = runCancel(["job-far"]);
    assert.match(res.stdout + res.stderr, /No active job to cancel/);
    assert.equal(loadState(elsewhere).jobs.find((j) => j.id === "job-far").status, "running");
  });

  it("refuses an empty --workspace rather than falling back to the cwd", () => {
    const res = runCancel(["--workspace", "", "job-far"]);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /--workspace requires a directory path/);
  });

  it("reports a workspace that has no state instead of cancelling nothing quietly", () => {
    const missing = path.join(tmpDir, "no-such-workspace");
    fs.mkdirSync(missing, { recursive: true });
    const res = runCancel(["--workspace", missing, "job-far"]);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /No companion state found for workspace/);
  });

  it("refuses to signal a reused or unrelated PID when identity does not match, marking job failed/stale", async () => {
    const dummy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    try {
      await new Promise((r) => setTimeout(r, 100));
      assert.doesNotThrow(() => process.kill(dummy.pid, 0));

      // Case 1: pidStartTime mismatch (simulates OS PID reuse after worker exited).
      saveState(here, {
        jobs: [
          {
            id: "job-reused-pid",
            type: "task",
            status: "running",
            backend: "agy",
            pid: dummy.pid,
            pidStartTime: "1",
            workspacePath: here,
          },
        ],
      });
      const res1 = runCancel(["job-reused-pid"]);
      assert.equal(res1.status, 0, res1.stderr);
      assert.match(res1.stdout, /without signaling PID/);
      assert.doesNotThrow(() => process.kill(dummy.pid, 0), "must not signal unrelated process on pidStartTime mismatch");
      const job1 = loadState(here).jobs.find((j) => j.id === "job-reused-pid");
      assert.equal(job1.status, "failed");
      assert.match(job1.errorMessage, /stale PID/);

      // Case 2: no pidStartTime stored, cmdline is not opencode-companion.mjs.
      saveState(here, {
        jobs: [
          {
            id: "job-wrong-cmdline",
            type: "task",
            status: "running",
            backend: "agy",
            pid: dummy.pid,
            workspacePath: here,
          },
        ],
      });
      const res2 = runCancel(["job-wrong-cmdline"]);
      assert.equal(res2.status, 0, res2.stderr);
      assert.doesNotThrow(() => process.kill(dummy.pid, 0), "must not signal unrelated process on cmdline mismatch");
      const job2 = loadState(here).jobs.find((j) => j.id === "job-wrong-cmdline");
      assert.equal(job2.status, "failed");
      assert.match(job2.errorMessage, /stale PID/);
    } finally {
      try { dummy.kill("SIGKILL"); } catch {}
    }
  });
});

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(cond, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

describe("cancel reaches a detached CLI grandchild", () => {
  it("signals the descendant tree even when the worker dies without a handler", async () => {
    // A stand-in worker: its path ends in opencode-companion.mjs so the cancel
    // identity check accepts it, it installs NO SIGTERM handler, and it spawns
    // a detached CLI (own process group) that in turn runs a long sleep.
    const fixtureDir = path.join(tmpDir, "fixture");
    fs.mkdirSync(fixtureDir, { recursive: true });
    const cliPidFile = path.join(fixtureDir, "cli.pid");
    const workerScript = path.join(fixtureDir, "opencode-companion.mjs");
    fs.writeFileSync(
      workerScript,
      `import { spawn } from "node:child_process";
import fs from "node:fs";
const cli = spawn("bash", ["-c", "sleep 60 & echo $! > ${cliPidFile}.sleep; wait"], { detached: true, stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(cliPidFile)}, String(cli.pid));
setInterval(() => {}, 1000);
`,
    );
    const worker = spawn(process.execPath, [workerScript, "task-worker"], { stdio: "ignore" });
    let cliPid = 0;
    let sleepPid = 0;
    try {
      assert.ok(
        await waitFor(() => fs.existsSync(`${cliPidFile}.sleep`) && fs.existsSync(cliPidFile)),
        "fixture must start",
      );
      cliPid = Number(fs.readFileSync(cliPidFile, "utf8"));
      sleepPid = Number(fs.readFileSync(`${cliPidFile}.sleep`, "utf8").trim());
      assert.ok(pidAlive(cliPid) && pidAlive(sleepPid));

      saveState(here, {
        jobs: [
          { id: "job-tree", type: "task", status: "running", backend: "agy", pid: worker.pid, workspacePath: here },
        ],
      });
      const res = runCancel(["job-tree"]);
      assert.equal(res.status, 0, res.stderr);

      assert.ok(await waitFor(() => !pidAlive(cliPid) && !pidAlive(sleepPid)), "CLI and its shell command must die");
      assert.equal(loadState(here).jobs.find((j) => j.id === "job-tree").status, "failed");
    } finally {
      for (const pid of [worker.pid, cliPid, sleepPid]) {
        if (pid) try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
  });

  it("task-worker termination handlers abort tracked CLI process groups before exiting", async () => {
    const fixtureDir = path.join(tmpDir, "fixture2");
    fs.mkdirSync(fixtureDir, { recursive: true });
    const readyFile = path.join(fixtureDir, "ready");
    const cliPidFile = path.join(fixtureDir, "cli.pid");
    const sleepPidFile = path.join(fixtureDir, "sleep.pid");
    const cliProcessModule = path.join(
      TESTS_DIR, "..", "plugins", "opencode", "scripts", "lib", "cli-process.mjs",
    );
    const script = path.join(fixtureDir, "worker.mjs");
    fs.writeFileSync(
      script,
      `import fs from "node:fs";
import { spawnCli, createProcTracker, installWorkerTerminationHandlers } from ${JSON.stringify(cliProcessModule)};
const tracker = createProcTracker();
const proc = spawnCli("bash", ["-c", "sleep 60 & echo $! > ${sleepPidFile}; wait"], { stdio: "ignore" });
tracker.track("k", proc);
installWorkerTerminationHandlers({ graceMs: 2000 });
fs.writeFileSync(${JSON.stringify(cliPidFile)}, String(proc.pid));
fs.writeFileSync(${JSON.stringify(readyFile)}, "1");
setInterval(() => {}, 1000);
`,
    );
    const worker = spawn(process.execPath, [script], { stdio: "ignore" });
    let cliPid = 0;
    let sleepPid = 0;
    try {
      assert.ok(await waitFor(() => fs.existsSync(readyFile) && fs.existsSync(sleepPidFile)));
      cliPid = Number(fs.readFileSync(cliPidFile, "utf8"));
      sleepPid = Number(fs.readFileSync(sleepPidFile, "utf8").trim());
      assert.ok(pidAlive(cliPid) && pidAlive(sleepPid));

      process.kill(worker.pid, "SIGTERM");
      assert.ok(await waitFor(() => worker.exitCode !== null || worker.signalCode !== null), "worker must exit");
      assert.ok(await waitFor(() => !pidAlive(cliPid) && !pidAlive(sleepPid)), "tracked CLI group must be killed");
    } finally {
      for (const pid of [worker.pid, cliPid, sleepPid]) {
        if (pid) try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
  });
});

function runMarkKilled(args, cwd = here) {
  return spawnSync(process.execPath, [COMPANION_SCRIPT, "mark-killed", ...args], {
    cwd,
    env: { ...process.env, OPENCODE_COMPANION_DATA: tmpDir, CLAUDE_PLUGIN_DATA: tmpDir },
    encoding: "utf8",
  });
}

describe("mark-killed", () => {
  it("fails a running job in the named workspace with the oco reason", () => {
    const res = runMarkKilled(["--workspace", elsewhere, "job-far"]);
    assert.equal(res.status, 0, res.stderr);
    const job = loadState(elsewhere).jobs.find((j) => j.id === "job-far");
    assert.equal(job.status, "failed");
    assert.equal(job.phase, "failed");
    assert.equal(job.errorMessage, "Killed from oco");
    assert.ok(job.completedAt && job.updatedAt);
    assert.equal(loadState(here).jobs.find((j) => j.id === "job-here").status, "running");
  });

  it("marks queued and other non-terminal statuses too", () => {
    saveState(here, {
      jobs: [{ id: "job-q", type: "task", status: "queued", workspacePath: here }],
    });
    const res = runMarkKilled(["job-q", "--json"]);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { jobId: "job-q", marked: true, status: "failed" });
    assert.equal(loadState(here).jobs[0].status, "failed");
  });

  it("leaves a terminal job untouched and exits 0", () => {
    saveState(here, {
      jobs: [
        {
          id: "job-done",
          type: "task",
          status: "completed",
          errorMessage: "orig",
          completedAt: "2020-01-01T00:00:00.000Z",
          workspacePath: here,
        },
      ],
    });
    const res = runMarkKilled(["job-done"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /already completed/);
    const job = loadState(here).jobs[0];
    assert.equal(job.status, "completed");
    assert.equal(job.errorMessage, "orig");
    assert.equal(job.completedAt, "2020-01-01T00:00:00.000Z");
  });

  it("exits nonzero for an unknown job and for a missing id", () => {
    const res = runMarkKilled(["no-such-job"]);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Job not found/);
    const res2 = runMarkKilled([]);
    assert.notEqual(res2.status, 0);
  });

  it("is listed in the usage text", () => {
    const res = runMarkKilled(["--help"]);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /mark-killed <job-id>/);
    const unknown = spawnSync(process.execPath, [COMPANION_SCRIPT, "bogus"], { encoding: "utf8" });
    assert.match(unknown.stderr, /mark-killed/);
  });
});
