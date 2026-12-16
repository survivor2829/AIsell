"use strict";
const { foregroundEvidence, blockingWindow } = require("./wechat-foreground.cjs");
const { workflowPolicies } = require("./wechat-failure-policy.cjs");

// Also applied to imported evidence. Unknown strings must not become a ticket, a log key or an instruction.
const reasons = new Set([...Object.keys(workflowPolicies), ...require("./wechat-rule-catalog.json").map(row => row.reason),
  "operation_timeout", "observer_exception", "moments_open_failed", "not_foreground", "target_changed", "wechat_action_after_pause", "wechat_receipt_after_pause"]);
const { IMAGE_STAGES } = require("./failure-diagnostics.cjs");
const calls = new Set([...IMAGE_STAGES, "open_moments", "send", "pause", "window_probe", "open_window", "restore_chat", "prepare_window",
  "contact_send", "click-search-result-dry-run", "confirm-vision-title", "verify_session", "input-message-dry-run",
  "input-message", "draft", "session_reuse", "session_reuse_verify", "before_send_snapshot", "send_session_check",
  "send_click", "after_send_confirmation", "visual_send", "image_send", "vision_search", "vision_title",
  "executor", "close_permit", "wait_step", "pause_reply", "pause_effective", "like", "comment", "publish"]);
const kinds = new Set(["text", "image", "link", "reply", "handoff", "interact", "publish", "like", "comment", "control"]);
const operations = new Set(["send","open_moments","pause"]);
const receipts = new Set(["not_attempted", "prepared", "clicked", "sent_verified", "outcome_unknown"]);
const windowStates = new Set(["ready", "missing", "changed", "hung", "probe_failed", "obstructed", "unknown"]);
const events = new Set(["start", "ok", "fail", "returned", "receipt", "stop_requested", "timeout", "end", "late_return"]);
const mainStates = new Set(["responding", "heartbeat_missing", "unknown"]);
const automationStates = new Set(["pending", "returned", "no_return", "late_return", "not_observed"]);
const lateStates = new Set(["confirmed", "possible", "none", "unknown"]);
const int = (value, max = 86400000) => Number.isSafeInteger(value) && value >= 0 ? Math.min(max, value) : 0;
const token = (set, value, fallback = "") => set.has(value) ? value : fallback;

function cleanObservation(raw) {
  if (raw?.schema !== 1 || !operations.has(raw.operation) || !kinds.has(raw.kind)) return null;
  const window = foregroundEvidence(raw);
  return {
    schema: 1, operation: raw.operation, kind: raw.kind, status: token(events, raw.status, "fail"),
    stage: token(calls, raw.stage), last_success: token(calls, raw.last_success), pending_stage: token(calls, raw.pending_stage),
    reason: token(reasons, raw.reason), elapsed_ms: int(raw.elapsed_ms), attempt_count: int(raw.attempt_count, 1000000),
    main_status: token(mainStates, raw.main_status, "unknown"),
    automation_status: token(automationStates, raw.automation_status, "not_observed"),
    wechat_status: blockingWindow(window) ? "obstructed" : token(windowStates, raw.wechat_status, "unknown"),
    receipt: token(receipts, raw.receipt), attempted: typeof raw.attempted === "boolean" ? raw.attempted : null,
    ...(Number.isSafeInteger(raw.click_ms) && raw.click_ms >= 0 && raw.click_ms <= raw.elapsed_ms ? { click_ms: int(raw.click_ms) } : {}),
    ...(Number.isSafeInteger(raw.pause_ms) && raw.pause_ms >= 0 && raw.pause_ms <= raw.elapsed_ms ? { pause_ms: int(raw.pause_ms) } : {}),
    pause_requested: raw.pause_requested === true, late_action: token(lateStates, raw.late_action, "unknown"),
    timed_out: raw.timed_out === true, late_return: raw.late_return === true,
    ...(raw.timed_out && raw.deadline ? { deadline: {
      stage: token(calls, raw.deadline.stage), last_success: token(calls, raw.deadline.last_success),
      main_status: token(mainStates, raw.deadline.main_status, "unknown"),
      automation_status: token(automationStates, raw.deadline.automation_status, "not_observed"),
      wechat_status: token(windowStates, raw.deadline.wechat_status, "unknown"), ms: int(raw.deadline.ms)
    } } : {}),
    ...window,
    timeline: (Array.isArray(raw.timeline) ? raw.timeline.slice(-16) : []).filter(x => calls.has(x?.stage) && events.has(x?.event))
      .map(x => ({ stage: x.stage, event: x.event, ms: int(x.ms), ...(receipts.has(x.receipt) ? { receipt: x.receipt } : {}) }))
  };
}

module.exports = { cleanObservation, calls, operations, kinds, reasons, windowStates, receipts };
