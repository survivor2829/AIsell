"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { fillRespectfulTemplate, validateTouchMessage } = require("./ai-draft.cjs");
const { normalizeTouchLink, normalizeTouchFavorite } = require("./touch-media.cjs");
const { canContinueTouchResult, clearMessageSequence, unknownMessagePart, resolveUnknownMessagePart } = require("./touch-message-sequence.cjs");
const { UNCERTAIN_SEND_STATES } = require("../shared/wechat-module-state.cjs");
const {
  authorizeTask,
  loadTaskState,
  recordSkippedResult,
  retrySkippedResults,
  saveTaskState,
  sendDelayMs,
  skippedRetryBlockedReason,
  skippedTaskSummary,
  taskSnapshotHash
} = require("../../rpa/active_touch/touch_task_state.cjs");
const {
  COMPLETED_ROW_STATES,
  completedTouchCount,
  MANUAL_RESOLUTION_REASONS,
  resumableFreshEdit,
  setTouchTaskStatus,
  verifiedPart,
  verifiedTouchProgress,
  workflowSignature
} = require("./touch-workflow-policy.cjs");
const { applyManualUnknownResolution } = require("./touch-task-shared.cjs");

function createTouchWorkflowOps({
  options,
  now,
  workflowDirectory,
  readWorkflowTask,
  loadWorkflowTask,
  isActiveStep
}) {
  function canRetryWorkflowTask(record, payload) {
    const task = loadWorkflowTask(record.id, record.progress, payload);
    const current = task.results[task.current_index];
    const media = current?.delivery_media || payload;
    const multipart = media ? (Array.isArray(media.imageIds) && media.imageIds.length > 0 || Boolean(media.link)) : undefined;
    const resumableStatus = task.status === "paused"
      || (record?.status === "cancelled" && task.status === "running" && task.current_index < task.total);
    return !task.integrity_error && resumableStatus && (!current?.poisoned || COMPLETED_ROW_STATES.has(current.status))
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
    const task = loadWorkflowTask(id, record?.progress);
    if (task.manual_resolution_pending?.resolutionId === resolutionId) return task.manual_resolution_pending;
    const current = task.results?.[task.current_index];
    if (task.integrity_error) throw new Error("触达任务进度校验失败，暂不能处理。");
    if (task.status !== "paused" || current?.status !== "outcome_unknown") throw new Error("这项任务没有待确认的发送结果。");
    const unknown = unknownMessagePart(current);
    const multipart = Array.isArray(current.message_parts);
    if (multipart && !unknown) throw new Error("不确定的消息段记录不完整，无法安全处理。");

    const resolvedAt = now().toISOString();
    delete task.identity_skip_streak;
    delete task.pre_send_skip_streak;
    current.manual_resolved_at = resolvedAt;

    const { advance } = applyManualUnknownResolution({
      current,
      task,
      index: task.current_index,
      resolution,
      resolutionId,
      resolvedAt,
      reasonText: MANUAL_RESOLUTION_REASONS[resolution],
      sendDelayMsValue: undefined,
      multipart,
      unknown,
      resolvePart: resolveUnknownMessagePart
    });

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
      progress: { done: completedTouchCount(task.results), total: task.total, ...verifiedTouchProgress(task.results) },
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

  function updateWorkflowTask(id, payload = {}, previousPayload = payload, queueProgress) {
    if (isActiveStep()) throw new Error("正在暂停触达，请等待当前操作结束后再保存。");
    const taskId = String(id || "").trim();
    const taskDir = workflowDirectory(taskId);
    const bindingFile = path.join(taskDir, "workflow-binding.json");
    if (!taskId || !fs.existsSync(bindingFile)) throw new Error("触达任务尚未建立可编辑的执行记录，请先暂停后重试。");
    let task = loadWorkflowTask(taskId, queueProgress, previousPayload);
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
    const favorite = normalizeTouchFavorite(payload.favorite);
    const binding = JSON.parse(fs.readFileSync(bindingFile, "utf8"));
    if (binding.taskId !== taskId || binding.signature !== workflowSignature(previousPayload)) {
      throw new Error("触达任务内容与执行记录不一致，请重新打开任务后再编辑。");
    }
    for (const [index, result] of task.results.entries()) {
      // A retry can revisit a skipped row behind the cursor. Seal its old
      // receipts before replacing the task's media, even on the first edit.
      const finished = index < task.current_index || COMPLETED_ROW_STATES.has(result?.status);
      if (finished && (skippedRetryBlockedReason(result) || !result.message_parts?.some(verifiedPart))) continue;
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
      clearMessageSequence(result);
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
    writeJsonAtomic(bindingFile, { taskId, signature: workflowSignature({ script, contacts: task.results.map((result) => result.contact), imageIds, link, favorite, aiPolish }), copyMode: aiPolish ? "polish" : "original" });
    return { script, aiPolish, ...(imageIds.length || link || favorite ? { imageIds, link, ...(favorite ? { favorite } : {}) } : {}), contacts: task.results.map((result) => result.contact), preparedAt: now().toISOString() };
  }

  function hasStartedWorkflowTask(id) {
    const taskDir = workflowDirectory(String(id || "").trim());
    return fs.existsSync(path.join(taskDir, "touch_task.json"));
  }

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
    const started = fs.existsSync(path.join(taskDir, "touch_task.json"));
    const task = started ? readWorkflowTask(id) : null;
    if (started && (!task || task.integrity_error)) return null;
    const summary = task ? skippedTaskSummary(task) : { breakdown: {}, records: [] };
    // Pausing clears live execution details. Count confirmed parts of this
    // contact only. The queue's protected count also includes uncertain sends.
    const current = task?.results[task.current_index];
    const parts = current?.status === "generated" && !current.needs_internal_review && canContinueTouchResult(current, true)
      ? current.message_parts : [];
    const verified = parts.filter(verifiedPart).length;
    const unreachableSummary = { blocked: [], deleted: [] };
    for (const row of summary.records) {
      if (row.unreachable_kind) unreachableSummary[row.unreachable_kind].push({ name: String(row.displayName || ""), found: "this_task" });
    }
    for (const entry of Array.isArray(record?.payload?.excluded) ? record.payload.excluded : []) {
      const kind = entry?.reason_code === "recipient_blocked_before" ? "blocked" : entry?.reason_code === "recipient_deleted_before" ? "deleted" : "";
      if (kind) unreachableSummary[kind].push({ name: String(entry.contact?.remark || entry.contact?.name || ""), found: "earlier" });
    }
    if (!task && !unreachableSummary.blocked.length && !unreachableSummary.deleted.length) return null;
    return {
      ...(task ? { skipped_breakdown: summary.breakdown, skipped_records: summary.records } : {}),
      ...(verified && verified < parts.length && parts.every(part => !part.manual_resolution || part.db_confirmed)
        ? { resumeParts: { verified, total: parts.length } } : {}),
      unreachable_summary: {
        blocked_count: unreachableSummary.blocked.length,
        deleted_count: unreachableSummary.deleted.length,
        blocked: unreachableSummary.blocked.slice(0, 500),
        deleted: unreachableSummary.deleted.slice(0, 500)
      }
    };
  }

  function retrySkippedWorkflowTask(record, contactIds) {
    const id = String(record?.id || record || "").trim();
    const taskDir = workflowDirectory(id);
    if (!id || !fs.existsSync(path.join(taskDir, "touch_task.json"))) {
      return { ok: false, blocked_reason: "retry_skipped_task_mismatch", error: "所选任务已变化，请刷新后重试" };
    }
    const task = loadWorkflowTask(id, record?.progress);
    if (task.integrity_error) return { ok: false, blocked_reason: task.integrity_error, error: task.pause_reason };
    const retried = retrySkippedResults(task, contactIds, now().toISOString());
    if (!retried.ok) return retried;
    delete retried.task.identity_skip_streak;
    delete retried.task.pre_send_skip_streak;
    for (const result of retried.task.results) {
      if (result.status === "generated" && result.reason === "已重新加入，等待继续任务") {
        delete result.auto_retried;
        delete result.auto_retry_from;
        if (result.search_evidence) delete result.search_evidence.fingerprint;
      }
    }
    const saved = saveTaskState(taskDir, retried.task);
    return {
      ok: true,
      task: saved,
      done: completedTouchCount(saved.results),
      retriedCount: retried.retriedCount,
      excludedCount: retried.excludedCount,
      excludedReasons: retried.excludedReasons
    };
  }

  return {
    canRetryWorkflowTask,
    describeUnknownWorkflowTask,
    resolveUnknownWorkflowTask,
    acknowledgeUnknownWorkflowResolution,
    updateWorkflowTask,
    hasStartedWorkflowTask,
    workflowTaskStamp,
    describeSkippedWorkflowTask,
    retrySkippedWorkflowTask
  };
}

module.exports = { createTouchWorkflowOps };
