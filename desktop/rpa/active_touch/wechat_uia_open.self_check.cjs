"use strict";
// Touch opens a chat by UI Automation first (2026-12-02): only a clean, unique, title-checked open is taken; anything
// else goes on to the screenshot reading exactly as before.
const assert = require("node:assert/strict");
const { openWechatSearchResult } = require("./wechat_window_driver.cjs");
const { isVerifiedWechatSearchResultMode } = require("./wechat_search_result_resolver.cjs");
const { DELETE_SCRIPT } = require("./wechat_delete_contact.cjs");

const identity = { searchIdentity: { query: "wx_test", expectedName: "测试客户" }, pid: 4242, hWnd: "16", searchQueryType: "wechat_id", minIdleMs: 15000 };
const calls = [];
const uia = (answer) => (script, env) => { calls.push(env); return answer; };
const fallback = () => ({ ok: false, reason: "fallback_ran" });

// A clean open is taken as verified, with the window it was asked for.
let result = openWechatSearchResult("wx_test", { ...identity, uiaRunner: uia({ ok: true, opened: true, pid: 4242, hwnd: "16" }), runner: fallback });
assert.equal(result.ok, true);
assert.equal(result.searchResultMode, "uia_exact_name_unique");
assert.ok(isVerifiedWechatSearchResultMode(result.searchResultMode));
assert.deepEqual([result.pid, result.hWnd, result.title, result.exactSearchOpened], [4242, "16", "测试客户", true]);
assert.equal(calls.at(-1).XIAOXI_WECHAT_MIN_IDLE_MS, "15000", "someone using the PC is waited for, as the screenshot path does");
assert.equal(calls.at(-1).XIAOXI_OPEN_REQUIRE_UNIQUE, "1", "two same-named rows are never opened this way");
assert.equal(calls.at(-1).XIAOXI_DELETE_PHASE, "open", "only the open step runs: nothing is typed into the chat");
// Two same-named rows, nothing found, no tree, someone at the mouse: the screenshot reading decides as before.
for (const reason of ["search_result_ambiguous", "search_result_not_found", "wechat_main_window_not_found", "wechat_external_input_detected", "chat_not_opened"]) {
  result = openWechatSearchResult("wx_test", { ...identity, uiaRunner: uia({ ok: false, reason }), runner: fallback });
  assert.equal(result.reason, "fallback_ran", `${reason} falls back`);
  assert.equal(result.diagnostics?.uia_fallback_reason, reason, "why the fast way was not taken is kept");
}
// Done in another window than the one asked for: not taken (review 2026-12-02).
result = openWechatSearchResult("wx_test", { ...identity, uiaRunner: uia({ ok: true, opened: true, pid: 999, hwnd: "16" }), runner: fallback });
assert.deepEqual([result.reason, result.diagnostics?.uia_fallback_reason], ["fallback_ran", "uia_window_mismatch"]);
// A name search never goes this way: a group or a chat-history row can bear a friend's name (review 2026-12-02).
calls.length = 0;
for (const type of ["name", "name_fallback", undefined]) assert.equal(openWechatSearchResult("测试客户", { ...identity, searchQueryType: type, uiaRunner: uia({ ok: true, opened: true, pid: 4242, hwnd: "16" }), runner: fallback }).reason, "fallback_ran");
assert.equal(calls.length, 0);
// Without the expected name there is nothing to check the row against: not tried.
calls.length = 0;
openWechatSearchResult("wx_test", { searchQueryType: "wechat_id", uiaRunner: uia({ ok: true, opened: true }), runner: fallback });
assert.equal(calls.length, 0);
// A self-check's own runner for the screenshot path is never bypassed by a real PowerShell run.
calls.length = 0;
assert.equal(openWechatSearchResult("wx_test", { ...identity, runner: fallback }).reason, "fallback_ran");
// The script refuses a second same-named row, also one that arrives once the list stands still.
assert.equal((DELETE_SCRIPT.match(/XIAOXI_OPEN_REQUIRE_UNIQUE -eq "1"/g) || []).length, 2);
console.log("wechat UI Automation open self-check passed: clean unique opens taken, everything else falls back");
