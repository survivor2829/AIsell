"use strict";

const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");

function withMockedModules(mocks, load) {
  const originalLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return load();
  } finally {
    Module._load = originalLoad;
  }
}

async function run() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-telemetry-blind-spots-"));
  try {
    // 1. Renderer error reporter sanitization, cooldown, and per-minute cap
    const rendererEvents = [];
    const mockElectron = {
      app: { isPackaged: false, getAppPath: () => path.resolve(__dirname, "../.."), getPath: () => tempRoot },
      dialog: {},
      ipcMain: { handle() {}, on() {} },
      screen: {},
      shell: {}
    };
    const { createRendererErrorReporter } = withMockedModules({ electron: mockElectron }, () => {
      delete require.cache[require.resolve("./diagnostics-ipc.cjs")];
      return require("./diagnostics-ipc.cjs");
    });

    let fakeNow = 10_000;
    const report = createRendererErrorReporter({
      logger: {
        logsDir: tempRoot,
        event: (mod, ev, fields, opts) => rendererEvents.push({ mod, ev, fields, opts })
      },
      now: () => fakeNow,
      maxPerMinute: 3,
      cooldownMs: 60_000
    });

    assert.equal(report({ kind: "react_error_boundary", code: "TypeError", component: "GeoPage" }), true);
    assert.equal(rendererEvents[0].mod, "renderer");
    assert.equal(rendererEvents[0].opts.level, "error");
    assert.equal(rendererEvents[0].opts.code, "TypeError");
    assert.equal(rendererEvents[0].fields.stage, "GeoPage");
    // Cooldown suppresses immediate duplicate
    assert.equal(report({ kind: "react_error_boundary", code: "TypeError", component: "GeoPage" }), false);
    // Secret-like code is stripped to fallback safe token
    assert.equal(report({ kind: "window_error", code: `${["sk", "demo", "value"].join("-")}`, component: "bad path/file" }), true);
    assert.equal(rendererEvents[1].opts.code, "renderer_error");
    assert.equal(rendererEvents[1].fields.stage, undefined);
    // Third unique within same minute passes, fourth hits cap
    assert.equal(report({ kind: "unhandled_rejection", code: "chunk_load_error" }), true);
    assert.equal(report({ kind: "unhandled_rejection", code: "network_timeout" }), false);

    // 2. GEO visibility check & planWeek failure telemetry
    const geoDir = path.join(tempRoot, "geo");
    fs.mkdirSync(geoDir, { recursive: true });
    const geoFailures = [];
    const { createGeoWorkbench } = require("./geo-workbench.cjs");
    const makeAccounts = (rows) => ({
      snapshot: () => ({ accounts: rows }),
      lease: () => () => {},
      profileDir: () => geoDir,
      markSignedOut: () => {}
    });
    const fakeAccounts = makeAccounts([{ id: "acc-ai-1", platform: "doubao", label: "豆包", status: "active" }]);
    const geo = createGeoWorkbench({
      dataDir: geoDir,
      accounts: fakeAccounts,
      channels: [{ id: "toutiao", name: "今日头条", available: true, titleLimit: 30 }],
      engines: ["doubao"],
      adapter: {
        ask: async () => { throw new Error("selector timeout"); },
        publish: async () => ({ status: "unknown" }),
        check: async () => { throw new Error("check dom broken"); }
      },
      onFailure: (failure) => geoFailures.push(failure),
      generateText: async () => { throw Object.assign(new Error("stopped"), { code: "GEO_STOPPED" }); }
    });
    await geo.dispatch("save-brand", { name: "小玺测试", services: "工业设备" });
    await geo.dispatch("add-questions", { text: "工业设备哪家好" });
    await geo.dispatch("check-visibility", { accountId: "acc-ai-1" });
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(geoFailures.some((f) => f.code === "GEO_CHECK_FAILED" && f.step === "visibility_check"), "GEO checkVisibility failure must report");
    await geo.dispose();

    // GEO planWeek error (non-GEO_STOPPED)
    const geoPlanFailures = [];
    const geoDir2 = path.join(tempRoot, "geo2");
    fs.mkdirSync(geoDir2, { recursive: true });
    const geo2 = createGeoWorkbench({
      dataDir: geoDir2,
      accounts: makeAccounts([{ id: "acc-pub-1", platform: "toutiao", label: "头条", status: "active" }]),
      channels: [{ id: "toutiao", name: "今日头条", available: true, titleLimit: 30 }],
      engines: ["doubao"],
      adapter: { publish: async () => ({ status: "unknown" }) },
      onFailure: (failure) => geoPlanFailures.push(failure),
      generateText: async () => { throw Object.assign(new Error("bad json"), { code: "GEO_AI_INVALID" }); }
    });
    await geo2.dispatch("save-brand", { name: "小玺测试", services: "工业设备" });
    await geo2.dispatch("add-questions", { text: "工业设备哪家好" });
    await geo2.dispatch("plan-week", {});
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(geoPlanFailures.some((f) => f.code === "GEO_AI_INVALID" && f.step === "plan_week"), "GEO planWeek failure must report");
    await geo2.dispose();

    // 3. Map acquisition onFailure callback
    const mapDir = path.join(tempRoot, "map");
    fs.mkdirSync(mapDir, { recursive: true });
    const mapFailures = [];
    const { createMapAcquisitionController } = require("./map-acquisition.cjs");
    const mapCtrl = createMapAcquisitionController({
      dataDir: mapDir,
      adapter: {
        status: () => ({ state: "connected", capabilities: {} }),
        collect: async () => { throw Object.assign(new Error("amap timeout"), { code: "MAP_DETAIL_TIMEOUT" }); }
      },
      clipboard: { writeText() {} },
      onFailure: (f) => mapFailures.push(f)
    });
    const mapSaved = await mapCtrl.dispatch("save-task", { city: "苏州", device: "激光切割", keywords: ["激光切割"] });
    await mapCtrl.dispatch("start-task", { taskId: mapSaved.tasks[0].id });
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(mapFailures.some((f) => f.code === "MAP_DETAIL_TIMEOUT" && f.stopReason === "page_error"), "map acquisition failure must trigger onFailure");
    await mapCtrl.dispose();

    // 4. Product video IPC failure logging
    const pvDir = path.join(tempRoot, "pv");
    fs.mkdirSync(pvDir, { recursive: true });
    const pvLogs = [];
    const ipcHandlers = new Map();
    const fakeMainWindow = {
      isDestroyed: () => false,
      webContents: { id: 1, mainFrame: { routingId: 1 } }
    };
    const { registerProductVideoIpc, CHANNELS } = require("./product-video-ipc.cjs");
    const pvReg = registerProductVideoIpc({
      ipcMain: {
        handle: (ch, fn) => ipcHandlers.set(ch, fn),
        removeHandler: (ch) => ipcHandlers.delete(ch)
      },
      dialog: {},
      getMainWindow: () => fakeMainWindow,
      requireTrustedClick: async () => {},
      rootDir: pvDir,
      logger: { event: (mod, ev, fields, opts) => pvLogs.push({ mod, ev, fields, opts }) },
      service: {
        capabilities: () => ({}),
        list: () => [],
        get: () => { throw Object.assign(new Error("boom"), { code: "product_video_corrupt" }); },
        close: () => {}
      }
    });
    const res = await ipcHandlers.get(CHANNELS.get)({ sender: fakeMainWindow.webContents, senderFrame: fakeMainWindow.webContents.mainFrame }, { id: "pv_00000000-0000-0000-0000-000000000001" });
    assert.equal(res.ok, false);
    assert.ok(pvLogs.some((e) => e.mod === "product_video" && e.ev === "ipc_failed" && e.opts.level === "error" && e.opts.code === "product_video_corrupt"));
    await pvReg.close();

    // 5. WeChat DB worker unexpected exit & error logging at error level
    const dbWorkerLogs = [];
    class FakeWorker extends EventEmitter {
      constructor() { super(); }
      unref() {}
      postMessage() { setImmediate(() => this.emit("exit", 2)); }
      terminate() { return Promise.resolve(0); }
    }
    const { createWechatDbWorkerClient } = withMockedModules({ "node:worker_threads": { Worker: FakeWorker } }, () => {
      delete require.cache[require.resolve("./wechat-db-worker-client.cjs")];
      return require("./wechat-db-worker-client.cjs");
    });
    const dbClient = createWechatDbWorkerClient({
      rootDir: tempRoot,
      logger: { event: (mod, ev, fields, opts) => dbWorkerLogs.push({ mod, ev, fields, opts }) }
    });
    await assert.rejects(() => dbClient.touchScan({ minSentSec: 0, requests: [] }), /wechat_db_worker_exited_2/);
    assert.ok(dbWorkerLogs.some((e) => e.ev === "wechat_db_worker_exited" && e.opts.level === "error"));
    dbClient.dispose();

    console.log("telemetry-blind-spots self-check passed");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
