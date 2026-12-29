const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createSocialPublisher } = require("./social-publisher.cjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A fake platform whose behaviour each case scripts: what the form ends up holding,
// whether a verification box shows, whether the page reaches the success URL, and
// whether the post is then found on the work management page.
function world(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "social-publish-"));
  const video = path.join(root, "成片.mp4"); fs.writeFileSync(video, "mp4");
  const log = { launches: 0, closed: 0, clicks: 0, leases: 0, released: 0, typed: [], navigations: 0, reloads: 0, covers: [] };
  const behaviour = { login: false, typedTitle: null, privateOk: true, verifyPolls: 0, success: true, listed: true, publishFound: true, ignoreSets: 0, staleDraft: false, launchError: null, editAfterFirstMiss: false,
    landOffForm: 0, noInput: false, networkTrouble: false, coverError: null, uploadStuck: false, shown: "", loginAfterSet: false, loginOnReload: false, ...overrides };
  let sets = 0;
  let url = "", verifyLeft = behaviour.verifyPolls;
  const page = { url: async () => url, front: async () => {}, evaluate: async (expression) => expression === "document.readyState" ? "complete" : "",
    send: async (method) => method === "Page.captureScreenshot" ? { data: Buffer.from("png-of-the-page").toString("base64") } : {} };
  // Each landing on the upload address can end off the form (e.g. 视频号's dashboard) while landOffForm lasts.
  const land = (target) => { url = behaviour.landOffForm > 0 ? (behaviour.landOffForm--, "https://creator.douyin.com/home") : target; };
  const listeners = [];
  page.navigate = async (target) => { log.navigations++; land(target); };
  page.reload = async () => { log.reloads++; if (behaviour.loginOnReload) behaviour.login = true; };
  page.shownText = async () => behaviour.shown;
  page.onEvent = (listener) => { listeners.push(listener); return () => listeners.splice(listeners.indexOf(listener), 1); };
  const emit = (method, params) => listeners.forEach((listener) => listener({ method, params }));
  const driver = {
    name: "抖音", host: "douyin.com", uploadUrl: "https://creator.douyin.com/upload", manageUrl: "https://creator.douyin.com/manage", titleLimit: 30, supportsPrivate: true,
    loginRequired: () => behaviour.login,
    onForm: (current) => /upload/.test(current),
    uploaded: async () => behaviour.staleDraft || (!behaviour.uploadStuck && sets > behaviour.ignoreSets),
    fill: async (_page, job) => { log.typed.push(job.title); return { read: async () => behaviour.typedTitle ?? job.title }; },
    formMatches: (value, job) => value === job.title,
    privateChecked: async () => behaviour.privateOk,
    publish: async () => { if (!behaviour.publishFound) { if (behaviour.editAfterFirstMiss) behaviour.typedTitle = "被改过的标题"; return false; } log.clicks++; if (!verifyLeft && behaviour.success) url = "https://creator.douyin.com/manage"; return true; },
    published: (current) => /manage/.test(current)
  };
  const channels = { ...driver, name: "视频号", titleLimit: 0, supportsPrivate: false,
    setCover: async (_page, file) => { log.covers.push(file); if (behaviour.coverError) throw behaviour.coverError; } };
  const steps = {
    findVideoInput: async () => {
      if (!behaviour.noInput) return { backendNodeId: 1 };
      // The form's script was aborted on the way: the page never renders an upload input.
      if (behaviour.networkTrouble) { emit("Network.requestWillBeSent", { requestId: "r1", type: "Script", timestamp: 1, request: { url: "https://res.wx.qq.com/t/fed_upload.js?v=1" } }); emit("Network.loadingFailed", { requestId: "r1", type: "Script", errorText: "net::ERR_ABORTED" }); }
      return null;
    },
    verificationShown: async () => { if (verifyLeft > 0) { verifyLeft--; if (!verifyLeft && behaviour.success) url = "https://creator.douyin.com/manage"; return true; } return false; },
    listed: async () => behaviour.listed
  };
  page.setFile = async (_input, file) => { sets++; log.sets = sets; log.files = [...(log.files || []), file]; if (behaviour.loginAfterSet) behaviour.login = true; };
  const accountList = [{ id: "a-douyin", platform: "douyin", label: "抖音号", status: "active" }, { id: "a-channels", platform: "channels", label: "视频号", status: "active" }];
  let busy = new Set();
  const accounts = {
    snapshot: () => ({ accounts: accountList }),
    profileDir: (id) => path.join(root, "profiles", id),
    markSignedOut: (id) => { log.signedOut = [...(log.signedOut || []), id]; },
    markUploadTrouble: (id) => { log.trouble = [...(log.trouble || []), id]; },
    clearUploadTrouble: (id) => { log.cleared = [...(log.cleared || []), id]; },
    lease: (id) => { if (busy.has(id)) throw Object.assign(new Error("这个账号的浏览器正在使用"), { code: "SOCIAL_ACCOUNT_BUSY" }); busy.add(id); log.leases++; return () => { busy.delete(id); log.released++; }; }
  };
  const launch = () => { if (behaviour.launchError) throw behaviour.launchError; log.launches++; sets = 0; land("https://creator.douyin.com/upload?token=private"); return { close: async () => { log.closed++; } }; };
  const make = (extra = {}) => createSocialPublisher({ dataDir: path.join(root, "data"), accounts, launch, executable: "chrome.exe", attach: async () => page, steps,
    driverFor: (platform) => platform === "channels" ? channels : driver, timing: { settle: 1, poll: 2, button: 1, react: 50, upload: 2000, result: 300, busyRetry: 40, stall: 60 }, ...extra });
  const until = async (publisher, done) => { for (let i = 0; i < 2000; i++) { const state = publisher.snapshot(); if (done(state)) return state; await sleep(5); } throw new Error("timeout " + JSON.stringify(publisher.snapshot().jobs.map((job) => job.status))); };
  return { root, video, log, behaviour, accounts, make, until, setBusy: (id) => busy.add(id), clearBusy: (id) => busy.delete(id) };
}
const finished = (state) => state.jobs.length && state.jobs.every((job) => !["queued", "running", "clicked", "needs_user"].includes(job.status));

(async () => {
  {
    // 正常发布：发出后在作品管理里核对到，才算已发出；浏览器关闭、账号释放。
    const w = world(), p = w.make();
    const result = p.submit({ videos: [{ path: w.video, name: "成片" }], accountIds: ["a-douyin"], title: "清洁设备怎么选", visibility: "private" });
    assert.equal(result.created, 1);
    const state = await w.until(p, finished);
    assert.equal(state.jobs[0].status, "published", state.jobs[0].reason);
    assert.ok(state.jobs[0].clickedAt);
    assert.equal(state.jobs[0].videoPath, undefined, "文件路径不发给界面");
    assert.deepEqual([w.log.launches, w.log.closed, w.log.clicks, w.log.leases, w.log.released], [1, 1, 1, 1, 1]);
    // 同一条视频、同一标题、同一账号不会再排第二次。
    const again = p.submit({ videos: [{ path: w.video, name: "成片" }], accountIds: ["a-douyin"], title: "清洁设备怎么选" });
    assert.equal(again.created, 0); assert.equal(again.skipped.length, 1);
    await p.dispose();
  }
  {
    // 填好的标题和预期不一致（例如有人在窗口里打字）：不点发布。
    const w = world({ typedTitle: "清洁设备怎么选ce's" }), p = w.make();
    p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "清洁设备怎么选啊" });
    const job = (await w.until(p, finished)).jobs[0];
    assert.equal(job.status, "failed"); assert.match(job.reason, /不一致/); assert.equal(w.log.clicks, 0); assert.equal(job.clickedAt, "");
    // 没点过发布的失败可以重试。
    w.behaviour.typedTitle = null;
    p.retry(job.id);
    assert.equal((await w.until(p, finished)).jobs[0].status, "published");
    await p.dispose();
  }
  {
    // 要求仅自己可见但没能设上：不发。
    const w = world({ privateOk: false }), p = w.make();
    p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "测试", visibility: "private" });
    const job = (await w.until(p, finished)).jobs[0];
    assert.equal(job.status, "failed"); assert.equal(w.log.clicks, 0);
    await p.dispose();
  }
  {
    // 平台要求验证：状态变成「等你验证」，验证后继续并核对。
    // Every change is recorded: sampling once a millisecond missed the few milliseconds it lasts on a busy machine (CI 2026-12-01).
    const seen = new Set();
    const w = world({ verifyPolls: 4 }), p = w.make({ onChange: (state) => { for (const job of state.jobs) seen.add(job.status); } });
    p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "测试" });
    const job = (await w.until(p, finished)).jobs[0];
    assert.ok(seen.has("needs_user"), "验证期间显示等你验证");
    assert.equal(job.status, "published");
    await p.dispose();
  }
  {
    // 点了发布但核对不到：结果不明，不能直接重试；用户核对没发出后才能重发。
    const w = world({ listed: false }), p = w.make();
    p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "测试" });
    const job = (await w.until(p, finished)).jobs[0];
    assert.equal(job.status, "unknown"); assert.match(job.reason, /不会自动重发/);
    assert.throws(() => p.retry(job.id), { code: "SOCIAL_JOB_NOT_RETRYABLE" });
    p.resolve(job.id, false);
    assert.equal(p.snapshot().jobs[0].status, "failed");
    w.behaviour.listed = true; p.retry(job.id);
    assert.equal((await w.until(p, finished)).jobs[0].status, "published");
    assert.equal(w.log.clicks, 2, "只有用户确认没发出后才点第二次");
    await p.dispose();
  }
  {
    // 点了发布但一直等不到平台结果：结果不明。
    const w = world({ success: false, listed: false }), p = w.make();
    p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "测试" });
    assert.equal((await w.until(p, finished)).jobs[0].status, "unknown");
    await p.dispose();
  }
  {
    // 需要重新登录、找不到发布按钮、账号被占用：都不发，可以重试。
    const failures = [];
    const w = world({ login: true }), p = w.make({ onFailure: (failure) => failures.push(failure) });
    p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "测试" });
    let job = (await w.until(p, finished)).jobs[0];
    assert.equal(job.status, "failed"); assert.match(job.reason, /重新扫码登录/);
    // 2026-10-29：本机显示已登录，平台却要扫码。平台跳到登录页时，账号随即标成需要重新登录。
    assert.deepEqual(w.log.signedOut, ["a-douyin"]);
    assert.deepEqual({ ...failures[0], screenshot: Boolean(failures[0].screenshot) },
      { platform: "douyin", code: "SOCIAL_LOGIN_REQUIRED", step: "打开平台", clicked: false, pageUrl: "https://creator.douyin.com/upload", screenshot: true, network: { failed: [], slow: [], rejected: [] }, notices: [] },
      "每次发布失败都带上平台、错误码、卡住的步骤和当时页面的截图上报；地址不带查询参数");
    w.behaviour.login = false; w.behaviour.publishFound = false;
    p.retry(job.id);
    job = (await w.until(p, finished)).jobs[0];
    assert.equal(job.status, "failed"); assert.equal(job.clickedAt, ""); assert.match(job.reason, /发布按钮/);
    // 账号浏览器暂时被占用（登录窗口、刷新状态）：排队等待，空出来后自动继续。
    w.setBusy("a-douyin"); w.behaviour.publishFound = true;
    p.retry(job.id);
    await sleep(20);
    job = p.snapshot().jobs[0];
    assert.equal(job.status, "queued"); assert.match(job.reason, /稍后自动继续/);
    w.clearBusy("a-douyin");
    assert.equal((await w.until(p, finished)).jobs[0].status, "published");
    await p.dispose();
  }
  {
    // 2026-10-29：视频号无界面打开发布地址时停在了首页。不在发布页不等于退出登录：再打开一次发布页就继续。
    const w = world({ landOffForm: 1 }), p = w.make();
    p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "测试" });
    assert.equal((await w.until(p, finished)).jobs[0].status, "published");
    assert.equal(w.log.navigations, 1); assert.equal(w.log.signedOut, undefined);
    await p.dispose();
    // 再打开还不在发布页：不发，也不把账号标成要重新登录。
    const failures = [];
    const w2 = world({ landOffForm: 2 }), p2 = w2.make({ onFailure: (failure) => failures.push(failure) });
    p2.submit({ videos: [{ path: w2.video }], accountIds: ["a-douyin"], title: "测试" });
    const job = (await w2.until(p2, finished)).jobs[0];
    assert.equal(job.status, "failed"); assert.match(job.reason, /没有打开发布页/); assert.equal(w2.log.signedOut, undefined);
    assert.equal(failures[0].code, "SOCIAL_PAGE_NOT_READY");
    await p2.dispose();
  }
  {
    // 2026-10-29：发布页的脚本经代理加载失败，表单一片空白。刷新一次仍没有上传入口：
    // 如实报「页面没加载完整」，并带上加载失败的资源（只到域名），不误报成平台改版。
    const failures = [];
    const w = world({ noInput: true, networkTrouble: true }), p = w.make({ onFailure: (failure) => failures.push(failure) });
    p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "测试" });
    let job = (await w.until(p, finished)).jobs[0];
    assert.equal(job.status, "failed"); assert.match(job.reason, /没有加载完整/); assert.equal(w.log.reloads, 1);
    assert.equal(failures[0].code, "SOCIAL_PAGE_NOT_LOADED");
    assert.deepEqual(failures[0].network.failed, ["res.wx.qq.com:Script:ERR_ABORTED:x2"]);
    // 资源都正常却没有上传入口：才算平台页面改了。
    w.behaviour.networkTrouble = false; p.retry(job.id);
    job = (await w.until(p, finished)).jobs[0];
    assert.match(job.reason, /可能改版/); assert.equal(failures[1].code, "SOCIAL_FORM_CHANGED");
    await p.dispose();
  }
  {
    // 现场包 61510fee（2026-10-29，1.2.24）：视频号已开始上传却一直停在 0%。进度画在页面的 shadow DOM 里，
    // 原来只读外层文字，误报「页面没有接收视频文件」并又选了一次文件。现在认出在上传，停住不动就如实提示。
    const w = world({ uploadStuck: true, shown: "取消上传 0%" }), p = w.make();
    p.submit({ videos: [{ path: w.video }], accountIds: ["a-channels"], title: "测试" });
    const job = (await w.until(p, finished)).jobs[0];
    assert.equal(job.status, "failed"); assert.match(job.reason, /没有进展（停在 0%）/); assert.equal(w.log.sets, 1, "已经在上传就不再选第二次文件");
    await p.dispose();
    // 页面不显示百分比时不算卡住，等到上传时限。
    const w2 = world({ uploadStuck: true, shown: "上传中" }), p2 = w2.make({ timing: { settle: 1, poll: 2, react: 50, upload: 300, stall: 60 } });
    p2.submit({ videos: [{ path: w2.video }], accountIds: ["a-channels"], title: "测试" });
    assert.match((await w2.until(p2, finished)).jobs[0].reason, /上传超时/);
    await p2.dispose();
  }
  {
    // 用户 2026-10-29：某个视频号账号上传一直 0%，换账号就正常。这个账号本批剩下的跳过、标红，其他账号照发；
    // 平台页面上提到限制或异常的短句随截图一起上报。
    const failures = [];
    const w = world({ uploadStuck: true, shown: ["取消上传", "0%", "该账号存在异常，暂时无法发表", "很长的一段与限制无关的页面文字".repeat(5)].join("\n") }), p = w.make({ onFailure: (failure) => failures.push(failure) });
    const second = path.join(w.root, "二.mp4"); fs.writeFileSync(second, "mp4");
    p.submit({ videos: [{ path: w.video, name: "一" }, { path: second, name: "二" }], accountIds: ["a-channels", "a-douyin"], title: "测试" });
    await w.until(p, (state) => state.jobs.filter((job) => job.platform === "channels").every((job) => job.status === "failed"));
    w.behaviour.uploadStuck = false;
    const state = await w.until(p, finished);
    const channels = state.jobs.filter((job) => job.platform === "channels");
    assert.equal(channels.filter((job) => /没有进展/.test(job.reason)).length, 1, "只有第一条真正去上传");
    assert.equal(channels.filter((job) => /本批剩下的已跳过/.test(job.reason)).length, 1);
    assert.ok(state.jobs.filter((job) => job.platform === "douyin").every((job) => job.status === "published"), "其他账号照常发");
    assert.deepEqual(w.log.trouble, ["a-channels"]); assert.ok(w.log.cleared.includes("a-douyin"), "发成功就去掉标记");
    assert.deepEqual(failures[0].notices, ["该账号存在异常，暂时无法发表"]);
    await p.dispose();
  }
  {
    // 现场包 8292309a（2026-10-29，1.2.24）：账号登录中途失效，刷新后是「选择视频号登录」页。
    // 原来按找不到上传入口误报成「页面没加载完整」；上传中被踢到登录页也一样。现在都报需要重新扫码，并标记账号。
    for (const behaviour of [{ noInput: true, networkTrouble: true, loginOnReload: true }, { uploadStuck: true, loginAfterSet: true }]) {
      const w = world(behaviour), p = w.make();
      p.submit({ videos: [{ path: w.video }], accountIds: ["a-channels"], title: "测试" });
      const job = (await w.until(p, finished)).jobs[0];
      assert.match(job.reason, /重新扫码登录/, JSON.stringify(behaviour)); assert.deepEqual(w.log.signedOut, ["a-channels"]);
      await p.dispose();
    }
  }
  {
    // 用户反馈 2026-10-29：视频号发出去没有封面。成片自己的封面在视频传完后设上；界面拿不到封面路径。
    const w = world(), p = w.make();
    const cover = path.join(w.root, "封面.jpg"); fs.writeFileSync(cover, "jpg");
    p.submit({ videos: [{ path: w.video, cover }], accountIds: ["a-channels", "a-douyin"], title: "测试" });
    assert.equal(p.snapshot().jobs[0].coverPath, undefined, "封面路径不发给界面");
    await w.until(p, finished);
    assert.deepEqual(w.log.covers, [cover], "支持换封面的平台才设封面");
    await p.dispose();
    // 封面没设上：不点发布，可以重试。不是图片的封面文件不用。
    const w2 = world({ coverError: Object.assign(new Error("视频号的封面没有换成成片封面，没有发布，可以重新发起。"), { code: "SOCIAL_COVER_FAILED" }) }), p2 = w2.make();
    const cover2 = path.join(w2.root, "封面.jpg"); fs.writeFileSync(cover2, "jpg");
    p2.submit({ videos: [{ path: w2.video, cover: cover2 }], accountIds: ["a-channels"], title: "测试" });
    const job = (await w2.until(p2, finished)).jobs[0];
    assert.equal(job.status, "failed"); assert.match(job.reason, /封面/); assert.equal(w2.log.clicks, 0);
    p2.submit({ videos: [{ path: w2.video, cover: w2.video }], accountIds: ["a-channels"], title: "另一条" });
    await w2.until(p2, (state) => finished(state) && state.jobs.length === 2);
    assert.equal(w2.log.covers.length, 1);
    await p2.dispose();
  }
  {
    // 用户 2026-11-12：抖音/快手/小红书默认拿第一帧当封面。没有换封面步骤的平台上传「开头是封面」的副本；
    // 视频号照旧在页面上换封面，不做副本。副本做不出来：不打开平台、不发，可以重试。
    const made = [];
    const w = world(), p = w.make({ coverFirst: async (video, cover) => { made.push([video, cover]); return path.join(w.root, "带封面.mp4"); } });
    const cover = path.join(w.root, "封面.jpg"); fs.writeFileSync(cover, "jpg");
    p.submit({ videos: [{ path: w.video, cover }], accountIds: ["a-douyin", "a-channels"], title: "测试" });
    const state = await w.until(p, finished);
    assert.ok(state.jobs.every((job) => job.status === "published"));
    assert.deepEqual(made, [[w.video, cover]], "只给没有换封面步骤的平台做副本");
    assert.deepEqual(w.log.files.sort(), [path.join(w.root, "带封面.mp4"), w.video].sort(), "抖音传副本，视频号传原片");
    assert.deepEqual(w.log.covers, [cover]);
    await p.dispose();
    // 没有封面的视频（从电脑里选的）原样上传。
    const w2 = world(), made2 = [], p2 = w2.make({ coverFirst: async (...args) => { made2.push(args); return "x.mp4"; } });
    p2.submit({ videos: [{ path: w2.video }], accountIds: ["a-douyin"], title: "测试" });
    await w2.until(p2, finished);
    assert.deepEqual(made2, []); assert.deepEqual(w2.log.files, [w2.video]);
    await p2.dispose();
    // 做副本时关掉软件：不再打开平台、不发。
    let finishCopy;
    const w4 = world(), p4 = w4.make({ coverFirst: () => new Promise((resolve) => { finishCopy = resolve; }) });
    const cover4 = path.join(w4.root, "封面.jpg"); fs.writeFileSync(cover4, "jpg");
    p4.submit({ videos: [{ path: w4.video, cover: cover4 }], accountIds: ["a-douyin"], title: "测试" });
    while (!finishCopy) await new Promise((resolve) => setTimeout(resolve, 5));
    const closing = p4.dispose(); finishCopy(path.join(w4.root, "带封面.mp4")); await closing;
    assert.equal(w4.log.launches, 0); assert.equal(w4.log.clicks, 0);
    // 失败原因只记成标识（工具缺失），不带路径。
    const failures3 = [];
    const w3 = world(), p3 = w3.make({ onFailure: (failure) => failures3.push(failure), coverFirst: async () => { throw Object.assign(new Error("spawn C:/Users/someone/ffprobe.exe ENOENT"), { code: "ENOENT" }); } });
    const cover3 = path.join(w3.root, "封面.jpg"); fs.writeFileSync(cover3, "jpg");
    p3.submit({ videos: [{ path: w3.video, cover: cover3 }], accountIds: ["a-douyin"], title: "测试" });
    const job = (await w3.until(p3, finished)).jobs[0];
    assert.equal(job.status, "failed"); assert.match(job.reason, /没能把封面放进视频/); assert.doesNotMatch(job.reason, /Users/);
    assert.equal(w3.log.launches, 0); assert.equal(w3.log.clicks, 0);
    assert.equal(failures3[0].code, "SOCIAL_COVER_FAILED"); assert.equal(failures3[0].cause, "tool_missing");
    await p3.dispose();
  }
  {
    // 页面第一次没接收文件：再设一次就好；两次都不接收：不发，也不点发布。
    const w = world({ ignoreSets: 1 }), p = w.make();
    p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "测试" });
    assert.equal((await w.until(p, finished)).jobs[0].status, "published"); assert.equal(w.log.sets, 2);
    await p.dispose();
    const w2 = world({ ignoreSets: 5 }), p2 = w2.make();
    p2.submit({ videos: [{ path: w2.video }], accountIds: ["a-douyin"], title: "测试" });
    const job = (await w2.until(p2, finished)).jobs[0];
    assert.equal(job.status, "failed"); assert.match(job.reason, /没有接收视频文件/); assert.equal(w2.log.clicks, 0); assert.equal(w2.log.sets, 2);
    await p2.dispose();
  }
  {
    // 页面里残留着旧草稿视频：不发，也不上传。
    const w = world({ staleDraft: true }), p = w.make();
    p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "测试" });
    const job = (await w.until(p, finished)).jobs[0];
    assert.equal(job.status, "failed"); assert.match(job.reason, /草稿/); assert.equal(w.log.clicks, 0); assert.equal(w.log.sets, undefined);
    await p.dispose();
    // 结果不明的记录不能删除；系统错误不把本机路径带给界面。
    const w2 = world({ listed: false }), p2 = w2.make();
    p2.submit({ videos: [{ path: w2.video }], accountIds: ["a-douyin"], title: "测试" });
    const unknown = (await w2.until(p2, finished)).jobs[0];
    assert.throws(() => p2.remove(unknown.id), { code: "SOCIAL_JOB_BUSY" });
    w2.behaviour.launchError = Object.assign(new Error("EPERM: operation not permitted, mkdir 'C:/Users/someone/profiles'"), { code: "EPERM" });
    p2.submit({ videos: [{ path: w2.video }], accountIds: ["a-douyin"], title: "另一条" });
    const failed = (await w2.until(p2, (state) => finished(state) && state.jobs.length === 2)).jobs[0];
    assert.equal(failed.status, "failed"); assert.doesNotMatch(failed.reason, /Users|EPERM/);
    await p2.dispose();
  }
  {
    // 第一次没找到发布按钮，等待期间内容被改动：不再点击。
    const w = world({ publishFound: false, editAfterFirstMiss: true }), p = w.make();
    p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "测试" });
    const job = (await w.until(p, finished)).jobs[0];
    assert.equal(job.status, "failed"); assert.match(job.reason, /被改动/); assert.equal(job.clickedAt, ""); assert.equal(w.log.clicks, 0);
    await p.dispose();
  }
  {
    // 不同平台用各自的标题和正文；某平台没给就用通用文案；标题上限按各平台检查。
    const w = world(), p = w.make();
    const result = p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin", "a-channels"], title: "通用标题", description: "通用正文",
      copies: { douyin: { title: "抖音专属标题", description: "抖音正文 #保洁" } } });
    assert.equal(result.created, 2);
    const byPlatform = Object.fromEntries(p.snapshot().jobs.map((job) => [job.platform, job]));
    assert.equal(byPlatform.douyin.title, "抖音专属标题"); assert.equal(byPlatform.douyin.description, "抖音正文 #保洁");
    assert.equal(byPlatform.channels.title, "通用标题"); assert.equal(byPlatform.channels.description, "通用正文");
    await w.until(p, finished);
    assert.throws(() => p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], copies: { douyin: { title: "一".repeat(31), description: "" } } }), { code: "SOCIAL_TITLE_TOO_LONG" });
    assert.throws(() => p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], copies: { douyin: { title: " ", description: "" } } }), { code: "SOCIAL_TITLE_REQUIRED" });
    await p.dispose();
  }
  {
    // 一次排太多：拒绝，而不是悄悄截断。
    const w = world(), p = w.make();
    const many = Array.from({ length: 101 }, () => ({ path: w.video }));
    assert.throws(() => p.submit({ videos: many, accountIds: ["a-douyin"], title: "测试" }), { code: "SOCIAL_SUBMIT_TOO_LARGE" });
    await p.dispose();
  }
  {
    // 提交前的检查：视频号不能仅自己可见、标题超长、视频不存在、每天上限。
    const w = world(), p = w.make({ dailyLimit: 1 });
    assert.throws(() => p.submit({ videos: [{ path: w.video }], accountIds: ["a-channels"], title: "测试", visibility: "private" }), { code: "SOCIAL_PRIVATE_UNSUPPORTED" });
    assert.throws(() => p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "一".repeat(31) }), { code: "SOCIAL_TITLE_TOO_LONG" });
    assert.throws(() => p.submit({ videos: [{ path: path.join(w.root, "missing.mp4") }], accountIds: ["a-douyin"], title: "测试" }), { code: "SOCIAL_VIDEO_MISSING" });
    assert.throws(() => p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: " " }), { code: "SOCIAL_TITLE_REQUIRED" });
    p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "第一条" });
    await w.until(p, finished);
    p.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "第二条" });
    const second = (await w.until(p, (state) => finished(state) && state.jobs.length === 2)).jobs[0];
    assert.equal(second.status, "failed"); assert.match(second.reason, /今天已经发了 1 条/);
    await p.dispose();
  }
  {
    // 重启：点过发布的中断记录变成结果不明，没点过的变成可重试的失败；都不自动重发。
    const w = world(), dataDir = path.join(w.root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const base = { accountId: "a-douyin", accountLabel: "抖音号", platform: "douyin", videoPath: w.video, videoName: "成片", title: "测试", description: "", visibility: "public", step: "", reason: "", createdAt: "", updatedAt: "", finishedAt: "" };
    fs.writeFileSync(path.join(dataDir, "state.json"), JSON.stringify({ version: 1, jobs: [
      { ...base, id: "j1", status: "needs_user", clickedAt: "2026-10-26T00:00:00Z" },
      { ...base, id: "j2", status: "running", clickedAt: "" }] }));
    const p = w.make();
    const byId = Object.fromEntries(p.snapshot().jobs.map((job) => [job.id, job.status]));
    assert.deepEqual(byId, { j1: "unknown", j2: "failed" });
    await sleep(30); assert.equal(w.log.clicks, 0);
    await p.dispose();
    fs.writeFileSync(path.join(dataDir, "state.json"), "{broken");
    assert.throws(() => w.make(), { code: "SOCIAL_PUBLISH_STATE_INVALID" });
    fs.rmSync(w.root, { recursive: true, force: true });
  }
  {
    // 500 条已发出记录满额后再次提交：自动归档最旧的已发出记录，保留最新 499 条与新提交，且不破坏近期去重。
    const w = world(), dataDir = path.join(w.root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const baseTime = Date.parse("2026-10-01T00:00:00Z");
    const publishedJobs = Array.from({ length: 500 }, (_, i) => {
      const ts = new Date(baseTime + i * 60_000).toISOString();
      return {
        id: `pub-${i}`, accountId: "a-douyin", accountLabel: "抖音号", platform: "douyin",
        videoPath: w.video, videoName: "成片", title: `已发标题-${i}`, description: "", visibility: "public",
        status: "published", step: "", reason: "", createdAt: ts, updatedAt: ts, clickedAt: ts, finishedAt: ts
      };
    });
    // 故意把顺序打乱（最新的放后面），验证归档按时间而不是按数组位置删最旧。
    publishedJobs.reverse();
    fs.writeFileSync(path.join(dataDir, "state.json"), JSON.stringify({ version: 1, jobs: publishedJobs }));
    const p = w.make();
    const res = p.submit({ videos: [{ path: w.video, name: "成片" }], accountIds: ["a-douyin"], title: "新提交-501" });
    assert.equal(res.created, 1);
    const afterSubmit = p.snapshot().jobs;
    assert.equal(afterSubmit.length, 500);
    assert.equal(afterSubmit.some((j) => j.id === "pub-0"), false, "最旧的 published 记录应被归档");
    assert.equal(afterSubmit.some((j) => j.id === "pub-1"), true, "次旧的 published 记录应保留");
    assert.equal(afterSubmit.some((j) => j.id === "pub-499"), true, "最新的 published 记录应保留");
    assert.equal(afterSubmit.filter((j) => j.status === "published").length, 499);
    // 近期已发去重仍生效
    const dup = p.submit({ videos: [{ path: w.video, name: "成片" }], accountIds: ["a-douyin"], title: "已发标题-499" });
    assert.equal(dup.created, 0);
    assert.equal(dup.skipped.length, 1);
    await w.until(p, finished);
    await p.dispose();
    fs.rmSync(w.root, { recursive: true, force: true });
  }
  {
    // unknown 和进行中的记录永不自动归档；混有 published 时只归档 published。
    const w = world(), dataDir = path.join(w.root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const baseTime = Date.parse("2026-10-01T00:00:00Z");
    const lockedJobs = Array.from({ length: 500 }, (_, i) => {
      const ts = new Date(baseTime + i * 60_000).toISOString();
      return {
        id: `unk-${i}`, accountId: "a-douyin", accountLabel: "抖音号", platform: "douyin",
        videoPath: w.video, videoName: "成片", title: `未知-${i}`, description: "", visibility: "public",
        status: i === 0 ? "queued" : "unknown", step: "", reason: "", createdAt: ts, updatedAt: ts, clickedAt: i === 0 ? "" : ts, finishedAt: ""
      };
    });
    fs.writeFileSync(path.join(dataDir, "state.json"), JSON.stringify({ version: 1, jobs: lockedJobs }));
    const pLocked = w.make();
    assert.throws(() => pLocked.submit({ videos: [{ path: w.video }], accountIds: ["a-douyin"], title: "挤不进去" }), { code: "SOCIAL_SUBMIT_TOO_LARGE" });
    assert.equal(pLocked.snapshot().jobs.length, 500);
    assert.equal(pLocked.snapshot().jobs.filter((j) => j.status === "unknown").length, 499);
    await pLocked.dispose();

    const w2 = world(), dataDir2 = path.join(w2.root, "data");
    fs.mkdirSync(dataDir2, { recursive: true });
    const mixedJobs = [
      { id: "keep-unknown", accountId: "a-douyin", accountLabel: "抖音号", platform: "douyin", videoPath: w2.video, videoName: "成片", title: "待核对", description: "", visibility: "public", status: "unknown", step: "", reason: "", createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z", clickedAt: "2026-09-01T00:00:00Z", finishedAt: "" },
      { id: "keep-queued", accountId: "a-channels", accountLabel: "视频号", platform: "channels", videoPath: w2.video, videoName: "成片", title: "排队中", description: "", visibility: "public", status: "queued", step: "", reason: "", createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z", clickedAt: "", finishedAt: "" },
      ...Array.from({ length: 498 }, (_, i) => {
        const ts = new Date(baseTime + i * 60_000).toISOString();
        return {
          id: `mix-pub-${i}`, accountId: "a-douyin", accountLabel: "抖音号", platform: "douyin",
          videoPath: w2.video, videoName: "成片", title: `混排-${i}`, description: "", visibility: "public",
          status: "published", step: "", reason: "", createdAt: ts, updatedAt: ts, clickedAt: ts, finishedAt: ts
        };
      })
    ];
    fs.writeFileSync(path.join(dataDir2, "state.json"), JSON.stringify({ version: 1, jobs: mixedJobs }));
    const pMixed = w2.make();
    const mixedRes = pMixed.submit({ videos: [{ path: w2.video, name: "成片" }], accountIds: ["a-douyin"], title: "混排新提交" });
    assert.equal(mixedRes.created, 1);
    const mixedAfter = pMixed.snapshot().jobs;
    assert.equal(mixedAfter.length, 500);
    assert.equal(mixedAfter.some((j) => j.id === "keep-unknown"), true, "unknown 即使更早也不得被归档");
    assert.equal(mixedAfter.some((j) => j.id === "keep-queued"), true, "进行中/排队中不得被归档");
    assert.equal(mixedAfter.some((j) => j.id === "mix-pub-0"), false, "应归档最旧的 published");
    await w2.until(pMixed, finished);
    await pMixed.dispose();
    fs.rmSync(w.root, { recursive: true, force: true });
    fs.rmSync(w2.root, { recursive: true, force: true });
  }
  {
    // Stage 2: 同平台多号自动错片（staggerSamePlatform 默认开启）——跨平台可共用主力片，同平台不同账号自动错片防限流。
    const w = world();
    const v1 = path.join(w.root, "变体1.mp4"), v2 = path.join(w.root, "变体2.mp4"), v3 = path.join(w.root, "变体3.mp4");
    for (const f of [v1, v2, v3]) fs.writeFileSync(f, "mp4");
    const matrixAccounts = [
      { id: "dy-1", platform: "douyin", label: "抖音1号", status: "active" },
      { id: "dy-2", platform: "douyin", label: "抖音2号", status: "active" },
      { id: "dy-3", platform: "douyin", label: "抖音3号", status: "active" },
      { id: "ch-1", platform: "channels", label: "视频号主号", status: "active" }
    ];
    w.accounts.snapshot = () => ({ accounts: matrixAccounts });
    const p = w.make();

    // (a) 3 条成片发到 3 个抖音号 + 1 个视频号：默认创建 4 条（而非 12 条），3 个抖音号各拿不同成片，视频号跨平台复用变体1。
    const r1 = p.submit({
      videos: [{ path: v1, name: "变体1" }, { path: v2, name: "变体2" }, { path: v3, name: "变体3" }],
      accountIds: ["dy-1", "dy-2", "dy-3", "ch-1"],
      title: "商用清洁实测"
    });
    assert.equal(r1.staggered, true);
    assert.equal(r1.created, 4, "3 抖音 + 1 视频号默认一人一片共排 4 条");
    await w.until(p, finished);
    const snap1 = p.snapshot().jobs;
    const dyVideos1 = snap1.filter((j) => j.platform === "douyin").map((j) => j.videoName);
    assert.equal(new Set(dyVideos1).size, 3, `同平台 3 个抖音号必须分配 3 条不同视频: ${JSON.stringify(dyVideos1)}`);
    assert.equal(snap1.find((j) => j.accountId === "ch-1")?.videoName, "变体1", "跨平台单账号可正常复用第 1 条主力片");

    // (b) 成片少于同平台账号数（2 条新片发 3 个抖音号）：前 2 个抖音号各分 1 条新片，第 3 个自动防撞片跳过，绝不重复发同片。
    const v4 = path.join(w.root, "新片A.mp4"), v5 = path.join(w.root, "新片B.mp4");
    fs.writeFileSync(v4, "mp4"); fs.writeFileSync(v5, "mp4");
    const r2 = p.submit({
      videos: [{ path: v4, name: "新片A" }, { path: v5, name: "新片B" }],
      accountIds: ["dy-1", "dy-2", "dy-3"],
      title: "地库洗地机测试"
    });
    assert.equal(r2.created, 2, "2 条新片发 3 个同平台号只排 2 条，避免第 3 号撞片");
    assert.equal(r2.skipped.length, 1, "多余同平台号应记入防撞片跳过提示");
    await w.until(p, (s) => finished(s) && s.jobs.length === 6);

    // (c) 历史避重：dy-1 刚发过新片A、dy-2 刚发过新片B，再选 [新片A, 新片C] 给 [dy-1, dy-3]（次日）：dy-1 自动拿新片C，dy-3 拿新片A。
    let fakeNow = Date.now() + 2 * 86_400_000;
    const pNextDay = w.make({ now: () => fakeNow });
    const v6 = path.join(w.root, "新片C.mp4"); fs.writeFileSync(v6, "mp4");
    const r3 = pNextDay.submit({
      videos: [{ path: v4, name: "新片A" }, { path: v6, name: "新片C" }],
      accountIds: ["dy-1", "dy-3"],
      title: "次日新批次"
    });
    assert.equal(r3.created, 2);
    await w.until(pNextDay, (s) => finished(s) && s.jobs.length === 8);
    const nextJobs = pNextDay.snapshot().jobs.filter((j) => j.title === "次日新批次");
    assert.equal(nextJobs.find((j) => j.accountId === "dy-1")?.videoName, "新片C", "已发过新片A的 dy-1 应自动避开并分配新片C");
    assert.equal(nextJobs.find((j) => j.accountId === "dy-3")?.videoName, "新片A", "未发过新片A的 dy-3 分配新片A");

    // (d) 显式关闭 staggerSamePlatform: false 时，恢复全量笛卡尔积（2 片 × 2 号 = 4 条）。
    const v7 = path.join(w.root, "通发1.mp4"), v8 = path.join(w.root, "通发2.mp4");
    fs.writeFileSync(v7, "mp4"); fs.writeFileSync(v8, "mp4");
    const r4 = pNextDay.submit({
      videos: [{ path: v7, name: "通发1" }, { path: v8, name: "通发2" }],
      accountIds: ["dy-1", "dy-2"],
      title: "显式全量排发",
      staggerSamePlatform: false
    });
    assert.equal(r4.staggered, false);
    assert.equal(r4.created, 4);
    await w.until(pNextDay, (s) => finished(s) && s.jobs.length === 12);

    // (e) 15 个矩阵账号 × 15 条变体成片（15×15=225 > 100，但一人一片实际仅 15 条 <= 100）：不得误报 SOCIAL_SUBMIT_TOO_LARGE。
    const acc15 = Array.from({ length: 15 }, (_, i) => ({ id: `m-${i}`, platform: i < 8 ? "douyin" : "channels", label: `矩阵${i}`, status: "active" }));
    w.accounts.snapshot = () => ({ accounts: acc15 });
    const vid15 = Array.from({ length: 15 }, (_, i) => {
      const fp = path.join(w.root, `mvid-${i}.mp4`);
      fs.writeFileSync(fp, "mp4");
      return { path: fp, name: `矩阵片${i}` };
    });
    const r5 = pNextDay.submit({ videos: vid15, accountIds: acc15.map((a) => a.id), title: "15机矩阵错片" });
    assert.equal(r5.created, 15, "15 号 × 15 片在错片模式下实际仅排 15 条，应顺利通过");
    await w.until(pNextDay, (s) => finished(s) && s.jobs.length === 27);

    // (f) 盲审回归：已发满 2 条的账号跳过时不得吞掉同平台第 2 个账号可用的成片槽位，且保留 finishedVideoId 供前端同名变体对齐。
    w.accounts.snapshot = () => ({ accounts: matrixAccounts.slice(0, 2) });
    const vSlotA = path.join(w.root, "slotA.mp4"), vSlotB = path.join(w.root, "slotB.mp4");
    fs.writeFileSync(vSlotA, "mp4"); fs.writeFileSync(vSlotB, "mp4");
    const fidA = "finished_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", fidB = "finished_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    pNextDay.submit({ videos: [{ finishedVideoId: fidA, path: vSlotA, name: "同名混剪" }], accountIds: ["dy-1"], title: "槽位不误吞" });
    await w.until(pNextDay, (s) => finished(s) && s.jobs.length === 28);
    pNextDay.submit({ videos: [{ finishedVideoId: fidB, path: vSlotB, name: "同名混剪" }, { finishedVideoId: fidA, path: vSlotA, name: "同名混剪" }], accountIds: ["dy-1", "dy-2"], title: "槽位不误吞" });
    await w.until(pNextDay, (s) => finished(s) && s.jobs.length === 30);
    // 此时 dy-1 已发过 fidA + fidB，dy-2 只发过 fidA；再次提交 [fidA, fidB] 给 [dy-1, dy-2]：dy-1 跳过且不得霸占 fidB，dy-2 必须拿到 fidB！
    const rSlot = pNextDay.submit({
      videos: [{ finishedVideoId: fidA, path: vSlotA, name: "同名混剪" }, { finishedVideoId: fidB, path: vSlotB, name: "同名混剪" }],
      accountIds: ["dy-1", "dy-2"],
      title: "槽位不误吞"
    });
    assert.equal(rSlot.created, 1, "dy-1 重复跳过时不得误吞 dy-2 可用的 fidB 槽位");
    await w.until(pNextDay, (s) => finished(s) && s.jobs.length === 31);
    assert.equal(pNextDay.snapshot().jobs[0].accountId, "dy-2");
    assert.equal(pNextDay.snapshot().jobs[0].finishedVideoId, fidB, "job 快照应保留不透明 finishedVideoId 区分同名变体");

    await p.dispose();
    await pNextDay.dispose();
    fs.rmSync(w.root, { recursive: true, force: true });
  }
  console.log("social publisher self-check passed");
})().catch((error) => { console.error(error); process.exit(1); });
