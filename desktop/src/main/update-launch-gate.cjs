// 常规更新后台下载；上次已经下好的，打开软件时先装好再进入（每个版本只自动装一次）。关键更新只在启动预算内优先安装，失败或超时始终回到当前版本。
const SETTLED = new Set(["current", "ready", "error", "blocked", "idle", "disabled"]);
const MAX_FAILURES = 3;
const isRoutineUpdate = state => Boolean(state?.nextVersion && state.nextUrgency !== "critical");
const downloadsInBackground = state => isRoutineUpdate(state) && !state.nextPrepared;
// Classification only controls background transfer retries. It must never decide whether the customer gets in.
const DOWNLOAD_FAILURE = /^(?:cloud_(?:http_\d+|timeout|slow|stopped|download_\w+|response_\w+|range_invalid)|download_\w+|stalled)$/iu;
const CONNECTION_FAILURE = /^(?:E(?:CONN\w+|TIMEDOUT|AI_\w+|NOTFOUND|HOST(?:UNREACH|DOWN)|NET(?:UNREACH|DOWN|RESET)|PIPE|PROTO)|ERR_(?:CONNECTION|SOCKET|NETWORK|HTTP2)_\w+|ERR_STREAM_PREMATURE_CLOSE)$/iu;
const TLS_FAILURE = /^(?:ERR_(?:TLS|SSL)_\w+|CERT_\w+|UNABLE_TO_(?:VERIFY|GET)_\w+|(?:DEPTH_ZERO_)?SELF_SIGNED_CERT(?:_IN_CHAIN)?)$/iu;
const downloadFailure = state => state === "stalled" || (state?.stage === "error" &&
  (!state.errorCode || [DOWNLOAD_FAILURE, CONNECTION_FAILURE, TLS_FAILURE].some(pattern => pattern.test(state.errorCode))));

function createLaunchGate({ controller, request, setHold, retryAfterRollback = () => false, onOpen = () => {}, publish = () => {}, now = Date.now,
  checkTimeoutMs = 5_000, preparedWaitMs = 30_000, routineInstallMs = 45_000, maxWaitMs = 3 * 60_000, retryBaseMs = 2_000, retryMaxMs = 60_000, downloadFailureLimit = MAX_FAILURES, stallMs = 3 * 60_000, stallPollMs = 15_000,
  backgroundRetryMs = 2 * 60_000, backgroundRetryMaxMs = 10 * 60_000,
  sleep = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); }) }) {
  let gate = { phase: "checking", reason: "", attempt: 0, retryAt: 0 };
  const launch = new AbortController();
  const timeout = Error("launch_timeout");
  let started = false, startedAt = 0, deadline, timer;
  function emit(patch) {
    gate = { ...gate, ...patch };
    try { publish(status()); } catch { /* A failed status notification must not block startup. */ }
  }
  function status() { return { ...gate }; }
  function open(reason) {
    if (gate.phase === "open") return status();
    clearTimeout(timer);
    setHold(false);
    emit({ phase: "open", reason, retryAt: 0 });
    try { onOpen(reason, { attempts: gate.attempt, elapsedMs: Math.max(0, now() - startedAt) }); } catch { /* Opening must never be blocked by a resume hook. */ }
    return status();
  }
  // One deadline covers the check, progress, backoff, task drain and helper handshake, even if a promise never settles.
  async function withinBudget(work) {
    const result = await Promise.race([work, deadline]);
    if (now() - startedAt >= maxWaitMs) throw timeout;
    return result;
  }
  async function waitForState({ check = false, background = false } = {}) {
    let unsubscribe, firstAnswer, watch, preparedLimit;
    try {
      const result = new Promise((resolve, reject) => {
        if (check) {
          // check sets "checking" synchronously. A routine update can release us before the download finishes.
          Promise.resolve(controller.check()).catch(reject);
          if (!background && !gate.attempt && checkTimeoutMs) {
            firstAnswer = setTimeout(() => { if (!controller.status().nextVersion) resolve(null); }, checkTimeoutMs);
          }
          let lastBytes = -1, lastMove = now();
          watch = setInterval(() => {
            const bytes = Number(controller.status().downloadedBytes) || 0;
            if (bytes !== lastBytes) { lastBytes = bytes; lastMove = now(); return; }
            if (now() - lastMove >= stallMs) resolve("stalled");
          }, stallPollMs);
          watch.unref?.();
        }
        const inspect = state => {
          if (!state.updateRequested && (!check || SETTLED.has(state.stage) || (!background && downloadsInBackground(state)))) resolve(state);
          // Already downloaded, but the check before installing takes too long on this computer: let them in.
          else if (check && !background && !preparedLimit && isRoutineUpdate(state)) preparedLimit = setTimeout(() => resolve(controller.status()), preparedWaitMs);
        };
        unsubscribe = controller.onUpdate(inspect);
        inspect(controller.status());
      });
      return await (background ? result : withinBudget(result));
    } finally { clearInterval(watch); clearTimeout(firstAnswer); clearTimeout(preparedLimit); unsubscribe?.(); }
  }
  async function keepDownloading() {
    let delay = backgroundRetryMs;
    for (;;) {
      await sleep(delay);
      if (!controller.status().enabled) return;
      const state = await waitForState({ check: true, background: true });
      if (!downloadFailure(state)) return;
      delay = Math.min(backgroundRetryMaxMs, delay * 2);
    }
  }
  async function run() {
    try {
      const initial = controller.status();
      if (!initial.enabled || !initial.canInstall) return open("unsupported");
      const afterRollback = Boolean(initial.updateFailure);
      for (;;) {
        const state = await waitForState({ check: true });
        if (!state) return open("offline");
        if (state.stage === "current") return open("current");
        if (state.stage === "blocked") return open("blocked");
        if (state.stage === "error") {
          if (/full_upgrade_required/u.test(state.error || "")) return open("not_ready");
          if (/component_base_file_(?:missing|damaged)/u.test(state.error || "")) return open("base_damaged");
          if (/disk_space_insufficient/u.test(state.error || "")) return open("disk_full");
          if (!state.nextVersion) return open("offline");
        }
        const routine = isRoutineUpdate(state);
        if (routine && (state.stage !== "ready" || !state.nextPrepared)) return open(state.stage === "ready" && afterRollback && !controller.autoInstallAllowed() ? "rolled_back" : "background_update");
        // The one retry after a rollback is for the version that was rolled back, not for a newer one.
        const tried = !routine || !controller.autoInstallAllowed();
        if (state.stage === "ready" && afterRollback && tried && !retryAfterRollback()) return open("rolled_back");
        if (routine && ((tried && !afterRollback) || !controller.countLaunchTry())) return open("background_update");
        if (state.stage === "ready") {
          emit({ phase: "installing", retryAt: 0 });
          if (routine) {
            // Not worth keeping them waiting: a task that will not stop or a slow helper ends it, and they get in.
            let limit;
            const handedOver = await Promise.race([
              request({ signal: launch.signal }).then(next => next?.updateRequested ? waitForState() : null).then(() => true, () => true),
              new Promise(resolve => { limit = setTimeout(() => resolve(false), routineInstallMs); })
            ]);
            clearTimeout(limit);
            if (!handedOver) launch.abort();
            // Still requested after that: committed, the software is closing. Nothing may start again meanwhile.
            if (!handedOver && controller.status().updateRequested) await withinBudget(new Promise(() => {}));
            if (!handedOver) return open("background_update");
            const after = controller.status();
            if (after.stage === "error" && /disk_space_insufficient/u.test(after.error || "")) return open("disk_full");
            return open(after.stage === "current" || after.stage === "blocked" ? after.stage : "update_failing");
          }
          const next = await withinBudget(request({ signal: launch.signal }));
          // A successful handoff quits the app. Returning to ready after a failed handoff is another failed attempt.
          if (next?.updateRequested) await waitForState();
          const after = controller.status();
          if (after.stage === "current") return open("current");
          if (after.stage === "error" && /disk_space_insufficient/u.test(after.error || "")) return open("disk_full");
          if (after.stage === "blocked") return open("blocked");
        } else if (state.stage !== "error" && state !== "stalled") {
          return open("unsupported");
        }
        const attempts = ++gate.attempt;
        const transfer = downloadFailure(state);
        if (attempts >= MAX_FAILURES || (transfer && attempts >= downloadFailureLimit)) {
          if (!transfer) return open("update_failing");
          const opened = open("download_failing");
          void keepDownloading().catch(() => {});
          return opened;
        }
        const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** (attempts - 1));
        emit({ phase: "retrying", retryAt: now() + delay });
        await withinBudget(sleep(delay));
        emit({ phase: "updating", retryAt: 0 });
      }
    } catch (error) {
      launch.abort();
      return open(error === timeout ? "launch_timeout" : "gate_failed");
    }
  }
  return {
    status,
    start() {
      if (started) return;
      started = true; startedAt = now();
      setHold(true);
      emit({ phase: "checking" });
      deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(timeout), maxWaitMs);
        timer.unref?.();
      });
      return run();
    }
  };
}

module.exports = { createLaunchGate };
