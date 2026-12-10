const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { reportPublishFailure, registerSocialPublishIpc } = require("./social-publish-ipc.cjs");
const { createDiagnosticLogger } = require("./diagnostics.cjs");
const { createFailureCapsules } = require("./failure-capsule.cjs");

// A publish failure becomes a failure capsule with the page screenshot, so a
// 视频号 problem on a customer computer arrives without anyone exporting logs.
(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "social-publish-ipc-"));
  const logger = createDiagnosticLogger({ rootDir: root });
  const capsules = createFailureCapsules({ rootDir: root, logger, settleMs: 5, home: root, captureScreen: async () => {} });
  capsules.start();
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("page")]);
  reportPublishFailure({ logger, evidenceDir: path.join(root, "failure-evidence") },
    { platform: "channels", code: "SOCIAL_PAGE_NOT_LOADED", step: "上传视频", clicked: false, pageUrl: "https://channels.weixin.qq.com/platform/post/create", screenshot: png.toString("base64"),
      network: { failed: ["res.wx.qq.com:Script:ERR_ABORTED:x2"], slow: ["res.wx.qq.com:Stylesheet:slow"], rejected: ["channels.weixin.qq.com:XHR:403"] },
      notices: ["该账号存在异常，暂时无法发表"] });
  await new Promise((resolve) => setTimeout(resolve, 80));
  const [capsule] = fs.readdirSync(capsules.directory).filter((name) => /^[a-f0-9-]{36}\.json$/.test(name)).map((name) => JSON.parse(fs.readFileSync(path.join(capsules.directory, name), "utf8")));
  assert.equal(capsule?.module, "social_publish");
  assert.equal(capsule.code, "social_page_not_loaded");
  // Which resources failed tells a network or proxy problem from a changed page, without a second look at the customer computer.
  assert.deepEqual(capsule.details.failed_request_kind, ["res.wx.qq.com:Script:ERR_ABORTED:x2"]);
  assert.deepEqual(capsule.details.slow_request_kind, ["res.wx.qq.com:Stylesheet:slow"]);
  assert.deepEqual(capsule.details.rejected_request_kind, ["channels.weixin.qq.com:XHR:403"]);
  // What the platform said on screen travels with the screenshot (the log itself keeps no free text).
  assert.deepEqual(capsule.evidence[0].notes, ["该账号存在异常，暂时无法发表"]);
  assert.equal(capsule.details.platform_kind, "channels");
  assert.equal(capsule.details.step_code, "upload");
  assert.equal(capsule.details.page_kind, "platform.post.create");
  assert.equal(capsule.evidence.length, 1, "the page screenshot travels with the failure");
  assert.equal(capsule.evidence[0].hasImage, true);
  // Being asked to log in again is the platform's normal answer: counted, not filed.
  reportPublishFailure({ logger, evidenceDir: "" }, { platform: "channels", code: "SOCIAL_LOGIN_REQUIRED", step: "打开平台", clicked: false, pageUrl: "", screenshot: "" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(fs.readdirSync(capsules.directory).filter((name) => /^[a-f0-9-]{36}\.json$/.test(name)).length, 1);
  assert.ok(logger.readRecent(20).some((entry) => entry.event === "job_failed" && entry.code === "social_login_required" && entry.level === "warn"));
  capsules.stop();

  // submitFinished: 允许最多 80 个账号（不静默截断到 40），超过 20 条视频或 80 个账号时返回明确校验错误。
  {
    const ipcRoot = fs.mkdtempSync(path.join(os.tmpdir(), "social-publish-ipc-limit-"));
    const videoFile = path.join(ipcRoot, "demo.mp4");
    fs.writeFileSync(videoFile, "fake-mp4");
    const platforms = ["douyin", "kuaishou", "xiaohongshu", "channels"];
    const accountList = Array.from({ length: 81 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      platform: platforms[i % 4],
      label: `账号${i + 1}`,
      status: "active"
    }));
    const accounts = {
      snapshot: () => ({ platforms: [], browserReady: true, accounts: accountList }),
      profileDir: (id) => path.join(ipcRoot, "profiles", id),
      lease: () => { throw Object.assign(new Error("busy"), { code: "SOCIAL_ACCOUNT_BUSY" }); }
    };
    const handlers = new Map();
    const ipcMain = {
      handle: (channel, fn) => handlers.set(channel, fn),
      removeHandler: (channel) => handlers.delete(channel)
    };
    const fakeFrame = {};
    const fakeWebContents = { mainFrame: fakeFrame, send: () => {} };
    const fakeWin = { isDestroyed: () => false, webContents: fakeWebContents };
    const ipc = registerSocialPublishIpc({
      ipcMain,
      dataDir: path.join(ipcRoot, "publish"),
      accounts,
      resolveFinishedVideo: async () => videoFile,
      getMainWindow: () => fakeWin,
      publisherOptions: { executable: "chrome.exe", timing: { busyRetry: 60_000 } }
    });
    const vid = (n) => ({ finishedVideoId: `finished_${String(n).padStart(32, "0")}`, name: `视频${n}` });
    const submitHandler = handlers.get("social-publish:submit");
    const event = { sender: fakeWebContents, senderFrame: fakeFrame };

    // 45 个账号 × 1 条视频：不应被静默截断为 40 条，应全部创建 45 条。
    const ok45 = await submitHandler(event, {
      videos: [vid(1)],
      accountIds: accountList.slice(0, 45).map((a) => a.id),
      title: "测试标题",
      visibility: "public"
    });
    assert.equal(ok45.ok, true, `45 账号提交应成功: ${ok45.error || ""}`);
    assert.equal(ok45.state.created, 45, "45 个账号应全部入队，不能静默截断到 40");

    // 超过 20 条视频：返回明确错误而不是静默丢弃第 21 条。
    const overVideos = await submitHandler(event, {
      videos: Array.from({ length: 21 }, (_, i) => vid(i + 1)),
      accountIds: [accountList[0].id],
      title: "测试标题",
      visibility: "public"
    });
    assert.equal(overVideos.ok, false);
    assert.equal(overVideos.code, "SOCIAL_SUBMIT_TOO_LARGE");
    assert.match(overVideos.error, /20/);

    // 超过 80 个账号：返回明确错误而不是静默丢弃第 81 个。
    const overAccounts = await submitHandler(event, {
      videos: [vid(2)],
      accountIds: accountList.map((a) => a.id),
      title: "测试标题",
      visibility: "public"
    });
    assert.equal(overAccounts.ok, false);
    assert.equal(overAccounts.code, "SOCIAL_SUBMIT_TOO_LARGE");
    assert.match(overAccounts.error, /80/);

    await ipc.dispose();
    fs.rmSync(ipcRoot, { recursive: true, force: true });
  }

  fs.rmSync(root, { recursive: true, force: true });
  console.log("social publish IPC self-check passed: failures reach capsules with the page screenshot; login walls are counted");
})().catch((error) => { console.error(error); process.exit(1); });
