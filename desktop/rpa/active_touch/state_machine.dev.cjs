const fs = require("node:fs");
const path = require("node:path");
const { WECHAT_RESPONSE_PAUSES } = require("../../src/shared/wechat-preparation.cjs");
const {
  clickWechatSendButtonAsync,
  verifyWechatCurrentConversation,
  verifyWechatCurrentConversationAsync,
  verifyWechatMessageBubble,
  verifyWechatMessageBubbleAsync
} = require("./wechat_window_driver.dev.cjs");
const {
  WECHAT_RPA_BACKGROUND_MIN_IDLE_MS,
  inspectForegroundWechatMainWindow,
  runPowerShellAsync,
  inputWechatMessageDraftAsync,
  isPreparedWechatRpaLayout,
  openWechatSearchResultAsync,
  discardSearchCapture,
  searchCaptureSha256,
  prepareWechatRpaWindowAsync,
  verifyWechatCurrentConversationAsync: verifyWechatConversationTitleAsync
} = require("./wechat_window_driver.cjs");
const { captureWechatTitleStrip, discardTitleCapture, sameTitleStrip, titleCaptureSha256, visionTitleBand } = require("./wechat_title_strip.cjs");
const { appendLog, block, blockMessageBubble, blockSendGate, loadState, openedConversationState, output, readContacts, saveState, wechatWindowBlockText } = require("./state_machine.cjs");
const { contactIdentityError, identityKey, textAttemptKey } = require("./touch_task_state.cjs");

const POST_SEND_CONFIRMATION_ATTEMPTS = 2;
// A session verified this recently, in the same window, is not checked again right before the send.
const FRESH_SESSION_MS = 60_000;
// A window the caller prepared this recently (same step, no idle wait) is not prepared again.
const HANDED_WINDOW_MS = 10_000;
const RETRYABLE_POST_SEND_CONFIRMATION_REASONS = new Set(["input_draft_read_failed"]);
const { foregroundEvidence, blockingWindow, inputWindow } = require("../../src/shared/wechat-foreground.cjs");
const { summarizeSendResult, observeSendStage } = require("../../src/shared/wechat-send-diagnostics.cjs");

// AI 看图兜底 (user 2026-11-21, "more intelligence, less structure"): a dropdown the rules could not
// read (cfe8221b, 200%: the green highlighted name of the person was never read, ~1,700 skips in a
// night) is shown to a vision model before the person is skipped. The model only names a row; the
// search runs once more and that row is clicked only if the dropdown is the very same picture, then
// the usual landing and title checks decide. No answer or any doubt keeps the old skip.
const VISION_RESCUE_REASONS = new Set(["exact_search_result_not_found", "search_result_identity_unverified"]);
// The AI's reading opened the right chat: said once, so 小玺 can count "AI 帮忙找到 N 位" (user 2026-11-26).
function aiFound(options) {
  try { options?.onDiagnostic?.({ stage: "vision_found", phase: "finish", ok: true }); } catch { /* Display only. */ }
}
async function visionRescueSearch(options, baseDir, opened, windowArgs) {
  const file = String(opened?.diagnostics?.search_capture_file || "");
  const reason = String(opened?.blocked_reason || opened?.reason || "");
  if (opened?.ok || typeof options.visionRescue !== "function" || !file || !VISION_RESCUE_REASONS.has(reason)
    || opened?.diagnostics?.capture_source !== "popup") return opened;
  const started = Date.now();
  const state = loadState(baseDir);
  const note = (outcome) => ({ ...opened, diagnostics: { ...opened.diagnostics, vision_outcome: outcome, vision_ms: Date.now() - started } });
  let answer;
  try {
    // Its own stage, so 小玺 shows that the AI is looking (user 2026-11-26: make the AI visible).
    answer = await observeSendStage(options, "vision_search", () => options.visionRescue({ file, query: String(state.search_query || ""),
      queryType: state.search_query_type === "wechat_id" ? "wechat_id" : "name", expectedName: String(state.selected_customer?.name || "") }));
  } catch (error) { answer = { ok: false, reason: String(error?.code || "vision_failed") }; }
  if (!answer?.ok) return note(String(answer?.reason || "vision_not_found"));
  const capture = searchCaptureSha256(file);
  if (!capture || !(await executionMayContinue(options))) return note("vision_cancelled");
  // Kept inside (0, 1): x = 0.99996 would print as 1.0000, which the point parser refuses.
  const fraction = (value) => Math.min(0.9999, Math.max(0.0001, Number(value))).toFixed(4);
  const point = `${fraction(answer.x)},${fraction(answer.y)},${capture},${path.basename(file)}`;
  const retried = await options.runStep("click-search-result-dry-run", [...windowArgs, "--vision-point", point]);
  if (retried?.ok) {
    discardSearchCapture(opened);
    aiFound(options);
    return { ...retried, vision_rescued: true, diagnostics: { ...(retried.diagnostics || {}), vision_outcome: "vision_clicked", vision_ms: Date.now() - started } };
  }
  discardSearchCapture(retried);
  // The row was clicked and a chat opened whose title the rules could not read: the AI title check
  // (visionRescueTitle) decides next, on its own picture.
  if (String(retried?.blocked_reason || "") === "search_result_not_opened" && retried?.diagnostics?.title_capture_file) {
    discardSearchCapture(opened);
    return { ...retried, diagnostics: { ...retried.diagnostics, vision_outcome: "vision_clicked", vision_ms: Date.now() - started } };
  }
  // The retry still found no such contact: the first result stands. Anything else the retry ran into
  // (a misclick onto 网络查找, the user at the keyboard, the window lost) is its own result, with its
  // landing_recovered and poisoned_candidate, so the workflow pauses or records it as it would.
  const retryReason = String(retried?.blocked_reason || retried?.reason || "failed");
  if (!VISION_RESCUE_REASONS.has(retryReason) && retryReason !== "search_result_not_opened") {
    return { ...retried, diagnostics: { ...(retried?.diagnostics || {}), vision_outcome: `vision_retry_${retryReason.slice(0, 60)}`, vision_ms: Date.now() - started } };
  }
  return note(`vision_retry_${retryReason.slice(0, 60)}`);
}

// AI 看图 for the chat title (wechat_title_strip.cjs): the click opened a chat whose title the rules
// could not read (8a37d741, 225%: the title sat below the band the rules read; the right chat was open
// and every contact found by name was skipped). The model reads the title in the top strip of the
// window; the code accepts only the expected name, read surely, with the search box cleared and no
// dropdown open, and then only if a new strip shows the very same pixels around that title.
// Unless the chat is confirmed, the strip stays with the failure for the field report (touch-workflow.cjs).
async function visionRescueTitle(options, baseDir, opened, windowArgs) {
  const file = String(opened?.diagnostics?.title_capture_file || "");
  if (!file || opened?.ok || String(opened?.blocked_reason || "") !== "search_result_not_opened" || typeof options.visionTitle !== "function"
    || !windowArgs.includes("--expected-pid") || !windowArgs.includes("--expected-hwnd")) return opened;
  const started = Date.now();
  const note = (outcome) => ({ ...opened, diagnostics: { ...opened.diagnostics, vision_title_outcome: outcome, vision_title_ms: Date.now() - started } });
  let answer;
  try {
    answer = await observeSendStage(options, "vision_title", () => options.visionTitle({ file, expectedName: String(loadState(baseDir).selected_customer?.name || "") }));
  } catch (error) { answer = { ok: false, reason: String(error?.code || "vision_failed") }; }
  if (!answer?.ok) return note(String(answer?.reason || "vision_title_mismatch"));
  const capture = titleCaptureSha256(file);
  if (!capture || !(await executionMayContinue(options))) return note("vision_cancelled");
  const box = [answer.box.left, answer.box.top, answer.box.right, answer.box.bottom].map((value) => Math.min(0.9999, Math.max(0, Number(value))).toFixed(4));
  const confirmed = await options.runStep("confirm-vision-title", [...windowArgs, "--vision-title", `${box.join(",")},${capture},${path.basename(file)}`]);
  if (!confirmed?.ok) return note(`vision_title_${String(confirmed?.diagnostics?.vision_title_outcome || confirmed?.blocked_reason || "failed").slice(0, 60)}`);
  discardTitleCapture(file);
  aiFound(options);
  return { ...confirmed, vision_title_rescued: true, diagnostics: { ...(confirmed.diagnostics || {}), vision_title_outcome: "vision_title_confirmed", vision_title_ms: Date.now() - started } };
}

// The second half, as its own step: a new strip of the same window must show exactly the pixels the
// model read around the title. Later checks then only require the chat header to stay as it is
// (vision_title, handled like a chat opened by its exact 微信号).
function confirmVisionTitle(baseDir = __dirname, context = {}, capture = captureWechatTitleStrip) {
  const state = loadState(baseDir);
  const name = String(state.selected_customer?.name || "").trim();
  const pid = Number(context.pid), hWnd = String(context.hWnd || "").trim();
  const refuse = (outcome) => block(baseDir, "AI 核对会话标题", state, "search_result_not_opened", "已阻断：未打开匹配客户会话", { diagnostics: { vision_title_outcome: outcome } });
  if (!name || !state.target_selected || state.search_result_clicked !== true || state.blocked_reason !== "search_result_not_opened") return refuse("state_changed");
  if (!context.visionTitle || !(pid > 0) || !/^\d+$/u.test(hWnd)) return refuse("context_missing");
  const strip = capture({ pid, hWnd });
  if (!strip?.ok) return refuse(String(strip?.outcome || "title_strip_capture_failed"));
  // Without the title's place the chat could only be fingerprinted in the fixed band, which can miss the title.
  const titleBand = visionTitleBand(context.visionTitle, strip);
  if (!titleBand) { discardTitleCapture(strip.file); return refuse("title_band_unknown"); }
  try {
    if (Number(strip.pid) !== pid || String(strip.hWnd) !== hWnd) return refuse("window_changed");
    if (!sameTitleStrip(context.visionTitle, strip.file)) return refuse("title_strip_changed");
  } finally { discardTitleCapture(strip.file); }
  const nextState = openedConversationState({ ...state, search_input_done: true },
    { title: name, mode: "vision_title", pid: strip.pid, hWnd: strip.hWnd, processName: strip.processName, titleBand });
  saveState(baseDir, nextState);
  appendLog(baseDir, "AI 核对会话标题", `已打开并验证：${name}`);
  return output(true, "confirm-vision-title", nextState, { baseDir });
}

// The chat's identity was settled when it was opened (the exact 微信号 search, or the AI title check
// with the same pixels twice); from then on only an unchanged chat header is required.
function provenConversation(state) {
  const expectedWechatId = String(state.selected_customer?.wechatId ?? "").trim();
  const exactWechatId = state.conversation_verification_mode === "exact_wechat_id_search"
    && Boolean(expectedWechatId) && state.search_query === expectedWechatId;
  return (exactWechatId || state.conversation_verification_mode === "vision_title")
    && Boolean(state.window_pid) && Boolean(state.window_handle);
}

const IDLE_WINDOW_RECOVERY_ATTEMPTS = 3;
const WINDOW_PREFLIGHT_FAILED = "wechat_window_preflight_failed";

function attemptKey(state, message, attemptId = "") {
  const taskId = String(attemptId || state.task_context?.task_id || "single-contact");
  const contactId = String(state.selected_customer?.id ?? "");
  return textAttemptKey(taskId, contactId, message);
}

function singleContactIdentityError(state, contactsDir) {
  const customer = state.selected_customer;
  const contacts = readContacts(contactsDir);
  const exactWechatIdSearch = state.conversation_verification_mode === "exact_wechat_id_search"
    && Boolean(String(customer?.wechatId || "").trim())
    && state.search_query === String(customer.wechatId).trim();
  return contactIdentityError(contacts, customer, undefined, { requireUniqueName: !exactWechatIdSearch });
}

function syncedWechatRoot(baseDir) {
  try {
    const state = JSON.parse(fs.readFileSync(path.resolve(baseDir, "..", "contact_sync", "state.json"), "utf8"));
    return String(state.wechat_root ?? "").trim();
  } catch {
    return "";
  }
}

function sessionCheck(state, driver = verifyWechatCurrentConversation, baseDir = __dirname, options = {}) {
  const customer = state.selected_customer;
  if (!customer?.name) return { ok: false, reason: "conversation_not_verified" };
  const expectedAccountId = String(customer.wechatAccountId ?? state.wechat_account_id ?? "").trim();
  const allowExactSearchFallback = !options.allowWindowRebind && provenConversation(state);
  const result = driver(customer.name, {
    wechatRoot: syncedWechatRoot(baseDir),
    expectedAccountId,
    expectedPid: options.allowWindowRebind ? options.expectedPid : state.window_pid,
    expectedHWnd: options.allowWindowRebind ? options.expectedHWnd : state.window_handle,
    allowExactSearchFallback,
    provenMode: state.conversation_verification_mode,
    titleBand: state.vision_title_band,
    titleNearNames: state.title_near_names
  });
  if (!result.ok) return result;
  if (options.allowWindowRebind && (Number(result.pid) !== Number(options.expectedPid)
    || String(result.hWnd || "") !== String(options.expectedHWnd || ""))) {
    return { ok: false, reason: "wechat_window_identity_mismatch" };
  }
  const windowIdentityChanged = (state.window_pid && Number(result.pid) !== Number(state.window_pid))
    || (state.window_handle && String(result.hWnd || "") !== String(state.window_handle));
  if (!options.allowWindowRebind && windowIdentityChanged) {
    return { ok: false, reason: "wechat_window_identity_mismatch" };
  }
  const observedToken = String(result.conversationToken ?? "").trim();
  if (allowExactSearchFallback && !observedToken && !state.conversation_token) return { ok: false, reason: "conversation_token_missing" };
  // Before anything is typed, a fresh observation that read the contact's title itself
  // re-binds the conversation. The token bound at the search click is a hash of the
  // header pixels; on a customer computer (WeChat 4.2.0.8, 1.2.54-1.2.55, 2026-11-05)
  // it never matched the settled header, so a correctly opened chat failed three
  // recoveries as atomic_conversation_changed. The send itself still checks this token.
  const titleRebind = options.rebindVerifiedTitle === true && result.verificationMode === "conversation_title" && result.titleVerified === true;
  if (!options.allowWindowRebind && !allowExactSearchFallback && !titleRebind && state.conversation_token && observedToken && observedToken !== String(state.conversation_token)) return { ok: false, reason: "atomic_conversation_changed" };
  if (!result.pid || !result.hWnd || !["Weixin", "WeChat"].includes(result.processName)) return { ok: false, reason: "personal_wechat_main_window_not_found" };
  if (!expectedAccountId) return { ok: false, reason: "wechat_account_identity_missing" };
  if (result.accountVerified !== true || !String(result.accountId ?? "").trim()) return { ok: false, reason: result.accountReason || "wechat_account_not_verified" };
  if (String(result.accountId).trim() !== expectedAccountId) return { ok: false, reason: "wechat_account_changed" };
  return result;
}

async function sessionCheckAsync(state, driver = verifyWechatCurrentConversationAsync, baseDir = __dirname, options = {}) {
  const customer = state.selected_customer;
  if (!customer?.name) return { ok: false, reason: "conversation_not_verified" };
  const expectedAccountId = String(customer.wechatAccountId ?? state.wechat_account_id ?? "").trim();
  const allowExactSearchFallback = !options.allowWindowRebind && provenConversation(state);
  const result = await Promise.resolve(driver(customer.name, {
    wechatRoot: syncedWechatRoot(baseDir),
    expectedAccountId,
    expectedPid: options.allowWindowRebind ? options.expectedPid : state.window_pid,
    expectedHWnd: options.allowWindowRebind ? options.expectedHWnd : state.window_handle,
    allowExactSearchFallback,
    provenMode: state.conversation_verification_mode,
    titleBand: state.vision_title_band,
    titleNearNames: state.title_near_names
  }));
  if (!result.ok) return result;
  if (options.allowWindowRebind && (Number(result.pid) !== Number(options.expectedPid)
    || String(result.hWnd || "") !== String(options.expectedHWnd || ""))) {
    return { ok: false, reason: "wechat_window_identity_mismatch" };
  }
  const windowIdentityChanged = (state.window_pid && Number(result.pid) !== Number(state.window_pid))
    || (state.window_handle && String(result.hWnd || "") !== String(state.window_handle));
  if (!options.allowWindowRebind && windowIdentityChanged) {
    return { ok: false, reason: "wechat_window_identity_mismatch" };
  }
  const observedToken = String(result.conversationToken ?? "").trim();
  if (allowExactSearchFallback && !observedToken && !state.conversation_token) return { ok: false, reason: "conversation_token_missing" };
  // Before anything is typed, a fresh observation that read the contact's title itself
  // re-binds the conversation. The token bound at the search click is a hash of the
  // header pixels; on a customer computer (WeChat 4.2.0.8, 1.2.54-1.2.55, 2026-11-05)
  // it never matched the settled header, so a correctly opened chat failed three
  // recoveries as atomic_conversation_changed. The send itself still checks this token.
  const titleRebind = options.rebindVerifiedTitle === true && result.verificationMode === "conversation_title" && result.titleVerified === true;
  if (!options.allowWindowRebind && !allowExactSearchFallback && !titleRebind && state.conversation_token && observedToken && observedToken !== String(state.conversation_token)) return { ok: false, reason: "atomic_conversation_changed" };
  if (!result.pid || !result.hWnd || !["Weixin", "WeChat"].includes(result.processName)) return { ok: false, reason: "personal_wechat_main_window_not_found" };
  if (!expectedAccountId) return { ok: false, reason: "wechat_account_identity_missing" };
  if (result.accountVerified !== true || !String(result.accountId ?? "").trim()) return { ok: false, reason: result.accountReason || "wechat_account_not_verified" };
  if (String(result.accountId).trim() !== expectedAccountId) return { ok: false, reason: "wechat_account_changed" };
  return result;
}

function hasMessageSnapshot(result) {
  return result?.ok === true && result.snapshot !== undefined && result.snapshot !== null;
}

function normalizeMessageProofText(value) {
  return String(value ?? "").replace(/\r\n?/g, "\n").replace(/\uFFFC+$/u, "");
}

function isVerifiedNewMessage(result, message, beforeSnapshot) {
  const bubbleVerified = result?.ok === true
    && result.exactMatch === true
    && result.outgoing === true
    && result.isLatest === true
    && result.isNew === true
    && normalizeMessageProofText(result.messageText) === normalizeMessageProofText(message);
  if (bubbleVerified) return true;
  return result?.ok === true
    && result.verificationMode === "draft_consumed"
    && result.draftConsumed === true
    && result.sameWindow === true
    && beforeSnapshot?.draftExact === true;
}

function shouldRetryPostSendConfirmation(result) {
  return RETRYABLE_POST_SEND_CONFIRMATION_REASONS.has(String(result?.reason || ""));
}

function rejectRepeatedAttempt(baseDir, state, action = "send") {
  const nextState = { ...state, real_send_armed: false, real_send_enabled: false };
  saveState(baseDir, nextState);
  appendLog(baseDir, "真实发送", "已阻断：同一联系人、任务和文案已有发送尝试");
  return output(false, action, nextState, { baseDir, blocked_reason: "real_send_already_attempted" });
}

function notifyTransition(callback, status, state) {
  if (typeof callback === "function") callback(status, state);
}

async function executionMayContinue(options) {
  for (const callback of [options.isExecutionAllowed, options.shouldContinue]) {
    if (typeof callback !== "function") continue;
    try {
      if ((await callback()) !== true) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function cancelVerifiedContactSend(baseDir) {
  const disarmed = setRealSendArm(baseDir, false);
  return {
    ok: false,
    action: "task_paused",
    blocked_reason: "batch_cancelled",
    error: "任务已暂停，本次发送已取消",
    state: disarmed.state
  };
}

function withSendAttempted(result, sendAttempted = false) {
  const explicit = String(result?.send_result ?? "");
  const stateStatus = String(result?.state?.real_send_status ?? "");
  const sendResult = ["not_attempted", "sent_verified", "outcome_unknown"].includes(explicit)
    ? explicit
    : result?.ok === true && stateStatus === "sent_verified"
      ? "sent_verified"
      : sendAttempted === false
        ? "not_attempted"
        : "outcome_unknown";
  return { ...result, send_attempted: sendAttempted, send_result: sendResult };
}

async function responseBlock(options, pid, hWnd) {
  const reason = await options.checkWechatResponse?.({ pid, hWnd, signal: options.signal, isEnabled: options.isExecutionAllowed,
    bindingLostReason: options.sourceWindowHandle ? "handoff_source_window_changed" : undefined });
  if (!reason) return null;
  if (reason === "handoff_source_window_changed") {
    return withSendAttempted({ ok: false, action: "handoff", blocked_reason: reason, binding_valid: false,
      error: "原微信窗口已失效，人工提醒未发送，请手动跟进。" });
  }
  return withSendAttempted({ ok: false, blocked_reason: reason, error: WECHAT_RESPONSE_PAUSES[reason] || "任务已暂停" });
}

function strictPreparedWechatWindow(result) {
  const pid = Number(result?.pid);
  const hWnd = Number(result?.hWnd);
  if (result?.ok !== true
    || !isPreparedWechatRpaLayout(result)
    || result.focused !== true
    || !Number.isInteger(pid)
    || pid <= 0
    || !Number.isSafeInteger(hWnd)
    || hWnd <= 0) return null;
  return { pid, hWnd: String(hWnd) };
}

function safeDiagnosticInteger(value) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : undefined;
}

function preflightDiagnostics(result, fallbackPhase, requiredIdleMs, recoveryAttempts = 0) {
  const source = result?.safety_diagnostics && typeof result.safety_diagnostics === "object"
    ? result.safety_diagnostics
    : {};
  const diagnostic = {
    ...require("../../src/shared/wechat-window-diagnostics.cjs").sanitizeWechatWindowDiagnostics(result?.diagnostics),
    ...foregroundEvidence(source),
    phase: String(source.phase || fallbackPhase || "preflight").slice(0, 80),
    required_idle_ms: Math.max(0, Math.floor(Number(requiredIdleMs) || 0)),
    recovery_attempts: Math.max(0, Math.floor(Number(recoveryAttempts) || 0))
  };
  for (const [target, value] of [
    ["observed_idle_ms", source.observed_idle_ms ?? result?.observedIdleMs ?? result?.observed_idle_ms],
    ["expected_input_tick", source.expected_input_tick],
    ["current_input_tick", source.current_input_tick],
    ["expected_hWnd", source.expected_hWnd ?? result?.hWnd],
    ["foreground_hWnd", source.foreground_hWnd]
  ]) {
    const numeric = safeDiagnosticInteger(value);
    if (numeric !== undefined) diagnostic[target] = numeric;
  }
  return diagnostic;
}

function sendAttemptedFromState(state, attemptKey = "") {
  const attemptStatus = attemptKey ? state?.real_send_attempts?.[attemptKey] : state?.real_send_status;
  if (["clicked", "sent_verified"].includes(attemptStatus)) return true;
  if (["prepared", "outcome_unknown"].includes(attemptStatus)) return null;
  if (["clicked", "sent_verified"].includes(state?.real_send_status)) return true;
  if (["prepared", "outcome_unknown"].includes(state?.real_send_status)) return null;
  return false;
}

function persistNotAttempted(baseDir, state, reason, onTransition, diagnostics = null) {
  const attempts = { ...(state.real_send_attempts ?? {}) };
  delete attempts[String(state.real_send_attempt_key ?? "")];
  const nextState = {
    ...state,
    real_send_armed: false,
    real_send_enabled: false,
    real_send_clicked: false,
    real_send_status: "not_sent",
    real_send_reason: reason,
    real_send_attempt_key: "",
    real_send_attempts: attempts,
    post_send_verified: false,
    post_send_status: "not_sent",
    post_send_reason: reason,
    message_bubble_verified: false,
    message_bubble_status: "not_sent",
    message_bubble_reason: reason,
    send_diagnostics: diagnostics,
    last_result: "send_not_attempted",
    blocked_reason: reason
  };
  saveState(baseDir, nextState);
  try { notifyTransition(onTransition, "sending", nextState); } catch {}
  return output(false, "send", nextState, { baseDir, blocked_reason: reason, send_attempted: false, send_result: "not_attempted" });
}

function persistOutcomeUnknown(baseDir, state, reason, sendAttempted = null, onTransition, proof = null) {
  const attemptKey = String(state.real_send_attempt_key ?? "");
  const nextState = {
    ...state,
    real_send_armed: false,
    real_send_enabled: false,
    real_send_clicked: state.real_send_clicked === true || sendAttempted === true,
    real_send_status: "outcome_unknown",
    real_send_reason: reason,
    post_send_verified: false,
    post_send_status: "outcome_unknown",
    post_send_reason: reason,
    message_bubble_verified: false,
    message_bubble_status: "outcome_unknown",
    message_bubble_reason: reason,
    send_diagnostics: proof ? summarizeSendResult(proof) : null,
    real_send_attempts: attemptKey ? { ...(state.real_send_attempts ?? {}), [attemptKey]: "outcome_unknown" } : state.real_send_attempts,
    last_result: "outcome_unknown",
    blocked_reason: "outcome_unknown"
  };
  saveState(baseDir, nextState);
  try { notifyTransition(onTransition, "outcome_unknown", nextState); } catch {}
  appendLog(baseDir, "真实发送", `发送结果无法确认：${reason}；已暂停且绝不自动重试`);
  return output(false, "send", nextState, { baseDir, blocked_reason: "outcome_unknown", send_attempted: sendAttempted, send_result: "outcome_unknown" });
}

// The pre-send check after the search click (the workflow's verify_session stage) may
// re-bind a conversation whose title this observation read itself; never after a click.
const mayRebindVerifiedTitle = (state) => !["prepared", "clicked", "sent_verified", "outcome_unknown"].includes(String(state?.real_send_status || ""));

function verifyRealSendSession(baseDir = __dirname, driver = verifyWechatCurrentConversation) {
  const state = loadState(baseDir);
  const result = sessionCheck(state, driver, baseDir, { rebindVerifiedTitle: mayRebindVerifiedTitle(state) });
  if (!result.ok) return blockSendGate(baseDir, state, result.reason || "session_not_verified", "已阻断：微信账号、主窗口或当前会话未重新验证", result);
  const nextState = refreshedSessionState(state, result);
  saveState(baseDir, nextState);
  appendLog(baseDir, "真实发送会话验证", "已核验个人微信窗口、当前会话与本机同步账号标识");
  return output(true, "verify-real-send-session", nextState, { baseDir });
}

async function verifyRealSendSessionAsync(baseDir = __dirname, driver = verifyWechatCurrentConversationAsync) {
  const state = loadState(baseDir);
  const result = await sessionCheckAsync(state, driver, baseDir, { rebindVerifiedTitle: mayRebindVerifiedTitle(state) });
  if (!result.ok) return blockSendGate(baseDir, state, result.reason || "session_not_verified", "已阻断：微信账号、主窗口或当前会话未重新验证", result);
  const nextState = refreshedSessionState(state, result);
  saveState(baseDir, nextState);
  appendLog(baseDir, "真实发送会话验证", "已核验个人微信窗口、当前会话与本机同步账号标识");
  return output(true, "verify-real-send-session", nextState, { baseDir });
}

function refreshedSessionState(state, result) {
  return {
    ...state,
    wechat_account_id: String(result.accountId),
    wechat_account_binding_mode: String(result.accountBindingMode || "storage_inferred"),
    window_pid: Number(result.pid),
    window_handle: String(result.hWnd),
    window_process_name: result.processName,
    conversation_title: result.title ?? state.conversation_title,
    located_window_title: result.windowTitle ?? state.located_window_title,
    conversation_verification_mode: result.verificationMode ?? state.conversation_verification_mode,
    conversation_token: String(result.conversationToken ?? state.conversation_token ?? ""),
    conversation_title_mode: String(result.conversationTitleMode ?? state.conversation_title_mode ?? ""),
    last_result: "real_send_session_verified",
    blocked_reason: ""
  };
}

function refreshRealSendSession(baseDir = __dirname, driver = verifyWechatCurrentConversation, windowInspector = inspectForegroundWechatMainWindow) {
  const state = loadState(baseDir);
  const allowWindowRebind = state.real_send_status === "outcome_unknown";
  let recoveryWindow = null;
  if (allowWindowRebind) {
    recoveryWindow = windowInspector();
    const recoveryPid = Number(recoveryWindow?.pid);
    const recoveryHWnd = String(recoveryWindow?.hWnd || "").trim();
    if (recoveryWindow?.ok !== true || recoveryWindow.inspectionOnly !== true
      || recoveryWindow.focused !== true || !isPreparedWechatRpaLayout(recoveryWindow)
      || !Number.isInteger(recoveryPid) || recoveryPid <= 0 || !recoveryHWnd) {
      return { ok: false, reason: String(recoveryWindow?.reason || "wechat_window_identity_mismatch") };
    }
  }
  const result = sessionCheck(state, driver, baseDir, {
    allowWindowRebind,
    expectedPid: recoveryWindow?.pid,
    expectedHWnd: recoveryWindow?.hWnd,
    rebindVerifiedTitle: !allowWindowRebind && mayRebindVerifiedTitle(state)
  });
  if (!result.ok) return result;
  const nextState = refreshedSessionState(state, result);
  saveState(baseDir, nextState);
  return { ...result, state: nextState };
}

function setRealSendArm(baseDir = __dirname, enabled = false, contactsDir = baseDir) {
  const state = loadState(baseDir);
  if (!enabled) {
    if (!state.real_send_armed && !state.real_send_enabled) {
      return output(true, "set-real-send-arm", state, { baseDir });
    }
    const terminal = ["prepared", "clicked", "sent_verified", "outcome_unknown"].includes(state.real_send_status);
    const nextState = {
      ...state,
      real_send_armed: false,
      real_send_enabled: false,
      real_send_status: terminal ? state.real_send_status : "not_sent",
      real_send_reason: terminal ? state.real_send_reason : "",
      last_result: terminal ? state.last_result : "real_send_disarmed",
      blocked_reason: terminal ? state.blocked_reason : ""
    };
    saveState(baseDir, nextState);
    return output(true, "set-real-send-arm", nextState, { baseDir });
  }
  if (["prepared", "clicked", "sent_verified", "outcome_unknown"].includes(state.real_send_status)) {
    return rejectRepeatedAttempt(baseDir, state, "set-real-send-arm");
  }
  if (state.send_gate_status !== "dry_run_passed") {
    return block(baseDir, "真发开关 dry-run", { ...state, real_send_armed: false, real_send_enabled: false, real_send_status: "blocked", real_send_reason: "send_gate_not_passed" }, "send_gate_not_passed", "已阻断：发送门禁 dry-run 未通过");
  }
  const identityError = singleContactIdentityError(state, contactsDir);
  if (identityError) return blockSendGate(baseDir, state, identityError, "已阻断：联系人姓名或微信号无法唯一确认");
  if (!state.window_pid || !state.window_handle) {
    return blockSendGate(baseDir, state, "real_send_session_not_verified", "已阻断：请重新验证微信窗口和当前会话");
  }
  const nextState = { ...state, real_send_armed: true, real_send_enabled: false, real_send_clicked: false, real_send_status: "armed", real_send_reason: "", last_result: "real_send_armed_dry_run", blocked_reason: "" };
  saveState(baseDir, nextState);
  return output(true, "set-real-send-arm", nextState, { baseDir });
}

async function sendReal(baseDir = __dirname, options = {}, sendDriver = clickWechatSendButtonAsync, sessionDriver = verifyWechatCurrentConversationAsync, bubbleVerifier = verifyWechatMessageBubbleAsync) {
  const state = loadState(baseDir);
  const message = String(options.message ?? state.message_draft ?? "").trim();
  if (!state.real_send_armed) return withSendAttempted(blockSendGate(baseDir, state, "real_send_not_armed", "已阻断：单人真发开关未武装"), sendAttemptedFromState(state));
  if (options.allowRealSend !== true) return withSendAttempted(blockSendGate(baseDir, state, "real_send_explicit_allow_missing", "已阻断：缺少显式真发允许参数"));
  if (options.userConfirmed !== true) return withSendAttempted(blockSendGate(baseDir, state, "real_send_final_confirmation_missing", "已阻断：最终发送必须由用户亲自确认"));
  if (!state.calibrated || !state.target_selected || !state.conversation_verified || !state.message_input_done || !message || String(state.message_draft ?? "").trim() !== message) {
    return withSendAttempted(blockSendGate(baseDir, state, "real_send_gate_failed", "已阻断：真实发送前置检查未通过"));
  }
  const key = attemptKey(state, message, options.attemptId);
  if (state.real_send_attempts?.[key] || ["prepared", "clicked", "sent_verified", "outcome_unknown"].includes(state.real_send_status)) {
    return withSendAttempted(rejectRepeatedAttempt(baseDir, state), sendAttemptedFromState(state, key));
  }
  // The same contact's session (window, chat and account) was verified seconds ago in this run, and
  // the send click itself checks the window, chat and focus before and after the draft. A second
  // full session check here repeated that work (about 2.5 s per contact, 1.3.13 field) and only added
  // the account scan, which a changed account would fail anyway through the window handle.
  // (Logging out or switching the account closes the main window, so a new account never keeps
  // the window handle checked here.)
  const fresh = options.freshSession;
  const freshAge = Date.now() - Number(fresh?.at);
  const freshSession = fresh?.ok === true && Number.isFinite(freshAge) && freshAge >= 0 && freshAge < FRESH_SESSION_MS
    && Number(fresh.pid) === Number(state.window_pid) && String(fresh.hWnd) === String(state.window_handle);
  const session = freshSession ? fresh
    : await observeSendStage(options, "send_session_check", () => sessionCheckAsync(state, sessionDriver, baseDir));
  if (!session.ok || Number(session.pid) !== Number(state.window_pid) || String(session.hWnd) !== String(state.window_handle)) {
    return withSendAttempted(blockSendGate(baseDir, state, "real_send_session_changed", "已阻断：微信账号、PID、窗口句柄或当前会话发生变化", session));
  }
  const windowContext = {
    pid: state.window_pid,
    hWnd: state.window_handle,
    inputPoint: state.message_input_point,
    expectedConversation: state.selected_customer?.name,
    expectedConversationMode: state.conversation_verification_mode,
    expectedConversationToken: state.conversation_token,
    titleBand: state.vision_title_band,
    titleNearNames: state.title_near_names,
    expectedMessage: message,
    expectedIncomingMessage: String(options.expectedIncomingMessage || "").trim(),
    expectedIncomingRuntimeId: String(options.expectedIncomingRuntimeId || "").trim()
  };
  // The draft itself is proven by the send click (draftVerified, read back right before the click),
  // so the snapshot only records the bubbles already in the chat (one clipboard round-trip less).
  const before = await observeSendStage(options, "before_send_snapshot", () => bubbleVerifier(message, { ...windowContext, phase: "before", skipDraftRead: true }));
  if (!hasMessageSnapshot(before)) {
    const blocked = blockSendGate(baseDir, state, "message_snapshot_unavailable", "已阻断：无法读取发送前消息列表快照");
    return withSendAttempted({
      ...blocked,
      // Keep the safe lower-level reason beside the business gate reason so a
      // feedback report can explain both "why blocked" and "where it failed".
      send_diagnostics: summarizeSendResult(before, { stage: "before_send_snapshot" })
    });
  }
  // Check the bound window before committing "prepared". A timeout here is
  // definitely pre-click and must never be restored as an uncertain send.
  const blocked = await responseBlock(options, windowContext.pid, windowContext.hWnd);
  if (blocked) return withSendAttempted(blockSendGate(baseDir, state, blocked.blocked_reason, blocked.error));
  if (options.beforeSend && !(await executionMayContinue({ isExecutionAllowed: options.beforeSend }))) {
    return withSendAttempted(cancelVerifiedContactSend(baseDir));
  }
  const prepared = {
    ...state,
    dry_run: false,
    real_send_armed: false,
    real_send_enabled: false,
    real_send_status: "prepared",
    real_send_reason: "",
    real_send_attempt_key: key,
    real_send_attempts: { ...(state.real_send_attempts ?? {}), [key]: "prepared" },
    message_bubble_snapshot_before: before.snapshot,
    last_result: "real_send_prepared",
    blocked_reason: ""
  };
  saveState(baseDir, prepared);
  try {
    notifyTransition(options.onTransition, "prepared", prepared);
  } catch {
    return persistNotAttempted(baseDir, prepared, "prepared_task_persist_failed", options.onTransition);
  }
  appendLog(baseDir, "真实发送", "已持久化 prepared 状态，等待用户最终点击结果");
  let sendResult;
  try {
    sendResult = await observeSendStage(options, "send_click", () => sendDriver(options.sendKey ?? "{ENTER}", windowContext));
  } catch {
    return persistOutcomeUnknown(baseDir, prepared, "send_driver_exception", null, options.onTransition);
  }
  // The click's own read-back proves the exact draft just before the click. Kept with every result
  // that may have been sent, so a later bubble check can still confirm it by the emptied input.
  const snapshotBefore = sendResult?.draftVerified === true ? { ...before.snapshot, draftExact: true } : before.snapshot;
  if (!sendResult?.ok || sendResult.conversationVerified !== true || sendResult.composerVerified === false || sendResult.draftVerified !== true) {
    if (sendResult?.sendAttempted === false) {
      return {
        ...persistNotAttempted(baseDir, prepared, sendResult?.reason || "atomic_send_not_verified", options.onTransition, sendResult?.composerDiagnostics || null),
        ...(sendResult.safety_diagnostics ? { safety_diagnostics: inputWindow(sendResult) } : {}),
        ...(sendResult.rule_id ? { rule_id: sendResult.rule_id, frame_code: sendResult.frame_code } : {})
      };
    }
    return persistOutcomeUnknown(baseDir, { ...prepared, message_bubble_snapshot_before: snapshotBefore }, sendResult?.reason || "atomic_send_not_verified", sendResult?.sendAttempted === true ? true : null, options.onTransition, sendResult);
  }
  const clicked = { ...prepared, message_bubble_snapshot_before: snapshotBefore, real_send_clicked: true, real_send_status: "clicked", real_send_attempts: { ...prepared.real_send_attempts, [key]: "clicked" }, located_window_title: sendResult.title ?? prepared.located_window_title, last_result: "real_send_clicked" };
  saveState(baseDir, clicked);
  try { notifyTransition(options.onTransition, "clicked", clicked); } catch {}
  let verified;
  for (let attempt = 0; attempt < POST_SEND_CONFIRMATION_ATTEMPTS; attempt += 1) {
    try {
      verified = await observeSendStage(options, "after_send_confirmation", () => bubbleVerifier(message, { ...windowContext, phase: "after", beforeSnapshot: snapshotBefore }));
    } catch {
      return persistOutcomeUnknown(baseDir, clicked, "message_bubble_verifier_failed", true, options.onTransition);
    }
    if (isVerifiedNewMessage(verified, message, snapshotBefore)) break;
    if (attempt + 1 >= POST_SEND_CONFIRMATION_ATTEMPTS || !shouldRetryPostSendConfirmation(verified)) break;
    let retrySession;
    try {
      retrySession = await observeSendStage(options, "send_session_check", () => sessionCheckAsync(clicked, sessionDriver, baseDir));
    } catch {
      return persistOutcomeUnknown(baseDir, clicked, "post_send_session_recheck_failed", true, options.onTransition, verified);
    }
    if (!retrySession.ok || Number(retrySession.pid) !== Number(clicked.window_pid) || String(retrySession.hWnd) !== String(clicked.window_handle)) {
      verified = { ...verified, ok: false, reason: retrySession.reason || "real_send_session_changed" };
      break;
    }
  }
  if (!isVerifiedNewMessage(verified, message, snapshotBefore)) return persistOutcomeUnknown(baseDir, clicked, verified?.reason || "message_bubble_not_new_latest_exact", true, options.onTransition, verified);
  const draftConsumed = verified.verificationMode === "draft_consumed";
  const nextState = { ...clicked, real_send_status: "sent_verified", real_send_attempts: { ...clicked.real_send_attempts, [key]: "sent_verified" }, message_bubble_verified: !draftConsumed, message_bubble_status: draftConsumed ? "not_exposed" : "verified", message_bubble_reason: draftConsumed ? "uia_message_bubble_unavailable" : "", post_send_verified: true, post_send_status: draftConsumed ? "draft_consumed_verified" : "bubble_verified", post_send_reason: "", post_send_verification_mode: draftConsumed ? "draft_consumed" : "message_bubble", located_window_title: verified.title ?? clicked.located_window_title, last_result: "sent_verified", blocked_reason: "" };
  saveState(baseDir, nextState);
  try { notifyTransition(options.onTransition, "sent_verified", nextState); } catch {}
  appendLog(baseDir, "真实发送", draftConsumed ? "已验证发送前精确文案与发送后输入框清空" : "消息气泡与完整文案已自动验证");
  return output(true, "send", nextState, { baseDir, send_attempted: true, send_result: "sent_verified" });
}

async function executeVerifiedContactSend(options = {}) {
  const observed = { ...options };
  if (typeof options.runStep === "function") {
    observed.runStep = (command, args) => observeSendStage(options, command, () => options.runStep(command, args));
  }
  return observeSendStage(options, "contact_send", () => executeVerifiedContactSendCore(observed));
}

function withSessionAnchor(result, options, baseDir) {
  if (options.captureSessionAnchor !== true || result?.ok !== true || result?.state?.real_send_status !== "sent_verified") return result;
  try {
    const state = loadState(baseDir);
    return { ...result, session_anchor: {
      pid: state.window_pid, hWnd: state.window_handle, process_name: state.window_process_name,
      conversation_token: state.conversation_token,
      conversation_verification_mode: state.conversation_verification_mode,
      conversation_title_mode: state.conversation_title_mode,
      search_query: state.search_query, search_query_type: state.search_query_type,
      wechat_account_id: state.wechat_account_id,
      contact_identity: identityKey(state.selected_customer),
      inputPoint: state.message_input_point,
      anchored_at: Number(options.now?.() ?? Date.now())
    } };
  } catch { return result; }
}

async function inspectSessionReuse(options, baseDir, snapshot) {
  const anchor = options.reuseSession?.anchor;
  const reusedFromPart = options.reuseSession?.sourcePartIndex;
  const outcome = (reuse_outcome, ok = false, cancelled = false) => ({
    ok, action: "session_reuse", reuse_outcome, reused_from_part: reusedFromPart, cancelled
  });
  try {
    if (options.reuseSession?.disabled === true) return outcome("disabled");
    if (!anchor) return outcome("anchor_missing");
    if (anchor.contact_identity !== identityKey(snapshot.selected_customer)
      || String(anchor.wechat_account_id) !== String(snapshot.selected_customer?.wechatAccountId || snapshot.wechat_account_id)) return outcome("contact_changed");
    const age = Number(options.now?.() ?? Date.now()) - Number(anchor.anchored_at);
    if (!Number.isFinite(age) || age < 0 || age > 15_000) return outcome("anchor_expired");
    if (contactIdentityError(readContacts(options.contactsDir || baseDir), snapshot.selected_customer, undefined,
      { requireUniqueName: true })) return outcome("name_not_unique");
    if (!(await executionMayContinue(options))) return outcome("window_not_ready", false, true);
    saveState(baseDir, {
      ...snapshot,
      conversation_located: true, conversation_verified: true,
      conversation_title: snapshot.selected_customer.name,
      located_window_title: snapshot.selected_customer.name,
      window_pid: Number(anchor.pid), window_handle: String(anchor.hWnd), window_process_name: String(anchor.process_name),
      wechat_account_id: String(anchor.wechat_account_id),
      conversation_verification_mode: String(anchor.conversation_verification_mode),
      conversation_token: String(anchor.conversation_token), conversation_title_mode: String(anchor.conversation_title_mode),
      search_query: String(anchor.search_query), search_query_type: String(anchor.search_query_type),
      message_input_point: anchor.inputPoint,
      search_input_done: false, search_result_clicked: false,
      send_gate_status: "pending", send_gate_reason: "", real_send_armed: false, real_send_enabled: false,
      real_send_clicked: false, real_send_status: "not_sent", real_send_reason: "",
      post_send_verified: false, post_send_status: "not_checked", post_send_reason: "",
      message_bubble_verified: false, message_bubble_status: "not_checked", message_bubble_reason: "",
      blocked_reason: "", session_source: "reused_verified_conversation", reused_from_part: reusedFromPart
    });
    if (!(await executionMayContinue(options))) return outcome("window_not_ready", false, true);
    let observedSession;
    const sessionDriver = options.sessionDriver || verifyWechatCurrentConversationAsync;
    const session = await observeSendStage(options, "session_reuse_verify", () =>
      verifyRealSendSessionAsync(baseDir, async (...args) => {
        observedSession = await sessionDriver(...args);
        return observedSession;
      }));
    if (!(await executionMayContinue(options))) return outcome("window_not_ready", false, true);
    if (blockingWindow(session)) return { ...outcome("session_verify_failed"), safety_diagnostics: inputWindow(session) };
    if (!session?.ok) return outcome("session_verify_failed");
    const verified = loadState(baseDir);
    if (Number(verified.window_pid) !== Number(anchor.pid) || String(verified.window_handle) !== String(anchor.hWnd)) return outcome("window_changed");
    if (!String(anchor.conversation_token || "") || !String(observedSession?.conversationToken || "")
      || String(observedSession.conversationToken) !== String(anchor.conversation_token)
      || String(verified.conversation_token || "") !== String(anchor.conversation_token)) return outcome("conversation_token_changed");
    if (observedSession?.verificationMode !== anchor.conversation_verification_mode
      || verified.conversation_verification_mode !== anchor.conversation_verification_mode) return outcome("session_verify_failed");
    if (!(await executionMayContinue(options))) return outcome("window_not_ready", false, true);
    const inspector = options.windowInspector || ((ctx) => inspectForegroundWechatMainWindow(ctx, runPowerShellAsync));
    const inspected = await Promise.resolve(inspector({ expectedPid: anchor.pid, expectedHWnd: anchor.hWnd,
      minIdleMs: Math.max(1, Math.ceil(Number(options.now?.() ?? Date.now()) - Number(anchor.anchored_at))) }));
    if (!(await executionMayContinue(options))) return outcome("window_not_ready", false, true);
    if (blockingWindow(inspected)) return { ...outcome("window_not_ready"), safety_diagnostics: inputWindow(inspected) };
    if (inspected?.reason === "wechat_user_active") return outcome("user_input_detected");
    if (inspected?.reason === "wechat_window_identity_mismatch") return outcome("window_changed");
    if (inspected?.inspectionOnly !== true || !strictPreparedWechatWindow(inspected)) return outcome("window_not_ready");
    if (Number(inspected.pid) !== Number(anchor.pid) || String(inspected.hWnd) !== String(anchor.hWnd)) return outcome("window_changed");
    return outcome("reused", true);
  } catch { return outcome("window_not_ready"); }
}

async function executeVerifiedContactSendCore(options = {}) {
  const baseDir = options.baseDir || __dirname;
  const contactId = String(options.contactId || "").trim();
  const message = String(options.message || "").trim();
  if (options.authorized !== true) return withSendAttempted({ ok: false, action: "send", blocked_reason: "batch_authorization_missing", error: "已阻断：缺少本批用户授权" });
  if (!contactId || !message) return withSendAttempted({ ok: false, action: "send", blocked_reason: "contact_or_message_missing", error: "已阻断：联系人或文案缺失" });
  const stopped = await responseBlock(options, options.expectedPid, options.expectedHWnd);
  if (stopped) return stopped;

  if (String(options.visualMode || "") === "visual_render_v1") {
    const pid = Number(options.expectedPid);
    const hWnd = Number(options.expectedHWnd);
    const conversation = String(options.expectedConversation || "").trim();
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(hWnd) || hWnd <= 0 || !conversation) {
      return withSendAttempted({ ok: false, action: "send", blocked_reason: "visual_send_context_invalid", error: "视觉发送缺少微信窗口或会话信息" });
    }
    const requestedWindowIdleMs = Number(options.windowMinIdleMs);
    const windowMinIdleMs = Number.isFinite(requestedWindowIdleMs)
      ? Math.max(0, Math.min(60_000, Math.floor(requestedWindowIdleMs)))
      : 0;
    const visualPreflightStartedAt = Date.now();
    if (windowMinIdleMs > 0) {
      const waitForIdleWindow = typeof options.windowIdleWait === "function"
        ? options.windowIdleWait
        : (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs));
      await waitForIdleWindow(windowMinIdleMs);
    }
    const windowInspector = options.windowInspector || inspectForegroundWechatMainWindow;
    let inspectedWindow;
    try {
      inspectedWindow = await Promise.resolve(windowInspector({ expectedPid: pid, expectedHWnd: hWnd, minIdleMs: windowMinIdleMs }));
    } catch {
      inspectedWindow = { ok: false, reason: "wechat_window_inspection_failed" };
    }
    const inspectedIdentity = strictPreparedWechatWindow(inspectedWindow);
    if (!inspectedIdentity || inspectedIdentity.pid !== pid || inspectedIdentity.hWnd !== String(hWnd)) {
      const observedIdleMs = Number(inspectedWindow?.observedIdleMs ?? inspectedWindow?.observed_idle_ms);
      return withSendAttempted({
        ok: false,
        action: "send",
        blocked_reason: String(inspectedWindow?.reason || "wechat_window_not_ready"),
        error: "微信窗口已失焦或不再位于左上角，本次回复已安全取消",
        send_diagnostics: {
          phase: "preflight",
          required_idle_ms: windowMinIdleMs,
          ...(Number.isFinite(observedIdleMs) && observedIdleMs >= 0 ? { observed_idle_ms: Math.floor(observedIdleMs) } : {}),
          timings: { preflight_ms: Date.now() - visualPreflightStartedAt }
        }
      });
    }
    const inspectedInputTick = Number(inspectedWindow.inputTick);
    if (!Number.isInteger(inspectedInputTick) || inspectedInputTick < 0 || inspectedInputTick > 0xffffffff) {
      return withSendAttempted({
        ok: false,
        action: "send",
        blocked_reason: "wechat_input_lease_unavailable",
        error: "无法锁定检查后的键鼠输入状态，本次回复已安全取消"
      });
    }
    if (!(await executionMayContinue(options))) return withSendAttempted(cancelVerifiedContactSend(baseDir));
    if (typeof options.beforeDraft === "function") {
      let allowed = false;
      try {
        allowed = (await options.beforeDraft({ session: { ok: true, pid, hWnd, title: conversation, visualMode: "visual_render_v1" } })) === true;
      } catch {}
      if (!allowed) {
        return withSendAttempted({ ok: false, action: "send", blocked_reason: "incoming_message_changed", error: "对方最新消息或当前会话已变化，本次回复已取消" });
      }
    }
    const beforeVisualDraft = await responseBlock(options, pid, hWnd);
    if (beforeVisualDraft) return beforeVisualDraft;
    if (!(await executionMayContinue(options))) return withSendAttempted(cancelVerifiedContactSend(baseDir));
    const visualSender = options.visualSendDriver || require("./wechat_auto_reply_visual_send.dev.cjs").sendVisualAutoReply;
    let result;
    try {
      result = await observeSendStage(options, "visual_send", () => visualSender({
        pid,
        hWnd,
        conversation,
        conversationEvidence: String(options.expectedConversationEvidence || conversation),
        conversationAliases: Array.isArray(options.expectedConversationAliases) ? options.expectedConversationAliases : [conversation],
        exactConversationMatch: options.exactConversationMatch === true,
        senderConfirmedByRecords: options.senderConfirmedByRecords === true,
        incomingConfirmedByRecords: options.incomingConfirmedByRecords === true,
        recordedEarlierOutgoing: Array.isArray(options.recordedEarlierOutgoing) ? options.recordedEarlierOutgoing : [],
        messageDriven: options.messageDriven === true,
        incomingMessage: String(options.expectedIncomingMessage || ""),
        incomingMessageSignature: String(options.expectedIncomingMessageSignature || ""),
        incomingVerified: true,
        reply: message,
        expectedInputTick: inspectedInputTick,
        beforeSend: async () => {
          if (await responseBlock(options, pid, hWnd)) return false;
          if (!(await executionMayContinue(options))) return false;
          return typeof options.beforeSend === "function" ? await options.beforeSend() : true;
        },
        onTransition: options.onTransition
      }));
    } catch {
      // The visual sender owns the final click. If it throws, this caller cannot
      // prove whether the exception happened before or after that click, so the
      // outcome must stay unknown and must never enter the automatic retry path.
      return withSendAttempted({ ok: false, action: "send", blocked_reason: "visual_send_driver_exception", error: "视觉发送执行器异常，消息是否发出无法确认" }, null);
    }
    if (result?.ok !== true) {
      const reason = String(result?.reason || "visual_send_not_verified");
      const sendAttempted = result?.outcomeUnknown === true
        ? result?.send_attempted === true ? true : null
        : result?.send_attempted === false ? false : result?.send_attempted === true ? true : null;
      return withSendAttempted({
        ok: false,
        action: "send",
        blocked_reason: reason,
        error: result?.outcomeUnknown === true ? "已点击发送，但无法确认最终结果" : "视觉发送未完成",
        verification_mode: String(result?.verificationMode || ""),
        ...(new Set(["ocr_unresolved", "proven_different"]).has(String(result?.incoming_change_kind || ""))
          ? { incoming_change_kind: String(result.incoming_change_kind) }
          : {}),
        ...(typeof result?.composer_touched === "boolean" ? { composer_touched: result.composer_touched } : {}),
        ...(String(result?.draft_stage || "") ? { draft_stage: String(result.draft_stage) } : {}),
        send_diagnostics: result?.diagnostics || null
      }, sendAttempted);
    }
    return withSendAttempted({
      ok: true,
      action: "send",
      state: { real_send_status: "sent_verified" },
      verification_mode: String(result.verificationMode || ""),
      pid: Number(result.pid || pid),
      hWnd: String(result.hWnd || hWnd),
      ...(String(result?.draft_stage || "") ? { draft_stage: String(result.draft_stage) } : {}),
      send_diagnostics: result?.diagnostics || null
    }, true);
  }

  if (typeof options.runStep !== "function") return withSendAttempted({ ok: false, action: "send", blocked_reason: "contact_or_message_missing", error: "已阻断：执行器缺失" });

  const contactsArgs = options.contactsDir ? ["--contacts-dir", String(options.contactsDir)] : [];
  for (const [command, args] of [
    ["select-customer", ["--id", contactId, ...contactsArgs]],
    ["calibrate", []]
  ]) {
    if (!(await executionMayContinue(options))) return withSendAttempted(cancelVerifiedContactSend(baseDir));
    const result = await options.runStep(command, args);
    if (!(await executionMayContinue(options))) return withSendAttempted(cancelVerifiedContactSend(baseDir));
    if (!result?.ok) return withSendAttempted(result);
    if (command === "select-customer" && options.frozenContact) {
      const selected = result.state?.selected_customer;
      if (!selected || identityKey(selected) !== identityKey(options.frozenContact)) {
        setRealSendArm(baseDir, false);
        return withSendAttempted({ ok: false, action: command, blocked_reason: "contact_snapshot_changed", error: "已阻断：联系人身份与任务冻结快照不一致" });
      }
    }
  }

  let reusedSession = false;
  if (options.reuseSession) {
    let snapshot;
    const inspected = await observeSendStage(options, "session_reuse", async () => {
      try {
        snapshot = loadState(baseDir);
        return await inspectSessionReuse(options, baseDir, snapshot);
      } catch {
        return { ok: false, action: "session_reuse", reuse_outcome: "window_not_ready",
          reused_from_part: options.reuseSession.sourcePartIndex };
      }
    });
    if (inspected.ok) reusedSession = true;
    else {
      if (snapshot) {
        try { saveState(baseDir, snapshot); } catch { /* The original search path will still fail closed on bad state. */ }
      }
      if (inspected.cancelled) return withSendAttempted(cancelVerifiedContactSend(baseDir));
      if (blockingWindow(inspected)) return withSendAttempted({ ...inspected, blocked_reason: "wechat_foreground_obstructed" });
    }
  }
  let session = { ok: true };
  let freshSession = null;
  if (!reusedSession) {
    if (!(await executionMayContinue(options))) return withSendAttempted(cancelVerifiedContactSend(baseDir));
    const windowPreflight = options.windowPreflight || prepareWechatRpaWindowAsync;
    const requestedWindowIdleMs = Number(options.windowMinIdleMs);
    const windowMinIdleMs = Number.isFinite(requestedWindowIdleMs)
      ? Math.max(0, Math.min(60_000, Math.floor(requestedWindowIdleMs)))
      : 0;
    let preparedWindow;
    const handedAge = Date.now() - Number(options.preparedWindowAt);
    const handedWindow = windowMinIdleMs === 0 && Number.isFinite(handedAge) && handedAge >= 0
      && handedAge < HANDED_WINDOW_MS && strictPreparedWechatWindow(options.preparedWindow) ? options.preparedWindow : null;
    try {
      preparedWindow = handedWindow || await observeSendStage(options, "prepare_window", () => windowPreflight({
        minIdleMs: windowMinIdleMs,
        requireFocused: true
      }));
    } catch {
      preparedWindow = { ok: false, reason: WINDOW_PREFLIGHT_FAILED };
    }
    let preflightRecoveryAttempts = 0;
    while (["wechat_user_active", "wechat_external_input_detected"].includes(String(preparedWindow?.reason || ""))
      && !blockingWindow(preparedWindow) && windowMinIdleMs > 0
      && preflightRecoveryAttempts < IDLE_WINDOW_RECOVERY_ATTEMPTS) {
      preflightRecoveryAttempts += 1;
      const waitForIdleWindow = typeof options.windowIdleWait === "function"
        ? options.windowIdleWait
        : (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs));
      await waitForIdleWindow(windowMinIdleMs);
      if (!(await executionMayContinue(options))) return withSendAttempted(cancelVerifiedContactSend(baseDir));
      try {
        preparedWindow = await observeSendStage(options, "prepare_window", () => windowPreflight({
          minIdleMs: windowMinIdleMs,
          requireFocused: true
        }));
      } catch {
        preparedWindow = { ok: false, reason: WINDOW_PREFLIGHT_FAILED };
      }
    }
    const preparedIdentity = strictPreparedWechatWindow(preparedWindow);
    if (!preparedIdentity) {
      setRealSendArm(baseDir, false);
      return withSendAttempted({
        ok: false,
        action: "prepare-wechat-window",
        blocked_reason: String(preparedWindow?.reason || "wechat_window_not_ready"),
        error: wechatWindowBlockText(preparedWindow?.reason || "wechat_window_not_ready"),
        send_diagnostics: preflightDiagnostics(preparedWindow, "prepare_wechat_window", windowMinIdleMs, preflightRecoveryAttempts)
      });
    }
    if (!(await executionMayContinue(options))) return withSendAttempted(cancelVerifiedContactSend(baseDir));
    const exactWindowArgs = [
      "--expected-pid",
      String(preparedIdentity.pid),
      "--expected-hwnd",
      preparedIdentity.hWnd,
      "--min-idle-ms",
      "0"
    ];
    let searchWindowArgs = exactWindowArgs;
    let openedConversation = await options.runStep("click-search-result-dry-run", exactWindowArgs);
    // The handed window lost focus or changed before the search (a notification, a click elsewhere):
    // prepare it the usual way once and search again. Nothing was typed or clicked in the chat yet.
    if (handedWindow && openedConversation?.ok !== true && openedConversation?.send_attempted !== true
      && !blockingWindow(openedConversation)
      && ["wechat_window_not_foreground", "wechat_window_identity_mismatch"].includes(String(openedConversation?.blocked_reason || ""))
      && await executionMayContinue(options)) {
      discardSearchCapture(openedConversation);
      let refreshed;
      try {
        refreshed = await observeSendStage(options, "prepare_window", () => windowPreflight({ minIdleMs: windowMinIdleMs, requireFocused: true }));
      } catch {
        refreshed = { ok: false, reason: WINDOW_PREFLIGHT_FAILED };
      }
      const refreshedIdentity = strictPreparedWechatWindow(refreshed);
      if (!refreshedIdentity) {
        setRealSendArm(baseDir, false);
        return withSendAttempted({ ok: false, action: "prepare-wechat-window", blocked_reason: String(refreshed?.reason || "wechat_window_not_ready"),
          error: wechatWindowBlockText(refreshed?.reason || "wechat_window_not_ready"),
          send_diagnostics: preflightDiagnostics(refreshed, "prepare_wechat_window", windowMinIdleMs, 0) });
      }
      searchWindowArgs = ["--expected-pid", String(refreshedIdentity.pid), "--expected-hwnd", refreshedIdentity.hWnd, "--min-idle-ms", "0"];
      openedConversation = await options.runStep("click-search-result-dry-run", searchWindowArgs);
    }
    openedConversation = await visionRescueSearch(options, baseDir, openedConversation, searchWindowArgs);
    openedConversation = await visionRescueTitle(options, baseDir, openedConversation, searchWindowArgs);
    // Pause revokes future input, but cannot erase an already observed wrong landing.
    const misclick = (openedConversation?.blocked_reason || openedConversation?.state?.blocked_reason) === "wechat_search_network_lookup_misclick";
    if (!(await executionMayContinue(options)) && !misclick) {
      discardSearchCapture(openedConversation);
      discardTitleCapture(openedConversation?.diagnostics?.title_capture_file);
      return withSendAttempted(cancelVerifiedContactSend(baseDir));
    }
    if (!openedConversation?.ok) {
      return withSendAttempted({
        ...openedConversation,
        action: "click-search-result-dry-run",
        step_action: String(openedConversation?.action || "")
      });
    }

    if (!(await executionMayContinue(options))) return withSendAttempted(cancelVerifiedContactSend(baseDir));
    session = await observeSendStage(options, "verify_session", () => verifyRealSendSessionAsync(baseDir, options.sessionDriver || verifyWechatCurrentConversationAsync));
    if (!(await executionMayContinue(options))) return withSendAttempted(cancelVerifiedContactSend(baseDir));
    if (!session.ok) return withSendAttempted(session);
    // Only the touch path skips the second check; a reply (beforeDraft hook) keeps it.
    if (typeof options.beforeDraft !== "function") {
      freshSession = { ok: true, pid: Number(session.state?.window_pid), hWnd: String(session.state?.window_handle || ""), at: Date.now() };
    }
  }
  if (reusedSession && !(await executionMayContinue(options))) return withSendAttempted(cancelVerifiedContactSend(baseDir));
  if (options.image) {
    const state = loadState(baseDir);
    const blocked = await responseBlock(options, state.window_pid, state.window_handle);
    if (blocked) return blocked;
    const imageSender = options.imageSender || require("./wechat_image_send.dev.cjs").sendWechatImage;
    const imageOutcome = await observeSendStage(options, "image_send", () => imageSender({
      baseDir, attemptId: options.attemptId,
      image: options.image, onTransition: options.onTransition, isExecutionAllowed: options.isExecutionAllowed, signal: options.signal,
      checkWechatResponse: options.checkWechatResponse,
      onDiagnostic: options.onDiagnostic,
      context: { pid: state.window_pid, hWnd: state.window_handle, expectedConversation: state.selected_customer?.name,
        expectedConversationMode: state.conversation_verification_mode, expectedConversationToken: state.conversation_token, titleBand: state.vision_title_band,
        inputPoint: state.message_input_point, titleNearNames: state.title_near_names }
    }));
    return withSessionAnchor(imageOutcome, options, baseDir);
  }
  if (typeof options.beforeDraft === "function") {
    let allowed = false;
    try {
      allowed = (await options.beforeDraft({ session })) === true;
    } catch {}
    if (!allowed) {
      setRealSendArm(baseDir, false);
      return withSendAttempted({ ok: false, action: "send", blocked_reason: "incoming_message_changed", error: "已取消：对方最新消息或当前会话已变化" });
    }
  }
  // A long search or incoming-message check can outlive the first probe.
  // "input-message-dry-run" already pastes into the real conversation.
  if (options.checkWechatResponse) {
    const state = loadState(baseDir);
    const blocked = await responseBlock(options, state.window_pid, state.window_handle);
    if (blocked) return blocked;
  }
  let sendPointChecked = false;
  for (const [command, args] of [
    ["input-message-dry-run", ["--message", message, ...(options.requireVisibleSendPoint ? ["--require-visible-send-point"] : [])]],
    ["send", ["--dry-run", "--message", message]]
  ]) {
    if (!(await executionMayContinue(options))) return withSendAttempted(cancelVerifiedContactSend(baseDir));
    const result = await options.runStep(command, args);
    if (!(await executionMayContinue(options))) return withSendAttempted(cancelVerifiedContactSend(baseDir));
    if (!result?.ok) return withSendAttempted(result);
    if (command === "input-message-dry-run") sendPointChecked = result.send_point_checked === true;
  }
  if (!(await executionMayContinue(options))) return withSendAttempted(cancelVerifiedContactSend(baseDir));
  const armed = setRealSendArm(baseDir, true, options.contactsDir || baseDir);
  if (!(await executionMayContinue(options))) return withSendAttempted(cancelVerifiedContactSend(baseDir));
  if (!armed.ok) return withSendAttempted(armed, sendAttemptedFromState(armed.state));
  const textOutcome = await sendReal(baseDir, {
    checkWechatResponse: options.checkWechatResponse,
    beforeSend: options.beforeSend,
    isExecutionAllowed: options.isExecutionAllowed,
    signal: options.signal,
    allowRealSend: true,
    userConfirmed: true,
    message,
    attemptId: options.attemptId,
    expectedIncomingMessage: options.expectedIncomingMessage,
    expectedIncomingRuntimeId: options.expectedIncomingRuntimeId,
    onTransition: options.onTransition,
    onDiagnostic: options.onDiagnostic,
    freshSession
  }, options.sendDriver || clickWechatSendButtonAsync, options.sessionDriver || verifyWechatCurrentConversationAsync, options.bubbleVerifier || verifyWechatMessageBubbleAsync);
  return withSessionAnchor({ ...textOutcome, send_point_checked: sendPointChecked }, options, baseDir);
}

function personalWechatBindingValidity(result, expectedPid, expectedHWnd) {
  const pid = Number(result?.pid);
  const hWnd = String(result?.hWnd || "").trim();
  if (!Number.isFinite(pid) || pid <= 0 || !hWnd) return undefined;
  if (result?.processName && !["Weixin", "WeChat"].includes(result.processName)) return false;
  return pid === Number(expectedPid) && hWnd === String(expectedHWnd);
}

function samePersonalWechatWindow(result, expectedPid, expectedHWnd) {
  return result?.ok === true && personalWechatBindingValidity(result, expectedPid, expectedHWnd) === true;
}

async function executeVerifiedFileHelperSend(options = {}) {
  const message = String(options.message || "").trim();
  const expectedPid = Number(options.expectedPid);
  const expectedHWnd = String(options.sourceWindowHandle || "").trim();
  if (options.authorized !== true) {
    return withSendAttempted({ ok: false, action: "handoff", blocked_reason: "handoff_authorization_missing", error: "缺少本次人工提醒发送授权" });
  }
  if (!message) return withSendAttempted({ ok: false, action: "handoff", blocked_reason: "handoff_message_missing", error: "人工提醒内容为空" });
  if (!expectedPid || !expectedHWnd) {
    return withSendAttempted({ ok: false, action: "handoff", blocked_reason: "handoff_source_window_missing", error: "无法绑定原客户会话所在的微信窗口", binding_valid: false });
  }
  const stopped = await responseBlock(options, expectedPid, expectedHWnd);
  if (stopped) return stopped;

  const requestedWindowIdleMs = Number(options.windowMinIdleMs);
  const windowMinIdleMs = Number.isFinite(requestedWindowIdleMs)
    ? Math.max(0, Math.min(60_000, Math.floor(requestedWindowIdleMs)))
    : WECHAT_RPA_BACKGROUND_MIN_IDLE_MS;
  const windowPreflight = options.windowPreflight || prepareWechatRpaWindowAsync;
  let preparedWindow;
  try {
    preparedWindow = await Promise.resolve(windowPreflight({
      expectedPid,
      expectedHWnd,
      minIdleMs: windowMinIdleMs,
      requireFocused: true
    }));
  } catch {
    preparedWindow = { ok: false, reason: "wechat_window_preflight_failed" };
  }
  const preparedIdentity = strictPreparedWechatWindow(preparedWindow);
  const preparedBinding = personalWechatBindingValidity(preparedWindow, expectedPid, expectedHWnd);
  if (!preparedIdentity || preparedBinding !== true) {
    return withSendAttempted({
      ok: false,
      action: "handoff",
      blocked_reason: String(preparedWindow?.reason || "wechat_window_not_ready"),
      error: "微信窗口尚未满足后台安全操作条件，人工提醒未发送",
      binding_valid: preparedBinding
    });
  }

  const openConversation = options.openConversation || openWechatSearchResultAsync;
  const verifyConversation = options.verifyConversation || verifyWechatConversationTitleAsync;
  const inputDraft = options.inputDraft || inputWechatMessageDraftAsync;
  const sendDriver = options.sendDriver || clickWechatSendButtonAsync;
  const bubbleVerifier = options.bubbleVerifier || verifyWechatMessageBubbleAsync;
  const target = "文件传输助手";
  const query = target;

  const windowContext = { pid: expectedPid, hWnd: expectedHWnd };
  const opened = await Promise.resolve(openConversation(query, {
    ...windowContext,
    resultAutomationId: `search_item_function_${target}`
  }));
  if (!samePersonalWechatWindow(opened, expectedPid, expectedHWnd)) {
    const bindingValid = personalWechatBindingValidity(opened, expectedPid, expectedHWnd);
    return withSendAttempted({
      ok: false,
      action: "handoff",
      blocked_reason: bindingValid === false ? "handoff_source_window_changed" : "handoff_conversation_open_failed",
      error: "文件传输助手未在原客户会话对应的微信窗口中打开",
      binding_valid: bindingValid
    });
  }
  const session = await Promise.resolve(verifyConversation(target, windowContext));
  if (!samePersonalWechatWindow(session, expectedPid, expectedHWnd) || String(session.title || "").trim() !== target) {
    return withSendAttempted({ ok: false, action: "handoff", blocked_reason: "handoff_conversation_not_verified", error: "文件传输助手会话未通过独立校验", binding_valid: personalWechatBindingValidity(session, expectedPid, expectedHWnd) });
  }
  const beforeDraft = await responseBlock(options, expectedPid, expectedHWnd);
  if (beforeDraft) return beforeDraft;
  const draft = await Promise.resolve(inputDraft(message, windowContext));
  if (!draft?.ok || draft.draftVerified !== true || !draft.draftPoint) {
    return withSendAttempted({ ok: false, action: "handoff", blocked_reason: "handoff_draft_not_verified", error: "人工提醒未能精确写入输入框" });
  }
  const sessionBeforeSend = await Promise.resolve(verifyConversation(target, windowContext));
  if (!samePersonalWechatWindow(sessionBeforeSend, expectedPid, expectedHWnd) || String(sessionBeforeSend.title || "").trim() !== target) {
    return withSendAttempted({ ok: false, action: "handoff", blocked_reason: "handoff_conversation_changed", error: "发送前文件传输助手会话发生变化", binding_valid: personalWechatBindingValidity(sessionBeforeSend, expectedPid, expectedHWnd) });
  }
  const context = {
    pid: expectedPid,
    hWnd: expectedHWnd,
    inputPoint: draft.draftPoint,
    expectedConversation: target,
    expectedMessage: message
  };
  const before = await Promise.resolve(bubbleVerifier(message, { ...context, phase: "before" }));
  if (!hasMessageSnapshot(before)) {
    return withSendAttempted({ ok: false, action: "handoff", blocked_reason: "handoff_snapshot_unavailable", error: "无法读取人工提醒发送前快照" });
  }

  const blocked = await responseBlock(options, expectedPid, expectedHWnd);
  if (blocked) return blocked;
  let clicked;
  try {
    clicked = await Promise.resolve(sendDriver("{ENTER}", context));
  } catch {
    return withSendAttempted({ ok: false, action: "handoff", blocked_reason: "handoff_outcome_unknown", error: "人工提醒发送结果无法确认" }, null);
  }
  if (!clicked?.ok || clicked.conversationVerified !== true || clicked.draftVerified !== true) {
    if (clicked?.sendAttempted === false) {
      return withSendAttempted({ ok: false, action: "handoff", blocked_reason: clicked.reason || "handoff_send_not_attempted", error: "人工提醒尚未执行发送，可安全重试" });
    }
    return withSendAttempted({ ok: false, action: "handoff", blocked_reason: "handoff_outcome_unknown", error: "人工提醒发送结果无法确认" }, clicked?.sendAttempted === true ? true : null);
  }
  const verified = await Promise.resolve(bubbleVerifier(message, { ...context, phase: "after", beforeSnapshot: before.snapshot }));
  if (!isVerifiedNewMessage(verified, message, before.snapshot)) {
    return withSendAttempted({ ok: false, action: "handoff", blocked_reason: "handoff_outcome_unknown", error: "人工提醒发送后未通过新消息校验" }, true);
  }
  return withSendAttempted({ ok: true, action: "handoff", state: { real_send_status: "sent_verified" } }, true);
}

function failConversation(baseDir = __dirname) {
  const state = { ...loadState(baseDir), conversation_verified: false, send_gate_status: "blocked", send_gate_reason: "conversation_mismatch", real_send_armed: false, real_send_enabled: false, real_send_clicked: false, real_send_status: "blocked", real_send_reason: "conversation_mismatch", post_send_verified: false, post_send_status: "blocked", post_send_reason: "conversation_mismatch", message_bubble_verified: false, message_bubble_status: "blocked", message_bubble_reason: "conversation_mismatch", last_result: "blocked", blocked_reason: "conversation_mismatch" };
  saveState(baseDir, state);
  return output(false, "fail-conversation", state, { baseDir, blocked_reason: "conversation_mismatch" });
}

function verifyMessageBubble(baseDir = __dirname, verifier = verifyWechatMessageBubble) {
  const state = loadState(baseDir);
  const message = String(state.message_draft ?? "").trim();
  if (!state.real_send_clicked) return blockMessageBubble(baseDir, state, "real_send_not_clicked", "已阻断：尚未执行真实发送点击");
  if (!message) return blockMessageBubble(baseDir, state, "empty_message", "已阻断：待验证消息为空");
  if (state.message_bubble_snapshot_before === undefined || state.message_bubble_snapshot_before === null) {
    return persistOutcomeUnknown(baseDir, state, "message_snapshot_unavailable", true);
  }
  const verifyResult = verifier(message, { pid: state.window_pid, hWnd: state.window_handle, inputPoint: state.message_input_point, phase: "after", beforeSnapshot: state.message_bubble_snapshot_before });
  if (!isVerifiedNewMessage(verifyResult, message, state.message_bubble_snapshot_before)) return persistOutcomeUnknown(baseDir, state, "message_bubble_not_new_latest_exact", true);
  const draftConsumed = verifyResult.verificationMode === "draft_consumed";
  const nextState = { ...state, real_send_status: "sent_verified", real_send_attempts: state.real_send_attempt_key ? { ...(state.real_send_attempts ?? {}), [state.real_send_attempt_key]: "sent_verified" } : state.real_send_attempts, message_bubble_verified: !draftConsumed, message_bubble_status: draftConsumed ? "not_exposed" : "verified", message_bubble_reason: draftConsumed ? "uia_message_bubble_unavailable" : "", post_send_verified: true, post_send_status: draftConsumed ? "draft_consumed_verified" : "bubble_verified", post_send_reason: "", post_send_verification_mode: draftConsumed ? "draft_consumed" : "message_bubble", located_window_title: verifyResult.title ?? state.located_window_title, last_result: draftConsumed ? "sent_verified" : "message_bubble_verified", blocked_reason: "" };
  saveState(baseDir, nextState);
  return output(true, "verify-message-bubble", nextState, { baseDir });
}

module.exports = { executeVerifiedContactSend, visionRescueSearch, visionRescueTitle, confirmVisionTitle, executeVerifiedFileHelperSend, failConversation, refreshRealSendSession, sendReal, setRealSendArm, verifyMessageBubble, verifyRealSendSession, verifyRealSendSessionAsync };
