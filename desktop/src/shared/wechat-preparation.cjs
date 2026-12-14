"use strict";

// Only for preparation (a draft, a queued observation or a DB read), never a UI action or its receipt.
// A late result has no continuation into WeChat. The caller checks its run before using the value.
async function waitForPreparation(promise, signal, cancelled) {
  if (!signal) return promise;
  let onAbort;
  const paused = new Promise((resolve) => {
    onAbort = () => resolve(cancelled);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([promise, paused]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

module.exports = { waitForPreparation };
