"use strict";
// Clearing contacts a touch found blocked or deleted out of the contact list (user 2026-11-25: skipped people
// keep cluttering every touch; the list should hold real friends only). The customer confirms the list first,
// since a friend-verification notice can be wrong. Removed contacts stay out of later syncs and can be restored.
const fs = require("node:fs");
const path = require("node:path");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { createUnreachableRegistry } = require("./touch-unreachable.cjs");

// One WeChat delete run per app; the panel polls the list while it runs.
const wechatRun = { running: false, progress: { done: 0, total: 0, deleted: 0, failed: 0, unknown: 0, current: "" } };
// What a delete step saw, without names or 微信号: window classes, the 微信号 check's shape, search result count.
const evidenceOf = (result) => ({
  ...(result?.frameCode ? { frame_code: result.frameCode } : {}),
  ...(Array.isArray(result?.window_kind) ? { window_kind: result.window_kind } : {}),
  ...(Array.isArray(result?.menuItems) ? { menu_item_kind: result.menuItems } : {}),
  ...(result?.idCheck && typeof result.idCheck === "object" ? { id_check: result.idCheck } : {}),
  ...(Number.isFinite(result?.resultCount) ? { result_count: result.resultCount } : {}),
  // "member:found" and the like; named *_outcome so the diagnostics filter keeps them readable (as "eyes" they were hashed).
  ...(Array.isArray(result?.eyes) ? { eyes_outcome: result.eyes } : {}),
  ...(typeof result?.addFound === "boolean" ? { add_found: result.addFound } : {}),
  ...(Number.isFinite(result?.lineCount) ? { line_count: result.lineCount } : {}),
  ...(Number.isFinite(result?.inputTicksIgnored) ? { input_ticks_ignored: result.inputTicksIgnored } : {}),
  ...(typeof result?.inputReason === "string" ? { input_reason: result.inputReason } : {}),
  ...(Number.isFinite(result?.inputNonameKeys) ? { input_noname_keys: result.inputNonameKeys } : {}),
  ...(Number.isFinite(result?.windowsRaised) ? { windows_raised: result.windowsRaised } : {}),
  ...(Number.isFinite(result?.windowsStillCovered) ? { windows_still_covered: result.windowsStillCovered } : {}),
  ...(Number.isFinite(result?.scriptLine) ? { script_line: result.scriptLine } : {}),
  ...(typeof result?.errorType === "string" ? { error_type: result.errorType } : {}),
  // Touch's search reading when the chat could not be opened; *_kind / *_type keep the rule readable in the log.
  ...(typeof result?.searchRule === "string" ? { search_rule_kind: result.searchRule } : {}),
  ...(Number.isFinite(result?.searchCandidates) ? { search_candidate_count: result.searchCandidates } : {}),
  ...(Number.isFinite(result?.searchVisualCandidates) ? { search_visual_candidate_count: result.searchVisualCandidates } : {}),
  ...(typeof result?.searchOcrOk === "boolean" ? { search_ocr_ok: result.searchOcrOk } : {}),
  ...(typeof result?.searchQueryType === "string" ? { search_query_type: result.searchQueryType } : {})
});
// Tries per person when it stopped before 删除: one more only, for a step WeChat was not ready for (no search rows yet,
// confirm not shown yet, a panel still sliding in); a wrong path is fixed, not retried (user 2026-11-25: "错误的方法再重试
// 也不会成功"). Trying again cannot help with the reasons below.
const ATTEMPTS = 2;
const NO_RETRY = new Set(["contact_name_not_unique", "delete_name_missing", "contact_not_saved", "wechat_version_unsupported",
  "wechat_account_changed", "wechat_account_unverified", "wechat_account_mismatch", "stopped_by_user", "wechat_operation_busy", "prepared_task_persist_failed",
  "personal_wechat_main_window_not_found", "wechat_window_not_found", "wechat_window_ambiguous", "wechat_pid_missing", "wechat_login_required", "wechat_window_not_foreground",
  // Someone is using the computer: never take the mouse back from them; the person stays for 再删一次.
  "wechat_external_input_detected",
  // Same answer every time: WeChat shows no such person, or the person in front is not this one.
  "search_result_not_found", "search_input_failed", "search_box_not_found", "profile_wechat_id_mismatch", "profile_wechat_id_unreadable",
  "chat_member_mismatch", "chat_title_mismatch", "confirm_text_mismatch",
  // Read from the screen (1.3.75): the card has no "…" because the person is no longer a friend; a point off WeChat.
  "contact_not_friend", "visual_point_invalid", "wechat_target_changed",
]);
// A step the screen did not show and the vision model already looked at in the same try (1.3.76; user 2026-11-26: "好多
// 本身失败的步骤又重复一次，还是失败"): the same picture read again gives the same answer. Without that look (the UI
// Automation path, or no model at hand) WeChat may just have been slow, and the one retry stays.
const LOOKED_STEP = { chat_member_not_found: "member", profile_more_not_found: "card_more", delete_menu_item_not_found: "menu_item",
  confirm_dialog_not_shown: "confirm", confirm_button_not_found: "confirm" };
const modelLooked = (result) => { const kind = LOOKED_STEP[String(result?.reason || "")];
  return Boolean(kind) && Array.isArray(result?.eyes) && result.eyes.some((entry) => String(entry).startsWith(`${kind}:`)); };
// A name by its letters and digits, as the screen-reading delete compares it on the card: two friends whose names differ
// only by an emoji or a symbol count as the same name, so neither is deleted on its name alone.
const coreName = (value) => String(value ?? "").replace(/\[[^\[\]]{1,12}\]/gu, "").normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "");

// Not about this person: WeChat itself cannot be read. Every next person would fail the same way, so the run stops
// and says why (b070e34b, 2026-11-26: no chat window found, all 36 people skipped one by one, nothing deleted).
const WHOLE_RUN = new Set([
  "wechat_main_window_not_found", "personal_wechat_main_window_not_found", "wechat_window_not_found", "wechat_window_ambiguous",
  "wechat_account_changed", "wechat_account_unverified", "prepared_task_persist_failed",
  "wechat_pid_missing", "wechat_login_required", "search_box_not_found",
  "wechat_version_unsupported", "wechat_window_not_ready", "ocr_unavailable"
]);

function createTouchCleanup(activeTouchDir) {
  const registry = createUnreachableRegistry(activeTouchDir);
  const contactsFile = path.join(activeTouchDir, "contacts.json");
  // A duplicate request or an old plan must not repeat a confirmed or uncertain deletion.
  const eligibleEntries = (entries) => {
    const id = entry => JSON.stringify([String(entry?.accountId || ""), String(entry?.key || "")]);
    const seen = new Set(registry.listAll().filter(entry => ["deleted", "unknown"].includes(entry.wechatDelete?.status)).map(id));
    return entries.filter(entry => {
      const key = id(entry);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const readRows = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(contactsFile, "utf8"));
      const rows = Array.isArray(raw) ? raw : raw?.contacts;
      if (Array.isArray(rows)) return { raw, rows };
    } catch { /* A failed read is not proof that there are no namesakes. */ }
    throw new Error("联系人名单暂时无法读取，已停止清理。请重新同步联系人后再试。");
  };
  const writeRows = (raw, rows) => writeJsonAtomic(contactsFile, Array.isArray(raw) ? rows : { ...raw, contacts: rows });

  return {
    list() {
      const entries = registry.listAll().map((entry) => ({ accountId: entry.accountId, key: entry.key, name: entry.name || "未命名联系人",
        kind: entry.kind, at: entry.at, removed: entry.removed, removedAt: entry.removedAt, ...(entry.wechatDelete ? { wechatDelete: entry.wechatDelete } : {}) }));
      return { ok: true, entries, wechatRunning: wechatRun.running, wechatStopping: wechatRun.running && wechatRun.stopRequested === true, wechatProgress: { ...wechatRun.progress },
        pending: entries.filter((entry) => !entry.removed).length, removed: entries.filter((entry) => entry.removed).length };
    },
    remove(entries) {
      const wanted = (Array.isArray(entries) ? entries : []).filter((entry) => entry && entry.accountId && entry.key);
      if (!wanted.length) throw new Error("请先勾选要移除的联系人");
      const { raw, rows } = readRows();
      const byAccount = new Map();
      for (const entry of wanted) byAccount.set(String(entry.accountId), [...(byAccount.get(String(entry.accountId)) || []), String(entry.key)]);
      let removed = 0;
      for (const [accountId, keys] of byAccount) removed += registry.remove(accountId, keys, rows).length;
      writeRows(raw, registry.withoutRemoved(rows));
      return { ...this.list(), removedNow: removed };
    },
    // Who of these can be deleted in WeChat now, decided before anything starts so the page tells the truth:
    // only removed contacts whose row was saved, of the account WeChat is logged in with.
    planWechatDelete(entries, { currentAccount = "" } = {}) {
      const wanted = [], skipped = [];
      for (const entry of eligibleEntries(Array.isArray(entries) ? entries : [])) {
        const item = { accountId: String(entry?.accountId || ""), key: String(entry?.key || "") };
        if (!item.accountId || !item.key) continue;
        const contact = registry.removedContact(item.accountId, item.key);
        const reason = !contact ? "contact_not_saved" : currentAccount && item.accountId !== currentAccount ? "wechat_account_mismatch" : "";
        if (reason) { registry.recordWechatDelete(item.accountId, item.key, { status: "failed", stage: "plan", reason }); skipped.push({ ...item, reason }); }
        else wanted.push(item);
      }
      return { wanted, skipped };
    },
    stopWechatDelete() {
      if (wechatRun.running) wechatRun.stopRequested = true;
      return { ...this.list(), stopping: wechatRun.running };
    },
    // Delete the removed contacts in WeChat too, one at a time (user 2026-11-25). The run needs a live check of
    // the logged-in account, holds the WeChat lock so touch and replies wait, and can be stopped between people.
    // A friend with no usable 微信号 is deleted only when no other synced friend shows the same name. A result that
    // cannot be read back is "unknown" and is never retried.
    async deleteInWechat(wanted, { deleteContact, coordinator, currentAccount = "", verifyLiveAccount, onProgress = () => {}, onFailure = () => {},
      onVerification = () => {}, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
      if (wechatRun.running) return { started: false, reason: "wechat_delete_running" };
      wanted = eligibleEntries(Array.isArray(wanted) ? wanted : []).filter(entry => entry?.accountId === currentAccount);
      if (!wanted.length) return { started: false, reason: "nothing_to_delete" };
      if (typeof deleteContact !== "function" || typeof verifyLiveAccount !== "function" || !currentAccount) return { started: false, reason: "wechat_delete_unavailable" };
      wechatRun.running = true;
      wechatRun.stopRequested = false;
      wechatRun.progress = { done: 0, total: wanted.length, deleted: 0, failed: 0, unknown: 0, current: "" };
      const symbolChecks = new Map(), longChecks = new Map(), visualChecks = new Set();
      let complete = false;
      // Each kind of miss reports its first occurrence and aggregates the count locally.
      // A newer exact frame can update the same capsule when the batch ends.
      // A kind is the step and the reason: the same reason at another step is another bug. Reporting never stops a run.
      const seen = new Map(), report = (failure) => { try { onFailure(failure); } catch { /* the run goes on */ } };
      const record = (failure) => {
        const kind = `${failure.confirm_kind || ""}:${failure.retrying ? "retry" : "miss"}:${failure.stage}:${failure.reason}`;
        const known = seen.get(kind);
        if (known) {
          known.count += 1;
          if (failure.frame_code && failure.frame_code !== known.failure.frame_code) known.latest = failure;
          return;
        }
        seen.set(kind, { count: 1, failure });
        report(failure);
      };
      const finish = (entry, status, stage, reason) => {
        // A failed reservation never clicked. Do not depend on a second disk write to stop the batch.
        if (reason !== "prepared_task_persist_failed") registry.recordWechatDelete(entry.accountId, entry.key, { status, stage, reason });
        wechatRun.progress.done += 1;
        wechatRun.progress[status === "deleted" ? "deleted" : status === "unknown" ? "unknown" : "failed"] += 1;
        onProgress({ ...wechatRun.progress });
      };
      let lock = null;
      try {
        lock = coordinator?.acquire?.({ state: "touching", taskId: `contact-cleanup-${Date.now()}`, account: currentAccount, phase: "touch:delete-contact" });
        if (!lock?.ok) {
          record({ stage: "lock", reason: String(lock?.error || "wechat_operation_busy"), status: "failed", retrying: false, people: wanted.length });
          for (const entry of wanted) finish(entry, "failed", "lock", String(lock?.error || "wechat_operation_busy"));
          return { started: true, ...wechatRun.progress };
        }
        const { rows } = readRows();
        const shown = (row) => String(row?.remark || row?.name || row?.nickname || "").trim();
        // Locally removed friends can still be present in WeChat, including this very batch.
        const names = new Map();
        const countName = row => {
          const name = coreName(shown(row));
          names.set(name, (names.get(name) || 0) + 1);
        };
        rows.forEach(countName);
        for (const saved of registry.list(currentAccount)) if (saved.removed) countName(saved.contact || saved);
        for (const entry of wanted) {
          if (wechatRun.stopRequested) { finish(entry, "failed", "stopped", "stopped_by_user"); continue; }
          const contact = registry.removedContact(entry.accountId, entry.key);
          wechatRun.progress.current = shown(contact);
          onProgress({ ...wechatRun.progress });
          if (!contact) { record({ stage: "input", reason: "contact_not_saved", status: "failed", retrying: false }); finish(entry, "failed", "input", "contact_not_saved"); continue; }
          const name = shown(contact);
          const nameCore = coreName(name);
          if (!nameCore && /[\p{P}\p{S}]/u.test(name)) {
            symbolChecks.set(entry.key, { outcome: "manual" });
            finish(entry, "failed", "input", "symbol_name_manual_confirmation");
            continue;
          }
          const uniqueName = nameCore.length >= 2 && names.get(nameCore) === 1;
          // Stopped before 删除 because WeChat was not ready (a menu or panel still opening): one more try. A pressed 删除
          // without a clear answer is never retried, and neither is anything in NO_RETRY.
          let result;
          let confirmKind;
          for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
            // A negative account check is an object too. Require positive evidence again after a wait or switch.
            const live = await Promise.resolve().then(() => verifyLiveAccount(currentAccount)).catch(() => null);
            const changed = live?.reason === "wechat_account_changed" || (live?.accountId && live.accountId !== currentAccount);
            if (live?.ok !== true || changed) {
              result = { stage: "account", reason: changed ? "wechat_account_changed" : "wechat_account_unverified" };
              break;
            }
            if (wechatRun.stopRequested) { result = { stage: "stopped", reason: "stopped_by_user" }; break; }
            let symbol, long;
            try { result = await deleteContact(contact, { confirm: true, uniqueName,
              beforeCommit: () => Boolean(registry.removedContact(entry.accountId, entry.key))
                && registry.recordWechatDelete(entry.accountId, entry.key, { status: "unknown", stage: "commit", reason: "delete_outcome_unknown" }),
              onSymbolConfirm: (value) => { symbol = value; },
              onLongConfirm: (value) => { long = value; }, stopped: () => wechatRun.stopRequested === true }); }
            catch (error) { result = { ok: false, outcomeUnknown: true, stage: "script", reason: String(error?.message || "delete_failed").slice(0, 120) }; }
            if (result?.confirmChecked) visualChecks.add(entry.key);
            confirmKind = symbol ? "symbol" : long ? "long" : undefined;
            if (confirmKind) {
              const checks = symbol ? symbolChecks : longChecks;
              const prior = checks.get(entry.key);
              const observation = symbol || long;
              // With only one readable character, the delete worker cannot prove removal from the chat title.
              const confirmed = symbol ? result?.confirmHandled : result?.deleted;
              const outcome = observation === "recurred" || prior?.outcome === "recurred" ? "recurred"
                : observation === "passed" && confirmed ? "passed" : "inconclusive";
              checks.set(entry.key, { outcome, unknown: prior?.unknown || result?.outcomeUnknown === true });
            }
            if (result?.deleted || result?.outcomeUnknown || NO_RETRY.has(String(result?.reason || "")) || modelLooked(result) || wechatRun.stopRequested || attempt === ATTEMPTS) break;
            record({ stage: String(result?.stage || ""), reason: String(result?.reason || ""), attempt, confirm_kind: confirmKind, retrying: true, ...evidenceOf(result) });
            await wait(2500);
            // 停止 pressed while waiting: no further attempt.
            if (wechatRun.stopRequested) break;
          }
          const status = result?.deleted ? "deleted" : result?.outcomeUnknown ? "unknown" : "failed";
          // Deleted although the 微信号 on the card could not be confirmed (name unique): reported for every person (not
          // folded into kinds) so the failure report shows how each card was read.
          if (status === "deleted" && result?.idCheck?.id_check_state === "degraded_unread") report({ stage: "profile", reason: "contact_cleanup_id_check_degraded", status, degraded: true, ...evidenceOf(result) });
          // A stop the customer asked for is not a failure to report.
          if (status !== "deleted" && result?.reason !== "stopped_by_user") record({ stage: String(result?.stage || ""), reason: String(result?.reason || ""), status, confirm_kind: confirmKind, retrying: false, ...evidenceOf(result) });
          finish(entry, status, result?.stage, result?.reason);
          if (status === "failed" && WHOLE_RUN.has(String(result?.reason || ""))) {
            const rest = wanted.slice(wanted.indexOf(entry) + 1);
            for (const later of rest) finish(later, "failed", String(result?.stage || "window"), String(result.reason));
            wechatRun.progress.halted = String(result.reason);
            break;
          }
        }
        complete = !wechatRun.stopRequested && !wechatRun.progress.halted;
        return { started: true, ...wechatRun.progress };
      } finally {
        if (lock?.ok) coordinator.release(lock.lock.owner);
        wechatRun.running = false;
        wechatRun.stopRequested = false;
        wechatRun.progress.current = "";
        const checks = [...symbolChecks.values()], wrapped = [...longChecks.values()];
        try {
          onVerification({ complete,
            confirm_pass_count: checks.filter(item => item.outcome === "passed").length,
            confirm_recurrence_count: checks.filter(item => item.outcome === "recurred").length,
            confirm_inconclusive_count: checks.filter(item => item.outcome === "inconclusive").length,
            confirm_manual_count: checks.filter(item => item.outcome === "manual").length,
            confirm_delete_unknown_count: checks.filter(item => item.unknown).length,
            confirm_visual_count: visualChecks.size,
            long_pass_count: wrapped.filter(item => item.outcome === "passed").length,
            long_recurrence_count: wrapped.filter(item => item.outcome === "recurred").length,
            long_inconclusive_count: wrapped.filter(item => item.outcome === "inconclusive").length,
            long_delete_unknown_count: wrapped.filter(item => item.unknown).length });
        } catch { /* Diagnostics never stop a cleanup. */ }
        onProgress({ ...wechatRun.progress, finished: true });
        for (const { count, failure, latest } of seen.values()) if (count > 1) {
          if (latest) report(latest);
          report({ stage: failure.stage, reason: failure.reason, retrying: failure.retrying, repeated: count, summary: true });
        }
      }
    },
    restore(entry) {
      const accountId = String(entry?.accountId || ""), contactKey = String(entry?.key || "");
      const row = registry.removedContact(accountId, contactKey);
      if (row) {
        const { raw, rows } = readRows();
        const sameContact = (contact) => String(contact?.wechatAccountId || "") === accountId && String(contact?.wxid || contact?.id || "") === contactKey;
        if (!rows.some(sameContact)) writeRows(raw, [...rows, row]);
      }
      // Release the saved copy only after the contact list is safely updated.
      const wasRemoved = registry.isRemoved({ wechatAccountId: accountId, wxid: contactKey });
      registry.restore(accountId, contactKey);
      // 恢复 also lets touch reach them again. Before, the old "deleted" mark stayed and every later task skipped
      // them with no way out, even when they were a friend again (user 2026-12-23). A new refusal marks them again.
      if (wasRemoved) registry.release({ wechatAccountId: accountId, wxid: contactKey });
      return { ...this.list(), restored: Boolean(row) };
    }
  };
}

module.exports = { createTouchCleanup, evidenceOf };
