const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { findBrowser, launchBrowser } = require("./social-browser.cjs");
const { pageFor, sleep } = require("./social-page.cjs");
const { captureResponses } = require("./social-capture.cjs");
const drivers = require("./social-acquire-drivers.cjs");
const { collectSocialPageProbe } = require("./social-page-probe.cjs");

async function capturePageFailure(page, { platform = "", step = "", code = "" } = {}) {
  const result = { pageUrl: "", screenshot: "" };
  if (!page) return result;
  const look = (async () => {
    if (typeof page.url === "function") result.pageUrl = String(await page.url().catch(() => "")).replace(/[?#].*$/, "");
    if (typeof page.send === "function") result.screenshot = (await page.send("Page.captureScreenshot", { format: "png" }).catch(() => null))?.data || "";
    const domProbe = await collectSocialPageProbe(page, { module: "social_acquisition", platform, step, code });
    if (domProbe) result.domProbe = domProbe;
  })().catch(() => { /* A closed or hung page leaves the report without a picture. */ });
  let timer;
  await Promise.race([look, new Promise((resolve) => { timer = setTimeout(resolve, 8000); timer.unref?.(); })]);
  clearTimeout(timer);
  return result;
}

const fail = (code, message) => Object.assign(new Error(message), { code });
const userMessage = (error, fallback) => /^(ACQUIRE|SOCIAL)_/.test(String(error?.code || "")) ? error.message : fallback;
const CAPTCHA = /验证码|滑块|拖动|安全验证|安全检测|形状相同|完成验证/;
// A shown verification iframe or popup; page text alone can mention 滑块 in a caption.
const CAPTCHA_PROBE = `(() => { const shown = (el) => el.getClientRects().length > 0;
  return [...document.querySelectorAll("iframe")].some((frame) => /captcha|verify/i.test(frame.src) && shown(frame))
    || [...document.querySelectorAll('[class*="captcha" i],[id*="captcha" i],[class*="verify-" i]')].some(shown); })()`;
const words = (value, max, limit) => [...new Set((Array.isArray(value) ? value : String(value || "").split(/[\n,，、\s]+/)).map((item) => String(item).trim().slice(0, max)).filter(Boolean))].slice(0, limit);
const KINDS = ["like", "follow"];
// Per account per day. The defaults stay well under what a person would do by hand.
const DEFAULT_CAPS = { like: 60, follow: 30 }, MAX_CAPS = { like: 200, follow: 100 };
const ACTION_NAMES = { like: "点赞", follow: "关注" };
const KEEP = { collect: "找到的线索都保留了", comment: "已发的留言都有记录", actions: "做过的都有记录" };
// Pages of comments read per video: enough to reach real questions, without reading a whole hot video.
const COMMENT_PAGES = 5;
const dayOf = (ms) => { const date = new Date(ms); return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`; };
const nextMidnight = (ms) => { const date = new Date(ms); date.setHours(24, 0, 0, 0); return date.toISOString(); };

// Finds people whose comments on keyword-matched videos show buying intent, and, when the
// user asks, likes their comment or follows them. Comments under peer videos were tried on
// 2026-10-26 and taken out: the platform hid them as advertising and the account risk is high. Every
// outward action is recorded before it is clicked; one the platform does not confirm stays
// "unknown" and is never redone automatically. Platform verification is left to the user,
// and an account the platform says is too busy rests until the next day.
function createSocialAcquisition({ dataDir, accounts, launch = launchBrowser, executable = findBrowser(), driverFor = drivers.acquireDriverFor, capture: makeCapture = captureResponses, makePage = pageFor,
  onChange = () => {}, onFailure = () => {}, onSuccess = () => {}, now = () => Date.now(), timing = {}, random = Math.random }) {
  // Every action or run that ends failed or unknown goes to the failure report (codes only, no names), like 一键分发.
  const report = (failure) => { try { onFailure(failure); } catch { /* Diagnostics never change the run. */ } };
  // Timestamps and "today" usage must read the same clock, or daily caps drift.
  const stamp = () => new Date(now()).toISOString();
  const wait = { response: 15_000, verify: 10 * 60_000, poll: 1500, gapMin: 5000, gapMax: 10_000, actionGapMin: 25_000, actionGapMax: 60_000, scroll: 600, wheel: 900, ...timing };
  const stateFile = path.join(dataDir, "state.json");
  let state;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (state?.version !== 1 || !["tasks", "runs", "leads"].every((key) => Array.isArray(state[key]))) throw new Error("invalid state");
  } catch (error) {
    if (error.code !== "ENOENT") throw fail("ACQUIRE_STATE_INVALID", "关键词获客记录无法读取，原文件已保留，请通过吐槽中心联系处理。");
    state = { version: 1, tasks: [], runs: [], leads: [] };
    fs.mkdirSync(dataDir, { recursive: true });
  }
  if (!Array.isArray(state.actions)) state.actions = [];
  if (!state.settings || typeof state.settings !== "object") state.settings = {};
  state.settings.caps = { like: Number(state.settings.caps?.like ?? DEFAULT_CAPS.like), follow: Number(state.settings.caps?.follow ?? DEFAULT_CAPS.follow) };
  if (!state.pauses || typeof state.pauses !== "object") state.pauses = {};
  for (const run of state.runs) if (["running", "needs_user"].includes(run.status)) Object.assign(run, { status: "stopped", reason: `软件中断，${KEEP[run.kind || "collect"]}。`, finishedAt: stamp() });
  // An action cut off after its click may have happened; one cut off before it did not.
  for (const action of state.actions) if (action.status === "running") {
    if (action.clickedAt) Object.assign(action, { status: "unknown", reason: "软件中断时已经点下，不会再点第二次。" });
    else Object.assign(action, action.kind === "comment" ? { status: "cancelled", reason: "软件中断，没有发出。" } : { status: "queued", reason: "" });
  }
  // A like or follow that went through, with nothing left to do or retry, is a follow-up: the software files the person,
  // nobody has to tick a box (user 2026-12-01).
  const fileLead = (lead) => {
    if (lead?.status !== "new") return;
    const last = ["like", "follow"].map((kind) => state.actions.find((item) => item.leadId === lead.id && item.kind === kind && item.status !== "cancelled")?.status);
    if (last.includes("done") && !last.some((status) => ["queued", "running", "failed"].includes(status))) lead.status = "contacted";
  };
  for (const action of state.actions) if (action.status === "unknown") action.reason = String(action.reason || "").replace(/请到平台上看一下.*$/, "不会再点第二次。");
  // Records from before this, once only.
  if (!state.leadsFiled) { state.leads.forEach(fileLead); state.leadsFiled = true; }
  writeJsonAtomic(stateFile, state);
  let active = null, closed = false;
  const save = () => writeJsonAtomic(stateFile, state);
  const paused = (accountId) => Date.parse(state.pauses[accountId] || "") > now();
  const used = (accountId, kind) => state.actions.filter((action) => action.accountId === accountId && action.kind === kind && action.clickedAt && ["running", "done", "unknown", "hidden"].includes(action.status) && dayOf(Date.parse(action.clickedAt)) === dayOf(now())).length;
  const room = (accountId, kind) => used(accountId, kind) < state.settings.caps[kind];
  function snapshot() {
    const today = {};
    const actions = state.actions.filter((action) => action.kind !== "comment");
    for (const accountId of new Set(actions.map((action) => action.accountId))) today[accountId] = { like: used(accountId, "like"), follow: used(accountId, "follow"), pausedUntil: paused(accountId) ? state.pauses[accountId] : "" };
    return { platforms: Object.fromEntries(Object.entries(drivers.DRIVERS).map(([key, driver]) => [key, { name: driver.name, like: Boolean(driver.actions?.like), follow: Boolean(driver.actions?.follow) }])), tasks: state.tasks.filter((task) => task.mode !== "comment"), runs: state.runs.filter((run) => run.kind !== "comment").slice(0, 50), leads: state.leads.slice(0, 2000), actions: actions.filter((action, index) => index < 3000 || ["queued", "running", "unknown"].includes(action.status)), caps: state.settings.caps, today, running: active?.run.id || "" };
  }
  const emit = () => { if (!closed) onChange(snapshot()); };
  const findTask = (id) => { const task = state.tasks.find((item) => item.id === id); if (!task) throw fail("ACQUIRE_TASK_NOT_FOUND", "没有找到这个任务。"); return task; };
  const activeAccount = (platform, accountId) => accounts.snapshot().accounts.find((item) => item.id === accountId && item.platform === platform && item.status === "active");

  function saveTask(input = {}) {
    const platform = String(input.platform || "kuaishou");
    driverFor(platform);
    const account = activeAccount(platform, input.accountId);
    if (!account) throw fail("ACQUIRE_ACCOUNT_REQUIRED", "请选择一个已登录的账号。");
    const keywords = words(input.keywords, 20, 30);
    if (!keywords.length) throw fail("ACQUIRE_KEYWORDS_REQUIRED", "请至少填写一个关键词。");
    const days = [1, 3, 7, 30, 90].includes(Number(input.days)) ? Number(input.days) : 30;
    const maxVideos = Math.min(50, Math.max(1, Math.round(Number(input.maxVideos) || 10)));
    const task = input.id ? findTask(String(input.id)) : null;
    if (task?.mode === "comment") throw fail("ACQUIRE_TASK_RETIRED", "同行视频留言已下线，这个任务不能再改。");
    if (task && active?.task === task) throw fail("ACQUIRE_TASK_RUNNING", "任务正在运行，停下后再改。");
    const fields = { name: String(input.name || "").trim().slice(0, 40) || keywords.slice(0, 3).join("、"), mode: "collect", platform, accountId: account.id, accountLabel: account.label,
      keywords, intentWords: words(input.intentWords, 12, 30), days, maxVideos, allComments: input.allComments === true, skipAuthor: input.skipAuthor !== false, updatedAt: stamp() };
    if (task) Object.assign(task, fields);
    else state.tasks.unshift({ id: crypto.randomUUID(), createdAt: stamp(), lastRunAt: "", ...fields });
    save(); emit();
    return snapshot();
  }
  function removeTask(id) {
    const task = findTask(id);
    if (active?.task === task) throw fail("ACQUIRE_TASK_RUNNING", "任务正在运行，停下后再删。");
    state.tasks = state.tasks.filter((item) => item !== task); save(); emit(); return snapshot();
  }
  function saveCaps(input = {}) {
    for (const kind of KINDS) if (input[kind] !== undefined) state.settings.caps[kind] = Math.min(MAX_CAPS[kind], Math.max(0, Math.round(Number(input[kind]) || 0)));
    save(); emit(); return snapshot();
  }

  // One lead per person per platform: the first comment that showed intent is kept.
  function addLead(task, keyword, video, comment, signals) {
    const exists = state.leads.find((lead) => lead.platform === task.platform && lead.userId === comment.userId);
    if (exists) return false;
    state.leads.unshift({ id: crypto.randomUUID(), taskId: task.id, platform: task.platform, accountId: task.accountId, keyword,
      videoId: video.id, videoTitle: video.title, videoUrl: driverFor(task.platform).videoUrl(video.id), videoAuthor: video.authorName,
      commentId: comment.id, userId: comment.userId, userName: comment.userName, comment: comment.text, commentAt: comment.at, region: comment.region || "",
      signals, status: "new", createdAt: stamp() });
    state.leads = state.leads.slice(0, 20_000);
    return true;
  }

  // The account's own Chrome with the page's own responses recorded, and the waits every run shares.
  async function openSession(control) {
    const { run, driver } = control;
    const update = (patch) => { Object.assign(run, patch); save(); emit(); };
    const browser = control.browser = launch({ executable, profileDir: accounts.profileDir(control.accountId) });
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
    await browser.send("DOM.enable", {}, sessionId);
    const page = makePage(browser, sessionId);
    const searches = [], comments = [], results = [];
    const acts = driver.actions || {};
    const isAction = (url, operation) => Boolean(acts.isLike?.(url, operation) || acts.isFollow?.(url));
    const capture = makeCapture(browser, sessionId, {
      match: (url, operation) => driver.isSearch(url) || driver.isComments(url, operation) || isAction(url, operation),
      onJson: ({ url, operation, variables, json }) => {
        if (driver.isSearch(url)) searches.push(driver.parseSearch(json));
        else if (driver.isComments(url, operation)) comments.push({ photoId: driver.commentVideoId(url, variables), ...driver.parseComments(json) });
        else results.push({ url, operation, variables: variables || {}, json });
      }
    });
    await capture.start();
    const shouldStop = control.shouldStop;
    const visible = async () => String(await page.evaluate("document.body ? document.body.innerText.slice(0, 4000) : ''").catch(() => "") || "");
    // Waits for the page's own data. Only while it has not arrived is the page checked for a
    // platform verification (left to the user; the run waits) or a logged-out page, so words
    // like 滑块 in captions and comments are never mistaken for a verification.
    const load = async (where, arrived, { trustText = true, trustLogin = true, patience = wait.response } = {}) => {
      let deadline = now() + patience, verifyUntil = 0;
      while (!shouldStop() && !await arrived()) {
        // Text is only trusted once the data is overdue, when the page is likely showing nothing else.
        const blocked = Boolean(await page.evaluate(CAPTCHA_PROBE).catch(() => false)) || (trustText && now() > deadline && CAPTCHA.test(await visible()));
        if (blocked && !verifyUntil) {
          verifyUntil = now() + wait.verify;
          await page.front(); update({ status: "needs_user", detail: `${driver.name}要求验证：请在弹出的 Chrome 窗口里完成验证，完成后会自动继续。` });
        } else if (blocked && now() > verifyUntil) throw fail("ACQUIRE_VERIFY_TIMEOUT", `${where}的验证 10 分钟内没有完成，已停下。${KEEP[run.kind]}。`);
        else if (!blocked && verifyUntil) { verifyUntil = 0; deadline = now() + patience; update({ status: "running", detail: "" }); }
        else if (!blocked && now() > deadline) break;
        await sleep(wait.poll);
      }
      if (run.status === "needs_user") update({ status: "running", detail: "" });
      if (await arrived() || shouldStop()) return true;
      if (trustLogin && driver.loggedOutText.test(await visible())) throw fail("ACQUIRE_LOGIN_REQUIRED", `${driver.name}网页版需要重新扫码登录（账号「${control.accountLabel}」）。`);
      return false;
    };
    const more = async (list, from) => { const deadline = now() + wait.response; while (list.length <= from && now() < deadline && !shouldStop()) await sleep(300); };
    async function search(keyword, max) {
      const before = searches.length;
      await page.navigate(driver.searchUrl(keyword));
      if (!await load(`搜索「${keyword}」`, () => searches.slice(before).some((result) => !result.refused))) throw fail("ACQUIRE_SEARCH_NO_DATA", `搜索「${keyword}」没有收到结果，平台页面可能打不开或改版了。${KEEP[run.kind]}，可以稍后再试。`);
      let videos = searches.slice(before).flatMap((result) => result.videos);
      // More results load as the list scrolls, the same as a person scrolling.
      for (let i = 0; i < 4 && videos.length < max && searches.at(-1)?.more && !shouldStop(); i++) {
        const count = searches.length;
        await page.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 640, y: 480, deltaX: 0, deltaY: 1200 });
        await more(searches, count);
        videos = searches.slice(before).flatMap((result) => result.videos);
      }
      return [...new Map(videos.map((video) => [video.id, video])).values()].slice(0, max);
    }
    // Later comments load as a person wheels down the list with the pointer over it. Jumping straight
    // to the end does not load them on Kuaishou (2026-11-01). The page is full of comment text by now,
    // so only a shown verification counts as one here.
    async function scrollComments(grown) {
      const spot = await page.evaluate(`/* LOAD_MORE_COMMENTS */ (() => { const items = document.querySelectorAll(${JSON.stringify(driver.commentItems)}); const last = items[items.length - 1]; if (!last) return null; const r = last.getBoundingClientRect(); return { x: r.x + r.width / 2, y: innerHeight / 2 }; })()`).catch(() => null);
      if (spot?.x) for (let step = 0; step < 16 && !grown() && !shouldStop(); step++) {
        await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: spot.x, y: spot.y });
        await page.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: spot.x, y: spot.y, deltaX: 0, deltaY: 300 });
        await sleep(wait.wheel);
      }
      return load("继续读评论", grown, { trustText: false, trustLogin: false, patience: wait.wheel * 4 });
    }
    // Each comment response names its video; a late one from the previous page is not counted.
    // A caption can mention 滑块 and a video can have comments off, so only a shown verification waits here.
    async function openVideo(videoId, { pages = COMMENT_PAGES } = {}) {
      const mark = comments.length;
      const mine = () => comments.slice(mark).filter((result) => !result.refused && (!result.photoId || result.photoId === videoId));
      await page.navigate(driver.videoUrl(videoId));
      await load("打开视频", () => mine().length > 0, { trustText: false });
      for (let read = 1; read < pages && mine().at(-1)?.more && !shouldStop(); read++) {
        const count = mine().length;
        if (!await scrollComments(() => mine().length > count)) break;
      }
      return mine();
    }
    // The element's centre, but only where the element itself is on top: the video page can lay
    // a panel toggle over the comment list, and a click there would land on the toggle instead.
    async function pointOf(expression) {
      for (const block of ["center", "start", "end", "nearest"]) {
        if (!await page.evaluate(`(() => { const el = ${expression}; if (!el) return false; el.scrollIntoView({ block: "${block}" }); return true; })()`)) return null;
        await sleep(wait.scroll);
        const spot = await page.evaluate(`(() => { const el = ${expression}; if (!el) return null; const r = el.getBoundingClientRect(); if (!r.width || !r.height) return null;
          const x = r.x + r.width / 2, y = r.y + r.height / 2, top = document.elementFromPoint(x, y); return top && (top === el || el.contains(top)) ? { x, y } : null; })()`);
        if (spot) return spot;
      }
      return null;
    }
    // The platform's answer to the action clicked after `mark`, waiting through a verification.
    async function answer(mark, predicate, where) {
      const found = () => results.slice(mark).find(predicate);
      await load(where, () => Boolean(found()), { trustText: false });
      return found();
    }
    return { page, update, load, search, openVideo, scrollComments, pointOf, answer, results, comments };
  }

  const ensureNotBusy = () => { if (active) throw fail("ACQUIRE_BUSY", "已经有一个任务在运行，等它结束或先停下。"); };
  function begin({ kind, task = null, platform, accountId, accountLabel, body }) {
    ensureNotBusy();
    const driver = driverFor(platform);
    accounts.lease(accountId)();
    const run = { id: crypto.randomUUID(), kind, taskId: task?.id || "", accountId, accountLabel, status: "running", detail: "准备打开浏览器", videos: 0, comments: 0, leads: 0, sent: 0, failed: 0, reason: "", startedAt: stamp(), finishedAt: "" };
    state.runs.unshift(run); state.runs = state.runs.slice(0, 200);
    if (task) task.lastRunAt = stamp();
    save();
    const control = { task, run, driver, platform, accountId, accountLabel, stop: false, rest: "" };
    control.shouldStop = () => control.stop || closed || Boolean(control.rest);
    active = control; emit();
    control.done = execute(control, body).catch(() => {}).finally(() => { if (active === control) active = null; emit(); if (!closed && kind === "actions" && run.status === "done") pump({ quiet: true }); });
    return snapshot();
  }
  async function execute(control, body) {
    const { run } = control;
    let release, session;
    try {
      release = accounts.lease(control.accountId);
      session = await openSession(control);
      await body(session, control);
      const stopped = control.stop || closed;
      session.update({ status: stopped ? "stopped" : "done", detail: "", reason: control.rest || (stopped ? `已停下，${KEEP[run.kind]}。` : control.note || ""), finishedAt: stamp() });
      if (!stopped) { try { onSuccess({ kind: run.kind, done: run.kind === "actions" ? run.sent : run.leads }); } catch {} }
    } catch (error) {
      const patch = control.stop || closed ? { status: "stopped", reason: `已停下，${KEEP[run.kind]}。` } : { status: "failed", reason: userMessage(error, `运行中出错，${KEEP[run.kind]}，可以再次开始。`) };
      Object.assign(run, patch, { detail: "", finishedAt: stamp() }); save(); emit();
      if (patch.status === "failed") {
        const failCode = /^[A-Z_]+$/.test(String(error?.code || "")) ? error.code : "ACQUIRE_RUN_ERROR";
        const captured = await capturePageFailure(session?.page, { platform: control.platform || "", step: run.kind || "run", code: failCode });
        report({ platform: control.platform || "", step: run.kind || "run", code: failCode, ...captured });
      }
    } finally {
      await control.browser?.close().catch(() => {});
      release?.();
    }
  }
  const gap = async (control, min, max) => { const until = now() + min + random() * (max - min); while (now() < until && !control.shouldStop()) await sleep(Math.min(1000, Math.max(1, until - now()))); };

  async function collect(session, control) {
    const { task, run } = control;
    const since = now() - task.days * 86_400_000;
    let unread = 0;
    const missed = [];
    for (const keyword of task.keywords) {
      if (control.shouldStop()) break;
      session.update({ detail: `搜索「${keyword}」` });
      let videos;
      // One keyword with no answer does not cost the others; only all of them failing fails the run.
      try { videos = await session.search(keyword, task.maxVideos); }
      catch (error) {
        if (error.code !== "ACQUIRE_SEARCH_NO_DATA") throw error;
        if (missed.length + 1 === task.keywords.length) throw error;
        missed.push(keyword); continue;
      }
      for (const video of videos) {
        if (control.shouldStop()) break;
        // A pause between videos keeps the pace of a person reading, and the load on the platform low.
        await gap(control, wait.gapMin, wait.gapMax);
        if (control.shouldStop()) break;
        session.update({ detail: `「${keyword}」读评论：${video.title.slice(0, 20) || video.id}` });
        const found = await session.openVideo(video.id);
        if (control.shouldStop()) break;
        // A video can have comments turned off; it is not counted as read, and the run says so.
        if (!found.length || found.every((result) => result.unreadable)) { unread += 1; session.update({}); continue; }
        run.videos += 1;
        for (const result of found) for (const comment of result.comments) {
          if (task.skipAuthor && comment.userId === video.authorId) continue;
          if (comment.at && Date.parse(comment.at) < since) continue;
          const signals = drivers.intentOf(comment.text, task.intentWords);
          if (!signals.length && !task.allComments) continue;
          run.comments += 1;
          if (addLead(task, keyword, video, comment, signals.length ? signals : ["全部评论"])) run.leads += 1;
        }
        session.update({});
      }
    }
    if (unread && !run.videos && !control.shouldStop()) throw fail("ACQUIRE_COMMENTS_NO_DATA", `打开了 ${unread} 个视频，都没有收到评论，平台页面可能改版了，可以稍后再试。`);
    control.note = [missed.length ? `「${missed.join("、")}」没有搜到结果，可以稍后再试。` : "", unread ? `有 ${unread} 个视频没读到评论（可能关了评论），已跳过。` : ""].join("");
  }

  // ---- Outward actions ----
  const newAction = (fields) => ({ id: crypto.randomUUID(), status: "queued", reason: "", createdAt: stamp(), clickedAt: "", finishedAt: "", already: false, ...fields });
  const settleAction = async (session, action, patch, code = "") => {
    Object.assign(action, patch, { finishedAt: stamp() });
    fileLead(state.leads.find((item) => item.id === action.leadId));
    session.update({});
    if (["failed", "unknown"].includes(patch.status)) {
      const reportCode = code || (patch.status === "unknown" ? "ACQUIRE_ACTION_OUTCOME_UNKNOWN" : "ACQUIRE_ACTION_FAILED");
      const captured = await capturePageFailure(session?.page, { platform: action.platform || "", step: action.kind, code: reportCode });
      report({ platform: action.platform || "", step: action.kind, clicked: Boolean(action.clickedAt), code: reportCode, ...captured });
    }
  };
  // The platform refused: nothing happened. Too-frequent rests the account until tomorrow,
  // and a lead action goes back in the queue for then.
  async function refused(session, control, action, message) {
    if (drivers.TOO_FREQUENT.test(message)) {
      state.pauses[action.accountId] = nextMidnight(now());
      control.rest = `${control.driver.name}提示操作太频繁，这个账号今天先停下，明天再继续。`;
      await settleAction(session, action, { status: "queued", clickedAt: "", reason: "平台提示操作频繁，明天再做。" });
    } else await settleAction(session, action, { status: "failed", reason: message ? `平台提示：${message}` : "平台没有通过这次操作。" }, "ACQUIRE_PLATFORM_REFUSED");
  }
  async function confirm(session, control, action, response, stillThere) {
    if (response) {
      const outcome = control.driver.actions.outcome(response.json);
      if (outcome.ok) return settleAction(session, action, { status: "done" });
      if (outcome.ok === null) return settleAction(session, action, { status: "unknown", reason: "平台的回应看不出成功与否。不会再点第二次。" });
      return refused(session, control, action, outcome.message);
    }
    if (await stillThere()) return settleAction(session, action, { status: "done" });
    await settleAction(session, action, { status: "unknown", reason: "已经点下，但没等到平台确认。不会再点第二次。" });
  }
  const clicked = (session, action) => { action.clickedAt = stamp(); session.update({}); };

  async function likeComment(session, control, action) {
    const { page } = session, acts = control.driver.actions, t = action.target;
    // The list below scrolls only as far as this comment needs.
    await session.openVideo(t.videoId, { pages: 1 });
    if (control.shouldStop()) return;
    const item = acts.commentItem(t.userName, t.comment);
    // Older comments sit further down the list; scroll it the way a reader would.
    for (let i = 0; i < 8 && !await page.evaluate(`Boolean(${item})`) && !control.shouldStop(); i++) {
      const count = session.comments.length;
      await session.scrollComments(() => session.comments.length > count);
      if (session.comments.length === count) break;
    }
    if (!await page.evaluate(`Boolean(${item})`)) return await settleAction(session, action, { status: "failed", reason: "视频下没找到这条评论，可能已被删除。" });
    const icon = `(${item})?.querySelector(${JSON.stringify(acts.likeIcon)})`;
    const isLiked = () => page.evaluate(acts.likedExpression ? acts.likedExpression(icon) : `Boolean(${icon}?.classList.contains(${JSON.stringify(acts.likedClass)}))`);
    // A second click would take the like back, so an already liked comment is left alone.
    // The platform's own data counts too, in case the page's look has changed.
    const known = session.comments.flatMap((result) => result.comments).find((comment) => comment.id === t.commentId);
    if (known?.liked || await isLiked()) return await settleAction(session, action, { status: "done", already: true, reason: "之前已经点过赞。" });
    const point = await session.pointOf(icon);
    if (!point) return await settleAction(session, action, { status: "failed", reason: "点赞按钮被页面挡住了，没有点。" });
    const mark = session.results.length;
    clicked(session, action);
    await page.mouse(point);
    const response = await session.answer(mark, (result) => acts.isLike(result.url, result.operation) && (acts.likeAnswer ? acts.likeAnswer(result.url, t.commentId) : String(result.variables.commentId || t.commentId) === t.commentId), "点赞");
    await confirm(session, control, action, response, isLiked);
  }
  async function follow(session, control, action) {
    const { page } = session, acts = control.driver.actions, t = action.target;
    await page.navigate(acts.profileUrl(t.userId));
    const button = `document.querySelector(${JSON.stringify(acts.followButton)})`;
    await session.load("打开主页", () => page.evaluate(`Boolean(${button})`));
    if (control.shouldStop()) return;
    const label = () => page.evaluate(`(${button}?.textContent || "").trim()`);
    if (acts.followed.test(await label())) return await settleAction(session, action, { status: "done", already: true, reason: "之前已经关注了。" });
    if (!(acts.followable || /关注/).test(await label())) return await settleAction(session, action, { status: "failed", reason: "主页上没有关注按钮。" });
    const point = await session.pointOf(button);
    if (!point) return await settleAction(session, action, { status: "failed", reason: "关注按钮被页面挡住了，没有点。" });
    const mark = session.results.length;
    clicked(session, action);
    await page.mouse(point);
    const response = await session.answer(mark, (result) => acts.isFollow(result.url), "关注");
    await confirm(session, control, action, response, async () => acts.followed.test(await label()));
  }
  async function perform(session, control, action) {
    Object.assign(action, { status: "running", reason: "" });
    session.update({ detail: `${ACTION_NAMES[action.kind]}：${action.target.userName || action.target.videoTitle?.slice(0, 20) || ""}` });
    try {
      if (action.kind === "like") await likeComment(session, control, action);
      else await follow(session, control, action);
      if (action.status === "running") await settleAction(session, action, { status: "queued", reason: "" });
    } catch (error) {
      if (action.clickedAt) await settleAction(session, action, { status: "unknown", reason: "已经点下，但之后出了问题。不会再点第二次。" });
      else if (control.stop || closed) await settleAction(session, action, { status: "queued", reason: "" });
      else if (/^SOCIAL_BROWSER_/.test(String(error?.code))) { await settleAction(session, action, { status: "queued", reason: "" }); throw error; }
      else { await settleAction(session, action, { status: "failed", reason: userMessage(error, "这一步没做成。") }, /^[A-Z_]+$/.test(String(error?.code || "")) ? error.code : "ACQUIRE_ACTION_ERROR"); if (/LOGIN|VERIFY/.test(String(error?.code))) throw error; }
    }
    if (action.status === "done") control.run.sent += 1;
    if (["failed", "unknown"].includes(action.status)) control.run.failed += 1;
    session.update({});
  }
  const nextQueued = (accountId) => state.actions.slice().reverse().find((action) => action.status === "queued" && action.accountId === accountId && action.kind !== "comment" && room(accountId, action.kind));
  async function runQueue(session, control) {
    for (let first = true, action = nextQueued(control.accountId); action && !control.shouldStop(); first = false, action = nextQueued(control.accountId)) {
      if (!first) await gap(control, wait.actionGapMin, wait.actionGapMax);
      if (control.shouldStop()) break;
      await perform(session, control, action);
    }
    if (!control.rest && state.actions.some((action) => action.status === "queued" && action.accountId === control.accountId)) control.rest = "今天的上限到了，剩下的明天点「继续执行」。";
  }
  function start(id) {
    const task = findTask(id);
    ensureNotBusy();
    if (task.mode === "comment") throw fail("ACQUIRE_TASK_RETIRED", "同行视频留言已下线，这个任务不能再运行。");
    return begin({ kind: "collect", task, platform: task.platform, accountId: task.accountId, accountLabel: task.accountLabel, body: collect });
  }
  // Queues likes and follows for chosen leads, run by the account that found each lead.
  function queueActions({ leadIds = [], kinds = [] } = {}) {
    const wanted = kinds.filter((kind) => kind === "like" || kind === "follow");
    if (!wanted.length) throw fail("ACQUIRE_ACTION_INVALID", "请选择要做的动作。");
    const chosen = state.leads.filter((lead) => leadIds.includes(lead.id));
    if (!chosen.length) throw fail("ACQUIRE_LEADS_REQUIRED", "请先选择线索。");
    let added = 0;
    for (const lead of chosen) for (const kind of wanted) {
      if (!driverFor(lead.platform).actions?.[kind]) continue;
      if (state.actions.some((action) => action.leadId === lead.id && action.kind === kind && ["queued", "running", "done", "unknown"].includes(action.status))) continue;
      state.actions.unshift(newAction({ kind, platform: lead.platform, accountId: lead.accountId, leadId: lead.id,
        target: { videoId: lead.videoId, videoTitle: lead.videoTitle, commentId: lead.commentId, userId: lead.userId, userName: lead.userName, comment: lead.comment } }));
      added += 1;
    }
    if (state.actions.length > 20_000) { const open = state.actions.filter((action) => ["queued", "running", "unknown"].includes(action.status)); state.actions = [...open, ...state.actions.filter((action) => !open.includes(action)).slice(0, Math.max(0, 20_000 - open.length))]; }
    save(); emit();
    if (added) pump({ quiet: true });
    return { ...snapshot(), added };
  }
  // Starts the queue for the first account that still has room today; nothing starts while a run is active.
  // An account that is gone or logged out has its queued actions failed with the reason; a busy one is skipped.
  function pump({ quiet = false } = {}) {
    if (active || closed) return snapshot();
    const known = accounts.snapshot().accounts, tried = new Set();
    let changed = false, lastError = null;
    for (const action of state.actions.slice().reverse()) {
      if (action.status !== "queued" || action.kind === "comment" || tried.has(action.accountId)) continue;
      const account = known.find((item) => item.id === action.accountId);
      if (!account || account.status !== "active") { Object.assign(action, { status: "failed", reason: account ? "这个账号需要重新扫码登录，没有做。" : "这个账号已删除，没有做。", finishedAt: stamp() }); changed = true; continue; }
      if (paused(action.accountId) || !room(action.accountId, action.kind)) continue;
      tried.add(action.accountId);
      try { return begin({ kind: "actions", platform: action.platform, accountId: action.accountId, accountLabel: account.label, body: runQueue }); }
      catch (error) { lastError = error; }
    }
    if (changed) { save(); emit(); }
    if (lastError && !quiet) throw lastError;
    return snapshot();
  }
  function cancelQueued() {
    for (const action of state.actions) if (action.status === "queued") Object.assign(action, { status: "cancelled", reason: "已取消。", finishedAt: stamp() });
    state.leads.forEach(fileLead);
    save(); emit(); return snapshot();
  }

  // Closing the browser ends whatever page step is in flight, so stopping does not wait on it.
  function stop() { if (active) { active.stop = true; active.run.detail = "正在停下…"; void active.browser?.close().catch(() => {}); emit(); } return snapshot(); }
  function setLead(id, status) {
    const lead = state.leads.find((item) => item.id === id);
    if (!lead) throw fail("ACQUIRE_LEAD_NOT_FOUND", "没有找到这条线索。");
    if (!["new", "contacted", "ignored"].includes(status)) throw fail("ACQUIRE_LEAD_STATUS", "线索状态不对。");
    lead.status = status; save(); emit(); return snapshot();
  }
  // Spreadsheet-safe CSV (UTF-8 with BOM, quoted, formulas neutralised).
  function csv(taskId = "") {
    const cell = (value) => { let text = String(value ?? ""); if (/^[=+\-@]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
    const allHeader = ["平台", "昵称", "评论", "意向", "评论时间", "地区", "关键词", "视频", "视频链接", "状态", "点赞", "关注"];
    const names = { kuaishou: "快手", douyin: "抖音" }, statuses = { new: "新线索", contacted: "跟进过", ignored: "已忽略" };
    const done = (lead, kind) => { const action = state.actions.find((item) => item.leadId === lead.id && item.kind === kind && item.status !== "cancelled"); return action ? { queued: "排队中", running: "进行中", done: "已完成", failed: "没成功", unknown: "已点过" }[action.status] : ""; };
    const allRows = state.leads.filter((lead) => !taskId || lead.taskId === taskId).map((lead) => [names[lead.platform] || lead.platform, lead.userName, lead.comment, lead.signals.join(" "), lead.commentAt, lead.region, lead.keyword, lead.videoTitle, lead.videoUrl, statuses[lead.status], done(lead, "like"), done(lead, "follow")]);
    // Kuaishou's web data has no region: an always empty column only confuses people.
    const regionAt = allHeader.indexOf("地区"), keep = allRows.some((row) => row[regionAt]);
    const shown = (row) => keep ? row : row.filter((_cell, index) => index !== regionAt);
    const header = shown(allHeader), rows = allRows.map(shown);
    return "﻿" + [header, ...rows].map((row) => row.map(cell).join(",")).join("\r\n");
  }
  async function dispose() { closed = true; if (active) { active.stop = true; await active.browser?.close().catch(() => {}); await active.done; } }
  return { snapshot, saveTask, removeTask, saveCaps, start, queueActions, resume: pump, cancelQueued, stop, setLead, csv, dispose, isBusy: () => Boolean(active) };
}

module.exports = { createSocialAcquisition };
