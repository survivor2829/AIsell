const { partSignature } = require("../../rpa/active_touch/touch_task_state.cjs");

const UNKNOWN = new Set(["sending", "prepared", "clicked", "outcome_unknown"]);
function messageParts(message, imageIds = [], link = "", favorite = null) {
  return [
    { kind: "text", message },
    ...imageIds.map((imageId) => ({ kind: "image", imageId })),
    ...(link ? [{ kind: "link", message: link }] : []),
    ...(favorite ? [{ kind: "favorite", favorite }] : [])
  ];
}
function canContinueSequence(row) {
  return Array.isArray(row?.message_parts) && row.message_parts.length > 0
    && row.message_parts.every((part) => ["pending", "not_attempted", "sent_verified"].includes(part.status));
}
function canContinueTouchResult(row, multipart) {
  if (row?.poisoned) return false;
  if (multipart === true) return canContinueSequence(row);
  if (multipart !== false) return Array.isArray(row?.message_parts) && canContinueSequence(row);
  if (Object.prototype.hasOwnProperty.call(row || {}, "message_parts")) return false;
  return Boolean(row && ["pending", "generated"].includes(row.status)
    && row.retry_blocked === false && row.send_attempted === false);
}

function clearMessageSequence(row) {
  delete row.message_parts;
  delete row.message_part_count;
}

function unknownMessagePart(row) {
  if (!Array.isArray(row?.message_parts)) return null;
  const indexes = row.message_parts
    .map((part, index) => part?.status === "outcome_unknown" ? index : -1)
    .filter((index) => index >= 0);
  if (indexes.length !== 1) return null;
  const index = indexes[0];
  return { index, part: row.message_parts[index] };
}

function resolveUnknownMessagePart(row, resolution, resolvedAt) {
  const unknown = unknownMessagePart(row);
  if (!unknown || !["sent", "not_sent"].includes(resolution)) return null;
  unknown.part.status = resolution === "sent" ? "sent_verified" : "not_attempted";
  unknown.part.manual_resolution = resolution;
  unknown.part.manual_resolved_at = resolvedAt;
  if (resolution === "sent") unknown.part.completedAt = resolvedAt;
  else delete unknown.part.completedAt;
  return { index: unknown.index, kind: String(unknown.part.kind || ""), allSent: row.message_parts.every((part) => part.status === "sent_verified") };
}

// `stopAfter(part, index)` may end the sequence after a confirmed part (2026-11-13: once the text
// bounced off a contact who is no longer a friend, sending the images is pointless).
async function executeMessageSequence({ row, parts, execute, persist, isEnabled, stopAfter, now = () => new Date() }) {
  const signatures = parts.map(partSignature);
  const changed = row.message_parts && (row.message_parts.length !== parts.length
    || row.message_parts.some((part, index) => part.signature !== signatures[index]));
  // The task was edited after this contact was skipped: nothing of the old content went out, so
  // the new content simply replaces it. Before, every such contact became "result unknown" in
  // seconds without a search, and the task showed as finished (field 2026-11-18/19, 116 contacts).
  if (!row.message_parts || (changed && row.message_parts.every((part) => ["pending", "not_attempted"].includes(part.status)))) {
    row.message_parts = parts.map((part, index) => ({ kind: part.kind, signature: signatures[index], status: "pending" }));
  } else if (changed) {
    return { ok: false, send_attempted: null, blocked_reason: "touch_sequence_changed", error: "触达内容与已开始的记录不一致，已停止发送。" };
  }
  // Written with the first preparation checkpoint. A shorter list cannot
  // later be mistaken for a complete, verified sequence.
  row.message_part_count = parts.length;
  for (let index = 0; index < parts.length; index += 1) {
    const part = row.message_parts[index];
    if (part.status === "sent_verified") continue;
    const label = part.kind === "text" ? "文字" : part.kind === "link" ? "网址" : part.kind === "favorite" ? "收藏卡片" : `第 ${index} 张图片`;
    if (UNKNOWN.has(part.status) || !["pending", "not_attempted"].includes(part.status)) {
      return { ok: false, send_attempted: null, blocked_reason: "touch_part_outcome_unknown", error: `${label}的发送结果未确认，请查看微信；不会自动补发。` };
    }
    if (!isEnabled()) return { ok: false, send_attempted: false, blocked_reason: "workflow_paused", error: "已暂停，已发出的内容会保留。" };
    // "preparing" until the executor reports "prepared" just before the click: a restart in
    // between resumes this part instead of counting it as sent (2026-11-15 review).
    part.status = "preparing";
    persist();
    let result;
    try {
      result = await execute(parts[index], index, (status) => {
        if (!["prepared", "clicked", "sent_verified", "not_attempted", "outcome_unknown"].includes(status)) return;
        if (part.status === "sent_verified" || (["clicked", "outcome_unknown"].includes(part.status)
          && !["sent_verified", "outcome_unknown"].includes(status))) return;
        part.status = status;
        if (status === "sent_verified") part.completedAt = now().toISOString();
        persist({ checkpoint: status === "sent_verified" });
      });
    } catch {
      // Still "preparing": the executor never reached its "prepared" mark (written right before
      // the click), so nothing of this part was sent and it can be tried again.
      if (part.status === "preparing" || part.status === "not_attempted") {
        part.status = "not_attempted";
        persist();
        return { ok: false, send_attempted: false, blocked_reason: "executor_exception", error: `${label}发送步骤异常中断，尚未发送。` };
      }
      if (part.status !== "sent_verified") {
        part.status = "outcome_unknown";
        persist();
        return { ok: false, send_attempted: null, blocked_reason: "touch_part_exception", error: `${label}执行中断，结果未确认；不会自动补发。` };
      }
    }
    // A confirmed receipt wins over a late error or exception.
    if (part.status === "sent_verified" || (result?.ok && result?.state?.real_send_status === "sent_verified")) {
      if (part.status !== "sent_verified") {
        part.status = "sent_verified";
        part.completedAt = now().toISOString();
        persist({ checkpoint: true });
      }
      if (index < parts.length - 1 && typeof stopAfter === "function" && await Promise.resolve().then(() => stopAfter(parts[index], index)).catch(() => false)) {
        return { ok: true, send_attempted: true, stopped_after_part: index, state: { real_send_status: "sent_verified" } };
      }
      continue;
    }
    const notAttempted = result?.send_attempted === false && !["clicked", "outcome_unknown"].includes(part.status);
    part.status = notAttempted ? "not_attempted" : "outcome_unknown";
    persist();
    return { ...result, ok: false, send_attempted: notAttempted ? false : null,
      error: `${label}${notAttempted ? "尚未发送" : "发送结果未确认"}。${result?.error || result?.blocked_reason || "请检查微信后处理任务。"} 已发出的内容不会重复发送。` };
  }
  return { ok: true, send_attempted: true, state: { real_send_status: "sent_verified" } };
}

module.exports = { executeMessageSequence, messageParts, clearMessageSequence, canContinueSequence, canContinueTouchResult, unknownMessagePart, resolveUnknownMessagePart };
