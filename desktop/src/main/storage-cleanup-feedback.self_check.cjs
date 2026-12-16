const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { storageCleanupFeedback } = require("./storage-cleanup-feedback.cjs");
const { folderSizes } = require("./update-startup-maintenance.cjs");

function harness() {
  const cards = [], said = [], logged = [];
  const sprite = { setExternalActivity: (kind, activity) => cards.push([kind, activity]), say: line => said.push(line), showSprite: () => said.push("shown") };
  const feedback = storageCleanupFeedback({ sprite: () => sprite, log: (event, details, options) => logged.push({ event, details, options }) });
  return { feedback, cards, said, logged };
}

(async () => {
  // Old backups to remove: 小玺 shows the card, clears it, and says how much came free.
  {
    const { feedback, cards, said, logged } = harness();
    feedback.onProgress({ stage: "backups", backups: 5 });
    assert.deepEqual(cards.map(([kind, activity]) => [kind, activity?.step]), [["storageCleanup", "删除旧备份和旧版本"]]);
    feedback.onResult({ outcome: "done", freed_mb: 17 * 1024, free_mb: 22 * 1024, drive: "C", backups_before: 5, backups_after: 1, duration_ms: 90_000 });
    assert.deepEqual(cards.at(-1), ["storageCleanup", null]);
    assert.equal(said.shift(), "shown", "小玺 opens itself so the card has a window");
    assert.equal(said[0].text, "清理好了，腾出 17 GB");
    assert.equal(said[0].sub, "C 盘现在还剩 22 GB");
    assert.equal(logged[0].event, "storage_cleanup");
    assert.equal(logged[0].options.code, "done");
    assert.equal(logged[0].options.trace, true, "maintenance events reach the field reports only when traced");
    feedback.onSizes({ sizes: { s_data_generated: 80 }, complete: true });
    assert.deepEqual(logged[1].details, { s_data_generated: 80, complete: true });
  }
  for (const outcome of ["partial", "failed", "update_running"]) {
    const { feedback, cards, said, logged } = harness();
    feedback.onProgress({ stage: "backups", backups: 1 });
    feedback.onResult({ outcome, freed_mb: 1024 });
    assert.deepEqual(cards.at(-1), ["storageCleanup", null]);
    assert.deepEqual(said, ["shown"], "do not announce success while cleanup is incomplete");
    assert.equal(logged[0].options.code, outcome);
  }
  // Nothing left over: nothing shown, still reported.
  {
    const { feedback, cards, said, logged } = harness();
    feedback.onProgress({ stage: "backups", backups: 0 });
    feedback.onResult({ outcome: "done", freed_mb: 0, backups_before: 0, backups_after: 0 });
    assert.equal(cards.length, 0);
    assert.equal(said.length, 0);
    assert.equal(logged.length, 1);
  }
  // A failed worker clears the card and reports a warning.
  {
    const { feedback, cards, logged } = harness();
    feedback.onProgress({ stage: "backups", backups: 3 });
    feedback.failed(Object.assign(Error("x"), { code: "startup_maintenance_exit_1" }));
    assert.deepEqual(cards.at(-1), ["storageCleanup", null]);
    assert.equal(logged[0].options.level, "warn");
  }
  // Folder sizes: the app's own folder names, largest first, nothing that reads as a location.
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "storage-sizes-"));
    const profile = path.join(root, "xiaoxi-active-touch-test");
    const write = (rel, bytes) => { fs.mkdirSync(path.dirname(path.join(profile, rel)), { recursive: true }); fs.writeFileSync(path.join(profile, rel), Buffer.alloc(bytes)); };
    write("Cache/a.bin", 60 * 1024 ** 2);
    write("data/generated/b.bin", 80 * 1024 ** 2);
    write("data/small/c.bin", 1024);
    fs.mkdirSync(path.join(root, "xiaoxi-active-touch-test-update-backups"));
    try {
      const { sizes, complete } = await folderSizes(profile);
      assert.equal(complete, true);
      assert.deepEqual(Object.keys(sizes), ["s_data_generated", "s_cache"]);
      assert.equal(sizes.s_data_generated, 80);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
  console.log("storage-cleanup-feedback self-check passed");
})().catch(error => { console.error(error); process.exit(1); });
