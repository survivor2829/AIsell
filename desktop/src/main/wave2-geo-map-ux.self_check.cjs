"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..", "..");
const regions = require(path.join(root, "src", "shared", "map-regions.json"));
const {
  POPULAR_CITIES,
  INDUSTRY_PRESETS,
  matchRegionFromText,
} = require(path.join(root, "src", "shared", "map-wizard-helpers.cjs"));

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

  const geoSrc = fs.readFileSync(path.join(root, "src", "renderer", "GeoPanel.tsx"), "utf8");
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

  const mapSrc = fs.readFileSync(path.join(root, "src", "renderer", "MapAcquisitionPanel.tsx"), "utf8");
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
