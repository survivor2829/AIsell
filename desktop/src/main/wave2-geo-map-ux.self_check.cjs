"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const root = path.resolve(__dirname, "..", "..");
const regions = require(path.join(root, "src", "shared", "map-regions.json"));

function loadMapWizardHelpers() {
  const tsPath = path.join(root, "src", "shared", "map-wizard-helpers.ts");
  const source = fs.readFileSync(tsPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    fileName: tsPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      strict: true,
    },
  });
  const mod = { exports: {} };
  const fn = new Function("exports", "module", transpiled.outputText);
  fn(mod.exports, mod);
  return mod.exports;
}

const {
  POPULAR_CITIES,
  INDUSTRY_PRESETS,
  matchRegionFromText,
} = loadMapWizardHelpers();

function run() {
  assert.ok(POPULAR_CITIES.length >= 8, "Expected at least 8 popular city presets");
  for (const city of POPULAR_CITIES) {
    const prov = regions.find((p) => p.name === city.province);
    assert.ok(prov, `Missing province in map-regions.json for ${city.label}: ${city.province}`);
    const matchCity = (prov.cities || []).find((c) => c.name === city.city);
    assert.ok(matchCity, `Missing city in map-regions.json for ${city.label}: ${city.city}`);
  }

  assert.ok(INDUSTRY_PRESETS.length >= 4, "Expected at least 4 industry presets");
  for (const preset of INDUSTRY_PRESETS) {
    assert.ok(preset.id && preset.label && preset.device && preset.keywords && preset.description);
  }

  assert.deepEqual(matchRegionFromText("上海", regions), { province: "上海市", city: "上海市" });
  assert.deepEqual(matchRegionFromText("浙江杭州", regions), { province: "浙江省", city: "杭州市" });
  assert.deepEqual(matchRegionFromText("江苏省南京", regions), { province: "江苏省", city: "南京市" });
  assert.deepEqual(matchRegionFromText("四川省", regions), { province: "四川省", city: "成都市" });
  assert.equal(matchRegionFromText("", regions), null);
  assert.equal(matchRegionFromText("未知星系", regions), null);

  // Permanent guard: renderer ES modules must never import .cjs files (Vite dev serves .cjs with application/node).
  const rendererDir = path.join(root, "src", "renderer");
  for (const entry of fs.readdirSync(rendererDir)) {
    if (!/\.(ts|tsx)$/u.test(entry) || entry.endsWith(".d.ts")) continue;
    const text = fs.readFileSync(path.join(rendererDir, entry), "utf8");
    assert.ok(
      !/\bfrom\s+["'][^"']+\.cjs["']/u.test(text),
      `Renderer file ${entry} must not import a .cjs module directly (breaks Vite dev server MIME type)`
    );
  }

  const geoSrc = fs.readFileSync(path.join(rendererDir, "GeoPanel.tsx"), "utf8");
  for (const needle of [
    "ga-pipeline",
    "ga-shell",
    "ga-rail",
    "账号与资料",
    "AI 曝光检测",
    "批量生成文章",
    "批量确认发布",
    "account-refresh",
    "先跳过，直接进入工作台",
  ]) {
    assert.ok(geoSrc.includes(needle), `GeoPanel.tsx missing expected Wave 2 symbol/text: ${needle}`);
  }

  const mapSrc = fs.readFileSync(path.join(rendererDir, "MapAcquisitionPanel.tsx"), "utf8");
  for (const needle of [
    "map-wizard-steps",
    "① 选地区",
    "② 选行业与关键词",
    "③ 确认并开始找",
    "POPULAR_CITIES",
    "INDUSTRY_PRESETS",
    "matchRegionFromText",
    "xiaoxi.map.lastRegion",
  ]) {
    assert.ok(mapSrc.includes(needle), `MapAcquisitionPanel.tsx missing expected Wave 2 symbol/text: ${needle}`);
  }

  console.log("wave2-geo-map-ux.self_check.cjs passed");
}

run();
