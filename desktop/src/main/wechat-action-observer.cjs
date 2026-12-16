"use strict";
const crypto = require("node:crypto");
const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { inputWindow } = require("../shared/wechat-foreground.cjs");
const { calls, operations, kinds, receipts, reasons, windowStates } = require("../shared/wechat-action-proof.cjs");

const observers = new WeakMap();
const idle = { step() {}, window() {}, receipt() {}, finish() {}, diagnostic() {} };
const time = () => Math.round(performance.timeOrigin + performance.now());

// The main thread forwards only enums, small counters and sanitized window metadata.
// The watchdog owns its clock and log file. It can never grant a click or cancel a receipt.
function createWechatObserver({ rootDir, logger, onIssue, timeoutMs = 15000, pauseMs = 3000, heartbeatMs = 500 }) {
  let thread, stopped = false, sequence = 0, outstanding = 0;
  const run = crypto.randomUUID();
  function send(data) {
    if (stopped) return;
    try {
      if (!thread) {
        thread = new Worker(path.join(__dirname, "wechat-action-journal.cjs"), {
          workerData: { file: path.join(rootDir, "logs", "wechat-actions.jsonl"), run, timeoutMs, pauseMs, heartbeatMs }
        });
        thread.on("message", message => {
          if (message.ping) { try { thread.postMessage({ pong: true }); } catch {} return; }
          if (message.ack) outstanding = Math.max(0, outstanding - 1);
          if (!stopped && message.issue) { try { onIssue(message.issue); } catch {} }
        });
        thread.on("error", () => { stopped = true; });
        thread.on("exit", () => { stopped = true; });
        thread.unref();
      }
      thread.postMessage({ ...data, at: time() });
      outstanding++;
    } catch { stopped = true; }
  }
  function start(operation, kind, signal, traceId) {
    if (stopped || outstanding >= 128 || !operations.has(operation) || !kinds.has(kind)) return idle;
    const id = ++sequence;
    const trace = /^[a-f0-9-]{36}$/iu.test(traceId || "") ? traceId : crypto.randomUUID();
    send({ id, event: "begin", operation, kind, trace });
    let ended = false;
    const stop = () => send({ id, event: "stop_requested" });
    if (signal?.aborted) stop();
    else signal?.addEventListener?.("abort", stop, { once: true });
    const step = (stage, event = "start") => {
      if (!ended && calls.has(stage) && ["start", "ok", "fail", "returned"].includes(event) && outstanding < 192) send({ id, stage, event });
    };
    return {
      step,
      diagnostic({ stage, phase, ok, click_time_ms } = {}) {
        if (!ended && phase === "finish" && Number.isSafeInteger(click_time_ms) && outstanding < 192) {
          send({ id, event: "receipt", receipt: "clicked", actionAt: click_time_ms });
        }
        if (phase === "start") step(stage);
        // The image driver reports the return of a substage even while unwinding a failure.
        else if (phase === "finish") step(stage, ok === true ? "ok" : ok === false ? "fail" : "returned");
        else if (phase === "exception") step(stage, "fail");
      },
      window(status) {
        if (!ended && outstanding < 192 && windowStates.has(status)) send({ id, event: "window", status });
      },
      receipt(status) {
        if (!ended && outstanding < 192 && receipts.has(status)) send({ id, event: "receipt", receipt: status });
      },
      finish(result = {}) {
        if (ended) return;
        ended = true;
        signal?.removeEventListener?.("abort", stop);
        try {
          const reason = result?.primary_reason || result?.blocked_reason || result?.reason || result?.state?.blocked_reason;
          const attempted = result?.send_attempted ?? result?.real_action_attempted ?? result?.sendAttempted ?? result?.actionAttempted;
          const receipt = result?.send_result || result?.state?.real_send_status || (result?.no_op === true
            ? "not_attempted" : result?.status === "verified" && result?.ok && attempted === true ? "sent_verified" : result?.status);
          const actionAt = Date.parse(result?.send_clicked_at || result?.action_clicked_at || "");
          send({ id, event: "end", ok: result?.ok === true,
            reason: reasons.has(reason) ? reason : "", attempted: typeof attempted === "boolean" ? attempted : null,
            receipt: receipts.has(receipt) ? receipt : "", actionAt: Number.isFinite(actionAt) ? actionAt : 0,
            window: inputWindow(result) });
        } catch { send({ id, event: "end", reason: "observer_exception" }); }
      }
    };
  }
  const api = { start, close() {
    if (observers.get(logger) === api) observers.delete(logger);
    if (!stopped && thread) { try { thread.postMessage({ close: true }); } catch {} }
    stopped = true;
  } };
  observers.set(logger, api);
  return api;
}

function beginWechatAction(logger, operation, kind, signal, traceId) {
  try { return observers.get(logger)?.start(operation, kind, signal, traceId) || idle; }
  catch { return idle; }
}
async function observeWechatAction(logger, operation, kind, signal, action, traceId) {
  const observation = beginWechatAction(logger, operation, kind, signal, traceId);
  try {
    const result = await action(observation);
    observation.finish(result);
    return result;
  } catch (error) {
    observation.finish({ reason: "observer_exception" });
    throw error;
  }
}

module.exports = { beginWechatAction, observeWechatAction, createWechatObserver };
