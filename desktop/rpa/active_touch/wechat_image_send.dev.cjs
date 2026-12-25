const { WECHAT_SCREEN_PIXELS_POWERSHELL } = require("./wechat_screen_pixels.cjs");
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const { writeJsonAtomic } = require("../../src/main/atomic-file.cjs");
const { waitForPreparation } = require("../../src/shared/wechat-preparation.cjs");
const { imageReceiptBinding } = require("./touch_task_state.cjs");
const { createClickPermit, CLICK_PERMIT_POWERSHELL } = require("./wechat_click_permit.cjs");
const { runPowerShellAsync } = require("./wechat_window_driver.cjs");
const { WECHAT_SEND_OBSERVATION_SCRIPT, WECHAT_SEND_BUTTON_OFFSETS, sendMessageEnvironment } = require("./wechat_window_driver.dev.cjs");
const { sanitizeImageProgress, sanitizeImageObservation } = require("../../src/shared/failure-diagnostics.cjs");

// Reuse the text sender's conversation and composer adapter. The composer's
// state is read from WeChat's send button: green while a draft exists, grey
// once it is empty. Copying the draft back out is not supported by every
// WeChat build, so it is never used as proof.
const IMAGE_SEND_SCRIPT = `$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1/.NET Framework lacks the newer environment tick API. Use a
# process-relative Stopwatch clock so stage deadlines stay monotonic and bounded.
$script:imageClock = [System.Diagnostics.Stopwatch]::StartNew()
function Get-UptimeMs {
  return $script:imageClock.ElapsedMilliseconds
}
[void]($script:imageScriptStartedAt = Get-UptimeMs)
[Console]::Error.WriteLine("image_send_stage:script_started")
[Console]::Error.WriteLine("image_preload:observation_start")
${WECHAT_SEND_OBSERVATION_SCRIPT}
${CLICK_PERMIT_POWERSHELL}
[Console]::Error.WriteLine("image_preload:observation_finish elapsed_ms=" + (Get-UptimeMs - $script:imageScriptStartedAt))
[Console]::Error.WriteLine("image_preload:image_add_type_start")
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Win32WechatImage {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public UIntPtr extraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort virtualKey; public ushort scanCode; public uint flags; public uint time; public UIntPtr extraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUT {
    [FieldOffset(0)] public uint type;
    [FieldOffset(8)] public MOUSEINPUT mouseInput;
    [FieldOffset(8)] public KEYBDINPUT keyboardInput;
  }
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
  [DllImport("user32.dll")] public static extern bool OpenClipboard(IntPtr hWndNewOwner);
  [DllImport("user32.dll")] public static extern bool CloseClipboard();
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint command);
  [DllImport("user32.dll")] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  public static bool SendControlChord(ushort key) {
    if (IntPtr.Size != 8) return false;
    INPUT[] inputs = new INPUT[4];
    for (int index = 0; index < inputs.Length; index++) inputs[index].type = 1;
    inputs[0].keyboardInput.virtualKey = 0x11;
    inputs[1].keyboardInput.virtualKey = key;
    inputs[2].keyboardInput.virtualKey = key;
    inputs[2].keyboardInput.flags = 0x0002u;
    inputs[3].keyboardInput.virtualKey = 0x11;
    inputs[3].keyboardInput.flags = 0x0002u;
    return SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))) == (uint)inputs.Length;
  }
  public static bool SendVirtualKey(ushort key) {
    if (IntPtr.Size != 8) return false;
    INPUT[] inputs = new INPUT[2];
    for (int index = 0; index < inputs.Length; index++) inputs[index].type = 1;
    inputs[0].keyboardInput.virtualKey = key;
    inputs[1].keyboardInput.virtualKey = key;
    inputs[1].keyboardInput.flags = 0x0002u;
    return SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))) == (uint)inputs.Length;
  }
  public static uint InputTick() { if (Environment.GetEnvironmentVariable("XIAOXI_UNATTENDED_INPUT") == "1") return 1u; var i = new LASTINPUTINFO(); i.cbSize = (uint)Marshal.SizeOf(i); if (!GetLastInputInfo(ref i)) throw new Exception("image_input_unavailable"); return i.dwTime; }
}
"@
[Console]::Error.WriteLine("image_preload:image_add_type_finish elapsed_ms=" + (Get-UptimeMs - $script:imageScriptStartedAt))
$imagePath = $env:XIAOXI_IMAGE_PATH
$expectedImageHash = $env:XIAOXI_IMAGE_SHA256
$script:inputTick = [Win32WechatImage]::InputTick()
$script:clipboardOwned = $false
$script:clipboardSequence = [uint32]0
$sendAttempted = $false
$script:imageHit = [IntPtr]::Zero
$script:imageClickedAt = ""
$oldClipboard = $null
$sourceImage = $null
$verificationMode = ""
$script:imageStage = "context"
$script:imageClipboardOperation = "none"
$script:imageClipboardWriteAttempts = 0
$script:pasteMethod = "none"
$script:sendButtonColor = ""
$script:sendPanelOffset = 0
$composerPoint = $null
[void]($script:imageStageStartedAt = Get-UptimeMs)
$script:imageLeaseSettleIntervalMs = 30
$script:imageLeaseSettleSamples = 2
$script:imageLeaseSettleTimeoutMs = 250
$script:imageClipboardWriteJoinTimeoutMs = 5000
$script:imageStageBudgets = @{
  existing_draft_clear = 15000; image_load = 60000; clipboard_bitmap = 45000;
  paste = 60000; click_send = 30000; post_confirm = 30000
}
function Write-ImageProgress([string]$stage, [string]$status) {
  $elapsed = [Math]::Max(0, (Get-UptimeMs) - $script:imageStageStartedAt)
  $retryIndex = 0; if ($env:XIAOXI_IMAGE_RETRY_INDEX) { [int]::TryParse([string]$env:XIAOXI_IMAGE_RETRY_INDEX, [ref]$retryIndex) | Out-Null }
  $payload = @{ stage = $stage; status = $status; elapsed_ms = $elapsed; clipboard_write_attempts = $script:imageClipboardWriteAttempts; paste_method = $script:pasteMethod; send_button_color = $script:sendButtonColor; send_panel_offset = $script:sendPanelOffset; input_point_source = $composerPoint.source; input_x_ratio = $composerPoint.xRatio; input_y_ratio = $composerPoint.yRatio; retry_index = $retryIndex; at = [DateTime]::UtcNow.ToString("o") } | ConvertTo-Json -Compress
  [Console]::Error.WriteLine("image_progress:" + $payload)
}
function Complete-ImageStage([string]$stage) {
  if ([string]$script:imageStage -ne $stage) { return }
  $elapsed = [Math]::Max(0, (Get-UptimeMs) - $script:imageStageStartedAt)
  Write-ImageProgress $stage "finish"
  $budget = [int]($script:imageStageBudgets[$stage] | ForEach-Object { $_ })
  if ($budget -gt 0 -and $elapsed -gt $budget) { throw "image_stage_timeout" }
}
function Assert-ImageStageBudget {
  $stage = [string]$script:imageStage
  $budget = [int]($script:imageStageBudgets[$stage] | ForEach-Object { $_ })
  if ($budget -gt 0 -and ((Get-UptimeMs) - $script:imageStageStartedAt) -gt $budget) { throw "image_stage_timeout" }
}

function Set-ImageStage([string]$stage) {
  $previous = [string]$script:imageStage
  if ($previous -and $previous -ne "context") {
    Complete-ImageStage $previous
  }
  $script:imageStage = $stage
  [void]($script:imageStageStartedAt = Get-UptimeMs)
  [Console]::Error.WriteLine("image_send_stage:" + $stage)
  if ($script:imageStageBudgets.ContainsKey($stage)) { Write-ImageProgress $stage "start" }
}
function Invoke-ImageClipboardWrite([string]$operation, [scriptblock]$write, [IntPtr]$window) {
  $script:imageClipboardOperation = $operation
  [Console]::Error.WriteLine("image_clipboard_operation:" + $operation)
  for ($attempt = 1; $attempt -le 5; $attempt++) {
    $script:imageClipboardWriteAttempts = [Math]::Max($script:imageClipboardWriteAttempts, $attempt)
    try {
      if (-not [Win32WechatImage]::OpenClipboard([IntPtr]::Zero)) { throw "image_clipboard_probe_failed" }
      [void][Win32WechatImage]::CloseClipboard()
      $writeStarted = Get-UptimeMs
      & $write
      if ((Get-UptimeMs) - $writeStarted -gt $script:imageClipboardWriteJoinTimeoutMs) { throw "image_clipboard_write_timeout" }
      return
    } catch {
      $exception = $_.Exception
      $busy = $false
      for ($depth = 0; $exception -and $depth -lt 6; $depth++) {
        if (("hresult_{0:X8}" -f $exception.HResult) -ceq "hresult_800401D0") { $busy = $true; break }
        $exception = $exception.InnerException
      }
      if (-not $busy -or $attempt -eq 5) { throw }
      Start-Sleep -Milliseconds (80 * $attempt)
      Assert-ImageWindowIdentity $window
    }
  }
}

function Assert-ImageLease {
  if ([Win32WechatImage]::InputTick() -ne $script:inputTick) { throw "wechat_external_input_detected" }
}
function Assert-ImageWindowIdentity([IntPtr]$window) {
  if (-not $sendAttempted -and -not [IO.File]::Exists($env:XIAOXI_CLICK_PERMIT)) { throw "workflow_paused" }
  [uint32]$ownerPid = 0
  [void][Win32WechatSendMessage]::GetWindowThreadProcessId($window, [ref]$ownerPid)
  if (-not [Win32WechatSendMessage]::IsWindowVisible($window) -or [string]$ownerPid -ne $expectedPid) { throw "image_window_changed" }
}
function Assert-ImageWindow([IntPtr]$window) {
  Assert-ImageWindowIdentity $window
  if (-not [Win32WechatSendMessage]::Responds($window)) { throw "wechat_window_unresponsive" }
  # A pause or foreground change during the probe still revokes the input.
  Assert-ImageLease
  Assert-ImageWindowIdentity $window
  if ([Win32WechatSendMessage]::GetForegroundWindow() -ne $window) { throw "image_window_changed" }
}
function Settle-ImageInputLease {
  $started = Get-UptimeMs
  $last = [Win32WechatImage]::InputTick()
  $stable = 0
  do {
    Start-Sleep -Milliseconds $script:imageLeaseSettleIntervalMs
    $current = [Win32WechatImage]::InputTick()
    if ($current -eq $last) { $stable++ } else { $stable = 0; $last = $current }
    if ($stable -ge $script:imageLeaseSettleSamples) { [void]($script:inputTick = $current); return }
  } while ((Get-UptimeMs) - $started -lt $script:imageLeaseSettleTimeoutMs)
  [void]($script:inputTick = $last)
}
function Set-ImageClipboardOwned {
  [void]($script:clipboardOwned = $true)
  [void]($script:clipboardSequence = [Win32WechatImage]::GetClipboardSequenceNumber())
}
# PowerShell rejects an explicit null default for [ref]. Composer clicks
# omit it, only the final send supplies a reference to the receipt flag.
function Click-ImagePoint([int]$x, [int]$y, [IntPtr]$window, [ref]$send) {
  Assert-ImageWindow $window
  [void][Win32WechatSendMessage]::SetCursorPos($x, $y)
  Settle-ImageInputLease
  $point = New-Object Win32WechatSendMessage+POINT
  if (-not [Win32WechatSendMessage]::GetCursorPos([ref]$point) -or [Math]::Abs($point.X-$x) -gt 1 -or [Math]::Abs($point.Y-$y) -gt 1) { throw "image_click_point_changed" }
  $pointWindow = [Win32WechatSendMessage]::WindowFromPoint($point)
  [uint32]$pointPid = 0
  [void][Win32WechatSendMessage]::GetWindowThreadProcessId($pointWindow, [ref]$pointPid)
  # Non-activating overlays (e.g. Win11 ShellExperienceHost toast/taskbar flyout) can briefly sit
  # over the bottom edge on 200% DPI laptops while WeChat stays in front. Wait up to 3 s first.
  for ($overlayWait = 0; $overlayWait -lt 6 -and ([string]$pointPid -ne $expectedPid -or [Win32WechatSendMessage]::GetAncestor($pointWindow, 2) -ne $window); $overlayWait++) {
    if ([Win32WechatSendMessage]::GetForegroundWindow() -ne $window) { break }
    Start-Sleep -Milliseconds 500
    Assert-ImageWindow $window
    Assert-ImageStageBudget
    if (-not [Win32WechatSendMessage]::GetCursorPos([ref]$point) -or [Math]::Abs($point.X-$x) -gt 1 -or [Math]::Abs($point.Y-$y) -gt 1) { throw "image_click_point_changed" }
    $pointWindow = [Win32WechatSendMessage]::WindowFromPoint($point)
    $pointPid = 0
    [void][Win32WechatSendMessage]::GetWindowThreadProcessId($pointWindow, [ref]$pointPid)
  }
  if ([string]$pointPid -ne $expectedPid -or [Win32WechatSendMessage]::GetAncestor($pointWindow, 2) -ne $window) {
    $script:imageHit = $pointWindow
    throw "image_click_point_obscured"
  }
  Assert-ImageWindow $window
  if ($null -ne $send) {
    if (-not (Enter-XiaoxiClick)) { throw "workflow_paused" }
    $send.Value = $true
    $script:imageClickedAt = [DateTime]::UtcNow.ToString("o")
  }
  [Win32WechatSendMessage]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  [Win32WechatSendMessage]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  $script:inputTick = [Win32WechatImage]::InputTick()
}
function Image-Keys([string]$keys, [IntPtr]$window) {
  Assert-ImageWindow $window
  $sent = switch ($keys) {
    "^v" { [Win32WechatImage]::SendControlChord(0x56) }
    "^a" { [Win32WechatImage]::SendControlChord(0x41) }
    "{BACKSPACE}" { [Win32WechatImage]::SendVirtualKey(0x08) }
    default { $false }
  }
  if (-not $sent) { [System.Windows.Forms.SendKeys]::SendWait($keys) }
  Settle-ImageInputLease
}
function Get-SendButtonPoint {
  $current = New-Object Win32WechatSendMessage+RECT
  if (-not [Win32WechatSendMessage]::GetWindowRect($mainWindow, [ref]$current)) { throw "image_window_changed" }
  $dpi = [Win32WechatSendMessage]::GetDpiForWindow($mainWindow)
  if ($dpi -le 0) { $dpi = 96 }
  $scale = $dpi / 96.0
  $rightOffset = [int][Math]::Round(${WECHAT_SEND_BUTTON_OFFSETS.right} * $scale)
  $x = [int]($current.Right - $rightOffset)
  $y = [int]($current.Bottom - [Math]::Round(${WECHAT_SEND_BUTTON_OFFSETS.bottom} * $scale))
  # Probed on every call, never cached: the panel can appear late or close without the window
  # changing size (a maximized WeChat), and a stale point would bring the field failure back.
  # WeChat's 搜一搜 side panel (left open by a name search) widens the window, so the send
  # button sits at the chat panel's right edge, not the window's. The text send learned this
  # on 2026-11-07; pictures did not (field 2026-11-14, 1.3.8: the paste landed but the green
  # check sampled the panel, so it was judged ignored, cleared, pasted again and given up).
  # Same rule as the text send: only a WeChatAppEx child of this window moves the point,
  # walking left along the send row to where WeChat's own surface begins.
  $script:sendPanelOffset = 0
  $probe = New-Object Win32WechatSendMessage+POINT
  $probe.X = $x; $probe.Y = $y
  $probeWindow = [Win32WechatSendMessage]::WindowFromPoint($probe)
  [uint32]$probePid = 0
  if ($probeWindow -ne [IntPtr]::Zero -and [Win32WechatSendMessage]::GetWindowThreadProcessId($probeWindow, [ref]$probePid) -ne 0 -and
      [string]$probePid -ne $expectedPid -and [Win32WechatSendMessage]::GetAncestor($probeWindow, 2) -eq $mainWindow -and
      (Get-Process -Id $probePid -ErrorAction SilentlyContinue).ProcessName -eq "WeChatAppEx") {
    $width = $current.Right - $current.Left
    for ($edgeX = $x; $edgeX -gt ($current.Left + $width * 0.40); $edgeX -= 2) {
      $probe.X = $edgeX
      $edgeWindow = [Win32WechatSendMessage]::WindowFromPoint($probe)
      [uint32]$edgePid = 0
      if ($edgeWindow -eq [IntPtr]::Zero -or [Win32WechatSendMessage]::GetWindowThreadProcessId($edgeWindow, [ref]$edgePid) -eq 0 -or
          [Win32WechatSendMessage]::GetAncestor($edgeWindow, 2) -ne $mainWindow) { break }
      if ([string]$edgePid -eq $expectedPid) {
        $moved = [int]($edgeX + 1 - $rightOffset)
        $script:sendPanelOffset = $x - $moved
        $x = $moved
        break
      }
    }
  }
  return @{ x = $x; y = $y; scale = $scale }
}
function Test-SendButtonActive {
  # WeChat paints the send button green only while the composer holds a draft.
  $point = Get-SendButtonPoint
  $halfW = [Math]::Max(6, [int](12 * $point.scale)); $halfH = [Math]::Max(3, [int](5 * $point.scale))
  $sample = New-Object System.Drawing.Bitmap(($halfW * 2), ($halfH * 2))
  try {
    $graphics = [System.Drawing.Graphics]::FromImage($sample)
${WECHAT_SCREEN_PIXELS_POWERSHELL}
    try { if (-not [XiaoxiScreenPixels]::Copy($sample, ($point.x - $halfW), ($point.y - $halfH))) { throw "screen_copy_failed" } } finally { $graphics.Dispose() }
    $green = 0; $total = 0; $r = 0; $g = 0; $b = 0
    for ($y = 0; $y -lt $sample.Height; $y += 2) { for ($x = 0; $x -lt $sample.Width; $x += 2) {
      $pixel = $sample.GetPixel($x, $y); $total++; $r += $pixel.R; $g += $pixel.G; $b += $pixel.B
      if ($pixel.G -gt 120 -and $pixel.G -gt $pixel.R + 40 -and $pixel.G -gt $pixel.B + 25) { $green++ }
    } }
    $script:sendButtonColor = "{0},{1},{2}" -f [int]($r / $total), [int]($g / $total), [int]($b / $total)
    return $green -gt ($total * 0.3)
  } finally { $sample.Dispose() }
}
function Wait-SendButton([bool]$active, [int]$timeoutMs) {
  $until = (Get-UptimeMs) + $timeoutMs
  do {
    Assert-ImageWindowIdentity $mainWindow
    if ((Test-SendButtonActive) -eq $active) { return $true }
    Start-Sleep -Milliseconds 150
  } while ((Get-UptimeMs) -lt $until)
  return $false
}
# Field 1.3.4 (Win10 19042): a pasted picture took over 3 s to appear. Judged ignored after 3 s, the
# colour-based clear skipped (button still grey), the second paste added a copy, and two pictures were
# left in the box. Now the paste gets 8 s, and a forced clear does not trust the colour: it deletes, then
# the box must stay empty for a moment. A picture landing late is deleted and the paste is given up,
# so a second paste never joins a first one (two pictures would be sent).
$imagePasteWaitMs = 8000
$imageClearSettleMs = 2000
function Clear-ImageComposer([switch]$Force) {
  Click-ImagePoint $inputX $inputY $mainWindow
  if (-not $Force -and -not (Test-SendButtonActive)) { return }
  Image-Keys "^a" $mainWindow
  Image-Keys "{BACKSPACE}" $mainWindow
  if (-not (Wait-SendButton $false 1500)) { throw "image_existing_draft_clear_failed" }
  if ($Force -and (Wait-SendButton $true $imageClearSettleMs)) {
    Image-Keys "^a" $mainWindow
    Image-Keys "{BACKSPACE}" $mainWindow
    if (-not (Wait-SendButton $false 1500)) { throw "image_existing_draft_clear_failed" }
    throw "image_paste_not_accepted"
  }
}
# The paste is accepted in the box (send button turns green) or by a preview window that WeChat may
# open a moment later; either ends the wait.
function Wait-PasteAccepted([int]$timeoutMs) {
  $until = (Get-UptimeMs) + $timeoutMs
  do {
    if ([Win32WechatSendMessage]::GetForegroundWindow() -ne $mainWindow) { return "dialog" }
    Assert-ImageWindowIdentity $mainWindow
    if (Test-SendButtonActive) { return "composer" }
    Start-Sleep -Milliseconds 150
  } while ((Get-UptimeMs) -lt $until)
  return ""
}
function Observe-ImageConversation {
  $observation = Get-ConversationObservation $mainWindow $expectedConversation $expectedConversationMode
  if (-not $observation.ok -or $observation.token -cne $script:boundToken) { throw "atomic_conversation_changed" }
  return $observation
}
function Image-DialogEvidence([IntPtr]$window) {
  Assert-ImageWindow $window
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($window)
  $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $buttons = @()
  $imageCount = 0
  $namedRecipient = $false
  for ($i = 0; $i -lt $all.Count; $i++) {
    $element = $all.Item($i)
    if ($element.Current.IsOffscreen -or [int]$element.Current.ProcessId -ne [int]$expectedPid) { continue }
    $name = [string]$element.Current.Name
    if ($name -ceq $expectedConversation) { $namedRecipient = $true }
    if ($element.Current.ControlType -eq [System.Windows.Automation.ControlType]::Image) { $imageCount++ }
    if ($element.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $element.Current.IsEnabled -and $name -match "^(发送(\\([Ss]\\))?|Send)$") { $buttons += $element }
  }
  $owned = [Win32WechatImage]::GetWindow($window, 4) -eq $mainWindow
  if ($buttons.Count -ne 1 -or $imageCount -ne 1 -or (-not $owned -and -not $namedRecipient)) { return $null }
  return $buttons[0].Current.BoundingRectangle
}

try {
  Set-ImageStage "context"
  if ([string]::IsNullOrWhiteSpace($expectedConversation) -or $expectedImageHash -notmatch "^[a-f0-9]{64}$") { throw "image_context_missing" }
  Set-ImageStage "source_file"
  $fileSha = [Security.Cryptography.SHA256]::Create()
  try { $fileHash = [BitConverter]::ToString($fileSha.ComputeHash([IO.File]::ReadAllBytes($imagePath))).Replace("-", "").ToLowerInvariant() }
  finally { $fileSha.Dispose() }
  if ($fileHash -cne $expectedImageHash) { throw "touch_image_changed" }
  Set-ImageStage "window_binding"
  $mainWindow = [IntPtr][int64]$expectedHandle
  Assert-ImageWindow $mainWindow
  $matched = @{ pid = [int]$expectedPid; hWnd = $mainWindow.ToInt64() }
  $initial = Get-ConversationObservation $mainWindow $expectedConversation $expectedConversationMode
  if (-not $initial.ok) { throw "atomic_conversation_changed" }
  $initialTokenMatches = $initial.token -ceq $expectedConversationToken
  $exactSearchBinding = $expectedConversationMode -eq "exact_wechat_id_search" -and ($initial.titleVisible -or $initial.titleMode -eq "visual_header")
  if (-not $initialTokenMatches -and -not $exactSearchBinding) { throw "atomic_conversation_changed" }
  $script:boundToken = $initial.token
  $rect = $initial.rect
  $composerPoint = Get-ComposerInputPoint $rect
  $inputX = $composerPoint.x
  $inputY = $composerPoint.y
  $composer = Get-ComposerObservation $initial.root $rect $inputX $inputY $initial.titleMode
  if (-not $composer.ok) { throw "atomic_composer_not_verified" }
  # Clipboard contents stay in this child process and are restored only while owned.
  Set-ImageStage "clipboard_backup"
  $oldClipboard = $null
  for ($clipAttempt = 0; $clipAttempt -lt 5; $clipAttempt++) {
    try {
      $clipboard = [System.Windows.Forms.Clipboard]::GetDataObject()
      if ($clipboard) {
        $backupClipboard = New-Object System.Windows.Forms.DataObject
        foreach ($format in $clipboard.GetFormats($false)) {
          try { $backupClipboard.SetData($format, $false, $clipboard.GetData($format, $false)) } catch {}
        }
        $oldClipboard = $backupClipboard
      }
      break
    } catch {
      $oldClipboard = $null
      Start-Sleep -Milliseconds 80
    }
  }
  # Once a real touch task owns the verified composer, any leftover text or
  # image is stale input; never paste into a mixed or unknown draft.
  Set-ImageStage "existing_draft_clear"
  Clear-ImageComposer
  # Windows' bitmap clipboard does not consistently preserve PNG alpha.
  Set-ImageStage "image_load"
  $loadedImage = [System.Drawing.Image]::FromFile($imagePath)
  try {
    $sourceImage = New-Object System.Drawing.Bitmap($loadedImage.Width, $loadedImage.Height, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $sourceGraphics = [System.Drawing.Graphics]::FromImage($sourceImage)
    try { $sourceGraphics.Clear([System.Drawing.Color]::White); $sourceGraphics.DrawImageUnscaled($loadedImage, 0, 0) }
    finally { $sourceGraphics.Dispose() }
  } finally { $loadedImage.Dispose() }
  Set-ImageStage "clipboard_bitmap"
  Invoke-ImageClipboardWrite "image_write" { [System.Windows.Forms.Clipboard]::SetImage($sourceImage) } $mainWindow
  Set-ImageClipboardOwned
  [void](Observe-ImageConversation)
  Set-ImageStage "paste"
  $script:pasteMethod = "bitmap"
  Image-Keys "^v" $mainWindow
  Start-Sleep -Milliseconds 350
  Assert-ImageLease
  $accepted = Wait-PasteAccepted $imagePasteWaitMs
  $sendWindow = [Win32WechatSendMessage]::GetForegroundWindow()
  $dialog = $accepted -eq "dialog"
  if (-not $accepted) {
    # Some WeChat builds ignore a raw bitmap. Paste the file itself, as when it
    # is copied in Explorer, after removing any partial draft.
    Clear-ImageComposer -Force
    $script:pasteMethod = "file_drop"
    $files = New-Object System.Collections.Specialized.StringCollection
    [void]$files.Add([IO.Path]::GetFullPath($imagePath))
    Invoke-ImageClipboardWrite "image_file_write" { [System.Windows.Forms.Clipboard]::SetFileDropList($files) } $mainWindow
    Set-ImageClipboardOwned
    Click-ImagePoint $inputX $inputY $mainWindow
    Image-Keys "^v" $mainWindow
    Start-Sleep -Milliseconds 350
    Assert-ImageLease
    $accepted = Wait-PasteAccepted $imagePasteWaitMs
    $sendWindow = [Win32WechatSendMessage]::GetForegroundWindow()
    $dialog = $accepted -eq "dialog"
    if (-not $accepted) { throw "image_paste_not_accepted" }
  }
  if ($dialog) {
    Set-ImageStage "preview_verification"
    # A freshly opened preview must belong to this WeChat conversation.
    $sendRect = $null
    for ($i = 0; $i -lt 12 -and $null -eq $sendRect; $i++) {
      $sendRect = Image-DialogEvidence $sendWindow
      if ($null -eq $sendRect) { Start-Sleep -Milliseconds 150 }
    }
    if ($null -eq $sendRect) { throw "image_preview_not_verified" }
    [void](Observe-ImageConversation)
    $sendX = [int]($sendRect.Left + $sendRect.Width / 2)
    $sendY = [int]($sendRect.Top + $sendRect.Height / 2)
    $verificationMode = "image_preview_consumed"
  } else {
    [void](Observe-ImageConversation)
    $sendPoint = Get-SendButtonPoint
    $sendX = $sendPoint.x
    $sendY = $sendPoint.y
    $verificationMode = "send_button_cleared"
  }
  Set-ImageStage "click_send"
  Click-ImagePoint $sendX $sendY $sendWindow ([ref]$sendAttempted)
  Set-ImageStage "post_confirm"
  $confirmed = $false
  for ($i = 0; $i -lt 15 -and -not $confirmed; $i++) {
    Start-Sleep -Milliseconds 200
    Assert-ImageLease
    if ([Win32WechatSendMessage]::GetForegroundWindow() -ne $mainWindow) { continue }
    if ($dialog -and [Win32WechatSendMessage]::IsWindowVisible($sendWindow)) { continue }
    $confirmed = -not (Test-SendButtonActive)
  }
  if (-not $confirmed) { throw "image_send_not_confirmed" }
  Complete-ImageStage "post_confirm"
  @{ ok = $true; sendAttempted = $true; send_clicked_at = $script:imageClickedAt; verificationMode = $verificationMode; conversationVerified = $true; draftVerified = $true } | ConvertTo-Json -Compress
} catch {
  $imageError = $_
  if (-not $sendAttempted -and -not $dialog -and [string]$imageError.Exception.Message -ceq "image_paste_not_accepted") {
    try { [void](Observe-ImageConversation); Clear-ImageComposer -Force } catch {
      if ($_.Exception.Message -ceq "wechat_window_unresponsive") { $imageError = $_ }
    }
  }
  $reason = [string]$imageError.Exception.Message
  if ($reason -notmatch "^[a-z][a-z0-9_]{1,79}$") { $reason = "image_driver_failed" }
  try { Complete-ImageStage $script:imageStage } catch {}
  $ruleId = switch ($script:imageStage) {
    "context" { "image-r001" }
    "source_file" { "image-r002" }
    "window_binding" { "image-r003" }
    "clipboard_backup" { "image-r004" }
    "existing_draft_clear" { "image-r013" }
    "image_load" { "image-r006" }
    "clipboard_bitmap" { "image-r007" }
    "paste" { "image-r008" }
    "preview_verification" { "image-r009" }
    "click_send" { "image-r011" }
    "post_confirm" { "image-r012" }
    default { "image-r099" }
  }
  $safety = @{}
  if ($reason -in @("image_window_changed", "image_click_point_obscured", "image_preview_not_verified", "image_click_point_changed")) {
    $safety = Get-XiaoxiForegroundEvidence $expectedPid ([XiaoxiSurface]::GetForegroundWindow()) ([IntPtr]$script:imageHit)
  }
  if (-not ($safety.foreground_external -or $safety.hit_external) -and $reason -notin @("workflow_paused", "wechat_window_unresponsive")) { [void](Write-XiaoxiFailure $ruleId $reason) }
  $errorId = ([string]$imageError.FullyQualifiedErrorId -split ",")[0]
  if ($errorId -notmatch "^[A-Za-z0-9_.-]{1,120}$") { $errorId = "unknown" }
  $errorType = [string]$imageError.Exception.GetType().FullName
  if ($errorType -notmatch "^[A-Za-z0-9_.-]{1,120}$") { $errorType = "unknown" }
  $errorHResult = ('hresult_{0:X8}' -f $imageError.Exception.HResult)
  $scriptLine = $imageError.InvocationInfo.ScriptLineNumber
  # Generated PowerShell line numbers are not JavaScript source line numbers.
  $sourceLine = $null
  $rawException = $null
  if ($env:XIAOXI_INTERNAL_DIAGNOSTICS -eq "1") {
    $rawException = @{ message = (Protect-XiaoxiDiagnosticText $imageError.Exception.Message); type = $errorType; stack = (Protect-XiaoxiDiagnosticText $imageError.ScriptStackTrace) }
  }
  @{ ok = $false; reason = $reason; sendAttempted = $sendAttempted; send_clicked_at = $script:imageClickedAt; safety_diagnostics = $safety; ruleId = $ruleId; driverStage = $script:imageStage; clipboardOperation = $script:imageClipboardOperation; clipboardWriteAttempts = $script:imageClipboardWriteAttempts; paste_method = $script:pasteMethod; send_button_color = $script:sendButtonColor; send_panel_offset = $script:sendPanelOffset; input_point_source = $composerPoint.source; input_x_ratio = $composerPoint.xRatio; input_y_ratio = $composerPoint.yRatio; script_line = $scriptLine; source_file = "desktop/rpa/active_touch/wechat_image_send.dev.cjs"; source_line = $sourceLine; errorLine = $scriptLine; errorId = $errorId; errorType = $errorType; errorHResult = $errorHResult; raw_exception = $rawException } | ConvertTo-Json -Depth 6 -Compress
} finally {
  if ($sourceImage) { $sourceImage.Dispose() }
  if ($script:clipboardOwned -and [Win32WechatImage]::GetClipboardSequenceNumber() -eq $script:clipboardSequence) {
    try { if ($oldClipboard -and $oldClipboard.GetFormats().Length -gt 0) { [System.Windows.Forms.Clipboard]::SetDataObject($oldClipboard, $true) } else { [System.Windows.Forms.Clipboard]::Clear() } } catch {}
  }
}
`;

async function sendWechatImage({ baseDir, attemptId, image, context, onTransition, onDiagnostic, isExecutionAllowed, signal, checkWechatResponse,
  runner = runPowerShellAsync, now = () => performance.now(), wait = (ms) => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const allowed = async () => !signal?.aborted && (!isExecutionAllowed || await isExecutionAllowed() === true);
  const failure = (reason, attempted = false, detail = {}) => ({ ok: false, blocked_reason: reason, send_attempted: attempted,
    ...detail,
    error: attempted === false ? "图片尚未发送，请检查微信中的草稿或图片预览。" : "图片发送结果无法确认，请查看微信；不会自动补发。" });
  if (!baseDir || !attemptId) return failure("image_attempt_context_missing");
  const receiptFile = path.join(baseDir, "image-send.json");
  const binding = imageReceiptBinding(attemptId, image?.sha256);
  const saveReceipt = (status, detail = {}) => writeJsonAtomic(receiptFile, { binding, status, updatedAt: new Date().toISOString(),
    ...(Number.isInteger(detail.errorLine) ? { errorLine: detail.errorLine } : {}),
    ...(/^[A-Za-z0-9_.-]{1,120}$/.test(detail.errorId || "") ? { errorId: detail.errorId } : {}) });
  try {
    if (fs.existsSync(receiptFile)) {
      const receipt = JSON.parse(fs.readFileSync(receiptFile, "utf8"));
      if (receipt.binding !== binding) return failure("image_attempt_changed", null);
      if (receipt.status === "sent_verified") return { ok: true, send_attempted: true, state: { real_send_status: "sent_verified" } };
      if (receipt.status !== "not_attempted") return failure("image_previous_outcome_unknown", null);
    }
  } catch { return failure("image_receipt_unavailable", null); }
  try {
    if (!image?.path || !/^[a-f0-9]{64}$/.test(image.sha256 || "") || crypto.createHash("sha256").update(fs.readFileSync(image.path)).digest("hex") !== image.sha256) return failure("touch_image_changed");
  } catch { return failure("touch_image_unavailable"); }
  if (!await allowed()) return failure("workflow_paused");
  // The owning sequence persists prepared before the child can paste or click.
  saveReceipt("prepared");
  try { onTransition?.("prepared"); }
  catch {
    saveReceipt("not_attempted");
    return failure("prepared_task_persist_failed");
  }
  const mergeAttemptDiagnostics = (attempts) => ({
    image_progress: attempts.flatMap(entry => Array.isArray(entry?.image_progress) ? entry.image_progress : []),
    retry_count: Math.max(0, attempts.length - 1),
    image_progress_lost: attempts.some(entry => !Array.isArray(entry?.image_progress) || entry.image_progress.length === 0),
    ...(process.env.XIAOXI_INTERNAL_DIAGNOSTICS === "1" ? { raw_worker: { attempts } } : {})
  });
  const deadline = now() + 180_000;
  const runAttempt = async (retryIndex) => {
    // The first attempt was checked before its receipt. A retry follows a
    // five-second wait and must recheck before creating a new click permit.
    if (retryIndex && checkWechatResponse) {
      const reason = await checkWechatResponse({ pid: context.pid, hWnd: context.hWnd, signal, isEnabled: isExecutionAllowed });
      if (reason) return { ok: false, reason, sendAttempted: false };
    }
    const remainingMs = Math.max(0, deadline - now());
    if (remainingMs <= 0) return null;
    // Stderr progress can lag the native click. Only a successfully revoked
    // permit proves cancellation was early enough to retry this image.
    let permit;
    try { permit = createClickPermit(baseDir, signal); }
    catch { return { ok: false, reason: "image_receipt_unavailable", sendAttempted: false }; }
    const monitor = !signal && isExecutionAllowed
      ? setInterval(() => { allowed().then(ok => { if (!ok) permit.revoke(); }).catch(permit.revoke); }, 100) : null;
    try {
      if (signal?.aborted) return { ok: false, reason: "workflow_paused", sendAttempted: false };
      // Cooperative cancellation lets PowerShell restore its clipboard in finally.
      const result = await runner(IMAGE_SEND_SCRIPT, {
        ...sendMessageEnvironment(context), XIAOXI_IMAGE_PATH: image.path, XIAOXI_IMAGE_SHA256: image.sha256,
        XIAOXI_CLICK_PERMIT: permit.file,
        XIAOXI_IMAGE_RETRY_INDEX: String(retryIndex)
      }, { ensure: false, sta: true, timeout: remainingMs, diagnostics: true,
        onImageProgress: (entry) => {
          const progress = sanitizeImageProgress(entry);
          if (!progress) return;
          try { onDiagnostic?.({ ...progress, phase: progress.status }); } catch { /* Progress cannot change a send decision. */ }
        }
      });
      if (permit.signal.aborted && result?.sendAttempted !== true) {
        return { ...result, reason: "workflow_paused", sendAttempted: false };
      }
      if (result?.reason === "powershell_timeout" && (!permit.revoke() || result.diagnostics?.image_send_attempted === true)) {
        return { ...result, sendAttempted: null, diagnostics: { ...result.diagnostics, image_send_attempted: true } };
      }
      return result;
    } catch (error) { return { ok: false, reason: "image_driver_exception", diagnostics: { image_progress_lost: true, raw_exception: error } }; }
    finally {
      clearInterval(monitor);
      permit.close();
    }
  };
  const isTrustedPreClickTimeout = (candidate, retryIndex) => {
    if (candidate?.reason !== "powershell_timeout" || candidate?.diagnostics?.image_send_attempted === true) return false;
    const progress = Array.isArray(candidate?.diagnostics?.image_progress)
      ? candidate.diagnostics.image_progress.filter(entry => Number(entry?.retry_index) === retryIndex) : [];
    const last = progress.at(-1);
    return Boolean(last && ["existing_draft_clear", "image_load", "clipboard_bitmap", "paste"].includes(last.stage)
      && !progress.some(entry => ["click_send", "post_confirm"].includes(entry.stage)));
  };
  const diagnosticAttempts = [];
  const finishPreClick = (reason = "image_send_pre_click_timeout") => {
    saveReceipt("not_attempted");
    onTransition?.("not_attempted");
    return failure(reason, false, {
      ...(reason === "image_send_pre_click_timeout" ? { pre_send_retry_exhausted: true } : {}),
      diagnostics: { ...mergeAttemptDiagnostics(diagnosticAttempts), retry_exhausted: reason === "image_send_pre_click_timeout" }
    });
  };
  let result = await runAttempt(0);
  if (!result) return finishPreClick();
  diagnosticAttempts.push(result?.diagnostics || {});
  if (isTrustedPreClickTimeout(result, 0)) {
    if (!await allowed()) return finishPreClick("workflow_paused");
    if (deadline - now() <= 5_000) return finishPreClick();
    try { onDiagnostic?.({ stage: "image_retry_wait", phase: "start", retry_index: 1, wait_until: Date.now() + 5_000 }); } catch { /* Progress cannot change a send decision. */ }
    await waitForPreparation(wait(5_000), signal);
    if (!await allowed()) return finishPreClick("workflow_paused");
    const retry = await runAttempt(1);
    if (!retry) return finishPreClick();
    result = retry;
    diagnosticAttempts.push(result?.diagnostics || {});
    if (isTrustedPreClickTimeout(result, 1)) {
      return finishPreClick();
    }
  }
  if (diagnosticAttempts.length > 1) result = { ...result, diagnostics: { ...(result?.diagnostics || {}), ...mergeAttemptDiagnostics(diagnosticAttempts) } };
  if (result?.ok !== true || result.sendAttempted !== true || result.draftVerified !== true || result.conversationVerified !== true) {
    saveReceipt(result?.sendAttempted === false ? "not_attempted" : "outcome_unknown", result);
    if (result?.sendAttempted === false) onTransition?.("not_attempted");
    return failure(result?.reason || "image_send_not_confirmed", result?.sendAttempted === false ? false : null, {
      ...(result?.sendAttempted === false && ["image_paste_not_accepted", "image_send_pre_click_timeout"].includes(result?.reason) ? { pre_send_retry_exhausted: true } : {}),
      ...sanitizeImageObservation(result),
      ...(result?.safety_diagnostics ? { safety_diagnostics: result.safety_diagnostics } : {}),
      ...(result?.send_clicked_at ? { send_clicked_at: result.send_clicked_at } : {}),
      diagnostics: { ...result?.diagnostics, ...(process.env.XIAOXI_INTERNAL_DIAGNOSTICS === "1" ? { raw_result: result } : {}) },
      ...(/^[a-z0-9_.-]{1,100}$/i.test(result?.ruleId || "") ? { rule_id: result.ruleId } : {}),
      ...(/^[a-z][a-z0-9_]{1,79}$/i.test(result?.driverStage || result?.diagnostics?.image_stage || "") ? { driver_stage: result.driverStage || result.diagnostics.image_stage } : {}),
      ...(/^[a-z][a-z0-9_]{1,79}$/i.test(result?.clipboardOperation || result?.diagnostics?.image_clipboard_operation || "") ? { clipboard_operation: result.clipboardOperation || result.diagnostics.image_clipboard_operation } : {}),
      ...(Number.isInteger(result?.clipboardWriteAttempts) && result.clipboardWriteAttempts >= 0 ? { clipboard_write_attempts: result.clipboardWriteAttempts } : {}),
      ...(Number.isInteger(result?.errorLine) && result.errorLine >= 0 ? { error_line: result.errorLine } : {}),
      ...(/^[A-Za-z0-9_.-]{1,120}$/.test(result?.errorId || "") ? { driver_error_id: result.errorId } : {}),
      ...(/^[A-Za-z0-9_.-]{1,120}$/.test(result?.errorType || "") ? { driver_exception_type: result.errorType } : {}),
      ...(/^hresult_[0-9A-F]{8}$/i.test(result?.errorHResult || "") ? { driver_exception_hresult: result.errorHResult } : {})
    });
  }
  saveReceipt("sent_verified");
  onTransition?.("sent_verified");
  return { ok: true, send_attempted: true, state: { real_send_status: "sent_verified" }, verification_mode: result.verificationMode,
    ...(result.send_clicked_at ? { send_clicked_at: result.send_clicked_at } : {}) };
}

module.exports = { IMAGE_SEND_SCRIPT, sendWechatImage };
