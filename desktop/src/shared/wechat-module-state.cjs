// @ts-check
"use strict";

/**
 * Shared state-machine transition tables, recovery timings, and delivery-safety
 * invariants across Active Touch, Auto Reply, Moments Campaign, and Workflow.
 */

const TOUCH_RECOVERY_CONSTANTS = Object.freeze({
  PRE_SEND_RECOVERY_ATTEMPTS: 1, // One retry, then skip and move on (user 2026-11-07).
  PRE_SEND_RECOVERY_DELAYS_MS: Object.freeze([3_000]),
  ENVIRONMENT_RECOVERY_WAIT_MS: 30_000,
  ENVIRONMENT_RECOVERY_MAX_MS: 10 * 60_000
});

const UNCERTAIN_SEND_STATES = new Set(["sending", "prepared", "clicked", "outcome_unknown"]);
const NON_RETRYABLE_TOUCH_ROW_STATES = new Set([
  "sent_verified",
  "outcome_unknown_skipped",
  "partial_sent_skipped",
  "recipient_unreachable_skipped"
]);
const DELIVERY_TERMINAL_STATES = new Set(["sent_verified", "outcome_unknown"]);

const WORKFLOW_TASK_TRANSITIONS = Object.freeze({
  pending: Object.freeze(["pending", "running", "cancelled", "missed", "needs_attention", "completed"]),
  running: Object.freeze(["running", "pending", "completed", "needs_attention", "cancelled"]),
  needs_attention: Object.freeze(["needs_attention", "pending", "completed", "cancelled"]),
  completed: Object.freeze(["completed", "pending", "cancelled"]),
  cancelled: Object.freeze(["cancelled", "pending"]),
  missed: Object.freeze(["missed", "pending", "cancelled"])
});

const TOUCH_TASK_TRANSITIONS = Object.freeze({
  idle: Object.freeze(["idle", "running", "paused", "stopped"]),
  running: Object.freeze(["running", "paused", "completed", "stopped"]),
  paused: Object.freeze(["paused", "running", "completed", "stopped"]),
  completed: Object.freeze(["completed", "paused"]),
  stopped: Object.freeze(["stopped", "paused"])
});

const AUTO_REPLY_TRANSITIONS = Object.freeze({
  stopped: Object.freeze(["stopped", "starting", "running", "paused"]),
  starting: Object.freeze(["running", "paused", "stopped"]),
  running: Object.freeze(["running", "paused", "stopped"]),
  paused: Object.freeze(["paused", "starting", "running", "stopped"])
});

const MOMENTS_CAMPAIGN_TRANSITIONS = Object.freeze({
  idle: Object.freeze(["idle", "running", "stopped"]),
  running: Object.freeze(["completed", "partial", "paused", "stopped"]),
  paused: Object.freeze(["paused", "running", "stopped"]),
  stopped: Object.freeze(["stopped", "running"]),
  completed: Object.freeze(["completed", "running", "stopped"]),
  partial: Object.freeze(["partial", "running", "stopped"])
});

function canTransition(table, from, to) {
  return Boolean(table && Object.hasOwn(table, from) && table[from].includes(to));
}

function assertTransition(table, from, to, context = "state") {
  if (!canTransition(table, from, to)) {
    throw new Error(`Illegal ${context} transition: ${String(from)} -> ${String(to)}`);
  }
  return to;
}

function canMutateDeliveryState(from, to) {
  const current = String(from || "");
  const next = String(to || "");
  if (DELIVERY_TERMINAL_STATES.has(current) && next !== current) return false;
  return true;
}

function isUncertainDeliveryState(status) {
  return UNCERTAIN_SEND_STATES.has(String(status || ""));
}

function isTerminalDeliveryState(status) {
  return DELIVERY_TERMINAL_STATES.has(String(status || ""));
}

function isNonRetryableTouchRow(status) {
  return NON_RETRYABLE_TOUCH_ROW_STATES.has(String(status || ""));
}

module.exports = {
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
};
