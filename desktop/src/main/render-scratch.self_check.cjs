const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { isRenderScratch, pruneBackupScratch } = require("./render-scratch.cjs");
const { backupProgram } = require("./update-program-backup.cjs");
const backups = require("./update-backups.cjs");
const storage = require("./update-storage.cjs");

const VIDEO = `content-engine/generated/creative_project_${"a".repeat(32)}/generated_video_${"b".repeat(32)}`;
const SCRATCH = ["visual-track.mp4", "mezzanine-base.mp4", "video-base.mp4", "visuals/visual-000.mp4", "visuals/bounded-012.mp4", "visuals/concat.txt"].map(name => `${VIDEO}/${name}`);
const KEPT = [`${VIDEO}/video.mp4`, `${VIDEO}/cover.jpg`, `${VIDEO}/candidate-manifest.json`, "license.enc"];
const put = (root, name, text = `bytes of ${name}`) => {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
// Own walk: a recursive readdir would follow the junction the test plants.
const left = (root, at = "") => fs.readdirSync(path.join(root, at), { withFileTypes: true }).flatMap(entry =>
  entry.isSymbolicLink() ? [] : entry.isDirectory() ? left(root, path.join(at, entry.name)) : [path.join(at, entry.name).replaceAll("\\", "/")]).sort();

(async () => {
  for (const name of SCRATCH) assert.ok(isRenderScratch(name) && isRenderScratch(name.replaceAll("/", "\\")), name);
  for (const name of [...KEPT, `${VIDEO}/visuals/mine.mp4`, "content-engine/video-imports/x/visual-track.mp4", `x/${SCRATCH[0]}`]) assert.ok(!isRenderScratch(name), name);

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-render-scratch-")));
  try {
    const profile = path.join(root, "profile"), installed = path.join(root, "installed"), parent = `${profile}-update-backups`;
    put(installed, "app.exe");
    for (const name of [...KEPT, ...SCRATCH]) put(profile, name);

    // A new backup never copies scratch.
    const fresh = await backups.captureData(profile, randomUUID());
    assert.deepEqual(left(fresh.directory).filter(isRenderScratch), []);
    for (const name of KEPT) assert.ok(left(fresh.directory).includes(name), name);

    // A backup an older version made, with scratch in it.
    const copyOld = async (id, options = {}) => {
      const owned = await storage.createOwnedDirectory(parent, id);
      const copied = await storage.copySnapshot(profile, owned.directory, await storage.metadataInventory(profile, file => !file.startsWith(path.join(profile, "data"))),
        file => !file.startsWith(path.join(profile, "data")));
      put(owned.directory, "update-backup.json", JSON.stringify({ kind: "before-full-upgrade" }));
      if (options.unregistered) return owned.directory;
      const programBackup = await backupProgram(installed, path.join(profile, "data/cloud-maintenance/components/program-backups"), id, {});
      await backups.registerSet(profile, { id, version: "1.3.49", programBackup, data: { directory: owned.directory, ...copied }, owners: [owned], kind: options.kind || "automatic" });
      return owned.directory;
    };
    const registeredId = randomUUID(), pinnedId = randomUUID();
    const registered = await copyOld(registeredId), pinned = await copyOld(pinnedId, { kind: "manual" });
    const unregistered = await copyOld(randomUUID(), { unregistered: true });
    const stranger = path.join(parent, randomUUID());
    for (const name of [...KEPT, ...SCRATCH]) put(stranger, name);
    const unfinished = await copyOld(randomUUID(), { unregistered: true });
    fs.rmSync(path.join(unfinished, KEPT[0]));
    const outside = path.join(root, "outside"), linked = `content-engine/generated/creative_project_${"c".repeat(32)}`;
    put(outside, "video.mp4"); put(outside, "visual-track.mp4");
    fs.mkdirSync(path.join(unregistered, linked), { recursive: true });
    fs.symlinkSync(outside, path.join(unregistered, linked, `generated_video_${"d".repeat(32)}`), "junction");

    // A set already archived must keep matching its receipt.
    const archivedId = randomUUID(), archived = await copyOld(archivedId);
    put(profile, `data/cloud-maintenance/preserved-backup-data/${archivedId}.json`, "{}");
    // A crashed render inside a backup.
    const crash = `content-engine/generated/.creative-render-${"e".repeat(32)}/mezzanine.mp4`;
    assert.ok(isRenderScratch(crash));
    put(unregistered, crash);
    // One unreadable backup does not stop the others.
    const broken = backups.readRegistry(profile).sets.find(set => set.id === registeredId);
    assert.ok(broken);
    const lstat = storage.verifySnapshot;
    let failed = 0;
    storage.verifySnapshot = async directory => { failed++; throw Object.assign(Error("denied " + directory), { code: "EACCES" }); };
    try { assert.ok(await pruneBackupScratch(profile) > 0, "the unregistered backup is cleaned although a set cannot be read"); }
    finally { storage.verifySnapshot = lstat; }
    assert.ok(failed > 0);
    assert.equal(left(registered).filter(isRenderScratch).length, SCRATCH.length);
    for (const name of SCRATCH) put(unregistered, name);

    assert.ok(await pruneBackupScratch(profile) > 0);
    for (const directory of [registered, unregistered]) {
      assert.deepEqual(left(directory).filter(isRenderScratch), []);
      for (const name of KEPT) assert.equal(fs.readFileSync(path.join(directory, name), "utf8"), `bytes of ${name}`);
    }
    for (const directory of [pinned, archived, stranger, unfinished]) assert.equal(left(directory).filter(isRenderScratch).length, SCRATCH.length, "a manual, unknown or unfinished copy is untouched");
    assert.deepEqual(left(outside), ["video.mp4", "visual-track.mp4"], "links are never followed");
    assert.equal(await pruneBackupScratch(profile), 0, "nothing left for a second run");

    // The pruned set still verifies, and confirms although the live scratch is gone too.
    for (const name of SCRATCH) fs.rmSync(path.join(profile, name));
    const find = id => backups.readRegistry(profile).sets.find(set => set.id === id);
    await backups.verifySet(find(registeredId));
    await backups.verifySet(find(pinnedId));
    const confirm = async () => backups.confirmSet(profile, registeredId, { targetVersion: "1.3.82", ack: { ok: true, version: "1.3.82" },
      dataCheck: await backups.inspectPreservedData(profile, find(registeredId).data) });
    assert.equal((await confirm()).state, "confirmed");

    // A video that is gone: its leftovers stay in the profile and in new backups.
    const half = `${VIDEO.slice(0, -32)}${"f".repeat(32)}/visual-track.mp4`;
    put(profile, half); put(profile, crash);
    const partial = await backups.captureData(profile, randomUUID());
    assert.ok(left(partial.directory).includes(half));
    assert.ok(!left(partial.directory).includes(crash));
    fs.rmSync(path.join(profile, half)); fs.rmSync(path.join(profile, path.dirname(crash)), { recursive: true });

    // A crash after deleting, before saving: the next start repairs the entry.
    const crashedId = randomUUID();
    for (const name of SCRATCH) put(profile, name);
    const crashed = await copyOld(crashedId);
    for (const name of SCRATCH) fs.rmSync(path.join(crashed, name));
    await assert.rejects(backups.verifySet(find(crashedId)));
    await pruneBackupScratch(profile);
    await backups.verifySet(find(crashedId));

    // A damaged backup is not passed off as intact.
    const damagedId = randomUUID(), damaged = await copyOld(damagedId);
    fs.writeFileSync(path.join(damaged, "license.enc"), "damaged");
    await pruneBackupScratch(profile);
    await assert.rejects(backups.verifySet(find(damagedId)), /verification_failed/);
    // After a successful start only the newest automatic backup stays (user 2026-11-29); manual copies stay.
    const count = () => fs.readdirSync(parent).filter(name => /^[0-9a-f-]{36}$/.test(name)).length;
    const before = count();
    const newestId = randomUUID(), newest = await copyOld(newestId);
    assert.ok(count() > 3);
    assert.ok(await backups.pruneOldBackups(profile) > 0);
    const sets = backups.readRegistry(profile).sets;
    assert.deepEqual(sets.map(set => set.id).sort(), [newestId, pinnedId].sort());
    assert.deepEqual(fs.readdirSync(parent).filter(name => /^[0-9a-f-]{36}$/.test(name)).sort(), [path.basename(newest), path.basename(pinned), path.basename(stranger)].sort(),
      "registered and pre-registry automatic backups go; a folder without our receipt stays");
    assert.ok(before > 3);
    await backups.verifySet(sets.find(set => set.id === newestId));
    assert.equal(fs.readdirSync(path.join(profile, "data/cloud-maintenance/components/program-backups")).length, 2, "their program copies go too");
    assert.equal(await backups.pruneOldBackups(profile), 0);
    console.log("render-scratch self-check passed");
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
