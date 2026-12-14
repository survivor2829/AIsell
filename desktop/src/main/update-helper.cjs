// Backups and runtime copies need physical ASAR files, not Electron's virtual directories.
const fs = process.versions.electron ? require("original-fs") : require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { readJson, updatePaths, verifySelected, saveSelection, rollbackSelection } = require("./component-paths.cjs");
const { verifyManifest, VERSION } = require("../shared/cloud-contract.cjs");
const { digest, HEX, hashFile } = require("../shared/component-contract.cjs");
const { safePath, retainArtifacts, artifactOwnershipRegistered } = require("../shared/artifact-retention.cjs");
const { copyBytes, checkCopySpace, createOwnedDirectory, removeOwnedDirectory, updateFailure, formatUpdateFailure, fileIdentity, metadataInventory, copySnapshot } = require("./update-storage.cjs");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const productBrand = require("../../product-brand.json");
const PROCESS_QUERY_TIMEOUT_MS = 60000;
const UPDATE_WINDOW_WORDS = { waiting: ["等软件歇一下，我就开始", null], verifying: ["我在检查新本领", "每个文件都要完好无损，才放心给你用"], backup: ["先把你的资料收好", "配置、授权和业务记录都留着，一样不丢"],
  installing: ["正在换上新本领", "请不要关机，很快就好"], starting: ["快好啦，我去叫醒软件", "马上回来见你"] };

async function processSnapshot() {
  let result;
  try { result = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate,ExecutablePath,Name,CommandLine | ConvertTo-Json -Compress"],
    { windowsHide: true, maxBuffer: 32 * 1024 ** 2, timeout: PROCESS_QUERY_TIMEOUT_MS }); }
  catch (error) {
    if (error.killed) throw Object.assign(Error("update_process_snapshot_timeout"), { cause: error });
    throw error;
  }
  const rows = JSON.parse(result.stdout.replace(/^\uFEFF/, ""));
  return (Array.isArray(rows) ? rows : [rows]).map(row => ({ pid: row.ProcessId, parent: row.ParentProcessId, created: row.CreationDate, executable: row.ExecutablePath, name: row.Name,
    // Read in memory only, to tell our workers from programs we merely launched; never stored or reported.
    ...(typeof row.CommandLine === "string" ? { commandLine: row.CommandLine } : {}) }));
}
// CreationDate is "/Date(ms)/" from Windows PowerShell or ISO text; null when unknown.
function createdAt(row) {
  const value = String(row?.created ?? ""), match = /^\/Date\((-?\d+)\)\/$/.exec(value);
  const time = match ? Number(match[1]) : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}
// Start times are wall-clock and Windows steps the clock back by a second or so; only gaps beyond
// this slack prove a link stale (the 2026-10-01 stranger was 1 h 48 min older than its "parent").
const CLOCK_SLACK_MS = 60000;
// Windows keeps a child's ParentProcessId after the parent exits and later reuses that PID, so the
// link only counts if the child started after the parent and before any newer owner of the PID.
// Unknown times keep the link: waiting on a stranger is safer than installing under a worker.
function startedUnder(row, parent, owner) {
  const started = createdAt(row), since = createdAt(parent), reused = owner ? createdAt(owner) : null;
  if (started === null || since === null) return true;
  if (started < since - CLOCK_SLACK_MS) return false;
  return reused === null || reused <= since || started <= reused + CLOCK_SLACK_MS;
}
// A process is its PID plus start time: once a PID is reused, the old and new owners are different.
const identity = row => `${row.pid}@${row.created}`;
function descendants(rows, rootPid, seed = []) {
  const selected = new Map(seed.map(row => [identity(row), row])), current = new Map(rows.map(row => [row.pid, row]));
  // A reused root PID must not stand in for the tracked root.
  const root = current.get(rootPid); if (root && !seed.some(row => row.pid === rootPid)) selected.set(identity(root), root);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (selected.has(identity(row))) continue;
      const parents = [...selected.values()].filter(parent => parent.pid === row.parent);
      if (parents.some(parent => startedUnder(row, parent, current.get(parent.pid)))) { selected.set(identity(row), row); changed = true; }
    }
  }
  return [...selected.values()];
}
// Field report 2026-11-23: the helper waited on "4 processes" no customer could name, then gave up after
// 120 s. A process of the app's tree is our worker when it runs from the install or the profile, names
// either on its command line (an account browser's --user-data-dir), or is a script host the app runs
// its own work in (RPA PowerShell, Python). Anything else the app merely launched — WeChat, a browser
// opened on a link — holds none of our files and no longer blocks the update. A process whose path
// Windows will not tell us is still waited on, but never ended.
const SCRIPT_HOSTS = new Set(["powershell.exe", "pwsh.exe", "cmd.exe", "conhost.exe", "python.exe", "pythonw.exe", "node.exe", "wscript.exe", "cscript.exe"]);
function isWithin(file, root) {
  const relative = path.relative(path.resolve(root).toLowerCase(), path.resolve(file).toLowerCase());
  return relative === "" || (!!relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}
function processKind(row, roots = []) {
  if (!row.executable || !roots.length) return "unknown";
  if (roots.some(root => root && isWithin(row.executable, root))) return "own";
  if (SCRIPT_HOSTS.has(path.basename(row.executable).toLowerCase())) return "own";
  const command = String(row.commandLine || "").replace(/\//g, "\\").toLowerCase();
  return command && roots.some(root => root && command.includes(path.resolve(root).toLowerCase())) ? "own" : "external";
}
// Never a customer path. label is the file name shown in the window; name is the report's identifier
// ("app" for the app's own executable, whose file name is Chinese).
function processSummary(row, roots, appExecutable) {
  const label = String(row.name || (row.executable ? path.basename(row.executable) : "") || "unknown").slice(0, 60), lower = label.toLowerCase();
  const isApp = !!appExecutable && !!row.executable && path.resolve(row.executable).toLowerCase() === path.resolve(appExecutable).toLowerCase();
  return { name: isApp ? "app" : /^[a-z0-9][a-z0-9_.-]{0,59}$/u.test(lower) ? lower : "x", label, kind: processKind(row, roots) };
}
function describeRemaining(rows, roots) {
  const counts = new Map();
  for (const row of rows) { const { label } = processSummary(row, roots); counts.set(label, (counts.get(label) || 0) + 1); }
  return [...counts].map(([name, count]) => count > 1 ? `${name} ×${count}` : name).join("、");
}
// Counted from the moment the app's main process has gone: its quit cleanup (sidecars, databases) runs
// first and is never cut short. Our processes still running this long after it are stuck, not working.
// The main process itself is never ended here.
const FORCE_STOP_AFTER_MS = 30000;
async function waitForExit(job, onStage, timeoutMs = 120000, { roots = [], appExecutable = "", forceStopAfterMs = FORCE_STOP_AFTER_MS, pollIntervalMs = 1000 } = {}) {
  let tracked = job.processes, parentGoneAt = null;
  const started = Date.now(), until = started + timeoutMs;
  const recorded = new Set(job.processes.map(identity)), stopped = new Set();
  const parent = job.processes.find(row => row.pid === job.parentPid);
  const summary = row => processSummary(row, roots, appExecutable);
  while (true) {
    if (job.authorizationFile && readJson(job.authorizationFile.replace(/\.json$/, ".cancel.json"))) throw Error("update_request_cancelled");
    const rows = await processSnapshot();
    // The app recorded its processes before starting the helper: if the helper now holds the PID of
    // an exited parent, those processes and their children still belong to the app, not the helper.
    const since = createdAt(rows.find(row => row.pid === process.pid));
    const recordedBefore = row => since !== null && recorded.has(identity(row)) && createdAt(row) !== null && createdAt(row) < since;
    const own = new Set(descendants(rows.filter(row => !recordedBefore(row)), process.pid).map(row => row.pid));
    tracked = descendants(rows, job.parentPid, tracked).filter(row => !own.has(row.pid));
    const alive = rows.filter(row => tracked.some(value => value.pid === row.pid && value.created === row.created));
    const blocking = alive.filter(row => processKind(row, roots) !== "external");
    if (!blocking.length) return { ignored: alive.map(summary) };
    if (Date.now() > until) throw Object.assign(Error("update_workers_still_running"), { processes: blocking.map(summary) });
    const parentAlive = parent ? rows.some(row => identity(row) === identity(parent)) : false;
    if (!parentAlive && parentGoneAt === null) parentGoneAt = Date.now();
    const stoppable = blocking.filter(row => processKind(row, roots) === "own" && row.pid !== job.parentPid && !stopped.has(identity(row)));
    if (parentGoneAt !== null && Date.now() - parentGoneAt >= forceStopAfterMs && stoppable.length) {
      onStage("waiting", "正在结束未退出的软件进程", `${describeRemaining(stoppable, roots)} 退出超时，正在结束它们，然后继续更新。`);
      // Recheck identity right before taskkill: a PID freed since the snapshot may already name another process.
      const current = new Set((await processSnapshot()).map(identity));
      for (const row of stoppable) {
        stopped.add(identity(row));
        if (!current.has(identity(row))) continue;
        try { await promisify(execFile)("taskkill.exe", ["/PID", String(row.pid), "/F"], { windowsHide: true }); }
        catch { /* Exited meanwhile or not ours to stop: the next round decides. */ }
      }
    } else {
      onStage("waiting", "等待软件和工作进程退出", `仍有 ${blocking.length} 个相关进程正在退出（${describeRemaining(blocking, roots)}），请保留此窗口。`);
    }
    await sleep(pollIntervalMs);
  }
}
function authorizeUpdateJob(file, job, child) {
  const ready = readJson(file.replace(/\.json$/, ".ready.json"));
  if (!Number.isInteger(ready?.pid) || ready.pid <= 0 || readJson(file.replace(/\.json$/, ".cancel.json"))) throw Error("update_helper_not_ready");
  // The ready file survives a handoff timeout. Never quit into a failed helper.
  if (readJson(file.replace(/\.json$/, ".status.json"))?.phase === "error") throw Error("update_request_not_committed");
  if (child) {
    const owner = readJson(path.join(path.dirname(file), "..", "active-job.json"));
    if (child.pid !== ready.pid || child.exitCode != null || child.signalCode != null
        || owner?.id !== job.id || owner?.pid !== child.pid) throw Error("update_helper_not_ready");
    // A helper can die between writing ready and delivery of its exit event.
    try { process.kill(child.pid, 0); } catch { throw Error("update_helper_not_ready"); }
  }
  writeJsonAtomic(file.replace(/\.json$/, ".commit.json"), { id: job.id, targetVersion: job.targetVersion, parentPid: job.parentPid, helperPid: ready.pid });
}
function revokeUpdateJob(file) {
  writeJsonAtomic(file.replace(/\.json$/, ".cancel.json"), { cancelled: true });
}
// The coordinator verifies the spawned identity and rechecks it at commit.
// Both bounded process queries must fit inside this handoff deadline.
async function waitForAuthorization(file, job, timeoutMs = 2 * PROCESS_QUERY_TIMEOUT_MS + 35000) {
  const until = performance.now() + timeoutMs;
  do {
    if (readJson(file.replace(/\.json$/, ".cancel.json"))) throw Error("update_request_cancelled");
    const commit = readJson(file.replace(/\.json$/, ".commit.json"));
    if (commit?.id === job.id && commit.targetVersion === job.targetVersion && commit.parentPid === job.parentPid && commit.helperPid === process.pid) return;
    if (performance.now() >= until) throw Error("update_request_not_committed");
    await sleep(100);
  } while (true);
}
function trackLaunch(rows, pid, started, tracked = []) {
  if (!tracked.length) {
    const root = rows.find(row => row.pid === pid && createdAt(row) !== null && createdAt(row) >= started - CLOCK_SLACK_MS);
    tracked = [root || { pid, parent: 0, created: new Date(started).toISOString(), launchAnchor: true }];
  }
  return descendants(rows, pid, tracked);
}
async function stopLaunch(pid, tracked, onStage) {
  // A launcher may exit while workers survive. Match the recorded creation time,
  // never assume that its now-reused PID still names a process we own.
  const until = Date.now() + 15000;
  while (true) {
    const rows = await processSnapshot();
    if (tracked.some(row => row.launchAnchor && rows.some(current => current.pid === row.pid))) throw Error("update_launch_identity_unknown");
    tracked = descendants(rows, pid, tracked);
    const alive = tracked.filter(row => rows.some(current => identity(current) === identity(row)));
    if (!alive.length) return;
    // Its own code: the new version may already be selected, so "nothing changed" would be wrong.
    if (Date.now() > until) throw Error("update_launch_still_running");
    for (const row of alive) {
      const current = (await processSnapshot()).find(value => identity(value) === identity(row));
      if (!current) continue;
      try { await promisify(execFile)("taskkill.exe", ["/PID", String(row.pid), "/F"], { windowsHide: true }); }
      catch { /* Recheck: a process may have exited between the snapshot and taskkill. */ }
    }
    onStage("waiting", "正在结束新版进程", "正在等待本次启动的工作进程退出，然后恢复上一版本。");
    await sleep(250);
  }
}
async function reclaimFinishedHelpers(paths, processes) {
  const parent = safePath(paths.directory, "helper-runtime");
  if (!fs.existsSync(parent)) return;
  const realParent = await fs.promises.realpath(parent);
  for (const name of await fs.promises.readdir(paths.jobs)) {
    if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
    const id = name.slice(0, -5), job = readJson(path.join(paths.jobs, name));
    const status = readJson(path.join(paths.jobs, id + ".status.json")), ready = readJson(path.join(paths.jobs, id + ".ready.json"));
    const directory = path.join(realParent, id);
    if (job?.helperCopyVersion === 2) {
      // Shared identities use the two-generation ownership policy below.
      continue;
    }
    if (job?.helperCopyVersion !== 1 || job.id !== id || job.helperExecutable !== path.join(directory, "ai-update-helper.exe")
        || !["error", "complete"].includes(status?.phase) || !Number.isInteger(ready?.pid) || ready.pid <= 0
        || processes.some(row => row.pid === ready.pid)) continue;
    // Old backups, unmarked helpers and jobs without conclusive exit evidence are never swept.
    try { await removeOwnedDirectory({ parent: realParent, directory, identity: job.helperIdentity }); } catch { /* In use or uncertain: preserve it. */ }
  }
}
function hasLiveUpdateHelper(root, probe = pid => process.kill(pid, 0)) {
  const file = path.join(root, "active-job.json");
  if (!fs.existsSync(file)) return false;
  const active = readJson(file);
  // Only ESRCH proves the stale helper ended. Missing identity and access errors
  // retain protection, including when an unrelated process reused the PID.
  if (Number.isInteger(active?.pid) && active.pid > 0) {
    try { probe(active.pid); } catch (error) { if (error.code === "ESRCH") return false; }
  }
  return true;
}
const samePath = (left, right) => {
  const a = path.resolve(String(left || "")), b = path.resolve(String(right || ""));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
};
function readJsonObjectStrict(file) {
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); }
  catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  try { return JSON.parse(raw.replace(/^\uFEFF/, "")); }
  catch { throw Error("update_helper_identity_invalid"); }
}
function readBaselineStrict(installedRoot, applicationRoot) {
  const appBaseDir = path.resolve(applicationRoot, "../..");
  const appBaselineFile = path.join(appBaseDir, "component-base.json");
  const appBaseline = readJsonObjectStrict(appBaselineFile);
  if (appBaseline) return { baseline: appBaseline, crossRootFallback: false };
  const isSeparateAppTree = !samePath(appBaseDir, installedRoot)
    && path.basename(applicationRoot).toLowerCase() === "app"
    && path.basename(path.dirname(applicationRoot)).toLowerCase() === "resources";
  if (isSeparateAppTree) return { baseline: null, crossRootFallback: false };
  const installedBaseline = readJsonObjectStrict(path.join(installedRoot, "component-base.json"));
  return { baseline: installedBaseline, crossRootFallback: Boolean(installedBaseline && !samePath(appBaseDir, installedRoot)) };
}
function assertManagedAncestorsClean(directory) {
  const resolved = path.resolve(String(directory || ""));
  const parts = resolved.split(path.sep).filter(Boolean);
  let anchor = null;
  if (parts.length >= 4 && parts.at(-1).toLowerCase() === "components" && parts.at(-2).toLowerCase() === "cloud-maintenance"
      && parts.at(-3).toLowerCase() === "data") {
    anchor = path.resolve(resolved, "..", "..", "..");
  } else if (parts.length >= 3 && parts.at(-1).toLowerCase() === "components" && parts.at(-2).toLowerCase() === "cloud-maintenance") {
    anchor = path.resolve(resolved, "..", "..");
  }
  if (anchor && fs.existsSync(anchor)) {
    const anchorStat = fs.lstatSync(anchor);
    if (anchorStat.isSymbolicLink() || !anchorStat.isDirectory()) throw Error("update_helper_runtime_invalid");
    safePath(anchor, path.relative(anchor, resolved));
    safePath(anchor, path.relative(anchor, path.join(resolved, "helper-runtime")));
    return;
  }
  let rawStat = null;
  try { rawStat = fs.lstatSync(resolved); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
  if (rawStat && (rawStat.isSymbolicLink() || !rawStat.isDirectory())) throw Error("update_helper_runtime_invalid");
  let cursor = path.dirname(resolved);
  while (cursor && cursor !== path.dirname(cursor)) {
    try {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink()) throw Error("update_helper_runtime_invalid");
      if (!st.isDirectory()) throw Error("update_helper_runtime_invalid");
      break;
    } catch (error) {
      if (error?.code === "ENOENT") { cursor = path.dirname(cursor); continue; }
      throw error;
    }
  }
  if (rawStat) safePath(resolved, "helper-runtime");
}
function helperRuntimeIdentity(installedRoot, applicationRoot) {
  const { baseline, crossRootFallback } = readBaselineStrict(installedRoot, applicationRoot);
  const updater = baseline?.components?.updater?.treeSha256 || baseline?.components?.application?.treeSha256;
  if (!HEX.test(baseline?.base?.fingerprint || "") || !HEX.test(updater || "")) throw Error("update_helper_identity_invalid");
  return digest(JSON.stringify({
    base: baseline.base.fingerprint,
    updater,
    copyRecipe: 3, // Earlier copies may hard-link bootstrap dependencies to the installed app.
    ...(crossRootFallback ? { applicationRoot: path.resolve(applicationRoot).toLowerCase() } : {})
  }));
}
// Check the files Electron loads against the installed base and selected updater.
// A cache receipt describes a previous copy, not the bytes currently on disk.
async function helperRequirements(installedRoot, applicationRoot, executable, sourceExe) {
  const normRel = value => {
    const rel = String(value || "").replace(/\\/g, "/");
    return process.platform === "win32" ? rel.toLowerCase() : rel;
  };
  const { baseline } = readBaselineStrict(installedRoot, applicationRoot);
  const installed = samePath(path.resolve(applicationRoot, "../.."), installedRoot)
    ? baseline : readJsonObjectStrict(path.join(installedRoot, "component-base.json"));
  const pkg = readJsonObjectStrict(path.join(applicationRoot, "package.json"));
  const main = typeof pkg?.main === "string" && pkg.main.trim() ? normRel(path.join("resources/app", pkg.main)) : "";
  const required = new Map();
  const packagePath = "resources/app/package.json";
  if (pkg) required.set(packagePath, {});
  if (main) required.set(main, {});
  for (const entry of baseline?.files || []) {
    const rel = normRel(entry.path);
    if (rel === packagePath && !main) throw Error("update_helper_source_incomplete");
    const desktopDependency = main === "resources/app/src/main/bootstrap.cjs" && rel.startsWith("resources/app/")
      && (entry.component === "updater" || (entry.component === "base" && rel.startsWith("resources/app/src/"))
        || rel === packagePath || rel === "resources/app/product-brand.json" || rel === "resources/app/dist/build-edition.json");
    if (rel === main || desktopDependency) {
      required.set(rel, entry);
    }
  }
  const exeName = normRel(path.basename(executable));
  let exeDigest;
  for (const entry of installed?.files || []) {
    if (entry.component && entry.component !== "base") continue;
    const rel = normRel(entry.path);
    if (rel === exeName) exeDigest = entry.sha256;
    if ((!rel.includes("/") && (!rel.endsWith(".exe") || rel === "crashpad_handler.exe")) || rel.startsWith("locales/")) {
      required.set(rel, entry);
    }
  }
  required.set("ai-update-helper.exe", {
    size: Number(sourceExe.size), sha256: HEX.test(exeDigest || "") ? exeDigest : await hashFile(executable)
  });
  const validPayload = async (root, files) => {
    const inventory = new Map(files.map(file => [normRel(file.path), file]));
    for (const [rel, expected] of required) {
      const file = inventory.get(rel);
      if (!file || file.link || (Number.isFinite(expected.size) && file.size !== expected.size)) return false;
      if (root && HEX.test(expected.sha256 || "") && await hashFile(path.join(root, file.path)) !== expected.sha256) return false;
    }
    if (root && pkg && readJsonObjectStrict(path.join(root, packagePath))?.main !== pkg.main) return false;
    return true;
  };
  // A damaged updater copy must not also damage the source it heals from.
  return { validPayload, canLink: rel => !required.has(normRel(path.join("resources/app", rel))) };
}
async function prepareHelperRuntimeCopy({ paths, installedRoot, applicationRoot, executable, pinned = null, expectedIdentity = null }, incomplete) {
  const identity = helperRuntimeIdentity(installedRoot, applicationRoot);
  if (expectedIdentity && identity !== expectedIdentity) throw Error("update_helper_identity_changed");
  const verifyPinned = async () => {
    assertManagedAncestorsClean(paths.directory);
    const curRoot = await fs.promises.realpath(paths.directory);
    const curRootStat = await fs.promises.lstat(curRoot, { bigint: true });
    const curParentPath = safePath(curRoot, "helper-runtime");
    const curParent = await fs.promises.realpath(curParentPath);
    const curParentStat = await fs.promises.lstat(curParent, { bigint: true });
    if (curRootStat.isSymbolicLink() || !curRootStat.isDirectory() || curParentStat.isSymbolicLink() || !curParentStat.isDirectory()) {
      throw Error("update_helper_runtime_invalid");
    }
    if (pinned) {
      if (!samePath(curRoot, pinned.root) || !samePath(curParent, pinned.parent)
          || String(curRootStat.dev) !== String(pinned.rootStat.dev) || String(curRootStat.ino) !== String(pinned.rootStat.ino)
          || String(curParentStat.dev) !== String(pinned.parentStat.dev) || String(curParentStat.ino) !== String(pinned.parentStat.ino)) {
        throw Error("update_helper_runtime_invalid");
      }
    }
    return { realRoot: curRoot, realParent: curParent, parentStat: curParentStat };
  };
  const { realRoot, realParent } = await verifyPinned();
  const parent = realParent;
  // Validate the source executable before inspecting or creating any helper runtime.
  const sourceExe = await fs.promises.lstat(executable, { bigint: true });
  if (!sourceExe.isFile()) throw Error("update_helper_source_incomplete");
  const { validPayload, canLink } = await helperRequirements(installedRoot, applicationRoot, executable, sourceExe);
  const sameOwned = (candidate, expectedParent, ownedDir, stat) => Boolean(
    candidate && samePath(candidate.parent, expectedParent) && samePath(candidate.directory, ownedDir)
    && candidate.identity?.dev === String(stat.dev) && candidate.identity?.ino === String(stat.ino)
  );
  const readRegularJson = async (filePath) => {
    let info;
    try { info = await fs.promises.lstat(filePath); }
    catch (error) { if (error.code === "ENOENT") return { exists: false, data: null }; throw error; }
    if (info.isSymbolicLink() || !info.isFile()) throw Error("update_helper_runtime_invalid");
    return { exists: true, data: readJson(filePath) };
  };
  const primarySlotDir = path.join(realParent, identity);
  if (fs.existsSync(primarySlotDir)) {
    const primaryStat = await fs.promises.lstat(primarySlotDir, { bigint: true });
    if (primaryStat.isSymbolicLink() || !primaryStat.isDirectory()) throw Error("update_helper_runtime_invalid");
    await readRegularJson(path.join(primarySlotDir, ".helper-preparing.json"));
    await readRegularJson(path.join(primarySlotDir, ".helper-runtime.json"));
  }
  const slotEntries = await fs.promises.readdir(realParent, { withFileTypes: true });
  const candidates = [];
  for (const entry of slotEntries) {
    if (entry.name !== identity && !(entry.name.startsWith(identity + "-") && /^[a-f0-9]{8}$/.test(entry.name.slice(identity.length + 1)))) continue;
    const candDir = path.join(realParent, entry.name);
    let stat;
    try { stat = await fs.promises.lstat(candDir, { bigint: true }); }
    catch (error) { if (error?.code === "ENOENT") continue; throw error; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    candidates.push({ candDir, stat, isPrimary: entry.name === identity });
  }
  candidates.sort((a, b) => Number(b.stat.mtimeMs) - Number(a.stat.mtimeMs));
  let reusable = null;
  for (const { candDir, stat, isPrimary } of candidates) {
    const candReceipt = path.join(candDir, ".helper-runtime.json");
    const candPreparing = path.join(candDir, ".helper-preparing.json");
    const candExe = path.join(candDir, "ai-update-helper.exe");
    let preparingInfo, receiptInfo;
    try {
      preparingInfo = await readRegularJson(candPreparing);
      receiptInfo = await readRegularJson(candReceipt);
    } catch (error) {
      if (isPrimary) throw error;
      continue;
    }
    const interrupted = preparingInfo.data, record = receiptInfo.data;
    // The identity lock excludes another writer. Keep scanning older slots even after finding a good copy.
    const preparingOwned = interrupted?.identity === identity && sameOwned(interrupted.owned, realParent, candDir, stat);
    if (preparingOwned && !receiptInfo.exists) incomplete.set(candDir, interrupted.owned.identity);
    if (!reusable && (!preparingInfo.exists || preparingOwned) && record?.schema === 2
        && record.identity === identity && sameOwned(record.owned, realParent, candDir, stat)) {
      try {
        const metadata = await metadataInventory(candDir, file => file !== candReceipt && file !== candPreparing);
        const shape = entries => entries.map(({ path, size, link }) => ({ path, size, ...(link ? { link } : {}) }));
        const helperExe = await fs.promises.lstat(candExe, { bigint: true });
        if (helperExe.isFile() && !metadata.some(file => file.link) && JSON.stringify(shape(metadata)) === JSON.stringify(record.files)
            && !(sourceExe.dev === helperExe.dev && sourceExe.ino === helperExe.ino) && await validPayload(candDir, metadata)) {
          reusable = { identity, owned: record.owned, helperExecutable: candExe, exeIdentity: fileIdentity(helperExe), created: false, bytes: record.bytes, entries: metadata.length };
        }
      } catch (readError) {
        if (["EBUSY", "EACCES", "EPERM"].includes(readError?.code)) throw readError;
      }
      if (reusable && preparingOwned) {
        const curCandStat = await fs.promises.lstat(candDir, { bigint: true }).catch(() => null);
        if (curCandStat?.isDirectory() && sameOwned(interrupted.owned, realParent, candDir, curCandStat)) {
          await fs.promises.unlink(candPreparing).catch(error => {
            if (!["ENOENT", "EBUSY", "EPERM", "EACCES"].includes(error?.code)) throw error;
          });
        }
      }
    }
  }
  if (reusable) return reusable;
  const copies = [];
  for (const entry of fs.readdirSync(installedRoot, { withFileTypes: true })) {
    if ((entry.isFile() && (!entry.name.endsWith(".exe") || entry.name === "crashpad_handler.exe"))
        || (entry.isDirectory() && entry.name === "locales")) copies.push({ source: path.join(installedRoot, entry.name), target: entry.name });
  }
  copies.push({ source: executable, target: "ai-update-helper.exe" }, { source: applicationRoot, target: "resources/app" });
  let bytes = 0;
  const expectedFiles = [];
  for (const copy of copies) {
    bytes += await copyBytes(copy.source);
    const stat = await fs.promises.lstat(copy.source);
    if (stat.isSymbolicLink()) throw Error("update_program_link_unsupported");
    if (stat.isDirectory()) {
      const sub = await metadataInventory(copy.source);
      for (const item of sub) {
        if (item.link) throw Error("update_program_link_unsupported");
        expectedFiles.push({ path: path.join(copy.target, item.path), size: item.size });
      }
    } else if (stat.isFile()) {
      expectedFiles.push({ path: copy.target, size: Number(stat.size) });
    } else {
      throw Error("update_copy_file_type_invalid");
    }
  }
  expectedFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (!await validPayload(null, expectedFiles)) throw Error("update_helper_source_incomplete");
  const copyBudget = await checkCopySpace([{ path: parent, bytes }]);
  await verifyPinned();
  const slotName = fs.existsSync(primarySlotDir) ? `${identity}-${crypto.randomBytes(4).toString("hex")}` : identity;
  const owned = await createOwnedDirectory(parent, slotName);
  await verifyPinned();
  if (!samePath(path.dirname(owned.directory), realParent)) throw Error("update_helper_runtime_invalid");
  const ownedPreparing = path.join(owned.directory, ".helper-preparing.json");
  const ownedReceipt = path.join(owned.directory, ".helper-runtime.json");
  const ownedExe = path.join(owned.directory, "ai-update-helper.exe");
  const assertOwnedDirIntact = async () => {
    await verifyPinned();
    const st = await fs.promises.lstat(owned.directory, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()
        || String(st.dev) !== String(owned.identity.dev) || String(st.ino) !== String(owned.identity.ino)) {
      throw Error("update_helper_runtime_invalid");
    }
  };
  try {
    writeJsonAtomic(ownedPreparing, { identity, owned });
    for (const copy of copies) {
      const target = path.join(owned.directory, copy.target), stat = await fs.promises.lstat(copy.source);
      if (stat.isSymbolicLink()) throw Error("update_program_link_unsupported");
      if (stat.isDirectory()) await copySnapshot(copy.source, target, undefined, undefined, { allowLinks: false, linkImmutable: copy.target === "resources/app" && canLink });
      // Electron also maps ICU, snapshots, resource packs and locale packs.
      // Sharing those inodes would let the exit helper lock its own GC targets.
      else if (stat.isFile()) await fs.promises.copyFile(copy.source, target, fs.constants.COPYFILE_EXCL);
      else throw Error("update_copy_file_type_invalid");
    }
    const metadata = await metadataInventory(owned.directory, file => file !== ownedPreparing);
    const files = metadata.map(({ path, size }) => ({ path, size }));
    const sortedFiles = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const helperExe = await fs.promises.lstat(ownedExe, { bigint: true });
    if (!helperExe.isFile() || metadata.some(file => file.link) || JSON.stringify(sortedFiles) !== JSON.stringify(expectedFiles)
        || (sourceExe.dev === helperExe.dev && sourceExe.ino === helperExe.ino)) {
      throw Error("update_helper_copy_incomplete");
    }
    if (!await validPayload(owned.directory, files)) throw Error("update_helper_source_incomplete");
    await assertOwnedDirIntact();
    writeJsonAtomic(ownedReceipt, { schema: 2, identity, owned, files, bytes });
    await assertOwnedDirIntact();
    await fs.promises.unlink(ownedPreparing).catch(error => {
      if (error?.code !== "ENOENT") console.warn(`Helper preparing marker cleanup deferred: ${error.message}`);
    });
    return { identity, owned, helperExecutable: ownedExe, exeIdentity: fileIdentity(helperExe), created: true, bytes, entries: files.length, copyBudget };
  } catch (error) {
    await removeOwnedDirectory(owned).catch(cleanup => {
      error.cleanupCode = cleanup.code || cleanup.message;
      // Only a directory whose inode and boundary were checked by the remover
      // may enter the existing retry ledger. Historical quarantines are not scanned.
      if (cleanup.ownedRetirement) retainArtifacts(realRoot, "failed-helper-preparations", [], 1,
        [cleanup.ownedRetirement.directory], {
          deferCleanup: true,
          ownedIdentities: { [cleanup.ownedRetirement.directory]: cleanup.ownedRetirement.identity }
        });
    });
    throw error;
  }
}
const helperPreparations = new Map();
const inFlightHelperDirs = new Map();
const addInFlightHelper = dir => inFlightHelperDirs.set(dir, (inFlightHelperDirs.get(dir) || 0) + 1);
const removeInFlightHelper = dir => {
  const count = (inFlightHelperDirs.get(dir) || 0) - 1;
  if (count <= 0) inFlightHelperDirs.delete(dir);
  else inFlightHelperDirs.set(dir, count);
};
async function retainHelperRuntimes(paths, current, processes = null, currentOwned = null, incomplete = new Map()) {
  if (!fs.existsSync(paths.directory)) return;
  // Match the native paths used when pinning the slots, including Windows 8.3 profile aliases.
  assertManagedAncestorsClean(paths.directory);
  const root = await fs.promises.realpath(paths.directory);
  const parent = safePath(root, "helper-runtime"), pins = new Set(), historical = new Map();
  if (!fs.existsSync(parent)) return;
  for (const dir of inFlightHelperDirs.keys()) {
    if (samePath(path.dirname(dir), parent)) pins.add(dir);
  }
  processes ||= await processSnapshot();
  for (const row of processes) {
    if (!row.executable && String(row.name).toLowerCase() === "ai-update-helper.exe") incomplete.clear();
    const relative = path.relative(parent, String(row.executable || ""));
    const slot = relative.split(path.sep)[0];
    if (/^[a-f0-9]{64}(?:-[a-f0-9]{8})?$/.test(slot)) pins.add(path.join(parent, slot));
  }
  const pinAllExistingSlots = () => {
    try {
      for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
        if (/^[a-f0-9]{64}(?:-[a-f0-9]{8})?$/.test(entry.name)) pins.add(path.join(parent, entry.name));
      }
    } catch { /* ignore */ }
  };
  if (fs.existsSync(paths.jobs)) for (const name of fs.readdirSync(paths.jobs).filter(name => /^[a-f0-9-]{36}\.json$/.test(name))) {
    let job;
    try { job = JSON.parse(fs.readFileSync(path.join(paths.jobs, name), "utf8")); }
    catch (error) {
      if (error?.code !== "ENOENT") { incomplete.clear(); pinAllExistingSlots(); }
      continue;
    }
    if (!job || job.id + ".json" !== name) { incomplete.clear(); continue; }
    if (incomplete.size) {
      const reference = typeof job.helperExecutable === "string" && path.isAbsolute(job.helperExecutable)
        ? path.dirname(job.helperExecutable) : null;
      if (!reference && !HEX.test(job.helperRuntimeIdentity || "")) incomplete.clear();
      for (const dir of incomplete.keys()) {
        if (reference ? samePath(dir, reference) : path.basename(dir).split("-")[0] === job.helperRuntimeIdentity) incomplete.delete(dir);
      }
    }
    if (HEX.test(job.helperRuntimeIdentity || "")) {
      const directory = job.helperExecutable ? path.dirname(job.helperExecutable) : path.join(parent, job.helperRuntimeIdentity);
      let status = null, statusUnreadable = false;
      try {
        const statusFile = path.join(paths.jobs, job.id + ".status.json");
        if (fs.existsSync(statusFile)) status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
      } catch (error) { if (error?.code !== "ENOENT") statusUnreadable = true; }
      const terminal = !statusUnreadable && ["complete", "error"].includes(status?.phase);
      const cancelled = readJson(path.join(paths.jobs, job.id + ".cancel.json"))?.cancelled === true;
      const ready = readJson(path.join(paths.jobs, job.id + ".ready.json"));
      const uncertainLive = processes.some(row => !row.executable && (row.pid === ready?.pid || String(row.name).toLowerCase() === "ai-update-helper.exe"));
      if (statusUnreadable || (!terminal && (!cancelled || uncertainLive || pins.has(directory)))) pins.add(directory);
    }
    if (job?.helperCopyVersion === 2 && HEX.test(job.helperRuntimeIdentity || "")) {
      const directory = job.helperExecutable ? path.dirname(job.helperExecutable) : path.join(parent, job.helperRuntimeIdentity);
      try {
        const record = readJson(path.join(directory, ".helper-runtime.json")), stat = fs.lstatSync(directory, { bigint: true });
        if (record?.schema === 2 && record.identity === job.helperRuntimeIdentity && !stat.isSymbolicLink()
            && samePath(record.owned?.directory, directory) && samePath(record.owned?.parent, parent)
            && String(stat.dev) === record.owned?.identity?.dev && String(stat.ino) === record.owned?.identity?.ino
            && !artifactOwnershipRegistered(root, directory)) {
          historical.set(directory, { mtimeMs: Number(stat.mtimeMs), identity: record.owned.identity });
        }
      } catch { /* Never adopt a missing, replaced or unowned historical directory. */ }
    }
  }
  retainArtifacts(root, "active-helpers", [...pins], 1, [], { deferCleanup: true });
  for (const dir of incomplete.keys()) {
    if ([...pins].some(pin => samePath(pin, dir))) incomplete.delete(dir);
  }
  if (incomplete.size) retainArtifacts(root, "failed-helper-preparations", [], 1, [...incomplete.keys()], {
    deferCleanup: true, ownedIdentities: Object.fromEntries(incomplete)
  });
  for (const [directory, meta] of [...historical].sort((left, right) => left[1].mtimeMs - right[1].mtimeMs)) {
    retainArtifacts(root, "helper-runtime", [directory], 2, [directory], {
      deferCleanup: true,
      ownedIdentities: { [directory]: meta.identity }
    });
  }
  if (current) {
    const currentDir = currentOwned?.directory || path.join(parent, current);
    retainArtifacts(root, "helper-runtime", [currentDir], 2, [currentDir], {
      deferCleanup: true,
      ...(currentOwned?.identity ? { ownedIdentities: { [currentDir]: currentOwned.identity } } : {})
    });
  }
}
async function prepareHelperRuntime(options) {
  assertManagedAncestorsClean(options.paths.directory);
  await fs.promises.mkdir(options.paths.directory, { recursive: true });
  assertManagedAncestorsClean(options.paths.directory);
  const rawRootStat = await fs.promises.lstat(options.paths.directory, { bigint: true });
  if (rawRootStat.isSymbolicLink() || !rawRootStat.isDirectory()) throw Error("update_helper_runtime_invalid");
  const pinnedRoot = await fs.promises.realpath(options.paths.directory);
  const pinnedRootStat = await fs.promises.lstat(pinnedRoot, { bigint: true });
  const parentCandidate = safePath(pinnedRoot, "helper-runtime");
  await fs.promises.mkdir(parentCandidate, { recursive: true });
  const pinnedParent = await fs.promises.realpath(parentCandidate);
  const pinnedParentStat = await fs.promises.lstat(pinnedParent, { bigint: true });
  if (pinnedRootStat.isSymbolicLink() || !pinnedRootStat.isDirectory()
      || pinnedParentStat.isSymbolicLink() || !pinnedParentStat.isDirectory()) {
    throw Error("update_helper_runtime_invalid");
  }
  const identity = helperRuntimeIdentity(options.installedRoot, options.applicationRoot);
  const key = path.join(pinnedRoot, identity);
  const pinned = { root: pinnedRoot, rootStat: pinnedRootStat, parent: pinnedParent, parentStat: pinnedParentStat };
  if (!helperPreparations.has(key)) helperPreparations.set(key, (async () => {
    const release = await require("./update-process-lock.cjs").acquireProcessLock(safePath(pinnedRoot, path.join(pinnedParent, identity + ".lock")), { timeoutMs: 120000 });
    try {
      const incomplete = new Map();
      const prepared = await prepareHelperRuntimeCopy({ ...options, pinned, expectedIdentity: identity }, incomplete);
      await retainHelperRuntimes(options.paths, prepared.identity, null, prepared.owned, incomplete);
      return prepared;
    }
    finally { await release(); }
  })().finally(() => helperPreparations.delete(key)));
  return helperPreparations.get(key);
}
async function createUpdateJob({ userData, prepared, currentVersion, channel = "test" }) {
  const paths = updatePaths(userData);
  assertManagedAncestorsClean(paths.directory);
  fs.mkdirSync(paths.directory, { recursive: true });
  const jobsDir = safePath(paths.directory, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const pinnedJobsDir = await fs.promises.realpath(jobsDir);
  const pinnedJobsStat = await fs.promises.lstat(pinnedJobsDir, { bigint: true });
  // Command lines stay out of the job file: they are only read live by the helper.
  const id = crypto.randomUUID(), snapshot = await processSnapshot(), processes = descendants(snapshot, process.pid).map(({ commandLine, ...row }) => row);
  if (!processes.some(row => row.pid === process.pid)) throw Error("update_process_snapshot_failed");
  const installedRoot = global.__xiaoxiComponents?.installedRoot || path.dirname(process.execPath);
  const applicationRoot = global.__xiaoxiComponents?.applicationRoot || path.join(installedRoot, "resources", "app");
  await reclaimFinishedHelpers(paths, snapshot);
  // Customer data is never copied for an update: it stays where it is, and a failed full install
  // restores the program only (user 2026-11-29: stacked data copies filled a customer's C drive).
  const copyBudget = [];
  const started = performance.now();
  const runtime = await prepareHelperRuntime({ paths, installedRoot, applicationRoot, executable: process.execPath });
  const runtimeDurationMs = Math.round(performance.now() - started);
  const owned = runtime.owned;
  addInFlightHelper(owned.directory);
  let createdProgramBackup;
  try {
    const helperExecutable = runtime.helperExecutable;
    const selection = readJson(paths.selection, {});
    let programBackup = null;
    if (prepared.kind !== "components") programBackup = createdProgramBackup = await require("./update-program-backup.cjs").backupProgram(installedRoot, path.join(paths.directory, "program-backups"), id, selection);
    assertManagedAncestorsClean(paths.directory);
    const curJobsDir = await fs.promises.realpath(safePath(paths.directory, "jobs"));
    const curJobsStat = await fs.promises.lstat(curJobsDir, { bigint: true });
    if (curJobsStat.isSymbolicLink() || !curJobsStat.isDirectory() || !samePath(curJobsDir, pinnedJobsDir)
        || String(curJobsStat.dev) !== String(pinnedJobsStat.dev) || String(curJobsStat.ino) !== String(pinnedJobsStat.ino)) {
      throw Error("update_helper_runtime_invalid");
    }
    const ownedStat = await fs.promises.lstat(owned.directory, { bigint: true });
    if (ownedStat.isSymbolicLink() || !ownedStat.isDirectory()
        || String(ownedStat.dev) !== String(owned.identity.dev) || String(ownedStat.ino) !== String(owned.identity.ino)) {
      throw Error("update_helper_runtime_invalid");
    }
    const exeStat = await fs.promises.lstat(helperExecutable, { bigint: true });
    if (!exeStat.isFile() || fileIdentity(exeStat) !== runtime.exeIdentity) {
      throw Error("update_helper_runtime_invalid");
    }
    const job = { channel, programBackup, id, parentPid: process.pid, processes, currentVersion, targetVersion: prepared.version, prepared,
      installedRoot, executable: process.execPath, helperExecutable, helperCopyVersion: 2, helperRuntimeIdentity: runtime.identity,
      helperIdentity: owned.identity, copyBudget, helperTiming: { durationMs: runtimeDurationMs, bytes: runtime.created ? runtime.bytes : 0,
        entries: runtime.entries, reused: !runtime.created } };
    const file = path.join(pinnedJobsDir, id + ".json"); writeJsonAtomic(file, job);
    return { file, job };
  } catch (error) {
    if (createdProgramBackup?.owned) await removeOwnedDirectory(createdProgramBackup.owned).catch(cleanup => { error.cleanupCode = cleanup.code || cleanup.message; });
    throw error;
  } finally {
    removeInFlightHelper(owned.directory);
  }
}
async function runHelper({ jobFile, userData }) {
  const { app, BrowserWindow } = require("electron");
  const paths = updatePaths(userData), full = path.resolve(String(jobFile || ""));
  if (path.dirname(full).toLowerCase() !== path.resolve(paths.jobs).toLowerCase() || !/^[a-f0-9-]{36}\.json$/.test(path.basename(full))) throw Error("update_job_invalid");
  const job = readJson(full);
  if (!job || path.basename(full) !== job.id + ".json" || job.helperExecutable !== process.execPath || job.installedRoot !== path.dirname(job.executable)
      || !Array.isArray(job.processes) || !Number.isInteger(job.parentPid)
      || !VERSION.test(job.currentVersion) || !VERSION.test(job.targetVersion)) throw Error("update_job_invalid");
  app.setPath("userData", path.join(userData, "update-helper-profile"));
  await app.whenReady();
  const window = new BrowserWindow({ width: 640, height: 340, resizable: false, autoHideMenuBar: true, title: `${productBrand.displayName} · 软件更新`,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, partition: "xiaoxi-update-helper" } });
  await window.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>body{margin:0;padding:32px;font:15px 'Microsoft YaHei',sans-serif;color:#273442;background:#fff5f7}h1{font-size:23px;margin:14px 0}p{line-height:1.7;color:#596371}small{color:#8b3454}progress{display:block;width:100%;height:18px;margin-top:20px;accent-color:#e60000}progress[hidden],#actions[hidden]{display:none}#actions{margin-top:22px;display:flex;gap:12px}#actions button{font:15px 'Microsoft YaHei',sans-serif;padding:8px 20px;border-radius:6px;border:1px solid #e60000;cursor:pointer}#relaunch{background:#e60000;color:#fff}#close{background:#fff;color:#e60000}.hero{display:flex;align-items:center;gap:18px;margin-top:6px}.hero h1{margin:0 0 4px}.hero p{margin:0}#pet{flex:none;overflow:visible}#pet .b{transform-origin:100px 180px;animation:b 1.1s ease-in-out infinite alternate}#pet .t{transform-origin:100px 34px;animation:t 1.6s ease-in-out infinite}#pet .e{transform-origin:100px 96px;animation:e 4.2s linear infinite}@keyframes b{from{transform:translateY(0) scale(1.02,.98)}to{transform:translateY(-8px) scale(.98,1.02)}}@keyframes t{0%,100%{transform:rotate(-5deg)}50%{transform:rotate(7deg)}}@keyframes e{0%,94%,100%{transform:scaleY(1)}97%{transform:scaleY(.08)}}</style><small>${productBrand.displayName}　${job.currentVersion} → ${job.targetVersion}</small><div class="hero"><svg id="pet" viewBox="0 0 200 200" width="104" height="104"><g class="b"><path class="t" d="M72 34C70 14 92 2 122 -6C112 8 128 18 130 34C110 24 90 24 72 34Z" fill="#f03a1f"/><path d="M100 26C150 26 186 54 186 96C186 140 146 166 100 166C54 166 14 140 14 96C14 54 50 26 100 26Z" fill="#fff" stroke="#2e2a2c" stroke-width="5"/><ellipse cx="58" cy="92" rx="36" ry="40" fill="#fff" stroke="#c6c6cd" stroke-width="3"/><ellipse cx="142" cy="92" rx="36" ry="40" fill="#fff" stroke="#c6c6cd" stroke-width="3"/><g class="e"><ellipse cx="66" cy="96" rx="20" ry="26" fill="#3f1b18"/><ellipse cx="134" cy="96" rx="20" ry="26" fill="#3f1b18"/><circle cx="73" cy="83" r="7" fill="#fff"/><circle cx="141" cy="83" r="7" fill="#fff"/></g><path d="M80 134Q100 150 120 134" fill="none" stroke="#2e2a2c" stroke-width="5" stroke-linecap="round"/><ellipse cx="44" cy="132" rx="11" ry="5" fill="#ffb1bb"/><ellipse cx="156" cy="132" rx="11" ry="5" fill="#ffb1bb"/></g></svg><div><h1 id="title">我准备换上新本领啦</h1><p id="detail">更新窗口会在软件退出后继续显示进度。</p></div></div><progress id="busy" max="100"></progress><div id="actions" hidden><button id="relaunch" onclick="document.title='xiaoxi-relaunch'">重新打开软件</button><button id="close" onclick="document.title='xiaoxi-close'">关闭窗口</button></div></html>`));
  let finished = false, currentPhase = "ready", relaunchOffered = false;
  // A failed update leaves the customer without the app: the window offers to reopen it (the old version,
  // which retries the update on its own) instead of an animated bar that looked like it was still working.
  window.on("page-title-updated", (event, title) => {
    event.preventDefault();
    if (!finished || !relaunchOffered) return;
    if (title === "xiaoxi-relaunch") {
      relaunchOffered = false;
      try { const reopened = spawn(job.executable, [], { detached: true, stdio: "ignore", windowsHide: false, cwd: path.dirname(job.executable) }); reopened.on("error", () => {}); reopened.unref(); } catch { /* The customer can still open it from the desktop. */ }
      setTimeout(() => app.quit(), 300);
    } else if (title === "xiaoxi-close") app.quit();
  });
  const timings = [];
  let measuredPhase = "ready", phaseStarted = performance.now();
  window.on("close", event => { if (!finished) event.preventDefault(); });
  const stage = (phase, title, detail = "", failure) => {
    if (phase !== measuredPhase) {
      timings.push({ phase: measuredPhase, durationMs: Math.round(performance.now() - phaseStarted) });
      measuredPhase = phase; phaseStarted = performance.now();
    }
    if (phase !== "error") currentPhase = phase;
    let persistenceError;
    try { writeJsonAtomic(path.join(paths.jobs, job.id + ".status.json"), { phase, title, detail, failure, timings, updatedAt: new Date().toISOString() }); }
    catch (error) {
      persistenceError = error;
      detail += `\n更新记录未能保存（${updateFailure(error, currentPhase).code}），请保留此窗口的错误信息。`;
    }
    // Only what the window says is warmer; the status file above, errors and any rollback keep the exact wording.
    const warm = !persistenceError && !/恢复|回退|结束/.test(title + detail) ? UPDATE_WINDOW_WORDS[phase] : null;
    const shown = warm ? [warm[0], warm[1] ?? detail] : [title, detail];
    if (!window.isDestroyed()) void window.webContents.executeJavaScript(`document.getElementById('title').textContent=${JSON.stringify(shown[0])};document.getElementById('detail').textContent=${JSON.stringify(shown[1])};document.getElementById('busy').hidden=${JSON.stringify(phase === "error")};document.getElementById('actions').hidden=${JSON.stringify(!(phase === "error" && relaunchOffered))};${phase === "complete" ? "document.getElementById('busy').value=100;document.getElementById('detail').textContent+=' 更新完成 100%。';" : "document.getElementById('busy').removeAttribute('value');"}`).catch(() => {});
    if (persistenceError && phase !== "error") throw persistenceError;
  };
  const activeJobFile = path.join(paths.directory, "active-job.json");
  let installationStarted = false, candidate = null, authorized = false;
  let releaseMaintenance;
  try {
    releaseMaintenance = await require("./update-process-lock.cjs").acquireProcessLock(path.join(paths.directory, "maintenance.lock"), { timeoutMs: 120000 });
    // Publish ready last: the parent stays open if either startup receipt cannot be written.
    writeJsonAtomic(activeJobFile, { id: job.id, pid: process.pid });
    writeJsonAtomic(path.join(paths.jobs, job.id + ".ready.json"), { pid: process.pid });
    await waitForAuthorization(full, job);
    job.authorizationFile = full; authorized = true;
    const config = require("./cloud-config.cjs").cloudConfig({ channel: job.channel || "test" });
    stage("waiting", "等待软件和工作进程退出", "退出完成后将继续安装更新。");
    await waitForExit(job, stage, undefined, { roots: [job.installedRoot, userData], appExecutable: job.executable });
    const prepared = job.prepared;
    stage("verifying", "正在校验更新", "正在核对签名和完整版本文件。");
    if (prepared.kind === "components") {
      const expected = path.join(paths.generations, path.basename(prepared.generationRoot));
      if (path.resolve(prepared.generationRoot) !== expected) throw Error("component_selection_invalid");
      const manifest = await verifySelected(expected, job.installedRoot, config);
      if (manifest.version !== job.targetVersion) throw Error("update_version_mismatch");
      const prior = readJson(paths.selection, {});
      stage("installing", "正在切换到新版本", "所有工作进程已退出，正在切换完整版本。");
      saveSelection(paths, { active: path.basename(expected), previous: prior.active || null,
        pending: { jobId: job.id, attempted: false }, failure: "", lastUpdate: null });
    } else {
      const manifest = verifyManifest(prepared.envelope, config);
      if (manifest.version !== job.targetVersion) throw Error("cloud_download_invalid");
      await require("./download-verification.cjs").verifyDownload(prepared.file, manifest);
      stage("installing", "正在安装完整更新", "正在安装，请勿关闭电脑。");
      if (!job.programBackup) throw Error("update_backup_missing");
      installationStarted = true;
      await new Promise((resolve, reject) => {
        const child = spawn(prepared.file, ["/S"], { stdio: "ignore", windowsHide: true, cwd: path.dirname(job.helperExecutable) });
        child.once("error", reject); child.once("exit", code => code === 0 ? resolve() : reject(Error("full_installer_failed")));
      });
      saveSelection(paths, { active: null, previous: null, pending: { jobId: job.id, attempted: false, notes: manifest.notes }, lastUpdate: null });
    }
    stage("starting", "正在启动新版本", "等待软件完成启动检查。");
    const launchStarted = Date.now();
    const child = spawn(job.executable, ["--xiaoxi-updated-launch", job.id], { detached: true, stdio: "ignore", windowsHide: false, cwd: path.dirname(job.helperExecutable) });
    let exited = false; child.once("error", () => { exited = true; }); child.once("exit", () => { exited = true; }); child.unref();
    // The new version acknowledges once its page has rendered. 90 s was too short for a slow laptop or
    // an antivirus scan of the new files (a working version was rolled back, user report 2026-11-16);
    // a version that crashes exits and is caught at once, so the longer wait only covers a slow start.
    const ack = path.join(paths.jobs, job.id + ".ack.json"), until = Date.now() + 300_000;
    candidate = { pid: child.pid, processes: child.pid ? trackLaunch([], child.pid, launchStarted) : [] };
    let launchedProcesses = child.pid ? trackLaunch(await processSnapshot(), child.pid, launchStarted) : [];
    candidate.processes = launchedProcesses;
    while (!fs.existsSync(ack) && !exited && Date.now() < until) {
      if (child.pid) launchedProcesses = trackLaunch(await processSnapshot(), child.pid, launchStarted, launchedProcesses);
      candidate.processes = launchedProcesses;
      await sleep(500);
    }
    if (!readJson(ack)?.ok || readJson(ack)?.version !== job.targetVersion) {
      // Stop only the process created by this update before restoring the pointer.
      if (child.pid) await stopLaunch(child.pid, launchedProcesses, stage);
      if (prepared.kind === "components") {
        // Bootstrap may already have recovered a damaged/interrupted candidate.
        // Do not roll back again and discard that last working generation.
        if (readJson(paths.selection)?.pending?.jobId === job.id) rollbackSelection(paths, "新版未能启动，已恢复上一版本。");
        const restored = spawn(job.executable, ["--xiaoxi-updated-launch", job.id], { detached: true, stdio: "ignore", windowsHide: false, cwd: path.dirname(job.helperExecutable) }); restored.on("error", () => {}); restored.unref();
      }
      throw Error(prepared.kind === "components" ? "update_start_rolled_back" : "update_start_failed");
    }
    installationStarted = false;
    stage("complete", prepared.finalTargetVersion
      ? `基础版本已就绪，目标版本 ${prepared.finalTargetVersion} 尚待更新`
      : `已更新至 ${job.targetVersion}`, prepared.finalTargetVersion
      ? "软件将继续检查组件更新，请在软件中完成剩余更新。你的配置和业务数据已保留。"
      : "新版本已成功启动，你的配置和业务数据已保留。");
    // Housekeeping cannot turn a successful update into a failed update.
    try {
      // The new version started: the program copy kept to undo the install has done its job.
      if (job.programBackup?.owned) await removeOwnedDirectory(job.programBackup.owned);
      // Recalculate references after the program copy is gone.
      await require("./update-retention.cjs").retainComponentArtifacts(paths.directory);
    } catch (error) { console.warn(`Post-update cleanup deferred: ${error.code || error.message}`); }
    finished = true; setTimeout(() => app.quit(), 1800);
  } catch (error) {
    if (installationStarted && job.programBackup) {
      try {
        try { stage("backup", "正在恢复上一版本", "新版未能完成更新，正在恢复原程序。你的业务数据保持原样。"); } catch { /* Receipt failure cannot prevent recovery. */ }
        if (candidate?.pid) await stopLaunch(candidate.pid, candidate.processes, () => {});
        if (path.resolve(job.programBackup.installedRoot).toLowerCase() !== path.resolve(job.installedRoot).toLowerCase()) throw Error("update_backup_path_invalid");
        await require("./update-program-backup.cjs").restoreProgram(job.programBackup);
        saveSelection(paths, { ...job.programBackup.selection, pending: null, failure: "更新未完成，已恢复上一版本。", lastUpdate: null });
        const restored = spawn(job.executable, ["--xiaoxi-updated-launch", job.id], { detached: true, stdio: "ignore", windowsHide: false, cwd: path.dirname(job.helperExecutable) });
        restored.on("error", () => {}); restored.unref();
        error = Error("update_start_rolled_back");
      } catch (restoreError) { error = Object.assign(Error("update_restore_failed"), { cause: restoreError }); }
    }
    const remaining = Array.isArray(error?.processes) && error.processes.length
      ? `（${[...new Set(error.processes.map(row => row.label || row.name))].join("、")}）` : "";
    const messages = { update_workers_still_running: `本次更新没有安装：软件的部分进程${remaining}一直没有退出。软件和数据都保持原样，点“重新打开软件”会再次尝试更新；仍不行请重启电脑后再更新。`, update_start_rolled_back: "新版本启动失败，已恢复上一版本，可重新检查更新。", update_start_failed: "更新启动未完成，请重试。",
      update_launch_still_running: "新版本没能正常启动，它的进程也没有按时结束。请重启电脑后再打开软件；仍打不开时用官网完整安装包覆盖安装，数据会保留。" };
    const failure = updateFailure(error, currentPhase);
    finished = true;
    // Once authorized the app has quit. Rollbacks reopen it themselves; a failed restore is not reopened blindly.
    relaunchOffered = authorized && !["update_start_rolled_back", "update_restore_failed", "update_launch_still_running"].includes(failure.code);
    stage("error", "更新未完成", messages[failure.code] || formatUpdateFailure(failure), failure);
  } finally {
    // Failure to remove a receipt must never hide the original failure or lock its window.
    try { if (readJson(activeJobFile)?.id === job.id) fs.rmSync(activeJobFile, { force: true }); } catch {}
    if (releaseMaintenance) await releaseMaintenance();
  }
  app.on("window-all-closed", () => app.quit());
}
module.exports = { hasLiveUpdateHelper, processSnapshot, descendants, trackLaunch, waitForExit, createUpdateJob, authorizeUpdateJob, revokeUpdateJob, waitForAuthorization, runHelper, prepareHelperRuntime, helperRuntimeIdentity, retainHelperRuntimes };
