"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { identityKey, skippedRetryBlockedReason } = require("../../rpa/active_touch/touch_task_state.cjs");
const { TOUCH_RECOVERY_CONSTANTS, TOUCH_TASK_TRANSITIONS, assertTransition } = require("../shared/wechat-module-state.cjs");

function verifiedPart(part) {
  return part?.status === "sent_verified" && part.assumed_sent !== true
    && (part.manual_resolution !== "sent" || part.db_confirmed === true);
}

function verifiedTouch(row) {
  return row?.status === "sent_verified" && row.needs_internal_review !== true
    && !row.message_parts?.some(part => !verifiedPart(part));
}

// An interrupted contact may have no fully verified delivery, yet one or
// more parts must never be replayed. Keep this separate from customer totals.
function protectedPartCount(row) {
  if (row.message_parts?.length) return row.message_parts.reduce((count, part) =>
    count + Number(["sent_verified", "clicked", "outcome_unknown"].includes(part.status)), 0);
  return Number(row.send_attempted === true || row.needs_internal_review === true
    || ["sent_verified", "clicked", "outcome_unknown", "outcome_unknown_skipped", "recipient_unreachable_skipped"].includes(row.status));
}

function verifiedTouchProgress(rows) {
  let verifiedSent = 0;
  let protectedParts = 0;
  const verifiedDays = {};
  for (const row of rows) {
    protectedParts += protectedPartCount(row);
    if (!verifiedTouch(row)) continue;
    verifiedSent += 1;
    const date = new Date(row.verified_at || row.updated_at || "");
    if (!Number.isFinite(date.getTime())) continue;
    const day = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
    verifiedDays[day] = (verifiedDays[day] || 0) + 1;
  }
  return { verifiedSent, verifiedDays, protectedParts };
}

function touchSendSummary(rows, version, complete) {
  const summary = { complete, verified_count: 0, pass_count: 0, recurrence_count: 0, partial_count: 0, unknown_count: 0 };
  for (const row of rows) {
    if (verifiedTouch(row)) summary.verified_count += 1;
    if (row.send_check_version !== version) continue;
    if (row.send_point_obstruction) summary.recurrence_count += 1;
    else if (row.send_point_checked && verifiedTouch(row)) summary.pass_count += 1;
    if (row.needs_internal_review === true || ["outcome_unknown", "outcome_unknown_skipped", "prepared", "clicked"].includes(row.status)
      || row.message_parts?.some((part) => ["outcome_unknown", "prepared", "clicked"].includes(part.status))) summary.unknown_count += 1;
    if (!verifiedTouch(row) && row.status !== "recipient_unreachable_skipped"
      && row.message_parts?.some((part) => part.status === "sent_verified" && !part.manual_resolution)) summary.partial_count += 1;
  }
  return summary;
}

const COMPLETED_ROW_STATES = new Set(["sent_verified", "identity_skipped", "ai_failed_skipped", "pre_send_skipped", "outcome_unknown_skipped", "partial_sent_skipped", "recipient_unreachable_skipped"]);

// Automatic and manual retries can both rewind current_index past sent rows.
function completedTouchCount(rows) {
  return rows.reduce((done, row) => done + Number(COMPLETED_ROW_STATES.has(row?.status)), 0);
}

// The window a verified send happened in, for the undelivered-notice check.
function sentWindow(executionDir) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(executionDir, "state.json"), "utf8"));
    return state.window_pid && state.window_handle ? { pid: state.window_pid, hWnd: String(state.window_handle), inputPoint: state.message_input_point } : null;
  } catch { return null; }
}
function setTouchTaskStatus(task, nextStatus) {
  if (!task) return nextStatus;
  task.status = assertTransition(TOUCH_TASK_TRANSITIONS, task.status || "idle", nextStatus, "touch_task");
  return task.status;
}

const { PRE_SEND_RECOVERY_ATTEMPTS } = TOUCH_RECOVERY_CONSTANTS; // One retry, then skip and move on (user 2026-11-07).
const AUTO_RETRY_REASONS = new Set(["search_result_not_opened", "search_result_identity_unverified", "exact_search_result_not_found"]);
// Pre-send skips the end-of-list round leaves alone: the contact's own data decides them, so a
// second try ends the same way.
const PRE_SEND_NO_AUTO_RETRY_REASONS = new Set(["contact_name_not_unique", "contact_identity_not_unique", "contact_identity_missing",
  "contact_disabled", "wechat_id_missing", "wechat_account_identity_missing", "wechat_account_ambiguous", "contact_snapshot_changed",
  "powershell_blocked_by_antivirus"]);
const AUTO_RETRY_PRE_SEND_GIVE_UP_COUNT = 5;
const DEFAULT_AUTO_RETRY_CHECKPOINT_INTERVAL = 200;
function eligibleAutoRetryIds(rows, startIndex = 0, endIndex = rows.length) {
  return (rows || []).slice(startIndex, endIndex).filter((row) => !row?.auto_retried && !skippedRetryBlockedReason(row) && (
    (row?.status === "identity_skipped" && AUTO_RETRY_REASONS.has(String(row.skip_record?.reasonCode || "")))
    || (row?.status === "pre_send_skipped" && nothingSent(row)
      && !PRE_SEND_NO_AUTO_RETRY_REASONS.has(String(row.skip_record?.reasonCode || "")))))
    .map((row) => String(row.id));
}
// A contact skipped before anything of it went out (every part still pending or not attempted).
function nothingSent(row) {
  return row?.send_attempted === false && (row.message_parts || []).every((part) => ["pending", "not_attempted"].includes(String(part?.status || "pending")));
}
// The first contacts of a run failing the same way pause it (user 2026-11-09).
const EARLY_FAILURE_PAUSE_COUNT = 3;
const EARLY_FAILURE_PAUSE_MESSAGE = "这台电脑暂时发不出去，问题已经自动上报，不需要您做别的。软件更新修好后，点「继续」接着发剩下的人。";
const DRAFT_FAILURE_PAUSE_MESSAGE = "连续几位联系人的文字草稿都没能确认发出，为避免在聊天里留下未发草稿，任务已自动暂停，问题已自动上报。请检查输入法或微信状态后再点「继续」。";
// An environment failure after contacts already went out: the customer can usually fix it (WeChat
// logged out, busy or not in front), so the pause says so instead of "wait for an update".
const ENVIRONMENT_PAUSE_MESSAGE = "微信现在用不了，后面几位都没有发送。请确认电脑上的微信已登录、没有被别的操作占用，处理好后点「继续」。问题已经自动上报。";
// WeChat's main window could not be recognized even after the driver tried to bring it back. Retrying
// for 10 minutes per contact looked like a frozen run to the customer (1.3.4/1.3.5 field, 653-contact
// list): after a short wait (a locked screen or a WeChat restart clears by itself) the run pauses on
// the same contact, which stays unsent.
const WECHAT_WINDOW_PAUSE_REASONS = new Set(["personal_wechat_main_window_not_found", "wechat_window_not_found"]);
const SEND_POINT_OBSCURED = "wechat_send_point_obscured";
const SEND_POINT_OBSCURED_MESSAGE = "已暂停在当前联系人，进度已保存。请移开挡住微信右下角发送按钮的窗口，再点「重新加入并继续」。";
const SEND_POINT_OBSCURED_WAIT_MS = 5_000;
const SEND_POINT_OBSCURED_MAX_WAIT_MS = 90_000;
const SEND_POINT_OBSCURED_WAIT_MESSAGE = "请移开挡住微信右下角发送按钮的窗口，恢复后会自动核对当前联系人";
const WECHAT_WINDOW_PAUSE_AFTER_MS = 60_000;
const WECHAT_WINDOW_PAUSE_MESSAGE = "没有认出电脑上的微信主窗口，已停在当前联系人。请登录微信，打开聊天主窗口，再点「重新加入并继续」。";
const WECHAT_LOGIN_WAIT_MS = 30_000;
const WECHAT_LOGIN_WAIT_MESSAGE = "微信已退出登录，这一位还没有发送。请在电脑上重新登录微信，登录后会自动接着发。";
function isDraftInputFailureReason(reasonCode) {
  const code = String(reasonCode || "");
  return code === "atomic_draft_changed"
    || code === "input_draft_read_failed"
    || code === "message_input_failed"
    || code.startsWith("message_input_failed_");
}
const {
  PRE_SEND_RECOVERY_DELAYS_MS,
  ENVIRONMENT_RECOVERY_WAIT_MS,
  ENVIRONMENT_RECOVERY_MAX_MS
} = TOUCH_RECOVERY_CONSTANTS;
const TOUCH_PREPARE_SLOW_MS = 10_000;
const WECHAT_LOCK_RETRY_MS = 1_000;
const IDENTITY_RECOVERY_DELAYS_MS = Object.freeze([2_000]); // One retry, then skip (user 2026-11-07).
const IDENTITY_RECOVERY_ATTEMPTS = IDENTITY_RECOVERY_DELAYS_MS.length;
const SEARCH_CAPTURE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const TOUCH_WORKFLOW_REASON_CODES = Object.freeze({
  payloadIncomplete: "touch_task_payload_incomplete",
  executorUnavailable: "workflow_executor_unavailable",
  draftGenerationFailed: "touch_draft_generation_failed"
});
const TOUCH_PRE_SEND_STOP_REASONS = new Set([
  "batch_authorization_missing", "contact_identity_ambiguous", "contact_or_message_missing", "contact_snapshot_changed",
  "executor_contact_mismatch", "image_attempt_context_missing", "invalid_unclassified_reason", "prepared_task_persist_failed",
  "powershell_blocked_by_antivirus", "real_send_already_attempted", "real_send_explicit_allow_missing", "real_send_final_confirmation_missing",
  "real_send_gate_failed", "real_send_not_armed", "real_send_session_not_verified", "send_gate_not_passed",
  "task_attention_reason_missing", "task_context_mismatch", "task_context_missing", "touch_image_changed",
  "touch_sequence_changed", "wechat_account_ambiguous", "wechat_account_changed", "wechat_account_directory_missing",
  "wechat_account_identity_missing", "wechat_account_not_verified", "wechat_id_name_conflict"
  // Not wechat_search_result_landing_unverified: nothing was typed or sent, and a run paused there met the same contact
  // again after every resume. One retry, then the contact is skipped (user 2026-12-23).
]);
const MANUAL_RESOLUTION_REASONS = {
  sent: "用户已确认发送成功",
  not_sent: "用户已确认未发送，等待再次启动",
  skip: "用户无法确认发送结果，已跳过当前联系人"
};

function skippedDelivery(row) {
  const partial = row.message_parts?.some((part) => part.status === "sent_verified") === true;
  if (partial) {
    if (!row.reason.startsWith("部分内容已发送")) row.reason = `部分内容已发送，${row.reason}；已发送内容不会重发`;
    row.send_attempted = true;
  } else row.send_attempted = false;
  return partial ? "partial_sent" : "not_attempted";
}

function resumableFreshEdit(task, multipart) {
  const current = task.results?.[task.current_index];
  return Boolean(multipart && task.phase === "preparing_batch"
    && !Object.prototype.hasOwnProperty.call(current || {}, "message_parts")
    && ["pending", "generated"].includes(current?.status)
    && current?.retry_blocked === false
    && current?.send_attempted === false);
}

function workflowSignature({ script, contacts, imageIds = [], link = "", favorite = null, aiPolish = false }) {
  const multipart = imageIds.length > 0 || Boolean(link) || Boolean(favorite);
  return crypto.createHash("sha256").update(JSON.stringify({
    script: String(script || ""),
    ...(aiPolish === true ? { aiPolish: true } : {}),
    contacts: contacts.map(identityKey),
    ...(multipart ? { imageIds, link, ...(favorite ? { favorite } : {}) } : {})
  })).digest("hex");
}

module.exports = {
  AUTO_RETRY_PRE_SEND_GIVE_UP_COUNT,
  AUTO_RETRY_REASONS,
  COMPLETED_ROW_STATES,
  completedTouchCount,
  DEFAULT_AUTO_RETRY_CHECKPOINT_INTERVAL,
  DRAFT_FAILURE_PAUSE_MESSAGE,
  EARLY_FAILURE_PAUSE_COUNT,
  EARLY_FAILURE_PAUSE_MESSAGE,
  ENVIRONMENT_PAUSE_MESSAGE,
  ENVIRONMENT_RECOVERY_MAX_MS,
  ENVIRONMENT_RECOVERY_WAIT_MS,
  IDENTITY_RECOVERY_ATTEMPTS,
  IDENTITY_RECOVERY_DELAYS_MS,
  MANUAL_RESOLUTION_REASONS,
  PRE_SEND_NO_AUTO_RETRY_REASONS,
  PRE_SEND_RECOVERY_ATTEMPTS,
  PRE_SEND_RECOVERY_DELAYS_MS,
  SEARCH_CAPTURE_SWEEP_INTERVAL_MS,
  SEND_POINT_OBSCURED,
  SEND_POINT_OBSCURED_MAX_WAIT_MS,
  SEND_POINT_OBSCURED_MESSAGE,
  SEND_POINT_OBSCURED_WAIT_MESSAGE,
  SEND_POINT_OBSCURED_WAIT_MS,
  TOUCH_PREPARE_SLOW_MS,
  TOUCH_PRE_SEND_STOP_REASONS,
  TOUCH_WORKFLOW_REASON_CODES,
  WECHAT_LOCK_RETRY_MS,
  WECHAT_LOGIN_WAIT_MESSAGE,
  WECHAT_LOGIN_WAIT_MS,
  WECHAT_WINDOW_PAUSE_AFTER_MS,
  WECHAT_WINDOW_PAUSE_MESSAGE,
  WECHAT_WINDOW_PAUSE_REASONS,
  eligibleAutoRetryIds,
  isDraftInputFailureReason,
  nothingSent,
  resumableFreshEdit,
  protectedPartCount,
  sentWindow,
  setTouchTaskStatus,
  skippedDelivery,
  touchSendSummary,
  verifiedPart,
  verifiedTouch,
  verifiedTouchProgress,
  workflowSignature
};
