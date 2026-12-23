// The customer uses the computer during a touch (user 2026-12-23): the run pauses by itself, says so without
// an error, and goes on from the same contact with 继续 or a double space.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { registerWechatWorkflowIpc } = require("./wechat-workflow-ipc.cjs");
const { blockerName } = require("../shared/wechat-foreground.cjs");

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-auto-pause-"));
  const realNow = Date.now;
  let ahead = 0;
  Date.now = () => realNow() + ahead;
  const handlers = new Map(), key = {};
  let step = null, result = null, control, report;
  class Window extends EventEmitter {
    constructor(settings) { super(); this.settings = settings; this.webContents = Object.assign(new EventEmitter(), { send() {}, setWindowOpenHandler() {}, async executeJavaScript() { return true; } }); }
    isDestroyed() { return false; } isVisible() { return true; } setMenu() {} setBounds() {} setSize() {}
    getSize() { return [this.settings.width, this.settings.height]; } getPosition() { return [this.settings.x, this.settings.y]; }
    setIgnoreMouseEvents() {} setAlwaysOnTop() {} async loadFile() {} showInactive() {} show() {} hide() {} destroy() {} minimize() {} focus() {}
  }
  const mainWindow = new Window({ width: 1000, height: 800, x: 0, y: 0 });
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
  const contacts = [1, 2, 3].map((id) => ({ id: `c${id}`, name: `c${id}`, wechatAccountId: "wx" }));
  try {
    control = registerWechatWorkflowIpc({
      logger: { event() {}, begin: () => ({ end() {}, fail() {} }) },
      createSpacePauseHotkey: ({ onDoubleTap, onActivity }) => { Object.assign(key, { press: onDoubleTap, activity: onActivity });
        return { start() { key.on = true; }, stop() { key.on = false; }, setSwallow() {}, setWatch(on) { key.watch = on; }, ready: () => key.on === true }; },
      rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"), momentsDir: path.join(rootDir, "moments"),
      now: () => new Date(Date.now()), autoSchedule: false, getAccount: () => "wx", getMainWindow: () => mainWindow, rendererPath: __filename, preloadPath: __filename,
      executors: { touch: { prepareWorkflowTask: () => ({ contacts, script: "s" }), canRetryWorkflowTask: () => true,
        runWorkflowStep: (_task, context) => { report = context.onProgress; return step ? step.promise : Promise.resolve(result); } } },
      electron: { ipcMain: { handle: (name, handler) => handlers.set(name, handler), on() {} }, BrowserWindow: Window,
        screen: { getPrimaryDisplay: () => display, getAllDisplays: () => [display], getCursorScreenPoint: () => ({ x: 1900, y: 1000 }), on() {}, removeListener() {} } }
    });
    const invoke = (name, payload) => handlers.get(`wechat-workflow:${name}`)({ sender: mainWindow.webContents }, payload);
    const click = () => ({ clickToken: randomUUID() });
    await control.addTask({ type: "touch", payload: {} });
    assert.equal((await invoke("start", click())).ok, true);
    assert.equal(key.watch, true, "a touch is watched");
    key.activity("mouse");
    assert.equal(control.status().enabled, true, "the hand leaving 启动程序 does not pause the run");

    // Mid-step: the pause waits for the step's own result, so a message on its way keeps its receipt.
    step = Promise.withResolvers ? Promise.withResolvers() : (() => { const d = {}; d.promise = new Promise((resolve) => { d.resolve = resolve; }); return d; })();
    const running = control.tick();
    ahead += 6000;
    key.activity("mouse");
    await settle();
    assert.equal(control.status().phase, "pausing");
    assert.equal(control.status().pauseNotice, null, "no 继续 until the step has ended");
    step.resolve({ status: "pending", progress: { done: 1, total: 3 } });
    await running; await settle();
    step = null;
    let state = (await invoke("status")).state;
    assert.deepEqual([state.phase, state.pauseNotice.kind, state.error], ["paused", "user", ""], "paused for the customer, not an error");
    assert.equal(state.resumeReady, false, "a click meant for 先暂停 cannot land on 继续");
    assert.equal(key.watch, true, "still watched, to tell whether someone is using the computer");
    assert.equal(key.on, true, "a double space can continue it");

    // Ten minutes later: continue from the same place, but never from under the hands of someone still working.
    ahead += 600_000;
    assert.equal((await invoke("status")).state.resumeReady, true);
    key.activity("key"); ahead += 5000; key.press(); await settle();
    assert.equal(control.status().enabled, false, "two spaces in a text typed a few seconds ago do not send");
    ahead += 20_000; key.activity("mouse"); key.press(); await settle();
    assert.equal(control.status().enabled, false, "nor while the mouse is moving");
    ahead += 4000;
    key.press(); await settle();
    state = control.status();
    assert.deepEqual([state.enabled, state.tasks[0].progress.done], [true, 1], "goes on after the contact already done");

    // Waiting for the customer to log in: using the mouse is what it waits for.
    result = { status: "pending", progress: { done: 1, total: 3 }, retryAfterMs: 30_000, waitingReason: "wechat_login_wait" };
    await control.tick(); ahead += 10_000;
    assert.equal(key.watch, false);
    key.activity("mouse"); await settle();
    assert.equal(control.status().enabled, true);

    // Logged in: the next step is watched again although it still carries the old wait.
    ahead += 30_000;
    let release; step = { promise: new Promise((resolve) => { release = resolve; }) };
    const afterLogin = control.tick(); await settle();
    for (const stage of ["contact_send", "prepare_window"]) {
      report({ stage }); ahead += 6000; key.activity("mouse"); await settle();
      assert.equal(control.status().phase, "working", "still looking whether the customer has logged in");
    }
    report({ stage: "click-search-result-dry-run" });
    assert.equal(key.watch, true);
    report({ stage: "prepare_contact", partIndex: 2 });
    assert.equal(key.watch, true, "the next message part is still watched");
    release({ status: "pending", progress: { done: 1, total: 3 }, retryAfterMs: 5000, waitingReason: "wechat_environment_recovery", reasonCode: "wechat_window_not_found" });
    await afterLogin; step = null;
    ahead += 6000; await invoke("status");
    key.activity("mouse"); await settle();
    assert.equal(control.status().enabled, true, "opening WeChat again is what this wait is for");
    // Any other trouble with WeChat does not wait for the customer: their mouse pauses the run.
    ahead += 30_000;
    result = { status: "pending", progress: { done: 1, total: 3 }, retryAfterMs: 30_000, waitingReason: "wechat_environment_recovery", reasonCode: "visual_capture_failed" };
    await control.tick(); await settle(); ahead += 6000;
    key.activity("mouse"); await settle();
    assert.equal(control.status().pauseNotice?.kind, "user");
    ahead += 3000; assert.equal((await invoke("resume", click())).ok, true);

    // Another window takes the foreground.
    ahead += 30_000;
    result = { status: "pending", progress: { done: 1, total: 3 }, reasonCode: "wechat_foreground_obstructed", error: "explorer 挡住了微信",
      result: { foreground_external: true, foreground_process: "explorer" } };
    await control.tick(); await settle();
    assert.deepEqual([control.status().phase, control.status().pauseNotice.kind, control.status().pauseNotice.app], ["paused", "window", "文件夹或桌面"]);
    assert.equal((await invoke("resume", click())).ok, true);

    // Covered so long that the touch stopped on this contact: 继续 puts it back.
    result = { status: "needs_attention", progress: { done: 1, total: 3 }, reasonCode: "wechat_send_point_obscured", error: "x" };
    await control.tick();
    assert.equal(control.status().pauseNotice?.taskId, control.status().tasks[0].id);
    result = { status: "completed", progress: { done: 3, total: 3 } };
    assert.equal((await invoke("resume", click())).ok, true);
    await control.tick();
    assert.equal(control.status().tasks[0].status, "completed");
    assert.equal(control.status().pauseNotice, null, "a finished run offers nothing to continue");
    // An unusable WeChat window is not a covered one, and an old covered task never offers itself after a restart.
    await control.addTask({ type: "touch", payload: {} });
    result = { status: "needs_attention", progress: { done: 1, total: 3 }, reasonCode: "touch_wechat_window_paused", error: "x" };
    await invoke("start", click()); await control.tick();
    assert.equal(control.status().pauseNotice, null);
    const { createWechatWorkflowController } = require("./wechat-workflow.cjs");
    const stored = path.join(rootDir, "restart");
    const config = { rootDir: stored, autoReplyDir: path.join(stored, "reply"), activeTouchDir: path.join(stored, "touch"), momentsDir: path.join(stored, "moments"),
      autoSchedule: false, getAccount: () => "wx", reply: { runWorkflowStep: async () => ({ handled: false }) },
      executors: { touch: { prepareWorkflowTask: () => ({ contacts, script: "s" }), canRetryWorkflowTask: () => true, runWorkflowStep: async () => step ? step.promise : result } } };
    result = { status: "needs_attention", progress: { done: 1, total: 3 }, reasonCode: "wechat_send_point_obscured", error: "x" };
    const before = createWechatWorkflowController(config);
    await before.addTask({ type: "touch", payload: {} }); await before.start(); await before.tick();
    assert.equal(before.status().pauseNotice.kind, "window");
    // Another task ran after it: the contacts still waiting can be continued all the same.
    result = { status: "completed", progress: { done: 3, total: 3 } };
    const covered = before.status().pauseNotice.taskId;
    await before.retryTask(covered, true); await before.addTask({ type: "touch", payload: {} }); await before.start();
    result = { status: "needs_attention", progress: { done: 1, total: 3 }, reasonCode: "wechat_send_point_obscured", error: "x" };
    await before.tick(); result = { status: "completed", progress: { done: 3, total: 3 } };
    await before.tick(); await before.tick();
    assert.deepEqual(before.status().tasks.map((task) => task.status).sort(), ["completed", "needs_attention"]);
    assert.equal(before.status().pauseNotice?.taskId, before.status().tasks.find((task) => task.status === "needs_attention").id);
    result = { status: "needs_attention", progress: { done: 1, total: 3 }, reasonCode: "wechat_send_point_obscured", error: "x" };
    await before.addTask({ type: "touch", payload: {} }); await before.start(); await before.tick();
    assert.equal(before.status().pauseNotice.kind, "window");
    // WeChat hangs in a later run: that is what the customer must read, not the old covered window.
    result = { status: "needs_attention", progress: { done: 1, total: 3 }, reasonCode: "wechat_send_point_obscured", error: "x" };
    await before.addTask({ type: "touch", payload: {} }); await before.start(); await before.tick();
    assert.equal(before.status().pauseNotice.kind, "window");
    await before.pause("wechat_window_unresponsive");
    assert.ok(before.status().error);
    assert.equal(before.status().pauseNotice, null);
    await before.dispose();
    const after = createWechatWorkflowController(config);
    assert.equal(after.status().pauseNotice, null);
    // Paused during the very last contact: reply still has to run, so 继续 stays.
    await after.deleteTasks(after.status().tasks.map((task) => task.id));
    await after.addTask({ type: "touch", payload: {} }); await after.setReplyEnabled(true); await after.start();
    step = { promise: new Promise((resolve) => { release = resolve; }) };
    const last = after.tick(); await settle();
    const pausing = after.pause("user_active");
    release({ status: "completed", progress: { done: 3, total: 3 } });
    await last; await pausing;
    assert.deepEqual([after.status().tasks[0].status, after.status().pauseNotice?.kind], ["completed", "user"]);
    await after.dispose();
    assert.equal(blockerName({ foreground_external: true, foreground_process: "unknown_app" }), "");
  } finally {
    Date.now = realNow;
    await control?.dispose?.();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
  console.log("touch auto pause checks passed");
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
