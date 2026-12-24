// A touch paused for the customer goes on by itself a minute after the last key or mouse move.
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { randomUUID } = require("node:crypto");
const EventEmitter = require("node:events");
const { registerWechatWorkflowIpc } = require("./wechat-workflow-ipc.cjs");
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

async function main() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-idle-resume-")), realNow = Date.now;
  let ahead = 0, idle = 0, locked = false, busy = false, asked = 0, updating = false, result = { status: "pending", progress: { done: 1, total: 3 } }, control;
  Date.now = () => realNow() + ahead;
  const handlers = new Map(), key = {};
  const windows = [];
  class Window extends EventEmitter {
    constructor(settings) { super(); windows.push(this); this.settings = settings; this.webContents = Object.assign(new EventEmitter(), { send() {}, setWindowOpenHandler() {}, async executeJavaScript() { return true; } }); }
    isDestroyed() { return false; } isVisible() { return true; } setMenu() {} setBounds() {} setSize() {}
    getSize() { return [this.settings.width, this.settings.height]; } getPosition() { return [this.settings.x, this.settings.y]; }
    setIgnoreMouseEvents() {} setAlwaysOnTop() {} async loadFile() {} showInactive() {} show() {} hide() {} destroy() {} minimize() {} focus() {}
  }
  const mainWindow = new Window({ width: 1000, height: 800, x: 0, y: 0 });
  const display = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
  try {
    control = registerWechatWorkflowIpc({
      logger: { event() {}, begin: () => ({ end() {}, fail() {} }) },
      createSpacePauseHotkey: ({ onDoubleTap, onActivity }) => { Object.assign(key, { press: onDoubleTap, activity: onActivity }); return { start() {}, stop() {}, setSwallow() {}, setWatch() {}, ready: () => true }; },
      idleSeconds: () => idle, screenLocked: () => locked, screenBusy: async () => { if (busy === "unknown") { asked += 1; throw new Error("screen_state_unavailable"); } return busy; }, updatePending: () => updating,
      rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"), momentsDir: path.join(rootDir, "moments"),
      now: () => new Date(Date.now()), autoSchedule: false, getAccount: () => "wx", getMainWindow: () => mainWindow, rendererPath: __filename, preloadPath: __filename,
      executors: { touch: { prepareWorkflowTask: () => ({ contacts: [1, 2, 3].map((id) => ({ id: `c${id}`, name: `c${id}`, wechatAccountId: "wx" })), script: "s" }),
        canRetryWorkflowTask: () => true, runWorkflowStep: async () => result } },
      electron: { ipcMain: { handle: (name, handler) => handlers.set(name, handler), on() {} }, BrowserWindow: Window,
        screen: { getPrimaryDisplay: () => display, getAllDisplays: () => [display], getCursorScreenPoint: () => ({ x: 1900, y: 1000 }), on() {}, removeListener() {} } }
    });
    const invoke = (name, payload) => handlers.get(`wechat-workflow:${name}`)({ sender: mainWindow.webContents }, payload);
    const running = () => control.status().enabled;
    // Time passes in steps, as the timer sees it; a jump is the computer sleeping.
    const pass = async (seconds, awaySeconds) => {
      for (let left = seconds; left > 0; left -= 10) { ahead += Math.min(10, left) * 1000; idle = Math.max(0, awaySeconds - Math.max(0, left - 10)); await control.checkIdleResume(); }
      await settle();
    };
    const pauseByMouse = async () => { ahead += 6000; idle = 0; await invoke("status"); key.activity("mouse"); await settle(); assert.equal(control.status().pauseNotice?.kind, "user"); };
    await control.addTask({ type: "touch", payload: {} });
    await invoke("start", { clickToken: randomUUID() });
    assert.equal(control.idleResumePending(), false);

    await pauseByMouse();
    assert.equal(control.idleResumePending(), true, "an update must not restart the app and lose the paused run");
    await pass(1200, 50); assert.equal(running(), false, "someone used the computer less than a minute ago");
    assert.equal((await invoke("status")).state.idleResumeMinutes, 1);
    await pass(10, 60); assert.equal((await invoke("status")).state.idleResume, "soon");
    assert.equal(running(), false, "a countdown comes first");
    await pass(4, 3); assert.equal((await invoke("status")).state.idleResume, "waiting", "any input cancels the countdown");
    await pass(40, 43); assert.equal(running(), false);
    locked = true; await pass(600, 643); await pass(40, 683); assert.equal(running(), false, "WeChat cannot be worked behind the lock screen");
    assert.equal(control.idleResumePending(), false, "behind the lock screen updates may install");
    locked = false; updating = true; await pass(60, 743); assert.equal(running(), false, "an update asked for comes first");
    updating = false; busy = true; await pass(60, 803); assert.equal(running(), false, "someone may be watching a film");
    busy = false; await pass(10, 813); assert.equal((await invoke("status")).state.idleResume, "soon");
    ahead += 3_600_000; idle = 4473; await control.checkIdleResume(); await settle();
    assert.equal(running(), false, "just woken from sleep");
    await pass(50, 4523); assert.equal(running(), false); await pass(30, 4553);
    assert.equal(running(), true, "goes on by itself");

    // Brushing the mouse again and again never ends the run (customers, 1.4.37). Straight after it went on
    // someone is still there, so it waits longer, five minutes at most.
    for (const [minutes, before] of [[3, 170], [5, 290], [5, 290], [5, 290], [5, 290]]) {
      await pauseByMouse(); assert.equal((await invoke("status")).state.idleResumeMinutes, minutes);
      await pass(before, before); assert.equal(running(), false, "not from under their hands");
      await pass(30, before + 30); assert.equal(running(), true, `goes on after ${minutes} minutes`);
    }
    // Nobody clicked 继续, so there is no hand to forgive: touched at once, it stops at once.
    await pauseByMouse(); await pass(290, 290); assert.equal(running(), false); idle = 300;
    for (let step = 0; step < 15 && !running(); step += 1) { ahead += 2000; idle += 2; await control.checkIdleResume(); await settle(); }
    assert.equal(running(), true); idle = 0; key.activity("key"); await settle();
    assert.equal(control.status().pauseNotice?.kind, "user", "typing a second after it went on");
    await pass(320, 320); assert.equal(running(), true);
    // Later in the same run it waits for a login: the hand that just did that is forgiven for five seconds.
    ahead += 60_000;
    result = { status: "pending", progress: { done: 1, total: 3 }, retryAfterMs: 1000, waitingReason: "wechat_login_wait" };
    await control.tick(); await settle(); ahead += 5000;
    result = { status: "pending", progress: { done: 1, total: 3 } };
    await control.tick(); await settle(); key.activity("mouse"); await settle();
    assert.equal(running(), true, "the hand that just logged in");
    ahead += 6000; key.activity("mouse"); await settle();
    assert.equal(control.status().pauseNotice?.kind, "user");
    await pass(320, 320); assert.equal(running(), true);
    // Left alone for a while, the next brush costs one minute again.
    await pass(300, 300); await pauseByMouse(); assert.equal((await invoke("status")).state.idleResumeMinutes, 1);
    await pass(80, 80); assert.equal(running(), true);

    // A pause the customer asked for stays, however long they are away.
    for (const trigger of ["user", "space_bar"]) {
      await control.pause(trigger); await pass(1200, 1200);
      assert.equal(running(), false, trigger);
      ahead += 3000; idle = 0; await invoke("status"); ahead += 3000; await invoke("resume", { clickToken: randomUUID() });
      assert.equal(running(), true);
    }

    // Reaching for 先暂停 already paused the run: the click still means stay paused.
    const resume = async () => { ahead += 3000; idle = 0; await invoke("status"); ahead += 3000; await invoke("resume", { clickToken: randomUUID() }); assert.equal(running(), true); };
    await pauseByMouse(); await invoke("pause");
    assert.equal((await invoke("status")).state.idleResume, "");
    await pass(900, 900); assert.equal(running(), false); await resume();
    // The plan was changed while paused: only the customer starts it.
    await pauseByMouse(); await control.addTask({ type: "touch", payload: {} });
    await pass(900, 900); assert.equal(running(), false); await resume();
    await pauseByMouse(); await invoke("cancel-task", { id: control.status().tasks.at(-1).id });
    await pass(900, 900); assert.equal(running(), false); await resume();

    // A change that was refused changes nothing.
    await pauseByMouse(); assert.equal((await invoke("cancel-task", { id: "missing" })).ok, false);
    assert.equal((await invoke("status")).state.idleResume, "waiting");
    // Windows cannot say whether a film is playing: asked now and then, eight times at most.
    busy = "unknown"; await pass(6000, 6000);
    assert.equal(running(), false); assert.equal(asked, 8);
    busy = false; await resume();
    // 小玺 standing there holds an update back only while there is something to continue.
    await pauseByMouse(); assert.equal(control.pausedRunWaiting(), true);
    await invoke("pause"); await settle(); assert.equal(control.idleResumePending(), false); assert.equal(control.pausedRunWaiting(), true, "theirs to continue");
    idle = 3700; assert.equal(control.pausedRunWaiting(), false, "nobody there for an hour"); idle = 0;
    assert.equal(windows.some((window) => control.isIdleSprite(window)), windows.length > 0);
    await resume();
    // A long film: the update waits for the run, but not for ever.
    await pauseByMouse(); busy = true; await pass(900, 900); assert.equal(control.idleResumePending(), true);
    idle = 3700; assert.equal(control.idleResumePending(), false);
    busy = false; await resume();

    // WeChat stays covered: tried again less and less often, then updates may install.
    const covered = { status: "pending", progress: { done: 1, total: 3 }, reasonCode: "wechat_foreground_obstructed", error: "x", result: { foreground_external: true, foreground_process: "explorer" } };
    result = covered;
    await control.tick(); await settle();
    const blocked = async (seconds, label) => {
      assert.equal(control.status().pauseNotice?.kind, "window");
      await pass(seconds - 10, seconds - 10); assert.equal(running(), false, `${label}: too early`);
      await pass(30, seconds + 20); assert.equal(running(), true, label);
      await control.tick(); await settle();
    };
    for (const [index, seconds] of [60, 180, 600, 600, 600, 600, 600, 600].entries()) await blocked(seconds, `try ${index + 1}`);
    await pass(1300, 1300);
    assert.equal(running(), false);
    assert.equal(control.idleResumePending(), false, "updates may install again");
    // Somebody came back and moved the window, without pressing 继续: it goes on a minute after they leave.
    idle = 0; key.activity("mouse"); assert.equal(control.idleResumePending(), true);
    result = { status: "pending", progress: { done: 2, total: 3 } };
    await pass(80, 80); assert.equal(running(), true);
    await control.tick(); await settle(); assert.equal(control.status().tasks.find((task) => task.progress?.done === 2) !== undefined, true, "from the contact it stopped at");
  } finally {
    Date.now = realNow;
    await control?.dispose?.();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
  console.log("touch idle resume checks passed");
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
