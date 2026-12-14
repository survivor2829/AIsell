const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), crypto = require("node:crypto"), vm = require("node:vm");
const contract = require("../shared/launcher-contract.cjs");
const pathsApi = require("./component-paths.cjs");
assert.equal(typeof pathsApi.recordVerification, "function", "prepare must publish a first-boot receipt");
const source = fs.readFileSync(path.join(__dirname, "bootstrap.cjs"), "utf8");
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "stable-bootstrap-check-"));
const keys = crypto.generateKeyPairSync("ed25519");
const config = { appId: "fixture.launcher", channel: "test", signingPublicKey: keys.publicKey.export({ type: "spki", format: "pem" }) };
const locations = {
  application: "resources/app/src/main/main.cjs", updater: "resources/app/src/main/updater-bootstrap.cjs",
  assets: "resources/app/dist/assets/example.png", "content-engine": "resources/content-engine/worker.exe",
  "product-detail": "resources/product-detail/worker.exe", video: "resources/content-engine/remotion-render-worker.mjs"
};
function write(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); }
function json(file, value) { write(file, JSON.stringify(value)); }
function setup(name) {
  const root = path.join(fixture, name), installed = path.join(root, "installed");
  const profile = path.join(root, "xiaoxi-active-touch-test"), paths = pathsApi.updatePaths(profile);
  const baseFile = { path: "fixed-runtime.bin", size: 4, sha256: contract.digest("base"), component: "base" };
  const base = { version: "1.1.105", fingerprint: contract.treeHash([baseFile]) };
  const baseline = { schema: 2, updateProtocol: 5, dataSchema: 2, base, files: [baseFile] };
  write(path.join(installed, baseFile.path), "base");
  write(path.join(installed, locations.updater), "module.exports={start(){}}");
  baseline.files.push({ path: locations.updater, component: "updater", size: 26, sha256: contract.digest("installed") });
  json(path.join(installed, "component-base.json"), baseline);
  json(path.join(installed, "resources/app/dist/build-edition.json"), { edition: "development" });
  json(path.join(installed, "resources/app/src/shared/launcher-trust.json"), config);
  return { root, installed, profile, paths, base, baseFile, baseline };
}
function candidate(test, version, { receipt = true } = {}) {
  const files = [test.baseFile], components = {};
  for (const name of contract.COMPONENTS) {
    const text = name + ":" + version, file = { path: locations[name], size: Buffer.byteLength(text), sha256: contract.digest(text), component: name };
    files.push(file);
    const hash = contract.digest(name);
    components[name] = { name, sha256: hash, size: 1, treeSha256: contract.treeHash([file]),
      file: "/components/" + hash + ".zip", expandedSize: file.size, fileCount: 1 };
  }
  const manifest = { schema: 2, updateProtocol: 5, appId: config.appId, channel: config.channel, platform: "win32", arch: "x64",
    version, base: test.base, minBaseVersion: test.base.version, dataSchema: 2, sequence: Number(version.split(".")[2]), notes: "", components };
  const payload = JSON.stringify(manifest), id = contract.digest(payload);
  const envelope = { payload, signature: crypto.sign(null, Buffer.from(payload), keys.privateKey).toString("base64") };
  const root = path.join(test.paths.generations, id);
  for (const file of files) write(path.join(root, file.path), file.component === "base" ? "base" : file.component + ":" + version);
  json(path.join(root, "component-base.json"), { schema: 2, updateProtocol: 5, dataSchema: 2, base: test.base, files });
  json(path.join(root, "component-complete.json"), envelope);
  if (receipt) pathsApi.recordVerification(test.paths, pathsApi.bootVerificationReceipt(test.paths, root), "prepared");
  return { root, id, manifest, envelope };
}
async function launch(test, { version = "1.1.105", args = [], fail = false, helper = false, packaged = true } = {}) {
  const events = [], notices = [], reads = [], imports = [];
  let finish, locked = 0, relaunched;
  const done = new Promise(resolve => { finish = resolve; });
  const context = {};
  const app = { isPackaged: packaged, getPath: () => test.root, setPath(key, value) { assert.equal(value, test.profile); },
    getVersion: () => version, requestSingleInstanceLock() { locked++; return true; },
    quit() { finish({ quit: true }); }, exit(code) { finish({ exit: code }); },
    relaunch(options) { relaunched = options; } };
  const physicalFs = new Proxy(fs, { get(target, key) {
    if (key === "readFileSync") return (file, ...rest) => {
      reads.push(file); assert.ok(String(file).endsWith(".json"), "bootstrap may only read JSON, never file payloads");
      if (helper && String(file).endsWith("selection.json")) throw Error("helper must not select active generation");
      return target.readFileSync(file, ...rest);
    };
    if (key === "createReadStream") return () => { throw Error("startup must not hash payloads"); };
    return target[key];
  } });
  vm.runInNewContext(source, {
    __dirname: path.join(test.installed, "resources/app/src/main"), global: context,
    process: { argv: [path.join(test.installed, "app.exe"), ...args], env: {}, execPath: path.join(test.installed, "app.exe"),
      kill() { throw Object.assign(Error("gone"), { code: "ESRCH" }); } },
    console, require(id) {
      imports.push(id);
      if (id === "electron") return { app, dialog: { showErrorBox(title, message) { notices.push({ title, message }); } },
        protocol: { registerSchemesAsPrivileged() { events.push("scheme"); } } };
      if (id === "node:path") return path;
      if (id === "node:fs") return physicalFs;
      if (id === "./atomic-file.cjs") return require(id);
      if (id === "../shared/launcher-contract.cjs") return contract;
      if (id === "./content-media-scheme.cjs") return { registerContentMediaScheme: protocol => protocol.registerSchemesAsPrivileged([]) };
      if (id === "./startup-timing.cjs") return { createStartupTiming: () => ({ mark(stage) { events.push(stage); } }) };
      if (id.endsWith("updater-bootstrap.cjs")) return { async start(bootContext) {
        events.push("updater"); assert.ok(events.includes("scheme"));
        if (fail) throw Error("fixture updater loading failure");
        finish({ loaded: bootContext });
      } };
      throw Error("stable launcher loaded mutable dependency " + id);
    }
  });
  const result = await done;
  return { ...result, events, notices, reads, imports, locked, relaunched, context };
}
async function main() {
  const healthy = setup("prepared");
  const target = candidate(healthy, "1.1.107");
  json(healthy.paths.selection, { active: target.id, previous: null, pending: { attempted: false, jobId: "fixture" } });
  const first = await launch(healthy);
  assert.equal(first.loaded.root, target.root);
  assert.equal(first.loaded.receipt.hit, true, "prepared receipt is enough on first boot");
  assert.ok(first.events.includes("component_verification_cache_hit"));
  assert.equal(first.imports.includes("./component-paths.cjs"), false, "trust checks cannot import mutable paths");
  assert.equal(JSON.parse(fs.readFileSync(healthy.paths.selection)).pending.attempted, true);

  // Preparation may reuse another generation; its complete baseline and failure
  // text must not change the target receipt's stable identity.
  const before = pathsApi.bootVerificationReceipt(healthy.paths, target.root);
  const foreign = setup("foreign-base");
  assert.equal(pathsApi.bootVerificationReceipt(healthy.paths, target.root, foreign.installed, "changed reason").identity, before.identity);
  global.__xiaoxiComponents = { paths: healthy.paths, root: target.root, id: target.id, version: "1.1.107", receipt: before, healthy: false };
  pathsApi.markHealthy();
  assert.equal(pathsApi.bootVerificationReceipt(healthy.paths, target.root).phase, "healthy");
  assert.equal(fs.existsSync(path.join(healthy.paths.directory, "boot-attempt.json")), false);
  const ordinary = await launch(healthy);
  assert.equal(ordinary.loaded.root, target.root);
  global.__xiaoxiComponents = { ...ordinary.loaded, healthy: false };
  pathsApi.markHealthy();
  // A rollback message is shown once: the next healthy run clears it (it used to reappear on every launch).
  json(healthy.paths.selection, { active: target.id, previous: null, pending: null, failure: "新版上次未能完成启动，已恢复上一版本。" });
  global.__xiaoxiComponents = { ...ordinary.loaded, healthy: false };
  pathsApi.markHealthy();
  assert.equal(JSON.parse(fs.readFileSync(healthy.paths.selection)).failure, "", "a healthy run clears the rollback message");
  assert.equal(JSON.parse(fs.readFileSync(healthy.paths.selection)).active, target.id);

  // A version that already ran is not undone because a later launch did not finish (closed while loading,
  // shut down, crashed): 47d2578f went back from 1.3.71 to 1.3.70 (2026-11-26). The stable launcher still
  // rolls back on a leftover boot-attempt.json; the updater removes it once the version is known proven.
  {
    const test = setup("proven-unfinished"), previous = candidate(test, "1.1.106"), current = candidate(test, "1.1.107");
    json(test.paths.selection, { active: current.id, previous: previous.id, pending: null });
    const crashed = await launch(test);
    assert.equal(crashed.loaded.root, current.root);
    assert.equal((await launch(test)).loaded.root, previous.root, "reproduced: a leftover attempt sends a proven version back");
    json(test.paths.selection, { active: current.id, previous: previous.id, pending: null });
    fs.rmSync(path.join(test.paths.directory, "boot-attempt.json"), { force: true });
    assert.equal((await launch(test)).loaded.root, current.root);
    global.__xiaoxiComponents = { paths: test.paths };
    pathsApi.forgetBootOfProvenVersion(); // updater-bootstrap, before the page; then the launch dies
    assert.equal((await launch(test)).loaded.root, current.root, "a proven version stays after an unfinished launch");
    assert.equal(global.__xiaoxiComponents.proven, true, "a page crash before render in this launch does not undo it");
    // A new version's first start keeps the attempt until its page renders: that rollback stays.
    json(test.paths.selection, { active: current.id, previous: previous.id, pending: { attempted: false, jobId: "fixture" } });
    fs.rmSync(path.join(test.paths.directory, "boot-attempt.json"), { force: true });
    assert.equal((await launch(test)).loaded.root, current.root);
    global.__xiaoxiComponents = { paths: test.paths };
    pathsApi.forgetBootOfProvenVersion();
    assert.equal(global.__xiaoxiComponents.proven, undefined, "a new version's first start is not proven");
    assert.equal((await launch(test)).loaded.root, previous.root, "an unfinished first start of a new version is still undone");
  }
  // The launcher reads three receipts. Later downloads pushed the previous version's out, so a rollback
  // failed once more and landed on the installed program (588e832a and c4e40b85 on 1.3.49, 2026-11-28/29).
  {
    const test = setup("receipt-order"), previous = candidate(test, "1.1.106"), current = candidate(test, "1.1.107");
    json(test.paths.selection, { active: current.id, previous: previous.id, pending: null });
    candidate(test, "1.1.108"); candidate(test, "1.1.109");
    json(path.join(current.root, "component-complete.json"), { ...current.envelope, signature: "invalid" });
    assert.equal((await launch(test)).loaded.root, previous.root, "the rollback reaches the previous version, not the installer's");
  }
  // After a rollback the launch update runs once more by itself; a second rollback before an update works stops it.
  {
    const test = setup("rollback-retry"), current = candidate(test, "1.1.107");
    assert.equal(pathsApi.claimRollbackRetry(test.paths), true);
    assert.equal(pathsApi.claimRollbackRetry(test.paths), false, "only once in a row");
    json(test.paths.selection, { active: current.id, previous: null, pending: { attempted: true, jobId: "11111111-2222-4333-8444-555555555555" } });
    fs.mkdirSync(test.paths.jobs, { recursive: true });
    global.__xiaoxiComponents = { paths: test.paths, root: current.root, id: current.id, version: "1.1.107",
      receipt: pathsApi.bootVerificationReceipt(test.paths, current.root), healthy: false };
    pathsApi.markHealthy();
    assert.equal(pathsApi.claimRollbackRetry(test.paths), true, "an update that started healthy allows the next retry");
  }

  for (const failure of ["signature", "receipt", "missing-entry", "unfinished"]) {
    const test = setup(failure), previous = candidate(test, "1.1.106"), current = candidate(test, "1.1.107", { receipt: failure !== "receipt" });
    json(test.paths.selection, { active: current.id, previous: previous.id, pending: { attempted: failure === "unfinished" } });
    if (failure === "signature") json(path.join(current.root, "component-complete.json"), { ...current.envelope, signature: "invalid" });
    if (failure === "missing-entry") fs.rmSync(path.join(current.root, locations.updater));
    const observed = await launch(test);
    assert.equal(observed.loaded.root, previous.root, failure + " must recover the previous generation");
    assert.equal(observed.events.filter(event => event === "updater").length, 1);
    assert.ok(observed.notices.some(item => item.title === "已恢复上一版本"));
  }

  const throwing = setup("throwing"), previous = candidate(throwing, "1.1.106"), current = candidate(throwing, "1.1.107");
  json(throwing.paths.selection, { active: current.id, previous: previous.id, pending: { attempted: false } });
  const failed = await launch(throwing, { fail: true, args: ["--xiaoxi-updated-launch", "job-fixture"] });
  assert.equal(failed.exit, 1);
  assert.ok(failed.relaunched.args.includes("--xiaoxi-launcher-fallback=1"));
  assert.ok(failed.relaunched.args.includes("--xiaoxi-updated-launch"));
  assert.ok(failed.relaunched.args.includes("job-fixture"));
  assert.equal(failed.events.filter(event => event === "updater").length, 1, "no fallback updater in the contaminated process");
  assert.equal(JSON.parse(fs.readFileSync(throwing.paths.selection)).active, previous.id);
  assert.equal(fs.existsSync(path.join(throwing.paths.directory, "boot-attempt.json")), false, "clean relaunch must not skip the restored previous generation");
  const restored = await launch(throwing, { args: failed.relaunched.args });
  assert.equal(restored.loaded.root, previous.root);

  const installed = setup("installer"), old = candidate(installed, "1.1.107");
  json(installed.paths.selection, { active: old.id, pending: { attempted: false } });
  const same = await launch(installed, { version: "1.1.107" });
  assert.equal(same.loaded.root, installed.installed, "same-version complete installer supersedes component selection");
  assert.equal(JSON.parse(fs.readFileSync(installed.paths.selection)).active, null);

  const helper = setup("helper");
  json(helper.paths.selection, { active: "invalid-local-selection" });
  const job = await launch(helper, { helper: true, args: ["--xiaoxi-update-job", "job-fixture"] });
  assert.equal(job.loaded.mode, "helper"); assert.equal(job.loaded.jobFile, "job-fixture"); assert.equal(job.locked, 0);
  assert.equal(fs.existsSync(path.join(helper.paths.directory, "boot-attempt.json")), false);
  const helperFailure = await launch(helper, { helper: true, fail: true, args: ["--xiaoxi-update-job", "job-fixture"] });
  assert.equal(helperFailure.exit, 1); assert.equal(helperFailure.relaunched, undefined, "helper errors cannot relaunch or alter normal selection");
  assert.equal(JSON.parse(fs.readFileSync(helper.paths.selection)).active, "invalid-local-selection");

  const invalidCache = setup("invalid-cache");
  json(path.join(invalidCache.paths.directory, "verification-cache.json"), { schema: 2, records: {} });
  assert.equal((await launch(invalidCache)).loaded.root, invalidCache.installed, "malformed optional receipt cache cannot break the installed fallback");

  const missing = setup("missing-baseline");
  fs.rmSync(path.join(missing.installed, "component-base.json"));
  const rejected = await launch(missing);
  assert.equal(rejected.exit, 1);
  assert.ok(rejected.notices.some(item => item.message.includes("component_base_verification_required")));

  const stop = setup("bounded"), broken = candidate(stop, "1.1.107");
  json(stop.paths.selection, { active: broken.id, pending: null });
  const exhausted = await launch(stop, { fail: true, args: ["--xiaoxi-launcher-fallback=2"] });
  assert.equal(exhausted.exit, 1); assert.equal(exhausted.relaunched, undefined);

  const runtime = setup("runtime-failure"), runtimePrevious = candidate(runtime, "1.1.106"), runtimeCurrent = candidate(runtime, "1.1.107");
  json(runtime.paths.selection, { active: runtimeCurrent.id, previous: runtimePrevious.id, pending: null });
  global.__xiaoxiComponents = { paths: runtime.paths, root: runtimeCurrent.root, id: runtimeCurrent.id, healthy: true };
  pathsApi.runtimeLaunchFailed(path.join(runtimeCurrent.root, "resources/content-engine/worker.exe"), { code: "ENOENT" });
  assert.equal(global.__xiaoxiComponents.verificationFailed, true);
  assert.equal((await launch(runtime)).loaded.root, runtimePrevious.root, "runtime launch failure requests rollback instead of content rehashing");

  const entryContext = {}, entryModule = { exports: {} }, entryCalls = [];
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "updater-bootstrap.cjs"), "utf8"), {
    global: entryContext, module: entryModule, require(id) {
      if (id === "node:path") return path;
      if (id === "./component-paths.cjs") return { createRuntimeVerification: pathsApi.createRuntimeVerification,
        forgetBootOfProvenVersion(context) { entryCalls.push("forget:" + context.root); } };
      if (id === "./main.cjs") { entryCalls.push("main"); return; }
      if (id === "./update-helper.cjs") return { async runHelper(job) { entryCalls.push(job); } };
      throw Error("unexpected updater import " + id);
    }
  });
  assert.equal(entryCalls.length, 0, "updater import has no startup side effects");
  await entryModule.exports.start(first.loaded);
  assert.equal(entryContext.__xiaoxiComponents.root, target.root);
  assert.equal(entryContext.__xiaoxiComponents.healthy, false);
  await entryModule.exports.start({ mode: "helper", jobFile: "job-fixture", userData: helper.profile });
  assert.deepEqual(entryCalls.slice(0, 2), ["forget:" + target.root, "main"]);
  assert.equal(entryCalls.length, 3); assert.equal(entryCalls[2].jobFile, "job-fixture", "helper mode never loads main.cjs");

  const metadata = await pathsApi.verifySelected(target.root, healthy.installed, config, { structure: false });
  assert.equal(metadata.version, target.manifest.version);
  const runtimeVerification = pathsApi.createRuntimeVerification();
  await runtimeVerification.ensure("content");
  await assert.rejects(runtimeVerification.ensure("unknown"), /component_verification_group_invalid/);
  const originals = fs.readFileSync(path.join(target.root, "component-base.json"));
  fs.appendFileSync(path.join(target.root, "component-base.json"), " ");
  assert.equal(pathsApi.bootVerificationReceipt(healthy.paths, target.root).hit, false, "manifest mutation invalidates receipt");
  fs.writeFileSync(path.join(target.root, "component-base.json"), originals);

  // Corrupted or partial helper caches heal in sibling slots without deleting existing directories.
  const helperRuntimeApi = require("./update-helper.cjs");
  const heal = setup("helper-runtime-self-heal");
  const healExe = path.join(heal.installed, "ai-app.exe");
  write(healExe, "exe");
  write(path.join(heal.installed, "resources/app/package.json"), "{}");
  json(path.join(heal.installed, "component-base.json"), {
    ...heal.baseline,
    components: { updater: { treeSha256: contract.digest("updater") } }
  });
  const identity = helperRuntimeApi.helperRuntimeIdentity(heal.installed, path.join(heal.installed, "resources/app"));
  const healOpts = {
    paths: heal.paths,
    installedRoot: heal.installed,
    applicationRoot: path.join(heal.installed, "resources/app"),
    executable: healExe
  };
  const helperDir = path.join(heal.paths.directory, "helper-runtime", identity);
  // 1) Partial/unowned directory at primary slot heals by creating an immutable sibling slot without deleting stale.tmp.
  write(path.join(helperDir, "stale.tmp"), "partial");
  const healed1 = await helperRuntimeApi.prepareHelperRuntime(healOpts);
  assert.equal(healed1.created, true, "partial primary slot heals via immutable sibling slot");
  assert.notEqual(path.dirname(healed1.helperExecutable), helperDir, "sibling slot has its own immutable path");
  assert.equal(fs.existsSync(healed1.helperExecutable), true);
  assert.equal(fs.existsSync(path.join(helperDir, "stale.tmp")), true, "existing primary slot is never deleted in place");
  const reused1 = await helperRuntimeApi.prepareHelperRuntime(healOpts);
  assert.equal(reused1.created, false, "clean sibling slot is reused");
  assert.equal(reused1.helperExecutable, healed1.helperExecutable);
  // 2) Healthy sibling slot + missing sourceExe -> preserves original ENOENT and keeps healthy cache intact.
  await assert.rejects(
    helperRuntimeApi.prepareHelperRuntime({ ...healOpts, executable: path.join(heal.installed, "missing-app.exe") }),
    error => error && error.code === "ENOENT"
  );
  assert.equal(fs.existsSync(healed1.helperExecutable), true, "healthy sibling cache is preserved when sourceExe is unreadable");
  // 3) Corrupted sibling slot (inventory mismatch) -> heals via a fresh immutable sibling slot without deleting old.
  const sibling1Dir = path.dirname(healed1.helperExecutable);
  write(path.join(sibling1Dir, "extra-junk.txt"), "corrupt");
  const healed2 = await helperRuntimeApi.prepareHelperRuntime(healOpts);
  assert.equal(healed2.created, true, "mismatched sibling inventory heals via new sibling slot");
  assert.notEqual(path.dirname(healed2.helperExecutable), sibling1Dir);
  assert.equal(fs.existsSync(path.join(sibling1Dir, "extra-junk.txt")), true, "old sibling slot is left intact for retention");
  // 4) Lingering .helper-preparing.json with matching valid receipt (even with different path casing) stays reusable.
  const sibling2Dir = path.dirname(healed2.helperExecutable);
  json(path.join(sibling2Dir, ".helper-preparing.json"), {
    identity,
    owned: { parent: healed2.owned.parent.toUpperCase(), directory: healed2.owned.directory.toUpperCase(), identity: healed2.owned.identity }
  });
  assert.equal((await helperRuntimeApi.prepareHelperRuntime(healOpts)).created, false, "case-differing matching preparing+receipt stays reusable");
  // 5) Internal symlink/junction inside primary slot is never traversed or deleted.
  const externalTarget = path.join(heal.root, "external-target");
  fs.mkdirSync(externalTarget, { recursive: true });
  write(path.join(externalTarget, "keep.txt"), "keep");
  fs.symlinkSync(externalTarget, path.join(helperDir, "escape-link"), "junction");
  assert.equal((await helperRuntimeApi.prepareHelperRuntime(healOpts)).created, false, "healthy sibling still reused safely");
  assert.equal(fs.existsSync(path.join(externalTarget, "keep.txt")), true, "external target is untouched");
  fs.unlinkSync(path.join(helperDir, "escape-link"));
  // Same size and receipt, damaged executable. Do not launch it or alter the old slot.
  write(healed2.helperExecutable, "bad");
  const repaired = await helperRuntimeApi.prepareHelperRuntime(healOpts);
  assert.equal(fs.readFileSync(repaired.helperExecutable, "utf8"), "exe", "reuse requires the original helper bytes");
  assert.equal(fs.readFileSync(healed2.helperExecutable, "utf8"), "bad");
  // 6) Ancestor cloud-maintenance junction is rejected before mkdir.
  const ancestorRoot = path.join(heal.root, "ancestor-link-test");
  const realCloudMaint = path.join(heal.root, "real-cloud-maint");
  fs.mkdirSync(path.join(realCloudMaint, "components"), { recursive: true });
  fs.mkdirSync(path.join(ancestorRoot, "data"), { recursive: true });
  fs.symlinkSync(realCloudMaint, path.join(ancestorRoot, "data", "cloud-maintenance"), "junction");
  await assert.rejects(
    helperRuntimeApi.prepareHelperRuntime({ ...healOpts, paths: pathsApi.updatePaths(ancestorRoot) }),
    /Artifact path contains a link|update_helper_runtime_invalid/
  );
  // 7) Separate resources/app missing its own component-base.json must NOT fall back to installedRoot.
  const separateGen = path.join(heal.root, "separate-gen");
  write(path.join(separateGen, "resources/app/package.json"), "{}");
  await assert.rejects(
    helperRuntimeApi.prepareHelperRuntime({ ...healOpts, applicationRoot: path.join(separateGen, "resources/app") }),
    /update_helper_identity_invalid/
  );
  // 8) Standalone helper payload omitting non-updater application files in component-base.json succeeds.
  const standaloneGen = path.join(heal.root, "standalone-gen");
  write(path.join(standaloneGen, "resources/app/version.txt"), "standalone");
  json(path.join(standaloneGen, "component-base.json"), {
    schema: 2,
    base: heal.base,
    files: [
      ...heal.baseline.files,
      { path: "resources/app/src/main/main.cjs", component: "application", size: 999 }
    ],
    components: { updater: { treeSha256: contract.digest("updater-standalone") } }
  });
  const standaloneRes = await helperRuntimeApi.prepareHelperRuntime({
    ...healOpts,
    applicationRoot: path.join(standaloneGen, "resources/app")
  });
  assert.equal(standaloneRes.created, true, "standalone helper omitting non-updater application files succeeds");
  // 9) Non-regular-file (dir) .helper-runtime.json receipt at primary slot fails closed.
  const primaryReceiptPath = path.join(helperDir, ".helper-runtime.json");
  fs.mkdirSync(primaryReceiptPath);
  await assert.rejects(helperRuntimeApi.prepareHelperRuntime(healOpts), /update_helper_runtime_invalid/);
  fs.rmSync(primaryReceiptPath, { recursive: true, force: true });
  // 10) Non-directory at primary slot fails closed.
  fs.rmSync(helperDir, { recursive: true, force: true });
  write(helperDir, "not-a-directory");
  await assert.rejects(helperRuntimeApi.prepareHelperRuntime(healOpts), /update_helper_runtime_invalid/);
  // 11) Deferred retirement (dev, ino) guard in artifact-retention.cjs refuses to delete an unrelated directory at the same path.
  const { retainArtifacts, retryArtifacts } = require("../shared/artifact-retention.cjs");
  const retentionRoot = path.join(heal.root, "retention-identity");
  const unrelatedDir = path.join(retentionRoot, "helper-runtime", ".discard-replaced");
  write(path.join(unrelatedDir, "keep-me.txt"), "unrelated");
  retainArtifacts(retentionRoot, "failed-helper-preparations", [], 1, [unrelatedDir], {
    deferCleanup: true,
    ownedIdentities: { [unrelatedDir]: { dev: "0", ino: "0" } }
  });
  assert.equal(retryArtifacts(retentionRoot, { deferCleanup: false }), true);
  assert.equal(fs.existsSync(path.join(unrelatedDir, "keep-me.txt")), true, "mismatched dev/ino prevents deleting unrelated directory");
  // 12) Legacy helper-runtime ledger entry without ownedIdentities refuses to delete a replaced directory (Round-7 P1 #3).
  const { artifactOwnershipRegistered } = require("../shared/artifact-retention.cjs");
  const legacyTarget = path.join(retentionRoot, "helper-runtime", "legacy-slot");
  write(path.join(legacyTarget, "keep-legacy.txt"), "replaced");
  retainArtifacts(retentionRoot, "helper-runtime", [legacyTarget], 1, [legacyTarget], { deferCleanup: true });
  const keepTarget = path.join(retentionRoot, "helper-runtime", "keep-slot");
  write(path.join(keepTarget, "ok.txt"), "ok");
  retainArtifacts(retentionRoot, "helper-runtime", [keepTarget], 1, [keepTarget], { deferCleanup: false });
  assert.equal(fs.existsSync(path.join(legacyTarget, "keep-legacy.txt")), true, "legacy ledger without verified receipt is not deleted");
  if (process.platform === "win32") {
    assert.equal(artifactOwnershipRegistered(retentionRoot, keepTarget.toUpperCase()), true, "artifactOwnershipRegistered is case-insensitive on win32");
  }
  // 13) Same-size corrupted base file is rejected with update_helper_source_incomplete (Round-7 P1 #3).
  const corruptBaseOpts = setup("corrupt-base-sha");
  const corruptBaseExe = path.join(corruptBaseOpts.installed, "ai-app.exe");
  write(corruptBaseExe, "exe");
  json(path.join(corruptBaseOpts.installed, "component-base.json"), {
    ...corruptBaseOpts.baseline,
    components: { updater: { treeSha256: contract.digest("updater") } }
  });
  write(path.join(corruptBaseOpts.installed, "fixed-runtime.bin"), "XXXX"); // same size (4), wrong sha256
  await assert.rejects(
    helperRuntimeApi.prepareHelperRuntime({
      paths: corruptBaseOpts.paths,
      installedRoot: corruptBaseOpts.installed,
      applicationRoot: path.join(corruptBaseOpts.installed, "resources/app"),
      executable: corruptBaseExe
    }),
    /update_helper_source_incomplete/
  );
  // 14) Missing package.json main entrypoint is rejected with update_helper_source_incomplete (Round-7 P1 #3).
  write(path.join(corruptBaseOpts.installed, "fixed-runtime.bin"), "base");
  json(path.join(corruptBaseOpts.installed, "resources/app/package.json"), { main: "src/main/missing-entry.cjs" });
  await assert.rejects(
    helperRuntimeApi.prepareHelperRuntime({
      paths: corruptBaseOpts.paths,
      installedRoot: corruptBaseOpts.installed,
      applicationRoot: path.join(corruptBaseOpts.installed, "resources/app"),
      executable: corruptBaseExe
    }),
    /update_helper_source_incomplete/
  );

  const desktop = setup("helper-desktop-bootstrap");
  const desktopOpts = { paths: desktop.paths, installedRoot: desktop.installed,
    applicationRoot: path.join(desktop.installed, "resources/app"), executable: path.join(desktop.installed, "app.exe") };
  write(desktopOpts.executable, "exe");
  const dependency = "resources/app/src/main/atomic-file.cjs";
  const files = [desktop.baseFile];
  for (const [file, component, bytes] of [
    ["resources/app/package.json", "application", JSON.stringify({ main: "src/main/bootstrap.cjs" })],
    ["resources/app/src/main/bootstrap.cjs", "base", "boot"], [dependency, "base", "good"],
    [locations.updater, "updater", "update"]
  ]) {
    write(path.join(desktop.installed, file), bytes);
    files.push({ path: file, component, size: bytes.length, sha256: contract.digest(bytes) });
  }
  json(path.join(desktop.installed, "component-base.json"), { ...desktop.baseline, files, components: { updater: { treeSha256: contract.digest("update") } } });
  const firstCopy = await helperRuntimeApi.prepareHelperRuntime(desktopOpts);
  write(path.join(firstCopy.owned.directory, dependency), "oops");
  assert.equal(fs.readFileSync(path.join(desktop.installed, dependency), "utf8"), "good", "bootstrap dependencies are isolated copies");
  const newCopy = await helperRuntimeApi.prepareHelperRuntime(desktopOpts);
  assert.equal(newCopy.created, true, "equal-length startup damage forces a fresh helper");
  assert.equal(fs.readFileSync(path.join(newCopy.owned.directory, dependency), "utf8"), "good");
  const unfinished = [];
  for (const suffix of ["abc00001", "abc00002", "abc00003"]) {
    const owned = await require("./update-storage.cjs").createOwnedDirectory(newCopy.owned.parent, newCopy.identity + "-" + suffix);
    if (suffix === "abc00003") owned.identity.ino = "0";
    json(path.join(owned.directory, ".helper-preparing.json"), { identity: newCopy.identity, owned });
    fs.utimesSync(owned.directory, new Date(0), new Date(0));
    unfinished.push(owned.directory);
  }
  const jobId = crypto.randomUUID();
  json(path.join(desktop.paths.jobs, jobId + ".json"), { id: jobId, helperRuntimeIdentity: newCopy.identity,
    helperExecutable: path.join(unfinished[1], "ai-update-helper.exe") });
  assert.equal((await helperRuntimeApi.prepareHelperRuntime(desktopOpts)).created, false);
  assert.ok(fs.existsSync(unfinished[0]), "cleanup is deferred outside the update lock");
  assert.equal(retryArtifacts(desktop.paths.directory, { deferCleanup: false }), true);
  assert.deepEqual(unfinished.map(dir => fs.existsSync(dir)), [false, true, true], "only unreferenced, verified interrupted copies retire");
  console.log("bootstrap self-check passed: signed prepare receipt, JSON-only startup, helper isolation, installer precedence and clean-process failure fallback");
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  delete global.__xiaoxiComponents;
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3 });
});
