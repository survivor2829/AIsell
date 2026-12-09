"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const catalog = require("./wechat-rule-catalog.json");
const {
  FAILURE_CLASSIFICATIONS,
  workflowPolicies,
  classifyWechatFailure,
  classifyWechatFailureReason,
  normalizeFailureReasonCode
} = require("./wechat-failure-policy.cjs");
const {
  AUTO_REPLY_TRANSITIONS,
  DELIVERY_TERMINAL_STATES,
  MOMENTS_CAMPAIGN_TRANSITIONS,
  NON_RETRYABLE_TOUCH_ROW_STATES,
  TOUCH_RECOVERY_CONSTANTS,
  TOUCH_TASK_TRANSITIONS,
  UNCERTAIN_SEND_STATES,
  WORKFLOW_TASK_TRANSITIONS,
  assertTransition,
  canMutateDeliveryState,
  canTransition,
  isNonRetryableTouchRow,
  isTerminalDeliveryState,
  isUncertainDeliveryState
} = require("./wechat-module-state.cjs");
const { createFailureCapsules, withoutProfilePath } = require("../main/failure-capsule.cjs");

function makePrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function withCapsuleHarness(run, options = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-inv-"));
  let currentNow = options.startMs ?? Date.parse("2026-12-09T02:00:00.000Z");
  const capsules = createFailureCapsules({
    rootDir,
    isEnabled: () => false,
    clock: () => currentNow,
    lateAttachMs: 60_000,
    home: options.home,
    identity: () => ({ version: "1.4.14" })
  });
  try {
    return run({
      rootDir,
      capsules,
      now: () => currentNow,
      advanceMs: (delta) => { currentNow += delta; }
    });
  } finally {
    capsules.stop();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Group A: Catalog & Failure-Policy Exhaustive Determinism
// ---------------------------------------------------------------------------
const catalogIds = new Set();
const catalogClassificationByReason = new Map();
for (const row of catalog) {
  assert.ok(typeof row.id === "string" && row.id.length > 0, "catalog row has id");
  assert.ok(!catalogIds.has(row.id), `duplicate catalog id: ${row.id}`);
  catalogIds.add(row.id);

  assert.equal(normalizeFailureReasonCode(row.reason), row.reason, `self-normalizing reason: ${row.reason}`);
  assert.ok(FAILURE_CLASSIFICATIONS.includes(row.classification), `valid classification: ${row.id}`);

  const seen = catalogClassificationByReason.get(row.reason);
  if (seen) {
    assert.equal(seen, row.classification, `conflicting classification for ${row.reason}`);
  } else {
    catalogClassificationByReason.set(row.reason, row.classification);
  }
}

for (const row of catalog) {
  const classified = classifyWechatFailureReason(row.reason);
  assert.equal(classified.known, true);
  assert.equal(classified.reasonCode, row.reason);
  assert.equal(classified.classification, row.classification);
  assert.ok(classified.attentionScope === "task" || classified.attentionScope === "global");

  const matched = classifyWechatFailure({ blocked_reason: row.reason, rule_id: row.id });
  assert.equal(matched.ruleMatchesReason, true, `rule id binds to its reason: ${row.id}`);

  const mismatchedId = row.id === catalog[0].id ? catalog[1].id : catalog[0].id;
  if (catalog.find((item) => item.id === mismatchedId)?.reason !== row.reason) {
    const mismatched = classifyWechatFailure({ blocked_reason: row.reason, rule_id: mismatchedId });
    assert.equal(mismatched.ruleMatchesReason, false);
  }
}

for (const [reason, expected] of Object.entries(workflowPolicies)) {
  assert.equal(normalizeFailureReasonCode(reason), reason, `self-normalizing workflow policy: ${reason}`);
  assert.ok(FAILURE_CLASSIFICATIONS.includes(expected.classification));
  assert.ok(expected.attentionScope === "task" || expected.attentionScope === "global");
  const catalogClass = catalogClassificationByReason.get(reason);
  if (catalogClass) {
    assert.equal(catalogClass, expected.classification, `catalog agrees with workflowPolicies on ${reason}`);
  }
  assert.deepEqual(classifyWechatFailureReason(reason), {
    reasonCode: reason,
    classification: expected.classification,
    attentionScope: expected.attentionScope,
    known: true
  });
}

// Dynamic message_input_failed* family precedence
for (const base of ["message_input_failed_wechat_user_active", "message_input_failed_wechat_window_not_foreground"]) {
  for (const suffix of ["", "_attempts_1", "_attempts_2", "_attempts_99"]) {
    assert.deepEqual(classifyWechatFailureReason(`${base}${suffix}`), {
      reasonCode: `${base}${suffix}`,
      classification: "environment",
      attentionScope: "global",
      known: true
    });
  }
}
for (const code of [
  "message_input_failed",
  "message_input_failed_draft_changed",
  "message_input_failed_wechat_user_active_attempts_0",
  "message_input_failed_custom_123"
]) {
  assert.deepEqual(classifyWechatFailureReason(code), {
    reasonCode: code,
    classification: "recoverable",
    attentionScope: "task",
    known: true
  });
}

// Top real historical field-cluster failure codes (anonymized code contracts)
const FIELD_REGRESSION_CODES = [
  "search_result_not_opened",
  "search_result_identity_unverified",
  "exact_search_result_not_found",
  "touch_salutation_unavailable",
  "wechat_window_ambiguous",
  "atomic_conversation_changed",
  "image_paste_not_accepted",
  "touch_sequence_changed",
  "confirm_dialog_not_shown",
  "wechat_window_not_foreground",
  "wechat_window_not_found",
  "message_bubble_not_found",
  "contact_name_not_unique",
  "outcome_unknown",
  "wechat_send_point_obscured"
];
for (const code of FIELD_REGRESSION_CODES) {
  assert.equal(normalizeFailureReasonCode(code), code);
  const res = classifyWechatFailureReason(code);
  assert.ok(FAILURE_CLASSIFICATIONS.includes(res.classification));
}

// Seeded fuzzing: normalization idempotence + fail-closed unknown reasons + field precedence
const prng = makePrng(20261209);
const FUZZ_SEEDS = [
  "", null, undefined, 0, "A", "UPPER_CASE", "has space", "bad/slash",
  "bad\\backslash", "a", "x".repeat(80), "x".repeat(81), "中文失败",
  "unknown_field_reason_001", "wechat_unknown_probe"
];
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ-/! ";
for (let i = 0; i < 220; i += 1) {
  let raw = i < FUZZ_SEEDS.length ? FUZZ_SEEDS[i] : "";
  if (i >= FUZZ_SEEDS.length) {
    const len = 1 + Math.floor(prng() * 90);
    for (let j = 0; j < len; j += 1) raw += ALPHABET[Math.floor(prng() * ALPHABET.length)];
  }
  const once = normalizeFailureReasonCode(raw);
  const twice = normalizeFailureReasonCode(once);
  assert.equal(once, twice, "normalizeFailureReasonCode is idempotent");
  assert.match(once, /^[a-z][a-z0-9_]{1,79}$/u);
  if (once === "invalid_unclassified_reason" || (!catalogClassificationByReason.has(once) && !Object.hasOwn(workflowPolicies, once) && !once.startsWith("message_input_failed"))) {
    assert.deepEqual(classifyWechatFailureReason(raw), {
      reasonCode: raw ? once : "task_attention_reason_missing",
      classification: "blocker",
      attentionScope: "global",
      known: false
    });
  }
}
assert.equal(classifyWechatFailure({ blocked_reason: "outcome_unknown", reason: "other_x", state: { blocked_reason: "other_y" } }).reasonCode, "outcome_unknown");
assert.equal(classifyWechatFailure({ reason: "touch_sequence_changed", state: { blocked_reason: "other_y" } }).reasonCode, "touch_sequence_changed");
assert.equal(classifyWechatFailure({ state: { blocked_reason: "wechat_window_not_found" } }).reasonCode, "wechat_window_not_found");
assert.equal(classifyWechatFailure({}).reasonCode, "task_attention_reason_missing");

// ---------------------------------------------------------------------------
// Group B: Zero Silent Drops & Failure Capsule Policy Alignment
// ---------------------------------------------------------------------------
const allKnownReasons = new Set([...catalogClassificationByReason.keys(), ...Object.keys(workflowPolicies)]);
const IGNORED_CODES = ["CONTENT_DIALOG_CANCELLED", "cancelled", "cloud_stopped"];
for (const ignored of IGNORED_CODES) {
  assert.equal(allKnownReasons.has(ignored), false, `ignored code must never collide with known reasons: ${ignored}`);
}

const nonEnvReasons = [...allKnownReasons].filter((code) => classifyWechatFailureReason(code).classification !== "environment");
const envReasons = [...allKnownReasons].filter((code) => classifyWechatFailureReason(code).classification === "environment");

// Exhaustively verify all non-environment known reasons file on occurrence 1 (chunked < KEEP_FILES=100, DAILY_LIMIT=200)
const CHUNK_SIZE = 80;
for (let offset = 0; offset < nonEnvReasons.length; offset += CHUNK_SIZE) {
  const chunk = nonEnvReasons.slice(offset, offset + CHUNK_SIZE);
  withCapsuleHarness(({ capsules, now }) => {
    for (const code of chunk) {
      const id = capsules.record({ source: "log", module: "active_touch", event: "invariant_check", code, at: now() });
      assert.ok(typeof id === "string" && id.length > 0, `non-env known reason must file capsule on occurrence 1: ${code}`);
    }
    assert.equal(capsules.status().queued, chunk.length);
  });
}

// Non-user pauses & unknown failures file on occurrence 1; ignored codes/modules stay silent
withCapsuleHarness(({ capsules, now }) => {
  for (const code of ["touch_early_failure_paused", "touch_wechat_window_paused", "touch_pre_send_failure_streak", "wechat_send_point_obscured", "outcome_unknown", "brand_new_unclassified_error"]) {
    const id = capsules.record({ source: "log", module: "auto_reply", event: "paused", code, at: now() });
    assert.ok(id, `stop/pause/unknown code must file on occurrence 1: ${code}`);
  }
  for (const code of IGNORED_CODES) {
    assert.equal(capsules.record({ source: "log", module: "active_touch", event: "cancelled", code, at: now() }), null);
  }
  for (const mod of ["maintenance", "feedback"]) {
    assert.equal(capsules.record({ source: "log", module: mod, event: "failed", code: "some_failure", at: now() }), null);
  }
});

// Exhaustive environment repeat-threshold contract + UTC day reset + non-WeChat immediate filing
withCapsuleHarness(({ capsules, rootDir, now, advanceMs }) => {
  for (const code of envReasons) {
    for (let hit = 1; hit <= 4; hit += 1) {
      assert.equal(capsules.record({ source: "log", module: "moments", event: "env", code, at: now() }), null, `${code} hit ${hit} is counted silently`);
    }
    const fifthId = capsules.record({ source: "log", module: "moments", event: "env", code, at: now() });
    assert.ok(fifthId, `${code} must file at occurrence 5`);
    const saved = JSON.parse(fs.readFileSync(path.join(rootDir, "failure-capsules", `${fifthId}.json`), "utf8"));
    assert.equal(saved.suspected, "environment_repeated");
    assert.equal(capsules.record({ source: "log", module: "moments", event: "env", code, at: now() }), null, `${code} hit 6 same day returns null`);
  }

  // Advance to next UTC day -> environment counts reset cleanly
  advanceMs(24 * 60 * 60 * 1000);
  const sampleEnv = envReasons[0];
  assert.equal(capsules.record({ source: "log", module: "moments", event: "env", code: sampleEnv, at: now() }), null);

  // Under non-WeChat module, environment code files immediately on occurrence 1 without suspected tag
  const nonWechatId = capsules.record({ source: "log", module: "content_engine", event: "env", code: sampleEnv, at: now() });
  assert.ok(nonWechatId);
  const nonWechatSaved = JSON.parse(fs.readFileSync(path.join(rootDir, "failure-capsules", `${nonWechatId}.json`), "utf8"));
  assert.equal(nonWechatSaved.suspected, undefined);
});

// Same-day deduplication & occurrence monotonicity + profile path scrubbing
withCapsuleHarness(({ capsules, rootDir, now, advanceMs }) => {
  const id1 = capsules.record({ source: "log", module: "active_touch", event: "skip", code: "touch_sequence_changed", message: "first", at: now() });
  advanceMs(5_000);
  const id2 = capsules.record({ source: "log", module: "active_touch", event: "skip", code: "touch_sequence_changed", message: "second", at: now() });
  advanceMs(5_000);
  const id3 = capsules.record({ source: "log", module: "active_touch", event: "skip", code: "touch_sequence_changed", message: "third", at: now() });
  assert.equal(id2, id1);
  assert.equal(id3, id1);
  const saved = JSON.parse(fs.readFileSync(path.join(rootDir, "failure-capsules", `${id1}.json`), "utf8"));
  assert.equal(saved.occurrences, 3);
  assert.ok(Date.parse(saved.lastSeenAt) >= Date.parse(saved.createdAt));
  const jsonFiles = fs.readdirSync(path.join(rootDir, "failure-capsules")).filter((name) => name.endsWith(".json") && name !== "state.json");
  assert.equal(jsonFiles.length, 1);

  const fakeHome = "C:\\Users\\AliceTester";
  const scrubbed = withoutProfilePath(JSON.stringify({
    win: "C:\\Users\\AliceTester\\Desktop\\a.png",
    posix: "C:/Users/AliceTester/Documents/b.png",
    lower: "c:\\users\\alicetester\\AppData\\c.png"
  }), fakeHome);
  assert.equal(/alicetester/i.test(scrubbed), false, "withoutProfilePath scrubs all home-path variants");
});

// ---------------------------------------------------------------------------
// Group C: State Machine Closure, Safe Halt & Delivery Monotonicity
// ---------------------------------------------------------------------------
const TABLES = [
  ["workflow", WORKFLOW_TASK_TRANSITIONS],
  ["touch", TOUCH_TASK_TRANSITIONS],
  ["auto_reply", AUTO_REPLY_TRANSITIONS],
  ["moments", MOMENTS_CAMPAIGN_TRANSITIONS]
];

for (const [name, table] of TABLES) {
  assert.ok(Object.isFrozen(table), `${name} table is frozen`);
  const states = Object.keys(table);
  for (const state of states) {
    const allowed = table[state];
    assert.ok(Object.isFrozen(allowed), `${name}.${state} adjacency frozen`);
    assert.equal(new Set(allowed).size, allowed.length, `${name}.${state} has no duplicate transitions`);
    for (const target of allowed) {
      assert.ok(Object.hasOwn(table, target), `${name}.${state} -> ${target} must be closed`);
    }
  }
  const probeStates = [...states, "unknown_state", "", null];
  for (const from of probeStates) {
    for (const to of probeStates) {
      if (canTransition(table, from, to)) {
        assert.equal(assertTransition(table, from, to, name), to);
      } else {
        assert.throws(() => assertTransition(table, from, to, name), /Illegal .* transition/);
      }
    }
  }
}

// No unsafe direct jump to running + guaranteed halt reachability from running
for (const from of ["completed", "cancelled", "missed", "needs_attention"]) {
  assert.equal(canTransition(WORKFLOW_TASK_TRANSITIONS, from, "running"), false);
}
for (const from of ["completed", "stopped"]) {
  assert.equal(canTransition(TOUCH_TASK_TRANSITIONS, from, "running"), false);
}
assert.equal(canTransition(TOUCH_TASK_TRANSITIONS, "idle", "completed"), false);
assert.equal(canTransition(AUTO_REPLY_TRANSITIONS, "starting", "starting"), false);
assert.equal(canTransition(MOMENTS_CAMPAIGN_TRANSITIONS, "running", "running"), false);
assert.equal(canTransition(MOMENTS_CAMPAIGN_TRANSITIONS, "idle", "completed"), false);
assert.equal(canTransition(MOMENTS_CAMPAIGN_TRANSITIONS, "idle", "partial"), false);
assert.ok(["pending", "needs_attention", "cancelled"].some((s) => canTransition(WORKFLOW_TASK_TRANSITIONS, "running", s)));
assert.ok(["paused", "stopped"].some((s) => canTransition(TOUCH_TASK_TRANSITIONS, "running", s)));
assert.ok(["paused", "stopped"].some((s) => canTransition(AUTO_REPLY_TRANSITIONS, "running", s)));
assert.ok(["paused", "stopped"].some((s) => canTransition(MOMENTS_CAMPAIGN_TRANSITIONS, "running", s)));

// Exhaustive delivery monotonicity + seeded multi-step workflow interleaving property
const DELIVERY_STATES = [
  "", "not_attempted", "pending", "sending", "prepared", "clicked",
  "sent_verified", "outcome_unknown", "pre_send_skipped"
];
for (const from of DELIVERY_STATES) {
  for (const to of DELIVERY_STATES) {
    const expected = !(isTerminalDeliveryState(from) && from !== to);
    assert.equal(canMutateDeliveryState(from, to), expected, `delivery ${from} -> ${to}`);
  }
}

for (let trial = 0; trial < 40; trial += 1) {
  let workflowStatus = "pending";
  let deliveryStatus = "not_attempted";
  let reachedTerminal = null;
  for (let step = 0; step < 30; step += 1) {
    const legal = WORKFLOW_TASK_TRANSITIONS[workflowStatus];
    workflowStatus = legal[Math.floor(prng() * legal.length)];
    const candidate = DELIVERY_STATES[Math.floor(prng() * DELIVERY_STATES.length)];
    if (canMutateDeliveryState(deliveryStatus, candidate)) {
      deliveryStatus = candidate;
      if (isTerminalDeliveryState(deliveryStatus)) {
        if (reachedTerminal) assert.equal(deliveryStatus, reachedTerminal);
        reachedTerminal = deliveryStatus;
      }
    } else {
      assert.equal(isTerminalDeliveryState(deliveryStatus), true);
    }
    if (reachedTerminal) assert.equal(deliveryStatus, reachedTerminal);
  }
}

const intersection = [...DELIVERY_TERMINAL_STATES].filter((s) => UNCERTAIN_SEND_STATES.has(s));
assert.deepEqual(intersection, ["outcome_unknown"]);
assert.equal(isUncertainDeliveryState("outcome_unknown"), true);
assert.equal(isUncertainDeliveryState("sending"), true);
assert.equal(isTerminalDeliveryState("sent_verified"), true);
assert.equal(isNonRetryableTouchRow("sent_verified"), true);
assert.equal(isNonRetryableTouchRow("outcome_unknown_skipped"), true);
assert.equal(isNonRetryableTouchRow("pre_send_skipped"), false);
assert.equal(NON_RETRYABLE_TOUCH_ROW_STATES.has("sent_verified"), true);
assert.ok(Object.isFrozen(TOUCH_RECOVERY_CONSTANTS));
assert.ok(Object.isFrozen(TOUCH_RECOVERY_CONSTANTS.PRE_SEND_RECOVERY_DELAYS_MS));
assert.equal(TOUCH_RECOVERY_CONSTANTS.PRE_SEND_RECOVERY_DELAYS_MS.length, TOUCH_RECOVERY_CONSTANTS.PRE_SEND_RECOVERY_ATTEMPTS);
assert.ok(TOUCH_RECOVERY_CONSTANTS.PRE_SEND_RECOVERY_DELAYS_MS.every((ms) => ms > 0));
assert.ok(TOUCH_RECOVERY_CONSTANTS.ENVIRONMENT_RECOVERY_WAIT_MS > 0);
assert.ok(TOUCH_RECOVERY_CONSTANTS.ENVIRONMENT_RECOVERY_WAIT_MS <= TOUCH_RECOVERY_CONSTANTS.ENVIRONMENT_RECOVERY_MAX_MS);

console.log(`wechat invariants self-check passed (${catalog.length} rules, ${allKnownReasons.size} reasons, ${TABLES.length} state tables)`);
