"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const JSZip = require("jszip");

const root = path.resolve(__dirname, "..", "..");
const {
  normalizeCollectionName,
  ingestProductDetailImagesToLibrary,
} = require(path.join(root, "src", "main", "product-detail-material-ingest.cjs"));
const { registerProductDetailDownloads } = require(path.join(root, "src", "main", "product-detail-download.cjs"));

async function testNormalizeCollectionName() {
  assert.equal(normalizeCollectionName("  洗地机 X1\t\n "), "洗地机 X1");
  assert.equal(normalizeCollectionName(""), "产品详情图");
  assert.equal(normalizeCollectionName("..."), "产品详情图");
  assert.equal(normalizeCollectionName("a".repeat(120)).length, 100);
}

async function testIngestFlow(tmpDir) {
  const img1 = path.join(tmpDir, "wash_main.png");
  const img2 = path.join(tmpDir, "wash_detail.jpg");
  const videoFile = path.join(tmpDir, "clip.mp4");
  const missingFile = path.join(tmpDir, "missing.png");
  fs.writeFileSync(img1, Buffer.from("png1"));
  fs.writeFileSync(img2, Buffer.from("jpg2"));
  fs.writeFileSync(videoFile, Buffer.from("mp4"));

  const collections = [];
  let state = "stopped";
  let startedCalls = 0;
  let seq = 0;
  const controller = {
    status: () => ({ state }),
    start: async () => {
      startedCalls += 1;
      state = "ready";
      return { state };
    },
    importFiles: async (paths) => ({
      items: paths.map((p) => {
        seq += 1;
        return { asset_id: `asset_${seq}_${path.basename(p)}` };
      }),
    }),
    listAssetCollections: async () => ({ collections: [...collections] }),
    saveAssetCollection: async (payload) => {
      const existingIdx = payload.collection_id
        ? collections.findIndex((c) => c.collection_id === payload.collection_id)
        : -1;
      const saved = {
        collection_id: payload.collection_id || `col_${collections.length + 1}`,
        name: payload.name,
        description: payload.description,
        asset_ids: [...payload.asset_ids],
      };
      if (existingIdx >= 0) collections[existingIdx] = saved;
      else collections.push(saved);
      return saved;
    },
  };

  // First import starts stopped controller and ignores non-image & missing files.
  const first = await ingestProductDetailImagesToLibrary({
    controller,
    productTitle: "商用洗地机 X1",
    filePaths: [img1, videoFile, missingFile],
  });
  assert.equal(startedCalls, 1);
  assert.equal(first.ok, true);
  assert.equal(first.collectionName, "商用洗地机 X1");
  assert.equal(first.addedCount, 1);
  assert.equal(collections.length, 1);
  assert.deepEqual(collections[0].asset_ids, ["asset_1_wash_main.png"]);

  // Second import with same product title merges into the same collection cleanly.
  const second = await ingestProductDetailImagesToLibrary({
    controller,
    productTitle: "商用洗地机 X1",
    filePaths: [img2],
  });
  assert.equal(second.ok, true);
  assert.equal(collections.length, 1);
  assert.equal(second.totalInCollection, 2);
  assert.deepEqual(collections[0].asset_ids, ["asset_1_wash_main.png", "asset_2_wash_detail.jpg"]);

  // Graceful fallback when controller is null or throws.
  const emptyRes = await ingestProductDetailImagesToLibrary({
    controller: null,
    productTitle: "任意",
    filePaths: [img1],
  });
  assert.equal(emptyRes.ok, false);

  const throwingController = {
    status: () => ({ state: "ready" }),
    importFiles: async () => { throw new Error("boom"); },
    listAssetCollections: async () => ({ collections: [] }),
    saveAssetCollection: async () => ({}),
  };
  const errRes = await ingestProductDetailImagesToLibrary({
    controller: throwingController,
    productTitle: "任意",
    filePaths: [img1],
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.error, "boom");
}

async function testConcurrentIngestSerialized(tmpDir) {
  const files = [1, 2, 3].map((i) => {
    const p = path.join(tmpDir, `concurrent_${i}.png`);
    fs.writeFileSync(p, Buffer.from(`img-${i}`));
    return p;
  });

  const collections = [];
  let inFlightListOrSave = 0;
  let maxOverlap = 0;
  let seq = 0;
  const controller = {
    status: () => ({ state: "ready" }),
    importFiles: async (paths) => ({
      items: paths.map((p) => {
        seq += 1;
        return { asset_id: `race_asset_${seq}_${path.basename(p)}` };
      }),
    }),
    listAssetCollections: async () => {
      inFlightListOrSave += 1;
      maxOverlap = Math.max(maxOverlap, inFlightListOrSave);
      await new Promise((r) => setTimeout(r, 25));
      inFlightListOrSave -= 1;
      return { collections: collections.map((c) => ({ ...c, asset_ids: [...c.asset_ids] })) };
    },
    saveAssetCollection: async (payload) => {
      inFlightListOrSave += 1;
      maxOverlap = Math.max(maxOverlap, inFlightListOrSave);
      await new Promise((r) => setTimeout(r, 25));
      const existingIdx = payload.collection_id
        ? collections.findIndex((c) => c.collection_id === payload.collection_id)
        : -1;
      const saved = {
        collection_id: payload.collection_id || `col_${collections.length + 1}`,
        name: payload.name,
        description: payload.description,
        asset_ids: [...payload.asset_ids],
      };
      if (existingIdx >= 0) collections[existingIdx] = saved;
      else collections.push(saved);
      inFlightListOrSave -= 1;
      return saved;
    },
  };

  const results = await Promise.all(files.map((file) => ingestProductDetailImagesToLibrary({
    controller,
    productTitle: "并发测试洗地机",
    filePaths: [file],
  })));

  assert.ok(results.every((r) => r.ok === true), "all concurrent ingests must succeed");
  assert.equal(maxOverlap, 1, "listAssetCollections/saveAssetCollection must never overlap");
  assert.equal(collections.length, 1, "concurrent ingests for same product must not create duplicate collections");
  assert.equal(collections[0].asset_ids.length, 3, "concurrent ingests must preserve all asset_ids without lost updates");
}

function createFakeDownload({ origin, filename, bytes }) {
  const item = new EventEmitter();
  let savePath = "";
  item.getURL = () => `${origin}/export/${encodeURIComponent(filename)}`;
  item.getFilename = () => filename;
  item.setSavePath = (target) => {
    savePath = target;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  };
  item.getSavePath = () => savePath;
  return item;
}

async function testDownloadHookFiresForImageAndZip(tmpDir) {
  const session = new EventEmitter();
  const origin = "http://127.0.0.1:18990";
  const webContents = { send() {} };
  const fakeWindow = { webContents, isDestroyed: () => false };
  const exportRoot = path.join(tmpDir, "exports");
  const desktopDir = path.join(tmpDir, "desktop");
  fs.mkdirSync(desktopDir, { recursive: true });

  const calls = [];
  const reg = registerProductDetailDownloads({
    session,
    getMainWindow: () => fakeWindow,
    getProductDetailOrigin: () => origin,
    getDesktopPath: () => desktopDir,
    getExportRoot: () => exportRoot,
    onCompletedImages: async (payload) => {
      calls.push(payload);
      session.emit("images-ingested");
    },
  });

  function completeDownload(item) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No ingest callback for ${item.getFilename()}`)), 5000);
      session.once("images-ingested", () => {
        clearTimeout(timer);
        resolve();
      });
      item.emit("done", {}, "completed");
    });
  }

  // 1. Single PNG download
  const pngItem = createFakeDownload({
    origin,
    filename: "高压清洗机_详情长图.png",
    bytes: Buffer.from("fake-png"),
  });
  session.emit("will-download", { preventDefault() {} }, pngItem, webContents);
  await completeDownload(pngItem);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].productTitle, "高压清洗机");
  assert.equal(calls[0].filePaths.length, 1);
  assert.ok(calls[0].filePaths[0].endsWith("高压清洗机_详情长图.png"));

  // 2. Main-image zip extraction
  const zip = new JSZip();
  zip.file("01.jpg", Buffer.from("jpg1"));
  zip.file("02.png", Buffer.from("png2"));
  const zipBytes = await zip.generateAsync({ type: "nodebuffer" });
  const zipItem = createFakeDownload({
    origin,
    filename: "高压清洗机_主图.zip",
    bytes: zipBytes,
  });
  session.emit("will-download", { preventDefault() {} }, zipItem, webContents);
  await completeDownload(zipItem);

  assert.equal(calls.length, 2);
  assert.equal(calls[1].productTitle, "高压清洗机");
  assert.equal(calls[1].filePaths.length, 2);

  reg.dispose();
}

function testRendererAndMainWiring() {
  const mainSrc = fs.readFileSync(path.join(root, "src", "main", "main.cjs"), "utf8");
  assert.ok(mainSrc.includes("product-detail-material-ingest.cjs"), "main.cjs must wire ingest helper");
  assert.ok(mainSrc.includes("ingestProductDetailImagesToLibrary"), "main.cjs must pass onCompletedImages");

  const batchAssetsSrc = fs.readFileSync(path.join(root, "src", "renderer", "BatchAssets.tsx"), "utf8");
  for (const needle of [
    "mat-hub",
    "mat-sidebar",
    "按产品 / 专题归类",
    "mediaFilter",
    "图片 (",
    "视频 (",
    "导入文件夹",
    "前往成片中心",
  ]) {
    assert.ok(batchAssetsSrc.includes(needle), `BatchAssets.tsx missing Wave 3 symbol/text: ${needle}`);
  }

  const officialSrc = fs.readFileSync(path.join(root, "src", "renderer", "OfficialMaterialsPage.tsx"), "utf8");
  for (const needle of [
    "materials-hub-bar",
    "我的素材库（含产品详情图）",
    "官方场景素材",
    "MaterialsCollectionsPage",
    "成片中心",
  ]) {
    assert.ok(officialSrc.includes(needle), `OfficialMaterialsPage.tsx missing Wave 3 symbol/text: ${needle}`);
  }

  const appSrc = fs.readFileSync(path.join(root, "src", "renderer", "App.tsx"), "utf8");
  assert.ok(appSrc.includes('onOpenFinished={() => setActive("finished")}'), "App.tsx must wire finished center link");
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wave3-mat-"));
  try {
    await testNormalizeCollectionName();
    await testIngestFlow(tmpDir);
    await testConcurrentIngestSerialized(tmpDir);
    await testDownloadHookFiresForImageAndZip(tmpDir);
    testRendererAndMainWiring();
    console.log("wave3-materials-library.self_check.cjs passed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

void main();
