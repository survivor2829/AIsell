"use strict";

const { publicContact } = require("../../rpa/active_touch/touch_task_state.cjs");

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
  if (['', 'wechat_id_empty', 'wechat_id_no_result', 'wechat_id_near_title_mismatch', 'wechat_id_invalid_placeholder', 'wechat_id_unverified', 'name_segment'].includes(diagnostics.fallback_reason)) evidence.fallback_reason = diagnostics.fallback_reason;
  if (includeAttempts && Array.isArray(diagnostics.search_attempts)) evidence.search_attempts = diagnostics.search_attempts.slice(0,3).map(attempt => ({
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
          ...(header.line_ocr.known_misread === true ? { known_misread: true } : {}),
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

function describeInterferingProcess(coverCode) {
  const code = String(coverCode || "").toLowerCase().trim();
  if (!code || code === "none") return "";
  if (/^(seappservice|360se|360chrome|360desktop|360desk|360bdoctor)/u.test(code)) return "360浏览器/桌面助手";
  if (/^(360tray|360sd|zhudongfangyu|360safe|360rp|qhsafe)/u.test(code)) return "360安全卫士/杀毒";
  if (/^(sogou|sgim|sgtool|sgsmart)/u.test(code)) return "搜狗输入法";
  if (/^(qqpinyin|qqpy)/u.test(code)) return "QQ输入法";
  if (/^(baidupinyin|baiduime)/u.test(code)) return "百度输入法";
  if (/^(huorong|usysdiag|hrservice)/u.test(code)) return "火绒安全";
  if (/^(qqpctray|qqpc|qmcommon)/u.test(code)) return "腾讯电脑管家";
  if (/^(wps|ksolaunch|wpscloudsvr)/u.test(code)) return "WPS弹窗";
  if (/^(dingtalk|feishu|lark|wework|wxwork)/u.test(code)) return "其他办公软件弹窗";
  if (/^(shellexperiencehost|startmenuexperiencehost|searchhost|explorer)/u.test(code)) return "Windows任务栏/通知浮层";
  return `外部程序（${code}）`;
}

module.exports = {
  CLICK_EXPLAINED_REASONS,
  clickCause,
  describeInterferingProcess,
  finiteDriverEvidence,
  finiteSearchEvidence,
  preSendCause,
  preSendEvidence,
  snapshotChange
};
