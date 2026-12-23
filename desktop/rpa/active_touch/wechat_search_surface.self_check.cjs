"use strict";
// Run the production PowerShell input branch against a fake desktop. The mocks have no user32 imports.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { openWechatSearchResult } = require("./wechat_window_driver.cjs");
const { DELETE_SCRIPT } = require("./wechat_delete_contact.cjs");
const { FOREGROUND_PS, SEARCH_SURFACE_PS, SEARCH_EDIT_PS } = require("./wechat_search_surface.cjs");
const { foregroundEvidence, foregroundPauseText } = require("../../src/shared/wechat-foreground.cjs");
let search;
const env = { pid: 44, hWnd: "5", searchIdentity: { expectedName: "sample" } };
const mockCover = { foreground_external: true, foreground_process: "media_container", foreground_class: "CaptureOverlay" };
for (const reason of ["wechat_window_not_foreground", "wechat_target_changed"]) {
  const result = openWechatSearchResult("test", { ...env, uiaRunner: () => ({ ok:false, reason, safety_diagnostics: mockCover }),
    runner: () => assert.fail("an obstruction must not trigger a second search") });
  assert.match(foregroundPauseText(result), /media_container/);
}
assert.deepEqual(foregroundEvidence({ ...mockCover, title:"private", path:"C:/private" }), mockCover);
assert.deepEqual(foregroundEvidence({ foreground_class: "wxid_secret", foreground_process: "sample13900000000" }), {});
openWechatSearchResult("test", { ...env, runner: script => { search = script; return {ok:false}; } });
const openOnly = DELETE_SCRIPT.slice(DELETE_SCRIPT.indexOf('if ($phase -eq "open") {\n  $query'), DELETE_SCRIPT.indexOf('if ($phase -eq "commit")'));
assert.ok(openOnly.includes("Set-XiaoxiSearchText"));
assert.doesNotMatch(openOnly, /Close-Profile|0x1B|0x41|0x46|Clear-Search/);
const slice = (start, end) => {
  const i = search.indexOf(start), j = search.indexOf(end, i);
  assert.ok(i >= 0 && j > i);
  return search.slice(i, j);
};
const actual = (FOREGROUND_PS + SEARCH_SURFACE_PS + SEARCH_EDIT_PS
  + slice("function Stop-SearchForWindowNotForeground", "function Find-SearchPopup")
  + slice('$script:searchInputPhase = "search_focus"', '$resultOpened = $false'))
  .replace(/\[System.Windows.Automation.AutomationElement\]::FromHandle\([^\n]+/u, "$null")
  .replace(/function Find-XiaoxiSearchBox[\s\S]*?(?=function Stop-XiaoxiSearchEdit)/u, "function Find-XiaoxiSearchBox { return $editBox }\n")
  .replace(/\[System.Windows.Automation.(Value|Text)Pattern\]::Pattern/gu, '"$1"')
  .replace(/Start-Sleep -Milliseconds \d+/gu, "")
  // An actual exit skips the inner catches. Rethrow the mock signal until the fixture handles it.
  .replace(/catch \{ Stop-XiaoxiSearchEdit \}/gu, 'catch { if ($_.Exception.Message -eq "stopped") { throw }; Stop-XiaoxiSearchEdit }')
  .replace(/\bexit\b/gu, 'throw "stopped"');
assert.doesNotMatch(actual, /DllImport|user32|::FromHandle/iu);
const fixture = String.raw`
$ErrorActionPreference = "Stop"
Add-Type @"
using System;
public static class XiaoxiSurface {
 public static int Front=5, Hit=5, Blocker=0;
 public static IntPtr Cover(IntPtr w,uint p){return new IntPtr(Blocker);}
 public static IntPtr GetForegroundWindow(){ return new IntPtr(Front); }
 public static int Owner(IntPtr w){return w.ToInt32()==5 ? 44 : 88;}
 public static string ProcessName(int p){return p==44 ? "Weixin":"media_container";}
 public static string ClassName(IntPtr w){return "MockClass";}
 public static IntPtr At(int x,int y){return new IntPtr(Hit);}
 public static bool Inside(IntPtr a, IntPtr b){return a==b;}
 public static bool UnderCursor(int x,int y){return true;}
}
public static class WechatSearchInputGuard {
 public static bool ExternalInput=false, IsAvailable=true;
 public static uint ConfirmedTick=1;
 public static bool Start(long w){return true;}
 public static void Stop(){}
}
public static class Win32WechatWindowSearch {
 public static string Calls="", Mode="";
 public static uint ExpectedInputTick=1;
 public static uint GetLastInputTick(){return 1;}
 public static bool SetCursorPos(int x,int y){return true;}
 public static void mouse_event(int a,int b,int c,int d, UIntPtr tag){if (a==2) Calls+="click ";}
 public static bool SearchKey(int k,bool c){Calls+=k+" ";if(Mode=="steal") XiaoxiSurface.Front=7;return true;}
 public static bool AtomicUnicodeText(string s){Calls+="unicode "; if(Mode=="results") XiaoxiSurface.Front=7;return true;}
}
"@
function Assert-XiaoxiPreparationActive {}
function Stop-SearchForExternalInput { throw "foreign input" }
function Stop-SearchForInputLeaseUnavailable { throw "lease" }
$expectedPid=44; $expectedHwnd=5; $matched=@{hWnd=5}; $exactWindowBinding=$true; $currentInputTick=1; $query="sample"
$env:XIAOXI_SEARCH_BOX_SEEN=""
$cases = foreach ($mode in @("covered","hit","edit","unicode","steal","results","legacy","passive","appended")) {
  [XiaoxiSurface]::Front=5; [XiaoxiSurface]::Hit=5; [Win32WechatWindowSearch]::Calls=""; [Win32WechatWindowSearch]::Mode=$mode
  [XiaoxiSurface]::Blocker = if ($mode -eq "passive") {7} else {0}
  if ($mode -eq "covered") { [XiaoxiSurface]::Front=7 }
  if ($mode -eq "hit") { [XiaoxiSurface]::Hit=7 }
  $editBox=$null; $script:searchMode=""
  if ($mode -in @("edit","unicode","hit","appended")) {
    $editBox=[pscustomobject]@{ Current=@{ HasKeyboardFocus=$true; ProcessId=44; BoundingRectangle=@{X=20;Y=20;Width=190;Height=40} } }
    $editBox|Add-Member ScriptMethod TryGetCurrentPattern { param($pattern,$res)
      if ($mode -in @("unicode","appended") -and $pattern -eq "Value") { return $false }
      $p=[pscustomobject]@{Current=@{Value="old"};DocumentRange=[pscustomobject]@{}}
      $p|Add-Member ScriptMethod SetValue { param($newValue) $this.Current.Value=$newValue; [Win32WechatWindowSearch]::Calls+="value " }
      $p.DocumentRange|Add-Member ScriptMethod Select { [Win32WechatWindowSearch]::Calls+="select " }
      $p.DocumentRange|Add-Member ScriptMethod GetText { if ($mode -eq "appended") { return "oldsample" }; return $query }
      $res.Value=$p; return $true
    }
  }
  $r = try {
${actual}
    } finally { [WechatSearchInputGuard]::Stop() }
  } catch { if ($_.Exception.Message -ne "stopped") { throw } }
  @{ calls=[Win32WechatWindowSearch]::Calls.Trim(); result=[string]$r }
}
ConvertTo-Json -InputObject @($cases) -Compress
`;
const ps = spawnSync("powershell.exe", ["-NoProfile","-NonInteractive","-Command",
  "$s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())); & ([ScriptBlock]::Create($s))"],
{ input: Buffer.from(fixture).toString("base64"), timeout: 15000, windowsHide: true, encoding: "utf8" });
assert.equal(ps.status,0,ps.stderr || String(ps.error));
const rows = JSON.parse(ps.stdout.trim());
assert.deepEqual(rows.map(r => r.calls), ["","","click value","click select unicode","70","70 65 unicode","70 65 unicode","","click select unicode"]);
assert.equal(JSON.parse(rows[8].result).reason, "wechat_search_input_failed");
for (const i of [0,1,4,5,7]) assert.match(foregroundPauseText(JSON.parse(rows[i].result)), /media_container/);
assert.ok(!rows[2].result && !rows[3].result && !rows[6].result);
// Field 2026-12-23: the pressed row was a chat-history row, which opens the separate 搜索聊天记录 window. The production function
// runs against fake windows; the production C# around it is only compiled.
{
  let click;
  openWechatSearchResult("测试客户甲", { ...env, searchIdentity: { query: "测试客户甲", expectedName: "测试客户甲" }, searchQueryType: "name",
    uiaRunner: () => ({ ok: false }),
    runner: () => ({ ok: true, searchResultObservation: { ocrOk: true, visualCandidates: [], cellCandidates: [{ name: "测试客户甲", section: "联系人", left: 80, top: 40, right: 200, bottom: 60, x: 140, y: 50 }] } }),
    clickRunner: script => { click = script; return { ok: false, reason: "search_result_not_opened" }; } });
  assert.ok(click, "the click script was reached");
  const part = (start, end) => { const i = click.indexOf(start), j = click.indexOf(end, i); assert.ok(i >= 0 && j > i, start); return click.slice(i, j); };
  const landing = part("function Resolve-ChatHistoryLanding", "# The dropdown is its own WeChat window");
  assert.ok(click.indexOf("$historyResult = Resolve-ChatHistoryLanding $landingHWnd") > click.indexOf("$landingHWnd ="), "checked right after the press");
  assert.ok(click.indexOf("$historyResult = Resolve-ChatHistoryLanding") < click.indexOf("Get-NetworkLookupLanding ([System.Windows.Automation.AutomationElement]::FromHandle($landingHWnd))"));
  const body = `$ErrorActionPreference = "Stop"
$production = @'
using System; using System.Runtime.InteropServices;
${part("public static class Win32WechatSearchResultClick {", '\n"@')}
'@
Add-Type $production
$compiled = [bool][Win32WechatSearchResultClick].GetMethod("Close")
Add-Type 'using System; public static class FakeClick { public static string Name=""; public static long Front=9; public static ulong Tick=1; public static bool Stuck=false; public static int Closed=0;
  public static string Title(IntPtr h){return Name;} public static bool Shown(IntPtr h){return Stuck || Closed==0;} public static ulong GetLastInputTick(){return Tick;}
  public static IntPtr GetForegroundWindow(){return new IntPtr(Front);} public static void Close(IntPtr h){Closed++; if(!Stuck) Front=5;} }'
function Write-XiaoxiFailure($rule, $reason) { return $rule }
$expectedHWnd = 5; $ownedInputTick = 1; $clickEvidence = @{}
${landing.replaceAll("[Win32WechatSearchResultClick]", "[FakeClick]")}
$rows = foreach ($case in @("history","main","other","person","stuck")) {
  [FakeClick]::Name = $(if ($case -eq "other") { "测试客户乙" } else { "搜索聊天记录" }); [FakeClick]::Front = 9; [FakeClick]::Closed = 0
  [FakeClick]::Tick = $(if ($case -eq "person") { 2 } else { 1 }); [FakeClick]::Stuck = $case -eq "stuck"
  $r = Resolve-ChatHistoryLanding ([IntPtr]$(if ($case -eq "main") { 5 } else { 9 }))
  @{ case=$case; reason=[string]$r.reason; rule=[string]$r.rule_id; closed=[FakeClick]::Closed; attempted=[bool]$r.send_attempted }
}
ConvertTo-Json -InputObject @{ compiled=$compiled; rows=@($rows) } -Depth 4 -Compress`;
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $s=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())); & ([ScriptBlock]::Create($s))"],
  { input: Buffer.from(body).toString("base64"), timeout: 30000, windowsHide: true, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  const got = JSON.parse(run.stdout.trim());
  assert.equal(got.compiled, true);
  assert.deepEqual(got.rows.map(r => [r.case, r.reason, r.closed]), [
    ["history", "exact_search_result_not_found", 1], ["main", "", 0], ["other", "", 0],
    ["person", "search_result_not_opened", 0], ["stuck", "search_result_not_opened", 1]
  ], "only that window is closed, and never while a person is using the computer");
  assert.ok(got.rows.every(r => r.attempted === false));
}
console.log("Contact search passed: UIA/Unicode replacement, missing-box fallback, overlay before, during and after search.");
