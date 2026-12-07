const { app, BrowserWindow, ipcMain, screen } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { generateFixedScriptFallback, generatePersonalizedDraft } = require("./ai-draft.cjs");
const { runActiveTouch } = require("./active-touch-ipc.cjs");
const { preloadFile, rendererDir = "dist" } = require("./edition.cjs");
const { diagnostics } = require("./diagnostics.cjs");
const { FLOATING_PROGRESS_WINDOW, floatingProgressPosition } = require("./floating-progress-window.cjs");
const { createTouchWorkflow, restoreWechatChatSurface } = require("./touch-workflow.cjs");
const { classifyWechatFailure } = require("../shared/wechat-failure-policy.cjs");
const { createClassificationQualityLedger } = require("./classification-quality-ledger.cjs");
const {
  authorizeTask,
  classifyContacts,
  cleanupTaskCache,
  createTask,
  isBatchAuthorized,
  loadTaskState,
  markPreviousBuildTask,
  poisonedSearchCandidate,
  publicTaskState,
  recordSkippedResult,
  recoverInterruptedTask,
  retrySkippedResults,
  saveTaskState,
  sendDelayMs
} = require("../../rpa/active_touch/touch_task_state.cjs");

let floatingWindow = null;
let runnerActive = false;
let retrySkippedPending = false;
const runnerIdleWaiters = new Set();
// The longest authorized sender stage is capped at 180 seconds. Allow five
// seconds for its persisted transition and runner cleanup before returning a
// recoverable timeout to the UI.
const RUNNER_IDLE_WAIT_MS = 185_000;
let pauseRequested = false;
let stopRequested = false;
let getMainWindowRef = null;
let runtimeDataDir = "";
let runtimeCoordinator = null;
let runnerOwner = "";
let deepSeekClient = null;
let executionMode = "draft_only";
let realSendExecutor = null;
// AI 看图兜底 (微信之眼, wechat-vision-check.cjs), handed to every contact send; absent = the old skip.
let wechatEyes = null;
let realSendSessionVerifier = null;
let messageBubbleVerifier = null;
let waitForDelay = null;
let requestPauseRef = null;
let lastDiagnosticTaskSignature = "";
let currentBuildId = "";
let currentBuildVersion = "unknown";
let currentBuildCommit = "unknown";
let taskPassportStore = null;
const taskPassportFailureSignatures = new Set();
const taskPassportAttachments = new Map();
const consumedBatchTokens = new Set();
const DRAFT_GENERATION_CONCURRENCY = 3;
const PRE_SEND_RECOVERY_ATTEMPTS = 1; // One retry, then skip and move on (user 2026-11-07).
const PRE_SEND_RECOVERY_DELAYS_MS = [3_000];
const ENVIRONMENT_RECOVERY_WAIT_MS = 30_000;
const ENVIRONMENT_RECOVERY_MAX_MS = 10 * 60_000;

function consumeBatchAuthorization(payload = {}) {
  if (executionMode !== "real_send") return true;
  const token = String(payload.clickToken || "");
  if (!token || consumedBatchTokens.has(token)) return false;
  consumedBatchTokens.add(token);
  if (consumedBatchTokens.size > 200) consumedBatchTokens.delete(consumedBatchTokens.values().next().value);
  return true;
}

function activeTouchDir() {
  return runtimeDataDir || path.join(app.getPath("userData"), "data", "active_touch");
}

function contactsPath() {
  return path.join(activeTouchDir(), "contacts.json");
}

function readContacts() {
  try {
    const file = contactsPath();
    if (!fs.existsSync(file)) return [];
    const rows = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function resultCode(result) {
  return String(result?.blocked_reason || result?.state?.blocked_reason || "");
}

function resultReason(result, fallback) {
  const code = resultCode(result);
  if (/^message_input_failed_wechat_user_active(?:_attempts_[1-9]\d*)?$/u.test(code)) {
    return "电脑输入状态发生变化，消息尚未发送，正在等待后恢复";
  }
  const labels = {
    wechat_window_not_found: "未找到微信聊天主窗口，已尝试自动拉起；若停在登录确认，请先完成微信登录",
    wechat_login_required: "微信已自动拉起，请在手机上确认登录后继续",
    wechat_focus_failed: "微信窗口没有切到前台，请点一下微信窗口后再继续",
    wechat_window_not_foreground: "微信窗口未保持前台焦点，本次已安全暂停，不会强行抢回窗口",
    wechat_user_active: "电脑尚未达到连续空闲的安全条件，文案未写入微信，正在等待后恢复",
    wechat_external_input_detected: "微信写入前检测到输入状态变化，文案未写入微信，正在等待后恢复",
    wechat_input_lease_unavailable: "无法锁定电脑输入状态，消息未写入微信；请稍后重试",
    wechat_target_changed: "微信目标窗口发生变化，消息未写入微信；请确认当前微信窗口后继续",
    wechat_window_not_ready: "已找到微信主窗口，但当前尺寸不可操作；请展开微信窗口后继续",
    wechat_window_ambiguous: "检测到多个个人微信主窗口，请只保留一个可见主窗口后继续",
    wechat_window_identity_mismatch: "微信窗口在操作过程中发生变化，请保持当前微信窗口后继续",
    personal_wechat_main_window_not_found: "当前进程中未识别到个人微信主窗口",
    wechat_clipboard_restore_unsupported: "剪贴板包含暂不支持保存的特殊格式，原内容未覆盖，消息未发送",
    wechat_clipboard_read_failed: "无法读取剪贴板，可能正被其他程序占用，消息未发送；请稍后重试",
    wechat_search_input_failed: "微信搜索框输入失败，消息未发送；请确认微信窗口仍在前台",
    powershell_timeout: "微信窗口适配程序执行超时，请检查电脑负载或安全软件",
    powershell_failed: "微信窗口适配程序启动失败，请确认AI获客与微信权限一致，并检查安全软件拦截",
    exact_search_result_not_found: "未找到该联系人的精确公开微信号搜索结果，已隔离并跳过当前联系人",
    wechat_id_name_conflict: "微信号命中但候选展示名与联系人不一致，已阻断发送",
    wechat_id_no_result: "微信号搜索无结果，已降级为名字搜索",
    wechat_id_unverified: "微信号搜索结果无法确认，已改用名字搜索",
    wechat_id_invalid_placeholder: "联系人微信号是无效占位值，已降级为名字搜索",
    wechat_search_network_lookup_misclick: "误点网络查找入口，资料弹窗已关闭，当前联系人已隔离且本任务内禁止重试",
    wechat_search_result_landing_unverified: "点击后无法核验落点界面，已暂停且不会自动重试",
    search_result_not_opened: "未打开匹配联系人会话，已隔离并跳过当前联系人",
    customer_conversation_not_found: "未定位到客户会话，已隔离并跳过当前联系人",
    contact_unavailable: "该联系人已停用，已自动跳过",
    message_input_failed: "草稿输入失败，未能定位微信输入框",
    message_input_failed_wechat_user_active: "电脑输入状态发生变化，草稿未写入微信，正在等待后恢复",
    conversation_not_verified: "会话未验证",
    empty_message: "触达内容为空",
    message_not_input: "消息尚未写入草稿",
    message_draft_changed: "输入框内容与已校验草稿不一致"
  };
  return String(labels[code] || result?.error || code || fallback || "执行失败");
}

function safeDiagnosticInteger(value) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : undefined;
}

function executionFailureContext(response, recoveryAttempt = 0) {
  const source = response?.send_diagnostics && typeof response.send_diagnostics === "object"
    ? response.send_diagnostics
    : response?.safety_diagnostics && typeof response.safety_diagnostics === "object"
      ? response.safety_diagnostics
      : response?.state?.send_diagnostics && typeof response.state.send_diagnostics === "object"
        ? response.state.send_diagnostics
        : {};
  const context = {
    action: String(response?.action || "action_not_reported").slice(0, 80),
    phase: String(source.phase || response?.action || "phase_not_reported").slice(0, 80),
    reason_code: resultCode(response) || "task_failure_reason_missing",
    send_attempted: response?.send_attempted === true ? true : response?.send_attempted === false ? false : null
  };
  for (const [key, value] of [
    ["required_idle_ms", source.required_idle_ms ?? source.requiredIdleMs],
    ["observed_idle_ms", source.observed_idle_ms ?? source.observedIdleMs],
    ["expected_input_tick", source.expected_input_tick],
    ["current_input_tick", source.current_input_tick],
    ["expected_hWnd", source.expected_hWnd ?? response?.hWnd],
    ["foreground_hWnd", source.foreground_hWnd]
  ]) {
    const numeric = safeDiagnosticInteger(value);
    if (numeric !== undefined) context[key] = numeric;
  }
  if (recoveryAttempt > 0) context.recovery_attempt = recoveryAttempt;
  return context;
}

async function waitForPreDraftInputRecovery(delayMs = ENVIRONMENT_RECOVERY_WAIT_MS) {
  const deadline = new Date(Date.now() + delayMs).toISOString();
  if (typeof waitForDelay === "function") {
    await waitForDelay(deadline);
    return shouldContinueRunning();
  }
  const deadlineMs = Date.parse(deadline);
  while (!pauseRequested && !stopRequested) {
    const remaining = deadlineMs - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return shouldContinueRunning();
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining)));
  }
  return false;
}

function legacyQualityLedger() {
  return createClassificationQualityLedger({ rootDir: path.dirname(activeTouchDir()), buildVersion: currentBuildVersion, buildId: currentBuildId, buildCommit: currentBuildCommit });
}

function getDevFloatingUrl() {
  const baseUrl = process.env.VITE_DEV_SERVER_URL;
  if (!baseUrl) return "";
  const joiner = baseUrl.includes("?") ? "&" : "?";
  return `${baseUrl}${joiner}floating=1`;
}

function showMainWindow() {
  const mainWindow = getMainWindowRef?.();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
  }
}

function createFloatingWindow() {
  if (floatingWindow && !floatingWindow.isDestroyed()) {
    floatingWindow.show();
    floatingWindow.focus();
    return floatingWindow;
  }

  floatingWindow = new BrowserWindow({
    width: FLOATING_PROGRESS_WINDOW.width,
    height: FLOATING_PROGRESS_WINDOW.height,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    title: "触达进度",
    backgroundColor: "#ffffff",
    webPreferences: {
      preload: path.join(__dirname, preloadFile),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  floatingWindow.setMenu(null);
  const { workArea } = screen.getPrimaryDisplay();
  const position = floatingProgressPosition(workArea);
  floatingWindow.setPosition(position.x, position.y);
  floatingWindow.once("close", () => {
    requestPauseRef?.("进度窗口已关闭，任务已暂停");
    showMainWindow();
  });
  floatingWindow.on("closed", () => {
    floatingWindow = null;
  });

  const devUrl = getDevFloatingUrl();
  if (devUrl) {
    floatingWindow.loadURL(devUrl);
  } else {
    floatingWindow.loadFile(path.join(__dirname, `../../${rendererDir}/index.html`), { query: { floating: "1" } });
  }

  return floatingWindow;
}

function exclusionReasonCounts(entries = []) {
  return entries.reduce((counts, entry) => {
    const reasonCode = String(entry?.reason_code || "unknown");
    counts[reasonCode] = (counts[reasonCode] || 0) + 1;
    return counts;
  }, {});
}

function contactPreview(task = loadTaskState(activeTouchDir())) {
  if (task.id && task.results.length && !["idle", "completed", "stopped"].includes(task.status)) {
    return {
      frozen: true,
      eligible: [],
      excluded: [],
      total: Number(task.eligible_total || task.results.length) + Number(task.excluded_total || 0),
      eligible_count: Number(task.eligible_total || task.results.length),
      excluded_count: Number(task.excluded_total || 0),
      reason_counts: exclusionReasonCounts(task.excluded_contacts || [])
    };
  }
  const rows = readContacts();
  if (executionMode === "real_send") {
    const classified = classifyContacts(rows);
    return {
      frozen: false,
      eligible: classified.eligible.map((contact) => ({ ...contact })),
      excluded: classified.excluded,
      total: rows.length,
      eligible_count: classified.eligible.length,
      excluded_count: classified.excluded.length,
      reason_counts: classified.reasonCounts
    };
  }
  const eligible = rows.filter((contact) => contact?.allowed !== false);
  return { frozen: false, eligible, excluded: [], total: rows.length, eligible_count: eligible.length, excluded_count: rows.length - eligible.length, reason_counts: {} };
}

function taskPayload(task = loadTaskState(activeTouchDir())) {
  return { ...publicTaskState(task), preview: contactPreview(task), classificationQuality: task.classification_quality_summary || legacyQualityLedger().summary() };
}

function compactTaskPayload(task = loadTaskState(activeTouchDir())) {
  const payload = publicTaskState(task, { includeResults: false });
  const results = Array.isArray(task?.results) ? task.results : [];
  const currentIndex = Math.max(0, Number(task?.current_index || 0));
  const batchStart = Math.max(0, Number(task?.batch_start_index ?? currentIndex));
  const batchEnd = Math.min(results.length, Math.max(Number(task?.batch_end_index || 0), currentIndex + 2));
  return {
    ...payload,
    task: {
      ...payload.task,
      result_updates: results.slice(Math.max(0, batchStart - 1), batchEnd)
    }
  };
}

function stableTaskTransitionCode(value) {
  const normalized = String(value || "").trim();
  return /^[a-z0-9_.:-]{1,120}$/iu.test(normalized) ? normalized : "";
}

function classifyTaskTransitionDiagnostic(task, current) {
  const currentStatus = String(current?.status || "").trim();
  const isOperationalFailure = task?.status === "paused"
    && new Set(["blocked", "outcome_unknown"]).has(currentStatus);
  if (!isOperationalFailure) return { level: "info", code: "" };
  return {
    level: "error",
    code: stableTaskTransitionCode(current?.blocked_reason)
      || stableTaskTransitionCode(current?.reason)
      || currentStatus
      || "task_paused"
  };
}

function emitTaskUpdate(task) {
  const sourceTask = task || loadTaskState(activeTouchDir());
  const sourceResult = sourceTask.results?.[sourceTask.current_index] || sourceTask.results?.at(-1) || {};
  const passportTaskId = `${sourceTask.id || "touch-task"}-${Math.max(0, Number(sourceResult.contact_index ?? sourceTask.current_index) || 0)}`;
  taskPassportStore?.recordEvent("active_touch", passportTaskId, {
    stage: sourceTask.phase || "task_transition",
    direction: "point",
    status: sourceResult.status || sourceTask.status || "observed",
    reasonCode: sourceResult.skip_record?.reasonCode || sourceResult.blocked_reason || sourceResult.ai_error_code || "",
    ruleId: sourceResult.skip_record?.ruleId || sourceResult.search_evidence?.rule_id || sourceResult.rule_id || "",
    traceId: sourceResult.last_trace_id || ""
  });
  const failureReason = sourceResult.skip_record?.reasonCode || sourceResult.blocked_reason
    || (["blocked", "outcome_unknown", "identity_skipped", "ai_failed_skipped", "pre_send_skipped"].includes(sourceResult.status) ? sourceResult.status : "");
  if (failureReason) {
    const failureSignature = `${passportTaskId}\0${sourceResult.status}\0${failureReason}\0${sourceResult.updated_at || ""}`;
    if (!taskPassportFailureSignatures.has(failureSignature)) {
      taskPassportFailureSignatures.add(failureSignature);
      const evidence = taskPassportStore?.recordFailure("active_touch", passportTaskId, {
        stage: sourceTask.phase || "task_transition",
        reasonCode: failureReason,
        ruleId: sourceResult.skip_record?.ruleId || sourceResult.search_evidence?.rule_id || sourceResult.rule_id || "",
        traceId: sourceResult.last_trace_id || "",
        rawReading: sourceResult.search_evidence || sourceResult.send_diagnostics || sourceResult,
        expected: { status: "sent_verified", contact_index: sourceResult.contact_index, search_query_type: sourceResult.search_query_type || "" }
      });
      if (evidence?.attachments?.length) taskPassportAttachments.set(passportTaskId, evidence.attachments);
    }
  }
  if (["completed", "stopped"].includes(sourceTask.status)) {
    taskPassportStore?.writeRunBill("active_touch", sourceTask.id, (sourceTask.results || []).map((result, index) => ({
      taskId: `${sourceTask.id}-${Math.max(0, Number(result.contact_index ?? index) || 0)}`,
      status: result.status,
      reasonCode: result.skip_record?.reasonCode || result.blocked_reason || result.ai_error_code || "",
      ruleId: result.skip_record?.ruleId || result.search_evidence?.rule_id || result.rule_id || "",
      attachments: taskPassportAttachments.get(`${sourceTask.id}-${Math.max(0, Number(result.contact_index) || 0)}`) || []
    })));
  }
  const payload = compactTaskPayload(sourceTask);
  const current = payload.task?.current_result;
  const diagnosticSnapshot = {
    task_id: payload.task?.id || "",
    status: payload.task?.status || "",
    phase: payload.task?.phase || "",
    current_index: Number(payload.task?.current_index) || 0,
    total: Number(payload.task?.total) || 0,
    batch: Number(payload.task?.current_batch) || 0,
    current_status: current?.status || "",
    contact_id: current?.contact?.id || current?.id || "",
    ai_status: current?.ai_status || "",
    ai_error_code: current?.ai_error_code || "",
    awaiting_resolution: current?.awaiting_resolution === true,
    blocked_reason: current?.blocked_reason || "",
    pause_reason: payload.task?.pause_reason || "",
    result_reason: current?.reason || ""
  };
  const signature = JSON.stringify(diagnosticSnapshot);
  if (signature !== lastDiagnosticTaskSignature) {
    lastDiagnosticTaskSignature = signature;
    const diagnostic = classifyTaskTransitionDiagnostic(payload.task, current);
    diagnostics().event("active_touch", "task_transition", diagnosticSnapshot, {
      level: diagnostic.level,
      code: diagnostic.code
    });
  }
  BrowserWindow.getAllWindows().forEach((window) => {
    if (!window.isDestroyed()) window.webContents.send("touch-task:update", payload);
  });
  return payload;
}

function pauseTask(task, reason, resultIndex = task.current_index) {
  const nextTask = {
    ...task,
    status: "paused",
    phase: task.phase === "awaiting_unknown_resolution" ? task.phase : "paused",
    pause_reason: reason
  };
  const result = nextTask.results[resultIndex];
  if (result && !["prepared", "clicked", "sent_verified", "outcome_unknown", "ai_failed_skipped", "identity_skipped"].includes(result.status)) {
    result.status = "blocked";
    result.reason = reason;
    result.updated_at = new Date().toISOString();
  }
  const saved = saveTaskState(activeTouchDir(), nextTask);
  emitTaskUpdate(saved);
  return saved;
}

function updateCurrentTask(mutator) {
  const task = loadTaskState(activeTouchDir());
  mutator(task);
  const saved = saveTaskState(activeTouchDir(), task);
  emitTaskUpdate(saved);
  return saved;
}

function taskCommandArgs(task, result) {
  return ["--task-id", task.id, "--contact-id", result.id, "--current-index", String(task.current_index)];
}

async function runStep(task, result, command, args, blockReason, parentTraceId = "") {
  runtimeCoordinator?.update(runnerOwner, command);
  const commandArgs = [...args, ...taskCommandArgs(task, result)];
  const response = await runActiveTouch([command, ...commandArgs], {
    owner: runnerOwner,
    workflow: "touching",
    phase: command,
    taskId: task.id,
    contactId: result.id,
    currentIndex: task.current_index,
    parentTraceId
  });
  if (command === "click-search-result-dry-run" && response?.state?.search_evidence) {
    result.search_query = String(response.state.search_query || result.search_query || "");
    result.search_query_type = String(response.state.search_query_type || "");
    result.search_fallback_reason = String(response.state.search_fallback_reason || "");
    result.resolver_mode = String(response.state.search_evidence.resolver_mode || "");
    result.search_evidence = response.state.search_evidence;
    result.rule_id = String(response.state.search_evidence.rule_id || "");
    saveTaskState(activeTouchDir(), task);
    diagnostics().event("active_touch", "search_resolver", response.state.search_evidence, {
      trace: true, traceId: parentTraceId || undefined, phase: "finish",
      level: response.state.search_evidence.authorization_decision === "authorized" ? "info" : "warn",
      code: response.state.search_evidence.reason_code || undefined
    });
  }
  if (!response.ok) return { ok: false, reason: resultReason(response, blockReason), result: response };
  return { ok: true, result: response };
}

async function draftMessageForContact(task, result) {
  const existingMessage = String(result?.message || "").trim();
  if (existingMessage) return { message: existingMessage, usedAi: result.ai_status === "generated", reason: result.ai_reason || "" };
  // Every touch is polished (2026-11-27), whatever the task was saved with.
  if (!deepSeekClient) throw new Error("DeepSeek 服务未初始化，任务已暂停。");
  return generatePersonalizedDraft({ client: deepSeekClient, task: { ...task, aiPolish: true }, result });
}

async function draftMessageWithRetry(task, result) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return { draft: await draftMessageForContact(task, result), attempts: attempt };
    } catch (error) {
      lastError = error;
      const code = String(error?.code || "");
      const retryable = !code || ["AI_REQUEST_FAILED", "AI_RATE_LIMITED", "AI_REQUEST_TIMEOUT", "AI_NETWORK_ERROR", "AI_RESPONSE_INVALID"].includes(code);
      if (!retryable) return { error, attempts: attempt };
    }
  }
  return { error: lastError, attempts: 2 };
}

function shouldSkipBlockedContact(result) {
  return resultCode(result) === "contact_unavailable";
}

function shouldContinueRunning() {
  if (pauseRequested || stopRequested) return false;
  return loadTaskState(activeTouchDir()).status === "running";
}

function isIdentitySkip(result) {
  const reason = resultCode(result);
  if (reason === "wechat_search_network_lookup_misclick"
    && result?.landing_recovered !== true && result?.state?.landing_recovered !== true) return false;
  return new Set([
    "contact_unavailable",
    "wechat_search_network_lookup_misclick",
    "exact_search_result_not_found",
    "search_result_identity_unverified",
    "search_result_not_opened",
    "customer_conversation_not_found",
    "customer_not_allowed",
    "contact_snapshot_changed",
    "contact_disabled",
    "contact_identity_missing",
    "wechat_id_missing",
    "wechat_account_identity_missing",
    "contact_name_not_unique",
    "contact_identity_not_unique"
  ]).has(reason);
}

function advanceTask(task, index) {
  task.current_index = index + 1;
  task.pause_reason = "";
  if (task.current_index >= task.total) {
    task.status = "completed";
    task.phase = "completed";
    task.completed_at = new Date().toISOString();
  } else if (task.execution_mode === "real_send" && task.current_index >= task.batch_end_index) {
    task.current_batch = Math.floor(task.current_index / task.batch_size) + 1;
    task.batch_start_index = task.current_index;
    task.batch_end_index = Math.min(task.current_index + task.batch_size, task.total);
    task.phase = "preparing_batch";
  }
  return saveTaskState(activeTouchDir(), task);
}

async function prepareCurrentBatch() {
  let task = loadTaskState(activeTouchDir());
  if (task.execution_mode !== "real_send") return task;
  task.phase = "preparing_batch";
  task = saveTaskState(activeTouchDir(), task);
  emitTaskUpdate(task);

  for (let start = task.current_index; start < task.batch_end_index; start += DRAFT_GENERATION_CONCURRENCY) {
    if (!shouldContinueRunning()) break;
    task = loadTaskState(activeTouchDir());
    const pending = task.results
      .slice(start, Math.min(start + DRAFT_GENERATION_CONCURRENCY, task.batch_end_index))
      .filter((result) => result && ![
        "generated", "ai_failed_skipped", "identity_skipped", "outcome_unknown_skipped",
        "sent_verified", "sending", "prepared", "clicked", "outcome_unknown"
      ].includes(result.status));
    const generated = await Promise.all(pending.map(async (result) => {
      const generatedResult = await draftMessageWithRetry(task, result);
      return { id: result.id, ...generatedResult };
    }));

    task = loadTaskState(activeTouchDir());
    for (const generatedResult of generated) {
      const result = task.results.find((item) => item.id === generatedResult.id);
      if (!result || [
        "generated", "ai_failed_skipped", "identity_skipped", "outcome_unknown_skipped",
        "sent_verified", "sending", "prepared", "clicked", "outcome_unknown"
      ].includes(result.status)) continue;
      result.ai_attempts = Number(result.ai_attempts || 0) + generatedResult.attempts;
      if (generatedResult.error) {
        const fallback = generateFixedScriptFallback({ task, result, error: generatedResult.error });
        if (fallback) {
          result.status = "generated";
          result.reason = "固定话术已准备";
          result.message = fallback.message;
          result.ai_status = "fallback";
          result.ai_reason = fallback.reason;
          result.ai_error_code = fallback.fallbackCode;
        } else {
          result.status = "ai_failed_skipped";
          result.reason = `${String(generatedResult.error?.message || "DeepSeek 文案生成失败")}，且固定话术不可用，已跳过当前联系人`;
          result.ai_status = "failed";
          result.ai_reason = result.reason;
          result.ai_error_code = String(generatedResult.error?.code || "AI_GENERATION_FAILED");
          recordSkippedResult(result, task.results.indexOf(result), {
            reasonCode: result.ai_error_code,
            blockedReason: result.reason,
            at: new Date().toISOString()
          });
        }
      } else {
        result.status = "generated";
        result.reason = "文案已准备";
        result.message = generatedResult.draft.message;
        result.ai_status = generatedResult.draft.usedAi ? "generated" : "fallback";
        result.ai_reason = generatedResult.draft.reason;
        result.ai_error_code = "";
      }
      result.updated_at = new Date().toISOString();
    }
    task = saveTaskState(activeTouchDir(), task);
    emitTaskUpdate(task);
  }

  task = loadTaskState(activeTouchDir());
  if (task.status === "running") {
    task.phase = "sending_batch";
    task = saveTaskState(activeTouchDir(), task);
    emitTaskUpdate(task);
  }
  return task;
}

async function waitUntilSendAllowed() {
  const task = loadTaskState(activeTouchDir());
  if (!task.next_send_not_before) return true;
  if (typeof waitForDelay === "function") {
    await waitForDelay(task.next_send_not_before);
    return shouldContinueRunning();
  }
  const deadline = Date.parse(task.next_send_not_before);
  while (!pauseRequested && !stopRequested) {
    const remaining = deadline - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return true;
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining)));
  }
  return false;
}

function finishVerifiedContact(index, executionState = {}, reason = "发送成功并已验证最新消息气泡") {
  const task = loadTaskState(activeTouchDir());
  const result = task.results[index];
  if (!result || task.current_index !== index) return false;
  const alreadyVerified = result.status === "sent_verified";
  result.status = "sent_verified";
  result.reason = reason;
  result.retry_blocked = true;
  result.awaiting_resolution = false;
  result.attempt_key = String(executionState.real_send_attempt_key || result.attempt_key || "");
  result.updated_at = new Date().toISOString();
  if (!alreadyVerified) task.next_send_not_before = new Date(Date.now() + sendDelayMs()).toISOString();
  const saved = advanceTask(task, index);
  emitTaskUpdate(saved);
  return true;
}

async function verifyUnknownOutcome(index) {
  if (typeof realSendSessionVerifier !== "function" || typeof messageBubbleVerifier !== "function") {
    pauseTask(loadTaskState(activeTouchDir()), "无法重新核验微信账号和发送结果，任务已暂停", index);
    return { verified: false, blocked: true };
  }
  runtimeCoordinator?.update(runnerOwner, "verify-message-bubble");
  const session = await realSendSessionVerifier(activeTouchDir());
  if (!session?.ok) {
    pauseTask(loadTaskState(activeTouchDir()), resultReason(session, "微信账号、窗口或当前会话未通过重新核验"), index);
    return { verified: false, blocked: true };
  }
  const response = await messageBubbleVerifier(activeTouchDir());
  if (response?.ok && response?.state?.real_send_status === "sent_verified") {
    return { verified: finishVerifiedContact(index, response.state, "延迟核验确认发送成功"), blocked: false };
  }
  return { verified: false, blocked: false };
}

function requireUnknownResolution(task, index) {
  const unknown = task.results[index];
  if (!unknown || unknown.status !== "outcome_unknown") return pauseTask(task, "发送结果无法确认，任务已暂停且不会自动补发", index);
  unknown.awaiting_resolution = true;
  unknown.retry_blocked = true;
  unknown.reason = "发送结果无法确认，请人工标记已发送或跳过；系统不会自动补发";
  unknown.updated_at = new Date().toISOString();
  task.phase = "awaiting_unknown_resolution";
  return pauseTask(task, unknown.reason, index);
}

function persistRealSendTransition(index, status, executionState = {}) {
  const task = loadTaskState(activeTouchDir());
  const result = task.results[index];
  if (!result || task.current_index !== index) throw new Error("task_contact_changed_before_send_transition");
  const alreadyVerified = result.status === "sent_verified";
  result.status = status;
  result.attempt_key = String(executionState.real_send_attempt_key || result.attempt_key || "");
  if (status === "outcome_unknown" && result.attempt_key && !result.outcome_unknown_attempt_keys.includes(result.attempt_key)) result.outcome_unknown_attempt_keys.push(result.attempt_key);
  result.awaiting_resolution = status === "outcome_unknown" && result.outcome_unknown_retry_count >= 1;
  result.retry_blocked = ["prepared", "clicked", "sent_verified"].includes(status) || result.awaiting_resolution;
  result.reason = status === "sent_verified" ? "发送成功并已验证最新消息气泡" : status === "outcome_unknown" ? "发送结果无法确认，正在再次核验" : "";
  result.updated_at = new Date().toISOString();
  if (status === "sent_verified" && !alreadyVerified) {
    task.next_send_not_before = new Date(Date.now() + sendDelayMs()).toISOString();
  }
  const saved = saveTaskState(activeTouchDir(), task);
  emitTaskUpdate(saved);
}

async function runRealContact(task, current, index) {
  if (typeof realSendExecutor !== "function") {
    pauseTask(task, "当前版本未包含真实发送执行器", index);
    return false;
  }
  if (!isBatchAuthorized(task)) {
    pauseTask(task, "本次任务授权无效，已阻断真实发送", index);
    return false;
  }
  if (!(await waitUntilSendAllowed())) return false;

  const isExecutionAllowed = () => {
    const latest = loadTaskState(activeTouchDir());
    return !pauseRequested
      && !stopRequested
      && latest.status === "running"
      && latest.current_index === index
      && isBatchAuthorized(latest);
  };
  if (!isExecutionAllowed()) return false;
  let recoveryAttempts = 0;
  while (isExecutionAllowed()) {
    task = loadTaskState(activeTouchDir());
    const sending = task.results[index];
    if (!sending || task.current_index !== index) return false;
    sending.status = "sending";
    sending.reason = "正在重新验证微信窗口和当前会话";
    sending.updated_at = new Date().toISOString();
    task.phase = "sending_batch";
    const saved = saveTaskState(activeTouchDir(), task);
    emitTaskUpdate(saved);

    const sendOperation = diagnostics().begin("active_touch", "task_contact_send", { task_id: task.id, current_index: index }, { trace: true });
    let response;
    try {
      response = await realSendExecutor({
        baseDir: activeTouchDir(),
        contactId: current.id,
        message: current.message,
        frozenContact: current.contact,
        authorized: true,
        windowMinIdleMs: 0,
        isExecutionAllowed,
        onDiagnostic: (detail) => diagnostics().event("active_touch", "send_stage", detail, {
          trace: true, traceId: sendOperation.traceId, phase: detail.phase, level: detail.ok === false ? "warn" : "info", code: detail.reason
        }),
        runStep: async (command, args = []) => {
          const latest = loadTaskState(activeTouchDir());
          const latestResult = latest.results[index];
          const step = await runStep(latest, latestResult, command, args, "微信操作未通过安全校验", sendOperation.traceId);
          return step.ok ? step.result : { ...step.result, ok: false, error: step.reason };
        },
        onTransition: (status, executionState) => persistRealSendTransition(index, status, executionState)
      });
      sendOperation.end({ ok: response?.ok === true, blocked_reason: resultCode(response), send_attempted: response?.send_attempted }, {
        ok: response?.ok === true,
        code: resultCode(response)
      });
    } catch (error) {
      sendOperation.fail(error, { stage: "task_contact_send", send_attempted: null });
      throw error;
    }

    task = loadTaskState(activeTouchDir());
    const result = task.results[index];
    if (!result) return false;
    result.last_trace_id = sendOperation.traceId;
    if (response?.ok && response?.state?.real_send_status === "sent_verified") {
      return finishVerifiedContact(index, response.state);
    }
    if (result.status === "outcome_unknown" || response?.state?.real_send_status === "outcome_unknown" || resultCode(response) === "outcome_unknown") {
      saveTaskState(activeTouchDir(), task);
      const verification = await verifyUnknownOutcome(index);
      if (verification.verified) return true;
      if (verification.blocked) return false;
      requireUnknownResolution(loadTaskState(activeTouchDir()), index);
      return false;
    }
    if (isIdentitySkip(response)) {
      if (resultCode(response) === "wechat_search_network_lookup_misclick") {
        result.poisoned = poisonedSearchCandidate(response, new Date().toISOString());
      }
      result.status = "identity_skipped";
      result.reason = resultReason(response, "联系人身份无法唯一确认，已跳过");
      result.updated_at = new Date().toISOString();
      recordSkippedResult(result, index, {
        reasonCode: resultCode(response),
        blockedReason: result.reason,
        at: result.updated_at,
        traceId: sendOperation.traceId
      });
      const advanced = advanceTask(task, index);
      emitTaskUpdate(advanced);
      return true;
    }

    const failureCode = resultCode(response);
    const safeNotAttempted = response?.send_attempted === false
      && !["prepared", "clicked", "outcome_unknown"].includes(String(result.status || ""))
      && result.retry_blocked !== true;
    const failurePolicy = classifyWechatFailure(response);
    if (failureCode === "wechat_search_network_lookup_misclick") {
      result.poisoned = poisonedSearchCandidate(response, new Date().toISOString());
      result.retry_blocked = true;
      result.send_attempted = false;
    }
    if (safeNotAttempted && failurePolicy.classification === "environment") {
      let environmentStartedAt = Date.parse(result.environment_recovery_started_at);
      if (!Number.isFinite(environmentStartedAt)) {
        result.environment_recovery_started_at = new Date().toISOString();
        environmentStartedAt = Date.now();
      }
      const environmentElapsedMs = Math.max(0, Date.now() - environmentStartedAt);
      if (environmentElapsedMs >= ENVIRONMENT_RECOVERY_MAX_MS) {
        result.status = "pre_send_skipped";
        result.reason = "运行环境持续不可用，消息未发送；等待十分钟后已加入可重试名单";
        result.retry_blocked = true;
        result.send_attempted = false;
        result.updated_at = new Date().toISOString();
        recordSkippedResult(result, index, { reasonCode: failureCode, blockedReason: result.reason, at: result.updated_at, traceId: sendOperation.traceId });
        const advanced = advanceTask(task, index);
        emitTaskUpdate(advanced);
        return true;
      }
      const failureContext = {
        ...executionFailureContext(response, recoveryAttempts),
        recovery_action: "wait_for_idle_then_retry",
        classification: failurePolicy.classification
      };
      result.status = "generated";
      result.reason = "运行环境暂不可用，消息尚未发送，等待恢复";
      result.blocked_reason = failureCode;
      result.last_failure_context = failureContext;
      result.updated_at = new Date().toISOString();
      task.phase = "waiting_for_idle";
      task.pause_reason = "";
      const waiting = saveTaskState(activeTouchDir(), task);
      diagnostics().event("active_touch", "pre_draft_input_recovery", {
        task_id: waiting.id,
        contact_id: result.id,
        current_index: index,
        ...failureContext
      }, { level: "warning", code: failureCode });
      emitTaskUpdate(waiting);
      if (!(await waitForPreDraftInputRecovery(Math.min(ENVIRONMENT_RECOVERY_WAIT_MS, ENVIRONMENT_RECOVERY_MAX_MS - environmentElapsedMs)))) return false;
      continue;
    }
    if (safeNotAttempted && failurePolicy.classification === "recoverable" && failurePolicy.known) {
      delete result.environment_recovery_started_at;
      recoveryAttempts = Math.max(recoveryAttempts, Math.max(0, Number(result.pre_send_recovery_attempts) || 0)) + 1;
      result.pre_send_recovery_attempts = recoveryAttempts;
      if (recoveryAttempts <= PRE_SEND_RECOVERY_ATTEMPTS) {
        const failureContext = { ...executionFailureContext(response, recoveryAttempts), recovery_action: "bounded_retry", classification: failurePolicy.classification };
        result.status = "generated";
        result.reason = `发送前检查未通过，正在自动恢复（${recoveryAttempts}/${PRE_SEND_RECOVERY_ATTEMPTS}）`;
        result.blocked_reason = failureCode;
        result.last_failure_context = failureContext;
        result.updated_at = new Date().toISOString();
        task.phase = "waiting_for_idle";
        task.pause_reason = "";
        const waiting = saveTaskState(activeTouchDir(), task);
        emitTaskUpdate(waiting);
        if (!(await waitForPreDraftInputRecovery(PRE_SEND_RECOVERY_DELAYS_MS[recoveryAttempts - 1]))) return false;
        continue;
      }
      result.status = "pre_send_skipped";
      result.reason = `${resultReason(response, failureCode)}；两次自动恢复仍失败，已跳过当前联系人`;
      result.retry_blocked = true;
      result.send_attempted = false;
      result.updated_at = new Date().toISOString();
      recordSkippedResult(result, index, { reasonCode: failureCode, blockedReason: result.reason, at: result.updated_at, traceId: sendOperation.traceId });
      const advanced = advanceTask(task, index);
      emitTaskUpdate(advanced);
      return true;
    }

    const failureContext = executionFailureContext(response, recoveryAttempts);
    if (!failurePolicy.known) {
      const quality = legacyQualityLedger().record(task, failurePolicy.reasonCode).summary;
      task.classification_quality_summary = quality;
      result.blocked_reason = failurePolicy.reasonCode;
    }
    if (failureCode) result.blocked_reason = failureCode;
    result.last_failure_context = failureContext;
    diagnostics().event("active_touch", "execution_blocked", {
      task_id: task.id,
      contact_id: result.id,
      current_index: index,
      ...failureContext
    }, { level: "warning", code: failureCode || "active_touch_execution_blocked" });
    const dangerous = ["prepared", "clicked", "outcome_unknown"].includes(result.status) || result.retry_blocked;
    pauseTask(task, dangerous ? (result.reason || "发送结果无法安全确认，已暂停且不会自动重试") : resultReason(response, "真实发送未通过安全校验"), index);
    return false;
  }
  return false;
}

async function runTaskLoop() {
  if (runnerActive) return;
  runnerActive = true;

  try {
    let initialTask = await prepareCurrentBatch();
    if (!initialTask.results[initialTask.current_index]) return;
    if (initialTask.execution_mode !== "real_send") {
      const initialResult = initialTask.results[initialTask.current_index];
      const calibrated = await runStep(initialTask, initialResult, "calibrate", [], "窗口校准失败");
      if (!calibrated.ok) {
        pauseTask(loadTaskState(activeTouchDir()), calibrated.reason);
        return;
      }
    }

    while (shouldContinueRunning()) {
      let task = loadTaskState(activeTouchDir());
      if (task.current_index >= task.total) {
        task.status = "completed";
        task.completed_at = new Date().toISOString();
        task.pause_reason = "";
        saveTaskState(activeTouchDir(), task);
        emitTaskUpdate();
        break;
      }

      if (task.execution_mode === "real_send" && task.phase === "preparing_batch") {
        task = await prepareCurrentBatch();
        if (task.status !== "running") break;
        continue;
      }

      const index = task.current_index;
      const current = task.results[index];
      if (!current) {
        task.status = "completed";
        task.completed_at = new Date().toISOString();
        task.pause_reason = "";
        saveTaskState(activeTouchDir(), task);
        emitTaskUpdate();
        break;
      }

      if (task.execution_mode === "real_send") {
        if (["ai_failed_skipped", "identity_skipped", "outcome_unknown_skipped", "sent_verified"].includes(current.status)) {
          advanceTask(task, index);
          emitTaskUpdate();
          continue;
        }
        if (current.status === "outcome_unknown") {
          requireUnknownResolution(task, index);
          emitTaskUpdate();
          break;
        }
        if (current.status !== "generated") {
          pauseTask(task, "当前联系人文案尚未准备，任务已暂停", index);
          break;
        }
        if (!(await runRealContact(task, current, index))) break;
        continue;
      }

      const draft = await draftMessageForContact(task, current);
      const message = draft.message;
      current.status = "processing";
      current.reason = "";
      current.message = message;
      current.ai_status = draft.usedAi ? "generated" : "fallback";
      current.ai_reason = draft.reason;
      current.updated_at = new Date().toISOString();
      task.pause_reason = "";
      saveTaskState(activeTouchDir(), task);
      emitTaskUpdate();

      let step = await runStep(task, current, "select-customer", ["--id", current.id], "未找到联系人");
      if (!step.ok) {
        pauseTask(loadTaskState(activeTouchDir()), step.reason, index);
        break;
      }

      if (!shouldContinueRunning()) break;
      step = await runStep(task, current, "click-search-result-dry-run", [], "未找到微信窗口或未打开联系人会话");
      if (!step.ok) {
        if (shouldSkipBlockedContact(step.result)) {
          task = loadTaskState(activeTouchDir());
          const skipped = task.results[index];
          if (skipped) {
            skipped.status = "skipped";
            skipped.reason = `${step.reason}，已跳过`;
            skipped.message = message;
            skipped.updated_at = new Date().toISOString();
          }
          task.current_index = index + 1;
          task.pause_reason = "";
          saveTaskState(activeTouchDir(), task);
          emitTaskUpdate();
          continue;
        }
        pauseTask(loadTaskState(activeTouchDir()), step.reason, index);
        break;
      }

      if (!shouldContinueRunning()) break;
      step = await runStep(task, current, "input-message-dry-run", ["--message", message], "草稿输入失败");
      if (!step.ok) {
        pauseTask(loadTaskState(activeTouchDir()), step.reason, index);
        break;
      }

      if (!shouldContinueRunning()) break;
      step = await runStep(task, current, "send", ["--dry-run", "--message", message], "发前安全检查未通过");
      if (!step.ok) {
        pauseTask(loadTaskState(activeTouchDir()), step.reason, index);
        break;
      }

      if (!shouldContinueRunning()) break;
      task = loadTaskState(activeTouchDir());
      const done = task.results[index];
      if (done) {
        done.status = "draft_ready";
        done.reason = "草稿已填，预检通过";
        done.message = message;
        done.updated_at = new Date().toISOString();
      }
      advanceTask(task, index);
      emitTaskUpdate();
    }

    if (stopRequested) {
      updateCurrentTask((task) => {
        task.status = "stopped";
        task.pause_reason = "用户已停止";
        const current = task.results[task.current_index];
        if (current && (current.status === "processing" || current.status === "sending")) {
          current.status = task.execution_mode === "real_send" && current.message ? "generated" : "pending";
          current.reason = "";
        }
      });
    } else if (pauseRequested) {
      updateCurrentTask((task) => {
        task.status = "paused";
        task.pause_reason = task.pause_reason || "用户已暂停";
        const current = task.results[task.current_index];
        if (current && (current.status === "processing" || current.status === "sending")) {
          current.status = task.execution_mode === "real_send" && current.message ? "generated" : "pending";
          current.reason = "用户已暂停";
        }
      });
    }
  } catch (error) {
    const detail = String(error?.message || "unknown_error");
    if (runnerOwner) runtimeCoordinator?.transition(runnerOwner, "paused", "internal_error");
    pauseTask(loadTaskState(activeTouchDir()), `执行异常已暂停：${detail}`);
  } finally {
    runnerActive = false;
    pauseRequested = false;
    stopRequested = false;
    if (runnerOwner) runtimeCoordinator?.release(runnerOwner);
    runnerOwner = "";
    for (const settle of runnerIdleWaiters) settle(true);
    runnerIdleWaiters.clear();
    emitTaskUpdate();
  }
}

function waitForRunnerIdle(timeoutMs = RUNNER_IDLE_WAIT_MS) {
  if (!runnerActive) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (idle) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      runnerIdleWaiters.delete(finish);
      resolve(idle);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    runnerIdleWaiters.add(finish);
  });
}

function buildRunnableTask(script, excludedContactIds = []) {
  const existing = loadTaskState(activeTouchDir());
  if (existing.integrity_error) return { ok: false, error: existing.pause_reason };
  const existingCurrent = existing.results[existing.current_index];
  const unknownNeedsResolution = existingCurrent?.status === "outcome_unknown" && (existingCurrent?.awaiting_resolution || existingCurrent?.outcome_unknown_retry_count >= 1);
  const existingUnfinished = !["idle", "completed", "stopped"].includes(existing.status) && existing.current_index < existing.total;
  if (existingUnfinished && (["prepared", "clicked"].includes(existingCurrent?.status) || existingCurrent?.retry_blocked === true || unknownNeedsResolution)) {
    return { ok: false, blocked_reason: "outcome_unknown", error: "当前联系人可能已经执行发送，任务不会自动重试" };
  }
  if (existingUnfinished) {
    if (existing.execution_mode !== executionMode) return { ok: false, blocked_reason: "task_execution_mode_changed", error: "未完成任务的执行模式不同，请先停止旧任务" };
    if (executionMode === "real_send" && existing.version < 3) {
      return { ok: false, blocked_reason: "legacy_draft_task", error: "检测到旧版草稿任务，已阻断自动升级为真实发送；请先停止旧任务" };
    }
    if (existing.status === "running") return { ok: true, task: existing };
    if (existing.status !== "paused") return { ok: false, blocked_reason: "unfinished_task_state_invalid", error: "当前未完成任务状态异常，请先结束该任务" };
    if (existing.previous_build_task) {
      existing.previous_build_task = false;
      existing.source_build_id = currentBuildId;
      existing.recovery_notice = "continued_after_build_update";
    }
    const current = existing.results[existing.current_index];
    existing.status = "running";
    existing.pause_reason = "";
    if (current && (current.status === "blocked" || current.status === "processing")) {
      current.status = existing.execution_mode === "real_send" && current.message ? "generated" : "pending";
      current.reason = "";
    }
    return { ok: true, task: existing };
  }

  const contacts = readContacts();
  const knownIds = new Set(contacts.map((contact) => String(contact?.id || "").trim()).filter(Boolean));
  const invalidExcludedId = excludedContactIds.find((id) => !knownIds.has(id));
  if (invalidExcludedId) return { ok: false, blocked_reason: "excluded_contact_invalid", error: "本次移出的联系人已不在当前同步通讯录，请刷新后重试" };
  const classification = executionMode === "real_send" ? classifyContacts(contacts, { excludedContactIds }) : null;
  const available = classification ? classification.eligible : contacts.filter((contact) => contact?.allowed !== false);
  diagnostics().event("active_touch", "classification.summary", {
    total_count: contacts.length,
    eligible_count: available.length,
    excluded_count: Math.max(0, contacts.length - available.length),
    reason_counts: classification?.reasonCounts || {}
  });
  if (!available.length) {
    return excludedContactIds.length
      ? { ok: false, blocked_reason: "no_eligible_contacts", error: "本次联系人已全部移出，请恢复至少一位联系人" }
      : { ok: false, error: "请先同步当前微信联系人" };
  }
  return {
    ok: true,
    task: createTask(script, contacts, new Date().toISOString(), {
      executionMode,
      classification,
      sourceBuildId: currentBuildId
    })
  };
}

function registerTouchTaskIpc({ getMainWindow, dataDir, coordinator, deepSeekClient: client, onPause, executionMode: mode, realSendExecutor: executor, wechatEyes: eyes, verifyRealSendSession: sessionVerifier, verifyMessageBubble: verifier, detectDeliveryNotice, waitForDelay: wait, passport, appVersion = "unknown", buildId = "", buildCommit = "unknown" } = {}) {
  getMainWindowRef = getMainWindow;
  runtimeDataDir = String(dataDir || "");
  runtimeCoordinator = coordinator;
  deepSeekClient = client || null;
  executionMode = mode === "real_send" ? "real_send" : "draft_only";
  realSendExecutor = typeof executor === "function" ? executor : null;
  wechatEyes = eyes && typeof eyes.searchRow === "function" && typeof eyes.chatTitle === "function" ? eyes : null;
  realSendSessionVerifier = typeof sessionVerifier === "function" ? sessionVerifier : null;
  messageBubbleVerifier = typeof verifier === "function" ? verifier : null;
  waitForDelay = typeof wait === "function" ? wait : null;
  currentBuildId = String(buildId || "").trim();
  currentBuildVersion = String(appVersion || "unknown");
  currentBuildCommit = String(buildCommit || "unknown");
  taskPassportStore = passport || null;
  taskPassportFailureSignatures.clear();
  taskPassportAttachments.clear();
  cleanupTaskCache(activeTouchDir());
  recoverInterruptedTask(activeTouchDir());
  const previousBuild = markPreviousBuildTask(loadTaskState(activeTouchDir()), currentBuildId);
  if (previousBuild.changed) {
    saveTaskState(activeTouchDir(), previousBuild.task);
    diagnostics().event("active_touch", "previous_build_task_paused", {
      task_id: previousBuild.task.id,
      source_build_id: previousBuild.task.source_build_id || "unknown",
      current_build_id: currentBuildId,
      current_index: previousBuild.task.current_index,
      total: previousBuild.task.total
    }, { level: "warning", code: "previous_build_task" });
  }

  function requestPause(reason = "用户已暂停") {
    onPause?.();
    pauseRequested = true;
    if (runnerOwner) runtimeCoordinator?.transition(runnerOwner, "paused", "pause_requested");
    updateCurrentTask((task) => {
      if (task.status === "running") {
        task.status = "paused";
        task.phase = "paused";
        task.pause_reason = reason;
      }
    });
    return taskPayload();
  }
  requestPauseRef = requestPause;

  ipcMain.handle("touch-task:start", async (_event, payload = {}) => {
    const script = String(payload.script ?? "").trim();
    if (!script) return { ok: false, error: "请先填写触达话术" };
    if (payload.excludedContactIds !== undefined && !Array.isArray(payload.excludedContactIds)) return { ok: false, blocked_reason: "excluded_contact_invalid", error: "本次移出联系人参数无效" };
    const excludedContactIds = [...new Set((payload.excludedContactIds || []).map((id) => String(id).trim()).filter(Boolean))];
    if (!consumeBatchAuthorization(payload)) return { ok: false, blocked_reason: "trusted_batch_click_required", error: "请本人点击启动程序授权本次触达" };

    pauseRequested = false;
    stopRequested = false;
    const runnable = buildRunnableTask(script, excludedContactIds);
    if (!runnable.ok) return runnable;
    runnable.task = authorizeTask(runnable.task);
    const lock = runtimeCoordinator?.acquire({ state: "touching", taskId: runnable.task.id, account: "unknown", phase: "starting" });
    if (lock && !lock.ok) return { ok: false, error: "当前正在进行联系人同步或其他微信操作，请完成后再启动触达任务。", blocked_reason: lock.error };
    runnerOwner = lock?.lock.owner || "";
    saveTaskState(activeTouchDir(), runnable.task);

    createFloatingWindow();
    const mainWindow = getMainWindow?.();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();

    void runTaskLoop();
    emitTaskUpdate();
    return taskPayload();
  });

  ipcMain.handle("touch-task:status", () => taskPayload());

  ipcMain.handle("touch-task:retry-skipped", async (_event, payload = {}) => {
    let task = loadTaskState(activeTouchDir());
    if (payload.taskId && String(payload.taskId) !== String(task.id)) {
      const workflowRetry = workflow.retrySkippedWorkflowTask(String(payload.taskId), payload.contactIds);
      return workflowRetry.ok ? { ...publicTaskState(workflowRetry.task), retriedCount: workflowRetry.retriedCount } : workflowRetry;
    }
    if (retrySkippedPending) return { ok: false, blocked_reason: "retry_skipped_already_pending", error: "正在安全暂停并重新加入，请稍候" };
    if (task.status === "running") {
      retrySkippedPending = true;
      try {
        if (runnerActive) {
          requestPause("正在完成当前安全步骤，随后重试跳过联系人");
          if (!(await waitForRunnerIdle())) {
            return { ok: false, blocked_reason: "retry_skipped_pause_timeout", error: "当前安全步骤仍未结束，任务已请求暂停；请稍后再次重试" };
          }
        } else {
          // A persisted running state without a live runner can be left by an
          // abnormal renderer/main-process boundary. It is safe to reconcile
          // only because no executor exists in this process.
          task.status = "paused";
          task.phase = "paused";
          task.pause_reason = "检测到任务执行器已结束，已恢复为可重试状态";
          saveTaskState(activeTouchDir(), task);
        }
      } finally {
        retrySkippedPending = false;
      }
      task = loadTaskState(activeTouchDir());
    }
    const retried = retrySkippedResults(task, payload.contactIds);
    if (!retried.ok) return retried;
    const saved = saveTaskState(activeTouchDir(), retried.task);
    emitTaskUpdate(saved);
    return { ...taskPayload(saved), retriedCount: retried.retriedCount };
  });

  ipcMain.handle("touch-task:pause", () => requestPause());

  ipcMain.handle("touch-task:resume", async (_event, payload = {}) => {
    const task = loadTaskState(activeTouchDir());
    if (task.status !== "paused") return publicTaskState(task);
    if (task.integrity_error) return publicTaskState(task);
    if (executionMode === "real_send" && task.version < 3) {
      return { ok: false, blocked_reason: "legacy_draft_task", error: "检测到旧版草稿任务，已阻断自动升级为真实发送；请先结束旧任务" };
    }
    if (task.execution_mode !== executionMode) {
      return { ok: false, blocked_reason: "task_execution_mode_changed", error: "未完成任务的执行模式不同，请先结束旧任务" };
    }
    const currentBeforeResume = task.results[task.current_index];
    const unknownNeedsResolution = currentBeforeResume?.status === "outcome_unknown" && (currentBeforeResume?.awaiting_resolution || currentBeforeResume?.outcome_unknown_retry_count >= 1);
    const recoverableUnknown = currentBeforeResume?.status === "outcome_unknown" && !unknownNeedsResolution;
    if (["prepared", "clicked"].includes(currentBeforeResume?.status) || unknownNeedsResolution) return taskPayload(task);
    if (!consumeBatchAuthorization(payload)) return { ok: false, blocked_reason: "trusted_batch_click_required", error: "请本人点击继续任务" };
    const lock = runtimeCoordinator?.acquire({ state: "touching", taskId: task.id, account: "unknown", phase: "resuming" });
    if (lock && !lock.ok) return { ok: false, error: "当前正在进行联系人同步或其他微信操作，请完成后再继续触达任务。", blocked_reason: lock.error };
    runnerOwner = lock?.lock.owner || "";
    pauseRequested = false;
    stopRequested = false;
    const continuedAfterBuildUpdate = task.previous_build_task === true;
    if (continuedAfterBuildUpdate) {
      task.previous_build_task = false;
      task.source_build_id = currentBuildId;
      task.recovery_notice = "continued_after_build_update";
    }
    const resumed = authorizeTask(task);
    resumed.status = "running";
    resumed.pause_reason = "";
    const current = resumed.results[resumed.current_index];
    if (current && (current.status === "blocked" || current.status === "processing")) {
      current.status = resumed.execution_mode === "real_send" && current.message ? "generated" : "pending";
      current.reason = "";
    }
    if (current && ["pending", "ai_failed", "ai_failed_skipped"].includes(current.status)) resumed.phase = "preparing_batch";
    else if (current?.status === "generated") resumed.phase = "sending_batch";
    else if (recoverableUnknown) resumed.phase = "sending_batch";
    saveTaskState(activeTouchDir(), resumed);
    if (continuedAfterBuildUpdate) {
      diagnostics().event("active_touch", "previous_build_task_continued", {
        task_id: resumed.id,
        current_build_id: currentBuildId,
        current_index: resumed.current_index,
        total: resumed.total
      });
    }
    createFloatingWindow();
    if (recoverableUnknown) {
      try {
        const verification = await verifyUnknownOutcome(task.current_index);
        if (verification.verified) {
          const verified = loadTaskState(activeTouchDir());
          if (verified.status === "running") void runTaskLoop();
          else if (runnerOwner) {
            runtimeCoordinator?.release(runnerOwner);
            runnerOwner = "";
          }
          emitTaskUpdate(verified);
          return taskPayload(verified);
        }
        if (verification.blocked) {
          if (runnerOwner) runtimeCoordinator?.release(runnerOwner);
          runnerOwner = "";
          return taskPayload();
        }
        const unresolved = requireUnknownResolution(loadTaskState(activeTouchDir()), task.current_index);
        if (runnerOwner) runtimeCoordinator?.release(runnerOwner);
        runnerOwner = "";
        return taskPayload(unresolved);
      } catch (error) {
        const paused = pauseTask(loadTaskState(activeTouchDir()), `发送结果恢复核验失败：${String(error?.message || "unknown_error")}`, task.current_index);
        if (runnerOwner) runtimeCoordinator?.release(runnerOwner);
        runnerOwner = "";
        return taskPayload(paused);
      }
    }
    void runTaskLoop();
    emitTaskUpdate();
    return taskPayload();
  });

  ipcMain.handle("touch-task:stop", () => {
    onPause?.();
    stopRequested = true;
    if (runnerOwner) runtimeCoordinator?.transition(runnerOwner, "stopping", "stop_requested");
    updateCurrentTask((task) => {
      if (task.status === "running" || task.status === "paused") {
        task.status = "stopped";
        task.phase = "stopped";
        task.pause_reason = "用户已停止";
      }
    });
    return taskPayload();
  });

  ipcMain.handle("touch-task:resolve-unknown", (_event, payload = {}) => {
    const taskId = String(payload.taskId || "").trim();
    const contactId = String(payload.contactId || "").trim();
    const resolution = String(payload.resolution || "");
    const task = loadTaskState(activeTouchDir());
    const current = task.results[task.current_index];
    if (
      !["sent", "not_sent", "skip"].includes(resolution) ||
      task.status !== "paused" ||
      task.phase !== "awaiting_unknown_resolution" ||
      task.id !== taskId ||
      String(current?.id || "") !== contactId ||
      current?.status !== "outcome_unknown" ||
      current?.awaiting_resolution !== true
    ) return { ok: false, blocked_reason: "unknown_resolution_invalid", error: "当前没有可人工处理的发送结果" };
    const lock = runtimeCoordinator?.acquire({ state: "touching", taskId: task.id, account: "unknown", phase: "resolving_unknown" });
    if (lock && !lock.ok) return { ok: false, blocked_reason: lock.error, error: "当前正在进行其他微信操作，请稍后重试" };
    runnerOwner = lock?.lock.owner || "";
    const resolvedAt = new Date().toISOString();
    const resolutionId = randomUUID();
    current.manual_resolution_history = [...(Array.isArray(current.manual_resolution_history) ? current.manual_resolution_history : []), {
      resolution, resolution_id: resolutionId, resolved_at: resolvedAt, previous_request_id: String(current.request_id || ""), previous_status: "outcome_unknown"
    }];
    current.status = resolution === "sent" ? "sent_verified" : resolution === "not_sent" ? "generated" : "outcome_unknown_skipped";
    current.reason = resolution === "sent" ? "用户确认该消息已发送" : resolution === "not_sent" ? "用户确认该消息未发送，已保存为可重试" : "用户选择跳过该联系人且不再补发";
    current.manual_resolution = resolution;
    current.awaiting_resolution = false;
    current.retry_blocked = resolution !== "not_sent";
    current.send_attempted = resolution === "sent" ? true : resolution === "not_sent" ? false : null;
    current.updated_at = resolvedAt;
    if (resolution === "not_sent") { current.request_id = randomUUID(); current.attempt_key = ""; current.manual_resolution_history.at(-1).next_request_id = current.request_id; }
    if (current.status === "outcome_unknown_skipped") recordSkippedResult(current, task.current_index, {
      reasonCode: "outcome_unknown",
      blockedReason: current.reason,
      at: current.updated_at,
      traceId: current.last_trace_id
    });
    if (resolution === "sent") task.next_send_not_before = new Date(Date.now() + sendDelayMs()).toISOString();
    let nextTask = resolution === "not_sent" ? task : advanceTask(task, task.current_index);
    if (nextTask.status !== "completed") {
      nextTask.status = "paused";
      nextTask.phase = "preparing_batch";
      nextTask.pause_reason = "人工处理已保存，请再次点击启动程序继续。";
      nextTask.manual_resolution_pending = { resolution, resolutionId, resolvedAt, completed: false, progress: { done: nextTask.current_index, total: nextTask.total } };
      nextTask = saveTaskState(activeTouchDir(), nextTask);
      createFloatingWindow();
    }
    if (runnerOwner) {
      runtimeCoordinator?.release(runnerOwner);
      runnerOwner = "";
    }
    emitTaskUpdate(nextTask);
    return taskPayload(nextTask);
  });

  ipcMain.handle("touch-task:show-main", () => {
    showMainWindow();
    return taskPayload();
  });

  ipcMain.handle("touch-task:close-floating", () => {
    if (floatingWindow && !floatingWindow.isDestroyed()) floatingWindow.close();
    return taskPayload();
  });

  // The chat-title reader is up before a contact is searched (a no-op once running; when it
  // cannot start the scripts keep Windows' own reading).
  // A cold start waits at most 5 s; past that the reader keeps starting in the background and
  // this contact uses Windows' reading.
  const withTitleReader = (fn) => typeof fn === "function" ? async (...args) => {
    try {
      const ready = require("./line-ocr-service.cjs").lineOcrService()?.ensure();
      if (ready) await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 5000).unref?.())]);
    } catch { /* optional */ }
    return fn(...args);
  } : fn;
  const workflow = createTouchWorkflow({
    appVersion: currentBuildVersion,
    dataDir: activeTouchDir(),
    mediaStore: require("./touch-media.cjs").createTouchMediaStore({ dataDir: activeTouchDir(), nativeImage: require("electron").nativeImage }),
    coordinator: runtimeCoordinator,
    readContacts,
    client: deepSeekClient,
    execute: withTitleReader(realSendExecutor && wechatEyes
      ? (options) => realSendExecutor({ ...options, visionRescue: wechatEyes.searchRow, visionTitle: wechatEyes.chatTitle }) : realSendExecutor),
    detectDeliveryNotice,
    runStep: withTitleReader(runActiveTouch),
    restoreChatSurface: restoreWechatChatSurface,
    passport: taskPassportStore
  });
  return { pause: requestPause, ...workflow };
}

module.exports = {
  classifyTaskTransitionDiagnostic,
  registerTouchTaskIpc,
  resultReason
};
