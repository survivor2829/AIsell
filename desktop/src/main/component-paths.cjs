const fs = require("node:fs");
const path = require("node:path");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { HEX, verificationIdentity, verifyGenerationMetadata } = require("../shared/launcher-contract.cjs");
const { manifestTrustConfig } = require("../shared/component-contract.cjs");

function readJson(file, fallback = null) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; } }
function updatePaths(userData) {
  const directory = path.join(userData, "data", "cloud-maintenance", "components");
  return { directory, selection: path.join(directory, "selection.json"), jobs: path.join(directory, "jobs"), generations: path.join(directory, "generations") };
}
function generationPath(paths, id, installedRoot) {
  if (!id) return installedRoot;
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("component_selection_invalid");
  return path.join(paths.generations, id);
}
function beginBoot(paths) {
  const file = path.join(paths.directory, "boot-attempt.json");
  const unfinished = fs.existsSync(file);
  fs.mkdirSync(paths.directory, { recursive: true });
  writeJsonAtomic(file, { startedAt: new Date().toISOString() });
  return unfinished;
}
function verificationRecords(paths) {
  const saved = readJson(path.join(paths.directory, "verification-cache.json"));
  return saved?.schema === 2 && Array.isArray(saved.records) ? saved.records.filter(item =>
    item && typeof item.root === "string" && HEX.test(item.identity) && item.completed === true
      && ["prepared", "healthy"].includes(item.phase)).slice(0, 3) : [];
}
function bootVerificationReceipt(paths, root) {
  const stat = fs.lstatSync(root, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("component_symlink_forbidden");
  const composedBytes = fs.readFileSync(path.join(root, "component-base.json"));
  const baseline = JSON.parse(composedBytes);
  const envelope = readJson(path.join(root, "component-complete.json"));
  const identity = verificationIdentity({ root, directoryId: `${stat.dev}:${stat.ino}`, envelope, composedBytes, baseline });
  const record = verificationRecords(paths).find(item => item.root === path.resolve(root) && item.identity === identity);
  return { root: path.resolve(root), identity, hit: Boolean(record), phase: record?.phase };
}
function recordVerification(paths, receipt, phase) {
  if (!["prepared", "healthy"].includes(phase) || !path.isAbsolute(receipt?.root || "") || !HEX.test(receipt.identity)) throw Error("component_receipt_invalid");
  const current = bootVerificationReceipt(paths, receipt.root);
  if (current.identity !== receipt.identity) throw Error("component_manifest_changed_during_startup");
  // The stable launcher reads only three records. The installed program needs none, so the current and the
  // previous version come first: a rollback whose previous version had been pushed out failed again and
  // landed on the installer's own version (588e832a and c4e40b85 back on 1.3.49, 2026-11-28/29).
  const selection = readJson(path.join(paths.directory, "selection.json"), {}) || {};
  const kept = [selection.active, selection.previous].filter(id => HEX.test(String(id || ""))).map(id => path.resolve(paths.directory, "generations", id));
  const others = verificationRecords(paths).filter(item => item.root !== receipt.root);
  writeJsonAtomic(path.join(paths.directory, "verification-cache.json"), { schema: 2, records: [
    { root: receipt.root, identity: receipt.identity, completed: true, phase, verifiedAt: new Date().toISOString() },
    ...others.filter(item => kept.includes(path.resolve(item.root))), ...others.filter(item => !kept.includes(path.resolve(item.root)))
  ].slice(0, 3) });
}
function invalidateVerification() {
  const context = global.__xiaoxiComponents;
  if (!context?.paths) return;
  context.verificationFailed = true;
  beginBoot(context.paths);
  const file = path.join(context.paths.directory, "verification-cache.json");
  writeJsonAtomic(file, { schema: 2,
    records: verificationRecords(context.paths).filter(item => item.root !== path.resolve(context.root)) });
}
async function verifySelected(root, installedRoot, config, { structure = true, requireReceipt = true } = {}) {
  const baseline = readJson(path.join(installedRoot, "component-base.json"));
  const envelope = readJson(path.join(root, "component-complete.json"));
  const composed = readJson(path.join(root, "component-base.json"));
  const manifest = verifyGenerationMetadata({ root, installedBaseline: baseline, envelope, composed, config: manifestTrustConfig(config) });
  if (manifest.verification) require("../shared/component-verification.cjs").validatePolicy(manifest.verification, composed.files);
  if (requireReceipt && !bootVerificationReceipt(updatePathsFromRoot(root), root).hit) throw Error("component_preparation_receipt_required");
  if (structure) await require("./component-store.cjs").verifyStructure(root, composed.files);
  return manifest;
}
function updatePathsFromRoot(root) { return { directory: path.dirname(path.dirname(root)) }; }
function createRuntimeVerification() {
  // Calls remain compatible with business launch sites. Download/prepare and
  // switching own validation; runtime errors request rollback, never lazy hashing.
  const { GROUPS } = require("../shared/component-verification.cjs");
  return {
    async ensure(group) {
      if (!GROUPS.includes(group) || group === "media") throw Error("component_verification_group_invalid");
    }, async media() {}
  };
}
async function ensureRuntimeGroup(group) { await global.__xiaoxiComponents?.verification?.ensure(group); }
function runtimeLaunchFailed(binary, error) {
  const root = global.__xiaoxiComponents?.root;
  if (!root || !path.isAbsolute(binary) || !["ENOENT", "EACCES", "EPERM", "ENOEXEC", "UNKNOWN"].includes(error?.code)) return;
  const relative = path.relative(root, binary);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return;
  try { invalidateVerification(); } catch { /* Keep the original actionable process error. */ }
}
// Whether a local service that failed should send the app back to the previous version: only when its
// files are missing or cannot be launched. A broken pipe is the process dying while it ran, and a runtime
// link is made in the data folder the previous version uses too: neither is undone by going back. A timeout or an early exit comes from the computer as often as
// from the release (slow first start, antivirus, a busy disk); undoing a working version for it was
// patched three times (10-29, 11-16, 11-18) and still sent customers back (b070e34b, 2026-11-29). The
// service shows its own error and its retry instead.
const SERVICE_BROKEN = /_(?:RUNTIME_UNAVAILABLE|SPAWN_FAILED)$/;
const SERVICE_START_FAILURE = /_(?:EXITED|START_TIMEOUT|PIPE_FAILED|RUNTIME_LINK_FAILED)$/;
function serviceRollbackDecision(code) {
  const value = String(code || "");
  if (SERVICE_BROKEN.test(value)) return { rollback: true, basis: "service_files_broken" };
  if (SERVICE_START_FAILURE.test(value)) return { rollback: false, basis: "service_start_failed" };
  return { rollback: false, basis: "not_a_start_failure" };
}
// A version that already started healthy is not undone because a later launch did not finish (closed
// while loading, the computer shut down, a crash): the stable launcher rolls back on a leftover
// boot-attempt.json, so it goes as soon as this launch is known to run a proven version. A new version's
// first start keeps it until its page renders (markHealthy).
function forgetBootOfProvenVersion(context = global.__xiaoxiComponents) {
  if (!context?.paths) return;
  const selection = readJson(context.paths.selection, {}) || {};
  if (selection.pending) return;
  // Proven for this whole launch: a page that crashes before it renders does not undo it either (main.cjs).
  context.proven = true;
  try { fs.rmSync(path.join(context.paths.directory, "boot-attempt.json"), { force: true }); } catch { /* The launcher's own check stays. */ }
  // Left by the slow-start counter (1.3.40-1.3.86), which nothing reads any more.
  try { fs.rmSync(path.join(context.paths.directory, "slow-starts.json"), { force: true }); } catch { /* Harmless. */ }
}
// After a rollback the launch update runs once more by itself (customers pressed 立即更新 and it worked);
// a second rollback before an update succeeds stops it, so a release that cannot start is not installed
// again and again. The mark goes when an update starts healthy.
function claimRollbackRetry(paths = global.__xiaoxiComponents?.paths) {
  if (!paths) return false;
  const file = path.join(paths.directory, "rollback-retry.json");
  if (fs.existsSync(file)) return false;
  try { writeJsonAtomic(file, { at: new Date().toISOString() }); return true; } catch { return false; }
}
function saveSelection(paths, selection) {
  fs.mkdirSync(paths.directory, { recursive: true });
  writeJsonAtomic(paths.selection, selection);
  return selection;
}
function rollbackSelection(paths, reason) {
  const current = readJson(paths.selection, {});
  const previous = current.previous || null;
  return saveSelection(paths, { active: previous, previous: null, pending: null, failure: reason, lastUpdate: null });
}
function applicationPath(appRuntime) { return global.__xiaoxiComponents?.applicationRoot || appRuntime.getAppPath(); }
function resourcesPath(fallback = process.resourcesPath) { return global.__xiaoxiComponents?.resourcesRoot || fallback; }
function businessVersion(appRuntime) { return global.__xiaoxiComponents?.version || appRuntime.getVersion(); }
function currentRoot(fallback = path.dirname(process.execPath)) { return global.__xiaoxiComponents?.root || fallback; }
function markHealthy() {
  const context = global.__xiaoxiComponents;
  if (!context || context.healthy || context.verificationFailed) return;
  try { if (context.receipt) recordVerification(context.paths, context.receipt, "healthy"); }
  catch (error) {
    if (error.message === "component_manifest_changed_during_startup") { context.verificationFailed = true; return; }
    console.warn(`Verification receipt unavailable: ${error.message}`);
  }
  fs.rmSync(path.join(context.paths.directory, "boot-attempt.json"), { force: true });
  context.healthy = true;
  const selection = readJson(context.paths.selection, {});
  // A rollback's message was shown at this launch; a healthy run ends it, or it reappeared on every launch.
  if (!selection.pending && selection.failure) { saveSelection(context.paths, { ...selection, failure: "" }); return; }
  if (!selection.pending || selection.active !== context.id) return;
  const complete = { version: context.version, notes: context.notes || "", completedAt: new Date().toISOString(), unread: true };
  saveSelection(context.paths, { ...selection, pending: null, failure: "", lastUpdate: complete });
  fs.rmSync(path.join(context.paths.directory, "rollback-retry.json"), { force: true });
  if (selection.pending.jobId && /^[a-f0-9-]{36}$/.test(selection.pending.jobId)) {
    writeJsonAtomic(path.join(context.paths.jobs, selection.pending.jobId + ".ack.json"), { ok: true, version: context.version });
  }
}
module.exports = { forgetBootOfProvenVersion, claimRollbackRetry, readJson, updatePaths, generationPath, verifySelected, saveSelection, rollbackSelection,
  applicationPath, resourcesPath, businessVersion, currentRoot, markHealthy, createRuntimeVerification, ensureRuntimeGroup, beginBoot,
  bootVerificationReceipt, recordVerification, invalidateVerification, runtimeLaunchFailed, serviceRollbackDecision };
