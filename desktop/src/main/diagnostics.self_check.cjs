const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const vm = require("node:vm");
const diagnosticsPath = require.resolve("./diagnostics.cjs");
const previousDiagnosticsModule = require.cache[diagnosticsPath];
const originalLoad = Module._load;
delete require.cache[diagnosticsPath];
try {
  Module._load = function isolatedDiagnosticLoad(request, parent, isMain) {
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (/[\\/]rpa[\\/]|[\\/][^\\/]*_cli\.cjs$/iu.test(resolved)) throw new Error("diagnostics_imported_rpa_or_cli");
    return originalLoad.call(this, request, parent, isMain);
  };
  assert.doesNotThrow(() => require("./diagnostics.cjs"), "preload diagnostics must load in isolation without any transitive RPA or CLI dependency");
} finally {
  Module._load = originalLoad;
  if (previousDiagnosticsModule) require.cache[diagnosticsPath] = previousDiagnosticsModule;
}
const { createDiagnosticLogger, sanitizeValue } = require("./diagnostics.cjs");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-diagnostics-"));
try {
  const sanitized = sanitizeValue({
    apiKey: "sk" + "-private-secret-value",
    message: "客户原话不应进入日志",
    contactName: "张三",
    code: "wechat_window_missing",
    count: 3
  }, { salt: "test" });
  const serialized = JSON.stringify(sanitized);
  assert.doesNotMatch(serialized, /private-secret|客户原话|张三/);
  assert.match(serialized, /wechat_window_missing/);
  assert.equal(sanitized.count, 3);
  const adversarialSanitized = sanitizeValue({
    reason: "prefix_sk_privateSecret123",
    task_id: "customer_private_job_123",
    contacts: { wxid_scott_private: true },
    status: "ready"
  }, { salt: "test" });
  const adversarialSerialized = JSON.stringify(adversarialSanitized);
  assert.doesNotMatch(adversarialSerialized, /privateSecret|customer_private_job|wxid_scott_private/iu);
  assert.equal(adversarialSanitized.status, "ready");

  const safeReceipt = {
    receipt_stage: "bubble_read",
    receipt_code: "receipt_unconfirmed",
    receipt_draft_read_stage: "empty",
    receipt_conversation_verified: true,
    receipt_draft_read_ok: true,
    receipt_draft_consumed: true,
    receipt_input_lease_valid: false,
    receipt_bubble_verified: false,
    receipt_verification_attempts: 4
  };
  assert.deepEqual(sanitizeValue({
    ...safeReceipt,
    conversation: "receipt-private-contact-canary",
    draft: "receipt-private-draft-canary",
    message: "receipt-private-message-canary"
  }), safeReceipt, "strict receipt metadata must survive unified logging without broad draft or conversation exemptions");
  assert.deepEqual(sanitizeValue({
    receipt_stage: "private-stage-canary",
    receipt_code: "private-code-canary",
    receipt_draft_read_stage: "private-draft-stage-canary",
    receipt_conversation_verified: "private-contact-canary",
    receipt_draft_read_ok: "true",
    receipt_draft_consumed: 1,
    receipt_input_lease_valid: {},
    receipt_bubble_verified: "false",
    receipt_verification_attempts: 5
  }), {}, "receipt fields must reject arbitrary strings and incorrectly typed or out-of-range values");

  const logger = createDiagnosticLogger({ rootDir: root, appInfo: { version: "0.2.0" } });
  logger.event("app", "window_closing");
  logger.environment({ launchMode: "test" });
  const successfulOperation = logger.begin("auto_reply", "healthy_scan", { pid: 11 });
  successfulOperation.end({ ok: true });
  const operation = logger.begin("auto_reply", "scan", { message: "敏感消息", pid: 12 });
  operation.end({ ok: false, blocked_reason: "visual_ocr_failed", diagnostics: { candidateCount: 2 }, ...safeReceipt });
  logger.event("renderer", "unresponsive", {}, {
    level: "warn",
    code: "renderer_unresponsive"
  });
  const unsafeError = new Error(
    "Cannot load C:\\Users\\Scott\\private\\clip.mp4 from "
      + "https://user:pass@example.invalid/page?token=sk_urlSecret123#private "
      + "with LTAI5TESTSECRET and sk_testSecret123"
  );
  unsafeError.code = "LTAI5CODESECRET";
  unsafeError.stack = [
    unsafeError.message,
    "    at render (C:\\Users\\Scott\\private\\worker.cjs:10:2)",
    "    at render (D:\\视频素材\\private\\worker.cjs:20:3)"
  ].join("\n");
  const unsafeDetails = {
    error: unsafeError,
    url: "https://user:pass@example.invalid/page?api_key=LTAI5URLSECRET&token=sk_urlSecret123#private",
    file_path: "D:\\客户资料\\secret.html",
    reason: "file:///C:/Users/Scott/Desktop/private.html",
    ["sk" + "_unsafeObjectKey123"]: true,
    客户资料: true
  };
  logger.event("renderer", "load_failed", unsafeDetails, {
    level: "error",
    code: "sk_topLevelSecret123"
  });
  logger.event("renderer", "load_failed", { ...unsafeDetails, count: 2 }, {
    level: "error",
    code: "sk_topLevelSecret123"
  });
  logger.event("renderer", "load_failed.started", {}, { level: "info" });
  logger.event("renderer", "load_failed", unsafeDetails, {
    level: "error",
    code: "sk_topLevelSecret123"
  });
  logger.event("renderer", "load_failed", unsafeDetails, {
    level: "error",
    code: "renderer_load_other"
  });
  logger.event("renderer", "responsive");
  logger.event("renderer", "load_failed", unsafeDetails, {
    level: "error",
    code: "renderer_load_other"
  });
  logger.event("system", "resource_pressure", {}, {
    level: "warning",
    code: "resource_pressure"
  });
  logger.event("dedupe_probe", "fault", { count: 1 }, {
    level: "error",
    code: "dedupe_fault"
  });
  logger.event("dedupe_probe", "heartbeat");
  logger.event("dedupe_probe", "fault", { count: 2 }, {
    level: "error",
    code: "dedupe_fault"
  });
  logger.event("dedupe_probe", "repair.finished");
  logger.event("dedupe_probe", "fault", { count: 3 }, {
    level: "error",
    code: "dedupe_fault"
  });
  logger.recover("dedupe_probe");
  logger.event("dedupe_probe", "fault", { count: 4 }, {
    level: "error",
    code: "dedupe_fault"
  });
  logger.event("cancel_probe", "fault", { count: 1 }, {
    level: "error",
    code: "cancel_fault"
  });
  const cancelledOperation = logger.begin("cancel_probe", "operation");
  cancelledOperation.end({ ok: false, cancelled: true, code: "user_cancelled" });
  logger.event("cancel_probe", "fault", { count: 2 }, {
    level: "error",
    code: "cancel_fault"
  });
  cancelledOperation.cancel({ reason: "user_cancelled" });
  const oversizedDetails = {
    status: "x".repeat(100_000),
    nested: Array.from({ length: 40 }, (_, index) => ({
      index,
      values: Array.from({ length: 40 }, (__, childIndex) => ({ index: childIndex }))
    }))
  };
  logger.event("budget_probe", "oversized", oversizedDetails, {
    level: "error",
    code: "oversized_details"
  });
  logger.event("job_probe", "job_terminal", {}, {
    level: "error",
    code: "render_failed",
    dedupeKey: "task_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  });
  logger.event("job_probe", "job_terminal", {}, {
    level: "error",
    code: "render_failed",
    dedupeKey: "task_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  });
  logger.event("job_probe", "job_terminal", {}, {
    level: "error",
    code: "render_failed",
    dedupeKey: "task_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  });
  const hostileDetails = {};
  Object.defineProperty(hostileDetails, "status", {
    enumerable: true,
    get() {
      throw new Error("getter boom");
    }
  });
  assert.doesNotThrow(() => logger.event("failsafe_probe", "getter", hostileDetails, {
    level: "error",
    code: "getter_failed"
  }));
  const rows = logger.readRecent(30);
  assert.equal(rows.length, 17);
  const failedRow = rows.find((row) => row.code === "visual_ocr_failed");
  assert.deepEqual(Object.fromEntries(Object.keys(safeReceipt).map((key) => [key, failedRow?.details?.[key]])), safeReceipt, "unified persisted errors must retain the complete typed receipt for ZIP export");
  assert.equal(Boolean(failedRow?.trace_id), true);
  assert.equal(rows.some((row) => row.event === "window_closing"), false);
  assert.equal(rows.some((row) => row.event === "environment.snapshot"), false);
  assert.equal(logger.status().data.environment.platform, process.platform);
  assert.equal(logger.status().data.environment.launchMode.present, true);
  assert.equal(rows.some((row) => row.event === "healthy_scan.finished"), false);
  assert.equal(rows.some((row) => row.code === "renderer_unresponsive"), true);
  assert.equal(rows.some((row) => row.code === "unknown_error"), true);
  assert.equal(rows.some((row) => row.level === "warn" && row.code === "resource_pressure"), true);
  assert.deepEqual(
    rows.map((row) => row.seq).sort((left, right) => left - right),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17],
    "suppressed diagnostics must not create sequence gaps"
  );
  assert.equal(rows.filter((row) => row.code === "cancel_fault").length, 2);
  assert.equal(rows.filter((row) => row.code === "render_failed").length, 2);
  assert.equal(rows.some((row) => row.code === "user_cancelled"), false);
  assert.equal(rows.filter((row) => row.code === "recovered").length, 2);
  const boundedRow = rows.find((row) => row.code === "oversized_details");
  assert.equal(Buffer.byteLength(JSON.stringify(boundedRow?.details), "utf8") <= 4 * 1024, true);
  assert.equal(boundedRow?.details?.status?.truncated, true);
  assert.equal(rows.find((row) => row.code === "getter_failed")?.details?.status, "[UNREADABLE]");
  const rawLog = fs.readFileSync(logger.logFile, "utf8");
  assert.doesNotMatch(rawLog, /敏感消息|Scott|private|视频素材|客户资料|clip\.mp4|worker\.cjs|unsafeObjectKey/iu);
  assert.doesNotMatch(rawLog, /https?:\/\/|file:\/\/|LTAI|sk_|sk-|ak-/iu);
  assert.doesNotMatch(rawLog, /Cannot load/iu);
  const protectedError = rows.find((row) => row.code === "unknown_error")?.details?.error;
  assert.equal(protectedError?.name, "error");
  assert.equal(typeof protectedError?.message_ref, "string");
  assert.equal("message" in protectedError, false);
  assert.equal("stack" in protectedError, false);
  assert.equal(logger.status().data.recentErrorCount, 13);

  const invalidClockRoot = path.join(root, "invalid-clock");
  const invalidClockLogger = createDiagnosticLogger({
    rootDir: invalidClockRoot,
    clock: () => new Date(Number.NaN)
  });
  assert.doesNotThrow(() => invalidClockLogger.event("failsafe_probe", "invalid_clock", {}, {
    level: "error",
    code: "invalid_clock"
  }));
  assert.equal(invalidClockLogger.readRecent(10).length, 0);
  const traceLogger = createDiagnosticLogger({ rootDir: path.join(root, "send-trace") });
  const tracedOperation = traceLogger.begin("active_touch", "contact_send", { action: "send" }, { trace: true });
  const preSendEnvelope = require("../shared/wechat-send-diagnostics.cjs").summarizeSendResult({
    ok: false,
    action: "send",
    send_attempted: false,
    proofDiagnostics: { input_read_reason: "input_draft_read_failed" }
  }, { stage: "before_send_snapshot" });
  assert.deepEqual(preSendEnvelope, {
    action: "send",
    reason: "input_draft_read_failed",
    input_read_reason: "input_draft_read_failed",
    ok: false,
    send_attempted: false,
    outcome: "not_attempted",
    side_effect: "none",
    retryability: "safe_retry",
    failure_stage: "before_send_snapshot"
  });
  traceLogger.event("active_touch", "send_stage", { stage: "after_send_confirmation", is_new: false,
    input_empty: true, input_read_reason: "empty", message: "trace-private-text" }, { trace: true, traceId: tracedOperation.traceId });
  tracedOperation.end({ ok: false, reason: "message_bubble_not_new_latest_exact", send_attempted: null });
  const traceRows = traceLogger.readRecent(10).reverse();
  assert.equal(traceRows.length, 3, "Explicit operation traces must retain start, observations and result in the exported log");
  assert.equal(traceRows.every((entry) => entry.trace_id === tracedOperation.traceId), true);
  assert.equal(traceRows[1].details.is_new, false);
  assert.equal(traceRows[1].details.input_empty, true);
  assert.equal(traceRows[2].details.send_attempted, null);
  const report = require("../shared/cloud-report.cjs").reportEntry(traceRows[1], { installId: "12345678-1234-1234-1234-123456789012" });
  assert.equal(report.details.is_new, false, "Technical confirmation evidence must survive the cloud allowlist");
  assert.equal(report.details.input_empty, true);
  assert.equal(report.details.stage, "after_send_confirmation");
  assert.doesNotMatch(JSON.stringify(traceRows), /trace-private-text/);
  const windowDetail = require("../shared/wechat-send-diagnostics.cjs").summarizeSendResult({ ok: false, reason: "powershell_timeout",
    diagnostics: { window_stage: "recover", window_class_code: "mmui::MainWindow", window_compile_ms: 200,
      window_candidate_count: 2, window_recovery_candidate_count: 1, window_recovery_main_count: 0,
      window_recovery_attempted: true, window_recovery_succeeded: false,
      window_recover_ms: 300, window_total_ms: 20001, window_obstacle_kind: "moments", window_obstacle_width: 974,
      window_obstacle_height: 998, title: "private-chat-title", stderr: "private-error-text" } });
  traceLogger.event("active_touch", "send_stage", windowDetail, { trace: true, level: "warn" });
  const windowEntry = traceLogger.readRecent(1)[0];
  const windowReport = require("../shared/cloud-report.cjs").reportEntry(windowEntry, { installId: "12345678-1234-1234-1234-123456789012" });
  assert.equal(windowReport.details.window_stage, "recover");
  assert.equal(windowReport.details.window_class_code, "mmui::MainWindow");
  assert.equal(windowReport.details.window_compile_ms, 200);
  assert.equal(windowReport.details.window_candidate_count, 2);
  assert.equal(windowReport.details.window_recovery_candidate_count, 1);
  assert.equal(windowReport.details.window_recovery_main_count, 0);
  assert.equal(windowReport.details.window_recovery_attempted, true);
  assert.equal(windowReport.details.window_recovery_succeeded, false);
  assert.equal(windowReport.details.window_recover_ms, 300);
  assert.equal(windowReport.details.window_obstacle_kind, "moments", "The popup standing in for the main window is named by kind, never caption");
  assert.equal(windowReport.details.window_obstacle_width, 974);
  assert.doesNotMatch(JSON.stringify(windowReport), /private-chat-title|private-error-text/);
  for (const [version, expected] of [["4.1.15.13", "4.1.15.13"], ["C:\\Weixin\\Weixin.exe", undefined], ["Weixin 4.1", undefined]]) {
    const detail = require("../shared/wechat-send-diagnostics.cjs").summarizeSendResult({ ok: false, reason: "powershell_timeout",
      diagnostics: { window_wechat_version: version } });
    traceLogger.event("active_touch", "send_stage", detail, { trace: true });
    const entry = traceLogger.readRecent(1)[0];
    assert.equal(entry.details.window_wechat_version, expected);
    const cloud = require("../shared/cloud-report.cjs").reportEntry(entry,
      { installId: "12345678-1234-1234-1234-123456789012" });
    assert.equal(cloud.details.window_wechat_version, expected);
  }
  const mainSource = fs.readFileSync(path.join(__dirname, "main.cjs"), "utf8").replace(/\r\n/gu, "\n");
  assert.match(mainSource, /event\("app", "window_closing",[\s\S]{0,160}trace: true/u);
  assert.match(mainSource, /event\("app", "quit_requested",[\s\S]{0,160}trace: true/u);
  for (const name of ["window_closing", "quit_requested"]) {
    const block = mainSource.slice(mainSource.indexOf(`event("app", "${name}"`) - 150,
      mainSource.indexOf(`event("app", "${name}"`) + 180);
    assert.doesNotMatch(block, /workflowController\?\.status(?:\?\.)?\(/u, "shutdown logging must use the side-effect-free snapshot");
  }
  const quitHandler = mainSource.indexOf('app.on("before-quit"');
  const quitGuard = mainSource.indexOf("if (quitCleanupStarted) return;", quitHandler);
  const quitLog = mainSource.indexOf('event("app", "quit_requested"', quitHandler);
  assert.ok(quitHandler >= 0 && quitGuard > quitHandler && quitLog > quitGuard,
    "quit_requested must be logged only after the re-entry guard");
  const closeStart = mainSource.indexOf('mainWindow.on("close", () => {');
  const closeEnd = mainSource.indexOf('mainWindow.on("blur"', closeStart);
  assert.ok(closeStart >= 0 && closeEnd > closeStart);
  let closeHandler, closePaused = 0;
  vm.runInNewContext(mainSource.slice(closeStart, closeEnd), {
    mainWindow: { on: (name, handler) => { if (name === "close") closeHandler = handler; } },
    workflowController: { controlSnapshot: () => ({ phase: "listening", enabled: true }) },
    diagnostics: () => ({ event: () => { throw new Error("logger_down"); } }),
    keywordAcquisitionRegistration: undefined, socialAccountsRegistration: undefined, socialPublishRegistration: undefined, socialAcquisitionRegistration: undefined, geoWorkbenchRegistration: undefined, socialNurtureRegistration: undefined, phoneMatrixRegistration: undefined,
    autoReplyController: { pause: () => { closePaused += 1; } },
    touchTaskController: { pause: () => { closePaused += 1; } },
    momentsCampaignController: { pauseForAppClose: () => { closePaused += 1; } },
    disarmRealSend: () => { closePaused += 1; },
    developmentEdition: false
  });
  assert.ok(mainSource.slice(closeStart, closeEnd).includes("geoWorkbenchRegistration?.dispose()"), "closing the window stops any GEO publish in flight");
  assert.doesNotThrow(closeHandler, "closing must continue when diagnostics throws");
  assert.equal(closePaused, 4);
  const quitEnd = mainSource.indexOf("\n  });\n}", quitHandler);
  assert.ok(quitEnd > quitHandler);
  let beforeQuitHandler, quitStopped = 0;
  const disposedWorkers = [];
  vm.runInNewContext(mainSource.slice(quitHandler, quitEnd + "\n  });".length), {
    app: { on: (name, handler) => { if (name === "before-quit") beforeQuitHandler = handler; }, quit() {} },
    quitCleanupComplete: false, quitCleanupStarted: false,
    workflowController: { controlSnapshot: () => ({ phase: "paused", enabled: false }), dispose: async () => undefined },
    diagnostics: () => ({ event: () => { throw new Error("logger_down"); } }),
    cloudMaintenance: { stop: () => { quitStopped += 1; }, installOnExit: async () => undefined },
    feedbackController: { stop: () => { quitStopped += 1; } },
    feedbackAdmin: { stop: () => { quitStopped += 1; } },
    failureCapsules: { stop: () => { quitStopped += 1; } },
    keywordAcquisitionRegistration: undefined, socialAccountsRegistration: undefined, socialPublishRegistration: undefined, socialAcquisitionRegistration: undefined, geoWorkbenchRegistration: undefined, socialNurtureRegistration: undefined, phoneMatrixRegistration: undefined, businessWorkbenchRegistration: undefined, digitalHumanRegistration: undefined,
    productVideoRegistration: undefined, productDetailController: undefined,
    contentEngineController: undefined, momentsPublishController: undefined,
    providerGatewayClient: undefined, eventLoopWatchdog: undefined,
    wechatDbWorker: { dispose: () => { disposedWorkers.push("report"); } },
    wechatActionDbWorker: { dispose: () => { disposedWorkers.push("action"); } },
    productDetailIpcRegistration: undefined,
    productDetailDownloadRegistration: undefined, contentEngineIpcRegistration: undefined,
    momentsCampaignController: undefined, setTimeout: () => undefined
  });
  let quitPrevented = false;
  assert.doesNotThrow(() => beforeQuitHandler({ preventDefault: () => { quitPrevented = true; } }),
    "quitting must continue when diagnostics throws");
  assert.equal(quitPrevented, true);
  assert.equal(quitStopped, 4);
  assert.deepEqual(disposedWorkers.sort(), ["action", "report"]);
  assert.match(fs.readFileSync(path.join(__dirname, "diagnostics.cjs"), "utf8"), /const MAX_ARCHIVES = 19;/u,
    "default retention must keep nineteen archived logs");
  const retentionRoot = path.join(root, "retention");
  const retained = createDiagnosticLogger({ rootDir: retentionRoot, maxBytes: 1, maxArchives: 19 });
  for (let index = 0; index < 25; index += 1) retained.event("app", "rotation_probe", { count: index }, { trace: true });
  const retainedFiles = fs.readdirSync(path.join(retentionRoot, "logs")).filter((name) => /^diagnostics\.jsonl(?:\.\d+)?$/u.test(name));
  assert.equal(retainedFiles.length, 20, "the active log plus nineteen archives must remain");
  assert.ok(retainedFiles.includes("diagnostics.jsonl.19"));
  assert.equal(retainedFiles.some((name) => fs.readFileSync(path.join(retentionRoot, "logs", name), "utf8").includes('"seq":1,')), false,
    "the oldest rotated event must be discarded");
  const { summarizeSendResult } = require("../shared/wechat-send-diagnostics.cjs");
  const inputSafety = {
    input_phase: "click_search_result",
    expected_input_tick: 3482965800,
    current_input_tick: 3482965891,
    required_idle_ms: 15000,
    observed_idle_ms: 123,
    expected_hWnd: 22,
    foreground_hWnd: 22,
    foreground_process: "media_container", foreground_class: "MockOverlay", foreground_external: true, search_mode: "keyboard"
  };
  const { input_phase: inputPhase, ...inputNumbers } = inputSafety;
  const blockedInput = summarizeSendResult({
    ok: false, reason: "wechat_external_input_detected", send_attempted: false,
    safety_diagnostics: {
      phase: inputPhase, ...inputNumbers,
      foreground_title: "private-title-canary", hit_process: "wxid_private", searchQuery: "private-search-canary", text: "private-ocr-canary",
      key: "private-key-canary", path: "C:\\private\\canary", x: 110, y: 210,
      raw: { text: "private-raw-canary" }
    }
  });
  assert.deepEqual(Object.fromEntries(Object.keys(inputSafety).map((key) => [key, blockedInput[key]])), inputSafety,
    "workflow send summaries must retain only typed input phase, tick, idle and window observations");
  {
    // 枚举类字段（布局、来源、分类、工作流、占用者）原样保留；同名字段里出现中文、路径、密钥照样打码。
    const kept = sanitizeValue({ popup_layout: "sectioned", capture_source: "hook", first_class: "chat", classification: "chat_window", workflow: "touch", coordinator_owner: "workflow:touch" });
    assert.deepEqual(kept, { popup_layout: "sectioned", capture_source: "hook", first_class: "chat", classification: "chat_window", workflow: "touch", coordinator_owner: "workflow:touch" });
    const hidden = sanitizeValue({ capture_source: String.raw`C:\Users\someone\a.png`, classification: "张总的会话",
      // Only the named fields are opened: other *_owner / *_source / *_class names stay hashed even for plain ASCII.
      window_owner: "wxid_abc123", data_source: "johnsmith", query_class: "latin", source: "lead" });
    for (const key of Object.keys(hidden)) assert.equal(typeof hidden[key], "object", key + " must stay hashed");
  }
  assert.equal(blockedInput.outcome, "not_attempted");
  assert.equal(blockedInput.retryability, "safe_retry");
  assert.equal(blockedInput.safety_diagnostics, undefined);
  assert.equal(blockedInput.x, undefined);
  assert.equal(blockedInput.y, undefined);
  assert.doesNotMatch(JSON.stringify(blockedInput), /private-/u);
  traceLogger.event("active_touch", "workflow_contact_send.failed", blockedInput, { level: "warn" });
  const inputEntry = traceLogger.readRecent(1)[0];
  assert.deepEqual(Object.fromEntries(Object.keys(inputSafety).map((key) => [key, inputEntry.details[key]])), inputSafety,
    "existing diagnostic persistence must preserve the input observations without a separate collection path");
  const inputReport = require("../shared/cloud-report.cjs").reportEntry(inputEntry, { installId: "12345678-1234-1234-1234-123456789012" });
  assert.deepEqual(Object.fromEntries(Object.keys(inputSafety).map((key) => [key, inputReport.details[key]])), inputSafety,
    "the existing feedback report must preserve safe input metadata, including uint32 ticks larger than a day");
  assert.doesNotMatch(JSON.stringify(inputReport), /private-/u);
  const unsafeInput = summarizeSendResult({
    ok: false, send_attempted: null, send_result: "outcome_unknown",
    safety_diagnostics: {
      phase: "private-phase-canary", expected_input_tick: "3482965800", current_input_tick: -1,
      required_idle_ms: null, observed_idle_ms: Number.NaN,
      expected_hWnd: {}, foreground_hWnd: Number.MAX_SAFE_INTEGER + 1
    }
  });
  for (const key of Object.keys(inputSafety)) assert.equal(unsafeInput[key], undefined);
  assert.equal(unsafeInput.outcome, "outcome_unknown");
  assert.equal(unsafeInput.side_effect, "possible");
  assert.equal(unsafeInput.retryability, "manual_review");
  const unsafeInputReport = require("../shared/cloud-report.cjs").reportEntry({
    ...inputEntry, details: { input_phase: "private-phase-canary", expected_input_tick: "3482965800",
      current_input_tick: -1, required_idle_ms: null, observed_idle_ms: Number.NaN,
      expected_hWnd: {}, foreground_hWnd: Number.MAX_SAFE_INTEGER + 1 }
  }, { installId: "12345678-1234-1234-1234-123456789012" });
  for (const key of Object.keys(inputSafety)) assert.equal(unsafeInputReport.details[key], undefined);
  const parentLogger = createDiagnosticLogger({ rootDir: path.join(root, "parent-trace") });
  parentLogger.event("wechat_adapter", "executor", { parent_trace_code: "not-a-trace", outcome: "not_attempted", side_effect: "none", retryability: "safe_retry", failure_stage: "before_send_snapshot" }, { level: "warn", code: "input_draft_read_failed" });
  const parentEntry = parentLogger.readRecent(1)[0];
  assert.equal(parentEntry.parent_trace_id, undefined, "invalid parent trace identifiers must not enter diagnostics");
  const validParent = parentLogger.event("wechat_adapter", "executor_child", { parent_trace_id: tracedOperation.traceId, outcome: "not_attempted", side_effect: "none", retryability: "safe_retry", failure_stage: "before_send_snapshot" }, { level: "warn", code: "input_draft_read_failed" });
  assert.equal(validParent.parent_trace_id, tracedOperation.traceId);
  const validParentReport = require("../shared/cloud-report.cjs").reportEntry(validParent, { installId: "12345678-1234-1234-1234-123456789012" });
  assert.equal(validParentReport.details.parent_trace_id, tracedOperation.traceId);
  assert.equal(validParentReport.details.outcome, "not_attempted");
  assert.equal(validParentReport.details.side_effect, "none");
  assert.equal(validParentReport.details.retryability, "safe_retry");
  assert.equal(validParentReport.details.failure_stage, "before_send_snapshot");

  traceLogger.event("app", "main_thread_lag", { lag_ms: 1542, extra_ignored: "canary" }, { level: "warn", code: "main_thread_lag", trace: true });
  const lagEntry = traceLogger.readRecent(1)[0];
  const lagReport = require("../shared/cloud-report.cjs").reportEntry(lagEntry, { installId: "12345678-1234-1234-1234-123456789012" });
  assert.equal(lagReport.details.lag_ms, 1542, "main_thread_lag cloud reports must preserve lag_ms");
  assert.equal(lagReport.details.extra_ignored, undefined);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log("diagnostics self-check passed");
