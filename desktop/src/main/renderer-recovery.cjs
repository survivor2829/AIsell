// A crashed page used to leave an empty window until the customer closed and reopened the app. Tasks run in
// the main process and the engines, so loading the page again is enough (user 2026-11-30).
const fs = require("node:fs");
const path = require("node:path");

const MAX_RELOADS = 3;
const WINDOW_MS = 5 * 60 * 1000;
// DBG_TERMINATE_PROCESS: Windows is ending the session and takes the page down first.
const SESSION_ENDING = 1073807364;
const KEEP_DUMPS = 2;

// allowed(): false while a new version is still proving itself (the bootstrap judges that start) or on exit.
// inWorkspace(): whether the customer was past the login page. ask(): "reload" or "quit" after repeated crashes;
// anything else (the question could not be shown) leaves things as they are: running tasks are never stopped for it.
function createRendererRecovery({ webContents, allowed, inWorkspace, ask, quit, log, delayMs = 500, now = Date.now }) {
  let reloads = [], reenter = false, waiting = false, reloading = false;

  function reload() {
    setTimeout(() => {
      waiting = false;
      if (webContents.isDestroyed() || !allowed()) return;
      try { reloading = true; webContents.reload(); }
      catch (error) { reloading = false; log("reload_failed", { error_code: String(error?.code || error?.name || "unknown") }); }
    }, delayMs);
  }
  async function onGone(details = {}) {
    if (details.reason === "clean-exit" || details.exitCode === SESSION_ENDING || waiting || !allowed()) return;
    waiting = true;
    if (inWorkspace()) reenter = true;
    const at = now();
    reloads = reloads.filter((time) => at - time < WINDOW_MS);
    if (reloads.length >= MAX_RELOADS) {
      log("gave_up", { recent: reloads.length });
      const choice = await Promise.resolve().then(ask).catch(() => "");
      if (choice !== "reload") { waiting = false; if (choice === "quit") quit(); return; }
      reloads = [];
    }
    reloads.push(at);
    reload();
  }
  // Asked by the page that comes back: go straight in again instead of stopping at the login page. It stays so
  // until the page is really in (a second crash on the way changes nothing) or the customer signs out.
  const shouldReenter = () => reenter;
  const settled = () => { reenter = false; };
  // Only a page that has loaded counts as recovered.
  function onLoaded() { if (reloading) { reloading = false; log("reloaded", { recent: reloads.length }); } }
  // The reload itself could not be read (a locked file): the window is just as empty as after a crash.
  function onLoadFailed() { if (reloading) { reloading = false; return onGone({ reason: "load-failed" }); } return undefined; }
  return { onGone, onLoaded, onLoadFailed, shouldReenter, settled };
}

// Crash dumps stay on this computer and are never part of a report: they can hold customer data.
function startLocalCrashDumps({ crashReporter }) {
  try { crashReporter.start({ uploadToServer: false, ignoreSystemCrashHandler: false }); return true; } catch { return false; }
}
function pruneCrashDumps(directory, keep = KEEP_DUMPS) {
  const found = [];
  const walk = (folder, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory() && depth < 2) walk(file, depth + 1);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".dmp")) {
        try { found.push({ file, at: fs.statSync(file).mtimeMs }); } catch { /* gone meanwhile */ }
      }
    }
  };
  walk(directory, 0);
  let removed = 0;
  for (const { file } of found.sort((a, b) => b.at - a.at).slice(keep)) {
    try { fs.unlinkSync(file); removed += 1; } catch { /* in use: next start */ }
  }
  return removed;
}

module.exports = { createRendererRecovery, startLocalCrashDumps, pruneCrashDumps, MAX_RELOADS, WINDOW_MS, SESSION_ENDING };
