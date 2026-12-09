"use strict";

const { randomUUID } = require("node:crypto");
const {
  poisonedSearchCandidate,
  recordSkippedResult
} = require("../../rpa/active_touch/touch_task_state.cjs");
const { TOUCH_RECOVERY_CONSTANTS } = require("../shared/wechat-module-state.cjs");

const WORKFLOW_IDENTITY_SKIP_REASONS = new Set([
  "contact_unavailable",
  "wechat_search_network_lookup_misclick",
  "exact_search_result_not_found",
  "search_result_identity_unverified",
  "search_result_not_opened",
  "customer_conversation_not_found"
]);

const IPC_IDENTITY_SKIP_REASONS = new Set([
  ...WORKFLOW_IDENTITY_SKIP_REASONS,
  "customer_not_allowed",
  "contact_snapshot_changed",
  "contact_disabled",
  "contact_identity_missing",
  "wechat_id_missing",
  "wechat_account_identity_missing",
  "contact_name_not_unique",
  "contact_identity_not_unique"
]);

const ENVIRONMENT_SKIP_MESSAGE = "运行环境持续不可用，消息未发送；等待十分钟后已加入可重试名单";
const ENVIRONMENT_WAIT_MESSAGE = "运行环境暂不可用，消息尚未发送，等待恢复";

function resultReasonCode(result) {
  return String(result?.blocked_reason || result?.state?.blocked_reason || "");
}

function identitySkipReason(result, reasonSet = WORKFLOW_IDENTITY_SKIP_REASONS) {
  const code = resultReasonCode(result);
  if (
    code === "wechat_search_network_lookup_misclick"
    && result?.landing_recovered !== true
    && result?.state?.landing_recovered !== true
  ) {
    return "";
  }
  return reasonSet.has(code) ? code : "";
}

function poisonSearchCandidateOnMisclick(row, result, atIso, requireIdentitySkip = true) {
  const code = requireIdentitySkip ? identitySkipReason(result, IPC_IDENTITY_SKIP_REASONS) : resultReasonCode(result);
  if (code !== "wechat_search_network_lookup_misclick") return false;
  row.poisoned = poisonedSearchCandidate(result, atIso);
  return true;
}

function taskCommandArgs(taskId, contactId, currentIndex) {
  return ["--task-id", taskId, "--contact-id", contactId, "--current-index", String(currentIndex)];
}

function formatPassportTaskId(taskId, index) {
  return `${taskId || "touch-task"}-${Math.max(0, Number(index) || 0)}`;
}

function mapPassportBillItems(taskId, results, attachmentsMap = null) {
  return (results || []).map((result, index) => {
    const contactPassportId = formatPassportTaskId(taskId, result?.contact_index ?? index);
    return {
      taskId: contactPassportId,
      status: result?.status,
      reasonCode: result?.skip_record?.reasonCode || result?.blocked_reason || result?.ai_error_code || "",
      ruleId: result?.skip_record?.ruleId || result?.search_evidence?.rule_id || result?.rule_id || "",
      ...(attachmentsMap ? { attachments: attachmentsMap.get(contactPassportId) || [] } : {})
    };
  });
}

function evaluateEnvironmentRecovery({
  result,
  nowMs = Date.now(),
  nowIso = new Date(nowMs).toISOString(),
  maxMs = TOUCH_RECOVERY_CONSTANTS.ENVIRONMENT_RECOVERY_MAX_MS,
  waitMs = TOUCH_RECOVERY_CONSTANTS.ENVIRONMENT_RECOVERY_WAIT_MS
}) {
  let startedAt = Date.parse(result.environment_recovery_started_at);
  if (!Number.isFinite(startedAt)) {
    result.environment_recovery_started_at = nowIso;
    startedAt = nowMs;
  }
  const elapsedMs = Math.max(0, nowMs - startedAt);
  if (elapsedMs >= maxMs) {
    return {
      action: "skip",
      elapsedMs,
      waitMs: 0,
      reason: ENVIRONMENT_SKIP_MESSAGE
    };
  }
  return {
    action: "wait",
    elapsedMs,
    waitMs: Math.min(waitMs, maxMs - elapsedMs),
    reason: ENVIRONMENT_WAIT_MESSAGE
  };
}

function evaluatePreSendRecovery({
  result,
  priorAttempts = 0,
  maxAttempts = TOUCH_RECOVERY_CONSTANTS.PRE_SEND_RECOVERY_ATTEMPTS,
  delaysMs = TOUCH_RECOVERY_CONSTANTS.PRE_SEND_RECOVERY_DELAYS_MS
}) {
  delete result.environment_recovery_started_at;
  const attempts = Math.max(priorAttempts, Math.max(0, Number(result.pre_send_recovery_attempts) || 0)) + 1;
  result.pre_send_recovery_attempts = attempts;
  if (attempts <= maxAttempts) {
    return {
      action: "retry",
      attempts,
      delayMs: delaysMs[attempts - 1]
    };
  }
  return {
    action: "skip",
    attempts,
    delayMs: 0
  };
}

function applyManualUnknownResolution({
  current,
  task,
  index,
  resolution,
  resolutionId = randomUUID(),
  resolvedAt,
  reasonText,
  sendDelayMsValue,
  multipart = false,
  unknown = null,
  resolvePart = null
}) {
  const priorRequestId = String(current.request_id || "");
  const history = Array.isArray(current.manual_resolution_history) ? current.manual_resolution_history : [];
  current.manual_resolution_history = [
    ...history,
    {
      resolution,
      resolution_id: resolutionId,
      resolved_at: resolvedAt,
      previous_request_id: priorRequestId,
      previous_attempt_key: String(current.attempt_key || ""),
      ...(unknown ? { previous_attempt_id: `${priorRequestId}:${unknown.index}` } : { previous_attempt_id: String(current.attempt_key || priorRequestId) }),
      previous_status: "outcome_unknown",
      ...(unknown ? { part_index: unknown.index, part_kind: String(unknown.part.kind || "") } : {})
    }
  ];
  current.manual_resolution = resolution;
  current.awaiting_resolution = false;
  current.updated_at = resolvedAt;
  if (reasonText) current.reason = reasonText;

  let advance = resolution === "skip";
  if (resolution === "skip") {
    current.status = "outcome_unknown_skipped";
    current.retry_blocked = true;
    current.send_attempted = null;
    if (current.message_parts?.some((part) => part.status === "sent_verified")) {
      current.reason = "部分内容已发送，后续发送结果未知；请核对微信，勿重复发送";
    }
    recordSkippedResult(current, index, {
      reasonCode: "outcome_unknown",
      blockedReason: current.reason,
      at: current.updated_at,
      traceId: current.last_trace_id
    });
  } else if (multipart && typeof resolvePart === "function") {
    const resolved = resolvePart(current, resolution, resolvedAt);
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
    current.request_id = randomUUID();
    current.attempt_key = "";
    current.manual_resolution_history.at(-1).next_request_id = current.request_id;
    current.manual_resolution_history.at(-1).next_attempt_id = unknown ? `${current.request_id}:${unknown.index}` : current.request_id;
  }
  if (advance && resolution === "sent" && Number.isFinite(sendDelayMsValue)) {
    task.next_send_not_before = new Date(Date.parse(resolvedAt) + sendDelayMsValue).toISOString();
  }
  return { advance, resolutionId };
}

module.exports = {
  ENVIRONMENT_SKIP_MESSAGE,
  ENVIRONMENT_WAIT_MESSAGE,
  IPC_IDENTITY_SKIP_REASONS,
  WORKFLOW_IDENTITY_SKIP_REASONS,
  applyManualUnknownResolution,
  evaluateEnvironmentRecovery,
  evaluatePreSendRecovery,
  formatPassportTaskId,
  identitySkipReason,
  mapPassportBillItems,
  poisonSearchCandidateOnMisclick,
  resultReasonCode,
  taskCommandArgs
};
