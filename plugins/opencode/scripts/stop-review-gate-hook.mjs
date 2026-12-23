#!/usr/bin/env node

// Stop review gate hook for the OpenCode companion.
// When enabled, runs a targeted OpenCode review on Claude's response before
// allowing the session to stop. If issues are found, the stop is blocked.

import process from "node:process";
import fs from "node:fs";
import path from "node:path";
import { resolveWorkspace } from "./lib/workspace.mjs";
import { loadState } from "./lib/state.mjs";
import { isServerRunning, connect, resolveBackendName, isCliBackend } from "./lib/backend.mjs";
import { recentLoopVerdict } from "./lib/review-loop.mjs";

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(import.meta.dirname, "..");

async function main() {
  const workspace = await resolveWorkspace();

  // Check if review gate is enabled
  const state = loadState(workspace);
  if (!state.config?.reviewGate) {
    // Gate is disabled, allow stop
    console.log("ALLOW: Review gate is disabled.");
    return;
  }

  // A dispatch that already ran the reviewer -> coder loop has had this exact
  // diff reviewed minutes ago. Reviewing it again here pays twice for one
  // review, so the loop verdict stands and the gate steps aside — including
  // when the loop ended badly, because in that case its own summary has
  // already told the user what is still open.
  const verdict = recentLoopVerdict(state.jobs);
  if (verdict) {
    console.log(
      `ALLOW: review loop already ran (${verdict.status}, ` +
        `${verdict.fixRounds} fix round(s), ${verdict.openFindings ?? 0} open).`,
    );
    return;
  }

  // Check if server is available
  if (!(await isServerRunning())) {
    const backend = resolveBackendName();
    if (isCliBackend(backend)) {
      console.log(`ALLOW: ${backend} CLI not available.`);
    } else {
      console.log("ALLOW: OpenCode server not running.");
    }
    return;
  }

  // Read the Claude response from stdin (piped by Claude Code)
  let claudeResponse = "";
  if (!process.stdin.isTTY) {
    claudeResponse = await new Promise((resolve) => {
      let data = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => (data += chunk));
      process.stdin.on("end", () => resolve(data));
      // Timeout after 5 seconds of no input
      setTimeout(() => resolve(data), 5000);
    });
  }

  if (!claudeResponse.trim()) {
    console.log("ALLOW: No response to review.");
    return;
  }

  // Load the stop-review-gate prompt template
  const templatePath = path.join(PLUGIN_ROOT, "prompts", "stop-review-gate.md");
  const template = fs.readFileSync(templatePath, "utf8");
  const prompt = template.replace(
    "{{CLAUDE_RESPONSE_BLOCK}}",
    `<claude_response>\n${claudeResponse}\n</claude_response>`
  );

  try {
    const client = await connect({ cwd: workspace });
    const session = await client.createSession({ title: "Stop Review Gate" });

    const response = await client.sendPrompt(session.id, prompt, {
      agent: "plan", // read-only review
      write: false,
    });

    // Extract the verdict
    const text = extractText(response);
    const firstLine = text.trim().split("\n")[0];

    if (firstLine.startsWith("BLOCK")) {
      // Output BLOCK to stderr so Claude Code sees it
      process.stderr.write(`OpenCode review gate: ${firstLine}\n`);
      console.log(firstLine);
      process.exit(1); // Non-zero exit blocks the stop
    } else {
      console.log(firstLine || "ALLOW: No issues found.");
    }
  } catch (err) {
    // On error, allow the stop (don't block on failures)
    console.log(`ALLOW: Review gate error: ${err.message}`);
  }
}

function extractText(response) {
  if (typeof response === "string") return response;
  if (response?.parts) {
    return response.parts
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("\n");
  }
  return JSON.stringify(response);
}

main().catch((err) => {
  console.log(`ALLOW: Unhandled error: ${err.message}`);
  process.exit(0);
});
