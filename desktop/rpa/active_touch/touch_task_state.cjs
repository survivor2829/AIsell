const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { fillRespectfulTemplate } = require("../../src/main/ai-draft.cjs");
const { isUncertainDeliveryState } = require("../../src/shared/wechat-module-state.cjs");
const { foldTitle } = require("./wechat_header_title.cjs");

const TASK_FILE = "touch_task.json";
const TASK_BACKUP_FILE = "touch_task.json.bak";
const RUN_LOG_FILE = "run_logs.jsonl";
const MAX_RUN_LOG_BYTES = 512 * 1024;
const MAX_RUN_LOG_LINES = 500;
const STALE_TASK_MS = 7 * 24 * 60 * 60 * 1000;
const BATCH_SIZE = 50;
const CURRENT_TASK_VERSION = 4;
const RETRYABLE_SKIPPED_STATUSES = new Set(["identity_skipped", "ai_failed_skipped", "pre_send_skipped"]);
// A contact skipped as not found / not recognised under the same logic gets the
// same result again, so "retry all" leaves it out until that logic changes (user
// 2026-11-07: retrying those only clicked the avatar and wasted time). The version
// was a hand-kept date nobody bumped: 1.3.21 and 1.3.27 changed the title check,
// yet a customer could not put 600 skipped contacts back (2026-11-17). It is now
// the content hash of the code that finds and recognises a contact, so any change
// there frees every earlier identity skip by itself. Unreadable code: "" (never
// equal to a record, so retrying stays possible).
const IDENTITY_LOGIC_FILES = ["state_machine.cjs", "wechat_header_title.cjs", "wechat_search_input.cjs", "wechat_search_surface.cjs",
  "wechat_search_result_resolver.cjs", "wechat_window_driver.cjs", "wechat_screen_pixels.cjs", "window_title_reader.cjs"];
// Changes outside those files that still change who is recognised. 1.3.38: the chat-title reader
// (PP-OCRv4) finally starts on customer computers (it failed on every Windows user name four or
// more letters longer than the development machine's: DLL path too long), so contacts skipped
// while only Windows' own reading was there must be retryable again.
const IDENTITY_LOGIC_REVISIONS = ["title-reader-short-launch"];
function identityLogicVersion(files = IDENTITY_LOGIC_FILES, dir = __dirname, revisions = IDENTITY_LOGIC_REVISIONS) {
  try {
    const hash = crypto.createHash("sha256");
    for (const revision of revisions) hash.update(`revision:${revision}`).update("\0");
    for (const name of files) hash.update(name).update("\0").update(fs.readFileSync(path.join(dir, name), "utf8").replace(/\r\n/g, "\n")).update("\0");
    return `code-${hash.digest("hex").slice(0, 16)}`;
  } catch {
    return "";
  }
}
const IDENTITY_LOGIC_VERSION = identityLogicVersion();

function nowIso() {
  return new Date().toISOString();
}

function taskPath(baseDir = __dirname) {
  return path.join(baseDir, TASK_FILE);
}

function taskBackupPath(baseDir = __dirname) {
  return path.join(baseDir, TASK_BACKUP_FILE);
}

function runLogPath(baseDir = __dirname) {
  return path.join(baseDir, RUN_LOG_FILE);
}

function contactName(contact) {
  return String(contact?.remark || contact?.nickname || contact?.name || contact?.wechatId || "").trim();
}

function touchSearchName(contact) {
  return String(contact?.wechatId || contact?.remark || contact?.nickname || contact?.name || "").trim();
}

function fillTouchTemplate(template, contact) {
  return fillRespectfulTemplate(template, contact);
}

function publicContact(contact) {
  return {
    id: String(contact?.id ?? ""),
    name: contactName(contact) || String(contact?.name ?? ""),
    remark: String(contact?.remark ?? ""),
    nickname: String(contact?.nickname ?? ""),
    wechatId: String(contact?.wechatId ?? ""),
    wxid: String(contact?.wxid ?? ""),
    wechatAccountId: String(contact?.wechatAccountId ?? ""),
    syncedAt: String(contact?.syncedAt ?? ""),
    search_query: touchSearchName(contact),
    source: "微信通讯录",
    allowed: contact?.allowed !== false
  };
}

function identityKey(contact) {
  const value = publicContact(contact);
  return crypto.createHash("sha256").update(JSON.stringify({
    id: value.id,
    wxid: value.wxid,
    wechatId: value.wechatId,
    wechatAccountId: value.wechatAccountId,
    name: value.name,
    remark: value.remark,
    nickname: value.nickname
  })).digest("hex");
}

function taskSnapshotHash(task) {
  const snapshot = {
    script: String(task?.script ?? "").trim(),
    accountId: String(task?.wechat_account_id ?? "").trim(),
    contacts: (task?.results || []).map((result) => ({
      identity_hash: String(result?.identity_hash || identityKey(result?.contact)),
      contact: result?.contact
    }))
  };
  if (Number(task?.snapshot_hash_version || 1) >= 2) {
    snapshot.excluded = (task?.excluded_contacts || []).map((entry) => ({
      id: String(entry?.contact?.id || ""),
      reason_code: String(entry?.reason_code || "")
    }));
  }
  return crypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

function contactIdentityIndex(contacts) {
  const activeRows = contacts.filter((row) => row?.allowed !== false && row?.disabled !== true && row?.active !== false);
  const counts = (valueOf) => activeRows.reduce((result, row) => {
    const value = valueOf(row);
    result.set(value, (result.get(value) || 0) + 1);
    return result;
  }, new Map());
  return {
    names: counts(contactName),
    wechatIds: counts((row) => String(row?.wechatId ?? "").trim()),
    ids: counts((row) => String(row?.id ?? "").trim()),
    accounts: new Set(activeRows.map((row) => String(row?.wechatAccountId ?? "").trim()).filter(Boolean)),
    // Every synced friend (also disabled or blocked ones: WeChat's search still lists them) under
    // each name a chat title may show, folded as the title check folds (no symbols, emoji, spaces
    // or case). A name search can open any of them.
    titleNames: contacts.reduce((result, row) => {
      for (const value of new Set([row?.name, row?.remark, row?.nickname].map(foldTitle).filter(Boolean))) result.set(value, (result.get(value) || 0) + 1);
      return result;
    }, new Map())
  };
}

function contactIdentityError(contacts, contact, index = contactIdentityIndex(contacts), options = {}) {
  const name = contactName(contact);
  const wechatId = String(contact?.wechatId ?? "").trim();
  const accountId = String(contact?.wechatAccountId ?? "").trim();
  if (contact?.allowed === false || contact?.disabled === true || contact?.active === false) return "contact_disabled";
  if (!String(contact?.id ?? "").trim() || !touchSearchName(contact)) return "contact_identity_missing";
  if (!accountId) return "wechat_account_identity_missing";
  // A friend who never set a WeChat ID (only wxid_…) has no ID WeChat's search can find. Such
  // contacts were all left out (15–30% of a synced list, hundreds on a large account) although
  // the send already searches by name whenever the ID finds nothing, and then requires the chat
  // title to match. They are searched by name the same way, so the name must be unique in the
  // synced list, also where callers otherwise relax that (user 2026-11-17: reach whoever can be
  // reached).
  if (!wechatId && (index.names.get(name) !== 1 || index.titleNames.get(foldTitle(name)) !== 1)) return "contact_name_not_unique";
  if (options.requireUniqueName !== false && index.names.get(name) !== 1) return "contact_name_not_unique";
  if (wechatId && index.wechatIds.get(wechatId) !== 1) return "contact_identity_not_unique";
  if (index.ids.get(String(contact?.id ?? "").trim()) !== 1) return "contact_identity_not_unique";
  if (index.accounts.size !== 1 || !index.accounts.has(accountId)) return "wechat_account_ambiguous";
  return "";
}

function classifyContacts(contacts = [], options = {}) {
  const rows = Array.isArray(contacts) ? contacts : [];
  const userExcludedIds = new Set((Array.isArray(options.excludedContactIds) ? options.excludedContactIds : []).map((id) => String(id).trim()).filter(Boolean));
  const eligible = [];
  const excluded = [];
  const labels = {
    contact_disabled: "联系人已停用或禁止触达",
    contact_identity_missing: "联系人身份或搜索名称缺失",
    wechat_id_missing: "该联系人未公开微信号，无法安全精确搜索，已跳过",
    wechat_account_identity_missing: "联系人未绑定同步微信账号",
    contact_name_not_unique: "联系人姓名重复",
    contact_identity_not_unique: "联系人微信号或身份不唯一",
    wechat_account_ambiguous: "联系人来自多个或无法确认的微信账号",
    user_excluded: "已移出本次触达",
    recipient_blocked_before: "此前触达时已被对方拉黑（消息被拒收），自动跳过",
    recipient_deleted_before: "此前触达时对方已删除你（需要朋友验证），自动跳过"
  };
  // Contacts an earlier touch found blocked or deleted (src/main/touch-unreachable.cjs).
  const unreachableKind = typeof options.unreachableKind === "function" ? options.unreachableKind : () => "";
  const identityIndex = contactIdentityIndex(rows);
  for (const contact of rows) {
    let reasonCode = contactIdentityError(rows, contact, identityIndex, { requireUniqueName: false });
    if (!reasonCode && userExcludedIds.has(String(contact?.id ?? "").trim())) reasonCode = "user_excluded";
    if (!reasonCode) {
      const kind = unreachableKind(contact);
      if (kind === "blocked" || kind === "deleted") reasonCode = `recipient_${kind}_before`;
    }
    if (reasonCode) excluded.push({ contact: publicContact(contact), reason_code: reasonCode, reason: labels[reasonCode] || reasonCode });
    else eligible.push(contact);
  }
  const reasonCounts = excluded.reduce((counts, entry) => {
    const reasonCode = String(entry?.reason_code || "unknown");
    counts[reasonCode] = (counts[reasonCode] || 0) + 1;
    return counts;
  }, {});
  return {
    eligible,
    excluded,
    accountId: eligible.length ? String(eligible[0]?.wechatAccountId ?? "").trim() : "",
    reasonCounts
  };
}

function batchAuthorization(task, at = nowIso()) {
  const id = crypto.createHash("sha256").update([
    task.id,
    task.snapshot_hash,
    "full-task"
  ].join("\n")).digest("hex");
  return { id, scope: "task", authorized_at: at };
}

function isBatchAuthorized(task) {
  if (task?.execution_mode !== "real_send" || !task?.batch_authorization) return false;
  return task.batch_authorization.scope === "task"
    && task.batch_authorization.id === batchAuthorization(task, task.batch_authorization.authorized_at).id
    && Number.isInteger(task.current_index)
    && task.current_index >= 0
    && task.current_index < task.total;
}

function alignBatchWindow(task) {
  const size = Number(task?.batch_size) > 0 ? Number(task.batch_size) : BATCH_SIZE;
  const start = Math.floor(Math.max(0, Number(task?.current_index || 0)) / size) * size;
  task.current_batch = Math.floor(start / size) + 1;
  task.batch_start_index = start;
  task.batch_end_index = Math.min(start + size, Number(task?.total || 0));
  return task;
}

function skipCategory(status) {
  return ({ identity_skipped: "identity", ai_failed_skipped: "ai_failed", pre_send_skipped: "pre_send", outcome_unknown_skipped: "outcome_unknown", partial_sent_skipped: "partial_sent", recipient_unreachable_skipped: "unreachable" })[String(status || "")] || "";
}

function recordSkippedResult(result, index, details = {}) {
  const at = String(details.at || nowIso());
  result.skip_record = {
    contactId: String(result?.id || result?.contact?.id || ""),
    displayName: String(result?.name || contactName(result?.contact) || result?.id || ""),
    index: Number.isInteger(index) ? index : Number(result?.contact_index || 0),
    reasonCode: String(details.reasonCode || result?.blocked_reason || result?.ai_error_code || result?.status || ""),
    ruleId: String(details.ruleId || result?.search_evidence?.rule_id || ""),
    blockedReason: String(details.blockedReason || result?.reason || ""),
    at,
    traceId: String(details.traceId || result?.last_trace_id || ""),
    identityLogic: IDENTITY_LOGIC_VERSION
  };
  return result;
}

// "Retry all" only: an identity skip recorded under the current identity logic
// would fail the same way. A contact picked by hand can still be retried.
function bulkRetryBlockedReason(result) {
  const blocked = skippedRetryBlockedReason(result);
  if (blocked) return blocked;
  return String(result?.status || "") === "identity_skipped"
    && Boolean(IDENTITY_LOGIC_VERSION) && result?.skip_record?.identityLogic === IDENTITY_LOGIC_VERSION ? "retry_skipped_identity_unchanged" : "";
}

function poisonedSearchCandidate(result, at = nowIso()) {
  const candidate = result?.poisoned_candidate || result?.state?.poisoned_candidate || {};
  return {
    reason_code: "wechat_search_network_lookup_misclick",
    candidate_fingerprint: String(candidate.fingerprint || ""),
    candidate_mode: String(candidate.mode || ""),
    recovered: result?.landing_recovered === true || result?.state?.landing_recovered === true,
    at: String(at)
  };
}

function skippedRetryBlockedReason(result) {
  if (result?.poisoned && typeof result.poisoned === "object") return "retry_skipped_poisoned_forbidden";
  const status = String(result?.status || "");
  if (status === "sent_verified") return "retry_skipped_sent_verified_forbidden";
  if (RETRYABLE_SKIPPED_STATUSES.has(status)) {
    if (result.verified_at || result.db_confirmed) return "retry_skipped_sent_verified_forbidden";
    if (result.needs_internal_review) return "retry_skipped_outcome_unknown_forbidden";
    const parts = result.message_parts;
    if (parts !== undefined) {
      if (!Array.isArray(parts) || !parts.length || parts.some(p => !["pending", "not_attempted", "sent_verified"].includes(p?.status)
        || (p.manual_resolution === "sent" && !p.db_confirmed))) {
        return "retry_skipped_outcome_unknown_forbidden";
      }
      if (parts.every(p => p.status === "sent_verified")) return "retry_skipped_sent_verified_forbidden";
      if (parts.some(p => p.status === "sent_verified")) return "";
    }
    return result.send_attempted === false ? "" : "retry_skipped_outcome_unknown_forbidden";
  }
  if (["outcome_unknown", "outcome_unknown_skipped"].includes(status)) return "retry_skipped_outcome_unknown_forbidden";
  if (status === "partial_sent_skipped") return "retry_skipped_partial_sent_forbidden";
  // The message was sent; repeating it only repeats the notice.
  if (status === "recipient_unreachable_skipped") return "retry_skipped_unreachable_forbidden";
  return "retry_skipped_status_forbidden";
}

function skippedTaskSummary(task) {
  const breakdown = { identity: 0, ai_failed: 0, pre_send: 0, outcome_unknown: 0 };
  const records = [];
  for (const [index, result] of (task?.results || []).entries()) {
    const category = skipCategory(result?.status);
    if (!category) continue;
    breakdown[category] = Number(breakdown[category] || 0) + 1;
    // Blocked (被对方拒收) and deleted (朋友验证) are counted apart (user decision 2026-11-17).
    if (["blocked", "deleted"].includes(result?.unreachable_kind)) {
      const field = `unreachable_${result.unreachable_kind}`;
      breakdown[field] = Number(breakdown[field] || 0) + 1;
    }
    const record = result.skip_record || recordSkippedResult({ ...result }, index).skip_record;
    const retryBlockedReason = skippedRetryBlockedReason(result);
    const bulkBlockedReason = bulkRetryBlockedReason(result);
    records.push({
      ...record,
      status: result.status,
      ...(result.needs_internal_review ? { needs_internal_review: true }
        : result.message_parts?.some(part => part.status === "sent_verified") ? { partial_sent: true } : {}),
      ...(["blocked", "deleted"].includes(result?.unreachable_kind) ? { unreachable_kind: result.unreachable_kind } : {}),
      retryable: !retryBlockedReason,
      retry_blocked_reason: retryBlockedReason,
      bulk_retryable: !bulkBlockedReason,
      bulk_retry_blocked_reason: bulkBlockedReason
    });
  }
  return { breakdown, records };
}

function retrySkippedResults(task, contactIds, retriedAt = nowIso()) {
  if (!["paused", "completed", "stopped"].includes(String(task?.status || ""))) {
    return { ok: false, blocked_reason: "retry_skipped_task_running", error: "任务运行中，不能重试跳过联系人" };
  }
  const requested = contactIds === undefined
    ? null
    : new Set(Array.isArray(contactIds) ? contactIds.map((id) => String(id).trim()).filter(Boolean) : []);
  if (requested && (!requested.size || requested.size !== contactIds.length)) {
    return { ok: false, blocked_reason: "retry_skipped_selection_invalid", error: "请选择要重试的跳过联系人" };
  }
  const results = Array.isArray(task?.results) ? task.results : [];
  const requestedRows = results.map((result, index) => ({ result, index }))
    .filter(({ result }) => requested ? requested.has(String(result?.id || "")) : Boolean(skipCategory(result?.status)));
  if (requested && requestedRows.length !== requested.size) {
    return { ok: false, blocked_reason: "retry_skipped_selection_invalid", error: "所选联系人不在当前任务中" };
  }
  const blockedReason = requested ? skippedRetryBlockedReason : bulkRetryBlockedReason;
  const selected = [];
  const excludedReasons = {};
  for (const row of requestedRows) {
    const reason = blockedReason(row.result);
    if (!reason) selected.push(row);
    else if (requested) {
      const error = {
        retry_skipped_sent_verified_forbidden: "已核验发送的联系人不能重试",
        retry_skipped_poisoned_forbidden: "该联系人命中过误点止损，当前任务内禁止重试",
        retry_skipped_outcome_unknown_forbidden: "发送结果未知的联系人只能先人工确认，不能直接重试"
      }[reason] || "只能重试明确未发送的跳过联系人";
      return { ok: false, blocked_reason: reason, error };
    } else {
      excludedReasons[reason] = (excludedReasons[reason] || 0) + 1;
    }
  }
  const excludedCount = requestedRows.length - selected.length;
  if (!selected.length) return {
    ok: false,
    blocked_reason: "retry_skipped_empty",
    error: excludedReasons.retry_skipped_identity_unchanged
      ? "剩下的联系人上次是搜不到或认不准，判断方式没变，重试结果也一样，所以没有重新加入；软件更新改进识别后会自动再试。"
      : "当前没有可安全重试的跳过联系人",
    retriedCount: 0,
    excludedCount,
    excludedReasons
  };

  for (const { result } of selected) {
    result.status = "generated";
    result.reason = "已重新加入，等待继续任务";
    result.retry_blocked = false;
    result.send_attempted = false;
    result.awaiting_resolution = false;
    result.identity_recovery_attempts = 0;
    result.pre_send_recovery_attempts = 0;
    result.updated_at = retriedAt;
    delete result.blocked_reason;
    delete result.last_failure_context;
  }
  // A second selection before Start must not leap over the first one, or
  // clear the spacing left by the last send.
  task.current_index = Math.min(task.current_index ?? results.length, selected[0].index);
  task.status = "paused";
  task.phase = "preparing_batch";
  task.pause_reason = "跳过联系人已重新加入，点击继续任务后处理";
  task.completed_at = "";
  alignBatchWindow(task);
  return {
    ok: true,
    task,
    retriedCount: selected.length,
    excludedCount,
    excludedReasons
  };
}

function authorizeTask(task, authorizedAt = nowIso()) {
  const normalized = alignBatchWindow(normalizeTask(task));
  if (normalized.execution_mode === "real_send" && normalized.current_index < normalized.total) {
    normalized.batch_authorization = batchAuthorization(normalized, authorizedAt);
  }
  return normalized;
}

function createTask(script, contacts, startedAt = nowIso(), options = {}) {
  const executionMode = options.executionMode === "real_send" ? "real_send" : "draft_only";
  const classification = executionMode === "real_send"
    ? options.classification || classifyContacts(contacts)
    : { eligible: contacts.filter((contact) => contact?.allowed !== false && touchSearchName(contact)), excluded: [], accountId: "" };
  const allowedContacts = classification.eligible;
  const results = allowedContacts.map((contact, contactIndex) => ({
    id: String(contact.id),
    request_id: crypto.randomUUID(),
    contact_index: contactIndex,
    identity_hash: identityKey(contact),
    name: contactName(contact) || String(contact.name ?? contact.id),
    contact: publicContact(contact),
    status: "pending",
    reason: "",
    message: "",
    ai_attempts: 0,
    outcome_unknown_retry_count: 0,
    outcome_unknown_attempt_keys: [],
    awaiting_resolution: false,
    poisoned: null,
    retry_blocked: false,
    send_attempted: false,
    updated_at: startedAt
  }));

  const task = {
    version: CURRENT_TASK_VERSION,
    snapshot_hash_version: 2,
    id: `touch-${crypto.randomUUID()}`,
    source_build_id: String(options.sourceBuildId || ""),
    previous_build_task: false,
    status: "running",
    execution_mode: executionMode,
    phase: executionMode === "real_send" ? "preparing_batch" : "running_draft",
    script: String(script ?? "").trim(),
    started_at: startedAt,
    updated_at: startedAt,
    completed_at: "",
    current_index: 0,
    total: results.length,
    eligible_total: results.length,
    excluded_total: classification.excluded.length,
    excluded_contacts: classification.excluded,
    user_excluded_ids: classification.excluded.filter((entry) => entry.reason_code === "user_excluded").map((entry) => String(entry.contact?.id || "")),
    wechat_account_id: classification.accountId,
    snapshot_hash: "",
    batch_size: BATCH_SIZE,
    current_batch: 1,
    batch_start_index: 0,
    batch_end_index: Math.min(BATCH_SIZE, results.length),
    batch_authorization: null,
    next_send_not_before: "",
    pause_reason: "",
    results
  };
  task.snapshot_hash = taskSnapshotHash(task);
  if (executionMode === "real_send") task.batch_authorization = batchAuthorization(task, startedAt);
  return task;
}

function emptyTask() {
  return {
    version: CURRENT_TASK_VERSION,
    snapshot_hash_version: 2,
    id: "",
    source_build_id: "",
    previous_build_task: false,
    status: "idle",
    execution_mode: "draft_only",
    phase: "idle",
    script: "",
    started_at: "",
    updated_at: "",
    completed_at: "",
    current_index: 0,
    total: 0,
    eligible_total: 0,
    excluded_total: 0,
    excluded_contacts: [],
    user_excluded_ids: [],
    wechat_account_id: "",
    snapshot_hash: "",
    batch_size: BATCH_SIZE,
    current_batch: 1,
    batch_start_index: 0,
    batch_end_index: 0,
    batch_authorization: null,
    next_send_not_before: "",
    pause_reason: "",
    results: []
  };
}

function corruptTask() {
  return {
    ...emptyTask(),
    status: "blocked",
    pause_reason: "任务文件损坏，且最近有效备份不可恢复；不会自动创建新任务。",
    integrity_error: "task_state_corrupt"
  };
}

function normalizeTask(raw) {
  if (!raw || typeof raw !== "object") return emptyTask();
  const { client_task_id, gateway_task_id, ...withoutGatewayFields } = raw;
  const results = Array.isArray(raw.results) ? raw.results : [];
  const total = Number.isFinite(raw.total) ? raw.total : results.length;
  const currentIndex = Math.max(0, Math.min(Number(raw.current_index ?? 0), total));
  const normalizedResults = results.map((result, index) => {
    // 1.1.18 persisted the explicit retry guard before the send receipt field
    // was added. Preserve that known safe pre-send marker during this local
    // state migration, but do not infer safety from a missing or malformed flag.
    const legacySafeTextResume = result?.send_attempted === undefined
      && result?.retry_blocked === false
      && ["pending", "generated"].includes(result?.status)
      && !Object.prototype.hasOwnProperty.call(result || {}, "message_parts");
    return {
      ...result,
      request_id: result?.request_id || crypto.randomUUID(),
      contact_index: Number.isInteger(result?.contact_index) ? result.contact_index : index,
      ai_attempts: Math.max(0, Number(result?.ai_attempts || 0)),
      outcome_unknown_retry_count: Math.max(0, Number(result?.outcome_unknown_retry_count || 0)),
      outcome_unknown_attempt_keys: Array.isArray(result?.outcome_unknown_attempt_keys) ? result.outcome_unknown_attempt_keys.map(String) : [],
      awaiting_resolution: result?.awaiting_resolution === true,
      poisoned: result?.poisoned && typeof result.poisoned === "object" ? {
        reason_code: String(result.poisoned.reason_code || ""),
        candidate_fingerprint: String(result.poisoned.candidate_fingerprint || ""),
        candidate_mode: String(result.poisoned.candidate_mode || ""),
        recovered: result.poisoned.recovered === true,
        at: String(result.poisoned.at || "")
      } : null,
      send_attempted: result?.send_attempted === false ? false : result?.send_attempted === true ? true : legacySafeTextResume ? false : null
    };
  });
  const rawVersion = Number(raw.version || 1);
  const version = rawVersion >= 3 && rawVersion <= CURRENT_TASK_VERSION ? CURRENT_TASK_VERSION : rawVersion >= 3 ? rawVersion : 2;
  const normalized = {
    ...emptyTask(),
    ...withoutGatewayFields,
    total,
    current_index: currentIndex,
    version,
    snapshot_hash_version: Number(raw.snapshot_hash_version || (rawVersion >= CURRENT_TASK_VERSION ? 2 : 1)),
    execution_mode: version >= 3 && raw.execution_mode === "real_send" ? "real_send" : "draft_only",
    phase: String(raw.phase || (version >= 3 ? "running_draft" : "legacy_draft")),
    batch_size: Number(raw.batch_size) > 0 ? Number(raw.batch_size) : BATCH_SIZE,
    current_batch: Number(raw.current_batch) > 0 ? Number(raw.current_batch) : 1,
    batch_start_index: Math.max(0, Number(raw.batch_start_index || 0)),
    batch_end_index: Math.max(0, Number(raw.batch_end_index || Math.min(BATCH_SIZE, total))),
    excluded_contacts: Array.isArray(raw.excluded_contacts) ? raw.excluded_contacts : [],
    user_excluded_ids: Array.isArray(raw.user_excluded_ids)
      ? raw.user_excluded_ids.map(String)
      : (Array.isArray(raw.excluded_contacts) ? raw.excluded_contacts : []).filter((entry) => entry?.reason_code === "user_excluded").map((entry) => String(entry?.contact?.id || "")),
    results: normalizedResults
  };
  if (normalized.phase === "awaiting_batch_continue") {
    normalized.phase = "paused";
    alignBatchWindow(normalized);
  } else if (normalized.current_index < normalized.total && normalized.current_index >= normalized.batch_end_index) {
    alignBatchWindow(normalized);
  }
  if (rawVersion > CURRENT_TASK_VERSION) {
    normalized.status = "blocked";
    normalized.phase = "paused";
    normalized.batch_authorization = null;
    normalized.pause_reason = "任务版本高于当前程序支持范围，已阻断执行";
    normalized.integrity_error = "unsupported_task_version";
  }
  return normalized;
}

function readExecutionState(baseDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(baseDir, "state.json"), "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return {};
  }
}

function recipientPartsDirectory(taskDir, requestId) {
  return path.join(taskDir, "message-parts", crypto.createHash("sha256").update(requestId).digest("hex"));
}

function imageReceiptBinding(attemptId, imageId) {
  return crypto.createHash("sha256").update(JSON.stringify([attemptId, imageId])).digest("hex");
}

function textAttemptKey(attemptId, contactId, message) {
  return crypto.createHash("sha256").update(`${attemptId}\n${contactId}\n${message.trim()}`).digest("hex");
}

function partSignature(part) {
  return crypto.createHash("sha256").update(JSON.stringify(part)).digest("hex");
}

function matchesCurrentContact(task, state) {
  const context = state?.task_context;
  return context?.task_id === task.id && Number(context.current_index) === task.current_index
    && String(context.contact_id) === task.results[task.current_index]?.id;
}

function confirmedNoTextClick(state, contactId, message) {
  return state.real_send_status === "not_sent" && state.last_result === "send_not_attempted"
    && state.real_send_clicked === false && !state.real_send_attempt_key
    && state.selected_customer?.id === contactId && Boolean(message)
    && String(state.message_draft || "").trim() === message.trim();
}

// A worker writes its own receipt before notifying the sequence. A crash
// between those writes must neither lose an unattempted part nor replay a click.
function reconcilePartReceipts(baseDir, task, row, parts) {
  if (!parts?.length || parts.length !== row.message_parts.length
    || parts.some((part, i) => part.kind !== row.message_parts[i]?.kind || partSignature(part) !== row.message_parts[i].signature)) return;
  const dir = recipientPartsDirectory(baseDir, row.request_id);
  for (const [i, saved] of row.message_parts.entries()) {
    const part = parts[i];
    if (!partMayHaveSent(saved) && saved.status !== "preparing") continue;
    const attemptId = `${row.request_id}:${i}`;
    const partDir = path.join(dir, String(i));
    let receipt;
    if (part.kind === "image") {
      try {
        const image = JSON.parse(fs.readFileSync(path.join(partDir, "image-send.json"), "utf8"));
        if (image.binding === imageReceiptBinding(attemptId, part.imageId)) receipt = image.status;
      } catch { /* Keep the checkpoint when the worker receipt is missing or incomplete. */ }
    } else {
      const state = readExecutionState(partDir);
      if (!matchesCurrentContact(task, state)) continue;
      const key = textAttemptKey(attemptId, row.id, part.message);
      if (state.real_send_attempt_key === key) receipt = state.real_send_attempts?.[key];
      else if (confirmedNoTextClick(state, row.id, part.message)) receipt = "not_attempted";
    }
    if (receipt === "sent_verified" || (receipt === "not_attempted" && ["prepared", "preparing"].includes(saved.status))) {
      saved.status = receipt;
    } else if (saved.status === "preparing" && isUncertainDeliveryState(receipt)) {
      saved.status = "outcome_unknown";
    }
  }
  if (row.message_parts.every(part => part.status === "sent_verified")) {
    const uncertain = row.needs_internal_review || row.message_parts.some(part => part.manual_resolution === "sent" && !part.db_confirmed);
    row.status = uncertain ? "outcome_unknown" : "sent_verified";
    row.retry_blocked = true;
    row.send_attempted = uncertain ? null : true;
    row.updated_at = nowIso();
  }
}

function reconcileRealSendAttempt(task, executionState) {
  if (task.version < 3 || task.execution_mode !== "real_send") return task;
  const current = task.results[task.current_index];
  if (!current || !matchesCurrentContact(task, executionState)) return task;
  if (current.status === "prepared" && confirmedNoTextClick(executionState, current.id, current.message)) {
    current.status = "generated";
    current.send_attempted = false;
    current.retry_blocked = false;
    return task;
  }
  // Selecting a contact resets the status to not_sent, and only a send attempt
  // for that selection (which first writes its own key) moves it on. Older
  // builds kept the previous contact's key across selection, so without an
  // attempt status the ledger entry belongs to someone else.
  if (!["prepared", "clicked", "outcome_unknown", "sent_verified"].includes(String(executionState.real_send_status || ""))) return task;
  const key = String(executionState.real_send_attempt_key || current.attempt_key || "");
  const attemptStatus = String((key && executionState.real_send_attempts?.[key]) || executionState.real_send_status || "");
  if (attemptStatus === "sent_verified") {
    // The standalone sender uses the task id. Workflow sends use a per-row
    // request id. Neither can certify a different message or an older attempt.
    if (current.message && ((current.attempt_key && current.attempt_key !== key)
      || (key !== textAttemptKey(current.request_id, current.id, current.message)
        && key !== textAttemptKey(task.id, current.id, current.message)))) {
      task.status = "paused";
      task.integrity_error = "task_state_corrupt";
      task.pause_reason = "发送回执与本次消息不一致，已暂停任务，请先核对微信记录。";
      return task;
    }
    current.status = "sent_verified";
    current.reason = "崩溃恢复时已与发送账本核对成功";
    current.attempt_key = key;
    current.retry_blocked = true;
    current.updated_at = nowIso();
    task.current_index += 1;
    task.next_send_not_before ||= new Date(Date.now() + sendDelayMs()).toISOString();
    if (task.current_index >= task.total) {
      task.status = "completed";
      task.phase = "completed";
      task.completed_at = task.completed_at || nowIso();
      task.pause_reason = "";
    } else if (task.current_index >= task.batch_end_index) {
      alignBatchWindow(task);
      task.phase = "preparing_batch";
    }
    return task;
  }
  if (["prepared", "clicked", "outcome_unknown"].includes(attemptStatus)) {
    current.status = attemptStatus;
    current.reason = attemptStatus === "outcome_unknown" ? "发送结果无法确认，等待恢复后再次核验" : "检测到可能已经执行发送点击，已永久阻断自动重试";
    current.attempt_key = key;
    if (attemptStatus === "outcome_unknown" && key && !current.outcome_unknown_attempt_keys.includes(key)) current.outcome_unknown_attempt_keys.push(key);
    current.awaiting_resolution = attemptStatus === "outcome_unknown" && current.outcome_unknown_retry_count >= 1;
    current.retry_blocked = attemptStatus !== "outcome_unknown" || current.awaiting_resolution;
    current.updated_at = nowIso();
    task.status = "paused";
    task.phase = current.awaiting_resolution ? "awaiting_unknown_resolution" : "paused";
    task.pause_reason = current.awaiting_resolution ? "补发后仍无法确认，请人工选择处理结果" : current.reason;
  }
  return task;
}

const TASK_READ_CACHE_MAX = 8;
const TASK_READ_CACHE_MIN_BYTES = 65536;
const taskReadCache = new Map();
const pendingBackupWrites = new Map();

function scheduleAsyncBackupWrite(backupFile, content) {
  const key = path.resolve(backupFile);
  let entry = pendingBackupWrites.get(key);
  if (!entry) {
    entry = { inFlight: null, pendingContent: null, revision: 0 };
    pendingBackupWrites.set(key, entry);
  }
  entry.pendingContent = content;
  if (entry.inFlight) return;
  const pump = async () => {
    while (entry.pendingContent !== null) {
      const nextContent = entry.pendingContent;
      const revision = entry.revision;
      entry.pendingContent = null;
      const tmp = `${backupFile}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
      try {
        await fs.promises.writeFile(tmp, nextContent, "utf8");
        // A synchronous pre-click/receipt checkpoint may have superseded this write.
        // Commit without yielding between the check and the atomic rename.
        if (entry.revision === revision) fs.renameSync(tmp, backupFile);
        else await fs.promises.unlink(tmp);
      } catch {
        try { await fs.promises.unlink(tmp); } catch {}
      }
    }
    entry.inFlight = null;
    if (entry.pendingContent === null) pendingBackupWrites.delete(key);
  };
  entry.inFlight = pump();
}

function inconsistentDelivery(row) {
  const parts = row.message_parts;
  if (row.message_part_count !== undefined && row.message_part_count !== parts?.length) return true;
  if (parts !== undefined && (!Array.isArray(parts) || !parts.length || parts.some(part => !part?.status))) return true;
  // The standalone text sender keeps a one-item frozen draft, not a sequence.
  if (row.status === "sent_verified" && parts?.length > 1 && parts.some(part => part.status !== "sent_verified")) return true;
  return (row.status === "pending" || row.status === "generated")
    && (row.verified_at || row.db_confirmed || ((row.send_attempted === true || row.needs_internal_review)
      && !parts?.some(part => part.status === "sent_verified")));
}

function readTaskFile(file) {
  const resolvedFile = path.resolve(file);
  const stat = fs.statSync(resolvedFile);
  if (stat.size > TASK_READ_CACHE_MIN_BYTES) {
    const cached = taskReadCache.get(resolvedFile);
    if (cached && cached.ino === stat.ino && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      taskReadCache.delete(resolvedFile);
      taskReadCache.set(resolvedFile, cached);
      return structuredClone(cached.task);
    }
  }
  const task = normalizeTask(JSON.parse(fs.readFileSync(resolvedFile, "utf8").replace(/^\uFEFF/, "")));
  if (!task.integrity_error && task.execution_mode === "real_send" && task.results.some(inconsistentDelivery)) {
    task.status = "blocked";
    task.phase = "paused";
    task.pause_reason = "消息分段与发送记录不一致，已暂停任务，请先核对微信记录。";
    task.integrity_error = "task_state_corrupt";
  }
  if (!task.integrity_error && task.version >= 3 && task.execution_mode === "real_send" && task.snapshot_hash && taskSnapshotHash(task) !== task.snapshot_hash) {
    task.status = "blocked";
    task.phase = "paused";
    task.pause_reason = "任务联系人冻结快照校验失败，已阻断执行";
    task.integrity_error = "task_snapshot_changed";
  }
  if (stat.size > TASK_READ_CACHE_MIN_BYTES) {
    if (taskReadCache.has(resolvedFile)) taskReadCache.delete(resolvedFile);
    else if (taskReadCache.size >= TASK_READ_CACHE_MAX) taskReadCache.delete(taskReadCache.keys().next().value);
    taskReadCache.set(resolvedFile, { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, task: structuredClone(task) });
  }
  return task;
}

function writeFileAtomically(file, content, { sync = true } = {}) {
  const temporary = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  const handle = fs.openSync(temporary, "w");
  try {
    fs.writeFileSync(handle, content, "utf8");
    if (sync !== false) fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  let lastError;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(temporary, file);
      return;
    } catch (error) {
      lastError = error;
      if (!["EBUSY", "EPERM", "EACCES"].includes(String(error?.code)) || attempt === 5) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
  try {
    fs.unlinkSync(temporary);
  } catch {}
  throw lastError;
}

function loadTaskState(baseDir = __dirname) {
  const file = taskPath(baseDir);
  if (!fs.existsSync(file)) return emptyTask();
  try {
    return readTaskFile(file);
  } catch {
    try {
      const restored = {
        ...readTaskFile(taskBackupPath(baseDir)),
        status: "paused",
        pause_reason: "任务文件已损坏，已从最近有效备份恢复；请确认后继续。",
        recovery_notice: "restored_from_backup"
      };
      return saveTaskState(baseDir, restored);
    } catch {
      return corruptTask();
    }
  }
}

function readTaskState(baseDir = __dirname) {
  try {
    return readTaskFile(taskPath(baseDir));
  } catch {
    return null;
  }
}

const partMayHaveSent = (part) => isUncertainDeliveryState(part?.status);

function saveTaskState(baseDir = __dirname, task, { checkpoint = false } = {}) {
  const nextTask = normalizeTask({ ...task, updated_at: nowIso() });
  fs.mkdirSync(baseDir, { recursive: true });
  const content = JSON.stringify(nextTask);
  const file = taskPath(baseDir);
  const backupFile = taskBackupPath(baseDir);
  taskReadCache.delete(path.resolve(file));
  taskReadCache.delete(path.resolve(backupFile));
  // During a sequence the row stays "preparing" even when a part has reached
  // the click barrier. The backup must cross that same barrier before any tap.
  const current = nextTask.results[nextTask.current_index];
  const isLargeRunningStep = !checkpoint && nextTask.results.length > 200
    && nextTask.status === "running"
    && current?.status !== "sent_verified"
    && !isUncertainDeliveryState(current?.status)
    && !(Array.isArray(current?.message_parts) && current.message_parts.some(partMayHaveSent));
  writeFileAtomically(file, content, { sync: !isLargeRunningStep });
  if (!isLargeRunningStep || !fs.existsSync(backupFile)) {
    const entry = pendingBackupWrites.get(path.resolve(backupFile));
    if (entry) {
      entry.revision += 1;
      entry.pendingContent = null;
    }
    writeFileAtomically(backupFile, content, { sync: false });
  } else {
    scheduleAsyncBackupWrite(backupFile, content);
  }
  return nextTask;
}

function recoverInterruptedTask(baseDir = __dirname, parts) {
  const task = loadTaskState(baseDir);
  if (task.integrity_error) return task;
  if (task.status === "completed" || task.status === "stopped") return task;
  if (task.version >= 3 && task.execution_mode === "real_send") {
    const beforeIndex = task.current_index;
    const row = task.results[beforeIndex];
    if (Array.isArray(row?.message_parts)) reconcilePartReceipts(baseDir, task, row, parts);
    else reconcileRealSendAttempt(task, readExecutionState(baseDir));
    if (task.integrity_error) return task;
    const unresolved = task.results[task.current_index];
    // Interrupted while searching, opening or typing ("preparing", set until the executor writes
    // "prepared" just before the click): nothing was sent, so the contact is simply tried again.
    // A part that reached "prepared"/"clicked" stays ambiguous and goes through the rules below.
    if (unresolved?.status === "preparing") {
      for (const part of Array.isArray(unresolved.message_parts) ? unresolved.message_parts : []) {
        if (part?.status === "preparing") part.status = "pending";
      }
      const reachedSender = Array.isArray(unresolved.message_parts) && unresolved.message_parts.some(partMayHaveSent);
      if (reachedSender) unresolved.status = "sending";
      else {
        unresolved.status = "generated";
        unresolved.retry_blocked = false;
        unresolved.send_attempted = false;
        unresolved.crash_recovered_from = "preparing";
        unresolved.updated_at = nowIso();
      }
    }
    if (["sending", "prepared", "clicked"].includes(unresolved?.status)) {
      const interruptedStatus = unresolved.status;
      const interruptedParts = Array.isArray(unresolved.message_parts)
        ? unresolved.message_parts.filter(partMayHaveSent)
        : null;
      // A multipart sequence whose parts are all still pending has not reached a
      // sender and can resume safely. Otherwise the persisted pre-send marker is
      // ambiguous after a crash and must be resolved by the user, never retried.
      if (interruptedParts === null || interruptedParts.length === 1) {
        unresolved.crash_recovered_from = interruptedStatus;
        if (interruptedParts?.length === 1) {
          interruptedParts[0].crash_recovered_from = interruptedParts[0].status;
          interruptedParts[0].status = "outcome_unknown";
        }
        unresolved.status = "outcome_unknown";
        unresolved.outcome_unknown_retry_count = Math.max(1, unresolved.outcome_unknown_retry_count);
        unresolved.awaiting_resolution = true;
        unresolved.retry_blocked = true;
        unresolved.send_attempted = null;
        unresolved.reason = "程序中断时发送可能已经开始，请核对微信并选择处理结果";
      }
    }
    if (unresolved && ["prepared", "clicked", "outcome_unknown"].includes(unresolved.status)) {
      const canRetryUnknown = unresolved.status === "outcome_unknown" && unresolved.outcome_unknown_retry_count < 1;
      unresolved.awaiting_resolution = unresolved.status === "outcome_unknown" && !canRetryUnknown;
      unresolved.retry_blocked = !canRetryUnknown;
      unresolved.reason = unresolved.reason || (canRetryUnknown ? "发送结果无法确认，继续任务时会再次核验" : "检测到可能已经执行发送点击，已永久阻断自动重试");
      task.status = "paused";
      task.phase = unresolved.awaiting_resolution ? "awaiting_unknown_resolution" : "paused";
      task.pause_reason = unresolved.awaiting_resolution
        ? (unresolved.reason || "发送结果无法确认，请人工选择处理结果")
        : unresolved.reason;
      return saveTaskState(baseDir, task);
    }
    if (task.status === "completed" || task.results[task.current_index]?.retry_blocked) return saveTaskState(baseDir, task);
    if (task.status !== "running") {
      if (task.current_index !== beforeIndex) return saveTaskState(baseDir, task);
      return task;
    }
  } else if (task.status !== "running") {
    return task;
  }
  if (task.current_index >= task.total) {
    task.status = "completed";
    task.completed_at = task.completed_at || nowIso();
    task.pause_reason = "";
    return saveTaskState(baseDir, task);
  }

  task.status = "paused";
  task.pause_reason = "上次任务未完成，点击启动程序继续";
  const current = task.results[task.current_index];
  if (current?.status === "processing" || current?.status === "sending") {
    current.status = task.execution_mode === "real_send" && current.message ? "generated" : "pending";
    current.reason = "";
  }
  return saveTaskState(baseDir, task);
}

function authorizeNextBatch(task, authorizedAt = nowIso()) {
  const normalized = authorizeTask(task, authorizedAt);
  if (normalized.execution_mode !== "real_send" || normalized.current_index >= normalized.total) return normalized;
  normalized.status = "running";
  normalized.phase = "preparing_batch";
  normalized.pause_reason = "";
  return normalized;
}

function sendDelayMs() {
  return 5000;
}

function currentResult(task) {
  return task.results[task.current_index] ?? null;
}

function activeResultIndex(task) {
  const processingIndex = task.results.findIndex((result) => result?.status === "processing");
  return processingIndex >= 0 ? processingIndex : task.current_index;
}

function resultAt(task, index) {
  return task.results[index] ?? null;
}

function publicTaskState(task, options = {}) {
  const normalized = normalizeTask(task);
  const skipped = skippedTaskSummary(normalized);
  const displayIndex = activeResultIndex(normalized);
  const current = resultAt(normalized, displayIndex);
  const next = resultAt(normalized, displayIndex + 1);
  const includeResults = options.includeResults !== false;
  return {
    ok: true,
    task: {
      id: normalized.id,
      source_build_id: normalized.source_build_id,
      previous_build_task: normalized.previous_build_task === true,
      status: normalized.status,
      script: normalized.script,
      started_at: normalized.started_at,
      updated_at: normalized.updated_at,
      completed_at: normalized.completed_at,
      version: normalized.version,
      execution_mode: normalized.execution_mode,
      phase: normalized.phase,
      current_index: normalized.current_index,
      total: normalized.total,
      eligible_total: normalized.eligible_total,
      excluded_total: normalized.excluded_total,
      excluded_contacts: normalized.excluded_contacts,
      user_excluded_ids: normalized.user_excluded_ids,
      wechat_account_id: normalized.wechat_account_id,
      snapshot_hash: normalized.snapshot_hash,
      batch_size: normalized.batch_size,
      current_batch: normalized.current_batch,
      batch_start_index: normalized.batch_start_index,
      batch_end_index: normalized.batch_end_index,
      next_send_not_before: normalized.next_send_not_before,
      pause_reason: normalized.pause_reason,
      integrity_error: normalized.integrity_error || "",
      recovery_notice: normalized.recovery_notice || "",
      sent_verified_count: normalized.results.filter((result) => result?.status === "sent_verified").length,
      skipped_breakdown: skipped.breakdown,
      skipped_records: skipped.records,
      current_contact: current?.contact ?? null,
      next_contact: next?.contact ?? null,
      current_result: current ?? null,
      ...(includeResults ? { results: normalized.results } : {})
    }
  };
}

function markPreviousBuildTask(task, currentBuildId) {
  const normalized = normalizeTask(task);
  const buildId = String(currentBuildId || "").trim();
  const terminal = ["idle", "completed", "stopped"].includes(normalized.status) || normalized.current_index >= normalized.total;
  if (!buildId || terminal || normalized.source_build_id === buildId || normalized.previous_build_task === true) {
    return { changed: false, task: normalized };
  }
  normalized.status = "paused";
  normalized.phase = "paused";
  normalized.previous_build_task = true;
  normalized.batch_authorization = null;
  normalized.pause_reason = `检测到上一版本未完成的触达任务，已停在 ${normalized.current_index}/${normalized.total}。点击继续任务后将沿用原冻结名单和发送进度，不会从头重建。`;
  normalized.updated_at = nowIso();
  return { changed: true, task: normalized };
}

function hasUnfinishedPausedTask(task) {
  const normalized = normalizeTask(task);
  const current = normalized.results[normalized.current_index];
  const unknownNeedsResolution = current?.status === "outcome_unknown" && (current?.awaiting_resolution || current?.outcome_unknown_retry_count >= 1);
  if (current?.status === "prepared" || current?.status === "clicked" || unknownNeedsResolution || (current?.retry_blocked && current?.status !== "outcome_unknown")) return false;
  return (
    !normalized.integrity_error &&
    normalized.status === "paused" &&
    normalized.current_index < normalized.total &&
    normalized.results.some((result) => ["pending", "processing", "blocked", "generated", "sending", "ai_failed", "ai_failed_skipped", "outcome_unknown"].includes(result.status))
  );
}

function cleanupTaskCache(baseDir = __dirname, nowMs = Date.now()) {
  let logTrimmed = false;
  let taskDeleted = false;
  const logFile = runLogPath(baseDir);
  try {
    const stat = fs.statSync(logFile);
    if (stat.size > MAX_RUN_LOG_BYTES) {
      const lines = fs.readFileSync(logFile, "utf8").trimEnd().split(/\r?\n/).slice(-MAX_RUN_LOG_LINES);
      fs.writeFileSync(logFile, `${lines.join("\n")}\n`, "utf8");
      logTrimmed = true;
    }
  } catch {}

  try {
    const task = loadTaskState(baseDir);
    const updatedAt = Date.parse(task.updated_at || task.completed_at || "");
    const stale = Number.isFinite(updatedAt) && nowMs - updatedAt > STALE_TASK_MS;
    if (stale && (task.status === "completed" || task.status === "stopped")) {
      fs.rmSync(taskPath(baseDir), { force: true });
      taskDeleted = true;
    }
  } catch {}

  return { logTrimmed, taskDeleted };
}

module.exports = {
  BATCH_SIZE,
  IDENTITY_LOGIC_VERSION,
  identityLogicVersion,
  CURRENT_TASK_VERSION,
  TASK_FILE,
  TASK_BACKUP_FILE,
  authorizeNextBatch,
  authorizeTask,
  classifyContacts,
  contactIdentityError,
  contactName,
  cleanupTaskCache,
  createTask,
  emptyTask,
  fillTouchTemplate,
  hasUnfinishedPausedTask,
  isBatchAuthorized,
  loadTaskState,
  readTaskState,
  markPreviousBuildTask,
  skippedRetryBlockedReason,
  identityKey,
  publicContact,
  publicTaskState,
  poisonedSearchCandidate,
  recordSkippedResult,
  recoverInterruptedTask,
  reconcileRealSendAttempt,
  recipientPartsDirectory,
  imageReceiptBinding,
  textAttemptKey,
  partSignature,
  retrySkippedResults,
  saveTaskState,
  sendDelayMs,
  skippedTaskSummary,
  taskSnapshotHash,
  taskBackupPath,
  taskPath,
  touchSearchName
};
