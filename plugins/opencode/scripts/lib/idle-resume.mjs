// One automatic resume for an agy write run that the idle watchdog killed while
// a command was still running. The kill takes that command down too, but the
// conversation and the edits survive, so agy can pick up where it stopped.

const IDLE_RESUME_PROMPT = [
  "Your previous turn was stopped because it produced no output for too long while a command was still running.",
  "That command was killed with it, so do not wait for it and do not trust its partial output.",
  "Your file edits are still in place. Check them first with `git status` and `git diff`, and do not redo finished work.",
  "Then rerun the command if the task still needs it, in smaller or faster parts where possible,",
  "because another long silence ends this run for good. Finish the original task and report the result.",
].join(" ");

/** @returns {boolean} */
function canResume(err, opts) {
  return Boolean(
    opts.write &&
      err?.agyStatus === "IDLE_TIMEOUT" &&
      err.backgroundCommand &&
      err.conversationId &&
      !(Number.isFinite(opts.deadline) && Date.now() >= opts.deadline),
  );
}

/**
 * client.sendPrompt, plus a single resume after an idle kill. Every other
 * failure, and a failure of the resumed run, is thrown unchanged.
 * @param {{sendPrompt: Function}} client
 * @param {string|null} sessionId
 * @param {string} prompt
 * @param {object} opts - sendPrompt options
 * @param {{log?: (msg: string) => void, onResume?: (conversationId: string) => void}} [hooks]
 */
export async function sendWithIdleResume(client, sessionId, prompt, opts, { log, onResume } = {}) {
  try {
    return await client.sendPrompt(sessionId, prompt, opts);
  } catch (err) {
    if (!canResume(err, opts)) throw err;
    log?.(`${err.message}. Resuming conversation ${err.conversationId} once.`);
    onResume?.(err.conversationId);
    return client.sendPrompt(err.conversationId, IDLE_RESUME_PROMPT, {
      ...opts,
      ...(opts.resumeHint
        ? { resumeHint: `${opts.resumeHint} (automatic resume already tried)` }
        : {}),
    });
  }
}
