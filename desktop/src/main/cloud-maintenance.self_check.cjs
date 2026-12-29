const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { createDiagnosticLogger } = require("./diagnostics.cjs");
const { createCloudMaintenance } = require("./cloud-maintenance.cjs");
const { verifyManifest, compareVersions } = require("../shared/cloud-contract.cjs");
const { registerCloudMaintenanceIpc } = require("./cloud-maintenance-ipc.cjs");
const { createPreloadApis } = require("./preload-api.cjs");
const { LEGACY_COMPONENTS: COMPONENTS } = require("../shared/component-contract.cjs");
const { releaseNotes, matchingReleaseNotes, bundledAnnouncements, releaseHistory, isReleaseMinute } = require("../shared/customer-release-notes.cjs");

async function checkBundledAnnouncements(rootDir, config, manifest, sign) {
  const dir = path.join(rootDir, "bundled-announcements");
  const version = require("../../package.json").version;
  assert.throws(() => releaseNotes("999.999.999"), /缺少具体更新公告/);
  assert.throws(() => matchingReleaseNotes(version, "修复与体验改进"), /不一致/);
  assert.equal(matchingReleaseNotes(version, releaseNotes(version).replace(/\n/g, "\r\n")), releaseNotes(version));
  let controller = createCloudMaintenance({ rootDir: dir, config: { ...config, enabled: false }, version, canInstall: () => true });
  assert.equal(controller.status().announcements[0].notes, releaseNotes(version));
  assert.equal(controller.status().stage, "disabled");
  assert.equal(await controller.prepareInstall(), null, "bundled notes alone cannot authorize installation");
  const bundledVersions = bundledAnnouncements(version).map(entry => entry.version);
  const previousVersion = Object.keys(require("../shared/customer-release-notes.json"))
    .filter(candidate => compareVersions(candidate, version) < 0).sort((a, b) => compareVersions(b, a))[0];
  assert.ok(previousVersion && bundledVersions.includes(previousVersion), "A skipped recent release is still explained after a full upgrade");
  assert.deepEqual(bundledAnnouncements("1.1.0").map(entry => entry.version), ["1.1.0"], "Do not show future bundled releases");
  assert.ok(isReleaseMinute(require("../shared/customer-release-dates.json")[version]), "the current release needs a valid Beijing calendar date and minute");
  assert.equal(isReleaseMinute("2100-02-29 09:00"), false);
  assert.equal(isReleaseMinute("2026-12-05 24:00"), false);
  assert.equal(isReleaseMinute("2000-02-29 09:00"), true);
  const history = releaseHistory(version);
  assert.equal(history[0].version, version, "the history starts at the installed version");
  assert.equal(history.at(-1).version, "0.1.0", "and reaches back to the very first one");
  const bundledUnread = controller.status().unreadAnnouncements;
  assert.ok(bundledUnread > 1, "the bundled history fixture must include multiple unread versions");
  controller.markAnnouncementsRead();
  assert.equal(controller.status().unreadAnnouncements, 0, "opening announcements can clear every historical red dot at once");
  controller.stop();
  controller = createCloudMaintenance({ rootDir: dir, config, version, transport: {
    async request() { return sign({ ...manifest, version, notes: releaseNotes(version) }); }, close() {}
  } });
  try {
    assert.equal(controller.status().unreadAnnouncements, 0, "Offline installed-version read state survives restart");
    await controller.refreshAnnouncements();
    assert.equal(controller.status().announcements.length, bundledVersions.length, "Signed notes replace the matching local fallback without discarding older versions");
    assert.equal(controller.status().announcements[0].id, `1:${manifest.sequence}`);
    assert.equal(controller.status().unreadAnnouncements, 0, "Publication does not make the same version unread again");
    assert.equal(controller.status().stage, "idle", "Announcement fallback cannot make an update installable");
  } finally { controller.stop(); }
}

async function checkReleaseSelection(rootDir, config, manifest, sign, bytes) {
  const baseRoot = path.join(rootDir, "component-base");
  fs.mkdirSync(baseRoot);
  fs.writeFileSync(path.join(baseRoot, "component-base.json"), JSON.stringify({ schema: 2, dataSchema: 1, base: { version: "1.1.0", fingerprint: "0".repeat(64) } }));
  // The full and component pointers advance independently, including across base upgrades.
  for (const componentVersion of ["1.0.9", "1.1.0", "1.1.1", "1.2.0", "1.3.0"]) {
    const component = { schema: 2, appId: config.appId, channel: config.channel, platform: "win32", arch: "x64",
      version: componentVersion, sequence: 20, notes: "Component selection fixture", dataSchema: 1,
      base: { version: "1.2.0", fingerprint: "1".repeat(64) }, minBaseVersion: "1.2.0",
      components: Object.fromEntries(COMPONENTS.map(name => [name, { name, sha256: manifest.sha256, treeSha256: manifest.sha256,
        file: `/components/${manifest.sha256}.zip`, size: bytes.length, expandedSize: bytes.length, fileCount: 1 }])) };
    const requests = [];
    const controller = createCloudMaintenance({ rootDir: path.join(rootDir, `selection-${componentVersion}`),
      componentBaseRoot: baseRoot, config, version: "1.1.0", buildId: "selection-check", canInstall: () => true,
      transport: { async request(route, options = {}) {
        requests.push(route);
        if (route.endsWith("/latest")) assert.deepEqual(options.headers, {
          "X-Xiaoxi-Update-Protocol": "5", "X-Xiaoxi-Bridge-Update": "1", "X-Xiaoxi-Version": "1.1.0",
          "X-Xiaoxi-Base-Version": "1.1.0", "X-Xiaoxi-Base-Fingerprint": "0".repeat(64)
        }, "Both release routes expose the exact installed base without customer identifiers");
        else assert.equal(options.headers, undefined, "Release capability headers do not leak to artifact requests");
        if (route.startsWith("/v2/")) return sign(component);
        if (route.startsWith("/v1/")) return sign({ ...manifest, version: "1.2.0", sequence: 20 });
        assert.equal(route, manifest.file);
        fs.writeFileSync(options.destination, bytes); options.onProgress(bytes.length);
        return { size: bytes.length };
      }, close() {} } });
    try {
      await controller.check();
      if (componentVersion === "1.3.0") {
        assert.equal(controller.status().stage, "error", "An older full installer cannot fulfill the selected component target");
        assert.match(controller.status().error, /full_upgrade_required/);
        assert.equal(await controller.prepareInstall(), null);
        continue;
      }
      assert.equal(controller.status().stage, "ready", `Component ${componentVersion} must allow the newer full base`);
      assert.equal((await controller.prepareInstall()).version, "1.2.0");
      assert.ok(requests.includes("/v1/releases/test/latest"));
      assert.ok(requests.includes("/v2/releases/test/latest"));
      assert.equal(controller.status().announcements.length, new Set(["1.1.0", "1.2.0", componentVersion]).size, "Distinct versions remain visible across both protocols and the installed fallback");
      controller.markAnnouncementRead(20);
      assert.equal(controller.status().announcements.find(item => item.version === "1.2.0").read, true);
      if (componentVersion !== "1.2.0") assert.equal(controller.status().announcements.find(item => item.id === "2:20").read, false);
      controller.markAnnouncementRead("2:20");
      for (const announcement of controller.status().announcements) controller.markAnnouncementRead(announcement.id);
      assert.equal(controller.status().unreadAnnouncements, 0);
    } finally { controller.stop(); }
  }
  const bridgeRoot = path.join(rootDir, "bridge-restart");
  const bridge = { ...manifest, version: "1.2.0", sequence: 21,
    componentBase: { version: "1.2.0", fingerprint: "1".repeat(64), dataSchema: 1, updateProtocol: 4 } };
  const target = { schema: 2, appId: config.appId, channel: config.channel, platform: "win32", arch: "x64",
    version: "1.3.0", sequence: 22, notes: "Final component target", dataSchema: 1,
    base: { version: "1.2.0", fingerprint: "1".repeat(64) }, minBaseVersion: "1.2.0",
    components: Object.fromEntries(COMPONENTS.map(name => [name, { name, sha256: manifest.sha256, treeSha256: manifest.sha256,
      file: `/components/${manifest.sha256}.zip`, size: bytes.length, expandedSize: bytes.length, fileCount: 1 }])) };
  const create = () => createCloudMaintenance({ rootDir: bridgeRoot, componentBaseRoot: baseRoot, config,
    version: "1.1.0", canInstall: () => true, transport: {
      async request(route, options = {}) {
        if (route.startsWith("/v2/")) return sign(target);
        if (route.startsWith("/v1/")) return sign(bridge);
        fs.writeFileSync(options.destination, bytes); options.onProgress(bytes.length); return { size: bytes.length };
      }, close() {}
    } });
  let controller = create();
  try {
    await controller.check();
    assert.equal((await controller.prepareInstall()).finalTargetVersion, "1.3.0");
    controller.stop(); controller = create();
    const prepared = await controller.prepareInstall();
    assert.equal(prepared.version, "1.2.0");
    assert.equal(prepared.finalTargetVersion, "1.3.0", "A restart preserves the signed final target after the base upgrade");
  } finally { controller.stop(); }
}

async function checkAnnouncements(rootDir, config, manifest, sign, bytes) {
  const dir = path.join(rootDir, "announcements");
  let latest = sign({ ...manifest, publishedAt: "2026-09-08T08:30:00.000Z" }), offline = false, downloads = 0;
  const transport = { async request(route, options = {}) {
    if (offline) throw new Error("offline fixture");
    if (route.endsWith("latest")) return latest;
    downloads++; assert.fail("Metadata refresh must not download an installer");
  }, close() {} };
  const create = (extra = {}) => createCloudMaintenance({ rootDir: dir, config, version: manifest.version, buildId: "announcement-check", transport, ...extra });
  let controller = create();
  try {
    await controller.refreshAnnouncements();
    assert.equal(controller.status().announcements[0].notes, manifest.notes, "Already installed versions still have release notes");
    assert.equal(controller.status().announcements[0].publishedAt, "2026-09-08T08:30:00.000Z");
    assert.equal(controller.status().unreadAnnouncements, 1);
    await controller.check();
    assert.equal(controller.status().stage, "current");
    assert.equal(controller.status().announcements[0].notes, manifest.notes);
    controller.markAnnouncementRead(manifest.sequence);
    controller.stop(); controller = create();
    assert.equal(controller.status().announcements[0].read, true, "Read state survives restart");
    offline = true; await controller.refreshAnnouncements();
    assert.equal(controller.status().announcements[0].read, true);
    assert.match(controller.status().announcementError, /本机记录/);
    offline = false;
    latest = sign({ ...manifest, sequence: 11, version: "1.0.2", notes: "第二次更新" });
    await controller.refreshAnnouncements();
    assert.equal(controller.status().announcements[0].publishedAt, "", "Legacy releases do not invent a publication date");
    latest = sign({ ...manifest, sequence: 11, version: "1.0.2", notes: "冲突公告" });
    await controller.refreshAnnouncements();
    assert.equal(controller.status().announcements[0].notes, "第二次更新");
    assert.ok(controller.status().announcementError, "Same-sequence different payload is rejected");
    latest = sign({ ...manifest, sequence: 9, version: "1.0.3" });
    await controller.refreshAnnouncements();
    assert.equal(controller.status().announcements[0].sequence, 11, "Signed rollback is rejected");
    latest = { ...sign({ ...manifest, sequence: 12 }), signature: "invalid" };
    await controller.refreshAnnouncements();
    assert.equal(controller.status().announcements.length, 2, "Invalid signatures cannot enter the cache");
    assert.equal(await controller.prepareInstall(), null, "announcement history alone cannot authorize installation");
    assert.equal(downloads, 0);
    const rename = fs.renameSync;
    try {
      fs.renameSync = (source, destination) => {
        if (destination === path.join(dir, "cloud-maintenance/state.json")) throw Object.assign(new Error("fixture persistence failure"), { code: "EIO" });
        return rename(source, destination);
      };
      controller.markAnnouncementRead(11);
      assert.equal(controller.status().announcements[0].read, false, "Failed persistence must not mark an announcement read");
      latest = sign({ ...manifest, sequence: 12 });
      await controller.refreshAnnouncements();
      assert.equal(controller.status().announcements[0].sequence, 11, "Failed persistence must not publish the new cache in memory");
    } finally { fs.renameSync = rename; }
    assert.equal(downloads, 0);
  } finally { controller.stop(); }

  const legacyDir = path.join(rootDir, "legacy-pending/cloud-maintenance");
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "state.json"), JSON.stringify({ pending: sign(manifest), sequence: manifest.sequence }));
  fs.writeFileSync(path.join(legacyDir, `${manifest.sha256}.exe`), bytes);
  latest = sign(manifest);
  const legacy = createCloudMaintenance({ rootDir: path.dirname(legacyDir), config, version: "1.0.0", buildId: "legacy-check", transport, canInstall: () => true });
  try {
    assert.equal(legacy.status().announcements[0].notes, manifest.notes, "Signed legacy pending notes are available offline after upgrade");
    await legacy.refreshAnnouncements();
    assert.equal((await legacy.prepareInstall()).version, manifest.version, "Announcement refresh preserves the existing pending installer");
    await legacy.check();
    assert.equal(legacy.status().stage, "ready");
    latest = sign({ ...manifest, sequence: 12, version: "1.0.2" });
    await legacy.refreshAnnouncements();
    assert.equal(legacy.status().stage, "idle", "A newer metadata-only release clears the stale ready indicator");
    assert.equal(await legacy.prepareInstall(), null, "A cached older installer cannot bypass the release rollback fence");
    assert.equal(JSON.parse(fs.readFileSync(path.join(legacyDir, "state.json"), "utf8")).pending.payload, sign(manifest).payload, "Old pending evidence remains until a new package is checked");
    assert.equal(downloads, 0);
  } finally { legacy.stop(); }

  let finishDownload, signalDownload;
  const downloading = new Promise((resolve) => { signalDownload = resolve; });
  latest = sign({ ...manifest, sequence: 20 });
  const race = createCloudMaintenance({ rootDir: path.join(rootDir, "download-race"), config, version: "1.0.0", buildId: "race-check", canInstall: () => true,
    transport: { request(route, options = {}) {
      if (route.endsWith("latest")) return Promise.resolve(latest);
      return new Promise((resolve) => {
        finishDownload = () => { fs.writeFileSync(options.destination, bytes); options.onProgress(bytes.length); resolve({ size: bytes.length }); };
        signalDownload();
      });
    }, close() {} }
  });
  try {
    const check = race.check(); await downloading;
    latest = sign({ ...manifest, sequence: 21, version: "1.0.2" });
    await race.refreshAnnouncements(); finishDownload(); await check;
    assert.equal(race.status().announcements[0].sequence, 21);
    assert.equal(race.status().stage, "error", "An older in-flight download cannot be announced as ready after a newer signed release");
    assert.equal(await race.prepareInstall(), null);
    assert.equal(fs.readdirSync(path.join(rootDir, "download-race/cloud-maintenance")).some((file) => file.endsWith(".part")), true, "Verified partial evidence remains resumable without becoming installable");
  } finally { race.stop(); }

  const handlers = new Map(), mainFrame = {}, webContents = { mainFrame, send() {} };
  let refreshes = 0, readSequence, readAll = 0;
  const dispose = registerCloudMaintenanceIpc({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, getMainWindow: () => ({ webContents, isDestroyed: () => false }), restart() {},
    controller: { onUpdate: () => () => {}, refreshAnnouncements: () => { refreshes++; return {}; }, markAnnouncementRead: (sequence) => { readSequence = sequence; return {}; }, markAnnouncementsRead: () => { readAll++; return {}; } } });
  await assert.rejects(handlers.get("cloud:announcements")({ sender: {}, senderFrame: mainFrame }), /sender_invalid/);
  await assert.rejects(handlers.get("cloud:announcements")({ sender: webContents, senderFrame: {} }), /sender_invalid/);
  await handlers.get("cloud:announcements")({ sender: webContents, senderFrame: mainFrame });
  await handlers.get("cloud:readAnnouncement")({ sender: webContents, senderFrame: mainFrame }, 21);
  await handlers.get("cloud:readAnnouncements")({ sender: webContents, senderFrame: mainFrame });
  assert.equal(refreshes, 1); assert.equal(readSequence, 21); assert.equal(readAll, 1); dispose();
  const calls = [];
  const api = createPreloadApis({ invoke: (...args) => { calls.push(args); }, on() {}, removeListener() {} }).cloudMaintenance;
  api.announcements(); api.readAnnouncement(21); api.readAnnouncements();
  assert.deepEqual(calls, [["cloud:announcements"], ["cloud:readAnnouncement", 21], ["cloud:readAnnouncements"]]);
}

async function checkInstallFailures(rootDir, config, manifest, sign, bytes) {
  const helper = require("./update-helper.cjs"), originalCreate = helper.createUpdateJob, originalNow = Date.now;
  const privatePath = path.join(rootDir, "private-profile", "helper-runtime"), events = [];
  let creates = 0, launches = 0, mode, pendingHelper, loggerThrows = false, licenseStatus = null;
  const dir = path.join(rootDir, "install-failures"), cache = path.join(dir, "cloud-maintenance");
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, "state.json"), JSON.stringify({ pending: sign(manifest), sequence: manifest.sequence }));
  const installer = path.join(cache, `${manifest.sha256}.exe`);
  fs.writeFileSync(installer, bytes);
  const controller = createCloudMaintenance({ rootDir: dir, userData: dir, config, version: "1.0.0", canInstall: () => true,
    getLicenseStatus: () => licenseStatus,
    transport: { close() {} }, logger: { event(...args) { events.push(args); if (loggerThrows) throw Error("diagnostic disk write failed"); } },
    launch(executable, args, options) {
      assert.equal(options.cwd, path.dirname(executable), "Independent updater must not inherit a working directory inside the installation being restored");
      launches++;
      const child = new EventEmitter(); child.unref = () => {}; child.pid = process.pid;
      queueMicrotask(() => {
        if (mode === "launch") child.emit("error", Object.assign(Error("private launch detail"), { code: "EBUSY", path: privatePath }));
        else {
          if (mode === "ready") { let ticks = 0; Date.now = () => originalNow() + ticks++ * 31000; }
          else {
            fs.writeFileSync(path.join(dir, "active-job.json"), JSON.stringify({ id: mode === "replaced" ? "other" : "fixture", pid: child.pid }));
            fs.writeFileSync(path.join(cache, "fixture.ready.json"), JSON.stringify({ pid: child.pid }));
          }
          child.emit("spawn");
          if (mode === "exited") child.emit("exit", 1);
        }
      });
      return child;
    }
  });
  helper.createUpdateJob = async () => {
    creates++;
    fs.rmSync(path.join(cache, "fixture.cancel.json"), { force: true });
    fs.rmSync(path.join(cache, "fixture.commit.json"), { force: true });
    if (mode instanceof Error) throw mode;
    if (mode === "pending") await new Promise((resolve, reject) => { pendingHelper = { resolve, reject }; });
    return { file: path.join(cache, "fixture.json"), job: { id: "fixture", targetVersion: manifest.version, parentPid: process.pid, helperExecutable: "never-executed.exe" } };
  };
  try {
    licenseStatus = { authorized: false, code: "license_decryption_failed", error: "原授权无法解密，请输入原授权恢复。" };
    assert.equal(await controller.beginInstall(), false);
    assert.equal(controller.status().stage, "blocked");
    assert.match(controller.status().error, /原授权无法解密/);
    assert.equal(creates, 0, "Unreadable existing credentials must be reported before exit or helper creation");
    assert.equal(launches, 0);
    licenseStatus = null;
    for (const [code, phase] of [["ENOSPC", "helper"], ["update_disk_space_insufficient", "helper"], ["EACCES", "helper"], ["EBUSY", "launch"], ["update_helper_not_ready", "ready"], ["cloud_download_invalid", "prepare"]]) {
      const beforeLaunch = launches, beforeEvents = events.length;
      mode = phase === "launch" || phase === "ready" ? phase : Object.assign(Error("private error detail"), {
        code, path: privatePath, syscall: "copyfile", requiredBytes: 3 * 1024 ** 3, availableBytes: 1024 ** 3
      });
      if (phase === "prepare") fs.writeFileSync(installer, "tampered");
      assert.equal(await controller.beginInstall(), false, `${code} must preserve the running app instead of permitting exit`);
      Date.now = originalNow;
      assert.equal(controller.status().stage, "error");
      // A full disk at install time uses the launch gate's disk_full message (drive and GB only, never the path).
      const reason = ["ENOSPC", "update_disk_space_insufficient"].includes(code) ? /空间不足：这次更新需要约 3\.0 GB，现在只剩 1\.0 GB.*disk_space_insufficient/u
        : code === "update_helper_not_ready" ? /更新助手未能按时就绪/ : new RegExp(code);
      assert.match(controller.status().error, reason, "The visible failure must retain the specific reason rather than claim every update window failed to start");
      // (Permission errors keep their 位置 line for support; the disk-full message only names the drive.)
      if (["ENOSPC", "update_disk_space_insufficient"].includes(code)) assert.ok(!controller.status().error.includes(privatePath), `${code}: only the drive letter is shown`);
      assert.equal(events.length, beforeEvents + 1, "Install failures must produce one safe diagnostic");
      assert.deepEqual(events.at(-1), ["update", "update.failed", { stage: phase }, { level: "error", code, phase }]);
      if (phase === "helper" || phase === "prepare") assert.equal(launches, beforeLaunch, "Pre-launch failure must never launch a helper or installer");
      if (!["ENOSPC", "update_disk_space_insufficient"].includes(code)) assert.doesNotMatch(controller.status().error, /空间不足/, "Permission, busy, verification and handshake errors are not disk-full errors");
      fs.writeFileSync(installer, bytes);
    }
    mode = Object.assign(Error(`copy failed at ${privatePath}`), { code: `ENOSPC at ${privatePath}` });
    assert.equal(await controller.beginInstall(), false);
    assert.equal(events.at(-1)[3].code, "update_failed", "Non-token error codes cannot leak local paths into diagnostics");
    assert.ok(!JSON.stringify(events).includes(privatePath) && !JSON.stringify(events).includes("private error"), "Local paths and raw error messages must not enter cloud diagnostics");
    mode = Object.assign(Error("private logger failure detail"), { code: "ENOSPC", path: privatePath }); loggerThrows = true;
    let notified = false;
    const unsubscribe = controller.onUpdate(state => { if (state.stage === "error" && /空间不足.*disk_space_insufficient/u.test(state.error)) notified = true; });
    assert.equal(await controller.beginInstall(), false, "A logger write failure must not reject installation handling");
    assert.equal(notified, true, "Users must still receive the actual update error when diagnostic storage fails");
    unsubscribe(); loggerThrows = false;
    mode = "pending";
    const first = controller.beginInstall();
    while (!pendingHelper) await new Promise(resolve => setImmediate(resolve));
    const beforeCreates = creates;
    assert.equal(await controller.beginInstall(), false, "Concurrent clicks cannot start a second update or exit the app");
    assert.equal(creates, beforeCreates);
    pendingHelper.reject(Object.assign(Error("copy failed"), { code: "EACCES" }));
    assert.equal(await first, false);
    pendingHelper = null;
    const launch = new AbortController(), beforeTimeout = launches;
    const late = controller.beginInstall({ signal: launch.signal });
    while (!pendingHelper) await new Promise(resolve => setImmediate(resolve));
    launch.abort(); pendingHelper.resolve();
    assert.equal(await late, false);
    assert.equal(launches, beforeTimeout, "a helper prepared after the gate expired cannot start");
    assert.ok(fs.existsSync(path.join(cache, "fixture.cancel.json")));
    assert.ok(!fs.existsSync(path.join(cache, "fixture.commit.json")));
    for (mode of ["exited", "replaced"]) {
      assert.equal(await controller.beginInstall(), false, "a stale helper receipt cannot authorize quitting");
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "cloud-maintenance", "state.json"), "utf8")).installTries?.count || 0, 0, "only a committed install counts");
      assert.ok(fs.existsSync(path.join(cache, "fixture.cancel.json")));
      assert.ok(!fs.existsSync(path.join(cache, "fixture.commit.json")));
    }
    mode = "success";
    assert.equal(await controller.beginInstall(), true, "A failed attempt releases the lock so a later ready helper can permit exit");
    assert.ok(JSON.parse(fs.readFileSync(path.join(dir, "cloud-maintenance", "state.json"), "utf8")).installTries.count === 1, "remembered before the restart");
    assert.equal(controller.status().stage, "waiting");
    assert.equal(controller.status().error, "");
  } finally { Date.now = originalNow; helper.createUpdateJob = originalCreate; controller.stop(); }
}

async function checkFailureDiagnostics(rootDir, config) {
  for (const loggerThrows of [false, true]) {
    const events = [], privateDetail = "C:/private-profile/update-cache";
    const controller = createCloudMaintenance({ rootDir: path.join(rootDir, `check-failure-${loggerThrows}`), config, version: "1.0.0",
      transport: { async request() { throw Object.assign(Error(`failure at ${privateDetail}`), { code: `EIO at ${privateDetail}` }); }, close() {} },
      logger: { event(...args) { events.push(args); if (loggerThrows) throw Error("diagnostic write failed"); } }
    });
    try {
      await controller.check();
      assert.equal(controller.status().stage, "error", "A failed diagnostic write must not hide a check/download failure");
      assert.equal(events.at(-1)[3].code, "update_failed", "Check failures must also keep raw error messages and paths out of diagnostics");
      assert.match(controller.status().error, /（故障编号：update_failed）/u);
      assert.ok(!controller.status().error.includes(privateDetail));
      assert.ok(!JSON.stringify(events).includes(privateDetail));
    } finally { controller.stop(); }
  }
}

async function checkPinnedRequest(rootDir, config, manifest, sign, bytes) {
  let latest = sign(manifest), requests = 0;
  const controller = createCloudMaintenance({ rootDir: path.join(rootDir, "pinned-request"), config, version: "1.0.0", canInstall: () => true,
    transport: { async request(route, options = {}) {
      requests++;
      if (route.endsWith("latest")) return latest;
      fs.writeFileSync(options.destination, bytes); options.onProgress(bytes.length);
    }, close() {} } });
  try {
    await controller.check();
    controller.setUpdateRequest(true, "saving");
    latest = sign({ ...manifest, sequence: manifest.sequence + 1, version: "1.0.2" });
    await controller.refreshAnnouncements();
    const before = requests;
    await controller.check();
    assert.equal(requests, before, "Automatic check cannot replace a waiting update target");
    assert.equal((await controller.prepareInstall()).version, manifest.version, "New announcement sequence does not invalidate the confirmed version");
    controller.setUpdateRequest(false);
    assert.equal(controller.status().stage, "idle", "Cancellation exposes a fresh check rather than an unusable update button");
    assert.equal(await controller.prepareInstall(), null, "After cancellation a superseded candidate needs a fresh check");
  } finally { controller.stop(); }
}

async function checkFullDownloadRetention(rootDir, config, manifest, sign) {
  const directory = path.join(rootDir, "full-download-retention"), profile = path.join(directory, "profile");
  const cache = path.join(directory, "cloud-maintenance"), jobs = require("./component-paths.cjs").updatePaths(profile).directory;
  fs.mkdirSync(cache, { recursive: true }); fs.mkdirSync(jobs, { recursive: true });
  const historical = path.join(cache, "historical.exe"); fs.writeFileSync(historical, "unregistered historical installer");
  let release, bytes, failDownload = false, downloads = 0;
  const select = number => {
    bytes = Buffer.from(`harmless installer candidate ${number}`);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    release = { ...manifest, version: `1.0.${number}`, sequence: 100 + number, sha256, size: bytes.length, file: `/artifacts/${sha256}.exe` };
    return path.join(cache, sha256 + ".exe");
  };
  const create = () => createCloudMaintenance({ rootDir: directory, userData: profile, config, version: "1.0.0", canInstall: () => true,
    transport: { async request(route, options = {}) {
      if (route.endsWith("latest")) return sign(release);
      downloads++;
      fs.writeFileSync(options.destination, failDownload ? bytes.subarray(0, 3) : bytes);
      if (failDownload) throw Error("interrupted fixture download");
      options.onProgress(bytes.length);
    }, close() {} } });
  let controller = create();
  const originalRename = fs.renameSync;
  try {
    const a = select(1); await controller.check(); assert.equal(controller.status().stage, "ready");
    const b = select(2); failDownload = true; await controller.check();
    assert(fs.existsSync(a), "A failed replacement preserves the last complete installer");
    const bPart = b.replace(/\.exe$/, ".part"); assert(fs.existsSync(bPart));
    const c = select(3); await controller.check();
    assert(!fs.existsSync(bPart), "Superseded owned partial installers must be retired");
    assert(fs.existsSync(a));
    failDownload = false; await controller.check(); assert.equal(controller.status().stage, "ready");
    assert(!fs.existsSync(a), "A successful new candidate bounds owned complete installers");
    assert(fs.existsSync(historical), "Historical unregistered downloads are not adopted");
    fs.writeFileSync(path.join(jobs, "active-job.json"), JSON.stringify({ id: "active-full-install", pid: process.pid }));
    const d = select(4); await controller.check(); assert.equal(controller.status().stage, "ready");
    assert(fs.existsSync(c), "A helper may still own its installer after the new app starts");
    const exited = require("node:child_process").spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    assert.equal(exited.status, 0);
    fs.writeFileSync(path.join(jobs, "active-job.json"), JSON.stringify({ id: "crashed-full-install", pid: exited.pid }));
    await controller.check();
    assert(!fs.existsSync(c), "An exited helper's crash marker cannot defer owned installer retirement forever");
    fs.unlinkSync(path.join(jobs, "active-job.json"));
    const e = select(5); let rejectReady = true;
    fs.renameSync = function(source, destination) {
      if (rejectReady && String(destination).includes(".artifact-retention-requests")) {
        const request = JSON.parse(fs.readFileSync(source, "utf8"));
        if (request.category === "full-ready-downloads" && request.refs.includes(path.basename(e))) throw Object.assign(Error("ready fixture write failed"), { code: "EIO" });
      }
      return originalRename.apply(this, arguments);
    };
    await controller.check(); assert.equal(controller.status().stage, "ready", "Saved pending candidate remains ready if housekeeping registration fails");
    assert.equal((await controller.prepareInstall()).file, e);
    controller.stop(); controller = create();
    const f = select(6); failDownload = true; const before = downloads;
    await controller.check();
    assert.equal(downloads, before, "Do not replace download protection until saved complete pending protection is applied");
    assert(fs.existsSync(e));
    rejectReady = false; await controller.check();
    assert(fs.existsSync(e), "A ready-registration failure survives restart and a later failed download");
    assert(fs.existsSync(f.replace(/\.exe$/, ".part"))); assert(!fs.existsSync(d));
    failDownload = false; await controller.check();
    const g = select(7); fs.writeFileSync(g, bytes); await controller.check();
    assert.equal(controller.status().stage, "ready");
    const h = select(8); await controller.check();
    assert(fs.existsSync(g), "Using a historical complete file cannot silently claim deletion ownership");
    assert(!fs.existsSync(g + ".verified.json"), "A newly created proof may retire independently of its historical installer");
    assert(fs.existsSync(h) && fs.existsSync(historical));
    // Per-version install tries guard against infinite automatic restart loops.
    controller.stop(); controller = create(); await controller.check();
    assert.equal(controller.installTried(), false); assert.equal(controller.autoInstallAllowed(), true);
    controller.stop(); const stateFile = path.join(directory, "cloud-maintenance", "state.json");
    fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, "utf8")), installTries: { version: "1.0.8", count: 1 } }));
    controller = create(); await controller.check();
    assert.equal(controller.installTried(), true); assert.equal(controller.autoInstallAllowed(), true, "one uncommitted restart still allows one retry");
    controller.stop();
    fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, "utf8")), installTries: { version: "1.0.8", count: 2 } }));
    controller = create(); await controller.check();
    assert.equal(controller.autoInstallAllowed(), false, "it restarted twice and did not take hold");
    select(9); await controller.check();
    assert.equal(controller.installTried(), false);
    assert.equal(controller.autoInstallAllowed(), true, "a newer version gets its own tries");
  } finally { fs.renameSync = originalRename; controller.stop(); }
}

async function checkFullDownloadHandoff(rootDir, config, manifest, sign, bytes) {
  const { retainArtifacts } = require("../shared/artifact-retention.cjs");
  const helper = require("./update-helper.cjs"), originalCreate = helper.createUpdateJob;
  try {
    for (const mode of ["request", "launch"]) {
      const directory = path.join(rootDir, `full-download-handoff-${mode}`), cache = path.join(directory, "cloud-maintenance");
      fs.mkdirSync(cache, { recursive: true });
      fs.writeFileSync(path.join(cache, "state.json"), JSON.stringify({ pending: sign(manifest), sequence: manifest.sequence }));
      fs.writeFileSync(path.join(cache, manifest.sha256 + ".exe"), bytes);
      const create = () => createCloudMaintenance({ rootDir: directory, userData: directory, config, version: "1.0.0",
        canInstall: () => true, transport: { close() {} } });
      const controller = create(), old = path.join(cache, "obsolete.exe"), current = path.join(cache, "current.exe");
      fs.writeFileSync(old, "old"); fs.writeFileSync(current, "current");
      retainArtifacts(cache, "handoff-fixture", [old], 1, [old]);
      retainArtifacts(cache, "handoff-fixture", [current], 1, [current], { deferCleanup: "active_update" });
      let rejectPreparation, launching;
      helper.createUpdateJob = () => new Promise((_resolve, reject) => { rejectPreparation = reject; });
      if (mode === "request") controller.setUpdateRequest(true);
      else {
        launching = controller.beginInstall();
        while (!rejectPreparation) await new Promise(resolve => setImmediate(resolve));
      }
      controller.stop();
      assert(fs.existsSync(old), `${mode} handoff must defer physical cleanup during shutdown`);
      if (launching) { rejectPreparation(Error("cancel fixture preparation")); assert.equal(await launching, false); }
      create().stop();
      assert(!fs.existsSync(old), `${mode} handoff deferral must clear on the next normal lifecycle`);
    }
  } finally { helper.createUpdateJob = originalCreate; }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-maintenance-check-"));
  assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
  const keys = crypto.generateKeyPairSync("ed25519");
  const config = { enabled: true, appId: "com.aihuoke.desktop.test", channel: "test", signingPublicKey: keys.publicKey };
  const bytes = Buffer.from("test installer bytes; never executed");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const manifest = { schema: 1, appId: config.appId, channel: "test", version: "1.0.1", platform: "win32", arch: "x64", sequence: 10, sha256, size: bytes.length, file: `/artifacts/${sha256}.exe`, notes: "修复测试" };
  const sign = (value) => { const payload = JSON.stringify(value); return { payload, signature: crypto.sign(null, Buffer.from(payload), keys.privateKey).toString("base64") }; };
  let latest = sign(manifest), posts = [], offline = false, launched = 0;
  const transport = { async request(route, options = {}) {
    if (offline) throw new Error("offline");
    if (route.endsWith("latest")) {
      assert.deepEqual(options.headers, { "X-Xiaoxi-Update-Protocol": "5", "X-Xiaoxi-Bridge-Update": "1", "X-Xiaoxi-Version": "1.0.0" });
      return latest;
    }
    if (route === "/v1/reports") { posts.push(options.body); return { accepted: options.body.entries.map((entry) => entry.id) }; }
    fs.writeFileSync(options.destination, bytes); options.onProgress(bytes.length); return { size: bytes.length };
  }, close() {} };
  const logger = createDiagnosticLogger({ rootDir: dir });
  const controller = createCloudMaintenance({ rootDir: dir, config, version: "1.0.0", buildId: "test-build", logger, transport, canInstall: () => true,
    launch(file, args) { assert.equal(fs.readFileSync(file).equals(bytes), true); assert.deepEqual(args, ["/S", "--force-run"]); launched++; const child = new EventEmitter(); child.unref = () => {}; queueMicrotask(() => child.emit("spawn")); return child; }
  });
  try {
    assert.equal(compareVersions("1.10.0", "1.9.9"), 1);
    assert.throws(() => verifyManifest({ ...latest, payload: latest.payload.replace("1.0.1", "9.0.0") }, config), /signature/);
    assert.throws(() => verifyManifest(sign({ ...manifest, channel: "delivery" }), config), /invalid/);
    assert.throws(() => verifyManifest(sign({ ...manifest, file: "/artifacts/../../bad.exe" }), config), /invalid/);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { unsubscribe(); reject(Error("Automatic update check did not finish")); }, 5000);
      const unsubscribe = controller.onUpdate(status => {
        if (!["ready", "error"].includes(status.stage)) return;
        clearTimeout(timeout); unsubscribe();
        if (status.stage === "error") reject(Error(status.error)); else resolve();
      });
      controller.start();
    });
    assert.equal(controller.status().stage, "ready");
    // User decision 2026-10-28: upload is on unless the customer turns it off.
    assert.equal(controller.status().consent, true, "upload is on by default");
    assert.equal(controller.status().consentNotice, true, "the customer is told once that failures upload");
    controller.acknowledgeConsentNotice();
    assert.equal(controller.status().consentNotice, false);
    assert.equal(controller.identity().installId, controller.installId, "reports, capsules and feedback share one install identity");
    for (const [saved, expected] of [[{ consent: false }, true], [{ consent: false, consentChosen: true }, false], [{ consent: true, consentChosen: true }, true]]) {
      const profile = fs.mkdtempSync(path.join(dir, "consent-"));
      fs.mkdirSync(path.join(profile, "cloud-maintenance"));
      fs.writeFileSync(path.join(profile, "cloud-maintenance", "state.json"), JSON.stringify(saved));
      const restored = createCloudMaintenance({ rootDir: profile, config, version: "1.0.0", buildId: "test-build", transport: { request: async () => ({}), close() {} } });
      assert.equal(restored.status().consent, expected, `${JSON.stringify(saved)}: the old opt-in default is not a choice; an explicit choice is kept`);
      restored.stop();
    }
    controller.setConsent(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    logger.event("auto_reply", "send.failed", { code: "visual_send_outcome_unknown", message: "private customer", apiKey: ["sk", "PRIVATEKEY123"].join("-"), filePath: "C:/Users/private", stack: "stack-fixture", contacts: ["contact-fixture"], screenshot: "image-fixture", asset: "asset-fixture", receipt_code: "outcome_unknown" }, { level: "error", code: "visual_send_outcome_unknown" });
    await controller.flush();
    const serialized = JSON.stringify(posts);
    assert.ok(serialized.includes("visual_send_outcome_unknown"));
    for (const forbidden of ["private customer", "PRIVATEKEY", "C:/Users", "message_ref", "filePath", "stack-fixture", "contact-fixture", "image-fixture", "asset-fixture"]) assert.ok(!serialized.includes(forbidden), forbidden);
    offline = true;
    logger.event("app", "network.failed", {}, { level: "error", code: "network_failed" });
    await controller.flush();
    assert.equal(controller.status().queued, 1, "Failed upload stays queued");
    assert.match(controller.status().uploadError, /重试/);
    assert.equal(await controller.installOnExit(), false, "Ordinary exit never silently starts an installer");
    assert.equal(launched, 0);
    const originalReadStream = fs.createReadStream;
    let repeatedInstallerReads = 0;
    fs.createReadStream = function(file, ...args) {
      if (String(file).endsWith(`${manifest.sha256}.exe`)) repeatedInstallerReads++;
      return originalReadStream.call(this, file, ...args);
    };
    let prepared;
    try { prepared = await controller.prepareInstall(); await controller.prepareInstall(); }
    finally { fs.createReadStream = originalReadStream; }
    assert.equal(repeatedInstallerReads, 0, "a download already verified against the signed digest must not be rehashed at each install gate");
    fs.writeFileSync(prepared.file, "tampered");
    await assert.rejects(controller.prepareInstall(), /cloud_download_invalid/);
    assert.equal(await controller.installOnExit(), false);
    assert.equal(launched, 0, "Tampered cached installer cannot execute");
    controller.setConsent(false);
    assert.equal(controller.status().queued, 0);
    offline = false; latest = sign({ ...manifest, sequence: 9, version: "1.0.2" });
    await controller.check();
    assert.equal(controller.status().stage, "error", "Signed but stale release rejected");
    assert.equal(logger.readRecent(20).some((entry) => entry.module === "maintenance" && entry.event === "update.failed" && entry.code === "cloud_release_rollback"), true,
      "an update failure must retain its safe machine-readable cause for feedback diagnostics");
    await checkAnnouncements(dir, config, manifest, sign, bytes);
    await checkBundledAnnouncements(dir, config, manifest, sign);
    await checkReleaseSelection(dir, config, manifest, sign, bytes);
    await checkInstallFailures(dir, config, manifest, sign, bytes);
    await checkFailureDiagnostics(dir, config);
    await checkPinnedRequest(dir, config, manifest, sign, bytes);
    await checkFullDownloadRetention(dir, config, manifest, sign);
    await checkFullDownloadHandoff(dir, config, manifest, sign, bytes);
    {
      const { renameWithRetry } = require("./download-verification.cjs");
      const src = path.join(dir, "av-scan.part"), dst = path.join(dir, "av-scan.zip");
      fs.writeFileSync(src, "zip-bytes");
      let tries = 0;
      const res = await renameWithRetry(src, dst, {
        retryDelayMs: 1, maxDelayMs: 2,
        rename: async (s, d) => { if (++tries <= 3) throw Object.assign(new Error("av lock"), { code: "EPERM" }); return fs.promises.rename(s, d); }
      });
      assert.equal(res.attempts, 4, "renameWithRetry must survive transient AV EPERM locks");
      assert.equal(fs.existsSync(dst), true);
    }
    console.log("cloud maintenance: announcements, signatures, rollback/conflict, download race, IPC, consent, staged install failures, safe diagnostics and concurrent retry boundaries passed");
  } finally { controller.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
