const { app } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { diagnostics } = require("./diagnostics.cjs");
const { scrubSecretText } = require("../shared/internal-diagnostics.cjs");
const { applicationPath } = require("./component-paths.cjs");
const { isWindowRefusal } = require("../shared/wechat-foreground.cjs");
const { summarizeSendResult, sanitizeWechatInputDiagnostics } = require("../shared/wechat-send-diagnostics.cjs");
const { createClickPermit } = require("../../rpa/active_touch/wechat_click_permit.cjs");

let runtimeDataDir = "";
let runtimeFailureEvidenceDir = "";
let runtimeCoordinator = null;
const EXECUTOR_STDIO_DRAIN_MS = 50;
const IN_PROCESS_ACTIVE_TOUCH_COMMANDS = new Set([
  "status",
  "calibrate",
  "clear-customer",
  "select-customer",
  "set-real-send-arm",
  "fail-conversation"
]);

function canExecuteInProcess(executable, command, args, options = {}) {
  if (options.inProcess === false) return false;
  if (process.env.XIAOXI_DISABLE_INPROCESS_ACTIVE_TOUCH === "1") return false;
  if (!fs.existsSync(executable)) return false;
  if (!options.cliName) {
    return IN_PROCESS_ACTIVE_TOUCH_COMMANDS.has(command) || (command === "send" && !args.includes("--real"));
  }
  return options.cliName === "moments_dry_run_cli.dev.cjs";
}

function beginExecutorOperation(args, options, development, timeoutMs) {
  return diagnostics().begin("wechat_adapter", "executor", {
    action: args[0] ?? "status",
    parent_trace_code: options.parentTraceId || "",
    argument_count: args.length,
    development,
    timeout_ms: timeoutMs,
    workflow: options.workflow || "",
    phase: options.phase || "",
    coordinator_owner: options.owner || "",
    task_id: options.taskId || "",
    contact_id: options.contactId || "",
    current_index: Number.isFinite(Number(options.currentIndex)) ? Number(options.currentIndex) : undefined
  }, { trace: Boolean(options.parentTraceId) });
}

function endExecutorOperation(operation, args, result, { processPid = 0, stdout = "", stderr = "" } = {}) {
  const resultState = result?.state && typeof result.state === "object" && !Array.isArray(result.state)
    ? result.state
    : {};
  const diagnosticValue = (key) => result
    && Object.prototype.hasOwnProperty.call(result, key)
    ? result[key]
    : resultState[key];
  const blockedReason = result?.blocked_reason || resultState.blocked_reason || "";
  const sendDetail = summarizeSendResult(result);
  const refused = isWindowRefusal(result);
  const primaryReason = diagnosticValue("primary_reason") || sendDetail.reason || blockedReason;
  operation.end({
    ...sendDetail,
    ok: result?.ok === true,
    action: result?.action || args[0] || "status",
    blocked_reason: blockedReason,
    stage: diagnosticValue("stage"),
    send_clicked_at: diagnosticValue("send_clicked_at"),
    primary_reason: primaryReason,
    cleanup_reason: diagnosticValue("cleanup_reason"),
    verification_mode: diagnosticValue("verification_mode"),
    real_action_attempted: diagnosticValue("real_action_attempted"),
    error: refused ? "" : result?.error || "",
    process_pid: processPid,
    stdout_bytes: Buffer.byteLength(stdout),
    stderr_bytes: Buffer.byteLength(stderr),
    ...(result?.ok !== true && !refused ? { raw_result: result, raw_worker: { stderr: scrubSecretText(stderr).slice(-16000),
      stdout: scrubSecretText(stdout).slice(-16000), stderr_truncated: stderr.length > 16000, stdout_truncated: stdout.length > 16000 } } : {}),
    diagnostics: refused ? null : diagnosticValue("diagnostics") ?? null,
    // What a refused input point hit, the window and point (class/process names and numbers only):
    // the evidence for 200% laptops whose input box is refused (2026-11-17, cfe8221b).
    safety_diagnostics: refused ? sanitizeWechatInputDiagnostics(diagnosticValue("safety_diagnostics")) : diagnosticValue("safety_diagnostics") ?? null
  }, { ok: result?.ok === true, code: primaryReason });
}

function normalizeInProcessResult(action, rawResult) {
  if (!rawResult || Array.isArray(rawResult) || typeof rawResult !== "object" || typeof rawResult.ok !== "boolean") {
    return executorFailure(action, "executor_result_invalid", "微信执行器返回结果缺少状态");
  }
  const { baseDir: _strippedBaseDir, ...result } = rawResult;
  if (result.ok === false && !result.error && !result.blocked_reason) {
    return executorFailure(action, "executor_result_invalid", "微信执行器未说明失败原因");
  }
  return result;
}

async function executeActiveTouchInProcess(executable, args, childArgs, options, development, timeoutMs, selectedFailureEvidenceDir) {
  const command = args[0] ?? "status";
  const operation = beginExecutorOperation(args, options, development, timeoutMs);
  const invoke = async () => {
    const shouldSetFailureEnv = command !== "status";
    const hasPrevTrace = Object.prototype.hasOwnProperty.call(process.env, "XIAOXI_FAILURE_TRACE");
    const prevTrace = process.env.XIAOXI_FAILURE_TRACE;
    const hasPrevDir = Object.prototype.hasOwnProperty.call(process.env, "XIAOXI_FAILURE_DIR");
    const prevDir = process.env.XIAOXI_FAILURE_DIR;
    if (shouldSetFailureEnv) {
      process.env.XIAOXI_FAILURE_TRACE = operation.traceId;
      process.env.XIAOXI_FAILURE_DIR = selectedFailureEvidenceDir;
    }
    try {
      const cli = require(executable);
      const rawResult = options.cliName === "moments_dry_run_cli.dev.cjs"
        ? await cli.mainAsync(["node", executable, ...childArgs], options.signal)
        : cli.main(["node", executable, ...childArgs]);
      return normalizeInProcessResult(command, rawResult);
    } catch (error) {
      return executorFailure(command, "executor_spawn_failed", String(error?.message || error));
    } finally {
      if (shouldSetFailureEnv) {
        if (hasPrevTrace) process.env.XIAOXI_FAILURE_TRACE = prevTrace;
        else delete process.env.XIAOXI_FAILURE_TRACE;
        if (hasPrevDir) process.env.XIAOXI_FAILURE_DIR = prevDir;
        else delete process.env.XIAOXI_FAILURE_DIR;
      }
    }
  };

  let timer = null;
  const runPromise = invoke();
  const result = timeoutMs > 0
    ? await Promise.race([
        runPromise,
        new Promise((resolve) => {
          timer = setTimeout(() => {
            resolve(executorFailure(command, "executor_timeout", "微信执行器运行超时"));
          }, timeoutMs);
        })
      ])
    : await runPromise;
  if (timer) clearTimeout(timer);
  endExecutorOperation(operation, args, result, { processPid: process.pid });
  return result;
}

function executorFailure(action, blockedReason, error) {
  return { ok: false, action, blocked_reason: blockedReason, error, logs: [] };
}

function parseExecutorOutput({ action = "status", status = 0, stdout = "", stderr = "", error } = {}) {
  const stderrText = String(stderr || "").trim();
  if (error) return executorFailure(action, "executor_spawn_failed", String(error.message || error));
  const line = String(stdout || "").trim().split(/\r?\n/).filter(Boolean).pop();
  if (!line) {
    const detail = stderrText || (status === 0 ? "微信执行器未返回结果" : `微信执行器异常退出（代码 ${status}）`);
    return executorFailure(action, "executor_no_result", detail);
  }
  let result;
  try {
    result = JSON.parse(line);
  } catch {
    return executorFailure(action, "executor_result_invalid", stderrText || "微信执行器返回了无效结果");
  }
  if (!result || Array.isArray(result) || typeof result !== "object" || typeof result.ok !== "boolean") {
    return executorFailure(action, "executor_result_invalid", stderrText || "微信执行器返回结果缺少状态");
  }
  if (result.ok === false && !result.error && !result.blocked_reason) {
    return executorFailure(action, "executor_result_invalid", stderrText || "微信执行器未说明失败原因");
  }
  if (status !== 0 && result.ok === true) {
    return executorFailure(action, "executor_exit_failed", stderrText || `微信执行器异常退出（代码 ${status}）`);
  }
  return result;
}

function cliPath(development = false, cliName = "") {
  return path.join(applicationPath(app), "rpa", "active_touch", cliName || (development ? "active_touch_cli.dev.cjs" : "active_touch_cli.cjs"));
}

function executeActiveTouch(args, options = {}) {
  const development = options.development === true;
  const timeoutMs = Number(options.timeoutMs) || 0;
  const selectedDataDir = options.dataDir === undefined ? runtimeDataDir : String(options.dataDir || "");
  const selectedFailureEvidenceDir = options.failureEvidenceDir === undefined
    ? runtimeFailureEvidenceDir
    : String(options.failureEvidenceDir || "");
  const childArgs = selectedDataDir ? [...args, "--data-dir", selectedDataDir] : args;
  const executable = cliPath(development, options.cliName);
  const command = args[0] ?? "status";
  if (canExecuteInProcess(executable, command, args, options)) {
    return executeActiveTouchInProcess(executable, args, childArgs, options, development, timeoutMs, selectedFailureEvidenceDir);
  }
  // Only the observation child may be interrupted. Never kill a like, comment
  // or message executor while it may still be recording a receipt.
  const signal = options.cliName === "moments_dry_run_cli.dev.cjs" ? options.signal : null;
  const cancelled = () => executorFailure(command, "powershell_aborted", "已停止识别朋友圈");
  if (signal?.aborted) return Promise.resolve(cancelled());
  // Search and draft preparation each own a synchronous PowerShell session. Revoke further
  // input on pause and wait for it to exit, including any key/mouse release.
  const preparationSignal = !options.cliName && ["click-search-result-dry-run", "input-message-dry-run"].includes(command) ? options.signal : null;
  const paused = () => ({ ...executorFailure(command, "workflow_paused", "已暂停发送准备"), send_attempted: false });
  if (preparationSignal?.aborted) return Promise.resolve(paused());
  const preparationPermit = preparationSignal && selectedDataDir ? createClickPermit(selectedDataDir, preparationSignal) : null;
  return new Promise((resolve) => {
    const operation = beginExecutorOperation(args, options, development, timeoutMs);
    const child = spawn(process.execPath, [executable, ...childArgs], {
      cwd: path.dirname(executable),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1",
        XIAOXI_CLICK_PERMIT: options.clickPermit || "",
        XIAOXI_PREPARATION_PERMIT: preparationPermit?.file || "",
        XIAOXI_FAILURE_TRACE: operation.traceId,
        XIAOXI_FAILURE_DIR: selectedFailureEvidenceDir },
      windowsHide: true
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timeout = null;
    let exitDrain = null;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      const reason = result?.blocked_reason || result?.state?.blocked_reason;
      if (preparationSignal?.aborted && reason !== "wechat_search_network_lookup_misclick") result = paused();
      signal?.removeEventListener("abort", abort);
      if (timeout) clearTimeout(timeout);
      if (exitDrain) clearTimeout(exitDrain);
      endExecutorOperation(operation, args, result, { processPid: child.pid || 0, stdout, stderr });
      resolve(result);
    };
    const settleFromOutput = (status) => {
      settle(parseExecutorOutput({ action: args[0] ?? "status", status, stdout, stderr }));
    };
    const abort = () => {
      settle(cancelled());
      try { child.kill(); } catch {}
    };
    signal?.addEventListener("abort", abort, { once: true });

    // Decode as UTF-8 on the stream: a Chinese character split between two chunks must not turn into garbage (2026-11-19).
    child.stdout.setEncoding?.("utf8");
    child.stderr.setEncoding?.("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      settle(parseExecutorOutput({ action: args[0] ?? "status", error }));
    });

    child.on("exit", (status) => {
      if (settled) return;
      exitDrain = setTimeout(() => settleFromOutput(status), EXECUTOR_STDIO_DRAIN_MS);
    });

    child.on("close", (status) => settleFromOutput(status));

    if (timeoutMs > 0) {
      timeout = setTimeout(() => {
        settle(executorFailure(args[0] ?? "status", "executor_timeout", "微信执行器运行超时"));
        try {
          child.kill();
        } catch {}
      }, timeoutMs);
    }
  }).finally(() => preparationPermit?.close());
}

async function runActiveTouch(args, options = {}) {
  const command = args[0] ?? "status";
  if (command === "status") return executeActiveTouch(args, options);

  if (options.owner) {
    const updated = runtimeCoordinator?.update(options.owner, options.phase || command);
    if (updated && !updated.ok) return { ok: false, action: command, blocked_reason: updated.error, error: "微信操作锁已失效", logs: [] };
    return executeActiveTouch(args, options);
  }

  const lock = runtimeCoordinator?.acquire({ state: "preparing_campaign", taskId: "", account: "unknown", phase: `developer:${command}` });
  if (lock && !lock.ok) return { ok: false, action: command, blocked_reason: lock.error, error: "当前正在进行联系人同步或主动触达，开发命令已禁用", logs: [] };
  try {
    return await executeActiveTouch(args, options);
  } finally {
    if (lock?.lock?.owner) runtimeCoordinator?.release(lock.lock.owner);
  }
}

function runActiveTouchDev(args, options = {}) {
  return runActiveTouch(args, { ...options, development: true });
}

function configureActiveTouchRuntime({ dataDir, coordinator } = {}) {
  runtimeDataDir = String(dataDir || "");
  runtimeFailureEvidenceDir = runtimeDataDir ? path.join(path.dirname(runtimeDataDir), "failure-evidence") : "";
  runtimeCoordinator = coordinator;
}

module.exports = { configureActiveTouchRuntime, parseExecutorOutput, runActiveTouch, runActiveTouchDev };
