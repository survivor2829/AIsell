const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { app, nativeImage } = require("electron");
const { prepareUploadImageFile } = require("../src/main/geo-publish-drivers.cjs");
const { buildPublishPayload, createGeoMediaService } = require("../src/main/geo-rich-media.cjs");

const DIRECTOR_LEAK_RE = /(?:^|\n)(?:结合[^\n]{1,32}(?:画面|照片|配图|插图|场景)[，,]\s*(?:强调|说明|展示|体现|突出)|用(?:结构图|流程图|对比表|图表|表格)把[^\n]{2,60}串起来)/u;

function verifyPreparedFile(filePath, tempFilesChecked) {
  const prepared = prepareUploadImageFile(filePath);
  try {
    const st = fs.statSync(prepared.uploadFile);
    assert.ok(st.size > 0 && st.size <= 4.5 * 1024 * 1024, `Normalized size out of range for ${filePath}: ${st.size}`);
    const decoded = nativeImage.createFromPath(prepared.uploadFile);
    assert.ok(decoded && !decoded.isEmpty(), `Normalized image failed to decode: ${prepared.uploadFile}`);
    const sz = decoded.getSize();
    assert.ok(sz.width > 0 && sz.height > 0, `Invalid dimensions for ${prepared.uploadFile}`);
    if (prepared.uploadFile !== filePath) tempFilesChecked.push(prepared.uploadFile);
    return st.size;
  } finally {
    prepared.cleanup();
    if (prepared.uploadFile !== filePath) {
      assert.equal(fs.existsSync(prepared.uploadFile), false, `Temp file leaked: ${prepared.uploadFile}`);
    }
  }
}

function makeOversizedPngFixture(tmpDir) {
  const w = 2600;
  const h = 1800;
  const raw = Buffer.allocUnsafe(w * h * 4);
  let seed = 0x12345678;
  for (let i = 0; i < raw.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    raw[i] = seed & 0xff;
    raw[i + 1] = (seed >>> 8) & 0xff;
    raw[i + 2] = (seed >>> 16) & 0xff;
    raw[i + 3] = 255;
  }
  const img = nativeImage.createFromBitmap(raw, { width: w, height: h });
  const png = img.toPNG();
  const file = path.join(tmpDir, "synthetic-oversized.png");
  fs.writeFileSync(file, png);
  return file;
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-verify-geo-"));
  const tempFilesChecked = [];
  const summary = {
    syntheticFixtureMB: 0,
    syntheticNormalizedMB: 0,
    realOversizedTested: 0,
    realMaxOriginalMB: 0,
    realMaxNormalizedMB: 0,
    realArticlesChecked: 0,
    realPlatformPayloadsChecked: 0
  };

  try {
    // 1. Synthetic oversized noisy PNG (>12MB)
    const fixture = makeOversizedPngFixture(tmpDir);
    const fixtureBytes = fs.statSync(fixture).size;
    summary.syntheticFixtureMB = +(fixtureBytes / 1048576).toFixed(2);
    assert.ok(fixtureBytes > 12 * 1024 * 1024, `Expected >12MB synthetic fixture, got ${fixtureBytes}`);
    const normBytes = verifyPreparedFile(fixture, tempFilesChecked);
    summary.syntheticNormalizedMB = +(normBytes / 1048576).toFixed(2);

    // 2. Real cached NAS assets & real saved articles (strictly read-only)
    const geoDir = path.join(app.getPath("appData"), "xiaoxi-active-touch-test", "data", "geo_workbench");
    const indexPath = path.join(geoDir, "media-cache", "index.json");
    if (fs.existsSync(indexPath)) {
      const idx = JSON.parse(fs.readFileSync(indexPath, "utf8"));
      const assets = Array.isArray(idx) ? idx : (idx.assets || Object.values(idx.byId || {}));
      for (const asset of assets) {
        const fp = asset?.cacheFile || asset?.filePath || "";
        if (!fp || !fs.existsSync(fp)) continue;
        const size = fs.statSync(fp).size;
        const isJpeg = /\.(?:jpe?g)$/i.test(fp);
        const isPngOrWebp = /\.(?:png|webp)$/i.test(fp);
        const needsNorm = (isJpeg && size > 4_200_000) || (isPngOrWebp && size > 1_200_000) || (!isJpeg && !isPngOrWebp && size > 4_200_000);
        if (!needsNorm) continue;
        const outSize = verifyPreparedFile(fp, tempFilesChecked);
        summary.realOversizedTested += 1;
        summary.realMaxOriginalMB = Math.max(summary.realMaxOriginalMB, +(size / 1048576).toFixed(2));
        summary.realMaxNormalizedMB = Math.max(summary.realMaxNormalizedMB, +(outSize / 1048576).toFixed(2));
      }
    }

    const statePath = path.join(geoDir, "state.json");
    if (fs.existsSync(statePath)) {
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      const mediaService = createGeoMediaService({ dataDir: geoDir });
      const richArticles = (state.articles || []).filter((a) =>
        a && (a.richStructured || (Array.isArray(a.mediaSlots) && a.mediaSlots.length > 0))
      );
      const targetId = "c9a9a33c-a10f-4273-ac3e-f57858faf0f1";
      const sample = richArticles.slice(-10);
      const targetArt = richArticles.find((a) => a.id === targetId);
      if (targetArt && !sample.some((a) => a.id === targetId)) sample.push(targetArt);

      for (const art of sample) {
        summary.realArticlesChecked += 1;
        for (const platform of ["toutiao", "baijiahao", "sohu", "zhihu"]) {
          const payload = buildPublishPayload({
            article: art,
            platform,
            resolveAssetFile: mediaService.resolveAssetFile,
            strictMedia: true
          });
          summary.realPlatformPayloadsChecked += 1;
          assert.equal(DIRECTOR_LEAK_RE.test(payload.expectedPlainText || ""), false, `Director note leaked in ${art.id} (${platform})`);
          for (const img of payload.inlineImages || []) {
            verifyPreparedFile(img.file, tempFilesChecked);
          }
          for (const cover of payload.coverFiles || []) {
            verifyPreparedFile(cover, tempFilesChecked);
          }
        }
      }
    }

    console.log("VERIFY_GEO_REAL_DATA_OK", JSON.stringify(summary));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

app.whenReady()
  .then(() => run())
  .then(() => app.exit(0))
  .catch((err) => {
    console.error("VERIFY_GEO_REAL_DATA_FAILED", err);
    app.exit(1);
  });
