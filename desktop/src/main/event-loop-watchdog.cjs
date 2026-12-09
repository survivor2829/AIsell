// @ts-check
"use strict";

const { performance } = require("node:perf_hooks");

/**
 * Monitors the Electron main process event loop and records a diagnostic event
 * whenever synchronous work freezes the loop past warnLagMs.
 */
function startEventLoopWatchdog(options = {}) {
  const logger = options.logger;
  const intervalMs = Math.max(100, Number(options.intervalMs) || 1000);
  const warnLagMs = Math.max(100, Number(options.warnLagMs) || 1500);
  const errorLagMs = Math.max(warnLagMs, Number(options.errorLagMs) || 5000);
  const cooldownMs = Math.max(0, Number(options.cooldownMs) || 60_000);

  let lastTick = performance.now();
  let lastLoggedAt = -Infinity;

  const timer = setInterval(() => {
    const now = performance.now();
    const lagMs = now - lastTick - intervalMs;
    lastTick = now;
    if (lagMs >= warnLagMs && now - lastLoggedAt >= cooldownMs) {
      lastLoggedAt = now;
      try {
        logger?.event?.(
          "app",
          "main_thread_lag",
          { lag_ms: Math.round(lagMs) },
          { level: lagMs >= errorLagMs ? "error" : "warn", code: "main_thread_lag", trace: true }
        );
      } catch { /* Watchdog telemetry must never disrupt the app. */ }
    }
  }, intervalMs);
  timer.unref?.();

  return {
    stop() {
      clearInterval(timer);
    }
  };
}

module.exports = { startEventLoopWatchdog };
