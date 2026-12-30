const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPhoneMatrix, findAdb, parseDevices, parseBattery, parseSize, parsePhoneRuntime } = require("./phone-matrix.cjs");
const { createPhoneBatch } = require("./phone-batch.cjs");

// 手机矩阵 part 1 (user project of 2026-10-30): reading the hub's phones through ADB.
assert.deepEqual(parseDevices(`List of devices attached
A7JC9X2922W03486       device usb:1-1 product:KOZ-AL40 model:KOZ_AL40 device:HWKOZ transport_id:4
ABXL6R1601009700       unauthorized usb:1-2 transport_id:7

`), [
  { serial: "A7JC9X2922W03486", state: "device", model: "KOZ AL40", transport: "4", usb: "1-1" },
  { serial: "ABXL6R1601009700", state: "unauthorized", model: "", transport: "7", usb: "1-2" }
]);
assert.deepEqual(parseBattery("Current Battery Service state:\n  AC powered: false\n  status: 2\n  level: 30\n"), { battery: 30, charging: true });
assert.deepEqual(parseSize("Physical size: 1080x2340\nOverride size: 720x1560"), { width: 720, height: 1560 });
assert.equal(findAdb({ env: { XIAOXI_ADB_PATH: "C:\\x\\adb.exe" }, resourcesPath: "" }, (file) => file === "C:\\x\\adb.exe"), "C:\\x\\adb.exe");
assert.equal(findAdb({ env: {}, resourcesPath: "" }, () => false), "");

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "phone-matrix-"));
  let list = "List of devices attached\nP1 device model:Mi_10 transport_id:1\nP2 unauthorized transport_id:2\n";
  const shell = { "getprop ro.product.brand; getprop ro.product.model; getprop ro.build.version.release": "Xiaomi\nMi 10\n13\n", "dumpsys battery": "  level: 76\n  status: 3\n", "wm size": "Physical size: 1080x2340" };
  const calls = [];
  const run = async (_file, args) => { calls.push(args.join(" ")); return args[0] === "devices" ? list : shell[args[3]] ?? ""; };
  const updates = [];
  const make = () => createPhoneMatrix({ dataDir, adbPath: "adb.exe", run, isLaixiRunning: () => false, onChange: (state) => updates.push(state), setTimer: () => null, clearTimer: () => {} });
  let matrix = make();
  await matrix.poll();
  let state = matrix.snapshot();
  assert.equal(state.devices.length, 2);
  const [p1, p2] = state.devices;
  assert.deepEqual({ number: p1.number, name: p1.name, model: p1.model, android: p1.android, battery: p1.battery, charging: p1.charging, screen: p1.screen },
    { number: 1, name: "Mi 10", model: "Mi 10", android: "13", battery: 76, charging: false, screen: { width: 1080, height: 2340 } });
  assert.equal(p2.state, "unauthorized"); assert.equal(p2.number, null, "没授权的手机还不编号");
  assert.ok(!calls.some((call) => call.startsWith("-s P2")), "没授权的手机不去读详情");
  // 授权后自动编号，名字、编号、分组、备注都能改，保存在本机，重开还在。
  list = "List of devices attached\nP1 device model:Mi_10 transport_id:1\nP2 device model:Redmi_9 transport_id:2\n";
  await matrix.poll();
  assert.equal(matrix.snapshot().devices.find((d) => d.serial === "P2").number, 2);
  matrix.update("P2", { name: "抖音 2 号", number: 12, group: "抖音组", note: "主号" });
  assert.throws(() => matrix.update("P2", { number: 0 }), { code: "PHONE_NUMBER_INVALID" });
  assert.throws(() => matrix.update("NOPE", { name: "x" }), { code: "PHONE_NOT_FOUND" });
  matrix = make();
  state = matrix.snapshot();
  const p2Saved = state.devices.find((d) => d.serial === "P2");
  assert.deepEqual([p2Saved.name, p2Saved.number, p2Saved.group, p2Saved.note, p2Saved.state], ["抖音 2 号", 12, "抖音组", "主号", "disconnected"]);
  assert.deepEqual(state.groups, ["抖音组"]);
  // 拔掉的手机才能移除。
  list = "List of devices attached\nP1 device transport_id:1\n";
  await matrix.poll();
  assert.throws(() => matrix.forget("P1"), { code: "PHONE_STILL_CONNECTED" });
  assert.equal(matrix.forget("P2").devices.some((d) => d.serial === "P2"), false);
  // 没有 ADB、来喜在运行：都告诉用户。
  // 手机页没打开时不查手机：每 3 秒起 tasklist 和 adb，低配电脑上是实打实的负担（2026-11-02 实测）。
  {
    const { registerPhoneMatrixIpc } = require("./phone-matrix-ipc.cjs");
    const handlers = new Map(), sender = { send() {} };
    const ipcMain = { handle: (name, fn) => handlers.set(name, fn), removeHandler: (name) => handlers.delete(name), removeHandle: (name) => handlers.delete(name), on() {}, removeListener() {} };
    let adbCalls = 0, ticker = null;
    const setTimer = (fn) => { ticker = fn; return { unref() {} }; };
    const clearTimer = () => { ticker = null; };
    const registered = registerPhoneMatrixIpc({ ipcMain, dialog: {}, shell: {}, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "phone-matrix-ipc-")), screenshotDir: os.tmpdir(), getMainWindow: () => ({ isDestroyed: () => false, webContents: sender }),
      options: { adbPath: "adb.exe", isLaixiRunning: () => false, setTimer, clearTimer, run: async () => { adbCalls += 1; return "List of devices attached\n"; } } });
    const call = (name, payload) => handlers.get(`phone-matrix:${name}`)({ sender }, payload);
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    await settle();
    assert.deepEqual([adbCalls, ticker], [0, null], "软件打开时不查手机");
    assert.equal((await call("checkPhones", { on: true })).ok, true);
    await settle();
    assert.equal(adbCalls, 1, "打开手机页马上查一次");
    assert.equal(typeof ticker, "function", "手机页开着时定时查，插上手机能自动出现");
    await call("checkPhones", { on: false });
    assert.equal(ticker, null, "离开手机页就不再查");
    // 屏幕推流用的是 watch，两个能力不能共用一个名字（写重过一次，后者把前者盖掉）。
    assert.deepEqual(Object.keys(require("./phone-matrix-preload.cjs").createPhoneMatrixApi({ invoke: async () => ({}) })).filter((name) => name === "checkPhones" || name === "watch").sort(), ["checkPhones", "watch"]);
    registered.dispose();

  }
  const none = createPhoneMatrix({ dataDir, adbPath: "", run, isLaixiRunning: () => true, setTimer: () => null, clearTimer: () => {} });
  await none.poll();
  assert.equal(none.snapshot().adb, false); assert.match(none.snapshot().error, /ADB/); assert.equal(none.snapshot().laixiRunning, true);

  // 问价亮红灯总控、一键接管（防群控误发）与临时挂 POI 错片派发 / 同行大号首评巡逻自检
  {
    const parsed = parsePhoneRuntime(JSON.stringify({
      counts: { pendingHandoff: 1, todayLeads: 3 },
      leads: [
        { id: "douyin|王总物业", platform: "douyin", name: "王总物业", stage: "DM_HANDOFF", needsHumanTakeover: true, buyerQuote: "2万平车库洗地机多少钱", updatedAt: "2026-12-29T10:20:00" },
        { id: "douyin|路人甲", platform: "douyin", name: "路人甲", stage: "HOOK_SENT", needsHumanTakeover: false, buyerQuote: "怎么选", updatedAt: "2026-12-29T09:00:00" }
      ]
    }) + "\n---XIAOXI_RUNTIME_SPLIT---\n" + JSON.stringify({ task: "prospect", platform: "douyin", state: "running", status: "RUNNING", detail: "白名单巡逻", at: 100 }));
    assert.equal(parsed.leadAlert, "RED_HANDOFF");
    assert.equal(parsed.pendingHandoff, 1);
    assert.equal(parsed.handoffLeads.length, 1);
    assert.equal(parsed.handoffLeads[0].name, "王总物业");
    assert.equal(parsed.patrol.task, "prospect");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "phone-dispatch-"));
    const v1 = path.join(tmpDir, "实拍车库洗地_01.mp4");
    const v2 = path.join(tmpDir, "无人机外墙清洗_02.mp4");
    fs.writeFileSync(v1, "video1");
    fs.writeFileSync(v2, "video2");
    const pushedPayloads = [];
    const adbLog = [];
    const batch = createPhoneBatch({
      adbPath: "adb.exe",
      screenshotDir: tmpDir,
      adb: async (args) => {
        adbLog.push(args.join(" "));
        if (args[2] === "shell" && args[3] === "pm") return "package:/data/app/com.xiaoxi.mobile/base.apk";
        if (args[2] === "push" && args[3].endsWith(".json")) {
          pushedPayloads.push({ serial: args[1], remote: args[4], json: JSON.parse(fs.readFileSync(args[3], "utf8")) });
        }
        return "Success";
      }
    });
    const res1 = batch.start({
      kind: "dispatch_video",
      serials: ["S1", "S2", "S3", "S4"],
      options: { files: [v1, v2], platform: "douyin", locations: "青浦展训中心，昆山模具工业园" }
    });
    const done1 = await res1.finished;
    assert.equal(done1.failed, 0);
    assert.equal(pushedPayloads.length, 4);
    const bySerial = Object.fromEntries(pushedPayloads.map((p) => [p.serial, p.json]));
    assert.equal(bySerial.S1.location, "青浦展训中心");
    assert.equal(bySerial.S2.location, "昆山模具工业园");
    // 第 2 轮（S3/S4）自动偏移定位，避免 2 片 × 2 定位同余锁死成一模一样的组合
    assert.equal(bySerial.S3.location, "昆山模具工业园");
    assert.equal(bySerial.S4.location, "青浦展训中心");
    assert.notEqual(bySerial.S1.file, bySerial.S2.file, "1号机与2号机应分到不同视频文件");

    // 渲染层零真实路径校验：pickFiles 只返回不透明 token + 文件名，直接传原始 files 路径被拒绝
    {
      const { registerPhoneMatrixIpc, batchSummary } = require("./phone-matrix-ipc.cjs");
      const handlers = new Map(), sender = { send() {} };
      const ipcMain = { handle: (name, fn) => handlers.set(name, fn), removeHandler: (name) => handlers.delete(name), on() {}, removeListener() {} };
      const reg = registerPhoneMatrixIpc({
        ipcMain,
        dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [v1] }) },
        shell: {},
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "phone-zero-path-")),
        screenshotDir: tmpDir,
        getMainWindow: () => ({ isDestroyed: () => false, webContents: sender }),
        options: { adbPath: "adb.exe", isLaixiRunning: () => false, setTimer: () => null, clearTimer: () => {}, run: async () => "package:/data/app/com.xiaoxi.mobile/base.apk" }
      });
      const pickedRes = await handlers.get("phone-matrix:pickFiles")({ sender }, { kind: "video" });
      assert.equal(pickedRes.ok, true);
      assert.equal(pickedRes.state.length, 1);
      assert.match(pickedRes.state[0].id, /^pmf_/);
      assert.equal(pickedRes.state[0].name, path.basename(v1));
      assert.equal("path" in pickedRes.state[0], false, "不向渲染层暴露本地真实路径");

      const forgedRes = await handlers.get("phone-matrix:batchStart")({ sender }, { kind: "dispatch_video", serials: ["S1"], options: { files: [v1], platform: "douyin" } });
      assert.equal(forgedRes.ok, false, "未通过主进程选框授权的原始路径一律拒绝");

      const stoppedSummary = batchSummary({ label: "派发视频", failed: 0, results: [{ status: "done" }, { status: "skipped" }] });
      assert.match(stoppedSummary.text, /已停下.*1 部做好，1 部跳过/, "中途停下不得谎报全部做好");
      reg.dispose();
    }

    pushedPayloads.length = 0;
    const res2 = batch.start({
      kind: "dispatch_patrol",
      serials: ["S1", "S2"],
      options: { accounts: "同行大号A, @同行大号B, 同行大号C, 同行大号D", platform: "douyin", hookPreset: "quote_sheet" }
    });
    const done2 = await res2.finished;
    assert.equal(done2.failed, 0);
    const patrolBySerial = Object.fromEntries(pushedPayloads.map((p) => [p.serial, p.json]));
    assert.deepEqual(patrolBySerial.S1.accounts, ["同行大号A", "同行大号C"]);
    assert.deepEqual(patrolBySerial.S2.accounts, ["同行大号B", "同行大号D"]);
  }

  console.log("phone matrix self-check passed");
})().catch((error) => { console.error(error); process.exit(1); });
