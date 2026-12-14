// A request belongs to this process only. Cancellation never schedules a later boot.
function createUpdateCoordinator({ controller, setHold, prepare, release, quit, intervalMs = 1500 }) {
  let requested = false, running = false, installing = false, preparing = false, timer, epoch = 0;
  async function tick(ticket, signal) {
    if (!requested || running || ticket !== epoch) return;
    running = true;
    try {
      let waiting;
      try { waiting = await prepare(); }
      finally {
        // Even a timed-out prepare may have paused services after withdrawal.
        if (!requested) await release();
      }
      if (!requested || ticket !== epoch) return;
      if (waiting) { controller.setUpdateRequest(true, waiting); return; }
      installing = true;
      const committed = await controller.beginInstall({ signal });
      if (ticket !== epoch) { installing = false; return; }
      if (committed) { requested = false; clearInterval(timer); quit(); }
      else { installing = false; await cancel(); }
    } catch {
      installing = false;
      if (!requested || ticket !== epoch) return;
      await cancel();
      controller.setInstallBlocked("暂时无法确认任务是否保存，请重试更新。故障编号：update_prepare_failed");
    } finally { running = false; }
  }
  async function withdraw() {
    requested = false; epoch++; clearInterval(timer); setHold(false);
    controller.setUpdateRequest(false);
    await release();
    return controller.status();
  }
  async function cancel() {
    if (installing) return controller.status();
    return withdraw();
  }
  async function request({ signal } = {}) {
    if (requested || installing || preparing || signal?.aborted) return controller.status();
    preparing = true;
    try { if (!await controller.prepareInstall() || signal?.aborted) return controller.status(); }
    finally { preparing = false; }
    requested = true; const ticket = ++epoch; setHold(true);
    // Only the gate's own uncommitted request may expire. Manual requests keep their normal cancellation rules.
    signal?.addEventListener("abort", () => {
      if (requested && ticket === epoch) void withdraw().catch(() => {});
    }, { once: true });
    controller.setUpdateRequest(true, "正在等待当前任务保存，随后自动更新。");
    timer = setInterval(() => void tick(ticket, signal), intervalMs); timer.unref?.();
    void tick(ticket, signal);
    return controller.status();
  }
  return { request, cancel };
}
module.exports = { createUpdateCoordinator };
