// Files a video render only needs while it runs, left next to finished videos up to 1.3.81 and copied into every
// full-upgrade backup (customer C: drive full, 2026-11-29: 49 GB, 21.7 GB of it backups). Nothing reads them.
// Keep the names in step with sidecars/content-engine/content_engine/render_scratch.py.
const fs = process.versions.electron ? require("original-fs") : require("node:fs");
const path = require("node:path");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const SCRATCH = /^content-engine\/generated\/creative_project_[0-9a-f]{32}\/generated_video_[0-9a-f]{32}\/(?:visual-track\.mp4|mezzanine-base\.mp4|video-base\.mp4|visuals\/(?:(?:visual|bounded)-\d+\.mp4|concat\.txt))$/;
const isRenderScratch = relative => SCRATCH.test(relative.replaceAll("\\", "/").toLowerCase());
async function plainDirectory(directory) {
  try { const info = await fs.promises.lstat(directory); return info.isDirectory() && !info.isSymbolicLink(); }
  catch { return false; }
}
async function childDirectories(directory, pattern) {
  if (!await plainDirectory(directory)) return [];
  return (await fs.promises.readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && pattern.test(entry.name)).map(entry => path.join(directory, entry.name));
}
// One profile copy. A folder without its finished video is left alone; links are never followed.
async function discardScratch(root) {
  let bytes = 0;
  if (!await plainDirectory(path.join(root, "content-engine"))) return bytes;
  for (const project of await childDirectories(path.join(root, "content-engine", "generated"), /^creative_project_[0-9a-f]{32}$/)) {
    for (const video of await childDirectories(project, /^generated_video_[0-9a-f]{32}$/)) {
      try {
        const finished = await fs.promises.lstat(path.join(video, "video.mp4"));
        if (!finished.isFile() || !finished.size) continue;
      } catch { continue; }
      for (const directory of [video, path.join(video, "visuals")]) {
        if (!await plainDirectory(directory)) continue;
        for (const name of await fs.promises.readdir(directory)) {
          const file = path.join(directory, name);
          if (!isRenderScratch(path.relative(root, file))) continue;
          try {
            const info = await fs.promises.lstat(file);
            if (!info.isFile()) continue;
            await fs.promises.unlink(file);
            bytes += info.size;
          } catch { /* In use: the next start tries again. */ }
        }
      }
      // Only when empty, and never through a link: anything we do not know stays.
      const visuals = path.join(video, "visuals");
      if (await plainDirectory(visuals)) await fs.promises.rmdir(visuals).catch(() => {});
    }
  }
  return bytes;
}
// Existing backups keep every business file; only scratch goes. Deleted before the registry is saved: a crash in
// between leaves the entry listing missing scratch, and the next start finishes it (the reverse would pin it forever).
async function pruneBackupScratch(profile) {
  profile = await fs.promises.realpath(profile);
  const { withRegistry } = require("./update-backups.cjs");
  const { metadataInventory, verifySnapshot } = require("./update-storage.cjs");
  const parent = path.join(path.dirname(profile), path.basename(profile) + "-update-backups");
  return withRegistry(profile, async (registry, save) => {
    let bytes = 0;
    const registered = new Set();
    for (const set of registry.sets) {
      const directory = path.resolve(set.data?.directory || ""), files = set.data?.files;
      registered.add(directory.toLowerCase());
      // Pinned sets are backups someone made by hand; never touched.
      if (set.rotationPolicy !== "latest-confirmed" || !Array.isArray(files) || !files.some(file => isRenderScratch(file.path))) continue;
      // Sets can share one copy: a pinned one protects it.
      if (registry.sets.some(other => other.rotationPolicy !== "latest-confirmed" && path.resolve(other.data?.directory || "") === directory)) continue;
      if (!await plainDirectory(directory)) continue;
      // Only a copy known to be intact gets a fresh fast receipt; any other is hashed in full when next verified.
      const ignored = files.some(file => file.path === "update-backup.json") ? [] : ["update-backup.json"];
      const intact = await verifySnapshot(directory, files, set.data.verification, { ignored });
      bytes += await discardScratch(directory);
      const sharing = registry.sets.filter(other => path.resolve(other.data?.directory || "") === directory && Array.isArray(other.data?.files));
      // A scratch file that could not be removed stays listed, so the inventory keeps matching the folder.
      const keep = list => list.filter(file => !isRenderScratch(file.path) || fs.existsSync(path.join(directory, file.path)));
      const metadata = intact ? await metadataInventory(directory, file => !ignored.includes(path.relative(directory, file))) : null;
      for (const other of sharing) {
        const same = JSON.stringify(other.data.files) === JSON.stringify(files);
        other.data.files = keep(other.data.files);
        if (intact && same) other.data.verification = { schema: 1, files: other.data.files, metadata };
        else delete other.data.verification;
      }
      save(registry);
    }
    // Backups from before the registry existed (1.1.78 and earlier): nothing else ever cleaned them.
    for (const directory of await childDirectories(parent, /^[0-9a-f-]{36}$/)) {
      if (registered.has(directory.toLowerCase())) continue;
      try {
        if (JSON.parse(await fs.promises.readFile(path.join(directory, "update-backup.json"), "utf8")).kind !== "before-full-upgrade") continue;
      } catch { continue; }
      bytes += await discardScratch(directory);
    }
    return bytes + await prunePreservedScratch(profile);
  });
}
// The archive of data unique to retired backups: drop the scratch bytes no business file shares.
async function prunePreservedScratch(profile) {
  const root = path.join(profile, "data", "cloud-maintenance", "preserved-backup-data"), objects = path.join(root, "objects");
  if (!await plainDirectory(root) || !await plainDirectory(objects)) return 0;
  const receipts = [];
  for (const name of (await fs.promises.readdir(root)).filter(entry => entry.endsWith(".json"))) {
    const value = JSON.parse(await fs.promises.readFile(path.join(root, name), "utf8"));
    // One receipt we cannot read could be the only claim on an object: then remove nothing.
    if (value.schema !== 1 || !Array.isArray(value.preserved) || !Array.isArray(value.inventory)) return 0;
    receipts.push({ file: path.join(root, name), value });
  }
  const wanted = new Set(receipts.flatMap(({ value }) => value.preserved).filter(file => !isRenderScratch(file.path)).map(file => file.sha256));
  let bytes = 0;
  for (const { file, value } of receipts) {
    if (![...value.preserved, ...value.inventory].some(entry => isRenderScratch(entry.path))) continue;
    let complete = true;
    for (const { path: name, sha256 } of value.preserved) {
      if (!isRenderScratch(name) || !/^[0-9a-f]{64}$/.test(sha256 || "") || wanted.has(sha256)) continue;
      const object = path.join(objects, sha256);
      try {
        const { size } = await fs.promises.lstat(object);
        await fs.promises.unlink(object);
        bytes += size;
      } catch (error) { if (error.code !== "ENOENT") complete = false; }
    }
    if (!complete) continue;
    value.preserved = value.preserved.filter(entry => !isRenderScratch(entry.path));
    value.inventory = value.inventory.filter(entry => !isRenderScratch(entry.path));
    value.bytes = [...new Map(value.preserved.filter(entry => !entry.link).map(entry => [entry.sha256, entry.size])).values()].reduce((sum, size) => sum + size, 0);
    writeJsonAtomic(file, value);
  }
  return bytes;
}
module.exports = { isRenderScratch, discardScratch, pruneBackupScratch };
