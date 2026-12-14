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
// A name search goes this way too (user 2026-12-03, no 微信号 stored), but only rows under the 联系人 header count:
// a group or a chat-history row can bear a friend's name (review 2026-12-02). A 微信号 search reads every row as before.
for (const type of ["name", "name_fallback", undefined]) {
  calls.length = 0;
  result = openWechatSearchResult("测试客户", { ...identity, searchQueryType: type, uiaRunner: uia({ ok: true, opened: true, pid: 4242, hwnd: "16" }), runner: fallback });
  assert.equal(result.searchResultMode, "uia_exact_name_unique", `${type}: a clean open is taken`);
  assert.equal(calls.at(-1).XIAOXI_OPEN_CONTACT_SECTION, "1", `${type}: only the 联系人 rows`);
}
openWechatSearchResult("wx_test", { ...identity, uiaRunner: uia({ ok: true, opened: true, pid: 4242, hwnd: "16" }), runner: fallback });
assert.equal(calls.at(-1).XIAOXI_OPEN_CONTACT_SECTION, "0");

// Property over the section reading (WeChat 4.2 search list, measured 2026-12-03 on the dev test account: headers 32 px,
// friend and group rows 64, chat rows 88, 查看全部 34): the rows taken are exactly those whose nearest header above is 联系人
// or 最常使用 (an exact name is listed under 最常使用).
{
  const { spawnSync } = require("node:child_process");
  const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path");
  const fn = DELETE_SCRIPT.match(/function Select-ContactSectionRows\([\s\S]*?\r?\n\}/u);
  assert.ok(fn, "Select-ContactSectionRows is present");
  let seed = 20261203;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const measured = [
    // 锦涛: one friend, a group and a chat bearing the name below.
    [["联系人", 1], ["群聊", 1], ["聊天记录", 1, 88], ["搜索网络结果", 0]],
    // 机器人: three friends shown of eleven, then groups.
    [["联系人", 3, 64, true], ["群聊", 3, 64, true], ["最近使用过的小程序", 2]],
    // 王: no 联系人 header at all; the group must not be taken.
    [["群聊", 1], ["搜索网络结果", 0], ["聊天记录", 3, 88]],
    // 向锦涛: the exact name under 最常使用, no 联系人 header.
    [["最常使用", 1], ["群聊", 1], ["聊天记录", 1, 88], ["搜索网络结果", 1]]
  ];
  const layouts = [...measured];
  const names = ["最常使用", "联系人", "群聊", "聊天记录", "搜索网络结果", "最近使用过的小程序", "公众号"];
  for (let i = 0; i < 150; i++) {
    const order = names.filter(() => rand(3) > 0).sort(() => rand(3) - 1);
    layouts.push(order.map((name) => [name, rand(5), name === "聊天记录" ? 88 : 64, rand(2) === 1]));
  }
  // Each layout also with a named cell wrapped around every row (review 2026-12-03: such a cell is that row, not a
  // header), which must change nothing; a contact section closed by 查看全部 is reported cut short.
  const cases = [...layouts.map((l) => [l, false]), ...layouts.map((l) => [l, true])].map(([sections, wrap]) => {
    let y = 71; const cells = []; const rows = []; const expected = []; let truncated = false;
    for (const [name, count, height = 64, more = false] of sections) {
      const contact = name === "联系人" || name === "最常使用";
      cells.push({ name, top: y, height: 32 }); y += 32;
      for (let k = 0; k < count; k++) {
        const id = rows.length; rows.push({ id, top: y, height });
        if (wrap) cells.push({ name: "颖", top: y, height });
        if (contact) expected.push(id);
        y += height;
      }
      if (more) { cells.push({ name: `查看全部(${count + 5})`, top: y, height: 34 }); y += 34; if (contact) truncated = true; }
    }
    return { cells, rows, expected, truncated, label: JSON.stringify([sections, wrap]) };
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-section-"));
  try {
    const input = path.join(dir, "cases.json"); fs.writeFileSync(input, JSON.stringify(cases), "utf8");
    const memberCount = DELETE_SCRIPT.match(/function Test-MemberCount\(.*\}/u);
    assert.ok(memberCount, "Test-MemberCount is present");
    const script = path.join(dir, "probe.ps1");
    fs.writeFileSync(script, `﻿[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
${fn[0]}
$cases = Get-Content -Raw -Encoding UTF8 "${input.replace(/\\/gu, "/")}" | ConvertFrom-Json
$out = @()
foreach ($c in $cases) {
  $cells = @($c.cells | ForEach-Object { @{ name = [string]$_.name; top = [double]$_.top; height = [double]$_.height } })
  $rows = @($c.rows | ForEach-Object { @{ id = [int]$_.id; top = [double]$_.top; height = [double]$_.height } })
  $r = Select-ContactSectionRows $rows $cells
  $out += ,@{ ids = @(@($r.rows) | ForEach-Object { $_.id }); truncated = [bool]$r.truncated }
}
${memberCount[0]}
$counts = @("(3)", "（12）", " (500) ", "测试", "(3)测试", "测试(3)", "()", "(a)") | ForEach-Object { [bool](Test-MemberCount $_) }
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
${require("./wechat_header_title.cjs").WECHAT_PRIVATE_HEADER_POWERSHELL}
# The account avatar and a group can have the expected name at the same Y.
# Only text inside the visible single-chat bar is evidence.
$visible = @{Width=200}
$testLabel = [pscustomobject]@{Current=@{Name='测试'; IsOffscreen=$false; BoundingRectangle=$visible}}
$bar = [pscustomobject]@{Current=@{ClassName='mmui::ChatTitleBarChatRoomView'; IsOffscreen=$false; BoundingRectangle=$visible}}
$bar | Add-Member ScriptMethod FindAll { return $script:testLabel }
$root = [pscustomobject]@{Current=@{Name='测试'}}
$root | Add-Member ScriptMethod FindAll { return $bar }
$headers = @(Get-XiaoxiChatHeader $root "测试")
$bar.Current.ClassName = 'mmui::ChatTitleBarChatSingleView'
$headers += Get-XiaoxiChatHeader $root "测试"
$testLabel.Current.Name = '测试用户'
$headers += Get-XiaoxiChatHeader $root "测试"
ConvertTo-Json -InputObject @{ rows = $out; counts = $counts; headers = $headers } -Compress -Depth 5
`, "utf8");
    const run = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { encoding: "utf8", timeout: 120000 });
    assert.equal(run.status, 0, run.stderr);
    const answer = JSON.parse(run.stdout.trim().split(/\r?\n/u).at(-1));
    const out = answer.rows;
    assert.deepEqual(answer.headers, ["group", "match", "mismatch"]);
    // A group chat shows its member count as its own text beside the title (测试 then (3)); a name is never one.
    assert.deepEqual(answer.counts, [true, true, true, false, false, false, false, false]);
    cases.forEach((c, i) => assert.deepEqual({ ids: [].concat(out[i].ids ?? []), truncated: out[i].truncated },
      { ids: c.expected, truncated: c.truncated }, `layout ${i}: ${c.label}`));
    assert.ok(cases.some((c) => c.truncated) && cases.some((c) => !c.truncated && c.expected.length), "both kinds occur");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
// A group of this name that opened (its member count beside the title) is a skip, never handed to the screenshot
// reading, which could open the same group again; a 微信号 search refuses it the same way.
for (const type of ["name_fallback", "wechat_id"]) {
  let slow = 0;
  result = openWechatSearchResult("测试客户", { ...identity, searchQueryType: type, uiaRunner: uia({ ok: false, reason: "search_result_is_group" }), runner: () => { slow += 1; return { ok: true }; } });
  assert.deepEqual([result.ok, result.reason, result.diagnostics?.uia_fallback_reason, result.diagnostics?.rule_id, slow], [false, "search_result_identity_unverified", "search_result_is_group", "search-uia-group", 0], type);
  result = openWechatSearchResult("测试客户", { ...identity, searchQueryType: type, uiaRunner: uia({ ok: false, reason: "search_result_title_mismatch" }), runner: () => { slow += 1; } });
  assert.deepEqual([result.ok, result.rule_id, slow], [false, "search-uia-title", 0], type);
}
assert.ok(DELETE_SCRIPT.includes('if ($count.Count) { Out-Result $false "open" "search_result_is_group" }'));
// A build writing the title and count as one text (测试(3)) is refused as well; a cut-short contact list is not used.
assert.ok(DELETE_SCRIPT.includes(String.raw`[regex]::Escape($name) + "\s*[\(（]\d+[\)）]\s*$"`));
assert.equal(DELETE_SCRIPT.split('Out-Result $false "open" "search_result_truncated"').length - 1, 2, "checked while waiting and before the press");
// Without the expected name there is nothing to check the row against: not tried.
calls.length = 0;
openWechatSearchResult("wx_test", { searchQueryType: "wechat_id", uiaRunner: uia({ ok: true, opened: true }), runner: fallback });
assert.equal(calls.length, 0);
// A self-check's own runner for the screenshot path is never bypassed by a real PowerShell run.
calls.length = 0;
assert.equal(openWechatSearchResult("wx_test", { ...identity, runner: fallback }).reason, "fallback_ran");
// The script refuses a second same-named row, also one that arrives once the list stands still.
for (const collection of ["@($found)", "$rows"]) {
  assert.ok(DELETE_SCRIPT.includes(`XIAOXI_OPEN_REQUIRE_UNIQUE -eq "1" -and ${collection}.Count -gt 1`));
}
// A section header WeChat has not laid out has top = infinity; [int] of it threw and failed the whole search as
// powershell_output_invalid (1.3.76 customer 2026-11-27, dev test account 2026-12-03). Never cast an unchecked top.
const searchSource = require("node:fs").readFileSync(require("node:path").join(__dirname, "wechat_window_driver.cjs"), "utf8").split("const SEARCH_SCRIPT = `")[1].split("`;")[0];
assert.ok(!/cellHeaders\.Add\([^\n]*\[int\]\$item\.Current\.BoundingRectangle/u.test(searchSource), "a header's top is checked before it is cast");
assert.match(searchSource, /IsInfinity\(\$headerTop\)[^\n]*IsNaN\(\$headerTop\)[\s\S]{0,200}cellHeaders\.Add/u, "an empty header rectangle is skipped");
console.log("wechat UI Automation open self-check passed: clean unique opens taken (name searches only under 联系人/最常使用, 308 layouts with and without wrapped rows, cut-short sections and groups refused), everything else falls back");
