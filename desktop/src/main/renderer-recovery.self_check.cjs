const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRendererRecovery, pruneCrashDumps, MAX_RELOADS, WINDOW_MS, SESSION_ENDING } = require("./renderer-recovery.cjs");

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(options = {}) {
  const state = { reloads: 0, asked: 0, quits: 0, allowed: true, workspace: true, now: 1000, answer: "quit", destroyed: false, log: [] };
  const recovery = createRendererRecovery({
    webContents: { isDestroyed: () => state.destroyed, reload: () => { state.reloads += 1; } },
    allowed: () => state.allowed, inWorkspace: () => state.workspace, now: () => state.now, delayMs: 1,
    ask: async () => { state.asked += 1; if (state.answer === "throw") throw new Error("dialog"); return state.answer; },
    quit: () => { state.quits += 1; }, log: (event) => state.log.push(event), ...options
  });
  const crash = async (details = { reason: "crashed", exitCode: -36861 }) => { await recovery.onGone(details); await tick(); };
  return { state, recovery, crash };
}

async function main() {
  // One crash: the page comes back, once, and goes straight in again.
  let { state, recovery, crash } = setup();
  assert.equal(recovery.shouldReenter(), false, "an ordinary start stops at the login page");
  recovery.onLoaded(); assert.deepEqual(state.log, [], "an ordinary load is not a recovery");
  await Promise.all([recovery.onGone({ reason: "crashed" }), recovery.onGone({ reason: "crashed" })]); await tick();
  assert.equal(state.reloads, 1);
  assert.deepEqual(state.log, [], "not recovered until the page has loaded");
  recovery.onLoaded(); recovery.onLoaded();
  assert.deepEqual(state.log, ["reloaded"]);
  assert.equal(recovery.shouldReenter(), true);
  recovery.settled();
  assert.equal(recovery.shouldReenter(), false, "in again, or signed out");
  // A crash on the login page comes back to the login page.
  ({ state, recovery, crash } = setup());
  state.workspace = false; await crash();
  assert.deepEqual([state.reloads, recovery.shouldReenter()], [1, false]);
  // A second crash on the way back in (the page asked, but never got in) does not forget the customer was inside.
  ({ state, recovery, crash } = setup());
  await crash(); state.workspace = false; assert.equal(recovery.shouldReenter(), true); await crash();
  assert.equal(recovery.shouldReenter(), true);
  // Nothing to recover: a normal exit, Windows shutting down, a new version proving itself, the app leaving.
  ({ state, recovery, crash } = setup());
  await crash({ reason: "clean-exit", exitCode: 0 });
  await crash({ reason: "killed", exitCode: SESSION_ENDING });
  state.allowed = false; await crash();
  assert.deepEqual([state.reloads, state.asked, recovery.shouldReenter()], [0, 0, false]);
  state.allowed = true;
  await recovery.onGone({ reason: "crashed" }); state.allowed = false; await tick();
  assert.equal(state.reloads, 0, "the app began to leave before the reload");
  // Crashing again and again stops and asks; the customer may quit or try again.
  ({ state, recovery, crash } = setup());
  for (let n = 0; n <= MAX_RELOADS; n += 1) await crash();
  assert.deepEqual([state.reloads, state.asked, state.quits], [MAX_RELOADS, 1, 1]);
  state.answer = "reload"; await crash();
  assert.deepEqual([state.reloads, state.asked, state.quits], [MAX_RELOADS + 1, 2, 1]);
  await crash();
  assert.deepEqual([state.reloads, state.asked], [MAX_RELOADS + 2, 2], "counting starts over");
  // Crashes far apart are never counted together; a dialog that cannot be shown stops no running task.
  ({ state, recovery, crash } = setup());
  for (let n = 0; n < 8; n += 1) { await crash(); state.now += WINDOW_MS; }
  assert.deepEqual([state.reloads, state.asked], [8, 0]);
  ({ state, recovery, crash } = setup());
  state.answer = "throw"; for (let n = 0; n <= MAX_RELOADS; n += 1) await crash();
  assert.deepEqual([state.quits, state.reloads], [0, MAX_RELOADS]);
  // A reload that cannot be read is tried again and asked about like a crash; an ordinary failed load is not ours.
  ({ state, recovery, crash } = setup());
  await recovery.onLoadFailed(); await tick(); assert.equal(state.reloads, 0);
  await crash();
  for (let n = 0; n < MAX_RELOADS; n += 1) { await recovery.onLoadFailed(); await tick(); }
  assert.deepEqual([state.reloads, state.asked, state.log.includes("reloaded")], [MAX_RELOADS, 1, false]);
  // Only the two newest dumps stay, and nothing else is touched.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-dumps-"));
  try {
    fs.mkdirSync(path.join(root, "reports"));
    for (let n = 1; n <= 5; n += 1) { const file = path.join(root, "reports", `${n}.dmp`); fs.writeFileSync(file, "x"); fs.utimesSync(file, n, n); }
    fs.writeFileSync(path.join(root, "settings.dat"), "x");
    assert.equal(pruneCrashDumps(root), 3);
    assert.deepEqual(fs.readdirSync(path.join(root, "reports")).sort(), ["4.dmp", "5.dmp"]);
    assert.ok(fs.existsSync(path.join(root, "settings.dat")));
    assert.equal(pruneCrashDumps(path.join(root, "missing")), 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log("renderer recovery self-check passed: reload, straight back in, repeated crashes, shutdown, local dumps");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
