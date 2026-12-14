const { AUTO_REPLY_TRANSITIONS, assertTransition } = require("../shared/wechat-module-state.cjs");
const { diagnostics, normalizeReceiptDiagnostics } = require("./diagnostics.cjs");
const { reportFeatureOutcome } = require("./feature-outcome.cjs");
const { summarizeSendResult } = require("../shared/wechat-send-diagnostics.cjs");
const {
  AUTO_REPLY_DELIVERY_STATES,
  MANUAL_REVIEW_SEND_REASONS,
  MAX_STATE_ENTRIES,
  USER_IDLE_WAIT_REASON
} = require("./auto-reply-constants.cjs");
const { normalizeText } = require("./auto-reply-text.cjs");
const { diagnosticCode, sendDiagnosticReason } = require("./auto-reply-diagnostics.cjs");
const { manualFollowupMessage, pendingHandoffKey } = require("./auto-reply-state.cjs");
const { buildHandoffMessage, handoffMetadata, handoffReasonLabel, retryPolls } = require("./auto-reply-contacts.cjs");

async function executeCandidateSend(ctx, payload) {
  const {
    dataDir,
    activeTouchDir,
    now,
    getState,
    getWorkflowMode,
    coordinator,
    send,
    verifyIncoming,
    runStep,
    receipts,
    retryGenerations,
    pendingUnsentContexts,
    rememberConversation,
    applyTerminalDecisionState,
    retainSupersededContext,
    noteVisualSendAttempt,
    recordReplyGuard,
    clearPendingObservation,
    requeueCandidate,
    deferInterruptedReply,
    resetDailyCounter,
    addManualFollowup,
    enqueueHandoff,
    deliverPendingHandoff,
    setActivity,
    setFailureContext,
    appendDiagnostic,
    pauseWithError,
    incomingStillLatestInRecords,
    outgoingBeforeLatestIncoming,
    save,
    publicState
  } = ctx;

  const {
    lock,
    candidate,
    contact,
    conversation,
    fingerprint,
    incomingEvidence,
    generated,
    reply,
    rawContext,
    context,
    incoming,
    traceId,
    candidateSeenAt,
    conversationAliases,
    contactScope,
    retryEntry,
    handoffDelivery,
    handoffRetryError,
    isRunActive,
    isCurrentRun
  } = payload;

  const state = getState();
  const workflowMode = getWorkflowMode();

  // Generation is complete but no operation capable of sending has begun.
  // Persist that distinction so a crash here can regenerate/retry the same
  // occurrence. For visual sends, stay known-unsent until the sender
  // confirms the draft was actually written; merely launching its worker
  // must not turn a pre-click failure into an unknown delivery.
  state.processed[fingerprint].status = "ready_to_send";
  save();

  let incomingStillCurrent = true;
  let draftPhaseStarted = false;
  const isVisualCandidate = normalizeText(candidate.visualMode) === "visual_render_v1";
  const verifyCurrent = async () => {
    if (!isCurrentRun()) {
      incomingStillCurrent = false;
      return false;
    }
    const verification = await Promise.resolve(verifyIncoming(candidate, contactScope.driverOptions));
    incomingStillCurrent = verification?.ok === true;
    return incomingStillCurrent;
  };
  const beforeDraft = async () => {
    if (!isVisualCandidate) state.processed[fingerprint].status = "sending";
    setActivity("preparing_send", {
      traceId,
      action: generated.action,
      reasonCode: generated.reasonCode,
      deliveryStatus: "not_attempted",
      detailCode: isVisualCandidate ? "visual_preflight" : "verify_incoming"
    });
    save();
    draftPhaseStarted = true;
    // Visual OCR geometry can drift while AI is generating. The visual
    // sender rechecks the target conversation, exact draft, foreground
    // window and owned send button immediately before the click.
    return isVisualCandidate ? isCurrentRun() : verifyCurrent();
  };
  const shouldContinue = () => {
    if (!isCurrentRun()) {
      incomingStillCurrent = false;
      return false;
    }
    // The visual sender already re-checks the bound conversation, exact draft,
    // send button, foreground ownership and cursor immediately before clicking.
    // Re-running the pixel/line-bound incoming verifier after the draft is typed
    // is invalid because the expanded input area can legitimately reflow the chat.
    return draftPhaseStarted && !isVisualCandidate ? verifyCurrent() : true;
  };
  coordinator.update(lock.lock.owner, "send-reply");
  const deliveryAttempt = Math.min(100, Math.max(1, Number(retryEntry?.attempts || 0) + 1));
  const sendStartedAt = Date.now();
  setActivity("sending", {
    traceId,
    action: generated.action,
    reasonCode: generated.reasonCode,
    deliveryStatus: "not_attempted",
    detailCode: isVisualCandidate ? "visual_send_started" : "send_started"
  });
  appendDiagnostic("reply_send_started", {
    phase: "send",
    code: isVisualCandidate ? "visual_send_started" : "send_started",
    traceId,
    action: generated.action,
    reasonCode: generated.reasonCode,
    delivery_attempt: deliveryAttempt,
    outcome: "not_attempted",
    side_effect: "none",
    retryability: "safe_retry",
    failure_stage: "send",
    pid: candidate.pid,
    hWnd: candidate.hWnd
  });
  const result = await send({
    baseDir: dataDir,
    contactsDir: activeTouchDir,
    authorized: true,
    windowMinIdleMs: 0,
    contactId: contact.id,
    frozenContact: contact,
    message: reply,
    attemptId: fingerprint,
    expectedIncomingMessage: candidate.message,
    expectedIncomingRuntimeId: candidate.runtimeId,
    expectedIncomingMessageSignature: candidate.messageSignature,
    visualMode: String(candidate.visualMode || ""),
    expectedPid: candidate.pid,
    expectedHWnd: candidate.hWnd,
    expectedConversation: candidate.conversation,
    expectedConversationEvidence: candidate.conversationEvidence || candidate.conversation,
    expectedConversationAliases: conversationAliases,
    exactConversationMatch: contactScope.strict,
    senderConfirmedByRecords: ["unresolved", "database_unread_sender"].includes(normalizeText(candidate.headerState)),
    incomingConfirmedByRecords: incomingStillLatestInRecords(contact, candidateSeenAt),
    recordedEarlierOutgoing: outgoingBeforeLatestIncoming(contact, candidateSeenAt),
    messageDriven: candidate.messageDriven === true,
    beforeSend: () => {
      if (!isCurrentRun()) return false;
      if (isVisualCandidate) {
        // This durable guard must succeed before the final click worker starts.
        state.processed[fingerprint].status = "sending";
        save();
      }
      return true;
    },
    onTransition: (transition) => {
      const delivery = diagnosticCode(transition, "");
      const phase = ({
        prepared: "prepared",
        clicked: "clicked",
        sent_verified: "sent_verified",
        outcome_unknown: "error"
      })[delivery] || "sending";
      setActivity(phase, {
        traceId,
        action: generated.action,
        reasonCode: generated.reasonCode,
        deliveryStatus: AUTO_REPLY_DELIVERY_STATES.has(delivery) ? delivery : "not_attempted",
        detailCode: delivery || "sending"
      });
    },
    beforeDraft,
    shouldContinue,
    isExecutionAllowed: isRunActive,
    runStep: (command, args) => runStep(command, args, lock.lock.owner)
  });
  const screenOutcomeUnknown = normalizeText(result?.send_result) === "outcome_unknown"
    || result?.outcomeUnknown === true;
  const screenVerified = result?.ok === true && !screenOutcomeUnknown;
  // A reply the screen could not confirm is settled by WeChat's message records: on record
  // for this contact since the send began means it was sent.
  let databaseReceipt = null;
  if (!screenVerified && (screenOutcomeUnknown || result?.send_attempted !== false) && !/^visual-inbound-/u.test(String(contact.id))) {
    try {
      const confirmed = receipts()?.confirmSent(contact.id, Math.floor(sendStartedAt / 1000) - 5, { kind: "text", text: reply });
      databaseReceipt = typeof confirmed === "boolean" ? confirmed : null;
    } catch { databaseReceipt = null; }
  }
  const explicitOutcomeUnknown = screenOutcomeUnknown && databaseReceipt !== true;
  const sendVerified = screenVerified || databaseReceipt === true;
  const sendTimings = result?.send_diagnostics?.timings || {};
  const sendWorker = result?.send_diagnostics?.worker;
  const sendReceipt = normalizeReceiptDiagnostics({ receipt: result?.send_diagnostics?.receipt });
  const sendEnvelope = summarizeSendResult(result, { stage: "send" });
  const sendDiagnostic = explicitOutcomeUnknown
    ? { code: "outcome_unknown", ref: "" }
    : sendVerified
      ? { code: "sent_verified", ref: "" }
      : sendDiagnosticReason(result?.blocked_reason);
  setActivity(sendVerified ? "sent_verified" : explicitOutcomeUnknown ? "error" : "sending", {
    traceId,
    action: generated.action,
    reasonCode: generated.reasonCode,
    deliveryStatus: sendVerified ? "sent_verified" : explicitOutcomeUnknown ? "outcome_unknown" : result?.send_result || "not_attempted",
    detailCode: sendDiagnostic.code
  });
  appendDiagnostic("reply_send_finished", {
    phase: "send",
    code: sendDiagnostic.code,
    reasonRef: sendDiagnostic.ref,
    traceId,
    action: generated.action,
    reasonCode: generated.reasonCode,
    delivery_attempt: deliveryAttempt,
    duration_ms: Date.now() - sendStartedAt,
    send_phase: result?.send_diagnostics?.phase || "",
    verification_mode: result?.verification_mode || "",
    send_attempted: result?.send_attempted,
    send_result: result?.send_result,
    database_receipt: String(databaseReceipt),
    ...(!sendVerified ? { local_raw: result } : {}),
    input_read_reason: sendEnvelope.input_read_reason,
    outcome: sendEnvelope.outcome,
    side_effect: sendEnvelope.side_effect,
    retryability: sendEnvelope.retryability,
    failure_stage: sendEnvelope.failure_stage,
    draft_phase_started: draftPhaseStarted,
    composer_touched: result?.composer_touched,
    draft_stage: result?.draft_stage,
    incoming_change_kind: result?.incoming_change_kind,
    preflight_ms: sendTimings.preflight_ms,
    draft_ms: sendTimings.draft_ms,
    before_send_ms: sendTimings.before_send_ms,
    send_ms: sendTimings.send_ms,
    total_ms: sendTimings.total_ms,
    required_idle_ms: result?.send_diagnostics?.required_idle_ms,
    observed_idle_ms: result?.send_diagnostics?.observed_idle_ms,
    worker: sendWorker,
    receipt_ocr_text: result?.send_diagnostics?.receipt_evidence?.observed_text || "",
    receipt_match_mode: result?.send_diagnostics?.receipt_evidence?.match_mode || "",
    receipt_edit_distance: result?.send_diagnostics?.receipt_evidence?.edit_distance,
    receipt_maximum_length: result?.send_diagnostics?.receipt_evidence?.maximum_length,
    ...sendReceipt,
    pid: result?.pid || candidate.pid,
    hWnd: result?.hWnd || candidate.hWnd
  });

  if (!isCurrentRun() && result?.blocked_reason === "batch_cancelled" && result?.send_attempted === false) {
    return deferInterruptedReply(fingerprint, candidate);
  }
  if (!isCurrentRun() && result?.blocked_reason === "batch_cancelled") {
    retryGenerations.delete(fingerprint);
    state.processed[fingerprint].status = "cancelled";
    clearPendingObservation(candidate);
    save();
    return publicState();
  }
  if (!isCurrentRun()) {
    retryGenerations.delete(fingerprint);
    if (sendVerified) {
      const staleSentAt = now();
      resetDailyCounter(staleSentAt);
      state.processed[fingerprint].status = "sent_verified";
      state.reply_count += 1;
      rememberConversation(contact.id, context, reply);
      applyTerminalDecisionState(contact.id, generated.action);
      const turnEpoch = noteVisualSendAttempt(candidate, result);
      recordReplyGuard(contact, candidate, fingerprint, incomingEvidence, staleSentAt, "sent_verified", turnEpoch);
      clearPendingObservation(candidate);
      if (workflowMode) {
        state.status = assertTransition(AUTO_REPLY_TRANSITIONS, state.status || "running", "paused", "auto_reply");
        state.last_event = "workflow_paused";
        state.last_error = "";
        setActivity("paused", { deliveryStatus: "sent_verified", detailCode: "workflow_paused" });
      } else {
        pauseWithError("stale_run_send_paused", "旧运行轮次在暂停后仍完成了发送，请人工检查");
      }
      reportFeatureOutcome(diagnostics(), { module: "auto_reply", taskKind: "auto_reply", status: "succeeded", traceId });
    } else if (result?.send_attempted !== false || explicitOutcomeUnknown) {
      state.processed[fingerprint].status = "outcome_unknown";
      pendingUnsentContexts.delete(contact.id);
      applyTerminalDecisionState(contact.id, generated.action);
      const turnEpoch = noteVisualSendAttempt(candidate, result, true);
      recordReplyGuard(contact, candidate, fingerprint, incomingEvidence, now(), "outcome_unknown", turnEpoch);
      clearPendingObservation(candidate);
      setFailureContext({
        phase: "send",
        code: normalizeText(result?.blocked_reason || result?.error) || "send_outcome_unknown",
        send_phase: result?.send_diagnostics?.phase,
        send_attempted: result?.send_attempted,
        send_result: result?.send_result,
        draft_phase_started: draftPhaseStarted,
        recovery_action: "manual_check_required",
        ...sendReceipt
      });
      if (workflowMode) {
        state.status = assertTransition(AUTO_REPLY_TRANSITIONS, state.status || "running", "paused", "auto_reply");
        state.last_event = "workflow_paused";
        state.last_error = "";
        setActivity("paused", { deliveryStatus: "outcome_unknown", detailCode: "workflow_paused" });
      } else pauseWithError("send_outcome_unknown_paused", result?.blocked_reason || result?.error || "自动回复发送结果无法确认");
    } else if (MANUAL_REVIEW_SEND_REASONS.has(normalizeText(result?.blocked_reason || result?.error))) {
      // Someone may be typing a manual reply; as on the current-run path,
      // never answer that conversation automatically.
      state.processed[fingerprint].status = "cancelled";
      clearPendingObservation(candidate);
    } else {
      return deferInterruptedReply(fingerprint, candidate);
    }
    save();
    return publicState();
  }
  if (!explicitOutcomeUnknown && (!incomingStillCurrent || new Set(["incoming_message_changed", "visual_send_incoming_changed"]).has(normalizeText(result?.blocked_reason)))) {
    retryGenerations.delete(fingerprint);
    if (result?.send_attempted === false
      && result?.composer_touched === false
      && normalizeText(result?.incoming_change_kind) === "proven_different") {
      retainSupersededContext(contact.id, context, candidate);
    }
    state.processed[fingerprint].status = "cancelled";
    clearPendingObservation(candidate);
    state.last_failure_context = null;
    state.last_event = "manual_reply_or_message_changed";
    state.last_error = "";
    save();
    return publicState();
  }
  if (!sendVerified) {
    if (result?.send_attempted === false && !explicitOutcomeUnknown) {
      const sendCode = normalizeText(result?.blocked_reason || result?.error) || "send_failed";
      const sendDiagnostics = result?.send_diagnostics || {};
      // `beforeDraft` only means the controller handed control to the
      // sender; it does not prove a paste or click happened. A no-click
      // failure remains retryable unless the sender explicitly observed
      // somebody typing in the WeChat composer. Treating an absent
      // composer_touched flag as manual input was the source of lost
      // replies when the PowerShell worker failed before doing anything.
      const requiresManualReview = MANUAL_REVIEW_SEND_REASONS.has(sendCode);
      if (requiresManualReview) {
        retryGenerations.delete(fingerprint);
        pendingUnsentContexts.delete(contact.id);
        state.processed[fingerprint].status = "cancelled";
        clearPendingObservation(candidate);
        if (generated.action === "handoff") {
          applyTerminalDecisionState(contact.id, generated.action);
          const metadata = handoffMetadata({ contactId: contact.id, context: rawContext, conversation, at: now() });
          if (!state.handoff_notified?.[metadata.key]) addManualFollowup(metadata);
          state.last_event = "handoff_manual_followup_required";
          state.last_error = manualFollowupMessage(state.manual_followups);
        } else {
          state.last_event = "manual_intervention_required";
          state.last_error = sendCode === "visual_send_before_send_failed"
            ? "回复尚未发送；发送前状态保存失败，请人工核对微信输入框中的草稿"
            : "";
        }
        setFailureContext({
          phase: "send",
          code: sendCode,
          send_phase: sendDiagnostics.phase,
          send_attempted: false,
          send_result: result?.send_result,
          draft_phase_started: draftPhaseStarted,
          composer_touched: result?.composer_touched,
          draft_stage: result?.draft_stage,
          incoming_change_kind: result?.incoming_change_kind,
          recovery_action: "manual_review_required",
          required_idle_ms: sendDiagnostics.required_idle_ms,
          observed_idle_ms: sendDiagnostics.observed_idle_ms,
          preflight_ms: sendDiagnostics.timings?.preflight_ms
        });
        appendDiagnostic("reply_manual_review_required", {
          phase: "send",
          code: sendDiagnostic.code,
          reasonRef: sendDiagnostic.ref,
          traceId,
          action: generated.action,
          reasonCode: generated.reasonCode,
          delivery_attempt: deliveryAttempt,
          send_phase: sendDiagnostics.phase,
          send_attempted: false,
          send_result: result?.send_result,
          draft_phase_started: draftPhaseStarted,
          composer_touched: result?.composer_touched,
          draft_stage: result?.draft_stage,
          incoming_change_kind: result?.incoming_change_kind,
          recovery_action: "manual_review_required",
          required_idle_ms: sendDiagnostics.required_idle_ms,
          observed_idle_ms: sendDiagnostics.observed_idle_ms,
          worker: sendWorker
        });
        setActivity("manual_review", {
          traceId,
          action: generated.action,
          reasonCode: generated.reasonCode,
          deliveryStatus: "not_attempted",
          detailCode: sendDiagnostic.code
        });
      } else {
        const attempts = Number(retryEntry?.attempts || 0) + 1;
        retryGenerations.set(fingerprint, { generated, attempts, pollsRemaining: retryPolls(attempts) });
        if (retryGenerations.size > MAX_STATE_ENTRIES) retryGenerations.delete(retryGenerations.keys().next().value);
        state.processed[fingerprint].status = "retryable";
        const retryQueued = requeueCandidate(candidate);
        if (retryQueued) {
          state.last_event = "send_retry_pending";
          const waitingForUserIdle = sendCode === USER_IDLE_WAIT_REASON;
          if (waitingForUserIdle) {
            state.scan_health = "waiting";
            state.last_scan_reason = USER_IDLE_WAIT_REASON;
            state.consecutive_scan_failures = 0;
          }
          setFailureContext({
            phase: "send",
            code: sendCode,
            send_phase: sendDiagnostics.phase,
            send_attempted: false,
            send_result: result?.send_result,
            draft_phase_started: draftPhaseStarted,
            composer_touched: result?.composer_touched,
            draft_stage: result?.draft_stage,
            incoming_change_kind: result?.incoming_change_kind,
            recovery_action: waitingForUserIdle ? "wait_for_idle_and_retry" : "retry_pending",
            retry_attempt: attempts,
            retry_polls_remaining: retryPolls(attempts),
            required_idle_ms: sendDiagnostics.required_idle_ms,
            observed_idle_ms: sendDiagnostics.observed_idle_ms,
            preflight_ms: sendDiagnostics.timings?.preflight_ms
          });
          state.last_error = waitingForUserIdle ? "" : "本次回复尚未发出，正在重新校验微信输入框后重试";
          setActivity(waitingForUserIdle ? "waiting" : "retrying", {
            traceId,
            action: generated.action,
            reasonCode: generated.reasonCode,
            deliveryStatus: "not_attempted",
            detailCode: sendDiagnostic.code
          });
          appendDiagnostic("reply_retry_enqueued", {
            phase: "send",
            code: sendDiagnostic.code,
            reasonRef: sendDiagnostic.ref,
            traceId,
            action: generated.action,
            reasonCode: generated.reasonCode,
            delivery_attempt: deliveryAttempt,
            send_phase: sendDiagnostics.phase,
            send_attempted: false,
            send_result: result?.send_result,
            draft_phase_started: draftPhaseStarted,
            composer_touched: result?.composer_touched,
            draft_stage: result?.draft_stage,
            incoming_change_kind: result?.incoming_change_kind,
            recovery_action: waitingForUserIdle ? "wait_for_idle_and_retry" : "retry_pending",
            retry_attempt: attempts,
            retry_polls_remaining: retryPolls(attempts),
            required_idle_ms: sendDiagnostics.required_idle_ms,
            observed_idle_ms: sendDiagnostics.observed_idle_ms,
            preflight_ms: sendDiagnostics.timings?.preflight_ms,
            worker: sendWorker,
            pid: result?.pid || candidate.pid,
            hWnd: result?.hWnd || candidate.hWnd
          });
        } else {
          setFailureContext({
            phase: "send",
            code: sendCode,
            send_phase: sendDiagnostics.phase,
            send_attempted: false,
            send_result: result?.send_result,
            draft_phase_started: draftPhaseStarted,
            draft_stage: result?.draft_stage,
            recovery_action: "manual_check_required",
            required_idle_ms: sendDiagnostics.required_idle_ms,
            observed_idle_ms: sendDiagnostics.observed_idle_ms,
            preflight_ms: sendDiagnostics.timings?.preflight_ms
          });
          setActivity("error", {
            traceId,
            action: generated.action,
            reasonCode: generated.reasonCode,
            deliveryStatus: "not_attempted",
            detailCode: sendDiagnostic.code
          });
          pauseWithError("send_retry_queue_paused", "回复尚未发出，但安全重试队列不可用，请人工检查后再启动");
        }
      }
    } else {
      retryGenerations.delete(fingerprint);
      state.processed[fingerprint].status = "outcome_unknown";
      pendingUnsentContexts.delete(contact.id);
      applyTerminalDecisionState(contact.id, generated.action);
      const turnEpoch = noteVisualSendAttempt(candidate, result, true);
      recordReplyGuard(contact, candidate, fingerprint, incomingEvidence, now(), "outcome_unknown", turnEpoch);
      clearPendingObservation(candidate);
      setFailureContext({
        phase: "send",
        code: normalizeText(result?.blocked_reason || result?.error) || "send_outcome_unknown",
        send_phase: result?.send_diagnostics?.phase,
        send_attempted: result?.send_attempted,
        send_result: result?.send_result,
        draft_phase_started: draftPhaseStarted,
        recovery_action: "manual_check_required",
        required_idle_ms: result?.send_diagnostics?.required_idle_ms,
        observed_idle_ms: result?.send_diagnostics?.observed_idle_ms,
        preflight_ms: result?.send_diagnostics?.timings?.preflight_ms,
        ...sendReceipt
      });
      if (workflowMode) {
        state.last_event = "send_outcome_unknown_assumed_sent";
        state.last_error = "";
        appendDiagnostic("reply_outcome_assumed_sent", {
          phase: "send",
          code: normalizeText(result?.blocked_reason || result?.error) || "send_outcome_unknown",
          traceId,
          database_receipt: String(databaseReceipt),
          needs_internal_review: true
        });
      } else pauseWithError("send_outcome_unknown_paused", result?.blocked_reason || result?.error || "自动回复发送结果无法确认");
    }
    save();
    return publicState();
  }

  const sentAt = now();
  retryGenerations.delete(fingerprint);
  resetDailyCounter(sentAt);
  state.processed[fingerprint].status = "sent_verified";
  state.reply_count += 1;
  rememberConversation(contact.id, context, reply);
  applyTerminalDecisionState(contact.id, generated.action);
  const turnEpoch = noteVisualSendAttempt(candidate, result);
  recordReplyGuard(contact, candidate, fingerprint, incomingEvidence, sentAt, "sent_verified", turnEpoch);
  clearPendingObservation(candidate);
  state.last_event = "reply_sent_verified";
  state.last_error = "";
  state.last_failure_context = null;
  state.system_error = null;
  setActivity("sent_verified", {
    traceId,
    action: generated.action,
    reasonCode: generated.reasonCode,
    deliveryStatus: "sent_verified",
    detailCode: generated.action === "handoff" ? "handoff_reply_sent" : "sent_verified"
  });
  reportFeatureOutcome(diagnostics(), { module: "auto_reply", taskKind: "auto_reply", status: "succeeded", traceId });
  let handoffCreated = false;
  if (generated.action === "handoff") {
    const reason = handoffReasonLabel(generated.reasonCode);
    const metadata = handoffMetadata({ contactId: contact.id, context: rawContext, conversation, at: sentAt });
    const handoffKey = metadata.key;
    if (!state.handoff_notified?.[handoffKey] && !state.manual_followups?.some((item) => pendingHandoffKey(item) === handoffKey)) {
      if (contactScope.strict) {
        addManualFollowup(metadata);
        state.last_event = "handoff_manual_followup_required";
        state.last_error = manualFollowupMessage(state.manual_followups);
      } else {
        handoffCreated = enqueueHandoff(metadata, {
          message: buildHandoffMessage({ conversation, reason, latest: incoming, at: sentAt }),
          expectedPid: candidate.pid,
          sourceWindowHandle: candidate.hWnd,
          attempts: 0,
          pollsRemaining: 0
        });
        if (handoffCreated) state.last_event = "handoff_pending";
      }
    }
  }
  save();
  if (!handoffCreated) {
    if (["retryable", "deferred"].includes(handoffDelivery) && state.pending_handoff) {
      state.last_event = handoffDelivery === "retryable" ? "handoff_retry_pending" : "handoff_retry_waiting";
      state.last_error = handoffRetryError;
      save();
      return publicState();
    }
    return publicState();
  }
  if (!isCurrentRun()) return publicState();
  if (handoffDelivery !== "none") return publicState();
  await deliverPendingHandoff(lock, isCurrentRun);
  return publicState();
}

module.exports = {
  executeCandidateSend
};
