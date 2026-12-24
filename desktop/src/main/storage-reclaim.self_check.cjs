const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { reclaimStorage } = require("./storage-reclaim.cjs");
const { reportEntry } = require("../shared/cloud-report.cjs");

const put = (file, bytes = 1024) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.alloc(bytes)); };
const old = file => { const t = new Date(Date.now() - 2 * 3600_000); fs.utimesSync(file, t, t); };

(async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "storage-reclaim-")));
  try {
    const profile = path.join(root, "xiaoxi-active-touch-test");
    const cloud = path.join(profile, "data/cloud-maintenance"), components = path.join(cloud, "components");
    const sha = "a".repeat(64), fresh = "b".repeat(64);
    // What stays: the customer's own data, the current and previous program, an update starting now.
    const kept = [
      path.join(profile, "content-engine/generated/creative_project_x/generated_video_y/video.mp4"),
      path.join(profile, "data/active_touch/tasks.json"),
      path.join(components, "generations/current/app.exe"),
      path.join(components, "selection.json"),
      path.join(cloud, "state.json"),
      path.join(components, "helper-runtime/new-runtime/helper.exe"),
      path.join(components, "helper-runtime/.discard-old/helper.exe"),
      path.join(components, "helper-runtime/.reclaim-old/keep.txt"),
      // This program's own updater copy, days old, reused by the next update.
      path.join(components, "helper-runtime/current-identity/helper.exe"),
      // A full update preparing its program copy right now.
      path.join(components, "program-backups/33333333-3333-3333-3333-333333333333/program/app.exe"),
      path.join(cloud, `${fresh}.part`)
    ];
    // What goes: every earlier update copy, the archive of them, their ledger, an installed installer.
    const gone = [
      path.join(root, "xiaoxi-active-touch-test-update-backups/11111111-1111-1111-1111-111111111111/data/big.bin"),
      path.join(root, "xiaoxi-active-touch-test-update-backups/not-even-registered/x.bin"),
      path.join(components, "program-backups/22222222-2222-2222-2222-222222222222/program/app.exe"),
      path.join(components, "helper-runtime/old-runtime/helper.exe"),
      path.join(cloud, "preserved-backup-data/objects/abc"),
      path.join(components, "backup-registry.json"),
      path.join(cloud, `${sha}.exe`),
      path.join(cloud, `${sha}.exe.verified.json`)
    ];
    for (const file of [...kept, ...gone]) put(file, 4096);
    const oldRuntimeDir = path.join(components, "helper-runtime", "old-runtime");
    const oldRuntimeStat = fs.lstatSync(oldRuntimeDir, { bigint: true });
    fs.writeFileSync(path.join(oldRuntimeDir, ".helper-runtime.json"), JSON.stringify({
      schema: 2,
      owned: { directory: oldRuntimeDir, identity: { dev: String(oldRuntimeStat.dev), ino: String(oldRuntimeStat.ino) } }
    }));
    fs.writeFileSync(path.join(cloud, "state.json"), JSON.stringify({ pending: null }));
    for (const directory of ["old-runtime", ".discard-old", ".reclaim-old", "current-identity"]) old(path.join(components, "helper-runtime", directory));
    old(path.join(components, "program-backups/22222222-2222-2222-2222-222222222222"));
    for (const file of [`${sha}.exe`, `${sha}.exe.verified.json`]) old(path.join(cloud, file));

    const result = await reclaimStorage(profile, { keepHelperRuntime: "current-identity" });
    for (const file of gone) assert.equal(fs.existsSync(file), false, `removed: ${path.relative(root, file)}`);
    for (const file of kept) assert.equal(fs.existsSync(file), true, `kept: ${path.relative(root, file)}`);
    assert.ok(result.freed_bytes >= gone.length * 4096, "freed bytes are what was deleted");
    assert.equal(result.failed, 0);
    assert.deepEqual(await reclaimStorage(profile, { keepHelperRuntime: "current-identity" }), { freed_bytes: 0, removed: 0, failed: 0 }, "a second run finds nothing");

    // A ledger that still points at copies elsewhere stays, so they can be found; an unreadable state keeps installers.
    put(path.join(components, "backup-registry.json"));
    fs.writeFileSync(path.join(components, "backup-registry.json"), JSON.stringify({ sets: [{ data: { directory: path.join(root, "elsewhere/x") } }] }));
    fs.writeFileSync(path.join(cloud, "state.json"), "{ torn");
    put(path.join(cloud, `${sha}.exe`)); old(path.join(cloud, `${sha}.exe`));
    const external = await reclaimStorage(profile);
    assert.equal(external.external_backups, 1);
    assert.equal(fs.existsSync(path.join(components, "backup-registry.json")), true);
    assert.equal(fs.existsSync(path.join(cloud, `${sha}.exe`)), true, "no readable state: no installer is deleted");

    // A full installer still waiting to be installed stays.
    put(path.join(cloud, `${sha}.exe`)); old(path.join(cloud, `${sha}.exe`));
    fs.writeFileSync(path.join(cloud, "state.json"), JSON.stringify({ pending: { payload: "{}" } }));
    await reclaimStorage(profile);
    assert.equal(fs.existsSync(path.join(cloud, `${sha}.exe`)), true);

    // The numbers reach the field report (2026-11-30: they were filtered out, only "done" arrived).
    const report = reportEntry({ ts: new Date().toISOString(), run_id: "11111111-2222-4333-8444-555555555555", seq: 1, level: "info", module: "maintenance", event: "storage_cleanup",
      code: "done", details: { outcome: "done", freed_mb: 21000, free_mb: 26000, backups_before: 5, backups_after: 0, removed_count: 9, s_data_generated: 7538, complete: true, drive: "C",
        browser_cache_mb: 160, some_new_step_ms: 42, contact_name_mb: "张三", Phone_count: 1, huge_mb: 1e12 } },
    { appId: "a", channel: "test", installId: "00000000-0000-4000-8000-000000000000", version: "1.3.84", platform: "win32", arch: "x64" });
    assert.ok(report, "a valid storage report"); for (const [key, value] of Object.entries({ freed_mb: 21000, free_mb: 26000, backups_before: 5, backups_after: 0, removed_count: 9, s_data_generated: 7538, browser_cache_mb: 160, some_new_step_ms: 42 }))
      assert.equal(report.details[key], value, key);
    for (const key of ["contact_name_mb", "Phone_count", "huge_mb"]) assert.ok(!(key in report.details), key);
    // Right after an update the previous version's exit cleanup still holds the lock: the cleanup waits
    // for it instead of giving up (760ae424 reported lock_busy with 4 backups left, 2026-11-30).
    const busyProfile = path.join(root, "busy-profile"), busyRoot = path.join(busyProfile, "data/cloud-maintenance/components");
    put(path.join(root, "busy-profile-update-backups", "old-set", "data.bin"));
    fs.mkdirSync(busyRoot, { recursive: true });
    const release = await require("./update-process-lock.cjs").acquireProcessLock(path.join(busyRoot, "maintenance.lock"), { timeoutMs: 0 });
    // Loaded before the clock starts, and judged by order: a slow CI machine spent 1.3 s of the 2 s before the wait began.
    const { maintainAfterStartup } = require("./update-startup-maintenance.cjs");
    let backupsAtRelease = null;
    setTimeout(() => { backupsAtRelease = fs.existsSync(path.join(root, "busy-profile-update-backups", "old-set", "data.bin")); release(); }, 2000);
    const waited = await maintainAfterStartup(busyRoot, { profile: busyProfile, version: "1.3.86" });
    assert.equal(waited.outcome, "done", JSON.stringify(waited));
    assert.equal(backupsAtRelease, true, "nothing was cleaned before the lock was released");
    assert.ok(waited.lock_wait_ms > 0, "it really waited: " + waited.lock_wait_ms);
    assert.ok(!fs.existsSync(path.join(root, "busy-profile-update-backups", "old-set")), "old backup removed after the wait");
    // An update the customer starts during the wait goes first; the cleanup leaves the rest for next time.
    put(path.join(root, "busy-profile-update-backups", "second-set", "data.bin"));
    const held = await require("./update-process-lock.cjs").acquireProcessLock(path.join(busyRoot, "maintenance.lock"), { timeoutMs: 0 });
    setTimeout(() => { put(path.join(busyRoot, "jobs", "22222222-3333-4444-8555-666666666666.json"), 10); held(); }, 1500);
    const yielded = await require("./update-startup-maintenance.cjs").maintainAfterStartup(busyRoot, { profile: busyProfile, version: "1.3.86" });
    assert.equal(yielded.outcome, "update_running", JSON.stringify(yielded));
    assert.ok(fs.existsSync(path.join(root, "busy-profile-update-backups", "second-set")), "nothing deleted while an update starts");

    // Reclaim orphan component generations and completed multipart message copies.
    const orphanProfile = path.join(root, "orphan-profile");
    const orphanCloud = path.join(orphanProfile, "data/cloud-maintenance");
    const orphanComps = path.join(orphanCloud, "components");
    const genActive = "1".repeat(64), genPrev = "2".repeat(64), genOld = "3".repeat(64), genFresh = "4".repeat(64);
    put(path.join(orphanComps, "generations", genActive, "app.exe"), 2048); old(path.join(orphanComps, "generations", genActive));
    put(path.join(orphanComps, "generations", genPrev, "app.exe"), 2048); old(path.join(orphanComps, "generations", genPrev));
    put(path.join(orphanComps, "generations", genOld, "app.exe"), 4096); old(path.join(orphanComps, "generations", genOld));
    put(path.join(orphanComps, "generations", genFresh, "app.exe"), 2048);
    put(path.join(orphanComps, "generations", ".prepare-stale", "x.bin"), 2048); old(path.join(orphanComps, "generations", ".prepare-stale"));
    fs.writeFileSync(path.join(orphanComps, "selection.json"), JSON.stringify({ active: genActive, previous: genPrev }));

    const wtRoot = path.join(orphanProfile, "data/active_touch/workflow-tasks");
    const doneTask = path.join(wtRoot, "done-task");
    put(path.join(doneTask, "touch_task.json"), 128);
    fs.writeFileSync(path.join(doneTask, "touch_task.json"), JSON.stringify({ status: "completed" }));
    put(path.join(doneTask, "message-parts/r1/0/contacts.json"), 4096);
    old(path.join(doneTask, "message-parts"));

    const pausedTask = path.join(wtRoot, "paused-task");
    const activeReqId = "req-active-1", doneReqId = "req-done-0";
    const crypto = require("node:crypto");
    const envelope = { payload: "prepared component update" };
    const staged = path.join(orphanComps, "generations", crypto.createHash("sha256").update(envelope.payload).digest("hex"));
    put(path.join(staged, "app.exe"), 2048); old(staged);
    fs.writeFileSync(path.join(orphanCloud, "state.json"), JSON.stringify({ pending: { kind: "components", envelope } }));
    const activeKey = crypto.createHash("sha256").update(activeReqId).digest("hex");
    const doneKey = crypto.createHash("sha256").update(doneReqId).digest("hex");
    put(path.join(pausedTask, "touch_task.json"), 128);
    fs.writeFileSync(path.join(pausedTask, "touch_task.json"), JSON.stringify({
      status: "paused", current_index: 1, results: [{ request_id: doneReqId }, { request_id: activeReqId }]
    }));
    put(path.join(pausedTask, "message-parts", doneKey, "0/contacts.json"), 4096); old(path.join(pausedTask, "message-parts", doneKey));
    put(path.join(pausedTask, "message-parts", activeKey, "0/contacts.json"), 4096); old(path.join(pausedTask, "message-parts", activeKey));
    const recovering = path.join(wtRoot, "recovering-task");
    const recoveryPart = path.join(recovering, "message-parts", activeKey, "0/contacts.json");
    put(recoveryPart);
    fs.writeFileSync(path.join(recovering, "touch_task.json"), "{broken");
    fs.copyFileSync(path.join(pausedTask, "touch_task.json"), path.join(recovering, "touch_task.json.bak"));
    old(path.join(recovering, "message-parts", activeKey));
    old(path.join(recovering, "message-parts"));

    const orphanRes = await reclaimStorage(orphanProfile);
    assert.ok(orphanRes.freed_bytes >= 3 * 4096 + 2048);
    assert.equal(fs.existsSync(path.join(orphanComps, "generations", genActive)), true, "active generation kept");
    assert.equal(fs.existsSync(path.join(orphanComps, "generations", genPrev)), true, "previous generation kept");
    assert.equal(fs.existsSync(path.join(orphanComps, "generations", genFresh)), true, "fresh generation kept");
    assert.equal(fs.existsSync(path.join(staged, "app.exe")), true, "the pending envelope protects a prepared generation older than an hour");
    assert.equal(fs.existsSync(path.join(orphanComps, "generations", genOld)), false, "orphan old generation removed");
    assert.equal(fs.existsSync(path.join(orphanComps, "generations", ".prepare-stale")), false, "stale .prepare-* removed");
    assert.equal(fs.existsSync(path.join(doneTask, "message-parts")), false, "completed task message-parts removed");
    assert.equal(fs.existsSync(path.join(doneTask, "touch_task.json")), true, "completed touch_task.json preserved");
    assert.equal(fs.existsSync(path.join(pausedTask, "message-parts", doneKey)), false, "paused task finished recipient parts removed");
    assert.equal(fs.existsSync(path.join(pausedTask, "message-parts", activeKey)), true, "paused task active recipient parts preserved");
    assert.ok(fs.existsSync(recoveryPart), "a corrupt task can still recover the paused recipient from its backup");
    assert.equal(fs.readFileSync(path.join(recovering, "touch_task.json"), "utf8"), "{broken", "cleanup does not restore or run tasks");

    // A newer candidate is already prepared but state.json still names the previous download.
    const candidate = path.join(orphanComps, "generations", "5".repeat(64));
    put(path.join(candidate, "app.exe")); old(candidate);
    require("../shared/artifact-retention.cjs").retainArtifacts(orphanComps, "prepared-components", [candidate]);
    await reclaimStorage(orphanProfile);
    assert.ok(fs.existsSync(path.join(candidate, "app.exe")), "the orphan sweep respects the prepared ledger slot");
    assert.ok(fs.existsSync(path.join(staged, "app.exe")), "the pending generation is still installable");

    const pendingPath = path.join(orphanCloud, "state.json");
    for (const state of ["{broken", JSON.stringify({ pending: { kind: "components" } })]) {
      fs.writeFileSync(pendingPath, state);
      await reclaimStorage(orphanProfile);
      assert.ok(fs.existsSync(path.join(staged, "app.exe")), "uncertain pending state keeps the prepared generation");
    }
    fs.writeFileSync(pendingPath, JSON.stringify({ pending: null }));
    // Unreadable selection.json must never delete any generation.
    put(path.join(orphanComps, "generations", genOld, "app.exe"), 2048); old(path.join(orphanComps, "generations", genOld));
    fs.writeFileSync(path.join(orphanComps, "selection.json"), "{broken");
    await reclaimStorage(orphanProfile);
    assert.equal(fs.existsSync(path.join(orphanComps, "generations", genOld)), true, "unreadable selection.json keeps generations");

    // Helper-runtime sibling slots (<id>-<8hex>) and non-terminal job references must survive reclaimStorage (Round-7 P1 #2).
    const helperKeepId = "a".repeat(64);
    const helperSibling = `${helperKeepId}-1234abcd`;
    const helperJobId = "b".repeat(64);
    const helperJobSlot = `${helperJobId}-deadbeef`;
    const helperOldSlot = `${"c".repeat(64)}-00001111`;
    const helperUnverifiedSlot = `${"d".repeat(64)}-22223333`;
    for (const slot of [helperSibling, helperJobSlot, helperOldSlot]) {
      const directory = path.join(orphanComps, "helper-runtime", slot);
      put(path.join(directory, "ai-update-helper.exe"));
      const stat = fs.lstatSync(directory, { bigint: true });
      fs.writeFileSync(path.join(directory, ".helper-runtime.json"), JSON.stringify({
        schema: 2, owned: { directory, identity: { dev: String(stat.dev), ino: String(stat.ino) } }
      }));
      old(directory);
    }
    put(path.join(orphanComps, "helper-runtime", helperUnverifiedSlot, "keep.txt")); old(path.join(orphanComps, "helper-runtime", helperUnverifiedSlot));
    put(path.join(orphanComps, "jobs", "44444444-4444-4444-8444-444444444444.json"));
    fs.writeFileSync(path.join(orphanComps, "jobs", "44444444-4444-4444-8444-444444444444.json"), JSON.stringify({
      id: "44444444-4444-4444-8444-444444444444",
      helperRuntimeIdentity: helperJobId,
      helperExecutable: path.join(orphanComps, "helper-runtime", helperJobSlot, "ai-update-helper.exe")
    }));
    await reclaimStorage(orphanProfile, { keepHelperRuntime: helperKeepId });
    assert.equal(fs.existsSync(path.join(orphanComps, "helper-runtime", helperSibling)), true, "sibling of keepHelperRuntime is preserved");
    assert.equal(fs.existsSync(path.join(orphanComps, "helper-runtime", helperJobSlot)), true, "active job helper slot is preserved");
    assert.equal(fs.existsSync(path.join(orphanComps, "helper-runtime", helperOldSlot)), false, "verified unreferenced old sibling slot is reclaimed");
    assert.equal(fs.existsSync(path.join(orphanComps, "helper-runtime", helperUnverifiedSlot)), true, "unverified directory without valid receipt is preserved");

    console.log("storage-reclaim self-check passed");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
