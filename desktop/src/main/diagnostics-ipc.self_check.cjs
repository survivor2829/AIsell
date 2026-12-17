const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const JSZip = require("jszip");

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function createLogger(logsDir) {
  return {
    logsDir,
    begin: () => ({
      end: () => undefined,
      fail: () => undefined
    }),
    status: () => ({
      ok: true,
      data: {
        runId: "diagnostics-export-self-check",
        logDirectory: logsDir,
        logFile: path.join(logsDir, "diagnostics.jsonl"),
        currentBytes: fs.statSync(path.join(logsDir, "diagnostics.jsonl")).size,
        recentCount: 2,
        recentErrorCount: 2,
        writesFailed: 0,
        latest: [],
        latestErrors: []
      }
    })
  };
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-diagnostics-export-"));
  const logsDir = path.join(root, "logs");
  const autoReplyDir = path.join(root, "auto_reply_runtime");
  const destination = path.join(root, "diagnostics.zip");
  const logger = createLogger(logsDir);
  const current = Buffer.from('{"event":"current"}\n' + JSON.stringify({
    ts: "2026-09-23T01:00:00.000Z", run_id: "12345678-1234-1234-1234-123456789012", seq: 3,
    event: "send_stage", details: { window_wechat_version: "4.1.15.13", wechat_version: { present: false } }
  }) + "\n", "utf8");
  const archived = Buffer.from('{"event":"archived"}\n' + JSON.stringify({
    ts: "2026-09-22T01:00:00.000Z", run_id: "12345678-1234-1234-1234-123456789012", seq: 2,
    event: "contact_sync", details: { wechat_version: "4.1.13.65" }
  }) + "\n", "utf8");
  const autoReplyCurrent = Buffer.from([
    JSON.stringify({
      v: 1,
      ts: "2026-09-01T02:23:10.000Z",
      run_id: "0123456789abcdef",
      seq: 7,
      event: "reply_decision",
      status: "running",
      phase: "generate",
      code: "reply_ready",
      trace_id: "0123456789abcdef01234567",
      action: "answer",
      reason_code: "general_guidance",
      duration_ms: 1234,
      customer_name: "private-contact-canary",
      message: "private-message-canary",
      expert_rules: "private-expert-rules-canary",
      business_knowledge: "private-business-knowledge-canary",
      api_key: "sk-private-key-canary",
      receipt_stage: "private-stage-canary",
      receipt_code: "private-code-canary",
      receipt_draft_read_stage: "private-read-stage-canary",
      receipt_conversation_verified: "private-contact-canary",
      receipt_draft_read_ok: "true",
      receipt_verification_attempts: 5
    }),
    JSON.stringify({
      v: 1,
      ts: "2026-09-01T02:23:11.000Z",
      run_id: "fedcba9876543210",
      seq: 8,
      event: "reply_send_finished",
      status: "running",
      phase: "send",
      code: "sent_verified",
      trace_id: "0123456789abcdef01234567",
      action: "answer",
      reason_code: "general_guidance",
      duration_ms: 4321,
      delivery_attempt: 1,
      send_attempted: true,
      send_result: "sent_verified",
      receipt_stage: "bubble_read",
      receipt_code: "bubble_verified",
      receipt_draft_read_stage: "empty",
      receipt_conversation_verified: true,
      receipt_draft_read_ok: true,
      receipt_draft_consumed: true,
      receipt_input_lease_valid: false,
      receipt_bubble_verified: true,
      receipt_verification_attempts: 2
    }),
    JSON.stringify({
      ts: "2026-09-01T02:23:12.000Z",
      event: "客户原文不应进入事件字段",
      code: "sk-private-key-canary",
      phase: "C:/Users/Scott/private",
      trace_id: "private-contact-canary"
    }),
    "{invalid-tail"
  ].join("\n") + "\n", "utf8");
  const autoReplyArchived = Buffer.from(`${JSON.stringify({
    v: 1,
    ts: "2026-08-31T02:23:09.000Z",
    run_id: "1123456789abcdef",
    seq: 6,
    event: "reply_candidate_detected",
    status: "running",
    phase: "candidate",
    code: "candidate_accepted",
    trace_id: "1123456789abcdef01234567"
  })}\n`, "utf8");
  const passportEvent = Buffer.from('{"v":1,"stage":"search","status":"failed","result_code":"search-r014"}\n', "utf8");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(autoReplyDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, "diagnostics.jsonl"), current);
  fs.writeFileSync(path.join(logsDir, "diagnostics.jsonl.1"), archived);
  fs.writeFileSync(path.join(logsDir, "unrelated.txt"), "must not be exported");
  fs.writeFileSync(path.join(autoReplyDir, "auto-reply-diagnostics.jsonl"), autoReplyCurrent);
  fs.writeFileSync(path.join(autoReplyDir, "auto-reply-diagnostics.jsonl.1"), autoReplyArchived);
  fs.writeFileSync(path.join(autoReplyDir, "auto-reply-diagnostics.jsonl.old"), "must not be exported");
  fs.writeFileSync(path.join(autoReplyDir, "conversation-state.json"), "customer-message-must-not-be-exported");
  fs.writeFileSync(path.join(root, "auto-reply-diagnostics.jsonl"), "outside-runtime-must-not-be-exported");
  const passportDir = path.join(root, "task-passports", "active_touch", "touch-1");
  fs.mkdirSync(passportDir, { recursive: true });
  fs.writeFileSync(path.join(passportDir, "events.jsonl"), passportEvent);

  let spawnCalls = 0;
  let saveDefaultPath = "";
  const ipcHandlers = new Map();
  const electron = {
    app: {
      getAppPath: () => root,
      getPath: () => root,
      getVersion: () => "1.1.54"
    },
    dialog: {
      showSaveDialog: async (settings) => { saveDefaultPath = settings.defaultPath; return { canceled: false, filePath: destination }; }
    },
    ipcMain: { handle: (channel, handler) => ipcHandlers.set(channel, handler) },
    shell: { openPath: async () => "" }
  };
  const childProcess = {
    spawn: () => {
      spawnCalls += 1;
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      process.nextTick(() => {
        child.stderr.emit("data", Buffer.from("Compress-Archive unavailable", "utf8"));
        child.emit("close", 1);
      });
      return child;
    }
  };
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === "electron") return electron;
    if (request === "node:child_process") return childProcess;
    if (request === "./diagnostics.cjs") return { ...originalLoad.call(this, request, parent, isMain), diagnostics: () => logger };
    return originalLoad.call(this, request, parent, isMain);
  };

  const modulePath = require.resolve("./diagnostics-ipc.cjs");
  delete require.cache[modulePath];
  let exportBundle;
  let registerDiagnosticsIpc;
  let createRendererErrorReporter;
  try {
    ({ createRendererErrorReporter, exportBundle, registerDiagnosticsIpc } = require(modulePath));
  } finally {
    Module._load = originalLoad;
    delete require.cache[modulePath];
  }

  try {
    assert.doesNotThrow(
      () => registerDiagnosticsIpc(),
      "registerDiagnosticsIpc must remain compatible with callers that pass no options"
    );
    registerDiagnosticsIpc({ autoReplyDir });
    const statusResult = ipcHandlers.get("diagnostics:status")();
    assert.equal(statusResult.ok, true);
    assert.deepEqual(statusResult.data.autoReplyLatest, [
      {
        ts: "2026-09-01T02:23:11.000Z",
        event: "reply_send_finished",
        status: "running",
        phase: "send",
        code: "sent_verified",
        trace_id: "0123456789abcdef01234567",
        action: "answer",
        reason_code: "general_guidance",
        duration_ms: 4321,
        delivery_attempt: 1,
        send_attempted: true,
        send_result: "sent_verified",
        receipt_stage: "bubble_read",
        receipt_code: "bubble_verified",
        receipt_draft_read_stage: "empty",
        receipt_conversation_verified: true,
        receipt_draft_read_ok: true,
        receipt_draft_consumed: true,
        receipt_input_lease_valid: false,
        receipt_bubble_verified: true,
        receipt_verification_attempts: 2
      },
      {
        ts: "2026-09-01T02:23:10.000Z",
        event: "reply_decision",
        status: "running",
        phase: "generate",
        code: "reply_ready",
        trace_id: "0123456789abcdef01234567",
        action: "answer",
        reason_code: "general_guidance",
        duration_ms: 1234
      },
      {
        ts: "2026-08-31T02:23:09.000Z",
        event: "reply_candidate_detected",
        status: "running",
        phase: "candidate",
        code: "candidate_accepted",
        trace_id: "1123456789abcdef01234567"
      }
    ], "diagnostics status must expose a recent allowlisted auto-reply chain independently from unified errors");
    const visibleStatus = JSON.stringify(statusResult.data.autoReplyLatest);
    assert.doesNotMatch(visibleStatus, /private|客户原文|Scott|sk-/iu, "visible auto-reply diagnostics must not expose customer, expert, path, or Key material");
    const diagnosticsRenderer = fs.readFileSync(path.join(__dirname, "../renderer/Diagnostics.tsx"), "utf8");
    assert.match(diagnosticsRenderer, /自动回复链路/u, "diagnostics UI must expose the dedicated auto-reply chain");
    assert.match(diagnosticsRenderer, /近期异常/u, "diagnostics UI must keep a dedicated error list");
    assert.match(diagnosticsRenderer, /近期运行事件/u, "diagnostics UI must keep normal unified events visible");
    assert.match(diagnosticsRenderer, /diagnostics-auto-reply-table/u, "auto-reply diagnostics must use its bounded semantic table layout");
    assert.match(diagnosticsRenderer, /colSpan=\{5\}/u, "the compact auto-reply table must keep its five-column empty state aligned");
    assert.doesNotMatch(diagnosticsRenderer, /latestErrors\.length\s*\?\s*status\.latestErrors\s*:\s*status\?\.latest/u, "normal events must not disappear whenever an error exists");
    const invalidAutoReplyDir = path.join(root, "auto-reply-log-is-a-file");
    fs.writeFileSync(invalidAutoReplyDir, "fixture", "utf8");
    registerDiagnosticsIpc({ autoReplyDir: invalidAutoReplyDir });
    const degradedStatus = ipcHandlers.get("diagnostics:status")();
    assert.equal(degradedStatus.ok, true, "a transient auto-reply log read failure must not hide the whole diagnostics page");
    assert.deepEqual(degradedStatus.data.autoReplyLatest, []);
    const noDownloads = await exportBundle({
      app: { ...electron.app, getPath() { throw new Error("Failed to get 'downloads' path"); } },
      dialog: { showSaveDialog: async ({ defaultPath }) => {
        assert.equal(path.basename(defaultPath), defaultPath);
        assert.match(defaultPath, /诊断日志-.*\.zip$/u);
        return { canceled: true };
      } }, logger
    });
    assert.deepEqual(noDownloads, { ok: true, canceled: true });
    const exported = await exportBundle({
      app: electron.app,
      dialog: electron.dialog,
      logger,
      autoReplyDir,
      appInfo: { version: "1.1.54", edition: "development", data_profile: "test", build_id: "build-1", build_commit: "abcdef0", source_dirty: false, packaged: false },
      component: { version: "1.1.54", id: "a".repeat(64), healthy: true },
      screen: { getPrimaryDisplay: () => ({ id: 1 }), getAllDisplays: () => [{ id: 1, label: "private-monitor-label",
        bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1.25, rotation: 0, internal: false }] },
      getFeedbackLatest: () => ({ id: "12345678-1234-1234-1234-123456789012", createdAt: "2026-09-23T01:01:00.000Z", delivery: "sent", status: "resolved", text: "private-feedback-text" })
    });
    assert.equal(exported.ok, true, "diagnostic export must not depend on PowerShell or Compress-Archive");
    assert.match(saveDefaultPath, /1\.1\.54-test-诊断日志/u);
    assert.equal(spawnCalls, 0, "diagnostic export must stay inside the packaged Node runtime");

    const archive = await JSZip.loadAsync(fs.readFileSync(destination), { checkCRC32: true });
    assert.deepEqual(
      Object.keys(archive.files).sort(),
      [
        "README.txt",
        "auto_reply/",
        "auto_reply/auto-reply-diagnostics.jsonl",
        "auto_reply/auto-reply-diagnostics.jsonl.1",
        "diagnostics.jsonl",
        "diagnostics.jsonl.1",
        "summary.json",
        "task-passports/",
        "task-passports/active_touch/",
        "task-passports/active_touch/touch-1/",
        "task-passports/active_touch/touch-1/events.jsonl"
      ],
      "diagnostic ZIP must contain only retained unified logs, safe auto-reply diagnostics, and its summary"
    );
    assert.deepEqual(await archive.file("diagnostics.jsonl").async("nodebuffer"), current);
    assert.deepEqual(await archive.file("diagnostics.jsonl.1").async("nodebuffer"), archived);
    assert.deepEqual(await archive.file("auto_reply/auto-reply-diagnostics.jsonl").async("nodebuffer"), autoReplyCurrent);
    assert.deepEqual(await archive.file("auto_reply/auto-reply-diagnostics.jsonl.1").async("nodebuffer"), autoReplyArchived);
    assert.deepEqual(await archive.file("task-passports/active_touch/touch-1/events.jsonl").async("nodebuffer"), passportEvent);
    assert.equal(archive.file("auto_reply/auto-reply-diagnostics.jsonl.old"), null);
    assert.equal(archive.file("auto_reply/conversation-state.json"), null);

    const summaryText = await archive.file("summary.json").async("string");
    const summary = JSON.parse(summaryText);
    assert.equal(summaryText.includes(root), false, "exported summary must not disclose an absolute user path");
    assert.deepEqual(summary.included_files, [
      { name: "diagnostics.jsonl", size_bytes: current.length, sha256: sha256(current) },
      { name: "diagnostics.jsonl.1", size_bytes: archived.length, sha256: sha256(archived) },
      { name: "auto_reply/auto-reply-diagnostics.jsonl", size_bytes: autoReplyCurrent.length, sha256: sha256(autoReplyCurrent) },
      { name: "auto_reply/auto-reply-diagnostics.jsonl.1", size_bytes: autoReplyArchived.length, sha256: sha256(autoReplyArchived) },
      { name: "task-passports/active_touch/touch-1/events.jsonl", size_bytes: passportEvent.length, sha256: sha256(passportEvent) }
    ]);
    assert.equal("logDirectory" in summary.diagnostics, false);
    assert.equal("logFile" in summary.diagnostics, false);
    assert.deepEqual([summary.app.version, summary.app.edition, summary.app.data_profile, summary.app.component.id],
      ["1.1.54", "development", "test", "a".repeat(64)]);
    assert.equal(summary.wechat.version, "4.1.15.13");
    assert.deepEqual(summary.wechat.versions_seen.map((item) => item.version), ["4.1.13.65", "4.1.15.13"]);
    assert.equal(summary.display.displays[0].scale_factor, 1.25);
    assert.equal(summary.feedback_latest.delivery, "sent");
    assert.equal(summary.log_coverage.runs[0].rotated_prefix, true);
    assert.doesNotMatch(summaryText, /private-monitor-label|private-feedback-text/u);

    const invalidInfo = await exportBundle({ app: electron.app, dialog: electron.dialog, logger, autoReplyDir,
      appInfo: { version: "private-version", edition: "private-edition", data_profile: "private-profile",
        build_commit: "C:\\Users\\private-path", build_id: "private/path" },
      component: { version: "1.1.54", id: "private/component", healthy: true },
      getFeedbackLatest: () => ({ id: "12345678-1234-1234-1234-123456789012",
        createdAt: "2026-09-23T01:01:00.000Z", delivery: "private-delivery", status: "private/status", text: "private-feedback-text" }) });
    assert.equal(invalidInfo.ok, true);
    const invalidSummary = JSON.parse(await (await JSZip.loadAsync(fs.readFileSync(destination))).file("summary.json").async("string"));
    assert.equal(invalidSummary.app.build_commit, null);
    assert.equal(invalidSummary.app.build_id, null);
    assert.equal(invalidSummary.app.component.id, null);
    assert.equal(invalidSummary.app.version, null);
    assert.equal(invalidSummary.app.edition, null);
    assert.equal(invalidSummary.feedback_latest.delivery, null);
    assert.equal(invalidSummary.feedback_latest.status, null);
    assert.doesNotMatch(JSON.stringify(invalidSummary.app), /private-path|private-profile/u);

    const replacementRun = "22345678-1234-1234-1234-123456789012";
    const replacement = Buffer.from(`${JSON.stringify({ ts: "2026-09-23T01:00:00.000Z",
      run_id: replacementRun, seq: 1, event: "replacement" })}\n`, "utf8");
    fs.writeFileSync(path.join(logsDir, "diagnostics.jsonl"), replacement);
    const replaced = await exportBundle({
      app: electron.app,
      dialog: electron.dialog,
      logger,
      autoReplyDir
    });
    assert.equal(replaced.ok, true, "a verified archive must atomically replace an older destination");
    const replacedArchive = await JSZip.loadAsync(fs.readFileSync(destination), { checkCRC32: true });
    assert.deepEqual(await replacedArchive.file("diagnostics.jsonl").async("nodebuffer"), replacement);
    const replacedSummary = JSON.parse(await replacedArchive.file("summary.json").async("string"));
    assert.equal(replacedSummary.log_coverage.runs.find((run) => run.run_id === replacementRun).rotated_prefix, false,
      "a run beginning at seq 1 has not lost its prefix to rotation");

    const missingAutoReply = await exportBundle({
      app: electron.app,
      dialog: electron.dialog,
      logger,
      autoReplyDir: path.join(root, "missing-auto-reply-runtime")
    });
    assert.equal(missingAutoReply.ok, true, "a missing auto-reply diagnostics file must not block export");
    const missingAutoReplyArchive = await JSZip.loadAsync(fs.readFileSync(destination), { checkCRC32: true });
    assert.deepEqual(
      Object.keys(missingAutoReplyArchive.files).sort(),
      [
        "README.txt",
        "diagnostics.jsonl",
        "diagnostics.jsonl.1",
        "summary.json",
        "task-passports/",
        "task-passports/active_touch/",
        "task-passports/active_touch/touch-1/",
        "task-passports/active_touch/touch-1/events.jsonl"
      ]
    );

    const knownGood = Buffer.from("known-good-diagnostic-archive", "utf8");
    fs.writeFileSync(destination, knownGood);
    const failed = await exportBundle({
      app: electron.app,
      dialog: electron.dialog,
      logger,
      autoReplyDir,
      createArchive: async () => {
        throw new Error("simulated_zip_generation_failure");
      }
    });
    assert.equal(failed.ok, false);
    assert.deepEqual(
      fs.readFileSync(destination),
      knownGood,
      "a failed replacement must preserve the previous diagnostic archive"
    );

    const { createDiagnosticLogger } = require("./diagnostics.cjs");
    const rendererUserDataDir = path.join(root, "renderer-error-userdata");
    const realLogger = createDiagnosticLogger({ rootDir: rendererUserDataDir, appInfo: { version: "1.1.54", edition: "pilot" } });
    let clock = 1_700_000_000_000;
    const reportRendererError = createRendererErrorReporter({ logger: realLogger, now: () => clock });
    const accepted = reportRendererError({
      kind: "react_error_boundary",
      code: "type_error",
      component: "narration_simple_page",
      route: "narration_simple",
      frames: [
        "C:\\Users\\Scott\\Desktop\\secret\\NarrationSimplePage.tsx:120:4",
        "file:///Users/scott/app/dist/index-a1b2.js:42:10",
        "sk-secret-key-123456:1:1",
        "index-a1b2.js:42:10",
        "App-c3d4.js:18:5",
        "vendor.js:9:1",
        "fourth-frame.js:1:1"
      ]
    });
    assert.equal(accepted, true, "valid renderer error payload must be logged");
    const loggedLines = fs.readFileSync(realLogger.logFile, "utf8").trim().split(/\r?\n/u).map((line) => JSON.parse(line));
    const uiError = loggedLines.find((row) => row.module === "renderer" && row.event === "ui_error");
    assert.ok(uiError, "renderer ui_error must be written to diagnostics.jsonl");
    assert.equal(uiError.details.failure_stage, "react_error_boundary");
    assert.equal(uiError.details.reason_code, "type_error");
    assert.equal(uiError.details.stage, "narration_simple_page");
    assert.equal(uiError.details.route_mode, "narration_simple", "route_mode must survive diagnostics sanitizer unhashed");
    assert.deepEqual(
      uiError.details.stack_frame_code,
      ["index-a1b2.js:42:10", "App-c3d4.js:18:5", "vendor.js:9:1"],
      "top 3 scrubbed stack frames must survive diagnostics sanitizer while rejecting local paths and secrets"
    );
    assert.equal(
      reportRendererError({
        kind: "window_error",
        code: "reference_error",
        route: "C:/Users/Scott/private",
        frames: ["file:///C:/Users/Scott/app.js:10:2"]
      }),
      true
    );
    const secondLines = fs.readFileSync(realLogger.logFile, "utf8").trim().split(/\r?\n/u).map((line) => JSON.parse(line));
    const secondUiError = secondLines.filter((row) => row.module === "renderer" && row.event === "ui_error").pop();
    assert.equal(secondUiError.details.route_mode, undefined, "local path route must be rejected");
    assert.equal(secondUiError.details.stack_frame_code, undefined, "unscrubbed path frame must be rejected");
    if (process.env.XIAOXI_DIAGNOSTICS_BENCHMARK === "1") {
      const benchRoot = path.join(root, "bench");
      const benchLogs = path.join(benchRoot, "logs");
      const benchZip = path.join(benchRoot, "benchmark.zip");
      fs.mkdirSync(benchLogs, { recursive: true });
      const rows = Array.from({ length: 1300 }, (_, index) => JSON.stringify({
        ts: "2026-09-23T01:00:00.000Z", run_id: "12345678-1234-1234-1234-123456789012",
        seq: index + 1, event: "send_stage", details: { stage: "fixture", padding: "x".repeat(3300),
          nonce: Array.from({ length: 8 }, (_, part) => sha256(`${index}:${part}`)).join("").slice(0, 500) }
      }) + "\n").join("");
      const block = Buffer.from(rows.repeat(Math.ceil(5 * 1024 * 1024 / Buffer.byteLength(rows))), "utf8").subarray(0, 5 * 1024 * 1024);
      for (let index = 0; index < 20; index += 1) fs.writeFileSync(path.join(benchLogs, `diagnostics.jsonl${index ? `.${index}` : ""}`), block);
      const beforeRss = process.memoryUsage().rss;
      let peakRss = beforeRss;
      const monitor = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 10);
      const startedAt = performance.now();
      let benchResult;
      try {
        benchResult = await exportBundle({ app: electron.app, dialog: { showSaveDialog: async () => ({ canceled: false, filePath: benchZip }) },
          logger: createLogger(benchLogs), appInfo: { version: "1.1.54", data_profile: "test" } });
      } finally { clearInterval(monitor); }
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
      assert.equal(benchResult.ok, true, benchResult.error);
      console.log(`diagnostics export benchmark: ms=${Math.round(performance.now() - startedAt)} rss_before=${beforeRss} rss_peak_sampled=${peakRss} zip_bytes=${fs.statSync(benchZip).size}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().then(
  () => console.log("diagnostics IPC self-check passed"),
  (error) => {
    console.error(error);
    process.exitCode = 1;
  }
);
