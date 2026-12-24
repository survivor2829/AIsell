const assert = require("node:assert/strict");
const {
  WECHAT_RPA_WINDOW_LAYOUTS,
  resolveWechatRpaWindowTarget,
  NORMALIZE_WECHAT_WINDOW_SCRIPT,
  WECHAT_MAIN_WINDOW_RULES_SCRIPT = "",
  runPowerShell
} = require("./wechat_window_driver.cjs");

// A logged-out WeChat shows only its login window (2026-11-16 field: Weixin「微信」296x388 at
// 100%). The detector is replayed with fake windows: login size at 100% and 125%, a large chat
// popup, a minimized login window, a hidden one and an untitled small window.
{
  const start = NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf("function Test-WechatLoginWindowShown");
  const end = NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf("function Update-WechatWindowCandidateDiagnostics");
  assert.ok(start > 0 && end > start, "the login window detector lives in the window script");
  assert.match(NORMALIZE_WECHAT_WINDOW_SCRIPT, /Test-WechatLoginWindowShown\)\) \{[^]*?reason = "wechat_login_required"/u,
    "no main window plus a login window reports wechat_login_required");
  assert.match(NORMALIZE_WECHAT_WINDOW_SCRIPT, /mainLikeCandidates\.Count -eq 0 -and \(Test-WechatLoginWindowShown\)\)/u,
    "at high scaling the login window itself can be a candidate: only main-like candidates rule the login out");
  const detector = NORMALIZE_WECHAT_WINDOW_SCRIPT.slice(start, end);
  const replay = (windows, expectedPid = "") => runPowerShell(`
Add-Type @"
using System;
public static class Win32WechatWindow {
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public static object[][] Rows;
  public static IntPtr[] WindowsForProcesses(int[] ids) { var r = new IntPtr[Rows.Length]; for (int i = 0; i < Rows.Length; i++) r[i] = new IntPtr(i + 1); return r; }
  static object[] Row(IntPtr h) { return Rows[h.ToInt32() - 1]; }
  public static bool IsWindowVisible(IntPtr h) { return (bool)Row(h)[0]; }
  public static bool IsIconic(IntPtr h) { return (bool)Row(h)[1]; }
  public static int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n) { s.Append((string)Row(h)[2]); return s.Length; }
  public static bool GetWindowRect(IntPtr h, out RECT r) { r = new RECT(); r.Right = (int)Row(h)[3]; r.Bottom = (int)Row(h)[4]; return true; }
  public static uint GetDpiForWindow(IntPtr h) { return (uint)(int)Row(h)[5]; }
}
"@
$wechatProcesses = @{ 1 = $true }
$expectedPid = '${expectedPid}'
[Win32WechatWindow]::Rows = @(${windows.map((w) => `,@([bool]$${w.visible}, [bool]$${w.minimized}, '${w.title}', ${w.width}, ${w.height}, ${w.dpi})`).join("")})
${detector}
@{ ok = $true; login = [bool](Test-WechatLoginWindowShown) } | ConvertTo-Json -Compress`, {}, { ensure: false, timeout: 30_000 });
  const win = (over) => ({ visible: true, minimized: false, title: "微信", width: 296, height: 388, dpi: 96, ...over });
  assert.equal(replay([win({})]).login, true, "the field login window (100%)");
  assert.equal(replay([win({ width: 370, height: 485, dpi: 120 })]).login, true, "the same window at 125%");
  assert.equal(replay([win({ title: "Weixin", width: 330, height: 219 }), win({})]).login, true, "beside WeChat's small helper window");
  assert.equal(replay([win({ width: 1120, height: 760 })]).login, false, "a main-size window is not the login window");
  assert.equal(replay([win({ minimized: true })]).login, false);
  assert.equal(replay([win({ visible: false })]).login, false);
  assert.equal(replay([win({ title: "张经理" })]).login, false, "a small chat popup is not the login window");
  assert.equal(replay([win({})], "1").login, true, "the target account's own login window");
  assert.equal(replay([win({})], "2").login, false, "another WeChat's login window says nothing about the target account");
  assert.equal(replay([win({ width: 740, height: 970, dpi: 240 })]).login, true, "the login window at 250% scaling");
}

// The fixtures below run slices of the window script; the whole script must also parse
// (2026-11-13: a leftover line from an edit broke every real run while the slices passed).
{
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wechat-window-parse-")), "normalize.ps1");
  fs.writeFileSync(file, "\uFEFF" + NORMALIZE_WECHAT_WINDOW_SCRIPT, "utf8");
  const parsed = runPowerShell("$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:XIAOXI_PARSE_FILE, [ref]$null, [ref]$errors); @{ ok = $true; errors = @($errors | ForEach-Object { '{0}: {1}' -f $_.Extent.StartLineNumber, $_.Message }) } | ConvertTo-Json -Compress",
    { XIAOXI_PARSE_FILE: file }, { ensure: false, timeout: 60_000 });
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.deepEqual([].concat(parsed.errors || []), [], "the full window script must parse");
}

assert.deepEqual(WECHAT_RPA_WINDOW_LAYOUTS, {
  main: { width: 1120, height: 760, layoutMode: "stable_target" },
  momentsStandalone: { layoutMode: "preserve_native_moments_popup" }
});

const workArea = { left: 12, top: 24, width: 2200, height: 1200 };
assert.deepEqual(resolveWechatRpaWindowTarget({ surfaceMode: "integrated", dpi: 96, workArea }), {
  x: 12,
  y: 24,
  width: 1120,
  height: 760,
  dpi: 96,
  layoutMode: "stable_target"
});
assert.deepEqual(resolveWechatRpaWindowTarget({ surfaceMode: "integrated", dpi: 120, workArea }), {
  x: 12,
  y: 24,
  width: 1400,
  height: 950,
  dpi: 120,
  layoutMode: "stable_target"
});
assert.deepEqual(resolveWechatRpaWindowTarget({ surfaceMode: "integrated", dpi: 144, workArea }), {
  x: 12,
  y: 24,
  width: 1680,
  height: 1140,
  dpi: 144,
  layoutMode: "stable_target"
});
assert.equal(resolveWechatRpaWindowTarget({ surfaceMode: "standalone", dpi: 120, workArea }), null,
  "standalone Moments must preserve its captured native geometry instead of inventing a target size");

assert.equal(resolveWechatRpaWindowTarget({ surfaceMode: "unknown", dpi: 96, workArea }), null);
assert.equal(resolveWechatRpaWindowTarget({ surfaceMode: "integrated", dpi: 0, workArea }), null);

// Run the actual candidate-selection block against window metadata. No window
// discovery, activation, mouse input or WeChat process is involved.
const selectionStart = NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf("function Select-WechatMainCandidates");
const selectionEnd = NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf("function Get-WechatWindowRecoveryCandidate", selectionStart);
assert.ok(selectionStart >= 0 && selectionEnd > selectionStart);
const selection = NORMALIZE_WECHAT_WINDOW_SCRIPT.slice(selectionStart, selectionEnd);
const versionStart = NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf("function Get-WechatFileVersion");
const versionEnd = NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf('Set-WechatWindowStage "compile"', versionStart);
assert.ok(versionStart >= 0 && versionEnd > versionStart);
const versionProbe = runPowerShell(`
${NORMALIZE_WECHAT_WINDOW_SCRIPT.slice(versionStart, versionEnd)}
@{ ok = $true; present = (Get-WechatFileVersion (Join-Path $PSHOME 'powershell.exe')); absent = (Get-WechatFileVersion 'C:\\no-such-wechat.exe'); empty = (Get-WechatFileVersion '') } | ConvertTo-Json -Compress
`, {}, { ensure: false, timeout: 60_000 });
assert.equal(versionProbe.ok, true, JSON.stringify(versionProbe));
assert.match(versionProbe.present, /^\d+(\.\d+){1,3}$/u);
assert.equal(versionProbe.absent, "");
assert.equal(versionProbe.empty, "");
assert.match(NORMALIZE_WECHAT_WINDOW_SCRIPT, /Get-WechatFileVersion \$matched\.processPath/u);
assert.match(NORMALIZE_WECHAT_WINDOW_SCRIPT, /\$windowDiagnostic\.window_wechat_version = \$wechatVersion/u);
assert.doesNotMatch(NORMALIZE_WECHAT_WINDOW_SCRIPT, /\$windowDiagnostic\.(?:processPath|window_process_path)/u);
const enumerationStart = NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf("function Get-WechatWindowCandidates {");
const enumerationEnd = NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf("function Update-WechatWindowCandidateDiagnostics", enumerationStart);
const enumeration = NORMALIZE_WECHAT_WINDOW_SCRIPT.slice(enumerationStart, enumerationEnd);
const counts = runPowerShell(`
Add-Type 'public static class Win32WechatWindow { public static long[] WindowsForProcesses(int[] pids) { return new long[] { 1, 2 }; } }'
$windowDiagnostic = @{}
$wechatProcesses = @{ 1 = $true }
function Get-WechatWindowCandidate($h, $fallback) {
  $windowDiagnostic.window_hidden_count += 1
  $windowDiagnostic.window_minimized_count += 1
  $windowDiagnostic.window_rejected_layout_count += 1
  $windowDiagnostic.window_class_code = 'fixture'
  return $null
}
${enumeration}
$null = Get-WechatWindowCandidates
$null = Get-WechatWindowCandidates
$second = $windowDiagnostic.Clone()
$wechatProcesses = @{}
$null = Get-WechatWindowCandidates
@{ ok=$true; second=$second; empty=$windowDiagnostic } | ConvertTo-Json -Depth 4 -Compress
`, {}, { ensure: false, timeout: 60_000 });
assert.equal(counts.ok, true, JSON.stringify(counts));
for (const key of ["window_native_count", "window_hidden_count", "window_minimized_count", "window_rejected_layout_count"]) {
  assert.equal(counts.second[key], 2, `${key} must describe one enumeration, not accumulated recovery samples`);
  assert.equal(counts.empty[key], 0);
}
assert.equal(counts.empty.window_class_code, undefined);
const selected = runPowerShell(`
${WECHAT_MAIN_WINDOW_RULES_SCRIPT}
function Set-WechatWindowStage([string]$stage) {}
function Test-WechatShellNavigation([object]$window) { return [bool]$window.shellNavigation }
function Test-WechatVisualNavigation([object]$window) { return [bool]$window.visualNavigation }
${selection}
function Select-Fixture([object[]]$windows) {
  $windowDiagnostic = @{}
  $matches = @(Select-WechatMainCandidates $windows)
  if ($matches.Count -eq 0) { @{ ok = $false; reason = "personal_wechat_main_window_not_found" } | ConvertTo-Json -Compress; return }
  if ($matches.Count -gt 1) { @{ ok = $false; reason = "wechat_window_ambiguous" } | ConvertTo-Json -Compress; return }
  $matched = $matches[0]
  @{ ok = $true; hWnd = [int64]$matched.hWnd } | ConvertTo-Json -Compress
}
$main = @{ hWnd=101; windowClass='mmui::MainWindow'; hasMainRenderChild=$false; owner=0; layoutRank=2; styleRank=4; classRank=3; area=851200; visible=$true; toolWindow=$false; shellNavigation=$false }
$other = $main.Clone(); $other.hWnd=102; $other.windowClass='QtUnknownQWindowIcon'; $other.classRank=0; $other.area=2000000
$owned = $main.Clone(); $owned.hWnd=103; $owned.owner=101
$legacy = $main.Clone(); $legacy.hWnd=104; $legacy.windowClass='QtQWindowIcon'; $legacy.classRank=0; $legacy.hasMainRenderChild=$true
$second = $main.Clone(); $second.hWnd=105; $second.area=900000
$shell = $other.Clone(); $shell.hWnd=106; $shell.shellNavigation=$true
$visual = $other.Clone(); $visual.hWnd=107; $visual.visualNavigation=$true
$ownedVisual = $visual.Clone(); $ownedVisual.owner=101
$titled = $legacy.Clone(); $titled.hWnd=108; $titled.title='微信'; $titled.pid=8
$popout = $titled.Clone(); $popout.hWnd=109; $popout.title='测试客户甲'; $popout.layoutRank=1
$otherAccount = $popout.Clone(); $otherAccount.hWnd=110; $otherAccount.pid=9
$untitled = $popout.Clone(); $untitled.hWnd=111; $untitled.title=''
$chatHistory = $titled.Clone(); $chatHistory.hWnd=113; $chatHistory.title='搜索聊天记录'
$secondTitled = $titled.Clone(); $secondTitled.hWnd=112
@{
  ok=$true
  main=(Select-Fixture @($main,$other) | ConvertFrom-Json)
  unknown=(Select-Fixture @($other,$owned) | ConvertFrom-Json)
  ambiguous=(Select-Fixture @($main,$second) | ConvertFrom-Json)
  legacy=(Select-Fixture @($legacy) | ConvertFrom-Json)
  shell=(Select-Fixture @($shell) | ConvertFrom-Json)
  visual=(Select-Fixture @($visual) | ConvertFrom-Json)
  ownedVisual=(Select-Fixture @($ownedVisual) | ConvertFrom-Json)
  ambiguousVisual=(Select-Fixture @($visual,$main) | ConvertFrom-Json)
  popout=(Select-Fixture @($popout,$titled) | ConvertFrom-Json)
  otherAccount=(Select-Fixture @($titled,$otherAccount) | ConvertFrom-Json)
  untitled=(Select-Fixture @($titled,$untitled) | ConvertFrom-Json)
  chatHistory=(Select-Fixture @($chatHistory,$titled) | ConvertFrom-Json)
  secondTitled=(Select-Fixture @($titled,$secondTitled,$popout) | ConvertFrom-Json)
} | ConvertTo-Json -Depth 5 -Compress
`, {}, { ensure: false, timeout: 60_000 });
assert.equal(selected.ok, true, JSON.stringify(selected));
assert.equal(selected.main.ok, true, "A recognized main HWND must not be discarded solely because its render-child class changed");
assert.equal(selected.main.hWnd, 101);
assert.equal(selected.unknown.ok, false, "A large unknown Qt window or owned popup is not sufficient main-window evidence");
assert.equal(selected.visual.hWnd, 107, "A UIA-less Qt main window needs positive visual navigation evidence");
assert.equal(selected.ownedVisual.ok, false, "Visual evidence must not promote an owned popup");
assert.equal(selected.ambiguousVisual.reason, "wechat_window_ambiguous", "Visual fallback must not silently choose among two main windows");
assert.equal(selected.chatHistory.hWnd, 108, "the 搜索聊天记录 window is not a second main window (field 2026-12-23)");
assert.equal(selected.popout.hWnd, 108, "a chat pulled out into its own window is not a second main window (feedback 93774dde)");
for (const key of ["otherAccount", "untitled", "secondTitled"]) assert.equal(selected[key].reason, "wechat_window_ambiguous", `${key} stays ambiguous`);
assert.equal(selected.ambiguous.reason, "wechat_window_ambiguous", "Never choose a second main window merely because it is larger");
assert.equal(selected.legacy.hWnd, 104, "Retain the existing render-child adapter");
assert.equal(selected.shell.hWnd, 106, "An independently verified chat/contact navigation shell can identify the Qt main host");

// A standalone Moments surface must never become a send target, but it may
// provide the one safe executable path with which to ask WeChat to restore its
// actual main host before discovery is retried.
const recoveryStart = NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf("function Get-WechatWindowRecoveryCandidate");
const recoveryEnd = NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf("function Test-MatchedWechatWindowIdentity", recoveryStart);
assert.ok(recoveryStart >= 0 && recoveryEnd > recoveryStart,
  "a strict main-window miss must have a bounded, executable-only recovery path");
const recovery = NORMALIZE_WECHAT_WINDOW_SCRIPT.slice(recoveryStart, recoveryEnd);
const recoverySelection = runPowerShell(`
${recovery}
$windowDiagnostic = @{}
$standalone = @{ hWnd=201; processPath='C:\\Weixin\\Weixin.exe'; pid=8; visible=$true; minimized=$false; toolWindow=$false; owner=0; layoutRank=2; hasMainRenderChild=$false; shellNavigation=$false; windowClass='Qt51514QWindowIcon' }
$sameExecutable = $standalone.Clone(); $sameExecutable.hWnd=202; $sameExecutable.pid=9
$otherExecutable = $standalone.Clone(); $otherExecutable.hWnd=203; $otherExecutable.processPath='C:\\WeChat\\WeChat.exe'
$weakAuxiliary = $standalone.Clone(); $weakAuxiliary.hWnd=204; $weakAuxiliary.windowClass='QtUnknownQWindowIcon'
$unknownQt = $standalone.Clone(); $unknownQt.windowClass='QtUnknownQWindowIcon'
@{
  one=(Get-WechatWindowRecoveryCandidate @($standalone)).hWnd
  crossPid=(Get-WechatWindowRecoveryCandidate @($standalone,$sameExecutable)) -eq $null
  ambiguous=(Get-WechatWindowRecoveryCandidate @($standalone,$otherExecutable)) -eq $null
  weakAuxiliary=(Get-WechatWindowRecoveryCandidate @($standalone,$weakAuxiliary)) -eq $null
  unknownQt=(Get-WechatWindowRecoveryCandidate @($unknownQt)) -eq $null
} | ConvertTo-Json -Compress
`, {}, { ensure: false, timeout: 60_000 });
assert.equal(recoverySelection.one, 201, "the sole standalone surface may request WeChat's own main-window restore");
assert.equal(recoverySelection.crossPid, true, "a second standalone WeChat PID must not be guessed as the same account");
assert.equal(recoverySelection.ambiguous, true, "different executable paths must not be guessed as one recoverable main window");
assert.equal(recoverySelection.weakAuxiliary, true, "a recovery trigger must be the only initial candidate, not merely the only matching one");
assert.equal(recoverySelection.unknownQt, true, "an unknown Qt surface must not become a recovery trigger");

// Exercise the actual recovery decision block with re-enumerated metadata.
// The only accepted post-activation result is one strict main candidate from
// the same PID that supplied the standalone surface.
const recoveryFlowStart = NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf("if (-not $expectedHandleIsValid) {\n  $matches = @(Select-WechatMainCandidates $candidateMatches)");
const recoveryFlowEnd = NORMALIZE_WECHAT_WINDOW_SCRIPT.indexOf("$windowDiagnostic.window_main_count = $matches.Count", recoveryFlowStart);
assert.ok(recoveryFlowStart >= 0 && recoveryFlowEnd > recoveryFlowStart,
  "recovery must re-enumerate and strictly select a proven main window");
const recoveryFlow = NORMALIZE_WECHAT_WINDOW_SCRIPT.slice(recoveryFlowStart, recoveryFlowEnd);
const recoveryFlowResult = runPowerShell(`
$ErrorActionPreference = "Stop"
trap { @{ ok=$false; error=$_.Exception.Message; line=$_.InvocationInfo.ScriptLineNumber } | ConvertTo-Json -Compress; exit 0 }
${WECHAT_MAIN_WINDOW_RULES_SCRIPT}
function Set-WechatWindowStage([string]$stage) {}
function Test-WechatShellNavigation([object]$window) { return [bool]$window.shellNavigation }
function Test-WechatVisualNavigation([object]$window) { return [bool]$window.visualNavigation }
${selection}
${recovery}
function Start-Sleep { param([int]$Milliseconds) }
$windowClock = [Diagnostics.Stopwatch]::StartNew()
function Invoke-RecoveryFixture([int]$recoveredPid, [bool]$inspectOnly = $false, [bool]$minimized = $false, [string]$budgetMode = "") {
  $script:windowNegativeChecks = @{}
  $script:windowSearchBudgetMs = $(if ($budgetMode -eq "spent") { 0 } else { $null })
  $script:fixtureReenumeration = 0
  $script:fixtureActivationCount = 0
  $windowDiagnostic = @{ window_recovery_candidate_count = 0; window_recovery_main_count = 0; window_recovery_attempted = $false; window_recovery_succeeded = $false }
  $standalone = @{ hWnd=210; processPath='C:\\Weixin\\Weixin.exe'; pid=8; visible=$true; minimized=$false; toolWindow=$false; owner=0; layoutRank=2; hasMainRenderChild=$false; shellNavigation=$false; windowClass='Qt51514QWindowIcon' }
  $standalone.minimized = $minimized
  $main = @{ hWnd=211; processPath='C:\\Weixin\\Weixin.exe'; pid=$recoveredPid; visible=$true; minimized=$false; toolWindow=$false; owner=0; layoutRank=2; hasMainRenderChild=$true; shellNavigation=$false; windowClass='QtQWindowIcon' }
  if ($minimized) { $main.hasMainRenderChild = $false; $main.visualNavigation = $true; $main.windowClass = "Qt51514QWindowIcon" }
  function Get-WechatWindowCandidates {
    $script:fixtureReenumeration++
    if ($script:fixtureReenumeration -eq 1) { return @($standalone) }
    return @($main)
  }
  function Update-WechatWindowCandidateDiagnostics([object[]]$candidates) {}
  function Test-WechatLoginWindowShown { return $false }
  function Test-XiaoxiUserIdle { return $true }
  function Request-PersonalWechatActivation([object]$window) { $script:fixtureActivationCount++; if ($budgetMode -eq "spendOnActivation") { $script:windowSearchBudgetMs = 0 }; return $true }
  $expectedHandleIsValid = $false
  $nativeActivationRequested = $false
  $candidateMatches = @(Get-WechatWindowCandidates)
  $matches = @()
  ${recoveryFlow}
  @{ activation=$script:fixtureActivationCount; hWnd=$(if ($matches.Count -eq 1) { [int64]$matches[0].hWnd } else { 0 }); recoverySucceeded=$windowDiagnostic.window_recovery_succeeded; budgetSpent=[bool]$windowDiagnostic.window_search_budget_spent; recoveryMainCount=$windowDiagnostic.window_recovery_main_count } | ConvertTo-Json -Compress
}
@{
  minimized=(Invoke-RecoveryFixture 8 $false $true | ConvertFrom-Json)
  minimizedInspect=(Invoke-RecoveryFixture 8 $true $true | ConvertFrom-Json)
  samePid=(Invoke-RecoveryFixture 8 | ConvertFrom-Json)
  otherPid=(Invoke-RecoveryFixture 9 | ConvertFrom-Json)
  inspectOnly=(Invoke-RecoveryFixture 8 $true | ConvertFrom-Json)
  budgetSpent=(Invoke-RecoveryFixture 8 $false $false "spent" | ConvertFrom-Json)
  budgetSpentOnActivation=(Invoke-RecoveryFixture 8 $false $false "spendOnActivation" | ConvertFrom-Json)
} | ConvertTo-Json -Depth 5 -Compress
`, {}, { ensure: false, timeout: 60_000 });
assert.ok(recoveryFlowResult?.samePid, `recovery fixture must return all scenarios: ${JSON.stringify(recoveryFlowResult)}`);
assert.equal(recoveryFlowResult.minimized.hWnd, 211, "A minimized empty-tree window must enter recovery and require fresh main-window evidence");
assert.equal(recoveryFlowResult.minimizedInspect.activation, 0);
assert.equal(recoveryFlowResult.samePid.activation, 1, "a successful recovery may request native activation exactly once");
assert.equal(recoveryFlowResult.samePid.hWnd, 211, "re-enumeration must choose the newly proven main HWND, never the standalone surface");
assert.equal(recoveryFlowResult.samePid.recoverySucceeded, true);
assert.equal(recoveryFlowResult.otherPid.activation, 1, "the trigger remains bounded even when the result is rejected");
assert.equal(recoveryFlowResult.otherPid.hWnd, 0, "a strict main HWND from a different PID must fail closed");
// 1.3.4 field: past the search budget the run ends as "main window not found" instead of the host's bare timeout,
// and WeChat is not woken up for a look that would never happen.
assert.equal(recoveryFlowResult.budgetSpent.activation, 0, "no WeChat activation once the budget is spent");
assert.equal(recoveryFlowResult.budgetSpent.hWnd, 0);
assert.equal(recoveryFlowResult.budgetSpent.budgetSpent, true);
assert.equal(recoveryFlowResult.budgetSpentOnActivation.activation, 1);
assert.equal(recoveryFlowResult.budgetSpentOnActivation.hWnd, 211, "after an activation the restored window is looked at at least once");
assert.equal(recoveryFlowResult.otherPid.recoverySucceeded, false);
assert.equal(recoveryFlowResult.inspectOnly.activation, 0, "a read-only inspection must never request WeChat activation");
assert.equal(recoveryFlowResult.inspectOnly.hWnd, 0, "a read-only inspection must not promote the standalone surface");
console.log("wechat window layout and candidate-selection self-check passed");
