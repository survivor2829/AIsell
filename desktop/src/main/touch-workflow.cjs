const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { cleanupStaleSearchCaptures } = require("../../rpa/active_touch/wechat_window_driver.cjs");
const { observeWechatAction } = require("./wechat-action-observer.cjs");
const { observeWindowCheck } = require("./wechat-response-guard.cjs");
const { foregroundPauseText, inputWindow, isWindowRefusal } = require("../shared/wechat-foreground.cjs");
const { waitForPreparation, WECHAT_RESPONSE_PAUSES } = require("../shared/wechat-preparation.cjs");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { generateFixedScriptFallback, generatePersonalizedDraft, validateTouchMessage, fillRespectfulTemplate, refreshGreeting } = require("./ai-draft.cjs");
const { diagnostics } = require("./diagnostics.cjs");
const { summarizeSendResult } = require("../shared/wechat-send-diagnostics.cjs");
const { normalizeTouchLink, normalizeTouchFavorite } = require("./touch-media.cjs");
const { sendWechatFavoriteAsync } = require("../../rpa/active_touch/wechat_favorite_driver.cjs");
const { classifyWechatFailure } = require("../shared/wechat-failure-policy.cjs");
const { executeMessageSequence, messageParts, clearMessageSequence, canContinueTouchResult, unknownMessagePart, resolveUnknownMessagePart } = require("./touch-message-sequence.cjs");
const {
  authorizeTask,
  classifyContacts,
  createTask,
  identityKey,
  isBatchAuthorized,
  loadTaskState,
  readTaskState,
  recipientPartsDirectory,
  poisonedSearchCandidate,
  recordSkippedResult,
  recoverInterruptedTask,
  retrySkippedResults,
  saveTaskState,
  sendDelayMs
} = require("../../rpa/active_touch/touch_task_state.cjs");
const { UNCERTAIN_SEND_STATES } = require("../shared/wechat-module-state.cjs");
const {
  WORKFLOW_IDENTITY_SKIP_REASONS: IDENTITY_SKIP_REASONS,
  evaluateEnvironmentRecovery,
  evaluatePreSendRecovery,
  formatPassportTaskId,
  identitySkipReason,
  mapPassportBillItems,
  poisonSearchCandidateOnMisclick,
  taskCommandArgs
} = require("./touch-task-shared.cjs");
const {
  CLICK_EXPLAINED_REASONS,
  clickCause,
  describeInterferingProcess,
  finiteDriverEvidence,
  finiteSearchEvidence,
  preSendCause,
  preSendEvidence,
  snapshotChange
} = require("./touch-workflow-evidence.cjs");
const {
  AUTO_RETRY_PRE_SEND_GIVE_UP_COUNT,
  COMPLETED_ROW_STATES,
  completedTouchCount,
  protectedPartCount,
  DEFAULT_AUTO_RETRY_CHECKPOINT_INTERVAL,
  DRAFT_FAILURE_PAUSE_MESSAGE,
  EARLY_FAILURE_PAUSE_COUNT,
  EARLY_FAILURE_PAUSE_MESSAGE,
  ENVIRONMENT_PAUSE_MESSAGE,
  ENVIRONMENT_RECOVERY_MAX_MS,
  ENVIRONMENT_RECOVERY_WAIT_MS,
  IDENTITY_RECOVERY_ATTEMPTS,
  IDENTITY_RECOVERY_DELAYS_MS,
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
  sentWindow,
  setTouchTaskStatus,
  skippedDelivery,
  touchSendSummary,
  verifiedPart,
  verifiedTouch,
  verifiedTouchProgress,
  workflowSignature
} = require("./touch-workflow-policy.cjs");
const { createTouchWorkflowOps } = require("./touch-workflow-ops.cjs");

let lastSearchCaptureSweepAt = null;

const IMAGE_INPUT_FAILURES = new Set(["image_paste_not_accepted", "image_send_pre_click_timeout", "image_existing_draft_clear_failed"]);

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
  function beginDraft(taskId, task, script, row, index, enabled) {
    const copy = { ...row };
    const promise = generatePersonalizedDraft({
      client: options.client, task: { ...task, script, aiPolish: true }, result: copy, retry: options.draftRetry,
      // Let a pending answer populate the cache, but never start another call while paused.
      beforeRequest: () => { if (!enabled()) throw new Error("workflow_paused"); },
      // The message still goes out without a salutation, so report this otherwise silent failure.
      onSalutationError: (error) => diagnostics().event("active_touch", "salutation.ai_failed",
        { task_id: taskId, current_index: index, ai_error_code: String(error?.code || "unknown") },
        { trace: true, level: "error", code: "touch_salutation_unavailable" })
    }).then((draft) => ({ draft, salutation: copy.salutation }), (error) => ({ error, salutation: copy.salutation }));
    draftsAhead.set(draftKey(taskId, index), { taskId, index, at: Date.now(), fingerprint: contactFingerprint(row, script), promise });
    return promise;
  }
  function writeDraftsAhead(taskId, task, script, enabled) {
    if (typeof options.client !== "object" && typeof options.client !== "function") return;
    // Only this task's passed contacts are dropped; another task's drafts stay theirs (two accounts take turns), and
    // anything stale is dropped whatever its task.
    const nowMs = Date.now();
    for (const [key, entry] of draftsAhead) if ((entry.taskId === taskId && entry.index <= task.current_index) || nowMs - entry.at > DRAFT_FRESH_MS) draftsAhead.delete(key);
    for (let index = task.current_index + 1; index <= task.current_index + DRAFTS_AHEAD && index < task.total; index += 1) {
      const row = task.results?.[index];
      if (!row || row.message || COMPLETED_ROW_STATES.has(row.status) || draftsAhead.has(draftKey(taskId, index))) continue;
      beginDraft(taskId, task, script, row, index, enabled);
    }
  }
  function matchingDraft(taskId, index, row, script) {
    const entry = draftsAhead.get(draftKey(taskId, index));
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
  let activeStep = false;
  const recoveredTaskIds = new Set();
  const workflowDirectory = (id) => path.join(contactsDir, "workflow-tasks", crypto.createHash("sha256").update(String(id)).digest("hex"));
  const readWorkflowTask = (id) => readTaskState(workflowDirectory(String(id)));
  const loadWorkflowTask = (id, queueProgress, payload) => {
    const taskId = String(id);
    const taskDir = workflowDirectory(taskId);
    let task = loadTaskState(taskDir);
    if (task.integrity_error) return task;
    // Snapshot hashes protect the roster, not the mutable cursor. Never call
    // an empty file, a different task or a cursor past unfinished rows "done".
    const expected = payload?.contacts;
    if (task.id !== taskId || !task.results.length || task.total !== task.results.length
      || !Number.isSafeInteger(task.current_index)
      || (task.status === "completed" && task.current_index !== task.total)
      || (expected && (expected.length !== task.total || String(task.script).trim() !== String(payload.script || "").trim()))
      || task.results.some((row, i) => (expected && String(expected[i]?.id) !== row.id)
        || (i < task.current_index && !COMPLETED_ROW_STATES.has(row.status)
          && !(task.status === "completed" && task.current_index === task.total && UNCERTAIN_SEND_STATES.has(row.status))))) {
      return { ...task, integrity_error: "task_state_corrupt",
        pause_reason: "任务进度与原名单不一致，已暂停此任务。请联系技术支持核对，避免重复或遗漏发送。" };
    }
    const current = task.results?.[task.current_index];
    // A backup can predate the last click. Reconcile the active row against
    // the local send ledger before comparing it with the independent queue.
    const restored = task.recovery_notice === "restored_from_backup";
    const restoredMidStep = restored && task.status === "paused" && current && !COMPLETED_ROW_STATES.has(current.status);
    const interrupted = !recoveredTaskIds.has(taskId) && task.status === "running"
      && !COMPLETED_ROW_STATES.has(current?.status) && current?.status !== "outcome_unknown";
    if (restoredMidStep || interrupted) {
      const media = current?.delivery_media || payload;
      const parts = media && Array.isArray(current?.message_parts)
        ? messageParts(current.message, media.imageIds, media.link, media.favorite) : undefined;
      task = recoverInterruptedTask(taskDir, parts);
      // A rejected receipt must fail again on Continue, never enter the cache.
      if (task.integrity_error) return task;
    }
    // A retry may move the cursor back, but cannot erase an earlier click.
    // Legacy queues only recorded completed contacts, including explicit skips.
    if (queueProgress?.verifiedSent > 0 || queueProgress?.protectedParts > 0
      || (restored && queueProgress?.done > 0)) {
      let verified = 0, protectedParts = 0, handled = 0;
      for (const row of task.results) {
        if (verifiedTouch(row)) verified++;
        protectedParts += protectedPartCount(row);
        if (COMPLETED_ROW_STATES.has(row.status) || row.skip_record) handled++;
      }
      if (queueProgress.verifiedSent > verified || queueProgress.protectedParts > protectedParts
        || (restored && queueProgress.protectedParts === undefined && queueProgress.done > handled)) {
        return { ...task, status: "paused", integrity_error: "task_state_corrupt",
          pause_reason: "备份与发送记录不一致。为防止重复发送，已暂停此任务，请联系技术支持核对。" };
      }
    }
    recoveredTaskIds.add(taskId);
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

  function poisonSearchCandidate(current, result) {
    poisonSearchCandidateOnMisclick(current, result, now().toISOString(), true);
  }

  function prepareWorkflowTask(input = {}) {
    const script = String(input.script || "");
    if (!script.trim()) throw new Error("请填写触达话术");
    const link = normalizeTouchLink(input.link);
    const favorite = normalizeTouchFavorite(input.favorite);
    const imageIds = options.mediaStore ? options.mediaStore.validateIds(input.imageIds || []) : [];
    if (!options.mediaStore && input.imageIds?.length) throw new Error("图片服务未连接，请重新打开程序。");
    if (!Array.isArray(input.contactIds) || !input.contactIds.length) throw new Error("请选择本次触达的联系人");
    const requested = new Set(input.contactIds.map((id) => String(id).trim()).filter(Boolean));
    if (!requested.size) throw new Error("请选择本次触达的联系人");
    const contacts = options.readContacts();
    const liveIds = new Set(contacts.map((contact) => String(contact.id)));
    if ([...requested].some((id) => !liveIds.has(id))) {
      throw new Error("所选联系人已不在同步通讯录，请刷新后重新选择");
    }
    const classification = classifyContacts(contacts, { unreachableKind: unreachable?.snapshotLookup() });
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
      ...(imageIds.length || link || favorite ? { imageIds, link, ...(favorite ? { favorite } : {}) } : {}),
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
    const enabled = () => !context.signal?.aborted && typeof context.isEnabled === "function" && context.isEnabled() === true;
    const fallback = { ...taskRecord?.progress, done: Math.max(0, Number(taskRecord?.progress?.done) || 0), total: contacts.length };
    if (!id || !contacts.length || !script) return { status: "needs_attention", progress: fallback, reasonCode: TOUCH_WORKFLOW_REASON_CODES.payloadIncomplete, error: "触达任务资料不完整，请重新添加任务" };
    // Resolved promises keep running ahead of Electron IPC. Let an already
    // queued pause through before reading a large roster or opening WeChat.
    if (context.signal && !activeStep) await new Promise(setImmediate);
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
    let cleanupPartsIfTerminal = null;
    let task;
    const taskDir = workflowDirectory(id);
    let imageIds = Array.isArray(payload?.imageIds) ? payload.imageIds : [];
    let link = String(payload?.link || "");
    let favorite = payload?.favorite || null;
    let multipart = imageIds.length > 0 || Boolean(link) || Boolean(favorite);
    const aiPolish = payload?.aiPolish === true;
    const signature = workflowSignature({ script, contacts, imageIds, link, favorite, aiPolish });
    let searchCaptureBytes = null;
    let legacyCopyMode = false;
    const bindingFile = path.join(taskDir, "workflow-binding.json");
    const progress = () => !task || task.integrity_error ? fallback : ({
      done: completedTouchCount(task.results),
      total: task?.total || contacts.length,
      ...verifiedTouchProgress(task?.results || []),
      // Messages sent as the original text because the AI polish failed (shown on the task card, user 2026-11-27).
      polishFallback: (task?.results || []).filter((row) => row?.ai_status === 'fixed_script' && row?.ai_reason && row?.status === 'sent_verified').length
    });
    const reportProgress = (detail) => {
      const row = task?.results?.[task.current_index];
      try {
        context.onProgress?.({ contactIndex: (task?.current_index || 0) + 1, contactTotal: task?.total || contacts.length,
          partTotal: 1 + imageIds.length + (link ? 1 : 0) + (favorite ? 1 : 0),
          verifiedParts: row?.message_parts?.filter(verifiedPart).length || 0,
          textSent: row?.message_parts?.some((part) => part.kind === "text" && verifiedPart(part)) === true,
          aiFound: Array.isArray(task?.ai_found_contacts) ? task.ai_found_contacts.length : 0,
          ...detail });
      } catch { /* Display updates must never affect a send decision. */ }
    };
    const response = (status, extra = {}) => {
      // The list is done: contacts skipped because they could not be found or confirmed get one
      // more try before the task counts as finished (user decision 2026-11-15).
      if (status === "completed" && task && !task.auto_retry_round_done) {
        const queued = queueAutoRetryRound();
        // Keep the send spacing after the last regular send.
        const spacing = Date.parse(task.next_send_not_before || "") > now().getTime() ? safetyInterval(task.next_send_not_before) : {};
        if (queued) return response("pending", { ...extra, ...spacing, result: { ...(extra.result || {}), autoRetryQueued: queued } });
      }
      const current = task?.results?.[task.current_index] || task?.results?.at(-1) || {};
      const passportTaskId = formatPassportTaskId(id, current.contact_index ?? task?.current_index);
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
          taskId: formatPassportTaskId(id, result.contact_index ?? index), status: result.status,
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
        textSent: current.message_parts?.some((part) => part.kind === "text" && verifiedPart(part)) === true,
        ...(extra.waitingReason === "wechat_identity_recovery" ? { attempt: current.identity_recovery_attempts, maxAttempts: IDENTITY_RECOVERY_ATTEMPTS } : {}),
        ...(extra.waitingReason === "wechat_pre_send_recovery" ? { attempt: current.pre_send_recovery_attempts, maxAttempts: PRE_SEND_RECOVERY_ATTEMPTS } : {})
      } : null;
      return { status, progress: progress(), ...extra, ...(recovery ? { recovery } : {}) };
    };
    const persist = (options) => { task = saveTaskState(taskDir, task, options); };
    // A crash can leave a confirmed receipt ahead of the cursor. Preserve
    // the deadline across that gap and across a rewind to skipped rows.
    const keepSendInterval = (sentAt = now().getTime()) => {
      const until = sentAt + sendDelayMs();
      if (!(Date.parse(task.next_send_not_before) >= until)) task.next_send_not_before = new Date(until).toISOString();
    };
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
      const selected = new Set(ids);
      const retriedFrom = new Map((task.results || []).map((row) => [String(row?.id), String(row?.status || "")]));
      const retried = ids.length && selected.size === ids.length ? retrySkippedResults(task, ids, now().toISOString()) : null;
      task.auto_retry_round_done = true;
      delete task.auto_retry_resume_index;
      if (!retried?.ok) { persist(); return 0; }
      task = retried.task;
      task.auto_retry_round_done = true;
      delete task.auto_retry_resume_index;
      delete task.identity_skip_streak;
      delete task.pre_send_skip_streak;
      for (const row of task.results) {
        if (!selected.has(String(row.id)) || row.status !== "generated") continue;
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
          const selected = new Set(ids);
          if (ids.length > 0 && selected.size === ids.length) {
            const prevStatus = task.status;
            const retriedFrom = new Map((task.results || []).map((row) => [String(row?.id), String(row?.status || "")]));
            setTouchTaskStatus(task, "paused");
            const retried = retrySkippedResults(task, ids, now().toISOString());
            if (retried?.ok) {
              task = retried.task;
              task.last_auto_retry_checkpoint = checkpointBoundary;
              task.auto_retry_resume_index = checkpointBoundary;
              delete task.identity_skip_streak;
              delete task.pre_send_skip_streak;
              for (const row of task.results) {
                if (!selected.has(String(row.id)) || row.status !== "generated") continue;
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
        task = loadWorkflowTask(id, taskRecord.progress, payload);
      } else {
        if (taskRecord.startedAt || fallback.done > 0 || fallback.verifiedSent > 0 || fallback.protectedParts > 0
          || fs.existsSync(path.join(taskDir, "touch_task.json")) || fs.existsSync(path.join(taskDir, "touch_task.json.bak"))) {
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
        favorite = deliveryMedia.favorite || null;
        multipart = imageIds.length > 0 || Boolean(link) || Boolean(favorite);
      }
      if (task.manual_resolution_pending && taskRecord?.status !== "needs_attention") {
        delete task.manual_resolution_pending;
        persist();
      }
      let current = task.results[task.current_index];
      // A completed receipt is authoritative even if the app exited before the
      // queue received the next index. Never send that contact a second time.
      if (current && COMPLETED_ROW_STATES.has(current.status)) {
        if (current.status === "sent_verified") {
          const at = Date.parse(current.verified_at || current.message_parts?.at(-1)?.completedAt || current.updated_at);
          keepSendInterval(Number.isFinite(at) ? Math.min(at, now().getTime()) : now().getTime());
        }
        // Step over every finished contact at once: the automatic retry round starts from the
        // first retried contact, possibly hundreds of finished rows before the next one.
        while (task.current_index < task.total && COMPLETED_ROW_STATES.has(task.results[task.current_index]?.status)) task.current_index += 1;
        if (Number.isSafeInteger(task.auto_retry_resume_index) && task.current_index >= task.auto_retry_resume_index) {
          delete task.auto_retry_resume_index;
        }
        if (task.current_index >= task.total) task.status = "completed";
        persist();
        const waiting = task.status !== "completed" && Date.parse(task.next_send_not_before) > now().getTime();
        return response(task.status === "completed" ? "completed" : "pending", waiting ? safetyInterval(task.next_send_not_before) : {});
      }
      if (!current || task.current_index >= task.total) return response("completed");
      if (current.poisoned) {
        return attention(current.reason || "当前联系人已隔离，不能再次尝试。", null, "wechat_search_network_lookup_misclick");
      }
      if (!multipart && current.message_parts) {
        if (current.message_parts.some(part => !["pending", "not_attempted"].includes(part.status))) {
          return attention("发送记录中已有图文分段，已停止发送。请核对微信记录。", null, "touch_sequence_changed");
        }
        clearMessageSequence(current);
      }
      // A send whose result cannot be known any more (left by a crash, a pause mid-send, or an
      // earlier version waiting for a manual decision): never repeat it or count it as
      // verified. Other, untouched parts can still run.
      if (current.status === "outcome_unknown"
        || ((UNCERTAIN_SEND_STATES.has(current.status) || current.retry_blocked) && !canContinueTouchResult(current, multipart))) {
        const resolvedAt = now().toISOString();
        current.needs_internal_review = true;
        current.awaiting_resolution = false;
        const resolved = resolveUnknownMessagePart(current, "sent", resolvedAt);
        const continueParts = resolved && !resolved.allSent;
        if (continueParts) {
          current.status = "generated";
          current.retry_blocked = false;
          current.send_attempted = false;
        } else {
          current.status = "outcome_unknown_skipped";
          current.retry_blocked = true;
          current.send_attempted = null;
          current.reason = "发送结果未能确认，请核对微信记录。软件不会自动重发。";
          recordSkippedResult(current, task.current_index, { reasonCode: "outcome_unknown", blockedReason: current.reason, at: resolvedAt, traceId: current.last_trace_id });
          task.current_index += 1;
          keepSendInterval();
        }
        current.updated_at = resolvedAt;
        task.status = task.current_index >= task.total ? "completed" : "running";
        task.pause_reason = "";
        if (task.status === "completed") task.completed_at = resolvedAt;
        if (!continueParts && task.status !== "completed") settleCheckpointProgress();
        persist();
        // The next row may already have been sent during the original pass.
        // Re-enter all row, media and account checks on its own scheduler step.
        if (!continueParts) return response(task.status === "completed" ? "completed" : "pending", {
          ...(task.status === "completed" ? {} : safetyInterval(task.next_send_not_before)),
          result: { deliveryStatus: "outcome_unknown", assumedSent: true }
        });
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
      if (context.signal) await new Promise(setImmediate);
      if (!enabled()) return response("pending");
      if (Date.parse(task.next_send_not_before || "") > now().getTime()) {
        // Propagate the persisted send interval to the unified scheduler.  Without
        // this it immediately re-enters this branch every poll and starves reply
        // checks, even though the contact is deliberately waiting.
        return response("pending", safetyInterval(task.next_send_not_before));
      }
      const index = task.current_index;
      const passportTaskId = formatPassportTaskId(id, current.contact_index ?? index);
      const pauseBeforeSend = (reasonCode, result, imageFailures = 0) => {
        const traceId = current.last_trace_id || "";
        const obscured = reasonCode === SEND_POINT_OBSCURED;
        const message = imageFailures
          ? "连续多位联系人的图片未能发出，已停在当前图片。请检查微信输入框，再点「重新加入并继续」。此前跳过的图片可在未完整发送名单里单独重试。"
          : reasonCode === "wechat_window_ambiguous"
            ? "检测到多个微信主窗口，已停在当前联系人。请只保留目标账号的微信主窗口，再点「重新加入并继续」。"
            : obscured ? SEND_POINT_OBSCURED_MESSAGE : WECHAT_WINDOW_PAUSE_MESSAGE;
        const reason = imageFailures ? "touch_early_failure_paused" : obscured ? reasonCode : "touch_wechat_window_paused";
        const deliveryStatus = current.message_parts?.some(verifiedPart) ? "partial_sent" : "not_attempted";
        const evidence = preSendEvidence(result);
        const ruleId = String(result?.rule_id || evidence.rule_id || "");
        const frame = String(result?.frame_code || "").toLowerCase();
        const stage = ruleId === "wx1-r049" ? "pre_input" : "pre_send";
        const batchId = obscured ? (task.send_check_batch ||= crypto.randomUUID()) : "";
        const detail = summarizeSendResult(result || {});
        try {
          diagnostics().event("active_touch", imageFailures ? "early_failure_paused" : "wechat_window_paused", {
            ...(imageFailures ? { failed_contacts: imageFailures } : {}),
            task_id: id, current_index: index, reason_code: reasonCode, rule_id: ruleId,
            send_attempted: false, stage, ...(batchId ? { batch_code: batchId } : {}), ...(frame ? { frame_code: frame } : {}),
            ...(detail.window_wechat_version ? { wechat_version: detail.window_wechat_version } : {})
          }, { trace: true, traceId, level: "error", code: `touch_paused_${reasonCode}` });
        } catch { /* Diagnostics never stop the task. */ }
        passport?.recordFailure("active_touch", passportTaskId, {
          stage, reasonCode, ruleId, traceId,
          rawReading: { reasonCode, deliveryStatus, paused: true, ...evidence }, expected: { status: "sent_verified" }
        });
        // Keep the failed part in place. Earlier verified parts stay protected on resume.
        delete current.pre_send_recovery_attempts;
        delete current.environment_recovery_started_at;
        delete current.send_point_obscured_started_at;
        delete current.send_point_wait_evidence;
        current.status = "generated";
        current.retry_blocked = false;
        current.send_attempted = false;
        if (obscured) current.send_point_obstruction = { traceId, ruleId };
        current.reason = message;
        current.updated_at = now().toISOString();
        delete task.pre_send_skip_streak;
        delete task.identity_skip_streak;
        task.status = "paused";
        task.pause_reason = message;
        persist();
        return response("needs_attention", { error: message, reasonCode: reason,
          result: { deliveryStatus, reasonCode, ...(imageFailures ? { failedContacts: imageFailures } : {}) } });
      };
      const waitForSendPoint = (startedAt, evidence) => {
        const elapsed = now().getTime() - startedAt;
        if (elapsed < 0 || elapsed >= sendPointObscuredMaxWaitMs) return pauseBeforeSend(SEND_POINT_OBSCURED, evidence);
        return response("pending", {
          retryAfterMs: Math.min(sendPointObscuredWaitMs, sendPointObscuredMaxWaitMs - elapsed),
          waitingReason: "wechat_send_point_obscured_wait",
          reasonCode: SEND_POINT_OBSCURED,
          result: { deliveryStatus: "not_attempted", classification: classifyWechatFailure({ blocked_reason: SEND_POINT_OBSCURED }).classification }
        });
      };
      // Only a positively unattempted part may wait here. A clear point permits the ordinary
      // account, identity, draft and click checks to run again, never a direct retry of the click.
      const waitingSince = Date.parse(current.send_point_obscured_started_at);
      if (Number.isFinite(waitingSince) && current.status === "generated" && current.send_attempted === false
        && typeof options.inspectSendPoint === "function") {
        let visible = false;
        try { visible = (await options.inspectSendPoint({ signal: context.signal })) === true; } catch { /* Keep the checkpoint. */ }
        if (!enabled()) return response("pending");
        if (!visible) return waitForSendPoint(waitingSince, current.send_point_wait_evidence || {});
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
        current.message = ''; current.ai_status = ''; clearMessageSequence(current);
      }
      if (!current.message) {
        markPrepare("copy_started");
        reportProgress({ stage: "draft_generation", partKind: "text", partIndex: 1 });
        let draft;
        try {
          // Written ahead while the contact before was being sent (2026-12-02: the polish waited ~14 s per person
          // in the field); otherwise written now. A draft written ahead for another contact or script is not used.
          const ahead = matchingDraft(id, index, current, script);
          let written = await waitForPreparation(ahead || beginDraft(id, task, script, current, index, enabled), context.signal);
          if (!enabled()) return response("pending");
          if (ahead && written.error) {
            // A prefetched draft may have hit a rate limit. Give it the normal foreground attempt.
            written = await waitForPreparation(beginDraft(id, task, script, current, index, enabled), context.signal);
            if (!enabled()) return response("pending");
          }
          draftsAhead.delete(draftKey(id, index));
          if (written.salutation !== undefined) current.salutation = written.salutation;
          if (written.error) throw written.error;
          draft = written.draft;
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
      current = task.results[index];
      // A kept draft (retried skip, resumed task) opens with the greeting of when it was
      // written. Correct it while nothing of this contact's message has been sent.
      const greeted = refreshGreeting(current.message, now());
      if (greeted !== current.message && !current.message_parts?.some((part) => !["pending", "not_attempted"].includes(part?.status))) {
        current.message = greeted;
        clearMessageSequence(current);
        persist();
      }
      // All identity checks receive contactsDir (the full live roster). Only the current
      // contact belongs in the executor's local status reply, even for a large text batch.
      writeJsonAtomic(path.join(taskDir, "contacts.json"), [liveContact]);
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
      const sendStartedAt = now().getTime();
      let imagePreparedAt;
      // WeChat's own message database settles what the screen could not: true when it recorded
      // this text or image to the contact, false when it did not, null when it cannot be read.
      const databaseReceipt = async (partIndex) => {
        const part = partIndex === null ? { kind: "text", message: current.message } : messageParts(current.message, imageIds, link, favorite)[partIndex];
        if (!part) return null;
        try {
          // Image receipts only give us a count, so do not include earlier
          // sends from before the current part was ready for input.
          const since = part.kind === "image" ? Math.floor((imagePreparedAt ?? sendStartedAt) / 1000)
            : Math.floor(sendStartedAt / 1000) - 5;
          // Count only previous images that could be in this query window.
          // An undated legacy receipt must not become proof of another image.
          const imageNumber = part.kind === "image" ? 1 + current.message_parts.slice(0, partIndex)
            .filter(p => p.kind === "image" && !(Date.parse(p.completedAt) < since * 1000)).length : undefined;
          const confirmed = await options.receipts?.confirmSent(current.contact?.wxid || current.id, since,
            { kind: part.kind === "image" ? "image" : "text", text: part.message, wechatAccountId: task.wechat_account_id,
              ...(imageNumber ? { imageNumber } : {}) });
          return typeof confirmed === "boolean" ? confirmed : null;
        } catch { return null; } // An unavailable receipt never authorizes another click.
      };
      // The send was attempted but its result could not be read back. The task runs unattended:
      // treat this contact as done (never send twice), keep an internal review record, go on.
      const unknownSkip = async (diagnosticReason) => {
        // A multipart message counts the unconfirmed segment as sent and goes on with the rest,
        // so the contact still receives the later segments (but never that segment twice).
        const segment = unknownMessagePart(current);
        const receipt = multipart && !segment ? null : await databaseReceipt(segment?.index ?? null);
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
        keepSendInterval();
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
          else settleCheckpointProgress();
          persist();
          return response(task.status === "completed" ? "completed" : "pending", task.status === "completed"
            ? { result: { deliveryStatus: "sent_verified", contactId: current.id, confirmedBy: "database" } }
            : { ...safetyInterval(task.next_send_not_before), result: { deliveryStatus: "sent_verified", contactId: current.id, confirmedBy: "database", nextEligibleAt: task.next_send_not_before } });
        }
        reportContact("outcome_unknown", diagnosticReason, { database_receipt: String(receipt), passport_recorded: true }, sendOperation.traceId);
        current.status = "outcome_unknown_skipped";
        current.retry_blocked = true;
        current.send_attempted = null;
        current.reason = "发送结果未能确认，请核对微信记录。软件不会自动重发。";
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
        else settleCheckpointProgress();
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
        const coverLabel = CLICK_EXPLAINED_REASONS.has(reasonCode)
          ? describeInterferingProcess(clickCause(current.search_evidence?.click_observation).click_cover_code)
          : "";
        const pauseMessage = coverLabel
          ? `检测到「${coverLabel}」多次遮挡或抢占微信窗口，导致无法正常打开联系人，任务已自动暂停。请先关闭或退出「${coverLabel}」后再点「继续」。`
          : classification === "environment" ? ENVIRONMENT_PAUSE_MESSAGE : draftFailure ? DRAFT_FAILURE_PAUSE_MESSAGE : EARLY_FAILURE_PAUSE_MESSAGE;
        task.pause_reason = pauseMessage;
        persist();
        return response("needs_attention", { error: pauseMessage, reasonCode: "touch_early_failure_paused",
          result: { deliveryStatus: "not_attempted", skipped: true, reasonCode, failedContacts: count } });
      };
      const preSendSkip = (reasonCode, reason, classification = "", failedResult = null) => {
        const imageInput = IMAGE_INPUT_FAILURES.has(reasonCode)
          && current.message_parts?.find(part => part.status !== "sent_verified")?.kind === "image";
        const key = imageInput ? "pre_send:image_input" : `pre_send:${reasonCode}`;
        const streak = task.pre_send_skip_streak;
        const count = (streak?.key === key ? streak.count : 0) + 1;
        // Successful text parts do not prove that image input works. Pause before
        // advancing even on the last contact so Continue can retry this exact part.
        if (imageInput && count >= EARLY_FAILURE_PAUSE_COUNT) return pauseBeforeSend(reasonCode, failedResult, count);
        const driverEvidence = preSendEvidence(failedResult);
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
      passport?.bindTrace("active_touch", sendOperation.traceId, passportTaskId);
      passport?.recordEvent("active_touch", passportTaskId, {
        stage: "workflow_contact_send", direction: "in", status: "started", traceId: sendOperation.traceId
      });
      // The next contacts' messages are written now, while this one is searched and sent: only once a send has really
      // started (the task enabled, WeChat's lock held), never for a paused or waiting task (review 2026-12-02).
      writeDraftsAhead(id, task, script, enabled);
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
        const executePart = (part, partIndex, onPartTransition) => observeWechatAction(
          options.logger || diagnostics(), "send", part.kind, context.signal,
          observer => runPart(part, partIndex, onPartTransition, observer), sendOperation.traceId);
        const runPart = async (part, partIndex, onPartTransition, observer) => {
          imagePreparedAt = undefined;
          const partProgress = { partKind: part.kind, partIndex: partIndex + 1 };
          reportProgress({ ...partProgress, stage: "prepare_contact" });
          if (context.signal) await new Promise(setImmediate);
          if (!enabled()) return { ok: false, send_attempted: false, blocked_reason: "workflow_paused" };
          const stopped = await observeWindowCheck(options.checkWechatResponse, observer)?.({ signal: context.signal, isEnabled: enabled,
            pid: sessionAnchor?.pid, hWnd: sessionAnchor?.hWnd });
          if (stopped || !enabled()) return { ok: false, send_attempted: false, blocked_reason: stopped || "workflow_paused" };
          let handedWindow = null;
          const surfaceSettled = chatSurfaceSettled.taskId === id && Date.now() - chatSurfaceSettled.at < CHAT_SURFACE_TRUST_MS;
          chatSurfaceSettled = { taskId: "", at: 0 };  // Only a verified send below restores the trust.
          if (surfaceSettled && restoreChatSurface && !sessionAnchor) {
            diagnostics().event("active_touch", "chat_surface_restore", { task_id: id, current_index: index, changed: false, skipped: true },
              { trace: true, traceId: sendOperation.traceId, level: "info", code: "settled_after_send" });
          } else if (restoreChatSurface && !sessionAnchor) {
            // Best effort: when this fails the search step below still decides (and skips safely).
            observer.step("restore_chat");
            const restored = await Promise.resolve().then(restoreChatSurface).catch((error) => ({ ok: false, reason: String(error?.code || error?.message || "restore_failed") }));
            observer.step("restore_chat", restored?.ok ? "ok" : "fail");
            // Only a window left untouched (already on the chat page) is reused; after a switch back
            // from Moments the executor prepares it afresh.
            if (restored?.ok === true && restored.changed !== true && restored.preparedWindow) {
              // Aged from the preparation itself, not from the end of the Moments check after it.
              handedWindow = { preparedWindow: restored.preparedWindow, preparedWindowAt: Number(restored.preparedAt) || 0 };
            }
            diagnostics().event("active_touch", "chat_surface_restore", { task_id: id, current_index: index, changed: restored?.changed === true },
              { trace: true, traceId: sendOperation.traceId, level: restored?.ok === true ? "info" : "warn", code: restored?.ok === true ? (restored.changed ? "returned_to_chat" : "already_chat") : String(restored?.reason || "restore_failed") });
          }
          if (!enabled()) return { ok: false, send_attempted: false, blocked_reason: "workflow_paused" };
          const recipientPartsDir = recipientPartsDirectory(taskDir, current.request_id);
          cleanupPartsIfTerminal = () => {
            if (multipart && COMPLETED_ROW_STATES.has(task.results?.[index]?.status)) {
              try { fs.rmSync(recipientPartsDir, { recursive: true, force: true }); } catch {}
            }
          };
          const executionDir = multipart ? path.join(recipientPartsDir, String(partIndex)) : taskDir;
          // Every part has its own CLI transaction. A text receipt must never
          // make the entire contact look complete while images remain unsent.
          fs.mkdirSync(executionDir, { recursive: true });
          if (multipart) writeJsonAtomic(path.join(executionDir, "contacts.json"), [liveContact]);
          let image;
          if (part.kind === "image") {
            try { image = options.mediaStore.resolve(part.imageId); }
            catch (error) { sessionAnchor = null; return { ok: false, send_attempted: false, blocked_reason: "touch_image_unavailable", error: error.message }; }
          }
          if (part.kind === "favorite") {
            const expectedRecipient = String(liveContact?.remark || liveContact?.nickname || liveContact?.name || "").trim();
            const sendFavorite = typeof options.favoriteDriver === "function" ? options.favoriteDriver : sendWechatFavoriteAsync;
            observer.step("executor");
            const favResult = await sendFavorite({
              expectedRecipient,
              favorite: part.favorite,
              signal: context.signal,
              isExecutionAllowed: enabled,
              onPrepared: () => {
                observer.receipt("prepared");
                if (multipart) {
                  onPartTransition("prepared");
                }
              },
              onClicked: () => {
                observer.receipt("clicked");
                if (multipart) {
                  onPartTransition("clicked");
                }
              }
            });
            const verified = favResult?.ok === true && favResult?.verified === true;
            observer.step("executor", verified ? "ok" : "fail");
            if (verified) {
              chatSurfaceSettled = { taskId: id, at: Date.now() };
              observer.receipt("sent_verified");
              if (multipart) {
                onPartTransition("sent_verified");
                reportProgress({ ...partProgress, stage: "part_complete" });
              }
              return { ok: true, send_attempted: true, state: { real_send_status: "sent_verified" } };
            }
            sessionAnchor = null;
            sourcePartIndex = null;
            const uncertain = favResult?.sendAttempted === true || favResult?.sendAttempted === null;
            if (uncertain && multipart) onPartTransition("outcome_unknown");
            return {
              ok: false,
              send_attempted: favResult?.sendAttempted ?? false,
              blocked_reason: favResult?.blocked_reason || favResult?.reason || (uncertain ? "favorite_outcome_unknown" : "favorite_send_failed"),
              error: favResult?.error || (uncertain ? "收藏卡片发送结果未确认，请查看微信；软件不会自动重发。" : "收藏卡片未能发出。")
            };
          }
          observer.step("executor");
          let partOutcome = await options.execute({
            actionObserver: observer,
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
              observer.diagnostic(detail);
              if (detail.stage === "vision_found") aiAskedFor = current.id;
              if (detail.phase === "start") reportProgress({ ...partProgress, stage: detail.stage,
                readAttempt: detail.clipboard_read_attempts, retryAttempt: detail.retry_index, waitUntil: detail.wait_until });
              diagnostics().event("active_touch", "send_stage", detail, {
                trace: true, traceId: sendOperation.traceId, phase: detail.phase, level: detail.ok === false && !/^vision_/.test(String(detail.stage || "")) ? "warn" : "info", code: detail.reason
              });
            },
            isExecutionAllowed: enabled,
            signal: context.signal,
            sessionDriver: (name, sessionContext) => drivers.verifyWechatCurrentConversationAsync(name, { ...sessionContext, wechatRoot }),
            sendDriver: (key, sendContext) => enabled()
              ? drivers.clickWechatSendButtonAsync(key, { ...sendContext, baseDir: executionDir, signal: context.signal })
              : { ok: false, sendAttempted: false, reason: "workflow_paused" },
            runStep: (command, args = []) => options.runStep([command, ...args,
              ...(command === "click-search-result-dry-run" ? ["--capture-search-failure"] : []),
              ...(multipart ? ["--task-data-dir", taskDir] : []),
              ...taskCommandArgs(id, current.id, index)
            ], {
              dataDir: executionDir,
              signal: context.signal,
              parentTraceId: sendOperation.traceId,
              owner,
              workflow: "touching",
              phase: command,
              taskId: id,
              contactId: current.id,
              currentIndex: index
            }),
            onTransition: (status, executionState = {}) => {
              if (part.kind === "image" && status === "prepared") imagePreparedAt = now().getTime();
              // "sending" is the text executor's legacy rollback notification
              // after it has saved positive proof that no click took place.
              if (status === "sending" && executionState.last_result === "send_not_attempted") status = "not_attempted";
              observer.receipt(status);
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
              if (row.status === "sent_verified" || (["clicked", "outcome_unknown"].includes(row.status)
                && !["sent_verified", "outcome_unknown"].includes(status))) return;
              // The executor reports "sending" only for a send it stopped before the click.
              row.status = status === "sending" || status === "not_attempted" ? "preparing" : status;
              row.attempt_key = String(executionState.real_send_attempt_key || row.attempt_key || "");
              row.retry_blocked = ["prepared", "clicked", "sent_verified", "outcome_unknown"].includes(status);
              row.send_attempted = status === "sent_verified" ? true : status === "not_attempted" ? false : null;
              row.updated_at = now().toISOString();
              if (status === "sent_verified") keepSendInterval();
              persist();
            }
          });
          observer.step("executor", partOutcome?.ok ? "ok" : "fail");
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
            row: current, parts: messageParts(current.message, imageIds, link, favorite), execute: executePart, isEnabled: enabled, now,
            // After the text goes out, a "not a friend" notice ends the contact: its images would bounce too.
            stopAfter: async (part) => {
              if (part.kind !== "text" || typeof options.detectDeliveryNotice !== "function" || !lastSentWindow) return false;
              earlyNotice = await Promise.resolve(options.detectDeliveryNotice({ ...lastSentWindow, message: current.message })).catch(() => null);
              return earlyNotice?.ok === true && earlyNotice.undelivered === true;
            },
            persist: (options) => {
              task.results[index] = current;
              if (options?.checkpoint && current.message_parts.every(p => p.status === "sent_verified")) keepSendInterval();
              persist(options);
            }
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
        sendOperation.end({ ...detail, ...(result?.ok === false && !isWindowRefusal(result) ? { raw_result: result } : {}) }, { ok: result?.ok === true, code: detail.reason,
          ...(warnPreSend ? { level: "warn" } : {}) });
      } catch (error) {
        // A text send still "preparing" never reached the executor's "prepared" mark, written
        // right before the click: nothing was sent, so it is an ordinary pre-send failure.
        const savedStatus = task.results[index].status;
        const neverClicked = !multipart && savedStatus === "preparing";
        sendOperation.fail(error, { stage: "workflow_contact_send", send_attempted: neverClicked ? false : null });
        if (!neverClicked && (multipart || savedStatus !== "sent_verified")) {
          task.results[index].status = "outcome_unknown";
          task.results[index].retry_blocked = true;
          task.results[index].send_attempted = null;
          current = task.results[index];
          return await unknownSkip(String(error?.code || error?.message || "executor_exception").slice(0, 120));
        }
        result = { ok: false, send_attempted: false, blocked_reason: "executor_exception",
          error: "发送步骤异常中断，消息未发送" };
      }
      current = task.results[index];
      current.last_trace_id = sendOperation.traceId;
      // The verified checkpoint precedes diagnostic logging and the return
      // from the executor. A failure in either must not reopen the contact.
      if (!multipart && current.status === "sent_verified") {
        result = { ok: true, send_attempted: true, state: { real_send_status: "sent_verified" } };
      }
      // The login wait and occlusion wait end with any other outcome; a later event starts afresh.
      if (String(result?.blocked_reason || "") !== "wechat_login_required") delete current.login_wait_started_at;
      const isObscuredPreSend = (reason, res) => reason === SEND_POINT_OBSCURED
        || (reason === "image_click_point_obscured" && res?.send_attempted !== true);
      if (!isObscuredPreSend(String(result?.blocked_reason || ""), result)) {
        delete current.send_point_obscured_started_at;
        delete current.send_point_wait_evidence;
      }
      if (result?.ok && result?.state?.real_send_status === "sent_verified") {
        delete task.identity_skip_streak;
        delete task.pre_send_skip_streak;
        // The composer emptying proves the click, not delivery: a contact who
        // deleted the user gets a "friend verification" notice instead.
        // A bounce seen right after the text ends the contact; otherwise look again after the last part,
        // since a notice can render late (review 2026-11-13).
        const notice = earlyNotice?.undelivered === true ? earlyNotice : typeof options.detectDeliveryNotice === "function" && lastSentWindow
          ? await Promise.resolve().then(() => options.detectDeliveryNotice({ ...lastSentWindow, message: current.message })).catch(() => null)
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
        } else if (current.needs_internal_review) {
          // A later verified part does not retroactively confirm an earlier
          // uncertain one. Show the contact in the non-retryable review list.
          current.status = "outcome_unknown_skipped";
          current.send_attempted = null;
          current.reason = "部分消息未能核验，请核对微信记录。软件不会自动重发。";
          recordSkippedResult(current, index, { reasonCode: "outcome_unknown", blockedReason: current.reason, at: now().toISOString(), traceId: sendOperation.traceId });
        } else {
          current.status = "sent_verified";
          current.verified_at = now().toISOString();
          current.reason = "发送成功并已核验";
        }
        diagnostics().event("active_touch", "delivery_notice", { checked: Boolean(notice), ok: notice?.ok === true,
          undelivered: notice?.undelivered === true, ...(notice?.kind ? { kind: notice.kind } : {}), reason: notice?.reason || "" }, { code: notice?.undelivered === true ? current.blocked_reason || "recipient_not_friend" : notice?.reason || "" });
        task.current_index = index + 1;
        keepSendInterval();
        if (task.current_index >= task.total) {
          task.status = "completed";
          task.completed_at = now().toISOString();
        } else {
          settleCheckpointProgress();
        }
        persist({ checkpoint: true });
        const deliveryStatus = current.status === "outcome_unknown_skipped" ? "outcome_unknown"
          : current.status === "recipient_unreachable_skipped" ? "recipient_unreachable" : "sent_verified";
        const completed = task.status === "completed";
        return response(completed ? "completed" : "pending", {
          ...(completed ? {} : safetyInterval(task.next_send_not_before)),
          result: { deliveryStatus, contactId: current.id, ...(!completed ? { nextEligibleAt: task.next_send_not_before } : {}) }
        });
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
        // A search or paste can finish after Pause. Keep the unattempted
        // segment in place before any skip counters or retry budgets change.
        const responsePaused = Object.hasOwn(WECHAT_RESPONSE_PAUSES, failureReason);
        const safeWindow = inputWindow(result);
        const obstruction = foregroundPauseText(safeWindow);
        if (obstruction && enabled() && failureReason !== "wechat_search_network_lookup_misclick") {
          // A global hotkey may steal focus every time. Wait for an explicit resume,
          // keeping the current segment and the existing verified receipts.
          current.status = "generated";
          current.retry_blocked = false;
          current.send_attempted = false;
          current.reason = obstruction;
          current.updated_at = now().toISOString();
          delete current.environment_recovery_started_at;
          persist();
          return response("pending", { error: obstruction, reasonCode: "wechat_foreground_obstructed",
            result: { deliveryStatus: "not_attempted", ...safeWindow } });
        }
        if (failureReason !== "wechat_search_network_lookup_misclick"
          && (responsePaused || !enabled() || failurePolicy.reasonCode === "batch_cancelled" || failurePolicy.reasonCode === "workflow_paused")) {
          current.status = "generated";
          current.retry_blocked = false;
          current.send_attempted = false;
          current.updated_at = now().toISOString();
          persist();
          return response("pending", { ...(responsePaused ? { reasonCode: failureReason } : {}),
            result: { deliveryStatus: "not_attempted" } });
        }
        if (failurePolicy.reasonCode === "wechat_window_ambiguous") return pauseBeforeSend(failurePolicy.reasonCode, result);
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
          const skipText = failureReason === "image_paste_not_accepted"
            ? String(result.error || "未能确认图片已粘贴进微信输入框") + "，未点击发送，已跳过当前联系人"
            : String(result.error || "图片发送前检查仍未通过") + "，已跳过当前联系人";
          return preSendSkip(failureReason, skipText, "", result);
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
          const skipCoverLabel = CLICK_EXPLAINED_REASONS.has(reasonCode)
            ? describeInterferingProcess(clickCause(current.search_evidence?.click_observation).click_cover_code)
            : "";
          current.reason = String(result.error || reasonCode)
            + (skipCoverLabel ? `（检测到「${skipCoverLabel}」遮挡了微信，建议先关闭后再试）` : "")
            + "，已跳过当前联系人";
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
        if (isObscuredPreSend(failurePolicy.reasonCode, result)) {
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
          current.send_point_wait_evidence = { rule_id: result.rule_id, frame_code: result.frame_code };
          current.status = "generated";
          current.reason = SEND_POINT_OBSCURED_WAIT_MESSAGE;
          current.retry_blocked = false;
          current.send_attempted = false;
          current.updated_at = now().toISOString();
          if (sendPointObscuredMaxWaitMs === 0) return pauseBeforeSend(SEND_POINT_OBSCURED, result);
          persist();
          current = task.results[index];
          return waitForSendPoint(obscuredStartedAt, result);
        }
        if (failurePolicy.classification === "environment" || WECHAT_WINDOW_PAUSE_REASONS.has(failurePolicy.reasonCode)) {
          const envStep = evaluateEnvironmentRecovery({
            result: current,
            nowMs: now().getTime(),
            nowIso: now().toISOString(),
            maxMs: ENVIRONMENT_RECOVERY_MAX_MS,
            waitMs: ENVIRONMENT_RECOVERY_WAIT_MS
          });
          if (WECHAT_WINDOW_PAUSE_REASONS.has(failurePolicy.reasonCode) && envStep.elapsedMs >= WECHAT_WINDOW_PAUSE_AFTER_MS) {
            return pauseBeforeSend(failurePolicy.reasonCode, result);
          }
          if (envStep.action === "skip") {
            return preSendSkip(failurePolicy.reasonCode, envStep.reason, failurePolicy.classification, result);
          }
          current.status = "generated";
          current.reason = envStep.reason;
          current.retry_blocked = false;
          current.send_attempted = false;
          current.updated_at = now().toISOString();
          persist();
          return response("pending", {
            retryAfterMs: envStep.waitMs,
            waitingReason: "wechat_environment_recovery",
            reasonCode: failurePolicy.reasonCode,
            result: { deliveryStatus: "not_attempted", classification: failurePolicy.classification }
          });
        }
        if (result?.send_attempted === false && !TOUCH_PRE_SEND_STOP_REASONS.has(failurePolicy.reasonCode)) {
          const preStep = evaluatePreSendRecovery({
            result: current,
            maxAttempts: PRE_SEND_RECOVERY_ATTEMPTS,
            delaysMs: PRE_SEND_RECOVERY_DELAYS_MS
          });
          if (preStep.action === "retry") {
            current.status = "generated";
            current.reason = `发送前检查未通过，正在自动恢复（${preStep.attempts}/${PRE_SEND_RECOVERY_ATTEMPTS}）`;
            current.retry_blocked = false;
            current.send_attempted = false;
            current.updated_at = now().toISOString();
            persist();
            return response("pending", {
              retryAfterMs: preStep.delayMs,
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
      return await unknownSkip(String(result?.blocked_reason || result?.reason || "send_not_verified"));
    } catch (error) {
      recoveredTaskIds.delete(id);
      reportWorkflowBlock("touch_step_exception", { error_name: String(error?.name || "Error") });
      return { status: "needs_attention", reasonCode: "touch_step_exception", progress: task ? progress() : fallback, error: String(error?.message || "触达任务读取失败") };
    } finally {
      try { cleanupPartsIfTerminal?.(); } catch {}
      try {
        if (owner) coordinator.release(owner);
      } finally {
        activeStep = false;
      }
    }
  }

  const ops = createTouchWorkflowOps({
    options,
    now,
    workflowDirectory,
    readWorkflowTask,
    loadWorkflowTask,
    isActiveStep: () => activeStep
  });
  return {
    prepareWorkflowTask,
    updateWorkflowTask: ops.updateWorkflowTask,
    hasStartedWorkflowTask: ops.hasStartedWorkflowTask,
    runWorkflowStep,
    canRetryWorkflowTask: ops.canRetryWorkflowTask,
    describeUnknownWorkflowTask: ops.describeUnknownWorkflowTask,
    resolveUnknownWorkflowTask: ops.resolveUnknownWorkflowTask,
    acknowledgeUnknownWorkflowResolution: ops.acknowledgeUnknownWorkflowResolution,
    diagnosticSnapshot: (id) => id ? readWorkflowTask(id) : null,
    receiptProgress: (id) => {
      const task = readWorkflowTask(id);
      return task && !task.integrity_error ? {
        startedAt: task.started_at, completedAt: task.completed_at,
        ...verifiedTouchProgress(task.results || [])
      } : null;
    },
    describeSkippedWorkflowTask: ops.describeSkippedWorkflowTask,
    retrySkippedWorkflowTask: ops.retrySkippedWorkflowTask,
    workflowTaskStamp: ops.workflowTaskStamp,
    describeImages: (ids = []) => ids.map((id) => options.mediaStore.describe(id)),
    importImages: (paths) => options.mediaStore.importFiles(paths)
  };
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

function createLiveTouchWorkflow({
  checkWechatResponse,
  receipts,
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
    const { signal } = args.at(-1);
    try {
      const ready = require("./line-ocr-service.cjs").lineOcrService()?.ensure();
      if (ready) await waitForPreparation(Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 5000).unref?.())]), signal);
    } catch { /* optional */ }
    if (signal?.aborted) return { ok: false, send_attempted: false, blocked_reason: "workflow_paused" };
    return fn(...args);
  } : fn;
  return createTouchWorkflow({
    checkWechatResponse,
    receipts,
    inspectSendPoint: require("../../rpa/active_touch/wechat_window_driver.cjs").inspectWechatSendPointAsync,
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
