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
function countBackups(profile) {
  try { return fs.readdirSync(backupsParent(profile), { withFileTypes: true }).filter(entry => entry.isDirectory() && /^[0-9a-f-]{36}$/i.test(entry.name)).length; } catch { return 0; }
}
// Automatic copies only: manual backups are never removed, so they never bring 小玺 out.
function automaticBackups(profile) {
  try { return require("./update-backups.cjs").readRegistry(profile).sets.filter(set => set.rotationPolicy === "latest-confirmed").length; } catch { return 0; }
}
// Free space on each drive involved: backups may have been moved to another drive behind a junction.
async function drives(profile) {
  const roots = new Map();
  for (const place of [profile, backupsParent(profile)]) try {
    const real = await fs.promises.realpath(place), root = path.parse(real).root.toUpperCase();
    if (!roots.has(root)) roots.set(root, real);
  } catch { /* Not there. */ }
  return roots;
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
    const result = { outcome: "done", backups_before: countBackups(profile), automatic_before: automaticBackups(profile), freed_mb: 0, scratch_mb: 0, old_backups_removed: 0 };
    const places = await drives(profile), freeBefore = new Map();
    for (const [root, place] of places) freeBefore.set(root, await freeBytes(place));
    const say = stage => parentPort.postMessage({ stage, backups: result.automatic_before });
    try {
      release = await require("./update-process-lock.cjs").acquireProcessLock(path.join(workerData.root, "maintenance.lock"), { timeoutMs: 0 });
      // A pre-upgrade helper may not implement the shared lease yet.
      const activeFile = path.join(workerData.root, "active-job.json");
      if (require("./update-helper.cjs").hasLiveUpdateHelper(workerData.root)) {
        const job = JSON.parse(fs.readFileSync(activeFile, "utf8"));
        const status = JSON.parse(fs.readFileSync(path.join(workerData.root, "jobs", job.id + ".status.json"), "utf8"));
        if (!["complete", "error"].includes(status.phase)) { result.outcome = "update_running"; return; }
      }
      await require("./update-helper.cjs").retainHelperRuntimes(require("./component-paths.cjs").updatePaths(profile));
      // Scratch first, so no retirement archives render working files.
      say("scratch");
      try {
        const bytes = await require("./render-scratch.cjs").pruneBackupScratch(profile);
        result.scratch_mb = Math.round(bytes / 1024 ** 2);
      } catch (error) { result.scratch_deferred = error.code || "scratch_failed"; console.warn(`Backup scratch cleanup deferred: ${error.code || error.message}`); }
      let maintained = true;
      try {
        await require("./update-backups.cjs").retryBackupMaintenance(profile, workerData.options);
      } catch (error) { maintained = false; result.outcome = "maintenance_deferred"; result.reason = error.code || "maintenance_failed"; console.warn(`Backup cleanup deferred: ${error.code || error.message}`); }
      // This runs only once this version's page has rendered; older backups go after confirmation had its turn.
      if (maintained) try {
        const backups = require("./update-backups.cjs");
        if (backups.awaitingConfirmation(backups.readRegistry(profile))) result.outcome = "awaiting_confirmation";
        else {
          say("backups");
          result.old_backups_removed = await backups.pruneOldBackups(profile, workerData.options);
        }
      } catch (error) { result.outcome = "prune_deferred"; result.reason = error.code || "prune_failed"; console.warn(`Old backup cleanup deferred: ${error.code || error.message}`); }
      // Full-backup confirmation must not gate retrying independently occupied
      // component artifacts. The base worker still owns the deletion policy.
      await require("./update-retention.cjs").retainComponentArtifacts(workerData.root);
    } catch (error) {
      // A held lock or an unreadable update status is not a finished cleanup.
      result.outcome = /busy|lock/i.test(String(error.code || error.message)) ? "lock_busy" : "failed";
      result.reason = String(error.code || error.message || "").slice(0, 60);
      process.exitCode = 1;
    } finally {
      if (release) await release();
      result.backups_after = countBackups(profile);
      // A change in free space, so other writes at the same time can move it either way; a rough figure.
      let freed = 0;
      for (const [root, place] of places) {
        const before = freeBefore.get(root), after = await freeBytes(place);
        if (before === null || after === null) continue;
        freed += after - before;
        if (place === [...places.values()][0]) { result.free_mb = Math.round(after / 1024 ** 2); result.drive = (root.match(/^[A-Z]/) || [""])[0]; }
      }
      result.freed_mb = Math.max(0, Math.round(freed / 1024 ** 2));
      result.duration_ms = Date.now() - startedAt;
      parentPort.postMessage({ result });
      // Only on a drive that is getting full: walking a large profile on every start costs disk time.
      if (result.free_mb !== undefined && result.free_mb < 20 * 1024) try { parentPort.postMessage({ sizes: await folderSizes(profile) }); } catch { /* Sizes are extra. */ }
    }
  })().catch(error => { console.warn(error.message); process.exitCode = 1; });
}

module.exports = { maintainAfterStartup, folderSizes };
