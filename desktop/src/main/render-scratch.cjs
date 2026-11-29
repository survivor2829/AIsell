// Files a video render only needs while it runs, left next to finished videos up to 1.3.81 and copied into every
// full-upgrade backup (customer C: drive full, 2026-11-29: 49 GB, 21.7 GB of it backups). Nothing reads them.
// Keep the names in step with sidecars/content-engine/content_engine/render_scratch.py.
const fs = process.versions.electron ? require("original-fs") : require("node:fs");
const path = require("node:path");
const FINISHED = /^(content-engine\/generated\/creative_project_[0-9a-f]{32}\/generated_video_[0-9a-f]{32})\/(?:visual-track\.mp4|mezzanine-base\.mp4|video-base\.mp4|visuals\/(?:(?:visual|bounded)-\d+\.mp4|concat\.txt))$/;
// A render still running or cut off by a crash: made again from the start, never resumed.
const INTERRUPTED = /^content-engine\/generated\/(?:creative_project_[0-9a-f]{32}\/)?(?:\.creative-render-[0-9a-f]{32}|\.generated_video_[0-9a-f]{32}\.rendering)(?:\/|$)/;
const slashes = relative => relative.replaceAll("\\", "/").toLowerCase();
const isRenderScratch = relative => FINISHED.test(slashes(relative)) || INTERRUPTED.test(slashes(relative));
// Scratch beside a missing or empty video may be all that is left of it: kept, also in backups.
function isDisposable(relative, hasVideo) {
  const folder = FINISHED.exec(slashes(relative))?.[1];
  return folder ? hasVideo(`${folder}/video.mp4`) : INTERRUPTED.test(slashes(relative));
}
const videoOnDisk = root => relative => {
  try { const info = fs.lstatSync(path.join(root, relative)); return info.isFile() && info.size > 0; } catch { return false; }
};
async function plainDirectory(directory) {
  try { const info = await fs.promises.lstat(directory); return info.isDirectory() && !info.isSymbolicLink(); }
  catch { return false; }
}
async function childDirectories(directory, pattern) {
  if (!await plainDirectory(directory)) return [];
  return (await fs.promises.readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && pattern.test(entry.name)).map(entry => path.join(directory, entry.name));
}
// One backup copy; links are never followed.
async function discardScratch(root) {
  let bytes = 0;
  const remove = async file => {
    try {
      const info = await fs.promises.lstat(file);
      if (!info.isFile()) return;
      await fs.promises.unlink(file);
      bytes += info.size;
    } catch { /* In use: the next start tries again. */ }
  };
  const generated = path.join(root, "content-engine", "generated");
  if (!await plainDirectory(path.join(root, "content-engine"))) return bytes;
  const projects = await childDirectories(generated, /^creative_project_[0-9a-f]{32}$/), hasVideo = videoOnDisk(root);
  for (const parent of [generated, ...projects]) {
    for (const directory of await childDirectories(parent, /^\./)) {
      if (!INTERRUPTED.test(slashes(path.relative(root, directory)))) continue;
      bytes += await require("./update-storage.cjs").copyBytes(directory).catch(() => 0);
      await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }
  for (const project of projects) for (const video of await childDirectories(project, /^generated_video_[0-9a-f]{32}$/)) {
    const visuals = path.join(video, "visuals");
    for (const directory of [video, visuals]) {
      if (!await plainDirectory(directory)) continue;
      for (const name of await fs.promises.readdir(directory)) {
        const file = path.join(directory, name);
        if (isDisposable(path.relative(root, file), hasVideo)) await remove(file);
      }
    }
    // Only when empty, and never through a link: anything we do not know stays.
    if (await plainDirectory(visuals)) await fs.promises.rmdir(visuals).catch(() => {});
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
  const preserved = path.join(profile, "data", "cloud-maintenance", "preserved-backup-data");
  // One unreadable backup never stops the cleanup of the others.
  const deferred = error => console.warn(`Backup scratch cleanup deferred: ${error.code || error.message}`);
  return withRegistry(profile, async (registry, save) => {
    let bytes = 0;
    const at = set => path.resolve(set.data?.directory || "");
    const registered = new Set(registry.sets.map(set => at(set).toLowerCase()));
    for (const set of registry.sets) try {
      const directory = at(set), files = set.data?.files;
      if (!Array.isArray(files)) continue;
      const videos = new Set(files.filter(file => file.size > 0).map(file => slashes(file.path)));
      const disposable = file => !file.link && isDisposable(file.path, name => videos.has(name));
      if (!files.some(disposable) || !await plainDirectory(directory)) continue;
      const sharing = registry.sets.filter(other => at(other) === directory);
      // A copy someone made by hand is never touched; one already archived must keep matching its receipt.
      if (sharing.some(other => other.rotationPolicy !== "latest-confirmed" || fs.existsSync(path.join(preserved, `${other.id}.json`)))) continue;
      // Only a copy known to be intact gets a fresh fast receipt; any other is hashed in full when next verified.
      const ignored = files.some(file => file.path === "update-backup.json") ? [] : ["update-backup.json"];
      const intact = await verifySnapshot(directory, files, set.data.verification, { ignored });
      bytes += await discardScratch(directory);
      // A scratch file that could not be removed stays listed, so the inventory keeps matching the folder.
      const kept = list => list.filter(file => !disposable(file) || fs.existsSync(path.join(directory, file.path)));
      if (kept(files).length === files.length) continue;
      const metadata = intact ? await metadataInventory(directory, file => !ignored.includes(path.relative(directory, file))) : null;
      for (const other of sharing) {
        const same = JSON.stringify(other.data.files) === JSON.stringify(files);
        other.data.files = kept(other.data.files);
        if (metadata && same) other.data.verification = { schema: 1, files: other.data.files, metadata };
        else delete other.data.verification;
      }
      save(registry);
    } catch (error) { deferred(error); }
    // Backups from before the registry existed (1.1.78 and earlier): nothing else ever cleaned them.
    for (const directory of await childDirectories(parent, /^[0-9a-f-]{36}$/)) try {
      if (registered.has(directory.toLowerCase())) continue;
      if (JSON.parse(await fs.promises.readFile(path.join(directory, "update-backup.json"), "utf8")).kind !== "before-full-upgrade") continue;
      bytes += await discardScratch(directory);
    } catch (error) { if (error.code !== "ENOENT") deferred(error); }
    return bytes;
  });
}
module.exports = { isRenderScratch, isDisposable, videoOnDisk, discardScratch, pruneBackupScratch };
