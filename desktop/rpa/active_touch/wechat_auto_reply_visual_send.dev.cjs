const { MOMENTS_VISUAL_READONLY_POWERSHELL } = require("./moments_visual_probe.dev.cjs");
const { WECHAT_SESSION_LIST_EDGE_POWERSHELL } = require("./wechat_session_list_edge.cjs");
const { runPowerShellAsync } = require("./wechat_window_driver.cjs");
const { createHash } = require("node:crypto");
const { scrubInternalDetails } = require("../../src/shared/internal-diagnostics.cjs");
const { sanitizeVisualSendReceipt } = require("../../src/shared/visual-send-receipt.cjs");
const { WECHAT_RESPONSE_CS } = require("../../src/shared/wechat-preparation.cjs");

const WECHAT_VISUAL_AUTO_REPLY_POWERSHELL = String.raw`
$OutputEncoding = [Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Win32WechatVisualAutoReply {
${WECHAT_RESPONSE_CS}
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public UIntPtr extraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort virtualKey; public ushort scanCode; public uint flags; public uint time; public UIntPtr extraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUT {
    [FieldOffset(0)] public uint type;
    [FieldOffset(8)] public MOUSEINPUT mouseInput;
    [FieldOffset(8)] public KEYBDINPUT keyboardInput;
  }
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int command);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT point);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extraInfo);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  public static uint GetLastInputTick() {
    LASTINPUTINFO info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(info);
    if (Environment.GetEnvironmentVariable("XIAOXI_UNATTENDED_INPUT") == "1") return 1u; return GetLastInputInfo(ref info) ? info.dwTime : UInt32.MaxValue;
  }
  public static bool AtomicMouseClick(int screenX, int screenY) {
    int left = GetSystemMetrics(76), top = GetSystemMetrics(77);
    int width = GetSystemMetrics(78), height = GetSystemMetrics(79);
    if (width <= 1 || height <= 1 || screenX < left || screenY < top || screenX >= left + width || screenY >= top + height) return false;
    int dx = (int)Math.Round((screenX - left) * 65535.0 / (width - 1));
    int dy = (int)Math.Round((screenY - top) * 65535.0 / (height - 1));
    uint common = 0x0001u | 0x4000u | 0x8000u;
    INPUT[] inputs = new INPUT[2];
    inputs[0].type = 0;
    inputs[0].mouseInput = new MOUSEINPUT { dx = dx, dy = dy, mouseData = 0, dwFlags = common | 0x0002u, time = 0, extraInfo = UIntPtr.Zero };
    inputs[1].type = 0;
    inputs[1].mouseInput = new MOUSEINPUT { dx = dx, dy = dy, mouseData = 0, dwFlags = common | 0x0004u, time = 0, extraInfo = UIntPtr.Zero };
    return SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT))) == 2;
  }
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

${MOMENTS_VISUAL_READONLY_POWERSHELL}
${WECHAT_SESSION_LIST_EDGE_POWERSHELL}

$expectedPidText = [Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_PID")
$expectedHWndText = [Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_HWND")
$expectedConversation = [Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_CONVERSATION")
$expectedConversationEvidence = [Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_CONVERSATION_EVIDENCE")
$strictConversationMatch = [Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_EXACT_CONVERSATION_MATCH") -eq "1"
# WeChat's message records already confirmed who wrote this message (its title could not be read).
$senderConfirmedByRecords = [Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_SENDER_CONFIRMED") -eq "1"
# WeChat's message records show the message being answered is still the newest one in this chat.
$incomingConfirmedByRecords = [Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_INCOMING_CONFIRMED") -eq "1"
$recordedEarlierOutgoing = @()
try {
  $earlierOutgoingText = [Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_EARLIER_OUTGOING")
  if (-not [string]::IsNullOrWhiteSpace($earlierOutgoingText)) {
    $parsedEarlierOutgoing = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($earlierOutgoingText)))
    $recordedEarlierOutgoing = @($parsedEarlierOutgoing)
  }
} catch { $recordedEarlierOutgoing = @() }
$messageDriven = [Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_MESSAGE_DRIVEN") -eq "1"
try { $allowedConversationNames = @(([Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_ALLOWED_NAMES") | ConvertFrom-Json)) } catch { $allowedConversationNames = @() }
$expectedIncoming = [Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_INCOMING")
$expectedIncomingSignature = ([string][Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_INCOMING_SIGNATURE")).Trim().ToLowerInvariant()
$expectedReply = [Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_REPLY")
$phase = [Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_PHASE")
$expectedInputTickText = [Environment]::GetEnvironmentVariable("XIAOXI_VISUAL_SEND_EXPECTED_INPUT_TICK")
$script:VisualSendOcrFactor = 1.0
$script:VisualSendExpectedInputTick = [uint32]::MaxValue

function Write-VisualSendResult($value) {
  $value | ConvertTo-Json -Compress -Depth 8
  exit
}

function Normalize-VisualSendText([string]$value) {
  if ([string]::IsNullOrWhiteSpace($value)) { return "" }
  return [Text.RegularExpressions.Regex]::Replace(
    $value.Normalize([Text.NormalizationForm]::FormKC),
    "\s+",
    ""
  ).Trim()
}

function Get-VisualSendEditDistance([string]$left, [string]$right) {
  $left = Normalize-VisualSendText $left; $right = Normalize-VisualSendText $right
  $rows = $left.Length + 1; $columns = $right.Length + 1
  $matrix = New-Object int[] ($rows * $columns)
  for ($i = 0; $i -lt $rows; $i++) { $matrix[$i * $columns] = $i }
  for ($j = 0; $j -lt $columns; $j++) { $matrix[$j] = $j }
  for ($i = 1; $i -lt $rows; $i++) {
    for ($j = 1; $j -lt $columns; $j++) {
      $cost = if ($left[$i - 1] -ceq $right[$j - 1]) { 0 } else { 1 }
      $index = ($i * $columns) + $j
      $matrix[$index] = [Math]::Min(
        [Math]::Min($matrix[(($i - 1) * $columns) + $j] + 1, $matrix[($i * $columns) + $j - 1] + 1),
        $matrix[(($i - 1) * $columns) + $j - 1] + $cost
      )
    }
  }
  return $matrix[(($rows - 1) * $columns) + $columns - 1]
}

function Test-VisualSendConversationMatch([string]$expected, [string]$observed) {
  $expected = Normalize-VisualSendText $expected; $observed = Normalize-VisualSendText $observed
  if (-not $expected -or -not $observed) { return $false }
  if ($expected -ceq $observed) { return $true }
  $maximumLength = [Math]::Max($expected.Length, $observed.Length)
  if ([Math]::Min($expected.Length, $observed.Length) -lt 4 -or [Math]::Abs($expected.Length - $observed.Length) -gt 2) { return $false }
  if ($expected[0] -cne $observed[0] -or $expected.Substring($expected.Length - 2) -cne $observed.Substring($observed.Length - 2)) { return $false }
  $maximumDistance = [Math]::Max(1, [int][Math]::Floor($maximumLength * 0.34))
  return (Get-VisualSendEditDistance $expected $observed) -le $maximumDistance
}

$script:VisualSendAllowedNames = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
foreach ($name in @($allowedConversationNames) + @($expectedConversation)) {
  $normalizedName = Normalize-VisualSendText ([string]$name)
  if ($normalizedName) { [void]$script:VisualSendAllowedNames.Add($normalizedName) }
}
$expectedConversation = Normalize-VisualSendText $expectedConversation
$expectedConversationEvidence = Normalize-VisualSendText $(if ($expectedConversationEvidence) { $expectedConversationEvidence } else { $expectedConversation })

function Resolve-VisualSendAllowedConversation([string]$observed) {
  $observed = Normalize-VisualSendText $observed
  if (-not $observed) { return @{ ok = $false; ambiguous = $false; conversation = ""; observed = "" } }
  $exactMatches = @($script:VisualSendAllowedNames | Where-Object { [string]$_ -ceq $observed })
  if ($exactMatches.Count -eq 1) {
    return @{ ok = $true; ambiguous = $false; conversation = [string]$exactMatches[0]; observed = $observed; exact = $true }
  }
  if ($exactMatches.Count -gt 1) {
    return @{ ok = $false; ambiguous = $true; conversation = ""; observed = $observed; exact = $false }
  }
  if ($strictConversationMatch) {
    return @{ ok = $false; ambiguous = $false; conversation = ""; observed = $observed; exact = $false }
  }
  $fuzzyMatches = @($script:VisualSendAllowedNames | Where-Object {
    Test-VisualSendConversationMatch ([string]$_) $observed
  })
  if ($fuzzyMatches.Count -eq 1) {
    return @{ ok = $true; ambiguous = $false; conversation = [string]$fuzzyMatches[0]; observed = $observed; exact = $false }
  }
  return @{
    ok = $false
    ambiguous = $fuzzyMatches.Count -gt 1
    conversation = ""
    observed = $observed
    exact = $false
  }
}

function Test-VisualSendFrozenConversationEvidence([string]$observed) {
  if (-not $expectedConversationEvidence) { return $false }
  if ($strictConversationMatch) {
    return $expectedConversationEvidence -ceq (Normalize-VisualSendText $observed)
  }
  return Test-VisualSendConversationMatch $expectedConversationEvidence (Normalize-VisualSendText $observed)
}

function Normalize-VisualSendDraftText([string]$value) {
  $normalized = ([string]$value).Replace([Environment]::NewLine, [string][char]10)
  $normalized = $normalized.Replace([string][char]13, [string][char]10)
  return $normalized.TrimEnd([char[]]@([char]0xFFFC))
}

function Get-VisualSendSha256([string]$value) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $digest = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$value))
    return ([BitConverter]::ToString($digest).Replace("-", "").ToLowerInvariant())
  } finally {
    $sha.Dispose()
  }
}

function Get-VisualSendLock {
  if ($expectedPidText -notmatch '^[1-9][0-9]*$' -or $expectedHWndText -notmatch '^[1-9][0-9]*$' -or
    [string]::IsNullOrWhiteSpace($expectedConversation) -or [string]::IsNullOrWhiteSpace($expectedReply) -or
    ([string]::IsNullOrWhiteSpace($expectedIncoming) -and $expectedIncomingSignature -notmatch '^[a-f0-9]{64}$')) {
    return @{ ok = $false; reason = "visual_send_context_invalid" }
  }
  $expectedPid = [int]$expectedPidText
  $hWnd = [IntPtr][int64]$expectedHWndText
  if (-not [Win32WechatVisualAutoReply]::IsWindowVisible($hWnd) -or [Win32WechatVisualAutoReply]::IsIconic($hWnd)) {
    return @{ ok = $false; reason = "visual_send_window_not_visible" }
  }
  [uint32]$actualPid = 0
  [void][Win32WechatVisualAutoReply]::GetWindowThreadProcessId($hWnd, [ref]$actualPid)
  $process = Get-Process -Id $actualPid -ErrorAction SilentlyContinue
  if ($process -eq $null -or [int]$actualPid -ne $expectedPid -or
    @("Weixin", "WeChat") -notcontains $process.ProcessName) {
    return @{ ok = $false; reason = "visual_send_window_identity_mismatch" }
  }
  $rect = New-Object Win32WechatVisualAutoReply+RECT
  if (-not [Win32WechatVisualAutoReply]::GetWindowRect($hWnd, [ref]$rect) -or
    ($rect.Right - $rect.Left) -lt 500 -or ($rect.Bottom - $rect.Top) -lt 400) {
    return @{ ok = $false; reason = "visual_send_window_geometry_invalid" }
  }
  if ([Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $hWnd) {
    return @{ ok = $false; reason = "visual_send_window_not_foreground" }
  }
  return @{ ok = $true; pid = $expectedPid; hWnd = $hWnd; rect = $rect }
}

function Get-VisualSendFrame($lock) {
  # The Moments reader needs an unobscured full viewport. Auto-reply does not:
  # it validates the composer and send-button points immediately before acting.
  # Requiring nine unrelated window points here makes harmless IME/toast overlays
  # block sending on otherwise compatible PCs.
  $frame = Get-MomentsVisualFrame $lock.hWnd $lock.rect $lock.pid $false $false
  if (-not $frame.ok) { return @{ ok = $false; reason = $frame.reason } }
  return $frame
}

function Test-VisualSendConversation($frame) {
  $headerRect = @{
    left = [double]($frame.width * 0.08)
    top = [double]($frame.height * 0.025)
    width = [double]($frame.width * 0.90)
    height = [double]([Math]::Max(70, $frame.height * 0.13))
  }
  $ocr = Get-MomentsScaledOcrObservation $frame $headerRect 3
  if (-not $ocr.ok) {
    return @{ ok = $true; state = "unresolved"; reason = "visual_send_header_ocr_unresolved"; candidates = @() }
  }
  $expected = Normalize-VisualSendText $expectedConversation
  $minimumHeaderCenterX = [Math]::Min(
    [double]$frame.width * 0.38,
    [Math]::Max([double]$frame.width * 0.20, 230.0)
  )
  $candidates = @($ocr.lines | Where-Object {
    $absoluteCenterX = [double]$headerRect.left + [double]$_.bounds.left + ([double]$_.bounds.width / 2.0)
    $absoluteCenterY = [double]$headerRect.top + [double]$_.bounds.top + ([double]$_.bounds.height / 2.0)
    $text = Normalize-VisualSendText ([string]$_.text)
    $text -and $text.Length -le 64 -and
      $absoluteCenterX -ge $minimumHeaderCenterX -and
      $absoluteCenterX -le ([double]$frame.width * 0.78) -and
      $absoluteCenterY -le ([double]$frame.height * 0.13)
  })
  $ambiguousMatch = $false
  $matches = @($candidates | Where-Object {
    $observed = Normalize-VisualSendText ([string]$_.text)
    $resolved = Resolve-VisualSendAllowedConversation $observed
    if ($resolved.ambiguous) { $ambiguousMatch = $true }
    $resolved.ok -and [string]$resolved.conversation -ceq $expected -and
      (Test-VisualSendFrozenConversationEvidence $observed)
  })
  if ($matches.Count -ge 1) {
    return @{ ok = $true; state = "matched"; observed = Normalize-VisualSendText ([string]$matches[0].text); candidates = @($candidates).Count }
  }
  if ($ambiguousMatch) {
    return @{ ok = $true; state = "unresolved"; reason = "visual_send_conversation_ambiguous"; candidates = @($candidates).Count }
  }
  # An empty, noisy or multi-line header is an OCR uncertainty, not proof that
  # WeChat changed conversations. Only one clear title in the title band can
  # establish an explicit different-conversation result.
  $clearCandidates = @($candidates | Where-Object {
    $text = Normalize-VisualSendText ([string]$_.text)
    $text.Length -ge 2 -and $text -notmatch "^[\.·…_\-]+$"
  })
  if ($clearCandidates.Count -eq 1) {
    $observed = Normalize-VisualSendText ([string]$clearCandidates[0].text)
    $maximumLength = [Math]::Max($expected.Length, $observed.Length)
    $distance = Get-VisualSendEditDistance $expected $observed
    # Match the observer contract: a short title or a near OCR alias cannot
    # prove that the operator switched conversations. Treat it as explicitly
    # different only when both titles are long enough and substantially apart.
    $clearlyDifferent = [Math]::Min($expected.Length, $observed.Length) -ge 4 -and
      $maximumLength -gt 0 -and ([double]$distance / [double]$maximumLength) -ge 0.55
    if ($clearlyDifferent) {
      return @{
        ok = $false
        state = "different"
        reason = "visual_send_conversation_different"
        observed = $observed
        candidates = @($candidates).Count
      }
    }
  }
  return @{ ok = $true; state = "unresolved"; reason = "visual_send_conversation_unresolved"; candidates = @($candidates).Count }
}

function Test-VisualSendIncoming($frame) {
  if ([string]::IsNullOrWhiteSpace($expectedIncoming)) { return $true }
  $bodyRect = @{
    left = [double]($frame.width * 0.23)
    top = [double]($frame.height * 0.13)
    width = [double]($frame.width * 0.75)
    height = [double]($frame.height * 0.69)
  }
  $ocr = Get-MomentsResampledOcrObservation $frame $bodyRect $script:VisualSendOcrFactor
  if (-not $ocr.ok) { return $false }
  $wanted = Normalize-VisualSendText $expectedIncoming
  $observed = Normalize-VisualSendText ([string]$ocr.text)
  return $wanted.Length -gt 0 -and $observed.Contains($wanted)
}

function Test-VisualSendPureMessageText([string]$value) {
  $text = Normalize-VisualSendText $value
  if (-not $text -or $text.Length -gt 200) { return $false }
  if ($text -match "^(?:[0-2]?[0-9]:[0-5][0-9]|昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天]|[0-9]{1,2}/[0-9]{1,2}|[0-9]{4}/[0-9]{1,2}/[0-9]{1,2})$") { return $false }
  if ($text -match "^\[(?:图片|动画表情|表情|语音|视频|文件|链接|小程序|位置|音乐|聊天记录|转账|红包|通话)\]$") { return $false }
  if ($text -match "^(?:图片|动画表情|语音|视频|文件|链接|小程序|位置|音乐|聊天记录|转账|红包|通话)$") { return $false }
  return $true
}

function Test-VisualSendTimeText([string]$value) {
  $text = Normalize-VisualSendText $value
  if (-not $text) { return $true }
  return $text -match "^(?:[0-2]?[0-9]:[0-5][0-9]|昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天]|[0-9]{1,2}/[0-9]{1,2}|[0-9]{4}/[0-9]{1,2}/[0-9]{1,2})$"
}

function Test-VisualSendSidebarNameLine([string]$lineText, [string]$name) {
  $line = Normalize-VisualSendText $lineText
  $wanted = Normalize-VisualSendText $name
  if (-not $line -or -not $wanted) { return $false }
  if (-not $line.StartsWith($wanted, [StringComparison]::Ordinal)) {
    if ($strictConversationMatch) { return $false }
    return Test-VisualSendConversationMatch $wanted $line
  }
  $suffix = $line.Substring($wanted.Length)
  return -not $suffix -or (Test-VisualSendTimeText $suffix)
}

function Resolve-VisualSendSidebarConversation([string]$observed) {
  $observed = Normalize-VisualSendText $observed
  if (-not $observed) { return @{ ok = $false; ambiguous = $false; conversation = ""; observed = "" } }
  $strongMatches = @($script:VisualSendAllowedNames | Where-Object {
    $name = Normalize-VisualSendText ([string]$_)
    if (-not $observed.StartsWith($name, [StringComparison]::Ordinal)) { return $false }
    $suffix = $observed.Substring($name.Length)
    return -not $suffix -or (Test-VisualSendTimeText $suffix)
  })
  if ($strongMatches.Count -eq 1) {
    $conversation = Normalize-VisualSendText ([string]$strongMatches[0])
    return @{ ok = $true; ambiguous = $false; conversation = $conversation; observed = $conversation; exact = $true }
  }
  if ($strongMatches.Count -gt 1) {
    return @{ ok = $false; ambiguous = $true; conversation = ""; observed = $observed; exact = $false }
  }
  if ($strictConversationMatch) {
    return @{ ok = $false; ambiguous = $false; conversation = ""; observed = $observed; exact = $false }
  }
  $fuzzyMatches = @($script:VisualSendAllowedNames | Where-Object {
    Test-VisualSendSidebarNameLine $observed ([string]$_)
  })
  if ($fuzzyMatches.Count -eq 1) {
    return @{ ok = $true; ambiguous = $false; conversation = [string]$fuzzyMatches[0]; observed = $observed; exact = $false }
  }
  return @{
    ok = $false
    ambiguous = $fuzzyMatches.Count -gt 1
    conversation = ""
    observed = $observed
    exact = $false
  }
}

function Test-VisualSendSelectedSidebarPreview($frame, $lines, [double]$sidebarRight, [double]$logicalScale) {
  $expected = Normalize-VisualSendText $expectedIncoming
  if (-not $expected) { return $false }
  $nameMatches = @($lines | Where-Object {
    $left = [double]$_.bounds.left
    $right = $left + [double]$_.bounds.width
    $top = [double]$_.bounds.top
    $left -ge (42.0 * $logicalScale) -and
      $right -le ($sidebarRight + (8.0 * $logicalScale)) -and
      $top -ge (72.0 * $logicalScale) -and
      $top -le ([double]$frame.height - (42.0 * $logicalScale)) -and
      (Test-VisualSendSidebarNameLine ([string]$_.text) $expectedConversation)
  })
  if ($nameMatches.Count -ne 1) { return $false }
  $nameLine = $nameMatches[0]
  $nameBottom = [double]$nameLine.bounds.top + [double]$nameLine.bounds.height
  $previewCandidates = @($lines | Where-Object {
    $left = [double]$_.bounds.left
    $top = [double]$_.bounds.top
    $right = $left + [double]$_.bounds.width
    $top -ge ($nameBottom - (3.0 * $logicalScale)) -and
      $top -le ([double]$nameLine.bounds.top + (58.0 * $logicalScale)) -and
      $left -ge ([double]$nameLine.bounds.left - (14.0 * $logicalScale)) -and
      $right -le ($sidebarRight + (8.0 * $logicalScale)) -and
      (Test-VisualSendPureMessageText ([string]$_.text))
  } | Sort-Object { [double]$_.bounds.top }, { [double]$_.bounds.left })
  if ($previewCandidates.Count -eq 0) { return $false }
  return (Normalize-VisualSendText ([string]$previewCandidates[0].text)) -ceq $expected
}

function Get-VisualSendSidebarRight([double]$windowWidth, [double]$dpi, $frame = $null) {
  # Measured from the frame when the list edge shows (wechat_session_list_edge.cjs); else about 300 dp.
  if ($dpi -lt 72 -or $dpi -gt 480) { $dpi = 96.0 }
  $scale = $dpi / 96.0
  $measured = Get-XiaoxiSessionListRight $frame $scale
  if ($measured -gt 0) { return [double]$measured }
  $expected = 300.0 * $scale
  $compactLimit = [Math]::Max(230.0 * $scale, $windowWidth * 0.45)
  return [Math]::Min($expected, $compactLimit)
}

function Get-VisualSendWindowDpi([IntPtr]$hWnd) {
  $dpi = [double]96
  try {
    $reported = [Win32WechatVisualAutoReply]::GetDpiForWindow($hWnd)
    if ($reported -ge 72 -and $reported -le 480) { $dpi = [double]$reported }
  } catch {}
  return $dpi
}

function Get-VisualSendRowStats($frame, [int]$y, [int]$left, [int]$right) {
  if ($y -lt 0 -or $y -ge $frame.height -or $right -le $left) {
    return @{ samples = 0; luminance = 0.0; variance = 0.0; neutralRatio = 0.0; lightNeutralRatio = 0.0 }
  }
  $samples = 0
  $neutralPixels = 0
  $lightNeutralPixels = 0
  $luminanceTotal = 0.0
  $luminanceSquaredTotal = 0.0
  for ($x = [Math]::Max(0, $left); $x -lt [Math]::Min($frame.width, $right); $x += 4) {
    $pixelOffset = ($y * $frame.stride) + ($x * 4)
    $blue = [int]$frame.bytes[$pixelOffset]
    $green = [int]$frame.bytes[$pixelOffset + 1]
    $red = [int]$frame.bytes[$pixelOffset + 2]
    $maximum = [Math]::Max($red, [Math]::Max($green, $blue))
    $minimum = [Math]::Min($red, [Math]::Min($green, $blue))
    $luminance = ($red + $green + $blue) / 3.0
    $neutral = ($maximum - $minimum) -le 12
    if ($neutral) { $neutralPixels += 1 }
    if ($neutral -and $luminance -ge 238) { $lightNeutralPixels += 1 }
    $luminanceTotal += $luminance
    $luminanceSquaredTotal += ($luminance * $luminance)
    $samples += 1
  }
  if ($samples -eq 0) {
    return @{ samples = 0; luminance = 0.0; variance = 0.0; neutralRatio = 0.0; lightNeutralRatio = 0.0 }
  }
  $mean = $luminanceTotal / [double]$samples
  return @{
    samples = $samples
    luminance = $mean
    variance = [Math]::Max(0.0, ($luminanceSquaredTotal / [double]$samples) - ($mean * $mean))
    neutralRatio = [double]$neutralPixels / [double]$samples
    lightNeutralRatio = [double]$lightNeutralPixels / [double]$samples
  }
}

function Get-VisualSendHorizontalEdgeStats($frame, [int]$y, [int]$left, [int]$right, [int]$offset) {
  if ($y -lt $offset -or $y -ge ($frame.height - $offset) -or $right -le $left) {
    return @{ samples = 0; edgeRatio = 0.0; luminance = 0.0 }
  }
  $samples = 0
  $edgePixels = 0
  $luminanceTotal = 0.0
  for ($x = [Math]::Max(0, $left); $x -lt [Math]::Min($frame.width, $right); $x += 4) {
    $centerOffset = ($y * $frame.stride) + ($x * 4)
    $aboveOffset = (($y - $offset) * $frame.stride) + ($x * 4)
    $belowOffset = (($y + $offset) * $frame.stride) + ($x * 4)
    $blue = [int]$frame.bytes[$centerOffset]
    $green = [int]$frame.bytes[$centerOffset + 1]
    $red = [int]$frame.bytes[$centerOffset + 2]
    $maximum = [Math]::Max($red, [Math]::Max($green, $blue))
    $minimum = [Math]::Min($red, [Math]::Min($green, $blue))
    $centerLuminance = ($red + $green + $blue) / 3.0
    $aboveLuminance = ([int]$frame.bytes[$aboveOffset] + [int]$frame.bytes[$aboveOffset + 1] + [int]$frame.bytes[$aboveOffset + 2]) / 3.0
    $belowLuminance = ([int]$frame.bytes[$belowOffset] + [int]$frame.bytes[$belowOffset + 1] + [int]$frame.bytes[$belowOffset + 2]) / 3.0
    if (($maximum - $minimum) -le 12 -and
        $centerLuminance -ge 180 -and $centerLuminance -le 252 -and
        $centerLuminance -le ($aboveLuminance - 2.0) -and
        $centerLuminance -le ($belowLuminance - 2.0)) {
      $edgePixels += 1
    }
    $luminanceTotal += $centerLuminance
    $samples += 1
  }
  if ($samples -eq 0) { return @{ samples = 0; edgeRatio = 0.0; luminance = 0.0 } }
  return @{
    samples = $samples
    edgeRatio = [double]$edgePixels / [double]$samples
    luminance = $luminanceTotal / [double]$samples
  }
}

function Test-VisualSendEditorArea($frame, [int]$dividerY, [int]$left, [int]$right, [double]$logicalScale) {
  $validRows = 0
  foreach ($logicalOffset in @(4.0, 8.0, 14.0)) {
    $rowY = $dividerY + [Math]::Max(2, [int][Math]::Round($logicalOffset * $logicalScale))
    if ($rowY -ge $frame.height) { return $false }
    $row = Get-VisualSendRowStats $frame $rowY $left $right
    if ($row.samples -eq 0 -or $row.luminance -lt 238.0 -or
        $row.neutralRatio -lt 0.88 -or $row.lightNeutralRatio -lt 0.82 -or
        $row.variance -gt 420.0) { return $false }
    $validRows += 1
  }
  return $validRows -eq 3
}

function Get-VisualSendChatBottom($frame, [double]$sidebarRight, [double]$logicalScale = 1.0) {
  $logicalScale = [Math]::Max(0.5, [Math]::Min(4.0, $logicalScale))
  $left = [int][Math]::Max(0, [Math]::Round($sidebarRight + (8.0 * $logicalScale)))
  $right = [int][Math]::Min($frame.width, [Math]::Round([double]$frame.width - (8.0 * $logicalScale)))
  $startY = [int][Math]::Floor([double]$frame.height * 0.55)
  $endY = [int][Math]::Ceiling([double]$frame.height * 0.92)
  $candidateY = -1
  for ($y = $startY; $y -le $endY; $y++) {
    $edge = Get-VisualSendHorizontalEdgeStats $frame $y $left $right 3
    if ($edge.samples -eq 0 -or $edge.edgeRatio -lt 0.78) { continue }
    if (-not (Test-VisualSendEditorArea $frame $y $left $right $logicalScale)) { continue }
    $candidateY = $y
  }
  if ($candidateY -ge 0) {
    return [double][Math]::Max(0, $candidateY - [Math]::Max(1, [int][Math]::Round($logicalScale * 2.0)))
  }
  return [double][Math]::Max((220.0 * $logicalScale), [Math]::Min($frame.height - (100.0 * $logicalScale), $frame.height * 0.74))
}

function Get-VisualSendIncomingEvidenceSignature([string]$message, [string]$role, [double]$dpi) {
  # Keep the pre-click identity byte-for-byte aligned with the observer. Pixel
  # bounds are diagnostic only: DPI and text reflow must not turn the same
  # customer bubble into a different occurrence.
  $evidenceSeed = [string]::Join([char]10, @(
    "visual-message-semantic-v1",
    (Normalize-VisualSendText $message),
    $role
  ))
  return Get-VisualSendSha256 $evidenceSeed
}

function Get-VisualSendBubbleRect($frame, $line, [double]$sidebarRight, [double]$logicalScale) {
  $left = [Math]::Max($sidebarRight, [double]$line.left - (12.0 * $logicalScale))
  $top = [Math]::Max(0.0, [double]$line.top - (8.0 * $logicalScale))
  $right = [Math]::Min([double]$frame.width, [double]$line.left + [double]$line.width + (12.0 * $logicalScale))
  $bottom = [Math]::Min([double]$frame.height, [double]$line.top + [double]$line.height + (8.0 * $logicalScale))
  return @{
    left = $left
    top = $top
    width = [Math]::Max(1.0, $right - $left)
    height = [Math]::Max(1.0, $bottom - $top)
  }
}

function Resolve-VisualSendRefinedBubbleText([string]$rawText, [string]$refinedText) {
  $raw = Normalize-VisualSendText $rawText
  $refined = Normalize-VisualSendText $refinedText
  if (-not $raw) { return $refined }
  if (-not $refined -or $raw -ceq $refined) { return $raw }
  $maximumLength = [Math]::Max($raw.Length, $refined.Length)
  if ([Math]::Min($raw.Length, $refined.Length) -lt 4 -or
      [Math]::Abs($raw.Length - $refined.Length) -gt 2) { return $raw }
  if ($raw[0] -cne $refined[0] -or
      $raw.Substring($raw.Length - 2) -cne $refined.Substring($refined.Length - 2)) { return $raw }
  $maximumDistance = [Math]::Max(1, [int][Math]::Floor($maximumLength * 0.34))
  if ((Get-VisualSendEditDistance $raw $refined) -le $maximumDistance) { return $refined }
  return $raw
}

function Get-VisualSendRefinedBubbleText($frame, $bubbleRect, [string]$rawText) {
  $ocr = Get-MomentsScaledOcrObservation $frame $bubbleRect 3
  if (-not $ocr.ok) { return Normalize-VisualSendText $rawText }
  return Resolve-VisualSendRefinedBubbleText $rawText ([string]$ocr.text)
}

function Merge-VisualSendMessageParts($parts, [bool]$sameRow = $false) {
  $items = @($parts)
  if ($items.Count -eq 0) { return $null }
  $left = [double]::PositiveInfinity
  $top = [double]::PositiveInfinity
  $right = 0.0
  $bottom = 0.0
  $partCount = 0
  $texts = New-Object System.Collections.Generic.List[string]
  $orderedItems = if ($sameRow) {
    @($items | Sort-Object left, top)
  } else {
    @($items | Sort-Object top, left)
  }
  foreach ($item in $orderedItems) {
    $itemLeft = [double]$item.left
    $itemTop = [double]$item.top
    $itemRight = $itemLeft + [double]$item.width
    $itemBottom = $itemTop + [double]$item.height
    $left = [Math]::Min($left, $itemLeft)
    $top = [Math]::Min($top, $itemTop)
    $right = [Math]::Max($right, $itemRight)
    $bottom = [Math]::Max($bottom, $itemBottom)
    [void]$texts.Add((Normalize-VisualSendText ([string]$item.text)))
    $itemPartCount = if ($item.PSObject.Properties["partCount"] -ne $null) { [int]$item.partCount } else { 1 }
    $partCount += [Math]::Max(1, $itemPartCount)
  }
  return [pscustomobject]@{
    text = [string]::Join("", $texts.ToArray())
    left = $left
    top = $top
    width = [Math]::Max(1.0, $right - $left)
    height = [Math]::Max(1.0, $bottom - $top)
    partCount = $partCount
  }
}

function Get-VisualSendMessageRows($messageLines, [double]$logicalScale) {
  $rows = New-Object System.Collections.Generic.List[object]
  $current = New-Object System.Collections.Generic.List[object]
  foreach ($line in @($messageLines | Sort-Object top, left)) {
    if ($current.Count -eq 0) { [void]$current.Add($line); continue }
    $row = Merge-VisualSendMessageParts $current.ToArray() $true
    $rowCenter = [double]$row.top + ([double]$row.height * 0.5)
    $lineCenter = [double]$line.top + ([double]$line.height * 0.5)
    $centerTolerance = [Math]::Max((8.0 * $logicalScale), [Math]::Min([double]$row.height, [double]$line.height) * 0.45)
    $rowRight = [double]$row.left + [double]$row.width
    $lineRight = [double]$line.left + [double]$line.width
    $horizontalSeparation = [Math]::Max(0.0, [Math]::Max([double]$row.left, [double]$line.left) - [Math]::Min($rowRight, $lineRight))
    $sameVisualRow = [Math]::Abs($lineCenter - $rowCenter) -le $centerTolerance -and
      $horizontalSeparation -le (40.0 * $logicalScale)
    if ($sameVisualRow) { [void]$current.Add($line); continue }
    [void]$rows.Add($row)
    $current.Clear()
    [void]$current.Add($line)
  }
  if ($current.Count -gt 0) { [void]$rows.Add((Merge-VisualSendMessageParts $current.ToArray() $true)) }
  return @($rows.ToArray())
}

function Test-VisualSendMessageRowsSameBubble($frame, $block, $row, [double]$sidebarRight, [double]$logicalScale) {
  $blockBottom = [double]$block.top + [double]$block.height
  $verticalGap = [double]$row.top - $blockBottom
  if ($verticalGap -lt -(2.0 * $logicalScale) -or $verticalGap -gt (10.0 * $logicalScale)) { return $false }
  $blockLeft = [double]$block.left
  $blockRight = $blockLeft + [double]$block.width
  $rowLeft = [double]$row.left
  $rowRight = $rowLeft + [double]$row.width
  $overlap = [Math]::Max(0.0, [Math]::Min($blockRight, $rowRight) - [Math]::Max($blockLeft, $rowLeft))
  $minimumWidth = [Math]::Max(1.0, [Math]::Min([double]$block.width, [double]$row.width))
  $aligned = $overlap -ge ($minimumWidth * 0.20) -or
    [Math]::Abs($blockLeft - $rowLeft) -le (24.0 * $logicalScale) -or
    [Math]::Abs($blockRight - $rowRight) -le (24.0 * $logicalScale)
  if (-not $aligned) { return $false }
  $blockRole = Get-VisualSendMessageRole $frame $block $sidebarRight $logicalScale
  $rowRole = Get-VisualSendMessageRole $frame $row $sidebarRight $logicalScale
  return $blockRole -ceq "unknown" -or $rowRole -ceq "unknown" -or $blockRole -ceq $rowRole
}

function Get-VisualSendMessageBlocks($frame, $messageLines, [double]$sidebarRight, [double]$logicalScale) {
  $blocks = New-Object System.Collections.Generic.List[object]
  $currentRows = New-Object System.Collections.Generic.List[object]
  foreach ($row in @(Get-VisualSendMessageRows $messageLines $logicalScale)) {
    if ($currentRows.Count -eq 0) { [void]$currentRows.Add($row); continue }
    $block = Merge-VisualSendMessageParts $currentRows.ToArray()
    if (Test-VisualSendMessageRowsSameBubble $frame $block $row $sidebarRight $logicalScale) {
      [void]$currentRows.Add($row)
      continue
    }
    [void]$blocks.Add($block)
    $currentRows.Clear()
    [void]$currentRows.Add($row)
  }
  if ($currentRows.Count -gt 0) { [void]$blocks.Add((Merge-VisualSendMessageParts $currentRows.ToArray())) }
  return @($blocks.ToArray())
}

function Test-VisualSendRecordedEarlierOutgoing([string]$observed) {
  $fold = { param([string]$value) [Text.RegularExpressions.Regex]::Replace((Normalize-VisualSendText $value), "[^\p{L}\p{N}]", "") }
  $seen = & $fold $observed
  if ($seen.Length -lt 4) { return $false }
  foreach ($text in @($recordedEarlierOutgoing)) {
    $recorded = & $fold ([string]$text)
    if ($recorded.Length -lt 4) { continue }
    $longest = [Math]::Max($seen.Length, $recorded.Length)
    # Bounded OCR drift on a known text, e.g. "城总，您好，测试" read as "瞠茜到您好。测试".
    if ((Get-VisualSendEditDistance $seen $recorded) -le [Math]::Floor($longest * 0.5)) { return $true }
  }
  return $false
}

function Get-VisualSendLatestIncomingEvidence($frame, [double]$sidebarRight, [double]$dpi) {
  if ([string]::IsNullOrWhiteSpace($expectedIncoming) -and $expectedIncomingSignature -notmatch "^[a-f0-9]{64}$") {
    return @{ state = "ocr_unresolved" }
  }
  # Use the same full-frame OCR geometry as the scanner. A cropped OCR pass can
  # recognize the same Chinese line differently, while draft input can move the
  # line without changing its identity.
  $ocr = Get-MomentsResampledOcrObservation $frame @{ left = 0.0; top = 0.0; width = [double]$frame.width; height = [double]$frame.height } $script:VisualSendOcrFactor
  if (-not $ocr.ok) { return @{ state = "ocr_unresolved" } }
  $logicalScale = [Math]::Max(0.5, [Math]::Min(4.0, $dpi / 96.0))
  $chatBottom = Get-VisualSendChatBottom $frame $sidebarRight $logicalScale
  $messageLines = New-Object System.Collections.Generic.List[object]
  foreach ($line in @($ocr.lines)) {
    if ($line -eq $null -or -not (Test-VisualSendPureMessageText ([string]$line.text))) { continue }
    $left = [double]$line.bounds.left
    $top = [double]$line.bounds.top
    $normalizedLine = Normalize-VisualSendText ([string]$line.text)
    if ($left -lt ($sidebarRight + (14.0 * $logicalScale)) -or $left -ge ([double]$frame.width - (20.0 * $logicalScale)) -or
      $top -lt (108.0 * $logicalScale) -or $top -gt $chatBottom) { continue }
    [void]$messageLines.Add([pscustomobject]@{
      text = $normalizedLine
      left = $left
      top = $top
      width = [double]$line.bounds.width
      height = [double]$line.bounds.height
    })
  }
  $messageBlocks = @(Get-VisualSendMessageBlocks $frame $messageLines.ToArray() $sidebarRight $logicalScale)
  if ($messageBlocks.Count -eq 0) { return @{ state = "ocr_unresolved" } }
  $latest = $messageBlocks[-1]
  $latestRole = Get-VisualSendMessageRole $frame $latest $sidebarRight $logicalScale
  if ($latestRole -ceq "assistant") {
    # WeChat's records say the customer spoke last, and this green bubble is one
    # of our earlier recorded texts: OCR missed the short customer bubble below
    # it. Leave it unresolved so the records decide. A new reply of ours would be
    # the latest record, so the records would not confirm and this stays a stop.
    if ($incomingConfirmedByRecords -and (Test-VisualSendRecordedEarlierOutgoing ([string]$latest.text))) {
      return @{ state = "ocr_unresolved" }
    }
    return @{ state = "proven_different" }
  }
  if ($latestRole -cne "user") { return @{ state = "ocr_unresolved" } }
  $bubbleRect = Get-VisualSendBubbleRect $frame $latest $sidebarRight $logicalScale
  $observedText = Get-VisualSendRefinedBubbleText $frame $bubbleRect ([string]$latest.text)
  if ($expectedIncomingSignature -match "^[a-f0-9]{64}$") {
    # Keep this identity calculation byte-for-byte aligned with the scanner.
    # The sidebar text is the semantic message, while this bubble signature is
    # the final guard against the conversation changing before the send click.
    if ((Get-VisualSendIncomingEvidenceSignature $observedText $latestRole $dpi) -ceq $expectedIncomingSignature) {
      return @{ state = "matched" }
    }
  }
  $expectedText = Normalize-VisualSendText $expectedIncoming
  $observedText = Normalize-VisualSendText $observedText
  if ($observedText -ceq $expectedText) { return @{ state = "matched" } }
  # The observer already accepts bounded OCR drift across two captures. Mirror
  # that contract at preflight so a single glyph such as 清/尚 does not turn a
  # proven customer bubble into an artificial send block.
  $maximumLength = [Math]::Max($expectedText.Length, $observedText.Length)
  $distance = Get-VisualSendEditDistance $expectedText $observedText
  if ([Math]::Min($expectedText.Length, $observedText.Length) -ge 4 -and
      [Math]::Abs($expectedText.Length - $observedText.Length) -le 1 -and
      $distance -le [Math]::Max(1, [int][Math]::Floor($maximumLength * 0.15))) {
    return @{ state = "matched" }
  }
  $clearlyDifferent = [Math]::Min($expectedText.Length, $observedText.Length) -ge 4 -and
    $maximumLength -gt 0 -and ([double]$distance / [double]$maximumLength) -ge 0.55
  return @{ state = if ($clearlyDifferent) { "proven_different" } else { "ocr_unresolved" } }
}

function Test-VisualSendLatestIncoming($frame, [double]$sidebarRight, [double]$dpi) {
  return [string](Get-VisualSendLatestIncomingEvidence $frame $sidebarRight $dpi).state -ceq "matched"
}

function Test-VisualSendGreenPixel($frame, [int]$x, [int]$y) {
  $pixel = Get-MomentsPixel $frame $x $y
  return $pixel -ne $null -and $pixel.g -ge 105 -and $pixel.g -ge ($pixel.r + 28) -and $pixel.g -ge ($pixel.b + 18)
}

function Get-VisualSendGreenRatio($frame, [int]$left, [int]$top, [int]$right, [int]$bottom) {
  $green = 0
  $total = 0
  for ($y = [Math]::Max(0, $top); $y -lt [Math]::Min($frame.height, $bottom); $y += 2) {
    for ($x = [Math]::Max(0, $left); $x -lt [Math]::Min($frame.width, $right); $x += 2) {
      if (Test-VisualSendGreenPixel $frame $x $y) { $green += 1 }
      $total += 1
    }
  }
  if ($total -eq 0) { return 0.0 }
  return [double]$green / [double]$total
}

function Test-VisualSendSelectedSidebarConversation($frame, [double]$sidebarRight, [double]$dpi) {
  # Header OCR is frequently empty on GPU-rendered WeChat windows. In that
  # case, bind the send to the one expected contact row that is visibly
  # selected. Message preview text is deliberately not part of the identity:
  # two contacts can send the same words and preview OCR may be empty.
  $logicalScale = [Math]::Max(0.5, [Math]::Min(4.0, $dpi / 96.0))
  $ocr = Get-MomentsResampledOcrObservation $frame @{
    left = 0.0
    top = 0.0
    width = [double]$frame.width
    height = [double]$frame.height
  } $script:VisualSendOcrFactor
  if (-not $ocr.ok) {
    return @{ ok = $false; reason = "visual_send_sidebar_ocr_unresolved"; matches = 0 }
  }

  $nameMatches = New-Object System.Collections.Generic.List[object]
  foreach ($line in @($ocr.lines)) {
    $left = [double]$line.bounds.left
    $right = $left + [double]$line.bounds.width
    $top = [double]$line.bounds.top
    if ($left -lt (42.0 * $logicalScale) -or
        $right -gt ($sidebarRight + (8.0 * $logicalScale)) -or
        $top -lt (72.0 * $logicalScale) -or
        $top -gt ([double]$frame.height - (42.0 * $logicalScale))) { continue }
    $resolved = Resolve-VisualSendSidebarConversation ([string]$line.text)
    if ($resolved.ambiguous) {
      return @{ ok = $false; reason = "visual_send_sidebar_contact_ambiguous"; matches = 0 }
    }
    if ($resolved.ok -and [string]$resolved.conversation -ceq $expectedConversation -and
        (Test-VisualSendFrozenConversationEvidence ([string]$resolved.observed))) {
      [void]$nameMatches.Add($line)
    }
  }
  if ($nameMatches.Count -ne 1) {
    return @{
      ok = $false
      reason = $(if ($nameMatches.Count -gt 1) { "visual_send_sidebar_contact_ambiguous" } else { "visual_send_sidebar_contact_unresolved" })
      matches = $nameMatches.Count
    }
  }

  $nameLine = $nameMatches[0]
  $nameBottom = [double]$nameLine.bounds.top + [double]$nameLine.bounds.height
  $previewCandidates = @($ocr.lines | Where-Object {
    $candidateLeft = [double]$_.bounds.left
    $candidateTop = [double]$_.bounds.top
    $candidateRight = $candidateLeft + [double]$_.bounds.width
    $candidateTop -ge ($nameBottom - (3.0 * $logicalScale)) -and
      $candidateTop -le ([double]$nameLine.bounds.top + (58.0 * $logicalScale)) -and
      $candidateLeft -ge ([double]$nameLine.bounds.left - (14.0 * $logicalScale)) -and
      $candidateRight -le ($sidebarRight + (8.0 * $logicalScale))
  } | Sort-Object { [double]$_.bounds.top }, { [double]$_.bounds.left })

  # Preview OCR is optional. Its bounds only help estimate the selected row's
  # height; when it is absent, use the normal one-line preview height.
  $rowBottom = if ($previewCandidates.Count -gt 0) {
    [double]$previewCandidates[0].bounds.top + [double]$previewCandidates[0].bounds.height
  } else {
    $nameBottom + (20.0 * $logicalScale)
  }
  $stripLeft = [int][Math]::Floor([Math]::Max(0.0, $sidebarRight - (20.0 * $logicalScale)))
  $stripRight = [int][Math]::Ceiling([Math]::Min([double]$frame.width, $sidebarRight - (8.0 * $logicalScale)))
  $stripTop = [int][Math]::Floor([Math]::Max(0.0, [double]$nameLine.bounds.top - (8.0 * $logicalScale)))
  $stripBottom = [int][Math]::Ceiling([Math]::Min([double]$frame.height, $rowBottom + (8.0 * $logicalScale)))
  $greenRatio = Get-VisualSendGreenRatio $frame $stripLeft $stripTop $stripRight $stripBottom
  return @{
    ok = $greenRatio -ge 0.55
    reason = $(if ($greenRatio -ge 0.55) { "" } else { "visual_send_sidebar_contact_not_selected" })
    matches = 1
    greenRatio = $greenRatio
  }
}

function Get-VisualSendConversationBinding($frame, [double]$sidebarRight, [double]$dpi) {
  if ($messageDriven) {
    if ($strictConversationMatch) {
      return @{ ok = $false; reason = "visual_send_message_driven_disallowed"; headerState = "message_driven"; selectedRow = $null }
    }
    return @{ ok = $true; proof = "message_driven"; headerState = "not_required"; selectedRow = $null }
  }
  $header = Test-VisualSendConversation $frame
  if ([string]$header.state -ceq "matched") {
    return @{ ok = $true; proof = "header_title"; headerState = "matched"; selectedRow = $null }
  }
  $selectedRow = Test-VisualSendSelectedSidebarConversation $frame $sidebarRight $dpi
  if ($selectedRow.ok) {
    return @{ ok = $true; proof = "selected_sidebar_row"; headerState = [string]$header.state; selectedRow = $selectedRow }
  }
  if ($senderConfirmedByRecords -and [string]$header.state -cne "different") {
    return @{ ok = $true; proof = "wechat_records"; headerState = [string]$header.state; selectedRow = $null }
  }
  return @{
    ok = $false
    reason = "visual_send_conversation_not_bound"
    headerState = [string]$header.state
    headerReason = [string]$header.reason
    selectedRow = $selectedRow
  }
}

function Get-VisualSendLineGreenRatio($frame, $line, [double]$sidebarRight) {
  $paneWidth = [Math]::Max(1.0, [double]$frame.width - $sidebarRight)
  $left = [double]$line.left
  $right = $left + [double]$line.width
  $top = [double]$line.top
  $bottom = $top + [double]$line.height
  $paddingX = [Math]::Max(8.0, $paneWidth * 0.012)
  $paddingY = [Math]::Max(6.0, [double]$frame.height * 0.008)
  return Get-VisualSendGreenRatio $frame ([int]($left - $paddingX)) ([int]($top - $paddingY)) ([int]($right + $paddingX)) ([int]($bottom + $paddingY))
}

function Get-VisualSendMessageRole($frame, $line, [double]$sidebarRight, [double]$logicalScale) {
  $paneWidth = [Math]::Max(1.0, [double]$frame.width - $sidebarRight)
  $left = [double]$line.left
  $right = $left + [double]$line.width
  $top = [double]$line.top
  $bottom = $top + [double]$line.height
  $bubbleLeft = [Math]::Max($sidebarRight, $left - (12.0 * $logicalScale))
  $bubbleTop = [Math]::Max(0.0, $top - (8.0 * $logicalScale))
  $bubbleRight = [Math]::Min([double]$frame.width, $right + (12.0 * $logicalScale))
  $bubbleBottom = [Math]::Min([double]$frame.height, $bottom + (8.0 * $logicalScale))
  $greenRatio = Get-VisualSendGreenRatio $frame ([int][Math]::Floor($bubbleLeft)) ([int][Math]::Floor($bubbleTop)) ([int][Math]::Ceiling($bubbleRight)) ([int][Math]::Ceiling($bubbleBottom))

  # Outgoing bubbles are green. Prefer that local proof over the OCR text's
  # left edge: a long outgoing line can cross the pane midpoint.
  if ($greenRatio -ge 0.16) { return "assistant" }

  # Only clear edge anchors may fall back to geometry. Ambiguous middle lines
  # fail closed instead of becoming new customer messages.
  $rightInset = [Math]::Max((18.0 * $logicalScale), $paneWidth * 0.035)
  if ($right -ge ([double]$frame.width - $rightInset) -and
      $left -ge ($sidebarRight + ($paneWidth * 0.18))) { return "assistant" }
  if ($left -le ($sidebarRight + ($paneWidth * 0.18)) -and
      $right -le ($sidebarRight + ($paneWidth * 0.84))) { return "user" }
  return "unknown"
}

function Test-VisualSendGreenBridge($frame, $upper, $lower) {
  $upperBottom = [int][Math]::Ceiling([double]$upper.top + [double]$upper.height)
  $lowerTop = [int][Math]::Floor([double]$lower.top)
  if ($lowerTop -le $upperBottom) { return $true }
  $upperRight = [double]$upper.left + [double]$upper.width
  $lowerRight = [double]$lower.left + [double]$lower.width
  $x = [int][Math]::Min($frame.width - 1, [Math]::Round([Math]::Max($upperRight, $lowerRight) + 6.0))
  $green = 0
  $samples = 0
  for ($y = $upperBottom; $y -le $lowerTop; $y++) {
    if (Test-VisualSendGreenPixel $frame $x $y) { $green += 1 }
    $samples += 1
  }
  return $samples -gt 0 -and ([double]$green / [double]$samples) -ge 0.72
}

function Normalize-VisualSendReceiptText([string]$value) {
  return [Text.RegularExpressions.Regex]::Replace((Normalize-VisualSendText $value), "[^\p{L}\p{N}]+", "")
}

function Get-VisualSendReplyMatchEvidence([string]$observedText, [string]$reply) {
  $observed = Normalize-VisualSendReceiptText $observedText
  $wanted = Normalize-VisualSendReceiptText $reply
  if (-not $observed -or -not $wanted) {
    return @{ ok = $false; observed_text = $observed; match_mode = "empty"; edit_distance = -1; maximum_length = [Math]::Max($observed.Length, $wanted.Length) }
  }
  $maximumLength = [Math]::Max($observed.Length, $wanted.Length)
  $distance = Get-VisualSendEditDistance $observed $wanted
  if ($observed -ceq $wanted) {
    return @{ ok = $true; observed_text = $observed; match_mode = "exact"; edit_distance = 0; maximum_length = $maximumLength }
  }
  # The exact draft, click and current conversation were already proven. OCR is
  # receipt evidence here, so tolerate bounded glyph drift only on the latest
  # green message block. A latest incoming block can never reach this match.
  $lengthDelta = [Math]::Abs($observed.Length - $wanted.Length)
  $boundedDrift = [Math]::Min($observed.Length, $wanted.Length) -ge 12 -and
    $lengthDelta -le [Math]::Max(4, [int][Math]::Floor($maximumLength * 0.25)) -and
    $distance -le [Math]::Max(2, [int][Math]::Floor($maximumLength * 0.40))
  return @{
    ok = $boundedDrift
    observed_text = $observed
    match_mode = $(if ($boundedDrift) { "bounded_ocr_drift" } else { "mismatch" })
    edit_distance = $distance
    maximum_length = $maximumLength
  }
}

function Get-VisualSendOutgoingLineEvidence($frame, $lines, [string]$reply, [double]$sidebarRight) {
  $wanted = Normalize-VisualSendText $reply
  if (-not $wanted) { return @{ ok = $false; observed_text = ""; match_mode = "empty"; edit_distance = -1; maximum_length = 0 } }
  $ordered = @($lines | Sort-Object { [double]$_.top }, { [double]$_.left })
  if ($ordered.Count -eq 0) { return @{ ok = $false; observed_text = ""; match_mode = "empty"; edit_distance = -1; maximum_length = $wanted.Length } }
  $latest = $ordered[-1]
  if ((Get-VisualSendLineGreenRatio $frame $latest $sidebarRight) -lt 0.16) {
    return @{ ok = $false; observed_text = (Normalize-VisualSendText ([string]$latest.text)); match_mode = "latest_not_outgoing"; edit_distance = -1; maximum_length = $wanted.Length }
  }
  $aggregate = Normalize-VisualSendText ([string]$latest.text)
  $lower = $latest
  for ($index = $ordered.Count - 2; $index -ge 0; $index--) {
    $upper = $ordered[$index]
    if ((Get-VisualSendLineGreenRatio $frame $upper $sidebarRight) -lt 0.16) { break }
    if (-not (Test-VisualSendGreenBridge $frame $upper $lower)) { break }
    $aggregate = (Normalize-VisualSendText ([string]$upper.text)) + $aggregate
    $lower = $upper
  }
  return Get-VisualSendReplyMatchEvidence $aggregate $wanted
}

function Test-VisualSendOutgoingLineEvidence($frame, $lines, [string]$reply, [double]$sidebarRight) {
  return [bool](Get-VisualSendOutgoingLineEvidence $frame $lines $reply $sidebarRight).ok
}

function Find-VisualSendGreenComponents($frame, $region) {
  $step = 2
  $columns = [int][Math]::Floor([double]$region.width / $step)
  $rows = [int][Math]::Floor([double]$region.height / $step)
  if ($columns -lt 10 -or $rows -lt 10) { return @() }
  $mask = New-Object bool[] ($columns * $rows)
  for ($row = 0; $row -lt $rows; $row++) {
    for ($column = 0; $column -lt $columns; $column++) {
      $x = [int]$region.left + ($column * $step)
      $y = [int]$region.top + ($row * $step)
      $mask[($row * $columns) + $column] = Test-VisualSendGreenPixel $frame $x $y
    }
  }
  $seen = New-Object bool[] $mask.Length
  $found = New-Object System.Collections.Generic.List[object]
  for ($seedRow = 0; $seedRow -lt $rows; $seedRow++) {
    for ($seedColumn = 0; $seedColumn -lt $columns; $seedColumn++) {
      $seed = ($seedRow * $columns) + $seedColumn
      if (-not $mask[$seed] -or $seen[$seed]) { continue }
      $queue = New-Object System.Collections.Generic.Queue[int]
      $queue.Enqueue($seed); $seen[$seed] = $true
      $minimumColumn = $seedColumn; $maximumColumn = $seedColumn
      $minimumRow = $seedRow; $maximumRow = $seedRow; $count = 0
      while ($queue.Count -gt 0) {
        $current = $queue.Dequeue()
        $currentRow = [int][Math]::Floor($current / $columns)
        $currentColumn = $current - ($currentRow * $columns)
        $minimumColumn = [Math]::Min($minimumColumn, $currentColumn)
        $maximumColumn = [Math]::Max($maximumColumn, $currentColumn)
        $minimumRow = [Math]::Min($minimumRow, $currentRow)
        $maximumRow = [Math]::Max($maximumRow, $currentRow)
        $count += 1
        foreach ($delta in @(@(-1,0), @(1,0), @(0,-1), @(0,1))) {
          $nextColumn = $currentColumn + $delta[0]; $nextRow = $currentRow + $delta[1]
          if ($nextColumn -lt 0 -or $nextRow -lt 0 -or $nextColumn -ge $columns -or $nextRow -ge $rows) { continue }
          $next = ($nextRow * $columns) + $nextColumn
          if ($mask[$next] -and -not $seen[$next]) { $seen[$next] = $true; $queue.Enqueue($next) }
        }
      }
      $left = [int]$region.left + ($minimumColumn * $step)
      $top = [int]$region.top + ($minimumRow * $step)
      $width = (($maximumColumn - $minimumColumn) + 1) * $step
      $height = (($maximumRow - $minimumRow) + 1) * $step
      if ($count -ge 50 -and $width -ge [Math]::Max(38, $frame.width * 0.025) -and
        $width -le ($frame.width * 0.18) -and $height -ge 20 -and $height -le ($frame.height * 0.10) -and
        ([double]$width / [double]$height) -ge 1.3 -and ([double]$width / [double]$height) -le 7.0) {
        $greenRatio = Get-VisualSendGreenRatio $frame $left $top ($left + $width) ($top + $height)
        if ($greenRatio -ge 0.35) {
          [void]$found.Add(@{ x = [int]($left + ($width / 2)); y = [int]($top + ($height / 2)); width = $width; height = $height; greenRatio = $greenRatio; source = "green_component" })
        }
      }
    }
  }
  return @($found.ToArray())
}

function Find-VisualSendButton($frame) {
  $region = @{
    left = [double]($frame.width * 0.70)
    top = [double]($frame.height * 0.74)
    width = [double]($frame.width * 0.29)
    height = [double]($frame.height * 0.25)
  }
  $ocr = Get-MomentsScaledOcrObservation $frame $region 3
  if ($ocr.ok) {
    $labelMatches = New-Object System.Collections.Generic.List[object]
    foreach ($word in @($ocr.words)) {
      if ((Normalize-VisualSendText ([string]$word.text)) -cne "发送") { continue }
      $x = [int]($region.left + [double]$word.bounds.left + ([double]$word.bounds.width / 2.0))
      $y = [int]($region.top + [double]$word.bounds.top + ([double]$word.bounds.height / 2.0))
      $halfWidth = [int][Math]::Max(24, [double]$word.bounds.width * 2.2)
      $halfHeight = [int][Math]::Max(14, [double]$word.bounds.height * 1.5)
      $ratio = Get-VisualSendGreenRatio $frame ($x - $halfWidth) ($y - $halfHeight) ($x + $halfWidth) ($y + $halfHeight)
      if ($ratio -ge 0.18 -and $x -ge ($frame.width * 0.70) -and $y -ge ($frame.height * 0.74)) {
        [void]$labelMatches.Add(@{ x = $x; y = $y; source = "ocr_send_label"; greenRatio = $ratio })
      }
    }
    if ($labelMatches.Count -eq 1) { return @{ ok = $true; point = $labelMatches[0] } }
  }
  $components = @(Find-VisualSendGreenComponents $frame $region | Where-Object {
    $componentRight = [double]$_.x + ([double]$_.width / 2.0)
    $componentBottom = [double]$_.y + ([double]$_.height / 2.0)
    $_.x -ge ($frame.width * 0.82) -and $_.y -ge ($frame.height * 0.83) -and
      $componentRight -ge ($frame.width * 0.91) -and $componentRight -le ($frame.width * 0.995) -and
      $componentBottom -ge ($frame.height * 0.86) -and $componentBottom -le ($frame.height * 0.995)
  })
  if ($components.Count -ne 1) { return @{ ok = $false; reason = "visual_send_button_not_unique" } }
  return @{ ok = $true; point = $components[0] }
}

function Test-VisualSendOwnedPoint($lock, [int]$x, [int]$y) {
  $point = New-Object Win32WechatVisualAutoReply+POINT
  $point.X = [int]($lock.rect.Left + $x); $point.Y = [int]($lock.rect.Top + $y)
  $hit = [Win32WechatVisualAutoReply]::WindowFromPoint($point)
  if ($hit -eq [IntPtr]::Zero -or [Win32WechatVisualAutoReply]::GetAncestor($hit, 2) -ne $lock.hWnd) { return $false }
  [uint32]$hitPid = 0
  [void][Win32WechatVisualAutoReply]::GetWindowThreadProcessId($hit, [ref]$hitPid)
  return [int]$hitPid -eq $lock.pid
}

function Test-VisualSendPointInWindow($lock, [int]$x, [int]$y) {
  $width = [int]($lock.rect.Right - $lock.rect.Left)
  $height = [int]($lock.rect.Bottom - $lock.rect.Top)
  return $x -ge 0 -and $y -ge 0 -and $x -lt $width -and $y -lt $height
}

function Test-VisualSendInputLease {
  return $script:VisualSendExpectedInputTick -ne [uint32]::MaxValue -and
    [Win32WechatVisualAutoReply]::GetLastInputTick() -eq $script:VisualSendExpectedInputTick
}

function Update-VisualSendInputLease {
  $script:VisualSendExpectedInputTick = [Win32WechatVisualAutoReply]::GetLastInputTick()
  return $script:VisualSendExpectedInputTick -ne [uint32]::MaxValue
}

function Set-VisualSendOwnedCursor($lock, [int]$relativeX, [int]$relativeY) {
  if (-not (Test-VisualSendInputLease) -or
      [Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $lock.hWnd -or
      -not (Test-VisualSendOwnedPoint $lock $relativeX $relativeY)) { return $false }
  $screenX = [int]($lock.rect.Left + $relativeX)
  $screenY = [int]($lock.rect.Top + $relativeY)
  if (-not [Win32WechatVisualAutoReply]::SetCursorPos($screenX, $screenY)) { return $false }
  $actual = New-Object Win32WechatVisualAutoReply+POINT
  $cursorVerified = [Win32WechatVisualAutoReply]::GetCursorPos([ref]$actual) -and
    [Math]::Abs($actual.X - $screenX) -le 1 -and [Math]::Abs($actual.Y - $screenY) -le 1 -and
    [Win32WechatVisualAutoReply]::GetForegroundWindow() -eq $lock.hWnd -and
    (Test-VisualSendOwnedPoint $lock $relativeX $relativeY)
  return $cursorVerified -and (Test-VisualSendInputLease)
}

function Invoke-VisualSendComposerClick($lock, [int]$relativeX, [int]$relativeY) {
  if (-not (Set-VisualSendOwnedCursor $lock $relativeX $relativeY) -or
      -not (Test-VisualSendInputLease) -or
      [Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $lock.hWnd -or
      -not (Test-VisualSendOwnedPoint $lock $relativeX $relativeY)) { return $false }
  $screenX = [int]($lock.rect.Left + $relativeX)
  $screenY = [int]($lock.rect.Top + $relativeY)
  if (-not [Win32WechatVisualAutoReply]::AtomicMouseClick($screenX, $screenY) -or
      -not (Update-VisualSendInputLease)) { return $false }
  Start-Sleep -Milliseconds 90
  return (Test-VisualSendInputLease) -and
    [Win32WechatVisualAutoReply]::GetForegroundWindow() -eq $lock.hWnd -and
    (Test-VisualSendOwnedPoint $lock $relativeX $relativeY)
}

function Invoke-VisualSendKeys($lock, [int]$relativeX, [int]$relativeY, [string]$keys) {
  # Ctrl+A/C also serve the post-click receipt. Never call it unsent from that path.
  if ($keys -in @("^v", "{BACKSPACE}") -and -not [Win32WechatVisualAutoReply]::Responds($lock.hWnd)) {
    Write-VisualSendResult @{ ok = $false; reason = "wechat_window_unresponsive"; sendAttempted = $false }
  }
  if (-not (Test-VisualSendInputLease) -or
      [Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $lock.hWnd -or
      -not (Test-VisualSendOwnedPoint $lock $relativeX $relativeY)) { return $false }
  $sent = switch ($keys) {
    "^a" { [Win32WechatVisualAutoReply]::SendControlChord(0x41) }
    "^c" { [Win32WechatVisualAutoReply]::SendControlChord(0x43) }
    "^v" { [Win32WechatVisualAutoReply]::SendControlChord(0x56) }
    "{BACKSPACE}" { [Win32WechatVisualAutoReply]::SendVirtualKey(0x08) }
    default { $false }
  }
  if (-not $sent) { [System.Windows.Forms.SendKeys]::SendWait($keys) }
  if (-not (Update-VisualSendInputLease)) { return $false }
  Start-Sleep -Milliseconds 25
  return (Test-VisualSendInputLease) -and
    [Win32WechatVisualAutoReply]::GetForegroundWindow() -eq $lock.hWnd -and
    (Test-VisualSendOwnedPoint $lock $relativeX $relativeY)
}

function Read-VisualSendDraft($lock, [bool]$receiptOnly = $false) {
  $width = [double]($lock.rect.Right - $lock.rect.Left)
  $height = [double]($lock.rect.Bottom - $lock.rect.Top)
  $relativeX = [int]($width * 0.64)
  $relativeY = [int]($height * 0.87)
  if ([Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $lock.hWnd -or
      -not (Test-VisualSendOwnedPoint $lock $relativeX $relativeY)) {
    return @{ ok = $false; empty = $false; exact = $false; stage = "point_not_owned" }
  }
  $oldClipboard = ""
  try { $oldClipboard = [string](Get-Clipboard -Raw -ErrorAction SilentlyContinue) } catch {}
  $sentinel = "__XIAOXI_VISUAL_EMPTY_" + [Guid]::NewGuid().ToString("N")
  $clipboardOwned = $false
  $readStage = "focus_failed"
  try {
    if (-not (Invoke-VisualSendComposerClick $lock $relativeX $relativeY)) { return @{ ok = $false; empty = $false; exact = $false; stage = $readStage } }
    if ([Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $lock.hWnd -or
        -not (Test-VisualSendOwnedPoint $lock $relativeX $relativeY)) { return @{ ok = $false; empty = $false; exact = $false; stage = "point_not_owned" } }
    $readStage = "clipboard_failed"
    Set-Clipboard -Value $sentinel
    $clipboardOwned = $true
    $readStage = "select_failed"
    if (-not (Invoke-VisualSendKeys $lock $relativeX $relativeY "^a")) { return @{ ok = $false; empty = $false; exact = $false; stage = $readStage } }
    Start-Sleep -Milliseconds 45
    $readStage = "copy_failed"
    if (-not (Invoke-VisualSendKeys $lock $relativeX $relativeY "^c")) { return @{ ok = $false; empty = $false; exact = $false; stage = $readStage } }
    Start-Sleep -Milliseconds 150
    if ($receiptOnly -and -not (Test-VisualSendInputLease)) {
      return @{ ok = $false; empty = $false; exact = $false; stage = "input_lease_changed" }
    }
    if ($receiptOnly -and ([Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $lock.hWnd -or
        -not (Test-VisualSendOwnedPoint $lock $relativeX $relativeY))) {
      return @{ ok = $false; empty = $false; exact = $false; stage = "point_not_owned" }
    }
    $readStage = "clipboard_failed"
    $copied = [string](Get-Clipboard -Raw -ErrorAction Stop)
    return @{
      ok = $true
      empty = $copied -ceq $sentinel
      exact = (Normalize-VisualSendDraftText $copied) -ceq (Normalize-VisualSendDraftText $expectedReply)
      stage = $(if ($copied -ceq $sentinel) { "empty" } else { "nonempty" })
    }
  } catch {
    return @{ ok = $false; empty = $false; exact = $false; stage = $readStage }
  } finally {
    if ($clipboardOwned -and (Test-VisualSendInputLease) -and
        [Win32WechatVisualAutoReply]::GetForegroundWindow() -eq $lock.hWnd -and
        (Test-VisualSendOwnedPoint $lock $relativeX $relativeY)) {
      try { Set-Clipboard -Value $oldClipboard } catch {}
    }
  }
}

function Confirm-VisualSendReceipt {
  # Called only after the exact draft, fresh target binding and send click.
  # Keep that short input lease: never acquire a new lease to inspect a possibly
  # different chat. Read the consumed draft before slow full-window OCR.
  $receipt = @{
    stage = "window_lock"; code = "window_unavailable"; draft_read_stage = "not_started"
    conversation_verified = $false; draft_read_ok = $false; draft_consumed = $false
    input_lease_valid = $false; bubble_verified = $false; verification_attempts = 0
  }
  $result = @{ ok = $false; verificationMode = ""; receipt = $receipt }
  try {
    $postLock = Get-VisualSendLock
    if (-not $postLock.ok) { return $result }
    $receipt.stage = "draft_read"
    $receipt.input_lease_valid = [bool](Test-VisualSendInputLease)
    if ($receipt.input_lease_valid) {
      $afterDraft = Read-VisualSendDraft $postLock $true
      $receipt.input_lease_valid = [bool](Test-VisualSendInputLease)
      $receipt.draft_read_stage = [string]$afterDraft.stage
      $receipt.draft_read_ok = $afterDraft.ok -eq $true
      $receipt.conversation_verified = $receipt.input_lease_valid
      $receipt.draft_consumed = $receipt.draft_read_ok -and $afterDraft.empty -and $receipt.conversation_verified
      if ($receipt.draft_consumed) {
        $receipt.code = "draft_consumed"
        $result.ok = $true
        $result.verificationMode = "draft_consumed_same_header"
        return $result
      }
    } else {
      $receipt.draft_read_stage = "input_lease_changed"
    }

    # Secondary evidence is observation only. Losing the input lease must not
    # authorize another click, paste or send, nor imply that sending failed.
    $receipt.stage = "bubble_read"
    for ($attempt = 1; $attempt -le 4; $attempt++) {
      $receipt.verification_attempts = $attempt
      $postLock = Get-VisualSendLock
      if (-not $postLock.ok) { $receipt.code = "window_unavailable"; return $result }
      $verifyFrame = Get-VisualSendFrame $postLock
      $receipt.code = "frame_unavailable"
      if ($verifyFrame.ok) {
        try {
          $verifyDpi = Get-VisualSendWindowDpi $postLock.hWnd
          $verifySidebarRight = Get-VisualSendSidebarRight ([double]$verifyFrame.width) $verifyDpi $verifyFrame
          $receipt.input_lease_valid = [bool](Test-VisualSendInputLease)
          $receipt.conversation_verified = $receipt.input_lease_valid
          if (-not $receipt.conversation_verified) {
            # No continuity proof: require a fresh title or selected-row proof
            # from this same frame, never the message_driven pre-send shortcut.
            $header = Test-VisualSendConversation $verifyFrame
            if ([string]$header.state -ceq "different") {
              $receipt.code = "conversation_changed"
              return $result
            }
            $receipt.conversation_verified = [string]$header.state -ceq "matched"
            if (-not $receipt.conversation_verified) {
              $selectedRow = Test-VisualSendSelectedSidebarConversation $verifyFrame $verifySidebarRight $verifyDpi
              $receipt.conversation_verified = $selectedRow.ok -eq $true
            }
          }
          $receipt.code = "conversation_unresolved"
          if ($receipt.conversation_verified) {
            $bubbleEvidence = Get-VisualSendOutgoingBubbleEvidence $verifyFrame $verifySidebarRight
            $receipt.bubble_verified = $bubbleEvidence.ok -eq $true
            $receipt.observed_text = [string]$bubbleEvidence.observed_text
            $receipt.match_mode = [string]$bubbleEvidence.match_mode
            $receipt.edit_distance = [int]$bubbleEvidence.edit_distance
            $receipt.maximum_length = [int]$bubbleEvidence.maximum_length
            $receipt.code = "bubble_unresolved"
            if ($receipt.bubble_verified) {
              $receipt.code = "bubble_verified"
              $result.ok = $true
              $result.verificationMode = "visual_message_bubble"
              return $result
            }
          }
        } finally {
          # Releasing a captured frame cannot reverse an established receipt.
          try { Close-MomentsVisualFrame $verifyFrame } catch {}
        }
      }
      if ($attempt -lt 4) { Start-Sleep -Milliseconds 250 }
    }
  } catch {
    $receipt.code = "receipt_exception"
  }
  return $result
}

function Write-VisualSendDraft($lock) {
  $width = [double]($lock.rect.Right - $lock.rect.Left)
  $height = [double]($lock.rect.Bottom - $lock.rect.Top)
  $relativeX = [int]($width * 0.64)
  $relativeY = [int]($height * 0.87)
  if (-not (Test-VisualSendOwnedPoint $lock $relativeX $relativeY) -or
    [Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $lock.hWnd) {
    return @{ ok = $false; exact = $false; stage = "composer_target_not_owned" }
  }
  $x = [int]($lock.rect.Left + $relativeX)
  $y = [int]($lock.rect.Top + $relativeY)
  $oldClipboard = ""
  try { $oldClipboard = [string](Get-Clipboard -Raw -ErrorAction SilentlyContinue) } catch {}
  $clipboardOwned = $false
  try {
    if (-not (Invoke-VisualSendComposerClick $lock $relativeX $relativeY)) { return @{ ok = $false; exact = $false; stage = "composer_focus_failed" } }
    if (-not (Invoke-VisualSendKeys $lock $relativeX $relativeY "^a")) { return @{ ok = $false; exact = $false; stage = "composer_select_all_failed" } }
    if ([Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $lock.hWnd -or
        -not (Test-VisualSendOwnedPoint $lock $relativeX $relativeY)) { return @{ ok = $false; exact = $false; stage = "composer_focus_lost" } }
    try { Set-Clipboard -Value $expectedReply } catch { return @{ ok = $false; exact = $false; stage = "clipboard_write_failed" } }
    $clipboardOwned = $true
    Start-Sleep -Milliseconds 60
    if (-not (Invoke-VisualSendKeys $lock $relativeX $relativeY "^v")) { return @{ ok = $false; exact = $false; stage = "draft_paste_failed" } }
    Start-Sleep -Milliseconds 260
  } catch {
    return @{ ok = $false; exact = $false; stage = "draft_write_exception" }
  } finally {
    if ($clipboardOwned -and (Test-VisualSendInputLease) -and
        [Win32WechatVisualAutoReply]::GetForegroundWindow() -eq $lock.hWnd -and
        (Test-VisualSendOwnedPoint $lock $relativeX $relativeY)) {
      try { Set-Clipboard -Value $oldClipboard } catch {}
    }
  }
  if ([Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $lock.hWnd) {
    return @{ ok = $false; exact = $false; stage = "composer_focus_lost" }
  }
  $readback = Read-VisualSendDraft $lock
  if (-not $readback.ok) { return @{ ok = $false; exact = $false; stage = "draft_readback_failed" } }
  if (-not $readback.exact) { return @{ ok = $false; exact = $false; stage = "draft_readback_mismatch" } }
  return @{ ok = $true; exact = $true; stage = "draft_verified" }
}

function Clear-VisualSendDraft($lock) {
  if ([Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $lock.hWnd) { return $false }
  $width = [double]($lock.rect.Right - $lock.rect.Left)
  $height = [double]($lock.rect.Bottom - $lock.rect.Top)
  $relativeX = [int]($width * 0.64)
  $relativeY = [int]($height * 0.87)
  if (-not (Test-VisualSendOwnedPoint $lock $relativeX $relativeY)) { return $false }
  try {
    if (-not (Invoke-VisualSendComposerClick $lock $relativeX $relativeY)) { return $false }
    if (-not (Invoke-VisualSendKeys $lock $relativeX $relativeY "^a")) { return $false }
    if (-not (Invoke-VisualSendKeys $lock $relativeX $relativeY "{BACKSPACE}")) { return $false }
    Start-Sleep -Milliseconds 120
    $readback = Read-VisualSendDraft $lock
    return $readback.ok -and $readback.empty
  } catch {
    return $false
  }
}

function Get-VisualSendOutgoingBubbleEvidence($frame, [double]$sidebarRight) {
  $chatBottom = Get-VisualSendChatBottom $frame $sidebarRight
  $ocr = Get-MomentsResampledOcrObservation $frame @{ left = 0.0; top = 0.0; width = [double]$frame.width; height = [double]$frame.height } $script:VisualSendOcrFactor
  if (-not $ocr.ok) { return @{ ok = $false; observed_text = ""; match_mode = "ocr_unavailable"; edit_distance = -1; maximum_length = 0 } }
  $messageLines = New-Object System.Collections.Generic.List[object]
  foreach ($line in @($ocr.lines)) {
    if ($line -eq $null -or -not (Test-VisualSendPureMessageText ([string]$line.text))) { continue }
    $left = [double]$line.bounds.left
    $top = [double]$line.bounds.top
    if ($left -lt ($sidebarRight + 14.0) -or $left -ge ([double]$frame.width * 0.982) -or
        $top -lt ([double]$frame.height * 0.13) -or $top -gt $chatBottom) { continue }
    [void]$messageLines.Add([pscustomobject]@{
      text = Normalize-VisualSendText ([string]$line.text)
      left = $left
      top = $top
      width = [double]$line.bounds.width
      height = [double]$line.bounds.height
    })
  }
  return Get-VisualSendOutgoingLineEvidence $frame @($messageLines.ToArray()) $expectedReply $sidebarRight
}

function Test-VisualSendOutgoingBubble($frame, [double]$sidebarRight) {
  return [bool](Get-VisualSendOutgoingBubbleEvidence $frame $sidebarRight).ok
}

$lock = Get-VisualSendLock
if (-not $lock.ok) {
  Write-VisualSendResult @{ ok = $false; reason = $lock.reason; sendAttempted = $false; conversationVerified = $false; draftVerified = $false }
}
[uint32]$currentInputTick = [Win32WechatVisualAutoReply]::GetLastInputTick()
[uint32]$providedInputTick = 0
if ($phase -ceq "draft" -and [uint32]::TryParse($expectedInputTickText, [ref]$providedInputTick)) {
  $script:VisualSendExpectedInputTick = $providedInputTick
  if (-not (Test-VisualSendInputLease)) {
    Write-VisualSendResult @{ ok = $false; reason = "visual_send_external_input_detected"; sendAttempted = $false; conversationVerified = $false; draftVerified = $false; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
  }
} else {
  # The draft and final click run in separate short-lived processes. Last-input
  # ticks are global Windows activity, not proof that this locked WeChat chat
  # changed. Re-check the concrete target, draft and send button below instead.
  $script:VisualSendExpectedInputTick = $currentInputTick
}
$frame = Get-VisualSendFrame $lock
if (-not $frame.ok) {
  Write-VisualSendResult @{ ok = $false; reason = $frame.reason; sendAttempted = $false; conversationVerified = $false; draftVerified = $false; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
}
try {
  $dpi = Get-VisualSendWindowDpi $lock.hWnd
  # The same OCR calibration as the scan that found the message, so it reads the same here.
  $script:VisualSendOcrFactor = Get-MomentsTextOcrFactor ([double]$dpi / 96.0) ([double]$frame.width) ([double]$frame.height)
  $sidebarRight = Get-VisualSendSidebarRight ([double]$frame.width) $dpi $frame
  $binding = Get-VisualSendConversationBinding $frame $sidebarRight $dpi
  if (-not $binding.ok) {
    Write-VisualSendResult @{ ok = $false; reason = $binding.reason; sendAttempted = $false; conversationVerified = $false; conversationState = [string]$binding.headerState; draftVerified = $false; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
  }
  if (@("preflight", "draft") -contains $phase) {
    $liveIncoming = Get-VisualSendLatestIncomingEvidence $frame $sidebarRight $dpi
    # An unreadable latest bubble is uncertainty, not a change: WeChat's records settle it. A bubble
    # read as ours or as a different message still stops the reply.
    $liveIncomingVerified = [string]$liveIncoming.state -ceq "matched" -or
      ($incomingConfirmedByRecords -and [string]$liveIncoming.state -ceq "ocr_unresolved")
    # Never reuse the occurrence observed before DeepSeek generation. Even a
    # matched header must still show the expected latest customer bubble now.
    if (-not $liveIncomingVerified) {
      $incomingChangeKind = if ([string]$liveIncoming.state -ceq "proven_different") { "proven_different" } else { "ocr_unresolved" }
      $incomingReason = if ($incomingChangeKind -ceq "proven_different") { "visual_send_incoming_changed" } else { "visual_send_incoming_ocr_unresolved" }
      Write-VisualSendResult @{ ok = $false; reason = $incomingReason; incomingChangeKind = $incomingChangeKind; composerTouched = $false; sendAttempted = $false; conversationVerified = $true; conversationState = [string]$binding.headerState; incomingVerified = $false; draftVerified = $false; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
    }
  }
  if ($phase -ceq "preflight") {
    Write-VisualSendResult @{ ok = $true; sendAttempted = $false; conversationVerified = $true; conversationState = [string]$binding.headerState; incomingVerified = $true; draftVerified = $false; verificationMode = $("visual_preflight_{0}" -f $binding.proof); inputTick = [Win32WechatVisualAutoReply]::GetLastInputTick(); pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
  }
  if ($phase -ceq "draft") {
    $written = Write-VisualSendDraft $lock
    if (-not $written.ok) {
      Write-VisualSendResult @{ ok = $false; reason = "visual_send_draft_input_failed"; draftStage = [string]$written.stage; sendAttempted = $false; conversationVerified = $true; conversationState = [string]$binding.headerState; draftVerified = $false; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
    }
    Write-VisualSendResult @{ ok = $true; draftStage = [string]$written.stage; sendAttempted = $false; conversationVerified = $true; conversationState = [string]$binding.headerState; incomingVerified = $true; draftVerified = $true; verificationMode = $("visual_draft_{0}" -f $binding.proof); inputTick = [Win32WechatVisualAutoReply]::GetLastInputTick(); pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
  }
} finally {
  Close-MomentsVisualFrame $frame
}

if ($phase -cne "send") {
  Write-VisualSendResult @{ ok = $false; reason = "visual_send_phase_invalid"; sendAttempted = $false; conversationVerified = $true; draftVerified = $false; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
}

$draft = Read-VisualSendDraft $lock
if (-not $draft.ok -or -not $draft.exact -or [Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $lock.hWnd) {
  Write-VisualSendResult @{ ok = $false; reason = "visual_send_draft_not_verified"; sendAttempted = $false; conversationVerified = $true; draftVerified = $false; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
}

$fresh = Get-VisualSendFrame $lock
if (-not $fresh.ok) {
  Write-VisualSendResult @{ ok = $false; reason = $fresh.reason; sendAttempted = $false; conversationVerified = $true; draftVerified = $true; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
}
$button = $null
try {
  $freshDpi = Get-VisualSendWindowDpi $lock.hWnd
  $freshSidebarRight = Get-VisualSendSidebarRight ([double]$fresh.width) $freshDpi $fresh
  $freshBinding = Get-VisualSendConversationBinding $fresh $freshSidebarRight $freshDpi
  if (-not $freshBinding.ok) {
    [void](Clear-VisualSendDraft $lock)
    Write-VisualSendResult @{ ok = $false; reason = $freshBinding.reason; sendAttempted = $false; conversationVerified = $false; conversationState = [string]$freshBinding.headerState; draftVerified = $true; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
  }
  $button = Find-VisualSendButton $fresh
  if (-not $button.ok) {
    [void](Clear-VisualSendDraft $lock)
    Write-VisualSendResult @{ ok = $false; reason = $button.reason; sendAttempted = $false; conversationVerified = $true; draftVerified = $true; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
  }
} finally {
  Close-MomentsVisualFrame $fresh
}

if ([Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $lock.hWnd -or
  -not (Test-VisualSendPointInWindow $lock ([int]$button.point.x) ([int]$button.point.y))) {
  [void](Clear-VisualSendDraft $lock)
  Write-VisualSendResult @{ ok = $false; reason = "visual_send_button_not_owned"; sendAttempted = $false; conversationVerified = $true; draftVerified = $true; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
}
if (-not [Win32WechatVisualAutoReply]::Responds($lock.hWnd)) {
  Write-VisualSendResult @{ ok = $false; reason = "wechat_window_unresponsive"; sendAttempted = $false; draftVerified = $true }
}
$screenX = [int]($lock.rect.Left + [int]$button.point.x)
$screenY = [int]($lock.rect.Top + [int]$button.point.y)
$oldPoint = New-Object Win32WechatVisualAutoReply+POINT
[void][Win32WechatVisualAutoReply]::GetCursorPos([ref]$oldPoint)
$moved = [Win32WechatVisualAutoReply]::SetCursorPos($screenX, $screenY)
Start-Sleep -Milliseconds 50
$actualPoint = New-Object Win32WechatVisualAutoReply+POINT
$cursorExact = $moved -and [Win32WechatVisualAutoReply]::GetCursorPos([ref]$actualPoint) -and
  [Math]::Abs($actualPoint.X - $screenX) -le 1 -and [Math]::Abs($actualPoint.Y - $screenY) -le 1
if (-not $cursorExact -or [Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $lock.hWnd -or
  -not (Test-VisualSendPointInWindow $lock ([int]$button.point.x) ([int]$button.point.y))) {
  [void][Win32WechatVisualAutoReply]::SetCursorPos($oldPoint.X, $oldPoint.Y)
  [void](Clear-VisualSendDraft $lock)
  Write-VisualSendResult @{ ok = $false; reason = "visual_send_cursor_not_verified"; sendAttempted = $false; conversationVerified = $true; draftVerified = $true; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
}

if ([Win32WechatVisualAutoReply]::GetForegroundWindow() -ne $lock.hWnd -or
    -not (Test-VisualSendPointInWindow $lock ([int]$button.point.x) ([int]$button.point.y))) {
  [void](Clear-VisualSendDraft $lock)
  Write-VisualSendResult @{ ok = $false; reason = "visual_send_button_not_owned"; sendAttempted = $false; conversationVerified = $true; draftVerified = $true; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
}
$sendAttempted = $true
if (-not [Win32WechatVisualAutoReply]::AtomicMouseClick($screenX, $screenY)) {
  Write-VisualSendResult @{ ok = $false; reason = "visual_send_outcome_unknown"; outcomeUnknown = $true; sendAttempted = $true; conversationVerified = $true; draftVerified = $true; receipt = @{ stage = "click"; code = "click_incomplete" }; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64() }
}
[void](Update-VisualSendInputLease)
Start-Sleep -Milliseconds 350
$confirmation = Confirm-VisualSendReceipt
# Cursor restoration is cleanup, not receipt evidence. Do it after confirming,
# and do not overwrite a cursor the operator has since taken control of.
try {
  if ((Test-VisualSendInputLease) -and [Win32WechatVisualAutoReply]::GetForegroundWindow() -eq $lock.hWnd) {
    [void][Win32WechatVisualAutoReply]::SetCursorPos($oldPoint.X, $oldPoint.Y)
  }
} catch {}
$finalResult = @{
  ok = $confirmation.ok; sendAttempted = $true; draftVerified = $true
  conversationVerified = $confirmation.receipt.conversation_verified
  draftConsumed = $confirmation.receipt.draft_consumed; bubbleVerified = $confirmation.receipt.bubble_verified
  verificationAttempts = $confirmation.receipt.verification_attempts; verificationMode = $confirmation.verificationMode
  receipt = $confirmation.receipt; pid = $lock.pid; hWnd = $lock.hWnd.ToInt64()
}
if (-not $confirmation.ok) { $finalResult.reason = "visual_send_outcome_unknown"; $finalResult.outcomeUnknown = $true }
Write-VisualSendResult $finalResult
`;

function visualSendEnvironment(options, phase) {
  return {
    XIAOXI_VISUAL_SEND_PID: String(options.pid ?? ""),
    XIAOXI_VISUAL_SEND_HWND: String(options.hWnd ?? ""),
    XIAOXI_VISUAL_SEND_CONVERSATION: String(options.conversation ?? ""),
    XIAOXI_VISUAL_SEND_CONVERSATION_EVIDENCE: String(options.conversationEvidence ?? options.conversation ?? ""),
    XIAOXI_VISUAL_SEND_EXACT_CONVERSATION_MATCH: options.exactConversationMatch === true ? "1" : "",
    XIAOXI_VISUAL_SEND_MESSAGE_DRIVEN: options.messageDriven === true ? "1" : "",
    XIAOXI_VISUAL_SEND_SENDER_CONFIRMED: options.senderConfirmedByRecords === true ? "1" : "",
    XIAOXI_VISUAL_SEND_INCOMING_CONFIRMED: options.incomingConfirmedByRecords === true ? "1" : "",
    XIAOXI_VISUAL_SEND_EARLIER_OUTGOING: Buffer.from(JSON.stringify((Array.isArray(options.recordedEarlierOutgoing) ? options.recordedEarlierOutgoing : [])
      .slice(-3).map((text) => String(text).slice(0, 500))), "utf8").toString("base64"),
    XIAOXI_VISUAL_SEND_ALLOWED_NAMES: JSON.stringify(Array.isArray(options.conversationAliases) ? options.conversationAliases : [options.conversation].filter(Boolean)),
    XIAOXI_VISUAL_SEND_INCOMING: String(options.incomingMessage ?? ""),
    XIAOXI_VISUAL_SEND_INCOMING_SIGNATURE: String(options.incomingMessageSignature ?? ""),
    XIAOXI_VISUAL_SEND_REPLY: String(options.reply ?? ""),
    XIAOXI_VISUAL_SEND_PHASE: phase,
    XIAOXI_VISUAL_SEND_EXPECTED_INPUT_TICK: String(options.expectedInputTick ?? "")
  };
}

function localExceptionDetails(error) {
  return {
    name: String(error?.name || "Error"),
    message: String(error?.message || error || ""),
    code: String(error?.code || ""),
    stack: String(error?.stack || "")
  };
}

function sanitizeVisualSendWorkerDiagnostics(value) {
  if (!value || typeof value !== "object") return undefined;
  const worker = {};
  const exitCode = Number(value.exit_code);
  if (Number.isInteger(exitCode)) worker.exit_code = exitCode;
  const errorCode = String(value.error_code ?? "").trim();
  if (/^[A-Za-z0-9_.:-]{1,80}$/u.test(errorCode)) worker.error_code = errorCode;
  for (const field of ["timeout_ms", "elapsed_ms", "stdout_bytes", "stderr_bytes"]) {
    const numericValue = Number(value[field]);
    if (Number.isFinite(numericValue) && numericValue >= 0) worker[field] = Math.trunc(numericValue);
  }
  for (const field of ["kill_accepted", "grace_exceeded"]) {
    if (typeof value[field] === "boolean") worker[field] = value[field];
  }
  const terminationReason = String(value.termination_reason ?? "").trim();
  if (/^[A-Za-z0-9_.:-]{1,80}$/u.test(terminationReason)) worker.termination_reason = terminationReason;
  if (typeof value.stderr === "string") {
    worker.stderr_bytes = Buffer.byteLength(value.stderr, "utf8");
    worker.stderr_sha256 = createHash("sha256").update(value.stderr, "utf8").digest("hex");
  }
  return Object.keys(worker).length ? worker : undefined;
}

function createVisualSendDiagnostics(phase, timings, workerResult) {
  const worker = sanitizeVisualSendWorkerDiagnostics(workerResult?.diagnostics);
  const receipt = sanitizeVisualSendReceipt(workerResult?.receipt);
  const observedText = typeof workerResult?.receipt?.observed_text === "string"
    ? workerResult.receipt.observed_text.slice(0, 4_000)
    : "";
  const receiptEvidence = observedText ? {
    observed_text: observedText,
    match_mode: String(workerResult.receipt.match_mode || "").slice(0, 80),
    edit_distance: Number.isInteger(Number(workerResult.receipt.edit_distance)) ? Number(workerResult.receipt.edit_distance) : undefined,
    maximum_length: Number.isInteger(Number(workerResult.receipt.maximum_length)) ? Number(workerResult.receipt.maximum_length) : undefined
  } : undefined;
  return {
    phase,
    timings,
    ...(receipt ? { receipt } : {}),
    ...(receiptEvidence ? { receipt_evidence: receiptEvidence } : {}),
    ...(worker ? { worker } : {}),
    ...(process.env.XIAOXI_INTERNAL_DIAGNOSTICS === "1" && workerResult && workerResult.ok !== true
      ? { raw_worker: scrubInternalDetails(workerResult) } : {})
  };
}

function normalizeVisualSendResult(result, fallback) {
  const incomingChangeKind = String(result?.incomingChangeKind ?? "");
  const draftStage = String(result?.draftStage ?? "").trim();
  return {
    ok: result?.ok === true,
    send_attempted: result?.sendAttempted === true,
    conversationVerified: result?.conversationVerified === true,
    draftVerified: result?.draftVerified === true,
    verificationMode: String(result?.verificationMode ?? ""),
    ...(typeof result?.draftConsumed === "boolean" ? { draftConsumed: result.draftConsumed } : {}),
    ...(typeof result?.bubbleVerified === "boolean" ? { bubbleVerified: result.bubbleVerified } : {}),
    ...(Number.isInteger(Number(result?.verificationAttempts)) ? { verificationAttempts: Number(result.verificationAttempts) } : {}),
    pid: Number(result?.pid ?? fallback.pid),
    hWnd: Number(result?.hWnd ?? fallback.hWnd),
    ...(result?.reason ? { reason: String(result.reason) } : {}),
    ...(result?.outcomeUnknown === true ? { outcomeUnknown: true } : {}),
    ...(String(result?.conversationState ?? "") ? { conversationState: String(result.conversationState) } : {}),
    ...(draftStage ? { draft_stage: draftStage } : {}),
    ...(["ocr_unresolved", "proven_different"].includes(incomingChangeKind) ? { incoming_change_kind: incomingChangeKind } : {}),
    ...(typeof result?.composerTouched === "boolean" ? { composer_touched: result.composerTouched } : {}),
    ...(result?.diagnostics && typeof result.diagnostics === "object" ? { diagnostics: result.diagnostics } : {})
  };
}

function createVisualAutoReplySender({
  powerShellRunner = runPowerShellAsync,
  draftInput = null
} = {}) {
  return async function sendVisualAutoReplyWithDependencies(options = {}) {
    const notifyTransition = (transition) => {
      try {
        options.onTransition?.(transition);
      } catch {
        // Progress reporting is best effort and must never change send safety.
      }
    };
    const pid = Number(options.pid);
    const hWnd = Number(options.hWnd);
    const conversation = String(options.conversation ?? "").trim();
    const conversationEvidence = String(options.conversationEvidence ?? conversation).trim();
    const conversationAliases = [...new Set((Array.isArray(options.conversationAliases) ? options.conversationAliases : [conversation])
      .map((value) => String(value ?? "").trim())
      .filter(Boolean))];
    if (!conversationAliases.includes(conversation)) conversationAliases.push(conversation);
    const incomingMessage = String(options.incomingMessage ?? "").trim();
    const incomingMessageSignature = String(options.incomingMessageSignature ?? "").trim().toLowerCase();
    const reply = String(options.reply ?? "");
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(hWnd) || hWnd <= 0
      || !conversation || !conversationEvidence || !conversationAliases.length || !reply.trim() || reply.length > 4000
      || (!incomingMessage && !/^[a-f0-9]{64}$/u.test(incomingMessageSignature))) {
      return normalizeVisualSendResult({ reason: "visual_send_context_invalid" }, { pid, hWnd });
    }
    const request = {
      ...options,
      pid,
      hWnd,
      conversation,
      conversationEvidence,
      conversationAliases,
      messageDriven: options.messageDriven === true,
      incomingMessage,
      incomingMessageSignature,
      reply
    };
    const timings = {};
    let draft;
    const draftStartedAt = Date.now();
    if (typeof draftInput === "function") {
      // An injected draft writer does not own the visual occurrence check, so
      // keep preflight only for this development seam. In production the
      // visual draft phase performs the same live check immediately before
      // writing; a separate full-frame OCR preflight would be redundant.
      const preflightStartedAt = Date.now();
      const preflight = await powerShellRunner(
        WECHAT_VISUAL_AUTO_REPLY_POWERSHELL,
        visualSendEnvironment(request, "preflight"),
        { ensure: false, sta: true, timeout: 45_000, diagnostics: true }
      );
      timings.preflight_ms = Date.now() - preflightStartedAt;
      if (!preflight?.ok || preflight.incomingVerified !== true) {
        return normalizeVisualSendResult({
          ...preflight,
          ok: false,
          reason: preflight?.reason || "visual_send_incoming_changed",
          conversationVerified: false,
          diagnostics: createVisualSendDiagnostics("preflight", timings, preflight)
        }, request);
      }
      draft = await draftInput(reply, { pid, hWnd });
    } else {
      draft = await powerShellRunner(
        WECHAT_VISUAL_AUTO_REPLY_POWERSHELL,
        visualSendEnvironment(request, "draft"),
        { ensure: false, sta: true, timeout: 45_000, diagnostics: true }
      );
    }
    timings.draft_ms = Date.now() - draftStartedAt;
    if (!draft?.ok || draft.draftVerified !== true) {
      return normalizeVisualSendResult({
        ...draft,
        reason: draft?.reason || draft?.draftCheck || "visual_send_draft_input_failed",
        conversationVerified: draft?.conversationVerified === true,
        diagnostics: createVisualSendDiagnostics("draft", timings, draft)
      }, request);
    }
    notifyTransition("prepared");
    request.expectedInputTick = Number.isInteger(Number(draft.inputTick)) ? Number(draft.inputTick) : undefined;

    const beforeSendStartedAt = Date.now();
    if (typeof options.beforeSend === "function") {
      let allowed;
      try {
        allowed = await options.beforeSend({ pid, hWnd, conversation, incomingMessage: String(options.incomingMessage ?? ""), reply });
      } catch (error) {
        timings.before_send_ms = Date.now() - beforeSendStartedAt;
        return normalizeVisualSendResult({
          reason: "visual_send_before_send_failed",
          conversationVerified: true,
          draftVerified: true,
          composerTouched: true,
          draftStage: draft.draftStage || "draft_verified",
          diagnostics: { phase: "before_send", timings, raw_exception: localExceptionDetails(error) }
        }, request);
      }
      if (allowed === false || allowed?.ok === false) {
        timings.before_send_ms = Date.now() - beforeSendStartedAt;
        return normalizeVisualSendResult({
          reason: "visual_send_cancelled",
          conversationVerified: true,
          draftVerified: true,
          diagnostics: { phase: "before_send", timings }
        }, request);
      }
    }
    timings.before_send_ms = Date.now() - beforeSendStartedAt;

    let sent;
    const sendStartedAt = Date.now();
    try {
      sent = await powerShellRunner(
        WECHAT_VISUAL_AUTO_REPLY_POWERSHELL,
        visualSendEnvironment(request, "send"),
        { ensure: false, sta: true, timeout: 75_000, diagnostics: true }
      );
    } catch (error) {
      // The click lives inside this final phase, so a timeout/rejection cannot
      // prove that nothing was sent. Report an attempted unknown outcome and
      // let the controller fence the turn instead of retrying.
      sent = {
        ok: false,
        reason: "visual_send_outcome_unknown",
        outcomeUnknown: true,
        sendAttempted: true,
        conversationVerified: true,
        draftVerified: true,
        receipt: { stage: "worker", code: "worker_failed" },
        diagnostics: { raw_exception: localExceptionDetails(error) },
        pid,
        hWnd
      };
    }
    timings.send_ms = Date.now() - sendStartedAt;
    timings.total_ms = Object.values(timings).reduce((total, value) => total + Math.max(0, Number(value) || 0), 0);
    if (!sent || typeof sent.sendAttempted !== "boolean") {
      sent = {
        ok: false,
        reason: sent?.reason || "visual_send_outcome_unknown",
        outcomeUnknown: true,
        sendAttempted: true,
        conversationVerified: true,
        draftVerified: true,
        receipt: { stage: "worker", code: "worker_result_invalid" },
        diagnostics: sent?.diagnostics,
        pid,
        hWnd
      };
    }
    const normalized = normalizeVisualSendResult({
      ...sent,
      diagnostics: createVisualSendDiagnostics(sent?.ok === true ? "completed" : "send", timings, sent)
    }, request);
    if (normalized.ok) {
      notifyTransition("clicked");
      notifyTransition("sent_verified");
    } else if (normalized.outcomeUnknown) {
      notifyTransition("outcome_unknown");
    }
    return normalized;
  };
}

const sendVisualAutoReply = createVisualAutoReplySender();

module.exports = {
  WECHAT_VISUAL_AUTO_REPLY_POWERSHELL,
  createVisualAutoReplySender,
  sanitizeVisualSendReceipt,
  sendVisualAutoReply,
  visualSendEnvironment
};
