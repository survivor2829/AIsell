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
  let step = null, result = null, control;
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
        runWorkflowStep: () => step ? step.promise : Promise.resolve(result) } },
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
    assert.equal(key.watch, false);
    assert.equal(key.on, true, "a double space can continue it");

    // Ten minutes later: continue from the same place.
    ahead += 600_000;
    assert.equal((await invoke("status")).state.resumeReady, true);
    key.press(); await settle();
    state = control.status();
    assert.deepEqual([state.enabled, state.tasks[0].progress.done], [true, 1], "goes on after the contact already done");

    // Waiting for the customer to log in: using the mouse is what it waits for.
    result = { status: "pending", progress: { done: 1, total: 3 }, retryAfterMs: 30_000, waitingReason: "wechat_login_wait" };
    await control.tick(); ahead += 10_000;
    assert.equal(key.watch, false);
    key.activity("mouse"); await settle();
    assert.equal(control.status().enabled, true);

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
    assert.equal(blockerName({ foreground_external: true, foreground_process: "unknown_app" }), "");
  } finally {
    Date.now = realNow;
    await control?.dispose?.();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
  console.log("touch auto pause checks passed");
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
