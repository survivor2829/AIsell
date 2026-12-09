const crypto = require("node:crypto");
const { AUTO_REPLY_TRANSITIONS, assertTransition } = require("../shared/wechat-module-state.cjs");
const { expertDocuments, normalizeText } = require("./auto-reply-text.cjs");
const { diagnosticCode, normalizeAiWarningCode } = require("./auto-reply-diagnostics.cjs");
const { resolveWorkflowContactScope, testContactLabel, testContactUniverse } = require("./auto-reply-contacts.cjs");

function createAutoReplyWorkflowAdapter(ctx) {
  const {
    activeTouchDir,
    now,
    getState,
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
    getStarting,
    incrementRunEpoch,
    clearTimer,
    setPrimeRetryNeeded,
    getPrimeRetryNeeded,
    getWorkflowMode,
    setWorkflowMode,
    setWorkflowRecipients,
    setWorkflowIsEnabled,
    getWorkflowStepActive,
    setWorkflowStepActive,
    getWorkflowStartPending,
    setWorkflowStartPending,
    getWorkflowPauseGeneration,
    setRestoreWorkflowChatSurface,
    getWorkflowHandled,
    setWorkflowHandled,
    setWorkflowProgress,
    setScanTraceId
  } = ctx;

  async function pauseWorkflow(reason = "workflow_paused") {
    setWorkflowIsEnabled(() => false);
    pause(reason);
    setWorkflowStartPending(true);
    await waitForScanIdle();
    while (getStarting()) await new Promise((resolve) => setTimeout(resolve, 10));
    return { ok: true, state: publicState() };
  }

  function resumeWorkflow() {
    // Finite work owns WeChat immediately; do not leave the standalone reply
    // timer running until the first reply step after the queue drains.
    if (!getWorkflowMode()) pause("workflow_takeover");
    setWorkflowStartPending(true);
    resetWorkflowBackoff();
    appendDiagnostic("workflow_resume_requested", { phase: "control", code: "workflow_resume_requested" });
    clearWorkflowDiagnosticCache();
    return { ok: true };
  }

  async function runWorkflowStep(input = {}) {
    const state = getState();
    const enabled = typeof input.isEnabled === "function" ? input.isEnabled : () => false;
    let scopeMetrics = {};
    const stepReturn = (result, reasonCode, diagCode = reasonCode) => {
      appendDiagnostic("workflow_step_return", { phase: "workflow", code: diagCode, ...scopeMetrics });
      return { ...result, reasonCode, ...scopeMetrics };
    };
    if (getWorkflowStepActive()) return stepReturn({ handled: false, status: "busy" }, "workflow_step_busy");
    if (!enabled()) return stepReturn({ handled: false, status: "paused" }, "workflow_paused");
    setWorkflowStepActive(true);
    setWorkflowProgress(typeof input.onProgress === "function" ? input.onProgress : null);
    try {
      if (!getWorkflowMode()) {
        // Stop the legacy polling loop before the workflow becomes its sole
        // caller. Wait for any in-flight send to finish verification.
        pause("workflow_takeover");
        setWorkflowMode(true);
        const pauseGeneration = getWorkflowPauseGeneration();
        await waitForScanIdle();
        while (getStarting()) await new Promise((resolve) => setTimeout(resolve, 10));
        const pausedDuringTakeover = getWorkflowPauseGeneration() !== pauseGeneration || !enabled();
        const interruptedReply = normalizeText(state.pending_observation?.reason) === "reply_in_flight" ? state.pending_observation : null;
        discardTestScopeRuntimeState();
        scanIncoming.restoreTurnBoundaries?.(Object.values(state.reply_guards || {}).map((guard) => ({
          conversation: normalizeText(guard?.conversation),
          turnEpoch: Math.max(0, Math.floor(Number(guard?.turn_epoch) || 0)),
          runtimeId: normalizeText(guard?.incoming_runtime_id)
        })));
        setPrimeRetryNeeded(true);
        // A reply interrupted before it was sent (pause, update, quit) is
        // restored like the standalone start does; priming would discard it.
        if (interruptedReply && typeof scanIncoming.restorePendingObservation === "function") {
          let restored = false;
          try { restored = scanIncoming.restorePendingObservation(interruptedReply) === true; } catch {}
          if (restored) {
            state.pending_observation = interruptedReply;
            setPrimeRetryNeeded(false);
          }
        }
        setRestoreWorkflowChatSurface(true);
        if (pausedDuringTakeover) {
          return stepReturn({ handled: false, status: "paused", progressText: "自动回复已暂停，请检查后重新启动" }, "paused_by_user");
        }
        setWorkflowStartPending(true);
      }
      if (input.afterMoments === true) setRestoreWorkflowChatSurface(true);
      clearTimer();
      if (getWorkflowMode() && state.status === "paused" && state.last_event === "paused_by_user" && !getWorkflowStartPending()) {
        return stepReturn({ handled: false, status: "paused", progressText: "自动回复已暂停，请检查后重新启动" }, "paused_by_user");
      }
      setWorkflowIsEnabled(() => enabled() === true);
      const recipients = Array.isArray(input.recipients)
        ? input.recipients.map((contact) => ({ ...contact }))
        : [];
      setWorkflowRecipients(recipients);
      if (!recipients.length) return stepReturn({ handled: false, status: "waiting" }, "workflow_recipients_empty");
      if (getWorkflowBackoff().until > now().getTime()) return stepReturn(backoffResult(), getWorkflowBackoff().reasonCode);
      if (getWorkflowBackoff().until) clearWorkflowBackoffUntil();
      const scopeStarted = Date.now();
      const scope = resolveContactScope();
      scopeMetrics = {
        eligible_count: scope.contacts?.length || 0,
        alias_count: scope.aliases?.length || 0,
        alias_json_length: JSON.stringify(scope.aliases || []).length,
        excluded_count: scope.excluded?.length || 0,
        scope_ms: Date.now() - scopeStarted,
        excludedReasons: scope.excludedReasons || {}
      };
      if (scope.excluded?.length) appendDiagnostic("workflow_scope_excluded", { phase: "scope", code: "workflow_scope_excluded", ...scopeMetrics });
      if (!scope.ok) {
        return stepReturn({ handled: false, status: "needs_attention", error: scope.error }, scope.code, `scope_invalid:${scope.code}`);
      }
      const accountName = normalizeText(input.accountName);
      if (accountName && scope.contacts.some((contact) => normalizeText(contact.wechatAccountId) !== accountName)) {
        return stepReturn({ handled: false, status: "needs_attention", error: "接待名单与当前微信账号不一致，请重新同步" }, "workflow_account_changed");
      }
      if (!enabled()) return stepReturn({ handled: false, status: "paused" }, "workflow_paused");
      if (state.status === "paused" && state.last_event !== "paused_by_user" && !getWorkflowStartPending()) {
        // Unattended: a failure pause is not a stop. The workflow already spaced this call out
        // (30 s, 2 min, 5 min), so start again instead of reporting the same pause forever.
        appendDiagnostic("workflow_auto_restart", { phase: "workflow", code: diagnosticCode(state.system_error?.code || state.last_event, "paused") });
        setWorkflowStartPending(true);
      }
      if (state.last_event === "workflow_chat_navigation_failed") {
        setWorkflowStartPending(true);
        setPrimeRetryNeeded(true);
        state.consecutive_scan_failures = 0;
      }
      if (getWorkflowStartPending()) {
        deepSeekClient?.assertAvailable();
        expertDocuments(expertStore);
        if (typeof send !== "function" || typeof runStep !== "function") throw new Error("当前版本未连接自动回复执行器");
        incrementRunEpoch();
        state.status = assertTransition(AUTO_REPLY_TRANSITIONS, state.status || "paused", "running", "auto_reply");
        state.last_event = "workflow_started";
        state.last_error = "";
        state.system_error = null;
        setWorkflowStartPending(false);
        setScanTraceId(crypto.randomUUID());
        appendDiagnostic("start_requested", { phase: "prime", code: "workflow_started" });
        setActivity(getPrimeRetryNeeded() ? "prime" : "scanning", { contactLabel: `${scope.contacts.length} 位接待联系人`, detailCode: "workflow_started" });
        save();
      }
      if (state.status !== "running") {
        if (!getWorkflowStartPending()) appendDiagnostic("workflow_step_return", { phase: "workflow", code: "start_pending_missing", ...scopeMetrics });
        return stepReturn({ handled: false, status: "needs_attention", error: state.last_error || "自动回复已暂停，请检查后重新启动" }, state.system_error?.code || state.last_event || "auto_reply_error_paused");
      }
      setWorkflowHandled(false);
      await runOnce();
      if (state.consecutive_scan_failures >= 3 && state.last_scan_reason.startsWith("wechat_chat_")) {
        state.consecutive_scan_failures = 0;
        setPrimeRetryNeeded(true);
        enterWorkflowBackoff("workflow_chat_navigation_failed");
      }
      if (getWorkflowBackoff().until > now().getTime()) return stepReturn(backoffResult(), getWorkflowBackoff().reasonCode);
      if (state.status === "paused") return stepReturn({ handled: getWorkflowHandled(), status: "needs_attention", error: state.last_error || "自动回复需要处理" }, state.system_error?.code || state.last_event || "auto_reply_error_paused");
      return {
        handled: getWorkflowHandled(),
        ...scopeMetrics,
        ...(getPrimeRetryNeeded() ? {
          progressText: "消息读取尚未初始化完成，正在等待重试"
        } : state.consecutive_scan_failures > 0 ? {
          progressText: state.last_scan_reason.startsWith("wechat_chat_")
            ? `返回聊天失败，尚未读取消息（${state.consecutive_scan_failures}/3）`
            : "本次读取消息失败，尚未回复"
        } : {}),
        status: !enabled() ? "paused" : "running",
        ...(!enabled() ? { reasonCode: "workflow_paused" } : {})
      };
    } catch (error) {
      return stepReturn({ handled: false, status: "needs_attention", error: String(error?.message || "自动回复启动失败") }, normalizeAiWarningCode(error?.code) || "auto_reply_start_failed");
    } finally {
      setWorkflowStepActive(false);
      setWorkflowProgress(null);
    }
  }

  function prepareWorkflowRecipients(contactIds) {
    if (!Array.isArray(contactIds) || !contactIds.length || contactIds.length > 1000) throw new Error("请选择要接待的联系人。");
    const universe = testContactUniverse(activeTouchDir);
    const ids = [...new Set(contactIds.map((id) => String(id).trim()))];
    const selected = ids.map((id) => universe.find((contact) => normalizeText(contact.id) === id));
    if (selected.some((contact) => !contact)) throw new Error("所选联系人已变化，请重新同步后选择。");
    const scope = resolveWorkflowContactScope(activeTouchDir, selected);
    if (scope.excluded?.length) {
      const blocked = scope.excluded[0];
      const label = testContactLabel(selected.find((contact) => normalizeText(contact.id) === blocked.id));
      throw new Error(blocked.code === "workflow_recipient_ambiguous"
        ? `接待联系人“${label}”的会话名称与其他联系人重复，请在微信中设置不同备注、重新同步后再选择`
        : `接待联系人“${label}”的资料已变化，请重新同步后再选择`);
    }
    if (!scope.ok) throw new Error(scope.error);
    return scope.contacts.map((contact) => ({ ...contact }));
  }

  function screenWorkflowRecipients(contacts) {
    try {
      const scope = resolveWorkflowContactScope(activeTouchDir, Array.isArray(contacts) ? contacts : []);
      return {
        accepted: scope.ok ? scope.contacts : [],
        excluded: scope.code === "workflow_account_changed"
          ? [...(scope.excluded || []), ...scope.contacts.map((contact) => ({ id: normalizeText(contact.id), code: "workflow_account_changed" }))]
          : scope.excluded || []
      };
    } catch {
      return {
        accepted: [],
        excluded: (Array.isArray(contacts) ? contacts : []).map((contact) => ({ id: normalizeText(contact?.id), code: "workflow_recipient_changed" }))
      };
    }
  }

  return {
    pauseWorkflow,
    resumeWorkflow,
    runWorkflowStep,
    prepareWorkflowRecipients,
    screenWorkflowRecipients
  };
}

module.exports = {
  createAutoReplyWorkflowAdapter
};
