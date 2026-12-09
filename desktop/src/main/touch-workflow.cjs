const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { cleanupStaleSearchCaptures } = require("../../rpa/active_touch/wechat_window_driver.cjs");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { generateFixedScriptFallback, generatePersonalizedDraft, validateTouchMessage, fillRespectfulTemplate, refreshGreeting } = require("./ai-draft.cjs");
const { diagnostics } = require("./diagnostics.cjs");
const { summarizeSendResult } = require("../shared/wechat-send-diagnostics.cjs");
const { normalizeTouchLink } = require("./touch-media.cjs");
const { classifyWechatFailure } = require("../shared/wechat-failure-policy.cjs");
const { executeMessageSequence, messageParts, canContinueTouchResult, unknownMessagePart, resolveUnknownMessagePart } = require("./touch-message-sequence.cjs");
const {
  authorizeTask,
  classifyContacts,
  createTask,
  identityKey,
  publicContact,
  isBatchAuthorized,
  loadTaskState,
  readTaskState,
  poisonedSearchCandidate,
  recordSkippedResult,
  recoverInterruptedTask,
  retrySkippedResults,
  saveTaskState,
  sendDelayMs,
  skippedTaskSummary,
  taskSnapshotHash
} = require("../../rpa/active_touch/touch_task_state.cjs");

const {
  TOUCH_RECOVERY_CONSTANTS,
  TOUCH_TASK_TRANSITIONS,
  UNCERTAIN_SEND_STATES,
  assertTransition
} = require("../shared/wechat-module-state.cjs");
function verifiedTouch(row) {
  return row?.status === "sent_verified" && row.needs_internal_review !== true
    && !row.message_parts?.some((part) => part.manual_resolution === "sent" && part.db_confirmed !== true);
}

function verifiedTouchProgress(rows) {
  let verifiedSent = 0;
  const verifiedDays = {};
  for (const row of rows) {
    if (!verifiedTouch(row)) continue;
    verifiedSent += 1;
    const date = new Date(row.verified_at || row.updated_at || "");
    if (!Number.isFinite(date.getTime())) continue;
    const day = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
    verifiedDays[day] = (verifiedDays[day] || 0) + 1;
  }
  return { verifiedSent, verifiedDays };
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
  return (rows || []).slice(startIndex, endIndex).filter((row) => !row?.auto_retried && !row?.poisoned && (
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
const WECHAT_WINDOW_PAUSE_REASONS = new Set(["personal_wechat_main_window_not_found"]);
const SEND_POINT_OBSCURED = "wechat_send_point_obscured";
const SEND_POINT_OBSCURED_MESSAGE = "微信发送区域被遮挡，已暂停在当前联系人。请关闭遮挡的弹窗后点「继续」。";
const SEND_POINT_OBSCURED_WAIT_MS = 5_000;
const SEND_POINT_OBSCURED_MAX_WAIT_MS = 90_000;
const SEND_POINT_OBSCURED_WAIT_MESSAGE = "微信发送区域被外部弹窗遮挡，正在等待弹窗消失后自动继续。";
const WECHAT_WINDOW_PAUSE_AFTER_MS = 60_000;
const WECHAT_WINDOW_PAUSE_MESSAGE = "没有认出电脑上的微信主窗口，这一位还没有发送。请打开微信并登录，把微信主窗口放在桌面上，再点「继续」。问题已经自动上报。";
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
let lastSearchCaptureSweepAt = null;
const TOUCH_WORKFLOW_REASON_CODES = Object.freeze({
  payloadIncomplete: "touch_task_payload_incomplete",
  executorUnavailable: "workflow_executor_unavailable",
  draftGenerationFailed: "touch_draft_generation_failed"
});
const IDENTITY_SKIP_REASONS = new Set([
  "contact_unavailable",
  "wechat_search_network_lookup_misclick",
  "exact_search_result_not_found",
  "search_result_identity_unverified",
  "search_result_not_opened",
  "customer_conversation_not_found"
]);
const TOUCH_PRE_SEND_STOP_REASONS = new Set([
  "batch_authorization_missing", "contact_identity_ambiguous", "contact_or_message_missing", "contact_snapshot_changed",
  "executor_contact_mismatch", "image_attempt_context_missing", "invalid_unclassified_reason", "prepared_task_persist_failed",
  "powershell_blocked_by_antivirus", "real_send_already_attempted", "real_send_explicit_allow_missing", "real_send_final_confirmation_missing",
  "real_send_gate_failed", "real_send_not_armed", "real_send_session_not_verified", "send_gate_not_passed",
  "task_attention_reason_missing", "task_context_mismatch", "task_context_missing", "touch_image_changed",
  "touch_sequence_changed", "wechat_account_ambiguous", "wechat_account_changed", "wechat_account_directory_missing",
  "wechat_account_identity_missing", "wechat_account_not_verified", "wechat_id_name_conflict",
  "wechat_search_result_landing_unverified"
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

// What the send drivers already said about a pre-send failure (stage, paste method, send-button state,
// input-point source, script line, exception type ...). Until 2026-11-24 a pre-send skip recorded only
// {reasonCode, deliveryStatus}: image_paste_not_accepted, atomic_conversation_changed and
// message_input_failed reached the field reports with no cause, although the driver had returned one.
// Kept: numbers, booleans and ASCII identifiers (customer names and chat text are never ASCII-only
// identifiers here), under keys that cannot hold contact data; one level of nesting.
const UNSAFE_EVIDENCE_KEY = /(?:message|text|title|name|nickname|remark|wechat_?id|wxid|account|customer|user|contact|phone|mobile|path|file|dir|raw|exception|content|clipboard_?text|draft|token|secret|key|url|query)/iu;
const DRIVER_EVIDENCE_KEY = /^(?:ok|reason|blocked_reason|rule_?id|errorid)$|(?:stage|phase|method|color|offset|source|ratio|attempts|line|type|hresult|attempted|verified|mode|_ms|elapsedms|count|index|exhausted|operation|status)$/u;
// A WeChat id or a phone-length digit run is contact data whatever the key is called.
const UNSAFE_EVIDENCE_VALUE = /(?:^wxid_|\d{7,})/iu;
function finiteDriverEvidence(source, depth = 0) {
  if (!source || typeof source !== "object" || Array.isArray(source)) return {};
  const kept = {};
  for (const [key, value] of Object.entries(source)) {
    if (Object.keys(kept).length >= 40) break;
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(key) || UNSAFE_EVIDENCE_KEY.test(key)) continue;
    // Only keys that name a diagnostic (stage, method, colour, source, ratio, count, line, type, time,
    // state ...); an unknown key such as "expected" or "target" may hold a contact and is dropped.
    if (!(value && typeof value === "object") && !DRIVER_EVIDENCE_KEY.test(key.toLowerCase())) continue;
    if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) kept[key] = value;
    else if (typeof value === "string" && /^[A-Za-z0-9_.:\-]{1,80}$/u.test(value) && !UNSAFE_EVIDENCE_VALUE.test(value)) kept[key] = value;
    else if (depth === 0 && value && typeof value === "object" && !Array.isArray(value)) {
      const nested = finiteDriverEvidence(value, 1);
      if (Object.keys(nested).length) kept[key] = nested;
    }
  }
  return kept;
}
function preSendEvidence(result) {
  const sources = { result, diagnostics: result?.diagnostics, send_diagnostics: result?.send_diagnostics || result?.state?.send_diagnostics };
  const evidence = {};
  for (const [name, source] of Object.entries(sources)) {
    const kept = finiteDriverEvidence(name === "result" ? Object.fromEntries(Object.entries(source || {})
      .filter(([key]) => !["diagnostics", "send_diagnostics", "state"].includes(key))) : source);
    if (Object.keys(kept).length) evidence[name] = kept;
  }
  return evidence;
}
// The few fields that say the most go straight onto the field-report event (diagnostics keeps
// *_stage / *_kind / *_code strings readable); the rest is in the passport.
function preSendCause(evidence) {
  const pick = (...keys) => { for (const source of [evidence.result, evidence.send_diagnostics, evidence.diagnostics]) for (const key of keys) {
    const value = source?.[key]; if (value !== undefined && value !== "") return value; } return undefined; };
  const stage = pick("driverStage", "driver_stage", "stage", "failure_stage", "phase");
  const errorType = pick("errorType", "error_type");
  const line = pick("source_line", "sourceLine", "errorLine", "script_line");
  const send = pick("sendAttempted", "send_attempted");
  return {
    ...(typeof stage === "string" ? { pre_send_stage: stage.slice(0, 48) } : {}),
    ...(typeof errorType === "string" ? { pre_send_error_kind: errorType.slice(0, 64) } : {}),
    ...((typeof line === "number" && Number.isInteger(line)) || (typeof line === "string" && /^\d+$/u.test(line)) ? { pre_send_line: Number(line) } : {}),
    ...(typeof send === "boolean" ? { pre_send_attempted: send } : {})
  };
}

// Why a contact no longer matched the task's snapshot (cfe8221b, 2026-11-21: 734 contacts skipped as
// contact_snapshot_changed in two hours and the record could not say why). Field names, counts and
// ages only, never the names themselves:
//   missing_from_contacts      the contact is gone from the synced address book
//   excluded_<reason>          still there but no longer touchable (disabled, duplicate name, ...)
//   identity_changed           still touchable, but these fields differ from the snapshot
const SNAPSHOT_FIELDS = ["wxid", "wechatId", "wechatAccountId", "name", "remark", "nickname"];
function snapshotChange(current, liveContacts, liveClassification, at) {
  const id = String(current.id);
  const snapshot = current.contact || {};
  const present = (Array.isArray(liveContacts) ? liveContacts : []).find((contact) => String(contact?.id) === id);
  const excluded = (liveClassification.excluded || []).find((entry) => String(entry?.contact?.id) === id);
  const eligible = (liveClassification.eligible || []).find((contact) => String(contact?.id) === id);
  const hours = (value) => { const time = Date.parse(String(value || "")); return Number.isFinite(time) ? Math.round((at.getTime() - time) / 360000) / 10 : -1; };
  // Compared in the snapshot's own form (publicContact: name falls back to remark/nickname).
  const live = eligible ? publicContact(eligible) : null;
  const changed = live ? SNAPSHOT_FIELDS.filter((field) => String(live[field] ?? "").trim() !== String(snapshot[field] ?? "").trim()) : [];
  const kind = !present ? "missing_from_contacts"
    : excluded ? `excluded_${String(excluded.reason_code || "unknown").replace(/[^a-z0-9_]/giu, "_")}`.slice(0, 48)
      : "identity_changed";
  const labels = { wxid: "微信内部号", wechatId: "微信号", wechatAccountId: "所属微信账号", name: "名称", remark: "备注", nickname: "昵称" };
  const reason = !present ? "联系人已不在同步的通讯录里，已跳过"
    : excluded ? `联系人现在不能触达（${excluded.reason || "已排除"}），已跳过`
      : changed.length ? `联系人资料已变化（${changed.map((field) => labels[field]).join("、")}），为防发错人已跳过`
        : "联系人已变化或不再允许触达，已跳过";
  return {
    reason,
    details: {
      change_kind: kind,
      ...(changed.length ? { changed_fields_code: changed.join(".") } : {}),
      contact_resynced: Boolean(present) && String(present.syncedAt ?? "") !== String(snapshot.syncedAt ?? ""),
      snapshot_sync_age_hours: hours(snapshot.syncedAt),
      live_sync_age_hours: hours(present?.syncedAt),
      live_contact_count: Array.isArray(liveContacts) ? liveContacts.length : 0,
      live_eligible_count: (liveClassification.eligible || []).length
    }
  };
}

// The core of a found-but-not-opened contact in one word, straight into the field report (user
// 2026-11-24: a failure must say its actual cause, not only "not opened"):
//   dropdown_stayed_after_retry  WeChat ignored both presses on the verified row
//   dropdown_stayed_<why>        it ignored the press and no retry was allowed (WeChat-ID mode, input...)
//   dropdown_closed              the dropdown went away, yet the chat title is not the contact's
// plus the first foreign window over the row and WeChat's keyboard language at the press.
const CLICK_EXPLAINED_REASONS = new Set(["search_result_not_opened", "search_result_identity_unverified",
  "wechat_search_result_landing_unverified", "wechat_search_network_lookup_misclick"]);
function clickCause(click) {
  if (!click || typeof click !== "object") return {};
  const retry = String(click.retry || "");
  const cause = click.dropdown_after_retry === true ? "dropdown_stayed_after_retry"
    : click.dropdown_after_retry === false ? "dropdown_closed_after_retry"
      : retry === "skipped_dropdown_closed" ? "dropdown_closed_before_retry"
        : click.dropdown_after_press === true ? `dropdown_stayed_${(retry || "unknown").replace(/^skipped_/u, "")}`
          : click.dropdown_after_press === false ? "dropdown_closed" : "";
  const cover = (Array.isArray(click.covering) ? click.covering : [])
    .map((window) => String(window?.process || window?.class || "").toLowerCase().replace(/[^a-z0-9_]/gu, "")).find(Boolean) || "";
  return {
    ...(cause ? { click_cause_code: cause.slice(0, 48) } : {}),
    click_cover_code: cover ? cover.slice(0, 40) : "none",
    ...(/^[0-9a-f]{4}$/u.test(String(click.keyboard_language || "")) ? { click_keyboard_code: click.keyboard_language } : {})
  };
}

function finiteSearchEvidence(diagnostics = {}, includeAttempts = true) {
  const evidence = {};
  if (['wechat_id', 'name', 'name_fallback'].includes(diagnostics.search_query_type)) evidence.search_query_type = diagnostics.search_query_type;
  if (['', 'wechat_id_empty', 'wechat_id_no_result', 'wechat_id_near_title_mismatch', 'wechat_id_invalid_placeholder', 'wechat_id_unverified'].includes(diagnostics.fallback_reason)) evidence.fallback_reason = diagnostics.fallback_reason;
  if (includeAttempts && Array.isArray(diagnostics.search_attempts)) evidence.search_attempts = diagnostics.search_attempts.slice(0,2).map(attempt => ({
    ...finiteSearchEvidence(attempt, false), rule_id: /^search-r\d+$/u.test(attempt?.rule_id) ? attempt.rule_id : ''
  }));
  const comparison = diagnostics.title_comparison;
  if (comparison && typeof comparison === 'object') {
    const summary = value => ({ length: Number.isInteger(value?.length) && value.length >= 0 ? value.length : 0,
      sha256_16: /^[a-f0-9]{16}$/u.test(value?.sha256_16) ? value.sha256_16 : '' });
    evidence.title_comparison = { expected: summary(comparison.expected),
      titles: (Array.isArray(comparison.titles) ? comparison.titles : []).slice(0,10).map(title => ({ ...summary(title),
        exact: title.exact === true, punctuation_whitespace_width_only: title.punctuation_whitespace_width_only === true })) };
    // The OCR title read after the UIA miss: line count, lengths and first difference only.
    const header = comparison.header;
    if (header && typeof header === 'object') {
      const kinds = new Set(['digit', 'latin', 'han', 'han_yi', 'other', 'end']);
      evidence.title_comparison.header = {
        ...Object.fromEntries(['lines', 'expected_length', 'observed_length', 'first_diff_index']
          .filter(key => Number.isInteger(header[key]) && header[key] >= 0).map(key => [key, header[key]])),
        ...(kinds.has(header.expected_class) ? { expected_class: header.expected_class } : {}),
        ...(kinds.has(header.observed_class) ? { observed_class: header.observed_class } : {}),
        ...(typeof header.cut === 'boolean' ? { cut: header.cut } : {}),
        // Confirmed with one Chinese character read differently (wechat_header_title.cjs).
        ...(header.near_cjk === true ? { near_cjk: true } : {}),
        // Whether the chat-title reader ran, how long its reading was and whether it matched (never the text).
        ...(header.line_ocr && typeof header.line_ocr === 'object' ? { line_ocr: {
          read: header.line_ocr.read === true, match: header.line_ocr.match === true,
          ...(header.line_ocr.near_cjk === true ? { near_cjk: true } : {}),
          ...(Number.isInteger(header.line_ocr.observed_length) ? { observed_length: header.line_ocr.observed_length } : {}),
          ...(Number.isFinite(header.line_ocr.score) ? { score: Math.round(header.line_ocr.score * 1000) / 1000 } : {}),
          ...(/^[A-Za-z]{1,40}$/u.test(String(header.line_ocr.error || '')) ? { error: header.line_ocr.error } : {}) } } : {})
      };
    }
  }
  if (["popup", "formula_fallback", "formula_crop"].includes(diagnostics.capture_source)) {
    evidence.capture_source = diagnostics.capture_source === "formula_crop" ? "formula_fallback" : diagnostics.capture_source;
  }
  for (const key of ["popup_bounds", "crop_bounds"]) {
    if (!diagnostics[key] || typeof diagnostics[key] !== "object") continue;
    const bounds = Object.fromEntries(Object.entries(diagnostics[key])
      .filter(([name, value]) => ["left", "top", "right", "bottom", "width", "height"].includes(name) && Number.isFinite(value)));
    if (Object.keys(bounds).length) evidence[key] = bounds;
  }
  if (Number.isFinite(diagnostics.popup_dpi)) evidence.popup_dpi = diagnostics.popup_dpi;
  if (Number.isInteger(diagnostics.avatar_unsegmented_line_count) && diagnostics.avatar_unsegmented_line_count >= 0) {
    evidence.avatar_unsegmented_line_count = diagnostics.avatar_unsegmented_line_count;
  }
  if (Array.isArray(diagnostics.search_columns)) evidence.search_columns = diagnostics.search_columns.filter(Number.isFinite);
  if (Number.isFinite(diagnostics.popup_candidate_count)) evidence.popup_candidate_count = diagnostics.popup_candidate_count;
  // Which rule picked the row, where it was pressed and what WeChat did after (47d2578f, 2026-11-24:
  // the record of a found-but-not-opened contact could not say any of this).
  if (/^[a-z_]{1,48}$/u.test(String(diagnostics.resolver_mode || ""))) evidence.resolver_mode = diagnostics.resolver_mode;
  if (diagnostics.candidate_point && typeof diagnostics.candidate_point === "object") {
    const point = Object.fromEntries(Object.entries(diagnostics.candidate_point)
      .filter(([name, value]) => ["x", "y", "left", "top", "right", "bottom"].includes(name) && Number.isFinite(value)));
    if (Object.keys(point).length) evidence.candidate_point = point;
  }
  const click = diagnostics.click_observation;
  if (click && typeof click === "object") {
    const name = (value) => /^[A-Za-z0-9_.:\- ]{1,64}$/u.test(String(value || "")) ? String(value) : "";
    const flag = (value) => value === true ? true : value === false ? false : null;
    evidence.click_observation = {
      ...Object.fromEntries(["x", "y", "elapsed_ms"].filter((key) => Number.isFinite(click[key])).map((key) => [key, click[key]])),
      over_dropdown: flag(click.over_dropdown), header_before: flag(click.header_before), header_changed: flag(click.header_changed),
      dropdown_after_press: flag(click.dropdown_after_press), dropdown_after_retry: flag(click.dropdown_after_retry),
      retry: /^[a-z_]{1,32}$/u.test(String(click.retry || "")) ? click.retry : "",
      keyboard_language: /^[0-9a-f]{4}$/u.test(String(click.keyboard_language || "")) ? click.keyboard_language : "",
      covering: (Array.isArray(click.covering) ? click.covering : click.covering && typeof click.covering === "object" ? [click.covering] : [])
        .slice(0, 6).map((window) => ({ class: name(window?.class), process: name(window?.process),
          layered: window?.layered === true, transparent: window?.transparent === true, topmost: window?.topmost === true }))
    };
  }
  const observed = diagnostics.ocr_observation;
  if (observed && typeof observed === "object") {
    const classes = new Set(["empty", "han", "letter", "number", "punctuation", "symbol", "other"]);
    const boxes = Array.isArray(observed.ocr_boxes) ? observed.ocr_boxes.slice(0, 80).map((box) => ({
      ...Object.fromEntries(["left", "top", "right", "bottom", "char_count"].filter((key) => Number.isFinite(box?.[key]))
        .map((key) => [key, box[key]])),
      first_class: classes.has(box?.first_class) ? box.first_class : "other",
      last_class: classes.has(box?.last_class) ? box.last_class : "other",
      boundary_distance: Array.isArray(box?.boundary_distance) ? box.boundary_distance.filter((value) => Number.isInteger(value) && value >= 0).slice(0, 9) : [],
      starts_with_wechat_id: box?.starts_with_wechat_id === true,
      contains_network_lookup: box?.contains_network_lookup === true,
      equals_query: box?.equals_query === true,
      // How far a listed "微信号" line is from the query, without its text: tells an OCR
      // misread from a stale ID (both looked like search-r015 in the 2026-11-15 capsules).
      ...Object.fromEntries(["id_length", "query_length", "id_query_distance"].filter((key) => Number.isInteger(box?.[key]) && box[key] >= 0)
        .map((key) => [key, box[key]])),
      ...(box?.id_first_mismatch && Number.isInteger(box.id_first_mismatch.index) ? { id_first_mismatch: {
        index: box.id_first_mismatch.index,
        query_class: classes.has(box.id_first_mismatch.query_class) ? box.id_first_mismatch.query_class : "other",
        ocr_class: classes.has(box.id_first_mismatch.ocr_class) ? box.id_first_mismatch.ocr_class : "other" } } : {})
    })) : [];
    evidence.ocr_observation = {
      ocr_box_count: boxes.length, ocr_boxes: boxes,
      crop_bounds: observed.crop_bounds && typeof observed.crop_bounds === "object"
        ? Object.fromEntries(["left", "top", "right", "bottom"].filter((key) => Number.isFinite(observed.crop_bounds[key]))
          .map((key) => [key, observed.crop_bounds[key]])) : null,
      web_search_boundary_tops: Array.isArray(observed.web_search_boundary_tops)
        ? observed.web_search_boundary_tops.filter(Number.isFinite).slice(0, 80) : [],
      bottom_gap: Number.isFinite(observed.bottom_gap) ? observed.bottom_gap : null
    };
  }
  return evidence;
}

function createTouchWorkflow(options = {}) {
  const contactsDir = String(options.dataDir || "");
  const coordinator = options.coordinator;
  const sendCheckVersion = String(options.appVersion || "development");
  const now = options.now || (() => new Date());
  const sendPointObscuredWaitMs = Number.isFinite(Number(options.sendPointObscuredWaitMs)) && Number(options.sendPointObscuredWaitMs) > 0
    ? Math.floor(Number(options.sendPointObscuredWaitMs))
    : SEND_POINT_OBSCURED_WAIT_MS;
  const sendPointObscuredMaxWaitMs = Number.isFinite(Number(options.sendPointObscuredMaxWaitMs)) && Number(options.sendPointObscuredMaxWaitMs) >= 0
    ? Math.floor(Number(options.sendPointObscuredMaxWaitMs))
    : SEND_POINT_OBSCURED_MAX_WAIT_MS;
  const autoRetryCheckpointInterval = Number.isInteger(options.autoRetryCheckpointInterval) && options.autoRetryCheckpointInterval >= 0
    ? options.autoRetryCheckpointInterval
    : DEFAULT_AUTO_RETRY_CHECKPOINT_INTERVAL;
  const passport = options.passport || null;
  const passportFailureSignatures = new Set();
  // WeChat may still show the Moments page a Moments task left open; contact search only works
  // from the chat page. The app passes restoreWechatChatSurface; self-checks inject their own.
  const restoreChatSurface = typeof options.restoreChatSurface === "function" ? options.restoreChatSurface : null;
  // Writing each message ahead (user 2026-12-02: 每个人发得更快). The AI polish took ~14 s per person and WeChat sat idle
  // meanwhile; now the next DRAFTS_AHEAD contacts are written while the current one is searched and sent. A draft is
  // kept in memory only, bound to that contact and that script, and used only if both are unchanged; nothing is sent
  // ahead and nothing is written to the task, so a stop, an edit or a crash just writes it again.
  const DRAFTS_AHEAD = 2;
  const draftsAhead = new Map();
  const draftKey = (taskId, index) => `${taskId}\u0000${index}`;
  const contactFingerprint = (row, script) => JSON.stringify([row?.contact, script]);
  // A message holds a time-of-day greeting (上午好…): one written more than DRAFT_FRESH_MS ago is written again.
  const DRAFT_FRESH_MS = 10 * 60_000;
  const writeDraft = (taskId, task, script, row, index) => generatePersonalizedDraft({ client: options.client, task: { ...task, script, aiPolish: true }, result: row,
    retry: options.draftRetry,
    // Silent failure (user decision 2026-10-30): the message still goes out, but without the
    // salutation the remark may hold, so it is reported as an error and becomes a capsule.
    onSalutationError: (error) => diagnostics().event("active_touch", "salutation.ai_failed",
      // `ai_error_code`: a key the log keeps readable (as `ai_error` it was only a hash in the field).
      { task_id: taskId, current_index: index, ai_error_code: String(error?.code || "unknown") },
      { trace: true, level: "error", code: "touch_salutation_unavailable" }) });
  function writeDraftsAhead(taskId, task, script) {
    if (typeof options.client !== "object" && typeof options.client !== "function") return;
    // Only this task's passed contacts are dropped; another task's drafts stay theirs (two accounts take turns), and
    // anything stale is dropped whatever its task.
    const nowMs = Date.now();
    for (const [key, entry] of draftsAhead) if ((entry.taskId === taskId && entry.index <= task.current_index) || nowMs - entry.at > DRAFT_FRESH_MS) draftsAhead.delete(key);
    for (let index = task.current_index + 1; index <= task.current_index + DRAFTS_AHEAD && index < task.total; index += 1) {
      const row = task.results?.[index];
      if (!row || row.message || COMPLETED_ROW_STATES.has(row.status) || draftsAhead.has(draftKey(taskId, index))) continue;
      const copy = { ...row };
      const promise = writeDraft(taskId, task, script, copy, index)
        .then((draft) => ({ draft, salutation: copy.salutation }), (error) => ({ error, salutation: copy.salutation }));
      draftsAhead.set(draftKey(taskId, index), { taskId, index, at: Date.now(), fingerprint: contactFingerprint(row, script), promise });
    }
  }
  function takeDraftAhead(taskId, index, row, script) {
    const entry = draftsAhead.get(draftKey(taskId, index));
    draftsAhead.delete(draftKey(taskId, index));
    return entry && entry.fingerprint === contactFingerprint(row, script) && Date.now() - entry.at <= DRAFT_FRESH_MS ? entry.promise : null;
  }
  // Contacts found blocked or deleted are remembered per WeChat account and skipped later.
  const unreachable = contactsDir ? require("./touch-unreachable.cjs").createUnreachableRegistry(contactsDir) : null;
  // A contact that ended with a verified send left WeChat on its chat page: the next contact of
  // the same task within a minute needs no Moments check or window restore (7.5 s per contact on
  // the development machine, 2026-11-17). Anything else (the first contact, a skip, a failure, an
  // unknown outcome, a pause or another task in between) restores as before.
  const CHAT_SURFACE_TRUST_MS = 60_000;
  let chatSurfaceSettled = { taskId: "", at: 0 };
  // Injected in self-checks; the app reads the account contact sync captured.
  const receipts = () => {
    if (options.receipts !== undefined) return options.receipts;
    try { return require("../../rpa/wechat_db/wechat-db.cjs").receiptsForDataRoot(path.join(contactsDir, "..")); } catch { return null; }
  };
  let activeStep = false;
  const recoveredTaskIds = new Set();
  const workflowDirectory = (id) => path.join(contactsDir, "workflow-tasks", crypto.createHash("sha256").update(String(id)).digest("hex"));
  const readWorkflowTask = (id) => readTaskState(workflowDirectory(String(id)));
  const loadWorkflowTask = (id) => {
    const taskId = String(id);
    const taskDir = workflowDirectory(taskId);
    let task = loadTaskState(taskDir);
    if (!recoveredTaskIds.has(taskId)) {
      const current = task.results?.[task.current_index];
      if (task.status === "running" && !COMPLETED_ROW_STATES.has(current?.status) && current?.status !== "outcome_unknown") {
        task = recoverInterruptedTask(taskDir);
      }
      recoveredTaskIds.add(taskId);
    }
    return task;
  };

  function safetyInterval(nextEligibleAt) {
    const retryAfterMs = Math.max(0, Date.parse(nextEligibleAt) - now().getTime());
    return {
      retryAfterMs,
      waitingReason: "touch_safety_interval",
      result: { nextEligibleAt }
    };
  }

  function identitySkipReason(result) {
    const code = String(result?.blocked_reason || result?.state?.blocked_reason || "");
    if (code === "wechat_search_network_lookup_misclick"
      && result?.landing_recovered !== true && result?.state?.landing_recovered !== true) return "";
    return IDENTITY_SKIP_REASONS.has(code) ? code : "";
  }

  function poisonSearchCandidate(current, result) {
    if (identitySkipReason(result) !== "wechat_search_network_lookup_misclick") return;
    current.poisoned = poisonedSearchCandidate(result, now().toISOString());
  }

  function prepareWorkflowTask(input = {}) {
    const script = String(input.script || "");
    if (!script.trim()) throw new Error("请填写触达话术");
    const link = normalizeTouchLink(input.link);
    const imageIds = options.mediaStore ? options.mediaStore.validateIds(input.imageIds || []) : [];
    if (!options.mediaStore && input.imageIds?.length) throw new Error("图片服务未连接，请重新打开程序。");
    if (!Array.isArray(input.contactIds) || !input.contactIds.length) throw new Error("请选择本次触达的联系人");
    const requested = new Set(input.contactIds.map((id) => String(id).trim()).filter(Boolean));
    if (!requested.size) throw new Error("请选择本次触达的联系人");
    const contacts = options.readContacts();
    if ([...requested].some((id) => !contacts.some((contact) => String(contact.id) === id))) {
      throw new Error("所选联系人已不在同步通讯录，请刷新后重新选择");
    }
    const classification = classifyContacts(contacts, { unreachableKind: (contact) => unreachable?.kindOf(contact) || "" });
    const eligible = classification.eligible.filter((contact) => requested.has(String(contact.id)));
    if (!eligible.length && classification.excluded.some((entry) => requested.has(String(entry.contact.id))
      && ["recipient_blocked_before", "recipient_deleted_before"].includes(entry.reason_code))) {
      throw new Error("所选联系人此前都已拉黑或删除你，已自动跳过；对方重新加回好友后可在名单里放出。");
    }
    if (!eligible.length) throw new Error("所选联系人暂无可安全触达的对象，请检查联系人资料");
    for (const contact of eligible) validateTouchMessage(fillRespectfulTemplate(script, contact));
    const snapshot = createTask(script, contacts, now().toISOString(), {
      executionMode: "real_send",
      classification: { ...classification, eligible }
    });
    return {
      script,
      aiPolish: input.aiPolish === true,
      ...(imageIds.length || link ? { imageIds, link } : {}),
      contacts: snapshot.results.map((result) => result.contact),
      excluded: classification.excluded.filter((entry) => requested.has(String(entry.contact.id))),
      preparedAt: now().toISOString()
    };
  }

  async function runWorkflowStep(taskRecord, context = {}) {
    const id = String(taskRecord?.id || "").trim();
    const payload = taskRecord?.payload;
    const contacts = Array.isArray(payload?.contacts) ? payload.contacts : [];
    const script = String(payload?.script || "");
    const enabled = () => typeof context.isEnabled === "function" && context.isEnabled() === true;
    const fallback = { done: Math.max(0, Number(taskRecord?.progress?.done) || 0), total: contacts.length };
    if (!id || !contacts.length || !script) return { status: "needs_attention", progress: fallback, reasonCode: TOUCH_WORKFLOW_REASON_CODES.payloadIncomplete, error: "触达任务资料不完整，请重新添加任务" };
    if (!enabled() || activeStep) return { status: "pending", progress: fallback };
    activeStep = true;
    const stepStartedAt = now().getTime();
    // Field 2026-11-13/14 (Windows 10 LTSC PC): the first contact of every run waited 26-36 s
    // before WeChat was touched, with nothing logged, and looked dead. Each preparation stage
    // is timed; a slow preparation is reported (warn) with the breakdown.
    const prepareMarks = {};
    const markPrepare = (stage) => { prepareMarks[`${stage}_ms`] = Math.max(0, now().getTime() - stepStartedAt); };
    if (lastSearchCaptureSweepAt === null || stepStartedAt - lastSearchCaptureSweepAt >= SEARCH_CAPTURE_SWEEP_INTERVAL_MS) {
      lastSearchCaptureSweepAt = stepStartedAt;
      cleanupStaleSearchCaptures(stepStartedAt);
    }
    let owner = "";
    let task;
    const taskDir = workflowDirectory(id);
    let imageIds = Array.isArray(payload?.imageIds) ? payload.imageIds : [];
    let link = String(payload?.link || "");
    let multipart = imageIds.length > 0 || Boolean(link);
    const aiPolish = payload?.aiPolish === true;
    const signature = workflowSignature({ script, contacts, imageIds, link, aiPolish });
    let searchCaptureBytes = null;
    let legacyCopyMode = false;
    const bindingFile = path.join(taskDir, "workflow-binding.json");
    // During the end-of-list retry round current_index rewinds to the first retried contact; count
    // finished contacts instead, so the progress does not jump back toward zero.
    const progress = () => ({
      done: (task?.auto_retry_round_done || Number.isSafeInteger(task?.auto_retry_resume_index)) && task.status !== "completed"
        ? (task.results || []).filter((row) => COMPLETED_ROW_STATES.has(row?.status)).length
        : task?.current_index || 0,
      total: task?.total || contacts.length,
      ...verifiedTouchProgress(task?.results || []),
      // Messages sent as the original text because the AI polish failed (shown on the task card, user 2026-11-27).
      polishFallback: (task?.results || []).filter((row) => row?.ai_status === 'fixed_script' && row?.ai_reason && row?.status === 'sent_verified').length
    });
    const reportProgress = (detail) => {
      const row = task?.results?.[task.current_index];
      try {
        context.onProgress?.({ contactIndex: (task?.current_index || 0) + 1, contactTotal: task?.total || contacts.length,
          partTotal: 1 + imageIds.length + (link ? 1 : 0),
          verifiedParts: row?.message_parts?.filter((part) => part.status === "sent_verified").length || 0,
          textSent: row?.message_parts?.some((part) => part.kind === "text" && part.status === "sent_verified") === true,
          aiFound: Array.isArray(task?.ai_found_contacts) ? task.ai_found_contacts.length : 0,
          ...detail });
      } catch { /* Display updates must never affect a send decision. */ }
    };
    const response = (status, extra = {}) => {
      // The list is done: contacts skipped because they could not be found or confirmed get one
      // more try before the task counts as finished (user decision 2026-11-15).
      if (status === "completed" && task && !task.auto_retry_round_done) {
        const queued = queueAutoRetryRound();
        // Keep the send spacing after the last regular send (retrySkippedResults clears it).
        const spacing = Date.parse(task.next_send_not_before || "") > now().getTime() ? safetyInterval(task.next_send_not_before) : {};
        if (queued) return response("pending", { ...extra, ...spacing, result: { ...(extra.result || {}), autoRetryQueued: queued } });
      }
      const current = task?.results?.[task.current_index] || task?.results?.at(-1) || {};
      const passportTaskId = `${id}-${Math.max(0, Number(current.contact_index ?? task?.current_index) || 0)}`;
      const reasonCode = String(extra.reasonCode || extra.result?.blocked_reason || current.skip_record?.reasonCode || current.blocked_reason || "");
      const ruleId = String(current.search_evidence?.rule_id || extra.result?.state?.search_evidence?.rule_id || "");
      passport?.recordEvent("active_touch", passportTaskId, {
        stage: "workflow_step", direction: "out", status, reasonCode, ruleId, traceId: current.last_trace_id || ""
      });
      if (status === "needs_attention") {
        const failureSignature = `${passportTaskId}\0${reasonCode}\0${current.updated_at || ""}`;
        if (!passportFailureSignatures.has(failureSignature)) {
          passportFailureSignatures.add(failureSignature);
          passport?.recordFailure("active_touch", passportTaskId, {
            stage: "workflow_step", reasonCode: reasonCode || "touch_workflow_failure_reason_missing", ruleId,
            traceId: current.last_trace_id || "", rawReading: extra.result || current || extra,
            expected: { status: "sent_verified", progress: progress() },
            ...(/^search-r\d+$/u.test(ruleId) && (searchCaptureBytes || ruleId === 'search-r015') ? { screenshotBytes: searchCaptureBytes } : {})
          });
        }
      }
      if (status === "completed" && task) {
        passport?.writeRunBill("active_touch", id, (task.results || []).map((result, index) => ({
          taskId: `${id}-${Math.max(0, Number(result.contact_index ?? index) || 0)}`, status: result.status,
           reasonCode: result.skip_record?.reasonCode !== "outcome_unknown" && result.skip_record && result.message_parts?.some((part) => part.status === "sent_verified")
             ? `partial_sent_${result.skip_record?.reasonCode || "search_result_identity_unverified"}`
             : result.skip_record?.reasonCode || result.blocked_reason || result.ai_error_code || "",
           ruleId: result.status !== "sent_verified" && IDENTITY_SKIP_REASONS.has(result.skip_record?.reasonCode)
             ? result.skip_record?.ruleId || "" : ""
        })));
      }
      if ((status === "completed" || status === "needs_attention") && task?.started_at && !task.integrity_error) {
        const details = touchSendSummary(task.results || [], sendCheckVersion, status === "completed");
        const signature = JSON.stringify(details);
        const previous = task.send_check_report;
        if (previous?.version !== sendCheckVersion || previous.signature !== signature) {
          const batch = task.send_check_batch ||= crypto.randomUUID();
          const revision = (previous?.revision || 0) + 1;
          const event = diagnostics().event("active_touch", "send_point.batch_summary", { ...details, revision },
            { trace: true, traceId: batch, level: "info", code: "ok" });
          if (event) {
            task.send_check_report = { version: sendCheckVersion, signature, revision };
            persist();
          }
        }
      }
      const waiting = status === "pending" && extra.retryAfterMs > 0 && extra.waitingReason && extra.waitingReason !== "touch_safety_interval";
      const nextPart = current.message_parts?.find((part) => part.status !== "sent_verified");
      const recovery = waiting ? {
        reason: extra.waitingReason === "wechat_operation_busy" ? "" : String(current.reason || ""),
        partKind: nextPart?.kind || "text",
        textSent: current.message_parts?.some((part) => part.kind === "text" && part.status === "sent_verified") === true,
        ...(extra.waitingReason === "wechat_identity_recovery" ? { attempt: current.identity_recovery_attempts, maxAttempts: IDENTITY_RECOVERY_ATTEMPTS } : {}),
        ...(extra.waitingReason === "wechat_pre_send_recovery" ? { attempt: current.pre_send_recovery_attempts, maxAttempts: PRE_SEND_RECOVERY_ATTEMPTS } : {})
      } : null;
      return { status, progress: progress(), ...extra, ...(recovery ? { recovery } : {}) };
    };
    const persist = () => { task = saveTaskState(taskDir, task); };
    // One automatic round for identity skips (not found / not confirmed) and for contacts skipped
    // before anything of them was sent: never for unknown or partial sends, never for a contact
    // whose search hit the network-lookup misclick guard. A pre-send failure that hit every contact
    // for hours (a 200% laptop, 2026-11-17: about 500 contacts in one night, nothing sent) is
    // usually gone by the end of the list or after an update; those contacts get their chance.
    const queueAutoRetryRound = () => {
      // A list whose index reached the end may still say "running" (an exit between the two
      // writes): it is finished, and retrySkippedResults only reopens a finished task.
      if (task.current_index >= task.total && task.status === "running") setTouchTaskStatus(task, "completed");
      const ids = eligibleAutoRetryIds(task.results || []);
      const nextSendNotBefore = task.next_send_not_before;
      const retriedFrom = new Map((task.results || []).map((row) => [String(row?.id), String(row?.status || "")]));
      const retried = ids.length && new Set(ids).size === ids.length ? retrySkippedResults(task, ids, now().toISOString()) : null;
      task.auto_retry_round_done = true;
      delete task.auto_retry_resume_index;
      if (!retried?.ok) { persist(); return 0; }
      task = retried.task;
      task.auto_retry_round_done = true;
      delete task.auto_retry_resume_index;
      task.next_send_not_before = nextSendNotBefore || "";
      delete task.identity_skip_streak;
      delete task.pre_send_skip_streak;
      for (const row of task.results) {
        if (!ids.includes(String(row.id)) || row.status !== "generated") continue;
        row.auto_retried = true;
        row.auto_retry_from = retriedFrom.get(String(row.id)) || "";
        row.reason = "自动再试一次";
        if (row.search_evidence) delete row.search_evidence.fingerprint;
      }
      setTouchTaskStatus(task, "running");
      task.pause_reason = "";
      persist();
      try {
        diagnostics().event("active_touch", "auto_retry_round", { task_id: id, retried: ids.length }, { level: "info", code: "touch_auto_retry_round" });
      } catch { /* Diagnostics never stop the task. */ }
      return ids.length;
    };
    const settleCheckpointProgress = () => {
      if (!task) return;
      if (Number.isSafeInteger(task.auto_retry_resume_index)) {
        while (task.current_index < task.auto_retry_resume_index
          && COMPLETED_ROW_STATES.has(task.results[task.current_index]?.status)) {
          task.current_index += 1;
        }
        if (task.current_index >= task.auto_retry_resume_index) delete task.auto_retry_resume_index;
        if (task.current_index >= task.total) {
          setTouchTaskStatus(task, "completed");
          task.completed_at ||= now().toISOString();
        }
        return;
      }
      if (autoRetryCheckpointInterval > 0 && task.status !== "completed" && !task.auto_retry_round_done && task.current_index < task.total) {
        const lastCheckpoint = Math.max(0, Number(task.last_auto_retry_checkpoint) || 0);
        if (task.current_index >= lastCheckpoint + autoRetryCheckpointInterval) {
          const checkpointBoundary = task.current_index;
          task.last_auto_retry_checkpoint = checkpointBoundary;
          const ids = eligibleAutoRetryIds(task.results || [], lastCheckpoint, checkpointBoundary);
          if (ids.length > 0 && new Set(ids).size === ids.length) {
            const nextSendNotBefore = task.next_send_not_before;
            const prevStatus = task.status;
            const retriedFrom = new Map((task.results || []).map((row) => [String(row?.id), String(row?.status || "")]));
            setTouchTaskStatus(task, "paused");
            const retried = retrySkippedResults(task, ids, now().toISOString());
            if (retried?.ok) {
              task = retried.task;
              task.last_auto_retry_checkpoint = checkpointBoundary;
              task.auto_retry_resume_index = checkpointBoundary;
              task.next_send_not_before = nextSendNotBefore || "";
              delete task.identity_skip_streak;
              delete task.pre_send_skip_streak;
              for (const row of task.results) {
                if (!ids.includes(String(row.id)) || row.status !== "generated") continue;
                row.auto_retried = true;
                row.auto_retry_from = retriedFrom.get(String(row.id)) || "";
                row.reason = "分段自动再试一次";
                if (row.search_evidence) delete row.search_evidence.fingerprint;
              }
              setTouchTaskStatus(task, "running");
              task.pause_reason = "";
              try {
                diagnostics().event("active_touch", "auto_retry_checkpoint", { task_id: id, checkpoint: task.auto_retry_resume_index, retried: ids.length }, { level: "info", code: "touch_auto_retry_checkpoint" });
              } catch { /* Diagnostics never stop the task. */ }
            } else {
              setTouchTaskStatus(task, prevStatus);
            }
          }
        }
      }
    };
    // A contact that ends unsent (skipped, needs attention, outcome unknown) becomes one
    // field capsule: the final reason code, the recoveries tried before it, the steps
    // leading there (breadcrumbs) and a screenshot. The recoveries themselves stay
    // warnings and are not uploaded. Before, a pre-send skip was a warning plus a local
    // passport, and window or login causes were held back as "environment", so a contact
    // that took three recoveries and was never sent left nothing on the server
    // (customer computer, 1.2.53, 2026-11-05).
    const reportContact = (kind, reasonCode, details = {}, traceId = "") => {
      const row = task?.results?.[task?.current_index] || {};
      const reason = String(reasonCode || "unspecified").replace(/[^a-z0-9_]/giu, "_").slice(0, 48);
      try {
        diagnostics().event("active_touch", `contact_${kind}`,
          { task_id: id, current_index: task?.current_index, reason_code: reason,
            identity_recoveries: Number(row.identity_recovery_attempts) || 0,
            pre_send_recoveries: Number(row.pre_send_recovery_attempts) || 0,
            environment_recovery: Boolean(row.environment_recovery_started_at),
            rule_id: String(row.search_evidence?.rule_id || ""),
            // The click that opened (or did not open) the chat explains only search and landing failures;
            // on a later pre-send or delivery failure the same row's click evidence would mislead.
            ...(CLICK_EXPLAINED_REASONS.has(reason) ? clickCause(row.search_evidence?.click_observation) : {}), ...details },
          { trace: true, ...(traceId ? { traceId } : {}), level: "error", code: `touch_${kind}_${reason}` });
      } catch { /* Diagnostics never stop the task. */ }
    };
    const reportWorkflowBlock = (reasonCode, extraDetails = {}) => {
      try {
        diagnostics().event("active_touch", "workflow_step_blocked", {
          task_id: id,
          current_index: task?.current_index ?? fallback.done,
          reason_code: reasonCode,
          ...extraDetails
        }, { trace: true, level: "error", code: reasonCode });
      } catch { /* Diagnostics never stop the task. */ }
    };
    const attention = (error, result, reasonCode = "") => {
      if (task) reportContact("needs_attention", reasonCode || result?.reasonCode || "unspecified", { delivery_status: String(result?.deliveryStatus || "") });
      setTouchTaskStatus(task, "paused");
      task.pause_reason = error;
      persist();
      return response("needs_attention", { error, ...(reasonCode ? { reasonCode } : {}), ...(result ? { result } : {}) });
    };
    try {
      if (fs.existsSync(bindingFile)) {
        const binding = JSON.parse(fs.readFileSync(bindingFile, "utf8"));
        legacyCopyMode = !binding.copyMode;
        if (binding.taskId !== id || binding.signature !== signature) {
          reportWorkflowBlock("touch_binding_signature_mismatch", { binding_matches_id: binding.taskId === id });
          return response("needs_attention", { reasonCode: "touch_binding_signature_mismatch", error: "任务内容与已启动的冻结记录不一致，请添加新任务" });
        }
        if (!fs.existsSync(path.join(taskDir, "touch_task.json"))) {
          reportWorkflowBlock("touch_task_file_missing");
          return response("needs_attention", { reasonCode: "touch_task_file_missing", error: "触达进度文件缺失，无法安全判断已发送范围" });
        }
        task = loadWorkflowTask(id);
      } else {
        if (fs.existsSync(path.join(taskDir, "touch_task.json"))) {
          reportWorkflowBlock("touch_binding_missing");
          return response("needs_attention", { reasonCode: "touch_binding_missing", error: "触达任务绑定记录缺失，无法安全重建进度" });
        }
        task = createTask(script, contacts, now().toISOString(), {
          executionMode: "real_send",
          classification: { eligible: contacts, excluded: [], accountId: String(contacts[0]?.wechatAccountId || "") }
        });
        task.id = id;
        task = authorizeTask(task, now().toISOString());
        persist();
        writeJsonAtomic(bindingFile, { taskId: id, signature, copyMode: aiPolish ? 'polish' : 'original' });
        recoveredTaskIds.add(id);
      }
      if (task.integrity_error) {
        const integrityReason = String(task.integrity_error || "task_state_corrupt");
        reportWorkflowBlock(integrityReason);
        return response("needs_attention", { reasonCode: integrityReason, error: task.pause_reason || "触达任务进度已损坏" });
      }
      // Preserve older task snapshots until an explicit edit applies the current
      // partial-delivery skip rule. Never silently swap an in-flight sequence.
      const deliveryMedia = task.results[task.current_index]?.delivery_media;
      if (deliveryMedia) {
        imageIds = deliveryMedia.imageIds;
        link = deliveryMedia.link;
        multipart = imageIds.length > 0 || Boolean(link);
      }
      if (task.manual_resolution_pending && taskRecord?.status !== "needs_attention") {
        delete task.manual_resolution_pending;
        persist();
      }
      let current = task.results[task.current_index];
      // A completed receipt is authoritative even if the app exited before the
      // queue received the next index. Never send that contact a second time.
      if (current && COMPLETED_ROW_STATES.has(current.status)) {
        // Step over every finished contact at once: the automatic retry round starts from the
        // first retried contact, possibly hundreds of finished rows before the next one.
        while (task.current_index < task.total && COMPLETED_ROW_STATES.has(task.results[task.current_index]?.status)) task.current_index += 1;
        if (Number.isSafeInteger(task.auto_retry_resume_index) && task.current_index >= task.auto_retry_resume_index) {
          delete task.auto_retry_resume_index;
        }
        if (task.current_index >= task.total) task.status = "completed";
        persist();
        return response(task.status === "completed" ? "completed" : "pending");
      }
      if (!current || task.current_index >= task.total) return response("completed");
      // A send whose result cannot be known any more (left by a crash, a pause mid-send, or an
      // earlier version waiting for a manual decision): decide it the unattended way - counted as
      // sent, never resent, reviewed internally - and continue with the run.
      if (current.status === "outcome_unknown"
        || ((UNCERTAIN_SEND_STATES.has(current.status) || current.retry_blocked) && !canContinueTouchResult(current, multipart))) {
        const resolvedAt = now().toISOString();
        current.needs_internal_review = true;
        current.awaiting_resolution = false;
        const resolved = resolveUnknownMessagePart(current, "sent", resolvedAt);
        if (resolved && !resolved.allSent) {
          current.status = "generated";
          current.retry_blocked = false;
          current.send_attempted = false;
        } else {
          current.status = "outcome_unknown_skipped";
          current.retry_blocked = true;
          current.send_attempted = null;
          current.reason = "发送结果未能确认，已按已发送处理，不会重发";
          recordSkippedResult(current, task.current_index, { reasonCode: "outcome_unknown", blockedReason: current.reason, at: resolvedAt, traceId: current.last_trace_id });
          task.current_index += 1;
        }
        current.updated_at = resolvedAt;
        task.status = task.current_index >= task.total ? "completed" : "running";
        task.pause_reason = "";
        if (task.status === "completed") task.completed_at = resolvedAt;
        persist();
        if (task.status === "completed") return response("completed", { result: { deliveryStatus: "outcome_unknown", assumedSent: true } });
        current = task.results[task.current_index];
      }
      if (task.status === "paused") {
        if (!resumableFreshEdit(task, multipart) && !canContinueTouchResult(current, multipart)) {
          reportWorkflowBlock("touch_paused_not_resumable", { current_status: String(current?.status || ""), retry_blocked: current?.retry_blocked === true });
          return response("needs_attention", { reasonCode: "touch_paused_not_resumable", error: task.pause_reason || "触达任务需要处理" });
        }
        task.status = "running";
        task.pause_reason = "";
        if (multipart) current.status = "generated";
        persist();
        current = task.results[task.current_index];
      }
      if (!isBatchAuthorized(task)) return attention("本次任务授权无效，已阻断真实发送", null, "batch_authorization_missing");
      // Every touch is polished now (2026-11-27), so a binding from before copy modes just records that; its unsent
      // original-text drafts are written again below.
      if (legacyCopyMode) writeJsonAtomic(bindingFile, { taskId: id, signature, copyMode: 'polish' });
      markPrepare("task_ready");
      if (Date.parse(task.next_send_not_before || "") > now().getTime()) {
        // Propagate the persisted send interval to the unified scheduler.  Without
        // this it immediately re-enters this branch every poll and starves reply
        // checks, even though the contact is deliberately waiting.
        return response("pending", safetyInterval(task.next_send_not_before));
      }
      const liveContacts = options.readContacts();
      markPrepare("contacts_read");
      const liveClassification = classifyContacts(liveContacts);
      const liveContact = liveClassification.eligible.find((contact) => String(contact.id) === current.id);
      if (!liveContact || identityKey(liveContact) !== current.identity_hash) {
        delete task.identity_skip_streak;
        delete task.pre_send_skip_streak;
        current.status = "identity_skipped";
        const change = snapshotChange(current, liveContacts, liveClassification, now());
        current.reason = change.reason;
        const deliveryStatus = skippedDelivery(current);
        reportContact("skipped", "contact_snapshot_changed", change.details);
        recordSkippedResult(current, task.current_index, {
          reasonCode: "contact_snapshot_changed",
          blockedReason: current.reason,
          at: now().toISOString()
        });
        task.current_index += 1;
        if (task.current_index >= task.total) task.status = "completed";
        else settleCheckpointProgress();
        persist();
        return response(task.status === "completed" ? "completed" : "pending", { result: { deliveryStatus, skipped: true } });
      }
      if (typeof options.execute !== "function") return attention("当前版本未连接触达执行器", null, TOUCH_WORKFLOW_REASON_CODES.executorUnavailable);
      // Every touch is polished now (客户 2026-11-27：旧任务一直原文发送，挤成一堆没表情；用户：旧任务全部改成 AI 润色).
      // A task saved as original text keeps its frozen signature; only its messages are written with AI. A message an older
      // version prepared from the original text and never started sending is written again.
      if (current.message && current.ai_status === 'fixed_script' && !current.ai_reason && current.send_attempted === false
        && !current.message_parts?.some((part) => !['pending', 'not_attempted'].includes(part?.status))) {
        current.message = ''; current.ai_status = ''; delete current.message_parts; persist();
      }
      if (!current.message) {
        markPrepare("copy_started");
        reportProgress({ stage: "draft_generation", partKind: "text", partIndex: 1 });
        let draft;
        try {
          // Written ahead while the contact before was being sent (2026-12-02: the polish waited ~14 s per person
          // in the field); otherwise written now. A draft written ahead for another contact or script is not used.
          const ahead = takeDraftAhead(id, task.current_index, current, script);
          if (ahead) {
            const written = await ahead;
            if (written.salutation !== undefined) current.salutation = written.salutation;
            // Written ahead but failed (often a rate limit while three were asked at once): tried again now, as without it.
            draft = written.error ? await writeDraft(id, task, script, current, task.current_index) : written.draft;
          } else draft = await writeDraft(id, task, script, current, task.current_index);
        } catch (error) {
          // The polish failed: the message still goes out as the original text (user 2026-11-27), counted on the task card and reported.
          try { diagnostics().event("active_touch", "draft.polish_failed", { task_id: id, current_index: task.current_index, ai_error_code: String(error?.code || "unknown") },
            { trace: true, level: "warn", code: "touch_polish_fallback" }); } catch { /* Diagnostics never stop the task. */ }
          try { draft = generateFixedScriptFallback({ task: { ...task, script }, result: current, error }); }
          catch (fallbackError) { return attention(fallbackError.message, { deliveryStatus:'not_attempted' }, TOUCH_WORKFLOW_REASON_CODES.draftGenerationFailed); }
          if (!draft) return attention(error.message || "触达文案生成失败，请修改话术后重新添加任务", { deliveryStatus:'not_attempted' }, TOUCH_WORKFLOW_REASON_CODES.draftGenerationFailed);
        }
        current.message = draft.message;
        current.ai_status = draft.usedAi ? "generated" : "fixed_script";
        current.ai_reason = draft.reason || "";
        current.status = "generated";
        current.retry_blocked = false;
        current.send_attempted = false;
        persist();
      }
      markPrepare("copy_ready");
      if (!enabled()) return response("pending");
      const lock = coordinator?.acquire({ state: "touching", taskId: id, account: task.wechat_account_id, phase: "workflow:touch" });
      if (!lock?.ok || !lock.lock?.owner) return response("pending", {
        retryAfterMs: WECHAT_LOCK_RETRY_MS,
        waitingReason: "wechat_operation_busy",
        result: { reason: lock?.error || "wechat_operation_busy" }
      });
      owner = lock.lock.owner;
      const index = task.current_index;
      current = task.results[index];
      // A kept draft (retried skip, resumed task) opens with the greeting of when it was
      // written. Correct it while nothing of this contact's message has been sent.
      const greeted = refreshGreeting(current.message, now());
      if (greeted !== current.message && !current.message_parts?.some((part) => !["pending", "not_attempted"].includes(part?.status))) {
        current.message = greeted;
        delete current.message_parts;
        persist();
      }
      // The legacy CLI reads its contact list relative to its runtime. Give it
      // this fresh snapshot without changing the global runtime or its task.
      writeJsonAtomic(path.join(taskDir, "contacts.json"), liveContacts);
      let wechatRoot = "";
      try {
        wechatRoot = String(JSON.parse(fs.readFileSync(path.join(contactsDir, "..", "contact_sync", "state.json"), "utf8")).wechat_root || "");
      } catch {}
      const drivers = options.drivers || require("../../rpa/active_touch/wechat_window_driver.dev.cjs");
      // "preparing" until the executor reports "prepared" (its own ledger is written just before
      // the send click). A restart while searching or typing used to leave "sending", which
      // recovery could only count as sent: that contact never got the message (2026-11-15 review).
      // persist() above may have replaced the task object (greeting refresh): mark the saved row.
      current = task.results[index];
      current.status = "preparing";
      current.send_attempted = null;
      if (current.send_check_version !== sendCheckVersion) {
        current.send_check_version = sendCheckVersion;
        delete current.send_point_obstruction;
        delete current.send_point_checked;
      }
      persist();
      current = task.results[index];
      let result;
      const verifiedPartsBefore = new Set(current.message_parts?.flatMap((part, partIndex) => part.status === "sent_verified" ? [partIndex] : []) || []);
      markPrepare("send_ready");
      try {
        // AI polish legitimately takes seconds; only the time outside writing the copy counts as slow.
        const copyMs = Number.isFinite(prepareMarks.copy_started_ms) ? prepareMarks.copy_ready_ms - prepareMarks.copy_started_ms : 0;
        prepareMarks.outside_copy_ms = Math.max(0, prepareMarks.send_ready_ms - copyMs);
        const slow = prepareMarks.outside_copy_ms >= TOUCH_PREPARE_SLOW_MS;
        diagnostics().event("active_touch", "prepare_timing", { task_id: id, current_index: index, ...prepareMarks },
          { level: slow ? "warn" : "info", code: slow ? "touch_prepare_slow" : "" });
      } catch { /* Diagnostics never stop the task. */ }
      const sendOperation = diagnostics().begin("active_touch", "workflow_contact_send", { task_id: id, current_index: index }, { trace: true });
      const passportTaskId = `${id}-${Math.max(0, Number(current.contact_index ?? index) || 0)}`;
      const sendStartedAt = now().getTime();
      // WeChat's own message database settles what the screen could not: true when it recorded
      // this text or image to the contact, false when it did not, null when it cannot be read.
      const databaseReceipt = (partIndex) => {
        const part = partIndex === null ? { kind: "text", message: current.message } : messageParts(current.message, imageIds, link)[partIndex];
        if (!part) return null;
        const confirmed = receipts()?.confirmSent(current.id, Math.floor(sendStartedAt / 1000) - 5,
          { kind: part.kind === "image" ? "image" : "text", text: part.message });
        return typeof confirmed === "boolean" ? confirmed : null;
      };
      // The send was attempted but its result could not be read back. The task runs unattended:
      // treat this contact as done (never send twice), keep an internal review record, go on.
      const unknownSkip = (diagnosticReason) => {
        // A multipart message counts the unconfirmed segment as sent and goes on with the rest,
        // so the contact still receives the later segments (but never that segment twice).
        const segment = unknownMessagePart(current);
        const receipt = segment ? databaseReceipt(segment.index) : multipart ? null : databaseReceipt(null);
        diagnostics().event("active_touch", "database_receipt", { task_id: id, current_index: index, receipt: String(receipt) },
          { trace: true, traceId: sendOperation.traceId, code: receipt === true ? "db_confirmed" : receipt === false ? "db_not_found" : "db_unavailable" });
        if (segment) {
          const resolvedAt = now().toISOString();
          const resolved = resolveUnknownMessagePart(current, "sent", resolvedAt);
          if (receipt === true) segment.part.db_confirmed = true;
          else {
            segment.part.assumed_sent = true;
            current.needs_internal_review = true;
            reportContact("outcome_unknown", diagnosticReason, { part_index: segment.index, database_receipt: String(receipt), passport_recorded: true }, sendOperation.traceId);
            passport?.recordFailure("active_touch", passportTaskId, {
              stage: "post_send", reasonCode: "outcome_unknown", traceId: sendOperation.traceId,
              rawReading: { diagnosticReason: String(diagnosticReason || ""), partKind: resolved?.kind || "", deliveryStatus: "outcome_unknown", databaseReceipt: String(receipt) },
              expected: { status: "sent_verified" }
            });
          }
          if (!resolved?.allSent) {
            current.status = "generated";
            current.retry_blocked = false;
            current.send_attempted = false;
            current.updated_at = resolvedAt;
            persist();
            return response("pending", { result: { deliveryStatus: "outcome_unknown", assumedSent: true, partKind: resolved?.kind || "" } });
          }
        }
        if (receipt === true && !current.needs_internal_review) {
          // WeChat recorded everything this contact was meant to get: an ordinary verified send.
          delete task.identity_skip_streak;
          delete task.pre_send_skip_streak;
          current.status = "sent_verified";
          current.retry_blocked = true;
          current.send_attempted = true;
          current.db_confirmed = true;
          current.verified_at = now().toISOString();
          current.reason = "发送成功并已核验";
          current.updated_at = now().toISOString();
          task.current_index = index + 1;
          if (task.current_index >= task.total) { task.status = "completed"; task.completed_at = now().toISOString(); }
          else { task.next_send_not_before = new Date(now().getTime() + sendDelayMs()).toISOString(); settleCheckpointProgress(); }
          persist();
          return response(task.status === "completed" ? "completed" : "pending", task.status === "completed"
            ? { result: { deliveryStatus: "sent_verified", contactId: current.id, confirmedBy: "database" } }
            : { ...safetyInterval(task.next_send_not_before), result: { deliveryStatus: "sent_verified", contactId: current.id, confirmedBy: "database", nextEligibleAt: task.next_send_not_before } });
        }
        reportContact("outcome_unknown", diagnosticReason, { database_receipt: String(receipt), passport_recorded: true }, sendOperation.traceId);
        current.status = "outcome_unknown_skipped";
        current.retry_blocked = true;
        current.send_attempted = null;
        current.reason = "发送结果未能确认，已按已发送处理，不会重发";
        current.needs_internal_review = true;
        current.updated_at = now().toISOString();
        delete task.identity_skip_streak;
        delete task.pre_send_skip_streak;
        recordSkippedResult(current, index, { reasonCode: "outcome_unknown", blockedReason: current.reason, at: current.updated_at, traceId: sendOperation.traceId });
        passport?.recordFailure("active_touch", passportTaskId, {
          stage: "post_send", reasonCode: "outcome_unknown", traceId: sendOperation.traceId,
          rawReading: { diagnosticReason: String(diagnosticReason || ""), deliveryStatus: "outcome_unknown", databaseReceipt: String(receipt) }, expected: { status: "sent_verified" }
        });
        task.current_index = index + 1;
        if (task.current_index >= task.total) { task.status = "completed"; task.completed_at = now().toISOString(); }
        else { task.next_send_not_before = new Date(now().getTime() + sendDelayMs()).toISOString(); settleCheckpointProgress(); }
        persist();
        return response(task.status === "completed" ? "completed" : "pending", {
          result: { deliveryStatus: "outcome_unknown", skipped: true, reasonCode: "outcome_unknown", assumedSent: true }
        });
      };
      // A run whose first contacts all fail the same way says this computer cannot send right now
      // (1.2.69: 118 contacts skipped in one run). After the third such contact the run pauses with
      // one complete field capsule instead of skipping the whole list (user decision 2026-11-09).
      // Once any contact of the run went out, scattered failures keep skipping as before.
      const earlyFailurePause = (count, reasonCode, ruleId, skipResponse, classification = "") => {
        if (count < EARLY_FAILURE_PAUSE_COUNT || task.status === "completed") return skipResponse();
        // A contact whose result could not be read back counts as sent, like everywhere else in the run.
        const anySent = (task.results || []).some((row) => ["sent_verified", "recipient_unreachable_skipped", "outcome_unknown_skipped"].includes(row.status)
          || row.message_parts?.some((part) => part.status === "sent_verified"));
        // An environment failure (WeChat itself unusable) or a consecutive draft/input failure streak
        // (leaving unsent [Draft] entries in chats) pauses even after earlier contacts succeeded.
        const draftFailure = isDraftInputFailureReason(reasonCode);
        if (anySent && classification !== "environment" && !draftFailure) return skipResponse();
        const detail = summarizeSendResult(result || {});
        const reason = String(reasonCode || "unspecified").replace(/[^a-z0-9_]/giu, "_").slice(0, 48);
        try {
          diagnostics().event("active_touch", "early_failure_paused", {
            task_id: id, failed_contacts: count, skipped_index: index, reason_code: reason, rule_id: String(ruleId || ""),
            ...(detail.window_wechat_version ? { wechat_version: detail.window_wechat_version } : {}),
            // The worker's error kind travels on every computer; its full output only where internal
            // diagnostics are on (test profile), through the internal trail of the same trace.
            ...(detail.worker_error_kind ? { worker_error_kind: detail.worker_error_kind } : {}),
            ...(detail.raw_worker ? { raw_worker: detail.raw_worker } : {})
          }, { trace: true, traceId: sendOperation.traceId, level: "error", code: `touch_paused_${reason}` });
        } catch { /* Diagnostics never stop the task. */ }
        // A continued run needs three new same-cause failures before it pauses again.
        delete task.pre_send_skip_streak;
        delete task.identity_skip_streak;
        task.status = "paused";
        const pauseMessage = classification === "environment" ? ENVIRONMENT_PAUSE_MESSAGE : draftFailure ? DRAFT_FAILURE_PAUSE_MESSAGE : EARLY_FAILURE_PAUSE_MESSAGE;
        task.pause_reason = pauseMessage;
        persist();
        return response("needs_attention", { error: pauseMessage, reasonCode: "touch_early_failure_paused",
          result: { deliveryStatus: "not_attempted", skipped: true, reasonCode, failedContacts: count } });
      };
      const preSendSkip = (reasonCode, reason, classification = "", failedResult = null) => {
        const driverEvidence = preSendEvidence(failedResult);
        const key = `pre_send:${reasonCode}`;
        const streak = task.pre_send_skip_streak;
        const count = (streak?.key === key ? streak.count : 0) + 1;
        current.reason = reason;
        current.updated_at = now().toISOString();
        // After a contact went out, a streak of the same cause is only recorded for our own
        // diagnostics: nothing was sent, so skipping the next contact is safe.
        if (count >= 3) passport?.recordEvent("active_touch", passportTaskId, { stage: "pre_send_failure_streak", direction: "out", status: "observed", reasonCode, traceId: sendOperation.traceId });
        delete task.identity_skip_streak;
        task.pre_send_skip_streak = { key, count };
        current.status = "pre_send_skipped";
        current.retry_blocked = true;
        const deliveryStatus = skippedDelivery(current);
        recordSkippedResult(current, index, { reasonCode, blockedReason: current.reason, at: current.updated_at, traceId: sendOperation.traceId });
        // The end-of-list retry of a contact already skipped and reported once: a local warning only.
        const repeatSkip = current.auto_retried === true && current.auto_retry_from === "pre_send_skipped";
        if (repeatSkip) {
          try {
            diagnostics().event("active_touch", "contact_skipped_again", { task_id: id, current_index: index, reason_code: reasonCode },
              { trace: true, traceId: sendOperation.traceId, level: "warn", code: `touch_skipped_again_${String(reasonCode).replace(/[^a-z0-9_]/giu, "_").slice(0, 48)}` });
          } catch { /* Diagnostics never stop the task. */ }
        } else {
          reportContact("skipped", reasonCode, { stage: "pre_send", classification, passport_recorded: true, ...preSendCause(driverEvidence) }, sendOperation.traceId);
          passport?.recordFailure("active_touch", passportTaskId, {
            stage: "pre_send", reasonCode, traceId: sendOperation.traceId,
            rawReading: { reasonCode, deliveryStatus, ...(Object.keys(driverEvidence).length ? { driver: driverEvidence } : {}) }, expected: { status: "sent_verified" }
          });
        }
        // Retried pre-send skips failing the same way again: the cause is still there, so the
        // rest of them are not tried again in this round (no hours of futile recovery).
        if (repeatSkip && current.auto_retry_from === "pre_send_skipped" && count >= AUTO_RETRY_PRE_SEND_GIVE_UP_COUNT) {
          for (const row of task.results.slice(index + 1)) {
            if (row?.auto_retried !== true || row.auto_retry_from !== "pre_send_skipped" || row.status !== "generated" || !nothingSent(row)
              || String(row.skip_record?.reasonCode || "") !== String(reasonCode)) continue;
            row.status = "pre_send_skipped";
            row.retry_blocked = true;
            row.send_attempted = false;
            row.reason = "自动再试时前几位仍因同一原因发不出去，这一位没有再试，可稍后手动重试";
            row.updated_at = current.updated_at;
          }
        }
        task.current_index = index + 1;
        if (task.current_index >= task.total) { task.status = "completed"; task.completed_at = now().toISOString(); }
        persist();
        const skipResponse = () => {
          if (task.status !== "completed") { settleCheckpointProgress(); persist(); }
          return response(task.status === "completed" ? "completed" : "pending", {
            result: { deliveryStatus, skipped: true, reasonCode, ...(classification ? { classification } : {}) }
          });
        };
        // A repeat in the retry round never pauses the run: it is about to finish.
        return repeatSkip ? skipResponse() : earlyFailurePause(count, reasonCode, "", skipResponse, classification);
      };
      const pauseForWechatWindow = (reasonCode) => {
        const obscured = reasonCode === SEND_POINT_OBSCURED;
        const message = obscured ? SEND_POINT_OBSCURED_MESSAGE : WECHAT_WINDOW_PAUSE_MESSAGE;
        const reason = obscured ? reasonCode : "touch_wechat_window_paused";
        const evidence = preSendEvidence(result);
        const ruleId = String(result?.rule_id || evidence.rule_id || "");
        const frame = String(result?.frame_code || "").toLowerCase();
        const stage = ruleId === "wx1-r049" ? "pre_input" : "pre_send";
        const batchId = obscured ? (task.send_check_batch ||= crypto.randomUUID()) : "";
        const detail = summarizeSendResult(result || {});
        try {
          diagnostics().event("active_touch", "wechat_window_paused", {
            task_id: id, current_index: index, reason_code: reasonCode, rule_id: ruleId,
            send_attempted: false, stage, ...(batchId ? { batch_code: batchId } : {}), ...(frame ? { frame_code: frame } : {}),
            ...(detail.window_wechat_version ? { wechat_version: detail.window_wechat_version } : {})
          }, { trace: true, traceId: sendOperation.traceId, level: "error", code: `touch_paused_${reasonCode}` });
        } catch { /* Diagnostics never stop the task. */ }
        passport?.recordFailure("active_touch", passportTaskId, {
          stage, reasonCode, ruleId, traceId: sendOperation.traceId,
          rawReading: { reasonCode, deliveryStatus: "not_attempted", paused: true, ...evidence }, expected: { status: "sent_verified" }
        });
        // The same contact is tried again after 继续: nothing was sent, nothing is skipped.
        delete current.environment_recovery_started_at;
        delete current.send_point_obscured_started_at;
        current.status = "generated";
        current.retry_blocked = false;
        current.send_attempted = false;
        if (obscured) current.send_point_obstruction = { traceId: sendOperation.traceId, ruleId };
        current.reason = message;
        current.updated_at = now().toISOString();
        delete task.pre_send_skip_streak;
        delete task.identity_skip_streak;
        task.status = "paused";
        task.pause_reason = message;
        persist();
        return response("needs_attention", { error: message, reasonCode: reason,
          result: { deliveryStatus: "not_attempted", reasonCode } });
      };
      passport?.bindTrace("active_touch", sendOperation.traceId, passportTaskId);
      passport?.recordEvent("active_touch", passportTaskId, {
        stage: "workflow_contact_send", direction: "in", status: "started", traceId: sendOperation.traceId
      });
      // The next contacts' messages are written now, while this one is searched and sent: only once a send has really
      // started (the task enabled, WeChat's lock held), never for a paused or waiting task (review 2026-12-02).
      writeDraftsAhead(id, task, script);
      let lastSentWindow = null;
      let earlyNotice = null;
      try {
        let sessionAnchor = null;
        let sourcePartIndex = null;
        let reuseEnabled = true;
        if (multipart) {
          try { reuseEnabled = JSON.parse(fs.readFileSync(path.join(contactsDir, "feature-flags.json"), "utf8"))?.multipartSessionReuse !== false; }
          catch (error) {
            if (error.code !== "ENOENT") diagnostics().event("active_touch", "session_reuse.flags_invalid", { task_id: id },
              { trace: true, level: "warn", code: "session_reuse_flags_invalid" });
          }
        }
        // A contact the rules could not find or confirm, whom the AI's reading found, then sent: counted for 小玺
        // ("AI 帮忙找到 N 位", user 2026-11-26), once per contact.
        let aiAskedFor = "";
        const executePart = async (part, partIndex, onPartTransition) => {
          const partProgress = { partKind: part.kind, partIndex: partIndex + 1 };
          reportProgress({ ...partProgress, stage: "prepare_contact" });
          let handedWindow = null;
          const surfaceSettled = chatSurfaceSettled.taskId === id && Date.now() - chatSurfaceSettled.at < CHAT_SURFACE_TRUST_MS;
          chatSurfaceSettled = { taskId: "", at: 0 };  // Only a verified send below restores the trust.
          if (surfaceSettled && restoreChatSurface && !sessionAnchor) {
            diagnostics().event("active_touch", "chat_surface_restore", { task_id: id, current_index: index, changed: false, skipped: true },
              { trace: true, traceId: sendOperation.traceId, level: "info", code: "settled_after_send" });
          } else if (restoreChatSurface && !sessionAnchor) {
            // Best effort: when this fails the search step below still decides (and skips safely).
            const restored = await Promise.resolve().then(restoreChatSurface).catch((error) => ({ ok: false, reason: String(error?.code || error?.message || "restore_failed") }));
            // Only a window left untouched (already on the chat page) is reused; after a switch back
            // from Moments the executor prepares it afresh.
            if (restored?.ok === true && restored.changed !== true && restored.preparedWindow) {
              // Aged from the preparation itself, not from the end of the Moments check after it.
              handedWindow = { preparedWindow: restored.preparedWindow, preparedWindowAt: Number(restored.preparedAt) || 0 };
            }
            diagnostics().event("active_touch", "chat_surface_restore", { task_id: id, current_index: index, changed: restored?.changed === true },
              { trace: true, traceId: sendOperation.traceId, level: restored?.ok === true ? "info" : "warn", code: restored?.ok === true ? (restored.changed ? "returned_to_chat" : "already_chat") : String(restored?.reason || "restore_failed") });
          }
          const recipientKey = crypto.createHash("sha256").update(current.request_id).digest("hex");
          const executionDir = multipart ? path.join(taskDir, "message-parts", recipientKey, String(partIndex)) : taskDir;
          // Every part has its own CLI transaction. A text receipt must never
          // make the entire contact look complete while images remain unsent.
          fs.mkdirSync(executionDir, { recursive: true });
          if (multipart) writeJsonAtomic(path.join(executionDir, "contacts.json"), liveContacts);
          let image;
          if (part.kind === "image") {
            try { image = options.mediaStore.resolve(part.imageId); }
            catch (error) { sessionAnchor = null; return { ok: false, send_attempted: false, blocked_reason: "touch_image_unavailable", error: error.message }; }
          }
          let partOutcome = await options.execute({
            baseDir: executionDir,
            contactsDir,
            contactId: current.id,
            message: part.message || `[图片:${part.imageId}]`,
            ...(image ? { image } : {}),
            frozenContact: current.contact,
            attemptId: multipart ? `${current.request_id}:${partIndex}` : current.request_id,
            ...(handedWindow || {}),
            authorized: isBatchAuthorized(task),
            requireVisibleSendPoint: true,
            windowMinIdleMs: 0,
            ...(multipart ? { captureSessionAnchor: true, now,
              ...(partIndex > 0 ? { reuseSession: { partIndex, sourcePartIndex, anchor: sessionAnchor, disabled: !reuseEnabled } } : {}) } : {}),
            onDiagnostic: (detail) => {
              if (detail.stage === "vision_found") aiAskedFor = current.id;
              if (detail.phase === "start") reportProgress({ ...partProgress, stage: detail.stage,
                readAttempt: detail.clipboard_read_attempts, retryAttempt: detail.retry_index, waitUntil: detail.wait_until });
              diagnostics().event("active_touch", "send_stage", detail, {
                trace: true, traceId: sendOperation.traceId, phase: detail.phase, level: detail.ok === false && !/^vision_/.test(String(detail.stage || "")) ? "warn" : "info", code: detail.reason
              });
            },
            isExecutionAllowed: enabled,
            sessionDriver: (name, sessionContext) => drivers.verifyWechatCurrentConversationAsync(name, { ...sessionContext, wechatRoot }),
            sendDriver: (key, sendContext) => enabled()
              ? drivers.clickWechatSendButtonAsync(key, sendContext)
              : { ok: false, sendAttempted: false, reason: "workflow_paused" },
            runStep: (command, args = []) => options.runStep([command, ...args,
              ...(command === "click-search-result-dry-run" ? ["--capture-search-failure"] : []),
              ...(multipart ? ["--task-data-dir", taskDir] : []),
              "--task-id", id, "--contact-id", current.id, "--current-index", String(index)
            ], {
              dataDir: executionDir,
              parentTraceId: sendOperation.traceId,
              owner,
              workflow: "touching",
              phase: command,
              taskId: id,
              contactId: current.id,
              currentIndex: index
            }),
            onTransition: (status, executionState = {}) => {
              if (status === "sent_verified" && aiAskedFor === current.id) {
                task.ai_found_contacts = [...new Set([...(task.ai_found_contacts || []), current.id])];
              }
              if (status === "sent_verified") chatSurfaceSettled = { taskId: id, at: Date.now() };
              else if (status !== "sending") chatSurfaceSettled = { taskId: "", at: 0 };
              if (multipart) {
                onPartTransition(status);
                if (status === "sent_verified") reportProgress({ ...partProgress, stage: "part_complete" });
                return;
              }
              const row = task.results[index];
              // The executor reports "sending" only for a send it stopped before the click.
              row.status = status === "sending" ? "preparing" : status;
              row.attempt_key = String(executionState.real_send_attempt_key || row.attempt_key || "");
              row.retry_blocked = ["prepared", "clicked", "sent_verified", "outcome_unknown"].includes(status);
              row.send_attempted = status === "sent_verified" ? true : status === "not_attempted" ? false : null;
              row.updated_at = now().toISOString();
              persist();
            }
          });
          if (partOutcome?.send_point_checked === true) {
            current.send_point_checked = true;
            task.results[index].send_point_checked = true;
          }
          // The dropdown the search could not read, or the window's top strip when the opened chat's
          // title could not be confirmed (AI title check included): the picture for the field report.
          const captureFile = String(partOutcome?.diagnostics?.search_capture_file || partOutcome?.diagnostics?.title_capture_file || "");
          if (captureFile) {
            const resolved = path.resolve(captureFile);
            if (path.dirname(resolved) === path.resolve(os.tmpdir())
              && /^xiaoxi-(?:search|title)-capture-[a-f0-9]{32}\.png$/u.test(path.basename(resolved))) {
              try { searchCaptureBytes = fs.readFileSync(resolved); } catch { searchCaptureBytes = null; }
              try { fs.unlinkSync(resolved); } catch {}
            }
            const { search_capture_file: _captureFile, title_capture_file: _titleFile, ...safeDiagnostics } = partOutcome.diagnostics;
            partOutcome = { ...partOutcome, diagnostics: safeDiagnostics };
          }
          if (partOutcome?.ok === true && partOutcome?.state?.real_send_status === "sent_verified") lastSentWindow = sentWindow(executionDir) || lastSentWindow;
          if (!multipart) return partOutcome;
          const { session_anchor: anchor, ...safeOutcome } = partOutcome || {};
          if (partOutcome?.ok === true && partOutcome?.state?.real_send_status === "sent_verified" && anchor) {
            sessionAnchor = anchor;
            sourcePartIndex = partIndex;
          } else {
            sessionAnchor = null;
            sourcePartIndex = null;
          }
          return safeOutcome;
        };
        if (multipart) {
          current = task.results[index];
          result = await executeMessageSequence({
            row: current, parts: messageParts(current.message, imageIds, link), execute: executePart, isEnabled: enabled,
            // After the text goes out, a "not a friend" notice ends the contact: its images would bounce too.
            stopAfter: async (part) => {
              if (part.kind !== "text" || typeof options.detectDeliveryNotice !== "function" || !lastSentWindow) return false;
              earlyNotice = await Promise.resolve(options.detectDeliveryNotice({ ...lastSentWindow, message: current.message })).catch(() => null);
              return earlyNotice?.ok === true && earlyNotice.undelivered === true;
            },
            persist: () => { task.results[index] = current; persist(); }
          });
        } else result = await executePart({ kind: "text", message: current.message }, 0);
        const detail = summarizeSendResult(result);
        const preSendPolicy = classifyWechatFailure(result);
        const identityReason = identitySkipReason(result);
        const confirmedPreSend = result?.send_attempted === false
          && !["prepared", "clicked", "outcome_unknown"].includes(task.results[index]?.status);
        const pendingPause = !enabled() || ["batch_cancelled", "workflow_paused"].includes(preSendPolicy.reasonCode);
        const boundedPreSendFailure = !identityReason
          && preSendPolicy.reasonCode !== "wechat_search_network_lookup_misclick"
          && (!TOUCH_PRE_SEND_STOP_REASONS.has(preSendPolicy.reasonCode) || pendingPause);
        const warnPreSend = confirmedPreSend
          && (Boolean(identityReason) || boundedPreSendFailure);
        sendOperation.end({ ...detail, ...(result?.ok === false ? { raw_result: result } : {}) }, { ok: result?.ok === true, code: detail.reason,
          ...(warnPreSend ? { level: "warn" } : {}) });
      } catch (error) {
        // A text send still "preparing" never reached the executor's "prepared" mark, written
        // right before the click: nothing was sent, so it is an ordinary pre-send failure.
        const neverClicked = !multipart && task.results[index].status === "preparing";
        sendOperation.fail(error, { stage: "workflow_contact_send", send_attempted: neverClicked ? false : null });
        if (!neverClicked) {
          task.results[index].status = "outcome_unknown";
          task.results[index].retry_blocked = true;
          task.results[index].send_attempted = null;
          current = task.results[index];
          return unknownSkip(String(error?.code || error?.message || "executor_exception").slice(0, 120));
        }
        result = { ok: false, send_attempted: false, blocked_reason: "executor_exception",
          error: "发送步骤异常中断，消息未发送" };
      }
      current = task.results[index];
      current.last_trace_id = sendOperation.traceId;
      // The login wait and occlusion wait end with any other outcome; a later event starts afresh.
      if (String(result?.blocked_reason || "") !== "wechat_login_required") delete current.login_wait_started_at;
      if (String(result?.blocked_reason || "") !== SEND_POINT_OBSCURED) delete current.send_point_obscured_started_at;
      if (result?.ok && result?.state?.real_send_status === "sent_verified") {
        delete task.identity_skip_streak;
        delete task.pre_send_skip_streak;
        // The composer emptying proves the click, not delivery: a contact who
        // deleted the user gets a "friend verification" notice instead.
        // A bounce seen right after the text ends the contact; otherwise look again after the last part,
        // since a notice can render late (review 2026-11-13).
        const notice = earlyNotice?.undelivered === true ? earlyNotice : typeof options.detectDeliveryNotice === "function" && lastSentWindow
          ? await Promise.resolve(options.detectDeliveryNotice({ ...lastSentWindow, message: current.message })).catch(() => null)
          : null;
        current.retry_blocked = true;
        current.send_attempted = true;
        delete current.login_wait_started_at;
        delete current.send_point_obscured_started_at;
        if (notice?.ok === true && notice.undelivered === true) {
          current.status = "recipient_unreachable_skipped";
          // 2026-11-17: blocked (被对方拒收) and deleted (朋友验证) are counted apart and both are
          // skipped by later tasks; the rest of this contact's messages were already not sent.
          current.unreachable_kind = ["blocked", "deleted"].includes(notice.kind) ? notice.kind : "";
          current.blocked_reason = current.unreachable_kind === "blocked" ? "recipient_blocked"
            : current.unreachable_kind === "deleted" ? "recipient_deleted" : "recipient_not_friend";
          current.reason = current.unreachable_kind === "blocked" ? "已发出，但被对方拒收（对方已将你拉黑），消息未送达；以后的触达会自动跳过此人"
            : current.unreachable_kind === "deleted" ? "已发出，但对方已删除你（需要朋友验证），消息未送达；以后的触达会自动跳过此人"
            : "已发出，但对方已不是好友（需要朋友验证），消息未送达；不会重发";
          if (current.unreachable_kind) {
            try { unreachable?.record(current.contact, current.unreachable_kind, now().toISOString()); } catch { /* The task result still says it. */ }
          }
          recordSkippedResult(current, index, { reasonCode: current.blocked_reason, blockedReason: current.reason, at: now().toISOString() });
        } else {
          current.status = "sent_verified";
          current.verified_at = now().toISOString();
          current.reason = "发送成功并已核验";
        }
        diagnostics().event("active_touch", "delivery_notice", { checked: Boolean(notice), ok: notice?.ok === true,
          undelivered: notice?.undelivered === true, ...(notice?.kind ? { kind: notice.kind } : {}), reason: notice?.reason || "" }, { code: notice?.undelivered === true ? current.blocked_reason || "recipient_not_friend" : notice?.reason || "" });
        task.current_index = index + 1;
        task.next_send_not_before = new Date(now().getTime() + sendDelayMs()).toISOString();
        if (task.current_index >= task.total) {
          task.status = "completed";
          task.completed_at = now().toISOString();
        } else {
          settleCheckpointProgress();
        }
        persist();
        return response(task.status === "completed" ? "completed" : "pending", task.status === "completed"
          ? { result: { deliveryStatus: "sent_verified", contactId: current.id } }
          : { ...safetyInterval(task.next_send_not_before), result: { deliveryStatus: "sent_verified", contactId: current.id, nextEligibleAt: task.next_send_not_before } });
      }
      const notAttempted = result?.send_attempted === false;
      if (notAttempted && !["prepared", "clicked", "outcome_unknown"].includes(current.status)) {
        const reasonCode = identitySkipReason(result);
        const newlyVerifiedPart = current.message_parts?.some((part, partIndex) => part.status === "sent_verified" && !verifiedPartsBefore.has(partIndex)) === true;
        if (result?.state?.conversation_verified === true || newlyVerifiedPart) {
          delete task.identity_skip_streak;
          if (current.search_evidence) delete current.search_evidence.fingerprint;
          if (newlyVerifiedPart) current.identity_recovery_attempts = 0;
        }
        if (!reasonCode && current.search_evidence) delete current.search_evidence.rule_id;
        const failurePolicy = classifyWechatFailure(result);
        const failureReason = String(result?.blocked_reason || result?.state?.blocked_reason || "");
        const searchDiagnostics = { ...(result?.state?.search_evidence || {}), ...(result?.diagnostics || {}) };
        const ruleId = String(searchDiagnostics.rule_id || result?.rule_id || result?.state?.search_evidence?.rule_id || "");
        const candidateSetHash = String(searchDiagnostics.candidate_set_hash || result?.state?.search_evidence?.candidate_set_hash || "");
        const fingerprint = ruleId && candidateSetHash ? `${ruleId}:${candidateSetHash}` : "";
        const previousFingerprint = current.search_evidence?.fingerprint;
        if (reasonCode) current.search_evidence = ruleId === "search-r008"
          ? { ...finiteSearchEvidence(searchDiagnostics), rule_id: ruleId, candidate_set_hash: candidateSetHash, fingerprint }
          : { ...finiteSearchEvidence(searchDiagnostics), ...(ruleId ? { rule_id: ruleId } : {}), fingerprint };
        if (["image_send_pre_click_timeout", "image_paste_not_accepted"].includes(failureReason)
          && result?.pre_send_retry_exhausted === true) {
          return preSendSkip(failureReason, String(result.error || "图片发送前检查仍未通过") + "，已跳过当前联系人", "", result);
        }
        if (failureReason === "wechat_search_network_lookup_misclick" && !reasonCode) {
          current.poisoned = poisonedSearchCandidate(result, now().toISOString());
          current.status = "generated";
          current.reason = String(result.error || "已确认误入网络查找资料页，关闭状态未确认");
          current.retry_blocked = true;
          current.send_attempted = false;
          current.updated_at = now().toISOString();
          persist();
          return attention(current.reason, { deliveryStatus: "not_attempted" }, failureReason);
        }
        if (["search_result_identity_unverified", "search_result_not_opened"].includes(reasonCode)
          && !(fingerprint && fingerprint === previousFingerprint)
          && Math.max(0, Number(current.identity_recovery_attempts) || 0) < IDENTITY_RECOVERY_ATTEMPTS) {
          current.identity_recovery_attempts = Math.max(0, Number(current.identity_recovery_attempts) || 0) + 1;
          current.status = "generated";
          current.reason = `搜索结果识别波动，正在自动恢复（${current.identity_recovery_attempts}/${IDENTITY_RECOVERY_ATTEMPTS}）`;
          current.retry_blocked = false;
          current.send_attempted = false;
          current.updated_at = now().toISOString();
          persist();
          return response("pending", {
            retryAfterMs: IDENTITY_RECOVERY_DELAYS_MS[current.identity_recovery_attempts - 1],
            waitingReason: "wechat_identity_recovery",
            reasonCode,
            result: { deliveryStatus: "not_attempted" }
          });
        }
        if (reasonCode) {
          const streak = task.identity_skip_streak;
          const countIdentityFailure = reasonCode === "search_result_identity_unverified" && Boolean(ruleId);
          const nextStreak = countIdentityFailure ? ((streak?.key || (streak?.rule_id ? `identity:${streak.rule_id}` : "")) === `identity:${ruleId}` ? streak.count : 0) + 1 : 0;
          // Several contacts in a row with unconfirmable search results. At the start of a run this
          // pauses it (earlyFailurePause); after a contact went out, nothing was sent here, so the
          // run keeps skipping safely and the streak is only kept for our diagnostics.
          if (countIdentityFailure && nextStreak >= 3) passport?.recordEvent("active_touch", passportTaskId, { stage: "search_identity_streak", direction: "out", status: "observed", reasonCode: "wechat_search_identity_circuit_open", ruleId, traceId: sendOperation.traceId });
          delete task.pre_send_skip_streak;
          if (countIdentityFailure) task.identity_skip_streak = { key: `identity:${ruleId}`, rule_id: ruleId, count: nextStreak };
          poisonSearchCandidate(current, result);
          current.status = "identity_skipped";
          current.reason = String(result.error || reasonCode) + "，已跳过当前联系人";
          current.retry_blocked = true;
          const deliveryStatus = skippedDelivery(current);
          current.updated_at = now().toISOString();
          // The end-of-list retry of a contact already skipped and uploaded once: the first skip holds
          // the root cause, so the repeat stays a local warning (no second capsule or passport failure).
          const repeatSkip = current.auto_retried === true;
          if (repeatSkip) {
            try {
              diagnostics().event("active_touch", "contact_skipped_again", { task_id: id, current_index: index, reason_code: reasonCode, rule_id: ruleId },
                { trace: true, traceId: sendOperation.traceId, level: "warn", code: `touch_skipped_again_${reasonCode}` });
            } catch { /* Diagnostics never stop the task. */ }
          } else reportContact("skipped", reasonCode, { stage: "search_identity", rule_id: ruleId, passport_recorded: true }, sendOperation.traceId);
          recordSkippedResult(current, index, {
            reasonCode,
            ruleId,
            blockedReason: current.reason,
            at: current.updated_at,
            traceId: sendOperation.traceId
          });
          task.current_index = index + 1;
          if (task.current_index >= task.total) {
            task.status = "completed";
            task.completed_at = now().toISOString();
          }
          persist();
          if (!repeatSkip) passport?.recordFailure("active_touch", passportTaskId, {
            stage: "search_identity", reasonCode, ruleId, traceId: sendOperation.traceId,
            rawReading: { diagnostics: current.search_evidence }, expected: { identity: "verified_before_click" },
            ...(/^search-r\d+$/u.test(ruleId) && (searchCaptureBytes || ruleId === 'search-r015') ? { screenshotBytes: searchCaptureBytes } : {})
          });
          const skipResponse = () => {
            if (task.status !== "completed") { settleCheckpointProgress(); persist(); }
            return response(task.status === "completed" ? "completed" : "pending", {
              result: { deliveryStatus, skipped: true, reasonCode }
            });
          };
          // A repeat in the retry round never pauses the run: it is about to finish.
          return repeatSkip ? skipResponse() : earlyFailurePause(nextStreak, reasonCode, ruleId, skipResponse);
        }
        if (!enabled() || failurePolicy.reasonCode === "batch_cancelled" || failurePolicy.reasonCode === "workflow_paused") {
          current.status = "generated";
          current.retry_blocked = false;
          current.send_attempted = false;
          current.updated_at = now().toISOString();
          persist();
          return response("pending", { result: { deliveryStatus: "not_attempted" } });
        }
        // WeChat logged out (it shows only its login window; 2026-11-15/16 around midnight on many
        // computers: 「为了你的账号安全，请重新登录」). Nothing was sent. The run waits on this contact
        // and looks again every 30 seconds; once the customer logs in it goes on by itself (user
        // decision 2026-11-15). Logging out is not a software fault: one warning, no field capsule.
        if (failurePolicy.reasonCode === "wechat_login_required") {
          delete current.environment_recovery_started_at;
          if (!current.login_wait_started_at) {
            current.login_wait_started_at = now().toISOString();
            try {
              diagnostics().event("active_touch", "wechat_login_wait", { task_id: id, current_index: index },
                { trace: true, traceId: sendOperation.traceId, level: "warn", code: "touch_wechat_login_wait" });
            } catch { /* Diagnostics never stop the task. */ }
          }
          current.status = "generated";
          current.reason = WECHAT_LOGIN_WAIT_MESSAGE;
          current.retry_blocked = false;
          current.send_attempted = false;
          current.updated_at = now().toISOString();
          persist();
          return response("pending", {
            retryAfterMs: WECHAT_LOGIN_WAIT_MS,
            waitingReason: "wechat_login_wait",
            reasonCode: failurePolicy.reasonCode,
            result: { deliveryStatus: "not_attempted", classification: failurePolicy.classification }
          });
        }
        if (failurePolicy.reasonCode === SEND_POINT_OBSCURED) {
          delete current.environment_recovery_started_at;
          let obscuredStartedAt = Date.parse(current.send_point_obscured_started_at);
          if (!Number.isFinite(obscuredStartedAt)) {
            current.send_point_obscured_started_at = now().toISOString();
            obscuredStartedAt = now().getTime();
            try {
              diagnostics().event("active_touch", "wechat_send_point_obscured_wait",
                { task_id: id, current_index: index, rule_id: String(result?.rule_id || "") },
                { trace: true, traceId: sendOperation.traceId, level: "warn", code: "touch_wechat_send_point_obscured_wait" });
            } catch { /* Diagnostics never stop the task. */ }
          }
          const obscuredElapsedMs = Math.max(0, now().getTime() - obscuredStartedAt);
          if (obscuredElapsedMs >= sendPointObscuredMaxWaitMs) {
            return pauseForWechatWindow(SEND_POINT_OBSCURED);
          }
          current.status = "generated";
          current.reason = SEND_POINT_OBSCURED_WAIT_MESSAGE;
          current.retry_blocked = false;
          current.send_attempted = false;
          current.updated_at = now().toISOString();
          persist();
          return response("pending", {
            retryAfterMs: Math.min(sendPointObscuredWaitMs, sendPointObscuredMaxWaitMs - obscuredElapsedMs),
            waitingReason: "wechat_send_point_obscured_wait",
            reasonCode: SEND_POINT_OBSCURED,
            result: { deliveryStatus: "not_attempted", classification: failurePolicy.classification }
          });
        }
        if (failurePolicy.classification === "environment") {
          let environmentStartedAt = Date.parse(current.environment_recovery_started_at);
          if (!Number.isFinite(environmentStartedAt)) {
            current.environment_recovery_started_at = now().toISOString();
            environmentStartedAt = now().getTime();
          }
          const environmentElapsedMs = Math.max(0, now().getTime() - environmentStartedAt);
          if (WECHAT_WINDOW_PAUSE_REASONS.has(failurePolicy.reasonCode) && environmentElapsedMs >= WECHAT_WINDOW_PAUSE_AFTER_MS) {
            return pauseForWechatWindow(failurePolicy.reasonCode);
          }
          if (environmentElapsedMs >= ENVIRONMENT_RECOVERY_MAX_MS) {
            return preSendSkip(failurePolicy.reasonCode, "运行环境持续不可用，消息未发送；等待十分钟后已加入可重试名单", failurePolicy.classification, result);
          }
          current.status = "generated";
          current.reason = "运行环境暂不可用，消息尚未发送，等待恢复";
          current.retry_blocked = false;
          current.send_attempted = false;
          current.updated_at = now().toISOString();
          persist();
          return response("pending", {
            retryAfterMs: Math.min(ENVIRONMENT_RECOVERY_WAIT_MS, ENVIRONMENT_RECOVERY_MAX_MS - environmentElapsedMs),
            waitingReason: "wechat_environment_recovery",
            reasonCode: failurePolicy.reasonCode,
            result: { deliveryStatus: "not_attempted", classification: failurePolicy.classification }
          });
        }
        if (result?.send_attempted === false && !TOUCH_PRE_SEND_STOP_REASONS.has(failurePolicy.reasonCode)) {
          delete current.environment_recovery_started_at;
          current.pre_send_recovery_attempts = Math.max(0, Number(current.pre_send_recovery_attempts) || 0) + 1;
          if (current.pre_send_recovery_attempts <= PRE_SEND_RECOVERY_ATTEMPTS) {
            current.status = "generated";
            current.reason = `发送前检查未通过，正在自动恢复（${current.pre_send_recovery_attempts}/${PRE_SEND_RECOVERY_ATTEMPTS}）`;
            current.retry_blocked = false;
            current.send_attempted = false;
            current.updated_at = now().toISOString();
            persist();
            return response("pending", {
              retryAfterMs: PRE_SEND_RECOVERY_DELAYS_MS[current.pre_send_recovery_attempts - 1],
              waitingReason: "wechat_pre_send_recovery",
              reasonCode: failurePolicy.reasonCode,
              result: { deliveryStatus: "not_attempted", classification: failurePolicy.classification }
            });
          }
          return preSendSkip(failurePolicy.reasonCode,
            String(result.error || failurePolicy.reasonCode) + "，两次自动恢复仍失败，已跳过当前联系人",
            failurePolicy.classification, result);
        }
        current.status = "generated";
        current.retry_blocked = false;
        current.send_attempted = false;
        persist();
        if (!enabled()) return response("pending", { result: { deliveryStatus: "not_attempted" } });
        return attention(
          failurePolicy.reasonCode === "powershell_blocked_by_antivirus"
            ? "电脑的杀毒软件拦住了发送这一步，消息没有发出。请联系我们处理后再启动任务。"
            : String(result.error || result.blocked_reason || "触达未执行，请检查微信后处理任务"),
          { deliveryStatus: "not_attempted" },
          String(result?.blocked_reason || result?.reason || "")
        );
      }
      current.status = "outcome_unknown";
      current.retry_blocked = true;
      current.send_attempted = null;
      return unknownSkip(String(result?.blocked_reason || result?.reason || "send_not_verified"));
    } catch (error) {
      recoveredTaskIds.delete(id);
      reportWorkflowBlock("touch_step_exception", { error_name: String(error?.name || "Error") });
      return { status: "needs_attention", reasonCode: "touch_step_exception", progress: task ? progress() : fallback, error: String(error?.message || "触达任务读取失败") };
    } finally {
      try {
        if (owner) coordinator.release(owner);
      } finally {
        activeStep = false;
      }
    }
  }

  function canRetryWorkflowTask(record, payload) {
    const task = loadWorkflowTask(record.id);
    const current = task.results[task.current_index];
    const media = current?.delivery_media || payload;
    const multipart = media ? (Array.isArray(media.imageIds) && media.imageIds.length > 0 || Boolean(media.link)) : undefined;
    const resumableStatus = task.status === "paused"
      || (record?.status === "cancelled" && task.status === "running" && task.current_index < task.total);
    return !task.integrity_error && resumableStatus
      && (COMPLETED_ROW_STATES.has(current?.status)
        || resumableFreshEdit(task, multipart) || canContinueTouchResult(current, multipart)
        || (record?.status === "cancelled" && Boolean(current
          && ["pending", "generated", "not_attempted"].includes(current.status)
          && current.retry_blocked === false && current.send_attempted === false
          && (!Array.isArray(current.message_parts)
            || current.message_parts.every((part) => ["pending", "not_attempted", "sent_verified"].includes(part?.status))))));
  }

  function describeUnknownWorkflowTask(record) {
    const id = String(record?.id || record || "").trim();
    if (!id) return null;
    const task = readWorkflowTask(id);
    const current = task?.results?.[task.current_index];
    if (!task || task.integrity_error) return null;
    if (task.status === "paused" && current?.status === "outcome_unknown") {
      const unknown = unknownMessagePart(current);
      if (Array.isArray(current.message_parts) && !unknown) return null;
      return {
        required: true,
        contactLabel: String(current.name || current.contact?.name || current.id || "当前联系人"),
        partKind: unknown ? String(unknown.part.kind || "") : "text"
      };
    }
    if (task.manual_resolution_pending?.resolutionId) {
      return { required: false, reconciliation: task.manual_resolution_pending };
    }
    return null;
  }

  function resolveUnknownWorkflowTask(record, resolution, resolutionId = crypto.randomUUID()) {
    const id = String(record?.id || record || "").trim();
    if (!id || !["sent", "not_sent", "skip"].includes(resolution) || !/^[a-f0-9-]{36}$/u.test(String(resolutionId))) throw new Error("请选择有效的发送结果。");
    const taskDir = workflowDirectory(id);
    const task = loadWorkflowTask(id);
    if (task.manual_resolution_pending?.resolutionId === resolutionId) return task.manual_resolution_pending;
    const current = task.results?.[task.current_index];
    if (task.integrity_error) throw new Error("触达任务进度校验失败，暂不能处理。");
    if (task.status !== "paused" || current?.status !== "outcome_unknown") throw new Error("这项任务没有待确认的发送结果。");
    const unknown = unknownMessagePart(current);
    const multipart = Array.isArray(current.message_parts);
    if (multipart && !unknown) throw new Error("不确定的消息段记录不完整，无法安全处理。");

    const resolvedAt = now().toISOString();
    const priorRequestId = String(current.request_id || "");
    const history = Array.isArray(current.manual_resolution_history) ? current.manual_resolution_history : [];
    current.manual_resolution_history = [...history, {
      resolution,
      resolution_id: resolutionId,
      resolved_at: resolvedAt,
      previous_request_id: priorRequestId,
      previous_attempt_key: String(current.attempt_key || ""),
      previous_attempt_id: unknown ? `${priorRequestId}:${unknown.index}` : String(current.attempt_key || priorRequestId),
      previous_status: "outcome_unknown",
      ...(unknown ? { part_index: unknown.index, part_kind: String(unknown.part.kind || "") } : {})
    }];
    current.manual_resolution = resolution;
    delete task.identity_skip_streak;
    delete task.pre_send_skip_streak;
    current.manual_resolved_at = resolvedAt;
    current.awaiting_resolution = false;
    current.reason = MANUAL_RESOLUTION_REASONS[resolution];
    current.updated_at = resolvedAt;

    let advance = resolution === "skip";
    if (resolution === "skip") {
      current.status = "outcome_unknown_skipped";
      current.retry_blocked = true;
      current.send_attempted = null;
      if (current.message_parts?.some((part) => part.status === "sent_verified")) {
        current.reason = "部分内容已发送，后续发送结果未知；请核对微信，勿重复发送";
      }
      recordSkippedResult(current, task.current_index, {
        reasonCode: "outcome_unknown",
        blockedReason: current.reason,
        at: resolvedAt,
        traceId: current.last_trace_id
      });
    } else if (multipart) {
      const resolved = resolveUnknownMessagePart(current, resolution, resolvedAt);
      advance = resolved.allSent;
      current.status = advance ? "sent_verified" : "generated";
      current.retry_blocked = advance;
      current.send_attempted = advance ? true : false;
    } else if (resolution === "sent") {
      current.status = "sent_verified";
      current.retry_blocked = true;
      current.send_attempted = true;
      advance = true;
    } else {
      current.status = "generated";
      current.retry_blocked = false;
      current.send_attempted = false;
    }

    if (resolution === "not_sent") {
      current.request_id = crypto.randomUUID();
      current.attempt_key = "";
      current.manual_resolution_history.at(-1).next_request_id = current.request_id;
      current.manual_resolution_history.at(-1).next_attempt_id = unknown ? `${current.request_id}:${unknown.index}` : current.request_id;
    }
    if (advance) {
      task.current_index += 1;
      if (resolution === "sent" && task.current_index < task.total) {
        task.next_send_not_before = new Date(now().getTime() + sendDelayMs()).toISOString();
      }
    }
    task.status = task.current_index >= task.total ? "completed" : "paused";
    task.phase = task.status === "completed" ? "completed" : "preparing_batch";
    task.pause_reason = task.status === "completed" ? "" : "人工处理已保存，请再次点击启动程序继续。";
    if (task.status === "completed") task.completed_at = resolvedAt;
    const outcome = {
      resolution, resolutionId, resolvedAt, completed: task.status === "completed",
      progress: { done: task.current_index, total: task.total },
      partKind: unknown ? String(unknown.part.kind || "") : "text",
      partIndex: unknown ? unknown.index : null,
      identityRotated: resolution === "not_sent"
    };
    current.manual_resolution_history.at(-1).outcome = outcome;
    task.manual_resolution_pending = outcome;
    saveTaskState(taskDir, task);
    return outcome;
  }

  function acknowledgeUnknownWorkflowResolution(record, resolutionId) {
    const id = String(record?.id || record || "").trim();
    if (!id || !resolutionId) return false;
    const taskDir = workflowDirectory(id);
    const task = loadWorkflowTask(id);
    if (task.manual_resolution_pending?.resolutionId !== resolutionId) return false;
    delete task.manual_resolution_pending;
    saveTaskState(taskDir, task);
    return true;
  }

  function updateWorkflowTask(id, payload = {}, previousPayload = payload) {
    if (activeStep) throw new Error("正在暂停触达，请等待当前操作结束后再保存。");
    const taskId = String(id || "").trim();
    const taskDir = workflowDirectory(taskId);
    const bindingFile = path.join(taskDir, "workflow-binding.json");
    if (!taskId || !fs.existsSync(bindingFile)) throw new Error("触达任务尚未建立可编辑的执行记录，请先暂停后重试。");
    let task = loadWorkflowTask(taskId);
    const current = task.results[task.current_index];
    if (task.integrity_error) throw new Error("触达任务进度校验失败，暂不能编辑。");
    if (task.current_index >= task.total || ["completed", "stopped"].includes(task.status)) throw new Error("这项触达任务已经结束，不能继续编辑。");
    if (current && !COMPLETED_ROW_STATES.has(current.status)
      && (UNCERTAIN_SEND_STATES.has(current.status) || current.retry_blocked)) {
      throw new Error("当前联系人发送结果尚未确认，请先核对微信后再编辑。");
    }
    const expectedIds = task.results.map((result) => String(result?.id || ""));
    const nextContacts = Array.isArray(payload.contacts) ? payload.contacts : [];
    if (JSON.stringify(expectedIds) !== JSON.stringify(nextContacts.map((contact) => String(contact?.id || "")))) {
      throw new Error("任务已经开始，不能修改已冻结的联系人范围。");
    }
    const script = String(payload.script || "");
    if (!script.trim()) throw new Error("请填写触达话术");
    for (const result of task.results.slice(task.current_index)) validateTouchMessage(fillRespectfulTemplate(script, result.contact));
    const aiPolish = payload.aiPolish === true;
    const imageIds = options.mediaStore ? options.mediaStore.validateIds(payload.imageIds || []) : [];
    if (!options.mediaStore && payload.imageIds?.length) throw new Error("图片服务未连接，请重新打开程序。");
    const link = normalizeTouchLink(payload.link);
    const binding = JSON.parse(fs.readFileSync(bindingFile, "utf8"));
    if (binding.taskId !== taskId || binding.signature !== workflowSignature(previousPayload)) {
      throw new Error("触达任务内容与执行记录不一致，请重新打开任务后再编辑。");
    }
    for (const [index, result] of task.results.entries()) {
      if (index < task.current_index || COMPLETED_ROW_STATES.has(result?.status)) continue;
      if (result?.message_parts?.some((part) => part.status === "sent_verified") && canContinueTouchResult(result, true)) {
        const fullySent = result.message_parts.every((part) => part.status === "sent_verified");
        result.status = fullySent ? "sent_verified" : "partial_sent_skipped";
        result.reason = fullySent ? "发送成功并已核验" : "部分内容已发送，编辑任务后已跳过剩余内容；已发送内容不会重发";
        result.retry_blocked = true;
        result.send_attempted = true;
        result.awaiting_resolution = false;
        result.updated_at = now().toISOString();
        delete result.delivery_media;
        if (fullySent) { delete result.skip_record; delete result.blocked_reason; }
        else {
          result.blocked_reason = "task_edited_after_partial_send";
          recordSkippedResult(result, index, { reasonCode: result.blocked_reason, at: result.updated_at });
        }
        continue;
      }
      if (!result || !["pending", "generated", "not_attempted"].includes(result.status)
        || result.send_attempted !== false
        || result.retry_blocked
        || result.message_parts?.some((part) => ["preparing", "sending", "prepared", "clicked", "sent_verified", "outcome_unknown"].includes(part?.status))) {
        throw new Error("任务中存在尚未确认的发送结果，请先核对微信后再编辑。");
      }
      result.status = "pending";
      result.reason = "";
      result.message = "";
      result.ai_status = "";
      result.ai_reason = "";
      result.ai_error_code = "";
      result.ai_attempts = 0;
      result.awaiting_resolution = false;
      result.retry_blocked = false;
      result.send_attempted = false;
      delete result.message_parts;
      delete result.delivery_media;
      result.updated_at = now().toISOString();
    }
    task.script = script;
    delete task.identity_skip_streak;
    delete task.pre_send_skip_streak;
    setTouchTaskStatus(task, "paused");
    task.phase = "preparing_batch";
    task.pause_reason = "触达内容已修改，点击启动程序继续；部分已发送的联系人已跳过剩余内容。";
    task.snapshot_hash = taskSnapshotHash(task);
    task = authorizeTask(task, now().toISOString());
    saveTaskState(taskDir, task);
    writeJsonAtomic(bindingFile, { taskId, signature: workflowSignature({ script, contacts: task.results.map((result) => result.contact), imageIds, link, aiPolish }), copyMode: aiPolish ? 'polish' : 'original' });
    return { script, aiPolish, ...(imageIds.length || link ? { imageIds, link } : {}), contacts: task.results.map((result) => result.contact), preparedAt: now().toISOString() };
  }
  function hasStartedWorkflowTask(id) {
    const taskDir = workflowDirectory(String(id || "").trim());
    return fs.existsSync(path.join(taskDir, "touch_task.json"));
  }
  // Changes whenever anything describe*/canRetry read for this task changes on disk (the status view reuses
  // their answers until then).
  function workflowTaskStamp(record) {
    const taskDir = workflowDirectory(String(record?.id || record || "").trim());
    return ["touch_task.json", "touch_task.json.bak"].map((name) => {
      try { const stat = fs.statSync(path.join(taskDir, name)); return `${stat.ino}:${stat.mtimeMs}:${stat.size}`; } catch { return "-"; }
    }).join("|");
  }
  function describeSkippedWorkflowTask(record) {
    const id = String(record?.id || record || "").trim();
    if (!id) return null;
    const taskDir = workflowDirectory(id);
    // Before the task starts, those skipped from the start are already known (payload.excluded).
    const started = fs.existsSync(path.join(taskDir, "touch_task.json"));
    const task = started ? readWorkflowTask(id) : null;
    if (started && (!task || task.integrity_error)) return null;
    const summary = task ? skippedTaskSummary(task) : { breakdown: {}, records: [] };
    // Who blocked or deleted the user: found by this task, plus those an earlier task found and
    // this one skipped from the start (payload.excluded).
    const unreachableSummary = { blocked: [], deleted: [] };
    for (const row of summary.records) {
      if (row.unreachable_kind) unreachableSummary[row.unreachable_kind].push({ name: String(row.displayName || ""), found: "this_task" });
    }
    for (const entry of Array.isArray(record?.payload?.excluded) ? record.payload.excluded : []) {
      const kind = entry?.reason_code === "recipient_blocked_before" ? "blocked" : entry?.reason_code === "recipient_deleted_before" ? "deleted" : "";
      if (kind) unreachableSummary[kind].push({ name: String(entry.contact?.remark || entry.contact?.name || ""), found: "earlier" });
    }
    if (!task && !unreachableSummary.blocked.length && !unreachableSummary.deleted.length) return null;
    return { ...(task ? { skipped_breakdown: summary.breakdown, skipped_records: summary.records } : {}),
      unreachable_summary: { blocked_count: unreachableSummary.blocked.length, deleted_count: unreachableSummary.deleted.length,
        blocked: unreachableSummary.blocked.slice(0, 500), deleted: unreachableSummary.deleted.slice(0, 500) } };
  }
  function retrySkippedWorkflowTask(record, contactIds) {
    const id = String(record?.id || record || "").trim();
    const taskDir = workflowDirectory(id);
    if (!id || !fs.existsSync(path.join(taskDir, "touch_task.json"))) {
      return { ok: false, blocked_reason: "retry_skipped_task_mismatch", error: "所选任务已变化，请刷新后重试" };
    }
    const retried = retrySkippedResults(loadWorkflowTask(id), contactIds, now().toISOString());
    if (!retried.ok) return retried;
    delete retried.task.identity_skip_streak;
    delete retried.task.pre_send_skip_streak;
    for (const result of retried.task.results) {
      if (result.status === "generated" && result.reason === "已重新加入，等待继续任务") {
        // A contact picked by hand starts over: its next failure is uploaded again.
        delete result.auto_retried;
        delete result.auto_retry_from;
        if (result.search_evidence) delete result.search_evidence.fingerprint;
      }
    }
    const saved = saveTaskState(taskDir, retried.task);
    return {
      ok: true,
      task: saved,
      retriedCount: retried.retriedCount,
      excludedCount: retried.excludedCount,
      excludedReasons: retried.excludedReasons
    };
  }
  return { prepareWorkflowTask, updateWorkflowTask, hasStartedWorkflowTask, runWorkflowStep, canRetryWorkflowTask, describeUnknownWorkflowTask, resolveUnknownWorkflowTask, acknowledgeUnknownWorkflowResolution,
    diagnosticSnapshot: (id) => id ? readWorkflowTask(id) : null,
    receiptProgress: (id) => {
      const task = readWorkflowTask(id);
      return task && !task.integrity_error ? {
        startedAt: task.started_at, completedAt: task.completed_at,
        ...verifiedTouchProgress(task.results || [])
      } : null;
    },
    describeSkippedWorkflowTask, retrySkippedWorkflowTask, workflowTaskStamp,
    describeImages: (ids = []) => ids.map((id) => options.mediaStore.describe(id)),
    importImages: (paths) => options.mediaStore.importFiles(paths) };
}

async function restoreWechatChatSurface() {
  const { prepareWechatRpaWindowAsync } = require("../../rpa/active_touch/wechat_window_driver.cjs");
  const { returnWechatFromMomentsToChat } = require("../../rpa/active_touch/moments_navigation.dev.cjs");
  const prepared = await prepareWechatRpaWindowAsync({ requireFocused: true, minIdleMs: 0 });
  const preparedAt = Date.now();
  if (prepared?.ok !== true) return prepared;
  const returned = await returnWechatFromMomentsToChat(prepared);
  // The window this step just prepared is handed to the send executor, which prepared it a second
  // time about a second later (2.2 s per contact in the 1.3.13 field data).
  return returned && typeof returned === "object" ? { ...returned, preparedWindow: prepared, preparedAt } : returned;
}

function workflowSignature({ script, contacts, imageIds = [], link = "", aiPolish = false }) {
  const multipart = imageIds.length > 0 || Boolean(link);
  return crypto.createHash("sha256").update(JSON.stringify({
    script: String(script || ""),
    ...(aiPolish === true ? { aiPolish: true } : {}),
    contacts: contacts.map(identityKey),
    ...(multipart ? { imageIds, link } : {})
  })).digest("hex");
}

function createLiveTouchWorkflow({
  appVersion,
  dataDir,
  mediaStore,
  coordinator,
  readContacts,
  client,
  realSendExecutor,
  wechatEyes,
  detectDeliveryNotice,
  runStep,
  restoreChatSurface,
  passport
}) {
  // The chat-title reader is up before a contact is searched (a no-op once running; when it
  // cannot start the scripts keep Windows' own reading).
  // A cold start waits at most 5 s; past that the reader keeps starting in the background and
  // this contact uses Windows' reading.
  const withTitleReader = (fn) => typeof fn === "function" ? async (...args) => {
    try {
      const ready = require("./line-ocr-service.cjs").lineOcrService()?.ensure();
      if (ready) await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 5000).unref?.())]);
    } catch { /* optional */ }
    return fn(...args);
  } : fn;
  return createTouchWorkflow({
    appVersion,
    dataDir,
    mediaStore,
    coordinator,
    readContacts,
    client,
    execute: withTitleReader(realSendExecutor && wechatEyes
      ? (options) => realSendExecutor({ ...options, visionRescue: wechatEyes.searchRow, visionTitle: wechatEyes.chatTitle })
      : realSendExecutor),
    detectDeliveryNotice,
    runStep: withTitleReader(runStep),
    restoreChatSurface,
    passport
  });
}

module.exports = { createLiveTouchWorkflow, createTouchWorkflow, restoreWechatChatSurface };
