"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const { cleanObservation } = require("../shared/wechat-action-proof.cjs");
const { blockingWindow } = require("../shared/wechat-foreground.cjs");

const { file, run, timeoutMs, pauseMs, heartbeatMs } = workerData;
const ACTION_STAGE_TIMEOUT_MS = Object.freeze({
  "click-search-result-dry-run": 35_000,
  "vision_search": 35_000,
  "vision_title": 35_000,
  "image_send": 35_000,
  "visual_send": 35_000,
  "prepare_window": 25_000,
  "restore_chat": 20_000
});
const PAUSE_STAGE_TIMEOUT_MS = Object.freeze({
  "wait_step": 10_000,
  "close_permit": 5_000
});
function stageBudgetMs(row) {
  const currentStage = row.stack.at(-1) || row.operation;
  if (row.operation === "pause") {
    return pauseMs >= 3000 && PAUSE_STAGE_TIMEOUT_MS[currentStage]
      ? Math.max(pauseMs, PAUSE_STAGE_TIMEOUT_MS[currentStage])
      : pauseMs;
  }
  return timeoutMs >= 15000 && ACTION_STAGE_TIMEOUT_MS[currentStage]
    ? Math.max(timeoutMs, ACTION_STAGE_TIMEOUT_MS[currentStage])
    : timeoutMs;
}
function isTimedOut(row, at) {
  if (at - row.since >= stageBudgetMs(row)) return true;
  if (row.operation !== "pause" && timeoutMs >= 15000 && at - row.started >= Math.max(timeoutMs * 4, 60_000)) return true;
  return false;
}
const time = () => Math.round(performance.timeOrigin + performance.now());
const active = new Map(), counts = new Map();
let bytes = 0, lastBeat = 0, pingAt = 0, day = "";
try {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  bytes = fs.statSync(file).size;
} catch {}
function append(row, event, at, observation) {
  try {
    const line = JSON.stringify({ at, id: row.id, run, event, operation: row.operation, kind: row.kind, stage: row.stage,
      ...(observation ? { observation } : {}) }) + "\n";
    if (bytes + Buffer.byteLength(line) > 1024 * 1024) {
      fs.renameSync(file, file + ".1");
      bytes = 0;
    }
    fs.appendFileSync(file, line);
    bytes += Buffer.byteLength(line);
  } catch { /* Recording is best effort, even on a full disk. */ }
}
function note(row, stage, event, at, receipt) {
  row.timeline.push({ stage, event, ms: Math.max(0, at - row.started), receipt });
  if (row.timeline.length > 16) row.timeline.splice(1, 1);
}
function snapshot(row, status, at) {
  const waiting = row.stack.at(-1) || row.operation;
  const timedOut = Boolean(row.timeout);
  const terminal = status !== "timeout";
  const paused = Boolean(row.paused);
  const related = row.related;
  const automation = row.operation === "pause" ? related?.automation || (related?.automationStarted ? "pending" : "not_observed")
    : !row.automationStarted ? "not_observed" : status === "timeout" ? "no_return" : timedOut ? "late_return" : "returned";
  row.automation = automation;
  const proof = cleanObservation({
    ...row, status, elapsed_ms: Math.max(0, at - row.started), timed_out: timedOut, late_return: terminal && timedOut,
    stage: row.timeout || row.failed || row.stage, pending_stage: terminal ? "" : waiting,
    main_status: status === "timeout" && at - lastBeat > heartbeatMs * 3 ? "heartbeat_missing" : "responding",
    automation_status: automation,
    wechat_status: related?.wechat_status || row.wechat_status,
    pause_requested: paused,
    pause_ms: paused ? row.paused - row.started : undefined,
    click_ms: row.actionAt ? row.actionAt - row.started : undefined,
    // A late receipt does not establish that the click itself was late.
    late_action: related ? related.lateAction || "unknown" : !paused || row.attempted === false ? "none"
      : row.actionAt >= row.started && row.actionAt <= at ? (row.actionAt === row.paused ? "possible" : row.actionAt > row.paused ? "confirmed" : "none")
      : row.lateReceipt || row.attempted === true && !row.clickedBeforePause ? "possible"
      : row.clickedBeforePause ? "none" : "unknown"
  });
  row.lateAction = proof.late_action;
  if (status === "timeout") row.deadline = { stage: proof.pending_stage, last_success: proof.last_success, ms: proof.elapsed_ms,
    main_status: proof.main_status, automation_status: proof.automation_status, wechat_status: proof.wechat_status };
  append(row, status, at, proof);
  if (row.code) parentPort.postMessage({ issue: { run, trace: row.trace, id: row.id, code: row.code, at, proof } });
}
function timeout(row, at) {
  if (row.timeout) return;
  row.timeout = row.stack.at(-1) || row.operation;
  row.reason = "operation_timeout";
  row.code = "operation_timeout";
  note(row, row.timeout, "timeout", at);
  snapshot(row, "timeout", at);
}
function receive(msg) {
  if (msg.close) { clearInterval(tick); parentPort.close(); return; }
  const { at, id, event, stage } = msg;
  lastBeat = time();
  if (msg.pong) { pingAt = 0; return; }
  if (event === "begin") {
    if (active.size >= 32) return;
    const today = new Date(at).toISOString().slice(0, 10);
    if (today !== day) { day = today; counts.clear(); }
    const scenario = msg.operation + "." + msg.kind;
    counts.set(scenario, (counts.get(scenario) || 0) + 1);
    const row = { schema: 1, id, trace: msg.trace, operation: msg.operation, kind: msg.kind, attempt_count: counts.get(scenario),
      started: at, stage: msg.operation, since: at, stack: [], timeline: [], wechat_status: "unknown" };
    if (row.operation === "pause") row.paused = at;
    active.set(id, row);
    note(row, row.stage, "start", at);
    append(row, "start", at);
    return;
  }
  const row = active.get(id);
  if (!row) return;
  if (isTimedOut(row, at)) timeout(row, at);
  if (event === "window") { row.wechat_status = msg.status; return; }
  if (event === "stop_requested") {
    row.paused ||= at;
    // Only correlate an abort delivered during this permit closure, not an earlier task.
    for (const pause of active.values()) {
      if (pause.operation === "pause" && pause.stack.at(-1) === "close_permit") pause.related = row;
    }
    note(row, row.stage, event, at);
    return;
  }
  if (event === "receipt") {
    if (msg.actionAt) row.actionAt = msg.actionAt;
    if (row.receipt === "sent_verified" || (row.attempted && msg.receipt === "not_attempted")) return;
    row.receipt = msg.receipt;
    if (["clicked","sent_verified"].includes(msg.receipt)) {
      row.attempted = true;
      if (!row.paused) row.clickedBeforePause = true;
      else if (!row.clickedBeforePause) row.lateReceipt = true;
    } else if (msg.receipt === "not_attempted") row.attempted = false;
    note(row, row.stage, event, at, msg.receipt);
    return;
  }
  if (event !== "end") {
    row.stage = stage;
    row.since = at;
    if (event === "start") {
      if (stage !== "window_probe" && row.operation !== "pause") row.automationStarted = true;
      if (row.stack.length < 16) row.stack.push(stage);
    } else {
      const i = row.stack.lastIndexOf(stage);
      if (i >= 0) row.stack.splice(i, 1);
      if (event === "ok") row.last_success = stage;
      else if (event === "fail") row.failed ||= stage;
    }
    note(row, stage, event, at);
    return;
  }
  active.delete(id);
  Object.assign(row, msg.window);
  row.actionAt ||= msg.actionAt;
  row.reason = msg.reason || row.reason;
  if (msg.receipt && row.receipt !== "sent_verified" && !(row.attempted && msg.receipt === "not_attempted")) row.receipt = msg.receipt;
  if (["clicked", "sent_verified"].includes(row.receipt) || row.attempted === true || row.actionAt) row.attempted = true;
  else if (row.receipt === "outcome_unknown") row.attempted = msg.attempted === true ? true : null;
  else if (typeof msg.attempted === "boolean") row.attempted = msg.attempted;
  if (row.attempted === false) row.receipt = "not_attempted";
  if (row.reason === "wechat_window_unresponsive") row.wechat_status = "hung";
  if (msg.ok && !row.timeout) row.last_success = row.operation;
  if (row.reason === "wechat_response_check_failed" && row.wechat_status === "ready") row.wechat_status = "probe_failed";
  if (!row.code) {
    if (blockingWindow(row)) row.code = "wechat_foreground_obstructed";
    else if (row.paused && row.attempted && !row.clickedBeforePause) {
      row.code = row.actionAt > row.paused && row.actionAt <= at ? "wechat_action_after_pause" : "wechat_receipt_after_pause";
    }
    else if (["wechat_window_unresponsive","wechat_response_check_failed","observer_exception"].includes(row.reason)) row.code = row.reason;
    else if (!msg.ok && !row.paused && row.operation === "open_moments") row.code = row.reason || "moments_open_failed";
    else if (row.receipt === "outcome_unknown") row.code = "outcome_unknown";
  }
  const end = row.timeout ? "late_return" : msg.ok ? "end" : "fail";
  note(row, row.operation, end, at);
  snapshot(row, end, at);
}
const tick = setInterval(() => {
  if (!active.size) return;
  const now = time();
  if (!pingAt) { pingAt = now; parentPort.postMessage({ ping: true }); }
  for (const row of active.values()) {
    if (isTimedOut(row, now)) timeout(row, now);
    if (row.timeout && now - row.since > 600000) active.delete(row.id);
  }
}, heartbeatMs);
parentPort.on("message", msg => {
  if (!msg.close && !msg.pong) parentPort.postMessage({ ack: true });
  receive(msg);
});
