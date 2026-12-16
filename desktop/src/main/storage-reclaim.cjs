const crypto = require("node:crypto"), fs = require("node:fs"), path = require("node:path");

// What an update leaves behind and nothing reads once this version has started healthy (user 2026-11-29:
// a customer's C drive went from 50 GB free to 5 GB; "你备份那么多，有什么用呢"):
// - <profile>-update-backups: data copies taken before a full upgrade. A failed upgrade restores the
//   program only and never these copies, so they were pure growth (21.7 GB on that customer machine).
// - program-backups: the program copy used to undo a full install that failed; done once it started.
// - preserved-backup-data: files kept back from those copies.
// - helper-runtime: verified older updater copies. Quarantines belong to the retention ledger.
// - backup-registry.json: the ledger of all of the above.
// - <sha256>.exe / .part: a full installer already installed.
// The caller runs this only after this version's page rendered and with no update helper alive. An update
// may still start while this runs: what it prepares is new (under an hour old) or is this program's own
// updater copy (keepHelperRuntime), and both stay.
const HOUR = 3600_000;

async function sizeOf(target) {
  let total = 0;
  const stack = [target];
  while (stack.length) {
    const current = stack.pop();
    let stat;
    try { stat = await fs.promises.lstat(current); } catch { continue; }
    if (stat.isSymbolicLink()) continue;
    if (!stat.isDirectory()) { total += stat.size; continue; }
    let names = [];
    try { names = await fs.promises.readdir(current); } catch { continue; }
    for (const name of names) stack.push(path.join(current, name));
  }
  return total;
}

async function reclaimStorage(profile, { now = Date.now, keepHelperRuntime = "", stopped = () => false } = {}) {
  const cloud = path.join(profile, "data", "cloud-maintenance"), components = path.join(cloud, "components");
  const backups = path.join(path.dirname(profile), path.basename(profile) + "-update-backups");
  const result = { freed_bytes: 0, removed: 0, failed: 0 };
  // stopped(): an update is starting and needs the lock; what is left goes at the next start.
  const remove = async target => {
    if (result.stopped) return;
    if (stopped()) { result.stopped = true; return; }
    try { await fs.promises.lstat(target); } catch { return; }
    const bytes = await sizeOf(target);
    try {
      await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
      result.freed_bytes += bytes; result.removed += 1;
    } catch {
      // One locked file: what did go still counts.
      result.freed_bytes += Math.max(0, bytes - await sizeOf(target)); result.failed += 1;
    }
  };
  const children = async directory => { try { return (await fs.promises.readdir(directory)).map(name => path.join(directory, name)); } catch { return []; } };
  const young = async target => { try { return now() - (await fs.promises.stat(target)).mtimeMs < HOUR; } catch { return true; } };

  for (const target of await children(backups)) await remove(target);
  for (const target of await children(path.join(components, "program-backups"))) if (!await young(target)) await remove(target);
  const matchesHelperSlot = (name, id) => Boolean(id) && (name === id
    || (name.startsWith(id + "-") && /^[a-f0-9]{8}$/.test(name.slice(id.length + 1))));
  const activeHelperSlots = new Set();
  let jobsUncertain = false;
  const jobsDir = path.join(components, "jobs");
  try {
    if (fs.existsSync(jobsDir)) {
      for (const name of fs.readdirSync(jobsDir)) {
        if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
        let job;
        try { job = JSON.parse(fs.readFileSync(path.join(jobsDir, name), "utf8")); }
        catch { jobsUncertain = true; break; }
        let status = null;
        try {
          const statusFile = path.join(jobsDir, `${name.slice(0, -5)}.status.json`);
          if (fs.existsSync(statusFile)) status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
        } catch { jobsUncertain = true; break; }
        if (!["complete", "error"].includes(status?.phase)) {
          if (/^[a-f0-9]{64}$/.test(String(job?.helperRuntimeIdentity || ""))) activeHelperSlots.add(job.helperRuntimeIdentity);
          if (job?.helperExecutable) activeHelperSlots.add(path.basename(path.dirname(job.helperExecutable)));
        }
      }
    }
  } catch { jobsUncertain = true; }
  const canReclaimHelperTarget = async target => {
    const name = path.basename(target);
    let stat;
    try { stat = await fs.promises.lstat(target, { bigint: true }); }
    catch { return false; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    // Only the retention ledger can verify a renamed quarantine against its original identity.
    if (name.startsWith(".discard-") || name.startsWith(".reclaim-")) return false;
    try {
      const receiptPath = path.join(target, ".helper-runtime.json");
      const receiptStat = await fs.promises.lstat(receiptPath);
      if (receiptStat.isSymbolicLink() || !receiptStat.isFile()) return false;
      const record = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
      const sameDir = process.platform === "win32"
        ? path.resolve(String(record?.owned?.directory || "")).toLowerCase() === path.resolve(target).toLowerCase()
        : path.resolve(String(record?.owned?.directory || "")) === path.resolve(target);
      return record?.schema === 2 && sameDir
        && String(stat.dev) === String(record?.owned?.identity?.dev)
        && String(stat.ino) === String(record?.owned?.identity?.ino);
    } catch { return false; }
  };
  for (const target of await children(path.join(components, "helper-runtime"))) {
    if (jobsUncertain) break;
    const slotName = path.basename(target);
    if (matchesHelperSlot(slotName, keepHelperRuntime) || activeHelperSlots.has(slotName)
        || [...activeHelperSlots].some(id => matchesHelperSlot(slotName, id))) continue;
    if (!await young(target) && await canReclaimHelperTarget(target)) await remove(target);
  }
  await remove(path.join(cloud, "preserved-backup-data"));

  // Orphan component generations left behind when an earlier update or interrupted prepare never entered
  // the retention ledger: keep active, previous, pending, backup-registry references, running execPath,
  // and anything touched in the last hour. Only run when selection.json has a valid active generation.
  const HEX64 = /^[a-f0-9]{64}$/;
  let selection;
  try { selection = JSON.parse(fs.readFileSync(path.join(components, "selection.json"), "utf8")); } catch { selection = null; }
  if (selection && HEX64.test(String(selection.active || ""))) {
    const keepGenerations = new Set([selection.active, selection.previous].filter(id => HEX64.test(String(id || ""))));
    try {
      const sets = JSON.parse(fs.readFileSync(path.join(components, "backup-registry.json"), "utf8")).sets || [];
      for (const set of sets) {
        for (const id of [set?.programBackup?.selection?.active, set?.programBackup?.selection?.previous]) {
          if (HEX64.test(String(id || ""))) keepGenerations.add(id);
        }
      }
    } catch { /* No readable backup registry. */ }
    let canSweep = false;
    try {
      const pendingState = JSON.parse(fs.readFileSync(path.join(cloud, "state.json"), "utf8")).pending;
      canSweep = pendingState === null;
      if (pendingState?.kind === "components") {
        const payload = pendingState.envelope?.payload ?? pendingState.payload;
        const hasPayload = typeof payload === "string" && payload.length > 0;
        if (hasPayload) keepGenerations.add(crypto.createHash("sha256").update(payload).digest("hex"));
        const staged = typeof pendingState.generationRoot === "string" && path.basename(pendingState.generationRoot);
        if (HEX64.test(staged)) keepGenerations.add(staged);
        canSweep = hasPayload || HEX64.test(staged);
      }
      // Only sweep orphans here. The ledger also protects a prepared candidate
      // before state.json is committed, and owns retries for locked generations.
      const ledger = path.join(components, ".artifact-retention.json");
      if (fs.existsSync(ledger)) {
        for (const entry of Object.values(JSON.parse(fs.readFileSync(ledger, "utf8")))) {
          for (const file of [...entry.owned, ...entry.generations.flat()]) keepGenerations.add(path.basename(file));
        }
      }
      const inbox = path.join(components, ".artifact-retention-requests");
      if (fs.existsSync(inbox) && fs.readdirSync(inbox).some(name => name.endsWith(".json"))) canSweep = false;
    } catch { canSweep = false; }
    const execResolved = path.resolve(process.execPath).toLowerCase();
    if (canSweep) for (const target of await children(path.join(components, "generations"))) {
      const name = path.basename(target);
      if (!HEX64.test(name) && !name.startsWith(".prepare-")) continue;
      if (keepGenerations.has(name)) continue;
      if (execResolved.startsWith(path.resolve(target).toLowerCase() + path.sep)) continue;
      if (!await young(target)) await remove(target);
    }
  }

  // Historical multipart per-recipient temp copies under active_touch/workflow-tasks/*/message-parts.
  for (const taskDir of await children(path.join(profile, "data", "active_touch", "workflow-tasks"))) {
    const partsDir = path.join(taskDir, "message-parts");
    try { if (!(await fs.promises.lstat(partsDir)).isDirectory()) continue; } catch { continue; }
    let taskState = null;
    try {
      taskState = JSON.parse(fs.readFileSync(path.join(taskDir, "touch_task.json"), "utf8").replace(/^\uFEFF/, ""));
      if (!taskState?.status) continue;
    } catch (error) {
      // Recovery can restore a paused task from a lagging backup. Only the task loader may decide which part is current.
      if (error.code !== "ENOENT" || fs.existsSync(path.join(taskDir, "touch_task.json.bak"))) continue;
    }
    if (!taskState || taskState.status === "completed" || taskState.status === "stopped") {
      if (!await young(partsDir)) await remove(partsDir);
    } else {
      const activeReqId = taskState.results?.[taskState.current_index]?.request_id;
      if (!activeReqId) continue;
      const activeKey = crypto.createHash("sha256").update(String(activeReqId)).digest("hex");
      for (const child of await children(partsDir)) {
        if (path.basename(child) === activeKey) continue;
        if (!await young(child)) await remove(child);
      }
    }
  }

  // The ledger goes too, unless it still points at copies kept somewhere else (a developer's
  // relocated backups): those stay findable.
  const registry = path.join(components, "backup-registry.json");
  try {
    const sets = JSON.parse(fs.readFileSync(registry, "utf8")).sets || [];
    const inside = place => [backups, components, cloud].some(root => path.resolve(String(place || "")).toLowerCase().startsWith(root.toLowerCase() + path.sep));
    const places = sets.flatMap(set => [set.data?.directory, set.programBackup?.program, ...(set.owners || []).map(owner => owner.directory)]).filter(Boolean);
    if (places.every(inside)) await remove(registry);
    else result.external_backups = places.filter(place => !inside(place)).length;
  } catch { await remove(registry); }

  // A full installer still waiting to be installed stays; so does a download touched in the last hour.
  // Without a readable state there is no knowing which one is waiting, so none goes.
  let pending;
  try { pending = JSON.parse(fs.readFileSync(path.join(cloud, "state.json"), "utf8")).pending; } catch { pending = undefined; }
  if (pending === null || pending?.kind) for (const target of await children(cloud)) {
    if (!/^[a-f0-9]{64}\.(?:exe|part)(?:\.verified\.json)?$/.test(path.basename(target))) continue;
    if (!await young(target)) await remove(target);
  }
  return result;
}

module.exports = { reclaimStorage, sizeOf };
