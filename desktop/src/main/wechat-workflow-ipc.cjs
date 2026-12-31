const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { createWechatWorkflowController, workflowFailureReason } = require("./wechat-workflow.cjs");
const { reportFeatureOutcome } = require("./feature-outcome.cjs");
const { SPRITE_WINDOW, insideWechatAutomationArea, spriteOverlapsWechat, spriteFitsOutsideWechat, spriteSafePosition, SPRITE_COMPACT, spriteCompactPosition, SPRITE_STRIP, spriteStripBounds, spriteGround, spritePosition, spriteWalkRange, spriteDockX, spriteDockSide, spritePetSpan } = require("./floating-progress-window.cjs");
const SPRITE_PET_LEFT = spritePetSpan(0).left;
// Where the automation puts WeChat's main window (wechat_window_driver.cjs WECHAT_RPA_WINDOW_LAYOUTS.main, logical pixels).
const WECHAT_AUTOMATION_AREA = require("../../rpa/active_touch/wechat_window_driver.cjs").WECHAT_RPA_WINDOW_LAYOUTS.main;

function registerWechatWorkflowIpc(options) {
  const { ipcMain, BrowserWindow, screen, Menu, Tray } = options.electron || require("electron");
  const consumedClicks = new Set();
  let floatingWindow = null;
  let floatingLoad = null;
  let progressTimer = null;
  let contactSync = null;
  let readContactProgress = null;
  let disposed = false;
  let pausePending = null, openProgressPending = null;
  let pauseRevision = 0;
  let spriteSuppressed = false, progressTray = null, progressTrayState = "", progressTrayRetryAt = 0;
  // 小玺 hidden from its right-click menu until the next launch, and the screen side it is tucked into (or null).
  let spriteHidden = false, spriteDock = null;
  // Where 小玺 was before tucking away from WeChat for a task, and whether the yield guard (not the
  // renderer) last made it click-through; the renderer's own wish is restored when the guard lets go.
  let spriteParked = null, spriteYieldForced = false, spriteWantsInteractive = false;
  // During a WeChat task on a laptop: 小玺 alone in a narrow window at the bottom-right corner (SPRITE_COMPACT),
  // or a top click-through status strip (SPRITE_STRIP) when the screen is narrower than ~1278 px.
  let spriteCompact = false, spriteStrip = false, spriteStripSize = null;
  const spriteSize = () => spriteStrip && spriteStripSize ? spriteStripSize : spriteCompact ? SPRITE_COMPACT : SPRITE_WINDOW;
  function supportsExcludeFromCapture() {
    if (process.platform !== "win32") return false;
    const parts = String(require("node:os").release() || "").split(".");
    return Number(parts[0]) > 10 || (Number(parts[0]) === 10 && Number(parts[2]) >= 19041);
  }
  function setSpriteCaptureProtection(enabled) {
    if (!floatingWindow || floatingWindow.isDestroyed() || typeof floatingWindow.setContentProtection !== "function") return;
    floatingWindow.setContentProtection(Boolean(enabled) && supportsExcludeFromCapture());
  }
  // 小玺 also shows the automation that runs outside this app: 养号 and 一键分发 in Chrome
  // (user decision 2026-10-30). kind -> { title, detail, done, total }.
  const external = new Map();
  const main = () => options.getMainWindow?.();
  function viewState(state = controller.status()) {
    const current = state.tasks.find((task) => task.id === (state.currentTaskId || state.waitingTaskId || state.lastTaskId));
    const moments = current?.type === "interact" ? options.getMomentsProgress?.(current) : null;
    const syncing = readContactProgress?.();
    return {
      ...state,
      contactSync: contactSync && {
        ...contactSync,
        ...(contactSync.running && ["capturing", "syncing"].includes(syncing?.status)
          ? { stage: syncing.last_stage || "syncing" } : {})
      },
      tasks: state.tasks.map((task) => task.id === current?.id && moments ? { ...task, progress: moments } : task),
      momentsProgress: moments || null,
      progressInTaskbar: spriteSuppressed,
      resumeReady: resumeReady(state),
      idleResume: !idleResumeWaiting(state) ? "" : idleResumeAt ? "soon" : "waiting",
      idleResumeMinutes: Math.round(idleWaitSeconds(state) / 60),
      spacePauseReady: Boolean(spaceHotkey.ready?.()),
      // A moments job the workflow is running already shows as the workflow's own task.
      external: [...external.values()].filter((item) => !(state.currentTaskId && item.kind === { publish: "moments-publish", interact: "moments-campaign" }[current?.type]))
        // Whether double space stops the cleanup is read live: the keyboard hook may start or fail after the last progress.
        .map((item) => item.kind === "contactCleanup" ? { ...item, spacePause: Boolean(spaceHotkey.ready?.()) } : item)
    };
  }
  // Double press of the space bar pauses the run from anywhere (user decision 2026-11-18); the hook
  // only exists while there is a run to pause.
  // The app passes the real hook (main.cjs); without one (tests) nothing listens to the keyboard.
  const spaceHotkey = (options.createSpacePauseHotkey || (() => ({ start() {}, stop() {}, setSwallow() {}, ready: () => false })))({
    onDoubleTap: () => {
      const state = controller.status();
      if (!state.pauseNotice || cleanupRunning) { void pauseFromSpaceBar(); return; }
      // Typing in another program ("字  字") must not start the run again, nor the double space of
      // someone who meant to pause just as the run paused by itself.
      if (state.pauseNotice.kind === "manual") return;
      if (!resumeReady(state)) { stayPaused(); broadcast(state); return; }
      if (Date.now() - lastKeyAt < RESUME_AFTER_TYPING_MS || Date.now() - lastMouseAt < RESUME_AFTER_MOUSE_MS) {
        say({ text: "你还在用电脑，我先不动", sub: "想继续时，点一下「继续」" });
        return;
      }
      void resumeRun("space_bar").catch((failure) => say({ text: "这次没能继续", sub: failure?.message || "请回到软件点「启动程序」", mood: "error" }));
    },
    onActivity: (kind) => {
      if (kind === "key") lastKeyAt = Date.now(); else lastMouseAt = Date.now();
      pauseForUser(kind);
    },
    onInput: (seen, tick) => noteSignal(seen, tick),
    onEvent: (event, details) => {
      options.logger?.event?.("wechat_workflow", `space_pause.${event}`, details,
        { level: event === "unavailable" ? "warn" : "info", ...(details?.kind ? { code: `space_pause_${details.kind}` } : {}) });
      // 小玺 shows the space-bar hint only while it works, and the 先暂停 link otherwise.
      if (!disposed) setImmediate(() => { if (!disposed) broadcast(controller.status()); });
    }
  });
  // The customer uses the computer while a touch runs (user 2026-12-23): pause for them instead of fighting
  // over the mouse until a step fails. Watched only during a touch, and not while it waits for the customer
  // to do something (log in, open WeChat, move a window away): that wait continues by itself. The first seconds after a
  // start belong to the hand still on the mouse.
  const WATCH_AFTER_MS = 5000, RESUME_AFTER_TYPING_MS = 15_000, RESUME_AFTER_MOUSE_MS = 3000;
  // 继续 appears a moment after the pause, so a click meant for 先暂停 cannot land on it.
  const RESUME_READY_MS = { user: 2500, window: 2500, space: 1000, manual: 1000 };
  let watchSince = 0, watchGrace = WATCH_AFTER_MS, lastKeyAt = 0, lastMouseAt = 0, noticeSeen = { at: null, since: 0 };
  // Trouble the customer has to fix in WeChat's window themselves.
  const CUSTOMER_FIXES = new Set(["personal_wechat_main_window_not_found", "wechat_window_not_found", "wechat_window_ambiguous", "wechat_window_not_ready",
    "wechat_pid_missing", "personal_wechat_process_missing", "wechat_window_unresponsive"]);
  const customerActs = (task) => ["wechat_login_wait", "wechat_send_point_obscured_wait"].includes(task?.waitingReason)
    || (task?.waitingReason === "wechat_environment_recovery" && CUSTOMER_FIXES.has(task.reasonCode));
  // The step after such a wait first looks whether the customer is done; up to these stages it has not found
  // WeChat usable yet, and the task still carries the reason of the wait.
  const STILL_CHECKING = new Set(["", "draft_generation", "prepare_contact", "contact_send", "select-customer", "calibrate", "session_reuse", "prepare_window"]);
  // Every message part reports the early stages again, so a step that got past them once stays watched.
  let usableIn = null;
  function noteStep(state) {
    if (!state?.currentTaskId || !state.currentExecution) usableIn = null;
    else if (!STILL_CHECKING.has(state.currentExecution.stage)) usableIn = state.currentTaskId;
  }
  function touchToWatch(state) {
    noteStep(state);
    if (!state?.enabled || state.phase === "pausing" || cleanupRunning) return false;
    const task = state.tasks?.find((item) => item.id === (state.currentTaskId || state.waitingTaskId || state.nextTaskId));
    return task?.type === "touch" && (!customerActs(task)
      || usableIn === task.id);
  }
  function resumeReady(state) {
    const notice = state?.pauseNotice;
    if (!notice) { noticeSeen = { at: null, since: 0 }; return false; }
    if (noticeSeen.at !== notice.at) noticeSeen = { at: notice.at, since: Date.now() };
    return Date.now() - noticeSeen.since >= (RESUME_READY_MS[notice.kind] ?? 1000);
  }
  function pauseForUser(kind) {
    if (disposed || pausePending || !watchSince || Date.now() - watchSince < watchGrace || !touchToWatch(controller.status())) return;
    watchSince = 0;
    idleInterrupted = idleResumedAt && Date.now() - idleResumedAt < STILL_THERE_MS ? idleInterrupted + 1 : 0;
    options.logger?.event?.("wechat_workflow", "user_activity.paused", { input: kind }, { level: "info", code: "user_activity_paused" });
    pauseRun("user_active").catch((failure) => {
      options.logger?.event?.("wechat_workflow", "user_activity.pause_failed", { error: failure }, { level: "error", code: "user_activity_pause_failed" });
    });
  }
  async function resumeRun(trigger) {
    const state = controller.status(), notice = state.pauseNotice;
    if (disposed || !notice || pausePending || cleanupRunning) return { ok: true, started: false, state };
    const revision = pauseRevision;
    options.logger?.event?.("wechat_workflow", "resume.requested", { trigger, kind: notice.kind, paused_ms: Math.max(0, Date.now() - notice.at) }, { level: "info" });
    if (notice.taskId) await controller.retryTask(notice.taskId, true);
    return start(revision, trigger === "idle");
  }
  // A run paused for the customer goes on by itself (user 2026-12-24: a brushed mouse must not end the day's
  // work): one minute after the last key or mouse move, after a countdown any input cancels. Touched again
  // within two minutes of that, someone is still there: it waits longer, but never gives up on them. A covered
  // WeChat is tried again less and less often, for about an hour, and from the start once somebody has been at
  // the computer. It stays paused when they asked for a pause (also while the automatic one was under way) or
  // changed the plan since. idleOff holds until the next start.
  const USER_WAITS = [60, 180, 300], WINDOW_WAITS = [60, 180, 600], STILL_THERE_MS = 120_000;
  const IDLE_COUNTDOWN_MS = 10_000, IDLE_RESUME_TRIES = 8, IDLE_CHECK_MS = 2000;
  let idleInterrupted = 0, idleResumedAt = 0;
  let idleOff = false, idleTries = { key: "", count: 0, at: 0 }, idlePlan = { at: null, key: "" };
  let idleResumeAt = 0, idleCheckedAt = Date.now(), awakeSince = 0, idleRetryAt = 0, idleAsking = false, idleDock = null, idleTuck = null;
  // How long nobody has used the computer. Windows' idle clock also starts over for signals no person made: some
  // USB keyboards send one every 30 seconds, and the run never went on (user 2026-12-24). The clock stays the
  // judge, so whatever somebody does holds the run; only a signal the hooks did not see that keeps time like a
  // metronome is left out. The hook process times each one to the millisecond: such a keyboard is even to one
  // tick of Windows (16 ms), no hand is within 20 ms four times over. Several devices may each keep their own time. Without that process every signal counts as a person.
  const BEAT_SLACK_MS = 20, BURST_MS = 50, BEAT_MIN_MS = 10_000, BEAT_MAX_MS = 300_000, UNREPORTED_MS = 2500;
  let pointer = null, pointerMovedAt = 0, reportedAt = 0, pendingInputAt = 0, seenAt = 0, unseenAt = 0, unreportedAt = 0, burstTick = null, signals = [], beats = [], idleBlocker = "";
  const between = (tick, earlier) => (tick - earlier) >>> 0;
  function noteSignal(seen, tick) {
    // When it happened, however late this process hears of it.
    const age = between(Math.round(options.tickCount?.() ?? require("node:os").uptime() * 1000), tick), time = Date.now() - (age < 60_000 ? age : 0);
    // Somebody's input just before, which the hook process never told about. The clock may already have shown this
    // signal too, up to a second late.
    if (unreportedAt && unreportedAt < time - 300) unseenAt = Math.max(unseenAt, unreportedAt);
    if (unreportedAt <= time + 1500) unreportedAt = 0;
    if (pendingInputAt <= time + 1500) pendingInputAt = 0;
    reportedAt = time;
    if (seen) { seenAt = time; return; }
    // Pressed and let go: one signal.
    if (burstTick !== null && between(tick, burstTick) <= BURST_MS) return;
    burstTick = tick;
    for (const beat of beats) {
      const passed = between(tick, beat.tick), steps = Math.round(passed / beat.period);
      if (steps < 1 || Math.abs(passed - steps * beat.period) > BEAT_SLACK_MS) continue;
      if (steps >= beat.steps) { beat.period = passed / steps; beat.steps = steps; }
      beat.tick = tick; beat.at = time; beat.hits += 1;
      return;
    }
    // Everything not explained by a beat is a person, until it turns out to be part of one.
    signals.push({ tick, at: time });
    if (signals.length > 24) unseenAt = Math.max(unseenAt, signals.shift().at);
    const near = (gap, period) => Math.abs(gap - period) <= BEAT_SLACK_MS;
    for (const earlier of signals.slice(0, -1)) {
      const gap = between(tick, earlier.tick);
      if (gap < BEAT_MIN_MS || gap > BEAT_MAX_MS) continue;
      // After a long busy stretch a known beat is found again from two signals.
      const lost = beats.filter((beat) => near(gap, beat.period) && time - beat.at > 1.5 * beat.period).sort((a, b) => a.at - b.at)[0];
      const second = signals.find((signal) => near(between(earlier.tick, signal.tick), gap));
      const first = second && signals.find((signal) => near(between(second.tick, signal.tick), gap));
      const crowded = first && [first, second, earlier].some((start, idx) => {
        const end = [second, earlier, { tick }][idx];
        return signals.filter((s) => between(s.tick, start.tick) > BURST_MS && between(end.tick, s.tick) > BURST_MS && between(s.tick, start.tick) < between(end.tick, start.tick)).length > 2;
      });
      if (!lost && (!first || crowded)) continue;
      const own = new Set(lost ? [earlier] : [earlier, second, first]);
      signals = signals.filter((signal) => signal.tick !== tick && !own.has(signal));
      if (lost) { lost.tick = tick; lost.at = time; }
      // The beats heard most often stay.
      else beats = [...beats.sort((a, b) => a.hits - b.hits).slice(-3), { tick, at: time, hits: 4, period: between(tick, first.tick) / 3, steps: 3 }];
      return;
    }
  }
  const lastPerson = () => Math.max(lastKeyAt, lastMouseAt, pointerMovedAt, seenAt, unseenAt, unreportedAt, signals.at(-1)?.at || 0);
  function noteInput() {
    const time = Date.now(), at = time - options.idleSeconds() * 1000, point = screen.getCursorScreenPoint?.();
    if (point) {
      if (pointer && (point.x !== pointer.x || point.y !== pointer.y)) pointerMovedAt = time;
      pointer = { x: point.x, y: point.y };
    }
    // Input the hook process has not told about yet: wait briefly if the hook is running, otherwise count it as a person.
    if (at > reportedAt + 1500) {
      if (spaceHotkey.ready() && time - at < UNREPORTED_MS) pendingInputAt = Math.max(pendingInputAt, at);
      else { unreportedAt = Math.max(unreportedAt, at); pendingInputAt = 0; }
    } else pendingInputAt = 0;
  }
  function personIdleSeconds() {
    noteInput();
    return Math.max(options.idleSeconds(), (Date.now() - lastPerson()) / 1000);
  }
  const progressKey = (state) => (state.tasks || []).map((task) => `${task.id}:${task.progress?.done || 0}`).join();
  const triesSoFar = (state) => idleTries.key === progressKey(state) && Math.max(lastKeyAt, lastMouseAt) <= idleTries.at ? idleTries.count : 0;
  function idleWaitSeconds(state = controller.status()) {
    const [waits, step] = state.pauseNotice?.kind === "window" ? [WINDOW_WAITS, triesSoFar(state)] : [USER_WAITS, idleInterrupted];
    return waits[Math.min(step, waits.length - 1)];
  }
  function idleResumeWaiting(state = controller.status()) {
    const notice = state.pauseNotice;
    if (disposed || idleOff || typeof options.idleSeconds !== "function" || !["user", "window"].includes(notice?.kind)) return false;
    const plan = (state.tasks || []).map((task) => `${task.id}:${task.status}`).join();
    if (idlePlan.at !== notice.at) idlePlan = { at: notice.at, key: plan };
    return idlePlan.key === plan && triesSoFar(state) < IDLE_RESUME_TRIES;
  }
  // 小玺 came out of the edge of the screen for the countdown and goes back when it is called off.
  function endCountdown() {
    idleResumeAt = 0;
    const side = idleDock; idleDock = null;
    if (side) tuckBack(side, 5000);
  }
  // Not while they are reaching for its buttons, holding it, or it is standing aside for a run.
  function tuckBack(side, wait = 1000) {
    clearTimeout(idleTuck);
    idleTuck = setTimeout(() => {
      if (disposed || spriteDock || spriteDrag || !floatingWindow || floatingWindow.isDestroyed()) return;
      const [x, y] = floatingWindow.getPosition(), [width, height] = floatingWindow.getSize(), point = screen.getCursorScreenPoint?.();
      const over = point && point.x >= x && point.x < x + width && point.y >= y && point.y < y + height;
      if (over || active() || spriteParked) return tuckBack(side);
      dockSprite(side);
    }, wait);
    idleTuck.unref?.();
  }
  function countTry(state) {
    idleTries = { key: progressKey(state), count: triesSoFar(state) + 1, at: Date.now() };
  }
  function stayPaused() { idleOff = true; endCountdown(); }
  async function checkIdleResume() {
    const time = Date.now();
    // Asleep in between: whoever woke the computer is sitting at it, whatever the idle time says.
    if (time - idleCheckedAt > 15_000) { awakeSince = time; endCountdown(); }
    idleCheckedAt = time;
    noteInput();
    if (idleAsking) return;
    let counted = false;
    // Why a paused run is not going on yet, noted once per reason: a run that stays paused can be explained later.
    const held = (reason) => {
      if (reason !== idleBlocker) {
        idleBlocker = reason;
        if (reason) options.logger?.event?.("wechat_workflow", "idle_resume.held", { reason, wait_seconds: idleWaitSeconds(), idle_seconds: Math.round(personIdleSeconds()),
          clock_seconds: Math.round(options.idleSeconds()), beat_seconds: beats.map((beat) => Math.round(beat.period / 1000)).join() }, { level: "info" });
      }
      return null;
    };
    const ready = () => {
      if (disposed) return null;
      const state = controller.status();
      if (!["user", "window"].includes(state.pauseNotice?.kind)) return held("");
      const wait = idleWaitSeconds(state);
      if (Date.now() - Math.max(awakeSince, state.pauseNotice.at) < wait * 1000) return null;
      if (!idleResumeWaiting(state)) return held(idleOff ? "customer_holds" : "plan_or_tries");
      if (options.screenLocked?.() === true) return held("locked");
      if (options.updatePending?.() === true) return held("update");
      if (pausePending || cleanupRunning || contactSync?.running) return held("wechat_in_use");
      return personIdleSeconds() >= wait ? state : held("in_use");
    };
    try {
      if (!ready()) {
        if (idleResumeAt) { endCountdown(); if (!disposed) broadcast(controller.status()); }
        return;
      }
      if (pendingInputAt) return;
      if (time < idleRetryAt || (idleResumeAt && time < idleResumeAt)) return;
      // A film, a meeting or slides: someone may be watching without touching the mouse.
      idleAsking = true;
      const busy = await options.screenBusy?.();
      const state = ready();
      if (busy) held("full_screen");
      if (busy || !state) { endCountdown(); if (busy) idleRetryAt = Date.now() + 60_000; if (!disposed) broadcast(controller.status()); return; }
      if (pendingInputAt) return;
      if (!idleResumeAt) {
        await showFloating({ keepMain: true }); // Also when 小玺 was hidden or tucked away: the countdown must be seen.
        if (spriteDock && !spriteSuppressed) { idleDock = spriteDock; dockSprite(null); }
        idleResumeAt = Date.now() + IDLE_COUNTDOWN_MS;
        broadcast(controller.status());
        return;
      }
      endCountdown();
      // Paused by their hand, a try that is interrupted again is no failure.
      if (state.pauseNotice.kind === "window") { countTry(state); counted = true; }
      await resumeRun("idle");
    } catch (failure) {
      endCountdown();
      idleRetryAt = Date.now() + 5 * 60_000;
      try { if (!counted) countTry(controller.status()); } catch { /* Tried again in five minutes. */ }
      options.logger?.event?.("wechat_workflow", "idle_resume.failed", { error: failure }, { level: "warn", code: "idle_resume_failed" });
      say({ text: "这次没能自动继续", sub: "回来后点一下「继续」", mood: "error" });
    } finally { idleAsking = false; }
  }
  // An update installed meanwhile restarts the app and the paused run is forgotten, so it waits: not
  // behind the lock screen, and at most until nobody has been there for an hour (a film, a meeting).
  const idleResumePending = () => idleResumeWaiting() && options.screenLocked?.() !== true && (personIdleSeconds() < 3600 || Date.now() - awakeSince < (idleWaitSeconds() + 120) * 1000);
  const idleTimer = typeof options.idleSeconds === "function" ? setInterval(() => void checkIdleResume(), IDLE_CHECK_MS) : null;
  idleTimer?.unref?.();
  // Deleting invalid friends in WeChat (清理无效好友) stops the same way as a run (user 2026-11-25: "无法暂停").
  let cleanupRunning = false;
  function syncSpaceHotkey(state) {
    const watch = !disposed && touchToWatch(state);
    if (!watch) watchSince = 0;
    else if (!watchSince) {
      watchSince = Date.now();
      // Just gone on by itself, nobody has clicked anything: any input is somebody using the computer.
      watchGrace = idleResumedAt && watchSince - idleResumedAt < 30_000 ? 0 : WATCH_AFTER_MS;
    }
    // Still watched while paused: a double space must not take the computer from someone using it.
    spaceHotkey.setWatch?.(watch || (!disposed && Boolean(state?.pauseNotice) && state.pauseNotice.kind !== "manual"));
    if (!disposed && cleanupRunning) {
      spaceHotkey.start();
      spaceHotkey.setSwallow?.(true);
    } else if (!disposed && state?.enabled && state.phase !== "pausing") {
      spaceHotkey.start();
      // Between steps (auto-reply listening, waiting for the next task) the customer may type in WeChat.
      spaceHotkey.setSwallow?.(Boolean(state.currentTaskId) && !["listening", "replying"].includes(state.phase));
    } else if (!disposed && state?.phase === "pausing") {
      spaceHotkey.setSwallow?.(false); // Kept up: the paused run may be continued with the same keys.
    } else if (!disposed && state?.pauseNotice && state.pauseNotice.kind !== "manual") {
      spaceHotkey.start();
      spaceHotkey.setSwallow?.(false);
    } else spaceHotkey.stop();
  }
  async function pauseFromSpaceBar() {
    if (!disposed && cleanupRunning) {
      options.logger?.event?.("wechat_workflow", "space_pause.requested", { phase: "contact_cleanup" }, { level: "info" });
      cleanup().stopWechatDelete();
      say({ text: "收到！删完这一个就停", sub: "没删的人还在已移除名单里，可以再删" });
      return;
    }
    const state = controller.controlSnapshot?.() ?? controller.status();
    if (!disposed && state.phase === "pausing") stayPaused();
    if (disposed || !state.enabled || state.phase === "pausing") return;
    options.logger?.event?.("wechat_workflow", "space_pause.requested", { phase: state.phase }, { level: "info" });
    say({ text: "收到！做完这一步就停", sub: "已经发出去的不会重发" });
    try {
      await pauseRun("space_bar");
      say({ text: "已经暂停啦", sub: controller.status().pauseNotice ? "想继续时，再双击空格或点「继续」" : "想继续时，回到软件点「启动程序」" });
    } catch (failure) {
      options.logger?.event?.("wechat_workflow", "space_pause.failed", { error: failure }, { level: "error", code: "space_pause_failed" });
      say({ text: "这次没停下来", sub: "请回到软件点「暂停程序」", mood: "error" });
    }
  }
  // The 750 ms refresh only sends when something changed: both windows re-render on every update.
  let lastSent = "";
  const broadcast = (state, { onlyChanges = false } = {}) => {
    try { syncSpaceHotkey(state); } catch { /* Pausing by keyboard is a convenience; the run never depends on it. */ }
    if (disposed) return;
    parkSpriteForWechat(state);
    const progress = viewState(state);
    updateTaskbarProgress(progress);
    const text = JSON.stringify(progress);
    if (onlyChanges && text === lastSent) return;
    lastSent = text;
    for (const window of [main(), floatingWindow]) {
      if (window && !window.isDestroyed()) window.webContents.send("wechat-workflow:update", { ok: true, state: progress });
    }
  };
  const controller = createWechatWorkflowController({ ...options, onUpdate: broadcast });

  const active = (state = (typeof controller.controlSnapshot === "function" ? controller.controlSnapshot() : controller.status())) => Boolean(state.enabled || state.phase === "pausing" || pausePending || cleanupRunning || contactSync?.running);
  function pauseRun(trigger = "user") {
    // Reaching for 先暂停 moves the mouse, so the automatic pause often comes first: theirs still counts.
    if (["user", "space_bar", "view_progress"].includes(trigger)) stayPaused();
    // Invalidate starts still loading the window or waiting for a retry to
    // be enqueued, even if the pause finishes before those awaits return.
    pauseRevision++;
    if (pausePending) return pausePending;
    pausePending = controller.pause(trigger).finally(() => {
      pausePending = null;
      broadcast(controller.status());
    });
    return pausePending;
  }
  function showMain(intent) {
    const target = main();
    if (!target || target.isDestroyed?.()) return { ok: true, state: viewState() };
    if (["start", "history", "tasks"].includes(intent?.view)) target.webContents.send("wechat-workflow:navigate", { view: intent.view });
    if (target.isMinimized?.()) target.restore();
    target.show(); target.focus();
    return { ok: true, state: viewState() };
  }

  async function showFloating(request = {}) {
    if (disposed) throw new Error("程序正在退出。");
    spriteHidden = false; // Asked for by the customer (查看进度, starting a task): 小玺 comes back.
    if (!floatingWindow || floatingWindow.isDestroyed()) {
      const place = readSpritePlace();
      const position = spritePosition(screen.getPrimaryDisplay(), place);
      spriteDock = ["left", "right"].includes(place?.dock) ? place.dock : null;
      const target = new BrowserWindow({
        width: SPRITE_WINDOW.width, height: SPRITE_WINDOW.height, ...position,
        title: "小玺", alwaysOnTop: true, resizable: false, show: false, transparent: true, hasShadow: false,
        // A maximized 小玺 sticks at the top-left corner, cannot be dragged and loses its transparency
        // (a white block; user report 2026-11-02). It is never meant to be maximized or full screen.
        maximizable: false, minimizable: false, fullscreenable: false,
        frame: false, autoHideMenuBar: true, skipTaskbar: true, backgroundColor: "#00000000",
        webPreferences: { preload: options.preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: false }
      });
      floatingWindow = target;
      // The transparent parts let clicks through; 小玺 and its bubble take them while the pointer is on them.
      target.setIgnoreMouseEvents?.(true, { forward: true });
      target.on("maximize", () => target.unmaximize());
      // Windows can still resize it without a move of ours (a scaling change, crossing to a screen with another
      // scale): put the size straight back, or 小玺 drawn at the bottom ends up off screen.
      target.on("resize", () => {
        if (target.isDestroyed()) return;
        const [width, height] = target.getSize(), size = spriteSize();
        if (width !== size.width || height !== size.height) target.setSize(size.width, size.height);
      });
      target.on("enter-full-screen", () => target.setFullScreen(false));
      target.setMenu(null);
      target.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      target.webContents.on("will-navigate", (event) => event.preventDefault());
      target.webContents.on?.("render-process-gone", (_event, details) => {
        try {
          options.logger?.event?.("wechat_workflow", "floating.process_gone", {
            reason_code: String(details?.reason || "unknown")
          }, { level: "error", code: "progress_window_process_gone" });
        } catch {}
      });
      target.on?.("unresponsive", () => {
        try {
          options.logger?.event?.("wechat_workflow", "floating.unresponsive", {}, { level: "error", code: "progress_window_unresponsive" });
        } catch {}
      });
      target.on("close", (event) => {
        if (!disposed && !options.isQuitting?.()) {
          event.preventDefault();
          try {
            options.logger?.event?.("wechat_workflow", "floating.close_redirected",
              { workflow_phase: controller.controlSnapshot().phase }, { trace: true });
          } catch { /* A diagnostic failure must not prevent returning to the main window. */ }
          showMain();
        }
      });
      target.on("closed", () => {
        if (floatingWindow === target) { floatingWindow = null; floatingLoad = null; }
        clearInterval(progressTimer); progressTimer = null;
        clearInterval(spriteCursorTimer); spriteCursorTimer = null;
        stopSpriteWalk();
        // A new window starts where the user last left it, not at a place saved before the task.
        spriteParked = null; spriteYieldForced = false; spriteSuppressed = false; spriteCompact = false; spriteStrip = false; spriteStripSize = null;
        clearTaskbarProgress();
      });
      // Above the taskbar and other always-on-top windows, so nothing on the desktop can hide 小玺.
      target.setAlwaysOnTop?.(true, "screen-saver");
      startSpriteCursor();
      floatingLoad = (async () => {
        // did-finish-load only confirms HTML loading, not React/module startup.
        // Keep the main page available until the progress controls really exist.
        const waitForControls = () => target.webContents.executeJavaScript(`new Promise((resolve, reject) => {
          const ready = () => Boolean(document.querySelector(".workflow-floating-shell") && window.xiaoxiWorkflow);
          if (ready()) { resolve(true); return; }
          const observer = new MutationObserver(() => { if (ready()) { clearTimeout(timer); observer.disconnect(); resolve(true); } });
          const timer = setTimeout(() => { observer.disconnect(); reject(new Error("progress_renderer_not_ready")); }, 5000);
          observer.observe(document.documentElement, { childList: true, subtree: true });
        })`);
        const loadLocal = async () => {
          await target.loadFile(path.resolve(options.rendererPath), { query: { floating: "workflow" } });
          await waitForControls();
        };
        try {
          if (process.env.VITE_DEV_SERVER_URL) {
            try {
              const url = new URL(process.env.VITE_DEV_SERVER_URL); url.searchParams.set("floating", "workflow");
              await target.loadURL(url.toString());
              await waitForControls();
            } catch (failure) {
              options.logger?.event("wechat_workflow", "floating.development_load_failed", { error: failure.message }, { level: "warn", code: "progress_renderer_not_ready" });
              await loadLocal();
            }
          } else await loadLocal();
        } catch (failure) {
          target.destroy();
          options.logger?.event("wechat_workflow", "floating.load_failed", { error: failure.message }, { level: "error", code: "progress_window_load_failed" });
          main()?.show();
          throw new Error("进度悬浮窗未能打开，请重新启动应用后再试。");
        }
      })();
    }
    await floatingLoad;
    if (disposed || !floatingWindow || floatingWindow.isDestroyed()) throw new Error("进度悬浮窗已关闭，请重新启动应用。");
    if (request?.startRevision !== undefined && request.startRevision !== pauseRevision) return;
    parkSpriteForWechat(controller.status());
    if (!spriteSuppressed || spriteStrip) revealSpriteWindow();
    // A WeChat run clears the main window so it does not cover WeChat, while keeping it in the taskbar; Chrome runs keep it.
    if (request?.keepMain !== true) {
      const target = main();
      if (target && !target.isDestroyed?.()) {
        if (typeof target.minimize === "function") target.minimize();
        else target.hide?.();
      }
    }
    broadcast(controller.status());
    if (!progressTimer) {
      progressTimer = setInterval(() => {
        if (floatingWindow && !floatingWindow.isDestroyed() && (floatingWindow.isVisible() || spriteSuppressed)) broadcast(controller.status(), { onlyChanges: true });
      }, 750);
      progressTimer.unref?.();
    }
    return { ok: true, state: viewState() };
  }

  async function start(revision = pauseRevision, byItself = false) {
    const superseded = () => ({ ok: true, started: false, state: controller.status() });
    if (revision !== pauseRevision) return superseded();
    if (pausePending || openProgressPending) throw new Error("正在打开任务进度，请稍后再启动程序。");
    if (contactSync?.running) throw new Error("联系人正在同步，完成后即可启动程序。");
    contactSync = null;
    // Do not hide the only place that can display a start-preflight error.
    // The floating window is still visible before any WeChat action begins.
    const preflight = controller.preflightStart();
    if (!byItself) idleTries = { key: "", count: 0, at: 0 };
    idleOff = false;
    idleResumedAt = byItself ? Date.now() : 0;
    try {
      await showFloating({ startRevision: revision });
      if (revision !== pauseRevision) return superseded();
      return await controller.start();
    } catch (failure) {
      if (!preflight.alreadyActive) showMain({ view: "tasks" });
      throw failure;
    }
  }

  async function runContactSync(operation, readProgress) {
    if (contactSync?.running) throw new Error("联系人正在同步，请等待本次完成。");
    contactSync = { running: true, stage: "syncing", contactCount: 0, error: "" };
    readContactProgress = readProgress;
    try {
      await showFloating();
      const result = await operation();
      contactSync = {
        running: false, stage: result.ok ? "synced" : "failed",
        contactCount: Number(result.state?.contact_count) || 0,
        error: result.ok ? "" : (result.error || result.state?.last_error || "同步未完成，请返回主页面查看原因。")
      };
      return result;
    } catch (failure) {
      contactSync = { ...contactSync, running: false, stage: "failed", error: failure.message };
      throw failure;
    } finally {
      readContactProgress = null;
      broadcast(controller.status());
    }
  }

  function validSender(event) {
    return [main(), floatingWindow].some((window) => window && !window.isDestroyed()
      && window.webContents === event.sender && (!event.senderFrame || event.senderFrame === event.sender.mainFrame));
  }
  function assertClick(event, token) {
    if (!validSender(event) || !/^[a-f0-9-]{36}$/.test(String(token || "")) || consumedClicks.has(token)) {
      throw new Error("请在程序中点击对应按钮操作。");
    }
    consumedClicks.add(token);
    if (consumedClicks.size > 2000) consumedClicks.delete(consumedClicks.values().next().value);
  }
  // What the customer changes while paused is not started for them.
  const PLAN_CHANGES = new Set(["add-task", "update-task", "cancel-task", "delete-tasks", "retry-task", "retry-skipped", "settle-skipped",
    "retry-all-and-start", "resolve-touch-unknown", "remove-recipient", "add-recipients", "set-reply-enabled"]);
  function handle(name, action, click = false) {
    ipcMain.handle(`wechat-workflow:${name}`, async (event, payload) => {
      let stage = "sender_validation";
      try {
        if (!validSender(event)) throw new Error("请从微信拓客页面操作。");
        stage = "click_validation";
        if (click) assertClick(event, payload?.clickToken);
        stage = "action_execute";
        const result = await action(payload);
        if (PLAN_CHANGES.has(name) && result?.ok !== false && !controller.status().enabled) stayPaused();
        return result?.state ? { ...result, state: viewState(result.state) } : result;
      } catch (failure) {
        const reason = stage === "sender_validation" ? "invalid_sender" : stage === "click_validation" ? "invalid_click" : workflowFailureReason(failure, "workflow_action_failed");
        options.logger?.event?.("wechat_workflow", "action.failed", { action: name, stage, reason, error: failure }, { level: "warn", code: reason, trace: true });
        return { ok: false, error: failure.message || "操作未完成，请重试。", state: viewState() };
      }
    });
  }

  handle("status", () => controller.refresh());
  handle("start", () => start(), true);
  handle("pause", () => pauseRun());
  handle("resume", () => resumeRun("button"), true);
  handle("choose-touch-images", async () => {
    if (active()) throw new Error("请先暂停微信拓客，再添加图片。");
    const { dialog } = options.electron || require("electron");
    const selection = await dialog.showOpenDialog(main(), {
      title: "选择要在话术后发送的图片", properties: ["openFile", "multiSelections"],
      filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg"] }]
    });
    if (selection.canceled || !selection.filePaths.length) return { ok: true, canceled: true };
    if (active()) throw new Error("微信任务已启动，请先暂停后再添加图片。");
    try { return { ok: true, images: options.executors.touch.importImages(selection.filePaths) }; }
    catch (error) { throw new Error(/^(请|每次|单张|图片|已保存)/.test(error.message) ? error.message : "图片无法读取，请检查文件后重新添加。"); }
  }, true);
  handle("list-touch-favorites", async () => {
    if (active()) throw new Error("请先暂停微信拓客，再读取微信收藏。");
    const { listWechatFavoritesAsync } = require("../../rpa/active_touch/wechat_favorite_driver.cjs");
    return listWechatFavoritesAsync();
  }, true);
  handle("add-task", (payload) => controller.addTask(payload), true);
  handle("update-task", (payload) => controller.updateTask(payload), true);
  handle("get-task", (payload) => controller.getTask(String(payload?.id || "")));
  handle("cancel-task", (payload) => controller.cancelTask(String(payload?.id || "")));
  handle("delete-tasks", (payload) => controller.deleteTasks(payload?.ids, payload?.unsuccessfulOnly === true), true);
  handle("retry-task", async (payload) => {
    const revision = pauseRevision;
    const result = await controller.retryTask(String(payload?.id || ""), payload?.andStart === true);
    return payload?.andStart === true ? { ...result, ...(await start(revision)) } : result;
  }, true);
  handle("retry-skipped", async (payload) => {
    const revision = pauseRevision;
    const result = await controller.retrySkipped(String(payload?.id || ""), payload?.contactIds);
    return payload?.andStart === true ? { ...result, ...(await start(revision)) } : result;
  }, true);
  // 「这些人不再重试，开始自动回复」 does what it says: settle, then start (reply follows when touch is done).
  handle("settle-skipped", async (payload) => {
    const revision = pauseRevision;
    const settled = await controller.settleSkipped(String(payload?.id || ""));
    // The settlement is saved either way; if the program cannot start yet (another touch still needs
    // handling, no reply customers), say why instead of reporting the settlement as failed.
    try { return { ...settled, ...(await start(revision)) }; }
    catch (failure) {
      // Only the expected waits (another touch still to handle, nothing to run yet) are a saved
      // settlement with a reason; any other start failure is reported and logged as a failure.
      if (!/触达任务还没完成|没有待执行|没有.{0,8}(客户|任务|联系人)/u.test(String(failure?.message || ""))) throw failure;
      return { ...settled, ok: true, started: false, notice: failure.message };
    }
  }, true);
  handle("retry-all-and-start", async () => {
    const revision = pauseRevision;
    const result = await controller.retryAll(true);
    return { ...result, ...(await start(revision)) };
  }, true);
  handle("resolve-touch-unknown", (payload) => {
    const id = String(payload?.id || "");
    const resolution = String(payload?.resolution || "");
    if (String(payload?.clickedTaskId || "") !== id || String(payload?.clickedResolution || "") !== resolution) {
      throw new Error("点击的处理结果与提交内容不一致，请重新点击对应按钮。");
    }
    return controller.resolveTouchUnknown(id, resolution);
  }, true);
  handle("remove-recipient", (payload) => controller.removeRecipient(String(payload?.id || "")));
  // Contacts a touch found blocked or deleted: list them, take the confirmed ones out of the contact list, or put one back.
  const cleanup = () => require("./touch-cleanup.cjs").createTouchCleanup(options.activeTouchDir);
  handle("unreachable-list", () => cleanup().list());
  handle("touch-report", (payload) => options.touchReport
    ? options.touchReport.getReport({ taskId: String(payload?.taskId || ""), refreshDb: payload?.refreshDb !== false, runAi: false, windowDays: payload?.windowDays })
    : { ok: false, error: "触达报告服务暂不可用。" });
  handle("touch-report-analyze", (payload) => options.touchReport
    ? options.touchReport.getReport({ taskId: String(payload?.taskId || ""), refreshDb: true, runAi: true, windowDays: payload?.windowDays })
    : { ok: false, error: "触达报告服务暂不可用。" }, true);
  handle("auto-reply-report", async (payload) => {
    if (!options.moduleReports) return { ok: false, error: "自动回复效果报告服务暂不可用。" };
    const report = typeof options.moduleReports.getAutoReplyReportAsync === "function"
      ? await options.moduleReports.getAutoReplyReportAsync({ days: payload?.days })
      : options.moduleReports.getAutoReplyReport({ days: payload?.days });
    return { ok: true, report };
  });
  handle("moments-report", async (payload) => {
    if (!options.moduleReports) return { ok: false, error: "朋友圈效果报告服务暂不可用。" };
    const report = typeof options.moduleReports.getMomentsReportAsync === "function"
      ? await options.moduleReports.getMomentsReportAsync({ days: payload?.days })
      : options.moduleReports.getMomentsReport({ days: payload?.days });
    return { ok: true, report };
  });
  handle("remove-unreachable", (payload) => {
    const result = cleanup().remove(payload?.entries);
    if (payload?.deleteInWechat !== true) return result;
    // Also delete them in WeChat, in the background; 小玺 shows it and the list carries each result. Deleting is a
    // real WeChat write: main injects it only where real WeChat operations are shipped, with a live account check.
    const currentAccount = String(options.getAccount?.() || "");
    if (typeof options.deleteWechatContact !== "function" || typeof options.verifyLiveAccount !== "function" || !currentAccount) {
      return { ...cleanup().list(), removedNow: result.removedNow, wechatStarted: false, wechatReason: "wechat_delete_unavailable" };
    }
    if (cleanup().list().wechatRunning) return { ...cleanup().list(), removedNow: result.removedNow, wechatStarted: false, wechatReason: "wechat_delete_running" };
    const plan = cleanup().planWechatDelete(payload.entries, { currentAccount });
    // People left out before starting are recorded too, each reason once with how many (a friend of another logged-in
    // account is expected and not a fault).
    const left = new Map();
    for (const item of plan.skipped) if (item.reason !== "wechat_account_mismatch") left.set(item.reason, (left.get(item.reason) || 0) + 1);
    for (const [reason, people] of left) options.logger?.event?.("wechat_workflow", "contact_cleanup.person_failed", { stage: "plan", reason, status: "failed", people }, { level: "error", code: reason });
    if (!plan.wanted.length) return { ...cleanup().list(), removedNow: result.removedNow, wechatStarted: false, wechatReason: "nothing_to_delete", wechatSkipped: plan.skipped.length };
    cleanupRunning = true;
    parkSpriteForWechat(controller.status());
    showFloating().catch(() => undefined);
    syncSpaceHotkey(controller.status());
    // What 小玺 shows while the vision model looks at a delete step, and how many people it helped with.
    let lastProgress = null, aiHelped = 0, aiPerson = "";
    const AI_LOOKS = { member: "AI 看图找头像", card_more: "AI 看图找“…”", menu_item: "AI 看图找“删除联系人”", confirm: "AI 看图读确认框" };
    const showCleanup = (progress, step) => setExternalActivity("contactCleanup", progress.finished ? null : {
      title: "正在删除无效好友", step: step || (progress.current ? `删除 ${progress.current}` : "准备中"),
      done: progress.done, total: progress.total, pausable: true, spacePause: Boolean(spaceHotkey.ready?.()),
      ...(aiHelped ? { detail: `AI 帮忙看了 ${aiHelped} 位` } : {}) });
    const cleanupBatch = randomUUID();
    const run = cleanup().deleteInWechat(plan.wanted, {
      // The PP-OCRv4 line reader is up first, as for touch (5 s at most): deleting on a WeChat without a UI
      // Automation tree reads the card's 微信号 with it. Without it Windows' own reading is used.
      deleteContact: async (...args) => {
        try {
          const ready = require("./line-ocr-service.cjs").lineOcrService()?.ensure();
          if (ready) await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 5000).unref?.())]);
        } catch { /* optional */ }
        const [contact, deleteOptions = {}] = args;
        const eyes = options.wechatEyes && typeof options.wechatEyes.deleteStep === "function" ? options.wechatEyes : null;
        const readFriendState = typeof options.readCleanupFriendState === "function" ? async (deadline) => {
          const state = await options.readCleanupFriendState(contact);
          if (!state) return null;
          const timeout = deadline === undefined ? undefined : Math.floor(deadline - performance.now());
          if (timeout !== undefined && timeout <= 0) return null;
          const live = await options.verifyLiveAccount(currentAccount, timeout);
          return live?.ok === true ? state : null;
        } : undefined;
        return options.deleteWechatContact(contact, { ...deleteOptions, eyes, readFriendState, onAi: (kind) => {
          if (!lastProgress) return;
          if (aiPerson !== lastProgress.current) { aiPerson = lastProgress.current; aiHelped += 1; }
          showCleanup(lastProgress, `${AI_LOOKS[kind] || "AI 看图"}：${lastProgress.current || ""}`.slice(0, 40));
        } });
      },
      coordinator: options.coordinator,
      currentAccount,
      verifyLiveAccount: options.verifyLiveAccount,
      onVerification: (summary) => options.logger?.event?.("wechat_workflow", "contact_cleanup.symbol_confirm", summary, { trace: true, traceId: cleanupBatch, level: "info", code: "ok" }),
      onProgress: (progress) => {
        // WeChat itself could not be read: the run stopped at once (touch-cleanup.cjs WHOLE_RUN); 小玺 says so.
        if (progress.finished && progress.halted) say({ text: "微信里没能删好友", mood: "error",
          sub: progress.halted === "wechat_version_unsupported" ? "这个微信版本还不支持自动删除" : "没读到微信聊天主界面，打开微信后再删一次" });
        lastProgress = progress;
        showCleanup(progress);
      },
      // Each miss is logged (step and reason, no names) so a failure report shows where deleting stops.
      // A kind's count at the end of a run is information, not one more failure (it must not count twice toward repeats).
      onFailure: (failure) => options.logger?.event?.("wechat_workflow", failure.summary ? "contact_cleanup.summary" : failure.retrying ? "contact_cleanup.retry" : failure.degraded ? "contact_cleanup.id_check_degraded" : "contact_cleanup.person_failed", failure,
        { traceId: cleanupBatch, level: failure.summary ? "info" : failure.retrying && !failure.confirm_kind ? "warn" : "error",
          dedupeKey: failure.frame_code || (failure.confirm_kind ? `${cleanupBatch}:${failure.confirm_kind}:${failure.stage}` : ""), code: failure.reason || "contact_cleanup_failed" })
    });
    const ended = () => { cleanupRunning = false; broadcast(controller.status()); };
    run.then((summary) => {
      ended();
      if (summary?.deleted > 0) {
        reportFeatureOutcome(options.logger, {
          module: "touch_cleanup", taskKind: "cleanup", status: "succeeded",
          complete: !summary.halted && summary.done === summary.total,
          done: summary.deleted, total: summary.total, traceId: cleanupBatch
        });
      }
    }, (failure) => {
      ended();
      options.logger?.event?.("wechat_workflow", "contact_cleanup.failed", { error: failure }, { level: "warn", code: "contact_cleanup_failed" });
    });
    return { ...cleanup().list(), removedNow: result.removedNow, wechatStarted: true, wechatSkipped: plan.skipped.length };
  }, true);
  handle("stop-unreachable-delete", () => {
    const result = cleanup().stopWechatDelete();
    if (result.stopping) say({ text: "收到！删完这一个就停", sub: "没删的人还在已移除名单里，可以再删" });
    broadcast(controller.status());
    return result;
  });
  handle("restore-unreachable", (payload) => cleanup().restore(payload?.entry), true);
  handle("add-recipients", (payload) => controller.addRecipients(payload?.contactIds), true);
  handle("set-reply-enabled", (payload) => controller.setReplyEnabled(payload?.enabled));
  handle("show-main", showMain);
  handle("show-floating", showProgress);

  function showProgress() {
    if (disposed) throw new Error("程序正在退出。");
    if (openProgressPending) return openProgressPending;
    if (!active() || safeSpritePosition() || compactSpritePosition()) {
      return showFloating().then((result) => {
        if (spriteDock && !spriteSuppressed) dockSprite(null);
        return result;
      });
    }
    if (contactSync?.running) throw new Error("正在同步微信联系人，完成后可查看详情。");
    if (cleanupRunning) throw new Error("正在清理无效好友，完成后可查看详情。");
    openProgressPending = (async () => {
      await pauseRun("view_progress");
      if (disposed || active()) throw new Error("微信仍在使用中，请稍后再查看进度。");
      return showMain({ view: "tasks" });
    })().finally(() => { openProgressPending = null; });
    return openProgressPending;
  }

  function clearTaskbarProgress() {
    if (!progressTrayState) return;
    progressTrayState = "";
    progressTrayRetryAt = 0;
    progressTray?.destroy();
    progressTray = null;
    const target = main();
    if (target && !target.isDestroyed()) target.setProgressBar?.(-1);
  }

  function updateTaskbarProgress(state) {
    if (!spriteSuppressed) { clearTaskbarProgress(); return; }
    const sync = state.contactSync?.running;
    const task = state.tasks.find((item) => item.id === (state.currentTaskId || state.waitingTaskId));
    const cleanupActivity = state.external.find((item) => item.kind === "contactCleanup");
    const progress = cleanupActivity || task?.progress;
    const total = Number(progress?.total) || 0, done = Math.min(total, Math.max(0, Number(progress?.done) || 0));
    const waiting = Boolean(pausePending || openProgressPending || state.phase === "pausing");
    const title = waiting ? "正在等待当前操作结束" : sync ? "正在同步微信联系人"
      : cleanupRunning ? "正在清理无效好友" : "微信拓客运行中";
    const key = JSON.stringify([title, done, total]);
    if (key === progressTrayState && (!progressTrayRetryAt || Date.now() < progressTrayRetryAt)) return;
    progressTrayState = key;
    const target = main();
    if (target && !target.isDestroyed()) target.setProgressBar?.(total > 0 ? done / total : 2);
    if (!Tray || !Menu?.buildFromTemplate) return;
    try {
      if (!progressTray) {
        progressTray = new Tray(path.join(path.dirname(options.rendererPath), "app-icon.ico"));
        progressTray.on?.("click", () => {
          if (!active()) { showMain({ view: "tasks" }); return; }
          if (cleanupRunning) {
            cleanup().stopWechatDelete();
            say({ text: "收到！删完这一个就停", sub: "没删的人还在已移除名单里，可以再删" });
            broadcast(controller.status());
            return;
          }
          void Promise.resolve().then(showProgress).catch((failure) => {
            progressTray?.setToolTip(failure.message || "暂时无法打开任务进度");
          });
        });
      }
      progressTray.setToolTip(`${title}${total > 0 ? ` ${done}/${total}` : ""}`);
      progressTray.setContextMenu(Menu.buildFromTemplate([
        { label: `${title}${total > 0 ? ` · ${done}/${total}` : ""}`, enabled: false },
        { label: sync ? "完成后可查看详情" : cleanupRunning ? "暂停清理无效好友" : "暂停并查看进度", enabled: !sync && !waiting, click: () => {
          if (cleanupRunning) {
            cleanup().stopWechatDelete();
            say({ text: "收到！删完这一个就停", sub: "没删的人还在已移除名单里，可以再删" });
            broadcast(controller.status());
            return;
          }
          void Promise.resolve().then(showProgress).catch((failure) => {
            progressTray?.setToolTip(failure.message || "暂时无法打开任务进度");
          });
        } }
      ]));
      progressTrayRetryAt = 0;
    } catch (failure) {
      progressTrayRetryAt = Date.now() + 3000;
      options.logger?.event?.("wechat_workflow", "progress.tray_unavailable", { error: failure }, { level: "warn" });
    }
  }

  // Every feature reports what it is doing here, so 小玺 shows it (user decision 2026-10-30).
  function setExternalActivity(kind, activity) {
    if (disposed) return;
    const before = JSON.stringify(external.get(kind) ?? null), next = activity ? { kind, ...activity } : null;
    if (before === JSON.stringify(next)) return; // Polled every few seconds; only real changes reach the windows.
    if (next) external.set(kind, next); else external.delete(kind);
    broadcast(controller.status());
  }
  // One thing 小玺 says once: a finished video, a failed job.
  function say(line) {
    if (disposed || !floatingWindow || floatingWindow.isDestroyed()) return;
    floatingWindow.webContents.send("wechat-workflow:sprite-say", { text: String(line?.text || "").slice(0, 60), sub: String(line?.sub || "").slice(0, 80), mood: ["done", "error"].includes(line?.mood) ? line.mood : "" });
  }
  // Shown on its own when work starts, unless the customer hid it for this session from its right-click menu.
  const showSprite = () => spriteHidden ? Promise.resolve() : showFloating({ keepMain: true }).catch(() => { /* The app works without 小玺. */ });

  // 小玺's own window: the bubble and 小玺 take clicks; dragging moves the window and the place is kept.
  const fromSprite = (event) => floatingWindow && !floatingWindow.isDestroyed() && event.sender === floatingWindow.webContents;
  function readSpritePlace() {
    try { return options.spritePlaceFile ? JSON.parse(fs.readFileSync(options.spritePlaceFile, "utf8")) : null; } catch { return null; }
  }
  // Every move also states the size. On a scaled screen (125%, 150%) Windows rounds a moved window bigger each
  // time, so after a few drops the window had grown and 小玺, drawn at its bottom, sank below the screen
  // (customer PC 2026-11-09; reproduced at 125%: 260 -> 311 -> 359 -> 405 px tall).
  function placeSprite(x, y) {
    const size = spriteSize();
    floatingWindow.setBounds({ x: Math.round(x), y: Math.round(y), width: size.width, height: size.height });
  }
  const spriteDisplay = (x, y) => screen.getDisplayNearestPoint?.({ x: Math.round(x + SPRITE_WINDOW.width / 2), y: Math.round(y) }) || screen.getPrimaryDisplay();
  // The screen 小玺 itself is on (the window reaches off the side while tucked, so its middle can sit on a neighbour).
  const petDisplay = (x, y, side = spriteDock) => {
    const pet = spriteStrip && spriteStripSize ? { left: x, right: x + spriteStripSize.width }
      : spriteCompact ? { left: x, right: x + SPRITE_COMPACT.width } : spritePetSpan(x, side);
    const height = spriteStrip && spriteStripSize ? spriteStripSize.height : SPRITE_WINDOW.height;
    return screen.getDisplayNearestPoint?.({ x: Math.round((pet.left + pet.right) / 2), y: Math.round(y + height / 2) }) || screen.getPrimaryDisplay();
  };
  const saveSpritePlace = (x) => {
    if (!options.spritePlaceFile) return;
    try { fs.writeFileSync(options.spritePlaceFile, JSON.stringify({ x: Math.round(x), ...(spriteDock ? { dock: spriteDock } : {}) })); } catch { /* The place is a convenience. */ }
  };
  // Customer feedback 2026-11-12「悬浮宠物碍事，需要可以鼠标右键隐藏退出，以及靠近左右侧贴边隐藏」:
  // dropped against a side of the screen, or sent there from the right-click menu, 小玺 tucks in and only a
  // strip shows; the pointer on it brings it out, and it slides back a moment after the pointer has left it.
  let spriteSlide = null, spritePeekTimer = null, spriteRevealed = false;
  function slideSprite(toX) {
    clearInterval(spriteSlide);
    if (!floatingWindow || floatingWindow.isDestroyed()) return;
    const [fromX, y] = floatingWindow.getPosition(), started = Date.now();
    spriteSlide = setInterval(() => {
      if (!floatingWindow || floatingWindow.isDestroyed()) { clearInterval(spriteSlide); return; }
      const t = Math.min(1, (Date.now() - started) / 220), eased = 1 - (1 - t) ** 3;
      placeSprite(Math.round(fromX + (toX - fromX) * eased), y);
      if (t >= 1) clearInterval(spriteSlide);
    }, 16);
    spriteSlide.unref?.();
  }
  // compact: only during a WeChat task on a small screen; strip: top thin bar on screens narrower than ~1278 px.
  const dockState = () => ({ side: spriteDock, revealed: Boolean(spriteDock && spriteRevealed), ...(spriteCompact ? { compact: true } : {}), ...(spriteStrip ? { strip: true } : {}) });
  function tellDock() {
    if (floatingWindow && !floatingWindow.isDestroyed()) floatingWindow.webContents.send("wechat-workflow:sprite-dock", dockState());
  }
  // Tucked on the left the window's layout is mirrored; moving the window by the same amount keeps 小玺 in place.
  function setDockSide(side) {
    const [x, y] = floatingWindow.getPosition(), shift = (side === "left") - (spriteDock === "left");
    spriteDock = side; spriteRevealed = false;
    if (shift) placeSprite(x + shift * SPRITE_PET_LEFT, y);
    tellDock();
  }
  // A side with another screen right next to it is no edge: 小玺 just crosses over there.
  function edgeIsFree(area, side, y) {
    const probe = { x: side === "left" ? area.x - 8 : area.x + area.width + 8, y: Math.round(Math.min(area.y + area.height - 1, Math.max(area.y, y))) };
    return !(screen.getAllDisplays?.() || []).some((display) => {
      const b = display.bounds || display.workArea;
      return b && probe.x >= b.x && probe.x < b.x + b.width && probe.y >= b.y && probe.y < b.y + b.height;
    });
  }
  function dockSprite(side) {
    if (!floatingWindow || floatingWindow.isDestroyed()) return;
    stopSpriteWalk(); clearTimeout(spritePeekTimer);
    const from = spriteDock;
    setDockSide(side);
    const [x, y] = floatingWindow.getPosition(), display = petDisplay(x, y, side), area = display.workArea;
    // Coming out from the left it stands at the left edge of the screen, from the right at its usual place.
    const toX = side ? spriteDockX(area, side) : from === "left" ? area.x : spriteDockX(area, "right", true);
    placeSprite(x, spriteGround(display));
    if (active() && !side) {
      clearInterval(spriteSlide);
      placeSprite(toX, spriteGround(display));
    } else slideSprite(toX);
    saveSpritePlace(toX);
  }
  function peekSprite(out) {
    if (!spriteDock || spriteDrag || !floatingWindow || floatingWindow.isDestroyed()) return;
    if (out && (spriteSuppressed || spriteYieldsToWechat())) return;
    clearTimeout(spritePeekTimer);
    const move = (revealed) => {
      const [x, y] = floatingWindow.getPosition();
      spriteRevealed = revealed;
      slideSprite(spriteDockX(petDisplay(x, y).workArea, spriteDock, revealed));
      tellDock();
    };
    if (out) { if (!spriteRevealed) move(true); return; }
    // Slide back only once the pointer is really off 小玺: leaning out moves it under a still pointer, and a
    // pointer resting on the screen edge must not set it going in and out.
    const later = () => {
      spritePeekTimer = setTimeout(() => {
        if (!spriteDock || !floatingWindow || floatingWindow.isDestroyed()) return;
        const [x, y] = floatingWindow.getPosition(), pet = spritePetSpan(x, spriteDock), point = screen.getCursorScreenPoint?.();
        if (point && point.x >= pet.left - 8 && point.x <= pet.right + 8 && point.y >= y && point.y <= y + SPRITE_WINDOW.height) { later(); return; }
        move(false);
      }, 1200);
      spritePeekTimer.unref?.();
    };
    later();
  }
  function hideSprite() {
    if (!floatingWindow || floatingWindow.isDestroyed()) return;
    spriteHidden = true;
    stopSpriteWalk();
    floatingWindow.hide();
    // Something must stay on screen, but never the main window over WeChat while a WeChat task drives it.
    if (!active()) showMain();
  }
  ipcMain.on?.("wechat-workflow:sprite-peek", (event, out) => { if (fromSprite(event)) peekSprite(out === true); });
  // The page asks once it has loaded: a 小玺 restored into its hiding place knows it is tucked from the start.
  ipcMain.handle?.("wechat-workflow:sprite-dock-state", (event) => fromSprite(event) ? dockState() : { side: null, revealed: false });
  ipcMain.on?.("wechat-workflow:sprite-menu", (event) => {
    if (!fromSprite(event) || !Menu?.buildFromTemplate) return;
    const [x, y] = floatingWindow.getPosition(), area = petDisplay(x, y).workArea, pet = spritePetSpan(x, spriteDock);
    const nearLeft = (pet.left + pet.right) / 2 < area.x + area.width / 2;
    Menu.buildFromTemplate([
      { label: "回到软件", click: () => showMain() },
      { type: "separator" },
      spriteDock
        ? { label: "从边上出来", click: () => dockSprite(null) }
        : { label: nearLeft ? "藏到左边" : "藏到右边", enabled: !active(), click: () => { if (!active()) dockSprite(nearLeft ? "left" : "right"); } },
      { label: "先隐藏小玺（重新打开软件会再出来）", click: hideSprite }
    ]).popup({ window: floatingWindow });
  });
  // The pet watches the pointer anywhere on screen; only changes are sent, four times a second at most.
  // 省电 (2026-11-19): on a computer with four cores or fewer, or 8 GB memory or less, it does not follow the pointer.
  let spriteCursorTimer = null, spriteCursorLast = "";
  const lowPowerComputer = (require("node:os").cpus()?.length || 8) <= 4 || require("node:os").totalmem() <= 8.5 * 1024 ** 3;
  // During a WeChat task 小玺 never takes the pointer inside the place WeChat is put for automation (the
  // work area's top-left WECHAT_AUTOMATION_AREA). On a 225% laptop WeChat filled the screen and 小玺 stood
  // on its input box: the automation's click there left the pointer on 小玺's bubble, 小玺 took the
  // mouse, and every next contact found the input point "not WeChat's" (5a711219 and 11 more PCs,
  // message_input_target_not_owned, 217 in a row on one). It still shows; clicks go through to WeChat.
  const spriteYieldsToWechat = () => {
    if (!active() || !screen.getCursorScreenPoint) return false;
    return insideWechatAutomationArea(screen.getCursorScreenPoint(), screen.getAllDisplays?.() || [screen.getPrimaryDisplay()], WECHAT_AUTOMATION_AREA);
  };
  function revealSpriteWindow() {
    if (typeof floatingWindow.showInactive === "function") floatingWindow.showInactive();
    else floatingWindow.show();
  }

  const displays = () => screen.getAllDisplays?.() || [screen.getPrimaryDisplay()];
  const spritePositionIsSafe = (position) => displays().some((display) => spriteFitsOutsideWechat(position, display, WECHAT_AUTOMATION_AREA));

  function safeSpritePosition() {
    const [x, y] = floatingWindow && !floatingWindow.isDestroyed() ? floatingWindow.getPosition() : [0, 0];
    const display = petDisplay(x, y), area = display.workArea;
    const anchor = spriteDock ? { x: spriteDockX(area, spriteDock, true), y: spriteGround(display) } : { x, y };
    const all = displays();
    return spriteSafePosition([display, ...all.filter((other) => other !== display && (display.id == null || other.id !== display.id))], WECHAT_AUTOMATION_AREA, anchor);
  }
  // The screen 小玺 is on first, then the others.
  function compactSpritePosition() {
    const [x, y] = floatingWindow && !floatingWindow.isDestroyed() ? floatingWindow.getPosition() : [0, 0];
    const display = petDisplay(x, y), all = displays();
    return spriteCompactPosition([display, ...all.filter((other) => other !== display && (display.id == null || other.id !== display.id))], WECHAT_AUTOMATION_AREA);
  }
  function stripSpriteBounds() {
    const [x, y] = floatingWindow && !floatingWindow.isDestroyed() ? floatingWindow.getPosition() : [0, 0];
    const display = petDisplay(x, y), all = displays();
    return spriteStripBounds([display, ...all.filter((other) => other !== display && (display.id == null || other.id !== display.id))]);
  }

  // A click-through window still obscures pixels used by WeChat image recognition. Reserve the stable
  // WeChat viewport on each display so a change of monitor cannot put 小玺 over the send button.
  function parkSpriteForWechat(state) {
    if (!floatingWindow || floatingWindow.isDestroyed()) return;
    const inUse = active(state);
    if (!inUse && !spriteParked) return;
    const wasSuppressed = spriteSuppressed;
    const wasStrip = spriteStrip;
    if (inUse) {
      const [x, y] = floatingWindow.getPosition();
      const display = petDisplay(x, y);
      // Already standing alone at the corner or top strip: only a new screen layout changes tier.
      const safe = spriteCompact || spriteStrip ? null : safeSpritePosition();
      const roomy = spriteCompact || spriteStrip ? spriteSafePosition(displays(), WECHAT_AUTOMATION_AREA, spritePosition(display)) : safe;
      const compact = roomy ? null : compactSpritePosition();
      const strip = roomy || compact ? null : stripSpriteBounds();
      if (spriteCompact && compact?.x === x && compact?.y === y) return;
      if (spriteStrip && strip && spriteStripSize && strip.x === x && strip.y === y
        && strip.width === spriteStripSize.width && strip.height === spriteStripSize.height
        && (floatingWindow.isVisible?.() ?? true)) return;
      if (!spriteCompact && !spriteStrip) {
        const same = spriteDock ? safe?.x === spriteDockX(display.workArea, spriteDock, true) && safe?.y === spriteGround(display)
          : safe?.x === x && safe?.y === y;
        if (same && !wasSuppressed && !displays().some((other) => spriteOverlapsWechat({ x, y }, other, WECHAT_AUTOMATION_AREA))) return;
      }
      spriteParked ||= { x, y, dock: spriteDock, displayId: display.id };
      stopSpriteWalk(); clearTimeout(spritePeekTimer); clearInterval(spriteSlide);
      const to = roomy || compact;
      if (to) {
        spriteSuppressed = false; spriteDock = null; spriteRevealed = false;
        spriteCompact = Boolean(compact); spriteStrip = false; spriteStripSize = null;
        setSpriteCaptureProtection(false);
        if (spriteYieldForced && !spriteYieldsToWechat()) {
          floatingWindow.setIgnoreMouseEvents?.(!spriteWantsInteractive, { forward: true });
          spriteYieldForced = false;
        }
        placeSprite(to.x, to.y); tellDock();
        if ((wasSuppressed || !(floatingWindow.isVisible?.() ?? true)) && !spriteHidden) revealSpriteWindow();
      } else if (strip) {
        spriteSuppressed = true; spriteDock = null; spriteRevealed = false;
        spriteCompact = false; spriteStrip = true; spriteStripSize = { width: strip.width, height: strip.height };
        setSpriteCaptureProtection(true);
        floatingWindow.setIgnoreMouseEvents?.(true, { forward: true });
        spriteYieldForced = true;
        placeSprite(strip.x, strip.y); tellDock();
        if (!spriteHidden && !(floatingWindow.isVisible?.() ?? false)) revealSpriteWindow();
      } else {
        spriteSuppressed = true; spriteCompact = false; spriteStrip = false; spriteStripSize = null;
        setSpriteCaptureProtection(false);
        if (!wasSuppressed || wasStrip) floatingWindow.hide();
        return;
      }
    } else if (spriteParked) {
      const back = spriteParked;
      spriteCompact = false; spriteStrip = false; spriteStripSize = null;
      const display = displays().find((item) => back.displayId != null && item.id === back.displayId) || petDisplay(back.x, back.y, back.dock);
      spriteParked = null; spriteSuppressed = false; spriteDock = back.dock; spriteRevealed = false;
      setSpriteCaptureProtection(false);
      floatingWindow.setIgnoreMouseEvents?.(!spriteWantsInteractive, { forward: true });
      spriteYieldForced = false;
      clearTimeout(spritePeekTimer); clearInterval(spriteSlide);
      const restored = spritePosition(display, back);
      placeSprite(restored.x, restored.y); tellDock();
      if ((wasSuppressed || wasStrip || !(floatingWindow.isVisible?.() ?? true)) && !spriteHidden) revealSpriteWindow();
    }
  }
  let spriteYieldTimer = null;
  function startSpriteYield() {
    clearInterval(spriteYieldTimer);
    spriteYieldTimer = setInterval(() => {
      if (!floatingWindow || floatingWindow.isDestroyed()) { clearInterval(spriteYieldTimer); spriteYieldTimer = null; return; }
      if (spriteStrip || spriteYieldsToWechat()) { floatingWindow.setIgnoreMouseEvents?.(true, { forward: true }); spriteYieldForced = true; }
      else if (spriteYieldForced) { floatingWindow.setIgnoreMouseEvents?.(!spriteWantsInteractive, { forward: true }); spriteYieldForced = false; }
      const before = `${spriteSuppressed}:${spriteCompact}:${spriteStrip}`;
      const snap = typeof controller.controlSnapshot === "function" ? controller.controlSnapshot() : controller.status();
      parkSpriteForWechat(snap);
      if (before !== `${spriteSuppressed}:${spriteCompact}:${spriteStrip}`) broadcast(controller.status());
    }, 200);
    spriteYieldTimer.unref?.();
  }
  function startSpriteCursor() {
    startSpriteYield();
    clearInterval(spriteCursorTimer);
    if (lowPowerComputer) return;
    spriteCursorTimer = setInterval(() => {
      if (spriteStrip || !floatingWindow || floatingWindow.isDestroyed() || !floatingWindow.isVisible?.() || !screen.getCursorScreenPoint) return;
      const point = screen.getCursorScreenPoint(), key = `${point.x},${point.y}`;
      if (key === spriteCursorLast) return;
      spriteCursorLast = key;
      const [x, y] = floatingWindow.getPosition();
      floatingWindow.webContents.send("wechat-workflow:sprite-cursor", { x: point.x - x, y: point.y - y });
    }, 250);
    spriteCursorTimer.unref?.();
  }
  // Walking moves the window a little at a time. It never walks during a WeChat task or a contact sync.
  let spriteWalk = null;
  function stopSpriteWalk() {
    if (!spriteWalk) return;
    const walk = spriteWalk; spriteWalk = null;
    clearInterval(walk.timer);
    if (walk.moved && floatingWindow && !floatingWindow.isDestroyed()) saveSpritePlace(floatingWindow.getPosition()[0]);
    walk.resolve({ moved: Math.round(walk.moved) });
  }
  ipcMain.handle?.("wechat-workflow:sprite-walk", (event, dx) => {
    if (!fromSprite(event) || spriteDrag || spriteDock || active() || !Number.isFinite(dx)) return { moved: 0 };
    stopSpriteWalk();
    const [startX, startY] = floatingWindow.getPosition(), display = spriteDisplay(startX, startY), y = spriteGround(display);
    const range = spriteWalkRange(display.workArea, startX), goal = Math.min(range.max, Math.max(range.min, startX + Math.max(-300, Math.min(300, dx))));
    if (Math.abs(goal - startX) < 4) return { moved: 0 };
    return new Promise((resolve) => {
      const direction = Math.sign(goal - startX), started = Date.now(), walk = { moved: 0, resolve, timer: null };
      spriteWalk = walk;
      walk.timer = setInterval(() => {
        if (!floatingWindow || floatingWindow.isDestroyed() || active()) { stopSpriteWalk(); return; }
        const x = startX + direction * Math.min(Math.abs(goal - startX), (Date.now() - started) * .06);
        placeSprite(Math.round(x), y);
        walk.moved = Math.abs(x - startX);
        if (walk.moved >= Math.abs(goal - startX)) stopSpriteWalk();
      }, 33);
    });
  });
  // The taskbar appears, moves or changes size, or a screen goes away: 小玺 goes back to where it can be seen.
  function regroundSprite() {
    if (disposed || !floatingWindow || floatingWindow.isDestroyed() || spriteDrag || spriteFall) return;
    if (active()) { broadcast(controller.status()); return; }
    stopSpriteWalk();
    const [x, y] = floatingWindow.getPosition();
    if (spriteDock) {
      const display = petDisplay(x, y);
      spriteRevealed = false;
      placeSprite(spriteDockX(display.workArea, spriteDock), spriteGround(display)); tellDock(); return;
    }
    const display = spriteDisplay(x, y), area = display.workArea;
    const right = area.x + area.width - SPRITE_WINDOW.width - SPRITE_WINDOW.rightGap;
    placeSprite(Math.round(Math.min(right, Math.max(area.x, x))), spriteGround(display));
  }
  const spriteDisplayEvents = ["display-metrics-changed", "display-added", "display-removed"];
  for (const event of spriteDisplayEvents) screen.on?.(event, regroundSprite);
  ipcMain.on?.("wechat-workflow:sprite-walk-stop", (event) => { if (fromSprite(event)) stopSpriteWalk(); });
  ipcMain.on?.("wechat-workflow:sprite-interactive", (event, interactive) => {
    if (!fromSprite(event)) return;
    spriteWantsInteractive = interactive === true;
    floatingWindow.setIgnoreMouseEvents?.(spriteStrip || !spriteWantsInteractive || spriteYieldsToWechat(), { forward: true });
  });
  // While 小玺 is held, the window follows the pointer from here (a relayed move fell behind a quick
  // drag and lost it, 2026-10-30). Letting go without moving is a click.
  let spriteDrag = null, spriteFall = null;
  ipcMain.on?.("wechat-workflow:sprite-drag-start", (event) => {
    if (!fromSprite(event) || spriteStrip) return;
    clearInterval(spriteDrag?.timer);
    stopSpriteWalk();
    clearTimeout(spritePeekTimer);
    // Caught in mid-air: the fall ends here, and letting go again must drop it from where it is held.
    const caught = Boolean(spriteFall);
    if (spriteFall) { const fall = spriteFall; spriteFall = null; clearInterval(fall.timer); fall.resolve({ moved: true, impact: 0, caught: true }); }
    if (floatingWindow.isMaximized?.()) floatingWindow.unmaximize();
    const cursor = screen.getCursorScreenPoint(), [x, y] = floatingWindow.getPosition();
    const drag = { dx: cursor.x - x, dy: cursor.y - y, from: cursor, moved: caught, started: Date.now(), last: cursor, lastAt: Date.now(), lastSent: 0, vx: 0, vy: 0 };
    drag.timer = setInterval(() => {
      if (!floatingWindow || floatingWindow.isDestroyed() || Date.now() - drag.started > 60000) { clearInterval(drag.timer); return; }
      const point = screen.getCursorScreenPoint();
      if (!drag.moved && Math.hypot(point.x - drag.from.x, point.y - drag.from.y) < 4) return;
      const undockOffset = !drag.moved && spriteDock === "left" ? SPRITE_PET_LEFT : 0;
      let position = { x: Math.round(point.x - drag.dx - undockOffset), y: Math.round(point.y - drag.dy) };
      if (active()) {
        if (spriteSuppressed) return;
        if (!spritePositionIsSafe(position)) {
          const pullingIn = spriteDock === "left" ? point.x > drag.from.x : point.x < drag.from.x;
          if (drag.moved || !spriteDock || !pullingIn) return;
          position = safeSpritePosition();
          if (!position) return;
        }
      }
      if (!drag.moved && spriteDock) {
        // Pulled out of its hiding place (a press without moving, such as a double-click, leaves it tucked).
        clearInterval(spriteSlide);
        setDockSide(null);
        drag.dx = point.x - position.x;
        drag.dy = point.y - position.y;
      }
      drag.moved = true;
      placeSprite(position.x, position.y);
      const now = Date.now(), elapsed = Math.max(1, now - drag.lastAt);
      drag.vx = drag.vx * .6 + (point.x - drag.last.x) / elapsed * 400; drag.vy = drag.vy * .6 + (point.y - drag.last.y) / elapsed * 400;
      drag.last = point; drag.lastAt = now;
      if (now - drag.lastSent >= 33) { drag.lastSent = now; floatingWindow.webContents.send("wechat-workflow:sprite-drag", { vx: Math.round(drag.vx), vy: Math.round(drag.vy) }); }
    }, 16);
    drag.timer.unref?.();
    spriteDrag = drag;
  });
  ipcMain.handle?.("wechat-workflow:sprite-drag-end", (event) => {
    if (!fromSprite(event) || !spriteDrag) return { moved: false };
    const drag = spriteDrag; spriteDrag = null;
    clearInterval(drag.timer);
    if (!drag.moved || floatingWindow.isMaximized?.()) return { moved: false };
    if (active()) {
      const [x, y] = floatingWindow.getPosition(), display = petDisplay(x, y, null);
      const safe = spriteSafePosition([display], WECHAT_AUTOMATION_AREA, { x, y: spriteGround(display) });
      if (safe && !spriteSuppressed) {
        spriteParked = null;
        placeSprite(safe.x, safe.y); saveSpritePlace(safe.x);
      }
      return { moved: true, impact: 0 };
    }
    spriteParked = null; // A manual drop replaces the previous place.
    // Tuck only when pushed against the edge, even if a drag back in still leaves some overhang.
    {
      const [releaseX, releaseY] = floatingWindow.getPosition(), area = petDisplay(releaseX, releaseY, null).workArea;
      const side = spriteDockSide(area, releaseX, drag.from.x, screen.getCursorScreenPoint().x);
      if (side && edgeIsFree(area, side, releaseY + SPRITE_WINDOW.height / 2)) { dockSprite(side); return { moved: true, impact: 0, docked: side }; }
    }
    // Let go anywhere else and it falls to the bottom of that screen, carried along by how it was thrown.
    return new Promise((resolve) => {
      const [startX, startY] = floatingWindow.getPosition(), display = spriteDisplay(startX, startY), area = display.workArea, ground = spriteGround(display);
      const left = area.x, right = area.x + area.width - SPRITE_WINDOW.width - SPRITE_WINDOW.rightGap;
      let x = Math.min(right, Math.max(left, startX)), y = startY, vx = Math.max(-900, Math.min(900, Date.now() - drag.lastAt < 120 ? drag.vx : 0)), vy = Math.max(-700, Math.min(1200, Date.now() - drag.lastAt < 120 ? drag.vy : 0)), last = Date.now();
      const started = last;
      const finish = (impact) => {
        clearInterval(timer); spriteFall = null;
        if (floatingWindow && !floatingWindow.isDestroyed()) { placeSprite(Math.round(x), ground); saveSpritePlace(x); }
        resolve({ moved: true, impact: Math.round(Math.max(0, impact)) });
      };
      const timer = setInterval(() => {
        if (!floatingWindow || floatingWindow.isDestroyed()) { clearInterval(timer); spriteFall = null; resolve({ moved: true, impact: 0 }); return; }
        if (active()) { clearInterval(timer); spriteFall = null; resolve({ moved: true, impact: 0 }); return; }
        const now = Date.now(), dt = Math.min(.04, (now - last) / 1000); last = now;
        vy += 2400 * dt; y += vy * dt; x += vx * dt;
        if (x < left || x > right) { x = Math.min(right, Math.max(left, x)); vx = -vx * .55; }
        if (y >= ground || now - started > 3000) { finish(vy); return; }
        placeSprite(Math.round(x), Math.round(Math.max(area.y - 40, y)));
      }, 16);
      spriteFall = { timer, resolve };
    });
  });
  return {
    ...controller,
    // Held back until then: an update installed meanwhile restarts the app and the paused run is forgotten.
    idleResumePending, checkIdleResume,
    // A paused run they can still continue, 小玺 shown or not: until nobody has been there for an hour.
    pausedRunWaiting: () => idleResumePending() || Boolean(controller.status().pauseNotice) && (typeof options.idleSeconds === "function" ? personIdleSeconds() : 0) < 3600,
    // 小玺 only standing there does not count as using the software; with a task it does.
    isIdleSprite(window) {
      if (!window || window !== floatingWindow) return false;
      const state = controller.status();
      return !active(state) && !state.currentTaskId && external.size === 0;
    },
    start: () => start(), pause: pauseRun, showFloating, runContactSync, setExternalActivity, say, showSprite,
    dispose: async () => {
      disposed = true;
      clearInterval(idleTimer);
      spaceHotkey.stop();
      for (const event of spriteDisplayEvents) screen.removeListener?.(event, regroundSprite);
      clearInterval(progressTimer); progressTimer = null;
      clearInterval(spriteYieldTimer);
      clearTaskbarProgress();
      await controller.dispose(); floatingWindow?.destroy(); floatingWindow = null;
    }
  };
}

module.exports = { registerWechatWorkflowIpc };
