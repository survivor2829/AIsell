"use strict";

const assert = require("node:assert/strict");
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

// 1. Recovery constants parity and deep immutability
assert.equal(TOUCH_RECOVERY_CONSTANTS.PRE_SEND_RECOVERY_ATTEMPTS, 1);
assert.deepEqual(TOUCH_RECOVERY_CONSTANTS.PRE_SEND_RECOVERY_DELAYS_MS, [3_000]);
assert.equal(TOUCH_RECOVERY_CONSTANTS.ENVIRONMENT_RECOVERY_WAIT_MS, 30_000);
assert.equal(TOUCH_RECOVERY_CONSTANTS.ENVIRONMENT_RECOVERY_MAX_MS, 600_000);
assert.equal(Object.isFrozen(TOUCH_RECOVERY_CONSTANTS), true);
assert.equal(Object.isFrozen(TOUCH_RECOVERY_CONSTANTS.PRE_SEND_RECOVERY_DELAYS_MS), true);

// 2. Workflow task transitions: resume via pending allowed, direct terminal -> running rejected
assert.equal(canTransition(WORKFLOW_TASK_TRANSITIONS, "pending", "running"), true);
assert.equal(canTransition(WORKFLOW_TASK_TRANSITIONS, "running", "completed"), true);
assert.equal(canTransition(WORKFLOW_TASK_TRANSITIONS, "cancelled", "pending"), true);
assert.equal(canTransition(WORKFLOW_TASK_TRANSITIONS, "completed", "pending"), true);
assert.equal(canTransition(WORKFLOW_TASK_TRANSITIONS, "missed", "pending"), true);
for (const terminal of ["completed", "cancelled", "missed"]) {
  assert.equal(canTransition(WORKFLOW_TASK_TRANSITIONS, terminal, "running"), false);
  assert.throws(() => assertTransition(WORKFLOW_TASK_TRANSITIONS, terminal, "running", "workflow_task"), /Illegal workflow_task transition/);
}

// 3. Touch task transitions: completed/stopped can re-enter paused (retrySkipped) but never jump straight to running
assert.equal(canTransition(TOUCH_TASK_TRANSITIONS, "idle", "running"), true);
assert.equal(canTransition(TOUCH_TASK_TRANSITIONS, "running", "paused"), true);
assert.equal(canTransition(TOUCH_TASK_TRANSITIONS, "paused", "running"), true);
assert.equal(canTransition(TOUCH_TASK_TRANSITIONS, "completed", "paused"), true);
assert.equal(canTransition(TOUCH_TASK_TRANSITIONS, "stopped", "paused"), true);
assert.equal(canTransition(TOUCH_TASK_TRANSITIONS, "idle", "completed"), false);
assert.equal(canTransition(TOUCH_TASK_TRANSITIONS, "completed", "running"), false);
assert.equal(canTransition(TOUCH_TASK_TRANSITIONS, "stopped", "running"), false);

// 4. Auto Reply transitions: double-start from starting forbidden
assert.equal(canTransition(AUTO_REPLY_TRANSITIONS, "stopped", "starting"), true);
assert.equal(canTransition(AUTO_REPLY_TRANSITIONS, "starting", "running"), true);
assert.equal(canTransition(AUTO_REPLY_TRANSITIONS, "running", "paused"), true);
assert.equal(canTransition(AUTO_REPLY_TRANSITIONS, "paused", "running"), true);
assert.equal(canTransition(AUTO_REPLY_TRANSITIONS, "starting", "starting"), false);

// 5. Moments campaign transitions: running -> running and idle -> completed/partial forbidden
assert.equal(canTransition(MOMENTS_CAMPAIGN_TRANSITIONS, "idle", "running"), true);
assert.equal(canTransition(MOMENTS_CAMPAIGN_TRANSITIONS, "running", "completed"), true);
assert.equal(canTransition(MOMENTS_CAMPAIGN_TRANSITIONS, "running", "partial"), true);
assert.equal(canTransition(MOMENTS_CAMPAIGN_TRANSITIONS, "idle", "completed"), false);
assert.equal(canTransition(MOMENTS_CAMPAIGN_TRANSITIONS, "idle", "partial"), false);
assert.equal(canTransition(MOMENTS_CAMPAIGN_TRANSITIONS, "running", "running"), false);

// 6. Delivery monotonicity & row safety predicates
assert.equal(canMutateDeliveryState("not_attempted", "prepared"), true);
assert.equal(canMutateDeliveryState("prepared", "clicked"), true);
assert.equal(canMutateDeliveryState("clicked", "sent_verified"), true);
assert.equal(canMutateDeliveryState("sent_verified", "sent_verified"), true);
assert.equal(canMutateDeliveryState("outcome_unknown", "outcome_unknown"), true);
for (const terminal of DELIVERY_TERMINAL_STATES) {
  for (const downgrade of ["not_attempted", "pending", "prepared", "clicked"]) {
    assert.equal(canMutateDeliveryState(terminal, downgrade), false);
  }
  assert.equal(isTerminalDeliveryState(terminal), true);
}
for (const uncertain of UNCERTAIN_SEND_STATES) assert.equal(isUncertainDeliveryState(uncertain), true);
for (const rowState of NON_RETRYABLE_TOUCH_ROW_STATES) assert.equal(isNonRetryableTouchRow(rowState), true);
assert.equal(isNonRetryableTouchRow("pre_send_skipped"), false);

console.log("wechat-module-state self-check passed");
