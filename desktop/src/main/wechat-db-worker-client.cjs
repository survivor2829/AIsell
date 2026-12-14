// @ts-check
"use strict";

const path = require("node:path");
const { Worker } = require("node:worker_threads");

const DEFAULT_TIMEOUT_MS = 45_000;

/**
 * Manages a single persistent background worker thread for all WeChat SQLite
 * decryption & scan queries, ensuring the Electron main process event loop
 * is never blocked by DPAPI or AES-256-CBC SQLCipher operations.
 */
function createWechatDbWorkerClient(options = {}) {
  const rootDir = String(options.rootDir || "");
  const logger = options.logger;
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS);
  const workerFile = path.join(__dirname, "wechat-db-worker.cjs");

  /** @type {Worker | null} */
  let worker = null;
  let disposed = false;
  let nextId = 1;
  /** @type {Promise<any>} */
  let queue = Promise.resolve();
  /** @type {{ id: number; resolve: (v: any) => void; reject: (e: any) => void; timer: NodeJS.Timeout } | null} */
  let pending = null;

  function teardownWorker(reason) {
    const active = pending;
    pending = null;
    if (active) {
      clearTimeout(active.timer);
      active.reject(reason instanceof Error ? reason : new Error(String(reason || "wechat_db_worker_terminated")));
    }
    const current = worker;
    worker = null;
    if (current) {
      current.removeAllListeners();
      void current.terminate().catch(() => {});
    }
  }

  function ensureWorker() {
    if (worker) return worker;
    const child = new Worker(workerFile);
    child.unref?.();
    child.on("message", (msg) => {
      if (!pending || msg?.id !== pending.id) return;
      const current = pending;
      pending = null;
      clearTimeout(current.timer);
      if (msg.ok) current.resolve(msg.result);
      else current.reject(new Error(String(msg.error || "wechat_db_worker_failed")));
    });
    child.on("error", (error) => {
      try {
        logger?.event?.("app", "wechat_db_worker_error", { error: String(error?.message || error) }, { level: "error", code: "wechat_db_worker_error" });
      } catch {}
      teardownWorker(error);
    });
    child.on("exit", (code) => {
      if (worker === child) {
        if (!disposed && code !== 0) {
          try {
            logger?.event?.("app", "wechat_db_worker_exited", { exit_code: code }, { level: "error", code: "wechat_db_worker_exited" });
          } catch {}
        }
        teardownWorker(new Error(`wechat_db_worker_exited_${code}`));
      }
    });
    worker = child;
    return child;
  }

  function dispatch(action, payload) {
    if (disposed) return Promise.reject(new Error("wechat_db_worker_disposed"));
    const run = () => new Promise((resolve, reject) => {
      if (disposed) {
        reject(new Error("wechat_db_worker_disposed"));
        return;
      }
      const id = nextId++;
      const child = ensureWorker();
      const timer = setTimeout(() => {
        if (pending && pending.id === id) {
          try {
            logger?.event?.("app", "wechat_db_worker_timeout", { action, timeout_ms: timeoutMs }, { level: "error", code: "wechat_db_worker_timeout" });
          } catch {}
          teardownWorker(new Error(`wechat_db_worker_timeout:${action}`));
        }
      }, timeoutMs);
      timer.unref?.();
      pending = { id, resolve, reject, timer };
      child.postMessage({ id, action, payload: { dataRoot: rootDir, ...payload } });
    });
    const next = queue.then(run, run);
    queue = next.catch(() => {});
    return next;
  }

  function touchScan(params = {}) {
    return dispatch("touchScan", {
      minSentSec: params.minSentSec,
      requests: Array.isArray(params.requests) ? params.requests : []
    });
  }

  function autoReplyScan(params = {}) {
    return dispatch("autoReplyScan", {
      sinceSec: params.sinceSec,
      wxids: Array.isArray(params.wxids) ? params.wxids : []
    });
  }

  function momentsScan(params = {}) {
    return dispatch("momentsScan", {
      sinceSec: params.sinceSec
    });
  }

  function dispose() {
    disposed = true;
    teardownWorker(new Error("wechat_db_worker_disposed"));
  }

  return {
    touchScan, autoReplyScan, momentsScan, dispose,
    momentsTimelinePosts: () => dispatch("momentsTimelinePosts", {}),
    confirmSent: (username, sinceSeconds, part) => dispatch("confirmSent", { username, sinceSeconds, part })
  };
}

module.exports = { createWechatDbWorkerClient };
