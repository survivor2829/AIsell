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
  const windows = [], logged = [];
  let cursor = { x: 1900, y: 1000 };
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
      logger: { event: (_module, name, details) => logged.push([name, details]), begin: () => ({ end() {}, fail() {} }) },
      createSpacePauseHotkey: ({ onDoubleTap, onActivity, onInput }) => { Object.assign(key, { press: onDoubleTap, activity: onActivity, input: onInput }); return { start() {}, stop() {}, setSwallow() {}, setWatch() {}, ready: () => true }; },
      tickCount: () => Date.now(), idleSeconds: () => idle, screenLocked: () => locked, screenBusy: async () => { if (busy === "unknown") { asked += 1; throw new Error("screen_state_unavailable"); } return busy; }, updatePending: () => updating,
      rootDir, autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"), momentsDir: path.join(rootDir, "moments"),
      now: () => new Date(Date.now()), autoSchedule: false, getAccount: () => "wx", getMainWindow: () => mainWindow, rendererPath: __filename, preloadPath: __filename,
      executors: { touch: { prepareWorkflowTask: () => ({ contacts: [1, 2, 3].map((id) => ({ id: `c${id}`, name: `c${id}`, wechatAccountId: "wx" })), script: "s" }),
        canRetryWorkflowTask: () => true, runWorkflowStep: async () => result } },
      electron: { ipcMain: { handle: (name, handler) => handlers.set(name, handler), on() {} }, BrowserWindow: Window,
        screen: { getPrimaryDisplay: () => display, getAllDisplays: () => [display], getCursorScreenPoint: () => cursor, on() {}, removeListener() {} } }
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

    // A USB keyboard starts Windows' idle clock over every 30 seconds with nobody there (user 2026-12-24).
    // The hook process times each signal: "act" is a person, seen by the hooks or not.
    let device = Date.now(), person = Date.now(), seen = false, late = 0, reporting = true, extra = [], lag = null;
    const soon = async () => (await invoke("status")).state.idleResume === "soon";
    const report = (isSeen, at) => { if (!reporting) return; if (lag) { lag.push([isSeen, Math.round(at) >>> 0]); return; } const now = ahead; ahead -= Date.now() - at; key.input(isSeen, Math.round(at) >>> 0); ahead = now; };
    const tickClock = async () => {
      ahead += 2000;
      if (person > Date.now() - 2000) report(seen, Math.min(person, Date.now()));
      while (device + 30_000 <= Date.now()) { device += 30_000; late = 8 - late; report(false, device + late); for (const after of extra) if (device + after <= Date.now()) report(false, device + after); }
      idle = Math.max(0, Math.floor((Date.now() - Math.max(device, person)) / 1000)); await control.checkIdleResume(); await new Promise((resolve) => setImmediate(resolve));
      if (lag) for (const args of lag.splice(0)) key.input(...args); // Heard after the clock was read.
    };
    const clock = async (seconds, during = () => {}) => {
      for (let second = 2; second <= seconds && !running(); second += 2) { during(second); await tickClock(); }
      await settle();
    };
    const act = (isSeen = false, early = 1000) => { seen = isSeen; person = Date.now() + 2000 - early; };
    const pauseNow = async () => { await pauseByMouse(); person = Date.now(); while (device + 30_000 <= Date.now()) device += 30_000; };
    const untilSoon = async () => { for (let n = 0; n < 100 && !await soon(); n += 1) await tickClock(); assert.equal(await soon(), true); };
    const calm = async (seconds = 300) => { for (let n = 0; n < seconds / 2; n += 1) await tickClock(); };
    await pass(300, 300); await pauseNow(); assert.equal((await invoke("status")).state.idleResumeMinutes, 1);
    await clock(140); assert.equal(running(), true, "a signal no person made does not hold the run");
    // The beat is known now: one minute is one minute, also after a long busy stretch.
    await calm(); await pauseNow();
    await clock(56); assert.equal(running(), false); assert.equal(await soon(), false);
    await clock(24); assert.equal(running(), true, "a minute, once the beat is known");
    ahead += 1000; for (let n = 0; n < 600; n += 1) { act(true); await tickClock(); }
    await pauseNow(); await clock(80); assert.equal(running(), true, "still a minute after twenty busy minutes");
    // A keyboard that sends press and release, and a second device with its own timer.
    for (const others of [[40], [1100]]) {
      extra = others; await calm(); await pauseNow(); await clock(80);
      assert.equal(running(), true, `other signals ${others}`);
    }
    extra = []; lag = []; await calm(); await pauseNow(); await clock(80);
    assert.equal(running(), true, "reports that come late"); lag = null;
    // Ten minutes of unseen random typing every 1.1-3.9 s does not teach chance beats or evict the real 30 s beat.
    await calm(); await pauseNow();
    let seed = 0x1a2c30;
    const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
    const stopTyping = Date.now() + 600_000;
    for (let nextType = Date.now() + 1500; nextType < stopTyping;) {
      await tickClock();
      while (nextType <= Date.now()) {
        seen = false; person = nextType; report(false, nextType);
        nextType += 1100 + Math.floor(rand() * 2800);
      }
    }
    let jitter = 0;
    await clock(180, (second) => { if (second % 40 === 0) { jitter = (jitter + 350) % 1100; act(false, 500 + jitter); } });
    assert.equal(running(), false, "random unseen typing does not form false beats");
    await clock(80); assert.equal(running(), true, "real 30 s beat is kept after random unseen typing");
    // Somebody is still there: a page turned about every 20 seconds, a few pixels of pointer.
    await calm(); await pauseNow();
    for (const isSeen of [true, false]) {
      let early = 0;
      await clock(400, (second) => { if (second % 20 === 0) { early = (early + 700) % 1900; act(isSeen, early); } });
      assert.equal(running(), false, "turning pages at a steady pace");
    }
    await clock(200, (second) => { if (second % 40 === 0) cursor = { x: cursor.x - 3, y: 1000 }; }); assert.equal(running(), false, "small pointer moves");
    // Typing for minutes where the hooks see nothing, then gone: a full minute from the last key.
    await clock(180, () => act()); assert.equal(running(), false);
    await clock(54); assert.equal(await soon(), false, "a full minute after the last key");
    await untilSoon();
    // The countdown is called off by any of it, also right after the keyboard's own signal.
    await tickClock(); cursor = { x: cursor.x + 2, y: 1000 }; await tickClock(); assert.equal(await soon(), false, "a nudge calls it off");
    await untilSoon(); act(true); await tickClock(); assert.equal(await soon(), false, "a single key calls it off");
    await untilSoon(); person = device + 30_000 + 700; seen = false;
    const pressed = person; while (Date.now() < pressed) await tickClock();
    assert.equal(running() || await soon(), false, "a key just after the signal");
    // The password on the lock screen counts too, though the hooks never hear of it.
    locked = true; await clock(600); reporting = false; act(); await tickClock(); await tickClock(); reporting = true; locked = false;
    await clock(48); assert.equal(running(), false); assert.equal(await soon(), false, "just unlocked");
    // Moved while the screen was being asked about, at the very end of the countdown.
    await untilSoon(); busy = new Promise((resolve) => setTimeout(() => { cursor = { x: cursor.x + 4, y: 1000 }; resolve(false); }, 5));
    for (let n = 0; n < 6; n += 1) { await tickClock(); await settle(); }
    assert.equal(running(), false, "not under a hand that just came back"); busy = false;
    assert.ok(logged.some(([name, details]) => name === "idle_resume.held" && details.reason === "in_use"), "the log says why");
    await clock(100); assert.equal(running(), true);
    // Without the hook process nothing is left out: it stays paused rather than take the computer.
    await calm(); await pauseNow(); reporting = false; await clock(300); assert.equal(running(), false, "nobody can tell");
  } finally {
    Date.now = realNow;
    await control?.dispose?.();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
  console.log("touch idle resume checks passed");
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
