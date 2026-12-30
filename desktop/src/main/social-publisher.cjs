const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { findBrowser, launchBrowser } = require("./social-browser.cjs");
const { attachPage, sleep } = require("./social-page.cjs");
const { collectSocialPageProbe } = require("./social-page-probe.cjs");
const drivers = require("./social-publish-drivers.cjs");

const fail = (code, message) => Object.assign(new Error(message), { code });
// What stopped the cover copy, as an identifier the log keeps (never a path or ffmpeg text).
function coverFailureKind(error) {
  const text = String(error?.message || "");
  if (error?.code === "ENOENT") return "tool_missing";
  if (error?.killed) return "timeout";
  if (/编码组件|encoder/i.test(text)) return "encoder_unavailable";
  if (/no video stream/.test(text)) return "no_video_stream";
  if (/empty output/.test(text)) return "empty_output";
  if (error instanceof SyntaxError) return "probe_unreadable";
  return typeof error?.code === "number" ? "ffmpeg_exit" : "unexpected";
}
const stamp = () => new Date().toISOString();
const ACTIVE = new Set(["queued", "running", "needs_user", "clicked"]);
// Records that must survive pruning: active work, results the user still has to check, and published posts (duplicate guard).
const KEEP = new Set([...ACTIVE, "unknown", "published"]);
const VIDEO = /\.(mp4|mov|m4v)$/i;
const MAX_RECORDS = 500, MAX_SUBMIT = 100;
// Only our own messages reach the user; system errors can carry local paths.
const userMessage = (error, fallback) => /^SOCIAL_/.test(String(error?.code || "")) ? error.message : fallback;
const localDay = (value) => { const date = new Date(value); return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`; };
const COVER = /\.(jpe?g|png)$/i;
const LOADS_PAGE = new Set(["Document", "Script", "Stylesheet", "XHR", "Fetch"]);

// Requests of the page that failed or took over 5 seconds, by host only. They tell a
// page that never loaded (network, proxy) from a page the platform changed
// (2026-10-29: the 视频号 form stayed blank while its scripts were aborted).
// Short lines in which the platform itself speaks of limits or problems, kept with the screenshot.
const NOTICE = /限制|违规|异常|频繁|无法发表|封禁|风险/;
async function platformNotices(page) {
  const lines = String(await page.shownText?.().catch(() => "") || "").split(/\n+/).map((line) => line.trim());
  return [...new Set(lines.filter((line) => line.length > 0 && line.length <= 40 && NOTICE.test(line)))].slice(0, 3);
}

function watchNetwork(page) {
  const pending = new Map(), failed = new Map(), slow = new Map(), rejected = new Map();
  const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ""; } };
  const count = (map, key) => { if (map.size < 30 || map.has(key)) map.set(key, (map.get(key) || 0) + 1); };
  void page.send("Network.enable").catch(() => {});
  const stop = page.onEvent?.(({ method, params = {} }) => {
    if (method === "Network.requestWillBeSent") { pending.set(params.requestId, { host: hostOf(params.request?.url), type: params.type || "", at: params.timestamp }); return; }
    // The platform's own answers that refused a request (e.g. an upload an account may not make).
    if (method === "Network.responseReceived") {
      const request = pending.get(params.requestId), status = Number(params.response?.status || 0);
      if (request && status >= 400 && /^(XHR|Fetch)$/.test(params.type || request.type)) count(rejected, `${request.host}:${params.type || request.type}:${status}`);
      return;
    }
    if (method !== "Network.loadingFinished" && method !== "Network.loadingFailed") return;
    const request = pending.get(params.requestId);
    pending.delete(params.requestId);
    if (!request || !LOADS_PAGE.has(params.type || request.type)) return;
    if (method === "Network.loadingFailed") count(failed, `${request.host}:${params.type || request.type}:${String(params.errorText || "failed").replace(/^net::/, "")}`);
    else if (params.timestamp - request.at > 5) count(slow, `${request.host}:${request.type}:slow`);
  }) || (() => {});
  // Plain identifiers (host:type:error:xN), which the diagnostic log keeps readable.
  const list = (map) => [...map].map(([key, times]) => (times > 1 ? `${key}:x${times}` : key).replace(/[^a-z0-9_.:-]/gi, "_"));
  return { stop, troubled: () => failed.size + slow.size > 0, summary: () => ({ failed: list(failed), slow: list(slow), rejected: list(rejected) }) };
}

// One video on one account is one job. A job that reached the publish click
// is never published again by this module: if its result cannot be confirmed
// on the platform's work management page it stays `unknown` until the user
// checks the platform and says what happened.
// `coverFirst(video, cover)` gives a copy of the video that opens with its cover, for
// platforms without a cover step (they take the first frame); without it the video goes as it is.
function createSocialPublisher({ dataDir, accounts, launch = launchBrowser, executable = findBrowser(), driverFor = drivers.driverFor, attach = attachPage, steps = drivers,
  coverFirst = null, onChange = () => {}, onFailure = () => {}, onSuccess = () => {}, now = () => Date.now(), dailyLimit = 10, timing = {} }) {
  const wait = { upload: 15 * 60_000, result: 10 * 60_000, pageOpen: 30_000, settle: 3000, poll: 2000, button: 3000, react: 20_000, busyRetry: 30_000, stall: 3 * 60_000, ...timing };
  wait.job = timing.job ?? wait.upload + wait.result + 5 * 60_000;
  const stateFile = path.join(dataDir, "state.json");
  let state;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (state?.version !== 1 || !Array.isArray(state.jobs)) throw new Error("invalid state");
  } catch (error) {
    if (error.code !== "ENOENT") throw fail("SOCIAL_PUBLISH_STATE_INVALID", "发布记录无法读取，原文件已保留，请通过吐槽中心联系处理。");
    state = { version: 1, jobs: [] };
    fs.mkdirSync(dataDir, { recursive: true });
  }
  for (const job of state.jobs) {
    if (!ACTIVE.has(job.status) || job.status === "queued") continue;
    if (job.clickedAt) Object.assign(job, { status: "unknown", reason: "软件在点击发布之后中断，请到平台核对是否已发出；不会自动重发。" });
    else Object.assign(job, { status: "failed", reason: "软件中断，还没有点击发布，可以重新发起。" });
  }
  prune();
  writeJsonAtomic(stateFile, state);
  let pumping = null, closed = false, active = null, activeBrowser = null, wakeTimer = null;
  const save = () => writeJsonAtomic(stateFile, state);
  const snapshot = () => ({ jobs: state.jobs.map((job) => ({ ...job, videoPath: undefined, coverPath: undefined, notBefore: undefined })), running: active?.id || "" });
  const emit = () => { if (!closed) onChange(snapshot()); };
  const update = (job, patch) => { Object.assign(job, patch, { updatedAt: stamp() }); save(); emit(); };
  const find = (id) => { const job = state.jobs.find((item) => item.id === id); if (!job) throw fail("SOCIAL_JOB_NOT_FOUND", "没有找到这条发布记录。"); return job; };
  const marker = (job) => job.title.slice(0, 15);
  const usedToday = (accountId) => state.jobs.filter((job) => job.accountId === accountId && job.clickedAt && localDay(job.clickedAt) === localDay(now())).length;
  const jobTimestamp = (job) => Date.parse(job.updatedAt || job.createdAt || "") || 0;
  // Drop oldest failed/cancelled records first, then archive oldest published records; active and unknown records always stay.
  function prune(targetMax = MAX_RECORDS) {
    for (let index = state.jobs.length - 1; index >= 0 && state.jobs.length > targetMax; index--) {
      if (!KEEP.has(state.jobs[index].status)) state.jobs.splice(index, 1);
    }
    if (state.jobs.length > targetMax) {
      const oldestPublished = state.jobs
        .map((job, index) => ({ job, index }))
        .filter(({ job }) => job.status === "published")
        .sort((a, b) => (jobTimestamp(a.job) - jobTimestamp(b.job)) || (b.index - a.index));
      const toRemove = new Set(oldestPublished.slice(0, state.jobs.length - targetMax).map(({ job }) => job));
      if (toRemove.size) state.jobs = state.jobs.filter((job) => !toRemove.has(job));
    }
  }

  // `copies` gives each platform its own title and text; platforms without one use `title`/`description`.
  // When `staggerSamePlatform` is enabled (default true) and any platform has >= 2 selected accounts,
  // accounts on the same platform receive distinct videos (1-to-1 anti-collision), while different platforms
  // may still reuse the same lead video.
  function submit({ videos = [], accountIds = [], title = "", description = "", visibility = "public", copies = {}, staggerSamePlatform = true } = {}) {
    const tidy = (copy) => ({ title: String(copy?.title ?? "").trim().replace(/\s+/g, " "), description: String(copy?.description ?? "").trim().slice(0, 1000) });
    const shared = tidy({ title, description });
    const copyFor = (platform) => copies && copies[platform] ? tidy(copies[platform]) : shared;
    if (!["public", "private"].includes(visibility)) throw fail("SOCIAL_VISIBILITY_INVALID", "请选择公开或仅自己可见。");
    if (!videos.length) throw fail("SOCIAL_VIDEO_REQUIRED", "请至少选择一条视频。");
    const uniqueAccountIds = [...new Set(accountIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
    if (!uniqueAccountIds.length) throw fail("SOCIAL_ACCOUNT_REQUIRED", "请至少选择一个账号。");
    const known = new Map(accounts.snapshot().accounts.map((account) => [account.id, account]));
    const targets = uniqueAccountIds.map((id) => { const account = known.get(id); if (!account) throw fail("SOCIAL_ACCOUNT_NOT_FOUND", "有账号已被删除，请刷新后重选。"); return account; });
    const byPlatform = new Map();
    for (const account of targets) {
      const list = byPlatform.get(account.platform) || [];
      list.push(account);
      byPlatform.set(account.platform, list);
    }
    const hasMultiAccountPlatform = [...byPlatform.values()].some((list) => list.length > 1);
    for (const account of targets) {
      const driver = driverFor(account.platform);
      const copy = copyFor(account.platform);
      if (!copy.title) throw fail("SOCIAL_TITLE_REQUIRED", `请填写${driver.name}的标题。`);
      if (driver.titleLimit && copy.title.length > driver.titleLimit) throw fail("SOCIAL_TITLE_TOO_LONG", `${driver.name}标题最多 ${driver.titleLimit} 个字，现在是 ${copy.title.length} 个字。`);
      if (visibility === "private" && !driver.supportsPrivate) throw fail("SOCIAL_PRIVATE_UNSUPPORTED", `${driver.name}发表时不能设为仅自己可见，请取消勾选${driver.name}或改为公开。`);
    }
    const pathKey = (p) => (process.platform === "win32" ? path.normalize(String(p || "")).toLowerCase() : path.normalize(String(p || "")));
    const uniqueVideos = [];
    const seenVideoPaths = new Set();
    for (const video of videos) {
      if (!VIDEO.test(String(video.path || "")) || !fs.existsSync(video.path)) throw fail("SOCIAL_VIDEO_MISSING", `找不到视频文件：${video.name || "所选视频"}`);
      const key = pathKey(video.path);
      if (!seenVideoPaths.has(key)) {
        seenVideoPaths.add(key);
        uniqueVideos.push(video);
      }
    }
    const effectiveStagger = staggerSamePlatform !== false && hasMultiAccountPlatform && videos.length > 1;
    const estimatedPairs = effectiveStagger
      ? [...byPlatform.values()].reduce((sum, list) => sum + Math.min(list.length, uniqueVideos.length), 0)
      : videos.length * targets.length;
    if (estimatedPairs > MAX_SUBMIT) throw fail("SOCIAL_SUBMIT_TOO_LARGE", `一次最多排 ${MAX_SUBMIT} 条，请分批发布。`);
    const created = [], skipped = [], pending = [], seenPending = new Set();
    const hasKeptExact = (accountId, videoPath, copyTitle) => {
      const vKey = pathKey(videoPath);
      return state.jobs.some((job) => job.accountId === accountId && pathKey(job.videoPath) === vKey && job.title === copyTitle && KEEP.has(job.status));
    };
    const hasKeptAnyTitleOnAccount = (accountId, videoPath) => {
      const vKey = pathKey(videoPath);
      return state.jobs.some((job) => job.accountId === accountId && pathKey(job.videoPath) === vKey && KEEP.has(job.status));
    };
    const todayKey = localDay(now());
    const hasKeptTodayOnPlatform = (platform, videoPath) => {
      const vKey = pathKey(videoPath);
      return state.jobs.some((job) => job.platform === platform && pathKey(job.videoPath) === vKey && KEEP.has(job.status) && localDay(job.clickedAt || job.createdAt) === todayKey);
    };

    if (effectiveStagger) {
      for (const [platform, platAccounts] of byPlatform.entries()) {
        const { title: copyTitle, description: copyDesc } = copyFor(platform);
        const usedPathsOnPlatform = new Set();
        for (let accIdx = 0; accIdx < platAccounts.length; accIdx++) {
          const account = platAccounts[accIdx];
          const rotated = uniqueVideos.map((_, offset) => uniqueVideos[(accIdx + offset) % uniqueVideos.length]);
          const available = rotated.filter((v) => !usedPathsOnPlatform.has(pathKey(v.path)));
          if (!available.length) {
            skipped.push(`${account.label}（同平台防撞片：所选不同视频少于同平台账号数，已自动跳过）`);
            continue;
          }
          const chosen = available.find((v) => !hasKeptAnyTitleOnAccount(account.id, v.path) && !hasKeptTodayOnPlatform(platform, v.path))
            || available.find((v) => !hasKeptAnyTitleOnAccount(account.id, v.path))
            || available.find((v) => !hasKeptExact(account.id, v.path, copyTitle))
            || available[0];
          const chosenKey = pathKey(chosen.path);
          const dedupeKey = `${account.id}\0${chosenKey}\0${copyTitle}`;
          if (seenPending.has(dedupeKey) || hasKeptExact(account.id, chosen.path, copyTitle)) {
            skipped.push(`${chosen.name || path.basename(chosen.path)} → ${account.label}`);
            continue;
          }
          usedPathsOnPlatform.add(chosenKey);
          seenPending.add(dedupeKey);
          pending.push({ video: chosen, account, title: copyTitle, description: copyDesc });
        }
      }
    } else {
      for (const video of videos) for (const account of targets) {
        const { title: copyTitle, description: copyDesc } = copyFor(account.platform);
        const dedupeKey = `${account.id}\0${pathKey(video.path)}\0${copyTitle}`;
        // The same video with the same title on the same account is never queued twice.
        if (seenPending.has(dedupeKey) || hasKeptExact(account.id, video.path, copyTitle)) { skipped.push(`${video.name} → ${account.label}`); continue; }
        seenPending.add(dedupeKey);
        pending.push({ video, account, title: copyTitle, description: copyDesc });
      }
    }
    const nonArchivable = state.jobs.filter((job) => ACTIVE.has(job.status) || job.status === "unknown").length;
    if (nonArchivable + pending.length > MAX_RECORDS) throw fail("SOCIAL_SUBMIT_TOO_LARGE", "进行中和待核对的发布太多了，请先处理完再继续。");
    prune(Math.max(0, MAX_RECORDS - pending.length));
    if (state.jobs.length + pending.length > MAX_RECORDS) throw fail("SOCIAL_SUBMIT_TOO_LARGE", "进行中和待核对的发布太多了，请先处理完再继续。");
    for (const { video, account, title: copyTitle, description: copyDesc } of pending) {
      // The finished video's own cover goes with it where the platform takes one.
      const coverPath = COVER.test(String(video.cover || "")) && fs.existsSync(video.cover) ? video.cover : "";
      const finishedId = /^finished_[a-f0-9]{32}$/.test(String(video.finishedVideoId || "")) ? String(video.finishedVideoId) : undefined;
      const job = { id: crypto.randomUUID(), accountId: account.id, accountLabel: account.label, platform: account.platform, ...(finishedId ? { finishedVideoId: finishedId } : {}), videoPath: video.path, coverPath, videoName: String(video.name || path.basename(video.path)).slice(0, 80),
        title: copyTitle, description: copyDesc, visibility, status: "queued", step: "", reason: "", createdAt: stamp(), updatedAt: stamp(), clickedAt: "", finishedAt: "", notBefore: 0 };
      state.jobs.unshift(job); created.push(job.id);
    }
    prune(); save(); emit(); pump();
    return { created: created.length, skipped, staggered: effectiveStagger, state: snapshot() };
  }

  async function run(job) {
    const driver = driverFor(job.platform);
    if (usedToday(job.accountId) >= dailyLimit) return update(job, { status: "failed", reason: `这个账号今天已经发了 ${dailyLimit} 条，为了账号安全请明天再发。`, finishedAt: stamp() });
    let release;
    try { release = accounts.lease(job.accountId); }
    catch (error) {
      // A login window or a status refresh holds the browser for a moment: wait instead of failing.
      if (error.code === "SOCIAL_ACCOUNT_BUSY") return update(job, { notBefore: now() + wait.busyRetry, reason: "账号的浏览器正在使用，稍后自动继续。" });
      return update(job, { status: "failed", reason: userMessage(error, "账号暂时不可用。"), finishedAt: stamp() });
    }
    let browser, watchdog, page, network;
    try {
      // Before the browser opens, so the copy's encoding never eats into the page's time limits.
      let uploadPath = job.videoPath;
      if (job.coverPath && !driver.setCover && coverFirst && fs.existsSync(job.coverPath)) {
        update(job, { status: "running", step: "封面放进视频", reason: "" });
        try { uploadPath = await coverFirst(job.videoPath, job.coverPath); }
        catch (error) { throw Object.assign(fail("SOCIAL_COVER_FAILED", "没能把封面放进视频，没有发布，可以重新发起。"), { cause: coverFailureKind(error) }); }
        // The app closed while the copy was being made: nothing opens and nothing is published.
        if (closed) throw fail("SOCIAL_STOPPED", "软件已关闭，没有发布，可以重新发起。");
      }
      update(job, { status: "running", step: "打开平台", reason: "" });
      browser = launch({ executable, profileDir: accounts.profileDir(job.accountId) });
      activeBrowser = browser;
      // Whatever hangs, the job ends: closing the browser rejects every pending call.
      watchdog = setTimeout(() => { job.timedOut = true; void browser.close().catch(() => {}); }, wait.job);
      watchdog.unref?.();
      page = await attach(browser, driver.host, { timeoutMs: wait.pageOpen, open: driver.uploadUrl });
      network = watchNetwork(page);
      // Pages hydrate after load; a file set before that is silently dropped.
      await sleep(wait.settle);
      // Landing somewhere other than the form is not a login verdict: open the form once more first.
      const offForm = async () => !await drivers.signedOut(page, driver) && driver.onForm && !driver.onForm(String(await page.url()));
      if (await offForm()) { await page.navigate(driver.uploadUrl); await sleep(wait.settle); }
      // The platform may end the session at any step (2026-10-29: the 视频号 login page appeared after a reload).
      const loginWall = async () => { if (await drivers.signedOut(page, driver)) throw fail("SOCIAL_LOGIN_REQUIRED", `${driver.name}账号「${job.accountLabel}」需要重新扫码登录。`); };
      await loginWall();
      if (await offForm()) throw fail("SOCIAL_PAGE_NOT_READY", `${driver.name}没有打开发布页，没有发布，可以重新发起。`);
      // A restored draft that already holds a video would be published instead of this one.
      if (await driver.uploaded(page)) throw fail("SOCIAL_STALE_DRAFT", `${driver.name}页面里有一条之前没发完的草稿视频，请先在平台上处理掉草稿再发。`);
      update(job, { step: "上传视频" });
      const uploadDeadline = now() + wait.upload;
      // If the page shows no reaction to the file, set it once more; choosing a file never publishes.
      for (let attempt = 0, accepted = false; ; attempt++) {
        let input = await steps.findVideoInput(page);
        // A form that did not render gets one reload before anything is concluded.
        if (!input && attempt === 0) { await page.reload(); await sleep(wait.settle); input = await steps.findVideoInput(page); }
        if (!input) await loginWall();
        if (!input) throw network.troubled()
          ? fail("SOCIAL_PAGE_NOT_LOADED", `${driver.name}的发布页没有加载完整（网络或代理不稳定），没有发布，可以重新发起。`)
          : fail("SOCIAL_FORM_CHANGED", `没有找到${driver.name}的视频上传入口，平台页面可能改版了。`);
        await page.setFile(input, uploadPath);
        const reactDeadline = now() + wait.react;
        while (!accepted && now() <= reactDeadline) { await sleep(wait.poll); accepted = await driver.uploaded(page) || /上传中|上传成功|取消上传|\d+%/.test(await page.shownText()); }
        if (accepted) break;
        await loginWall();
        if (attempt >= 1) throw fail("SOCIAL_UPLOAD_IGNORED", `${driver.name}页面没有接收视频文件，没有发布，可以重新发起。`);
      }
      // An upload whose progress stops moving ends early with what it showed, instead of waiting out the whole limit.
      for (let progress = "", movedAt = now(); ;) {
        if (await driver.uploaded(page)) break;
        await loginWall();
        const shown = (await page.shownText()).match(/(\d{1,3})%/)?.[1] || "";
        if (shown !== progress) { progress = shown; movedAt = now(); }
        // Only a shown percentage that stops is a stall; a page without one waits for the upload limit.
        if (progress && now() - movedAt > wait.stall) throw fail("SOCIAL_UPLOAD_STALLED", `视频上传 ${Math.round(wait.stall / 60_000)} 分钟没有进展（停在 ${progress}%），可能是账号或网络的问题，没有发布；可以换个账号或稍后重新发起。`);
        if (now() > uploadDeadline) throw fail("SOCIAL_UPLOAD_TIMEOUT", "视频上传超时，没有发布，可以重新发起。");
        await sleep(wait.poll);
      }
      // A cover that did not take stops the job before publishing; it can be retried.
      if (job.coverPath && driver.setCover && fs.existsSync(job.coverPath)) {
        update(job, { step: "设置封面" });
        await driver.setCover(page, job.coverPath);
      }
      update(job, { step: "填写内容" });
      const form = await driver.fill(page, job);
      // Anything typed into the page meanwhile, leftover text or a changed form stops the job before publishing.
      const formOk = async () => driver.formMatches(await form.read(), job) && (job.visibility !== "private" || await driver.privateChecked(page));
      if (!await formOk()) throw fail("SOCIAL_FORM_MISMATCH", job.visibility === "private" && !await driver.privateChecked(page)
        ? "没能设置成仅自己可见，没有发布。" : "填好的内容和预期不一致（可能填写时有键盘输入），没有发布，可以重新发起。");
      let clicked = false;
      for (let i = 0; i < 20 && !clicked; i++) {
        if (i > 0) { await sleep(wait.button); if (!await formOk()) throw fail("SOCIAL_FORM_MISMATCH", "发布前内容被改动了，没有发布，可以重新发起。"); }
        update(job, { step: "点击发布", status: "clicked", clickedAt: stamp() });
        clicked = await driver.publish(page);
        if (!clicked) update(job, { status: "running", clickedAt: "" });
      }
      if (!clicked) throw fail("SOCIAL_PUBLISH_BUTTON_MISSING", `没有找到${driver.name}的发布按钮，没有发布，可以重新发起。`);
      update(job, { step: "等待平台结果" });
      const resultDeadline = now() + wait.result;
      let done = false;
      while (now() <= resultDeadline) {
        await sleep(wait.poll);
        if (driver.published(await page.url().catch(() => ""))) { done = true; break; }
        if (await steps.verificationShown(page).catch(() => false)) {
          if (job.status !== "needs_user") { await page.front(); update(job, { status: "needs_user", step: "等你验证", reason: `${driver.name}要求本人验证：请在弹出的 Chrome 窗口里完成验证，完成后会自动继续。` }); }
        } else if (job.status === "needs_user") update(job, { status: "clicked", step: "等待平台结果", reason: "" });
      }
      update(job, { status: "clicked", step: "核对作品" });
      if (await steps.listed(page, driver, marker(job))) {
        try { accounts.clearUploadTrouble?.(job.accountId); } catch { /* The mark only warns; the post is published either way. */ }
        update(job, { status: "published", step: "", reason: "", finishedAt: stamp() });
        try { onSuccess({ platform: job.platform }); } catch {}
        return;
      }
      update(job, { status: "unknown", step: "", reason: done ? "平台显示已提交，但作品管理里暂时没找到这条，请稍后到平台核对；不会自动重发。" : "点击发布后没有等到平台的结果，请到平台核对是否已发出；不会自动重发。", finishedAt: stamp() });
    } catch (error) {
      const reason = job.timedOut ? "发布用时过长，已停止。" : userMessage(error, "发布过程中出错。");
      if (error?.code === "SOCIAL_LOGIN_REQUIRED") { try { accounts.markSignedOut?.(job.accountId); } catch { /* The job result below still says what to do. */ } }
      // The page as it was when the job stopped: what a diagnosis needs and a log line cannot hold.
      const failureCode = job.timedOut ? "SOCIAL_JOB_TIMEOUT" : String(error?.code || "SOCIAL_UNEXPECTED");
      let screenshot = "", pageUrl = "", notices = [], domProbe = null;
      try {
        if (page && !browser?.isClosed?.()) {
          pageUrl = String(await page.url()).replace(/[?#].*$/, "");
          screenshot = (await page.send("Page.captureScreenshot", { format: "png" }))?.data || "";
          notices = await platformNotices(page);
          domProbe = await collectSocialPageProbe(page, { module: "social_publish", platform: job.platform, step: job.step, code: failureCode });
        }
      } catch { /* A closed or hung page leaves the failure without a picture. */ }
      try { onFailure({ platform: job.platform, code: failureCode, step: job.step, clicked: Boolean(job.clickedAt), pageUrl, screenshot, ...(domProbe ? { domProbe } : {}), ...(error?.cause ? { cause: error.cause } : {}),
        network: network?.summary() || { failed: [], slow: [], rejected: [] }, notices }); }
      catch { /* Diagnostics never change the job result. */ }
      if (job.clickedAt) update(job, { status: "unknown", step: "", reason: `${reason} 已经点过发布，请到平台核对；不会自动重发。`, finishedAt: stamp() });
      else update(job, { status: "failed", step: "", reason, finishedAt: stamp() });
      // An account whose upload stops moving fails again the same way: the rest of its queue is
      // skipped and the account marked, while other accounts carry on (user decision 2026-10-29).
      if (error?.code === "SOCIAL_UPLOAD_STALLED") {
        try { accounts.markUploadTrouble?.(job.accountId); } catch { /* The skipped jobs below still say what happened. */ }
        for (const other of state.jobs) if (other !== job && other.accountId === job.accountId && other.status === "queued")
          update(other, { status: "failed", step: "", reason: `账号「${job.accountLabel}」上传异常（账号或网络问题），本批剩下的已跳过，可以稍后重新发起。`, finishedAt: stamp() });
      }
    } finally {
      clearTimeout(watchdog); delete job.timedOut;
      network?.stop();
      activeBrowser = null;
      await browser?.close().catch(() => {});
      release?.();
    }
  }
  const nextJob = () => state.jobs.findLast((item) => item.status === "queued" && !(item.notBefore > now()));
  function pump() {
    if (pumping || closed) return pumping;
    clearTimeout(wakeTimer);
    pumping = (async () => {
      for (let job = nextJob(); job && !closed; job = nextJob()) {
        active = job; emit();
        try { await run(job); }
        catch {
          // A failed save or an unexpected error never leaves the queue stuck as busy.
          try { if (ACTIVE.has(job.status)) update(job, job.clickedAt ? { status: "unknown", reason: "保存发布结果时出错，请到平台核对；不会自动重发。" } : { status: "failed", reason: "发布过程中出错，可以重新发起。" }); } catch { /* State stays as last saved; restart recovery handles it. */ }
        } finally { active = null; emit(); }
      }
      // Jobs waiting for a busy account are picked up again later.
      const waiting = state.jobs.filter((item) => item.status === "queued" && item.notBefore > now());
      if (waiting.length && !closed) { wakeTimer = setTimeout(() => void pump(), Math.max(1000, Math.min(...waiting.map((item) => item.notBefore)) - now())); wakeTimer.unref?.(); }
    })().catch(() => {}).finally(() => { pumping = null; });
    return pumping;
  }
  function cancel(id) { const job = find(id); if (job.status !== "queued") throw fail("SOCIAL_JOB_BUSY", "只有还在排队的发布可以取消。"); update(job, { status: "cancelled", finishedAt: stamp() }); return snapshot(); }
  function retry(id) {
    const job = find(id);
    if (job.status !== "failed") throw fail("SOCIAL_JOB_NOT_RETRYABLE", job.status === "unknown" ? "这条可能已经发出，请先到平台核对，再标记结果。" : "这条发布不需要重试。");
    update(job, { status: "queued", reason: "", step: "", clickedAt: "", finishedAt: "", notBefore: 0 }); pump(); return snapshot();
  }
  // The user checked the platform for a job whose result was unknown.
  function resolve(id, published) {
    const job = find(id);
    if (job.status !== "unknown") throw fail("SOCIAL_JOB_NOT_UNKNOWN", "这条发布不需要核对。");
    update(job, published ? { status: "published", reason: "已由你在平台核对为已发出。" } : { status: "failed", clickedAt: "", reason: "已由你在平台核对为没有发出，可以重新发起。" });
    if (published) { try { onSuccess({ platform: job.platform }); } catch {} }
    return snapshot();
  }
  function remove(id) {
    const job = find(id);
    if (ACTIVE.has(job.status) || job.status === "unknown") throw fail("SOCIAL_JOB_BUSY", job.status === "unknown" ? "请先到平台核对这条是否已发出，再删除记录。" : "进行中的发布不能删除记录。");
    state.jobs = state.jobs.filter((item) => item !== job); save(); emit(); return snapshot();
  }
  async function dispose() { closed = true; clearTimeout(wakeTimer); await activeBrowser?.close().catch(() => {}); await pumping?.catch(() => {}); }
  if (state.jobs.some((job) => job.status === "queued")) setTimeout(pump, 0).unref?.();
  return { snapshot, submit, cancel, retry, resolve, remove, pump, dispose, isBusy: () => Boolean(active) };
}

module.exports = { createSocialPublisher };
