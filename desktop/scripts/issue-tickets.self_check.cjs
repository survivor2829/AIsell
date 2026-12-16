"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ticketPull } = require("./issues-pull.cjs");
const { compareTickets } = require("./issue-tickets.cjs");

async function run() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "repair-tickets-"));
  const now = new Date("2026-12-14T12:00:00Z");
  const client = { installId: "private-device", channel: "test", version: "1.2.3" };
  const window = { foreground_process: "media_container", foreground_class: "DemoOverlay", foreground_external: true,
    foreground_title: "private-title", input_phase: "search_query_input", search_mode: "keyboard" };
  const observation = { schema: 1, operation: "send", kind: "image", stage: "executor", last_success: "window_probe",
    main_status: "responding", automation_status: "returned", wechat_status: "obstructed", attempted: false,
    timeline: [{ stage: "executor", event: "start", ms: 12, text: "private-message" }], receipt: "not_attempted", ...window };
  const record = (id, code, occurrences, details = {}, extra = {}) => ({
    client, nickname: "private-name", capsule: { id: "private-" + id, module: "active_touch", code,
      details, occurrences, message: "private-text", createdAt: now.toISOString(), environment: { displays: [{ scale: 2 }] }, ...extra }
  });
  const overlay = (id, attempts) => record(id, "wechat_foreground_obstructed", 2,
    { scenario: "send.image", run: "private-run", observation: { ...observation, attempt_count: attempts } });
  const cases = [record(1, "duplicate_send", 1), record(2, "wrong_recipient", 2), record(3, "accidental_unlike", 1),
    overlay(4, 4), overlay(4, 4), overlay(5, 7), { ...overlay(6, 3), client: { ...client, installId: "private-second" } },
    record(7, "wechat_target_changed", 100, { scenario: "touch", ...window }), record(8, "wechat_target_changed", 3, { scenario: "touch", ...window }),
    record(9, "private-name", 8, { title: "private-title", rule_id: "private-rule", foreground_process: "wxid_private", hit_class: "12345678901" }),
    record(10, "operation_timeout", 1, { observation: { ...observation, kind: "text", receipt: "clicked",
      attempted: true, timed_out: true, pending_stage: "send_click", automation_status: "no_return" } }),
    record(11, "private-old", 99, {}, { createdAt: "2025-01-01T12:00:00Z" })];
  const health = [{ ...client, module: "active_touch", scenario: "touch", batches: 134 }];
  health.push({ ...health[0], channel: "prod", batches: 999 }, { ...health[0], scenario: "other", batches: 999 });
  try {
    const { tickets, cohort } = await ticketPull({ out, now, collect: async req => {
      assert.ok(req.ticketsOnly && req.since === now.getTime() / 1000 - 7 * 86400);
      return { capsules: cases, scenarioHealth: health };
    } });
    assert.equal(tickets.length, 7);
    assert.ok(tickets.slice(0, 4).every(t => t.priority === "P0"));
    assert.equal(tickets[0].risk, "可能误发");
    assert.equal(tickets[4].devices, 2, "more installations rank ahead of more occurrences");
    assert.equal(tickets[4].attempts, 10, "same-session counters are maxima per device, not sums of snapshots");
    assert.equal(tickets[4].failures, 6, "one capsule delivered twice is one source");
    assert.equal(tickets[5].attempts, 134, "do not count a scenario denominator twice or mix channels");
    assert.equal(tickets[6].attempts, null);
    const markdown = fs.readFileSync(path.join(out, "repair-tickets.md"), "utf8");
    assert.match(markdown, /media_container/);
    assert.match(markdown, /send_click/);
    assert.match(markdown, /保护逻辑通过/);
    assert.doesNotMatch(markdown + JSON.stringify(tickets) + fs.readFileSync(path.join(out, "replays", cohort + ".json"), "utf8"),
      /private|wxid|12345678|已验证|已修复/iu);
    const original = await compareTickets({ out, cohort });
    assert.equal(original.cases, 10);
    assert.equal(original.blocked, 0);
    assert.ok(original.insufficient > 0);
    const changed = await compareTickets({ out, cohort, replaySafety: async () => [{ rule: "foreground", pass: false }] });
    assert.ok(changed.blocked > 0 && changed.changed > 0, "regressing the guard fails the same frozen inputs");
    await assert.rejects(ticketPull({ out, now, offline: true, collect: () => assert.fail("must stay offline") }), /ENOENT/);
    // A local input changed after the first pass must not produce a comparable result.
    const id = "10000000-0000-4000-8000-000000000001";
    const folder = path.join(out, "capsules", id);
    fs.mkdirSync(folder, { recursive: true });
    const originalFile = path.join(folder, "capsule.json");
    fs.writeFileSync(originalFile, JSON.stringify(record("fixture", "narrated_copy_too_long", 1, {
      reason: "rebalance_no_fit", speech_ms: 2000, pauses_ms: 0, footage_ms: 5000, total_overrun_ms: -3000,
      phrase_speech_ms: [2000], segment_ms: [5000]
    }, { schema: 1, id, module: "content_engine" })));
    const snapshot = await ticketPull({ out, now, offline: true });
    fs.appendFileSync(originalFile, " ");
    const stale = await compareTickets({ out, cohort: snapshot.cohort });
    assert.equal(stale.results[0].after, "evidence_changed");
    assert.equal(stale.blocked, 1);
    fs.appendFileSync(path.join(out, "replays", cohort + ".json"), " ");
    await assert.rejects(compareTickets({ out, cohort }), /改写/);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
}
run().then(() => console.log("Offline tickets: ordering, cohort counts, redaction, fixed-sample replay and regression detection passed"))
  .catch(e => { console.error(e); process.exitCode = 1; });
