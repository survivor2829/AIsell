const assert = require("node:assert/strict");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const {
  PRODUCT_DETAIL_DOWNLOAD_CHANNEL,
  isAllowedProductDetailUrl,
  registerProductDetailDownloads,
  readProductDetailHistory,
  sanitizeDownloadFilename
} = require("./product-detail-download.cjs");
const historyFile = path.join(require("node:fs").mkdtempSync(path.join(require("node:os").tmpdir(), "pd-history-")), "made-history.json");

function createItem({ url, filename }) {
  const item = new EventEmitter();
  item.getURL = () => url;
  item.getFilename = () => filename;
  item.setSavePath = (value) => {
    item.savePath = value;
  };
  return item;
}

function createDownloadEvent() {
  return {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    }
  };
}

assert.equal(
  isAllowedProductDetailUrl(
    "blob:http://localhost:43123/6aa270d4-f9a7-4ab2-a337-f81238f3e371",
    "http://localhost:43123"
  ),
  true
);
assert.equal(
  isAllowedProductDetailUrl(
    "http://localhost:43123/static/ai_refine_v2/result/assembled.png",
    "http://localhost:43123"
  ),
  true
);
assert.equal(
  isAllowedProductDetailUrl("blob:http://127.0.0.1:43123/id", "http://localhost:43123"),
  false
);
assert.equal(
  isAllowedProductDetailUrl("https://example.com/file.png", "http://localhost:43123"),
  false
);
assert.equal(sanitizeDownloadFilename("设备类:详情图.png"), "设备类_详情图.png");
assert.equal(sanitizeDownloadFilename("../../private.txt"), "");

const session = new EventEmitter();
const sent = [];
const renderer = new EventEmitter();
const received = [];
const unsubscribe = require("./preload-api.cjs").createPreloadApis(renderer).productDetail.onDownloadUpdate(
  payload => received.push(payload));
const diagnosticEvents = [];
const mainWebContents = {
  send: (channel, payload) => { sent.push({ channel, payload }); renderer.emit(channel, {}, payload); }
};
const mainWindow = {
  isDestroyed: () => false,
  webContents: mainWebContents
};
const desktopDir = "C:\\Users\\Tester\\Desktop";
const existing = new Set([
  path.join(desktopDir, "设备类_详情图.png").toLowerCase()
]);

const registration = registerProductDetailDownloads({
  session,
  getMainWindow: () => mainWindow,
  getProductDetailOrigin: () => "http://localhost:43123",
  getDesktopPath: () => desktopDir,
  existsSync: (candidate) => existing.has(candidate.toLowerCase()),
  historyFile,
  now: () => new Date("2026-10-29T08:00:00.000Z"),
  diagnostics: {
    event: (component, event, payload, options) => {
      diagnosticEvents.push({ component, event, payload, options });
    }
  }
});

const disallowed = createItem({
  url: "https://example.com/not-product-detail.png",
  filename: "not-product-detail.png"
});
const disallowedEvent = createDownloadEvent();
session.emit("will-download", disallowedEvent, disallowed, mainWebContents);
assert.equal(disallowed.savePath, undefined);
assert.equal(disallowedEvent.defaultPrevented, true);

const disallowedType = createItem({
  url: "http://localhost:43123/static/untrusted.exe",
  filename: "untrusted.exe"
});
const disallowedTypeEvent = createDownloadEvent();
session.emit("will-download", disallowedTypeEvent, disallowedType, mainWebContents);
assert.deepEqual(sent.splice(0).map(({ payload }) => payload.state), ["failed", "failed"], "被拦下的保存要告诉页面");
assert.equal(disallowedType.savePath, undefined);
assert.equal(disallowedTypeEvent.defaultPrevented, true);

const wrongWindow = createItem({
  url: "blob:http://localhost:43123/wrong-window",
  filename: "wrong-window.png"
});
const wrongWindowEvent = createDownloadEvent();
session.emit("will-download", wrongWindowEvent, wrongWindow, { send() {} });
assert.equal(wrongWindow.savePath, undefined);
assert.equal(wrongWindowEvent.defaultPrevented, false);

const item = createItem({
  url: "blob:http://localhost:43123/accepted",
  filename: "设备类:详情图.png"
});
session.emit("will-download", {}, item, mainWebContents);
assert.equal(item.savePath, path.join(desktopDir, "设备类_详情图 (1).png"));
assert.deepEqual(received.at(-1), sent[0].payload);
unsubscribe();
assert.deepEqual(sent[0], {
  channel: PRODUCT_DETAIL_DOWNLOAD_CHANNEL,
  payload: { state: "started", filename: "设备类_详情图 (1).png" }
});
assert.equal(registration.savedFolder("设备类_详情图.png"), "", "没保存成功前没有文件夹可打开");
item.emit("done", {}, "completed");
assert.equal(registration.savedFolder("设备类_完整长图.png"), desktopDir);
assert.equal(registration.savedFolder("别的产品_完整长图.png"), "", "不打开别的产品的文件夹");
assert.deepEqual(sent[1], {
  channel: PRODUCT_DETAIL_DOWNLOAD_CHANNEL,
  payload: { state: "completed", filename: "设备类_详情图 (1).png" }
});
// 主页统计“做好几套详情图”：每张保存成功的图只记时间，不记文件名。
assert.deepEqual(readProductDetailHistory(historyFile), [{ at: "2026-10-29T08:00:00.000Z" }]);
assert.equal(require("node:fs").readFileSync(historyFile, "utf8").includes("详情图"), false);
require("node:fs").writeFileSync(historyFile, JSON.stringify({ completed: [
  { at: "2026-10-29T10:00:00+02:00", localPath: desktopDir, token: "fixture-only" },
  { at: "fixture-only" },
] }));
assert.deepEqual(readProductDetailHistory(historyFile), [{ at: "2026-10-29T08:00:00.000Z" }]);

const failed = createItem({
  url: "blob:http://localhost:43123/failed",
  filename: "详情图.jpg"
});
session.emit("will-download", {}, failed, mainWebContents);
failed.emit("done", {}, "interrupted");
assert.deepEqual(sent.at(-1), {
  channel: PRODUCT_DETAIL_DOWNLOAD_CHANNEL,
  payload: {
    state: "failed",
    filename: "详情图.jpg",
    code: "PRODUCT_DETAIL_DOWNLOAD_INTERRUPTED"
  }
});
assert.equal(JSON.stringify(diagnosticEvents).includes(desktopDir), false);
assert.equal(JSON.stringify(diagnosticEvents).includes("设备类_详情图"), false);

const originalSend = mainWebContents.send;
mainWebContents.send = () => {
  throw new Error("window destroyed during download update");
};
const teardownRace = createItem({
  url: "blob:http://localhost:43123/teardown-race",
  filename: "teardown-race.png"
});
assert.doesNotThrow(() => session.emit("will-download", createDownloadEvent(), teardownRace, mainWebContents));
assert.doesNotThrow(() => teardownRace.emit("done", {}, "completed"));
mainWebContents.send = originalSend;

registration.dispose();
assert.equal(session.listenerCount("will-download"), 0);

// 2026-11-16: every product goes to Pictures\小玺产品详情图\<product>, named by the part of the file
// name before the first "_" (the detail page writes "<product>_<part>"); main-image zips are unpacked.
(async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const { productFolderName, extractImageZip, EXPORT_ROOT_NAME } = require("./product-detail-download.cjs");
  assert.equal(EXPORT_ROOT_NAME, "小玺产品详情图");
  assert.equal(productFolderName("CC1_主图.png"), "CC1");
  assert.equal(productFolderName("CC1 PRO_详情图_1.jpg"), "CC1 PRO");
  assert.equal(productFolderName("高仙.zip"), "高仙");
  assert.equal(productFolderName("_x.png"), "未命名产品");
  assert.equal(productFolderName("...png"), "未命名产品");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pd-export-"));
  const { pictureExportDir, optionalExportPath } = require("./export-paths.cjs");
  const folders = { pictures: path.join(root, "重定向图片"), downloads: path.join(root, "Downloads"), desktop: path.join(root, "Desktop"), home: root };
  const app = { getPath(name) {
    if (!folders[name]) throw new Error(`Failed to get '${name}' path`);
    return folders[name];
  } };
  for (const name of ["pictures", "downloads", "desktop", "home"]) {
    assert.equal(pictureExportDir(app, EXPORT_ROOT_NAME), path.join(folders[name], EXPORT_ROOT_NAME));
    delete folders[name];
  }
  assert.equal(pictureExportDir(app, "手机矩阵截图"), "");
  assert.equal(optionalExportPath({ getPath: () => "relative" }, "pictures"), "");
  const exportRoot = path.join(root, "Pictures", EXPORT_ROOT_NAME);
  const exportSession = new EventEmitter();
  const exportSent = [];
  const exportWindow = { isDestroyed: () => false, webContents: { send: (_channel, payload) => exportSent.push(payload) } };
  let failFolder = false;
  const exportRegistration = registerProductDetailDownloads({
    session: exportSession, getMainWindow: () => exportWindow, getProductDetailOrigin: () => "http://localhost:43123",
    getDesktopPath: () => {
      assert.ok(failFolder, "a working custom directory must not depend on Desktop");
      return optionalExportPath(app, "desktop");
    }, getExportRoot: () => exportRoot,
    mkdirSync: (dir, options) => { if (failFolder) throw new Error("denied"); return fs.mkdirSync(dir, options); }
  });
  const emit = (filename) => {
    const download = createItem({ url: "blob:http://localhost:43123/x", filename });
    exportSession.emit("will-download", createDownloadEvent(), download, exportWindow.webContents);
    return download;
  };
  const longImage = emit("CC1_AI精修详情图.png");
  assert.equal(longImage.savePath, path.join(exportRoot, "CC1", "CC1_AI精修详情图.png"));
  assert.deepEqual(exportSent.at(-1), { state: "started", filename: "CC1_AI精修详情图.png", location: `图片\\${EXPORT_ROOT_NAME}\\CC1` });
  assert.equal(emit("BG1_详情图_1.jpg").savePath, path.join(exportRoot, "BG1", "BG1_详情图_1.jpg"), "each product has its own folder");

  // Main-image zip: images unpacked flat into the product folder (never outside it), zip removed.
  const JSZip = require("jszip");
  const zip = new JSZip();
  zip.file("主图1_block_a.png", Buffer.from("one"));
  zip.file("../../逃逸.png", Buffer.from("two"));
  const zipItem = emit("CC1_主图.zip");
  assert.equal(zipItem.savePath, path.join(exportRoot, "CC1", "CC1_主图.zip"));
  fs.writeFileSync(zipItem.savePath, await zip.generateAsync({ type: "nodebuffer" }));
  zipItem.emit("done", {}, "completed");
  for (let wait = 0; wait < 50 && exportSent.at(-1)?.state !== "completed"; wait++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(exportSent.at(-1), { state: "completed", filename: "CC1_主图.zip", location: `图片\\${EXPORT_ROOT_NAME}\\CC1`, extracted: 2 });
  assert.deepEqual(fs.readdirSync(path.join(exportRoot, "CC1")).sort(), ["主图1_block_a.png", "逃逸.png"].sort());
  assert.equal(fs.existsSync(path.join(root, "Pictures", "逃逸.png")), false, "a zip entry never escapes the product folder");
  // A second zip with the same names keeps both copies.
  fs.writeFileSync(path.join(root, "again.zip"), await zip.generateAsync({ type: "nodebuffer" }));
  assert.deepEqual((await extractImageZip(path.join(root, "again.zip"), path.join(exportRoot, "CC1"))).sort(), ["主图1_block_a (1).png", "逃逸 (1).png"].sort());
  assert.equal(fs.existsSync(path.join(root, "again.zip")), false, "a zip whose every file came out is removed");
  // Anything that is not an image stays in the kept zip: nothing is lost.
  zip.file("说明.txt", "not an image");
  fs.writeFileSync(path.join(root, "mixed.zip"), await zip.generateAsync({ type: "nodebuffer" }));
  fs.mkdirSync(path.join(root, "mixed-out"), { recursive: true });
  assert.equal((await extractImageZip(path.join(root, "mixed.zip"), path.join(root, "mixed-out"))).length, 2);
  assert.equal(fs.existsSync(path.join(root, "mixed.zip")), true, "a zip with other files is kept");
  // A batch zip (per-product folders inside) is saved as it is, never flattened.
  const batchItem = emit("门店批次_b123.zip");
  fs.writeFileSync(batchItem.savePath, await zip.generateAsync({ type: "nodebuffer" }));
  batchItem.emit("done", {}, "completed");
  for (let wait = 0; wait < 50 && exportSent.at(-1)?.filename !== "门店批次_b123.zip"; wait++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(exportSent.at(-1).extracted, undefined);
  assert.equal(fs.existsSync(batchItem.savePath), true);

  // The folder cannot be made: the desktop, as before.
  failFolder = true;
  const blocked = createDownloadEvent();
  const noFolder = createItem({ url: "blob:http://localhost:43123/x", filename: "DW100_主图.png" });
  exportSession.emit("will-download", blocked, noFolder, exportWindow.webContents);
  assert.equal(blocked.defaultPrevented, true);
  assert.equal(noFolder.savePath, undefined);
  assert.equal(exportSent.at(-1).code, "PRODUCT_DETAIL_EXPORT_FOLDER_FAILED");
  folders.desktop = path.join(root, "Desktop");
  assert.equal(emit("DW100_主图.png").savePath, path.join(root, "Desktop", "DW100_主图.png"));
  assert.equal(exportSent.at(-1).location, undefined);

  // Wave 3B P1 regressions: filename length cap (<= 80 chars preserving extension & _主图.zip),
  // Windows reserved device names, and Desktop-fallback _主图.zip extraction + library ingest.
  const longName = `${"超长商品标题Model2026".repeat(12)}_详情图.png`;
  const sanitizedLong = sanitizeDownloadFilename(longName);
  assert.ok(sanitizedLong.length <= 80 && sanitizedLong.endsWith(".png"), `long filename must be <= 80 chars: ${sanitizedLong.length}`);
  const longZip = sanitizeDownloadFilename(`${"超长商品标题Model2026".repeat(12)}_主图.zip`);
  assert.ok(longZip.length <= 80 && longZip.endsWith("_主图.zip"), `long main-image zip must preserve _主图.zip suffix: ${longZip}`);
  for (const reserved of ["CON.png", "prn.jpg", "AUX.webp", "nul.zip", "COM1.png", "LPT9.backup.jpg"]) {
    const safe = sanitizeDownloadFilename(reserved);
    assert.ok(safe.startsWith("_"), `reserved filename ${reserved} must be guarded, got ${safe}`);
    assert.ok(safe.length <= 80);
  }
  assert.equal(productFolderName("CON_主图.png"), "_CON");
  assert.equal(productFolderName("aux.jpg"), "_aux");
  assert.equal(productFolderName("LPT9_详情图.png"), "_LPT9");

  // Desktop-fallback (location === "") _主图.zip still extracts and triggers onCompletedImages safely.
  const fallbackIngested = [];
  const fallbackDesktop = path.join(root, "FallbackDesktop");
  fs.mkdirSync(fallbackDesktop, { recursive: true });
  const fallbackSession = new EventEmitter();
  const fallbackSent = [];
  const fallbackWindow = { isDestroyed: () => false, webContents: { send: (_channel, payload) => fallbackSent.push(payload) } };
  const fallbackReg = registerProductDetailDownloads({
    session: fallbackSession,
    getMainWindow: () => fallbackWindow,
    getProductDetailOrigin: () => "http://localhost:43123",
    getDesktopPath: () => fallbackDesktop,
    getExportRoot: () => exportRoot,
    mkdirSync: () => { throw new Error("denied"); },
    onCompletedImages: async (payload) => { fallbackIngested.push(payload); }
  });
  const fbZip = new JSZip();
  fbZip.file("fb_main_1.png", Buffer.from("fb1"));
  fbZip.file("fb_main_2.jpg", Buffer.from("fb2"));
  const fbZipItem = createItem({ url: "blob:http://localhost:43123/fb", filename: "DW200_主图.zip" });
  fallbackSession.emit("will-download", createDownloadEvent(), fbZipItem, fallbackWindow.webContents);
  assert.equal(fbZipItem.savePath, path.join(fallbackDesktop, "DW200_主图.zip"));
  fs.writeFileSync(fbZipItem.savePath, await fbZip.generateAsync({ type: "nodebuffer" }));
  fbZipItem.emit("done", {}, "completed");
  for (let wait = 0; wait < 50 && fallbackIngested.length === 0; wait++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fallbackIngested.length, 1, "desktop-fallback _主图.zip must still ingest extracted images");
  assert.equal(fallbackIngested[0].productTitle, "DW200");
  assert.equal(fallbackIngested[0].filePaths.length, 2);
  assert.equal(fallbackSent.at(-1).extracted, 2);
  assert.equal(fs.existsSync(fbZipItem.savePath), false, "extracted desktop-fallback zip should be removed");
  fallbackReg.dispose();

  // Wave 3B P1 regression: sidecar Windows process-tree shutdown fallback + retry after STOP_TIMEOUT.
  const { createProductDetailSidecar } = require("./product-detail-sidecar.cjs");
  const sidecarRuntime = path.join(root, "fake-sidecar.exe");
  const sidecarData = path.join(root, "sidecar-data");
  fs.writeFileSync(sidecarRuntime, "");
  {
    const killedPids = [];
    let allowTreeKillToClose = false;
    let fakeChild;
    const controller = createProductDetailSidecar({
      runtimePath: sidecarRuntime,
      dataDir: sidecarData,
      platform: "win32",
      startupTimeoutMs: 100,
      stopTimeoutMs: 15,
      spawnProcess: () => {
        const child = new EventEmitter();
        child.pid = 42424;
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.killedSignals = [];
        child.kill = (signal) => { child.killedSignals.push(signal); return true; };
        fakeChild = child;
        return child;
      },
      requestShutdown: async () => { throw new Error("http shutdown unavailable"); },
      killProcessTree: async (pid) => {
        killedPids.push(pid);
        if (allowTreeKillToClose) {
          setImmediate(() => fakeChild.emit("close", 1, null));
          return true;
        }
        return false;
      }
    });
    const started = controller.start();
    for (let wait = 0; wait < 50 && !fakeChild; wait++) await new Promise((r) => setTimeout(r, 5));
    fakeChild.stdout.emit("data", Buffer.from(JSON.stringify({ event: "ready", host: "127.0.0.1", port: 43129, version: "1.0.0" }) + "\n", "utf8"));
    await started;
    const firstStop = await controller.stop();
    assert.equal(firstStop.code, "PRODUCT_DETAIL_STOP_TIMEOUT");
    assert.deepEqual(fakeChild.killedSignals, ["SIGTERM"]);
    assert.deepEqual(killedPids, [42424]);
    // Second stop must retry SIGTERM + taskkill instead of getting stuck on killRequested=true.
    allowTreeKillToClose = true;
    const secondStop = await controller.stop();
    assert.equal(secondStop.state, "stopped");
    assert.deepEqual(fakeChild.killedSignals, ["SIGTERM", "SIGTERM"]);
    assert.deepEqual(killedPids, [42424, 42424]);
    await controller.dispose();
  }

  exportRegistration.dispose();
  fs.rmSync(root, { recursive: true, force: true });
  console.log("product-detail download self-check passed");
})().catch((error) => { console.error(error); process.exit(1); });
