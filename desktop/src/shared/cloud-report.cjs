// Application-owned additions keep diagnostic evolution compatible with the
// installed update base. The base validator still owns report identity/privacy.
const { reportEntry: baseReportEntry, token } = require("./cloud-contract.cjs");
const { sanitizeWechatWindowDiagnostics } = require("./wechat-window-diagnostics.cjs");
const { sanitizeWechatInputDiagnostics } = require("./wechat-send-diagnostics.cjs");
const { sanitizeFailureDiagnostics } = require("./failure-diagnostics.cjs");

function reportEntry(entry, context) {
  const result = baseReportEntry(entry, context);
  if (!result) return null;
  if (result.module === "wechat_workflow" && result.event === "contact_cleanup.symbol_confirm") {
    const keys = ["confirm_pass_count", "confirm_recurrence_count", "confirm_inconclusive_count", "confirm_delete_unknown_count"];
    const details = entry.details;
    const validCount = key => Number.isSafeInteger(details[key]) && details[key] >= 0 && details[key] <= 1000000;
    if (typeof details?.complete !== "boolean" || !keys.every(validCount)) return null;
    if (validCount("confirm_manual_count")) keys.push("confirm_manual_count");
    if (validCount("confirm_visual_count")) keys.push("confirm_visual_count");
    const long = ["long_pass_count", "long_recurrence_count", "long_inconclusive_count", "long_delete_unknown_count"];
    if (long.every(validCount)) keys.push(...long);
    result.details = { complete: details.complete, ...Object.fromEntries(keys.map(key => [key, details[key]])) };
    return result;
  }
  if (result.module === "active_touch" && result.event === "send_point.batch_summary") {
    const keys = ["verified_count", "pass_count", "recurrence_count", "partial_count", "unknown_count", "revision"];
    const details = entry.details;
    if (!result.traceId || typeof details?.complete !== "boolean" || !keys.every(key =>
      Number.isSafeInteger(details[key]) && details[key] >= 0 && details[key] <= 1000000
    ) || details.revision < 1 || details.pass_count > details.verified_count) return null;
    result.details = { complete: details.complete, ...Object.fromEntries(keys.map(key => [key, details[key]])) };
    return result;
  }
  Object.assign(result.details, sanitizeFailureDiagnostics(entry.details));
  for (const key of ["action", "task_kind", "scenario", "reason", "send_status", "verification_mode", "last_verification_reason", "input_read_reason", "input_read_exception_type", "input_read_exception_id", "input_read_exception_hresult", "input_read_exception_category", "exception_code", "wechat_version", "parent_trace_code", "parent_trace_id", "capture_mode", "scan_mode", "trigger_code", "outcome", "side_effect", "retryability", "failure_stage"]) {
    const value = token(entry.details?.[key]);
    if (value) result.details[key] = value;
  }
  for (const key of ["ok", "send_attempted", "send_clicked", "exact_match", "outgoing", "is_latest", "is_new", "same_window", "input_cleared", "before_exact", "input_read_ok", "input_empty", "session_verified", "composer_verified", "input_verified", "restart_requested", "had_running_process", "stop_verified", "launch_deferred", "handled", "busy", "reply_enabled"]) {
    if (typeof entry.details?.[key] === "boolean") result.details[key] = entry.details[key];
  }
  if (entry.details?.send_attempted === null) result.details.send_attempted = null;
  for (const key of ["elapsed_ms", "duration_ms", "lag_ms", "scan_ms", "capture_attempts", "verification_attempts", "verification_elapsed_ms", "current_index", "done", "total", "pending_count", "process_count", "dpi", "window_width", "window_height", "candidate_count", "outgoing_exact_count", "previous_exact_count", "new_outgoing_exact_count", "receipt_verification_attempts"]) {
    const value = entry.details?.[key];
    if (Number.isFinite(value) && value >= 0 && value <= 86400000) result.details[key] = Math.round(value);
  }
  Object.assign(result.details, sanitizeWechatWindowDiagnostics(entry.details));
  Object.assign(result.details, sanitizeWechatInputDiagnostics(entry.details));
  // A measurement is a whole number named by its unit, so a new one needs no entry here or on the server
  // (server/maintenance/service.py MEASUREMENT, same rule). Only text fields are listed one by one.
  // Maintenance only: other modules (WeChat among them) keep their fields listed one by one.
  for (const [key, value] of Object.entries(entry.module === "maintenance" ? entry.details || {} : {})) {
    if (key in result.details) continue;
    if (!/^(?:[a-z][a-z0-9_]{0,58}_(?:mb|ms|count|bytes|percent)|backups_(?:before|after)|s_[a-z0-9_]{1,40})$/.test(key)) continue;
    if (Number.isFinite(value) && value >= 0 && value <= 100_000_000) result.details[key] = Math.round(value);
  }
  if (typeof entry.details?.complete === "boolean") result.details.complete = entry.details.complete;
  for (const key of ["verification_capture_ms", "verification_ocr_ms", "verification_candidates_ms", "verification_feed_ocr_ms", "verification_post_count", "verification_text_length"]) {
    const value = entry.details?.[key];
    if (Number.isFinite(value) && value >= 0 && value <= 86400000) result.details[key] = Math.round(value);
  }
  if (typeof entry.details?.verification_anchor_present === "boolean") result.details.verification_anchor_present = entry.details.verification_anchor_present;
  if (["matched", "unresolved", "different"].includes(entry.details?.header_state)) result.details.header_state = entry.details.header_state;
  if (Number.isSafeInteger(entry.details?.header_candidate_count) && entry.details.header_candidate_count >= 0 && entry.details.header_candidate_count <= 1000) result.details.header_candidate_count = entry.details.header_candidate_count;
  for (const key of ["header_recovery_attempted", "header_recovery_ok"]) {
    if (typeof entry.details?.[key] === "boolean") result.details[key] = entry.details[key];
  }
  return result;
}

module.exports = { reportEntry };
