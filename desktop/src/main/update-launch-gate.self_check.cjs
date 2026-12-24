const assert = require("node:assert/strict");
const { createLaunchGate } = require("./update-launch-gate.cjs");
const { diskFullMessage } = require("./cloud-maintenance.cjs");

// The customer is told which drive and how much to clear: need rounded up, free space down.
assert.equal(diskFullMessage({ code: "component_disk_space_insufficient", drive: "C:\\", requiredBytes: 1.71 * 1024 ** 3, availableBytes: 0.29 * 1024 ** 3 }),
  "C盘空间不足：这次更新需要约 1.8 GB，现在只剩 0.2 GB。请清理C盘后重新打开软件，会自动更新到最新版。故障编号：disk_space_insufficient");
assert.match(diskFullMessage({ code: "ENOSPC" }), /^磁盘空间不足。请清理磁盘后/u);
// The install-time backup check (update-storage checkCopySpace) names its volume by path.
assert.match(diskFullMessage({ code: "update_disk_space_insufficient", path: "C:\\Users\\a\\AppData", requiredBytes: 3 * 1024 ** 3, availableBytes: 1 * 1024 ** 3 }), /^C盘空间不足：这次更新需要约 3\.0 GB，现在只剩 1\.0 GB/u);

// A controller whose check() walks through scripted outcomes, like cloud-maintenance does.
function fakeController(outcomes, initial = {}) {
  let view = { enabled: true, canInstall: true, updateFailure: "", stage: "idle", nextVersion: "", error: "", updateRequested: false, ...initial };
  const listeners = new Set();
  const notify = patch => { view = { ...view, ...patch }; for (const listener of [...listeners]) listener({ ...view }); };
  let checks = 0;
  return {
    get checks() { return checks; },
    get listenerCount() { return listeners.size; },
    status: () => ({ ...view }),
    tried: Boolean(initial.updateFailure), launches: 0, autoInstallAllowed() { return !this.tried; }, countLaunchTry() { this.launches += 1; return this.launches <= 3; },
    onUpdate(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    notify,
    check() {
      if (view.stage === "checking" || view.updateRequested) return Promise.resolve(view);
      checks += 1;
      notify({ stage: "checking", error: "" });
      const outcome = outcomes.shift() || { stage: "current" };
      if (outcome.hang) return new Promise(() => {});
      return new Promise(resolve => setImmediate(() => { notify(outcome); resolve({ ...view }); }));
    }
  };
}

function harness(controller, { request, retryAfterRollback, ...timing } = {}) {
  const holds = [], phases = [], opened = [], sleeps = [], waits = [];
  const gate = createLaunchGate({
    controller,
    request: request || (async () => controller.status()),
    ...(retryAfterRollback ? { retryAfterRollback } : {}),
    setHold: value => holds.push(value),
    onOpen: (reason, wait) => { opened.push(reason); waits.push(wait); },
    publish: state => phases.push(state.phase),
    checkTimeoutMs: 30,
    sleep: async ms => { sleeps.push(ms); },
    ...timing
  });
  return { gate, holds, phases, opened, sleeps, waits };
}

(async () => {
  // 1. 没有新版：检查完直接进入；检查期间业务保持暂停
  {
    const controller = fakeController([{ stage: "current" }]);
    const run = harness(controller);
    const result = await run.gate.start();
    assert.equal(result.phase, "open"); assert.deepEqual(run.opened, ["current"]);
    // Evidence for slow updates: how long the customer waited and how many attempts failed first.
    assert.equal(run.waits[0].attempts, 0); assert.ok(Number.isFinite(run.waits[0].elapsedMs) && run.waits[0].elapsedMs >= 0);
    assert.deepEqual(run.holds, [true, false], "business work is held until the gate opens");
  }

  // 1b. 常规更新（normal 或未标 urgency）：查到新版后立即放行进入软件，后台静默下载，不打断客户打开软件。
  for (const patch of [
    { stage: "preparing", nextVersion: "1.4.16", nextUrgency: "normal" },
    { stage: "downloading", nextVersion: "1.4.16" },
    { stage: "ready", nextVersion: "1.4.16", nextUrgency: "normal" }
  ]) {
    const controller = fakeController([patch]);
    let requested = 0;
    const run = harness(controller, { request: async () => { requested += 1; return controller.status(); } });
    const result = await run.gate.start();
    assert.equal(result.phase, "open");
    assert.deepEqual(run.opened, ["background_update"]);
    assert.deepEqual(run.holds, [true, false], "routine updates release the business hold immediately");
    assert.equal(requested, 0, "routine updates never block-install on launch");
  }

  // 1c. 上次已经下好的常规更新：打开软件时先装好再进入。
  {
    const controller = fakeController([{ stage: "ready", nextVersion: "1.4.38", nextUrgency: "normal", nextPrepared: true }]);
    let requested = 0;
    const run = harness(controller, { request: async () => { requested += 1; controller.notify({ updateRequested: true, stage: "waiting" }); return controller.status(); } });
    void run.gate.start();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(requested, 1); assert.equal(run.gate.status().phase, "installing"); assert.deepEqual(run.opened, []);
  }
  // 有任务停不下来或电脑太慢：到点撤回并进入软件，这次不算用掉机会。
  {
    const controller = fakeController([{ stage: "ready", nextVersion: "1.4.38", nextPrepared: true }]);
    const run = harness(controller, { routineInstallMs: 40, request: async ({ signal }) => {
      controller.notify({ updateRequested: true, stage: "waiting" });
      signal.addEventListener("abort", () => controller.notify({ updateRequested: false, stage: "ready" }));
      return controller.status();
    } });
    await run.gate.start();
    assert.deepEqual(run.opened, ["background_update"]); assert.equal(controller.status().updateRequested, false);
  }
  // 装失败：只试一次就进入当前版本。同一版本下次打开也不再自动装，避免反复重启。
  {
    const controller = fakeController([{ stage: "ready", nextVersion: "1.4.38", nextPrepared: true }]);
    let requested = 0;
    const run = harness(controller, { request: async () => { requested += 1; controller.notify({ stage: "error", error: "x" }); return controller.status(); } });
    await run.gate.start();
    assert.deepEqual(run.opened, ["update_failing"]); assert.equal(requested, 1); assert.deepEqual(run.holds, [true, false]);
    const reopened = harness(Object.assign(fakeController([{ stage: "ready", nextVersion: "1.4.38", nextPrepared: true }]), { tried: true }), { request: async () => { requested += 1; } });
    await reopened.gate.start();
    assert.deepEqual(reopened.opened, ["background_update"]); assert.equal(requested, 1);
  }
  // 装前检查太慢：不让客户干等。退回过旧版的，仍按原规则不再自动装。
  {
    const controller = fakeController([{ hang: true }]);
    const run = harness(controller, { preparedWaitMs: 40, checkTimeoutMs: 1000 });
    const pending = run.gate.start();
    controller.notify({ stage: "preparing", nextVersion: "1.4.38", nextPrepared: true });
    await pending; assert.deepEqual(run.opened, ["background_update"]);
    const back = harness(fakeController([{ stage: "ready", nextVersion: "1.4.38", nextPrepared: true }], { updateFailure: "x" }));
    await back.gate.start(); assert.deepEqual(back.opened, ["rolled_back"]);
    // The one retry after a rollback goes through; a newer version does not need it.
    for (const [tried, granted, launches] of [[true, true, 3], [false, false, 0]]) {
      let requested = 0;
      const next = harness(Object.assign(fakeController([{ stage: "ready", nextVersion: "1.4.39", nextPrepared: true }], { updateFailure: "x" }), { tried, launches }), { retryAfterRollback: () => granted, request: async () => { requested += 1; } });
      await next.gate.start(); assert.equal(requested, 1);
    }
    // Three openings that got nowhere are enough.
    const slow = harness(Object.assign(fakeController([{ stage: "ready", nextVersion: "1.4.38", nextPrepared: true }]), { launches: 3 }));
    await slow.gate.start(); assert.deepEqual(slow.opened, ["background_update"]);
    // Committed just before the limit: closing, so nothing is let in or resumed.
    const closing = fakeController([{ stage: "ready", nextVersion: "1.4.38", nextPrepared: true }]);
    const late = harness(closing, { routineInstallMs: 20, request: async () => { closing.notify({ updateRequested: true, stage: "waiting" }); return closing.status(); } });
    void late.gate.start(); await new Promise(resolve => setTimeout(resolve, 80)); assert.deepEqual(late.opened, []);
  }

  // 2. 关键热修（critical）：准备好就立即安装，不放行（安装后程序会重启）
  {
    const controller = fakeController([{ stage: "ready", nextVersion: "1.2.14", nextUrgency: "critical" }]);
    let requested = 0;
    const run = harness(controller, { request: async () => { requested += 1; controller.notify({ updateRequested: true, stage: "waiting" }); return controller.status(); } });
    const pending = run.gate.start();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(requested, 1);
    assert.equal(run.gate.status().phase, "installing");
    assert.deepEqual(run.opened, [], "a ready update can never be skipped");
    assert.deepEqual(run.holds, [true]);
    void pending;
  }

  // 3. 下载失败两次后成功：重试间隔逐渐拉长，准备好就安装，不提前放行
  {
    const failures = Array.from({ length: 2 }, () => ({ stage: "error", nextVersion: "1.2.14", nextUrgency: "critical", error: "更新检查或下载失败，已保留下载进度，请稍后重试。" }));
    const controller = fakeController([...failures, { stage: "ready", nextVersion: "1.2.14", nextUrgency: "critical" }]);
    let requested = 0;
    const run = harness(controller, { request: async () => { requested += 1; controller.notify({ updateRequested: true, stage: "waiting" }); return controller.status(); } });
    void run.gate.start();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(controller.checks, 3);
    assert.deepEqual(run.sleeps, [2000, 4000]);
    assert.equal(requested, 1); assert.deepEqual(run.opened, []);
  }
  // 3b. 下载连续失败三次（现场 2026-11-18：网速慢、连接被掐断，客户一直进不去）：先放客户进当前版本，
  //     更新在后台继续（间隔 2 分钟起、最长 10 分钟），下好就停，已下载的部分保留
  {
    const failures = ["cloud_timeout", "ECONNRESET", "cloud_http_416", "ERR_TLS_CERT_ALTNAME_INVALID", "cloud_http_503"]
      .map(errorCode => ({ stage: "error", nextVersion: "1.2.14", nextUrgency: "critical", errorCode }));
    const controller = fakeController([...failures, { stage: "ready", nextVersion: "1.2.14", nextUrgency: "critical" }]);
    const run = harness(controller);
    const result = await run.gate.start();
    assert.equal(result.phase, "open"); assert.deepEqual(run.opened, ["download_failing"]);
    assert.equal(run.waits[0].attempts, 3);
    assert.deepEqual(run.holds, [true, false], "business work starts on the current version");
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(controller.checks, 6, "the download keeps resuming in the background until it is ready");
    assert.deepEqual(run.sleeps, [2000, 4000, 120000, 240000, 480000], "background retries start at 2 minutes and double");
    assert.equal(controller.status().stage, "ready");
  }
  // 3c. 文件拒绝访问、签名失败和不同类型交替失败，都不能无限阻塞或触发后台安装。
  for (const codes of [Array(3).fill("EPERM"), ["EBUSY", "cloud_http_500", "component_unknown"], Array(3).fill("cloud_signature_invalid")]) {
    const controller = fakeController(codes.map(errorCode => ({ stage: "error", nextVersion: "1.4.29", nextUrgency: "critical", errorCode })));
    const run = harness(controller);
    await run.gate.start();
    assert.deepEqual(run.opened, ["update_failing"]);
    assert.deepEqual(run.sleeps, [2000, 4000]);
    assert.equal(controller.checks, 3);
    assert.deepEqual(run.holds, [true, false]);
    assert.equal(controller.listenerCount, 0);
  }
  // 3d. 下载卡住不动（连接开着但没有数据）：每次算一次失败，三次后放行。
  {
    const controller = fakeController([{ hang: true }, { hang: true }, { hang: true }, { stage: "ready", nextVersion: "1.2.14", nextUrgency: "critical" }]);
    const opened = [];
    let clock = 0;
    const gate = createLaunchGate({ controller, request: async () => controller.status(), setHold() {}, onOpen: reason => opened.push(reason),
      checkTimeoutMs: 0, stallMs: 50, stallPollMs: 5, now: () => (clock += 20), sleep: async () => {} });
    controller.notify({ nextVersion: "1.2.14", nextUrgency: "critical" });
    const keepAlive = setInterval(() => {}, 1000); // the stall watch is unref’d, as in the app
    try { await gate.start(); } finally { clearInterval(keepAlive); }
    assert.deepEqual(opened, ["download_failing"], "a download that never moves lets the customer in");
  }
  // 4. 安装助手第一次没能启动：在预算内继续重试。
  {
    const controller = fakeController([{ stage: "ready", nextVersion: "1.2.14", nextUrgency: "critical" }, { stage: "ready", nextVersion: "1.2.14", nextUrgency: "critical" }]);
    let requested = 0;
    const run = harness(controller, { request: async () => {
      requested += 1;
      controller.notify({ updateRequested: true, stage: "waiting" });
      if (requested === 1) setImmediate(() => controller.notify({ updateRequested: false, stage: "error", error: "安装助手未就绪" }));
      return controller.status();
    } });
    void run.gate.start();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(requested, 2); assert.deepEqual(run.opened, []);
  }
  {
    const controller = fakeController(Array(4).fill({ stage: "ready", nextVersion: "1.4.29", nextUrgency: "critical" }));
    const run = harness(controller, { request: async () => {
      controller.notify({ stage: "error", errorCode: "update_helper_runtime_invalid" });
      return controller.status();
    } });
    await run.gate.start();
    assert.deepEqual(run.opened, ["update_failing"], "reaching ready cannot reset failed handoffs");
    assert.equal(controller.checks, 3);
  }
  // Use both real holds. Late task or helper completions must not re-lock or quit an already opened app.
  for (const phase of ["downloading", "request", "waiting", "helper"]) {
    const controller = fakeController([{ stage: phase === "downloading" ? phase : "ready", nextVersion: "1.4.29", nextUrgency: "critical" }]);
    let finish, quits = 0;
    const delayed = new Promise(resolve => { finish = resolve; }), installHolds = [];
    const updater = require("./update-coordinator.cjs").createUpdateCoordinator({
      controller: { status: controller.status, prepareInstall: () => phase === "request" ? delayed : true,
        setUpdateRequest: updateRequested => controller.notify({ updateRequested, stage: updateRequested ? "waiting" : "ready" }),
        beginInstall: () => delayed },
      prepare: () => phase === "waiting" ? "saving" : "", release() {}, quit() { quits++; }, setHold: held => installHolds.push(held)
    });
    const run = harness(controller, { maxWaitMs: 50, checkTimeoutMs: 0, request: updater.request });
    const keepAlive = setInterval(() => controller.notify({ downloadedBytes: (controller.status().downloadedBytes || 0) + 1 }), 5);
    try { await run.gate.start(); } finally { clearInterval(keepAlive); }
    assert.deepEqual(run.opened, ["launch_timeout"], phase);
    assert.deepEqual(run.holds, [true, false]);
    finish(true); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(installHolds, ["waiting", "helper"].includes(phase) ? [true, false] : []);
    assert.equal(controller.status().updateRequested, false);
    assert.equal(quits, 0);
    assert.equal(controller.listenerCount, 0);
    assert.equal(controller.checks, 1, "late completions cannot restart foreground retries");
  }

  // 5. 放行：连不上服务器、首次检查超时、上次更新失败已回滚、不能自动安装、新版还没准备好
  for (const [label, controller, reason] of [
    ["offline", fakeController([{ stage: "error", error: "更新检查或下载失败" }]), "offline"],
    ["slow server", fakeController([{ hang: true }]), "offline"],
    ["rolled back", fakeController([{ stage: "ready", nextVersion: "1.3.0" }], { updateFailure: "新版上次未能完成启动，已恢复上一版本。" }), "rolled_back"],
    ["not installable", fakeController([], { canInstall: false }), "unsupported"],
    ["full package pending", fakeController([{ stage: "error", error: "新版正在准备，请稍后重试。故障编号：full_upgrade_required" }]), "not_ready"],
    ["license blocked", fakeController([{ stage: "blocked", nextVersion: "1.2.14" }]), "blocked"],
    // 程序文件被杀毒软件删除：重试永远补不回来，放行并提示重新安装，而不是无限重试
    ["base file missing", fakeController([{ stage: "error", nextVersion: "1.2.60", error: "软件程序文件不完整（缺少：d3dcompiler_47.dll）。故障编号：component_base_file_missing" }]), "base_damaged"],
    ["base file damaged", fakeController([{ stage: "error", nextVersion: "1.2.60", error: "软件程序文件不完整。故障编号：component_base_file_damaged" }]), "base_damaged"],
    // C 盘满（现场 2026-11-12）：重试腾不出空间，放行并说明要清多少
    ["disk full", fakeController([{ stage: "error", nextVersion: "1.3.0", error: diskFullMessage({ code: "component_disk_space_insufficient", drive: "C:\\", requiredBytes: 1.8 * 1024 ** 3, availableBytes: 0.3 * 1024 ** 3 }) }]), "disk_full"],
    ["disk full mid-write", fakeController([{ stage: "error", nextVersion: "1.3.0", error: diskFullMessage({ code: "ENOSPC" }) }]), "disk_full"]
  ]) {
    const run = harness(controller);
    await run.gate.start();
    assert.deepEqual(run.opened, [reason], label);
    assert.equal(run.holds.at(-1) ?? false, false, `${label}: the hold is released`);
  }
  // 回滚后自动再更新一次（客户以前要自己点“立即更新”，点了就好，2026-11-30）；第二次回滚才停下
  {
    let claims = 0, installs = 0;
    const failure = { updateFailure: "新版上次未能完成启动，已恢复上一版本。" };
    const offline = harness(fakeController([{ stage: "error", error: "更新检查或下载失败" }], failure), { retryAfterRollback: () => ++claims === 1 });
    await offline.gate.start();
    assert.deepEqual(offline.opened, ["offline"]); assert.equal(claims, 0, "no install, so the retry is not spent");
    const controller = fakeController([{ stage: "ready", nextVersion: "1.3.0", nextUrgency: "critical" }], failure);
    const run = harness(controller, { retryAfterRollback: () => ++claims === 1,
      request: async () => { installs += 1; controller.notify({ stage: "current" }); return controller.status(); } });
    void run.gate.start();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(installs, 1, "after a rollback the update installs again by itself");
    const again = harness(fakeController([{ stage: "ready", nextVersion: "1.3.0", nextUrgency: "critical" }], failure), { retryAfterRollback: () => ++claims === 1,
      request: async () => { installs += 1; return {}; } });
    await again.gate.start();
    assert.deepEqual(again.opened, ["rolled_back"], "a second rollback in a row keeps the old version");
    assert.equal(installs, 1);
  }
  // 下载好了、安装时备份空间不够：再检查只会回到 ready 再失败一次，直接放行并提示要清多少
  {
    const controller = fakeController([{ stage: "ready", nextVersion: "1.3.0", nextUrgency: "critical" }, { stage: "ready", nextVersion: "1.3.0", nextUrgency: "critical" }]);
    let requested = 0;
    const run = harness(controller, { request: async () => {
      requested += 1;
      controller.notify({ stage: "error", error: diskFullMessage({ code: "update_disk_space_insufficient", path: "C:\\x", requiredBytes: 3 * 1024 ** 3, availableBytes: 1024 ** 3 }) });
      return controller.status();
    } });
    await run.gate.start();
    assert.equal(requested, 1, "the install is not repeated");
    assert.deepEqual(run.opened, ["disk_full"]);
  }
  // 已经知道有新版（critical）之后再断网（还没到三次）：不放行，继续重试
  {
    const controller = fakeController([{ stage: "error", nextVersion: "1.2.14", nextUrgency: "critical", error: "x" }, { hang: true }]);
    const run = harness(controller);
    void run.gate.start();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual(run.opened, [], "a known update keeps retrying even when the network drops");
  }


  // 接入：业务服务创建前就暂停；更新后的首次启动不拦（更新助手在等这一版报告健康）；
  // 闸门先于例行检查启动；朋友圈每日自动化等闸门放行后再开始；健康检查不等闸门。
  {
    const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "main.cjs"), "utf8");
    const holdAt = source.indexOf("applyUpdateHold();");
    assert.ok(holdAt > 0 && holdAt < source.indexOf("createContentEngineSidecar({"), "the hold is applied before services are created");
    assert.match(source, /launch: [^;]*!process\.argv\.includes\("--xiaoxi-updated-launch"\)/u);
    assert.ok(source.indexOf("createLaunchGate({") < source.indexOf("cloudMaintenance.start();"), "the gate owns the launch check");
    assert.match(source, /launchGateOpened\.then\(\(\) => momentsCampaignController\?\.initialize\(\)\)/u);
    assert.doesNotMatch(source, /launchGateOpened\)\.then\(\(\) => readyWindow/u, "health never waits for the gate");
    const health = source.indexOf("components.markHealthy();"), gate = source.indexOf("await launchGateOpened;");
    const idle = source.indexOf("await cloudMaintenance?.whenCheckFinished();");
    assert.ok(health > 0 && health < gate && gate < idle && idle < source.indexOf(".maintainAfterStartup("),
      "mark healthy immediately, then wait for both the gate and background preparation before cleanup");
    assert.match(source, /setHold: value => \{ updateHolds\.install = value; applyUpdateHold\(\); \}/u, "an install retry cannot release the launch hold");
  }
  console.log("update launch gate self-check passed: routine and critical updates, bounded failures and handoff, timeout, background resume, cleanup order");
})().catch(error => { console.error(error); process.exitCode = 1; });
