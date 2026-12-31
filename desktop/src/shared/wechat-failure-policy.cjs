// @ts-check
const catalog = require("./wechat-rule-catalog.json");

const FAILURE_CLASSIFICATIONS = Object.freeze(["environment", "recoverable", "blocker"]);

const workflowPolicies = Object.freeze({
  // Deleting blocked/deleted contacts in WeChat from 清理无效好友 (2026-11-25): each person's result is shown in
  // the list; these concern the run itself.
  wechat_delete_running: { classification: "environment", attentionScope: "task" },
  nothing_to_delete: { classification: "recoverable", attentionScope: "task" },
  delete_name_missing: { classification: "blocker", attentionScope: "task" },
  symbol_name_manual_confirmation: { classification: "blocker", attentionScope: "task" },
  // 清理无效好友: the removed person's row was not kept, so WeChat cannot be searched for them (now reported, 2026-12-02).
  contact_not_saved: { classification: "blocker", attentionScope: "task" },
  wechat_delete_unavailable: { classification: "blocker", attentionScope: "task" },
  // Same-named friends with no 微信号 to tell them apart: never deleted automatically.
  contact_name_not_unique: { classification: "blocker", attentionScope: "task" },
  // The delete steps are measured on WeChat 4 (Weixin.exe); another version is left alone.
  wechat_version_unsupported: { classification: "environment", attentionScope: "task" },
  // 1.3.71: the chat is opened from WeChat's search by UI Automation (row named exactly this person, clicked).
  search_result_not_found: { classification: "recoverable", attentionScope: "task" },
  search_result_ambiguous: { classification: "blocker", attentionScope: "task" },
  search_results_not_loaded: { classification: "recoverable", attentionScope: "task" },
  // The customer pressed 停止 (or double space) while friends were being deleted.
  stopped_by_user: { classification: "environment", attentionScope: "task" },
  search_box_not_focused: { classification: "recoverable", attentionScope: "task" },
  // 1.3.75: deleting by reading the screen when WeChat gives no UI Automation tree (wechat_delete_contact_visual.cjs).
  // The open chat's title is not this person and no 微信号 confirms it on the card: never deleted.
  chat_title_mismatch: { classification: "blocker", attentionScope: "task" },
  // 删除 was pressed and the result could not be read back: unknown, never retried.
  dry_run_stopped_before_delete: { classification: "blocker", attentionScope: "task" },
  delete_outcome_unknown: { classification: "blocker", attentionScope: "task" },
  // The script stopped before 删除 without a clearer reason (it closes what it opened): may be tried again.
  delete_script_failed: { classification: "recoverable", attentionScope: "task" },
  visual_script_failed: { classification: "recoverable", attentionScope: "task" },
  // 1.3.76: how one AI look at a delete step went (wechat-vision-check.cjs deleteStep). Logged in the person's evidence
  // ("eyes"), never their result: the step then stops with its own reason (chat_member_not_found, …).
  vision_confirm_other: { classification: "blocker", attentionScope: "task" },
  vision_group: { classification: "blocker", attentionScope: "task" },
  vision_unsure: { classification: "recoverable", attentionScope: "task" },
  vision_failed: { classification: "recoverable", attentionScope: "task" },
  vision_kind_unknown: { classification: "blocker", attentionScope: "task" },
  vision_request_invalid: { classification: "blocker", attentionScope: "task" },
  // 停止 pressed while the model looked: the script stops at once (the person ends as stopped_by_user).
  stopped: { classification: "environment", attentionScope: "task" },
  // The point to press is covered by another WeChat window even after ours was raised: nothing pressed, tried again.
  wechat_target_covered: { classification: "recoverable", attentionScope: "task" },
  search_input_failed: { classification: "blocker", attentionScope: "task" },
  confirm_dialog_not_shown: { classification: "recoverable", attentionScope: "task" },
  // The card's 微信号 could not be read and another synced friend shows the same name: never guessed.
  profile_wechat_id_unreadable: { classification: "blocker", attentionScope: "task" },
  search_box_not_found: { classification: "recoverable", attentionScope: "task" },
  chat_not_opened: { classification: "recoverable", attentionScope: "task" },
  profile_card_closed: { classification: "recoverable", attentionScope: "task" },
  // Deleted although the card's 微信号 could not be confirmed (the name is unique): reported with how the card read.
  contact_cleanup_id_check_degraded: { classification: "recoverable", attentionScope: "task" },
  atomic_draft_changed: { classification: "recoverable", attentionScope: "task" },
  // A chat title OCR could not read: only this scan is skipped; the next poll looks again.
  conversation_title_unresolved: { classification: "recoverable", attentionScope: "task" },
  atomic_send_not_verified: { classification: "recoverable", attentionScope: "task" },
  message_snapshot_unavailable: { classification: "recoverable", attentionScope: "task" },
  touch_task_payload_incomplete: { classification: "blocker", attentionScope: "task" },
  moments_no_new_posts: { classification: "recoverable", attentionScope: "task" },
  moments_ad_post_skipped: { classification: "recoverable", attentionScope: "task" },
  moments_own_post_skipped: { classification: "recoverable", attentionScope: "task" },
  moments_already_interacted_db: { classification: "recoverable", attentionScope: "task" },
  // WeChat 4.2 menu read by UI Automation names (2026-12-02): these only say why the screen reading was used
  // instead; they are logged as uia_reason and never end a like or comment by themselves.
  moments_uia_menu_missing: { classification: "recoverable", attentionScope: "task" },
  moments_uia_menu_ambiguous: { classification: "recoverable", attentionScope: "task" },
  moments_uia_menu_unreadable: { classification: "recoverable", attentionScope: "task" },
  moments_uia_menu_outside_pane: { classification: "recoverable", attentionScope: "task" },
  moments_uia_menu_not_at_dots: { classification: "recoverable", attentionScope: "task" },
  moments_uia_menu_entry_invalid: { classification: "recoverable", attentionScope: "task" },
  moments_uia_menu_entries_ambiguous: { classification: "recoverable", attentionScope: "task" },
  moments_uia_menu_offscreen: { classification: "recoverable", attentionScope: "task" },
  moments_uia_menu_not_drawn: { classification: "recoverable", attentionScope: "task" },
  moments_uia_menu_changed: { classification: "recoverable", attentionScope: "task" },
  moments_interaction_incomplete: { classification: "recoverable", attentionScope: "task" },
  moments_publish_file_name_readback_failed: { classification: "environment", attentionScope: "task" },
  moments_publish_overlay_read_failed: { classification: "environment", attentionScope: "task" },
  moments_publish_pre_action_failed: { classification: "recoverable", attentionScope: "task" },
  moments_publish_outcome_unknown_requires_resolution: { classification: "blocker", attentionScope: "global" },
  moments_workflow_config_invalid: { classification: "blocker", attentionScope: "task" },
  workflow_occurrence_date_invalid: { classification: "blocker", attentionScope: "task" },
  workflow_executor_unavailable: { classification: "blocker", attentionScope: "task" },
  touch_draft_generation_failed: { classification: "recoverable", attentionScope: "task" },
  touch_pre_send_failure_streak: { classification: "blocker", attentionScope: "global" },
  // The first contacts of a run failed the same way: this run pauses, other tasks go on (user 2026-11-09).
  touch_early_failure_paused: { classification: "blocker", attentionScope: "task" },
  // WeChat's main window was not recognized: this run pauses on that contact until the customer opens
  // WeChat; like the early pause, other tasks go on (only account doubts stop the whole run) (2026-11-13).
  touch_wechat_window_paused: { classification: "blocker", attentionScope: "task" },
  wechat_clipboard_read_failed: { classification: "recoverable", attentionScope: "task" },
  // The send executor failed before its "prepared" mark (right before the click): nothing was sent;
  // retried once, then skipped as retryable (2026-11-15).
  executor_exception: { classification: "recoverable", attentionScope: "task" },
  wechat_focus_failed: { classification: "recoverable", attentionScope: "task" },
  wechat_window_preflight_failed: { classification: "environment", attentionScope: "global" },
  wechat_search_panel_unavailable: { classification: "blocker", attentionScope: "global" },
  wechat_search_identity_circuit_open: { classification: "blocker", attentionScope: "global" },
  task_context_mismatch: { classification: "blocker", attentionScope: "global" },
  moments_interaction_outcome_unknown: { classification: "blocker", attentionScope: "global" },
  outcome_unknown: { classification: "blocker", attentionScope: "global" },
  contact_identity_ambiguous: { classification: "blocker", attentionScope: "global" },
  ai_expert_not_ready: { classification: "blocker", attentionScope: "global" },
  account_mismatch: { classification: "environment", attentionScope: "global" },
  contact_sync_running: { classification: "environment", attentionScope: "global" },
  contact_sync_timeout: { classification: "blocker", attentionScope: "global" },
  contact_sync_spawn_failed: { classification: "blocker", attentionScope: "global" },
  contact_sync_invalid_output: { classification: "blocker", attentionScope: "global" },
  no_pending_work: { classification: "recoverable", attentionScope: "global" },
  executor_unavailable: { classification: "blocker", attentionScope: "global" },
  task_payload_missing: { classification: "blocker", attentionScope: "global" },
  invalid_task_result: { classification: "blocker", attentionScope: "global" },
  workflow_data_invalid: { classification: "blocker", attentionScope: "global" },
  application_disposing: { classification: "environment", attentionScope: "global" },
  wechat_operation_busy: { classification: "environment", attentionScope: "global" },
  touch_safety_interval: { classification: "environment", attentionScope: "global" },
  retry_skipped_task_running: { classification: "environment", attentionScope: "task" },
  retry_skipped_already_pending: { classification: "environment", attentionScope: "task" },
  retry_skipped_pause_timeout: { classification: "environment", attentionScope: "task" },
  retry_skipped_empty: { classification: "recoverable", attentionScope: "task" },
  retry_skipped_selection_invalid: { classification: "recoverable", attentionScope: "task" },
  retry_skipped_task_mismatch: { classification: "recoverable", attentionScope: "task" },
  retry_skipped_outcome_unknown_forbidden: { classification: "blocker", attentionScope: "task" },
  retry_skipped_sent_verified_forbidden: { classification: "blocker", attentionScope: "task" },
  retry_skipped_status_forbidden: { classification: "blocker", attentionScope: "global" },
  retry_skipped_poisoned_forbidden: { classification: "blocker", attentionScope: "task" },
  workflow_paused: { classification: "environment", attentionScope: "task" },
  powershell_aborted: { classification: "environment", attentionScope: "task" },
  wechat_foreground_obstructed: { classification: "environment", attentionScope: "global" },
  wechat_window_unresponsive: { classification: "environment", attentionScope: "global" },
  wechat_response_check_failed: { classification: "environment", attentionScope: "global" },
  user_excluded: { classification: "blocker", attentionScope: "task" },
  // Do not allow further sends when the pre-click checkpoint cannot be persisted.
  prepared_task_persist_failed: { classification: "blocker", attentionScope: "global" },
  contact_snapshot_changed: { classification: "blocker", attentionScope: "task" },
  batch_authorization_missing: { classification: "blocker", attentionScope: "task" },
  touch_sequence_changed: { classification: "blocker", attentionScope: "task" },
  task_edited_after_partial_send: { classification: "blocker", attentionScope: "task" },
  touch_image_unavailable: { classification: "recoverable", attentionScope: "task" },
  dialog_closed_on_select: { classification: "recoverable", attentionScope: "task" },
  favorite_outcome_unknown: { classification: "blocker", attentionScope: "global" },
  favorite_recipient_mismatch: { classification: "blocker", attentionScope: "task" },
  favorite_select_rect_invalid: { classification: "recoverable", attentionScope: "task" },
  favorite_send_button_disabled: { classification: "recoverable", attentionScope: "task" },
  wechat_favorite_button_missing: { classification: "environment", attentionScope: "global" },
  wechat_favorite_dialog_closed: { classification: "recoverable", attentionScope: "task" },
  wechat_favorite_dialog_missing: { classification: "environment", attentionScope: "task" },
  wechat_favorite_search_missing: { classification: "environment", attentionScope: "task" },
  wechat_window_missing: { classification: "environment", attentionScope: "global" },
  task_passport_screenshot_failed: { classification: "recoverable", attentionScope: "task" },
  touch_part_exception: { classification: "blocker", attentionScope: "global" },
  touch_part_outcome_unknown: { classification: "blocker", attentionScope: "global" },
  moments_workflow_failed: { classification: "blocker", attentionScope: "global" },
  image_driver_exception: { classification: "blocker", attentionScope: "global" },
  image_driver_failed: { classification: "blocker", attentionScope: "global" },
  image_attempt_context_missing: { classification: "blocker", attentionScope: "task" },
  image_attempt_changed: { classification: "blocker", attentionScope: "global" },
  image_previous_outcome_unknown: { classification: "blocker", attentionScope: "global" },
  image_receipt_unavailable: { classification: "blocker", attentionScope: "global" },
  message_bubble_stale: { classification: "blocker", attentionScope: "global" },
  touch_image_changed: { classification: "blocker", attentionScope: "task" },
  moments_publish_snapshot_changed: { classification: "blocker", attentionScope: "task" },
  moments_comment_duplicate_visual_state_unknown: { classification: "blocker", attentionScope: "task" },
  moments_render_pane_ambiguous: { classification: "environment", attentionScope: "task" },
  moments_window_not_ready: { classification: "environment", attentionScope: "task" },
  moments_render_pane_not_found: { classification: "environment", attentionScope: "task" },
  moments_surface_read_failed: { classification: "environment", attentionScope: "task" },
  powershell_failed: { classification: "environment", attentionScope: "global" },
  // Antivirus refused the script before it ran: nothing was done, and retrying
  // cannot help until the script itself no longer trips the scanner.
  powershell_blocked_by_antivirus: { classification: "blocker", attentionScope: "global" },
  powershell_output_invalid: { classification: "blocker", attentionScope: "global" },
  powershell_timeout: { classification: "environment", attentionScope: "global" },
  operation_timeout: { classification: "blocker", attentionScope: "task" },
  observer_exception: { classification: "blocker", attentionScope: "task" },
  wechat_action_after_pause: { classification: "blocker", attentionScope: "global" },
  wechat_receipt_after_pause: { classification: "blocker", attentionScope: "global" },
  wechat_operation_failed: { classification: "blocker", attentionScope: "global" },
  image_send_pre_click_timeout: { classification: "recoverable", attentionScope: "task" },
  wechat_id_name_conflict: { classification: "blocker", attentionScope: "task" },
  wechat_account_identity_missing: { classification: "blocker", attentionScope: "global" },
  // The message was sent but the contact no longer has the user as a friend.
  recipient_not_friend: { classification: "blocker", attentionScope: "task" },
  // An unreadable undelivered-notice check keeps the verified send as it is.
  delivery_notice_window_unknown: { classification: "environment", attentionScope: "task" },
  delivery_notice_message_ambiguous: { classification: "environment", attentionScope: "task" },
  delivery_notice_window_changed: { classification: "environment", attentionScope: "task" },
  delivery_notice_not_foreground: { classification: "environment", attentionScope: "task" },
  delivery_notice_region_invalid: { classification: "environment", attentionScope: "task" },
  delivery_notice_ocr_unavailable: { classification: "environment", attentionScope: "task" },
  delivery_notice_unreadable: { classification: "environment", attentionScope: "task" },
  wechat_id_no_result: { classification: "recoverable", attentionScope: "task" },
  wechat_id_invalid_placeholder: { classification: "recoverable", attentionScope: "task" },
  auto_reply_start_failed: { classification: "blocker", attentionScope: "global" },
  current_session_baselined: { classification: "recoverable", attentionScope: "global" },
  foreground_required: { classification: "environment", attentionScope: "global" },
  no_unread_message: { classification: "recoverable", attentionScope: "global" },
  visual_capture_failed: { classification: "environment", attentionScope: "global" },
  visual_driver_missing: { classification: "blocker", attentionScope: "global" },
  reply_error_sticky: { classification: "blocker", attentionScope: "global" },
  start_pending_missing: { classification: "blocker", attentionScope: "global" },
  workflow_account_changed: { classification: "blocker", attentionScope: "global" },
  workflow_backoff: { classification: "recoverable", attentionScope: "global" },
  workflow_chat_navigation_failed: { classification: "recoverable", attentionScope: "global" },
  workflow_recipient_ambiguous: { classification: "blocker", attentionScope: "global" },
  workflow_recipient_changed: { classification: "blocker", attentionScope: "global" },
  workflow_recipients_empty: { classification: "recoverable", attentionScope: "global" },
  workflow_recipients_none_eligible: { classification: "blocker", attentionScope: "global" },
  workflow_resume_requested: { classification: "environment", attentionScope: "global" },
  workflow_scope_changed: { classification: "blocker", attentionScope: "global" },
  workflow_scope_excluded: { classification: "recoverable", attentionScope: "global" },
  workflow_scan_hourly: { classification: "environment", attentionScope: "global" },
  workflow_step_busy: { classification: "environment", attentionScope: "global" },
  workflow_window_changed: { classification: "blocker", attentionScope: "global" },
  touch_binding_signature_mismatch: { classification: "blocker", attentionScope: "task" },
  touch_task_file_missing: { classification: "blocker", attentionScope: "task" },
  touch_binding_missing: { classification: "blocker", attentionScope: "task" },
  touch_paused_not_resumable: { classification: "blocker", attentionScope: "task" },
  touch_step_exception: { classification: "blocker", attentionScope: "task" },
  task_state_corrupt: { classification: "blocker", attentionScope: "task" },
  task_snapshot_changed: { classification: "blocker", attentionScope: "task" },
  unsupported_task_version: { classification: "blocker", attentionScope: "task" }
});

const reasonPolicies = new Map(Object.entries(workflowPolicies));
const rulePolicies = new Map();
for (const row of catalog) {
  if (!FAILURE_CLASSIFICATIONS.includes(row.classification)) {
    throw new Error(`Unclassified WeChat rule: ${row.id}`);
  }
  const existing = reasonPolicies.get(row.reason);
  if (existing && existing.classification !== row.classification) {
    throw new Error(`Conflicting WeChat failure classification: ${row.reason}`);
  }
  if (!existing) reasonPolicies.set(row.reason, { classification: row.classification, attentionScope: "global" });
  rulePolicies.set(row.id, { reason: row.reason, classification: row.classification });
}

function normalizeFailureReasonCode(value) {
  const reason = String(value || "");
  return /^[a-z][a-z0-9_]{1,79}$/u.test(reason) ? reason : "invalid_unclassified_reason";
}

function classifyWechatFailureReason(reasonCode) {
  const reason = normalizeFailureReasonCode(reasonCode || "task_attention_reason_missing");
  if (/^message_input_failed_wechat_user_active(?:_attempts_[1-9]\d*)?$/u.test(reason)) {
    return { reasonCode: reason, classification: "environment", attentionScope: "global", known: true };
  }
  if (/^message_input_failed_wechat_window_not_foreground(?:_attempts_[1-9]\d*)?$/u.test(reason)) {
    return { reasonCode: reason, classification: "environment", attentionScope: "global", known: true };
  }
  if (/^message_input_failed(?:_[a-z0-9_]+)?$/u.test(reason)) {
    return { reasonCode: reason, classification: "recoverable", attentionScope: "task", known: true };
  }
  const policy = reasonPolicies.get(reason);
  return policy
    ? { reasonCode: reason, ...policy, known: true }
    : { reasonCode: reason, classification: "blocker", attentionScope: "global", known: false };
}

function classifyWechatFailure(result) {
  if (typeof result === "string") return classifyWechatFailureReason(result);
  const reasonCode = String(result?.blocked_reason || result?.reason || result?.state?.blocked_reason || "task_attention_reason_missing");
  const ruleId = String(result?.rule_id || result?.ruleId || result?.state?.rule_id || "");
  const policy = classifyWechatFailureReason(reasonCode);
  const rule = rulePolicies.get(ruleId);
  return { ...policy, ruleId, ruleMatchesReason: Boolean(rule && rule.reason === policy.reasonCode) };
}

module.exports = { FAILURE_CLASSIFICATIONS, workflowPolicies, classifyWechatFailure, classifyWechatFailureReason, normalizeFailureReasonCode };
