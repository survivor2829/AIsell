"use strict";
// Deletes one friend in personal WeChat (user 2026-11-25: a contact who blocked or deleted the account should
// also leave the WeChat friend list). Path measured on WeChat 4.2.0.53 on the dev test account:
//   chat → 聊天信息 → the member cell → profile card (its own window, mmui::ProfileUniquePop) → 更多 → 删除联系人
//   → confirm 删除"<name>"？ → 删除
// Every element is found by its UI Automation name/type/class and clicked at the centre of its live bounding box:
// no coordinate or ratio is written down, so display scaling and window size do not matter.
// Identity is checked four times — chat title, member cell, profile card name (and 微信号 when known), and the
// confirm text — and any mismatch stops before 删除. After 删除 the result is read back; if it cannot be, the
// outcome is unknown and nothing is retried.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { focusWechatWindowAsync, runPowerShellAsync, openWechatSearchResultAsync, searchCapturePath, discardSearchCapture } = require("./wechat_window_driver.cjs");
const { customerSearchPlan } = require("./state_machine.cjs");
const { VISUAL_DELETE_SCRIPT } = require("./wechat_delete_contact_visual.cjs");
const { PREPARATION_PERMIT_POWERSHELL } = require("./wechat_click_permit.cjs");
const { WECHAT_PRIVATE_HEADER_POWERSHELL } = require("./wechat_header_title.cjs");
// The UI Automation steps cannot start: this WeChat gives no tree (b070e34b, 2026-11-26). Read the screen instead.
const NO_UIA_TREE = new Set(["wechat_main_window_not_found", "search_box_not_found"]);
const VISION_KINDS = new Set(["member", "card_more", "menu_item", "confirm"]);

// AI 看图 for the screen-reading delete (1.3.76): the script leaves "<id>.req.json" plus its picture in a folder of its
// own and waits; each request is answered once through eyes.deleteStep (wechat-vision-check.cjs), and the answer is
// written as "<id>.res.json" (via a temporary name, so the script never reads half a file). Returns a stop function.
function answerEyes(folder, eyes, { name, onAi, stopped }) {
  const handled = new Set();
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      for (const file of fs.readdirSync(folder).filter((entry) => entry.endsWith(".req.json"))) {
        const id = file.slice(0, -".req.json".length);
        if (handled.has(id)) continue;
        handled.add(id);
        let answer = { ok: false, reason: "vision_failed" };
        try {
          const request = JSON.parse(fs.readFileSync(path.join(folder, file), "utf8"));
          const picture = path.join(folder, path.basename(String(request.file || "")));
          if (!VISION_KINDS.has(String(request.kind)) || !fs.existsSync(picture)) answer = { ok: false, reason: "vision_request_invalid" };
          // 停止 pressed: answered at once, the script stops without waiting for the model.
          else if (stopped?.()) answer = { ok: false, reason: "stopped" };
          else {
            try { onAi?.(String(request.kind)); } catch { /* display only */ }
            const read = await eyes.deleteStep({ file: picture, kind: String(request.kind), name });
            answer = { ok: read?.ok === true, group: read?.group === true, reason: String(read?.reason || ""), points: read?.ok === true ? read.points : {} };
          }
        } catch (error) { answer = { ok: false, reason: String(error?.code || "vision_failed") }; }
        fs.writeFileSync(path.join(folder, `${id}.res.tmp`), JSON.stringify(answer));
        fs.renameSync(path.join(folder, `${id}.res.tmp`), path.join(folder, `${id}.res.json`));
      }
    } catch { /* the folder went away: the run is over */ }
    finally { busy = false; }
  }, 150);
  timer.unref?.();
  return () => clearInterval(timer);
}

const { SEARCH_SURFACE_PS, SEARCH_EDIT_PS } = require("./wechat_search_surface.cjs");
const DELETE_SCRIPT = String.raw`
${SEARCH_SURFACE_PS}
${SEARCH_EDIT_PS}
${PREPARATION_PERMIT_POWERSHELL}
${WECHAT_PRIVATE_HEADER_POWERSHELL}
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class XiaoxiDel {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  // KEYBDINPUT inside INPUT: the union starts at 8 on 64-bit, at 4 on 32-bit (either PowerShell may run this).
  [StructLayout(LayoutKind.Explicit, Size = 40)] public struct INPUT64 {
    [FieldOffset(0)] public uint type; [FieldOffset(8)] public ushort vk; [FieldOffset(10)] public ushort scan;
    [FieldOffset(12)] public uint flags; [FieldOffset(16)] public uint time; [FieldOffset(24)] public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit, Size = 28)] public struct INPUT32 {
    [FieldOffset(0)] public uint type; [FieldOffset(4)] public ushort vk; [FieldOffset(6)] public ushort scan;
    [FieldOffset(8)] public uint flags; [FieldOffset(12)] public uint time; [FieldOffset(16)] public IntPtr extra; }
  [DllImport("user32.dll", EntryPoint = "SendInput")] static extern uint Send64(uint count, INPUT64[] inputs, int size);
  [DllImport("user32.dll", EntryPoint = "SendInput")] static extern uint Send32(uint count, INPUT32[] inputs, int size);
  // Types text as Unicode key presses: no clipboard, no input method in the way. False when Windows refused a key.
  public static bool TypeText(string text) {
    if (String.IsNullOrEmpty(text) || text.Length > 500) return false;
    int n = text.Length * 2;
    if (IntPtr.Size == 8) {
      var keys = new INPUT64[n];
      for (int i = 0; i < n; ++i) { keys[i].type = 1; keys[i].scan = text[i/2]; keys[i].flags = (uint)((i%2 == 0) ? 4 : 6); }
      return Send64((uint)n, keys, Marshal.SizeOf(typeof(INPUT64))) == (uint)n;
    }
    var small = new INPUT32[n];
    for (int i = 0; i < n; ++i) { small[i].type = 1; small[i].scan = text[i/2]; small[i].flags = (uint)((i%2 == 0) ? 4 : 6); }
    return Send32((uint)n, small, Marshal.SizeOf(typeof(INPUT32))) == (uint)n;
  }
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  public static uint LastInputTick() { var info = new LASTINPUTINFO(); info.cbSize = (uint)Marshal.SizeOf(info);
    if (Environment.GetEnvironmentVariable("XIAOXI_UNATTENDED_INPUT") == "1") return 1u; return GetLastInputInfo(ref info) ? info.dwTime : UInt32.MaxValue; }
}
"@
[XiaoxiDel]::SetProcessDPIAware() | Out-Null
$name = [string]$env:XIAOXI_DELETE_NAME
$wechatId = [string]$env:XIAOXI_DELETE_WECHAT_ID
$confirm = $env:XIAOXI_DELETE_CONFIRM -eq "1"
$phase = [string]$env:XIAOXI_DELETE_PHASE
$expectedPid = [string]$env:XIAOXI_EXPECTED_PID
$expectedHwnd = [string]$env:XIAOXI_EXPECTED_HWND
$uniqueName = $env:XIAOXI_DELETE_UNIQUE_NAME -eq "1"
$ui = [System.Windows.Automation.AutomationElement]
$all = [System.Windows.Automation.Condition]::TrueCondition
$scope = [System.Windows.Automation.TreeScope]

function Out-Result($ok, $stage, $reason, $extra = @{}) {
  $result = @{ ok = [bool]$ok; stage = [string]$stage; reason = [string]$reason }
  foreach ($key in $extra.Keys) { $result[$key] = $extra[$key] }
  if ($phase -eq "open") {
    Assert-XiaoxiSearchSurface
    $result.search_box_seen = [bool]$script:searchBoxSeen
  }
  $result | ConvertTo-Json -Compress
  exit 0
}
function Get-WxWindows {
  $pids = @(Get-Process Weixin -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
  @($ui::RootElement.FindAll($scope::Children, $all) | Where-Object { $pids -contains $_.Current.ProcessId })
}
function Get-WxWindow([string]$className) { Get-WxWindows | Where-Object { $_.Current.ClassName -eq $className } | Select-Object -First 1 }
# The chat window: the one the shared window rules already confirmed (its handle), whatever UI Automation calls
# it. 4.2.0.53 reports mmui::MainWindow, but 1.3.73 on a 200% laptop (b070e34b, 2026-11-26) found no window of
# that class and skipped all 36 people; a WeChat window holding the 搜索 box and the chat list is the fallback.
function Get-WxMain {
  if ($expectedHwnd) {
    try {
      $byHandle = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr][int64]$expectedHwnd)
      if ($byHandle -and (-not $expectedPid -or [string]$byHandle.Current.ProcessId -eq $expectedPid)) { return $byHandle }
    } catch { }
  }
  $byClass = Get-WxWindow "mmui::MainWindow"
  if ($byClass) { return $byClass }
  # Only the chat window: the 搜索 box and the chat list together (a contacts or Moments window has a search box too).
  foreach ($w in @(Get-WxWindows)) {
    if (@(Find-Elements $w "Edit" "搜索" "").Count -and @(Find-Elements $w "ListItem" $null "mmui::ChatSessionCell").Count) { return $w }
  }
  $null
}
# $elementName is untyped on purpose: a [string] parameter turns $null ("any name") into "".
function Find-Elements($root, [string]$type, $elementName, [string]$className) {
  if (-not $root) { return @() }
  @($root.FindAll($scope::Descendants, $all) | Where-Object {
    $c = $_.Current
    (-not $type -or $c.ControlType.ProgrammaticName -eq "ControlType.$type") -and
    ($null -eq $elementName -or $c.Name -eq $elementName) -and
    (-not $className -or $c.ClassName -eq $className)
  })
}
# The first WeChat window holding a matching element: the 更多 menu and the delete confirm are drawn inside the
# profile card on 4.2.0.53, but another build or Windows version may give them a popup window of their own
# (user report 2026-11-25: the menu showed and vanished because it was looked for in the card only).
# Popups are searched before the main window, and by a UIA condition (not a full tree walk) so a short-lived menu
# is read before it closes.
function Find-Anywhere([string]$type, [string]$elementName) {
  $condition = New-Object System.Windows.Automation.AndCondition(
    (New-Object System.Windows.Automation.PropertyCondition($ui::ControlTypeProperty, [System.Windows.Automation.ControlType]::$type)),
    (New-Object System.Windows.Automation.PropertyCondition($ui::NameProperty, $elementName)))
  $windows = @(Get-WxWindows)
  foreach ($w in @($windows | Where-Object { $_.Current.ClassName -ne "mmui::MainWindow" }) + @($windows | Where-Object { $_.Current.ClassName -eq "mmui::MainWindow" })) {
    $hit = $w.FindFirst($scope::Descendants, $condition); if ($hit) { return $hit }
  }
  return $null
}
# The confirm's own button: walk up from the 删除"<name>"？ text to the nearest container holding exactly one button
# with this name. Never the first 删除 of a whole window (another build may draw the confirm inside the main window).
function Find-ConfirmButton([string]$buttonName) {
  $text = Find-Anywhere "Text" $question
  if (-not $text) { return $null }
  $condition = New-Object System.Windows.Automation.AndCondition(
    (New-Object System.Windows.Automation.PropertyCondition($ui::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)),
    (New-Object System.Windows.Automation.PropertyCondition($ui::NameProperty, $buttonName)))
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $node = $text
  foreach ($level in 1..4) {
    $node = $walker.GetParent($node)
    if (-not $node) { return $null }
    $buttons = $node.FindAll($scope::Descendants, $condition)
    if ($buttons.Count -eq 1) { return $buttons[0] }
    if ($buttons.Count -gt 1) { return $null }
  }
  return $null
}
function Wait-Element([scriptblock]$probe, [int]$timeoutMs = 3000) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
  do { Assert-XiaoxiPreparationActive; if ($phase -eq "open") { Assert-XiaoxiSearchSurface }; $found = & $probe; if ($found) { return $found }; Start-Sleep -Milliseconds 150 } while ([DateTime]::UtcNow -lt $deadline)
  return $null
}
# Someone touching the mouse or keyboard stops the run before the next press (our own presses move the mark).
$script:ownInputTick = [XiaoxiDel]::LastInputTick()
function Test-UserInput { ([XiaoxiDel]::LastInputTick() - $script:ownInputTick) -gt 300 }
function Click-Element($element) {
  # Panels slide in: click only once the element has stopped moving (two equal reads in a row).
  $box = $element.Current.BoundingRectangle
  foreach ($i in 1..12) {
    Assert-XiaoxiPreparationActive
    Start-Sleep -Milliseconds 100
    $next = $element.Current.BoundingRectangle
    if ($next.X -eq $box.X -and $next.Y -eq $box.Y -and $next.Width -eq $box.Width) { break }
    $box = $next
  }
  if ($box.Width -le 0 -or $box.Height -le 0) { return $false }
  Assert-XiaoxiPreparationActive
  $cx = [int]($box.X + $box.Width / 2); $cy = [int]($box.Y + $box.Height / 2)
  if ($phase -eq "open") { Assert-XiaoxiSearchSurface $cx $cy -AtPoint -MainOnly:($script:searchInputPhase -eq "search_focus") }
  [XiaoxiDel]::SetCursorPos($cx,$cy) | Out-Null
  Start-Sleep -Milliseconds 90
  Assert-XiaoxiPreparationActive
  if ($phase -eq "open") { Assert-XiaoxiSearchSurface $cx $cy -AtPoint -Cursor -MainOnly:($script:searchInputPhase -eq "search_focus") }
  [XiaoxiDel]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 40; [XiaoxiDel]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 30
  $script:ownInputTick = [XiaoxiDel]::LastInputTick()
  return $true
}
function Press-Element($element, $stage) {
  if (Test-UserInput) { Stop-Before $stage "wechat_external_input_detected" }
  Click-Element $element | Out-Null
}
function Close-Profile {
  # Leave nothing open. A dialog drawn inside the main window (e.g. 发起群聊 from a stray press on 添加) is
  # cancelled by its own 取消; then the profile card's confirm is cancelled and Esc closes its menu/card.
  $mainWindow = Get-WxMain
  foreach ($inner in (Find-Elements $mainWindow "Window" $null "")) {
    $innerCancel = Find-Elements $inner "Button" "取消" "" | Select-Object -First 1
    if ($innerCancel) { Click-Element $innerCancel | Out-Null; Start-Sleep -Milliseconds 300 }
  }
  if ($question) {
    $cancel = Find-ConfirmButton "取消"
    if ($cancel) { Click-Element $cancel | Out-Null; Start-Sleep -Milliseconds 300 }
  }
  $pop = Get-WxWindow "mmui::ProfileUniquePop"
  if (-not $pop) { return }
  $cancel = Find-Elements $pop "Button" "取消" "" | Select-Object -First 1
  if ($cancel) { Click-Element $cancel | Out-Null; Start-Sleep -Milliseconds 300 }
  # Esc only while the card is still open: one more Esc on the main window hides WeChat to the tray.
  foreach ($i in 1..3) {
    if (-not (Get-WxWindow "mmui::ProfileUniquePop")) { break }
    Assert-XiaoxiPreparationActive
    [XiaoxiDel]::keybd_event(0x1B, 0, 0, [UIntPtr]::Zero); [XiaoxiDel]::keybd_event(0x1B, 0, 2, [UIntPtr]::Zero); Start-Sleep -Milliseconds 250
  }
  $script:ownInputTick = [XiaoxiDel]::LastInputTick()
}
function Stop-Before($stage, $reason, $extra = @{}) {
  if ($phase -eq "open") { Out-Result $false $stage $reason $extra }
  # Which WeChat windows were open and what the step saw: the failure report then shows where a build differs.
  # (Plain identifiers under *_kind keys: the diagnostic log keeps those readable and hashes anything else.)
  $extra["window_kind"] = @(Get-WxWindows | ForEach-Object { $_.Current.ClassName })
  Close-Profile; Out-Result $false $stage $reason $extra
}

$question = ""
if (-not $name) { Out-Result $false "input" "delete_name_missing" }
$question = '删除"' + $name + '"？'

# First call: open this person's chat from WeChat's own search (user 2026-11-25: type the 微信号 and click the result,
# the way that works; no screenshot reading, no Enter). The result rows are read by UI Automation (class
# SearchContentCellView, named by the display name): the topmost row named exactly this person. Section headings
# (联系人/群聊) are not relied on: UI Automation does not always list them. Rows of the same name may be this person's
# chat history, or a group chat: a group is refused by the member-cell check, another friend by the card's 微信号.
function Get-ContactResults($mainWindow) {
  if (-not $mainWindow) { return @() }
  $condition = New-Object System.Windows.Automation.PropertyCondition($ui::ClassNameProperty, "mmui::SearchContentCellView")
  $rows = @($mainWindow.FindAll($scope::Descendants, $condition))
  if ($env:XIAOXI_OPEN_CONTACT_SECTION -ne "1") { return $rows }
  # A name search takes only the rows under 联系人 or 最常使用 (WeChat 4.2, dev test account 2026-12-03: an exact name is
  # listed under 最常使用, part of a name under 联系人): the result list names its
  # sections in plain cells (最常使用, 联系人, 群聊, 聊天记录, 搜索网络结果, 查看全部(n)) and a group row has the same class as a
  # friend's, so a group or a chat bearing this name is told apart by the header above it; a group that is still taken
  # is refused by its member count once open.
  $cells = @($mainWindow.FindAll($scope::Descendants, (New-Object System.Windows.Automation.PropertyCondition($ui::ClassNameProperty, "mmui::XTableCell"))) |
    Where-Object { -not $_.Current.IsOffscreen -and [string]$_.Current.Name } |
    ForEach-Object { @{ name = [string]$_.Current.Name; top = [double]$_.Current.BoundingRectangle.Y; height = [double]$_.Current.BoundingRectangle.Height } })
  $places = @($rows | ForEach-Object { @{ top = [double]$_.Current.BoundingRectangle.Y; height = [double]$_.Current.BoundingRectangle.Height; element = $_ } })
  $section = Select-ContactSectionRows $places $cells
  $script:contactSectionTruncated = [bool]$section.truncated
  @($section.rows | ForEach-Object { $_.element })
}
# A group chat's member count as WeChat writes it beside the title: (3), also with full-width brackets.
function Test-MemberCount([string]$text) { return $text -match '^\s*[\(（]\d+[\)）]\s*$' }
# A row counts when the nearest header cell above it is 联系人 or 最常使用 (a 查看全部 or 群聊 cell ends the section).
# Only cells clear of every row are headers: a named cell wrapped around a row is that row, not a section (review
# 2026-12-03). A contact section cut short by 查看全部(n) hides friends, a second of this name among them: nothing is
# taken then (truncated), the screenshot reading decides as before.
function Select-ContactSectionRows($rows, $cells) {
  $middles = @($rows | ForEach-Object { $_.top + ($_.height / 2) })
  $headers = @($cells | Where-Object { $cell = $_; -not @($middles | Where-Object { $_ -gt $cell.top -and $_ -lt ($cell.top + $cell.height) }).Count } | Sort-Object { $_.top })
  $contact = @("联系人", "最常使用")
  $truncated = $false
  foreach ($more in @($headers | Where-Object { $_.name -like "查看全部*" })) {
    $owner = @($headers | Where-Object { $_.top -lt $more.top -and $_.name -notlike "查看全部*" } | Select-Object -Last 1)
    if ($owner.Count -and $contact -contains $owner[0].name) { $truncated = $true }
  }
  $taken = @($rows | Where-Object {
    $middle = $_.top + ($_.height / 2)
    $header = @($headers | Where-Object { ($_.top + $_.height) -le $middle } | Select-Object -Last 1)
    $header.Count -eq 1 -and $contact -contains $header[0].name
  })
  return @{ rows = $taken; truncated = $truncated }
}
if ($phase -eq "open") {
  $query = [string]$env:XIAOXI_DELETE_QUERY
  # Touch asks for a quiet moment first (its minIdleMs): someone using the PC now is left alone, nothing is clicked.
  $minIdle = [int64]([string]$env:XIAOXI_WECHAT_MIN_IDLE_MS -as [int64])
  if ($minIdle -gt 0) {
    $nowTick = [int64]([Environment]::TickCount -band 0xFFFFFFFF)
    $idle = ($nowTick - [int64][XiaoxiDel]::LastInputTick() + 4294967296) % 4294967296
    if ($idle -lt $minIdle) { Out-Result $false "open" "wechat_user_active" @{ idle_ms = $idle } }
  }
  $script:searchInputPhase = "search_focus"
  $script:searchMode = ""
  Assert-XiaoxiSearchSurface
  $main = Get-WxMain
  if (-not $main) { Out-Result $false "open" "wechat_main_window_not_found" @{ window_kind = @(Get-WxWindows | ForEach-Object { $_.Current.ClassName }) } }
  # Only the box WeChat names 搜索; never another edit box (the chat input holds the customer's drafts).
  try { $box = Find-XiaoxiSearchBox $main } catch { Stop-XiaoxiSearchEdit }
  $script:searchBoxSeen = [bool]$box
  if (-not $box) { Out-Result $false "open" "search_box_not_found" }
  # The first click after WeChat comes to the front may only activate the window: click the box again if needed.
  $focused = $false
  foreach ($try in 1..3) {
    Press-Element $box "open"
    if (Wait-Element { if ($box.Current.HasKeyboardFocus) { $true } } 1500) { $focused = $true; break }
  }
  if (-not $focused) { Out-Result $false "open" "search_box_not_focused" }
  try {
    Set-XiaoxiSearchText $box $query {
      if (-not [XiaoxiDel]::TypeText($query)) { Stop-XiaoxiSearchEdit }
    }
  } catch { Stop-XiaoxiSearchEdit }
  $script:searchInputPhase = "search_observation"
  $script:ownInputTick = [XiaoxiDel]::LastInputTick()
  $state = @{ rows = 0 }
  $found = Wait-Element {
    $rows = @(Get-ContactResults (Get-WxMain))
    $state.rows = $rows.Count
    $same = @($rows | Where-Object { $_.Current.Name -eq $name })
    if ($script:contactSectionTruncated) { ,@("truncated") } elseif ($same.Count) { ,$same }
  } 6000
  Assert-XiaoxiSearchSurface
  if ($script:contactSectionTruncated) { Out-Result $false "open" "search_result_truncated" }
  # No rows at all: WeChat had not answered yet (worth another try). Rows without this name: not found.
  if (-not $found) { Out-Result $false "open" $(if ($state.rows) { "search_result_not_found" } else { "search_results_not_loaded" }) @{ result_count = $state.rows } }
  # Touch opens a chat only when one row bears this exact name (two same-named friends: not this way).
  if ($env:XIAOXI_OPEN_REQUIRE_UNIQUE -eq "1" -and @($found).Count -gt 1) { Out-Result $false "open" "search_result_ambiguous" @{ result_count = @($found).Count } }
  # A 微信号 search keeps adding sections for a moment and the rows move down (dev test account 2026-12-02: the first
  # click on 向锦涛 by 微信号 missed one time in two). The row is clicked once it stands still: the same place twice.
  $lastY = $null
  $settle = Wait-Element {
    $rows = @(Get-ContactResults (Get-WxMain) | Where-Object { $_.Current.Name -eq $name })
    if ($rows.Count) {
      $y = ($rows | Sort-Object { $_.Current.BoundingRectangle.Y } | Select-Object -First 1).Current.BoundingRectangle.Y
      if ($null -ne $lastY -and [Math]::Abs($y - $lastY) -lt 1) { $true } else { $script:lastY = $y; $null }
    }
  } 2500
  # The chat is open when its title (left of 聊天信息) is this person.
  $isOpen = {
    $m = Get-WxMain
    if ($env:XIAOXI_OPEN_REQUIRE_UNIQUE -eq "1") {
      if ((Get-XiaoxiChatHeader $m $name) -eq "match") { return $true }
      return
    }
    $infoButton = Find-Elements $m "Button" "聊天信息" "" | Select-Object -First 1
    if ($infoButton) {
      $ib = $infoButton.Current.BoundingRectangle
      Find-Elements $m "Text" $name "" | Where-Object { $b = $_.Current.BoundingRectangle; $b.X -lt $ib.X -and [Math]::Abs(($b.Y + $b.Height / 2) - ($ib.Y + $ib.Height / 2)) -le $ib.Height } | Select-Object -First 1
    }
  }
  $opened = $null
  # Clicking a search result only opens a chat: a second click on the row found afresh is harmless.
  foreach ($try in 1..2) {
    $rows = @(Get-ContactResults (Get-WxMain) | Where-Object { $_.Current.Name -eq $name })
    # The second click only on the row found afresh: with the list gone (the chat opening slowly) nothing is clicked,
    # the open is just waited for a little longer (review 2026-12-02: a stale spot could open another chat).
    if (-not $rows.Count) {
      if ($try -eq 1) { $rows = @($found) } else { $opened = Wait-Element $isOpen 3000; break }
    }
    # Read again once the list stood still: a second same-named row may only have arrived now.
    if ($script:contactSectionTruncated) { Out-Result $false "open" "search_result_truncated" }
    if ($env:XIAOXI_OPEN_REQUIRE_UNIQUE -eq "1" -and $rows.Count -gt 1) { Out-Result $false "open" "search_result_ambiguous" @{ result_count = $rows.Count } }
    $target = $rows | Sort-Object { $_.Current.BoundingRectangle.Y } | Select-Object -First 1
    $script:searchInputPhase = "before_search_result_press"
    Press-Element $target "open"
    $script:searchInputPhase = "search_landing"
    Assert-XiaoxiSearchSurface
    $opened = Wait-Element $isOpen $(if ($try -eq 1) { 2500 } else { 4000 })
    if ($opened) { break }
  }
  if ($env:XIAOXI_OPEN_REQUIRE_UNIQUE -eq "1") {
    $header = Get-XiaoxiChatHeader (Get-WxMain) $name
    if ($header -eq "group") { Out-Result $false "open" "search_result_is_group" }
    if ($header -eq "mismatch") { Out-Result $false "open" "search_result_title_mismatch" }
    if ($header -ne "match") { Out-Result $false "open" "chat_not_opened" }
  }
  if (-not $opened) { Out-Result $false "open" "chat_not_opened" }
  # A group bearing this name opens with the same title text, plus its member count beside it (WeChat 4.2, dev test
  # account 2026-12-03: 测试 then (3); a friend's chat has none; a build that writes 测试(3) as one text is caught too).
  # Touch never takes a group for a friend.
  if ($env:XIAOXI_OPEN_REQUIRE_UNIQUE -eq "1") {
    $m = Get-WxMain
    $infoButton = Find-Elements $m "Button" "聊天信息" "" | Select-Object -First 1
    if (-not $infoButton) { Out-Result $false "open" "chat_not_opened" }
    $ib = $infoButton.Current.BoundingRectangle
    $count = @(Find-Elements $m "Text" $null "" | Where-Object { $b = $_.Current.BoundingRectangle
      $b.X -lt $ib.X -and [Math]::Abs(($b.Y + $b.Height / 2) - ($ib.Y + $ib.Height / 2)) -le $ib.Height -and ((Test-MemberCount ([string]$_.Current.Name)) -or ([string]$_.Current.Name -match ("^" + [regex]::Escape($name) + "\s*[\(（]\d+[\)）]\s*$"))) })
    if ($count.Count) { Out-Result $false "open" "search_result_is_group" }
  }
  # The window this was done in, as WeChat reports it: the caller compares it with the one it asked for.
  $acted = Get-WxMain
  Out-Result $true "open" "" @{ opened = $true; pid = [int]$acted.Current.ProcessId; hwnd = [string]$acted.Current.NativeWindowHandle }
}

# Second call: the confirm dialog the first call left open must still name exactly this person; only then 删除
# is pressed. Anything after the press that cannot be read back is unknown (the caller treats a timeout the same).
if ($phase -eq "commit") {
  if (-not (Find-Anywhere "Text" $question)) { Stop-Before "commit" "confirm_dialog_gone" @{ notClicked = $true } }
  $deleteButton = Find-ConfirmButton "删除"
  if (-not $deleteButton) { Stop-Before "commit" "confirm_button_not_found" @{ notClicked = $true } }
  if (Test-UserInput) { Stop-Before "commit" "wechat_external_input_detected" @{ notClicked = $true } }
  Click-Element $deleteButton | Out-Null
  $gone = Wait-Element {
    $p = if (Get-WxWindow "mmui::ProfileUniquePop") { $true } else { Find-Anywhere "Text" $question }
    $m = Get-WxMain
    $rows = Find-Elements $m "ListItem" $null "mmui::ChatSessionCell" | Where-Object { $_.Current.Name -eq $name -or $_.Current.Name.StartsWith($name + " ") }
    $open = Find-Elements $m "Text" $name "mmui::XTextView"
    if (-not $p -and -not @($rows).Count -and -not @($open).Count) { $true }
  } 5000
  if ($gone) { Out-Result $true "done" "" @{ deleted = $true } }
  Out-Result $false "verify" "delete_outcome_unknown" @{ outcomeUnknown = $true }
}
Close-Profile
$main = Get-WxMain
if (-not $main) { Out-Result $false "window" "wechat_main_window_not_found" @{ window_kind = @(Get-WxWindows | ForEach-Object { $_.Current.ClassName }) } }
if ($expectedPid -and [string]$main.Current.ProcessId -ne $expectedPid) { Out-Result $false "window" "wechat_window_changed" }

# 1. The open chat is this person: the title sits on the row of the 聊天信息 button, left of it.
$info = Find-Elements $main "Button" "聊天信息" "" | Select-Object -First 1
if (-not $info) { Out-Result $false "title" "chat_info_button_not_found" }
$infoBox = $info.Current.BoundingRectangle
$title = Find-Elements $main "Text" $name "" | Where-Object {
  $b = $_.Current.BoundingRectangle; $b.X -lt $infoBox.X -and [Math]::Abs(($b.Y + $b.Height / 2) - ($infoBox.Y + $infoBox.Height / 2)) -le $infoBox.Height
} | Select-Object -First 1
if (-not $title) { Out-Result $false "title" "chat_title_mismatch" }

# 2. 聊天信息 → the one member cell, named exactly (a group chat has several and is refused). The button toggles
# the side panel, so it is pressed only when the panel is not already open.
if (-not (Find-Elements $main "Button" $null "mmui::ChatMemberCell").Count) { Press-Element $info "member" }
$members = Wait-Element { $cells = Find-Elements (Get-WxMain) "Button" $null "mmui::ChatMemberCell"; if ($cells.Count) { ,$cells } }
if (-not $members) { Stop-Before "member" "chat_member_not_found" }
if (@($members).Count -ne 1 -or $members[0].Current.Name -ne $name) { Stop-Before "member" "chat_member_mismatch" @{ members = @($members).Count } }
Press-Element $members[0] "profile"

# 3. The profile card shows the same name, and the same 微信号 when the contact list has one.
$pop = Wait-Element { $p = Get-WxWindow "mmui::ProfileUniquePop"; if ($p -and (Find-Elements $p "Text" $name "").Count) { $p } }
if (-not $pop) { Stop-Before "profile" "profile_card_not_found" }
# The 微信号 is read the way WeChat may draw it: a "微信号：" label with the value beside it (Text, or a selectable
# Edit whose text is its Value), or one element "微信号：xxx". Same row = vertical centres within the label height.
function Get-ElementText($element) {
  $text = [string]$element.Current.Name
  if (-not $text) { try { $text = [string]$element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch { } }
  return $text
}
$idCheck = @{ id_label_kind = "none"; id_value_kind = "none"; shown_length = 0; stored_length = $wechatId.Length }
$shownId = ""
$cardNodes = @($pop.FindAll($scope::Descendants, $all))
$idLabel = $cardNodes | Where-Object { $_.Current.Name -match '^\s*微信号\s*[:：]?' } | Select-Object -First 1
if ($idLabel) {
  $inline = ([string]$idLabel.Current.Name -replace '^\s*微信号\s*[:：]?\s*', '')
  if ($inline) { $shownId = $inline; $idCheck.id_label_kind = "inline"; $idCheck.id_value_kind = "inline" }
  else {
    $idCheck.id_label_kind = "separate"
    $labelBox = $idLabel.Current.BoundingRectangle
    $middle = $labelBox.Y + $labelBox.Height / 2
    $value = $cardNodes | Where-Object {
      $b = $_.Current.BoundingRectangle
      $b.X -ge ($labelBox.X + $labelBox.Width - 2) -and $b.Width -gt 0 -and [Math]::Abs(($b.Y + $b.Height / 2) - $middle) -le [Math]::Max($labelBox.Height, 12) -and (Get-ElementText $_)
    } | Sort-Object { $_.Current.BoundingRectangle.X } | Select-Object -First 1
    if ($value) { $shownId = Get-ElementText $value; $idCheck.id_value_kind = $value.Current.ControlType.ProgrammaticName.Replace("ControlType.", "").ToLower() }
  }
}
$normal = { param($text) ([string]$text -replace '[\s\u200b-\u200f\ufeff]', '').ToLowerInvariant() }
$idCheck.shown_length = $shownId.Length
$idCheck.same_ignoring_case = ((& $normal $shownId) -eq (& $normal $wechatId))
# Evidence only (a 微信号 differing in _ or - is a different 微信号): shows in the report whether a read lost symbols.
$idCheck.same_ignoring_symbols = (((& $normal $shownId) -replace '[_\-]', '') -eq ((& $normal $wechatId) -replace '[_\-]', ''))
$idCheck.id_check_state = if (-not $wechatId) { "no_stored_id" } elseif ($idCheck.same_ignoring_case) { "matched" }
  elseif ($shownId) { "mismatch" } elseif ($uniqueName) { "degraded_unread" } else { "unread" }
# Name already matched three times (title, member cell, card). A 微信号 read on the card that differs is another person:
# always stop (a delete cannot be undone). One that cannot be read at all is skipped only when no other synced friend
# shows this name (degraded, reported with how the card was read); otherwise stop.
if ($idCheck.id_check_state -eq "mismatch") { Stop-Before "profile" "profile_wechat_id_mismatch" @{ id_check = $idCheck } }
if ($idCheck.id_check_state -eq "unread") { Stop-Before "profile" "profile_wechat_id_unreadable" @{ id_check = $idCheck } }

# 4. 更多 (the card's own) → 删除联系人.
$more = Find-Elements $pop "Button" "更多" "" | Select-Object -First 1
if (-not $more) { Stop-Before "menu" "profile_more_not_found" }
Press-Element $more "menu"
$menuItem = Wait-Element { Find-Anywhere "MenuItem" "删除联系人" } 4000
# The menu closed again before it could be read (it flashes when the card is still settling): open it once more,
# only while the card is still there.
if (-not $menuItem) {
  $more = Find-Elements (Get-WxWindow "mmui::ProfileUniquePop") "Button" "更多" "" | Select-Object -First 1
  if (-not $more) { Stop-Before "menu" "profile_card_closed" }
  Start-Sleep -Milliseconds 400
  Press-Element $more "menu"
  $menuItem = Wait-Element { Find-Anywhere "MenuItem" "删除联系人" } 4000
}
if (-not $menuItem) {
  $items = @(Get-WxWindows | ForEach-Object { Find-Elements $_ "MenuItem" $null "" } | ForEach-Object { $_.Current.Name } | Select-Object -First 8)
  Stop-Before "menu" "delete_menu_item_not_found" @{ menuItems = $items }
}
Press-Element $menuItem "confirm"

# 5. The confirm text names exactly this person; the dialog is left open for the commit call.
$dialog = Wait-Element { Find-Anywhere "Text" $question } 5000
if (-not $dialog) {
  # A confirm naming someone else is a wrong person; no confirm at all is WeChat being slow (worth another try).
  $other = @(Get-WxWindows | ForEach-Object { Find-Elements $_ "Text" $null "" } | Where-Object { ([string]$_.Current.Name).StartsWith('删除"') })
  Stop-Before "confirm" $(if ($other.Count) { "confirm_text_mismatch" } else { "confirm_dialog_not_shown" })
}
if (-not (Find-ConfirmButton "删除")) { Stop-Before "confirm" "confirm_button_not_found" }
if (-not $confirm) { Stop-Before "confirm" "dry_run_stopped_before_delete" @{ dryRun = $true; reached = "confirm"; id_check = $idCheck } }
Out-Result $true "confirm" "" @{ ready = $true; id_check = $idCheck }
`;

// The same delete by looking at the screen (wechat_delete_contact_visual.cjs). The chat is opened with touch's own
// search and its title checked first, as touch does before it sends.
async function deleteVisually(options, markCommitting) {
  // Only with the vision model at hand: a folder the script hands its pictures through, gone when this person is done.
  const eyes = typeof options.eyes?.deleteStep === "function" && options.eyes.ready?.() !== false ? options.eyes : null;
  const folder = eyes ? fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-vdel-")) : "";
  const stop = eyes ? answerEyes(folder, eyes, { name: options.name, onAi: options.onAi, stopped: options.stopped }) : () => {};
  try { return await deleteVisuallyIn(options, markCommitting, folder); }
  finally { stop(); if (folder) fs.rmSync(folder, { recursive: true, force: true }); }
}

// The search's own reading, as plain identifiers and counts only (never the query, a name or a 微信号). A resolver
// refusal carries it in diagnostics; a search script that failed outright (powershell_output_invalid,
// wechat_user_active) carries rule_id at the top level and searchEvidence beside it.
const plainObject = value => value && typeof value === "object" ? value : {};
function searchSeen(opened, type) {
  const seen = { ...plainObject(opened?.searchEvidence), ...plainObject(opened?.diagnostics) };
  const rule = String(seen.rule_id || opened?.rule_id || "");
  const queryType = String(opened?.searchQueryType || type || "");
  return {
    ...(/^[a-z0-9]+(?:-[a-z0-9]+)*-[a-z0-9]+$/u.test(rule) && rule.length <= 40 ? { searchRule: rule } : {}),
    ...(Number.isFinite(seen.candidate_count) ? { searchCandidates: seen.candidate_count } : {}),
    ...(Number.isFinite(seen.visual_candidate_count) ? { searchVisualCandidates: seen.visual_candidate_count } : {}),
    ...(typeof seen.ocr_ok === "boolean" ? { searchOcrOk: seen.ocr_ok } : {}),
    ...(/^[a-z_]{1,30}$/u.test(queryType) ? { searchQueryType: queryType } : {})
  };
}

// The search popup as the search read it, kept in the flight record (internal profile only, XIAOXI_FLIGHT_DIR) when it
// opened nobody: 153 cleanup misses on 浩阳's computer (1.3.96, 2026-12-03) arrived with counts only, and the picture
// taken after the failure already showed the next person's search. Lossless, so its recognition can be replayed.
// The note carries identifiers and counts only; the picture shows the screen (the query, other rows) like every flight
// frame of the card and confirm does, which is why the flight record is on only in the internal profile.
let searchFrameSeq = 0;
function saveSearchFrame(opened, type, { dir = process.env.XIAOXI_FLIGHT_DIR, now = new Date() } = {}) {
  let image = "";
  try {
    const file = searchCapturePath(opened);
    if (!dir || !file) return "";
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size < 8 || stat.size > 4 * 1024 * 1024) return "";
    const png = fs.readFileSync(file);
    if (!png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "";
    fs.mkdirSync(dir, { recursive: true });
    // 2026-12-03T10:15:27.222Z → 20261203T101527222, the stamp the flight collector reads.
    const stamp = now.toISOString().replace(/[-:Z]/g, "").replace(".", "");
    searchFrameSeq += 1;
    const name = `${stamp}-${process.pid}-${String(searchFrameSeq % 10000).padStart(4, "0")}-cleanup.search`;
    image = path.join(dir, name + ".png");
    fs.writeFileSync(image, png);
    const note = { reason: String(opened?.reason || ""), ...searchSeen(opened, type) };
    fs.writeFileSync(path.join(dir, name + ".json"), JSON.stringify({ v: 1, ts: now.toISOString(), step: "cleanup.search", pid: process.pid, trace: "",
      image: name + ".png", scale: 1, lossless: true, note }));
    return (name + ".png").toLowerCase();
  } catch {
    if (image) { try { fs.unlinkSync(image); } catch {} }
    return "";
  }
  finally { discardSearchCapture(opened); }
}

// A count from both runs, only when there is one.
const counted = (key, ...runs) => { const sum = runs.reduce((total, run) => total + (Number(run?.[key]) || 0), 0); return sum > 0 ? { [key]: sum } : {}; };

async function deleteVisuallyIn({ name, wechatId, plan, uniqueName, confirm, window, runner, opener, titleCheck, stopped, onSymbolConfirm, onLongConfirm }, markCommitting, folder) {
  // As touch does (state_machine.cjs): after an unconfirmed 微信号 the name search may not take the first row.
  const queries = plan.queryType === "wechat_id" ? [[wechatId, "wechat_id"], [plan.fallbackQuery, "name_fallback"]] : [[plan.query, plan.queryType || "name"]];
  let opened = null, openedType = "", searchFrame = "";
  for (const [query, type] of queries) {
    if (!query) continue;
    if (stopped()) return { ok: false, stage: "open", reason: "stopped_by_user", visual: true };
    const fallbackReason = plan.queryType !== "wechat_id" ? String(plan.fallbackReason || "") : type === "wechat_id" ? ""
      : opened?.reason === "search_result_identity_unverified" ? "wechat_id_unverified" : "wechat_id_no_result";
    opened = await Promise.resolve(opener(query, { pid: window.pid, hWnd: window.hWnd, minIdleMs: 0, searchQueryType: type,
      searchFallbackReason: fallbackReason, searchIdentity: { expectedName: name }, captureSearchFailure: Boolean(process.env.XIAOXI_FLIGHT_DIR) }));
    openedType = type;
    if (opened?.ok) break;
    searchFrame = saveSearchFrame(opened, type);
    if (!["exact_search_result_not_found", "search_result_identity_unverified"].includes(String(opened?.reason || ""))) break;
  }
  // What touch's search saw is kept (rule, how many rows it read): a cleanup that could not find a person reported the
  // reason alone, so 152 misses on one computer could not be told apart (浩阳, 1.3.91, 2026-12-03).
  if (!opened?.ok) return { ok: false, stage: "open", reason: String(opened?.reason || "chat_not_opened"), visual: true,
    ...(searchFrame ? { frame_code: searchFrame } : {}), ...searchSeen(opened, openedType) };
  if (stopped()) return { ok: false, stage: "open", reason: "stopped_by_user", visual: true };
  const title = await Promise.resolve(titleCheck(name, { pid: window.pid, hWnd: window.hWnd, verificationMode: "conversation_title" }));
  // The title is read from the screen too and can lose a character (a 1 read as l, dev machine 2026-11-26). The
  // card's 微信号 then decides alone: it must match exactly; without one to compare, stop.
  if (!title?.ok && !wechatId) return { ok: false, stage: "open", reason: "chat_title_mismatch", visual: true };
  // A row opened from a 微信号 one or two characters off (touch re-checks it strictly): the card must match exactly.
  const near = String(opened?.searchResultMode || "") === "sectioned_wechat_id_near";
  if (near && !wechatId) return { ok: false, stage: "open", reason: "chat_title_mismatch", visual: true };
  if (stopped()) return { ok: false, stage: "prepare", reason: "stopped_by_user", visual: true };
  const environment = { XIAOXI_DELETE_NAME: name, XIAOXI_DELETE_WECHAT_ID: wechatId, XIAOXI_EXPECTED_PID: String(window.pid || ""),
    XIAOXI_EXPECTED_HWND: String(window.hWnd || ""), XIAOXI_DELETE_UNIQUE_NAME: uniqueName === true ? "1" : "0",
    XIAOXI_DELETE_REQUIRE_ID: title?.ok && !near ? "0" : "1", XIAOXI_DELETE_OPENED_BY_ID: openedType === "wechat_id" ? "1" : "0", ...(folder ? { XIAOXI_VDEL_ASK_DIR: folder } : {}) };
  // Longer with the vision model: each look can take up to 40 s.
  const prepared = await Promise.resolve(runner(VISUAL_DELETE_SCRIPT, { ...environment, XIAOXI_VDEL_PHASE: "prepare", XIAOXI_DELETE_CONFIRM: confirm ? "1" : "0" }, { ensure: false, timeout: folder ? 180000 : 60000 }));
  if (confirm && prepared?.symbol_confirm) {
    try { onSymbolConfirm?.(prepared.symbol_confirm); } catch { /* Diagnostics never stop a cleanup. */ }
  }
  if (confirm && prepared?.long_confirm) {
    try { onLongConfirm?.(prepared.long_confirm); } catch { /* Diagnostics never stop a cleanup. */ }
  }
  if (!prepared?.ok || prepared.ready !== true) return prepared || { ok: false, stage: "script", reason: "delete_script_failed", visual: true };
  if (stopped()) return { ok: false, stage: "prepare", reason: "stopped_by_user", visual: true };
  const blocked = markCommitting();
  if (blocked) return blocked;
  // The windows that were already open before prepare: commit never takes, closes or counts them.
  const committed = await Promise.resolve(runner(VISUAL_DELETE_SCRIPT, { ...environment, XIAOXI_VDEL_PHASE: "commit",
    XIAOXI_VDEL_HAS_BASELINE: "1", XIAOXI_VDEL_BASELINE: String(prepared.baseline || ""),
    // Symbol names and the wrapped-question recheck require the same window that prepare verified.
    XIAOXI_VDEL_WRAPPED_CONFIRM: prepared.wrapped_confirm === true ? "1" : "0",
    XIAOXI_VDEL_SHORT_LINE_CONFIRM: prepared.short_line_confirm === true ? "1" : "0",
    XIAOXI_VDEL_CONFIRM_SCALE: prepared.confirm_scale === 3 ? "3" : "2",
    XIAOXI_VDEL_CONFIRM_HWND: /^-?[0-9]{1,20}$/u.test(String(prepared.confirm_hwnd || "")) ? String(prepared.confirm_hwnd) : "" },
    { ensure: false, timeout: folder ? 75000 : 30000 }));
  // After the press: anything short of a clear "deleted" or "not pressed" is unknown, never retried.
  const known = committed?.deleted === true || committed?.notClicked === true;
  return { ...(committed || {}), ...(known ? {} : { ok: false, deleted: false, outcomeUnknown: true, stage: String(committed?.stage || "commit"),
    reason: String(committed?.reason || "delete_outcome_unknown") }), frame_code: committed?.frame_code, confirm_checked: prepared.confirm_checked,
    ...(prepared.id_check ? { id_check: prepared.id_check } : {}), eyes: [...(prepared.eyes || []), ...(committed?.eyes || [])],
    ...counted("input_ticks_ignored", prepared, committed), ...counted("input_noname_keys", prepared, committed), ...counted("windows_raised", prepared, committed), ...counted("windows_still_covered", prepared, committed) };
}

// contact: { name, remark, nickname, wechatId } from the synced contact list. confirm=false stops at the confirm
// dialog (a look-only run). uniqueName: the caller checked that no other synced friend shows the same name; without
// a usable 微信号 to compare on the profile card that is the only thing telling two same-named friends apart, so the
// delete is refused without it. Never throws. Returns { ok, deleted, outcomeUnknown, stage, reason }.
async function deleteWechatContact(contact, options = {}) {
  let committing = false;
  const readFriendState = async deadline => {
    try { return await options.readFriendState?.(deadline); } catch { return null; }
  };
  try {
    const before = options.confirm === true ? await readFriendState() : null;
    const result = await deleteOnce(contact, options, () => {
      // A "ready" response is not authorization. Both UIA and visual paths
      // must durably reserve this attempt before the irreversible click.
      if (options.confirm !== true) return { ok: false, dryRun: true, stage: "confirm", reason: "dry_run_stopped_before_delete" };
      if (options.beforeCommit) {
        let saved = false;
        try { saved = options.beforeCommit() === true; } catch { /* fail closed on a full disk */ }
        if (!saved) return { ok: false, notClicked: true, stage: "prepare", reason: "prepared_task_persist_failed" };
      }
      committing = true;
      return null;
    });
    // UIA reaches "verify" only after the final click. The dialog may still be
    // visible while the exact contact record already proves the transition.
    const uiaReadback = !result.visual && result.stage === "verify" && result.reason === "delete_outcome_unknown"
      && result.outcomeUnknown === true;
    if (!committing || before !== "friend" || !(result.deleted || result.confirmHandled || uiaReadback)) return result;
    // The confirm can close before WeChat commits the contact change to its database.
    const deadline = performance.now() + 3000;
    const wait = options.waitForFriendReadback || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    let after = await readFriendState(deadline);
    while (after === "friend" && !options.stopped?.()) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await wait(Math.min(250, remaining));
      if (options.stopped?.() || performance.now() >= deadline) break;
      after = await readFriendState(deadline);
    }
    if (after === "not_friend" && performance.now() <= deadline) return { ...result, ok: true, deleted: true, outcomeUnknown: false, stage: "verify", reason: "", verificationMode: "wechat_contact_db" };
    return { ...result, ok: false, deleted: false, outcomeUnknown: true, stage: "verify", reason: "delete_outcome_unknown" };
  }
  catch (error) {
    const reason = String(error?.message || "delete_failed").slice(0, 120);
    return committing ? { ok: false, deleted: false, outcomeUnknown: true, stage: "commit", reason } : { ok: false, deleted: false, outcomeUnknown: false, stage: "script", reason };
  }
}

async function deleteOnce(contact, { confirm = false, uniqueName = false, runner = runPowerShellAsync, focus = focusWechatWindowAsync, stopped = () => false,
  opener = openWechatSearchResultAsync, titleCheck = (...args) => require("./wechat_window_driver.dev.cjs").observeWechatConversationAsync(...args),
  visualOnly = process.env.XIAOXI_DELETE_VISUAL === "1", eyes = null, onAi = null, onSymbolConfirm, onLongConfirm } = {}, markCommitting) {
  const name = String(contact?.remark || contact?.name || contact?.nickname || "").trim();
  if (!name) return { ok: false, stage: "input", reason: "delete_name_missing" };
  const plan = customerSearchPlan(contact);
  // The 微信号 is compared on the profile card only when it is a real one (a placeholder falls back to the name).
  const wechatId = plan.queryType === "wechat_id" ? String(contact?.wechatId || "").trim() : "";
  if (!wechatId && uniqueName !== true) return { ok: false, stage: "input", reason: "contact_name_not_unique" };
  if (stopped()) return { ok: false, stage: "window", reason: "stopped_by_user" };
  const window = await Promise.resolve(focus({}));
  if (!window?.ok) return { ok: false, stage: "window", reason: String(window?.reason || "wechat_window_not_ready") };
  // The steps below are the WeChat 4 (Weixin.exe) layout measured on 4.2.0.53; WeChat 3 runs as WeChat.exe.
  // (Its Win32 class is a Qt one; mmui::MainWindow is what UI Automation reports, checked by the script.)
  if (!/^weixin$/iu.test(String(window.processName || ""))) {
    return { ok: false, stage: "window", reason: "wechat_version_unsupported" };
  }
  if (stopped()) return { ok: false, stage: "window", reason: "stopped_by_user" };
  const shapeVisual = (result) => ({ ok: result?.ok === true && result?.deleted === true, deleted: result?.deleted === true, outcomeUnknown: result?.outcomeUnknown === true,
    dryRun: result?.dryRun === true, stage: String(result?.stage || "script"), reason: String(result?.reason || (result?.deleted ? "" : "delete_script_failed")), visual: true,
    ...(result?.notClicked === true ? { notClicked: true } : {}),
    ...(result?.confirm_checked === true ? { confirmChecked: true } : {}),
    ...(result?.confirm_handled === true ? { confirmHandled: true } : {}),
    ...(/^\d{8}t\d{9}-\d+-\d{4,}-cleanup\.[a-z_]+\.(?:jpg|png)$/iu.test(result?.frame_code || "") ? { frameCode: result.frame_code.toLowerCase() } : {}),
    // What the vision model was asked and how it went ("member:found"), and how much the screen showed: no names.
    ...(Array.isArray(result?.eyes) && result.eyes.length ? { eyes: result.eyes.map(String).slice(0, 8) } : {}),
    ...(typeof result?.add_found === "boolean" ? { addFound: result.add_found } : {}),
    ...(Number.isFinite(result?.line_count) ? { lineCount: result.line_count } : {}),
    ...(Number.isFinite(result?.input_ticks_ignored) ? { inputTicksIgnored: result.input_ticks_ignored } : {}),
    ...(Number.isFinite(result?.input_noname_keys) ? { inputNonameKeys: result.input_noname_keys } : {}),
    ...(Number.isFinite(result?.windows_raised) ? { windowsRaised: result.windows_raised } : {}),
    ...(Number.isFinite(result?.windows_still_covered) ? { windowsStillCovered: result.windows_still_covered } : {}),
    ...(typeof result?.input_reason === "string" && result.input_reason ? { inputReason: result.input_reason.slice(0, 40) } : {}),
    // Where the script broke (line and error type only: an error's text can quote the contact's name).
    ...(Number.isFinite(result?.script_line) ? { scriptLine: result.script_line } : {}),
    ...(typeof result?.error_type === "string" && result.error_type ? { errorType: result.error_type.slice(0, 60) } : {}),
    ...(result?.id_check && typeof result.id_check === "object" ? { idCheck: result.id_check } : {}),
    ...(typeof result?.searchRule === "string" ? { searchRule: result.searchRule } : {}),
    ...(Number.isFinite(result?.searchCandidates) ? { searchCandidates: result.searchCandidates } : {}),
    ...(Number.isFinite(result?.searchVisualCandidates) ? { searchVisualCandidates: result.searchVisualCandidates } : {}),
    ...(typeof result?.searchOcrOk === "boolean" ? { searchOcrOk: result.searchOcrOk } : {}),
    ...(typeof result?.searchQueryType === "string" ? { searchQueryType: result.searchQueryType } : {}) });
  const visually = async () => shapeVisual(await deleteVisually({ name, wechatId, plan, uniqueName, confirm, window, runner, opener, titleCheck, stopped, eyes, onAi, onSymbolConfirm, onLongConfirm }, markCommitting));
  if (visualOnly) return visually();
  // Open the chat: by 微信号 first, then by name, each time clicking the search result named exactly this person.
  const queries = [...new Set([wechatId, name].filter(Boolean))];
  let opened = null;
  for (const query of queries) {
    if (stopped()) return { ok: false, stage: "open", reason: "stopped_by_user" };
    opened = await Promise.resolve(runner(DELETE_SCRIPT, { XIAOXI_DELETE_PHASE: "open", XIAOXI_DELETE_QUERY: query, XIAOXI_DELETE_NAME: name, XIAOXI_EXPECTED_PID: String(window.pid || ""), XIAOXI_EXPECTED_HWND: String(window.hWnd || "") },
      { ensure: false, timeout: 25000 }));
    if (opened?.ok === true && opened.opened === true) break;
    // Only "WeChat shows no such row" moves on to the name; anything else (someone at the mouse, no search box) stops.
    if (!["search_result_not_found", "search_results_not_loaded"].includes(String(opened?.reason || ""))) break;
  }
  if (NO_UIA_TREE.has(String(opened?.reason || ""))) return visually();
  if (!(opened?.ok === true && opened.opened === true)) return { ok: false, stage: "open", reason: String(opened?.reason || "conversation_open_failed"),
    ...(Number.isFinite(opened?.result_count) ? { resultCount: opened.result_count } : {}),
    ...(Array.isArray(opened?.window_kind) ? { window_kind: opened.window_kind.map(String).slice(0, 12) } : {}) };
  const environment = { XIAOXI_DELETE_NAME: name, XIAOXI_DELETE_WECHAT_ID: wechatId, XIAOXI_EXPECTED_PID: String(window.pid || ""), XIAOXI_EXPECTED_HWND: String(window.hWnd || ""),
    XIAOXI_DELETE_UNIQUE_NAME: uniqueName === true ? "1" : "0" };
  const shape = (result, fallback) => ({ ok: result?.ok === true, deleted: result?.deleted === true, outcomeUnknown: result?.outcomeUnknown === true,
    dryRun: result?.dryRun === true, stage: String(result?.stage || "script"), reason: String(result?.reason || (result?.ok ? "" : fallback)),
    ...(Array.isArray(result?.windows) ? { windows: result.windows.map(String).slice(0, 12) } : {}),
    ...(Array.isArray(result?.menuItems) ? { menuItems: result.menuItems.map(String).slice(0, 8) } : {}),
    ...(Array.isArray(result?.window_kind) ? { window_kind: result.window_kind.map(String).slice(0, 12) } : {}),
    ...(result?.id_check && typeof result.id_check === "object" ? { idCheck: result.id_check } : {}) });
  // 1) Up to the confirm dialog, every identity checked; nothing is deleted.
  if (stopped()) return { ok: false, stage: "prepare", reason: "stopped_by_user" };
  const prepared = await Promise.resolve(runner(DELETE_SCRIPT, { ...environment, XIAOXI_DELETE_PHASE: "prepare", XIAOXI_DELETE_CONFIRM: confirm ? "1" : "0" }, { ensure: false, timeout: 40000 }));
  if (!prepared?.ok || prepared.ready !== true) return shape(prepared, "delete_script_failed");
  if (stopped()) return { ok: false, stage: "prepare", reason: "stopped_by_user" };
  // 2) Press 删除 and read it back. Whatever this call returns short of a clear answer is unknown, never retried.
  const blocked = markCommitting();
  if (blocked) return blocked;
  const committed = await Promise.resolve(runner(DELETE_SCRIPT, { ...environment, XIAOXI_DELETE_PHASE: "commit", XIAOXI_DELETE_CONFIRM: "1" }, { ensure: false, timeout: 20000 }));
  if (committed?.deleted === true) return { ...shape(committed, ""), ...(prepared.id_check ? { idCheck: prepared.id_check } : {}) };
  if (committed?.notClicked === true) return shape(committed, "delete_not_pressed");
  return { ...shape(committed, "delete_outcome_unknown"), ok: false, deleted: false, outcomeUnknown: true, stage: String(committed?.stage || "commit") };
}

module.exports = { deleteWechatContact, DELETE_SCRIPT, saveSearchFrame };
