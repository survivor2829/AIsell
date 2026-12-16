const { Worker, isMainThread, workerData, parentPort } = require("node:worker_threads");
const fs = require("node:fs"), path = require("node:path");

// Maintenance runs outside Electron's main thread and shares the update guard.
// onProgress hears { stage, backups } while it runs; the promise resolves with what it freed
// (user 2026-11-29: "我根本看不到清理" — the customer and we both need to see it happen).
async function maintainAfterStartup(root, options, { onProgress, onResult, onSizes } = {}) {
  return new Promise((resolve, reject) => {
    let result = null;
    const worker = new Worker(__filename, { workerData: { startupMaintenance: true, root, options } });
    worker.on("message", message => {
      // Resolved on the result: exit maintenance must not wait for the size walk that may follow.
      if (message?.result) { result = message.result; try { onResult?.(result); } catch { /* Reported only. */ } resolve(result); }
      else if (message?.sizes) try { onSizes?.(message.sizes); } catch { /* Reported only. */ }
      else try { onProgress?.(message); } catch { /* Progress is only shown. */ }
    });
    worker.once("error", error => { if (!result) reject(error); });
    worker.once("exit", code => { if (!result) code === 0 ? resolve(null) : reject(Error(`startup_maintenance_exit_${code}`)); });
  });
}

const backupsParent = profile => path.join(path.dirname(profile), path.basename(profile) + "-update-backups");
// Old update copies on disk: data backups and program backups. Any of them brings 小玺 out.
function countBackups(profile) {
  let count = 0;
  for (const directory of [backupsParent(profile), path.join(profile, "data", "cloud-maintenance", "components", "program-backups")])
    try { count += fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).length; } catch { /* None. */ }
  return count;
}
async function freeBytes(place) {
  try { const disk = await fs.promises.statfs(place); return Number(disk.bavail) * Number(disk.bsize); } catch { return null; }
}

// Sizes of the profile's own folders, for a C drive that stays full after cleanup (2026-11-29: 49 GB,
// 21.7 GB of it backups, the rest unexplained). Folder names are the app's own; bounded in time.
async function folderSizes(profile, { budgetMs = 60_000 } = {}) {
  const deadline = Date.now() + budgetMs;
  let complete = true;
  async function size(directory) {
    let total = 0;
    const stack = [directory];
    while (stack.length) {
      if (Date.now() > deadline) { complete = false; break; }
      const current = stack.pop();
      let entries = [];
      try { entries = await fs.promises.readdir(current, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (Date.now() > deadline) { complete = false; break; }
        const full = path.join(current, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) stack.push(full);
        else try { total += (await fs.promises.lstat(full)).size; } catch { /* Gone or locked. */ }
      }
    }
    return total;
  }
  // Keys only carry the app's own folder names, never anything that reads as a location.
  const key = name => ("s_" + name.toLowerCase().replace(/[^a-z0-9]+/g, "_")).replace(/file/g, "fl").replace(/dir/g, "dr").replace(/path/g, "pth").slice(0, 40);
  const rows = [];
  const add = async (label, directory) => rows.push([key(label), await size(directory)]);
  await add("update_backups", backupsParent(profile));
  for (const scope of [profile, path.join(profile, "data")]) {
    let entries = [];
    try { entries = await fs.promises.readdir(scope, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) if (entry.isDirectory() && !entry.isSymbolicLink() && !(scope === profile && entry.name === "data"))
      await add((scope === profile ? "" : "data_") + entry.name, path.join(scope, entry.name));
  }
  const mb = bytes => Math.round(bytes / 1024 ** 2);
  const sizes = Object.fromEntries(rows.sort((a, b) => b[1] - a[1]).slice(0, 14).filter(([, bytes]) => bytes >= 50 * 1024 ** 2).map(([name, bytes]) => [name, mb(bytes)]));
  return { sizes, complete };
}

if (!isMainThread && workerData?.startupMaintenance) {
  (async () => {
    let release;
    const startedAt = Date.now(), profile = workerData.options.profile;
    const result = { outcome: "done", backups_before: countBackups(profile), freed_mb: 0 };
    const say = stage => parentPort.postMessage({ stage, backups: result.backups_before });
    try {
      // Right after an update the previous version's exit cleanup still holds the lock for a minute or so;
      // giving up at once skipped exactly this start's cleanup (760ae424, 1.3.83 and 1.3.85). Wait for it,
      // with 小玺 already showing the cleanup.
      if (result.backups_before > 0) say("backups");
      release = await require("./update-process-lock.cjs").acquireProcessLock(path.join(workerData.root, "maintenance.lock"), { timeoutMs: 5 * 60_000 });
      result.lock_wait_ms = Date.now() - startedAt;
      // An update the customer starts meanwhile writes its job before its helper waits (120 s) for this
      // lock: it goes first, the cleanup stops between deletions and runs at the next start.
      const jobs = path.join(workerData.root, "jobs");
      const updateStarting = () => { try { return fs.readdirSync(jobs).some(name => /^[a-f0-9-]{36}.json$/.test(name) && fs.statSync(path.join(jobs, name)).mtimeMs >= startedAt); } catch { return false; } };
      // A pre-upgrade helper may not implement the shared lease yet.
      const activeFile = path.join(workerData.root, "active-job.json");
      if (require("./update-helper.cjs").hasLiveUpdateHelper(workerData.root)) {
        const job = JSON.parse(fs.readFileSync(activeFile, "utf8"));
        const status = JSON.parse(fs.readFileSync(path.join(workerData.root, "jobs", job.id + ".status.json"), "utf8"));
        if (!["complete", "error"].includes(status.phase)) { result.outcome = "update_running"; return; }
      }
      // This version's page has rendered: nothing an earlier update left behind is needed any more.
      if (updateStarting()) { result.outcome = "update_running"; return; }
      say("backups");
      const reclaimed = await require("./storage-reclaim.cjs").reclaimStorage(profile, { keepHelperRuntime: workerData.options.helperRuntime, stopped: updateStarting });
      if (reclaimed.stopped) { result.outcome = "update_running"; result.freed_mb = Math.round(reclaimed.freed_bytes / 1024 ** 2); return; }
      result.freed_mb = Math.round(reclaimed.freed_bytes / 1024 ** 2);
      result.removed_count = reclaimed.removed;
      if (reclaimed.failed) { result.outcome = "partial"; result.failed_count = reclaimed.failed; }
      if (reclaimed.external_backups) result.external_backups_count = reclaimed.external_backups;
      // Account browsers not running now: Chrome's own caches, never the sign-in.
      const trim = require("./browser-profile-trim.cjs");
      result.browser_cache_mb = Math.round(await trim.trimProfiles(trim.profileRoots(profile)) / 1024 ** 2);
      // Successful registration does not imply successful removal. Locked images
      // remain owned until the exit helper can retry them.
      const retained = await require("./update-retention.cjs").retainComponentArtifacts(workerData.root);
      const status = retained.ok && require("./update-exit-maintenance.cjs").retirementStatus(profile, { componentsOnly: true });
      if (!retained.ok || status.pending) {
        result.outcome = "partial";
        const reason = retained.ok ? status.reasons[0] : retained.reason;
        result.reason = /^[a-z0-9_]{1,60}$/i.test(reason || "") ? reason : "component_retention_deferred";
      }
    } catch (error) {
      // A held lock or an unreadable update status is not a finished cleanup.
      result.outcome = /busy|lock/i.test(String(error.code || error.message)) ? "lock_busy" : "failed";
      result.reason = String(error.code || error.message || "").slice(0, 60);
      process.exitCode = 1;
    } finally {
      if (release) await release();
      result.backups_after = countBackups(profile);
      // The real drive: a profile behind a junction lives on another one.
      let real = profile;
      try { real = await fs.promises.realpath(profile); } catch { /* As given. */ }
      const free = await freeBytes(real);
      if (free !== null) { result.free_mb = Math.round(free / 1024 ** 2); result.drive = (path.parse(real).root.match(/^[A-Za-z]/) || [""])[0].toUpperCase(); }
      result.duration_ms = Date.now() - startedAt;
      parentPort.postMessage({ result });
      // Only on a drive that is getting full: walking a large profile on every start costs disk time.
      if (result.free_mb !== undefined && result.free_mb < 20 * 1024) try { parentPort.postMessage({ sizes: await folderSizes(profile) }); } catch { /* Sizes are extra. */ }
    }
  })().catch(error => { console.warn(error.message); process.exitCode = 1; });
}

module.exports = { maintainAfterStartup, folderSizes };
