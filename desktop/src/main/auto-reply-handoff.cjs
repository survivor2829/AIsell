const { MAX_STATE_ENTRIES } = require("./auto-reply-constants.cjs");
const { normalizeText } = require("./auto-reply-text.cjs");
const {
  handoffDeliveryState,
  handoffNeedsConfirmation,
  manualFollowupMessage,
  pendingHandoffKey
} = require("./auto-reply-state.cjs");
const { retryPolls } = require("./auto-reply-contacts.cjs");

function createHandoffManager(ctx) {
  const {
    getState,
    pendingHandoffQueue,
    setHandoffConfirmationRequired,
    now,
    save,
    publicState,
    trimMap,
    coordinator,
    sendHandoff
  } = ctx;

  function syncPendingHandoffHead() {
    const state = getState();
    state.pending_handoff = pendingHandoffQueue[0]?.metadata || state.pending_handoffs?.[0] || null;
  }

  function removePendingHandoff(key) {
    const state = getState();
    const payloadIndex = pendingHandoffQueue.findIndex((item) => item.metadata.key === key);
    if (payloadIndex >= 0) pendingHandoffQueue.splice(payloadIndex, 1);
    state.pending_handoffs = (state.pending_handoffs || []).filter((item) => pendingHandoffKey(item) !== key);
    syncPendingHandoffHead();
  }

  function addManualFollowup(metadata) {
    const state = getState();
    const key = pendingHandoffKey(metadata);
    state.manual_followups ||= [];
    if (state.manual_followups.some((item) => pendingHandoffKey(item) === key)) return false;
    state.manual_followups.push({ ...metadata, key, delivery_state: "manual_required" });
    if (state.manual_followups.length > MAX_STATE_ENTRIES) state.manual_followups.shift();
    return true;
  }

  function movePendingHandoffToManual(key) {
    const state = getState();
    const pending = (state.pending_handoffs || []).find((item) => pendingHandoffKey(item) === key)
      || pendingHandoffQueue.find((item) => item.metadata.key === key)?.metadata;
    if (!pending) return;
    addManualFollowup({ ...pending, key });
    removePendingHandoff(key);
  }

  function updateHandoffDeliveryState(key, deliveryState) {
    const state = getState();
    const normalized = handoffDeliveryState(deliveryState);
    const persisted = (state.pending_handoffs || []).find((item) => pendingHandoffKey(item) === key);
    const payload = pendingHandoffQueue.find((item) => item.metadata.key === key);
    if (persisted) persisted.delivery_state = normalized;
    if (payload) payload.metadata.delivery_state = normalized;
    syncPendingHandoffHead();
  }

  function acknowledgePendingHandoff() {
    const state = getState();
    if (!state.pending_handoff || state.last_event !== "handoff_confirmation_required") return;
    const pending = state.pending_handoff;
    const key = pendingHandoffKey(pending);
    state.handoff_notified ||= {};
    state.handoff_notified[key] = {
      contact_id: pending.contact_id,
      at: now().toISOString(),
      status: "manual_acknowledged"
    };
    removePendingHandoff(key);
    setHandoffConfirmationRequired(false);
    trimMap(state.handoff_notified);
  }

  function recoverKnownUnsentHandoffs() {
    const state = getState();
    if (pendingHandoffQueue.length) return "";
    while (state.pending_handoff && !handoffNeedsConfirmation(state.pending_handoff)) {
      const pending = state.pending_handoff;
      const key = pendingHandoffKey(pending);
      movePendingHandoffToManual(key);
    }
    return manualFollowupMessage(state.manual_followups);
  }

  function acknowledgeManualFollowup() {
    const state = getState();
    const followups = Array.isArray(state.manual_followups) ? state.manual_followups : [];
    if (!followups.length) return { ok: true, state: publicState() };
    state.handoff_notified ||= {};
    const pending = followups.shift();
    const key = pendingHandoffKey(pending);
    state.handoff_notified[key] = {
      contact_id: pending.contact_id,
      at: now().toISOString(),
      status: "manual_followup_acknowledged"
    };
    state.manual_followups = followups;
    if (state.manual_followups.length) {
      state.last_event = "handoff_manual_followup_required";
      state.last_error = manualFollowupMessage(state.manual_followups);
    } else if (state.last_event === "handoff_manual_followup_required") {
      state.last_event = state.status === "running" ? "manual_followup_acknowledged" : "paused_by_user";
      state.last_error = "";
    }
    trimMap(state.handoff_notified);
    save();
    return { ok: true, state: publicState() };
  }

  function enqueueHandoff(metadata, payload) {
    const state = getState();
    if (pendingHandoffQueue.some((item) => item.metadata.key === metadata.key)) return false;
    if (pendingHandoffQueue.length >= MAX_STATE_ENTRIES) throw new Error("人工提醒待发送队列异常，请人工检查");
    const queuedMetadata = { ...metadata, delivery_state: "queued" };
    pendingHandoffQueue.push({ metadata: queuedMetadata, ...payload });
    state.pending_handoffs ||= [];
    if (!state.pending_handoffs.some((item) => pendingHandoffKey(item) === metadata.key)) state.pending_handoffs.push(queuedMetadata);
    syncPendingHandoffHead();
    return true;
  }

  async function deliverPendingHandoff(lock, isCurrentRun) {
    const state = getState();
    const payload = pendingHandoffQueue[0];
    if (!state.pending_handoff || !payload) return "none";
    const handoffKey = payload.metadata.key;
    if (payload.pollsRemaining > 0) {
      payload.pollsRemaining -= 1;
      state.last_event = "handoff_retry_waiting";
      state.last_error = "人工提醒尚未发出，正在退避后重试";
      save();
      return "deferred";
    }
    coordinator.update(lock.lock.owner, "send-handoff");
    setHandoffConfirmationRequired(true);
    updateHandoffDeliveryState(payload.metadata.key, "sending");
    save();
    const result = await sendHandoff({
      authorized: true,
      isExecutionAllowed: isCurrentRun,
      message: payload.message,
      expectedPid: payload.expectedPid,
      sourceWindowHandle: payload.sourceWindowHandle
    });
    if (pendingHandoffQueue[0] !== payload || pendingHandoffKey(state.pending_handoff) !== handoffKey) {
      setHandoffConfirmationRequired(handoffNeedsConfirmation(state.pending_handoff));
      save();
      return "handled";
    }
    const currentRun = isCurrentRun();
    if (!result?.ok) {
      if (result?.send_attempted === false) {
        if (result?.binding_valid === false) {
          movePendingHandoffToManual(payload.metadata.key);
          setHandoffConfirmationRequired(false);
          state.last_event = "handoff_manual_followup_required";
          state.last_error = result?.error || manualFollowupMessage(state.manual_followups);
          save();
          return currentRun ? "manual" : "handled";
        }
        updateHandoffDeliveryState(payload.metadata.key, "not_attempted");
        setHandoffConfirmationRequired(false);
        payload.attempts = Number(payload.attempts || 0) + 1;
        payload.pollsRemaining = retryPolls(payload.attempts);
        if (currentRun) {
          state.last_event = "handoff_retry_pending";
          state.last_error = `人工提醒尚未发出，将自动重试：${normalizeText(result?.error || result?.blocked_reason) || "发送前校验未通过"}`;
        } else if (state.last_event === "handoff_confirmation_required") {
          state.last_event = "paused_by_user";
          state.last_error = "";
        }
        save();
        return currentRun ? "retryable" : "handled";
      } else {
        updateHandoffDeliveryState(handoffKey, "outcome_unknown");
        const unknown = payload.metadata;
        state.handoff_notified ||= {};
        state.handoff_notified[unknown.key] = {
          contact_id: unknown.contact_id,
          at: now().toISOString(),
          status: "outcome_unknown"
        };
        addManualFollowup(unknown);
        removePendingHandoff(unknown.key);
        setHandoffConfirmationRequired(false);
        state.last_event = "handoff_manual_followup_required";
        state.last_error = manualFollowupMessage(state.manual_followups);
        trimMap(state.handoff_notified);
      }
      save();
      return currentRun && state.status === "running" ? "manual" : "handled";
    }
    const pending = payload.metadata;
    state.handoff_notified ||= {};
    state.handoff_notified[pending.key] = {
      contact_id: pending.contact_id,
      at: pending.at
    };
    removePendingHandoff(pending.key);
    setHandoffConfirmationRequired(false);
    trimMap(state.handoff_notified);
    if (!currentRun && state.last_event === "handoff_confirmation_required") {
      state.last_event = "paused_by_user";
      state.last_error = "";
    } else if (state.pending_handoff) {
      state.last_event = "handoff_pending";
      state.last_error = "";
    } else {
      state.last_event = "human_handoff_sent";
      state.last_error = "";
    }
    save();
    return currentRun && state.status === "running" ? "sent" : "handled";
  }

  return {
    syncPendingHandoffHead,
    removePendingHandoff,
    addManualFollowup,
    movePendingHandoffToManual,
    updateHandoffDeliveryState,
    acknowledgePendingHandoff,
    recoverKnownUnsentHandoffs,
    acknowledgeManualFollowup,
    enqueueHandoff,
    deliverPendingHandoff
  };
}

module.exports = {
  createHandoffManager
};
