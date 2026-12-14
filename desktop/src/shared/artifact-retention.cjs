// Retention operates on physical files, including ASAR archives under Electron.
const fs = process.versions.electron ? require("original-fs") : require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { writeJsonAtomic } = require("../main/atomic-file.cjs");

function safePath(root, target) {
  const base = fs.realpathSync(root);
  const absolute = path.resolve(root, target);
  const relative = path.relative(base, absolute);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) throw new Error("Artifact path escapes managed root");
  let current = base;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    try { if (fs.lstatSync(current).isSymbolicLink()) throw new Error("Artifact path contains a link"); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return absolute;
}

const canonicalKey = value => (process.platform === "win32" ? String(value).toLowerCase() : String(value));

function removeOwned(root, target, expectedIdentity = null, { category = null } = {}) {
  const absolute = safePath(root, target);
  const inspect = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error("Artifact tree contains a link");
      if (entry.isDirectory()) inspect(path.join(directory, entry.name));
    }
  };
  if (!expectedIdentity && (category === "helper-runtime" || category === "failed-helper-preparations")) {
    let info;
    try { info = fs.lstatSync(absolute, { bigint: true }); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      console.warn(`Artifact cleanup skipped: unverified legacy helper (${target})`);
      return;
    }
    const receiptPath = path.join(absolute, ".helper-runtime.json");
    let record = null;
    try {
      const receiptStat = fs.lstatSync(receiptPath);
      if (!receiptStat.isSymbolicLink() && receiptStat.isFile()) {
        record = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
      }
    } catch { record = null; }
    if (record?.schema === 2 && canonicalKey(record.owned?.directory || "") === canonicalKey(absolute)
        && String(info.dev) === String(record.owned?.identity?.dev)
        && String(info.ino) === String(record.owned?.identity?.ino)) {
      expectedIdentity = record.owned.identity;
    } else {
      console.warn(`Artifact cleanup skipped: missing or mismatched legacy helper receipt (${target})`);
      return;
    }
  }
  if (expectedIdentity && expectedIdentity.dev != null && expectedIdentity.ino != null) {
    const matches = stat => !stat.isSymbolicLink()
      && String(stat.dev) === String(expectedIdentity.dev)
      && String(stat.ino) === String(expectedIdentity.ino);
    const parentDir = path.dirname(absolute);
    const token = crypto.createHash("sha256").update(JSON.stringify([absolute.toLowerCase(), expectedIdentity])).digest("hex").slice(0, 16);
    const quarantine = path.basename(absolute).startsWith(".reclaim-") ? absolute : path.join(parentDir, `.reclaim-${token}`);
    let info = null;
    if (quarantine !== absolute) {
      try { info = fs.lstatSync(quarantine, { bigint: true }); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (info && !matches(info)) throw new Error("Artifact quarantine path conflict");
    }
    if (!info) {
      try { info = fs.lstatSync(absolute, { bigint: true }); }
      catch (error) { if (error.code === "ENOENT") return; throw error; }
      if (!matches(info)) {
        console.warn(`Artifact cleanup skipped: directory identity changed (${target})`);
        return;
      }
      if (quarantine !== absolute) fs.renameSync(absolute, quarantine);
    }
    const sameParent = process.platform === "win32"
      ? fs.realpathSync(parentDir).toLowerCase() === parentDir.toLowerCase()
      : fs.realpathSync(parentDir) === parentDir;
    if (!sameParent || !matches(fs.lstatSync(quarantine, { bigint: true }))) {
      throw new Error("Artifact identity changed after quarantine");
    }
    if (info.isDirectory()) inspect(quarantine);
    if (!matches(fs.lstatSync(quarantine, { bigint: true }))) {
      throw new Error("Artifact identity changed before removal");
    }
    fs.rmSync(quarantine, { recursive: true, force: true });
    return;
  }
  // Reject links inside a tree as well as links in its ancestors.
  if (fs.existsSync(absolute) && fs.statSync(absolute).isDirectory()) inspect(absolute);
  fs.rmSync(absolute, { recursive: true, force: true });
}

// Only entries registered by this implementation are eligible for retirement.
// Existing historical backups and user data are never discovered by globbing.
function retainArtifacts(root, category, targets, keep = 1, owned = targets, { deferCleanup = false, ownedIdentities = null } = {}) {
  fs.mkdirSync(root, { recursive: true });
  root = fs.realpathSync(root);
  const ledger = path.join(root, ".artifact-retention.json");
  const lock = `${ledger}.lock`;
  const inbox = safePath(root, ".artifact-retention-requests");
  let fd;
  try {
    if (category !== null && !/^[a-z0-9-]+$/i.test(category) || !Number.isInteger(keep) || keep < 1) throw new Error("Invalid retention policy");
    const relativePaths = values => values.map(t => path.relative(root, safePath(root, t)));
    const normalizedIdentities = {};
    if (ownedIdentities && typeof ownedIdentities === "object") {
      for (const [key, value] of Object.entries(ownedIdentities)) {
        if (value && value.dev != null && value.ino != null) {
          normalizedIdentities[canonicalKey(path.relative(root, safePath(root, key)))] = { dev: String(value.dev), ino: String(value.ino) };
        }
      }
    }
    fs.mkdirSync(inbox, { recursive: true });
    if (category !== null) {
      const receipt = path.join(inbox, `${Date.now()}-${crypto.randomUUID()}.json`);
      writeJsonAtomic(receipt, {
        category,
        refs: relativePaths(targets),
        owned: relativePaths(owned),
        keep,
        ...(Object.keys(normalizedIdentities).length ? { ownedIdentities: normalizedIdentities } : {})
      });
    }
    // A deferred request stays in the inbox, including after a process crash.
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        fd = fs.openSync(lock, "wx");
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid }));
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        try {
          const identity = fs.readFileSync(lock, "utf8");
          let pid;
          try { pid = JSON.parse(identity).pid; } catch { /* A crashed writer may leave an empty lock. */ }
          if ((!Number.isInteger(pid) || pid <= 0) && Date.now() - fs.statSync(lock).mtimeMs > 60000 && fs.readFileSync(lock, "utf8") === identity) fs.unlinkSync(lock);
          if (Number.isInteger(pid) && pid > 0) {
            try { process.kill(pid, 0); }
            catch (probeError) {
              if (probeError.code === "ESRCH" && fs.readFileSync(lock, "utf8") === identity) fs.unlinkSync(lock);
            }
          }
        } catch { /* A live writer may still be writing the lock identity. */ }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    }
    if (fd === undefined) throw new Error("Retention busy; ownership request saved for next run");
    const data = fs.existsSync(ledger) ? JSON.parse(fs.readFileSync(ledger, "utf8")) : {};
    // Earlier ledgers owned complete backups. Normalize both saved state and
    // interrupted requests before deduplication, so replay cannot lose a slot.
    const normalize = (category, values) => category === "local-install-backups"
      ? [...new Set(values.map(relative => path.basename(relative) === "program" ? relative : path.join(relative, "program")))] : values;
    const backups = data["local-install-backups"];
    if (backups) {
      const generations = backups.generations.map(generation => normalize("local-install-backups", generation));
      backups.generations = generations.filter((generation, index) => !generations.slice(index + 1).some(next => JSON.stringify(next) === JSON.stringify(generation)));
      backups.owned = normalize("local-install-backups", backups.owned);
    }
    delete data["successful-full-upgrades"];
    const requests = fs.readdirSync(inbox).filter(name => name.endsWith(".json")).sort();
    for (const name of requests) {
      const request = JSON.parse(fs.readFileSync(safePath(root, path.join(inbox, name)), "utf8"));
      if (!/^[a-z0-9-]+$/i.test(request.category) || !Number.isInteger(request.keep) || request.keep < 1) throw new Error("Invalid saved retention request");
      for (const item of [...request.refs, ...request.owned]) safePath(root, item);
      if (request.category === "successful-full-upgrades") continue;
      request.refs = normalize(request.category, request.refs);
      request.owned = normalize(request.category, request.owned);
      const state = data[request.category] || { generations: [], owned: [] };
      const dedupeOwned = values => {
        const seen = new Set();
        return values.filter(item => {
          const key = canonicalKey(item);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      };
      state.generations = [...state.generations.filter(g => JSON.stringify(g.map(canonicalKey)) !== JSON.stringify(request.refs.map(canonicalKey))), request.refs].slice(-request.keep);
      state.owned = dedupeOwned([...state.owned, ...request.owned]);
      if (request.ownedIdentities && typeof request.ownedIdentities === "object") {
        state.ownedIdentities = { ...(state.ownedIdentities || {}) };
        for (const [k, v] of Object.entries(request.ownedIdentities)) {
          state.ownedIdentities[canonicalKey(k)] = v;
        }
      }
      data[request.category] = state;
    }
    const protectedFiles = new Set(Object.values(data).flatMap(state => state.generations.flat()).map(canonicalKey));
    if (deferCleanup) {
      for (const state of Object.values(data)) {
        if (state.owned.some(relative => !protectedFiles.has(canonicalKey(relative)))) {
          state.cleanupDeferred = { reason: deferCleanup === "active_update" ? "active_update" : "requested", at: new Date().toISOString() };
        }
      }
    }
    const save = () => writeJsonAtomic(ledger, data);
    save();
    for (const name of requests) fs.unlinkSync(path.join(inbox, name));
    // References and deferral reason are durable even while a helper still
    // owns an obsolete file. Ordinary retry keeps its deletion ownership.
    if (deferCleanup) return true;
    for (const [categoryName, state] of Object.entries(data)) {
      delete state.cleanupDeferred;
      delete state.cleanupFailure;
      state.owned = state.owned.filter(relative => {
        const key = canonicalKey(relative);
        if (protectedFiles.has(key)) return true;
        try {
          const expectedId = state.ownedIdentities?.[key] || state.ownedIdentities?.[relative] || null;
          removeOwned(root, relative, expectedId, { category: categoryName });
          if (state.ownedIdentities) {
            delete state.ownedIdentities[key];
            delete state.ownedIdentities[relative];
          }
          return false;
        }
        catch (error) {
          state.cleanupFailure = { reason: error.code || "cleanup_failed", at: new Date().toISOString() };
          console.warn(`Artifact cleanup deferred: ${error.message}`); return true;
        }
      });
    }
    save();
    return true;
  } catch (error) {
    console.warn(`Artifact retention deferred: ${error.message}`);
    return false;
  } finally {
    if (fd !== undefined) { fs.closeSync(fd); fs.unlinkSync(lock); }
  }
}
function retryArtifacts(root, options) {
  if (!fs.existsSync(root)) return true;
  try {
    const inbox = safePath(root, ".artifact-retention-requests");
    if (fs.existsSync(path.join(root, ".artifact-retention.json"))
        || fs.existsSync(inbox) && fs.readdirSync(inbox).some(name => name.endsWith(".json"))) {
      return retainArtifacts(root, null, [], 1, [], options);
    }
    return true;
  } catch (error) { console.warn(`Artifact retention deferred: ${error.message}`); return false; }
}
function artifactOwnershipRegistered(root, target) {
  const relKey = canonicalKey(path.relative(fs.realpathSync(root), safePath(root, target)));
  try {
    const ledger = JSON.parse(fs.readFileSync(path.join(root, ".artifact-retention.json"), "utf8"));
    if (Object.values(ledger).some(state => Array.isArray(state?.owned) && state.owned.some(item => canonicalKey(item) === relKey))) return true;
  } catch { /* A persisted inbox request is also sufficient for later retry. */ }
  try {
    const inbox = safePath(root, ".artifact-retention-requests");
    return fs.readdirSync(inbox).filter(name => name.endsWith(".json")).some(name => {
      const file = safePath(root, path.join(inbox, name));
      try { return JSON.parse(fs.readFileSync(file, "utf8")).owned?.some(item => canonicalKey(item) === relKey) === true; }
      catch { return false; }
    });
  } catch { return false; }
}
module.exports = { retainArtifacts, removeOwned, safePath, retryArtifacts, artifactOwnershipRegistered };
