"use strict";
// Unified per-feature outcome telemetry contract across all 15 product modules.
// Only whitelisted tokens, booleans and non-negative integers cross the wire
// (no customer text, names, paths or IDs). Kept compatible with base 1.2.48.

const FEATURE_MODULES = Object.freeze([
  Object.freeze({ id: "active_touch", family: "精准触达", taskKinds: Object.freeze(["touch"]), legacySuccess: "wechat_workflow:task.succeeded" }),
  Object.freeze({ id: "touch_cleanup", family: "清理无效好友", taskKinds: Object.freeze(["cleanup"]) }),
  Object.freeze({ id: "auto_reply", family: "自动回复", taskKinds: Object.freeze(["auto_reply"]) }),
  Object.freeze({ id: "moments", family: "朋友圈运营", taskKinds: Object.freeze(["interact", "publish"]), legacySuccess: "wechat_workflow:task.succeeded" }),
  Object.freeze({ id: "contact_sync", family: "联系人同步", taskKinds: Object.freeze(["contact_sync"]) }),
  Object.freeze({ id: "content_engine", family: "线索混剪", taskKinds: Object.freeze(["mix_video", "narrated_batch", "narrated_production", "quick_mix"]), legacySuccess: "content_engine:task_completed" }),
  Object.freeze({ id: "product_video", family: "场景效果视频", taskKinds: Object.freeze(["product_video"]) }),
  Object.freeze({ id: "digital_human", family: "数字人视频", taskKinds: Object.freeze(["digital_human"]) }),
  Object.freeze({ id: "product_detail", family: "产品详情图", taskKinds: Object.freeze(["product_detail"]) }),
  Object.freeze({ id: "geo_publish", family: "GEO推广", taskKinds: Object.freeze(["geo_publish", "geo_check"]) }),
  Object.freeze({ id: "social_acquisition", family: "关键词获客", taskKinds: Object.freeze(["social_acquisition", "social_acquisition_action"]) }),
  Object.freeze({ id: "map_acquisition", family: "地图获客", taskKinds: Object.freeze(["map_acquisition"]) }),
  Object.freeze({ id: "social_nurture", family: "养号", taskKinds: Object.freeze(["social_nurture"]) }),
  Object.freeze({ id: "social_publish", family: "一键分发", taskKinds: Object.freeze(["social_publish"]) }),
  Object.freeze({ id: "phone_matrix", family: "手机矩阵", taskKinds: Object.freeze(["phone_batch"]) })
]);

const VALID_OUTCOMES = new Set(["succeeded", "failed", "unknown", "degraded"]);
const SAFE_TOKEN = /^[a-z0-9][a-z0-9_.:-]{0,63}$/i;
const SAFE_SCENARIO = /^[a-z0-9_.-]{1,64}$/i;

function reportFeatureOutcome(logger, { module, taskKind, status = "succeeded", scenario = "", complete = true, done, total, code, traceId = "" } = {}) {
  try {
    if (!logger || typeof logger.event !== "function") return false;
    const mod = typeof module === "string" && SAFE_TOKEN.test(module) ? module : "";
    const kind = typeof taskKind === "string" && SAFE_TOKEN.test(taskKind) ? taskKind : "";
    const outcome = VALID_OUTCOMES.has(status) ? status : "succeeded";
    if (!mod || !kind) return false;
    const details = {
      task_kind: kind,
      outcome,
      complete: complete !== false
    };
    if (typeof scenario === "string" && SAFE_SCENARIO.test(scenario)) details.scenario = scenario;
    if (Number.isFinite(done) && done >= 0 && done <= 86400000) details.done = Math.round(done);
    if (Number.isFinite(total) && total >= 0 && total <= 86400000) details.total = Math.round(total);
    const eventCode = typeof code === "string" && SAFE_TOKEN.test(code) ? code : (outcome === "succeeded" ? "ok" : outcome);
    const options = { level: "info", code: eventCode, trace: true };
    if (typeof traceId === "string" && traceId) options.traceId = traceId;
    logger.event(mod, "feature.outcome", details, options);
    return true;
  } catch {
    return false;
  }
}

module.exports = { FEATURE_MODULES, VALID_OUTCOMES, reportFeatureOutcome };
