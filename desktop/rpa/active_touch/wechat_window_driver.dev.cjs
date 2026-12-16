const { FAILURE_SCREEN_SCRIPT } = require("./failure-evidence.cjs");
const { WECHAT_RESPONSE_CS } = require("../../src/shared/wechat-preparation.cjs");
const { WECHAT_SCREEN_PIXELS_POWERSHELL } = require("./wechat_screen_pixels.cjs");
const {
  runPowerShell,
  runPowerShellAsync
} = require("./wechat_window_driver.cjs");
const { WECHAT_CLIPBOARD_POWERSHELL } = require("./wechat_clipboard.cjs");
const { WECHAT_HEADER_TITLE_POWERSHELL, titleNearNamesEnvironment } = require("./wechat_header_title.cjs");
const { WECHAT_CHAT_EDGE_POWERSHELL } = require("./wechat_chat_edge.cjs");
const { HEADER_BAND_POWERSHELL, headerBandEnvironment } = require("./wechat_title_strip.cjs");

const { WECHAT_SEND_BUTTON_OFFSETS, sendPointPowerShell } = require("./wechat_send_point.cjs");
const { createClickPermit, CLICK_PERMIT_POWERSHELL } = require("./wechat_click_permit.cjs");
const CLIPBOARD_TEXT_RETRY_POWERSHELL = `
function Set-XiaoxiClipboardTextWithRetry([string]$value) {
  $script:inputClipboardWriteAttempts = 0
  for ($attempt = 1; $attempt -le 5; $attempt++) {
    $script:inputClipboardWriteAttempts = $attempt
    try {
      Set-Clipboard -Value $value -ErrorAction Stop
      return
    } catch {
      $busy = ("hresult_{0:X8}" -f $_.Exception.HResult) -ceq "hresult_800401D0"
      if (-not $busy -or $attempt -eq 5) { throw }
      Start-Sleep -Milliseconds (80 * $attempt)
    }
  }
}
`;
// Logical pixels wholly inside the chat header; exclude the message viewport,
// which moves when an image expands the composer. Both token producers share it.
const WECHAT_HEADER_CAPTURE = { top: 34, bottom: 74 };
const WECHAT_SEND_OBSERVATION_SCRIPT = `
${WECHAT_HEADER_TITLE_POWERSHELL}
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Win32WechatSendMessage {
${WECHAT_RESPONSE_CS}
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public UIntPtr extraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort virtualKey; public ushort scanCode; public uint flags; public uint time; public UIntPtr extraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUT {
    [FieldOffset(0)] public uint type;
    [FieldOffset(8)] public MOUSEINPUT mouseInput;
    [FieldOffset(8)] public KEYBDINPUT keyboardInput;
  }
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT point);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder className, int maxCount);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extraInfo);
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
}
"@
$expectedPid = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_PID")
$expectedHandle = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_HWND")
$expectedConversation = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_CONVERSATION")
$expectedConversationMode = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_CONVERSATION_MODE")
$expectedConversationToken = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_CONVERSATION_TOKEN")
$expectedMessage = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_MESSAGE")
$expectedIncomingMessage = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_INCOMING_MESSAGE")
$expectedIncomingRuntimeId = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_INCOMING_RUNTIME_ID")
$inputXText = [Environment]::GetEnvironmentVariable("XIAOXI_INPUT_X_RATIO")
$inputYText = [Environment]::GetEnvironmentVariable("XIAOXI_INPUT_Y_RATIO")

function Get-ComposerInputPoint($rect) {
  $xRatio = 0.0
  $yRatio = 0.0
  $culture = [Globalization.CultureInfo]::InvariantCulture
  $style = [Globalization.NumberStyles]::Float
  $verified = [double]::TryParse($inputXText, $style, $culture, [ref]$xRatio) -and [double]::TryParse($inputYText, $style, $culture, [ref]$yRatio) -and $xRatio -gt 0 -and $xRatio -lt 1 -and $yRatio -gt 0 -and $yRatio -lt 1
  if (-not $verified) { $xRatio = 0.65; $yRatio = ($rect.Height - 105) / $rect.Height }
  return @{ x = [int]($rect.Left + $rect.Width * $xRatio); y = [int]($rect.Top + $rect.Height * $yRatio); xRatio = $xRatio; yRatio = $yRatio; source = $(if ($verified) { "verified" } else { "fallback" }) }
}

function Normalize-WechatDraftText([string]$value) {
  $normalized = ([string]$value).Replace([Environment]::NewLine, [string][char]10)
  $normalized = $normalized.Replace([string][char]13, [string][char]10)
  return $normalized.TrimEnd([char[]]@([char]0xFFFC))
}

$normalizedExpectedMessage = Normalize-WechatDraftText $expectedMessage

function Get-ElementText([System.Windows.Automation.AutomationElement]$element) {
  try {
    $name = [string]$element.Current.Name
    if (-not [string]::IsNullOrWhiteSpace($name)) { return $name.Trim() }
    $pattern = $element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($pattern -and -not [string]::IsNullOrWhiteSpace($pattern.Current.Value)) { return ([string]$pattern.Current.Value).Trim() }
  } catch {}
  return ""
}

function Get-ElementKey([System.Windows.Automation.AutomationElement]$element, $rect, [string]$text) {
  try {
    $runtimeId = $element.GetRuntimeId()
    if ($runtimeId -and $runtimeId.Count -gt 0) { return [string]($runtimeId -join ".") }
  } catch {}
  return [string]("rect:{0}:{1}:{2}:{3}:{4}" -f [int]$rect.Left, [int]$rect.Top, [int]$rect.Right, [int]$rect.Bottom, $text)
}

function Get-ConversationObservation([IntPtr]$hWnd, [string]$expectedTitle, [string]$verificationMode) {
  $nativeRect = New-Object Win32WechatSendMessage+RECT
  if (-not [Win32WechatSendMessage]::GetWindowRect($hWnd, [ref]$nativeRect)) { return @{ ok = $false; reason = "real_send_session_changed"; rule_id = (Write-XiaoxiFailure "wx2-r001" "real_send_session_changed") } }
  $freshRect = [pscustomobject]@{
    Left = [double]$nativeRect.Left
    Top = [double]$nativeRect.Top
    Right = [double]$nativeRect.Right
    Bottom = [double]$nativeRect.Bottom
    Width = [double]($nativeRect.Right - $nativeRect.Left)
    Height = [double]($nativeRect.Bottom - $nativeRect.Top)
  }
  $freshRoot = $null
  try { $freshRoot = [System.Windows.Automation.AutomationElement]::FromHandle($hWnd) } catch {}
  $privateHeader = Get-XiaoxiChatHeader $freshRoot $expectedTitle
  if ($privateHeader -in @("group", "mismatch")) { return @{ ok = $false; reason = "atomic_conversation_changed" } }
  # WeChat 4.1's left session list occupies roughly the first third of the window.
  # Keep the identity token wholly inside the chat header so a sidebar [Draft]
  # preview cannot change the active-conversation fingerprint.
  $headerLeft = $freshRect.Left + ($freshRect.Width * 0.36)
  $titleVisible = $privateHeader -eq "match"
  try {
    if ($freshRoot -eq $null) { throw "uia_root_unavailable" }
    if (-not $titleVisible) { $freshAll = $freshRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) }
    for ($index = 0; -not $titleVisible -and $index -lt $freshAll.Count; $index++) {
      $candidate = $freshAll.Item($index)
      if ((Get-ElementText $candidate) -cne $expectedTitle) { continue }
      try { $candidateRect = $candidate.Current.BoundingRectangle } catch { continue }
      if (-not $candidate.Current.IsOffscreen -and $candidateRect.Left -ge $headerLeft -and $candidateRect.Top -ge ($freshRect.Top + 25) -and $candidateRect.Top -le ($freshRect.Top + 125)) {
        $titleVisible = $true
        break
      }
    }
  } catch {}

  $titleToken = ""
  if ($titleVisible) {
    try {
      $titleSha = [System.Security.Cryptography.SHA256]::Create()
      $titleHash = -join ($titleSha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($expectedTitle)) | ForEach-Object { $_.ToString("x2") })
      $titleSha.Dispose()
      $titleToken = "conversation:v2:$($matched.pid):$($matched.hWnd):title:$titleHash"
    } catch { $titleToken = "" }
  }
  $visualHash = ""
  try {
    $captureLeft = [int]$headerLeft
    $headerDpi = [Win32WechatSendMessage]::GetDpiForWindow($hWnd)
    if ($headerDpi -le 0) { $headerDpi = 96 }
    $captureTop = [int]($freshRect.Top + ${WECHAT_HEADER_CAPTURE.top} * $headerDpi / 96.0)
    $captureBottom = [int][Math]::Min($freshRect.Bottom - 1, $freshRect.Top + ${WECHAT_HEADER_CAPTURE.bottom} * $headerDpi / 96.0)
${WECHAT_CHAT_EDGE_POWERSHELL}
    # Up to 78% of the window, or where WeChat's chat ends if its 搜一搜 side panel is open (wechat_chat_edge.cjs).
    $captureRight = [XiaoxiChatEdge]::Right($hWnd, [uint32]$matched.pid, [int]($freshRect.Left + ($freshRect.Width * 0.78)), [int](($captureTop + $captureBottom) / 2), $captureLeft + 120)
${HEADER_BAND_POWERSHELL}
    # A chat the AI title check confirmed is fingerprinted where its title is (wechat_title_strip.cjs);
    # without that place there is no fingerprint, and the chat cannot be re-verified.
    if ([string]$expectedConversationMode -ceq "vision_title") {
      $band = Get-XiaoxiHeaderBand $freshRect ([double]$headerDpi)
      if ($band -eq $null) { $captureRight = $captureLeft } else {
        $captureLeft = $band.left; $captureTop = $band.top; $captureBottom = $band.bottom
        $captureRight = [XiaoxiChatEdge]::Right($hWnd, [uint32]$matched.pid, $band.right, [int](($band.top + $band.bottom) / 2), $band.left + 120)
      }
    }
    $captureWidth = $captureRight - $captureLeft
    $captureHeight = $captureBottom - $captureTop
    if ($captureWidth -ge 120 -and $captureHeight -ge 40) {
      $bitmap = New-Object System.Drawing.Bitmap($captureWidth, $captureHeight)
      $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
${WECHAT_SCREEN_PIXELS_POWERSHELL}
      if (-not [XiaoxiScreenPixels]::Copy($bitmap, $captureLeft, $captureTop)) { throw "screen_copy_failed" }
      $stream = New-Object System.IO.MemoryStream
      $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
      $sha = [System.Security.Cryptography.SHA256]::Create()
      $visualHash = -join ($sha.ComputeHash($stream.ToArray()) | ForEach-Object { $_.ToString("x2") })
      $sha.Dispose()
      $stream.Dispose()
      $graphics.Dispose()
      $bitmap.Dispose()
    }
  } catch { $visualHash = "" }

  # The visual hash proves that the same header pixels stayed stable; it cannot
  # identify a contact by itself. Only a visible matching title or an upstream
  # frozen exact-WeChat-ID search transaction may bind the conversation.
  $titleOcrVerified = -not $titleVisible -and $verificationMode -eq "conversation_title" -and (Test-WechatHeaderTitle $freshRect $headerDpi $expectedTitle)
  $visualFallback = -not $titleVisible -and (@("exact_wechat_id_search", "vision_title") -contains $verificationMode -or $titleOcrVerified)
  $visualToken = $(if ([string]::IsNullOrWhiteSpace($visualHash)) { "" } else { "conversation:v2:$($matched.pid):$($matched.hWnd):visual:$visualHash" })
  $verified = (-not [string]::IsNullOrWhiteSpace($titleToken)) -or ($visualFallback -and -not [string]::IsNullOrWhiteSpace($visualToken))
  return @{
    ok = $verified
    reason = $(if ($verified) { "" } elseif ([string]::IsNullOrWhiteSpace($visualHash)) { "conversation_visual_token_unavailable" } else { "atomic_conversation_changed" })
    titleVisible = $titleVisible
    titleMode = $(if ($titleVisible) { "uia_header" } else { "visual_header" })
    token = $(if ($titleVisible) { $titleToken } else { $visualToken })
    root = $freshRoot
    rect = $freshRect
  }
}

function Get-ComposerObservation([System.Windows.Automation.AutomationElement]$freshRoot, $freshRect, [int]$x, [int]$y, [string]$verificationMode) {
  $chatLeft = $freshRect.Left + [Math]::Max(240, $freshRect.Width * 0.22)
  $composerTop = $freshRect.Top + ($freshRect.Height * 0.64)
  $pointInsideComposer = $x -ge $chatLeft -and $x -lt $freshRect.Right -and $y -ge $composerTop -and $y -lt ($freshRect.Bottom - 18)
  if (-not $pointInsideComposer) { return @{ ok = $false; reason = "atomic_composer_point_invalid"; rule_id = (Write-XiaoxiFailure "wx2-r002" "atomic_composer_point_invalid") } }
  $point = New-Object Win32WechatSendMessage+POINT
  $point.X = $x
  $point.Y = $y
  $pointWindow = [Win32WechatSendMessage]::WindowFromPoint($point)
  if ($pointWindow -eq [IntPtr]::Zero -or [Win32WechatSendMessage]::GetAncestor($pointWindow, 2).ToInt64() -ne [int64]$matched.hWnd) {
    return @{ ok = $false; reason = "atomic_composer_obscured"; rule_id = (Write-XiaoxiFailure "wx2-r003" "atomic_composer_obscured") }
  }
  [uint32]$pointProcessId = 0
  [void][Win32WechatSendMessage]::GetWindowThreadProcessId($pointWindow, [ref]$pointProcessId)
  $pointClass = New-Object System.Text.StringBuilder 256
  [void][Win32WechatSendMessage]::GetClassName($pointWindow, $pointClass, $pointClass.Capacity)
  $pointRect = New-Object Win32WechatSendMessage+RECT
  $pointRectAvailable = [Win32WechatSendMessage]::GetWindowRect($pointWindow, [ref]$pointRect)
  $pointClassName = $pointClass.ToString()
  $renderChildClass = $pointClassName.StartsWith("MMUIRender", [System.StringComparison]::Ordinal)
  $wechatQtRootClass = $pointWindow.ToInt64() -eq [int64]$matched.hWnd -and
    $pointClassName.StartsWith("Qt", [System.StringComparison]::Ordinal) -and
    $pointClassName.EndsWith("QWindowIcon", [System.StringComparison]::Ordinal)
  $renderSurfaceOwnsComposer = $pointRectAvailable -and
    $pointRect.Left -le ($chatLeft + 40) -and $pointRect.Right -ge ($freshRect.Right - 40) -and
    $pointRect.Top -le $composerTop -and $pointRect.Bottom -ge ($freshRect.Bottom - 24)
  $composerDiagnostics = @{
    pointWindow = $pointWindow.ToInt64()
    pointProcessId = $pointProcessId
    pointClass = $pointClass.ToString()
    pointRect = @{ left = $pointRect.Left; top = $pointRect.Top; right = $pointRect.Right; bottom = $pointRect.Bottom }
    renderChildClass = $renderChildClass
    wechatQtRootClass = $wechatQtRootClass
    renderSurfaceOwnsComposer = $renderSurfaceOwnsComposer
    verificationMode = $verificationMode
  }
  $visualConversationMode = @("visual_header", "exact_wechat_id_search", "vision_title") -contains $verificationMode
  if ($visualConversationMode) {
    if ($pointProcessId -eq [uint32]$matched.pid -and ($renderChildClass -or $wechatQtRootClass) -and $renderSurfaceOwnsComposer) {
      return @{
        ok = $true
        token = "composer:v1:win32:\${pointClassName}:$($pointWindow.ToInt64()):$($pointRect.Left):$($pointRect.Top):$($pointRect.Right):$($pointRect.Bottom)"
        controlType = "Win32.RenderSurface"
        automationId = ""
        proofMode = $(if ($renderChildClass) { "visual_render_composer" } else { "visual_qt_root_composer" })
      }
    }
  }
  $element = $null
  try { $element = [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point($x, $y))) } catch {}
  if ($element -eq $null) { return @{ ok = $false; reason = "atomic_composer_not_verified"; rule_id = (Write-XiaoxiFailure "wx2-r004" "atomic_composer_not_verified") } }
  for ($depth = 0; $depth -lt 8 -and $element -ne $null; $depth++) {
    try {
      $elementRect = $element.Current.BoundingRectangle
      $controlType = [string]$element.Current.ControlType.ProgrammaticName
      $automationId = [string]$element.Current.AutomationId
      $sameProcess = [int]$element.Current.ProcessId -eq [int]$matched.pid
      $containsPoint = $x -ge $elementRect.Left -and $x -lt $elementRect.Right -and $y -ge $elementRect.Top -and $y -lt $elementRect.Bottom
      $visible = -not $element.Current.IsOffscreen -and $elementRect.Width -ge 40 -and $elementRect.Height -ge 18
      $confinedToComposer = $elementRect.Left -ge ($chatLeft - 8) -and $elementRect.Top -ge ($composerTop - 8) -and $elementRect.Right -le ($freshRect.Right + 1) -and $elementRect.Bottom -le ($freshRect.Bottom + 1) -and $elementRect.Height -le ($freshRect.Height * 0.36)
      $explicitEditor = @("ControlType.Edit", "ControlType.Document") -contains $controlType
      $renderSurface = @("ControlType.Custom", "ControlType.Pane") -contains $controlType -and $elementRect.Left -le ($chatLeft + 40) -and $elementRect.Right -ge ($freshRect.Right - 40) -and $elementRect.Top -le $composerTop -and $elementRect.Bottom -ge ($freshRect.Bottom - 24)
      $boundedRenderEditor = ($confinedToComposer -or $renderSurface) -and @("ControlType.Custom", "ControlType.Pane") -contains $controlType
      if ($sameProcess -and $containsPoint -and $visible -and ($explicitEditor -or $boundedRenderEditor)) {
        return @{
          ok = $true
          token = "composer:v1:$($controlType):$($automationId):$([int]$elementRect.Left):$([int]$elementRect.Top):$([int]$elementRect.Right):$([int]$elementRect.Bottom)"
          controlType = $controlType
          automationId = $automationId
          proofMode = $(if ($explicitEditor) { "uia_editor" } elseif ($confinedToComposer) { "bounded_render_composer" } else { "render_composer_region" })
        }
      }
    } catch {}
    try { $element = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($element) } catch { $element = $null }
  }
  return @{ ok = $false; reason = "atomic_composer_not_verified"; rule_id = (Write-XiaoxiFailure "wx2-r005" "atomic_composer_not_verified"); diagnostics = $composerDiagnostics }
}
`;
const SEND_MESSAGE_SCRIPT = `${WECHAT_SEND_OBSERVATION_SCRIPT}
${CLICK_PERMIT_POWERSHELL}
${FAILURE_SCREEN_SCRIPT}
${sendPointPowerShell("Win32WechatSendMessage")}
${CLIPBOARD_TEXT_RETRY_POWERSHELL}
if ([string]::IsNullOrWhiteSpace($expectedPid) -or [string]::IsNullOrWhiteSpace($expectedHandle) -or [string]::IsNullOrWhiteSpace($expectedConversation) -or [string]::IsNullOrWhiteSpace($expectedMessage)) {
  @{ ok = $false; reason = "atomic_send_context_missing"; rule_id = (Write-XiaoxiFailure "wx2-r006" "atomic_send_context_missing"); sendAttempted = $false } | ConvertTo-Json -Compress
  exit
}
$expectedHWnd = [IntPtr][int64]$expectedHandle
$nativeRect = New-Object Win32WechatSendMessage+RECT
[uint32]$windowProcessId = 0
$windowExists = [Win32WechatSendMessage]::IsWindow($expectedHWnd)
$windowVisible = [Win32WechatSendMessage]::IsWindowVisible($expectedHWnd)
$windowThreadId = [Win32WechatSendMessage]::GetWindowThreadProcessId($expectedHWnd, [ref]$windowProcessId)
$rectAvailable = [Win32WechatSendMessage]::GetWindowRect($expectedHWnd, [ref]$nativeRect)
$proc = Get-Process -Id $windowProcessId -ErrorAction SilentlyContinue
$w = $nativeRect.Right - $nativeRect.Left
$h = $nativeRect.Bottom - $nativeRect.Top
if (-not $windowExists -or -not $windowVisible -or $windowThreadId -eq 0 -or [string]$windowProcessId -ne $expectedPid -or $proc -eq $null -or @("Weixin", "WeChat") -notcontains $proc.ProcessName -or -not $rectAvailable -or $w -lt 400 -or $h -lt 300) {
  @{ ok = $false; reason = "atomic_expected_window_not_found"; rule_id = (Write-XiaoxiFailure "wx2-r007" "atomic_expected_window_not_found"); sendAttempted = $false } | ConvertTo-Json -Compress
  exit
}
$text = New-Object System.Text.StringBuilder 512
[void][Win32WechatSendMessage]::GetWindowText($expectedHWnd, $text, $text.Capacity)
$focused = [Win32WechatSendMessage]::GetForegroundWindow() -eq $expectedHWnd
$matched = @{ title = $text.ToString().Trim(); focused = $focused; processName = $proc.ProcessName; pid = $windowProcessId; hWnd = $expectedHWnd.ToInt64() }
if (-not $matched.focused) {
  @{ ok = $false; reason = "wechat_window_not_foreground"; safety_diagnostics = (Get-XiaoxiForegroundEvidence $matched.pid); rule_id = (Write-XiaoxiFailure "wx2-r008" "wechat_window_not_foreground"); processName = $matched.processName; sendAttempted = $false } | ConvertTo-Json -Compress
  exit
}
$root = $null
try { $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr][int64]$matched.hWnd) } catch {}
$conversationBefore = Get-ConversationObservation ([IntPtr][int64]$matched.hWnd) $expectedConversation $expectedConversationMode
$conversationVerified = $conversationBefore.ok -and -not [string]::IsNullOrWhiteSpace($conversationBefore.token)
if ($conversationVerified -and -not [string]::IsNullOrWhiteSpace($expectedConversationToken)) {
  $titleProof = $conversationBefore.titleVisible -and $expectedConversationMode -eq "exact_wechat_id_search"
  $exactSearchVisualProof = $expectedConversationMode -eq "exact_wechat_id_search" -and $conversationBefore.titleMode -eq "visual_header"
  $conversationVerified = $titleProof -or $exactSearchVisualProof -or $conversationBefore.token -ceq $expectedConversationToken
}
if (-not $conversationVerified) {
  @{ ok = $false; reason = $(if ($conversationBefore.reason) { $conversationBefore.reason } else { "atomic_conversation_changed" }); conversationToken = $conversationBefore.token; conversationTitleMode = $conversationBefore.titleMode; sendAttempted = $false } | ConvertTo-Json -Compress
  exit
}
$boundConversationToken = $conversationBefore.token
$root = $conversationBefore.root
$windowRect = $conversationBefore.rect

$oldPoint = New-Object Win32WechatSendMessage+POINT
[void][Win32WechatSendMessage]::GetCursorPos([ref]$oldPoint)
$oldClipboard = ""
try { $oldClipboard = Get-Clipboard -Raw -ErrorAction SilentlyContinue } catch {}
$draftVerified = $false
$sendAction = ""
$sendAttempted = $false
$inputX = 0
$inputY = 0
$inputPointOwned = $false
function Clear-WechatComposerBeforeAbort {
  if ($sendAttempted -or $null -eq $conversationBefore -or -not $conversationBefore.ok -or -not $inputPointOwned) { return $false }
  if ([Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -ne [int64]$matched.hWnd) { return $false }
  try {
    $clearTarget = New-Object Win32WechatSendMessage+POINT
    $clearTarget.X = $inputX
    $clearTarget.Y = $inputY
    $clearWindow = [Win32WechatSendMessage]::WindowFromPoint($clearTarget)
    [uint32]$clearPid = 0
    $clearThreadId = $(if ($clearWindow -ne [IntPtr]::Zero) { [Win32WechatSendMessage]::GetWindowThreadProcessId($clearWindow, [ref]$clearPid) } else { 0 })
    if ($clearThreadId -eq 0 -or $clearPid -ne [uint32][int]$expectedPid -or
        [Win32WechatSendMessage]::GetAncestor($clearWindow, 2).ToInt64() -ne [int64]$matched.hWnd -or
        [Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -ne [int64]$matched.hWnd) { return $false }
    [void][Win32WechatSendMessage]::SetCursorPos($inputX, $inputY)
    [Win32WechatSendMessage]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 35
    [Win32WechatSendMessage]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 50
    if ([Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -ne [int64]$matched.hWnd) { return $false }
    if (-not [Win32WechatSendMessage]::SendControlChord(0x41)) {
      [System.Windows.Forms.SendKeys]::SendWait("^a")
    }
    Start-Sleep -Milliseconds 50
    if ([Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -ne [int64]$matched.hWnd) { return $false }
    if (-not [Win32WechatSendMessage]::SendVirtualKey(0x08)) {
      [System.Windows.Forms.SendKeys]::SendWait("{BACKSPACE}")
    }
    Start-Sleep -Milliseconds 60
    return $true
  } catch {
    return $false
  }
}
try {
  $composerPoint = Get-ComposerInputPoint $windowRect
  $inputX = $composerPoint.x
  $inputY = $composerPoint.y
  $inputPoint = New-Object Win32WechatSendMessage+POINT
  $inputPoint.X = $inputX
  $inputPoint.Y = $inputY
  $inputPointWindow = [Win32WechatSendMessage]::WindowFromPoint($inputPoint)
  [uint32]$inputPointPid = 0
  $inputPointThreadId = $(if ($inputPointWindow -ne [IntPtr]::Zero) { [Win32WechatSendMessage]::GetWindowThreadProcessId($inputPointWindow, [ref]$inputPointPid) } else { 0 })
  $inputPointOwned = $inputPointThreadId -ne 0 -and
    $inputPointPid -eq [uint32][int]$expectedPid -and
    [Win32WechatSendMessage]::GetAncestor($inputPointWindow, 2).ToInt64() -eq [int64]$matched.hWnd
  if ([Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -ne [int64]$matched.hWnd -or -not $inputPointOwned) {
    @{ ok = $false; safety_diagnostics = (Get-XiaoxiForegroundEvidence $expectedPid ([XiaoxiSurface]::GetForegroundWindow()) $inputPointWindow); reason = $(if (-not $inputPointOwned) { "atomic_composer_point_obscured" } else { "atomic_wechat_focus_changed" }); conversationVerified = $conversationVerified; sendAttempted = $false } | ConvertTo-Json -Compress
    exit
  }
  [void][Win32WechatSendMessage]::SetCursorPos($inputX, $inputY)
  $inputCursor = New-Object Win32WechatSendMessage+POINT
  $inputCursorVerified = [Win32WechatSendMessage]::GetCursorPos([ref]$inputCursor) -and
    [Math]::Abs($inputCursor.X - $inputX) -le 1 -and [Math]::Abs($inputCursor.Y - $inputY) -le 1
  $inputCursorWindow = $(if ($inputCursorVerified) { [Win32WechatSendMessage]::WindowFromPoint($inputCursor) } else { [IntPtr]::Zero })
  [uint32]$inputCursorPid = 0
  $inputCursorThreadId = $(if ($inputCursorWindow -ne [IntPtr]::Zero) { [Win32WechatSendMessage]::GetWindowThreadProcessId($inputCursorWindow, [ref]$inputCursorPid) } else { 0 })
  if (-not $inputCursorVerified -or $inputCursorThreadId -eq 0 -or $inputCursorPid -ne [uint32][int]$expectedPid -or
      [Win32WechatSendMessage]::GetAncestor($inputCursorWindow, 2).ToInt64() -ne [int64]$matched.hWnd -or
      [Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -ne [int64]$matched.hWnd) {
    @{ ok = $false; reason = "atomic_composer_point_obscured"; safety_diagnostics = (Get-XiaoxiForegroundEvidence $expectedPid ([XiaoxiSurface]::GetForegroundWindow()) $inputCursorWindow); rule_id = (Write-XiaoxiFailure "wx2-r009" "atomic_composer_point_obscured"); conversationVerified = $conversationVerified; sendAttempted = $false } | ConvertTo-Json -Compress
    exit
  }
  [Win32WechatSendMessage]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 35
  [Win32WechatSendMessage]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 60
  $composerBefore = Get-ComposerObservation $root $windowRect $inputX $inputY $conversationBefore.titleMode
  if (-not $composerBefore.ok) {
    @{ ok = $false; reason = $composerBefore.reason; composerDiagnostics = $composerBefore.diagnostics; conversationVerified = $conversationVerified; composerVerified = $false; sendAttempted = $false } | ConvertTo-Json -Compress -Depth 6
    exit
  }
  $probe = "__XIAOXI_ATOMIC_SEND_" + [Guid]::NewGuid().ToString("N")
  try {
    Set-XiaoxiClipboardTextWithRetry $probe
  } catch {
    $composerCleared = Clear-WechatComposerBeforeAbort
    $clipboardExceptionId = [regex]::Replace([string]$_.FullyQualifiedErrorId, "[^A-Za-z0-9_.:-]", "_").Trim("_")
    @{
      ok = $false
      reason = "input_draft_read_failed"
      conversationVerified = $conversationVerified
      draftVerified = $false
      composerCleared = $composerCleared
      sendAttempted = $false
      proofDiagnostics = @{
        rule_id = (Write-XiaoxiFailure "draft-read.clipboard_sentinel_write" "input_draft_read_failed")
        input_read_ok = $false
        input_read_reason = "input_draft_read_failed:clipboard_sentinel_write"
        input_read_exception_type = [string]$_.Exception.GetType().FullName
        input_read_exception_id = $clipboardExceptionId.Substring(0, [Math]::Min(120, $clipboardExceptionId.Length))
        input_read_exception_hresult = ("hresult_{0:X8}" -f $_.Exception.HResult)
        input_read_exception_category = [string]$_.CategoryInfo.Category
        clipboard_write_attempts = $script:inputClipboardWriteAttempts
      }
    } | ConvertTo-Json -Compress -Depth 5
    exit
  }
  if ([Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -ne [int64]$matched.hWnd) {
    @{ ok = $false; reason = "atomic_wechat_focus_changed"; safety_diagnostics = (Get-XiaoxiForegroundEvidence $expectedPid); rule_id = (Write-XiaoxiFailure "wx2-r010" "atomic_wechat_focus_changed"); conversationVerified = $conversationVerified; draftVerified = $false; sendAttempted = $false } | ConvertTo-Json -Compress
    exit
  }
  [System.Windows.Forms.SendKeys]::SendWait("^a")
  Start-Sleep -Milliseconds 50
  if ([Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -ne [int64]$matched.hWnd) {
    @{ ok = $false; reason = "atomic_wechat_focus_changed"; safety_diagnostics = (Get-XiaoxiForegroundEvidence $expectedPid); rule_id = (Write-XiaoxiFailure "wx2-r011" "atomic_wechat_focus_changed"); conversationVerified = $conversationVerified; draftVerified = $false; sendAttempted = $false } | ConvertTo-Json -Compress
    exit
  }
  [System.Windows.Forms.SendKeys]::SendWait("^c")
  Start-Sleep -Milliseconds 150
  $copiedDraft = [string](Get-Clipboard -Raw -ErrorAction Stop)
  $draftVerified = (Normalize-WechatDraftText $copiedDraft) -ceq $normalizedExpectedMessage
  $copyRetried = $false
  if (-not $draftVerified -and $copiedDraft -ceq $probe -and [Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -eq [int64]$matched.hWnd) {
    $copyRetried = $true
    [System.Windows.Forms.SendKeys]::SendWait("^a")
    Start-Sleep -Milliseconds 60
    if ([Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -eq [int64]$matched.hWnd) {
      [System.Windows.Forms.SendKeys]::SendWait("^c")
      Start-Sleep -Milliseconds 180
      $copiedDraft = [string](Get-Clipboard -Raw -ErrorAction Stop)
      $draftVerified = (Normalize-WechatDraftText $copiedDraft) -ceq $normalizedExpectedMessage
    }
  }
  $copySendInputFallback = $false
  if (-not $draftVerified -and $copiedDraft -ceq $probe -and [Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -eq [int64]$matched.hWnd) {
    $copySendInputFallback = $true
    if ([Win32WechatSendMessage]::SendControlChord(0x41)) {
      Start-Sleep -Milliseconds 60
      if ([Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -eq [int64]$matched.hWnd -and [Win32WechatSendMessage]::SendControlChord(0x43)) {
        Start-Sleep -Milliseconds 180
        $copiedDraft = [string](Get-Clipboard -Raw -ErrorAction Stop)
        $draftVerified = (Normalize-WechatDraftText $copiedDraft) -ceq $normalizedExpectedMessage
      }
    }
  }
  if (-not $draftVerified -or [Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -ne [int64]$matched.hWnd) {
    $normCopiedLength = (Normalize-WechatDraftText $copiedDraft).Length
    $mismatchKind = $(if ($copiedDraft -ceq $probe) { "still_probe" } elseif ([string]::IsNullOrEmpty($copiedDraft)) { "empty" } elseif ($normCopiedLength -ne $normalizedExpectedMessage.Length) { "length_diff" } else { "content_diff" })
    $composerCleared = $(if (-not $draftVerified -and [Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -eq [int64]$matched.hWnd) { Clear-WechatComposerBeforeAbort } else { $false })
    @{ ok = $false; safety_diagnostics = (Get-XiaoxiForegroundEvidence $expectedPid); reason = $(if ($draftVerified) { "atomic_wechat_focus_changed" } else { "atomic_draft_changed" }); conversationVerified = $conversationVerified; draftVerified = $draftVerified; composerCleared = $composerCleared; sendAttempted = $false
      proofDiagnostics = $(if ($draftVerified) { $null } else { @{ input_read_mismatch_kind = $mismatchKind; expected_length = $normalizedExpectedMessage.Length; observed_length = $normCopiedLength; copied_was_probe = ($copiedDraft -ceq $probe); copy_retried = $copyRetried; copy_sendinput_fallback = $copySendInputFallback } }) } | ConvertTo-Json -Compress -Depth 4
    exit
  }

  $conversationAfterDraft = Get-ConversationObservation ([IntPtr][int64]$matched.hWnd) $expectedConversation $expectedConversationMode
  $titleProofAfterDraft = $conversationAfterDraft.titleVisible -and $expectedConversationMode -eq "exact_wechat_id_search"
  $exactSearchVisualProofAfterDraft = $expectedConversationMode -eq "exact_wechat_id_search" -and $conversationAfterDraft.titleMode -eq "visual_header"
  $conversationVerified = $conversationAfterDraft.ok -and ($titleProofAfterDraft -or $exactSearchVisualProofAfterDraft -or $conversationAfterDraft.token -ceq $boundConversationToken)
  if (-not $conversationVerified) {
    @{ ok = $false; reason = "atomic_conversation_changed"; rule_id = (Write-XiaoxiFailure "wx2-r012" "atomic_conversation_changed"); conversationVerified = $false; conversationToken = $conversationAfterDraft.token; draftVerified = $draftVerified; composerVerified = $composerBefore.ok; sendAttempted = $false } | ConvertTo-Json -Compress
    exit
  }
  $root = $conversationAfterDraft.root
  $windowRect = $conversationAfterDraft.rect
  $composerAfterDraft = Get-ComposerObservation $root $windowRect $inputX $inputY $conversationAfterDraft.titleMode
  $composerVerified = $composerAfterDraft.ok -and $composerAfterDraft.token -ceq $composerBefore.token
  if (-not $composerVerified) {
    $composerCleared = Clear-WechatComposerBeforeAbort
    @{ ok = $false; reason = "atomic_composer_changed"; rule_id = (Write-XiaoxiFailure "wx2-r013" "atomic_composer_changed"); conversationVerified = $conversationVerified; draftVerified = $draftVerified; composerVerified = $false; composerCleared = $composerCleared; sendAttempted = $false } | ConvertTo-Json -Compress
    exit
  }

  if ([Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -ne [int64]$matched.hWnd) {
    @{ ok = $false; reason = "atomic_wechat_focus_changed"; safety_diagnostics = (Get-XiaoxiForegroundEvidence $expectedPid); rule_id = (Write-XiaoxiFailure "wx2-r014" "atomic_wechat_focus_changed"); conversationVerified = $conversationVerified; draftVerified = $draftVerified; sendAttempted = $false } | ConvertTo-Json -Compress
    exit
  }

  $clickRect = $windowRect
  $requestedPoint = Get-WechatSendPoint $clickRect ([IntPtr][int64]$matched.hWnd) ([uint32]$expectedPid)
  $sendX = $requestedPoint.X
  $sendY = $requestedPoint.Y
  if ($null -eq $requestedPoint) {
    $composerCleared = Clear-WechatComposerBeforeAbort
    @{ ok = $false; reason = "wechat_send_point_invalid"; rule_id = (Write-XiaoxiFailure "wx2-r015" "wechat_send_point_invalid"); conversationVerified = $conversationVerified; draftVerified = $draftVerified; composerCleared = $composerCleared; sendAttempted = $false } | ConvertTo-Json -Compress
    exit
  }
  $cursorMoved = [Win32WechatSendMessage]::SetCursorPos($sendX, $sendY)
  $sendPoint = New-Object Win32WechatSendMessage+POINT
  $cursorVerified = $cursorMoved -and [Win32WechatSendMessage]::GetCursorPos([ref]$sendPoint) -and [Math]::Abs($sendPoint.X - $sendX) -le 1 -and [Math]::Abs($sendPoint.Y - $sendY) -le 1
  if (-not $cursorVerified -or [Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -ne [int64]$matched.hWnd) {
    $composerCleared = Clear-WechatComposerBeforeAbort
    @{ ok = $false; reason = "wechat_send_cursor_mismatch"; safety_diagnostics = (Get-XiaoxiForegroundEvidence $expectedPid); rule_id = (Write-XiaoxiFailure "wx2-r016" "wechat_send_cursor_mismatch"); conversationVerified = $conversationVerified; draftVerified = $draftVerified; composerCleared = $composerCleared; sendAttempted = $false } | ConvertTo-Json -Compress
    exit
  }
  $pointWindow = [Win32WechatSendMessage]::WindowFromPoint($sendPoint)
  if ($pointWindow -eq [IntPtr]::Zero -or [Win32WechatSendMessage]::GetAncestor($pointWindow, 2).ToInt64() -ne [int64]$matched.hWnd) {
    $safety = Get-XiaoxiForegroundEvidence $expectedPid ([XiaoxiSurface]::GetForegroundWindow()) $pointWindow
    if ($safety.foreground_external -or $safety.hit_external) {
      @{ ok=$false; reason="wechat_send_point_obscured"; rule_id="wx2-r017"; safety_diagnostics=$safety; sendAttempted=$false } | ConvertTo-Json -Compress -Depth 4
      exit
    }
    Save-XiaoxiFailureScreen "wx2-r017" "wechat_send_point_obscured" "" $requestedPoint
    $rule = Write-XiaoxiFailure "wx2-r017" "wechat_send_point_obscured"
    $composerCleared = Clear-WechatComposerBeforeAbort
    @{ ok = $false; reason = "wechat_send_point_obscured"; rule_id = $rule; frame_code = $script:XiaoxiFailureScreenFrame; conversationVerified = $conversationVerified; draftVerified = $draftVerified; composerCleared = $composerCleared; sendAttempted = $false } | ConvertTo-Json -Compress
    exit
  }
  if (-not [string]::IsNullOrWhiteSpace($expectedIncomingMessage) -and -not [string]::IsNullOrWhiteSpace($expectedIncomingRuntimeId)) {
    $chatList = $null
    $latestBubble = $null
    $latestBubbleText = ""
    $latestBubbleKey = ""
    try {
      $currentAll = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      for ($index = 0; $index -lt $currentAll.Count; $index++) {
        $element = $currentAll.Item($index)
        if ([string]$element.Current.AutomationId -ceq "chat_message_list") { $chatList = $element; break }
      }
      if ($chatList -ne $null) {
        $chatRect = $chatList.Current.BoundingRectangle
        $bubbleElements = $chatList.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        $latestBottom = [double]::MinValue
        for ($index = 0; $index -lt $bubbleElements.Count; $index++) {
          $element = $bubbleElements.Item($index)
          if ($element.Current.ControlType -ne [System.Windows.Automation.ControlType]::ListItem) { continue }
          if ([string]$element.Current.AutomationId -cne "chat_message_list.qt_scrollarea_viewport.chat_bubble_item_view") { continue }
          if ($element.Current.IsOffscreen) { continue }
          $text = Get-ElementText $element
          if ([string]::IsNullOrWhiteSpace($text) -or $text.Length -gt 500) { continue }
          $rect = $element.Current.BoundingRectangle
          if ($rect.Width -le 0 -or $rect.Height -le 0) { continue }
          if ($rect.Top -lt ($chatRect.Top - 1) -or $rect.Bottom -gt ($chatRect.Bottom + 1)) { continue }
          if ([double]$rect.Bottom -ge $latestBottom) {
            $latestBottom = [double]$rect.Bottom
            $latestBubble = $element
            $latestBubbleText = [string]$text
            $latestBubbleKey = Get-ElementKey $element $rect $text
          }
        }
      }
    } catch {}
    if ($latestBubble -eq $null -or $latestBubbleText -cne $expectedIncomingMessage -or $latestBubbleKey -cne $expectedIncomingRuntimeId) {
      $composerCleared = Clear-WechatComposerBeforeAbort
      @{ ok = $false; reason = "incoming_message_changed"; rule_id = (Write-XiaoxiFailure "wx2-r018" "incoming_message_changed"); conversationVerified = $conversationVerified; draftVerified = $draftVerified; composerCleared = $composerCleared; sendAttempted = $false } | ConvertTo-Json -Compress
      exit
    }
  }
  if (-not [Win32WechatSendMessage]::Responds([IntPtr][long]$matched.hWnd)) {
    @{ ok = $false; reason = "wechat_window_unresponsive"; sendAttempted = $false } | ConvertTo-Json -Compress
    exit
  }
  if (-not (Enter-XiaoxiClick)) {
    $composerCleared = Clear-WechatComposerBeforeAbort
    @{ ok = $false; reason = "workflow_paused"; composerCleared = $composerCleared; sendAttempted = $false } | ConvertTo-Json -Compress
    exit
  }
  $finalPoint = New-Object Win32WechatSendMessage+POINT
  $finalCursorVerified = [Win32WechatSendMessage]::GetCursorPos([ref]$finalPoint) -and
    [Math]::Abs($finalPoint.X - $sendX) -le 1 -and [Math]::Abs($finalPoint.Y - $sendY) -le 1
  $finalPointWindow = $(if ($finalCursorVerified) { [Win32WechatSendMessage]::WindowFromPoint($finalPoint) } else { [IntPtr]::Zero })
  [uint32]$finalPointPid = 0
  $finalPointThreadId = $(if ($finalPointWindow -ne [IntPtr]::Zero) { [Win32WechatSendMessage]::GetWindowThreadProcessId($finalPointWindow, [ref]$finalPointPid) } else { 0 })
  $finalPointOwned = $finalPointThreadId -ne 0 -and $finalPointPid -eq [uint32][int]$expectedPid -and
    [Win32WechatSendMessage]::GetAncestor($finalPointWindow, 2).ToInt64() -eq [int64]$matched.hWnd
  if (-not $finalCursorVerified -or -not $finalPointOwned -or
      [Win32WechatSendMessage]::GetForegroundWindow().ToInt64() -ne [int64]$matched.hWnd) {
    $safety = Get-XiaoxiForegroundEvidence $expectedPid ([XiaoxiSurface]::GetForegroundWindow()) $finalPointWindow
    if ($safety.foreground_external -or $safety.hit_external) {
      @{ ok=$false; reason="wechat_send_point_obscured"; rule_id="wx2-r019"; safety_diagnostics=$safety; sendAttempted=$false } | ConvertTo-Json -Compress -Depth 4
      exit
    }
    Save-XiaoxiFailureScreen "wx2-r019" "wechat_send_point_obscured" "" $requestedPoint
    $rule = Write-XiaoxiFailure "wx2-r019" "wechat_send_point_obscured"
    $composerCleared = Clear-WechatComposerBeforeAbort
    @{ ok = $false; reason = "wechat_send_point_obscured"; rule_id = $rule; frame_code = $script:XiaoxiFailureScreenFrame; conversationVerified = $conversationVerified; draftVerified = $draftVerified; composerCleared = $composerCleared; sendAttempted = $false } | ConvertTo-Json -Compress
    exit
  }
  $sendAttempted = $true
  $clickTime = [DateTime]::UtcNow.ToString("o")
  [Win32WechatSendMessage]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 35
  [Win32WechatSendMessage]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  $sendAction = "mouse_click_relative_send_area"
} finally {
  try { Set-Clipboard -Value $oldClipboard } catch {}
  [void][Win32WechatSendMessage]::SetCursorPos($oldPoint.X, $oldPoint.Y)
}
Start-Sleep -Milliseconds 300
@{ ok = $true; title = $matched.title; focused = $matched.focused; processName = $matched.processName; pid = $matched.pid; hWnd = $matched.hWnd; sendAction = $sendAction; sendAttempted = $sendAttempted; send_clicked_at = $clickTime; conversationVerified = $conversationVerified; conversationToken = $boundConversationToken; conversationTitleMode = $conversationAfterDraft.titleMode; composerVerified = $composerVerified; composerToken = $composerAfterDraft.token; draftVerified = $draftVerified } | ConvertTo-Json -Compress
`;

const OBSERVE_CONVERSATION_SCRIPT = `
${WECHAT_HEADER_TITLE_POWERSHELL}
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Win32WechatConversationObservation {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
"@
$expectedPid = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_PID")
$expectedHandle = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_HWND")
$expectedConversation = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_CONVERSATION")
$verificationMode = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_CONVERSATION_MODE")
if ([string]::IsNullOrWhiteSpace($expectedPid) -or [string]::IsNullOrWhiteSpace($expectedHandle) -or [string]::IsNullOrWhiteSpace($expectedConversation)) {
  @{ ok = $false; reason = "conversation_observation_context_missing"; rule_id = (Write-XiaoxiFailure "wx2-r020" "conversation_observation_context_missing") } | ConvertTo-Json -Compress
  exit
}
$process = Get-Process -Id ([int]$expectedPid) -ErrorAction SilentlyContinue
$expectedHWnd = [IntPtr][int64]$expectedHandle
[uint32]$observedWindowPid = 0
$expectedWindowExists = [Win32WechatConversationObservation]::IsWindow($expectedHWnd)
$expectedWindowVisible = [Win32WechatConversationObservation]::IsWindowVisible($expectedHWnd)
$expectedWindowThreadId = [Win32WechatConversationObservation]::GetWindowThreadProcessId($expectedHWnd, [ref]$observedWindowPid)
$nativeRect = New-Object Win32WechatConversationObservation+RECT
$rectAvailable = [Win32WechatConversationObservation]::GetWindowRect($expectedHWnd, [ref]$nativeRect)
$windowWidth = $nativeRect.Right - $nativeRect.Left
$windowHeight = $nativeRect.Bottom - $nativeRect.Top
$windowStillOwned = $expectedWindowExists -and $expectedWindowVisible -and
  $expectedWindowThreadId -ne 0 -and
  $observedWindowPid -eq [uint32][int]$expectedPid -and
  $rectAvailable -and $windowWidth -ge 400 -and $windowHeight -ge 300
if ($process -eq $null -or @("Weixin", "WeChat") -notcontains $process.ProcessName -or -not $windowStillOwned) {
  @{ ok = $false; reason = "real_send_session_changed"; rule_id = (Write-XiaoxiFailure "wx2-r021" "real_send_session_changed"); expectedHWnd = [int64]$expectedHWnd; expectedPid = [int]$expectedPid; processName = [string]$process.ProcessName; windowExists = $expectedWindowExists; windowVisible = $expectedWindowVisible; windowThreadId = $expectedWindowThreadId; observedWindowPid = $observedWindowPid } | ConvertTo-Json -Compress
  exit
}
$focused = [Win32WechatConversationObservation]::GetForegroundWindow() -eq $expectedHWnd
if (-not $focused) {
  @{ ok = $false; reason = "wechat_window_not_foreground"; safety_diagnostics = (Get-XiaoxiForegroundEvidence $process.Id); rule_id = (Write-XiaoxiFailure "wx2-r022" "wechat_window_not_foreground"); pid = $process.Id; hWnd = [int64]$expectedHWnd } | ConvertTo-Json -Compress
  exit
}
$windowRect = [pscustomobject]@{
  Left = [double]$nativeRect.Left
  Top = [double]$nativeRect.Top
  Right = [double]$nativeRect.Right
  Bottom = [double]$nativeRect.Bottom
  Width = [double]$windowWidth
  Height = [double]$windowHeight
}
$root = $null
try { $root = [System.Windows.Automation.AutomationElement]::FromHandle($expectedHWnd) } catch {}
$privateHeader = Get-XiaoxiChatHeader $root $expectedConversation
if ($privateHeader -in @("group", "mismatch")) {
  @{ ok = $false; reason = "atomic_conversation_changed"; title = "" } | ConvertTo-Json -Compress
  exit
}
function Get-ObservedElementText([System.Windows.Automation.AutomationElement]$element) {
  try {
    $name = [string]$element.Current.Name
    if (-not [string]::IsNullOrWhiteSpace($name)) { return $name.Trim() }
    $pattern = $element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($pattern -and -not [string]::IsNullOrWhiteSpace($pattern.Current.Value)) { return ([string]$pattern.Current.Value).Trim() }
  } catch {}
  return ""
}
# Exclude the session-list preview from the conversation identity token. Typing a
# draft updates that preview even though the active conversation has not changed.
$headerLeft = $windowRect.Left + ($windowRect.Width * 0.36)
$titleVisible = $privateHeader -eq "match"
try {
  if ($root -eq $null) { throw "uia_root_unavailable" }
  if (-not $titleVisible) { $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) }
  for ($index = 0; -not $titleVisible -and $index -lt $all.Count; $index++) {
    $element = $all.Item($index)
    if ((Get-ObservedElementText $element) -cne $expectedConversation) { continue }
    try { $rect = $element.Current.BoundingRectangle } catch { continue }
    if (-not $element.Current.IsOffscreen -and $rect.Left -ge $headerLeft -and $rect.Top -ge ($windowRect.Top + 25) -and $rect.Top -le ($windowRect.Top + 125)) {
      $titleVisible = $true
      break
    }
  }
} catch {}
$titleToken = ""
if ($titleVisible) {
  try {
    $titleSha = [System.Security.Cryptography.SHA256]::Create()
    $titleHash = -join ($titleSha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($expectedConversation)) | ForEach-Object { $_.ToString("x2") })
    $titleSha.Dispose()
    $titleToken = "conversation:v2:$($process.Id):$([int64]$expectedHWnd):title:$titleHash"
  } catch { $titleToken = "" }
}
$visualHash = ""
try {
  $captureLeft = [int]$headerLeft
  $headerDpi = [Win32WechatConversationObservation]::GetDpiForWindow($expectedHWnd)
  if ($headerDpi -le 0) { $headerDpi = 96 }
  $captureTop = [int]($windowRect.Top + ${WECHAT_HEADER_CAPTURE.top} * $headerDpi / 96.0)
  $captureBottom = [int][Math]::Min($windowRect.Bottom - 1, $windowRect.Top + ${WECHAT_HEADER_CAPTURE.bottom} * $headerDpi / 96.0)
${WECHAT_CHAT_EDGE_POWERSHELL}
  # Up to 78% of the window, or where WeChat's chat ends if its 搜一搜 side panel is open (wechat_chat_edge.cjs).
  $captureRight = [XiaoxiChatEdge]::Right($expectedHWnd, [uint32]$process.Id, [int]($windowRect.Left + ($windowRect.Width * 0.78)), [int](($captureTop + $captureBottom) / 2), $captureLeft + 120)
${HEADER_BAND_POWERSHELL}
  if ([string]$verificationMode -ceq "vision_title") {
    $band = Get-XiaoxiHeaderBand $windowRect ([double]$headerDpi)
    if ($band -eq $null) { $captureRight = $captureLeft } else {
      $captureLeft = $band.left; $captureTop = $band.top; $captureBottom = $band.bottom
      $captureRight = [XiaoxiChatEdge]::Right($expectedHWnd, [uint32]$process.Id, $band.right, [int](($band.top + $band.bottom) / 2), $band.left + 120)
    }
  }
  $captureWidth = $captureRight - $captureLeft
  $captureHeight = $captureBottom - $captureTop
  if ($captureWidth -ge 120 -and $captureHeight -ge 40) {
    $bitmap = New-Object System.Drawing.Bitmap($captureWidth, $captureHeight)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
${WECHAT_SCREEN_PIXELS_POWERSHELL}
    if (-not [XiaoxiScreenPixels]::Copy($bitmap, $captureLeft, $captureTop)) { throw "screen_copy_failed" }
    $stream = New-Object System.IO.MemoryStream
    $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $visualHash = -join ($sha.ComputeHash($stream.ToArray()) | ForEach-Object { $_.ToString("x2") })
    $sha.Dispose()
    $stream.Dispose()
    $graphics.Dispose()
    $bitmap.Dispose()
  }
} catch { $visualHash = "" }
$titleOcrVerified = -not $titleVisible -and $verificationMode -eq "conversation_title" -and (Test-WechatHeaderTitle $windowRect $headerDpi $expectedConversation)
$visualFallback = -not $titleVisible -and (@("exact_wechat_id_search", "vision_title") -contains $verificationMode -or $titleOcrVerified)
$visualToken = $(if ([string]::IsNullOrWhiteSpace($visualHash)) { "" } else { "conversation:v2:$($process.Id):$([int64]$expectedHWnd):visual:$visualHash" })
$verified = (-not [string]::IsNullOrWhiteSpace($titleToken)) -or ($visualFallback -and -not [string]::IsNullOrWhiteSpace($visualToken))
$windowText = New-Object System.Text.StringBuilder 512
[void][Win32WechatConversationObservation]::GetWindowText($expectedHWnd, $windowText, $windowText.Capacity)
@{
  ok = $verified
  reason = $(if ($verified) { "" } elseif ([string]::IsNullOrWhiteSpace($visualHash)) { "conversation_visual_token_unavailable" } else { "atomic_conversation_changed" })
  title = $(if ($titleVisible -or $titleOcrVerified) { $expectedConversation } else { "" })
  windowTitle = $windowText.ToString().Trim()
  processName = $process.ProcessName
  pid = $process.Id
  hWnd = [int64]$expectedHWnd
  verificationMode = $verificationMode
  conversationTitleMode = $(if ($titleVisible) { "uia_header" } else { "visual_header" })
  conversationToken = $(if ($titleVisible) { $titleToken } else { $visualToken })
  titleComparison = $(if ($verified -or $titleVisible) { $null } else { @{ header = $script:headerTitleEvidence } })
} | ConvertTo-Json -Compress -Depth 5
`;

function observationEnvironment(expectedTitle, context = {}) {
  return {
    XIAOXI_EXPECTED_PID: String(context.expectedPid ?? context.pid ?? ""),
    XIAOXI_EXPECTED_HWND: String(context.expectedHWnd ?? context.hWnd ?? ""),
    XIAOXI_EXPECTED_CONVERSATION: String(expectedTitle ?? ""),
    XIAOXI_EXPECTED_CONVERSATION_MODE: String(context.verificationMode ?? "conversation_title"),
    XIAOXI_HEADER_BAND: headerBandEnvironment(context.titleBand),
    XIAOXI_TITLE_NEAR_NAMES: titleNearNamesEnvironment(context.titleNearNames)
  };
}

function observeWechatConversation(expectedTitle, context = {}) {
  if (!String(expectedTitle ?? "").trim()) return { ok: false, reason: "conversation_observation_context_missing" };
  return runPowerShell(OBSERVE_CONVERSATION_SCRIPT, observationEnvironment(expectedTitle, context), { ensure: false });
}

function observeWechatConversationAsync(expectedTitle, context = {}) {
  if (!String(expectedTitle ?? "").trim()) return Promise.resolve({ ok: false, reason: "conversation_observation_context_missing" });
  return runPowerShellAsync(OBSERVE_CONVERSATION_SCRIPT, observationEnvironment(expectedTitle, context), { ensure: false, hosted: true });
}

const SEND_RESULTS = new Set(["not_attempted", "sent_verified", "outcome_unknown"]);

function normalizeAtomicSendResult(result) {
  const raw = result && typeof result === "object" ? result : { ok: false, reason: "atomic_send_result_invalid" };
  if (SEND_RESULTS.has(raw.sendResult)) return raw;
  if (raw.sendAttempted === false) return { ...raw, sendResult: "not_attempted" };
  return { ...raw, sendResult: "outcome_unknown" };
}

function sendMessageEnvironment(context = {}) {
  return {
    XIAOXI_EXPECTED_PID: String(context.pid ?? ""),
    XIAOXI_EXPECTED_HWND: String(context.hWnd ?? ""),
    XIAOXI_EXPECTED_CONVERSATION: String(context.expectedConversation ?? ""),
    XIAOXI_EXPECTED_CONVERSATION_MODE: String(context.expectedConversationMode ?? "conversation_title"),
    XIAOXI_HEADER_BAND: headerBandEnvironment(context.titleBand),
    XIAOXI_EXPECTED_CONVERSATION_TOKEN: String(context.expectedConversationToken ?? ""),
    XIAOXI_EXPECTED_MESSAGE: String(context.expectedMessage ?? ""),
    XIAOXI_EXPECTED_INCOMING_MESSAGE: String(context.expectedIncomingMessage ?? ""),
    XIAOXI_EXPECTED_INCOMING_RUNTIME_ID: String(context.expectedIncomingRuntimeId ?? ""),
    XIAOXI_INPUT_X_RATIO: String(context.inputPoint?.xRatio ?? ""),
    XIAOXI_INPUT_Y_RATIO: String(context.inputPoint?.yRatio ?? ""),
    XIAOXI_TITLE_NEAR_NAMES: titleNearNamesEnvironment(context.titleNearNames)
  };
}

function clickWechatSendButton(_sendKey = "{ENTER}", context = {}) {
  return normalizeAtomicSendResult(runPowerShell(SEND_MESSAGE_SCRIPT, sendMessageEnvironment(context), { ensure: false }));
}

async function clickWechatSendButtonAsync(_sendKey = "{ENTER}", context = {}) {
  const env = sendMessageEnvironment(context);
  if (!context.signal) return normalizeAtomicSendResult(await runPowerShellAsync(SEND_MESSAGE_SCRIPT, env, { ensure: false }));
  const stopped = (reason) => normalizeAtomicSendResult({ ok: false, reason, sendAttempted: false });
  if (context.signal.aborted) return stopped("workflow_paused");
  let permit;
  try { permit = createClickPermit(context.baseDir, context.signal); }
  catch { return stopped("prepared_task_persist_failed"); }
  try {
    env.XIAOXI_CLICK_PERMIT = permit.file;
    const result = await runPowerShellAsync(SEND_MESSAGE_SCRIPT, env, { ensure: false });
    return permit.signal.aborted && result?.sendAttempted !== true ? stopped("workflow_paused") : normalizeAtomicSendResult(result);
  } finally { permit.close(); }
}

const DETECT_ACTIVE_ACCOUNT_SCRIPT = `
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$expectedPid = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_PID")
$expectedAccountId = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_ACCOUNT_ID")
$wechatRoot = [Environment]::GetEnvironmentVariable("XIAOXI_WECHAT_ROOT")
if ([string]::IsNullOrWhiteSpace($expectedPid)) {
  @{ ok = $false; reason = "wechat_pid_missing"; rule_id = (Write-XiaoxiFailure "wx2-r023" "wechat_pid_missing") } | ConvertTo-Json -Compress
  exit
}
$process = Get-Process -Id ([int]$expectedPid) -ErrorAction SilentlyContinue
if ($process -eq $null -or @("Weixin", "WeChat") -notcontains $process.ProcessName) {
  @{ ok = $false; reason = "personal_wechat_process_missing"; rule_id = (Write-XiaoxiFailure "wx2-r024" "personal_wechat_process_missing") } | ConvertTo-Json -Compress
  exit
}
$exePath = $process.Path
if ([string]::IsNullOrWhiteSpace($exePath)) {
  try { $exePath = (Get-CimInstance Win32_Process -Filter "ProcessId = $expectedPid").ExecutablePath } catch {}
}
if ([string]::IsNullOrWhiteSpace($exePath)) {
  @{ ok = $false; reason = "wechat_executable_path_missing"; rule_id = (Write-XiaoxiFailure "wx2-r025" "wechat_executable_path_missing") } | ConvertTo-Json -Compress
  exit
}
$exeDir = Split-Path $exePath -Parent
$installRoot = Split-Path $exeDir -Parent
$roots = if (-not [string]::IsNullOrWhiteSpace($wechatRoot)) {
  @($wechatRoot)
} else {
  @(
    (Join-Path $installRoot "xwechat_files"),
    (Join-Path $exeDir "xwechat_files")
  ) | Select-Object -Unique
}
$accounts = @()
foreach ($root in $roots) {
  if (Test-Path -LiteralPath $root -PathType Container) {
    # A custom WeChat ID account's folder has no "wxid_" prefix and was never found here, so every
    # send would stop with wechat_account_directory_missing. Only the synced account itself is added:
    # counting every "<name>_<4 hex>" folder would let an old custom-ID folder or a backup copy make a
    # working wxid PC look ambiguous or switched. wxid folders are counted exactly as before.
    foreach ($account in (Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue | Where-Object {
      $_.Name -match "^wxid_[A-Za-z0-9_]+$" -or
      (-not [string]::IsNullOrWhiteSpace($expectedAccountId) -and $_.Name -eq $expectedAccountId) })) {
      $latestWal = Get-ChildItem -LiteralPath (Join-Path $account.FullName "db_storage") -Recurse -File -Filter "*.db-wal" -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTimeUtc -Descending |
        Select-Object -First 1
      $accounts += [pscustomobject]@{
        account = $account
        activityPath = $(if ($latestWal) { $latestWal.FullName } else { $account.FullName })
        activityTimeUtc = $(if ($latestWal) { $latestWal.LastWriteTimeUtc } else { $account.LastWriteTimeUtc })
        hasWal = ($latestWal -ne $null)
      }
    }
  }
}
$uniqueAccounts = @($accounts | Group-Object { $_.account.Name } | ForEach-Object { $_.Group | Sort-Object activityTimeUtc -Descending | Select-Object -First 1 })
$newestAccount = $uniqueAccounts | Sort-Object activityTimeUtc -Descending | Select-Object -First 1
if (-not [string]::IsNullOrWhiteSpace($expectedAccountId)) {
  $uniqueAccounts = @($uniqueAccounts | Where-Object { $_.account.Name -eq $expectedAccountId })
  # Every account that ever logged in keeps its folder, so the folder alone
  # does not prove who is logged in now. The logged-in account is the one
  # whose database was written last; another account newer than the
  # expected one means WeChat was switched. A folder time is not a login
  # signal, so decide only when both sides have database write times.
  if ($uniqueAccounts.Count -eq 1 -and $newestAccount -ne $null -and $newestAccount.account.Name -ne $expectedAccountId -and
    $uniqueAccounts[0].hasWal -and $newestAccount.hasWal -and
    ($newestAccount.activityTimeUtc - $uniqueAccounts[0].activityTimeUtc).TotalSeconds -gt 5) {
    @{ ok = $false; reason = "wechat_account_changed"; rule_id = (Write-XiaoxiFailure "wx2-r034" "wechat_account_changed") } | ConvertTo-Json -Compress
    exit
  }
}
if ($uniqueAccounts.Count -eq 0) {
  @{ ok = $false; reason = "wechat_account_directory_missing"; rule_id = (Write-XiaoxiFailure "wx2-r026" "wechat_account_directory_missing") } | ConvertTo-Json -Compress
  exit
}
if ($uniqueAccounts.Count -ne 1) {
  @{ ok = $false; reason = "wechat_account_ambiguous"; rule_id = (Write-XiaoxiFailure "wx2-r027" "wechat_account_ambiguous"); accountCount = $uniqueAccounts.Count } | ConvertTo-Json -Compress
  exit
}
$active = $uniqueAccounts[0]
@{
  ok = $true
  accountId = $active.account.Name
  accountPath = $active.account.FullName
  activityPath = $active.activityPath
  lastActivityTimeUtc = $active.activityTimeUtc.ToString("o")
} | ConvertTo-Json -Compress
`;

function detectActiveWechatAccount(context = {}) {
  if (!context.pid) return { ok: false, reason: "wechat_pid_missing" };
  return runPowerShell(DETECT_ACTIVE_ACCOUNT_SCRIPT, {
    XIAOXI_EXPECTED_PID: String(context.pid),
    XIAOXI_EXPECTED_ACCOUNT_ID: String(context.expectedAccountId ?? ""),
    XIAOXI_WECHAT_ROOT: String(context.wechatRoot ?? "")
  }, { ensure: false });
}

function detectActiveWechatAccountAsync(context = {}) {
  if (!context.pid) return Promise.resolve({ ok: false, reason: "wechat_pid_missing" });
  return runPowerShellAsync(DETECT_ACTIVE_ACCOUNT_SCRIPT, {
    XIAOXI_EXPECTED_PID: String(context.pid),
    XIAOXI_EXPECTED_ACCOUNT_ID: String(context.expectedAccountId ?? ""),
    XIAOXI_WECHAT_ROOT: String(context.wechatRoot ?? "")
  }, { ensure: false, hosted: true });
}

// For callers without a verified window (auto reply, Moments): any running
// WeChat process locates the install whose account folders are compared.
const FIND_WECHAT_PROCESS_SCRIPT = `
$running = Get-Process -Name Weixin, WeChat -ErrorAction SilentlyContinue | Select-Object -First 1
if ($running -ne $null) { [Environment]::SetEnvironmentVariable("XIAOXI_EXPECTED_PID", [string]$running.Id) }
`;

function verifyLoggedInWechatAccountAsync(expectedAccountId, wechatRoot = "", timeout) {
  if (!String(expectedAccountId ?? "").trim()) return Promise.resolve({ ok: false, reason: "wechat_account_identity_missing" });
  return runPowerShellAsync(`${FIND_WECHAT_PROCESS_SCRIPT}\n${DETECT_ACTIVE_ACCOUNT_SCRIPT}`, {
    XIAOXI_EXPECTED_ACCOUNT_ID: String(expectedAccountId).trim(),
    XIAOXI_WECHAT_ROOT: String(wechatRoot ?? "")
  }, { ensure: false, hosted: true, timeout });
}

function verifyWechatCurrentConversation(expectedTitle, context = {}) {
  const expectedWindow = { pid: context.expectedPid, hWnd: context.expectedHWnd, titleNearNames: context.titleNearNames };
  // A chat proven when it was opened (exact 微信号 search, AI title check) keeps its mode: only its header must stay the same.
  const verificationMode = context.allowExactSearchFallback !== true ? "conversation_title"
    : context.provenMode === "vision_title" ? "vision_title" : "exact_wechat_id_search";
  const observation = observeWechatConversation(expectedTitle, { ...expectedWindow, verificationMode, titleBand: context.titleBand });
  if (!observation.ok || !String(observation.conversationToken ?? "").trim()) return observation;
  const result = {
    ...observation,
    ok: true,
    title: observation.title || String(expectedTitle),
    // True only when this observation itself read the expected title (UIA or header OCR).
    titleVerified: Boolean(String(observation.title ?? "").trim()),
    verificationMode
  };
  const account = detectActiveWechatAccount({
    pid: result.pid,
    expectedAccountId: context.expectedAccountId,
    wechatRoot: context.wechatRoot
  });
  return {
    ...result,
    accountId: account.ok ? String(account.accountId ?? "") : "",
    accountVerified: account.ok === true,
    accountBindingMode: account.ok ? "storage_inferred" : "",
    accountReason: account.ok ? "" : String(account.reason ?? "wechat_account_not_verified")
  };
}

async function verifyWechatCurrentConversationAsync(expectedTitle, context = {}) {
  const expectedWindow = { pid: context.expectedPid, hWnd: context.expectedHWnd, titleNearNames: context.titleNearNames };
  // A chat proven when it was opened (exact 微信号 search, AI title check) keeps its mode: only its header must stay the same.
  const verificationMode = context.allowExactSearchFallback !== true ? "conversation_title"
    : context.provenMode === "vision_title" ? "vision_title" : "exact_wechat_id_search";
  const observation = await observeWechatConversationAsync(expectedTitle, { ...expectedWindow, verificationMode, titleBand: context.titleBand });
  if (!observation.ok || !String(observation.conversationToken ?? "").trim()) return observation;
  const result = {
    ...observation,
    ok: true,
    title: observation.title || String(expectedTitle),
    // True only when this observation itself read the expected title (UIA or header OCR).
    titleVerified: Boolean(String(observation.title ?? "").trim()),
    verificationMode
  };
  const account = await detectActiveWechatAccountAsync({
    pid: result.pid,
    expectedAccountId: context.expectedAccountId,
    wechatRoot: context.wechatRoot
  });
  return {
    ...result,
    accountId: account.ok ? String(account.accountId ?? "") : "",
    accountVerified: account.ok === true,
    accountBindingMode: account.ok ? "storage_inferred" : "",
    accountReason: account.ok ? "" : String(account.reason ?? "wechat_account_not_verified")
  };
}

const MESSAGE_BUBBLE_PROOF_SCRIPT = `
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName System.Windows.Forms
${WECHAT_CLIPBOARD_POWERSHELL}
${CLIPBOARD_TEXT_RETRY_POWERSHELL}
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Win32WechatMessageProof {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT point);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extraInfo);
}
"@
$message = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_MESSAGE")
$phase = [Environment]::GetEnvironmentVariable("XIAOXI_VERIFY_PHASE")
$expectedPid = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_PID")
$expectedHandle = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_HWND")
$inputXText = [Environment]::GetEnvironmentVariable("XIAOXI_INPUT_X_RATIO")
$inputYText = [Environment]::GetEnvironmentVariable("XIAOXI_INPUT_Y_RATIO")
$beforeJson = [Environment]::GetEnvironmentVariable("XIAOXI_BEFORE_SNAPSHOT")
function Normalize-WechatProofText([string]$value) {
  $normalized = ([string]$value).Replace([Environment]::NewLine, [string][char]10)
  $normalized = $normalized.Replace([string][char]13, [string][char]10)
  return $normalized.TrimEnd([char[]]@([char]0xFFFC))
}
$normalizedMessage = Normalize-WechatProofText $message
if ([string]::IsNullOrWhiteSpace($message) -or [string]::IsNullOrWhiteSpace($expectedPid) -or [string]::IsNullOrWhiteSpace($expectedHandle)) {
  @{ ok = $false; reason = "window_or_message_missing"; rule_id = (Write-XiaoxiFailure "wx2-r028" "window_or_message_missing") } | ConvertTo-Json -Compress
  exit
}
$expectedHWnd = [IntPtr][int64]$expectedHandle
[uint32]$observedWindowPid = 0
$windowExists = [Win32WechatMessageProof]::IsWindow($expectedHWnd)
$windowVisible = [Win32WechatMessageProof]::IsWindowVisible($expectedHWnd)
$windowThreadId = [Win32WechatMessageProof]::GetWindowThreadProcessId($expectedHWnd, [ref]$observedWindowPid)
$nativeRect = New-Object Win32WechatMessageProof+RECT
$rectAvailable = [Win32WechatMessageProof]::GetWindowRect($expectedHWnd, [ref]$nativeRect)
$windowWidth = $nativeRect.Right - $nativeRect.Left
$windowHeight = $nativeRect.Bottom - $nativeRect.Top
$process = Get-Process -Id $observedWindowPid -ErrorAction SilentlyContinue
if (-not $windowExists -or -not $windowVisible -or $windowThreadId -eq 0 -or [string]$observedWindowPid -ne $expectedPid -or $process -eq $null -or @("Weixin", "WeChat") -notcontains $process.ProcessName -or -not $rectAvailable -or $windowWidth -lt 400 -or $windowHeight -lt 300) {
  @{ ok = $false; reason = "real_send_session_changed"; rule_id = (Write-XiaoxiFailure "wx2-r029" "real_send_session_changed") } | ConvertTo-Json -Compress
  exit
}
$root = $null
try { $root = [System.Windows.Automation.AutomationElement]::FromHandle($expectedHWnd) } catch {}
Start-Sleep -Milliseconds 350
$windowRect = [pscustomobject]@{
  Left = [double]$nativeRect.Left
  Top = [double]$nativeRect.Top
  Right = [double]$nativeRect.Right
  Bottom = [double]$nativeRect.Bottom
  Width = [double]$windowWidth
  Height = [double]$windowHeight
}
$chatLeft = $windowRect.Left + ($windowWidth * 0.25)
$chatTop = $windowRect.Top + 45
$chatBottom = $windowRect.Bottom - 125
$outgoingEdge = $windowRect.Left + ($windowWidth * 0.80)
$inputXRatio = 0.65
$inputYRatio = 0.0
$inputPointAvailable = [double]::TryParse($inputXText, [ref]$inputXRatio) -and [double]::TryParse($inputYText, [ref]$inputYRatio) -and $inputXRatio -gt 0 -and $inputXRatio -lt 1 -and $inputYRatio -gt 0 -and $inputYRatio -lt 1

function Read-InputDraft {
  $sameWindow = [Win32WechatMessageProof]::GetForegroundWindow().ToInt64() -eq [int64]$expectedHandle
  function ConvertTo-InputReadDiagnosticToken([object]$value) {
    $token = [regex]::Replace([string]$value, "[^A-Za-z0-9_.:-]", "_").Trim("_")
    if ($token.Length -gt 120) { return $token.Substring(0, 120) }
    return $token
  }
  function New-InputDraftFailure([string]$reason, [string]$stage, [bool]$sameWindow) {
    $rule = Write-XiaoxiFailure ('draft-read.' + $stage) $reason
    return @{
      ok = $false
      reason = $reason
      sameWindow = $sameWindow
      isEmpty = $false
      text = ""
      proofDiagnostics = (Get-XiaoxiForegroundEvidence $expectedPid) + @{
        rule_id = $rule
        input_read_ok = $false
        input_read_reason = ("{0}:{1}" -f $reason, $stage)
        clipboard_write_attempts = $script:inputClipboardWriteAttempts
        same_window = $sameWindow
        input_empty = $false
      }
    }
  }
  if (-not $sameWindow) { return New-InputDraftFailure "wechat_window_not_foreground" "preflight" $false }
  $oldPoint = New-Object Win32WechatMessageProof+POINT
  [void][Win32WechatMessageProof]::GetCursorPos([ref]$oldPoint)
  $oldClipboard = $null
  try {
    $oldClipboard = Get-WechatClipboardSnapshot
  } catch {
    $reason = $(if ($_.Exception.Message -eq "wechat_clipboard_restore_unsupported") { "wechat_clipboard_restore_unsupported" } else { "wechat_clipboard_read_failed" })
    return New-InputDraftFailure $reason "clipboard_snapshot" $true
  }
  $clipboardOwned = $false
  $inputReadStage = "target_lookup"
  $result = @{ ok = $false; reason = "input_draft_read_failed"; rule_id = "wx2-r030"; sameWindow = $true; isEmpty = $false; text = "" }
  try {
    $x = [int]($windowRect.Left + ($windowWidth * $(if ($inputPointAvailable) { $inputXRatio } else { 0.65 })))
    $y = $(if ($inputPointAvailable) { [int]($windowRect.Top + ($windowHeight * $inputYRatio)) } else { [int]($windowRect.Bottom - 105) })
    $targetPoint = New-Object Win32WechatMessageProof+POINT
    $targetPoint.X = $x
    $targetPoint.Y = $y
    $targetWindow = [Win32WechatMessageProof]::WindowFromPoint($targetPoint)
    [uint32]$targetPid = 0
    $targetThread = $(if ($targetWindow -ne [IntPtr]::Zero) { [Win32WechatMessageProof]::GetWindowThreadProcessId($targetWindow, [ref]$targetPid) } else { 0 })
    if ($targetThread -eq 0 -or [int]$targetPid -ne [int]$expectedPid -or
        [Win32WechatMessageProof]::GetAncestor($targetWindow, 2) -ne $expectedHWnd -or
        [Win32WechatMessageProof]::GetForegroundWindow() -ne $expectedHWnd) {
      return New-InputDraftFailure "input_draft_target_not_owned" "target_lookup" $false
    }
    $inputReadStage = "cursor_move"
    [void][Win32WechatMessageProof]::SetCursorPos($x, $y)
    $cursorPoint = New-Object Win32WechatMessageProof+POINT
    $cursorVerified = [Win32WechatMessageProof]::GetCursorPos([ref]$cursorPoint) -and
      [Math]::Abs($cursorPoint.X - $x) -le 1 -and [Math]::Abs($cursorPoint.Y - $y) -le 1
    $cursorWindow = $(if ($cursorVerified) { [Win32WechatMessageProof]::WindowFromPoint($cursorPoint) } else { [IntPtr]::Zero })
    [uint32]$cursorPid = 0
    $cursorThread = $(if ($cursorWindow -ne [IntPtr]::Zero) { [Win32WechatMessageProof]::GetWindowThreadProcessId($cursorWindow, [ref]$cursorPid) } else { 0 })
    if (-not $cursorVerified -or $cursorThread -eq 0 -or [int]$cursorPid -ne [int]$expectedPid -or
        [Win32WechatMessageProof]::GetAncestor($cursorWindow, 2) -ne $expectedHWnd -or
        [Win32WechatMessageProof]::GetForegroundWindow() -ne $expectedHWnd) {
      return New-InputDraftFailure "input_draft_target_not_owned" "cursor_move" $false
    }
    $inputReadStage = "input_click"
    [Win32WechatMessageProof]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 50
    [Win32WechatMessageProof]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 120
    if ([Win32WechatMessageProof]::GetForegroundWindow() -ne $expectedHWnd) {
      return New-InputDraftFailure "wechat_window_not_foreground" "input_click" $false
    }
    $inputReadStage = "clipboard_sentinel_write"
    $sentinel = "__XIAOXI_EMPTY_DRAFT_" + [Guid]::NewGuid().ToString("N")
    Set-XiaoxiClipboardTextWithRetry $sentinel
    $clipboardOwned = $true
    if ([Win32WechatMessageProof]::GetForegroundWindow() -ne $expectedHWnd) {
      return New-InputDraftFailure "wechat_window_not_foreground" "clipboard_sentinel_write" $false
    }
    $inputReadStage = "select_all"
    [System.Windows.Forms.SendKeys]::SendWait("^a")
    Start-Sleep -Milliseconds 50
    if ([Win32WechatMessageProof]::GetForegroundWindow() -ne $expectedHWnd) {
      return New-InputDraftFailure "wechat_window_not_foreground" "select_all" $false
    }
    $inputReadStage = "copy"
    [System.Windows.Forms.SendKeys]::SendWait("^c")
    Start-Sleep -Milliseconds 180
    if ([Win32WechatMessageProof]::GetForegroundWindow() -ne $expectedHWnd) {
      return New-InputDraftFailure "wechat_window_not_foreground" "copy" $false
    }
    $inputReadStage = "clipboard_read"
    $copied = [string](Get-Clipboard -Raw -ErrorAction Stop)
    $isEmpty = $copied -ceq $sentinel
    $result = @{ ok = $true; reason = ""; sameWindow = $true; isEmpty = $isEmpty; text = $(if ($isEmpty) { "" } else { $copied }) }
  } catch {
    $result = New-InputDraftFailure "input_draft_read_failed" $inputReadStage ([Win32WechatMessageProof]::GetForegroundWindow() -eq $expectedHWnd)
    $result.proofDiagnostics.input_read_exception_type = ConvertTo-InputReadDiagnosticToken $_.Exception.GetType().FullName
    $result.proofDiagnostics.input_read_exception_id = ConvertTo-InputReadDiagnosticToken $_.FullyQualifiedErrorId
    $result.proofDiagnostics.input_read_exception_hresult = ConvertTo-InputReadDiagnosticToken ("hresult_{0:X8}" -f $_.Exception.HResult)
    $result.proofDiagnostics.input_read_exception_category = ConvertTo-InputReadDiagnosticToken $_.CategoryInfo.Category
  } finally {
    if ([Win32WechatMessageProof]::GetForegroundWindow() -eq $expectedHWnd) {
      if ($clipboardOwned) { try { Restore-WechatClipboardSnapshot $oldClipboard } catch {} }
      [void][Win32WechatMessageProof]::SetCursorPos($oldPoint.X, $oldPoint.Y)
    }
  }
  return $result
}

function Get-ElementText([System.Windows.Automation.AutomationElement]$element) {
  $name = $element.Current.Name
  if (-not [string]::IsNullOrWhiteSpace($name)) { return [string]$name }
  try {
    $valuePattern = $element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($valuePattern -and -not [string]::IsNullOrWhiteSpace($valuePattern.Current.Value)) {
      return [string]$valuePattern.Current.Value
    }
  } catch {}
  return ""
}

function Get-ElementKey([System.Windows.Automation.AutomationElement]$element, $rect, [string]$text) {
  try {
    $runtimeId = $element.GetRuntimeId()
    if ($runtimeId -and $runtimeId.Count -gt 0) { return [string]($runtimeId -join ".") }
  } catch {}
  return [string]("rect:{0}:{1}:{2}:{3}:{4}" -f [int]$rect.Left, [int]$rect.Top, [int]$rect.Right, [int]$rect.Bottom, $text)
}

$candidates = New-Object System.Collections.Generic.List[object]
if ($root -ne $null) {
  try {
    $all = $root.FindAll(
      [System.Windows.Automation.TreeScope]::Descendants,
      [System.Windows.Automation.Condition]::TrueCondition
    )
    for ($index = 0; $index -lt $all.Count; $index++) {
      $element = $all.Item($index)
      $text = Get-ElementText $element
      if ([string]::IsNullOrWhiteSpace($text)) { continue }
      try { $rect = $element.Current.BoundingRectangle } catch { continue }
      if (
        $rect.Width -le 0 -or
        $rect.Height -le 0 -or
        $rect.Right -lt $chatLeft -or
        $rect.Top -lt $chatTop -or
        $rect.Bottom -gt $chatBottom
      ) { continue }
      $normalizedText = Normalize-WechatProofText $text
      $isExpectedText = $normalizedText -ceq $normalizedMessage
      if ($rect.Height -gt [Math]::Max(240, $windowHeight * 0.35) -and -not $isExpectedText) { continue }
      $key = Get-ElementKey $element $rect $text
      [void]$candidates.Add([pscustomobject]@{
        normalizedText = [string]$normalizedText
        key = [string]$key
        left = [double]$rect.Left
        top = [double]$rect.Top
        right = [double]$rect.Right
        bottom = [double]$rect.Bottom
        outgoing = ([double]$rect.Right -ge $outgoingEdge -and (($rect.Left + $rect.Right) / 2) -ge ($windowRect.Left + ($windowWidth * 0.55)))
      })
    }
  } catch {}
}
$exactCandidates = @($candidates | Where-Object { $_.normalizedText -ceq $normalizedMessage })
$outgoingExactBefore = @($exactCandidates | Where-Object { $_.outgoing })
$snapshot = @{
  runtimeIds = @($exactCandidates | ForEach-Object { $_.key } | Select-Object -Unique)
  exactCount = $outgoingExactBefore.Count
  capturedAtUtc = [DateTime]::UtcNow.ToString("o")
}
if ($phase -eq "before" -and [Environment]::GetEnvironmentVariable("XIAOXI_SKIP_DRAFT_READ") -eq "1") {
  # The send click reads the draft back itself right before clicking and refuses an inexact one;
  # the caller carries that proof forward, so the input box is not selected and copied here too.
  # Still fail closed before anything is prepared when WeChat is no longer in front.
  if ([Win32WechatMessageProof]::GetForegroundWindow() -ne $expectedHWnd) {
    @{ ok = $false; reason = "wechat_window_not_foreground"; proofDiagnostics = (Get-XiaoxiForegroundEvidence $expectedPid) + @{ input_read_ok = $false; input_read_reason = "draft_read_skipped_not_foreground"; same_window = $false } } | ConvertTo-Json -Compress -Depth 4
    exit
  }
  $snapshot.draftExact = $false
  @{ ok = $true; snapshot = $snapshot; draftRead = "skipped" } | ConvertTo-Json -Compress -Depth 5
  exit
}
if ($phase -eq "before") {
  $draftBefore = Read-InputDraft
  if (-not $draftBefore.ok) {
    @{
      ok = $false
      reason = $draftBefore.reason
      proofDiagnostics = @{
        input_read_ok = $false
        input_read_reason = [string]$draftBefore.proofDiagnostics.input_read_reason
        input_read_exception_type = [string]$draftBefore.proofDiagnostics.input_read_exception_type
        rule_id = [string]$draftBefore.proofDiagnostics.rule_id
        input_read_exception_id = [string]$draftBefore.proofDiagnostics.input_read_exception_id
        input_read_exception_hresult = [string]$draftBefore.proofDiagnostics.input_read_exception_hresult
        input_read_exception_category = [string]$draftBefore.proofDiagnostics.input_read_exception_category
        clipboard_write_attempts = [int]$draftBefore.proofDiagnostics.clipboard_write_attempts
        same_window = ($draftBefore.sameWindow -eq $true)
        input_empty = ($draftBefore.isEmpty -eq $true)
        candidate_count = $candidates.Count
        outgoing_exact_count = $outgoingExactBefore.Count
      }
    } | ConvertTo-Json -Compress -Depth 4
    exit
  }
  $snapshot.draftExact = $draftBefore.ok -and -not $draftBefore.isEmpty -and (Normalize-WechatProofText $draftBefore.text) -ceq $normalizedMessage
  @{
    ok = $true
    snapshot = $snapshot
  } | ConvertTo-Json -Compress -Depth 5
  exit
}
if ($phase -ne "after") {
  @{ ok = $false; reason = "message_verify_phase_invalid"; rule_id = (Write-XiaoxiFailure "wx2-r031" "message_verify_phase_invalid") } | ConvertTo-Json -Compress
  exit
}
$beforeKeys = @()
$beforeExactCount = 0
try {
  if (-not [string]::IsNullOrWhiteSpace($beforeJson)) {
    $beforeSnapshot = $beforeJson | ConvertFrom-Json
    $beforeKeys = @($beforeSnapshot.runtimeIds)
    $beforeExactCount = [int]$beforeSnapshot.exactCount
  }
} catch {
  @{ ok = $false; reason = "message_snapshot_invalid"; rule_id = (Write-XiaoxiFailure "wx2-r032" "message_snapshot_invalid") } | ConvertTo-Json -Compress
  exit
}
$outgoingExact = @($exactCandidates | Where-Object { $_.outgoing })
$newOutgoingExact = @($outgoingExact | Where-Object { $beforeKeys -notcontains $_.key })
$selected = $newOutgoingExact | Sort-Object bottom -Descending | Select-Object -First 1
if ($selected -eq $null) {
  $selected = $outgoingExact | Sort-Object bottom -Descending | Select-Object -First 1
}
$latestOutgoing = $candidates | Where-Object { $_.outgoing } | Sort-Object bottom -Descending | Select-Object -First 1
$exactMatch = $selected -ne $null -and $selected.normalizedText -ceq $normalizedMessage
$outgoing = $selected -ne $null -and $selected.outgoing -eq $true
$countIncreased = $outgoingExact.Count -gt $beforeExactCount
$isNew = $selected -ne $null -and $beforeKeys -notcontains $selected.key -and $countIncreased
$isLatest = $selected -ne $null -and $latestOutgoing -ne $null -and $selected.bottom -ge ($latestOutgoing.bottom - 2)
$bubbleVerified = $exactMatch -and $outgoing -and $isLatest -and $isNew
$draftAfter = @{ ok = $false; reason = "draft_read_not_needed"; rule_id = "wx2-r033"; sameWindow = ([Win32WechatMessageProof]::GetForegroundWindow() -eq $expectedHWnd); isEmpty = $false; text = "" }
if (-not $bubbleVerified -and $beforeSnapshot.draftExact -eq $true) {
  $draftAfter = Read-InputDraft
}
$draftConsumed = $beforeSnapshot.draftExact -eq $true -and $draftAfter.ok -and $draftAfter.sameWindow -and $draftAfter.isEmpty
$verificationMode = $(if ($exactMatch -and $outgoing -and $isLatest -and $isNew) { "message_bubble" } elseif ($draftConsumed) { "draft_consumed" } else { "" })
$verificationReason = $(
  if ($bubbleVerified -or $draftConsumed) { "" }
  elseif ($draftAfter.reason -and $draftAfter.reason -ne "draft_read_not_needed") { [string]$draftAfter.reason }
  elseif ($selected -eq $null) { "message_bubble_not_found" }
  else { "message_bubble_not_new_latest_exact" }
)
$windowText = New-Object System.Text.StringBuilder 512
[void][Win32WechatMessageProof]::GetWindowText($expectedHWnd, $windowText, $windowText.Capacity)
@{
  ok = (($selected -ne $null) -or $draftConsumed)
  reason = $verificationReason
  messageText = $(if ($selected -ne $null) { [string]$selected.normalizedText } else { "" })
  exactMatch = $exactMatch
  outgoing = $outgoing
  isLatest = $isLatest
  isNew = $isNew
  draftConsumed = $draftConsumed
  sameWindow = $draftAfter.sameWindow
  proofDiagnostics = @{
    before_exact = ($beforeSnapshot.draftExact -eq $true)
    input_read_ok = ($draftAfter.ok -eq $true)
    input_read_reason = [string]$draftAfter.reason
    input_read_exception_type = [string]$draftAfter.proofDiagnostics.input_read_exception_type
    rule_id = [string]$draftAfter.proofDiagnostics.rule_id
    input_read_exception_id = [string]$draftAfter.proofDiagnostics.input_read_exception_id
    input_read_exception_hresult = [string]$draftAfter.proofDiagnostics.input_read_exception_hresult
    input_read_exception_category = [string]$draftAfter.proofDiagnostics.input_read_exception_category
    clipboard_write_attempts = [int]$draftAfter.proofDiagnostics.clipboard_write_attempts
    input_empty = ($draftAfter.isEmpty -eq $true)
    candidate_count = $candidates.Count
    outgoing_exact_count = $outgoingExact.Count
    previous_exact_count = $beforeExactCount
    new_outgoing_exact_count = $newOutgoingExact.Count
  }
  verificationMode = $verificationMode
  title = $windowText.ToString().Trim()
  processName = $process.ProcessName
  pid = $process.Id
  hWnd = [int64]$expectedHWnd
} | ConvertTo-Json -Compress -Depth 4
`;

function verifyWechatMessageBubble(message, context = {}) {
  if (!String(message ?? "").trim()) return { ok: false, reason: "message_missing" };
  const phase = context.phase === "after" ? "after" : "before";
  return runPowerShell(MESSAGE_BUBBLE_PROOF_SCRIPT, {
    XIAOXI_EXPECTED_MESSAGE: String(message),
    XIAOXI_EXPECTED_PID: String(context.pid ?? ""),
    XIAOXI_EXPECTED_HWND: String(context.hWnd ?? ""),
    XIAOXI_INPUT_X_RATIO: String(context.inputPoint?.xRatio ?? ""),
    XIAOXI_INPUT_Y_RATIO: String(context.inputPoint?.yRatio ?? ""),
    XIAOXI_VERIFY_PHASE: phase,
    XIAOXI_BEFORE_SNAPSHOT: JSON.stringify(context.beforeSnapshot ?? null),
    XIAOXI_SKIP_DRAFT_READ: context.skipDraftRead === true ? "1" : ""
  }, { ensure: false });
}

function verifyWechatMessageBubbleAsync(message, context = {}) {
  if (!String(message ?? "").trim()) return Promise.resolve({ ok: false, reason: "message_missing" });
  const phase = context.phase === "after" ? "after" : "before";
  return runPowerShellAsync(MESSAGE_BUBBLE_PROOF_SCRIPT, {
    XIAOXI_EXPECTED_MESSAGE: String(message),
    XIAOXI_EXPECTED_PID: String(context.pid ?? ""),
    XIAOXI_EXPECTED_HWND: String(context.hWnd ?? ""),
    XIAOXI_INPUT_X_RATIO: String(context.inputPoint?.xRatio ?? ""),
    XIAOXI_INPUT_Y_RATIO: String(context.inputPoint?.yRatio ?? ""),
    XIAOXI_VERIFY_PHASE: phase,
    XIAOXI_BEFORE_SNAPSHOT: JSON.stringify(context.beforeSnapshot ?? null),
    XIAOXI_SKIP_DRAFT_READ: context.skipDraftRead === true ? "1" : ""
  }, { ensure: false, hosted: true });
}

module.exports = {
  SEND_MESSAGE_SCRIPT,
  WECHAT_SEND_OBSERVATION_SCRIPT,
  WECHAT_SEND_BUTTON_OFFSETS,
  sendMessageEnvironment,
  clickWechatSendButton,
  clickWechatSendButtonAsync,
  detectActiveWechatAccount,
  normalizeAtomicSendResult,
  observeWechatConversation,
  observeWechatConversationAsync,
  verifyWechatCurrentConversation,
  verifyWechatCurrentConversationAsync,
  verifyLoggedInWechatAccountAsync,
  verifyWechatMessageBubble,
  verifyWechatMessageBubbleAsync
};
