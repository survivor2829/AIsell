// What the customer sees and what we hear while startup maintenance frees disk space.
// 小玺 shows a card only when there is more than the one kept automatic backup, and says how much
// came free; every start reports the outcome, so a full drive is visible from the server.
const STEP = { scratch: "清理视频临时文件", backups: "删除旧备份" };
const gb = mb => (mb / 1024).toFixed(mb >= 10 * 1024 ? 0 : 1);

function storageCleanupFeedback({ sprite, log }) {
  let shown = false;
  const card = activity => { try { sprite()?.setExternalActivity?.("storageCleanup", activity); } catch { /* Shown only. */ } };
  const say = line => { try { sprite()?.say?.(line); } catch { /* Shown only. */ } };
  // trace: maintenance events are otherwise kept off the field reports (cloud-maintenance.cjs).
  const report = (event, details, options = {}) => log(event, details, { trace: true, ...options });
  return {
    onProgress({ stage, backups } = {}) {
      if (!shown && !(backups > 1)) return;
      // Opened here, so the card and the closing line have a window even before the workspace.
      if (!shown) try { sprite()?.showSprite?.(); } catch { /* Shown only. */ }
      shown = true;
      card({ title: "正在清理旧备份", step: STEP[stage] || "准备中", detail: "腾出硬盘空间，不影响使用" });
    },
    onResult(result) {
      if (shown) card(null);
      report("storage_cleanup", result, { code: result.outcome, durationMs: result.duration_ms,
        ...(["done", "awaiting_confirmation", "update_running"].includes(result.outcome) ? {} : { level: "warn" }) });
      const drive = /^[A-Z]$/.test(result.drive || "") ? `${result.drive} 盘` : "硬盘";
      if (shown && result.freed_mb >= 100) say({ text: `清理好了，腾出 ${gb(result.freed_mb)} GB`, sub: result.free_mb >= 0 ? `${drive}现在还剩 ${gb(result.free_mb)} GB` : "", mood: "done" });
    },
    // Flat numbers: nested objects and free text do not survive the report's sanitizing.
    onSizes({ sizes = {}, complete } = {}) { report("storage_usage", { ...sizes, complete: Boolean(complete) }, { code: complete ? "complete" : "partial" }); },
    failed(error) {
      if (shown) card(null);
      report("storage_cleanup", { outcome: "failed", reason: String(error?.code || error?.message || "").slice(0, 60) }, { code: "failed", level: "warn" });
    }
  };
}

module.exports = { storageCleanupFeedback, gb };
