const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createSocialAccounts, loggedIn } = require("./social-accounts.cjs");
const { findBrowser, launchBrowser } = require("./social-browser.cjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 登录识别只看「有没有该平台、未过期、有值的登录 Cookie」；别的平台、过期、相似域名都不算。
const now = Date.parse("2026-10-26T00:00:00Z");
const future = now / 1000 + 86400, past = now / 1000 - 1;
assert.equal(loggedIn("douyin", [{ name: "sessionid", value: "x", domain: ".douyin.com", expires: future }], now), true);
assert.equal(loggedIn("douyin", [{ name: "sessionid", value: "x", domain: ".douyin.com", expires: -1 }], now), true, "会话 Cookie 也算");
assert.equal(loggedIn("douyin", [{ name: "sessionid", value: "x", domain: ".douyin.com", expires: past }], now), false, "过期的登录不算");
assert.equal(loggedIn("douyin", [{ name: "sessionid", value: "", domain: ".douyin.com" }], now), false, "空值不算");
assert.equal(loggedIn("douyin", [{ name: "sessionid", value: "x", domain: ".evil-douyin.com" }], now), false, "相似域名不算");
assert.equal(loggedIn("channels", [{ name: "sessionid", value: "x", domain: ".douyin.com" }], now), false, "别的平台的 Cookie 不算");
assert.equal(loggedIn("xiaohongshu", [{ name: "web_session", value: "x", domain: ".xiaohongshu.com" }], now), false, "小红书游客会话不算登录");
assert.equal(loggedIn("kuaishou", [{ name: "userId", value: "1", domain: ".kuaishou.com" }], now), true);

// 先找 Chrome，没有再用 Edge；都没有时为空。
const env = { ProgramFiles: "C:\\PF", "ProgramFiles(x86)": "C:\\PF86", LOCALAPPDATA: "C:\\LA" };
assert.equal(findBrowser(env, (file) => file.endsWith("msedge.exe") || file === path.join("C:\\LA", "Google", "Chrome", "Application", "chrome.exe")), path.join("C:\\LA", "Google", "Chrome", "Application", "chrome.exe"));
assert.equal(findBrowser(env, (file) => file.endsWith("msedge.exe")), path.join("C:\\PF", "Microsoft", "Edge", "Application", "msedge.exe"));
assert.equal(findBrowser(env, () => false), "");

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "social-accounts-"));
  const cookies = new Map(), launches = [], tabs = new Map();
  // 假浏览器：按资料目录保存 Cookie，记录每次启动的参数。
  const launch = ({ profileDir, url, headless }) => {
    let closedResolve; const closed = new Promise((resolve) => { closedResolve = resolve; });
    const browser = { profileDir, url, headless, isClosedFlag: false,
      send: async (method, params = {}, sessionId) => {
        // 登录窗口只看标签页地址（视频号/小红书），不接管页面。
        // 标签页：地址末尾带 #loading 表示还在加载。
        if (method === "Target.getTargets") return { targetInfos: (tabs.get(profileDir) || []).map((url, index) => ({ type: "page", url: url.replace(/#loading$/, ""), targetId: `tab-${index}` })) };
        if (method === "Target.attachToTarget") return { sessionId: params.targetId };
        if (method === "Runtime.evaluate") {
          const url = (tabs.get(profileDir) || [])[Number(String(sessionId).replace("tab-", ""))] || "";
          return { result: { value: params.expression === "location.href" ? url.replace(/#loading$/, "") : (/#loading$/.test(url) ? "loading" : "complete") } };
        }
        assert.equal(method, "Storage.getCookies", "只读浏览器级 Cookie，不接管页面"); return { cookies: cookies.get(profileDir) || [] }; },
      close: async () => { if (!browser.isClosedFlag) { browser.isClosedFlag = true; closedResolve(); } },
      isClosed: () => browser.isClosedFlag, closed };
    launches.push(browser); return browser;
  };
  // The platform's own page, as the hidden refresh window sees it: signed out, signed in, or unclear (throws).
  const platformPage = { verdict: false, probes: [] };
  const probe = async (browser, platform) => { platformPage.probes.push({ headless: browser.headless, platform }); if (platformPage.verdict instanceof Error) throw platformPage.verdict; return platformPage.verdict; };
  const accounts = createSocialAccounts({ dataDir, launch, executable: "chrome.exe", pollMs: 5, probe });

  const first = (await accounts.add({ platform: "douyin", label: "" })).accounts[0];
  assert.equal(first.label, "抖音账号1", "没填备注名时按平台编号");
  assert.equal(first.loggingIn, true);
  assert.equal(launches[0].url, "https://www.douyin.com/", "抖音在主站登录（养号就在主站跑；竞品同样在主站登录，2026-10-29）");
  assert.ok(!launches[0].headless, "登录用可见的 Chrome 窗口");
  assert.equal(launches[0].profileDir, path.join(dataDir, "profiles", first.id), "每个账号单独的浏览器资料目录");

  // 登录页白屏：先自动刷新一次，还是白的才提示客户并上报；有内容就不打扰；关窗后提示消失。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "social-blank-")), pages = [], reloads = [];
    let body = { ready: "complete", text: 0, media: 0 }, shut, noTarget = false;
    const blankLaunch = () => { let gone = false; const closedOne = new Promise((resolve) => { shut = () => { gone = true; resolve(); }; });
      return { isClosed: () => gone, closed: closedOne, close: async () => shut(), send: async (method) => {
        if (method === "Target.getTargets") return { targetInfos: noTarget ? [] : [{ type: "page", url: "https://www.douyin.com/", targetId: "t" }] };
        if (method === "Target.attachToTarget") return { sessionId: "s" };
        if (method === "Runtime.evaluate") { if (body === null) throw new Error("stuck"); return { result: { value: JSON.stringify(body) } }; }
        if (method === "Page.reload") reloads.push(1);
        return { cookies: [] }; } }; };
    const one = createSocialAccounts({ dataDir: dir, launch: blankLaunch, executable: "chrome.exe", pollMs: 1000, blankMs: 20, onPage: (item) => pages.push(item) });
    const { id } = (await one.add({ platform: "douyin" })).accounts[0];
    const blankNow = () => one.snapshot().accounts[0].loginBlank;
    for (let i = 0; i < 100 && pages.length < 1; i += 1) await sleep(5);
    assert.equal(pages[0].outcome, "blank_reloaded"); assert.equal(reloads.length, 1); assert.equal(blankNow(), false, "第一次只自动刷新，不打扰客户");
    body = null;
    for (let i = 0; i < 100 && pages.length < 2; i += 1) await sleep(5);
    assert.equal(pages[1].outcome, "blank"); assert.equal(blankNow(), true, "页面不回话也算白屏"); assert.equal(reloads.length, 1, "只刷新一次");
    body = { ready: "complete", text: 900, media: 12 };
    for (let i = 0; i < 100 && pages.length < 3; i += 1) await sleep(5);
    assert.equal(pages[2].outcome, "shown_after_reload"); assert.equal(blankNow(), false, "后来出来了就不再提示");
    assert.ok(!JSON.stringify(pages).includes("http"), "不带网址和页面文字");
    shut(); await sleep(20);
    // 还在加载（网慢）：第一次不刷新，第二次还白才刷新。
    pages.length = 0; reloads.length = 0; body = { ready: "loading", text: -1, media: 0 };
    await one.login(id);
    for (let i = 0; i < 100 && pages.length < 1; i += 1) await sleep(2);
    assert.equal(pages[0].outcome, "blank_loading"); assert.equal(reloads.length, 0, "还在加载就不刷新，免得从头下");
    for (let i = 0; i < 100 && pages.length < 2; i += 1) await sleep(2);
    assert.equal(pages[1].outcome, "blank_reloaded"); assert.equal(blankNow(), false, "刚刷新就不提示"); assert.equal(reloads.length, 1);
    for (let i = 0; i < 100 && pages.length < 3; i += 1) await sleep(2);
    assert.equal(pages[2].outcome, "blank"); assert.equal(blankNow(), true); shut(); await sleep(20);
    // 窗口里没有页面、浏览器不回话，也要继续看并上报。
    pages.length = 0; noTarget = true; await one.login(id);
    for (let i = 0; i < 100 && pages.length < 3; i += 1) await sleep(5);
    assert.deepEqual(pages.slice(0, 3).map((item) => item.outcome), ["blank_loading", "blank", "blank"]); assert.equal(pages[0].onPlatform, false);
    shut(); await sleep(20); assert.equal(one.snapshot().accounts.find((item) => item.id === id).loginBlank, false);
    await one.dispose(); fs.rmSync(dir, { recursive: true, force: true });
  }

  // 扫码完成：出现登录 Cookie 后识别为已登录，窗口自动关闭。
  cookies.set(launches[0].profileDir, [{ name: "sessionid", value: "secret-token", domain: ".douyin.com", expires: Date.now() / 1000 + 3600 }]);
  for (let i = 0; i < 400 && !launches[0].isClosed(); i++) await sleep(10);
  assert.equal(launches[0].isClosed(), true, "登录后窗口自动关闭");
  await sleep(20);
  let state = accounts.snapshot();
  assert.equal(state.accounts[0].status, "active");
  assert.equal(state.accounts[0].loggingIn, false);
  assert.ok(state.accounts[0].lastLoginAt);
  assert.equal(fs.readFileSync(path.join(dataDir, "state.json"), "utf8").includes("secret-token"), false, "落盘记录里没有登录凭据");

  // 同平台多账号；用户没扫码就关了窗口，保持待登录。
  await accounts.add({ platform: "douyin", label: "  门店号  " });
  assert.equal(accounts.snapshot().accounts[1].label, "门店号");
  await launches[launches.length - 1].close();
  await sleep(20);
  assert.equal(accounts.snapshot().accounts[1].status, "login_required");

  // 登录失效：刷新时用无界面浏览器读同一资料目录，Cookie 没了显示失效。
  cookies.delete(launches[0].profileDir);
  const before = launches.length;
  state = await accounts.refresh();
  assert.deepEqual(state.accounts.map((item) => item.status), ["expired", "login_required"]);
  assert.ok(launches.slice(before).every((browser) => browser.headless && browser.isClosed()), "刷新用无界面浏览器，读完即关");

  // 2026-10-29 客户现场：本机还留着登录 Cookie，平台却要求重新扫码。平台的说法优先。
  const staleCookie = [{ name: "sessionid", value: "old-session", domain: ".douyin.com", expires: Date.now() / 1000 + 86400 * 30 }];
  cookies.set(launches[0].profileDir, staleCookie);
  assert.equal((await accounts.refresh()).accounts[0].status, "active", "只有 Cookie 时仍按 Cookie 显示");
  accounts.markSignedOut(first.id);
  assert.equal(accounts.snapshot().accounts[0].status, "expired", "发布时平台跳到登录页，账号立刻显示需要重新登录");
  assert.equal((await accounts.refresh()).accounts[0].status, "expired", "刷新时旧 Cookie 还在，也不能再显示已登录");
  await accounts.login(first.id);
  const relogin = launches[launches.length - 1];
  await sleep(80);
  assert.equal(relogin.isClosed(), false, "打开登录窗口时的旧 Cookie 不算登录，窗口不会自己关掉");
  cookies.set(relogin.profileDir, [{ ...staleCookie[0], value: "new-session" }]);
  for (let i = 0; i < 400 && !relogin.isClosed(); i++) await sleep(10);
  assert.equal(relogin.isClosed(), true, "扫码换了新的登录 Cookie 才算重新登录");
  await sleep(20);
  assert.equal(accounts.snapshot().accounts[0].status, "active");
  assert.equal(fs.readFileSync(path.join(dataDir, "state.json"), "utf8").includes("session"), false, "比较只在内存里做，不落盘凭据");
  cookies.delete(launches[0].profileDir);
  await accounts.refresh();
  assert.equal(platformPage.probes.length, 2, "只有 Cookie 看起来已登录时才开平台页面核对（上面两次），Cookie 没了不再核对");

  // 刷新状态时核对平台本身：Cookie 还在、平台发布页却跳到登录页，就显示需要重新登录。
  cookies.set(launches[0].profileDir, [{ ...staleCookie[0], value: "kept-session" }]);
  platformPage.probes.length = 0;
  platformPage.verdict = new Error("page did not load");
  assert.equal((await accounts.refresh()).accounts[0].status, "active", "平台页面没打开时不下结论，按 Cookie 显示");
  platformPage.verdict = true;
  assert.equal((await accounts.refresh()).accounts[0].status, "expired");
  assert.deepEqual(platformPage.probes[0], { headless: true, platform: "douyin" }, "在读 Cookie 的那个无界面窗口里核对");
  cookies.delete(launches[0].profileDir);
  platformPage.verdict = false;
  await accounts.refresh();

  // 上传卡住的账号只标红提醒，照样能选；下次发成功就去掉标记。
  accounts.markUploadTrouble(first.id);
  assert.ok(accounts.snapshot().accounts[0].uploadTroubleAt);
  accounts.clearUploadTrouble(first.id);
  assert.equal(accounts.snapshot().accounts[0].uploadTroubleAt, undefined);

  // 重启后记录还在；删除账号会删掉它的浏览器资料目录。
  await accounts.dispose();
  const reopened = createSocialAccounts({ dataDir, launch, executable: "chrome.exe", pollMs: 5, probe });
  assert.equal(reopened.snapshot().accounts.length, 2);
  const profile = path.join(dataDir, "profiles", first.id);
  fs.mkdirSync(profile, { recursive: true }); fs.writeFileSync(path.join(profile, "Cookies"), "x");
  await reopened.remove(first.id);
  assert.equal(fs.existsSync(profile), false, "删除账号同时删除这台电脑上的登录资料");
  assert.equal(reopened.snapshot().accounts.length, 1);
  await assert.rejects(reopened.login("not-an-id"), { code: "SOCIAL_ACCOUNT_NOT_FOUND" });
  assert.throws(() => reopened.add({ platform: "weibo" }), { code: "SOCIAL_PLATFORM_INVALID" });
  await reopened.dispose();

{
    // 小红书：账号本来就登录着，窗口里停在创作者中心不跳登录页 → 列表也改成已登录（不用重新扫码，Cookie 不变）。
    // 2026-11-13 客户电脑：窗口里是登录状态，列表却一直显示未登录。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "social-accounts-gate-")), checks = [];
    const gated = createSocialAccounts({ dataDir: dir, launch, executable: "chrome.exe", pollMs: 5, probe, onCheck: (check) => checks.push(check) });
    const xhs = (await gated.add({ platform: "xiaohongshu" })).accounts[0];
    const window = launches.at(-1);
    await window.close(); await sleep(20);
    const login = [{ name: "galaxy_creator_session_id", value: "old", domain: ".xiaohongshu.com", expires: Date.now() / 1000 + 3600 }];
    cookies.set(window.profileDir, login);
    // 后台核对说平台要求重新登录（例如被当成机器人）：状态卡在未登录。
    platformPage.verdict = true; await gated.refresh(); platformPage.verdict = false;
    assert.notEqual(gated.snapshot().accounts[0].status, "active");
    await gated.login(xhs.id);
    const again = launches.at(-1);
    // 页面还在加载（网慢、平台还没来得及跳登录页）：不下结论。
    tabs.set(again.profileDir, ["https://creator.xiaohongshu.com/new/home#loading"]);
    await sleep(120);
    assert.notEqual(gated.snapshot().accounts[0].status, "active", "加载中不算已登录");
    // 网址参数里带 login 的正常页面不是登录页。
    tabs.set(again.profileDir, ["https://creator.xiaohongshu.com/new/home?source=login"]);
    for (let i = 0; i < 400 && gated.snapshot().accounts[0].status !== "active"; i++) await sleep(10);
    assert.equal(gated.snapshot().accounts[0].status, "active", "窗口里确认已登录，列表跟着变");
    assert.equal(again.isClosed(), false, "已登录不自动关窗口，用户自己关");
    await again.close(); await sleep(20);
    assert.equal(gated.snapshot().accounts[0].status, "active", "关窗口后仍是已登录");
    assert.ok(checks.some((check) => check.source === "login_window" && check.verdict === "still_signed_in"));

    // 反过来：Cookie 还在，但窗口一直停在登录页（平台已让账号下线）→ 列表改成未登录。
    await gated.login(xhs.id);
    const third = launches.at(-1);
    tabs.set(third.profileDir, ["https://creator.xiaohongshu.com/login?redirectReason=401"]);
    for (let i = 0; i < 400 && gated.snapshot().accounts[0].status === "active"; i++) await sleep(10);
    assert.equal(gated.snapshot().accounts[0].status, "expired", "窗口显示登录页，列表改为未登录");
    // 扫码后 Cookie 变了：恢复已登录并自动关窗口。
    cookies.set(third.profileDir, [{ ...login[0], value: "new" }]);
    for (let i = 0; i < 400 && !third.isClosed(); i++) await sleep(10);
    await sleep(20);
    assert.equal(gated.snapshot().accounts[0].status, "active");
    // 日志只有平台、哪个检查、结论、状态；不含 Cookie 值。
    assert.ok(checks.length > 0 && checks.every((check) => JSON.stringify(Object.keys(check).sort()) === JSON.stringify(["platform", "source", "status", "verdict"])
      && !Object.values(check).some((value) => ["old", "new", "secret-token"].includes(value))), JSON.stringify(checks));
    // 同一个窗口里先确认已登录，之后平台把账号踢下线（跳到登录页）：也要改成未登录。
    await gated.login(xhs.id);
    const fourth = launches.at(-1);
    tabs.set(fourth.profileDir, ["https://creator.xiaohongshu.com/new/home"]);
    for (let i = 0; i < 400 && !checks.some((check) => check.verdict === "still_signed_in" && checks.indexOf(check) > checks.length - 3); i++) await sleep(10);
    tabs.set(fourth.profileDir, ["https://creator.xiaohongshu.com/login"]);
    for (let i = 0; i < 400 && gated.snapshot().accounts[0].status === "active"; i++) await sleep(10);
    assert.equal(gated.snapshot().accounts[0].status, "expired", "确认之后被踢下线也能看出来");
    await fourth.close(); await sleep(20);
    tabs.clear(); await gated.dispose(); fs.rmSync(dir, { recursive: true, force: true });
  }

  {
    // 登录状态只存在网页自己存储里的平台（DeepSeek 2026-11-26）：后台检查时打开一个该站的小页面读一下，读完关掉；
    // 值够长才算登录，短的（游客的空记录）不算。
    const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "social-accounts-storage-"));
    const site = { token: "x".repeat(92), opened: [], closed: [] };
    const storageLaunch = ({ profileDir, headless }) => {
      let pageUrl = "about:blank";
      return { profileDir, headless, closed: new Promise(() => {}), isClosed: () => false, close: async () => {},
        send: async (method, params = {}) => {
          if (method === "Storage.getCookies") return { cookies: [] };
          if (method === "Target.getTargets") return { targetInfos: [] };
          if (method === "Target.createTarget") { site.opened.push(params.url); return { targetId: "t1" }; }
          if (method === "Target.attachToTarget") return { sessionId: "s1" };
          if (method === "Page.navigate") { pageUrl = params.url; return {}; }
          if (method === "Runtime.evaluate") return { result: { value: params.expression === "location.href" ? pageUrl : site.token } };
          if (method === "Target.closeTarget") { site.closed.push(params.targetId); return {}; }
          return {};
        } };
    };
    const platforms = { ds: { name: "DeepSeek", home: "https://chat.deepseek.com/", hosts: ["chat.deepseek.com"], loginCookies: ["storage:userToken"], loginStorage: { url: "https://chat.deepseek.com/favicon.svg", key: "userToken", minLength: 40 } } };
    fs.mkdirSync(storageDir, { recursive: true });
    fs.writeFileSync(path.join(storageDir, "state.json"), JSON.stringify({ version: 1, accounts: [{ id: "11111111-1111-1111-1111-111111111111", platform: "ds", label: "DeepSeek账号1", status: "login_required", createdAt: "", lastLoginAt: "", checkedAt: "" }] }));
    const store = createSocialAccounts({ dataDir: storageDir, launch: storageLaunch, executable: "chrome.exe", platforms, probe: async () => false });
    assert.equal((await store.refresh()).accounts[0].status, "active", "网页存储里有登录记录就算已登录");
    assert.deepEqual(site.closed, ["t1"], "读完把小页面关掉");
    site.token = "{\"value\":null}";
    assert.notEqual((await store.refresh()).accounts[0].status, "active", "游客的空记录不算登录");
    await store.dispose();
    fs.rmSync(storageDir, { recursive: true, force: true });
  }

  // 浏览器启动触发 error（例如 EACCES / 杀毒拦截）时，browser.closed 也必须 settle，避免账号永久卡在 loggingIn / SOCIAL_ACCOUNT_BUSY。
  {
    const errDir = fs.mkdtempSync(path.join(os.tmpdir(), "social-spawn-err-"));
    const spawnProcess = () => {
      const child = new EventEmitter();
      const writer = Object.assign(new EventEmitter(), { write() {} });
      const reader = Object.assign(new EventEmitter(), { setEncoding() {} });
      child.stdio = [null, null, null, writer, reader];
      child.kill = () => {};
      setTimeout(() => {
        child.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));
        child.emit("exit", 1);
      }, 10);
      return child;
    };
    const browser = launchBrowser({ executable: "chrome.exe", profileDir: path.join(errDir, "p1"), spawnProcess });
    const pendingSend = browser.send("Storage.getCookies");
    await assert.rejects(pendingSend, { code: "SOCIAL_BROWSER_MISSING" }, "启动失败时挂起的请求应报错");
    await browser.closed;
    assert.equal(browser.isClosed(), true, "error 事件后浏览器状态为已关闭");

    let sawLoggingIn = false, postCloseEmitted = false;
    const spawnAccounts = createSocialAccounts({
      dataDir: errDir,
      executable: "chrome.exe",
      pollMs: 50,
      onChange: (snap) => {
        if (snap.accounts[0]?.loggingIn) sawLoggingIn = true;
        else if (sawLoggingIn) postCloseEmitted = true;
      },
      launch: (opts) => launchBrowser({ ...opts, spawnProcess })
    });
    const added = (await spawnAccounts.add({ platform: "douyin", label: "启动失败号" })).accounts[0];
    for (let i = 0; i < 100 && !postCloseEmitted; i++) await sleep(10);
    assert.equal(postCloseEmitted, true, "spawn error 后应触发状态更新");
    assert.equal(spawnAccounts.snapshot().accounts[0].loggingIn, false, "spawn error 后 loggingIn 必须清除");
    const release = spawnAccounts.lease(added.id);
    release();
    await spawnAccounts.dispose();
    fs.rmSync(errDir, { recursive: true, force: true });
  }

  // 删除账号进行中（removing）时，refresh() 必须跳过该账号，不能对正在删除的资料目录启动无界面浏览器。
  {
    const rmDir = fs.mkdtempSync(path.join(os.tmpdir(), "social-refresh-removing-"));
    const rmLaunches = [];
    let releaseClose;
    const rmLaunch = ({ profileDir, headless }) => {
      let resolveClosed;
      const closed = new Promise((resolve) => { resolveClosed = resolve; });
      const b = {
        profileDir, headless, closed, isClosedFlag: false,
        send: async () => ({ cookies: [] }),
        isClosed: () => b.isClosedFlag,
        close: async () => {
          if (!headless) await new Promise((resolve) => { releaseClose = resolve; });
          b.isClosedFlag = true;
          resolveClosed();
        }
      };
      rmLaunches.push(b);
      return b;
    };
    const rmAccounts = createSocialAccounts({ dataDir: rmDir, launch: rmLaunch, executable: "chrome.exe", pollMs: 1000, probe: async () => false });
    const acc = (await rmAccounts.add({ platform: "douyin", label: "待删号" })).accounts[0];
    assert.equal(rmLaunches.length, 1);
    const removingPromise = rmAccounts.remove(acc.id);
    for (let i = 0; i < 50 && !releaseClose; i++) await sleep(5);
    assert.ok(releaseClose, "remove 正在等待浏览器关闭（removing 状态）");
    await rmAccounts.refresh();
    assert.equal(rmLaunches.length, 1, "removing 中的账号不能被 refresh 启动无界面浏览器");
    releaseClose();
    await removingPromise;
    assert.equal(rmAccounts.snapshot().accounts.length, 0);
    await rmAccounts.dispose();
    fs.rmSync(rmDir, { recursive: true, force: true });
  }

  // target: "works" 打开作品管理后台 URL，且即便是新 cookie 也不会在 1.5s 后自动关闭窗口。
  {
    const wDir = fs.mkdtempSync(path.join(os.tmpdir(), "social-works-"));
    const wLaunches = [];
    let closedCount = 0;
    let cookieVal = "init";
    const wLaunch = ({ profileDir, url, headless }) => {
      let resolveClosed;
      const closed = new Promise((resolve) => { resolveClosed = resolve; });
      const b = {
        profileDir, url, headless, closed, isClosedFlag: false,
        send: async (method) => method === "Storage.getCookies" ? { cookies: [{ name: "z_c0", value: cookieVal, domain: ".zhihu.com", path: "/" }] } : {},
        isClosed: () => b.isClosedFlag,
        close: async () => { closedCount++; b.isClosedFlag = true; resolveClosed(); }
      };
      wLaunches.push(b);
      return b;
    };
    const wPlatforms = { zhihu: { name: "知乎", home: "https://www.zhihu.com/signin", worksUrl: "https://www.zhihu.com/creator/manage/creation/article", hosts: ["zhihu.com"], loginCookies: ["z_c0"] } };
    fs.writeFileSync(path.join(wDir, "state.json"), JSON.stringify({ version: 1, accounts: [{ id: "11111111-1111-1111-1111-111111111111", platform: "zhihu", label: "知乎号", status: "active", createdAt: "", lastLoginAt: "", checkedAt: "" }] }));
    const wAccounts = createSocialAccounts({ dataDir: wDir, launch: wLaunch, executable: "chrome.exe", platforms: wPlatforms, pollMs: 20, probe: async () => false });
    await wAccounts.login("11111111-1111-1111-1111-111111111111", { target: "works" });
    assert.equal(wLaunches[0].url, "https://www.zhihu.com/creator/manage/creation/article", "target=works 应打开作品后台 URL");
    cookieVal = "refreshed";
    await sleep(1700);
    assert.equal(closedCount, 0, "打开作品后台核实时即使 cookie 更新也不能自动关闭窗口");
    await wAccounts.dispose();
    fs.rmSync(wDir, { recursive: true, force: true });
  }

  // 小红书新版登录 Cookie（2026-12-30 实测）：认 id_token，不认访客 Cookie（含 web_session）。
  const future = Math.floor(Date.now() / 1000) + 3600;
  assert.equal(loggedIn("xiaohongshu", [{ name: "id_token", value: "v", domain: ".xiaohongshu.com", expires: future }]), true, "小红书应识别 id_token");
  assert.equal(loggedIn("xiaohongshu", [
    { name: "a1", value: "v", domain: ".xiaohongshu.com", expires: future },
    { name: "webId", value: "v", domain: ".xiaohongshu.com", expires: future },
    { name: "gid", value: "v", domain: ".xiaohongshu.com", expires: future },
    { name: "_gray_did", value: "v", domain: "creator.xiaohongshu.com", expires: future },
    { name: "web_session", value: "v", domain: ".xiaohongshu.com", expires: future }
  ]), false, "小红书访客 Cookie 不能误判为已登录");

  // 没装浏览器时界面能提示。
  assert.equal(createSocialAccounts({ dataDir, launch, executable: "" }).snapshot().browserReady, false);

  // 记录文件损坏时保留原文件并报错，不覆盖。
  fs.writeFileSync(path.join(dataDir, "state.json"), "{broken");
  assert.throws(() => createSocialAccounts({ dataDir, launch }), { code: "SOCIAL_STATE_INVALID" });
  assert.equal(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"), "{broken");
  fs.rmSync(dataDir, { recursive: true, force: true });
  console.log("social accounts self-check passed");
})().catch((error) => { console.error(error); process.exit(1); });
