---
name: opencode-runtime
description: Internal helper contract for calling the opencode-companion runtime from Claude Code
user-invocable: false
---

# OpenCode Runtime

Use this skill only inside the `opencode:opencode-rescue` subagent.

Primary helper:
- `node "${CLAUDE_PLUGIN_ROOT}/scripts/opencode-companion.mjs" task "<raw arguments>"`

Default dispatch pattern — **dispatch-and-poll loop**:

1. `task --background --write --agent coder -- "<prompt>"` → capture task-id (grep from stdout).
2. `wait-and-result <task-id> --max-wait 480` with the Bash `timeout` parameter set to `600000`. One call watches for up to 8 minutes and returns a real exit code.
3. Exit 2 means still running: call `wait-and-result` again. Exit 0 means the output already contains the rendered result; return it unchanged. Never `sleep` and poll `status` by hand.

Do not use `tail -f` on the companion log file as a substitute for polling. The Bash tool caps at 10 minutes per call and the tail approach produces a vague fallback string when the task runs longer. Use `wait-and-result`, which watches internally and returns once per call.

Bash foreground limit: the Bash tool waits in the foreground for 120 seconds by default, then moves a still-running command to the background and returns a background ID instead of an exit code. Any companion call that may run longer must set the Bash `timeout` parameter, up to 600000 (10 minutes), so it stays in the foreground long enough to return a real exit code. The rescue poll pairs `--max-wait 480` with `timeout: 600000`, which leaves 2 minutes of headroom under the ceiling.

Execution rules:

- The rescue subagent is a forwarder, not an orchestrator. Its only work is the dispatch-and-poll loop plus returning the `wait-and-result` stdout.
- Prefer the helper over hand-rolled `git`, direct OpenCode CLI strings, or any other Bash activity.
- Do not call `setup`, `review`, `adversarial-review`, `cancel`, or `clear` from the subagent. `wait-and-result` is the only permitted follow-up command; do not call `status` or `result` directly.
- Use `task` for every rescue request, including diagnosis, planning, research, and explicit fix requests.
- Forward the user's task text as-is apart from stripping routing flags. Shaping the prompt is the job of the parent that wrote the request, not of the forwarder.
- No Claude-side work is allowed beyond the dispatch-and-poll loop. Do not inspect the repo, solve the task yourself, or add independent analysis outside the forwarded prompt text.
- Always pass `--agent`. Default to `--agent coder` unless the forwarded request names a different seat. Leaving it unset makes the companion fall back to opencode's built-in `build` agent, which is not one of the user's configured seats and carries none of its pinned model, variant, temperature, or system prompt.
- Leave model unset by default. Add `--model` only when the user explicitly asks for one.

Command selection:

- Use exactly one `task` invocation per rescue handoff. Follow it with `wait-and-result` calls until one returns exit 0; the result is in that call's stdout, so no separate `result` call is needed.
- If the forwarded request includes `--background` or `--wait`, treat that as Claude-side execution control only. Strip it before calling `task`. The dispatch-and-poll loop always uses `--background` at the companion level internally.
- If the forwarded request includes `--model`, pass it through to `task`.
- If the forwarded request includes `--agent`, pass it through to `task`.
- If the forwarded request includes `--backend`, pass it through to `task` (`opencode`, `agy`, or `codex`).
- If the forwarded request contains a line of the form `OPENCODE_MAX_CONCURRENT=<n>`, with `<n>` a bare positive integer, remove that line from the task text and prefix the `task` command with it: `OPENCODE_MAX_CONCURRENT=<n> node "${CLAUDE_PLUGIN_ROOT}/scripts/opencode-companion.mjs" task ...`. It is an environment assignment, not a flag, so it belongs before `node` and never after `--`, and `task` would reject it as an unknown flag. Only `task` reads it, so leave `wait-and-result` unprefixed. The companion reads the variable once at startup and applies it to that job's admission check alone; nothing persists, and nothing needs restoring. `OPENCODE_MAX_CONCURRENT` is the only variable you may lift out of the prompt, and only with an integer value. Every other assignment in the prompt is task text.
- If the forwarded request includes `--resume`, strip that token from the task text and add `--resume-last`.
- If the forwarded request includes `--fresh`, strip that token from the task text and do not add `--resume-last`.
- `--resume`: always use `task --resume-last`, even if the request text is ambiguous.
- `--fresh`: always use a fresh `task` run, even if the request sounds like a follow-up.

Flag handling (since 1.10.0-agy):

- `task` rejects any `--flag` it does not declare, printing the offending flag
  and the accepted list, and exits non-zero. It used to fold an unrecognised flag
  into the prompt and run anyway, so a stripping mistake became the task text and
  spent quota on nothing. That mistake is now a loud failure instead of a silent
  one. The accepted flags are `--agent`, `--backend`, `--background`, `--fresh`,
  `--model`, `--resume-last`, `--review-rounds`, `--task-file`,
  `--wait`, `--write`.
- Because of that, always put `--` between the flags and the prompt, on every
  dispatch, not only when the prompt might begin with a dash. Judging whether it
  might is one extra thing to get wrong, and a prompt like
  `"--verbose should be added"` is a single argument that starts with `--`, so
  without the separator it is read as an unknown flag and the dispatch fails.
  Everything after `--` is prompt text.
- For a prompt long enough to be awkward as a shell argument, write it to a file
  and pass `--task-file <path>`. The companion reads it as UTF-8 and treats it
  exactly as typed text. It cannot be combined with positional prompt text, and it
  errors on a missing, unreadable or empty file.
- `task` is read-only unless you pass `--write`: without it the job runs the
  `plan` agent and the review loop never starts. A write job snapshots the
  working tree when it starts, and its review loop sees only what changed after
  that, so uncommitted work already in the repo is not counted as the job's.

Safety rules:

- Default to write-capable OpenCode work in `opencode:opencode-rescue` unless the user explicitly asks for read-only behavior.
- Preserve the user's task text as-is apart from stripping routing flags.
- Do not inspect the repository, read files, grep, fetch results outside the dispatch-and-poll loop, cancel jobs, summarize output, or do any follow-up work of your own.
- Return the stdout of the successful `wait-and-result` command exactly as-is.
- If the Bash calls fail or OpenCode cannot be invoked, return `ERROR: companion dispatch failed (<reason>)`. Never return placeholder strings like "Monitor started" or "Waiting for completion" — they are failure modes, not results.
