const { AUTO_REPLY_TRANSITIONS, assertTransition, canMutateDeliveryState } = require("../shared/wechat-module-state.cjs");
const { foregroundPauseText } = require("../shared/wechat-foreground.cjs");
const { WECHAT_RESPONSE_PAUSES } = require("../shared/wechat-preparation.cjs");

const crypto = require("node:crypto");
const { diagnostics } = require("./diagnostics.cjs");
const path = require("node:path");
const { readContacts } = require("../../rpa/active_touch/state_machine.cjs");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const {
  POLL_INTERVAL_MS,
  UNRESOLVED_TITLE_RECENT_SECONDS,
  UNREAD_SENDER_RECENT_SECONDS,
  FAST_RECHECK_MS,
  AUTO_REPLY_STATE_VERSION,
  MAX_STATE_ENTRIES,
  USER_IDLE_WAIT_REASON,
  CONTACT_GENERATION_FAILURES,
  TRANSIENT_SCAN_FENCE_REASONS,
  RETRYABLE_CURRENT_SESSION_REASONS,
  PENDING_OBSERVATION_REASONS,
  FATAL_STARTUP_PRIME_REASONS,
  TERMINAL_PENDING_OBSERVATION_REASONS,
  STRICT_SCOPE_WINDOW_RESET_REASONS
} = require("./auto-reply-constants.cjs");
const {
  normalizeText,
  expertDocuments,
  normalizeAutoReplyDecision,
  isReplyableText,
  isSafeReplyText,
  safeContextSuffix
} = require("./auto-reply-text.cjs");
const {
  sanitizeSystemError,
  diagnosticCode,
  sendDiagnosticReason,
  normalizeAiWarningCode
} = require("./auto-reply-diagnostics.cjs");
const {
  readJson,
  dayKey,
  handoffInterruptedMessage,
  handoffNeedsConfirmation,
  manualFollowupMessage,
  pendingHandoffKey,
  normalizePendingObservation,
  normalizeFailureContext,
  migrateState
} = require("./auto-reply-state.cjs");
const {
  compactConversationAlias,
  contactConversationAliases,
  autoReplyConversationAliases,
  eligibleContacts,
  testContactLabel,
  testContactScopeOptions,
  resolveTestContactScope,
  normalizedContext,
  fingerprintFor,
  contactForAutoReplyConversation,
  incomingEvidenceFor,
  isTerminalProcessed,
  exceedsRateLimit,
  resolveWorkflowContactScope
} = require("./auto-reply-contacts.cjs");
const { createAutoReplyFloatingWindow } = require("./auto-reply-window.cjs");
const { createHandoffManager } = require("./auto-reply-handoff.cjs");
const { createAutoReplyTelemetry } = require("./auto-reply-telemetry.cjs");
const { createAutoReplyWorkflowAdapter } = require("./auto-reply-workflow.cjs");
const { executeCandidateSend } = require("./auto-reply-send.cjs");

const consumedClickTokens = new Set();

function createAutoReplyController(options = {}) {
  // The message being answered is still the conversation's newest one: WeChat's records show the
  // contact's message last, and nothing newer arrived after this occurrence was picked up. Lets the
  // send go ahead when the screen cannot read the latest bubble back.
  function incomingStillLatestInRecords(contact, seenAt) {
    if (/^visual-inbound-/u.test(String(contact?.id))) return false;
    try {
      const rows = receipts()?.messagesWith(contact.id, Math.floor(seenAt / 1000) - UNRESOLVED_TITLE_RECENT_SECONDS);
      const latest = Array.isArray(rows) ? rows.at(-1) : null;
      return Boolean(latest && latest.sender === contact.id && latest.createTime * 1000 <= seenAt + 2000);
    } catch { return false; }
  }
  // Our own texts WeChat recorded before the customer's latest message. On WeChat
  // 4.2 a screen read can miss a short customer bubble ("您好") and see one of
  // these older green bubbles as the latest message (2026-11-04); with the
  // records confirming the customer spoke last, that is unread text, not a reply.
  function outgoingBeforeLatestIncoming(contact, seenAt) {
    if (/^visual-inbound-/u.test(String(contact?.id))) return [];
    try {
      const rows = receipts()?.messagesWith(contact.id, Math.floor(seenAt / 1000) - 24 * 60 * 60);
      const latest = Array.isArray(rows) ? rows.at(-1) : null;
      if (!latest || latest.sender !== contact.id || latest.createTime * 1000 > seenAt + 2000) return [];
      return rows.filter((row) => row.sender && row.sender !== contact.id && Number(row.localType) === 1
        && row.createTime <= latest.createTime && String(row.content || "").trim())
        .slice(-3).map((row) => String(row.content).slice(0, 500));
    } catch { return []; }
  }
  // WeChat's own message records (injected in self-checks); null when they cannot be read.
  const receipts = () => {
    if (options.receipts !== undefined) return options.receipts;
    try { return require("../../rpa/wechat_db/wechat-db.cjs").receiptsForDataRoot(path.join(String(options.dataDir || ""), "..")); } catch { return null; }
  };
  const dataDir = String(options.dataDir || "");
  const activeTouchDir = String(options.activeTouchDir || "");
  const stateFile = path.join(dataDir, "auto-reply-state.json");
  const diagnosticLogFile = path.join(dataDir, "auto-reply-diagnostics.jsonl");
  const diagnosticRunId = crypto.randomBytes(8).toString("hex");
  let scanTraceId = crypto.randomUUID();
  const diagnosticTraceSecret = crypto.randomBytes(32);
  const coordinator = options.coordinator;
  const deepSeekClient = options.deepSeekClient;
  const expertStore = options.expertStore;
  const send = options.send;
  const sendHandoff = options.sendHandoff;
  const runStep = options.runStep;
  const scanIncoming = options.scanIncoming || require("../../rpa/active_touch/wechat_auto_reply_driver.cjs").scanWechatIncoming;
  const primeIncoming = options.primeIncoming || scanIncoming.primeBaselines;
  const verifyIncoming = options.verifyIncoming || require("../../rpa/active_touch/wechat_auto_reply_driver.cjs").verifyWechatIncoming;
  const schedule = options.schedule || setTimeout;
  const cancelSchedule = options.cancelSchedule || clearTimeout;
  const now = options.now || (() => new Date());
  const onStateChange = typeof options.onStateChange === "function" ? options.onStateChange : null;
  const passport = options.passport || null;
  const passportFailureSignatures = new Set();
  const passportResults = new Map();
  const singleContactScopeRequired = options.singleContactScopeRequired === true;
  const rawState = readJson(stateFile, null);
  let state = migrateState(rawState, now());
  if (rawState && (
    rawState.version !== AUTO_REPLY_STATE_VERSION
    || rawState.status === "running"
    || rawState.status === "starting"
    || Object.hasOwn(rawState, "last_ai_warning_code")
    || Object.hasOwn(rawState, "last_ai_warning")
    || JSON.stringify(rawState.system_error || null) !== JSON.stringify(state.system_error || null)
    || Object.values(rawState.processed || {}).some((entry) => normalizeText(entry?.status) === "sending")
    || JSON.stringify(rawState.reply_guards || {}) !== JSON.stringify(state.reply_guards || {})
    || JSON.stringify(rawState.contact_states || {}) !== JSON.stringify(state.contact_states || {})
    || JSON.stringify(rawState.last_failure_context || null) !== JSON.stringify(state.last_failure_context || null)
    || rawState.daily_date !== state.daily_date
    || Number(rawState.reply_count) !== state.reply_count
    || Boolean(rawState.pending_handoff) && (
      rawState.status !== state.status
      || rawState.last_event !== state.last_event
      || rawState.last_error !== state.last_error
      || rawState.pending_handoff?.key !== state.pending_handoff?.key
    )
  )) {
    state.updated_at = now().toISOString();
    writeJsonAtomic(stateFile, state);
  }
  let timer = null;
  let scanActive = false;
  let runEpoch = 0;
  let starting = false;
  let primeRetryNeeded = false;
  let activeTestContactScope = null;
  let workflowMode = false;
  let workflowRecipients = [];
  let workflowIsEnabled = () => false;
  let workflowStepActive = false;
  let workflowStartPending = true;
  let workflowPauseGeneration = 0;
  let restoreWorkflowChatSurface = true;
  let workflowHandled = false;
  let workflowProgress = null;
  const retryDelays = [30_000, 120_000, 300_000];
  let availableTestContactOptions = singleContactScopeRequired ? testContactScopeOptions(activeTouchDir) : [];
  const pendingHandoffQueue = [];
  const retryGenerations = new Map();
  // Customer text stays in memory only. Durable state keeps opaque occurrence
  // evidence, while this cache carries preceding turns when the visual
  // adapter supplies only the current incoming batch.
  const conversationHistories = new Map();
  // A customer may add a second bubble while the first answer is still being
  // generated. Keep the superseded user turns in memory only so the next
  // decision answers the combined question without persisting customer text.
  const pendingUnsentContexts = new Map();
  let handoffConfirmationRequired = handoffNeedsConfirmation(state.pending_handoff);

  const telemetry = createAutoReplyTelemetry({
    diagnosticLogFile,
    diagnosticRunId,
    diagnosticTraceSecret,
    passport,
    passportFailureSignatures,
    passportResults,
    retryDelays,
    now,
    getState: () => state,
    getWorkflowMode: () => workflowMode,
    getWorkflowProgress: () => workflowProgress,
    setWorkflowStartPending: (value) => { workflowStartPending = value; },
    getScanTraceId: () => scanTraceId,
    notifyStateChange
  });
  const {
    setActivity,
    setFailureContext,
    clearRecoveredScanFailureContext,
    occurrenceTraceId,
    candidateTraceId,
    appendScanObservation,
    appendDiagnostic,
    markWechatBusy,
    recordScanResult,
    recordWorkflowScanStats,
    resetWorkflowBackoff,
    enterWorkflowBackoff,
    backoffResult,
    getWorkflowBackoff,
    clearWorkflowBackoffUntil,
    clearWorkflowDiagnosticCache
  } = telemetry;

  function contactState(contactId) {
    return state.contact_states?.[normalizeText(contactId)] || { clarify_pending: false, human_owned: false };
  }

  function updateContactState(contactId, patch) {
    const key = normalizeText(contactId);
    if (!key) return;
    state.contact_states ||= {};
    const next = { ...contactState(key), ...patch };
    if (!next.clarify_pending && !next.human_owned) delete state.contact_states[key];
    else state.contact_states[key] = {
      clarify_pending: next.clarify_pending === true,
      human_owned: next.human_owned === true
    };
    trimMap(state.contact_states);
  }

  function applyTerminalDecisionState(contactId, action) {
    if (action === "clarify") updateContactState(contactId, { clarify_pending: true });
    else if (action === "handoff") updateContactState(contactId, { clarify_pending: false, human_owned: true });
    else if (action === "answer") updateContactState(contactId, { clarify_pending: false });
  }

  function heldContacts() {
    const heldContactIds = Object.entries(state.contact_states || {})
      .filter(([, value]) => value?.human_owned === true)
      .map(([contactId]) => contactId);
    if (!heldContactIds.length) return [];
    const contactsById = new Map(readContacts(activeTouchDir).map((contact) => [normalizeText(contact?.id), contact]));
    return heldContactIds.map((contactId) => ({
      id: contactId,
      label: contactsById.has(contactId) ? testContactLabel(contactsById.get(contactId)) : `客户 ${crypto.createHash("sha256").update(contactId).digest("hex").slice(0, 6)}`
    }));
  }

  function mergedConversationContext(contactId, observedContext, candidate) {
    const remembered = conversationHistories.get(contactId) || [];
    const pending = pendingUnsentContexts.get(contactId);
    const currentRuntimeId = normalizeText(candidate?.runtimeId);
    const includePending = pending
      && normalizeText(pending.runtimeId)
      && normalizeText(pending.runtimeId) !== currentRuntimeId;
    const incomingBatch = candidate?.contextKind === "incoming_batch";
    // Several incoming bubbles are still only the latest customer turn, not
    // complete conversation history. Preserve earlier answered turns, then
    // merge any overlapping unsent batch without relying on mutable OCR keys.
    const previous = includePending ? pending.context : remembered;
    let combined = observedContext;
    if (incomingBatch) {
      let overlap = Math.min(previous.length, observedContext.length);
      while (overlap > 0 && !observedContext.slice(0, overlap).every((item, index) => {
        const preceding = previous[previous.length - overlap + index];
        return preceding.role === item.role && normalizeText(preceding.content) === normalizeText(item.content);
      })) overlap -= 1;
      combined = [...previous, ...observedContext.slice(overlap)];
    } else if (observedContext.length === 1) {
      // A legacy single-bubble observation is a new occurrence; equal wording
      // alone must not erase a genuinely repeated customer message.
      combined = [...previous, ...observedContext];
    }
    return safeContextSuffix(combined.slice(-12));
  }

  function rememberConversation(contactId, context, reply) {
    const assistant = normalizeText(reply);
    if (!assistant) return;
    conversationHistories.set(contactId, [
      ...context,
      { role: "assistant", content: assistant, key: "" }
    ].slice(-12));
    pendingUnsentContexts.delete(contactId);
  }

  function retainSupersededContext(contactId, context, candidate) {
    const runtimeId = normalizeText(candidate?.runtimeId);
    if (!contactId || !runtimeId || !Array.isArray(context) || !context.length) return;
    pendingUnsentContexts.set(contactId, {
      runtimeId,
      context: context
        .filter((item) => item?.role && normalizeText(item?.content))
        .map((item) => ({ role: item.role, content: normalizeText(item.content), key: normalizeText(item.key) }))
        .slice(-12)
    });
  }

  function notifyStateChange() {
    if (onStateChange) {
      try {
        onStateChange(publicState());
      } catch {
        // Renderer updates are best effort; durable state remains authoritative.
      }
    }
  }

  function save() {
    state.updated_at = now().toISOString();
    writeJsonAtomic(stateFile, state);
    notifyStateChange();
  }

  function publicState() {
    const manualWarning = manualFollowupMessage(state.manual_followups);
    const showManualWarning = Boolean(manualWarning) && !normalizeText(state.last_error);
    return {
      status: state.status,
      reply_count: state.reply_count,
      last_event: showManualWarning ? "handoff_manual_followup_required" : state.last_event,
      last_error: showManualWarning ? manualWarning : state.last_error,
      system_error: state.system_error && typeof state.system_error === "object" ? { ...state.system_error } : null,
      held_contacts: heldContacts(),
      last_failure_context: normalizeFailureContext(state.last_failure_context),
      scan_health: state.scan_health,
      last_scan_at: state.last_scan_at,
      last_scan_success_at: state.last_scan_success_at,
      last_scan_reason: state.last_scan_reason,
      consecutive_scan_failures: state.consecutive_scan_failures,
      pending_retry_count: Math.max(0, Number(state.pending_observation?.attempts) || 0),
      activity: { ...telemetry.getActivity() },
      ...(singleContactScopeRequired && !workflowMode ? {
        test_scope: {
          required: true,
          enforced: Boolean(activeTestContactScope),
          contact_label: activeTestContactScope?.contactLabel || "",
          available_contacts: availableTestContactOptions.map((contact) => ({ ...contact })),
          reset_on_restart: true
        }
      } : {}),
      updated_at: state.updated_at
    };
  }

  function discardTestScopeRuntimeState() {
    state.pending_observation = null;
    primeRetryNeeded = false;
    retryGenerations.clear();
    conversationHistories.clear();
    pendingUnsentContexts.clear();
    try {
      scanIncoming.resetBaselines?.();
    } catch {}
  }

  function clearTestContactScope() {
    if (!singleContactScopeRequired || workflowMode) return;
    activeTestContactScope = null;
    discardTestScopeRuntimeState();
  }

  function resolveContactScope() {
    if (workflowMode) {
      const scope = resolveWorkflowContactScope(activeTouchDir, workflowRecipients);
      const driverOptions = { ...scope.driverOptions, onProgress: workflowProgress,
        restoreChatSurface: restoreWorkflowChatSurface,
        // WeChat's records say who wrote last. When exactly one recipient's chat changed in the
        // last minutes and its newest message is theirs, the driver may use that name for a chat
        // whose title and list row OCR could not read. (The unread counter alone lags: WeChat
        // writes it after the scan has already opened the chat.)
        unreadSenderHint: () => {
          let hint = "";
          try {
            const db = receipts();
            const since = Math.floor(now().getTime() / 1000) - UNREAD_SENDER_RECENT_SECONDS;
            const sessions = db?.recentSessions(since);
            if (Array.isArray(sessions)) {
              const waiting = (scope.contacts || []).filter((contact) => sessions.some((session) => session.username === contact.id
                && (session.unread > 0 || db.messagesWith(contact.id, since)?.at(-1)?.sender === contact.id)));
              if (waiting.length === 1) hint = normalizeText(waiting[0].remark || waiting[0].name);
            }
          } catch { hint = ""; }
          appendDiagnostic("unread_sender_hint", { phase: "scan", code: hint ? "named" : "none" });
          return hint;
        } };
      driverOptions.onChatSurfaceRestored = () => {
        restoreWorkflowChatSurface = false;
        driverOptions.restoreChatSurface = false;
        recordWorkflowScanStats(null, { navigation: true });
      };
      return { ...scope, driverOptions };
    }
    if (!singleContactScopeRequired) {
      const contacts = eligibleContacts(activeTouchDir);
      return {
        ok: true,
        strict: false,
        contacts,
        aliases: autoReplyConversationAliases(contacts),
        resolveContact: (candidate) => contactForAutoReplyConversation(contacts, candidate)
      };
    }
    if (!activeTestContactScope) {
      return { ok: false, code: "test_contact_required", error: "请先选择一位已同步联系人" };
    }
    const refreshed = resolveTestContactScope(activeTouchDir, activeTestContactScope.contactId);
    if (!refreshed.ok) return refreshed;
    if (refreshed.scope.binding !== activeTestContactScope.binding) {
      return { ok: false, code: "test_contact_scope_changed", error: "所选测试联系人资料已变化，请重新选择" };
    }
    const scope = refreshed.scope;
    return {
      ok: true,
      strict: true,
      scopeBinding: scope.binding,
      contacts: [scope.contact],
      aliases: scope.aliases,
      driverOptions: { exactConversationMatch: true },
      resolveContact: (candidate) => {
        if (candidate?.messageDriven === true) return null;
        const conversation = normalizeText(candidate?.conversation || candidate?.currentConversation);
        const conversationEvidence = compactConversationAlias(candidate?.conversationEvidence);
        if (normalizeText(candidate?.visualMode) === "visual_render_v1"
          && (!conversationEvidence || conversationEvidence !== compactConversationAlias(conversation))) return null;
        return conversation && scope.aliasKeys.has(compactConversationAlias(conversation)) ? scope.contact : null;
      }
    };
  }

  function resetDailyCounter(current) {
    const today = dayKey(current);
    if (state.daily_date === today) return;
    state.daily_date = today;
    state.reply_count = 0;
  }

  function status() {
    if (singleContactScopeRequired) availableTestContactOptions = testContactScopeOptions(activeTouchDir);
    const previousDate = state.daily_date;
    resetDailyCounter(now());
    if (state.daily_date !== previousDate) save();
    return publicState();
  }

  function queueNext(delay = POLL_INTERVAL_MS) {
    if (workflowMode || timer || state.status !== "running") return;
    timer = schedule(async () => {
      timer = null;
      try {
        await runOnce();
      } catch (error) {
        pauseForFailure("auto_reply_scheduler_error_paused", error?.message || error || "自动回复轮询失败");
        saveBestEffort();
      } finally {
        if (state.status === "running") {
          try {
            queueNext();
          } catch (error) {
            pauseForFailure("auto_reply_scheduler_error_paused", error?.message || error || "自动回复轮询调度失败");
            saveBestEffort();
          }
        }
      }
    }, delay);
  }

  function trimMap(map) {
    const keys = Object.keys(map || {});
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_STATE_ENTRIES))) delete map[key];
  }

  function remember(hash, value) {
    state.processed ||= {};
    state.processed[hash] = value;
    trimMap(state.processed);
  }

  const handoff = createHandoffManager({
    getState: () => state,
    pendingHandoffQueue,
    setHandoffConfirmationRequired: (value) => { handoffConfirmationRequired = value; },
    now,
    save,
    publicState,
    trimMap,
    coordinator,
    sendHandoff
  });
  const {
    syncPendingHandoffHead,
    removePendingHandoff,
    addManualFollowup,
    acknowledgePendingHandoff,
    recoverKnownUnsentHandoffs,
    acknowledgeManualFollowup,
    enqueueHandoff,
    deliverPendingHandoff
  } = handoff;

  function pause(reason = "paused_by_user", obstruction) {
    runEpoch += 1;
    if (reason === "paused_by_user" || reason === "workflow_paused") workflowPauseGeneration += 1;
    workflowStartPending = false;
    resetWorkflowBackoff();
    if (timer) cancelSchedule(timer);
    timer = null;
    pendingUnsentContexts.clear();
    clearTestContactScope();
    if (Object.hasOwn(WECHAT_RESPONSE_PAUSES, reason) || reason === "wechat_foreground_obstructed") {
      state.status = "paused";
      state.last_event = reason;
      state.last_error = WECHAT_RESPONSE_PAUSES[reason] || foregroundPauseText(obstruction);
    } else if (state.pending_handoff && handoffConfirmationRequired) pauseForFailure("handoff_confirmation_required", "");
    else {
      state.status = "paused";
      state.last_event = reason;
    }
    setActivity("paused", { detailCode: state.last_event || reason });
    appendDiagnostic("paused", { phase: "control", code: state.last_event || reason });
    save();
    return { ok: true, state: publicState() };
  }

  function processedEvidenceMetadata(contact, candidate, evidence) {
    return {
      contact_id: contact.id,
      incoming_evidence: evidence.id,
      evidence_kind: evidence.kind,
      incoming_runtime_id: evidence.runtimeId,
      visual_evidence_runtime_id: evidence.visualEvidenceRuntimeId,
      message_signature: evidence.messageSignature
    };
  }

  function recordReplyGuard(contact, candidate, fingerprint, evidence, sentAt, deliveryStatus = "sent_verified", turnEpoch = 0) {
    state.reply_guards ||= {};
    state.reply_guards[contact.id] = {
      ...processedEvidenceMetadata(contact, candidate, evidence),
      conversation: normalizeText(candidate?.conversation),
      fingerprint,
      delivery_status: deliveryStatus,
      turn_state: deliveryStatus === "sent_verified" ? "outgoing_observed" : "awaiting_outgoing_observation",
      outgoing_observation: "",
      outgoing_observed_at: "",
      turn_epoch: Math.max(0, Math.floor(Number(turnEpoch) || 0)),
      at: sentAt.toISOString()
    };
    trimMap(state.reply_guards);
  }

  function noteVisualSendAttempt(candidate, result, outcomeUnknown = false) {
    const verificationMode = normalizeText(result?.verification_mode);
    if (!outcomeUnknown && !new Set(["visual_message_bubble", "draft_consumed_same_header"]).has(verificationMode)) return 0;
    try {
      if (typeof scanIncoming.noteSendAttempted === "function") {
        const attempt = scanIncoming.noteSendAttempted(candidate, { verificationMode, outcomeUnknown });
        const turnEpoch = Math.floor(Number(attempt?.turnEpoch));
        return Number.isSafeInteger(turnEpoch) && turnEpoch >= 0 ? turnEpoch : 0;
      }
      return !outcomeUnknown && scanIncoming.noteVerifiedSend?.(candidate, { verificationMode }) === true ? 0 : 0;
    } catch {
      return 0;
    }
  }

  function recordOutgoingObservation(candidate, observedAt, resolveContact) {
    const isScanObservation = normalizeText(candidate?.reason) === "latest_message_not_incoming";
    const isPrimeObservation = candidate?.ok === true
      && (normalizeText(candidate?.source) === "session_prime" || candidate?.primed === true);
    if ((!isScanObservation && !isPrimeObservation) || normalizeText(candidate?.latestRole) !== "assistant") return false;
    const baseline = candidate?.messageBaselineAdvance;
    const conversation = normalizeText(baseline?.conversation || candidate?.conversation || candidate?.currentConversation);
    const signature = normalizeText(baseline?.signature || candidate?.messageSignature || candidate?.currentMessageSignature).toLowerCase();
    if (!conversation || !/^[a-f0-9]{64}$/u.test(signature)) return false;
    const contact = typeof resolveContact === "function" ? resolveContact(candidate) : null;
    if (contact) pendingUnsentContexts.delete(contact.id);
    const guard = contact ? state.reply_guards?.[contact.id] : null;
    if (!guard || normalizeText(guard.turn_state) !== "awaiting_outgoing_observation") return false;
    guard.turn_state = "outgoing_observed";
    guard.outgoing_observation = signature;
    guard.outgoing_observed_at = observedAt.toISOString();
    return true;
  }

  async function waitForScanIdle() {
    while (scanActive) await new Promise((resolve) => setTimeout(resolve, 10));
  }

  function pendingObservationMatches(candidate) {
    const pending = state.pending_observation;
    if (!pending) return false;
    const conversation = normalizeText(candidate?.conversation || candidate?.currentConversation);
    if (pending.conversation && conversation && pending.conversation !== conversation) return false;
    const pid = Math.max(0, Math.floor(Number(candidate?.pid) || 0));
    const hWnd = normalizeText(candidate?.hWnd);
    if (pending.pid && pid && pending.pid !== pid) return false;
    if (pending.hWnd && hWnd && pending.hWnd !== hWnd) return false;
    const messageSignature = normalizeText(candidate?.pendingMessageSignature || candidate?.messageSignature).toLowerCase();
    if (/^[a-f0-9]{64}$/u.test(messageSignature) && pending.message_signature !== messageSignature) return false;
    return true;
  }

  function rebindPendingObservation(candidate, observedAt) {
    const pending = state.pending_observation;
    if (!pending || Number(pending.rebind_attempts || 0) >= 1) return false;
    const conversation = normalizeText(candidate?.conversation || candidate?.currentConversation);
    if (conversation && pending.conversation !== conversation) return false;
    const pid = Math.max(0, Math.floor(Number(candidate?.pid) || 0));
    const hWnd = normalizeText(candidate?.hWnd);
    if (!pid || !/^[1-9][0-9]{0,19}$/u.test(hWnd)) return false;
    if (pending.pid === pid && pending.hWnd === hWnd) return false;
    const rebound = normalizePendingObservation({
      ...pending,
      pid,
      hWnd,
      // The persisted conversation + message signature remain authoritative.
      // The next driver recovery pass must observe that exact bubble in the
      // newly discovered window before it can become a reply candidate.
      rebind_attempts: Number(pending.rebind_attempts || 0) + 1,
      attempts: Number(pending.attempts || 1) + 1,
      last_seen_at: observedAt.toISOString()
    }, observedAt);
    if (!rebound) return false;
    let handedOff = false;
    if (typeof scanIncoming.restorePendingObservation === "function") {
      try {
        handedOff = scanIncoming.restorePendingObservation(rebound) === true;
      } catch {
        handedOff = false;
      }
    }
    if (!handedOff) return false;
    state.pending_observation = rebound;
    return true;
  }

  function advancePendingObservationAttempt(candidate, observedAt) {
    const pending = state.pending_observation;
    if (!pending) return false;
    const next = normalizePendingObservation({
      ...pending,
      attempts: Number(pending.attempts || 1) + 1,
      last_seen_at: observedAt.toISOString(),
      pid: candidate?.pid || pending.pid,
      hWnd: candidate?.hWnd || pending.hWnd
    }, observedAt);
    state.pending_observation = next;
    return Boolean(next);
  }

  function retainPendingObservation(candidate, observedAt, reasonOverride = "") {
    const previous = state.pending_observation;
    const reason = normalizeText(reasonOverride || candidate?.reason);
    const sameObservation = pendingObservationMatches(candidate);
    const keepInFlightAttempt = reason === "reply_in_flight"
      && sameObservation
      && normalizeText(previous?.reason) === "reply_in_flight";
    const value = normalizePendingObservation({
      ...(previous || {}),
      reason,
      conversation: normalizeText(candidate?.conversation || candidate?.currentConversation || previous?.conversation),
      pid: candidate?.pid || previous?.pid,
      hWnd: candidate?.hWnd || previous?.hWnd,
      runtime_id: candidate?.runtimeId || previous?.runtime_id,
      visual_evidence_runtime_id: candidate?.visualEvidenceRuntimeId
        || (/^visual:v1:/u.test(normalizeText(candidate?.runtimeId)) ? candidate.runtimeId : "")
        || previous?.visual_evidence_runtime_id,
      preview_signature: candidate?.pendingPreviewSignature || candidate?.previewSignature || previous?.preview_signature,
      message_signature: candidate?.pendingMessageSignature || candidate?.messageSignature || previous?.message_signature,
      predecessor_preview_signature: candidate?.predecessorPreviewSignature || previous?.predecessor_preview_signature,
      predecessor_message_signature: candidate?.predecessorMessageSignature || previous?.predecessor_message_signature,
      attempts: sameObservation ? keepInFlightAttempt ? Number(previous?.attempts || 1) : Number(previous?.attempts || 0) + 1 : 1,
      first_seen_at: sameObservation ? previous?.first_seen_at : observedAt.toISOString(),
      last_seen_at: observedAt.toISOString()
    }, observedAt);
    state.pending_observation = value;
    return value;
  }

  function clearPendingObservation(candidate) {
    if (pendingObservationMatches(candidate)) state.pending_observation = null;
  }

  function rejectedStart(error, code) {
    appendDiagnostic("start_blocked", { phase: "start", code: code || "start_rejected" });
    clearTestContactScope();
    return {
      ok: false,
      error,
      ...(code ? { code } : {}),
      state: publicState()
    };
  }

  async function start(payload = {}) {
    if (workflowMode) {
      if (workflowStepActive || workflowIsEnabled()) return rejectedStart("微信拓客计划运行中，请先暂停总任务");
      workflowMode = false;
      workflowRecipients = [];
      workflowStartPending = true;
      state.status = "paused";
    }
    if (state.status === "running") return { ok: true, state: publicState() };
    if (starting) return { ok: false, error: "自动回复正在启动，请稍候" };
    if (singleContactScopeRequired) {
      availableTestContactOptions = testContactScopeOptions(activeTouchDir);
      const selectedScope = resolveTestContactScope(activeTouchDir, payload?.contactId);
      if (!selectedScope.ok) return rejectedStart(selectedScope.error, selectedScope.code);
      activeTestContactScope = selectedScope.scope;
      // A prior test run may have kept an unsent observation in memory or on
      // disk. Never restore it into a newly selected contact scope.
      discardTestScopeRuntimeState();
    }
    const contactScope = resolveContactScope();
    if (!contactScope.ok) return rejectedStart(contactScope.error, contactScope.code);
    const contacts = contactScope.contacts;
    if (!contacts.length) return rejectedStart("没有可安全识别的已同步一对一联系人，请先同步联系人；如已同步，请检查重名联系人的备注", "contact_scope_empty");
    const conversationAliases = contactScope.aliases;
    if (!conversationAliases.length) return rejectedStart("已同步联系人没有唯一可识别的会话名称，请为重名联系人设置不同备注后重新同步", "contact_alias_ambiguous");
    try {
      deepSeekClient?.assertAvailable();
      expertDocuments(expertStore);
    } catch (error) {
      return rejectedStart(String(error?.message || error), error?.code);
    }
    if (typeof send !== "function" || typeof sendHandoff !== "function" || typeof runStep !== "function") {
      return rejectedStart("当前版本未启用经校验的自动回复执行器");
    }
    if (!contactScope.strict) acknowledgePendingHandoff();
    let recoveredHandoffWarning = "";
    if (!contactScope.strict && state.pending_handoff && !pendingHandoffQueue.length && handoffNeedsConfirmation(state.pending_handoff)) {
      handoffConfirmationRequired = handoffNeedsConfirmation(state.pending_handoff);
      pauseForFailure("handoff_confirmation_required", "还有未确认的人工提醒");
      save();
      return { ok: false, error: state.last_error, state: publicState() };
    }
    starting = true;
    runEpoch += 1;
    const startEpoch = runEpoch;
    state.status = assertTransition(AUTO_REPLY_TRANSITIONS, state.status || "stopped", "starting", "auto_reply");
    state.last_event = "starting";
    state.last_error = "";
    state.system_error = null;
    state.scan_health = "checking";
    state.consecutive_scan_failures = 0;
    resetDailyCounter(now());
    setActivity("starting", {
      contactLabel: activeTestContactScope?.contactLabel || (contactScope.strict ? "测试联系人" : "全部已同步联系人"),
      action: "",
      reasonCode: "",
      traceId: "",
      deliveryStatus: "not_attempted",
      detailCode: "starting"
    });
    scanTraceId = crypto.randomUUID();
    appendDiagnostic("start_requested", { phase: "prime", code: "starting" });
    save();
    try {
      await waitForScanIdle();
      if (runEpoch !== startEpoch || state.status !== "starting") return { ok: false, error: "自动回复启动已取消", state: publicState() };
      const pendingObservation = contactScope.strict ? null : state.pending_observation;
      if (contactScope.strict) state.pending_observation = null;
      let pendingRestored = false;
      let pendingRestoreDeferred = false;
      if (pendingObservation && typeof scanIncoming.restorePendingObservation === "function") {
        try {
          pendingRestored = scanIncoming.restorePendingObservation(pendingObservation) === true;
        } catch {
          pendingRestored = false;
        }
      }
      // A successful handoff is not consumption: the process can still crash
      // before the driver returns the recovered candidate. Keep the durable
      // observation until that candidate or an explicit terminal result is
      // observed. An in-flight reply gets bounded restore retries because a
      // driver may still be initializing; an ordinary preview handoff rejection
      // remains an explicit incompatible-state terminal.
      if (pendingObservation && !pendingRestored) {
        const retryInFlightRestore = normalizeText(pendingObservation.reason) === "reply_in_flight"
          && advancePendingObservationAttempt({}, now());
        if (retryInFlightRestore) {
          pendingRestored = true;
          pendingRestoreDeferred = true;
        }
        else state.pending_observation = null;
      }
      if (!pendingRestored) {
        scanIncoming.resetBaselines?.();
        scanIncoming.restoreTurnBoundaries?.(Object.values(state.reply_guards || {}).map((guard) => ({
          conversation: normalizeText(guard?.conversation),
          turnEpoch: Math.max(0, Math.floor(Number(guard?.turn_epoch) || 0)),
          runtimeId: normalizeText(guard?.incoming_runtime_id)
        })));
        primeRetryNeeded = false;
        if (typeof primeIncoming === "function") {
          let primed;
          try {
            primed = await Promise.resolve(primeIncoming(conversationAliases, contactScope.driverOptions));
          } catch {
            primed = { ok: false, reason: "scan_exception" };
          }
          if (runEpoch !== startEpoch || state.status !== "starting") return { ok: false, error: "自动回复启动已取消", state: publicState() };
          recordScanResult(primed, "prime");
          recordOutgoingObservation(primed, now(), contactScope.resolveContact);
          if (primed?.ok !== true && FATAL_STARTUP_PRIME_REASONS.has(normalizeText(primed?.reason))) {
            throw new Error(state.last_scan_reason || "微信当前会话基线初始化失败");
          }
          if (primed?.ok !== true) {
            // OCR, foreground, viewport and window discovery can flicker at
            // startup. The next regular scan re-primes when no baseline exists.
            if (state.last_scan_reason !== USER_IDLE_WAIT_REASON) {
              state.scan_health = "checking";
              state.consecutive_scan_failures = 0;
            }
            primeRetryNeeded = true;
            appendDiagnostic("prime_deferred", {
              phase: "prime",
              code: state.last_scan_reason || "scan_exception",
              pid: primed?.pid,
              hWnd: primed?.hWnd,
              transitionDetail: primed?.transitionDetail,
              nestedReason: primed?.nestedReason,
              window: primed?.window,
              dpi: primed?.dpi ?? primed?.DPI ?? primed?.windowDpi,
              counts: primed?.counts,
              diagnostics: primed?.diagnostics
            });
          }
        }
      } else {
        primeRetryNeeded = false;
        state.last_event = pendingRestoreDeferred ? "pending_observation_restore_retry" : "pending_observation_restored";
        state.last_error = "";
      }
      if (runEpoch !== startEpoch || state.status !== "starting") return { ok: false, error: "自动回复启动已取消", state: publicState() };
      if (contactScope.strict) {
        const refreshedScope = resolveContactScope();
        if (!refreshedScope.ok || refreshedScope.scopeBinding !== contactScope.scopeBinding) {
          throw new Error(refreshedScope.error || "所选测试联系人资料已变化，请重新选择");
        }
      }
      deepSeekClient?.assertAvailable();
      expertDocuments(expertStore);
      if (!contactScope.strict) recoveredHandoffWarning = recoverKnownUnsentHandoffs();
      if (!contactScope.strict && handoffNeedsConfirmation(state.pending_handoff)) {
        handoffConfirmationRequired = true;
        pauseForFailure("handoff_confirmation_required", "还有发送结果未确认的人工提醒");
        save();
        return { ok: false, error: state.last_error, state: publicState() };
      }
      state.status = assertTransition(AUTO_REPLY_TRANSITIONS, state.status || "starting", "running", "auto_reply");
      state.last_event = recoveredHandoffWarning ? "handoff_manual_followup_required" : "started";
      state.last_error = recoveredHandoffWarning;
      setActivity(primeRetryNeeded ? "prime" : "listening", { detailCode: state.last_scan_reason || "started" });
      appendDiagnostic("started", { phase: "prime", code: state.last_scan_reason || "started" });
      save();
      // Let the successful start IPC reach the renderer before the first OCR
      // pass. The Windows visual probe can briefly occupy the main process, so
      // an immediate scan made the page look stuck on “启动中/检查中”.
      queueNext();
      return { ok: true, state: publicState() };
    } catch (error) {
      if (runEpoch === startEpoch && state.status === "starting") {
        clearTestContactScope();
        state.status = assertTransition(AUTO_REPLY_TRANSITIONS, state.status, "paused", "auto_reply");
        state.last_event = "start_failed";
        state.last_error = String(error?.message || error || "自动回复启动失败");
        setActivity("error", { detailCode: state.last_scan_reason || "start_failed" });
        appendDiagnostic("start_failed", { phase: "prime", code: state.last_scan_reason || "start_failed" });
        save();
      }
      return { ok: false, error: String(error?.message || error || "自动回复启动失败"), state: publicState() };
    } finally {
      starting = false;
    }
  }

  function pauseWithError(event, error) {
    clearTestContactScope();
    state.status = assertTransition(AUTO_REPLY_TRANSITIONS, state.status || "stopped", "paused", "auto_reply");
    state.last_event = event;
    state.last_error = String(error || "自动回复已暂停");
    setActivity("error", { detailCode: event });
  }

  function pauseForFailure(event, error) {
    if (!state.pending_handoff || !handoffConfirmationRequired) return pauseWithError(event, error);
    clearTestContactScope();
    state.status = assertTransition(AUTO_REPLY_TRANSITIONS, state.status || "stopped", "paused", "auto_reply");
    state.last_event = "handoff_confirmation_required";
    const detail = normalizeText(error);
    const confirmation = handoffInterruptedMessage(state.pending_handoff);
    state.last_error = detail ? `${confirmation}（${detail}）` : confirmation;
    setActivity("error", { detailCode: state.last_event });
  }

  function pauseForSystemError(error, { traceId = "", durationMs } = {}) {
    const failure = sanitizeSystemError(error);
    state.status = assertTransition(AUTO_REPLY_TRANSITIONS, state.status || "stopped", "paused", "auto_reply");
    state.last_event = "system_error_paused";
    state.last_error = failure.message;
    state.system_error = failure;
    setFailureContext({
      phase: "generate",
      code: failure.code,
      send_attempted: false,
      send_result: "not_attempted",
      recovery_action: "fix_ai_and_restart"
    });
    setActivity("error", {
      traceId,
      deliveryStatus: "not_attempted",
      detailCode: failure.code
    });
    appendDiagnostic("system_error", {
      phase: "generate",
      code: failure.code,
      traceId,
      errorCode: failure.code,
      duration_ms: durationMs,
      send_attempted: false,
      send_result: "not_attempted",
      recovery_action: "fix_ai_and_restart"
    });
  }

  function resumeContact(contactId) {
    const key = normalizeText(contactId);
    if (!key || contactState(key).human_owned !== true) {
      return { ok: false, error: "该客户当前不在人工接管列表", state: publicState() };
    }
    updateContactState(key, { clarify_pending: false, human_owned: false });
    conversationHistories.delete(key);
    pendingUnsentContexts.delete(key);
    if (state.reply_guards) delete state.reply_guards[key];
    for (const [fingerprint, entry] of Object.entries(state.processed || {})) {
      if (normalizeText(entry?.contact_id) !== key || isTerminalProcessed(entry)) continue;
      retryGenerations.delete(fingerprint);
      entry.status = "cancelled_after_handoff";
    }
    for (const item of [...pendingHandoffQueue]) {
      if (normalizeText(item?.metadata?.contact_id) === key) removePendingHandoff(item.metadata.key);
    }
    state.pending_handoffs = (state.pending_handoffs || []).filter((item) => normalizeText(item?.contact_id) !== key);
    state.manual_followups = (state.manual_followups || []).filter((item) => normalizeText(item?.contact_id) !== key);
    syncPendingHandoffHead();
    handoffConfirmationRequired = handoffNeedsConfirmation(state.pending_handoff);
    const contacts = readContacts(activeTouchDir).filter((contact) => normalizeText(contact?.id) === key);
    const aliases = contacts.flatMap((contact) => contactConversationAliases(contact, { includeOpaqueWechatId: true }));
    if (state.pending_observation && aliases.some((alias) => compactConversationAlias(alias) === compactConversationAlias(state.pending_observation?.conversation))) {
      state.pending_observation = null;
    }
    const preserveSystemError = state.status === "paused" && Boolean(state.system_error);
    state.last_event = preserveSystemError ? "system_error_paused" : "contact_ai_resumed";
    if (!preserveSystemError) state.last_error = "";
    save();
    return { ok: true, state: publicState() };
  }

  function saveBestEffort() {
    try {
      save();
    } catch {}
  }

  function requeueCandidate(candidate) {
    try {
      return scanIncoming.requeue?.(candidate) !== false;
    } catch {
      return false;
    }
  }

  // A pause, update or quit before the reply was sent is not an answer. Keep
  // the occurrence non-terminal and its durable in-flight observation, so a
  // resume re-offers it from the driver queue and a restart restores it.
  function deferInterruptedReply(fingerprint, candidate) {
    retryGenerations.delete(fingerprint);
    if (state.processed[fingerprint] && canMutateDeliveryState(state.processed[fingerprint].status, "retryable")) {
      state.processed[fingerprint].status = "retryable";
    }
    requeueCandidate(candidate);
    save();
    return publicState();
  }

  async function runOnce() {
    if (scanActive || state.status !== "running") return publicState();
    const contactScope = resolveContactScope();
    if (!contactScope.ok) {
      if (singleContactScopeRequired) {
        pauseWithError(contactScope.code || "test_contact_scope_invalid", contactScope.error || "测试联系人范围无法确认");
        appendDiagnostic("test_scope_invalid", { phase: "scope", code: contactScope.code || "test_contact_scope_invalid" });
        saveBestEffort();
      }
      return publicState();
    }
    scanActive = true;
    const activeEpoch = runEpoch;
    // Polling for cancellation must not rebuild the contact directory.
    const isRunActive = () => state.status === "running" && runEpoch === activeEpoch
      && (!workflowMode || workflowIsEnabled());
    const isCurrentRun = () => {
      if (!isRunActive()) return false;
      if (!contactScope.strict) return true;
      const refreshedScope = resolveContactScope();
      if (refreshedScope.ok && refreshedScope.scopeBinding === contactScope.scopeBinding) return true;
      const scopeCode = refreshedScope.ok ? "workflow_scope_changed" : refreshedScope.code || "test_contact_scope_invalid";
      pauseWithError(scopeCode, refreshedScope.error || "测试联系人范围无法确认");
      appendDiagnostic("test_scope_invalid", { phase: "scope", code: scopeCode });
      saveBestEffort();
      return false;
    };
    let lock;
    try {
      const current = now();
      resetDailyCounter(current);
      lock = coordinator?.acquire({
        state: "replying",
        taskId: `auto-reply-${current.getTime()}`,
        account: "unknown",
        phase: "scan-unread"
      });
      if (!lock?.ok) {
        state.last_event = "wechat_operation_busy";
        state.last_error = "";
        markWechatBusy();
        save();
        return publicState();
      }

      if (!isCurrentRun()) return publicState();
      const handoffDelivery = contactScope.strict ? "none" : await deliverPendingHandoff(lock, isCurrentRun);
      const handoffRetryError = ["retryable", "deferred"].includes(handoffDelivery) ? state.last_error : "";
      if (handoffDelivery === "handled") return publicState();

      const contacts = contactScope.contacts;
      const conversationAliases = contactScope.aliases;
      if (primeRetryNeeded && typeof primeIncoming === "function") {
        setActivity("prime", { detailCode: "baseline_retry" });
        let primed;
        try {
          primed = await Promise.resolve(primeIncoming(conversationAliases, contactScope.driverOptions));
        } catch {
          primed = { ok: false, reason: "scan_exception" };
        }
        if (!isCurrentRun()) return publicState();
        recordScanResult(primed, "prime");
        recordWorkflowScanStats(primed, { prime: true });
        recordOutgoingObservation(primed, current, contactScope.resolveContact);
        if (primed?.ok !== true) {
          if (!workflowMode && state.last_scan_reason !== USER_IDLE_WAIT_REASON) {
            state.scan_health = "checking";
            state.consecutive_scan_failures = 0;
          }
          state.last_event = state.last_scan_reason || "prime_deferred";
          state.last_error = "";
          save();
          return publicState();
        }
        primeRetryNeeded = false;
      }
      let candidate;
      setActivity("scanning", { detailCode: "scan_started" });
      try {
        candidate = await Promise.resolve(scanIncoming(conversationAliases, contactScope.driverOptions));
      } catch (error) {
        if (isCurrentRun()) recordScanResult({ ok: false, reason: "scan_exception" }, "scan");
        throw error;
      }
      if (!isCurrentRun()) {
        // The driver has already moved past this message; hand it back so a
        // resume still answers it.
        if (candidate?.ok === true) requeueCandidate(candidate);
        return publicState();
      }
      recordWorkflowScanStats(candidate);
      if (["visual_ocr_structure_missing", "visual_sidebar_match_missing"].includes(candidate?.reason)
        || String(candidate?.reason || "").startsWith("wechat_chat_")) restoreWorkflowChatSurface = true;
      if (candidate?.scanProbe?.ok !== null) {
        const observation = candidate?.scanProbe
          ? { ...candidate.scanProbe, pid: candidate.pid, hWnd: candidate.hWnd }
          : candidate;
        recordScanResult(observation, "scan");
      }
      if (!candidate?.ok) {
        const candidateReason = normalizeText(candidate?.reason);
        setActivity(candidateReason === "no_unread_message"
          ? "listening"
          : candidateReason === USER_IDLE_WAIT_REASON
            ? "waiting"
            : "scanning", {
          detailCode: candidateReason || state.last_scan_reason || "scan_result_invalid"
        });
        if (contactScope.strict && STRICT_SCOPE_WINDOW_RESET_REASONS.has(candidateReason)) {
          const event = workflowMode ? "workflow_window_changed" : "test_scope_window_changed";
          // Unattended runs only skip this scan; the workflow retries the reply step on its own.
          if (workflowMode) {
            state.last_event = event;
            state.last_error = "微信窗口已变化，稍后自动重试";
            setActivity("error", { detailCode: event });
          } else pauseWithError(event, "检测到微信窗口变化，已暂停测试自动回复，请重新选择测试联系人");
          appendDiagnostic(event, { phase: "scope", code: candidateReason });
          save();
          return publicState();
        }
        if (candidateReason === USER_IDLE_WAIT_REASON) {
          if (normalizeFailureContext(state.last_failure_context)?.phase !== "send") {
            setFailureContext({
              phase: "scan",
              code: candidateReason,
              recovery_action: "wait_for_idle",
              required_idle_ms: candidate?.requiredIdleMs ?? candidate?.required_idle_ms,
              observed_idle_ms: candidate?.observedIdleMs ?? candidate?.observed_idle_ms
            });
          }
          state.last_event = "waiting_for_user_idle";
          state.last_error = "";
          save();
          return publicState();
        }
        if (PENDING_OBSERVATION_REASONS.has(candidateReason)) {
          const retained = retainPendingObservation(candidate, current);
          state.last_event = retained ? "unread_preview_pending" : "unread_preview_unresolved";
          state.last_error = "";
          save();
          return publicState();
        }
        if (candidateReason === "unread_preview_unresolved") {
          state.pending_observation = null;
          state.last_event = candidateReason;
          state.last_error = "";
          save();
          return publicState();
        }
        if (candidateReason === "current_transition_unresolved") {
          // A generic transition failure is only a live send fence. Without a
          // complete preview+bubble identity it cannot be restored strictly
          // after restart, so do not turn it into durable pending state.
          if (state.pending_observation && !advancePendingObservationAttempt(candidate, current)) {
            state.last_event = "unread_preview_unresolved";
          } else {
            state.last_event = state.last_scan_reason || candidateReason;
          }
          state.last_error = "";
          save();
          queueNext(FAST_RECHECK_MS);
          return publicState();
        }
        if (RETRYABLE_CURRENT_SESSION_REASONS.has(candidateReason)) {
          // The visual driver already rechecked both PrintWindow and the live
          // screen for a bound chat. This is incomplete evidence, never proof
          // that the message disappeared, so retain state and recheck quickly.
          state.last_event = state.last_scan_reason || candidateReason;
          state.last_error = "";
          save();
          queueNext(FAST_RECHECK_MS);
          return publicState();
        }
        if (TRANSIENT_SCAN_FENCE_REASONS.has(candidateReason)) {
          // These are incomplete live observations, not proof that the current
          // turn is empty or outgoing. Keep all reply/baseline/retry state
          // untouched and let the next poll re-observe the same WeChat state.
          state.last_event = state.last_scan_reason || candidateReason;
          state.last_error = "";
          save();
          return publicState();
        }
        const terminalPendingReason = TERMINAL_PENDING_OBSERVATION_REASONS.has(candidateReason);
        if (state.pending_observation
          && !contactScope.strict
          && new Set(["wechat_process_changed", "wechat_window_changed"]).has(candidateReason)
          && rebindPendingObservation(candidate, current)) {
          state.last_event = "pending_observation_rebound";
          state.last_error = "";
          save();
          return publicState();
        }
        if (terminalPendingReason && (pendingObservationMatches(candidate)
          || candidateReason === "wechat_process_changed"
          || candidateReason === "wechat_window_changed")) state.pending_observation = null;
        const outgoingObserved = recordOutgoingObservation(candidate, current, contactScope.resolveContact);
        if (handoffDelivery !== "none") {
          save();
          return publicState();
        }
        state.last_event = outgoingObserved ? "reply_guard_outgoing_observed" : state.last_scan_reason || "scan_result_invalid";
        state.last_error = "";
        if (workflowMode && candidateReason === "no_unread_message") resetWorkflowBackoff();
        save();
        return publicState();
      }

      if (contactScope.strict && candidate && typeof candidate === "object") candidate.exactConversationMatch = true;
      const observedTraceId = candidateTraceId(candidate);
      setActivity("candidate", {
        traceId: observedTraceId,
        action: "",
        reasonCode: "",
        deliveryStatus: "not_attempted",
        detailCode: "candidate_detected"
      });
      const conversation = normalizeText(candidate.conversation);
      const contact = contactScope.resolveContact(candidate);
      if (!contact) {
        clearPendingObservation(candidate);
        state.last_event = "conversation_not_eligible";
        state.last_error = "";
        appendDiagnostic("reply_candidate_rejected", {
          phase: "scope",
          code: "conversation_not_eligible",
          traceId: observedTraceId,
          pid: candidate?.pid,
          hWnd: candidate?.hWnd
        });
        setActivity("waiting", {
          traceId: observedTraceId,
          deliveryStatus: "not_attempted",
          detailCode: "conversation_not_eligible"
        });
        save();
        return publicState();
      }
      if (normalizeText(candidate.headerState) === "unresolved") {
        // The chat title could not be read. The conversation came from the list row this scan
        // opened; WeChat's own records must also show this contact's newest message as theirs
        // and recent. Otherwise (or without readable records) the message is left alone.
        let senderConfirmed = false;
        try {
          const rows = /^visual-inbound-/u.test(String(contact.id)) ? null
            : receipts()?.messagesWith(contact.id, Math.floor(now().getTime() / 1000) - UNRESOLVED_TITLE_RECENT_SECONDS);
          const latest = Array.isArray(rows) ? rows.at(-1) : null;
          senderConfirmed = Boolean(latest && latest.sender === contact.id);
        } catch { senderConfirmed = false; }
        appendDiagnostic("reply_title_unresolved", { phase: "scope", code: senderConfirmed ? "sender_confirmed_by_records" : "sender_unconfirmed", traceId: observedTraceId });
        if (!senderConfirmed) {
          clearPendingObservation(candidate);
          state.last_event = "conversation_title_unresolved";
          state.last_error = "";
          setActivity("waiting", { traceId: observedTraceId, deliveryStatus: "not_attempted", detailCode: "conversation_title_unresolved" });
          save();
          return publicState();
        }
      }
      const rawContext = normalizedContext(candidate);
      const incoming = normalizeText(candidate.message);
      const fingerprint = fingerprintFor(contact, candidate);
      const incomingEvidence = incomingEvidenceFor(candidate);
      const processedMetadata = processedEvidenceMetadata(contact, candidate, incomingEvidence);
      if (!rawContext.length || !fingerprint) {
        clearPendingObservation(candidate);
        state.last_event = "ambiguous_message_context";
        state.last_error = "";
        save();
        return publicState();
      }
      const processedEntry = state.processed?.[fingerprint];
      if (isTerminalProcessed(processedEntry)) {
        clearPendingObservation(candidate);
        state.last_event = normalizeText(processedEntry?.status) === "outcome_unknown"
          ? "outcome_unknown_occurrence_skipped"
          : "duplicate_skipped";
        state.last_error = "";
        save();
        return publicState();
      }
      if (contactState(contact.id).human_owned === true) {
        pendingUnsentContexts.delete(contact.id);
        remember(fingerprint, { status: "human_owned_skipped", ...processedMetadata, conversation, at: current.toISOString() });
        clearPendingObservation(candidate);
        state.last_event = "human_owned_contact_skipped";
        state.last_error = "";
        save();
        return publicState();
      }
      // Once a complete v2 occurrence has been accepted, keep only its opaque
      // identity durable until the reply reaches a terminal delivery state.
      // This lets a new process restore the same occurrence if AI generation
      // or the pre-send phase is interrupted, without persisting message text.
      retainPendingObservation(candidate, current, "reply_in_flight");
      if (!isReplyableText(incoming)) {
        remember(fingerprint, { status: "skipped", ...processedMetadata, conversation, at: current.toISOString() });
        clearPendingObservation(candidate);
        state.last_event = "unsupported_or_risky_message";
        state.last_error = "";
        save();
        return publicState();
      }
      const context = mergedConversationContext(contact.id, rawContext, candidate);

      const replyGuard = state.reply_guards?.[contact.id];
      if (replyGuard) {
        if (normalizeText(replyGuard.delivery_status) === "outcome_unknown") {
          const guardRuntimeId = normalizeText(replyGuard.incoming_runtime_id);
          const currentRuntimeId = normalizeText(incomingEvidence.runtimeId);
          const bothTurnBoundVisualOccurrences = incomingEvidence.kind === "visual"
            && /^visual:v2:[a-f0-9]{64}$/u.test(guardRuntimeId)
            && /^visual:v2:[a-f0-9]{64}$/u.test(currentRuntimeId);
          const sameUnknownOccurrence = (
            Boolean(normalizeText(replyGuard.incoming_evidence))
            && normalizeText(replyGuard.incoming_evidence) === incomingEvidence.id
          ) || (
            bothTurnBoundVisualOccurrences
            && guardRuntimeId === currentRuntimeId
          ) || (
            bothTurnBoundVisualOccurrences
            && Boolean(normalizeText(replyGuard.fingerprint))
            && normalizeText(replyGuard.fingerprint) === fingerprint
          );
          if (sameUnknownOccurrence) {
            remember(fingerprint, { status: "skipped", ...processedMetadata, conversation, at: current.toISOString() });
            clearPendingObservation(candidate);
            state.last_event = "outcome_unknown_occurrence_skipped";
            state.last_error = "上一条消息的发送结果无法确认，已禁止对同一条消息自动补发。";
            save();
            return publicState();
          }
        }
        const sameEvidence = normalizeText(replyGuard.incoming_evidence)
          && normalizeText(replyGuard.incoming_evidence) === incomingEvidence.id;
        if (sameEvidence) {
          remember(fingerprint, { status: "skipped", ...processedMetadata, conversation, at: current.toISOString() });
          clearPendingObservation(candidate);
          state.last_event = "duplicate_skipped";
          state.last_error = "";
          save();
          return publicState();
        }
      }

      const traceId = candidateTraceId(candidate, fingerprint);
      const candidateSeenAt = now().getTime();
      if (workflowMode) workflowHandled = true;
      appendDiagnostic("reply_candidate_detected", {
        phase: "candidate",
        code: "candidate_accepted",
        traceId,
        context_turn_count: context.length,
        user_turn_count: context.filter((item) => item.role === "user").length,
        assistant_turn_count: context.filter((item) => item.role === "assistant").length
      });
      const retryEntry = retryGenerations.get(fingerprint);
      if (retryEntry?.pollsRemaining > 0) {
        retryEntry.pollsRemaining -= 1;
        retryGenerations.set(fingerprint, retryEntry);
        remember(fingerprint, { status: "retryable", ...processedMetadata, conversation, at: current.toISOString() });
        if (requeueCandidate(candidate)) {
          state.last_event = "send_retry_waiting";
          const previousFailure = normalizeFailureContext(state.last_failure_context);
          if (previousFailure) {
            setFailureContext({
              ...previousFailure,
              recovery_action: "retry_waiting",
              retry_attempt: retryEntry.attempts,
              retry_polls_remaining: retryEntry.pollsRemaining
            });
          }
          state.last_error = previousFailure?.code === USER_IDLE_WAIT_REASON ? "" : "回复尚未发出，正在退避后重试";
          setActivity(previousFailure?.code === USER_IDLE_WAIT_REASON ? "waiting" : "retrying", {
            traceId,
            action: retryEntry.generated?.action,
            reasonCode: retryEntry.generated?.reasonCode,
            deliveryStatus: "not_attempted",
            detailCode: previousFailure?.code || "send_retry_waiting"
          });
          const previousDiagnosticReason = previousFailure
            ? sendDiagnosticReason(previousFailure.code)
            : { code: "send_retry_waiting", ref: "" };
          appendDiagnostic("reply_retry_waiting", {
            phase: "send",
            code: previousDiagnosticReason.code,
            reasonRef: previousDiagnosticReason.ref,
            traceId,
            action: retryEntry.generated?.action,
            reasonCode: retryEntry.generated?.reasonCode,
            delivery_attempt: Number(retryEntry.attempts || 0) + 1,
            send_attempted: previousFailure?.send_attempted,
            send_result: previousFailure?.send_result,
            draft_phase_started: previousFailure?.draft_phase_started,
            recovery_action: "retry_waiting",
            retry_attempt: retryEntry.attempts,
            retry_polls_remaining: retryEntry.pollsRemaining
          });
        } else {
          const previousFailure = normalizeFailureContext(state.last_failure_context);
          if (previousFailure) setFailureContext({ ...previousFailure, recovery_action: "manual_check_required" });
          pauseWithError("send_retry_queue_paused", "回复尚未发出，但安全重试队列不可用，请人工检查后再启动");
        }
        save();
        return publicState();
      }
      remember(fingerprint, { status: "generating", ...processedMetadata, conversation, at: current.toISOString() });
      state.last_event = "generating_reply";
      state.last_error = "";
      setActivity("generating", {
        traceId,
        deliveryStatus: "not_attempted",
        detailCode: "context_ready"
      });
      save();
      let generated = retryEntry?.generated;
      const clarificationAllowed = contactState(contact.id).clarify_pending !== true;
      let generationStartedAt = null;
      try {
        if (!generated) {
          generationStartedAt = Date.now();
          const expert = expertDocuments(expertStore);
          coordinator.update(lock.lock.owner, "generate-reply");
          appendDiagnostic("reply_generation_started", {
            phase: "generate",
            code: "context_ready",
            traceId,
            context_turn_count: context.length,
            user_turn_count: context.filter((item) => item.role === "user").length,
            assistant_turn_count: context.filter((item) => item.role === "assistant").length
          });
          generated = await deepSeekClient.reply({ context, expert, clarificationAllowed });
        }
        generated = normalizeAutoReplyDecision(generated, { clarificationAllowed });
        if (workflowMode) resetWorkflowBackoff();
        setActivity("decision_ready", {
          traceId,
          action: generated.action,
          reasonCode: generated.reasonCode,
          deliveryStatus: "not_attempted",
          detailCode: "reply_ready"
        });
        if (generationStartedAt !== null) {
          appendDiagnostic("reply_decision", {
            phase: "generate",
            code: "reply_ready",
            traceId,
            action: generated.action,
            reasonCode: generated.reasonCode,
            duration_ms: Date.now() - generationStartedAt
          });
        }
      } catch (error) {
        if (isCurrentRun()) {
          const errorCode = normalizeText(error?.code);
          if (CONTACT_GENERATION_FAILURES.has(errorCode)) {
            state.processed[fingerprint].status = "ai_failed";
            retryGenerations.delete(fingerprint);
            clearPendingObservation(candidate);
            pendingUnsentContexts.delete(contact.id);
            state.system_error = null;
            state.last_event = "reply_generation_skipped";
            state.last_error = "本条消息未生成可用回复，已跳过；自动回复继续处理其他消息。";
            setFailureContext({
              phase: "generate",
              code: errorCode,
              send_attempted: false,
              send_result: "not_attempted",
              recovery_action: "continue_other_contacts"
            });
            setActivity("error", {
              traceId,
              deliveryStatus: "not_attempted",
              detailCode: errorCode
            });
            appendDiagnostic("reply_generation_skipped", {
              phase: "generate",
              code: errorCode,
              traceId,
              duration_ms: generationStartedAt === null ? undefined : Date.now() - generationStartedAt,
              send_attempted: false,
              send_result: "not_attempted",
              recovery_action: "continue_other_contacts"
            });
            saveBestEffort();
            queueNext(FAST_RECHECK_MS);
            return publicState();
          }
          state.processed[fingerprint].status = "generating";
          const failure = sanitizeSystemError(error);
          if (workflowMode && ["network", "timeout", "rate_limit"].includes(failure.category)) {
            if (typeof scanIncoming.requeue === "function" && requeueCandidate(candidate)) {
              state.processed[fingerprint].status = "retryable";
              state.system_error = failure;
              enterWorkflowBackoff(failure.code);
              saveBestEffort();
              return publicState();
            }
            pauseWithError("send_retry_queue_paused", "回复尚未发出，但安全重试队列不可用，请人工检查后再启动");
            saveBestEffort();
            return publicState();
          }
          pauseForSystemError(error, {
            traceId,
            durationMs: generationStartedAt === null ? undefined : Date.now() - generationStartedAt
          });
          saveBestEffort();
        }
        return publicState();
      }
      if (!isCurrentRun()) return deferInterruptedReply(fingerprint, candidate);
      Object.assign(state.processed[fingerprint], {
        action: generated.action,
        reason_code: generated.reasonCode
      });
      const reply = normalizeText(generated?.reply);
      if (generated.action === "silent") {
        setActivity("silent", {
          traceId,
          action: generated.action,
          reasonCode: generated.reasonCode,
          deliveryStatus: "not_attempted",
          detailCode: "no_reply_needed"
        });
        appendDiagnostic("reply_send_skipped", {
          phase: "send",
          code: "no_reply_needed",
          traceId,
          action: generated.action,
          reasonCode: generated.reasonCode,
          send_attempted: false,
          send_result: "not_attempted"
        });
        retryGenerations.delete(fingerprint);
        pendingUnsentContexts.delete(contact.id);
        state.processed[fingerprint].status = "silent";
        if (generated.reasonCode === "no_reply_needed") updateContactState(contact.id, { clarify_pending: false });
        clearPendingObservation(candidate);
        state.last_event = "silent_processed";
        state.last_error = "";
        state.last_failure_context = null;
        state.system_error = null;
        save();
        return publicState();
      }
      return await executeCandidateSend({
        dataDir,
        activeTouchDir,
        now,
        getState: () => state,
        getWorkflowMode: () => workflowMode,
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
      }, {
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
      });
    } catch (error) {
      if (isCurrentRun()) {
        pauseForFailure("auto_reply_error_paused", error?.message || error || "自动回复失败");
        saveBestEffort();
      }
      return publicState();
    } finally {
      try {
        if (lock?.ok) coordinator.release(lock.lock.owner);
      } catch (error) {
        pauseForFailure("runtime_lock_release_failed_paused", error?.message || error || "微信运行锁释放失败");
        saveBestEffort();
      } finally {
        scanActive = false;
      }
    }
  }

  const {
    pauseWorkflow,
    resumeWorkflow,
    runWorkflowStep,
    prepareWorkflowRecipients,
    screenWorkflowRecipients
  } = createAutoReplyWorkflowAdapter({
    activeTouchDir,
    now,
    getState: () => state,
    deepSeekClient,
    expertStore,
    send,
    runStep,
    scanIncoming,
    pause,
    waitForScanIdle,
    discardTestScopeRuntimeState,
    resolveContactScope,
    resetWorkflowBackoff,
    enterWorkflowBackoff,
    backoffResult,
    getWorkflowBackoff,
    clearWorkflowBackoffUntil,
    clearWorkflowDiagnosticCache,
    appendDiagnostic,
    setActivity,
    save,
    publicState,
    runOnce,
    getStarting: () => starting,
    incrementRunEpoch: () => { runEpoch += 1; },
    clearTimer: () => {
      if (timer) cancelSchedule(timer);
      timer = null;
    },
    setPrimeRetryNeeded: (value) => { primeRetryNeeded = value; },
    getPrimeRetryNeeded: () => primeRetryNeeded,
    getWorkflowMode: () => workflowMode,
    setWorkflowMode: (value) => { workflowMode = value; },
    setWorkflowRecipients: (value) => { workflowRecipients = value; },
    setWorkflowIsEnabled: (value) => { workflowIsEnabled = value; },
    getWorkflowStepActive: () => workflowStepActive,
    setWorkflowStepActive: (value) => { workflowStepActive = value; },
    getWorkflowStartPending: () => workflowStartPending,
    setWorkflowStartPending: (value) => { workflowStartPending = value; },
    getWorkflowPauseGeneration: () => workflowPauseGeneration,
    setRestoreWorkflowChatSurface: (value) => { restoreWorkflowChatSurface = value; },
    getWorkflowHandled: () => workflowHandled,
    setWorkflowHandled: (value) => { workflowHandled = value; },
    setWorkflowProgress: (value) => { workflowProgress = value; },
    setScanTraceId: (value) => { scanTraceId = value; }
  });
  return { acknowledgeManualFollowup, pause, pauseWorkflow, prepareWorkflowRecipients, screenWorkflowRecipients, resumeContact, resumeWorkflow, runOnce, runWorkflowStep, start, status };
}

function registerAutoReplyIpc(options = {}) {
  const ipcMain = options.ipcMain || require("electron").ipcMain;
  const getMainWindow = options.getMainWindow;

  function sendState(target, state) {
    if (!target || target.isDestroyed?.()) return;
    try {
      target.webContents?.send?.("auto-reply:update", { ok: true, state });
    } catch {
      // A renderer can reload between state transitions; polling remains the fallback.
    }
  }

  function showMainWindow() {
    const mainWindow = getMainWindow?.();
    if (!mainWindow || mainWindow.isDestroyed?.()) return;
    try {
      mainWindow.show?.();
      mainWindow.focus?.();
    } catch {}
  }

  const {
    createFloatingWindow,
    hideFloatingWindow,
    getFloatingWindow
  } = createAutoReplyFloatingWindow({
    BrowserWindow: options.BrowserWindow,
    screen: options.screen,
    preloadPath: options.preloadPath,
    rendererPath: options.rendererPath,
    showMainWindow
  });

  const controller = createAutoReplyController({
    ...options,
    onStateChange: (state) => {
      try {
        options.onStateChange?.(state);
      } catch {}
      const mainWindow = getMainWindow?.();
      sendState(mainWindow, state);
      sendState(getFloatingWindow(), state);
    }
  });

  function consumeTrustedClick(event, payload) {
    const token = String(payload?.clickToken || "");
    const mainWindow = getMainWindow?.();
    if (!token || consumedClickTokens.has(token) || !mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents || !mainWindow.isFocused()) return false;
    consumedClickTokens.add(token);
    if (consumedClickTokens.size > 200) consumedClickTokens.delete(consumedClickTokens.values().next().value);
    return true;
  }

  ipcMain.handle("auto-reply:status", () => ({ ok: true, state: controller.status() }));
  ipcMain.handle("auto-reply:start", async (event, payload = {}) => {
    if (!consumeTrustedClick(event, payload)) {
      return { ok: false, error: "请在主窗口中手动点击启动自动回复" };
    }
    const started = controller.start({ contactId: String(payload?.contactId || "") });
    if (controller.status().status === "starting") {
      const progressWindow = createFloatingWindow();
      if (progressWindow && !progressWindow.isDestroyed?.()) {
        sendState(progressWindow, controller.status());
        const mainWindow = getMainWindow?.();
        if (mainWindow && !mainWindow.isDestroyed?.()) mainWindow.hide?.();
        if (typeof progressWindow.showInactive === "function") progressWindow.showInactive();
        else progressWindow.show?.();
      }
    }
    return started;
  });
  ipcMain.handle("auto-reply:acknowledge-manual-followup", (event, payload = {}) => {
    if (!consumeTrustedClick(event, payload)) return { ok: false, error: "请在主窗口中手动确认人工提醒已处理" };
    return controller.acknowledgeManualFollowup();
  });
  ipcMain.handle("auto-reply:resume-contact", (event, payload = {}) => {
    if (!consumeTrustedClick(event, payload)) return { ok: false, error: "请在主窗口中手动恢复该客户的 AI 回复" };
    return controller.resumeContact(String(payload?.contactId || ""));
  });
  ipcMain.handle("auto-reply:pause", () => controller.pause());
  ipcMain.handle("auto-reply:show-main", () => {
    hideFloatingWindow();
    showMainWindow();
    return { ok: true, state: controller.status() };
  });
  return controller;
}

module.exports = {
  createAutoReplyController,
  registerAutoReplyIpc
};
