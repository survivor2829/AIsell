const crypto = require("node:crypto");
const { diagnostics, normalizeReceiptDiagnostics } = require("./diagnostics.cjs");
const { sanitizeWechatWindowDiagnostics } = require("../shared/wechat-window-diagnostics.cjs");
const { AUTO_REPLY_ACTIONS, AUTO_REPLY_REASON_CODES } = require("./auto-reply-decision.cjs");
const {
  AUTO_REPLY_ACTIVITY_PHASES,
  AUTO_REPLY_DELIVERY_STATES,
  HEALTHY_SCAN_REASONS,
  RECOVERY_ACTIONS,
  RETRYABLE_CURRENT_SESSION_REASONS,
  SCAN_CAPTURE_MODES,
  SCAN_DEGRADED_AFTER,
  SCAN_HEALTH_VALUES,
  SCAN_OBSERVATION_INTERVAL_MS,
  SCAN_OBSERVATION_REASONS,
  SCAN_OBSERVATION_ROLES,
  SCAN_OBSERVATION_SOURCES,
  SCAN_OBSERVATION_TRIGGERS,
  USER_IDLE_WAIT_REASON
} = require("./auto-reply-constants.cjs");
const { normalizeText } = require("./auto-reply-text.cjs");
const {
  appendDiagnosticLine,
  diagnosticCode,
  normalizeAiWarningCode,
  sanitizeMessageRead,
  sanitizeSessionProbe,
  sanitizeStructuredScanDiagnostics,
  scanReason
} = require("./auto-reply-diagnostics.cjs");
const { normalizeFailureContext } = require("./auto-reply-state.cjs");
const { incomingEvidenceFor } = require("./auto-reply-contacts.cjs");

function createAutoReplyTelemetry(ctx) {
  const {
    diagnosticLogFile,
    diagnosticRunId,
    diagnosticTraceSecret,
    passport,
    passportFailureSignatures,
    passportResults,
    retryDelays,
    now,
    getState,
    getWorkflowMode,
    getWorkflowProgress,
    setWorkflowStartPending,
    getScanTraceId,
    notifyStateChange
  } = ctx;

  let diagnosticSequence = 0;
  let lastScanObservation = { key: "", at: 0 };
  let scanHour = "";
  let scanHourStats = null;
  let workflowBackoff = { attempt: 0, until: 0, reasonCode: "" };
  const workflowDiagnosticCache = new Map();
  const initialState = getState();
  const initialActivityAt = now().toISOString();
  let activity = {
    phase: initialState.status === "running"
      ? "listening"
      : initialState.status === "starting"
        ? "starting"
        : initialState.status === "paused"
          ? "paused"
          : "idle",
    phase_started_at: initialActivityAt,
    contact_label: "",
    action: "",
    reason_code: "",
    trace_id: "",
    delivery_status: "not_attempted",
    detail_code: diagnosticCode(initialState.last_event, initialState.status === "paused" ? "paused" : "")
  };

  function setActivity(phase, details = {}) {
    const progressText = {
      prime: "正在初始化消息读取，完成后开始监听", scanning: "正在检查客户消息",
      candidate: "已发现客户消息", generating: "正在生成客户回复",
      preparing_send: "正在定位客户输入框", sending: "正在发送客户回复",
      sent_verified: "客户回复已发送", listening: "本次未发现待回复消息"
    }[phase];
    if (getWorkflowMode() && progressText) getWorkflowProgress()?.(progressText);
    // `waiting` has one precise meaning in the UI: the computer is actively
    // being used. Never use it as a generic fallback for scanner or sender
    // failures, otherwise a real execution fault looks like an idle gate.
    const nextPhase = AUTO_REPLY_ACTIVITY_PHASES.has(phase) ? phase : "scanning";
    const observedAt = now().toISOString();
    const phaseChanged = activity.phase !== nextPhase;
    const traceId = String(details.traceId || "").trim().toLowerCase();
    const action = normalizeText(details.action).toLowerCase();
    const deliveryStatus = diagnosticCode(details.deliveryStatus, "");
    const nextActivity = {
      ...activity,
      phase: nextPhase,
      phase_started_at: phaseChanged ? observedAt : activity.phase_started_at,
      ...(Object.hasOwn(details, "contactLabel")
        ? { contact_label: normalizeText(details.contactLabel) }
        : {}),
      ...(Object.hasOwn(details, "action") ? { action: AUTO_REPLY_ACTIONS.has(action) ? action : "" } : {}),
      ...(Object.hasOwn(details, "reasonCode")
        ? { reason_code: diagnosticCode(details.reasonCode, "") }
        : {}),
      ...(Object.hasOwn(details, "traceId")
        ? { trace_id: /^[a-f0-9]{24}$/u.test(traceId) ? traceId : "" }
        : {}),
      ...(Object.hasOwn(details, "deliveryStatus")
        ? { delivery_status: AUTO_REPLY_DELIVERY_STATES.has(deliveryStatus) ? deliveryStatus : "not_attempted" }
        : {}),
      ...(Object.hasOwn(details, "detailCode")
        ? { detail_code: diagnosticCode(details.detailCode, "") }
        : {})
    };
    if (JSON.stringify(nextActivity) === JSON.stringify(activity)) return;
    activity = nextActivity;
    notifyStateChange();
  }

  function setFailureContext(details) {
    getState().last_failure_context = normalizeFailureContext(details);
  }

  function clearRecoveredScanFailureContext() {
    const state = getState();
    const context = normalizeFailureContext(state.last_failure_context);
    if (context && new Set(["scan", "prime"]).has(context.phase) && context.recovery_action === "wait_for_idle") {
      state.last_failure_context = null;
    }
  }

  function occurrenceTraceId(fingerprint) {
    const occurrence = normalizeText(fingerprint);
    if (!occurrence) return "";
    return crypto.createHmac("sha256", diagnosticTraceSecret).update(occurrence).digest("hex").slice(0, 24);
  }

  function candidateTraceId(candidate, fingerprint = "") {
    const evidence = incomingEvidenceFor(candidate);
    const strongEvidence = [
      evidence.runtimeId ? `runtime:${evidence.runtimeId}` : "",
      evidence.visualEvidenceRuntimeId ? `visual:${evidence.visualEvidenceRuntimeId}` : "",
      evidence.messageSignature ? `message:${evidence.messageSignature}` : ""
    ]
      .filter(Boolean);
    if (!strongEvidence.length) return occurrenceTraceId(fingerprint);
    return occurrenceTraceId([
      ...strongEvidence,
      Math.max(0, Math.floor(Number(candidate?.pid) || 0)),
      normalizeText(candidate?.hWnd)
    ].join("\n"));
  }

  function scanObservationReference(result) {
    const values = [
      result?.activeSessionBindingHash,
      result?.activeSessionMessageSignature,
      result?.messageSignature,
      result?.previewSignature,
      result?.runtimeId,
      result?.visualEvidenceRuntimeId
    ]
      .map((value) => normalizeText(value).toLowerCase())
      .filter((value) => /^[a-f0-9]{64}$/u.test(value) || /^visual:v[12]:[a-f0-9]{64}$/u.test(value));
    if (!values.length) return "";
    return crypto.createHmac("sha256", diagnosticTraceSecret).update(values.join("\n")).digest("hex").slice(0, 24);
  }

  function appendScanObservation(result, phase, reason) {
    const messageRead = sanitizeMessageRead(result?.messageRead);
    if (phase !== "scan" || !SCAN_OBSERVATION_REASONS.has(reason) && !Object.keys(messageRead).length) return;
    const rawSource = diagnosticCode(result?.source, "");
    const rawTrigger = diagnosticCode(result?.scanTrigger || result?.trigger, "");
    const source = SCAN_OBSERVATION_SOURCES.has(rawSource) ? rawSource : "scan_driver";
    const trigger = SCAN_OBSERVATION_TRIGGERS.has(rawTrigger) ? rawTrigger : "poll";
    const latestRole = diagnosticCode(result?.latestRole, "");
    const role = SCAN_OBSERVATION_ROLES.has(latestRole) ? latestRole : "unknown";
    const sessionBound = [result?.activeSessionBound, result?.currentSessionBound, result?.current_session_bound]
      .find((value) => typeof value === "boolean");
    const observationRef = scanObservationReference(result);
    const pid = Math.max(0, Math.floor(Number(result?.pid) || 0));
    const hWnd = normalizeText(result?.hWnd);
    const key = [reason, source, trigger, sessionBound, role, observationRef, pid, hWnd, result?.captureMode, JSON.stringify(messageRead)].join("\n");
    const observedAt = now().getTime();
    if (key === lastScanObservation.key
      && Number.isFinite(observedAt)
      && observedAt - lastScanObservation.at < SCAN_OBSERVATION_INTERVAL_MS) return;
    lastScanObservation = { key, at: Number.isFinite(observedAt) ? observedAt : 0 };
    appendDiagnostic("scan_observation", {
      phase,
      code: reason,
      scanSource: source,
      scanTrigger: trigger,
      currentSessionBound: sessionBound,
      latestRole: role,
      observationRef,
      pid: result?.pid,
      hWnd: result?.hWnd,
      captureMode: result?.captureMode,
      messageRead: result?.messageRead,
      headerRead: result?.headerRead,
      diagnostics: result?.diagnostics
    });
  }

  function appendDiagnostic(event, details = {}) {
    const state = getState();
    if (event === "workflow_scope_excluded" || event === "workflow_step_return") {
      const duringBackoff = event === "workflow_step_return" && workflowBackoff.until > now().getTime()
        && details.code === workflowBackoff.reasonCode;
      const signature = duringBackoff ? JSON.stringify([details.code, workflowBackoff.until])
        : JSON.stringify([details.code, details.eligible_count, details.alias_count,
          details.alias_json_length, details.excluded_count, details.excludedReasons]);
      if (workflowDiagnosticCache.get(event) === signature) return;
      workflowDiagnosticCache.set(event, signature);
    }
    const phase = diagnosticCode(details.phase, "runtime");
    const code = diagnosticCode(details.code || state.last_scan_reason, "");
    const entry = {
      v: 1,
      ts: now().toISOString(),
      run_id: diagnosticRunId,
      seq: ++diagnosticSequence,
      event: diagnosticCode(event, "diagnostic_event"),
      phase,
      status: diagnosticCode(state.status, "unknown"),
      scan_health: SCAN_HEALTH_VALUES.has(state.scan_health) ? state.scan_health : "unknown",
      consecutive_scan_failures: Math.max(0, Math.floor(Number(state.consecutive_scan_failures) || 0))
    };
    if (code) entry.code = code;
    const traceId = String(details.trace_id || details.traceId || "").trim().toLowerCase();
    if (/^[a-f0-9]{24}$/u.test(traceId)) entry.trace_id = traceId;
    const action = normalizeText(details.action).toLowerCase();
    if (AUTO_REPLY_ACTIONS.has(action)) entry.action = action;
    const reasonCode = normalizeText(details.reason_code || details.reasonCode).toLowerCase();
    if (AUTO_REPLY_REASON_CODES.has(reasonCode)) entry.reason_code = reasonCode;
    const errorCode = normalizeAiWarningCode(details.error_code || details.errorCode);
    if (errorCode) entry.error_code = errorCode;
    const pid = Math.floor(Number(details.pid));
    if (Number.isSafeInteger(pid) && pid > 0) entry.wechat_pid = pid;
    const windowHandle = String(details.hWnd || "").trim();
    if (/^[0-9]{1,20}$/.test(windowHandle)) entry.wechat_window_handle = windowHandle;
    const reasonRef = String(details.reasonRef || "").trim().toLowerCase();
    if (/^[a-f0-9]{12}$/.test(reasonRef)) entry.reason_ref = reasonRef;
    const captureMode = diagnosticCode(details.capture_mode || details.captureMode, "");
    if (SCAN_CAPTURE_MODES.has(captureMode)) entry.capture_mode = captureMode;
    const scanSource = diagnosticCode(details.scan_source || details.scanSource, "");
    if (SCAN_OBSERVATION_SOURCES.has(scanSource)) entry.scan_source = scanSource;
    const scanTrigger = diagnosticCode(details.scan_trigger || details.scanTrigger, "");
    if (SCAN_OBSERVATION_TRIGGERS.has(scanTrigger)) entry.scan_trigger = scanTrigger;
    if (typeof details.current_session_bound === "boolean") entry.current_session_bound = details.current_session_bound;
    else if (typeof details.currentSessionBound === "boolean") entry.current_session_bound = details.currentSessionBound;
    const latestRole = diagnosticCode(details.latest_role || details.latestRole, "");
    if (SCAN_OBSERVATION_ROLES.has(latestRole)) entry.latest_role = latestRole;
    if (entry.event === "scan_observation") Object.assign(entry, sanitizeMessageRead(details.messageRead));
    const observationRef = String(details.observation_ref || details.observationRef || "").trim().toLowerCase();
    if (/^[a-f0-9]{24}$/.test(observationRef)) entry.observation_ref = observationRef;
    for (const field of ["context_turn_count", "user_turn_count", "assistant_turn_count"]) {
      const count = Math.floor(Number(details[field]));
      if (Number.isSafeInteger(count) && count >= 0) entry[field] = count;
    }
    for (const field of ["duration_ms", "preflight_ms", "draft_ms", "before_send_ms", "send_ms", "total_ms"]) {
      const duration = Math.floor(Number(details[field]));
      if (Number.isSafeInteger(duration) && duration >= 0) entry[field] = duration;
    }
    for (const [field, maximum] of Object.entries({
      required_idle_ms: 60_000,
      observed_idle_ms: 86_400_000,
      retry_attempt: 100,
      retry_polls_remaining: 100,
      retry_after_ms: 300_000,
      eligible_count: 10_000,
      alias_count: 30_000,
      alias_json_length: 1_000_000,
      excluded_count: 10_000,
      scope_ms: 60_000
    })) {
      const numeric = Math.floor(Number(details[field]));
      if (Number.isSafeInteger(numeric) && numeric >= 0 && numeric <= maximum) entry[field] = numeric;
    }
    const deliveryAttempt = Math.floor(Number(details.delivery_attempt));
    if (entry.event === "workflow_scan_hourly") {
      for (const field of ["foreground_count", "observe_idle_count", "navigation_count", "passive_miss",
        "foreground_prime", "foreground_unread_candidate", "foreground_periodic_recheck",
        "foreground_pending_state", "foreground_chat_surface_restore", "foreground_passive_unusable", "foreground_other"]) {
        const count = Math.floor(Number(details[field]));
        if (Number.isSafeInteger(count) && count >= 0) entry[field] = count;
      }
    }
    if (Number.isSafeInteger(deliveryAttempt) && deliveryAttempt >= 1 && deliveryAttempt <= 100) entry.delivery_attempt = deliveryAttempt;
    if (typeof details.send_attempted === "boolean") entry.send_attempted = details.send_attempted;
    if (typeof details.draft_phase_started === "boolean") entry.draft_phase_started = details.draft_phase_started;
    if (typeof details.composer_touched === "boolean") entry.composer_touched = details.composer_touched;
    Object.assign(entry, normalizeReceiptDiagnostics(details));
    const draftStage = diagnosticCode(details.draft_stage, "");
    if (draftStage) entry.draft_stage = draftStage;
    const inputReadReason = diagnosticCode(details.input_read_reason, "");
    if (inputReadReason) entry.input_read_reason = inputReadReason;
    const incomingChangeKind = diagnosticCode(details.incoming_change_kind, "");
    if (new Set(["ocr_unresolved", "proven_different"]).has(incomingChangeKind)) entry.incoming_change_kind = incomingChangeKind;
    const sendResult = diagnosticCode(details.send_result, "");
    if (new Set(["not_attempted", "sent_verified", "outcome_unknown"]).has(sendResult)) entry.send_result = sendResult;
    for (const field of ["outcome", "side_effect", "retryability", "failure_stage"]) {
      const value = diagnosticCode(details[field], "");
      if (value) entry[field] = value;
    }
    const recoveryAction = diagnosticCode(details.recovery_action, "");
    if (RECOVERY_ACTIONS.has(recoveryAction)) entry.recovery_action = recoveryAction;
    const sendPhase = diagnosticCode(details.send_phase, "");
    if (sendPhase) entry.send_phase = sendPhase;
    const verificationMode = diagnosticCode(details.verification_mode, "");
    if (verificationMode) entry.verification_mode = verificationMode;
    if (code === "session_probe_unsupported") Object.assign(entry, sanitizeSessionProbe(details.sessionProbe));
    Object.assign(entry, sanitizeStructuredScanDiagnostics(details));
    Object.assign(entry, sanitizeWechatWindowDiagnostics(details.diagnostics));
    appendDiagnosticLine(diagnosticLogFile, entry);
    const passportTaskId = entry.trace_id || `${diagnosticRunId}-${entry.seq}`;
    const passportReason = entry.reason_code || entry.code || "";
    passport?.recordEvent("auto_reply", passportTaskId, {
      stage: entry.event,
      direction: /started$/u.test(entry.event) ? "in" : "out",
      durationMs: entry.total_ms ?? entry.duration_ms,
      status: entry.send_result || entry.status || "observed",
      reasonCode: passportReason,
      traceId: entry.trace_id || ""
    });
    const passportFailure = entry.event === "reply_send_finished" && entry.code !== "sent_verified"
      || /(?:failed|exception|blocked|skipped)$/u.test(entry.event);
    if (passportFailure) {
      const signature = `${passportTaskId}\0${entry.event}\0${passportReason}`;
      if (!passportFailureSignatures.has(signature)) {
        passportFailureSignatures.add(signature);
        const evidence = passport?.recordFailure("auto_reply", passportTaskId, {
          stage: entry.event,
          reasonCode: passportReason || "auto_reply_failure_reason_missing",
          traceId: entry.trace_id || "",
          rawReading: details,
          expected: { send_result: "sent_verified", current_session_bound: true }
        });
        if (evidence?.attachments?.length) entry.passport_attachments = evidence.attachments;
      }
    }
    if (entry.event === "reply_send_finished" || entry.event === "reply_send_skipped") {
      const status = entry.send_result || (entry.event === "reply_send_skipped" ? entry.action === "handoff" ? "handoff" : "silent" : "failed");
      passportResults.set(passportTaskId, {
        taskId: passportTaskId,
        status,
        reasonCode: status === "sent_verified" ? "" : passportReason || "auto_reply_failure_reason_missing",
        attachments: entry.passport_attachments || []
      });
      passport?.writeRunBill("auto_reply", diagnosticRunId, [...passportResults.values()]);
    }
    const benignPauseCodes = new Set([
      "",
      "paused",
      "paused_by_user",
      "workflow_paused",
      "workflow_takeover",
      "recovered_after_restart",
      "state_upgraded_paused",
      USER_IDLE_WAIT_REASON,
      "wechat_operation_busy",
      "pause_requested",
      "stopped_by_user"
    ]);
    const waitingDiagnostic = entry.code === USER_IDLE_WAIT_REASON
      || new Set(["scan_waiting", "reply_retry_enqueued", "reply_retry_waiting"]).has(entry.event);
    const failedSendDiagnostic = entry.event === "reply_send_finished" && entry.code !== "sent_verified";
    const unexpectedPauseDiagnostic = (entry.event === "paused" || entry.event.endsWith("_paused"))
      && !benignPauseCodes.has(entry.code || "");
    const errorDiagnostic = /failed|exception|blocked/u.test(entry.event)
      || entry.event === "reply_manual_review_required"
      || entry.event === "reply_outcome_assumed_sent"
      || failedSendDiagnostic
      || unexpectedPauseDiagnostic;
    diagnostics().event("auto_reply", entry.event, {
      ...entry,
      ...(details.local_raw ? { local_raw: details.local_raw } : {}),
      scan_mode: entry.scan_source,
      trigger_code: entry.scan_trigger,
      legacy_diagnostic_run_id: entry.run_id
    }, {
      level: waitingDiagnostic ? "warn" : errorDiagnostic ? "error" : "info",
      code: entry.code || "",
      phase: entry.phase || "",
      traceId: getScanTraceId(),
      trace: ["scan_observation", "start_requested", "started", "prime_deferred"].includes(entry.event),
      recover: entry.event === "scan_healthy" || entry.code === "sent_verified"
    });
  }

  function markWechatBusy() {
    const state = getState();
    const changed = state.scan_health !== "waiting" || state.last_scan_reason !== "wechat_operation_busy";
    state.scan_health = "waiting";
    state.last_scan_reason = "wechat_operation_busy";
    if (changed) appendDiagnostic("scan_waiting", { phase: "coordinator", code: "wechat_operation_busy" });
  }

  function recordScanResult(result, phase = "scan") {
    const state = getState();
    const previousHealth = state.scan_health;
    const previousReason = state.last_scan_reason;
    const previousFailures = Math.max(0, Math.floor(Number(state.consecutive_scan_failures) || 0));
    const normalizedReason = result?.ok === true
      ? result?.reason ? scanReason(result.reason) : { code: phase === "prime" ? "baseline_ready" : "candidate_detected", ref: "" }
      : scanReason(result?.reason);
    const reason = normalizedReason.code;
    const observedAt = now().toISOString();
    state.last_scan_at = observedAt;
    state.last_scan_reason = reason;

    const neutral = reason === "baseline_epoch_changed"
      || reason === "unread_preview_pending"
      || RETRYABLE_CURRENT_SESSION_REASONS.has(reason)
      || phase === "prime" && reason === "no_current_conversation";
    const successful = result?.ok === true || HEALTHY_SCAN_REASONS.has(reason);
    const waitingForUserIdle = reason === USER_IDLE_WAIT_REASON;
    if (waitingForUserIdle) {
      state.scan_health = "waiting";
      state.consecutive_scan_failures = 0;
      if (normalizeFailureContext(state.last_failure_context)?.phase !== "send") {
        setFailureContext({
          phase: phase === "prime" ? "prime" : "scan",
          code: reason,
          recovery_action: "wait_for_idle",
          required_idle_ms: result?.requiredIdleMs ?? result?.required_idle_ms,
          observed_idle_ms: result?.observedIdleMs ?? result?.observed_idle_ms
        });
      }
    } else if (neutral) {
      if (!SCAN_HEALTH_VALUES.has(state.scan_health) || state.scan_health === "unknown") state.scan_health = "checking";
    } else if (successful) {
      state.scan_health = "healthy";
      state.last_scan_success_at = observedAt;
      state.consecutive_scan_failures = 0;
      clearRecoveredScanFailureContext();
    } else {
      state.consecutive_scan_failures = Math.max(0, Math.floor(Number(state.consecutive_scan_failures) || 0)) + 1;
      state.scan_health = state.consecutive_scan_failures >= SCAN_DEGRADED_AFTER ? "degraded" : "warning";
    }

    const changed = previousHealth !== state.scan_health || previousReason !== reason;
    const recovered = successful && (previousFailures > 0 || previousHealth === "warning" || previousHealth === "degraded");
    const becameHealthy = successful && previousHealth !== "healthy";
    const faultChanged = !successful && !neutral && !waitingForUserIdle && changed;
    appendScanObservation(result, phase, reason);
    if (waitingForUserIdle && changed || neutral && changed || recovered || becameHealthy || faultChanged) {
      appendDiagnostic(waitingForUserIdle ? "scan_waiting" : neutral ? phase === "prime" ? "prime_skipped" : "scan_cancelled" : recovered ? "scan_recovered" : successful ? "scan_healthy" : "scan_failed", {
        phase,
        code: reason,
        reasonRef: normalizedReason.ref,
        pid: result?.pid,
        hWnd: result?.hWnd,
        sessionProbe: result?.sessionProbe,
        transitionDetail: result?.transitionDetail,
        nestedReason: result?.nestedReason,
        window: result?.window,
        dpi: result?.dpi ?? result?.DPI ?? result?.windowDpi,
        counts: result?.counts,
        headerRead: result?.headerRead,
        headerSite: result?.headerSite,
        unreadSenderHinted: result?.unreadSenderHinted,
        diagnostics: result?.diagnostics,
        required_idle_ms: result?.requiredIdleMs ?? result?.required_idle_ms,
        observed_idle_ms: result?.observedIdleMs ?? result?.observed_idle_ms
      });
    }
    return successful || neutral || waitingForUserIdle;
  }

  function recordWorkflowScanStats(result, { prime = false, navigation = false } = {}) {
    if (!getWorkflowMode()) return;
    const hour = now().toISOString().slice(0, 13);
    if (scanHour && scanHour !== hour && scanHourStats) {
      appendDiagnostic("workflow_scan_hourly", { phase: "workflow", code: "workflow_scan_hourly", ...scanHourStats });
    }
    if (scanHour !== hour) {
      scanHour = hour;
      scanHourStats = {
        foreground_count: 0,
        observe_idle_count: 0,
        navigation_count: 0,
        passive_miss: 0,
        foreground_prime: 0,
        foreground_unread_candidate: 0,
        foreground_periodic_recheck: 0,
        foreground_pending_state: 0,
        foreground_chat_surface_restore: 0,
        foreground_passive_unusable: 0,
        foreground_other: 0
      };
    }
    if (navigation) scanHourStats.navigation_count += 1;
    if (result?.passive === true && result.reason === "no_unread_message") scanHourStats.observe_idle_count += 1;
    if (result?.foregroundScan === true || prime) {
      scanHourStats.foreground_count += 1;
      const key = `foreground_${prime ? "prime" : result.foregroundReason}`;
      scanHourStats[Object.hasOwn(scanHourStats, key) ? key : "foreground_other"] += 1;
    }
    if (result?.passiveMiss === true) scanHourStats.passive_miss += 1;
  }

  function resetWorkflowBackoff() {
    workflowBackoff = { attempt: 0, until: 0, reasonCode: "" };
  }

  function enterWorkflowBackoff(reasonCode) {
    const state = getState();
    const attempt = workflowBackoff.attempt + 1;
    const retryAfterMs = retryDelays[Math.min(attempt - 1, retryDelays.length - 1)];
    workflowBackoff = { attempt, until: now().getTime() + retryAfterMs, reasonCode };
    setWorkflowStartPending(true);
    state.last_event = "workflow_backoff";
    state.last_error = "";
    appendDiagnostic("workflow_backoff", { phase: "workflow", code: reasonCode, retry_attempt: attempt, retry_after_ms: retryAfterMs });
  }

  function backoffResult() {
    const retryAfterMs = Math.max(0, workflowBackoff.until - now().getTime());
    return {
      handled: false,
      status: "backoff",
      reasonCode: workflowBackoff.reasonCode,
      attempt: workflowBackoff.attempt,
      retryAfterMs,
      progressText: `${workflowBackoff.reasonCode === "workflow_chat_navigation_failed" ? "返回聊天失败" : "云端智能暂时不可用"}，约 ${Math.ceil(retryAfterMs / 1000)} 秒后自动重试`
    };
  }

  return {
    getActivity: () => activity,
    setActivity,
    setFailureContext,
    clearRecoveredScanFailureContext,
    occurrenceTraceId,
    candidateTraceId,
    scanObservationReference,
    appendScanObservation,
    appendDiagnostic,
    markWechatBusy,
    recordScanResult,
    recordWorkflowScanStats,
    resetWorkflowBackoff,
    enterWorkflowBackoff,
    backoffResult,
    getWorkflowBackoff: () => workflowBackoff,
    clearWorkflowBackoffUntil: () => { workflowBackoff.until = 0; },
    clearWorkflowDiagnosticCache: () => workflowDiagnosticCache.clear()
  };
}

module.exports = {
  createAutoReplyTelemetry
};
