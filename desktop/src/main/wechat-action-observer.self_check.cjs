"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { createFailureCapsules } = require("./failure-capsule.cjs");
const { createWechatWorkflowController } = require("./wechat-workflow.cjs");
const { createWechatResponseGuard, guardWechatSend, guardMomentsOpen } = require("./wechat-response-guard.cjs");

async function run() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wechat-observation-"));
  const logger = { event() {}, subscribe: () => () => {} };
  const uploaded = [];
  let screens = 0;
  const capsules = createFailureCapsules({
    rootDir, logger, environment: () => ({ version: "1.2.3", title: "PRIVATE" }),
    captureScreen: () => { screens++; },
    observerOptions: { timeoutMs: 180, pauseMs: 125, heartbeatMs: 20 },
    isEnabled: () => true, identity: () => ({ version: "1.2.3" }),
    network: { request: async (route, { body }) => {
      if (route !== "/v1/capsules") throw Error("Unexpected upload");
      uploaded.push(body.capsule);
      return { id: body.capsule.id };
    } }
  });
  const journal = path.join(rootDir, "logs", "wechat-actions.jsonl");
  const lines = () => {
    if (!fs.existsSync(journal)) return [];
    return fs.readFileSync(journal, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line));
  };
  async function observed(operation, event, stage) {
    for (let i = 0; i < 240; i++) {
      const row = lines().find(r => r.operation === operation && r.event === event && (!stage || r.stage === stage));
      if (row) return row.observation;
      await delay(15);
    }
    assert.fail(operation + " did not record " + event);
  }
  capsules.start();
  try {
    const guard = createWechatResponseGuard({ probe: async () => "ready" });
    const hold = () => {
      let release;
      const wait = new Promise(resolve => { release = resolve; });
      return { wait, release };
    };
    const open = hold();
    const opened = guardMomentsOpen(() => open.wait, guard, logger)({ title: "PRIVATE" });
    const before = await observed("open_moments", "timeout");
    assert.equal(before.pending_stage, "open_window");
    assert.equal(before.last_success, "window_probe");
    assert.equal(before.wechat_status, "ready");
    assert.equal(before.automation_status, "no_return");
    assert.equal(before.main_status, "responding");
    open.release({ ok: true, text: "PRIVATE" });
    assert.equal((await opened).ok, true);
    assert.equal((await observed("open_moments", "late_return")).deadline.stage, "open_window");

    const send = hold(), entered = hold(), pause = hold(), stop = new AbortController();
    const result = guardWechatSend(async args => {
      await args.checkWechatResponse({});
      args.onDiagnostic({ stage: "send_click", phase: "start", title: "PRIVATE" });
      entered.release();
      return send.wait;
    }, guard, null, logger)({ signal: stop.signal, message: "PRIVATE" });
    await entered.wait;
    await observed("send", "start");
    // The external observer must keep time and write even if this event loop stops.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
    const blocked = await observed("send", "timeout");
    assert.equal(blocked.main_status, "heartbeat_missing");
    assert.equal(blocked.pending_stage, "send_click");
    const controller = createWechatWorkflowController({ logger, rootDir, autoSchedule: false,
      autoReplyDir: path.join(rootDir, "reply"), activeTouchDir: path.join(rootDir, "touch"), momentsDir: path.join(rootDir, "moments"),
      reply: { pauseWorkflow: () => pause.wait } });
    const pausing = controller.pause();
    stop.abort();
    const pending = await observed("pause", "timeout");
    assert.equal(pending.pending_stage, "pause_reply");
    assert.equal(pending.last_success, "wait_step");
    send.release({ ok: true, send_attempted: true, state: { real_send_status: "sent_verified" } });
    assert.equal((await result).ok, true);
    const late = await observed("send", "late_return");
    assert.equal(late.deadline.main_status, "heartbeat_missing");
    assert.equal(late.pause_requested, true);
    assert.equal(late.late_action, "possible", "receipt alone does not prove a late click");
    assert.equal(late.receipt, "sent_verified");
    pause.release();
    await pausing;
    await observed("pause", "late_return");

    const external = { ok: false, blocked_reason: "target_changed", send_attempted: false,
      safety_diagnostics: { foreground_process: "media_container", foreground_class: "Overlay", foreground_title: "PRIVATE" } };
    await guardWechatSend(async () => external, guard, null, logger)({});
    await observed("send", "fail");
    for (let i = 0; i < 100 && uploaded.length < 7; i++) await delay(15);
    await capsules.flush();
    const last = [...new Map(uploaded.map(doc => [doc.id, doc])).values()];
    assert.equal(last.length, 4, "each timeout and terminal update must share one capsule");
    assert.ok(last.every(doc => doc.occurrences === 1 && !doc.attachments.length));
    const proof = last.find(doc => doc.code === "wechat_foreground_obstructed").details.observation;
    assert.equal(proof.foreground_process, "media_container");
    assert.equal(proof.wechat_status, "obstructed");
    assert.equal(proof.receipt, "not_attempted");
    assert.equal(screens, 0);
    // The outer image send is still pending. Identify the exact sub-call, even when a later
    // result adds a search mode that was not known at the initial deadline.
    await guardWechatSend(async args => {
      args.onDiagnostic({ stage: "image_send", phase: "start" });
      args.onDiagnostic({ stage: "click_send", phase: "start" });
      args.onDiagnostic({ stage: "click_send", phase: "finish" });
      args.onDiagnostic({ stage: "post_confirm", phase: "start" });
      const stalled = await observed("send", "timeout", "post_confirm");
      assert.equal(stalled.pending_stage, "post_confirm");
      assert.ok(stalled.timeline.some(step => step.stage === "click_send" && step.event === "returned"));
      return { ok: false, send_attempted: null, state: { real_send_status: "outcome_unknown" },
        safety_diagnostics: { search_mode: "uia_value" } };
    }, guard, null, logger, "image")({});
    const image = await observed("send", "late_return", "post_confirm");
    assert.equal(image.receipt, "outcome_unknown");
    assert.equal(image.deadline.stage, "post_confirm");
    // Receipt delivery always follows Pause here. Only the native click time distinguishes the cases.
    const { observeSendStage } = require("../shared/wechat-send-diagnostics.cjs");
    for (const after of [false, true]) {
      const pauseClick = new AbortController();
      await guardWechatSend(async args => {
        await observeSendStage(args, "send_click", async () => {
          await delay(15);
          if (after) pauseClick.abort();
          await delay(15);
          const send_clicked_at = new Date().toISOString();
          await delay(15);
          if (!after) pauseClick.abort();
          return { ok: true, sendAttempted: true, send_clicked_at };
        });
        return { ok: true, send_attempted: true, state: { real_send_status: "sent_verified" } };
      }, guard, null, logger)({ signal: pauseClick.signal });
    }
    for (let i = 0; i < 120 && !uploaded.some(doc => doc.code === "wechat_action_after_pause"); i++) await delay(12);
    const delayed = uploaded.find(doc => doc.code === "wechat_receipt_after_pause").details.observation;
    const after = uploaded.find(doc => doc.code === "wechat_action_after_pause").details.observation;
    assert.equal(delayed.late_action, "none");
    assert.equal(after.late_action, "confirmed");
    assert.ok(delayed.click_ms < delayed.pause_ms && after.click_ms > after.pause_ms);
    const docs = [...new Map(uploaded.map(capsule => [capsule.id, { capsule, client: { version: "1.2.3", channel: "test", installId: "PRIVATE" } }])).values()];
    const { tickets } = await require("../../scripts/issue-tickets.cjs").writeTickets({ out: rootDir, capsules: docs });
    const imageCases = tickets.filter(t => t.stage === "post_confirm");
    assert.equal(imageCases.length, 1);
    assert.equal(imageCases[0].failures, 1);
    assert.equal(imageCases[0].priority, "P0");
    assert.ok(tickets.some(t => t.observation?.late_action === "confirmed" && t.priority === "P0"));
    assert.ok(tickets.some(t => t.input.obstructed && t.results.guard_pass === 1));
    assert.doesNotMatch(JSON.stringify([lines(), uploaded, tickets]), /PRIVATE/);
  } finally {
    capsules.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }

  // Production-budget stage alignment: vision_search gets 35s, pause close_permit stays tight at 5s, and deadlocks hit total cap.
  const journalSource = fs.readFileSync(path.join(__dirname, "wechat-action-journal.cjs"), "utf8");
  assert.match(journalSource, /ACTION_STAGE_TIMEOUT_MS[\s\S]*"vision_search":\s*35_000/);
  assert.match(journalSource, /PAUSE_STAGE_TIMEOUT_MS[\s\S]*"close_permit":\s*5_000/);
  assert.match(journalSource, /function isTimedOut\(row, at\)/);
}

run().then(() => console.log("WeChat independent action observer self-check passed")).catch(e => { console.error(e); process.exitCode = 1; });
