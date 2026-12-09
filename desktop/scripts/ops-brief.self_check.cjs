"use strict";

const assert = require("node:assert/strict");
const { classifyModule, aggregateByModule, buildRecommendations, formatOpsBrief, parseArgs } = require("./ops-brief.cjs");

assert.equal(classifyModule("wechat_adapter", "search_result_identity_unverified"), "微信拓客");
assert.equal(classifyModule("active_touch", "touch_skipped_image_paste_not_accepted"), "微信拓客");
assert.equal(classifyModule("line_ocr", "line_ocr_exited_1"), "微信拓客");
assert.equal(classifyModule("geo_workbench", "geo_publish_failed"), "GEO精准获客");
assert.equal(classifyModule("geo_publish", "GEO_CHECK_FAILED"), "GEO精准获客");
assert.equal(classifyModule("map_acquisition", "MAP_TASK_FAILED"), "GEO精准获客");
assert.equal(classifyModule("content_engine", "auto_mix_voice_verification_failed"), "线索/场景视频");
assert.equal(classifyModule("product_video", "product_video_shot_too_short"), "线索/场景视频");
assert.equal(classifyModule("product_detail", "PlannerError"), "产品详情图");
assert.equal(classifyModule("product_detail_download", "PRODUCT_DETAIL_DOWNLOAD_FAILED"), "产品详情图");
assert.equal(classifyModule("social_nurture", "nurture_element_missing"), "账号矩阵");
assert.equal(classifyModule("app", "main_thread_lag"), "更新与底座");
assert.equal(classifyModule("checkup", "checkup_wechat_warn"), "更新与底座");

const sampleServer = {
  nowSec: 1_796_810_500,
  versions24h: [{ version: "1.4.15", installs: 2, events: 80 }],
  capsules: [
    { module: "content_engine", code: "cover_download_failed", capsules: 2, occurrences: 5, versions: "1.4.14" },
    { module: "product_detail", code: "PlannerError", capsules: 1, occurrences: 3, versions: "1.4.14" }
  ],
  reportsErr: [
    { module: "app", code: "main_thread_lag", count: 1, version: "1.4.14" }
  ],
  watchdogAndUpdateAlerts: [
    { ts: 1_796_810_100, version: "1.4.14", code: "main_thread_lag", body: "{}" }
  ],
  feedbackTotal: 12,
  feedbackItems: [
    { id: "1", status: "new", nickname: "测试客户", version: "1.4.15", receivedAt: 1_796_810_200, text: "反馈内容摘要", hasReply: false }
  ]
};

const byModule = aggregateByModule(sampleServer);
assert.equal(byModule["线索/场景视频"].occurrences, 5);
assert.equal(byModule["产品详情图"].capsules, 1);
assert.equal(byModule["更新与底座"].reportFaults, 1);

const snapshot = {
  days: 14,
  git: { localVersion: "1.4.15", branch: "main", head: "1482c14a", dirtyCount: 0, commits: ["1482c14a feat"], stashes: ["stash@{0}: wip"] },
  channels: {
    beta: { channel: "beta", empty: true },
    test: { channel: "test", version: "1.4.15", urgency: "normal", publishedAt: "2026-12-09T09:27:20.281Z" }
  },
  server: sampleServer
};

const recs = buildRecommendations(snapshot);
assert.ok(recs.some((line) => line.includes("main_thread_lag")));
assert.ok(recs.some((line) => line.includes("待回复")));
assert.ok(recs.some((line) => line.includes("stash")));

const formatted = formatOpsBrief(snapshot);
assert.match(formatted, /小玺单兵 60 秒晨报/);
assert.match(formatted, /线索\/场景视频/);
assert.match(formatted, /1\.4\.15/);

assert.deepEqual(parseArgs(["--days", "7", "--json", "--local-only"]), { days: 7, json: true, skipRemote: true });
console.log("ops-brief self-check passed");
