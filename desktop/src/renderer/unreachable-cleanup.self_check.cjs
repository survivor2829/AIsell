"use strict";
// A person skipped by 清理无效好友 must say why (user 2026-12-02): every reason the WeChat delete steps can return
// has customer words on the page. Reasons are read from the delete scripts' own `reason: "…"` results, plus the ones
// seen on customer computers that arrive from the search step.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.join(__dirname, "..", "..");
const page = fs.readFileSync(path.join(__dirname, "UnreachableCleanup.tsx"), "utf8");
const block = page.slice(page.indexOf("const STOPPED"), page.indexOf("};", page.indexOf("const STOPPED")));
const worded = new Set([...block.matchAll(/^\s+([a-z_]+): "/gm)].map((match) => match[1]));
const scripts = ["rpa/active_touch/wechat_delete_contact.cjs", "rpa/active_touch/wechat_delete_contact_visual.cjs", "rpa/active_touch/wechat_search_result_resolver.cjs", "src/main/touch-cleanup.cjs"];
// Stage names and internal stops are not reasons a customer reads.
// A whole run with nobody to delete, and a diagnostics-only event, are not a person's reason either.
const NOT_REASONS = new Set(["input", "open", "script", "window", "stopped", "nothing_to_delete", "contact_cleanup_id_check_degraded"]);
const returned = new Set();
for (const file of scripts) for (const match of fs.readFileSync(path.join(root, file), "utf8").matchAll(/reason: *(?:"([a-z_]+)"|String\([^)\n]*\|\| *"([a-z_]+)"\))|reject\("[a-z0-9-]+", *"([a-z_]+)"\)/g)) { const reason = match[1] || match[2] || match[3]; if (!NOT_REASONS.has(reason)) returned.add(reason); }
// Seen in field reports 2026-12-02 (浩阳, 1.3.91), coming from the search step.
for (const reason of ["exact_search_result_not_found", "search_result_identity_unverified", "chat_title_mismatch", "profile_card_not_found", "confirm_dialog_not_shown", "chat_member_not_found", "profile_wechat_id_mismatch", "contact_name_not_unique"]) returned.add(reason);
const missing = [...returned].filter((reason) => !worded.has(reason));
assert.deepEqual(missing, [], `清理无效好友：这些跳过原因页面上没有说明：${missing.join("、")}`);
assert.ok(page.includes("没有删，可以稍后再删一次") && !page.includes("已发给开发者"), "没见过的原因如实说没删，不说没做到的事");
console.log(`unreachable cleanup self-check passed: ${returned.size} skip reasons all have words`);
