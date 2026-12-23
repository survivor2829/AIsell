"use strict";
// Contact searches that listed the right person and still skipped them (field 2026-12-22, 1.4.29-1.4.35, 10 computers).
// Row positions are those of the customers' popups; every name and WeChat ID here is made up.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { NAME_SEGMENT_REASON, firstLocalRowFallback, resolveWechatSearchResultObservation: resolve } = require("./wechat_search_result_resolver.cjs");
const { clickSearchResultDryRun, loadState, nameSegment, saveState } = require("./state_machine.cjs");

const row = (text, left, top, right, bottom) => ({ text, left, top, right, bottom, x: (left + right) / 2, y: (top + bottom) / 2,
  words: [{ text, left, right }] });
const popup = { left: 0, top: 0, right: 348, bottom: 280 };
const observe = (visualCandidates, networkTop, extra = {}) => ({ uiaCandidates: [], cellCandidates: [], ocrOk: true, captureSource: "popup",
  popupBounds: popup, popupDpi: 96, popupCandidateCount: 1, cropBounds: popup, visualCandidates,
  webSearchCandidates: [row("搜索网络结果", 62, networkTop, 144, networkTop + 11)], webSearchTop: networkTop, ...extra });

// 更多 / 网络查找微信号 below the one contact that shows exactly the searched ID.
const byId = { query: "ren10000000001", expectedName: "测试客户甲", queryType: "wechat_id" };
const listed = (id, lookup) => observe([row("常便用", 48, 20, 80, 31), row("测试客户甲", 80, 54, 170, 67), row("G)", 312, 64, 324, 79),
  row(`微信号:${id}`, 80, 78, 200, 91), row("更多", 36, 116, 60, 127), row(lookup, 80, 162, 260, 175), row("0", 38, 242, 46, 254),
  row(byId.query, 58, 244, 140, 254)], 212);
for (const lookup of [`网络查找微信号:${byId.query}`, `网络过找微信号.${byId.query}`]) {
  const found = resolve(listed(byId.query, lookup), byId);
  assert.equal(found.mode, "sectioned_wechat_id_visual", lookup);
  assert.equal(found.candidate.top, 78, "the contact row is pressed, never the lookup row");
}
assert.notEqual(resolve(listed("ren10000000001x", `网络查找微信号:${byId.query}`), byId).status, "selected", "a longer ID is another person");
const nobody = observe([row("常便用", 48, 20, 80, 31), row("更多", 36, 46, 60, 57), row(`网络查找微信号:${byId.query}`, 80, 90, 260, 105)], 142);
assert.notEqual(resolve(nobody, byId).status, "selected", "only the lookup row: nobody is listed");
const speck = observe([row("联系人", 36, 20, 72, 31), row("测试客户甲", 80, 54, 170, 68), row(`微信号:${byId.query}`, 80, 79, 200, 90),
  row("|聊天记录", 23, 116, 84, 127), row("测试客户甲", 80, 152, 170, 166), row(byId.query, 81, 174, 160, 184)], 215);
assert.ok(resolve(speck, byId).candidate?.top < 116, "a section title with a speck before it still ends the contacts");

// The green name was read again inside the contact section: it is pressed, also beside the row's info icon.
const byName = { query: "测试乙", expectedName: "测试乙🎀", queryType: "name_fallback" };
const recoveredNameRow = { left: 82, top: 64, right: 120, bottom: 80, x: 101, y: 72 };
const unread = (extra) => observe([row("联系人", 36, 20, 72, 31), row("G)", 312, 64, 324, 79), row("0", 38, 150, 46, 162)], 116, extra);
const decide = (observation, identity, reason = "") => { const strict = resolve(observation, identity); return firstLocalRowFallback(observation, identity, strict, reason) || strict; };
assert.equal(decide(unread({ recoveredNameRow }), byName).candidate, recoveredNameRow);
assert.notEqual(decide(unread({}), byName).status, "selected", "the info icon alone is never pressed");
assert.notEqual(decide(unread({ recoveredNameRow }), byName, "wechat_id_unverified").status, "selected");

// One part of the name.
for (const [name, part] of [["Tester🍀云南织带🌈", "云南织带"], ["B-山西测试物业-王经理", "山西测试物业"], ["测试乙🎀", ""], ["测试客户甲", ""], ["甲-乙", ""]]) {
  assert.equal(nameSegment(name), part, name);
}
const full = "B-山西测试物业-王经理", byPart = { query: "山西测试物业", expectedName: full, queryType: "name_fallback", fallbackReason: NAME_SEGMENT_REASON };
const contacts = (...names) => observe([row("联系人", 36, 20, 72, 31), ...names.map((name, index) => row(name, 80, 64 + index * 70, 220, 78 + index * 70))], 46 + names.length * 70);
assert.equal(decide(contacts("C-山西测试物业-李经理", full), byPart, NAME_SEGMENT_REASON).candidate?.top, 134, "the row with the whole name");
assert.notEqual(decide(contacts("C-山西测试物业-李经理", "D-山西测试物业"), byPart, NAME_SEGMENT_REASON).status, "selected", "several others: nobody is guessed");
assert.notEqual(decide(contacts(full, full), byPart, NAME_SEGMENT_REASON).status, "selected", "two of the same name: nobody is guessed");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-name-part-"));
try {
  const start = (customer) => saveState(root, { ...loadState(root), target_selected: true, selected_customer: customer });
  const run = (answers) => {
    const asked = [];
    const result = clickSearchResultDryRun(root, (query, context) => { asked.push([query, context.searchFallbackReason || "", context.searchIdentity.expectedName]); return { ...answers[asked.length - 1] }; },
      () => [], () => ({ ok: false, title: "别人", reason: "customer_conversation_not_found" }));
    return { asked, result };
  };
  const missing = { ok: false, reason: "exact_search_result_not_found", searchEvidence: { rule_id: "search-r015" } };
  start({ name: full, wechatId: "" });
  const none = run([missing, missing]);
  assert.deepEqual(none.asked.map((item) => item[0]), [full, "山西测试物业"], "the part is searched once, after the whole name");
  assert.equal(none.asked[1][2], full, "the person is still checked against the whole name");
  assert.equal(none.result.blocked_reason, "exact_search_result_not_found");
  const wrong = run([missing, { ok: true, title: "别人", searchResultMode: "exact_name_contact_section_visual" }]);
  assert.equal(wrong.result.ok, false, "a chat with another title is never accepted");
  start({ name: "测试客户甲", wechatId: "" });
  assert.equal(run([missing]).asked.length, 1, "a name without a break is searched once, as before");
} finally { fs.rmSync(root, { recursive: true, force: true }); }

// A chat list dragged wider than the title band's fixed left edge put its "+" button into every title (field 2026-12-23, 200%).
if (process.platform === "win32") {
  const { WECHAT_HEADER_BOUNDS_POWERSHELL, WECHAT_HEADER_TITLE_POWERSHELL } = require("./wechat_header_title.cjs");
  const { VISUAL_DELETE_SCRIPT } = require("./wechat_delete_contact_visual.cjs");
  for (const script of [WECHAT_HEADER_TITLE_POWERSHELL, VISUAL_DELETE_SCRIPT]) assert.match(script, /\[int\]\(Get-WechatTitleLeft \$paneBand\)/u);
  const script = `${WECHAT_HEADER_BOUNDS_POWERSHELL}
Add-Type -AssemblyName System.Drawing
function Band([int]$list, [bool]$bar) {
  $bitmap = [System.Drawing.Bitmap]::new(1120, 80); $g = [System.Drawing.Graphics]::FromImage($bitmap)
  $g.Clear([System.Drawing.Color]::FromArgb(250, 250, 250))
  if ($list) {
    $g.FillRectangle([System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(233, 233, 235)), 0, 0, $list, 80)
    $g.DrawEllipse([System.Drawing.Pen]::new([System.Drawing.Color]::FromArgb(60, 60, 60), 3), $list - 74, 32, 34, 34)
  }
  # A title with a tall upright stroke: it stays inside the band.
  if ($bar) { $g.FillRectangle([System.Drawing.Brushes]::Black, $list + 60, 20, 5, 44) }
  $g.Dispose(); return $bitmap
}
@((Get-WechatTitleLeft (Band 102 $true)), (Get-WechatTitleLeft (Band 0 $true)), (Get-WechatTitleLeft (Band 0 $false))) -join ","`;
  const left = require("node:child_process").execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from("$ProgressPreference='SilentlyContinue'\n" + script, "utf16le").toString("base64")], { encoding: "utf8", windowsHide: true }).trim().split(",").map(Number);
  assert.ok(left[0] >= 102 && left[0] <= 106, `the title starts right of the list and its + button: ${left}`);
  assert.deepEqual(left.slice(1), [0, 0], "a band without the list stays as it is, also with an upright stroke in the title");
}
// Opened chats whose title was still not recognised, and names with a dash that arrived mistyped (field 2026-12-16 to 12-23).
if (process.platform === "win32") {
  const { WECHAT_HEADER_REPLAY_POWERSHELL, foldTitle, titleNearNames } = require("./wechat_header_title.cjs");
  const ps = (script) => require("node:child_process").execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from("$ProgressPreference='SilentlyContinue'\n[Console]::OutputEncoding=[Text.Encoding]::UTF8\n" + script, "utf16le").toString("base64")],
  { encoding: "utf8", windowsHide: true }).trim();
  const ornament = "测试客户\u1BE4\u2076\u1D33";
  // expected, read, cut titles allowed, other contacts (null: no list), confirmed
  const titles = [
    ["A-临测试服务  王小小", "A-I临测试服务王小小", true, [], "True"],
    ["A-临测试服务  王小小", "A-I临测试服务王小小", false, [], "False"], // strict callers
    ["A-临测试服务  王小小", "A-I临测试服务王小小", true, null, "False"], // nothing to compare with
    ["A-临测试服务  王小小", "A-I临测试服务王小小", true, ["A-I临测试服务 王小小"], "False"], // that person exists
    ["A-临测试服务  王小小", "A-1临测试服务王小小", true, [], "False"], // a digit is part of a name
    ["A-临测试服务  王小小", "A-I临测试服务王大小", true, [], "False"], // another person
    ["A-I临测试服务", "A-临测试服务", true, [], "False"],
    [ornament, "测试客户=6G", true, [], "True"],
    [ornament, "测试客户=6G", true, ["测试客户6G"], "False"], // that person exists
    [ornament, "测试客户=6G", false, [], "False"],
    [ornament, "测试客户=5G", true, [], "False"]
  ].map(([expected, read, cut, others, verdict]) => [expected, read, cut,
    others ? JSON.stringify(titleNearNames(others.map((name, index) => ({ id: index + 2, name })), { id: 1, name: expected })) : "", verdict]);
  const got = ps(`${WECHAT_HEADER_REPLAY_POWERSHELL}
$rows = ConvertFrom-Json '${JSON.stringify(titles)}'
(@(foreach ($row in $rows) { $env:XIAOXI_TITLE_NEAR_NAMES=$row[3]
  [string](Test-WechatHeaderTitleReading $row[0] $row[2] @() ([pscustomobject]@{ text=$row[1]; score=0.98 })) }) -join ",")`);
  assert.deepEqual(got.split(","), titles.map((row) => row[4]), "only the two known misreadings are forgiven, and never when that person exists");
  assert.equal(foldTitle("\u1BE4\u1BE4"), "\u1BE4\u1BE4", "a name made only of the ornament still counts as a name");

  let search = "";
  require("./wechat_window_driver.cjs").openWechatSearchResult("selfcheck", { pid: 1, hWnd: "1", runner(script) { search = script; return { ok: false }; } });
  const helpers = /\$script:searchClipboardText = \$null\nfunction Paste-SearchQuery[\s\S]*?(?=\ntry \{\n\$script:searchInputPhase = "search_focus")/u.exec(search.replace(/\r\n/gu, "\n"))?.[0];
  const choose = /  \$script:searchQueryPasted = \$false\r?\n  if \(\$query[\s\S]*?& \$writeUnicode \}/u.exec(search)?.[0];
  assert.ok(helpers && choose, "the search script pastes names with a dash");
  assert.match(search, /finally \{ \[WechatSearchInputGuard\]::Stop\(\) \} \} finally \{ Restore-SearchClipboard \}/u, "every way out gives the clipboard back");
  // A stand-in clipboard: the person's real one is never touched.
  const typed = ps(`Add-Type -TypeDefinition 'using System; public class FakeHeld { public string[] GetFormats(bool a) { return new string[]{"x"}; } }
public static class FakeClipboard { public static string Kind="empty"; public static object Value; public static bool Busy;
 public static bool ContainsText(){return Kind=="text";} public static bool ContainsFileDropList(){return Kind=="files";} public static bool ContainsImage(){return Kind=="image";}
 public static string GetText(){return Kind=="text"?(string)Value:"";} public static object GetFileDropList(){return Value;} public static object GetImage(){return Value;}
 public static FakeHeld GetDataObject(){return Kind=="empty"?null:new FakeHeld();}
 static void Put(string k,object v){ if(Busy) throw new Exception("busy"); Kind=k;Value=v; }
 public static void SetText(string v){Put("text",v);} public static void SetFileDropList(object v){Put("files",v);} public static void SetImage(object v){Put("image",v);} public static void Clear(){Put("empty",null);} }
public static class Win32WechatWindowSearch { public static string Keys=""; public static bool SearchKey(ushort k, bool c) { Keys += k + ":" + FakeClipboard.GetText().Length; return true; } }'
$script:stopAt=0; $script:asserts=0
function Assert-ExactSearchForeground { $script:asserts++; if ($script:asserts -eq $script:stopAt) { throw "stopped" } }
function Rebase-ExactSearchInputLease {}
function Stop-SearchForOwnedInputFailure { throw "stopped" }
${helpers.replaceAll("[System.Windows.Forms.Clipboard]", "[FakeClipboard]")}
$writeUnicode = { $script:typedCount++ }
$out = foreach ($case in @(@("测试-王经理","text",$false,0), @("测试-王经理","image",$false,0), @("测试-王经理","files",$false,0), @("测试-王经理","empty",$false,0),
    @("测试王经理","text",$false,0), @("测试-王经理","text",$true,0), @("测试-王经理","other",$false,0), @("测试-王经理","text",$false,1), @("测试-王经理","image",$false,2))) {
  $query=$case[0]; $script:typedCount=0; $script:asserts=0; $script:stopAt=$case[3]; [Win32WechatWindowSearch]::Keys=""
  [FakeClipboard]::Kind=$case[1]; [FakeClipboard]::Value=$(if ($case[1] -eq "empty") { $null } else { "mine" }); [FakeClipboard]::Busy=$case[2]
  $during=""
  try { try {
${choose}
    $during=[FakeClipboard]::GetText().Length
  } finally { [FakeClipboard]::Busy=$false; Restore-SearchClipboard } } catch { $during=$_.Exception.Message }
  "$([Win32WechatWindowSearch]::Keys)/$($script:typedCount)/$during/$([FakeClipboard]::Kind)=$([FakeClipboard]::Value)"
}
$out -join ","`);
  assert.deepEqual(typed.split(","), ["86:6/0/6/text=mine", "86:6/0/6/image=mine", "86:6/0/6/files=mine", "86:6/0/6/empty=",
    "/1/4/text=mine", "/1/4/text=mine", "/1/0/other=mine", "/0/stopped/text=mine", "86:6/0/stopped/image=mine"],
  "a dash is pasted once and the name stays until the results are read; whatever was copied comes back on every way out");
}
console.log("field search rows passed: lookup row below the contact, recovered names, one part of the name; no guessing among several");
