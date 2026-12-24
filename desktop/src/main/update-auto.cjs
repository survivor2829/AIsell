// Installs an already downloaded and verified update without a click, but only
// when nothing can be interrupted: the WeChat workflow is off (it never turns
// itself back on after a restart), no WeChat/video/content task is running, and
// the user is not at the keyboard: for a while, and longer when they may be reading
// in this software. A version that already restarted once without taking hold
// is not tried again (allowed), so it cannot restart an unattended computer again and again. A request that still waits
// on a task after `waitMs` is withdrawn, and retried only after `retryMs`, so the
// hold never keeps blocking new work.
function createAutoUpdate({ controller, request, cancel, busy, idleSeconds, allowed = () => true, presenting = async () => false, reading = () => false, now = Date.now,
  awaySeconds = 300, readingSeconds = 900, waitMs = 20_000, retryMs = 10 * 60_000, intervalMs = 30_000 }) {
  let ours = 0, quietUntil = 0, running = false, timer;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const state = controller.status();
      if (ours) {
        if (!state.updateRequested) ours = 0;
        else if (now() - ours >= waitMs) {
          // Past the point of no return it cannot be withdrawn: the software is about to close.
          if ((await cancel())?.updateRequested) return;
          ours = 0; quietUntil = now() + retryMs;
        }
        return;
      }
      if (state.stage !== "ready" || state.updateRequested || now() < quietUntil) return;
      const away = () => idleSeconds() >= (reading() ? readingSeconds : awaySeconds);
      if (!allowed() || !away() || await busy()) return;
      if (await presenting()) { quietUntil = now() + 5 * 60_000; return; }
      // Asking took a while: they may be back, or have started something.
      if (await busy() || !away()) return;
      ours = now();
      const next = await request();
      if (!next?.updateRequested) { ours = 0; quietUntil = now() + retryMs; }
    } catch { ours = 0; }
    finally { running = false; }
  }
  return {
    tick,
    start() { if (!timer) { timer = setInterval(() => void tick(), intervalMs); timer.unref?.(); } },
    stop() { clearInterval(timer); timer = undefined; },
    // A click on 立即更新 owns the request from then on; never withdraw it.
    userRequested() { ours = 0; }
  };
}
module.exports = { createAutoUpdate };
