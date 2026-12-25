const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { diagnostics } = require("./diagnostics.cjs");
const { saveStderrTail } = require("./sidecar-stderr-log.cjs");
const { prepareRuntimeLaunch: prepareRuntimeLaunchBelowLink } = require("./runtime-link.cjs");

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const MAX_READY_LINE_BYTES = 64 * 1024;
const STARTUP_STAGES = new Set(["prepare_data", "browser_check", "load_app", "install_contract", "listen"]);

// The frozen application and its shared Chromium start below one short junction (runtime-link.cjs).
const prepareRuntimeLaunch = (runtimePath, dataDir, trustedEnvironment) =>
  prepareRuntimeLaunchBelowLink(runtimePath, dataDir, trustedEnvironment, { folder: "product-detail" });

function summarizeStderr(stderr) {
  const lines = String(stderr).slice(-16_384);
  const types = [...lines.matchAll(/^([A-Za-z][A-Za-z0-9]*(?:Error|Exception))(?::|\b)/gm)];
  const frames = [...lines.matchAll(/File "([A-Za-z0-9_./\\-]+\.py)", line (\d+)/g)]
    .slice(-4).map(match => ({ stage: match[1].replace(/\.py$/, "").replace(/[\\/]/g, "."), line: Number(match[2]) }));
  return { stderrType: types.at(-1)?.[1] || "", stderrFrames: frames };
}
const DESKTOP_PROVIDER_ENV_KEYS = Object.freeze([
  "DEEPSEEK_API_KEY",
  "DEEPSEEK_API_URL",
  "DEEPSEEK_MODEL",
  "REFINE_API_KEY",
  "REFINE_API_BASE_URL",
  "XIAOXI_PROVIDER_GATEWAY_ORIGIN",
  "XIAOXI_PROVIDER_GATEWAY_CA_PEM",
  "GPT_IMAGE_API_KEY",
  "ARK_API_KEY",
  "DASHSCOPE_API_KEY",
  "DEFAULT_REFINE_ENGINE",
  "V2_ALLOW_REAL_API",
  "FLASK_ENV"
]);
const DESKTOP_ALLOWED_PROVIDER_ENV_KEYS = new Set([
  "DEEPSEEK_API_KEY",
  "DEEPSEEK_API_URL",
  "DEEPSEEK_MODEL",
  "REFINE_API_KEY",
  "REFINE_API_BASE_URL",
  "XIAOXI_PROVIDER_GATEWAY_ORIGIN",
  "XIAOXI_PROVIDER_GATEWAY_CA_PEM"
]);
const TRUSTED_RUNTIME_ENV_KEYS = new Set([
  "XIAOXI_PRODUCT_DETAIL_BROWSER_PATH",
  "PLAYWRIGHT_NODEJS_PATH"
]);

function tokenFrom(randomBytes) {
  return randomBytes(32).toString("hex");
}

function sanitizeCapabilities(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const sanitized = {};
  for (const [key, enabled] of Object.entries(value)) {
    if (/^[a-z0-9_-]{1,64}$/i.test(key) && typeof enabled === "boolean") {
      sanitized[key] = enabled;
    }
  }
  return sanitized;
}

function parseReadyLine(line) {
  let payload;
  try {
    payload = JSON.parse(line);
  } catch {
    return null;
  }
  if (!payload || payload.event !== "ready") return null;
  if (!LOOPBACK_HOSTS.has(String(payload.host || "").toLowerCase())) return null;
  if (!Number.isInteger(payload.port) || payload.port < 1 || payload.port > 65_535) return null;
  const version = String(payload.version || "");
  if (version.length > 64 || (version && !/^[a-z0-9._+-]+$/i.test(version))) return null;
  return {
    port: payload.port,
    version,
    capabilities: sanitizeCapabilities(payload.capabilities)
  };
}

function sanitizeProviderEnvironment(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const sanitized = {};
  for (const [key, rawValue] of Object.entries(value)) {
    if (!DESKTOP_ALLOWED_PROVIDER_ENV_KEYS.has(key)) continue;
    if (typeof rawValue !== "string") continue;
    const normalized = rawValue.trim();
    if (!normalized || normalized.length > 16 * 1024) continue;
    sanitized[key] = normalized;
  }
  return sanitized;
}
function defaultShutdownRequest({ url, controlToken, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = http.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: "POST",
      headers: {
        "content-length": "0",
        "x-xiaoxi-control-token": controlToken
      }
    }, (response) => {
      response.resume();
      if (response.statusCode >= 200 && response.statusCode < 300) {
        resolve();
        return;
      }
      const error = new Error("sidecar rejected shutdown");
      error.code = "PRODUCT_DETAIL_SHUTDOWN_REJECTED";
      reject(error);
    });
    request.setTimeout(timeoutMs, () => {
      const error = new Error("sidecar shutdown timed out");
      error.code = "PRODUCT_DETAIL_SHUTDOWN_TIMEOUT";
      request.destroy(error);
    });
    request.on("error", reject);
    request.end();
  });
}

function defaultKillProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        shell: false,
        stdio: "ignore"
      });
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => {
        try { killer.kill(); } catch {}
        finish(false);
      }, 5_000);
      timer.unref?.();
      killer.once("error", () => finish(false));
      killer.once("close", (code) => finish(code === 0));
    } catch {
      resolve(false);
    }
  });
}

function createProductDetailSidecar(options = {}) {
  const environment = options.env || process.env;
  const platform = options.platform || process.platform;
  const runtimePath = String(
    options.runtimePath
      ?? environment.XIAOXI_PRODUCT_DETAIL_SIDECAR
      ?? ""
  ).trim();
  const dataDir = String(options.dataDir ?? "").trim();
  const existsSync = options.existsSync || fs.existsSync;
  const mkdirSync = options.mkdirSync || fs.mkdirSync;
  const spawnProcess = options.spawnProcess || spawn;
  const killProcessTree = options.killProcessTree || defaultKillProcessTree;
  const randomBytes = options.randomBytes || crypto.randomBytes;
  const requestShutdown = options.requestShutdown || defaultShutdownRequest;
  const logger = options.logger || diagnostics();
  const getProviderEnvironment = typeof options.getProviderEnvironment === "function"
    ? options.getProviderEnvironment
    : () => options.providerEnvironment;
  const getTrustedRuntimeEnvironment = typeof options.getTrustedRuntimeEnvironment === "function"
    ? options.getTrustedRuntimeEnvironment
    : () => ({});
  const prepareLaunch = typeof options.prepareRuntimeLaunch === "function" ? options.prepareRuntimeLaunch : prepareRuntimeLaunch;
  // 90 s for the same reason as the content engine (content-engine-sidecar.cjs startupTimeoutMs).
  const startupTimeoutMs = Math.max(1, Number(options.startupTimeoutMs) || 90_000);
  // The first Chromium launch on a slow computer, or while antivirus scans
  // it, can take well over 30 seconds (field case 2026-11-06 timed out at
  // browser_check). That stage gets its own budget; later stages start a
  // fresh normal budget once it passes.
  const browserCheckTimeoutMs = Math.max(1, Number(options.browserCheckTimeoutMs) || 90_000);
  const stopTimeoutMs = Math.max(1, Number(options.stopTimeoutMs) || 3_000);
  const listeners = new Set();

  let currentRun = null;
  let startPromise = null;
  let stopPromise = null;
  let disposed = false;
  let startupDiagnostics = null;
  let startedAt = 0;
  let snapshot = {
    state: runtimePath && existsSync(runtimePath) ? "stopped" : "unavailable",
    available: Boolean(runtimePath && existsSync(runtimePath)),
    origin: "",
    bootstrapUrl: "",
    version: "",
    capabilities: {},
    code: runtimePath && existsSync(runtimePath) ? "" : "PRODUCT_DETAIL_RUNTIME_UNAVAILABLE"
  };

  function status() {
    return {
      state: snapshot.state,
      available: snapshot.available,
      origin: snapshot.origin,
      bootstrapUrl: snapshot.bootstrapUrl,
      version: snapshot.version,
      capabilities: { ...snapshot.capabilities },
      code: snapshot.code,
      ...(startupDiagnostics ? { diagnostics: { ...startupDiagnostics, elapsedMs: Math.max(0, Date.now() - startedAt) } } : {})
    };
  }

  function notify() {
    const update = status();
    for (const listener of listeners) {
      try {
        listener(update);
      } catch {
        // One UI observer must never break sidecar lifecycle management.
      }
    }
  }

  function update(next) {
    snapshot = {
      ...snapshot,
      ...next,
      capabilities: next.capabilities ? { ...next.capabilities } : snapshot.capabilities
    };
    notify();
    return status();
  }

  function setTerminalState(state, code = "") {
    return update({
      state,
      available: state !== "unavailable",
      origin: "",
      bootstrapUrl: "",
      version: "",
      capabilities: {},
      code
    });
  }

  function record(event, run, extra = {}) {
    // The summary below keeps only the exception type; the capsule needs the text.
    if (event === "failed") saveStderrTail(dataDir, run?.stderrTail, `${snapshot.code || ""} stage=${startupDiagnostics?.phase || ""}`);
    try {
      logger.event("product_detail", event, {
        stage: startupDiagnostics?.phase || "idle", elapsed_ms: startedAt ? Date.now() - startedAt : 0,
        stderr_bytes: run?.stderrBytes || 0, stderr_type: startupDiagnostics?.stderrType || "",
        frames: startupDiagnostics?.stderrFrames || [], ...extra
      }, { level: event === "failed" ? "error" : "info", code: snapshot.code || event });
    } catch { /* Diagnostic storage must not break local startup or shutdown. */ }
  }

  function setStage(phase) {
    startupDiagnostics = { ...startupDiagnostics, phase };
    notify();
  }

  function runtimeIsAvailable() {
    return Boolean(runtimePath && existsSync(runtimePath));
  }

  function waitForClose(run, timeoutMs) {
    if (run.closed) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        run.closeWaiters.delete(onClose);
        resolve(false);
      }, timeoutMs);
      const onClose = () => {
        clearTimeout(timeout);
        resolve(true);
      };
      run.closeWaiters.add(onClose);
    });
  }

  function settleCloseWaiters(run) {
    const waiters = [...run.closeWaiters];
    run.closeWaiters.clear();
    for (const waiter of waiters) waiter();
  }

  function killRun(run) {
    if (!run || run.closed || run.killRequested) return;
    run.killRequested = true;
    try {
      run.child.kill("SIGTERM");
    } catch {
      // A failed kill is handled by the bounded stop path.
    }
  }

  function scheduleTreeKillFallback(run) {
    if (!run || run.closed || platform !== "win32") return;
    const pid = run.child?.pid;
    if (!Number.isInteger(pid) || pid <= 0) return;
    clearTimeout(run.treeKillTimer);
    run.treeKillTimer = setTimeout(() => {
      run.treeKillTimer = null;
      if (!run.closed) {
        void Promise.resolve(killProcessTree(pid)).catch(() => {});
      }
    }, Math.min(stopTimeoutMs, 1_000));
    run.treeKillTimer.unref?.();
  }

  async function beginStart() {
    if (disposed) return Promise.resolve(setTerminalState("stopped"));
    if (!runtimeIsAvailable()) {
      const result = setTerminalState(
        "unavailable",
        "PRODUCT_DETAIL_RUNTIME_UNAVAILABLE"
      );
      record("failed", currentRun);
      return Promise.resolve(result);
    }
    if (snapshot.state === "ready" && currentRun && !currentRun.closed) {
      return Promise.resolve(status());
    }
    if (!dataDir || !path.isAbsolute(dataDir)) {
      const result = setTerminalState(
        "failed",
        "PRODUCT_DETAIL_DATA_DIR_INVALID"
      );
      record("failed", currentRun);
      return Promise.resolve(result);
    }

    try {
      mkdirSync(dataDir, { recursive: true });
    } catch {
      const result = setTerminalState(
        "failed",
        "PRODUCT_DETAIL_DATA_DIR_FAILED"
      );
      record("failed", currentRun);
      return Promise.resolve(result);
    }

    const bootstrapToken = tokenFrom(randomBytes);
    const controlToken = tokenFrom(randomBytes);
    const args = [
      ...(options.runtimeArgs || []),
      "--host", "127.0.0.1",
      "--port", "0",
      "--data-dir", dataDir,
      "--bootstrap-token", bootstrapToken,
      "--control-token", controlToken
    ];

    startedAt = Date.now();
    startupDiagnostics = { phase: "provider_config", exitCode: null, signal: "", stderrType: "", stderrFrames: [] };
    update({
      state: "starting",
      available: true,
      origin: "",
      bootstrapUrl: "",
      version: "",
      capabilities: {},
      code: ""
    });

    let providerEnvironment;
    let trustedRuntimeEnvironment;
    try {
      providerEnvironment = sanitizeProviderEnvironment(
        await Promise.resolve(getProviderEnvironment())
      );
      const supplied = await Promise.resolve(getTrustedRuntimeEnvironment());
      trustedRuntimeEnvironment = {};
      if (supplied && typeof supplied === "object" && !Array.isArray(supplied)) {
        for (const [key, value] of Object.entries(supplied)) {
          if (!TRUSTED_RUNTIME_ENV_KEYS.has(key)) continue;
          const candidate = String(value || "").trim();
          if (!candidate || !path.isAbsolute(candidate) || !existsSync(candidate)) continue;
          trustedRuntimeEnvironment[key] = candidate;
        }
      }
    } catch {
      const result = setTerminalState("failed", "PRODUCT_DETAIL_PROVIDER_CONFIG_FAILED");
      record("failed");
      return result;
    }

    let launch;
    try {
      setStage("prepare_runtime");
      launch = prepareLaunch(runtimePath, dataDir, trustedRuntimeEnvironment);
    } catch (error) {
      const errorCode = String(error?.code || "").toUpperCase();
      const securityError = errorCode === "RUNTIME_LINK_NOT_LOCAL" || errorCode === "RUNTIME_LINK_TARGET_MISMATCH";
      const linkOsError = /^(?:EPERM|EACCES|ENOSYS|EROFS|EXDEV|ENOTSUP|EINVAL)$/u.test(errorCode);
      if (!securityError && linkOsError && String(runtimePath).length < 180) {
        startupDiagnostics = { ...startupDiagnostics, runtimeLinkFallback: true, runtimeLinkErrorCode: errorCode };
        launch = { runtimePath, environment: trustedRuntimeEnvironment };
      } else {
        const result = setTerminalState("failed", "PRODUCT_DETAIL_RUNTIME_LINK_FAILED");
        record("failed");
        return result;
      }
    }

    return new Promise((resolve) => {
      let child;
      try {
        const childEnvironment = { ...environment };
        for (const key of DESKTOP_PROVIDER_ENV_KEYS) {
          childEnvironment[key] = "";
        }
        for (const key of TRUSTED_RUNTIME_ENV_KEYS) {
          childEnvironment[key] = "";
        }
        Object.assign(childEnvironment, providerEnvironment, launch.environment);
        setStage("spawn");
        child = spawnProcess(launch.runtimePath, args, {
          windowsHide: true,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          env: childEnvironment
        });
      } catch {
        resolve(setTerminalState("failed", "PRODUCT_DETAIL_SPAWN_FAILED"));
        record("failed");
        return;
      }

      const run = {
        bootstrapToken,
        child,
        closed: false,
        closeWaiters: new Set(),
        controlToken,
        failureCode: "",
        killRequested: false,
        ready: false,
        settled: false,
        startupTimer: null,
        treeKillTimer: null,
        stderrBytes: 0,
        stderrTail: "",
        stderrLine: "",
        stdoutBuffer: "",
        stopping: false
      };
      currentRun = run;

      function settleStart(result) {
        if (run.settled) return;
        run.settled = true;
        clearTimeout(run.startupTimer);
        resolve(result);
      }
      run.settleStart = settleStart;

      function failStart(code) {
        if (run.ready || run.closed) return;
        run.failureCode = code;
        const result = setTerminalState("failed", code);
        record("failed", run);
        killRun(run);
        scheduleTreeKillFallback(run);
        settleStart(result);
      }

      // Decode as UTF-8 on the stream: a Chinese character split between two chunks must not turn into garbage (2026-11-19).
      child.stdout?.setEncoding?.("utf8");
      child.stdout?.on("data", (chunk) => {
        if (run.ready || run.closed) return;
        run.stdoutBuffer += chunk;
        if (Buffer.byteLength(run.stdoutBuffer, "utf8") > MAX_READY_LINE_BYTES) {
          failStart("PRODUCT_DETAIL_READY_INVALID");
          return;
        }
        const newlineIndex = run.stdoutBuffer.indexOf("\n");
        if (newlineIndex < 0) return;
        const line = run.stdoutBuffer.slice(0, newlineIndex).trim();
        const trailing = run.stdoutBuffer.slice(newlineIndex + 1).trim();
        if (!line || trailing) {
          failStart("PRODUCT_DETAIL_READY_INVALID");
          return;
        }
        const readyPayload = parseReadyLine(line);
        if (!readyPayload) {
          failStart("PRODUCT_DETAIL_READY_INVALID");
          return;
        }
        run.ready = true;
        startupDiagnostics.phase = "ready";
        clearTimeout(run.startupTimer);
        const origin = `http://localhost:${readyPayload.port}`;
        settleStart(update({
          state: "ready",
          available: true,
          origin,
          bootstrapUrl: `${origin}/desktop/bootstrap?token=${encodeURIComponent(bootstrapToken)}`,
          version: readyPayload.version,
          capabilities: readyPayload.capabilities,
          code: ""
        }));
        record("ready", run);
      });

      child.stderr?.setEncoding?.("utf8");
      child.stderr?.on("data", (chunk) => {
        if (run.closed || currentRun !== run) return;
        run.stderrBytes += Buffer.byteLength(chunk);
        run.stderrTail = (run.stderrTail + chunk).slice(-16_384);
        run.stderrLine = (run.stderrLine + chunk).slice(-8192);
        Object.assign(startupDiagnostics, summarizeStderr(run.stderrTail));
        const lines = run.stderrLine.split("\n");
        run.stderrLine = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('{"event": "product_detail_startup"')) continue;
          try {
            const value = JSON.parse(line);
            if (!run.ready && value.event === "product_detail_startup" && STARTUP_STAGES.has(value.stage)) {
              const leavingBrowserCheck = startupDiagnostics?.phase === "browser_check" && value.stage !== "browser_check";
              setStage(value.stage);
              if (value.stage === "browser_check") armStartupTimer(browserCheckTimeoutMs);
              else if (leavingBrowserCheck) armStartupTimer(startupTimeoutMs);
            }
          } catch { /* stderr is not the readiness protocol. */ }
        }
      });

      child.once("error", () => {
        if (!run.ready) {
          failStart("PRODUCT_DETAIL_SPAWN_FAILED");
          return;
        }
        run.failureCode = "PRODUCT_DETAIL_EXITED";
      });

      child.once("close", (exitCode, signal) => {
        run.closed = true;
        startupDiagnostics = { ...startupDiagnostics, ...summarizeStderr(run.stderrTail),
          exitCode: Number.isInteger(exitCode) ? exitCode : null,
          signal: typeof signal === "string" && /^[A-Z0-9]{1,16}$/.test(signal) ? signal : "" };
        clearTimeout(run.startupTimer);
        clearTimeout(run.treeKillTimer);
        run.treeKillTimer = null;
        settleCloseWaiters(run);
        if (currentRun !== run) {
          settleStart(status());
          return;
        }
        currentRun = null;
        if (run.stopping || disposed) {
          record("stopped", run, { exit_code: startupDiagnostics.exitCode, signal_type: startupDiagnostics.signal });
          const result = setTerminalState("stopped");
          settleStart(result);
          return;
        }
        const result = setTerminalState(
          "failed",
          run.failureCode || "PRODUCT_DETAIL_EXITED"
        );
        record("failed", run, { exit_code: startupDiagnostics.exitCode, signal_type: startupDiagnostics.signal });
        settleStart(result);
      });

      function armStartupTimer(ms) {
        clearTimeout(run.startupTimer);
        if (run.ready || run.closed || run.settled) return;
        run.startupTimer = setTimeout(() => {
          failStart("PRODUCT_DETAIL_START_TIMEOUT");
        }, ms);
      }
      armStartupTimer(startupTimeoutMs);
    });
  }

  function start() {
    if (startPromise) return startPromise;
    const hasOldRun = Boolean(
      currentRun
      && !currentRun.closed
      && snapshot.state !== "ready"
    );
    const waitForStop = stopPromise || (hasOldRun ? stop() : Promise.resolve());
    startPromise = waitForStop
      .then(async (stopped) => {
        if (stopped?.state && stopped.state !== "stopped") return stopped;
        if (currentRun && !currentRun.closed) return status();
        try { await options.beforeStart?.(); }
        catch (error) {
          if (!/^component_/.test(error.code || error.message || "")) throw error;
          const result = setTerminalState("failed", "PRODUCT_DETAIL_RUNTIME_UNAVAILABLE");
          record("failed", currentRun);
          return result;
        }
        return beginStart();
      })
      .finally(() => {
        startPromise = null;
      });
    return startPromise;
  }

  async function performStop() {
    const run = currentRun;
    if (!run || run.closed) {
      return runtimeIsAvailable()
        ? setTerminalState("stopped")
        : setTerminalState("unavailable", "PRODUCT_DETAIL_RUNTIME_UNAVAILABLE");
    }

    run.stopping = true;
    clearTimeout(run.startupTimer);

    let closed = false;
    if (run.ready && snapshot.origin) {
      try {
        await Promise.race([
          requestShutdown({
            url: `${snapshot.origin}/internal/shutdown`,
            controlToken: run.controlToken,
            timeoutMs: stopTimeoutMs
          }),
          new Promise((_, reject) => {
            setTimeout(() => reject(new Error("shutdown request timed out")), stopTimeoutMs);
          })
        ]);
        closed = await waitForClose(run, stopTimeoutMs);
      } catch {
        closed = run.closed;
      }
    }

    if (!closed) {
      killRun(run);
      closed = await waitForClose(run, stopTimeoutMs);
    }

    if (!closed && !run.closed && platform === "win32" && Number.isInteger(run.child?.pid) && run.child.pid > 0) {
      clearTimeout(run.treeKillTimer);
      run.treeKillTimer = null;
      try {
        await killProcessTree(run.child.pid);
      } catch {
        // Handled by the bounded stop timeout below.
      }
      closed = await waitForClose(run, stopTimeoutMs);
    }

    if (!closed) {
      // Allow subsequent stop/restart retries to re-attempt termination instead of sticking permanently.
      run.killRequested = false;
      const result = setTerminalState("failed", "PRODUCT_DETAIL_STOP_TIMEOUT");
      record("failed", run);
      if (typeof run.settleStart === "function") run.settleStart(result);
      return result;
    }
    const result = setTerminalState("stopped");
    if (typeof run.settleStart === "function") run.settleStart(result);
    return result;
  }

  function stop() {
    if (stopPromise) return stopPromise;
    stopPromise = performStop().finally(() => {
      stopPromise = null;
    });
    return stopPromise;
  }

  async function restart() {
    const stopped = await stop();
    if (disposed || stopped.state !== "stopped") return stopped;
    return start();
  }

  async function dispose() {
    disposed = true;
    const result = await stop();
    listeners.clear();
    return result;
  }

  function onUpdate(listener) {
    if (typeof listener !== "function") return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return {
    async prepareUpdate(hold) {
      if (!currentRun || currentRun.closed) return { busy: false };
      if (snapshot.state !== "ready") return { busy: true };
      return new Promise((resolve, reject) => {
        const body = JSON.stringify({ hold: hold === true });
        const target = new URL("/internal/update-state", snapshot.origin);
        const req = http.request(target, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-xiaoxi-control-token": currentRun.controlToken } }, res => {
          let text = ""; res.setEncoding?.("utf8"); res.on("data", chunk => { text += chunk; if (text.length > 16384) req.destroy(Error("update_state_invalid")); });
          res.on("end", () => { try { if (res.statusCode !== 200) throw Error("update_state_unavailable"); resolve(JSON.parse(text)); } catch (error) { reject(error); } });
        });
        req.setTimeout(5000, () => req.destroy(Error("update_state_timeout"))); req.on("error", reject); req.end(body);
      });
    },
    // What the running detail task is doing, for the mascot. Null whenever it cannot be read.
    async refineActivity() {
      if (!currentRun || currentRun.closed || snapshot.state !== "ready") return null;
      return new Promise((resolve) => {
        const req = http.request(new URL("/internal/refine-activity", snapshot.origin), { method: "GET", headers: { "x-xiaoxi-control-token": currentRun.controlToken } }, (res) => {
          let text = "";
          res.setEncoding?.("utf8");
          res.on("data", (chunk) => { text += chunk; if (text.length > 16384) req.destroy(); });
          res.on("end", () => { try { resolve(res.statusCode === 200 ? JSON.parse(text) : null); } catch { resolve(null); } });
          res.on("close", () => resolve(null)); // A connection cut mid-reply never reaches "end".
        });
        req.setTimeout(3000, () => req.destroy());
        req.on("error", () => resolve(null));
        req.end();
      });
    },
    dispose,
    onUpdate,
    restart,
    start,
    status,
    stop
  };
}

module.exports = {
  createProductDetailSidecar,
  defaultShutdownRequest,
  parseReadyLine,
  sanitizeProviderEnvironment,
  prepareRuntimeLaunch,
  summarizeStderr
};
