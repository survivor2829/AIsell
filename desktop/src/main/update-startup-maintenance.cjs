const { Worker, isMainThread, workerData } = require("node:worker_threads");

// Maintenance runs outside Electron's main thread and shares the update guard.
async function maintainAfterStartup(root, options) {
  await new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { startupMaintenance: true, root, options } });
    worker.once("error", reject);
    worker.once("exit", code => code === 0 ? resolve() : reject(Error(`startup_maintenance_exit_${code}`)));
  });
}

if (!isMainThread && workerData?.startupMaintenance) {
  (async () => {
    let release;
    try {
      release = await require("./update-process-lock.cjs").acquireProcessLock(require("node:path").join(workerData.root, "maintenance.lock"), { timeoutMs: 0 });
      // A pre-upgrade helper may not implement the shared lease yet.
      const fs = require("node:fs"), path = require("node:path");
      const activeFile = path.join(workerData.root, "active-job.json");
      if (require("./update-helper.cjs").hasLiveUpdateHelper(workerData.root)) {
        const job = JSON.parse(fs.readFileSync(activeFile, "utf8"));
        const status = JSON.parse(fs.readFileSync(path.join(workerData.root, "jobs", job.id + ".status.json"), "utf8"));
        if (!["complete", "error"].includes(status.phase)) return;
      }
      await require("./update-helper.cjs").retainHelperRuntimes(require("./component-paths.cjs").updatePaths(workerData.options.profile));
      // Scratch first, so no retirement archives render working files.
      try {
        const bytes = await require("./render-scratch.cjs").pruneBackupScratch(workerData.options.profile);
        if (bytes) console.info(`Backup scratch removed: ${bytes} bytes`);
      } catch (error) { console.warn(`Backup scratch cleanup deferred: ${error.code || error.message}`); }
      let maintained = true;
      try {
        await require("./update-backups.cjs").retryBackupMaintenance(workerData.options.profile, workerData.options);
      } catch (error) { maintained = false; console.warn(`Backup cleanup deferred: ${error.code || error.message}`); }
      // This runs only once this version's page has rendered; older backups go after confirmation had its turn.
      if (maintained) try {
        const removed = await require("./update-backups.cjs").pruneOldBackups(workerData.options.profile, workerData.options);
        if (removed) console.info(`Old backups removed: ${removed}`);
      } catch (error) { console.warn(`Old backup cleanup deferred: ${error.code || error.message}`); }
      // Full-backup confirmation must not gate retrying independently occupied
      // component artifacts. The base worker still owns the deletion policy.
      await require("./update-retention.cjs").retainComponentArtifacts(workerData.root);
    } finally { if (release) await release(); }
  })().catch(error => { console.warn(error.message); process.exitCode = 1; });
}

module.exports = { maintainAfterStartup };
