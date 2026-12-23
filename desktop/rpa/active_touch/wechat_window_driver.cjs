const { sendPointPowerShell } = require("./wechat_send_point.cjs");
const { WECHAT_SCREEN_PIXELS_POWERSHELL } = require("./wechat_screen_pixels.cjs");
const DRAFT_SEND_BUTTON_OFFSETS = { right: 64, bottom: 42 };
const { WECHAT_SCREEN_OCR_POWERSHELL, WECHAT_SEARCH_OCR_ROWS_POWERSHELL } = require("./wechat_screen_ocr.cjs");
const { WECHAT_CLIPBOARD_POWERSHELL } = require("./wechat_clipboard.cjs");
const { FAILURE_EVIDENCE_SCRIPT, FAILURE_SCREEN_SCRIPT, evidenceEnvironment } = require("./failure-evidence.cjs");
const { WECHAT_RENDER_SURFACE_POWERSHELL } = require("./wechat_render_surface.cjs");
const { WECHAT_HEADER_TITLE_POWERSHELL, WECHAT_PRIVATE_HEADER_POWERSHELL, WECHAT_TITLE_CHROME_POWERSHELL, titleNearNamesEnvironment } = require("./wechat_header_title.cjs");
const { spawn, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { scrubInternalDetails, scrubSecretText } = require("../../src/shared/internal-diagnostics.cjs");
const { findWechatExecutable } = require("../contact_sync/contact_sync_cli.cjs");
const { readWechatWindowDiagnostics, readMomentsDiagnostics } = require("../../src/shared/wechat-window-diagnostics.cjs");
const { sanitizeImageProgress } = require("../../src/shared/failure-diagnostics.cjs");
const { WECHAT_MAIN_WINDOW_VISUAL_SCRIPT } = require("./wechat_window_visual.cjs");
const { decodePng, sameRegion } = require("./png_pixels.cjs");
const { NAME_SEGMENT_REASON, NETWORK_SEARCH_LABELS, firstLocalRowFallback, resolveWechatSearchResultObservation, searchObservationEvidence } = require("./wechat_search_result_resolver.cjs");
const { FOREGROUND_CS, FOREGROUND_PS, SEARCH_SURFACE_PS, SEARCH_EDIT_PS } = require("./wechat_search_surface.cjs");
const { WECHAT_SEARCH_INPUT_GUARD_CSHARP } = require("./wechat_search_input.cjs");
const { PREPARATION_PERMIT_POWERSHELL } = require("./wechat_click_permit.cjs");

let cachedWechatExecutable = "";
let cachedWechatExecutableAt = 0;
let unconfirmedPowerShellWorkerCount = 0;
let searchFlightSequence = 0;

function recordSearchFlightStep(observed, identity, fallbackReason, resolution) {
  try {
    const flightDir = String(process.env.XIAOXI_FLIGHT_DIR || "").trim();
    if (!flightDir || !resolution || resolution.status === "selected") return;
    fs.mkdirSync(flightDir, { recursive: true });
    const now = new Date();
    const stamp = now.toISOString().replace(/[-:.Z]/g, "").slice(0, 18);
    searchFlightSequence = (searchFlightSequence % 9999) + 1;
    const seq = String(searchFlightSequence).padStart(4, "0");
    const stem = `${stamp}-${process.pid}-${seq}-touch.search_resolve`;
    let imageName = "";
    if (typeof observed?.searchCapturePng === "string" && observed.searchCapturePng.length > 0 && observed.searchCapturePng.length <= 6_000_000) {
      const png = Buffer.from(observed.searchCapturePng, "base64");
      if (png.length <= 4 * 1024 * 1024 && png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
        imageName = `${stem}.png`;
        fs.writeFileSync(path.join(flightDir, imageName), png);
      }
    }
    const meta = {
      v: 1,
      ts: now.toISOString(),
      step: "touch.search_resolve",
      pid: process.pid,
      trace: String(process.env.XIAOXI_FAILURE_TRACE || ""),
      ...(imageName ? { image: imageName, lossless: true } : {}),
      note: {
        fn: "resolveWechatSearchResultObservation",
        observation: observed?.searchResultObservation || {},
        identity: {
          query: String(identity?.query || ""),
          expectedName: String(identity?.expectedName || ""),
          queryType: String(identity?.queryType || "")
        },
        fallbackReason: String(fallbackReason || ""),
        result: {
          status: String(resolution.status || ""),
          mode: String(resolution.mode || ""),
          rule_id: String(resolution.rule_id || resolution.diagnostics?.rule_id || ""),
          reason: String(resolution.reason || "")
        }
      }
    };
    fs.writeFileSync(path.join(flightDir, `${stem}.json`), JSON.stringify(meta), "utf8");
  } catch { /* Flight recording must never change search resolution. */ }
}

function wechatExecutableForLaunch() {
  const now = Date.now();
  if (now - cachedWechatExecutableAt < 30_000) return cachedWechatExecutable;
  cachedWechatExecutableAt = now;
  try {
    cachedWechatExecutable = String(findWechatExecutable() || "");
  } catch {
    cachedWechatExecutable = "";
  }
  return cachedWechatExecutable;
}

const POWERSHELL_STDIN_BOOTSTRAP = Buffer.from(
  '$ProgressPreference="SilentlyContinue";$raw=[Console]::In.ReadToEnd();$text=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($raw));. ([ScriptBlock]::Create($text))',
  "utf16le"
).toString("base64");

const DPI_AWARE_POWERSHELL = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Threading;
${FOREGROUND_CS}
public static class Win32XiaoxiDpiContext {
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);
}
public static class Win32XiaoxiParentGuard {
  private const uint SYNCHRONIZE = 0x00100000u;
  private const uint WAIT_OBJECT_0 = 0x00000000u;
  private const uint INFINITE = 0xffffffffu;
  private static IntPtr parentHandle = IntPtr.Zero;
  private static int guardedParent = 0;
  // The long-lived observation host (powershell_host.cjs) runs many scripts in one process: a
  // later script finds the guard already watching the same app, which counts as started.
  public static bool Watching(int parentProcessId) { return parentHandle != IntPtr.Zero && guardedParent == parentProcessId; }
  [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inheritHandle, int processId);
  [DllImport("kernel32.dll")] private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  public static bool Start(int parentProcessId) {
    if (parentProcessId <= 0 || parentHandle != IntPtr.Zero) return false;
    parentHandle = OpenProcess(SYNCHRONIZE, false, parentProcessId);
    if (parentHandle == IntPtr.Zero) return false;
    guardedParent = parentProcessId;
    Thread watcher = new Thread(() => {
      uint result = WaitForSingleObject(parentHandle, INFINITE);
      if (result == WAIT_OBJECT_0) Environment.Exit(197);
      Environment.Exit(198);
    });
    watcher.IsBackground = true;
    watcher.Name = "xiaoxi-parent-guard";
    watcher.Start();
    return true;
  }
}
"@
${FOREGROUND_PS}
[int]$xiaoxiParentPid = 0
if (-not [int]::TryParse([string]$env:XIAOXI_PARENT_PID, [ref]$xiaoxiParentPid) -or
  -not ([Win32XiaoxiParentGuard]::Watching($xiaoxiParentPid) -or [Win32XiaoxiParentGuard]::Start($xiaoxiParentPid))) { exit 197 }
try { [void][Win32XiaoxiDpiContext]::SetThreadDpiAwarenessContext([IntPtr](-4)) } catch {}
`;

const ENSURE_WECHAT_WINDOW_SCRIPT = `
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Win32WechatEnsureWindow {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT {
    public int length; public int flags; public int showCmd;
    public POINT ptMinPosition; public POINT ptMaxPosition; public RECT rcNormalPosition;
  }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr extraData);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT placement);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
"@
function Get-PersonalWechatWindows {
  $items = New-Object System.Collections.Generic.List[object]
  $processNames = @("Weixin", "WeChat")
  $callback = [Win32WechatEnsureWindow+EnumWindowsProc]{
    param([IntPtr]$hWnd, [IntPtr]$lParam)
    [uint32]$windowProcessId = 0
    [void][Win32WechatEnsureWindow]::GetWindowThreadProcessId($hWnd, [ref]$windowProcessId)
    $proc = Get-Process -Id $windowProcessId -ErrorAction SilentlyContinue
    if ($proc -and $processNames -contains $proc.ProcessName -and [Win32WechatEnsureWindow]::IsWindowVisible($hWnd)) {
      $rect = New-Object Win32WechatEnsureWindow+RECT
      [void][Win32WechatEnsureWindow]::GetWindowRect($hWnd, [ref]$rect)
      $w = $rect.Right - $rect.Left
      $h = $rect.Bottom - $rect.Top
      $isIconic = [Win32WechatEnsureWindow]::IsIconic($hWnd)
      $effectiveW = $w
      $effectiveH = $h
      if ($isIconic) {
        $placement = New-Object Win32WechatEnsureWindow+WINDOWPLACEMENT
        $placement.length = [Runtime.InteropServices.Marshal]::SizeOf([type][Win32WechatEnsureWindow+WINDOWPLACEMENT])
        if ([Win32WechatEnsureWindow]::GetWindowPlacement($hWnd, [ref]$placement)) {
          $normalW = $placement.rcNormalPosition.Right - $placement.rcNormalPosition.Left
          $normalH = $placement.rcNormalPosition.Bottom - $placement.rcNormalPosition.Top
          if ($normalW -gt 0) { $effectiveW = $normalW }
          if ($normalH -gt 0) { $effectiveH = $normalH }
        }
      }
      $dpi = 96.0
      try {
        $reportedDpi = [Win32WechatEnsureWindow]::GetDpiForWindow($hWnd)
        if ($reportedDpi -ge 72 -and $reportedDpi -le 480) { $dpi = [double]$reportedDpi }
      } catch {}
      $scale = $dpi / 96.0
      $logicalW = $effectiveW / $scale
      $logicalH = $effectiveH / $scale
      $isLoginSize = (-not $isIconic -and $logicalW -ge 240 -and $logicalW -le 600 -and $logicalH -ge 280 -and $logicalH -le 760)
      $isNormalMainWindow = ($logicalW -ge 600 -and $logicalH -ge 500)
      if ($isNormalMainWindow -or $isLoginSize) {
        [void]$items.Add(@{ hWnd = $hWnd; pid = [int]$windowProcessId; processName = $proc.ProcessName; visible = $true; minimized = $isIconic; isMain = $isNormalMainWindow; isLogin = ($isLoginSize -and -not $isNormalMainWindow); x = $rect.Left; y = $rect.Top; w = $effectiveW; h = $effectiveH; area = [int64]$effectiveW * [int64]$effectiveH })
      }
    }
    return $true
  }
  [void][Win32WechatEnsureWindow]::EnumWindows($callback, [IntPtr]::Zero)
  return $items
}
function Test-VisiblePersonalWechat {
  foreach ($item in (Get-PersonalWechatWindows | Sort-Object area -Descending)) {
    if ($item.isMain -and $item.visible -and -not $item.minimized) { return $true }
  }
  return $false
}
function Test-PersonalWechatLoginWindow {
  foreach ($item in Get-PersonalWechatWindows) {
    if ($item.isLogin) { return $true }
  }
  return $false
}
function Focus-PersonalWechatMainWindow {
  $item = Get-PersonalWechatWindows | Where-Object { $_.isMain } | Sort-Object area -Descending | Select-Object -First 1
  if (-not $item) { return $false }
  $hWnd = [IntPtr]$item.hWnd
  if ($item.minimized) {
    [void][Win32WechatEnsureWindow]::ShowWindowAsync($hWnd, 9)
    Start-Sleep -Milliseconds 250
  }
  if ([Win32WechatEnsureWindow]::GetForegroundWindow() -eq $hWnd) { return $true }
  $focused = [Win32WechatEnsureWindow]::SetForegroundWindow($hWnd)
  if (-not $focused) { try { $focused = (New-Object -ComObject WScript.Shell).AppActivate([int]$item.pid) } catch {} }
  Start-Sleep -Milliseconds 120
  return $focused -or [Win32WechatEnsureWindow]::GetForegroundWindow() -eq $hWnd
}
function Start-PersonalWechat {
  $paths = New-Object System.Collections.Generic.List[string]
  foreach ($name in @("Weixin", "WeChat")) {
    foreach ($proc in Get-Process -Name $name -ErrorAction SilentlyContinue) {
      if ($proc.Path -and -not $paths.Contains($proc.Path)) { [void]$paths.Add($proc.Path) }
    }
  }
  $pf86 = [Environment]::GetEnvironmentVariable("ProgramFiles(x86)")
  foreach ($path in @(
    "$env:XIAOXI_WECHAT_EXE",
    "$env:LOCALAPPDATA\\Tencent\\WeChat\\WeChat.exe",
    "$env:ProgramFiles\\Tencent\\WeChat\\WeChat.exe",
    "$pf86\\Tencent\\WeChat\\WeChat.exe"
  )) {
    if ($path -and (Test-Path $path) -and -not $paths.Contains($path)) { [void]$paths.Add($path) }
  }
  $cmd = Get-Command Weixin.exe -ErrorAction SilentlyContinue
  if ($cmd -and -not $paths.Contains($cmd.Source)) { [void]$paths.Add($cmd.Source) }
  $cmd = Get-Command WeChat.exe -ErrorAction SilentlyContinue
  if ($cmd -and -not $paths.Contains($cmd.Source)) { [void]$paths.Add($cmd.Source) }
  foreach ($path in $paths) {
    try {
      Start-Process -FilePath $path | Out-Null
      return $true
    } catch {}
  }
  return $false
}
if (Get-PersonalWechatWindows | Where-Object { $_.isMain } | Select-Object -First 1) {
  [void](Focus-PersonalWechatMainWindow)
} elseif (-not (Test-PersonalWechatLoginWindow)) {
  [void](Start-PersonalWechat)
  for ($i = 0; $i -lt 12; $i++) {
    Start-Sleep -Milliseconds 500
    if (Get-PersonalWechatWindows | Where-Object { $_.isMain } | Select-Object -First 1) {
      [void](Focus-PersonalWechatMainWindow)
      break
    }
  }
}
$visible = Test-VisiblePersonalWechat
$reason = ""
if (-not $visible -and (Test-PersonalWechatLoginWindow)) { $reason = "wechat_login_required" }
elseif (-not $visible) { $reason = "wechat_window_not_found" }
@{ ok = $visible; reason = $reason } | ConvertTo-Json -Compress
`;

const SIMPLE_ENSURE_WECHAT_WINDOW_SCRIPT = `
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Win32WechatSimpleWindow {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT {
    public int length; public int flags; public int showCmd;
    public POINT ptMinPosition; public POINT ptMaxPosition; public RECT rcNormalPosition;
  }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr extraData);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT placement);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder text, int maxCount);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] public static extern int GetWindowLong(IntPtr hWnd, int index);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
"@
function Get-PersonalWechatWindowEvidence([IntPtr]$hWnd) {
  $rect = New-Object Win32WechatSimpleWindow+RECT
  if (-not [Win32WechatSimpleWindow]::GetWindowRect($hWnd, [ref]$rect)) { return $null }
  $width = $rect.Right - $rect.Left
  $height = $rect.Bottom - $rect.Top
  $minimized = [Win32WechatSimpleWindow]::IsIconic($hWnd)
  $normalWidth = 0
  $normalHeight = 0
  if ($minimized) {
    $placement = New-Object Win32WechatSimpleWindow+WINDOWPLACEMENT
    $placement.length = [Runtime.InteropServices.Marshal]::SizeOf([type][Win32WechatSimpleWindow+WINDOWPLACEMENT])
    if ([Win32WechatSimpleWindow]::GetWindowPlacement($hWnd, [ref]$placement)) {
      $normalWidth = $placement.rcNormalPosition.Right - $placement.rcNormalPosition.Left
      $normalHeight = $placement.rcNormalPosition.Bottom - $placement.rcNormalPosition.Top
    }
  }
  $classText = New-Object System.Text.StringBuilder 256
  [void][Win32WechatSimpleWindow]::GetClassName($hWnd, $classText, $classText.Capacity)
  $className = $classText.ToString().Trim()
  $style = [uint32]([int64][Win32WechatSimpleWindow]::GetWindowLong($hWnd, -16) -band 4294967295L)
  $exStyle = [uint32]([int64][Win32WechatSimpleWindow]::GetWindowLong($hWnd, -20) -band 4294967295L)
  $hasMainClass = $className -ieq "mmui::MainWindow" -or $className -match "(?i)MainWindow"
  $hasMainStyle = (($style -band [uint32]0x00040000) -ne 0) -and (($exStyle -band [uint32]0x00000080) -eq 0)
  $effectiveWidth = if ($minimized -and $normalWidth -gt 0) { $normalWidth } else { $width }
  $effectiveHeight = if ($minimized -and $normalHeight -gt 0) { $normalHeight } else { $height }
  $dpi = 96
  try {
    $reportedDpi = [Win32WechatSimpleWindow]::GetDpiForWindow($hWnd)
    if ($reportedDpi -ge 72 -and $reportedDpi -le 480) { $dpi = [int]$reportedDpi }
  } catch {}
  $scale = [double]$dpi / 96.0
  return @{
    width = $width; height = $height; minimized = [bool]$minimized
    normalWidth = $normalWidth; normalHeight = $normalHeight
    effectiveWidth = $effectiveWidth; effectiveHeight = $effectiveHeight
    dpi = $dpi; scale = $scale
    windowClass = $className; hasMainClass = [bool]$hasMainClass; hasMainStyle = [bool]$hasMainStyle
  }
}
function Get-PersonalWechatTopLevelWindows {
  $items = New-Object System.Collections.Generic.List[object]
  $processNames = @("Weixin", "WeChat")
  $callback = [Win32WechatSimpleWindow+EnumWindowsProc]{
    param([IntPtr]$hWnd, [IntPtr]$lParam)
    if (-not [Win32WechatSimpleWindow]::IsWindowVisible($hWnd)) { return $true }
    [uint32]$windowProcessId = 0
    [void][Win32WechatSimpleWindow]::GetWindowThreadProcessId($hWnd, [ref]$windowProcessId)
    $proc = Get-Process -Id $windowProcessId -ErrorAction SilentlyContinue
    if (-not $proc -or $processNames -notcontains $proc.ProcessName) { return $true }
    if (-not [Win32WechatSimpleWindow]::IsWindow($hWnd)) { return $true }
    $evidence = Get-PersonalWechatWindowEvidence $hWnd
    if (-not $evidence) { return $true }
    $width = $evidence.width
    $height = $evidence.height
    $minimized = $evidence.minimized
    $scale = if ($evidence.scale -gt 0) { [double]$evidence.scale } else { 1.0 }
    $minMainWidth = [int][Math]::Round(600 * $scale)
    $minMainHeight = [int][Math]::Round(500 * $scale)
    $hasMainLayout = $evidence.effectiveWidth -ge $minMainWidth -and $evidence.effectiveHeight -ge $minMainHeight
    # Patch releases and GPU/window-manager combinations can expose different
    # classes and style bits for the same personal WeChat main window. Process
    # ownership + visibility + usable chat geometry discover the window;
    # class/style remain diagnostic evidence only.
    $isMain = $hasMainLayout
    $isLogin = -not $minimized -and -not $isMain -and $width -ge ([int][Math]::Round(240 * $scale)) -and $width -le $minMainWidth -and $height -ge ([int][Math]::Round(280 * $scale)) -and $height -le ([int][Math]::Round(760 * $scale))
    if ($isMain -or $isLogin) {
      [void]$items.Add(@{
        hWnd = $hWnd
        pid = [int]$windowProcessId
        processName = $proc.ProcessName
        minimized = [bool]$minimized
        isMain = [bool]$isMain
        isLogin = [bool]$isLogin
        width = $width
        height = $height
        normalWidth = $evidence.normalWidth
        normalHeight = $evidence.normalHeight
        windowClass = $evidence.windowClass
        area = [int64]$evidence.effectiveWidth * [int64]$evidence.effectiveHeight
      })
    }
    return $true
  }
  [void][Win32WechatSimpleWindow]::EnumWindows($callback, [IntPtr]::Zero)
  return $items
}
function Find-PersonalWechatMainWindow {
  return Get-PersonalWechatTopLevelWindows |
    Where-Object { $_.isMain } |
    Sort-Object area -Descending |
    Select-Object -First 1
}
function Test-PersonalWechatLoginWindow {
  return [bool](Get-PersonalWechatTopLevelWindows | Where-Object { $_.isLogin } | Select-Object -First 1)
}
$main = Find-PersonalWechatMainWindow
if (-not $main -and (Test-PersonalWechatLoginWindow)) {
  @{ ok = $false; reason = "wechat_login_required"; rule_id = (Write-XiaoxiFailure "wx1-r001" "wechat_login_required") } | ConvertTo-Json -Compress
  exit
}
if (-not $main) {
  $paths = New-Object System.Collections.Generic.List[string]
  foreach ($name in @("Weixin", "WeChat")) {
    foreach ($proc in Get-Process -Name $name -ErrorAction SilentlyContinue) {
      if ($proc.Path -and -not $paths.Contains($proc.Path)) { [void]$paths.Add($proc.Path) }
    }
  }
  $pf86 = [Environment]::GetEnvironmentVariable("ProgramFiles(x86)")
  foreach ($path in @(
    "$env:XIAOXI_WECHAT_EXE",
    "$env:LOCALAPPDATA\\Tencent\\WeChat\\WeChat.exe",
    "$env:ProgramFiles\\Tencent\\WeChat\\WeChat.exe",
    "$pf86\\Tencent\\WeChat\\WeChat.exe"
  )) {
    if ($path -and (Test-Path $path) -and -not $paths.Contains($path)) { [void]$paths.Add($path) }
  }
  foreach ($path in $paths) {
    try { Start-Process -FilePath $path | Out-Null; break } catch {}
  }
  for ($i = 0; $i -lt 12 -and -not $main; $i++) { Start-Sleep -Milliseconds 500; $main = Find-PersonalWechatMainWindow }
}
if (-not $main) {
  $running = Get-Process -Name Weixin,WeChat -ErrorAction SilentlyContinue
  @{ ok = $false; reason = $(if (Test-PersonalWechatLoginWindow) { "wechat_login_required" } else { "wechat_window_not_found" }) } | ConvertTo-Json -Compress
  exit
}
$hWnd = [IntPtr]$main.hWnd
if ($main.minimized) {
  [void][Win32WechatSimpleWindow]::ShowWindowAsync($hWnd, 9)
  Start-Sleep -Milliseconds 250
}
if ([Win32WechatSimpleWindow]::GetForegroundWindow() -ne $hWnd) {
  $focused = [Win32WechatSimpleWindow]::SetForegroundWindow($hWnd)
  if (-not $focused) { try { $focused = (New-Object -ComObject WScript.Shell).AppActivate([int]$main.pid) } catch {} }
  Start-Sleep -Milliseconds 120
}
$rect = New-Object Win32WechatSimpleWindow+RECT
$rectAvailable = [Win32WechatSimpleWindow]::GetWindowRect($hWnd, [ref]$rect)
$visible = $rectAvailable -and [Win32WechatSimpleWindow]::IsWindowVisible($hWnd) -and -not [Win32WechatSimpleWindow]::IsIconic($hWnd) -and ($rect.Right - $rect.Left) -ge 600 -and ($rect.Bottom - $rect.Top) -ge 500
$focused = [Win32WechatSimpleWindow]::GetForegroundWindow() -eq $hWnd
$ok = $visible -and $focused
@{ ok = $ok; reason = $(if (-not $visible) { "wechat_window_not_ready" } elseif (-not $focused) { "wechat_focus_failed" } else { "" }); pid = $main.pid; hWnd = $hWnd.ToInt64(); processName = $main.processName; width = $(if ($rectAvailable) { $rect.Right - $rect.Left } else { 0 }); height = $(if ($rectAvailable) { $rect.Bottom - $rect.Top } else { 0 }) } | ConvertTo-Json -Compress
`;

function ensureWechatWindowVisible() {
  const encoded = Buffer.from(`${DPI_AWARE_POWERSHELL}\n${SIMPLE_ENSURE_WECHAT_WINDOW_SCRIPT}`, "utf16le").toString("base64");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
    encoding: "utf8",
    env: { ...process.env, XIAOXI_PARENT_PID: String(process.pid), XIAOXI_WECHAT_EXE: wechatExecutableForLaunch() },
    timeout: 10000,
    windowsHide: true
  });
  try {
    return JSON.parse(result.stdout.trim() || "{\"ok\":false}");
  } catch {
    return { ok: false };
  }
}

function ensureWechatWindowVisibleAsync(options = {}) {
  return runPowerShellAsync(SIMPLE_ENSURE_WECHAT_WINDOW_SCRIPT, {
    XIAOXI_WECHAT_EXE: wechatExecutableForLaunch()
  }, {
    ensure: false,
    hosted: !options.spawnProcess,
    spawnProcess: options.spawnProcess,
    timeout: 10000
  }).then((result) => (result && typeof result === "object" ? result : { ok: false }))
    .catch(() => ({ ok: false }));
}

// Defender (AMSI) refuses the whole script while PowerShell is still loading
// it, so none of its code ran: nothing was typed, clicked or sent. Report that
// plainly instead of a generic failure the send path must treat as "maybe sent".
// Field 2026-11-04: the send script was blocked on the development machine.
function powershellBlockedByAntivirus(stderr) {
  return /ScriptContainedMaliciousContent|malicious content and has been blocked/iu.test(String(stderr || ""));
}
const ANTIVIRUS_BLOCKED_RESULT = Object.freeze({ ok: false, reason: "powershell_blocked_by_antivirus",
  scriptStarted: false, sendAttempted: false });

// What kind of error the worker itself printed, on every computer: exception type names, error ids
// and HRESULT codes only - never quoted text or anything outside ASCII, so no contact or message
// can travel with it. The full output stays internal-only below. 1.2.69 had a customer failure
// whose PowerShell error was never kept, so its cause could only be guessed (2026-11-07).
function workerErrorKinds(stderr) {
  // Quoted text is dropped pair by pair: straight double quotes, and the curly quotes Chinese
  // Windows prints (“…”, ‘…’). A quote left open drops the rest of its line. An apostrophe as in
  // can't is not a quote and keeps the error names after it.
  const text = String(stderr || "")
    .replace(/"[^"\r\n]*"/gu, "").replace(/[“”][^“”\r\n]*[“”]/gu, "").replace(/[‘’][^‘’\r\n]*[‘’]/gu, "")
    .replace(/["“”‘][^\r\n]*/gu, "");
  const found = new Set();
  for (const pattern of [/\b[A-Z][A-Za-z]*(?:\.[A-Z][A-Za-z]{2,}){0,6}(?:Exception|Error)\b/gu,
    /FullyQualifiedErrorId\s*:\s*([A-Za-z0-9_.,]{3,80})/gu, /\b0x[0-9A-Fa-f]{8}\b/gu]) {
    for (const match of text.matchAll(pattern)) {
      const kind = (match[1] || match[0]).replace(/[^\x20-\x7e]/gu, "");
      if (kind && found.size < 6) found.add(kind.slice(0, 120));
    }
  }
  return [...found];
}

function workerEvidence(value, { evidence, script, stdout, stderr, elapsedMs, exitCode, error } = {}) {
  if (value?.ok !== true) {
    const kinds = workerErrorKinds(stderr);
    if (kinds.length) value = { ...value, diagnostics: { ...value?.diagnostics, worker_error_kind: kinds } };
  }
  if (process.env.XIAOXI_INTERNAL_DIAGNOSTICS !== "1") return value;
  const detail = {
    worker_trace_id: evidence?.XIAOXI_FAILURE_TRACE,
    worker_elapsed_ms: Math.max(0, Math.round(elapsedMs || 0)),
    worker_script_sha256: crypto.createHash("sha256").update(script).digest("hex")
  };
  if (value?.ok !== true) {
    const raw = scrubInternalDetails({ error, exit_code: exitCode,
      stdout_tail: scrubSecretText(stdout || "").slice(-16000), stderr_tail: scrubSecretText(stderr || "").slice(-16000),
      stdout_bytes: Buffer.byteLength(String(stdout || "")), stderr_bytes: Buffer.byteLength(String(stderr || "")),
      stdout_truncated: String(stdout || "").length > 16000, stderr_truncated: String(stderr || "").length > 16000 });
    detail.raw_worker = raw.value;
    if (raw.truncation) detail.raw_worker.truncation = raw.truncation;
  }
  return { ...value, diagnostics: { ...value?.diagnostics, ...detail } };
}

function runPowerShell(script, env = {}, options = {}) {
  if (process.env.XIAOXI_PREPARATION_PERMIT && !fs.existsSync(process.env.XIAOXI_PREPARATION_PERMIT)) return { ok: false, reason: "workflow_paused" };
  const startedAt = Date.now();
  const monotonicStart = performance.now();
  const evidence = evidenceEnvironment();
  const ensureResult = options.ensure === false ? {} : ensureWechatWindowVisible();
  const scriptInput = Buffer.from(`${DPI_AWARE_POWERSHELL}\n${FAILURE_EVIDENCE_SCRIPT}\n${script}`, "utf16le").toString("base64");
  const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : 15000;
  const shellArgs = ["-NoProfile"];
  if (options.sta === true) shellArgs.push("-STA");
  shellArgs.push("-ExecutionPolicy", "Bypass", "-EncodedCommand", POWERSHELL_STDIN_BOOTSTRAP);
  const spawnOptions = {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      ...evidence,
      XIAOXI_WECHAT_EXE: process.env.XIAOXI_WECHAT_EXE || cachedWechatExecutable,
      ...env,
      XIAOXI_PARENT_PID: String(process.pid),
      ...(options.windowDiagnostics === true ? { XIAOXI_WINDOW_STARTED_AT: String(startedAt), XIAOXI_WINDOW_TIMEOUT_MS: String(timeout || 0) } : {})
    },
    input: scriptInput,
    windowsHide: true
  };
  spawnOptions.timeout = timeout;
  const result = spawnSync("powershell.exe", shellArgs, spawnOptions);
  const withWindowDiagnostics = (value) => {
    const diagnostics = options.windowDiagnostics === true
      ? readWechatWindowDiagnostics(result.stderr, Date.now() - startedAt, timeout)
      : options.diagnostics === true ? readMomentsDiagnostics(result.stderr, Date.now() - startedAt, timeout) : {};
    return workerEvidence(Object.keys(diagnostics).length ? { ...value, diagnostics: { ...value.diagnostics, ...diagnostics } } : value,
      { evidence, script, stdout: result.stdout, stderr: result.stderr, exitCode: result.status, error: result.error, elapsedMs: performance.now() - monotonicStart });
  };

  if (result.error) {
    return withWindowDiagnostics({ ok: false, reason: result.error.code === "ETIMEDOUT" ? "powershell_timeout" : "powershell_failed" });
  }
  if (result.status !== 0 && powershellBlockedByAntivirus(result.stderr)) {
    return withWindowDiagnostics({ ...ANTIVIRUS_BLOCKED_RESULT });
  }
  if (result.status !== 0) {
    const diagnostics = options.diagnostics === true && options.windowDiagnostics !== true
      ? { stderr: String(result.stderr ?? "").trim().slice(-1200) }
      : undefined;
    return withWindowDiagnostics({ ok: false, reason: "powershell_failed", ...(diagnostics ? { diagnostics } : {}) });
  }

  try {
    const stdout = result.stdout.trim();
    if (!stdout) return withWindowDiagnostics({ ok: false, reason: ensureResult?.reason || "powershell_output_invalid" });
    const parsed = JSON.parse(stdout);
    if (!parsed.ok && !parsed.reason) return withWindowDiagnostics({ ...parsed, reason: ensureResult?.reason || "powershell_output_invalid" });
    return withWindowDiagnostics(parsed);
  } catch {
    return withWindowDiagnostics({ ok: false, reason: ensureResult?.reason || "powershell_output_invalid" });
  }
}

const WECHAT_RPA_WINDOW_LAYOUTS = Object.freeze({
  main: Object.freeze({ width: 1120, height: 760, layoutMode: "stable_target" }),
  momentsStandalone: Object.freeze({ layoutMode: "preserve_native_moments_popup" })
});
const WECHAT_STABLE_WINDOW_LAYOUT = WECHAT_RPA_WINDOW_LAYOUTS.main;
const WECHAT_MOMENTS_STANDALONE_WINDOW_LAYOUT = WECHAT_RPA_WINDOW_LAYOUTS.momentsStandalone;
const WECHAT_RPA_WINDOW_LAYOUT_MODE = WECHAT_STABLE_WINDOW_LAYOUT.layoutMode;
const WECHAT_MOMENTS_STANDALONE_WINDOW_LAYOUT_MODE = WECHAT_MOMENTS_STANDALONE_WINDOW_LAYOUT.layoutMode;
const WECHAT_RPA_BACKGROUND_MIN_IDLE_MS = 15_000;
const WECHAT_WINDOW_PREPARE_TIMEOUT_MS = 20_000;

function resolveWechatRpaWindowTarget({ surfaceMode, dpi, workArea } = {}) {
  const layout = surfaceMode === "integrated"
    ? WECHAT_STABLE_WINDOW_LAYOUT
    : null;
  const normalizedDpi = Number(dpi);
  const left = Number(workArea?.left);
  const top = Number(workArea?.top);
  const workWidth = Number(workArea?.width);
  const workHeight = Number(workArea?.height);
  if (!layout || !Number.isInteger(normalizedDpi) || normalizedDpi < 72 || normalizedDpi > 480
    || ![left, top, workWidth, workHeight].every(Number.isInteger)
    || workWidth < 300 || workHeight < 300) {
    return null;
  }
  const scale = normalizedDpi / 96;
  return {
    x: left,
    y: top,
    width: Math.min(workWidth, Math.round(layout.width * scale)),
    height: Math.min(workHeight, Math.round(layout.height * scale)),
    dpi: normalizedDpi,
    layoutMode: layout.layoutMode
  };
}

// Main-window evidence is independent of a particular Qt render-child version.
// An exact HWND supplied by an earlier verified step is handled separately.
const WECHAT_MAIN_WINDOW_RULES_SCRIPT = `
# Field 2026-11-14/15 (Windows 11, WeChat 4.1.5.16 at 125%): a visible main window with no MMUI render
# child, no readable UIA navigation and a sidebar drawn unlike both picture masks was never recognized,
# so touch could not start at all. Every recorded WeChat main window (397 field records, 4.1-4.2) is an
# unowned Qt window titled 微信/Weixin of main-window size; chat pop-outs carry the contact's name,
# Moments its own title, and login/notice windows are too small. That is accepted as evidence for a
# visible window, but only as a last resort: Select-WechatMainCandidates uses it when no window has the
# stronger evidence and exactly one window qualifies, so a PC that worked before is never made
# ambiguous by it. Landscape main size only (layoutRank 2): a login window scaled up stays portrait.
function Test-WechatTitledMain([object]$candidate) {
  return [int64]$candidate.owner -eq 0 -and -not [bool]$candidate.toolWindow -and [int]$candidate.layoutRank -ge 2 -and
    [bool]$candidate.visible -and -not [bool]$candidate.minimized -and
    [string]$candidate.windowClass -match "(?i)^Qt(?:\\d+)?QWindowIcon$" -and
    @("微信", "Weixin", "WeChat") -ccontains [string]$candidate.title
}
function Test-WechatMainCandidate([object]$candidate) {
  if ([int64]$candidate.owner -ne 0 -or $candidate.toolWindow -or [int]$candidate.layoutRank -le 0) { return $false }
  return [bool]$candidate.hasMainRenderChild -or
    [string]$candidate.windowClass -ieq "mmui::MainWindow" -or
    [bool]$candidate.shellNavigation -or [bool]$candidate.visualNavigation -or [bool]$candidate.titledMain
}
`;

const NORMALIZE_WECHAT_WINDOW_SCRIPT = `
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"
$windowClock = [Diagnostics.Stopwatch]::StartNew()
$windowStageAt = 0L
$windowDiagnostic = @{ window_stage = "bootstrap"; window_native_count = 0; window_hidden_count = 0; window_minimized_count = 0; window_rejected_layout_count = 0; window_recovery_candidate_count = 0; window_recovery_main_count = 0; window_recovery_attempted = $false; window_recovery_succeeded = $false; window_discovery_attempts = 0; window_discovery_retries = 0; window_discovery_wait_ms = 0; window_discovery_launch_attempted = $false; window_discovery_launch_succeeded = $false; window_tray_activation_attempted = $false; window_tray_activation_succeeded = $false }
$hostStartedAt = 0L
if ([int64]::TryParse($env:XIAOXI_WINDOW_STARTED_AT, [ref]$hostStartedAt) -and $hostStartedAt -gt 0) {
  $windowDiagnostic.window_bootstrap_ms = [Math]::Max(0, [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $hostStartedAt)
}
function Set-WechatWindowStage([string]$stage) {
  $elapsed = $windowClock.ElapsedMilliseconds
  $durationKey = "window_" + $windowDiagnostic.window_stage + "_ms"
  $windowDiagnostic[$durationKey] = [int64]$windowDiagnostic[$durationKey] + $elapsed - $script:windowStageAt
  $script:windowStageAt = $elapsed
  $windowDiagnostic.window_stage = $stage
  $windowDiagnostic.window_elapsed_ms = $elapsed
  [Console]::Error.WriteLine("wechat_window_diagnostic:" + ($windowDiagnostic | ConvertTo-Json -Compress))
}
function Get-WechatFileVersion([string]$path) {
  try {
    if ([string]::IsNullOrWhiteSpace($path) -or -not [IO.File]::Exists($path)) { return "" }
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($path)
    $version = "{0}.{1}.{2}.{3}" -f $info.FileMajorPart, $info.FileMinorPart, $info.FileBuildPart, $info.FilePrivatePart
    if ($version -match '^\\d+(\\.\\d+){1,3}$') { return $version }
  } catch {}
  return ""
}
Set-WechatWindowStage "compile"
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Win32WechatWindow {
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT {
    public int length; public int flags; public int showCmd;
    public POINT ptMinPosition; public POINT ptMaxPosition; public RECT rcNormalPosition;
  }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr extraData);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT placement);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc callback, IntPtr extraData);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] public static extern int GetWindowLong(IntPtr hWnd, int index);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint command);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint sourceThreadId, uint targetThreadId, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  public static uint GetLastInputTick() {
    LASTINPUTINFO info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(info);
    if (Environment.GetEnvironmentVariable("XIAOXI_UNATTENDED_INPUT") == "1") return 1u; return GetLastInputInfo(ref info) ? info.dwTime : UInt32.MaxValue;
  }
  public static uint GetLastInputIdleMilliseconds() {
    uint tick = GetLastInputTick();
    return tick == UInt32.MaxValue ? UInt32.MaxValue : unchecked((uint)Environment.TickCount - tick);
  }
  public static bool HasDescendantClass(IntPtr parent, string expectedClass) {
    bool found = false;
    EnumWindowsProc callback = delegate(IntPtr child, IntPtr extraData) {
      StringBuilder classText = new StringBuilder(256);
      GetClassName(child, classText, classText.Capacity);
      string actualClass = classText.ToString().Trim();
      if (String.Equals(actualClass, expectedClass, StringComparison.Ordinal)) {
        found = true;
        return false;
      }
      // Some patches change the MMUIRender suffix. Accept that family only
      // when the child covers the host's render surface, not a small popup.
      RECT hostRect, childRect;
      if (actualClass.StartsWith("MMUIRender", StringComparison.Ordinal) &&
          GetWindowRect(parent, out hostRect) && GetWindowRect(child, out childRect) &&
          childRect.Left >= hostRect.Left - 8 && childRect.Top >= hostRect.Top - 8 &&
          childRect.Right <= hostRect.Right + 8 && childRect.Bottom <= hostRect.Bottom + 8 &&
          childRect.Right - childRect.Left >= (hostRect.Right - hostRect.Left) * 0.8 &&
          childRect.Bottom - childRect.Top >= (hostRect.Bottom - hostRect.Top) * 0.6) {
        found = true;
        return false;
      }
      return true;
    };
    EnumChildWindows(parent, callback, IntPtr.Zero);
    return found;
  }
  public static IntPtr[] WindowsForProcesses(int[] processIds) {
    var ids = new System.Collections.Generic.HashSet<int>(processIds);
    var windows = new System.Collections.Generic.List<IntPtr>();
    EnumWindowsProc callback = delegate(IntPtr window, IntPtr extraData) {
      uint processId;
      GetWindowThreadProcessId(window, out processId);
      if (ids.Contains((int)processId)) windows.Add(window);
      return true;
    };
    EnumWindows(callback, IntPtr.Zero);
    return windows.ToArray();
  }
}
"@
${WECHAT_MAIN_WINDOW_RULES_SCRIPT}
try { [void][Win32WechatWindow]::SetThreadDpiAwarenessContext([IntPtr](-4)) } catch {}
$expectedPid = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_PID")
$expectedHWnd = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_HWND")
$minimumIdleMsText = [Environment]::GetEnvironmentVariable("XIAOXI_WECHAT_MIN_IDLE_MS")
$inspectOnly = [Environment]::GetEnvironmentVariable("XIAOXI_WECHAT_INSPECT_ONLY") -ceq "1"
$allowDiscoveryLaunch = -not $inspectOnly -and [string]::IsNullOrWhiteSpace($expectedPid) -and [string]::IsNullOrWhiteSpace($expectedHWnd)
$minimumIdleMs = 0
if (-not [int]::TryParse($minimumIdleMsText, [ref]$minimumIdleMs) -or $minimumIdleMs -lt 0) { $minimumIdleMs = 0 }
function Test-XiaoxiUserIdle {
  if ($minimumIdleMs -le 0) { return $true }
  $idleMs = Get-XiaoxiUserIdleMilliseconds
  return $null -ne $idleMs -and [uint64]$idleMs -ge [uint64]$minimumIdleMs
}
function Get-XiaoxiUserIdleMilliseconds {
  $idleMs = [Win32WechatWindow]::GetLastInputIdleMilliseconds()
  if ($idleMs -eq [uint32]::MaxValue) { return $null }
  return [int64]$idleMs
}
function Stop-ForActiveUser([int]$processId, [IntPtr]$hWnd) {
  $result = @{ ok = $false; reason = "wechat_user_active"; rule_id = (Write-XiaoxiFailure "wx1-r002" "wechat_user_active"); pid = $processId; hWnd = $hWnd.ToInt64(); requiredIdleMs = $minimumIdleMs }
  $idleMs = Get-XiaoxiUserIdleMilliseconds
  if ($null -ne $idleMs) { $result.observedIdleMs = $idleMs }
  $result | ConvertTo-Json -Compress
}
function Test-StableWechatTarget([object]$rect, [object]$workArea, [int]$width, [int]$height) {
  if ($rect -eq $null -or $workArea -eq $null) { return $false }
  return [Math]::Abs([int]$rect.Left - [int]$workArea.Left) -le 3 -and
    [Math]::Abs([int]$rect.Top - [int]$workArea.Top) -le 3 -and
    [Math]::Abs([int]($rect.Right - $rect.Left) - $width) -le 3 -and
    [Math]::Abs([int]($rect.Bottom - $rect.Top) - $height) -le 3
}
function Request-PersonalWechatActivation([object]$window) {
  $path = [string]$window.processPath
  if ([string]::IsNullOrWhiteSpace($path) -or -not (Test-Path -LiteralPath $path -PathType Leaf)) { return $false }
  try {
    # This is the activation contract used by WeChat's installed Start-menu
    # shortcut. It lets the running Qt process restore its own tray state.
    Start-Process -FilePath $path -ArgumentList "--scene=startmenu" -ErrorAction Stop | Out-Null
    return $true
  } catch {
    return $false
  }
}
function Request-ExactWechatForeground([IntPtr]$hWnd, [object]$window, [bool]$nativeActivationAlreadyRequested) {
  if ([Win32WechatWindow]::GetForegroundWindow() -eq $hWnd) { return $true }
  if (-not $nativeActivationAlreadyRequested -and (Request-PersonalWechatActivation $window)) {
    for ($activationAttempt = 0; $activationAttempt -lt 5; $activationAttempt++) {
      Start-Sleep -Milliseconds 100
      if ([Win32WechatWindow]::GetForegroundWindow() -eq $hWnd) { return $true }
    }
  }
  $foreground = [Win32WechatWindow]::GetForegroundWindow()
  [uint32]$targetPid = 0
  [uint32]$foregroundPid = 0
  $targetThread = [Win32WechatWindow]::GetWindowThreadProcessId($hWnd, [ref]$targetPid)
  $foregroundThread = if ($foreground -eq [IntPtr]::Zero) { [uint32]0 } else { [Win32WechatWindow]::GetWindowThreadProcessId($foreground, [ref]$foregroundPid) }
  $currentThread = [Win32WechatWindow]::GetCurrentThreadId()
  $attachedForeground = $false
  $attachedTarget = $false
  try {
    if ($foregroundThread -ne 0 -and $foregroundThread -ne $currentThread) {
      $attachedForeground = [Win32WechatWindow]::AttachThreadInput($currentThread, $foregroundThread, $true)
    }
    if ($targetThread -ne 0 -and $targetThread -ne $currentThread) {
      $attachedTarget = [Win32WechatWindow]::AttachThreadInput($currentThread, $targetThread, $true)
    }
    [void][Win32WechatWindow]::BringWindowToTop($hWnd)
    [void][Win32WechatWindow]::SetForegroundWindow($hWnd)
  } finally {
    if ($attachedTarget) { [void][Win32WechatWindow]::AttachThreadInput($currentThread, $targetThread, $false) }
    if ($attachedForeground) { [void][Win32WechatWindow]::AttachThreadInput($currentThread, $foregroundThread, $false) }
  }
  Start-Sleep -Milliseconds 120
  return [Win32WechatWindow]::GetForegroundWindow() -eq $hWnd
}
Set-WechatWindowStage "process"
$processNames = @("Weixin", "WeChat")
function Update-WechatProcessSnapshot {
  $script:wechatProcesses = @{}
  foreach ($wechatProcess in @(Get-Process -Name $processNames -ErrorAction SilentlyContinue)) {
    $script:wechatProcesses[[int]$wechatProcess.Id] = $wechatProcess
  }
  $windowDiagnostic.window_process_count = $script:wechatProcesses.Count
  # Read at once, so a run that never finds the main window still says which WeChat it met.
  if (-not $script:wechatVersionLookedUp -and $script:wechatProcesses.Count -gt 0) {
    $script:wechatVersionLookedUp = $true
    foreach ($seenProcess in @($script:wechatProcesses.Values | Sort-Object -Property @{ Expression = { $_.ProcessName -ne "Weixin" } })) {
      $seenPath = ""; try { $seenPath = [string]$seenProcess.Path } catch {}
      $seenVersion = Get-WechatFileVersion $seenPath
      if ($seenVersion) { $windowDiagnostic.window_wechat_version = $seenVersion; break }
    }
  }
}
function Start-WechatForDiscovery {
  if (-not $allowDiscoveryLaunch) { return $false }
  $launchPath = [Environment]::GetEnvironmentVariable("XIAOXI_WECHAT_EXE")
  if ([string]::IsNullOrWhiteSpace($launchPath) -or -not (Test-Path -LiteralPath $launchPath -PathType Leaf)) { return $false }
  $windowDiagnostic.window_discovery_launch_attempted = $true
  try {
    Start-Process -FilePath $launchPath -ErrorAction Stop | Out-Null
    $windowDiagnostic.window_discovery_launch_succeeded = $true
    return $true
  } catch {
    return $false
  }
}
Update-WechatProcessSnapshot
$windowDiagnostic.window_discovery_attempts = 1
Set-WechatWindowStage "enumerate"
$matches = New-Object System.Collections.Generic.List[object]
function Test-WechatMainRenderChild([IntPtr]$hWnd) {
  return [Win32WechatWindow]::HasDescendantClass($hWnd, "MMUIRenderSubWindowHW")
}
function Test-WechatShellNavigation([object]$window) {
  # A Qt root without MMUI children needs positive application-shell evidence.
  # Never treat an arbitrary large Qt popup as the main chat window.
  if (-not $window.visible -or $window.minimized -or $window.toolWindow -or $window.owner -ne 0 -or
      $window.windowClass -notmatch "(?i)^Qt.*QWindowIcon$" -or $window.layoutRank -le 0) { return $false }
  try {
    if (-not $script:windowUiaLoaded) { Add-Type -AssemblyName UIAutomationClient; $script:windowUiaLoaded = $true }
    $windowRoot = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$window.hWnd)
    $rootRect = $windowRoot.Current.BoundingRectangle
    $navNames = @("聊天", "通讯录", "Chats", "Contacts")
    $conditions = @($navNames | ForEach-Object { New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $_) })
    $condition = New-Object System.Windows.Automation.OrCondition([System.Windows.Automation.Condition[]]$conditions)
    $elements = $windowRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
    $chats = $false; $contacts = $false
    for ($navIndex = 0; $navIndex -lt $elements.Count; $navIndex++) {
      $nav = $elements.Item($navIndex)
      $navRect = $nav.Current.BoundingRectangle
      $navigationControl = @("ControlType.Button", "ControlType.TabItem", "ControlType.RadioButton") -contains [string]$nav.Current.ControlType.ProgrammaticName
      if (-not $navigationControl -or $nav.Current.IsOffscreen -or [int]$nav.Current.ProcessId -ne [int]$window.pid -or
          $navRect.Width -le 0 -or $navRect.Height -le 0 -or
          $navRect.Left -lt $rootRect.Left -or $navRect.Right -gt ($rootRect.Left + $rootRect.Width * 0.2) -or
          $navRect.Top -lt $rootRect.Top -or $navRect.Bottom -gt ($rootRect.Top + $rootRect.Height * 0.8)) { continue }
      if (@("聊天", "Chats") -ccontains [string]$nav.Current.Name) { $chats = $true }
      if (@("通讯录", "Contacts") -ccontains [string]$nav.Current.Name) { $contacts = $true }
    }
    return $chats -and $contacts
  } catch { return $false }
}
${WECHAT_MAIN_WINDOW_VISUAL_SCRIPT}
# Field 2026-12-08 (90bd8730, 225% DPI): GetWindowRect returns physical pixels under Per-Monitor V2.
# Normalize to 96-DPI logical pixels before evaluating main-window layout rank so a 292x386 login
# window (657x868 physical at 225%) or 330x257 logout alert (743x578 physical) is never classified
# as a main window candidate and instead falls through to Test-WechatLoginWindowShown.
function Get-WechatWindowLayoutRank([int]$widthPx, [int]$heightPx, [double]$dpi) {
  $effectiveDpi = if ($dpi -lt 72) { 96.0 } else { $dpi }
  $logicalW = [double]$widthPx * 96.0 / $effectiveDpi
  $logicalH = [double]$heightPx * 96.0 / $effectiveDpi
  $aspectRatio = $logicalW / [Math]::Max(1.0, $logicalH)
  if ($logicalW -ge 720 -and $logicalH -ge 500 -and $aspectRatio -ge 1.15) { return 2 }
  if ($logicalW -ge 600 -and $logicalH -ge 500) { return 1 }
  return 0
}
function Get-WechatWindowCandidate([IntPtr]$hWnd, [bool]$exactExpectedHandle) {
  if (-not [Win32WechatWindow]::IsWindow($hWnd)) { return $null }
  [uint32]$windowProcessId = 0
  [void][Win32WechatWindow]::GetWindowThreadProcessId($hWnd, [ref]$windowProcessId)
  $proc = $wechatProcesses[[int]$windowProcessId]
  if (-not $proc -or $processNames -notcontains $proc.ProcessName) { return $null }
  if (-not [string]::IsNullOrWhiteSpace($expectedPid) -and [string]$windowProcessId -ne $expectedPid) { return $null }
  $visible = [Win32WechatWindow]::IsWindowVisible($hWnd)

  $rect = New-Object Win32WechatWindow+RECT
  if (-not [Win32WechatWindow]::GetWindowRect($hWnd, [ref]$rect)) { return $null }
  $currentWidth = $rect.Right - $rect.Left
  $currentHeight = $rect.Bottom - $rect.Top
  $minimized = [Win32WechatWindow]::IsIconic($hWnd)
  $normalWidth = 0
  $normalHeight = 0
  if ($minimized) {
    $placement = New-Object Win32WechatWindow+WINDOWPLACEMENT
    $placement.length = [Runtime.InteropServices.Marshal]::SizeOf([type][Win32WechatWindow+WINDOWPLACEMENT])
    if ([Win32WechatWindow]::GetWindowPlacement($hWnd, [ref]$placement)) {
      $normalWidth = $placement.rcNormalPosition.Right - $placement.rcNormalPosition.Left
      $normalHeight = $placement.rcNormalPosition.Bottom - $placement.rcNormalPosition.Top
    }
  }
  $w = if ($minimized -and $normalWidth -gt 0) { $normalWidth } else { $currentWidth }
  $h = if ($minimized -and $normalHeight -gt 0) { $normalHeight } else { $currentHeight }

  $text = New-Object System.Text.StringBuilder 512
  [void][Win32WechatWindow]::GetWindowText($hWnd, $text, $text.Capacity)
  $title = $text.ToString().Trim()
  $classText = New-Object System.Text.StringBuilder 256
  [void][Win32WechatWindow]::GetClassName($hWnd, $classText, $classText.Capacity)
  $className = $classText.ToString().Trim()
  if (-not $exactExpectedHandle) {
    if (-not $windowDiagnostic.window_class_code) { $windowDiagnostic.window_class_code = $className }
    if (-not $visible) { $windowDiagnostic.window_hidden_count++ }
    if ($minimized) { $windowDiagnostic.window_minimized_count++ }
  }
  $hasMainRenderChild = Test-WechatMainRenderChild $hWnd
  $style = [uint32]([int64][Win32WechatWindow]::GetWindowLong($hWnd, -16) -band 4294967295L)
  $exStyle = [uint32]([int64][Win32WechatWindow]::GetWindowLong($hWnd, -20) -band 4294967295L)
  $owner = [Win32WechatWindow]::GetWindow($hWnd, 4)
  $classRank = if ($className -ieq "mmui::MainWindow") { 3 } elseif ($className -match "(?i)MainWindow") { 2 } else { 0 }
  $candidateDpi = [double][Win32WechatWindow]::GetDpiForWindow($hWnd)
  if ($candidateDpi -lt 72) { $candidateDpi = 96 }
  $layoutRank = Get-WechatWindowLayoutRank $w $h $candidateDpi
  if (-not $exactExpectedHandle -and $layoutRank -eq 0) { $windowDiagnostic.window_rejected_layout_count++ }
  $styleRank = 0
  if (($style -band [uint32]0x00040000) -ne 0) { $styleRank += 2 }
  if (($style -band [uint32]0x00080000) -ne 0) { $styleRank += 1 }
  if (($exStyle -band [uint32]0x00000080) -eq 0) { $styleRank += 1 }
  $hiddenMainRecoveryEligible = -not $visible -and $layoutRank -gt 0 -and
    ($hasMainRenderChild -or $className -ieq "mmui::MainWindow") -and
    -not [string]::IsNullOrWhiteSpace($title) -and
    ($className -match "(?i)QWindowIcon$" -or $className -ieq "mmui::MainWindow") -and
    $owner -eq [IntPtr]::Zero -and
    ($style -band [uint32]0x00040000) -ne 0 -and
    ($exStyle -band [uint32]0x00000080) -eq 0
  # WeChat 4.x window classes and Win32 styles vary across machines and patch
  # releases. Visible windows use ownership plus main geometry. A tray-hidden
  # window is recoverable only with the stronger Qt class, owner and style
  # evidence observed on the real personal WeChat main HWND.
  if (-not $exactExpectedHandle -and -not $visible -and -not $hiddenMainRecoveryEligible) { return $null }
  if (-not $exactExpectedHandle -and $layoutRank -eq 0) { return $null }

  $processPath = ""
  try { $processPath = [string]$proc.Path } catch {}
  return @{
    hWnd = $hWnd
    title = $title
    windowClass = $className
    hasMainRenderChild = [bool]$hasMainRenderChild
    shellNavigation = $false
    visualNavigation = $false
    toolWindow = ($exStyle -band [uint32]0x00000080) -ne 0
    owner = $owner.ToInt64()
    processName = $proc.ProcessName
    processPath = $processPath
    pid = $windowProcessId
    width = $w
    height = $h
    currentWidth = $currentWidth
    currentHeight = $currentHeight
    normalWidth = $normalWidth
    normalHeight = $normalHeight
    minimized = [bool]$minimized
    visible = [bool]$visible
    hiddenMainRecoveryEligible = [bool]$hiddenMainRecoveryEligible
    exactExpectedHandle = [bool]$exactExpectedHandle
    classRank = $classRank
    layoutRank = $layoutRank
    styleRank = $styleRank
    area = [int64]$w * [int64]$h
  }
}

function Get-WechatWindowCandidates {
  $windowDiagnostic.window_native_count = 0
  $windowDiagnostic.window_hidden_count = 0
  $windowDiagnostic.window_minimized_count = 0
  $windowDiagnostic.window_rejected_layout_count = 0
  $windowDiagnostic.Remove("window_class_code")
  $candidates = New-Object System.Collections.Generic.List[object]
  if ($wechatProcesses.Count -le 0) { return @() }
  $processWindows = [Win32WechatWindow]::WindowsForProcesses([int[]]@($wechatProcesses.Keys))
  $windowDiagnostic.window_native_count = @($processWindows).Count
  foreach ($candidateHWnd in $processWindows) {
    $candidate = Get-WechatWindowCandidate $candidateHWnd $false
    if ($candidate) { [void]$candidates.Add($candidate) }
  }
  return @($candidates.ToArray())
}

# The WeChat login window: a visible, not minimized WeChat window titled 微信/Weixin/WeChat of
# login size (296x388 logical on the 2026-11-16 field captures; 260-380 x 340-500 allowed).
function Test-WechatLoginWindowShown {
  # Only the target account's process when one is expected: another WeChat's login window
  # says nothing about this account.
  $loginPids = @($wechatProcesses.Keys | Where-Object { [string]::IsNullOrWhiteSpace($expectedPid) -or [string]$_ -eq $expectedPid })
  if ($loginPids.Count -eq 0) { return $false }
  foreach ($loginHWnd in [Win32WechatWindow]::WindowsForProcesses([int[]]$loginPids)) {
    if (-not [Win32WechatWindow]::IsWindowVisible($loginHWnd) -or [Win32WechatWindow]::IsIconic($loginHWnd)) { continue }
    $loginText = New-Object System.Text.StringBuilder 64
    [void][Win32WechatWindow]::GetWindowText($loginHWnd, $loginText, $loginText.Capacity)
    if (@("微信", "Weixin", "WeChat") -cnotcontains $loginText.ToString().Trim()) { continue }
    $loginRect = New-Object Win32WechatWindow+RECT
    if (-not [Win32WechatWindow]::GetWindowRect($loginHWnd, [ref]$loginRect)) { continue }
    $loginDpi = [double][Win32WechatWindow]::GetDpiForWindow($loginHWnd)
    if ($loginDpi -lt 72) { $loginDpi = 96 }
    $loginWidth = ($loginRect.Right - $loginRect.Left) * 96 / $loginDpi
    $loginHeight = ($loginRect.Bottom - $loginRect.Top) * 96 / $loginDpi
    if ($loginWidth -ge 260 -and $loginWidth -le 380 -and $loginHeight -ge 340 -and $loginHeight -le 500) { return $true }
  }
  return $false
}

function Update-WechatWindowCandidateDiagnostics([object[]]$candidates) {
  $windowDiagnostic.window_candidate_count = @($candidates).Count
  $windowDiagnostic.window_render_count = @($candidates | Where-Object { $_.hasMainRenderChild }).Count
  if (@($candidates).Count -gt 0) { $windowDiagnostic.window_class_code = [string]$candidates[0].windowClass }
  # The visible window without the main render pane is what stands in for the main window
  # (a Moments popup, a chat popup, a notice). Record its kind and size, never its caption.
  $obstacle = @($candidates | Where-Object { $_.visible -and -not $_.hasMainRenderChild } | Sort-Object -Property area -Descending | Select-Object -First 1)
  if ($obstacle.Count -eq 1) {
    $obstacleTitle = [string]$obstacle[0].title
    $windowDiagnostic.window_obstacle_kind = $(if ([string]::IsNullOrWhiteSpace($obstacleTitle)) { "empty" } elseif ($obstacleTitle -ceq "朋友圈" -or $obstacleTitle -ceq "Moments") { "moments" } elseif (@("微信", "Weixin", "WeChat") -ccontains $obstacleTitle) { "wechat" } else { "other" })
    $windowDiagnostic.window_obstacle_width = [int]$obstacle[0].width
    $windowDiagnostic.window_obstacle_height = [int]$obstacle[0].height
  }
}

function Select-WechatMainCandidates([object[]]$candidates) {
  foreach ($candidate in @($candidates)) {
    if (Test-WechatMainCandidate $candidate) { continue }
    $checkKey = Get-WechatCandidateCheckKey $candidate
    if ($script:windowNegativeChecks.ContainsKey($checkKey)) { continue }
    if (Test-WechatWindowBudgetSpent) { continue }
    Set-WechatWindowStage "shell"
    $candidate.shellNavigation = Test-WechatShellNavigation $candidate
    if (-not (Test-WechatMainCandidate $candidate) -and -not (Test-WechatWindowBudgetSpent)) {
      Set-WechatWindowStage "visual"
      $candidate.visualNavigation = Test-WechatVisualNavigation $candidate
    }
    if (-not (Test-WechatMainCandidate $candidate)) { $script:windowNegativeChecks[$checkKey] = $true }
  }
  Set-WechatWindowStage "select"
  # Last resort: nothing has the stronger evidence and exactly one window is a titled main window.
  if (@($candidates | Where-Object { Test-WechatMainCandidate $_ }).Count -eq 0) {
    $titled = @($candidates | Where-Object { Test-WechatTitledMain $_ })
    if ($titled.Count -eq 1) { $titled[0].titledMain = $true }
  }
  $found = @($candidates | Where-Object { Test-WechatMainCandidate $_ })
  # Field 2026-12-22 (feedback 93774dde, 1.4.34): a chat pulled out into its own window, titled with the contact's name,
  # counted as a second main window; cleanup and touch stopped with wechat_window_ambiguous. In one WeChat process the
  # only window titled 微信 is the main one. Two processes (two accounts), two such titles or an untitled window stay ambiguous.
  if ($found.Count -gt 1 -and @($found | ForEach-Object { [int]$_.pid } | Sort-Object -Unique).Count -eq 1) {
    $mainTitles = @("微信", "Weixin", "WeChat")
    $named = @($found | Where-Object { $mainTitles -ccontains [string]$_.title })
    $untitled = @($found | Where-Object { [string]::IsNullOrWhiteSpace([string]$_.title) })
    if ($named.Count -eq 1 -and $untitled.Count -eq 0) { return $named }
  }
  return $found
}

# Every recognition pass (accessibility tree, sidebar picture) is slow on a weak PC; repeated in the
# recovery loop it ran into the host's 20 s kill (field 1.3.4, Windows 10 LTSC 2019 at 125%), which
# reported a bare timeout with WeChat untouched. The search stops early enough to end with the plain
# "main window not found" reason, which the app explains and files with a screenshot: the host
# timeout, minus PowerShell's own start-up, minus room for the restore/focus/verify stages.
function Get-WechatWindowSearchBudgetMs {
  if ($null -ne $script:windowSearchBudgetMs) { return $script:windowSearchBudgetMs }
  $hostTimeout = 0
  [void][int]::TryParse([string]$env:XIAOXI_WINDOW_TIMEOUT_MS, [ref]$hostTimeout)
  $script:windowSearchBudgetMs = $(if ($hostTimeout -gt 0) { [Math]::Max(2000, $hostTimeout - [int64]$windowDiagnostic.window_bootstrap_ms - 6000) } else { [int64]::MaxValue })
  return $script:windowSearchBudgetMs
}
function Test-WechatWindowBudgetSpent {
  if ($null -eq $windowClock -or $windowClock.ElapsedMilliseconds -lt (Get-WechatWindowSearchBudgetMs)) { return $false }
  $windowDiagnostic.window_search_budget_spent = $true
  return $true
}
# A window that failed the slow checks is not checked again while nothing about it changed (size,
# visibility, whether it is in front): the recovery loop then polls quickly instead of repeating seconds of work.
$script:windowNegativeChecks = @{}
function Get-WechatCandidateCheckKey([object]$candidate) {
  $front = 0; try { $front = [int64][Win32WechatWindow]::GetForegroundWindow() } catch {}
  return "{0}|{1}|{2}|{3}|{4}|{5}" -f [int64]$candidate.hWnd, [int]$candidate.width, [int]$candidate.height, [bool]$candidate.visible, [bool]$candidate.minimized, ([int64]$candidate.hWnd -eq $front)
}
function Get-WechatWindowRecoveryCandidate([object[]]$candidates) {
  # A minimized or standalone surface is not a proven main-window target. It may only
  # supply a single verified executable path for WeChat's own restore action.
  $recoverable = @($candidates | Where-Object {
    $_.visible -and -not $_.toolWindow -and [int64]$_.owner -eq 0 -and
      [int]$_.layoutRank -gt 0 -and -not $_.hasMainRenderChild -and -not $_.shellNavigation -and
      [string]$_.windowClass -match "(?i)^Qt(?:\\d+)?QWindowIcon$" -and
      -not [string]::IsNullOrWhiteSpace([string]$_.processPath)
  })
  $windowDiagnostic.window_recovery_candidate_count = $recoverable.Count
  if (@($candidates).Count -ne 1 -or $recoverable.Count -ne 1) { return $null }
  return $recoverable[0]
}

function Test-MatchedWechatWindowIdentity([IntPtr]$hWnd, [object]$expected) {
  $current = Get-WechatWindowCandidate $hWnd $true
  if (-not $current) { return $false }
  return [int]$current.pid -eq [int]$expected.pid -and
    [string]$current.processName -ieq [string]$expected.processName -and
    [string]$current.title -ceq [string]$expected.title -and
    [string]$current.windowClass -ceq [string]$expected.windowClass -and
    [int64]$current.owner -eq [int64]$expected.owner -and
    [bool]$current.hasMainRenderChild -eq [bool]$expected.hasMainRenderChild -and
    [int]$current.layoutRank -gt 0
}

$expectedHandleWasProvided = -not [string]::IsNullOrWhiteSpace($expectedHWnd)
$expectedHandleValue = [int64]0
$expectedHandleIsValid = $expectedHandleWasProvided -and [int64]::TryParse($expectedHWnd, [ref]$expectedHandleValue) -and $expectedHandleValue -ne 0 -and [Win32WechatWindow]::IsWindow([IntPtr]$expectedHandleValue)
if ($expectedHandleWasProvided -and -not $expectedHandleIsValid) {
  @{ ok = $false; reason = "wechat_window_identity_mismatch"; rule_id = (Write-XiaoxiFailure "wx1-r003" "wechat_window_identity_mismatch") } | ConvertTo-Json -Compress
  exit
}
if ($expectedHandleIsValid) {
  $expectedCandidate = Get-WechatWindowCandidate ([IntPtr]$expectedHandleValue) $true
  if (-not $expectedCandidate) {
    @{ ok = $false; reason = "wechat_window_identity_mismatch"; rule_id = (Write-XiaoxiFailure "wx1-r004" "wechat_window_identity_mismatch") } | ConvertTo-Json -Compress
    exit
  }
  [void]$matches.Add($expectedCandidate)
}
$nativeActivationRequested = $false
if (-not $expectedHandleIsValid) {
  $matches = New-Object System.Collections.Generic.List[object]
  foreach ($candidate in @(Get-WechatWindowCandidates)) { [void]$matches.Add($candidate) }
}
$candidateMatches = @($matches.ToArray())
Update-WechatWindowCandidateDiagnostics $candidateMatches
Set-WechatWindowStage "select"
if (-not $expectedHandleIsValid) {
  $matches = @(Select-WechatMainCandidates $candidateMatches)
  if ($matches.Count -eq 0 -and $windowDiagnostic.window_process_count -eq 0 -and -not $inspectOnly) {
    [void](Start-WechatForDiscovery)
    for ($discoveryRetry = 1; $discoveryRetry -le 20 -and $matches.Count -eq 0; $discoveryRetry++) {
      if (Test-WechatWindowBudgetSpent) { break }
      Start-Sleep -Milliseconds 500
      $windowDiagnostic.window_discovery_attempts = 1 + $discoveryRetry
      $windowDiagnostic.window_discovery_retries = $discoveryRetry
      $windowDiagnostic.window_discovery_wait_ms = 500 * $discoveryRetry
      Update-WechatProcessSnapshot
      if ($windowDiagnostic.window_process_count -eq 0) { continue }
      $candidateMatches = @(Get-WechatWindowCandidates)
      Update-WechatWindowCandidateDiagnostics $candidateMatches
      $matches = @(Select-WechatMainCandidates $candidateMatches)
    }
  }
  # WeChat logged out (13 customer PCs, 2026-11-15/16 around midnight: 「为了你的账号安全，请重新
  # 登录」): only the small login window is left, no main window at all. Recovering or launching
  # WeChat only brings the login window back, and the run waited a minute before saying "main
  # window not found". Say what it is at once; the task waits for the customer to log in.
  # At about 225% scaling the login window itself passes the physical-size candidate filter, so
  # "no candidates" is not required: only that no candidate can be a (tray-hidden) main window.
  $mainLikeCandidates = @($candidateMatches | Where-Object { $_.hasMainRenderChild -or $_.hiddenMainRecoveryEligible -or $_.windowClass -ieq "mmui::MainWindow" })
  if ($matches.Count -eq 0 -and $mainLikeCandidates.Count -eq 0 -and (Test-WechatLoginWindowShown)) {
    $windowDiagnostic.window_login_window = $true
    @{ ok = $false; reason = "wechat_login_required"; rule_id = (Write-XiaoxiFailure "wx1-r048" "wechat_login_required") } | ConvertTo-Json -Compress
    exit
  }
  if (-not $inspectOnly -and $matches.Count -eq 0) {
    $recoveryCandidate = Get-WechatWindowRecoveryCandidate $candidateMatches
    if ($null -ne $recoveryCandidate) {
      Set-WechatWindowStage "recover"
      if (Test-WechatWindowBudgetSpent) { $recoveryCandidate = $null }
    }
    if ($null -ne $recoveryCandidate) {
      if (-not (Test-XiaoxiUserIdle)) { Stop-ForActiveUser $recoveryCandidate.pid ([IntPtr]$recoveryCandidate.hWnd); exit }
      $windowDiagnostic.window_recovery_attempted = $true
      if (Request-PersonalWechatActivation $recoveryCandidate) {
        $nativeActivationRequested = $true
        # A slow PC can take several seconds to bring the tray main window back. Only the
        # popup's own process counts: another Weixin process may be a second account.
        for ($recoveryAttempt = 0; $recoveryAttempt -lt 30; $recoveryAttempt++) {
          if ($recoveryAttempt -gt 0 -and (Test-WechatWindowBudgetSpent)) { break }
          Start-Sleep -Milliseconds 200
          $recoveredCandidates = @(Get-WechatWindowCandidates)
          Update-WechatWindowCandidateDiagnostics $recoveredCandidates
          $recoveredSamePidCandidates = @($recoveredCandidates | Where-Object { [int]$_.pid -eq [int]$recoveryCandidate.pid })
          $recoveredMatches = @(Select-WechatMainCandidates $recoveredSamePidCandidates)
          $windowDiagnostic.window_recovery_main_count = $recoveredMatches.Count
          if ($recoveredMatches.Count -eq 1) {
            $matches = $recoveredMatches
            $windowDiagnostic.window_recovery_succeeded = $true
            break
          }
        }
      }
      Set-WechatWindowStage "select"
    }
  }
  # WeChat running with every window hidden (closed to the tray). On a WeChat 4.2 main
  # window without the MMUI render child (Windows 10 LTSC field PC, 2026-11-14) the hidden
  # main window carries no class or child evidence, so it is never a candidate, the recovery
  # above needs a visible surface and the discovery launch needs no process at all: the run
  # stopped with 微信运行条件未满足 until the customer opened WeChat by hand. Ask WeChat itself
  # to restore its window (its Start-menu activation, as above) and then recognize the
  # visible result with the unchanged checks. One installed WeChat only: never guess
  # between two installations.
  # Not right after the discovery launch above: that WeChat is still starting.
  if (-not $inspectOnly -and $matches.Count -eq 0 -and -not $windowDiagnostic.window_recovery_attempted -and
      -not $windowDiagnostic.window_discovery_launch_attempted -and
      $windowDiagnostic.window_process_count -gt 0 -and @($candidateMatches | Where-Object { $_.visible }).Count -eq 0) {
    $trayPaths = @(@($script:wechatProcesses.Values | ForEach-Object { $trayPath = ""; try { $trayPath = [string]$_.Path } catch {}; $trayPath }) |
      Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Sort-Object -Unique)
    if ($trayPaths.Count -eq 1 -and -not (Test-WechatWindowBudgetSpent)) {
      Set-WechatWindowStage "recover"
      if (-not (Test-XiaoxiUserIdle)) {
        $trayPid = [int](@($script:wechatProcesses.Keys | Sort-Object) | Select-Object -First 1)
        Stop-ForActiveUser $trayPid ([IntPtr]::Zero); exit
      }
      $windowDiagnostic.window_tray_activation_attempted = $true
      if (Request-PersonalWechatActivation @{ processPath = $trayPaths[0] }) {
        $nativeActivationRequested = $true
        for ($trayAttempt = 0; $trayAttempt -lt 30; $trayAttempt++) {
          if ($trayAttempt -gt 0 -and (Test-WechatWindowBudgetSpent)) { break }
          Start-Sleep -Milliseconds 200
          Update-WechatProcessSnapshot
          $trayCandidates = @(Get-WechatWindowCandidates)
          Update-WechatWindowCandidateDiagnostics $trayCandidates
          $trayMatches = @(Select-WechatMainCandidates $trayCandidates)
          $windowDiagnostic.window_tray_main_count = $trayMatches.Count
          if ($trayMatches.Count -eq 1) {
            $matches = $trayMatches
            $windowDiagnostic.window_tray_activation_succeeded = $true
            break
          }
        }
      }
      Set-WechatWindowStage "select"
    }
  }
}
$windowDiagnostic.window_main_count = $matches.Count
Set-WechatWindowStage "selected"
if ($matches.Count -eq 0) {
  @{ ok = $false; reason = "personal_wechat_main_window_not_found"; rule_id = (Write-XiaoxiFailure "wx1-r005" "personal_wechat_main_window_not_found") } | ConvertTo-Json -Compress
  exit
}
if ($matches.Count -gt 1) {
  @{ ok = $false; reason = "wechat_window_ambiguous"; rule_id = (Write-XiaoxiFailure "wx1-r006" "wechat_window_ambiguous") } | ConvertTo-Json -Compress
  exit
}
$matched = $matches[0]
$windowDiagnostic.window_class_code = $matched.windowClass
$wechatVersion = Get-WechatFileVersion $matched.processPath
if ($wechatVersion) { $windowDiagnostic.window_wechat_version = $wechatVersion }
$windowDiagnostic.window_detection_mode = $(if ($expectedHandleIsValid) { "exact_hwnd" } elseif ($matched.hasMainRenderChild) { "render_child" } elseif ($matched.shellNavigation) { "shell_navigation" } elseif ($matched.visualNavigation) { "visual_navigation" } elseif ($matched.titledMain) { "titled_main" } else { "native_main" })
Set-WechatWindowStage "restore"
$hWnd = [IntPtr]$matched.hWnd
if ($inspectOnly) {
  if (-not (Test-XiaoxiUserIdle)) { Stop-ForActiveUser $matched.pid $hWnd; exit }
  $inspectionRect = New-Object Win32WechatWindow+RECT
  $inspectionRectAvailable = [Win32WechatWindow]::GetWindowRect($hWnd, [ref]$inspectionRect)
  $inspectionFocused = [Win32WechatWindow]::GetForegroundWindow() -eq $hWnd
  $inspectionUsable = $inspectionRectAvailable -and [Win32WechatWindow]::IsWindowVisible($hWnd) -and
    -not [Win32WechatWindow]::IsIconic($hWnd) -and
    ($inspectionRect.Right - $inspectionRect.Left) -ge 600 -and ($inspectionRect.Bottom - $inspectionRect.Top) -ge 500
  if ([Environment]::GetEnvironmentVariable("XIAOXI_INSPECT_SEND_POINT") -ceq "1") {
    ${sendPointPowerShell("Win32WechatWindow")}
    $point = if ($inspectionUsable) { Get-WechatSendPoint $inspectionRect $hWnd ([uint32]$matched.pid) }
    $visible = $null -ne $point -and (Test-WechatSendPointOwner $point $hWnd ([uint32]$matched.pid))
    @{ ok = $true; sendPointVisible = $visible } | ConvertTo-Json -Compress
    exit
  }
  if (-not $inspectionUsable) {
    @{ ok = $false; reason = "wechat_window_not_ready"; rule_id = (Write-XiaoxiFailure "wx1-r007" "wechat_window_not_ready"); pid = $matched.pid; hWnd = $hWnd.ToInt64() } | ConvertTo-Json -Compress
    exit
  }
  if (-not $inspectionFocused) {
    @{ ok = $false; reason = "wechat_window_not_foreground"; safety_diagnostics = (Get-XiaoxiForegroundEvidence $matched.pid); rule_id = (Write-XiaoxiFailure "wx1-r008" "wechat_window_not_foreground"); pid = $matched.pid; hWnd = $hWnd.ToInt64() } | ConvertTo-Json -Compress
    exit
  }
  $inspectionWorkArea = [System.Windows.Forms.Screen]::FromHandle($hWnd).WorkingArea
  [uint32]$inspectionDpi = 96
  try {
    $observedInspectionDpi = [Win32WechatWindow]::GetDpiForWindow($hWnd)
    if ($observedInspectionDpi -ge 72 -and $observedInspectionDpi -le 480) { $inspectionDpi = $observedInspectionDpi }
  } catch {}
  $inspectionDpiScale = [double]$inspectionDpi / 96.0
  $inspectionTargetWidth = [Math]::Min([int]$inspectionWorkArea.Width, [int][Math]::Round(${WECHAT_STABLE_WINDOW_LAYOUT.width} * $inspectionDpiScale))
  $inspectionTargetHeight = [Math]::Min([int]$inspectionWorkArea.Height, [int][Math]::Round(${WECHAT_STABLE_WINDOW_LAYOUT.height} * $inspectionDpiScale))
  $inspectionTargetLayout = Test-StableWechatTarget $inspectionRect $inspectionWorkArea $inspectionTargetWidth $inspectionTargetHeight
  @{
    ok = $true
    inspectionOnly = $true
    normalized = [bool]$inspectionTargetLayout
    layoutMode = $(if ($inspectionTargetLayout) { "stable_target" } else { "current_usable" })
    focused = $true
    title = $matched.title
    processName = $matched.processName
    windowClass = $matched.windowClass
    pid = $matched.pid
    hWnd = $hWnd.ToInt64()
    x = $inspectionRect.Left
    y = $inspectionRect.Top
    width = $inspectionRect.Right - $inspectionRect.Left
    height = $inspectionRect.Bottom - $inspectionRect.Top
    dpi = $inspectionDpi
    inputTick = [Win32WechatWindow]::GetLastInputTick()
  } | ConvertTo-Json -Compress
  exit
}
if (-not (Test-XiaoxiUserIdle)) { Stop-ForActiveUser $matched.pid $hWnd; exit }
if (-not (Test-MatchedWechatWindowIdentity $hWnd $matched)) {
  @{ ok = $false; reason = "wechat_window_identity_mismatch"; rule_id = (Write-XiaoxiFailure "wx1-r009" "wechat_window_identity_mismatch"); pid = $matched.pid; hWnd = $hWnd.ToInt64() } | ConvertTo-Json -Compress
  exit
}
$wasIconic = [Win32WechatWindow]::IsIconic($hWnd)
$wasVisible = [Win32WechatWindow]::IsWindowVisible($hWnd)
if ($wasIconic -or -not $wasVisible) {
  if (-not (Test-XiaoxiUserIdle)) { Stop-ForActiveUser $matched.pid $hWnd; exit }
  if ($wasIconic) {
    [void][Win32WechatWindow]::ShowWindowAsync($hWnd, 9)
  } elseif (-not $nativeActivationRequested) {
    if (-not (Request-PersonalWechatActivation $matched)) {
      @{ ok = $false; reason = "wechat_window_not_ready"; rule_id = (Write-XiaoxiFailure "wx1-r010" "wechat_window_not_ready"); pid = $matched.pid; hWnd = $hWnd.ToInt64() } | ConvertTo-Json -Compress
      exit
    }
    $nativeActivationRequested = $true
  }
  for ($restoreAttempt = 0; $restoreAttempt -lt 20; $restoreAttempt++) {
    Start-Sleep -Milliseconds 100
    $restoreProbeRect = New-Object Win32WechatWindow+RECT
    $restoreProbeReady = [Win32WechatWindow]::GetWindowRect($hWnd, [ref]$restoreProbeRect) -and
      [Win32WechatWindow]::IsWindowVisible($hWnd) -and -not [Win32WechatWindow]::IsIconic($hWnd) -and
      ($restoreProbeRect.Right - $restoreProbeRect.Left) -ge 600 -and
      ($restoreProbeRect.Bottom - $restoreProbeRect.Top) -ge 500
    if ($restoreProbeReady) { break }
  }
}
$restoredRect = New-Object Win32WechatWindow+RECT
$restoredRectAvailable = [Win32WechatWindow]::GetWindowRect($hWnd, [ref]$restoredRect)
$restoredWindowPid = [uint32]0
$restoredWindowThread = [Win32WechatWindow]::GetWindowThreadProcessId($hWnd, [ref]$restoredWindowPid)
$restoredProcess = Get-Process -Id $restoredWindowPid -ErrorAction SilentlyContinue
$restoredOwnership = $restoredWindowThread -ne 0 -and $restoredWindowPid -eq [uint32]$matched.pid -and
  $restoredProcess -and $processNames -contains $restoredProcess.ProcessName
$restoredIdentity = Test-MatchedWechatWindowIdentity $hWnd $matched
$restoredMainLayout = $restoredOwnership -and $restoredIdentity -and $restoredRectAvailable -and [Win32WechatWindow]::IsWindowVisible($hWnd) -and -not [Win32WechatWindow]::IsIconic($hWnd) -and
  ($restoredRect.Right - $restoredRect.Left) -ge 600 -and ($restoredRect.Bottom - $restoredRect.Top) -ge 500
if (-not $restoredMainLayout) {
  @{ ok = $false; reason = "wechat_window_not_ready"; rule_id = (Write-XiaoxiFailure "wx1-r011" "wechat_window_not_ready"); pid = $matched.pid; hWnd = $hWnd.ToInt64() } | ConvertTo-Json -Compress
  exit
}
$workArea = [System.Windows.Forms.Screen]::FromHandle($hWnd).WorkingArea
$dpi = [uint32]96
try {
  $windowDpi = [Win32WechatWindow]::GetDpiForWindow($hWnd)
  if ($windowDpi -ge 72 -and $windowDpi -le 480) { $dpi = $windowDpi }
} catch {}
$dpiScale = [double]$dpi / 96.0
$targetWidth = ${WECHAT_STABLE_WINDOW_LAYOUT.width}
$targetHeight = ${WECHAT_STABLE_WINDOW_LAYOUT.height}
$width = [Math]::Min([int]$workArea.Width, [int][Math]::Round($targetWidth * $dpiScale))
$height = [Math]::Min([int]$workArea.Height, [int][Math]::Round($targetHeight * $dpiScale))
if (-not (Test-XiaoxiUserIdle)) { Stop-ForActiveUser $matched.pid $hWnd; exit }
# Field (47d2578f, 2026-11-24): WeChat's 搜一搜 side panel was left open (the customer's own search) and its
# changing content made a chat that had not changed fail the pre-send check (atomic_conversation_changed,
# 13 times in an hour; the panel is on every one of those screenshots). The panel is a browser tab of
# WeChat's helper process embedded in the main window. Its search tabs (搜一搜, AI搜索) are closed one by one
# with each tab's own 关闭 button (UI Automation, no mouse); a page that is not a WeChat search stops it.
# A cheap Win32 check skips everything when no panel is embedded; the walk never enters the web page.
if (-not ("XiaoxiSearchPanelWindow" -as [type])) {
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class XiaoxiSearchPanelWindow {
  delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc proc, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  // The embedded panel: a visible window directly under WeChat's window (GA_PARENT; GetParent answers 0
  // for it) that belongs to another process.
  public static IntPtr Find(IntPtr main, uint wechatPid) {
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(main, (h, l) => {
      uint pid;
      if (GetAncestor(h, 1) == main && IsWindowVisible(h) && GetWindowThreadProcessId(h, out pid) != 0 && pid != wechatPid) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
}
# One look at the panel's frame: the page title of the selected tab and that tab's own close button.
# Only the selected tab shows a close button; a web page (Document) is never entered.
function Read-WechatSearchPanel([IntPtr]$panelWindow) {
  if (-not $script:windowUiaLoaded) { Add-Type -AssemblyName UIAutomationClient; $script:windowUiaLoaded = $true }
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $pending = [System.Collections.Generic.Queue[System.Windows.Automation.AutomationElement]]::new()
  $pending.Enqueue([System.Windows.Automation.AutomationElement]::FromHandle($panelWindow))
  $title = ""; $close = $null; $visited = 0
  while ($pending.Count -gt 0 -and $visited -lt 300) {
    $element = $pending.Dequeue(); $visited++
    $current = $element.Current
    if ($current.ControlType -eq [System.Windows.Automation.ControlType]::Document) { if (-not $title) { $title = [string]$current.Name }; continue }
    if (-not $close -and $current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and [string]$current.Name -eq "关闭" -and
        [string]$current.ClassName -eq "ImageButton" -and -not $current.IsOffscreen -and $current.IsEnabled) {
      $parent = $walker.GetParent($element)
      if ($parent -and [string]$parent.Current.ClassName -eq "Tab") { $close = $element }
    }
    $child = $walker.GetFirstChild($element)
    while ($null -ne $child) { $pending.Enqueue($child); $child = $walker.GetNextSibling($child) }
  }
  return @{ title = $title; close = $close }
}
# WeChat's own search pages: "<query> - 搜一搜" and "AI搜索 - <title>". Anything else in the panel
# (an article the customer opened) stops the closing, and nothing of it is pressed.
function Test-WechatSearchPageTitle([string]$title) {
  return $title -match "- *搜一搜$" -or $title -match "^AI搜索 *-"
}
function Close-WechatSearchPanel([IntPtr]$mainWindow, [int]$wechatPid) {
  $closed = 0
  for ($round = 0; $round -lt 5; $round++) {
    $panelWindow = [XiaoxiSearchPanelWindow]::Find($mainWindow, [uint32]$wechatPid)
    if ($panelWindow -eq [IntPtr]::Zero) { if ($closed) { return "closed_$closed" } else { return "none" } }
    $panel = Read-WechatSearchPanel $panelWindow
    if (-not (Test-WechatSearchPageTitle $panel.title)) { if ($closed) { return "closed_$($closed)_other_left" } else { return "other_page" } }
    if (-not $panel.close) { return "close_missing" }
    $invoke = $null
    if (-not $panel.close.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) { return "close_missing" }
    $invoke.Invoke(); $closed++
    Start-Sleep -Milliseconds 300
  }
  return "closed_$($closed)_more_left"
}
$windowDiagnostic.search_panel = "error"
try { $windowDiagnostic.search_panel = Close-WechatSearchPanel $hWnd ([int]$matched.pid) } catch {}
if ([Win32WechatWindow]::IsZoomed($hWnd)) {
  [void][Win32WechatWindow]::ShowWindowAsync($hWnd, 9)
  Start-Sleep -Milliseconds 120
}
[void][Win32WechatWindow]::SetWindowPos($hWnd, [IntPtr]::Zero, $workArea.Left, $workArea.Top, $width, $height, 0x0014)
Start-Sleep -Milliseconds 160
Set-WechatWindowStage "focus"
$focused = [Win32WechatWindow]::GetForegroundWindow() -eq $hWnd
if (-not $focused) {
  if (-not (Test-XiaoxiUserIdle)) { Stop-ForActiveUser $matched.pid $hWnd; exit }
  $focused = Request-ExactWechatForeground $hWnd $matched $nativeActivationRequested
}
$rect = New-Object Win32WechatWindow+RECT
$rectAvailable = [Win32WechatWindow]::GetWindowRect($hWnd, [ref]$rect)
$targetLayoutVerified = $rectAvailable -and (Test-StableWechatTarget $rect $workArea $width $height)
Set-WechatWindowStage "verify"
$finalIdentity = Test-MatchedWechatWindowIdentity $hWnd $matched
$usableCurrentLayout = $finalIdentity -and $rectAvailable -and [Win32WechatWindow]::IsWindowVisible($hWnd) -and
  -not [Win32WechatWindow]::IsIconic($hWnd) -and
  ($rect.Right - $rect.Left) -ge 600 -and ($rect.Bottom - $rect.Top) -ge 500
if (-not $usableCurrentLayout) {
  @{ ok = $false; reason = "wechat_window_not_ready"; rule_id = (Write-XiaoxiFailure "wx1-r012" "wechat_window_not_ready"); pid = $matched.pid; hWnd = $hWnd.ToInt64() } | ConvertTo-Json -Compress
  exit
}
Set-WechatWindowStage "complete"
@{
  ok = $true
  normalized = [bool]$targetLayoutVerified
  layoutMode = $(if ($targetLayoutVerified) { "stable_target" } else { "current_usable" })
  title = $matched.title
  focused = [bool]$focused
  processName = $matched.processName
  windowClass = $matched.windowClass
  identityEvidence = @{ classRank = $matched.classRank; layoutRank = $matched.layoutRank; styleRank = $matched.styleRank }
  pid = $matched.pid
  hWnd = $hWnd.ToInt64()
  x = $rect.Left
  y = $rect.Top
  width = $rect.Right - $rect.Left
  height = $rect.Bottom - $rect.Top
  dpi = $dpi
} | ConvertTo-Json -Compress
`;

const INSPECT_WECHAT_RPA_SURFACE_SCRIPT = `
${WECHAT_RENDER_SURFACE_POWERSHELL}
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Win32WechatRpaSurfaceInspector {
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint sourceThreadId, uint targetThreadId, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc callback, IntPtr extraData);
  public static uint GetLastInputTick() {
    LASTINPUTINFO info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(info);
    if (Environment.GetEnvironmentVariable("XIAOXI_UNATTENDED_INPUT") == "1") return 1u; return GetLastInputInfo(ref info) ? info.dwTime : UInt32.MaxValue;
  }
  public static uint GetLastInputIdleMilliseconds() {
    uint tick = GetLastInputTick();
    return tick == UInt32.MaxValue ? UInt32.MaxValue : unchecked((uint)Environment.TickCount - tick);
  }
  public static bool HasDescendantClass(IntPtr parent, string expectedClass) {
    bool found = false;
    EnumWindowsProc callback = delegate(IntPtr child, IntPtr extraData) {
      StringBuilder classText = new StringBuilder(256);
      GetClassName(child, classText, classText.Capacity);
      if (String.Equals(classText.ToString().Trim(), expectedClass, StringComparison.Ordinal)) {
        found = true;
        return false;
      }
      return true;
    };
    EnumChildWindows(parent, callback, IntPtr.Zero);
    return found;
  }
}
"@
try { [void][Win32WechatRpaSurfaceInspector]::SetThreadDpiAwarenessContext([IntPtr](-4)) } catch {}
[int]$expectedPid = 0
[int64]$expectedHWnd = 0
$surfaceMode = [string]$env:XIAOXI_WECHAT_SURFACE_MODE
$expectedTitle = [string]$env:XIAOXI_WECHAT_EXPECTED_TITLE
$expectedClass = [string]$env:XIAOXI_WECHAT_EXPECTED_CLASS
$focusExact = [string]$env:XIAOXI_WECHAT_FOCUS_EXACT -ceq "1"
[int]$minimumIdleMs = 0
if (-not [int]::TryParse([string]$env:XIAOXI_WECHAT_MIN_IDLE_MS, [ref]$minimumIdleMs) -or $minimumIdleMs -lt 0) { $minimumIdleMs = 0 }
$minimumIdleMs = [Math]::Min($minimumIdleMs, 60000)
if (@("integrated", "standalone") -notcontains $surfaceMode -or
  -not [int]::TryParse([string]$env:XIAOXI_EXPECTED_PID, [ref]$expectedPid) -or $expectedPid -le 0 -or
  -not [int64]::TryParse([string]$env:XIAOXI_EXPECTED_HWND, [ref]$expectedHWnd) -or $expectedHWnd -le 0 -or
  [string]::IsNullOrWhiteSpace($expectedTitle) -or [string]::IsNullOrWhiteSpace($expectedClass)) {
  @{ ok = $false; reason = "wechat_window_identity_mismatch"; rule_id = (Write-XiaoxiFailure "wx1-r013" "wechat_window_identity_mismatch") } | ConvertTo-Json -Compress
  exit
}
$hWnd = [IntPtr]$expectedHWnd
if (-not [Win32WechatRpaSurfaceInspector]::IsWindow($hWnd)) {
  @{ ok = $false; reason = "wechat_window_identity_mismatch"; rule_id = (Write-XiaoxiFailure "wx1-r014" "wechat_window_identity_mismatch") } | ConvertTo-Json -Compress
  exit
}
[uint32]$actualPid = 0
[void][Win32WechatRpaSurfaceInspector]::GetWindowThreadProcessId($hWnd, [ref]$actualPid)
$process = Get-Process -Id $actualPid -ErrorAction SilentlyContinue
$titleText = New-Object System.Text.StringBuilder 512
[void][Win32WechatRpaSurfaceInspector]::GetWindowText($hWnd, $titleText, $titleText.Capacity)
$classText = New-Object System.Text.StringBuilder 256
[void][Win32WechatRpaSurfaceInspector]::GetClassName($hWnd, $classText, $classText.Capacity)
$title = $titleText.ToString().Trim()
$windowClass = $classText.ToString().Trim()
if ([int]$actualPid -ne $expectedPid -or -not $process -or @("Weixin", "WeChat") -notcontains $process.ProcessName -or
  $title -cne $expectedTitle -or $windowClass -cne $expectedClass) {
  @{ ok = $false; reason = "wechat_window_identity_mismatch"; rule_id = (Write-XiaoxiFailure "wx1-r015" "wechat_window_identity_mismatch"); pid = [int]$actualPid; hWnd = $expectedHWnd } | ConvertTo-Json -Compress
  exit
}
$rect = New-Object Win32WechatRpaSurfaceInspector+RECT
$rectAvailable = [Win32WechatRpaSurfaceInspector]::GetWindowRect($hWnd, [ref]$rect)
$width = if ($rectAvailable) { $rect.Right - $rect.Left } else { 0 }
$height = if ($rectAvailable) { $rect.Bottom - $rect.Top } else { 0 }
if (-not $rectAvailable -or -not [Win32WechatRpaSurfaceInspector]::IsWindowVisible($hWnd) -or
  [Win32WechatRpaSurfaceInspector]::IsIconic($hWnd) -or $width -lt 300 -or $height -lt 300) {
  @{ ok = $false; reason = "wechat_window_not_ready"; rule_id = (Write-XiaoxiFailure "wx1-r016" "wechat_window_not_ready"); pid = $expectedPid; hWnd = $expectedHWnd } | ConvertTo-Json -Compress
  exit
}
$initialRect = @{
  left = [int]$rect.Left
  top = [int]$rect.Top
  width = [int]$width
  height = [int]$height
}
[uint32]$initialDpi = 96
try {
  $observedInitialDpi = [Win32WechatRpaSurfaceInspector]::GetDpiForWindow($hWnd)
  if ($observedInitialDpi -ge 72 -and $observedInitialDpi -le 480) { $initialDpi = $observedInitialDpi }
} catch {}
if ($focusExact) {
  [int]$expectedX = 0
  [int]$expectedY = 0
  [int]$expectedWidth = 0
  [int]$expectedHeight = 0
  [int]$expectedDpi = 0
  $expectedDpiText = [string]$env:XIAOXI_WECHAT_EXPECTED_DPI
  $hasExpectedDpi = -not [string]::IsNullOrWhiteSpace($expectedDpiText)
  if (@("integrated", "standalone") -notcontains $surfaceMode -or
    -not [int]::TryParse([string]$env:XIAOXI_WECHAT_EXPECTED_X, [ref]$expectedX) -or
    -not [int]::TryParse([string]$env:XIAOXI_WECHAT_EXPECTED_Y, [ref]$expectedY) -or
    -not [int]::TryParse([string]$env:XIAOXI_WECHAT_EXPECTED_WIDTH, [ref]$expectedWidth) -or $expectedWidth -lt 300 -or
    -not [int]::TryParse([string]$env:XIAOXI_WECHAT_EXPECTED_HEIGHT, [ref]$expectedHeight) -or $expectedHeight -lt 300 -or
    ($hasExpectedDpi -and (-not [int]::TryParse($expectedDpiText, [ref]$expectedDpi) -or $expectedDpi -lt 72 -or $expectedDpi -gt 480)) -or
    $initialRect.left -ne $expectedX -or $initialRect.top -ne $expectedY -or
    $initialRect.width -ne $expectedWidth -or $initialRect.height -ne $expectedHeight -or
    ($hasExpectedDpi -and [int]$initialDpi -ne $expectedDpi)) {
    @{ ok = $false; reason = "moments_window_identity_mismatch"; rule_id = (Write-XiaoxiFailure "wx1-r017" "moments_window_identity_mismatch"); pid = $expectedPid; hWnd = $expectedHWnd } | ConvertTo-Json -Compress
    exit
  }
  if ($minimumIdleMs -gt 0) {
    $idleMs = [Win32WechatRpaSurfaceInspector]::GetLastInputIdleMilliseconds()
    if ($idleMs -eq [uint32]::MaxValue) {
      @{ ok = $false; reason = "wechat_input_lease_unavailable"; rule_id = (Write-XiaoxiFailure "wx1-r018" "wechat_input_lease_unavailable"); pid = $expectedPid; hWnd = $expectedHWnd; safety_diagnostics = @{ phase = "prepare_wechat_window"; input_lease = "unavailable"; expected_hWnd = [int64]$expectedHWnd; foreground_hWnd = [int64]([Win32WechatRpaSurfaceInspector]::GetForegroundWindow().ToInt64()) } } | ConvertTo-Json -Compress
      exit
    }
    if ([uint64]$idleMs -lt [uint64]$minimumIdleMs) {
      @{ ok = $false; reason = "wechat_user_active"; rule_id = (Write-XiaoxiFailure "wx1-r019" "wechat_user_active"); pid = $expectedPid; hWnd = $expectedHWnd; safety_diagnostics = @{ phase = "prepare_wechat_window"; required_idle_ms = [int64]$minimumIdleMs; observed_idle_ms = [int64]$idleMs; expected_hWnd = [int64]$expectedHWnd; foreground_hWnd = [int64]([Win32WechatRpaSurfaceInspector]::GetForegroundWindow().ToInt64()) } } | ConvertTo-Json -Compress
      exit
    }
  }
  [uint32]$inputTick = [Win32WechatRpaSurfaceInspector]::GetLastInputTick()
  if ($inputTick -eq [uint32]::MaxValue) {
    @{ ok = $false; reason = "wechat_input_lease_unavailable"; rule_id = (Write-XiaoxiFailure "wx1-r020" "wechat_input_lease_unavailable"); pid = $expectedPid; hWnd = $expectedHWnd; safety_diagnostics = @{ phase = "prepare_wechat_window"; input_lease = "unavailable"; expected_hWnd = [int64]$expectedHWnd; foreground_hWnd = [int64]([Win32WechatRpaSurfaceInspector]::GetForegroundWindow().ToInt64()) } } | ConvertTo-Json -Compress
    exit
  }
  if ([Win32WechatRpaSurfaceInspector]::GetForegroundWindow() -ne $hWnd) {
    $foreground = [Win32WechatRpaSurfaceInspector]::GetForegroundWindow()
    [uint32]$foregroundPid = 0
    [uint32]$targetPid = 0
    $foregroundThread = if ($foreground -eq [IntPtr]::Zero) { [uint32]0 } else { [Win32WechatRpaSurfaceInspector]::GetWindowThreadProcessId($foreground, [ref]$foregroundPid) }
    $targetThread = [Win32WechatRpaSurfaceInspector]::GetWindowThreadProcessId($hWnd, [ref]$targetPid)
    $currentThread = [Win32WechatRpaSurfaceInspector]::GetCurrentThreadId()
    $attachedForeground = $false
    $attachedTarget = $false
    try {
      if ($foregroundThread -ne 0 -and $foregroundThread -ne $currentThread) {
        $attachedForeground = [Win32WechatRpaSurfaceInspector]::AttachThreadInput($currentThread, $foregroundThread, $true)
      }
      if ($targetThread -ne 0 -and $targetThread -ne $currentThread) {
        $attachedTarget = [Win32WechatRpaSurfaceInspector]::AttachThreadInput($currentThread, $targetThread, $true)
      }
      [void][Win32WechatRpaSurfaceInspector]::BringWindowToTop($hWnd)
      [void][Win32WechatRpaSurfaceInspector]::SetForegroundWindow($hWnd)
    } finally {
      if ($attachedTarget) { [void][Win32WechatRpaSurfaceInspector]::AttachThreadInput($currentThread, $targetThread, $false) }
      if ($attachedForeground) { [void][Win32WechatRpaSurfaceInspector]::AttachThreadInput($currentThread, $foregroundThread, $false) }
    }
    Start-Sleep -Milliseconds 120
  }
  [uint32]$currentInputTick = [Win32WechatRpaSurfaceInspector]::GetLastInputTick()
  if ($currentInputTick -eq [uint32]::MaxValue) {
    @{ ok = $false; reason = "wechat_input_lease_unavailable"; rule_id = (Write-XiaoxiFailure "wx1-r021" "wechat_input_lease_unavailable"); pid = $expectedPid; hWnd = $expectedHWnd; safety_diagnostics = @{ phase = "prepare_wechat_window"; input_lease = "unavailable"; expected_hWnd = [int64]$expectedHWnd; foreground_hWnd = [int64]([Win32WechatRpaSurfaceInspector]::GetForegroundWindow().ToInt64()) } } | ConvertTo-Json -Compress
    exit
  }
  if ($currentInputTick -ne $inputTick) {
    @{ ok = $false; reason = "wechat_external_input_detected"; rule_id = (Write-XiaoxiFailure "wx1-r022" "wechat_external_input_detected"); pid = $expectedPid; hWnd = $expectedHWnd; safety_diagnostics = @{ phase = "prepare_wechat_window"; expected_input_tick = [uint64]$inputTick; current_input_tick = [uint64]$currentInputTick; expected_hWnd = [int64]$expectedHWnd; foreground_hWnd = [int64]([Win32WechatRpaSurfaceInspector]::GetForegroundWindow().ToInt64()) } } | ConvertTo-Json -Compress
    exit
  }
}
if ([Win32WechatRpaSurfaceInspector]::GetForegroundWindow() -ne $hWnd) {
  @{ ok = $false; reason = "wechat_window_not_foreground"; safety_diagnostics = (Get-XiaoxiForegroundEvidence $expectedPid); rule_id = (Write-XiaoxiFailure "wx1-r023" "wechat_window_not_foreground"); pid = $expectedPid; hWnd = $expectedHWnd } | ConvertTo-Json -Compress
  exit
}
[uint32]$dpi = 96
try {
  $observedDpi = [Win32WechatRpaSurfaceInspector]::GetDpiForWindow($hWnd)
  if ($observedDpi -ge 72 -and $observedDpi -le 480) { $dpi = $observedDpi }
} catch {}
$prepareViewport = $focusExact -and $surfaceMode -ceq "standalone" -and [string]$env:XIAOXI_WECHAT_PREPARE_MOMENTS_VIEWPORT -ceq "1"
$targetWorkArea = [System.Windows.Forms.Screen]::FromHandle($hWnd).WorkingArea
$targetDpiScale = [double]$dpi / 96.0
$targetLayoutMode = if ($surfaceMode -ceq "standalone") { "${WECHAT_MOMENTS_STANDALONE_WINDOW_LAYOUT_MODE}" } else { "${WECHAT_RPA_WINDOW_LAYOUT_MODE}" }
$targetLeft = if ($surfaceMode -ceq "standalone") { [int]$initialRect.left } else { [int]$targetWorkArea.Left }
$targetTop = if ($surfaceMode -ceq "standalone" -and -not $prepareViewport) { [int]$initialRect.top } else { [int]$targetWorkArea.Top }
$targetWidth = if ($surfaceMode -ceq "standalone") {
  [int]$initialRect.width
} else {
  [Math]::Min([int]$targetWorkArea.Width, [int][Math]::Round(${WECHAT_STABLE_WINDOW_LAYOUT.width} * $targetDpiScale))
}
$targetHeight = if ($surfaceMode -ceq "standalone") {
  $(if ($prepareViewport) { [int]$targetWorkArea.Height } else { [int]$initialRect.height })
} else {
  [Math]::Min([int]$targetWorkArea.Height, [int][Math]::Round(${WECHAT_STABLE_WINDOW_LAYOUT.height} * $targetDpiScale))
}
if ($prepareViewport) {
  # Entry preparation only: use the actual monitor work area, then bind the
  # resulting geometry. Later action/scroll checks never request this flag.
  $targetWidth = [Math]::Min($targetWidth, [int]$targetWorkArea.Width)
  $targetLeft = [Math]::Max([int]$targetWorkArea.Left, [Math]::Min($targetLeft, [int]$targetWorkArea.Right - $targetWidth))
  if ([Win32WechatRpaSurfaceInspector]::GetForegroundWindow() -ne $hWnd -or
    [Win32WechatRpaSurfaceInspector]::GetLastInputTick() -ne $inputTick -or
    -not [Win32WechatRpaSurfaceInspector]::SetWindowPos($hWnd, [IntPtr]::Zero, $targetLeft, $targetTop, $targetWidth, $targetHeight, 0x0014)) {
    @{ ok=$false; reason="moments_window_changed" } | ConvertTo-Json -Compress
    exit
  }
  Start-Sleep -Milliseconds 200
}
if ($focusExact) {
  $finalRect = New-Object Win32WechatRpaSurfaceInspector+RECT
  [uint32]$finalPid = 0
  $finalTitleText = New-Object System.Text.StringBuilder 512
  $finalClassText = New-Object System.Text.StringBuilder 256
  $finalReady = [Win32WechatRpaSurfaceInspector]::IsWindow($hWnd) -and
    [Win32WechatRpaSurfaceInspector]::GetWindowRect($hWnd, [ref]$finalRect) -and
    [Win32WechatRpaSurfaceInspector]::GetWindowThreadProcessId($hWnd, [ref]$finalPid) -ne 0
  [void][Win32WechatRpaSurfaceInspector]::GetWindowText($hWnd, $finalTitleText, $finalTitleText.Capacity)
  [void][Win32WechatRpaSurfaceInspector]::GetClassName($hWnd, $finalClassText, $finalClassText.Capacity)
  $expectedFinalLeft = $(if ($prepareViewport) { $targetLeft } else { $initialRect.left })
  $expectedFinalTop = $(if ($prepareViewport) { $targetTop } else { $initialRect.top })
  $expectedFinalWidth = $(if ($prepareViewport) { $targetWidth } else { $initialRect.width })
  $expectedFinalHeight = $(if ($prepareViewport) { $targetHeight } else { $initialRect.height })
  if (-not $finalReady -or [int]$finalPid -ne $expectedPid -or
    $finalTitleText.ToString().Trim() -cne $expectedTitle -or $finalClassText.ToString().Trim() -cne $expectedClass -or
    $finalRect.Left -ne $expectedFinalLeft -or $finalRect.Top -ne $expectedFinalTop -or
    ($finalRect.Right - $finalRect.Left) -ne $expectedFinalWidth -or
    ($finalRect.Bottom - $finalRect.Top) -ne $expectedFinalHeight -or [int]$dpi -ne [int]$initialDpi) {
    @{ ok = $false; reason = "moments_window_changed"; rule_id = (Write-XiaoxiFailure "wx1-r024" "moments_window_changed"); pid = $expectedPid; hWnd = $expectedHWnd } | ConvertTo-Json -Compress
    exit
  }
  $rect = $finalRect
  $width = $finalRect.Right - $finalRect.Left
  $height = $finalRect.Bottom - $finalRect.Top
}
$layoutMode = $targetLayoutMode
$normalized = [Math]::Abs($rect.Left - $targetLeft) -le 3 -and [Math]::Abs($rect.Top - $targetTop) -le 3 -and
  [Math]::Abs($width - $targetWidth) -le 3 -and [Math]::Abs($height - $targetHeight) -le 3
if ($surfaceMode -ceq "integrated") {
  try { $surfaceRoot = [System.Windows.Automation.AutomationElement]::FromHandle($hWnd) } catch { $surfaceRoot = $null }
  $surfaceEvidence = Get-MomentsRenderPaneEvidence $surfaceRoot $expectedPid
  $normalized = $normalized -and [bool]$surfaceEvidence.ok
}
if (-not $normalized) {
  @{ ok = $false; reason = "wechat_window_not_ready"; rule_id = (Write-XiaoxiFailure "wx1-r025" "wechat_window_not_ready"); pid = $expectedPid; hWnd = $expectedHWnd } | ConvertTo-Json -Compress
  exit
}
if ($focusExact) {
  [uint32]$finalObservedInputTick = [Win32WechatRpaSurfaceInspector]::GetLastInputTick()
  if ($finalObservedInputTick -eq [uint32]::MaxValue) {
    @{ ok = $false; reason = "wechat_input_lease_unavailable"; rule_id = (Write-XiaoxiFailure "wx1-r026" "wechat_input_lease_unavailable"); pid = $expectedPid; hWnd = $expectedHWnd; safety_diagnostics = @{ phase = "prepare_wechat_window"; input_lease = "unavailable"; expected_hWnd = [int64]$expectedHWnd; foreground_hWnd = [int64]([Win32WechatRpaSurfaceInspector]::GetForegroundWindow().ToInt64()) } } | ConvertTo-Json -Compress
    exit
  }
  if ($finalObservedInputTick -ne $inputTick) {
    @{ ok = $false; reason = "wechat_external_input_detected"; rule_id = (Write-XiaoxiFailure "wx1-r027" "wechat_external_input_detected"); pid = $expectedPid; hWnd = $expectedHWnd; safety_diagnostics = @{ phase = "prepare_wechat_window"; expected_input_tick = [uint64]$inputTick; current_input_tick = [uint64]$finalObservedInputTick; expected_hWnd = [int64]$expectedHWnd; foreground_hWnd = [int64]([Win32WechatRpaSurfaceInspector]::GetForegroundWindow().ToInt64()) } } | ConvertTo-Json -Compress
    exit
  }
}
if ($focusExact -and [Win32WechatRpaSurfaceInspector]::GetForegroundWindow() -ne $hWnd) {
  @{ ok = $false; reason = "wechat_window_not_foreground"; safety_diagnostics = (Get-XiaoxiForegroundEvidence $expectedPid); rule_id = (Write-XiaoxiFailure "wx1-r028" "wechat_window_not_foreground"); pid = $expectedPid; hWnd = $expectedHWnd } | ConvertTo-Json -Compress
  exit
}
if ($focusExact -and (-not [Win32WechatRpaSurfaceInspector]::IsWindowVisible($hWnd) -or
  [Win32WechatRpaSurfaceInspector]::IsIconic($hWnd))) {
  @{ ok = $false; reason = "wechat_window_not_ready"; rule_id = (Write-XiaoxiFailure "wx1-r029" "wechat_window_not_ready"); pid = $expectedPid; hWnd = $expectedHWnd } | ConvertTo-Json -Compress
  exit
}
$finalInputTick = if ($focusExact) { [uint32]$inputTick } else { [Win32WechatRpaSurfaceInspector]::GetLastInputTick() }
@{
  ok = $true
  inspectionOnly = -not $focusExact
  focusOnly = [bool]$focusExact -and -not $prepareViewport
  viewportPrepared = [bool]$prepareViewport
  surfaceMode = $surfaceMode
  normalized = [bool]$normalized
  layoutMode = $layoutMode
  focused = $true
  title = $title
  processName = $process.ProcessName
  windowClass = $windowClass
  pid = $expectedPid
  hWnd = $expectedHWnd
  x = $rect.Left
  y = $rect.Top
  width = $width
  height = $height
  dpi = $dpi
  inputTick = [uint32]$finalInputTick
} | ConvertTo-Json -Compress
`;

function normalizeWechatMainWindow(context = {}, runner = runPowerShell) {
  const requestedIdleMs = Number(context.minIdleMs);
  const minIdleMs = Number.isFinite(requestedIdleMs)
    ? Math.max(0, Math.min(60_000, Math.floor(requestedIdleMs)))
    : 0;
  const wechatExe = process.env.XIAOXI_WECHAT_EXE || wechatExecutableForLaunch();
  // Resolve the exact WeChat host HWND once, restore it to the stable_target
  // layout, and keep the same window identity through the operation.
  return runner(NORMALIZE_WECHAT_WINDOW_SCRIPT, {
    XIAOXI_EXPECTED_PID: String(context.expectedPid ?? context.pid ?? ""),
    XIAOXI_EXPECTED_HWND: String(context.expectedHWnd ?? context.hWnd ?? ""),
    XIAOXI_WECHAT_MIN_IDLE_MS: String(minIdleMs),
    XIAOXI_WECHAT_EXE: wechatExe
  }, { ensure: false, timeout: WECHAT_WINDOW_PREPARE_TIMEOUT_MS, windowDiagnostics: true, signal: context.signal });
}

function normalizeWechatMainWindowAsync(context = {}, runner = runPowerShellAsync) {
  return Promise.resolve(normalizeWechatMainWindow(context, runner));
}

function inspectForegroundWechatMainWindow(context = {}, runner = runPowerShell) {
  return runner(NORMALIZE_WECHAT_WINDOW_SCRIPT, {
    XIAOXI_EXPECTED_PID: String(context.expectedPid ?? context.pid ?? ""),
    XIAOXI_EXPECTED_HWND: String(context.expectedHWnd ?? context.hWnd ?? ""),
    XIAOXI_WECHAT_MIN_IDLE_MS: String(context.minIdleMs ?? 0),
    XIAOXI_WECHAT_INSPECT_ONLY: "1"
  }, { ensure: false, timeout: WECHAT_WINDOW_PREPARE_TIMEOUT_MS, windowDiagnostics: true, signal: context.signal });
}

// A visibility hint only. Do not restore/focus WeChat or repeat the contact search while covered.
async function inspectWechatSendPointAsync({ signal } = {}, runner = runPowerShellAsync) {
  const result = await runner(NORMALIZE_WECHAT_WINDOW_SCRIPT, {
    XIAOXI_WECHAT_INSPECT_ONLY: "1", XIAOXI_INSPECT_SEND_POINT: "1"
  }, { ensure: false, hosted: true, timeout: 4000, signal });
  return result?.ok === true && result.sendPointVisible === true;
}

function inspectForegroundWechatRpaSurface(context = {}, runner = runPowerShell) {
  const expectedPid = Number(context.expectedPid ?? context.pid);
  const expectedHWnd = String(context.expectedHWnd ?? context.hWnd ?? "").trim();
  const expectedTitle = String(context.expectedTitle ?? context.title ?? "").trim();
  const expectedWindowClass = String(context.expectedWindowClass ?? context.windowClass ?? context.className ?? "").trim();
  const surfaceMode = context.surfaceMode === "standalone" ? "standalone" : context.surfaceMode === "integrated" ? "integrated" : "";
  if (!Number.isSafeInteger(expectedPid) || expectedPid <= 0 || !/^[1-9]\d*$/u.test(expectedHWnd)
    || !expectedTitle || !expectedWindowClass || !surfaceMode) {
    return { ok: false, reason: "wechat_window_identity_mismatch" };
  }
  return runner(INSPECT_WECHAT_RPA_SURFACE_SCRIPT, {
    XIAOXI_EXPECTED_PID: String(expectedPid),
    XIAOXI_EXPECTED_HWND: expectedHWnd,
    XIAOXI_WECHAT_EXPECTED_TITLE: expectedTitle,
    XIAOXI_WECHAT_EXPECTED_CLASS: expectedWindowClass,
    XIAOXI_WECHAT_SURFACE_MODE: surfaceMode,
    XIAOXI_WECHAT_FOCUS_EXACT: context.focusExact === true ? "1" : "0",
    XIAOXI_WECHAT_PREPARE_MOMENTS_VIEWPORT: context.prepareMomentsViewport === true ? "1" : "0",
    XIAOXI_WECHAT_MIN_IDLE_MS: String(context.minIdleMs ?? 0),
    XIAOXI_WECHAT_EXPECTED_X: String(context.expectedX ?? context.x ?? context.left ?? ""),
    XIAOXI_WECHAT_EXPECTED_Y: String(context.expectedY ?? context.y ?? context.top ?? ""),
    XIAOXI_WECHAT_EXPECTED_WIDTH: String(context.expectedWidth ?? context.width ?? ""),
    XIAOXI_WECHAT_EXPECTED_HEIGHT: String(context.expectedHeight ?? context.height ?? ""),
    XIAOXI_WECHAT_EXPECTED_DPI: String(context.expectedDpi ?? context.dpi ?? "")
  }, { ensure: false, signal: context.signal });
}

async function focusExactWechatRpaSurfaceAsync(context = {}, runner = runPowerShellAsync) {
  if (!["integrated", "standalone"].includes(context.surfaceMode)) {
    return { ok: false, reason: "moments_window_identity_mismatch" };
  }
  const expectedGeometry = [context.x ?? context.left, context.y ?? context.top, context.width, context.height].map(Number);
  const expectedDpi = context.dpi == null || context.dpi === "" ? null : Number(context.dpi);
  if (!expectedGeometry.every(Number.isInteger) || expectedGeometry[2] < 300 || expectedGeometry[3] < 300
    || (expectedDpi !== null && (!Number.isInteger(expectedDpi) || expectedDpi < 72 || expectedDpi > 480))) {
    return { ok: false, reason: "moments_window_identity_mismatch" };
  }
  const result = await inspectForegroundWechatRpaSurface({ ...context, focusExact: true }, runner);
  if (!result?.ok) return result || { ok: false, reason: "wechat_window_not_ready" };
  const integrated = context.surfaceMode === "integrated";
  const expectedLayoutMode = integrated
    ? WECHAT_RPA_WINDOW_LAYOUT_MODE
    : WECHAT_MOMENTS_STANDALONE_WINDOW_LAYOUT_MODE;
  const preparingViewport = context.prepareMomentsViewport === true && !integrated;
  if (result.focusOnly !== !preparingViewport || (preparingViewport && result.viewportPrepared !== true)
    || result.inspectionOnly !== false || result.focused !== true
    || result.normalized !== true || result.layoutMode !== expectedLayoutMode
    || result.surfaceMode !== context.surfaceMode
    || !sameWindowIdentifier(context.pid, result.pid) || !sameWindowIdentifier(context.hWnd, result.hWnd)
    || (context.processName != null && String(context.processName) !== String(result.processName ?? ""))
    || String(context.title ?? "") !== String(result.title ?? "")
    || String(context.windowClass ?? context.className ?? "") !== String(result.windowClass ?? "")
    || (!preparingViewport && (expectedGeometry[0] !== Number(result.x) || expectedGeometry[1] !== Number(result.y)
      || expectedGeometry[2] !== Number(result.width) || expectedGeometry[3] !== Number(result.height)))
    || ![result.x, result.y, result.width, result.height].map(Number).every(Number.isInteger)
    || Number(result.width) < 300 || Number(result.height) < 300
    || (expectedDpi !== null && expectedDpi !== Number(result.dpi))) {
    return { ...result, ok: false, reason: "moments_window_identity_mismatch" };
  }
  return result;
}

function sameWindowIdentifier(expected, actual) {
  const expectedText = String(expected ?? "").trim();
  if (!expectedText) return true;
  const actualText = String(actual ?? "").trim();
  if (!actualText) return false;
  try {
    return BigInt(expectedText) === BigInt(actualText);
  } catch {
    return expectedText === actualText;
  }
}

function validatePreparedWechatRpaWindow(result, context = {}) {
  if (result?.ok !== true) {
    return result?.reason ? result : { ok: false, reason: "wechat_window_not_ready" };
  }
  const expectedPid = context.expectedPid ?? context.pid ?? "";
  const expectedHWnd = context.expectedHWnd ?? context.hWnd ?? "";
  if (!sameWindowIdentifier(expectedPid, result.pid) || !sameWindowIdentifier(expectedHWnd, result.hWnd)) {
    return { ...result, ok: false, reason: "wechat_window_identity_mismatch" };
  }
  const pid = Number(result.pid);
  const hWnd = String(result.hWnd ?? "").trim();
  if (!Number.isSafeInteger(pid) || pid <= 0 || !/^[1-9][0-9]{0,19}$/u.test(hWnd)
    || !isPreparedWechatRpaLayout(result)) {
    return { ...result, ok: false, reason: "wechat_window_not_ready" };
  }
  if (context.requireFocused === true && result.focused !== true) {
    return { ...result, ok: false, reason: "wechat_window_not_foreground" };
  }
  return result;
}

function isPreparedWechatRpaLayout(result) {
  return result?.normalized === true && result.layoutMode === WECHAT_RPA_WINDOW_LAYOUT_MODE;
}

function prepareWechatRpaWindow(context = {}, runner = runPowerShell) {
  return validatePreparedWechatRpaWindow(normalizeWechatMainWindow(context, runner), context);
}

async function prepareWechatRpaWindowAsync(context = {}, runner = runPowerShellAsync) {
  const result = await normalizeWechatMainWindowAsync(context, runner);
  return validatePreparedWechatRpaWindow(result, context);
}

function focusWechatWindow(context = {}, runner = runPowerShell) {
  return normalizeWechatMainWindow(context, runner);
}

function focusWechatWindowAsync(context = {}, runner = runPowerShellAsync) {
  return normalizeWechatMainWindowAsync(context, runner);
}

const SEARCH_SCRIPT = `
${PREPARATION_PERMIT_POWERSHELL}
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Win32WechatWindowSearch {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public UIntPtr extraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort virtualKey; public ushort scanCode; public uint flags; public uint time; public UIntPtr extraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUT {
    [FieldOffset(0)] public uint type;
    [FieldOffset(8)] public MOUSEINPUT mouseInput;
    [FieldOffset(8)] public KEYBDINPUT keyboardInput;
  }
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr extraData);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT point);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extraInfo);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  [DllImport("user32.dll")] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  private const uint KeyEventfKeyUp = 0x0002u;
  private const uint KeyEventfUnicode = 0x0004u;
  public static uint ExpectedInputTick = UInt32.MaxValue;
  private static bool SendOwnedInputs(INPUT[] inputs) {
    UIntPtr marker = WechatSearchInputGuard.Begin(inputs.Length, ExpectedInputTick);
    if (marker == UIntPtr.Zero) return false;
    for (int index = 0; index < inputs.Length; index++) {
      // Let Windows stamp the event; prefilled time can differ from GetLastInputInfo.
      inputs[index].keyboardInput.time = 0;
      inputs[index].keyboardInput.extraInfo = marker;
    }
    uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
    return WechatSearchInputGuard.Confirm(sent);
  }
  public static bool SearchKey(ushort key, bool control) {
    if (IntPtr.Size != 8) { WechatSearchInputGuard.FailureReason = "wechat_search_input_failed"; return false; }
    INPUT[] inputs = new INPUT[control ? 4 : 2];
    int offset = control ? 1 : 0;
    for (int index = 0; index < inputs.Length; index++) inputs[index].type = 1;
    if (control) {
      inputs[0].keyboardInput.virtualKey = 0x11;
      inputs[3].keyboardInput.virtualKey = 0x11;
      inputs[3].keyboardInput.flags = KeyEventfKeyUp;
    }
    inputs[offset].keyboardInput.virtualKey = key;
    inputs[offset + 1].keyboardInput.virtualKey = key;
    inputs[offset + 1].keyboardInput.flags = KeyEventfKeyUp;
    return SendOwnedInputs(inputs);
  }
  public static bool AtomicUnicodeText(string text) {
    if (IntPtr.Size != 8 || String.IsNullOrEmpty(text) || text.Length > 500) { WechatSearchInputGuard.FailureReason = "wechat_search_input_failed"; return false; }
    INPUT[] inputs = new INPUT[text.Length * 2];
    for (int index = 0; index < text.Length; index++) {
      ushort codeUnit = text[index];
      inputs[index * 2].type = 1;
      inputs[index * 2].keyboardInput = new KEYBDINPUT { virtualKey = 0, scanCode = codeUnit, flags = KeyEventfUnicode, time = 0, extraInfo = UIntPtr.Zero };
      inputs[index * 2 + 1].type = 1;
      inputs[index * 2 + 1].keyboardInput = new KEYBDINPUT { virtualKey = 0, scanCode = codeUnit, flags = KeyEventfUnicode | KeyEventfKeyUp, time = 0, extraInfo = UIntPtr.Zero };
    }
    return SendOwnedInputs(inputs);
  }
  public static uint GetLastInputTick() {
    LASTINPUTINFO info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(info);
    if (Environment.GetEnvironmentVariable("XIAOXI_UNATTENDED_INPUT") == "1") return 1u; return GetLastInputInfo(ref info) ? info.dwTime : UInt32.MaxValue;
  }
  public static uint GetLastInputIdleMilliseconds() {
    uint tick = GetLastInputTick();
    return tick == UInt32.MaxValue ? UInt32.MaxValue : unchecked((uint)Environment.TickCount - tick);
  }
}
${WECHAT_SEARCH_INPUT_GUARD_CSHARP}
"@
$query = [Environment]::GetEnvironmentVariable("XIAOXI_SEARCH_QUERY")
$compactQuery = [Text.RegularExpressions.Regex]::Replace(([string]$query).Normalize([Text.NormalizationForm]::FormKC), "\\s+", "").ToLowerInvariant()
$networkSearchPattern = @(${NETWORK_SEARCH_LABELS.map((label) => JSON.stringify(label)).join(",")})
$ocrScale = 2
$pressEnter = [Environment]::GetEnvironmentVariable("XIAOXI_PRESS_ENTER") -eq "1"
$resultAutomationId = [Environment]::GetEnvironmentVariable("XIAOXI_SEARCH_RESULT_AUTOMATION_ID")
$observeLocalResults = [Environment]::GetEnvironmentVariable("XIAOXI_OBSERVE_LOCAL_RESULTS") -eq "1"
$script:searchAsTaskMethod = $null
${WECHAT_SCREEN_OCR_POWERSHELL}
${WECHAT_SEARCH_OCR_ROWS_POWERSHELL}
$expectedPid = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_PID")
$expectedHwnd = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_HWND")
$exactWindowBinding = -not [string]::IsNullOrWhiteSpace($expectedPid) -and -not [string]::IsNullOrWhiteSpace($expectedHwnd)
if (-not $exactWindowBinding) {
  @{ ok = $false; reason = "wechat_window_identity_missing"; rule_id = (Write-XiaoxiFailure "wx1-r030" "wechat_window_identity_missing") } | ConvertTo-Json -Compress
  exit
}
[int]$minimumIdleMs = 0
if (-not [int]::TryParse([string][Environment]::GetEnvironmentVariable("XIAOXI_WECHAT_MIN_IDLE_MS"), [ref]$minimumIdleMs) -or $minimumIdleMs -lt 0) { $minimumIdleMs = 0 }
$minimumIdleMs = [Math]::Min($minimumIdleMs, 60000)
$processNames = @("Weixin", "WeChat")
$script:inputLeaseActive = $false
$script:inputLeaseTick = [uint32]::MaxValue
${SEARCH_SURFACE_PS}
${SEARCH_EDIT_PS}
$script:searchMode = ""
$script:searchInputPhase = "search_quiet_check"
function Stop-SearchForActiveUser {
  @{ ok = $false; reason = "wechat_user_active"; rule_id = (Write-XiaoxiFailure "wx1-r031" "wechat_user_active"); pid = $matched.pid; hWnd = $matched.hWnd; safety_diagnostics = @{ phase = $script:searchInputPhase; required_idle_ms = [int64]$minimumIdleMs; observed_idle_ms = [int64]$idleMs; expected_hWnd = [int64]$matched.hWnd; foreground_hWnd = [int64]([Win32WechatWindowSearch]::GetForegroundWindow().ToInt64()) } } | ConvertTo-Json -Compress
  exit
}
function Stop-SearchForExternalInput([uint32]$expectedInputTick, [uint32]$currentInputTick) {
  @{ ok = $false; reason = "wechat_external_input_detected"; rule_id = (Write-XiaoxiFailure "wx1-r032" "wechat_external_input_detected"); pid = $matched.pid; hWnd = $matched.hWnd; safety_diagnostics = @{ phase = $script:searchInputPhase; expected_input_tick = [uint64]$expectedInputTick; current_input_tick = [uint64]$currentInputTick; expected_hWnd = [int64]$matched.hWnd; foreground_hWnd = [int64]([Win32WechatWindowSearch]::GetForegroundWindow().ToInt64()) } } | ConvertTo-Json -Compress
  exit
}
function Stop-SearchForInputLeaseUnavailable {
  @{ ok = $false; reason = "wechat_input_lease_unavailable"; rule_id = (Write-XiaoxiFailure "wx1-r033" "wechat_input_lease_unavailable"); pid = $matched.pid; hWnd = $matched.hWnd; safety_diagnostics = @{ phase = $script:searchInputPhase; expected_hWnd = [int64]$matched.hWnd; foreground_hWnd = [int64]([Win32WechatWindowSearch]::GetForegroundWindow().ToInt64()) } } | ConvertTo-Json -Compress
  exit
}
function Stop-SearchForWindowNotForeground {
  Stop-XiaoxiSearchSurface "wechat_window_not_foreground" ([XiaoxiSurface]::GetForegroundWindow())
}
function Assert-ExactSearchForeground {
  Assert-XiaoxiSearchSurface
  if ($script:inputLeaseActive) {
    if (-not [WechatSearchInputGuard]::IsAvailable) { Stop-SearchForInputLeaseUnavailable }
    [uint32]$currentInputTick = [Win32WechatWindowSearch]::GetLastInputTick()
    if ($currentInputTick -eq [uint32]::MaxValue) { Stop-SearchForInputLeaseUnavailable }
    if ([WechatSearchInputGuard]::ExternalInput -or $currentInputTick -ne $script:inputLeaseTick) {
      Stop-SearchForExternalInput $script:inputLeaseTick $currentInputTick
    }
    [Win32WechatWindowSearch]::ExpectedInputTick = $script:inputLeaseTick
  }
}
function Rebase-ExactSearchInputLease {
  if ($exactWindowBinding) {
    $script:inputLeaseTick = [WechatSearchInputGuard]::ConfirmedTick
    if ($script:inputLeaseTick -eq [uint32]::MaxValue) { Stop-SearchForInputLeaseUnavailable }
    $script:inputLeaseActive = $true
  }
}
function Stop-SearchForOwnedInputFailure {
  Assert-XiaoxiSearchSurface
  $reason = [WechatSearchInputGuard]::FailureReason
  if ($reason -eq "wechat_external_input_detected") { Stop-SearchForExternalInput $script:inputLeaseTick ([Win32WechatWindowSearch]::GetLastInputTick()) }
  if ($reason -eq "wechat_window_not_foreground") { Stop-SearchForWindowNotForeground }
  if ($reason -eq "wechat_input_lease_unavailable") { Stop-SearchForInputLeaseUnavailable }
  @{ ok = $false; reason = "wechat_search_input_failed"; rule_id = (Write-XiaoxiFailure "wx1-r036" "wechat_search_input_failed"); pid = $matched.pid; hWnd = $matched.hWnd; safety_diagnostics = @{ phase = $script:searchInputPhase } } | ConvertTo-Json -Compress
  exit
}
function Find-SearchPopup {
  $script:searchPopup = $null
  $script:searchPopupCandidateCount = 0
  $callback = [Win32WechatWindowSearch+EnumWindowsProc]{
    param([IntPtr]$hWnd, [IntPtr]$lParam)
    if ($hWnd -eq [IntPtr]$matched.hWnd -or -not [Win32WechatWindowSearch]::IsWindowVisible($hWnd)) { return $true }
    [uint32]$windowPid = 0
    [void][Win32WechatWindowSearch]::GetWindowThreadProcessId($hWnd, [ref]$windowPid)
    if ([int]$windowPid -ne [int]$matched.pid) { return $true }
    $class = [Text.StringBuilder]::new(256)
    [void][Win32WechatWindowSearch]::GetClassName($hWnd, $class, $class.Capacity)
    if ($class.ToString() -notmatch '^Qt.*QWindowToolSaveBits$') { return $true }
    $rect = New-Object Win32WechatWindowSearch+RECT
    if (-not [Win32WechatWindowSearch]::GetWindowRect($hWnd, [ref]$rect)) { return $true }
    $dpi = [Win32WechatWindowSearch]::GetDpiForWindow($hWnd)
    if ($dpi -lt 72) { $dpi = [Win32WechatWindowSearch]::GetDpiForWindow([IntPtr]$matched.hWnd) }
    if ($dpi -lt 72) { return $true }
    # Qt's dropdown shadow can extend a few physical pixels below the main window.
    $shadowMargin = [Math]::Ceiling(8 * $dpi / 96)
    $width = $rect.Right - $rect.Left; $height = $rect.Bottom - $rect.Top
    if ($width -lt 120 -or $height -lt 100 -or $rect.Left -lt $matched.x -or
        $rect.Left -gt $matched.x + $matched.width * 0.3 -or
        $rect.Right -gt $matched.x + $matched.width -or
        $rect.Top -lt $matched.y + 40 -or $rect.Top -gt $matched.y + $matched.height * 0.4 -or
        $rect.Bottom -gt $matched.y + $matched.height + $shadowMargin) { return $true }
    $script:searchPopupCandidateCount += 1
    $script:searchPopup = @{ left=$rect.Left; top=$rect.Top; right=$rect.Right; bottom=$rect.Bottom;
      dpi=[int]$dpi; hWnd=$hWnd.ToInt64() }
    return $true
  }
  [void][Win32WechatWindowSearch]::EnumWindows($callback, [IntPtr]::Zero)
  if ($script:searchPopupCandidateCount -ne 1) { return $null }
  return $script:searchPopup
}
$matched = $null
$callback = [Win32WechatWindowSearch+EnumWindowsProc]{
  param([IntPtr]$hWnd, [IntPtr]$lParam)
  if ($matched -ne $null) { return $true }
  if ([Win32WechatWindowSearch]::IsWindowVisible($hWnd)) {
    $text = New-Object System.Text.StringBuilder 512
    [void][Win32WechatWindowSearch]::GetWindowText($hWnd, $text, $text.Capacity)
    $title = $text.ToString().Trim()
    $rect = New-Object Win32WechatWindowSearch+RECT
    [void][Win32WechatWindowSearch]::GetWindowRect($hWnd, [ref]$rect)
    $w = $rect.Right - $rect.Left
    $h = $rect.Bottom - $rect.Top
    [uint32]$windowProcessId = 0
    [void][Win32WechatWindowSearch]::GetWindowThreadProcessId($hWnd, [ref]$windowProcessId)
    $proc = Get-Process -Id $windowProcessId -ErrorAction SilentlyContinue
    $matchesExpected = ([string]::IsNullOrWhiteSpace($expectedPid) -or [string]$windowProcessId -eq $expectedPid) -and ([string]::IsNullOrWhiteSpace($expectedHwnd) -or [string]$hWnd.ToInt64() -eq $expectedHwnd)
    if ($proc -and $matchesExpected -and $processNames -contains $proc.ProcessName -and $w -ge 600 -and $h -ge 500) {
      $focused = [Win32WechatWindowSearch]::GetForegroundWindow() -eq $hWnd
      $script:matched = @{ title = $title; focused = $focused; processName = $proc.ProcessName; pid = [int]$windowProcessId; hWnd = $hWnd.ToInt64(); x = $rect.Left; y = $rect.Top; width = $w; height = $h }
    }
  }
  return $true
}
[void][Win32WechatWindowSearch]::EnumWindows($callback, [IntPtr]::Zero)
if ($matched -eq $null) {
  @{ ok = $false; reason = "wechat_window_not_found"; rule_id = (Write-XiaoxiFailure "wx1-r037" "wechat_window_not_found") } | ConvertTo-Json -Compress
  exit
}
# A read-only discovery can supply the binding for the legacy dry-run caller.
# Never use an unbound input lease even when no handle was passed to the script.
if (-not $exactWindowBinding) {
  $expectedPid = [string]$matched.pid
  $expectedHwnd = [string]$matched.hWnd
  $exactWindowBinding = $true
}
if (-not $matched.focused) { Stop-SearchForWindowNotForeground }
Assert-XiaoxiSearchSurface
$idleMs = [Win32WechatWindowSearch]::GetLastInputIdleMilliseconds()
if ($minimumIdleMs -gt 0) {
  if ($idleMs -eq [uint32]::MaxValue) { Stop-SearchForInputLeaseUnavailable }
  if ([uint64]$idleMs -lt [uint64]$minimumIdleMs) { Stop-SearchForActiveUser }
}
# Field (user, 2026-11-14): with the cursor left over the search dropdown (where the last
# contact's result was clicked) WeChat highlights the hovered row and the result check could
# fail; with the cursor elsewhere it never did. Park it on WeChat's own title strip, without
# clicking, before the input baseline is taken (a cursor move counts as input). Only when the
# cursor rests on this WeChat window and the computer has been untouched for 1.5 s: never
# take the mouse from a person using it. The main fix is in the result click, which moves the
# cursor away right after its own click; this covers a cursor left there by anything else.
$script:searchCursorParked = $false
$parkPoint = New-Object Win32WechatWindowSearch+POINT
$parkIdleMs = [Win32WechatWindowSearch]::GetLastInputIdleMilliseconds()
[uint32]$parkCursorPid = 0
if ($parkIdleMs -ne [uint32]::MaxValue -and [uint64]$parkIdleMs -ge 1500 -and
    [Win32WechatWindowSearch]::GetCursorPos([ref]$parkPoint)) {
  # Any window of this WeChat process counts, including its own search dropdown popup.
  [void][Win32WechatWindowSearch]::GetWindowThreadProcessId([Win32WechatWindowSearch]::WindowFromPoint($parkPoint), [ref]$parkCursorPid)
}
if ($parkCursorPid -ne 0 -and [int]$parkCursorPid -eq [int]$matched.pid) {
  $parkDpi = [int][Win32WechatWindowSearch]::GetDpiForWindow([IntPtr]$matched.hWnd)
  if ($parkDpi -le 0) { $parkDpi = 96 }
  $parkTarget = New-Object Win32WechatWindowSearch+POINT
  $parkTarget.X = [int]($matched.x + $matched.width * 0.5)
  $parkTarget.Y = [int]($matched.y + [Math]::Round(8 * $parkDpi / 96.0))
  # Already there (the result click parked it): a move to the same point stamps nothing.
  $parkNeeded = [Math]::Abs($parkPoint.X - $parkTarget.X) -gt 2 -or [Math]::Abs($parkPoint.Y - $parkTarget.Y) -gt 2
  if ($parkNeeded -and [Win32WechatWindowSearch]::GetAncestor([Win32WechatWindowSearch]::WindowFromPoint($parkTarget), 2).ToInt64() -eq [int64]$matched.hWnd) {
    $preParkTick = [Win32WechatWindowSearch]::GetLastInputTick()
    Assert-XiaoxiPreparationActive
    Assert-XiaoxiSearchSurface
    $script:searchCursorParked = [Win32WechatWindowSearch]::SetCursorPos($parkTarget.X, $parkTarget.Y)
    # Take the baseline only once Windows has stamped this move, however slow the PC
    # (unattended runs report a fixed tick, so there is nothing to wait for).
    $parkCanWait = [Environment]::GetEnvironmentVariable("XIAOXI_UNATTENDED_INPUT") -ne "1"
    for ($parkWait = 0; $parkCanWait -and $script:searchCursorParked -and $parkWait -lt 25 -and [Win32WechatWindowSearch]::GetLastInputTick() -eq $preParkTick; $parkWait++) {
      Start-Sleep -Milliseconds 20
    }
    Start-Sleep -Milliseconds 50
  }
}
$expectedInputTick = [Win32WechatWindowSearch]::GetLastInputTick()
if ($expectedInputTick -eq [uint32]::MaxValue) { Stop-SearchForInputLeaseUnavailable }
Start-Sleep -Milliseconds 300
$currentInputTick = [Win32WechatWindowSearch]::GetLastInputTick()
if ($currentInputTick -eq [uint32]::MaxValue) { Stop-SearchForInputLeaseUnavailable }
Assert-XiaoxiSearchSurface
if ($currentInputTick -ne $expectedInputTick) { Stop-SearchForExternalInput $expectedInputTick $currentInputTick }
# Called as a statement, never inside an expression: a stop inside it writes the result the caller must see.
# What the person had copied is put back in the finally below, after the results were read: WeChat may take the
# paste late, and a stop leaves through there too. Only text, a picture or files can be kept; with anything else
# on the clipboard the name is typed.
$script:searchClipboardText = $null
function Paste-SearchQuery([string]$text) {
  $script:searchQueryPasted = $false
  Add-Type -AssemblyName System.Windows.Forms
  try {
    $script:searchClipboardKind = "empty"; $script:searchClipboardOld = $null
    if ([System.Windows.Forms.Clipboard]::ContainsText()) { $script:searchClipboardKind = "text"; $script:searchClipboardOld = [System.Windows.Forms.Clipboard]::GetText() }
    elseif ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) { $script:searchClipboardKind = "files"; $script:searchClipboardOld = [System.Windows.Forms.Clipboard]::GetFileDropList() }
    elseif ([System.Windows.Forms.Clipboard]::ContainsImage()) { $script:searchClipboardKind = "image"; $script:searchClipboardOld = [System.Windows.Forms.Clipboard]::GetImage() }
    else {
      $held = [System.Windows.Forms.Clipboard]::GetDataObject()
      if ($held -and $held.GetFormats($false).Length) { return }
    }
    if ($script:searchClipboardKind -ne "empty" -and -not $script:searchClipboardOld) { return }
    $script:searchClipboardText = $text
    [System.Windows.Forms.Clipboard]::SetText($text)
    if ([System.Windows.Forms.Clipboard]::GetText() -cne $text) { return }
  } catch { return }
  $script:searchInputPhase = "search_query_input"
  Assert-ExactSearchForeground
  if (-not [Win32WechatWindowSearch]::SearchKey(0x56, $true)) { Stop-SearchForOwnedInputFailure }
  Rebase-ExactSearchInputLease
  Assert-ExactSearchForeground
  $script:searchQueryPasted = $true
}
function Restore-SearchClipboard {
  if (-not $script:searchClipboardText) { return }
  for ($try = 0; $try -lt 5; $try++) {
    try {
      # Something copied meanwhile is the person's: leave it.
      if ([System.Windows.Forms.Clipboard]::GetText() -cne $script:searchClipboardText) { break }
      switch ($script:searchClipboardKind) {
        "text" { [System.Windows.Forms.Clipboard]::SetText($script:searchClipboardOld) }
        "files" { [System.Windows.Forms.Clipboard]::SetFileDropList($script:searchClipboardOld) }
        "image" { [System.Windows.Forms.Clipboard]::SetImage($script:searchClipboardOld) }
        default { [System.Windows.Forms.Clipboard]::Clear() }
      }
      break
    } catch { Start-Sleep -Milliseconds 80 }
  }
  $script:searchClipboardText = $null
}
try {
$script:searchInputPhase = "search_focus"
try {
  $mainEditRoot = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$matched.hWnd)
  $searchBox = Find-XiaoxiSearchBox $mainEditRoot
} catch { Stop-XiaoxiSearchEdit }
Assert-XiaoxiSearchSurface
if ([Win32WechatWindowSearch]::GetLastInputTick() -ne $currentInputTick) { Stop-SearchForExternalInput $currentInputTick ([Win32WechatWindowSearch]::GetLastInputTick()) }
if ($searchBox) {
  # Click the unique Edit in the bound main window before taking the keyboard lease.
  $boxRect = $searchBox.Current.BoundingRectangle
  if ($boxRect.Width -lt 2 -or $boxRect.Height -lt 2) { Stop-XiaoxiSearchEdit }
  $bx = [int]($boxRect.X+$boxRect.Width/2); $by = [int]($boxRect.Y+$boxRect.Height/2)
  Assert-XiaoxiSearchSurface $bx $by -AtPoint -MainOnly
  if (-not [Win32WechatWindowSearch]::SetCursorPos($bx,$by)) { Stop-XiaoxiSearchEdit }
  Assert-XiaoxiSearchSurface $bx $by -AtPoint -Cursor -MainOnly
  [Win32WechatWindowSearch]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero)
  [Win32WechatWindowSearch]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
  for ($i=0; $i -lt 12; $i++) {
    Assert-XiaoxiSearchSurface
    if ($searchBox.Current.HasKeyboardFocus) { break }
    Start-Sleep -Milliseconds 40
  }
  Assert-XiaoxiEditFocus $searchBox
  $currentInputTick = [Win32WechatWindowSearch]::GetLastInputTick()
} elseif ($env:XIAOXI_SEARCH_BOX_SEEN -eq "1") { Stop-XiaoxiSearchEdit }
$script:inputLeaseTick = $currentInputTick
$script:inputLeaseActive = $exactWindowBinding
try {
if (-not [WechatSearchInputGuard]::Start([int64]$matched.hWnd)) { Stop-SearchForInputLeaseUnavailable }
$writeUnicode = {
  $script:searchInputPhase = "search_query_input"
  Assert-ExactSearchForeground
  if (-not [Win32WechatWindowSearch]::AtomicUnicodeText($query)) { Stop-SearchForOwnedInputFailure }
  Rebase-ExactSearchInputLease
  Assert-ExactSearchForeground
}
Assert-ExactSearchForeground
if ($searchBox) {
  try { Set-XiaoxiSearchText $searchBox $query $writeUnicode } catch { Stop-XiaoxiSearchEdit }
} else {
  # Only a missing edit may take the legacy shortcut path.
  $script:searchMode = "keyboard"
  if (-not [Win32WechatWindowSearch]::SearchKey(0x46, $true)) { Stop-SearchForOwnedInputFailure }
  Rebase-ExactSearchInputLease
  Assert-ExactSearchForeground
  Start-Sleep -Milliseconds 150
  $script:searchInputPhase = "search_select_all"
  Assert-ExactSearchForeground
  if (-not [Win32WechatWindowSearch]::SearchKey(0x41, $true)) { Stop-SearchForOwnedInputFailure }
  Rebase-ExactSearchInputLease
  Assert-ExactSearchForeground
  Start-Sleep -Milliseconds 50
  # Field (c4e40b85, 2026-12-22/23): this path cannot read the box back, and on that computer the character after a
  # typed "-" arrived as a second "-" (22 of 24 readable searches), so no such contact was ever found. A name with
  # a dash is pasted, as the message itself is; typing stays for every other name and when the clipboard is busy.
  $script:searchQueryPasted = $false
  if ($query.Contains("-")) { Paste-SearchQuery $query }
  if (-not $script:searchQueryPasted) { & $writeUnicode }
}
Start-Sleep -Milliseconds 300
Assert-ExactSearchForeground
$script:searchInputPhase = "search_observation"
$resultOpened = $false
$uiaCandidates = New-Object System.Collections.Generic.List[object]
# WeChat 4 names its result rows by class (mmui::SearchContentCellView, named by the display name), not by
# the search_item_function_ ids above, which it no longer has: every row was missed and the search fell
# back to reading the picture (47d2578f, 2026-11-26). The delete flow reads these rows (1.3.71).
$cellCandidates = New-Object System.Collections.Generic.List[object]
# The section headings between the rows (最常使用 / 联系人 / 群聊 / 聊天记录): each row carries the one above it,
# so a group or a chat-history row named like the person is never taken for the contact.
$cellHeaders = New-Object System.Collections.Generic.List[object]
$visualCandidates = New-Object System.Collections.Generic.List[object]
$recoveredNameRow = $null
$webSearchCandidates = New-Object System.Collections.Generic.List[object]
$ocrOk = $false
$webSearchVisible = $false
$webSearchTop = $null
$cropBounds = $null
$popupBounds = $null
$popupDpi = $null
$captureSource = "formula_crop"
if ($observeLocalResults) {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$matched.hWnd)
  # The rows arrive in batches (the 最常使用 row came last on the dev machine): the rows count once two
  # readings in a row agree.
  $cellSignature = ""; $cellsSettled = $false
  for ($attempt = 0; $attempt -lt 8 -and $uiaCandidates.Count -eq 0 -and -not $cellsSettled -and ($attempt -lt 5 -or $cellSignature); $attempt++) {
    Assert-ExactSearchForeground
    $cellCandidates.Clear(); $cellHeaders.Clear()
    if ($root -ne $null) {
      $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      for ($i = 0; $i -lt $all.Count; $i++) {
        $item = $all.Item($i)
        $automationId = [string]$item.Current.AutomationId
        if ([string]$item.Current.ClassName -eq "mmui::XTableCell" -and -not $item.Current.IsOffscreen -and
            -not $automationId.StartsWith("search_item_function_", [StringComparison]::Ordinal)) {
          # A header cell WeChat has not laid out has an empty rectangle (top = infinity): [int] of it threw and the whole
          # search failed as powershell_output_invalid (1.3.76 customer 2026-11-27, dev test account 2026-12-03). Such a
          # cell is on no row of the list, so it is no section header for any row.
          $headerTop = [double]$item.Current.BoundingRectangle.Top
          if (-not [double]::IsInfinity($headerTop) -and -not [double]::IsNaN($headerTop)) {
            [void]$cellHeaders.Add(@{ name = ([string]$item.Current.Name).Trim(); top = [int]$headerTop })
          }
          continue
        }
        if ([string]$item.Current.ClassName -eq "mmui::SearchContentCellView" -and -not $item.Current.IsOffscreen) {
          $cellRect = $item.Current.BoundingRectangle
          if ($cellRect.Width -gt 10 -and $cellRect.Height -gt 10) {
            [void]$cellCandidates.Add(@{ name = [string]$item.Current.Name; left = [int]$cellRect.Left; top = [int]$cellRect.Top; right = [int]$cellRect.Right; bottom = [int]$cellRect.Bottom;
              x = [int]($cellRect.Left + ($cellRect.Width / 2)); y = [int]($cellRect.Top + ($cellRect.Height / 2)) })
          }
          continue
        }
        if (-not $automationId.StartsWith("search_item_function_", [StringComparison]::Ordinal) -or $item.Current.IsOffscreen) { continue }
        $itemRect = $item.Current.BoundingRectangle
        if ($itemRect.Width -le 10 -or $itemRect.Height -le 10) { continue }
        [void]$uiaCandidates.Add(@{ automationId = $automationId; name = [string]$item.Current.Name; x = [int]($itemRect.Left + ($itemRect.Width / 2)); y = [int]($itemRect.Top + ($itemRect.Height / 2)) })
      }
    }
    foreach ($cell in $cellCandidates) {
      # A heading strictly above the row: a row's own container shares its top and is not a heading.
      $above = @($cellHeaders | Where-Object { $_.top -lt $cell.top } | Sort-Object { $_.top } -Descending | Select-Object -First 1)
      $cell.section = $(if ($above.Count) { [string]$above[0].name } else { "" })
    }
    $signature = (@($cellCandidates | ForEach-Object { [string]$_.name + "@" + [string]$_.y + "@" + [string]$_.section }) -join "|")
    $cellsSettled = $cellCandidates.Count -gt 0 -and $signature -eq $cellSignature
    $cellSignature = $signature
    if ($uiaCandidates.Count -eq 0 -and -not $cellsSettled -and $attempt -lt 7) { Start-Sleep -Milliseconds 250 }
  }
  if ($uiaCandidates.Count -eq 0) {
    $bitmap = $null; $graphics = $null; $ocrBitmap = $null; $ocrGraphics = $null; $memory = $null; $random = $null; $software = $null
    try {
      Add-Type -AssemblyName System.Drawing
      Add-Type -AssemblyName System.Runtime.WindowsRuntime
      $script:searchAsTaskMethod = [System.WindowsRuntimeSystemExtensions].GetMethods() |
        Where-Object { $_.Name -eq "AsTask" -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 } |
        Select-Object -First 1
      $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
      $null = [Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]
      $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
      $null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Foundation, ContentType=WindowsRuntime]
      $null = [Windows.Storage.Streams.DataWriter, Windows.Foundation, ContentType=WindowsRuntime]
      $popup = Find-SearchPopup
      if ($popup -ne $null) {
        $popupBounds = @{ left=[int]$popup.left; top=[int]$popup.top; right=[int]$popup.right; bottom=[int]$popup.bottom }
        $popupDpi = [int]$popup.dpi
        $captureSource = "popup"
        $cropLeft = [int]$popup.left; $cropTop = [int]$popup.top
        $cropWidth = [int]($popup.right - $popup.left); $cropHeight = [int]($popup.bottom - $popup.top)
      } else {
        $cropLeft = [int]$matched.x + [Math]::Min(58, [Math]::Floor($matched.width * 0.08))
        $cropTop = [int]$matched.y + [Math]::Max(72, [Math]::Floor($matched.height * 0.09))
        $cropWidth = [Math]::Max(120, [Math]::Min(430, [Math]::Floor($matched.width * 0.38)))
        $cropHeight = [Math]::Max(160, [Math]::Min(420, [Math]::Floor($matched.height * 0.55)))
      }
      $cropBounds = @{ left = $cropLeft; top = $cropTop; right = $cropLeft + $cropWidth; bottom = $cropTop + $cropHeight }
      $bitmap = [System.Drawing.Bitmap]::new($cropWidth, $cropHeight, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
      $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
${WECHAT_SCREEN_PIXELS_POWERSHELL}
      if (-not [XiaoxiScreenPixels]::Copy($bitmap, $cropLeft, $cropTop)) { throw "screen_copy_failed" }
      $captureStream = [IO.MemoryStream]::new()
      try { $bitmap.Save($captureStream, [System.Drawing.Imaging.ImageFormat]::Png); if ($captureStream.Length -le 5MB) { $searchCapturePng = [Convert]::ToBase64String($captureStream.ToArray()) } }
      finally { $captureStream.Dispose() }
      $ocrBitmap = [System.Drawing.Bitmap]::new($cropWidth * $ocrScale, $cropHeight * $ocrScale, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
      $ocrGraphics = [System.Drawing.Graphics]::FromImage($ocrBitmap)
      $ocrGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $ocrGraphics.DrawImage($bitmap, 0, 0, $ocrBitmap.Width, $ocrBitmap.Height)
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new("zh-Hans-CN")); if ($engine -eq $null) { throw "ocr_unavailable" }
      $ocrResult = Read-SearchOcrBitmap $ocrBitmap $engine
      $ocrReadings = @(@{ result=$ocrResult; boundaryOnly=$false })
      if (@($ocrResult.Lines | Where-Object { Test-LocalContactSection $_.Text }).Count -eq 0) {
        try {
          $ocrReadings += @{ result=(Read-XiaoxiSearchCaptionContrast $ocrBitmap $engine); boundaryOnly=$true }
        } catch {
          # Optional boundary enhancement must not discard the original OCR reading.
        }
      }
      foreach ($reading in $ocrReadings) {
       foreach ($line in $reading.result.Lines) {
        $text = ([string]$line.Text).Normalize([Text.NormalizationForm]::FormKC).Trim()
        if (-not $text) { continue }
        $compactText = [Text.RegularExpressions.Regex]::Replace($text, "\\s+", "").ToLowerInvariant()
        if ($reading.boundaryOnly -and -not (Test-LocalContactSection $text) -and
          $compactText -notin @('群聊','聊天记录','公众号','小程序','文件','文件传输')) { continue }
        $words = @($line.Words); if ($words.Count -eq 0) { continue }
        $box = Get-XiaoxiOcrBounds $words
        $candidate = @{
          text = $text
          words = @($words | ForEach-Object { @{ text = [string]$_.Text;
            left = [int]($cropLeft + ($_.BoundingRect.X / $ocrScale));
            right = [int]($cropLeft + (($_.BoundingRect.X + $_.BoundingRect.Width) / $ocrScale)) } })
          left = [int]($cropLeft + ($box.left / $ocrScale))
          top = [int]($cropTop + ($box.top / $ocrScale))
          right = [int]($cropLeft + ($box.right / $ocrScale))
          bottom = [int]($cropTop + ($box.bottom / $ocrScale))
          x = [int]($cropLeft + (($box.left + $box.right) / (2 * $ocrScale)))
          y = [int]($cropTop + (($box.top + $box.bottom) / (2 * $ocrScale)))
        }
        # A "微信号：…" caption (Windows may read 微信.号, or avatar specks before it): read its
        # pixels again from the label to the right edge, and keep that reading when it is one.
        # Not when anything readable stands before 微 (网络查找微信号 cut short), and not when
        # Windows already read exactly the query.
        # Windows also reads 微 as 徵 or drops it (field 2026-12-22).
        $captionMatch = [Text.RegularExpressions.Regex]::Match($compactText, '^[^\\p{L}\\p{N}]{0,3}(?:[微徵徽].?)?信.{0,2}号[:：]?(.*)$')
        if (-not $reading.boundaryOnly -and $captionMatch.Success -and
          -not ($compactQuery -and $captionMatch.Groups[1].Value -ceq $compactQuery)) {
          $labelWord = @($words | Where-Object { [string]$_.Text -match '[微徵徽]' }) | Select-Object -First 1
          $labelX = $(if ($labelWord) { [double]$labelWord.BoundingRect.X } else { $box.left })
          # Without 微 the label starts about one character further left than what was read.
          $bandLeft = [Math]::Max(0, [int][Math]::Floor($labelX / $ocrScale) - $(if ($labelWord) { 4 } else { 4 + [int](($box.bottom - $box.top) / $ocrScale) }))
          $bandTop = [Math]::Max(0, [int][Math]::Floor($box.top / $ocrScale) - 5)
          $bandRight = [Math]::Min([int]$cropWidth, [int][Math]::Ceiling($box.right / $ocrScale) + 80)
          $bandBottom = [Math]::Min([int]$cropHeight, [int][Math]::Ceiling($box.bottom / $ocrScale) + 5)
          $lineReading = Read-SearchLineOcrScaled $bitmap $bandLeft $bandTop ($bandRight - $bandLeft) ($bandBottom - $bandTop)
          if ($lineReading) {
            $script:lineOcrIdRows++
            $lineText = ([string]$lineReading.text).Normalize([Text.NormalizationForm]::FormKC).Trim()
            $lineCompact = [Text.RegularExpressions.Regex]::Replace($lineText, "\\s+", "").ToLowerInvariant()
            if ($lineCompact.StartsWith('微信号') -and $lineCompact.Length -gt 4 -and [double]$lineReading.score -ge 0.8) {
              $script:lineOcrIdReplaced++
              $labelLeft = [Math]::Max([int]$candidate.left, [int]($cropLeft + ($labelX / $ocrScale)))
              $candidate.text = $lineText
              $candidate.words = @(@{ text = $lineText; left = $labelLeft; right = [int]$candidate.right })
              $candidate.lineOcr = $true
            }
          }
        }
        [void]$visualCandidates.Add($candidate)
       }
      }
      function Test-NetworkSearchLabel($candidate, $headers) {
        $text = [Text.RegularExpressions.Regex]::Replace(([string]$candidate.text).Normalize([Text.NormalizationForm]::FormKC), "\\s+", "").ToLowerInvariant()
        for ($prefix = 0; $prefix -le 2 -and $prefix -le $text.Length; $prefix++) {
          if ($prefix -gt 0 -and $text.Substring(0, $prefix) -match '[\\p{L}\\p{N}\\uD800-\\uDBFF]') { break }
          $rest = $text.Substring($prefix)
          foreach ($label in $networkSearchPattern) {
            if ($rest -ceq $label -or ($compactQuery -and $rest -ceq ($label + $compactQuery))) { return $true }
          }
        }
        return $false
      }
      $headers = @($visualCandidates | Where-Object { Test-LocalContactSection $_.text })
      $localVisual = New-Object System.Collections.Generic.List[object]
      foreach ($candidate in $visualCandidates) {
        if (Test-NetworkSearchLabel $candidate $headers) {
          $webSearchVisible = $true
          [void]$webSearchCandidates.Add($candidate)
          if ($webSearchTop -eq $null -or [int]$candidate.top -lt [int]$webSearchTop) { $webSearchTop = [int]$candidate.top }
        } else { [void]$localVisual.Add($candidate) }
      }
      $visualCandidates = $localVisual
      if ($captureSource -eq "popup" -and $popupBounds -and
        @($visualCandidates | Where-Object { Test-LocalContactSection $_.text }).Count -eq 0) {
        $firstCaption = Read-XiaoxiFirstSearchCaption $bitmap $cropBounds $popupBounds $popupDpi
        if ($firstCaption) {
          # What Windows read of the caption itself (specks) gives way to the caption.
          $kept = New-Object System.Collections.Generic.List[object]
          foreach ($candidate in $visualCandidates) {
            if ($candidate.top -ge $firstCaption.bottom -or $candidate.bottom -le $firstCaption.top) { [void]$kept.Add($candidate) }
          }
          [void]$kept.Add($firstCaption)
          $visualCandidates = $kept
        }
      }
      if ($captureSource -eq "popup" -and $popupBounds -and $env:XIAOXI_SEARCH_REREAD_CONTACT_NAME -eq "1") {
        $allSearchRows = @($visualCandidates.ToArray() + $webSearchCandidates.ToArray())
        $recoveredNameRow = Find-XiaoxiContactNameInSearchCrop $bitmap $cropBounds $popupDpi $allSearchRows $query $networkSearchPattern $engine
      }
      $ocrOk = $true
    } catch {
      $ocrOk = $false
    } finally {
      if ($ocrGraphics) { $ocrGraphics.Dispose() }; if ($ocrBitmap) { $ocrBitmap.Dispose() }; if ($graphics) { $graphics.Dispose() }; if ($bitmap) { $bitmap.Dispose() }; if ($software) { $software.Dispose() }; if ($random) { $random.Dispose() }; if ($memory) { $memory.Dispose() }
    }
  }
  Assert-ExactSearchForeground
  @{ ok = $true; title = $matched.title; focused = $matched.focused; processName = $matched.processName; pid = $matched.pid; hWnd = $matched.hWnd; searchQuery = $query; cursorParked = [bool]$script:searchCursorParked; inputLeaseTick = [uint64]$script:inputLeaseTick; searchCapturePng = $searchCapturePng; searchMode = $script:searchMode; searchResultObservation = @{ uiaCandidates = $uiaCandidates.ToArray(); cellCandidates = $cellCandidates.ToArray(); visualCandidates = $visualCandidates.ToArray(); webSearchCandidates = $webSearchCandidates.ToArray(); webSearchTop = $webSearchTop; cropBounds = $cropBounds; popupBounds = $popupBounds; popupDpi = $popupDpi; popupCandidateCount = [int]$script:searchPopupCandidateCount; captureSource = $captureSource; ocrOk = $ocrOk; webSearchVisible = $webSearchVisible; recoveredNameRow = $recoveredNameRow; lineOcrIdRows = [int]$script:lineOcrIdRows; lineOcrIdReplaced = [int]$script:lineOcrIdReplaced; lineOcrIdErrors = [int]$script:lineOcrIdErrors; lineOcrIdError = [string]$script:lineOcrIdError } } | ConvertTo-Json -Compress -Depth 8
  exit
} elseif (-not [string]::IsNullOrWhiteSpace($resultAutomationId)) {
  # Kept for the explicitly named File Transfer Assistant flow.
  $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$matched.hWnd)
  if ($root -ne $null) {
    $condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $resultAutomationId)
    $item = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
    if ($item -ne $null -and -not $item.Current.IsOffscreen) {
      $itemRect = $item.Current.BoundingRectangle
      $clickX = [int]($itemRect.Left + ($itemRect.Width / 2)); $clickY = [int]($itemRect.Top + ($itemRect.Height / 2))
      Assert-XiaoxiPreparationActive
      Assert-ExactSearchForeground
      Assert-XiaoxiSearchSurface $clickX $clickY -AtPoint
      [void][Win32WechatWindowSearch]::SetCursorPos($clickX, $clickY)
      Assert-XiaoxiSearchSurface $clickX $clickY -AtPoint -Cursor
      [Win32WechatWindowSearch]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero); [Win32WechatWindowSearch]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
      $resultOpened = $true; Start-Sleep -Milliseconds 500
      Assert-XiaoxiSearchSurface
    }
  }
} elseif ($pressEnter) {
  $script:searchInputPhase = "search_result_enter"
  Assert-ExactSearchForeground
  if (-not [Win32WechatWindowSearch]::SearchKey(0x0D, $false)) { Stop-SearchForOwnedInputFailure }
  Rebase-ExactSearchInputLease
  Start-Sleep -Milliseconds 500
  Assert-ExactSearchForeground
  $resultOpened = $true
}
@{ ok = ([string]::IsNullOrWhiteSpace($resultAutomationId) -or $resultOpened); reason = $(if (-not [string]::IsNullOrWhiteSpace($resultAutomationId) -and -not $resultOpened) { "exact_search_result_not_found" } else { "" }); title = $matched.title; focused = $matched.focused; processName = $matched.processName; pid = $matched.pid; hWnd = $matched.hWnd; exactSearchOpened = [bool]$resultOpened; searchQuery = $query; resultAutomationId = $resultAutomationId } | ConvertTo-Json -Compress
} finally { [WechatSearchInputGuard]::Stop() } } finally { Restore-SearchClipboard }
`;

const CLICK_SEARCH_RESULT_SCRIPT = `
${PREPARATION_PERMIT_POWERSHELL}
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Win32WechatSearchResultClick {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int maxCount);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hWnd, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  public static string Title(IntPtr hWnd) { var text = new System.Text.StringBuilder(128); GetWindowText(hWnd, text, text.Capacity); return text.ToString(); }
  public static bool Shown(IntPtr hWnd) { return IsWindowVisible(hWnd); }
  public static void Close(IntPtr hWnd) { PostMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero); }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extraInfo);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  [DllImport("user32.dll")] public static extern void keybd_event(byte virtualKey, byte scanCode, uint flags, UIntPtr extraInfo);
  public static uint GetLastInputTick() { LASTINPUTINFO info = new LASTINPUTINFO(); info.cbSize = (uint)Marshal.SizeOf(info); if (Environment.GetEnvironmentVariable("XIAOXI_UNATTENDED_INPUT") == "1") return 1u; return GetLastInputInfo(ref info) ? info.dwTime : UInt32.MaxValue; }
}
"@
${SEARCH_SURFACE_PS}
function Test-SearchResultClickTarget([int64]$hitHWnd, [int]$hitPid, [int]$expectedPid) {
  return $hitHWnd -ne 0 -and $hitPid -eq $expectedPid
}
function Get-ConversationHeaderHash([int64]$hWnd) {
  $rect = New-Object Win32WechatSearchResultClick+RECT
  if (-not [Win32WechatSearchResultClick]::GetWindowRect([IntPtr]$hWnd, [ref]$rect)) { throw "header_rect_unavailable" }
  $width = $rect.Right - $rect.Left
  $dpi = [Win32WechatSearchResultClick]::GetDpiForWindow([IntPtr]$hWnd)
  if ($width -lt 600 -or $dpi -lt 72 -or $dpi -gt 480) { throw "header_geometry_invalid" }
  $scale = $dpi / 96.0
  # The conversation pane starts after WeChat's navigation and chat-list panes.
  # Use logical layout units scaled by this window's live DPI, not machine pixels.
  $left = [int]($rect.Left + 380 * $scale)
  $top = [int]($rect.Top + 32 * $scale)
  $right = [int]($rect.Right - 20 * $scale)
  $bottom = [int][Math]::Min($rect.Bottom, $rect.Top + 105 * $scale)
  if ($right - $left -lt 120 -or $bottom - $top -lt 30) { throw "header_crop_invalid" }
  $bitmap = [System.Drawing.Bitmap]::new($right - $left, $bottom - $top)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $stream = [System.IO.MemoryStream]::new()
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
${WECHAT_SCREEN_PIXELS_POWERSHELL}
    if (-not [XiaoxiScreenPixels]::Copy($bitmap, $left, $top)) { throw "screen_copy_failed" }
    $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
    return [Convert]::ToBase64String($sha.ComputeHash($stream.ToArray()))
  } finally { $sha.Dispose(); $stream.Dispose(); $graphics.Dispose(); $bitmap.Dispose() }
}
function Get-NetworkLookupLanding($root) {
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $pending = [System.Collections.Generic.Stack[System.Windows.Automation.AutomationElement]]::new()
  $pending.Push($root)
  while ($pending.Count -gt 0) {
    $element = $pending.Pop()
    try {
      if (($element.Current.Name -replace '\\s+', '') -match '查找微信用户|添加朋友|添加到通讯录') { return @{ inspected=$true; matched=$true } }
      $children = @()
      $child = $walker.GetFirstChild($element)
      while ($null -ne $child) { $children += $child; $child = $walker.GetNextSibling($child) }
      for ($index = $children.Count - 1; $index -ge 0; $index--) { $pending.Push($children[$index]) }
    } catch { return @{ inspected=$false; matched=$false } }
  }
  return @{ inspected=$true; matched=$false }
}
$expectedHWnd = [int64][Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_HWND")
$expectedPid = [int][Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_PID")
$script:searchInputPhase = "before_search_result_click"
$script:searchMode = $env:XIAOXI_SEARCH_MODE
Assert-XiaoxiSearchSurface
$expectedInputTick = [uint64][Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_INPUT_TICK")
$clickX = [int][Environment]::GetEnvironmentVariable("XIAOXI_SEARCH_RESULT_X")
$clickY = [int][Environment]::GetEnvironmentVariable("XIAOXI_SEARCH_RESULT_Y")
$candidateFingerprint = [Environment]::GetEnvironmentVariable("XIAOXI_SEARCH_CANDIDATE_FINGERPRINT")
$candidateMode = [Environment]::GetEnvironmentVariable("XIAOXI_SEARCH_CANDIDATE_MODE")
# A WeChat 4 row picked by its name is found again just before the press: rows arrive in batches and the
# list moves down as a section heading appears (dev machine 2026-11-26: the row went from y=103 to y=135),
# so the point read a moment ago can be another row. The row must still be the only one of that name.
$cellName = [Environment]::GetEnvironmentVariable("XIAOXI_SEARCH_CELL_NAME")
if ($cellName) {
  $cellRoot = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$expectedHWnd)
  $cellCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, "mmui::SearchContentCellView")
  $headerCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, "mmui::XTableCell")
  $headers = @(@($cellRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, $headerCondition)) | Where-Object { -not $_.Current.IsOffscreen } |
    ForEach-Object { @{ name = ([string]$_.Current.Name).Trim(); top = [int]$_.Current.BoundingRectangle.Top } })
  $named = @(@($cellRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cellCondition)) | Where-Object {
    if ($_.Current.IsOffscreen -or -not ([string]$_.Current.Name -ceq $cellName)) { return $false }
    $top = [int]$_.Current.BoundingRectangle.Top
    $above = @($headers | Where-Object { $_.top -lt $top } | Sort-Object { $_.top } -Descending | Select-Object -First 1)
    $above.Count -and @("最常使用", "联系人") -contains [string]$above[0].name })
  if ($named.Count -ne 1) { @{ ok=$false; reason="search_result_identity_unverified"; rule_id="search-cell-moved"; send_attempted=$false; safety_diagnostics=@{ phase="before_search_result_click"; named_rows=$named.Count } } | ConvertTo-Json -Compress -Depth 4; exit }
  $cellRect = $named[0].Current.BoundingRectangle
  $clickX = [int]($cellRect.Left + ($cellRect.Width / 2)); $clickY = [int]($cellRect.Top + ($cellRect.Height / 2))
}
$foreground = [Win32WechatSearchResultClick]::GetForegroundWindow()
Assert-XiaoxiSearchSurface
$currentTick = [uint64][Win32WechatSearchResultClick]::GetLastInputTick()
if ($currentTick -ne $expectedInputTick) { @{ ok=$false; reason="wechat_external_input_detected"; safety_diagnostics=@{ phase="before_search_result_click"; expected_input_tick=$expectedInputTick; current_input_tick=$currentTick; expected_hWnd=$expectedHWnd; foreground_hWnd=$foreground.ToInt64() } } | ConvertTo-Json -Compress -Depth 4; exit }
$point = New-Object Win32WechatSearchResultClick+POINT; $point.X=$clickX; $point.Y=$clickY
$hit = [Win32WechatSearchResultClick]::WindowFromPoint($point); $root = [Win32WechatSearchResultClick]::GetAncestor($hit, 2)
[uint32]$hitPid=0; [void][Win32WechatSearchResultClick]::GetWindowThreadProcessId($hit, [ref]$hitPid)
if (-not (Test-SearchResultClickTarget $hit.ToInt64() ([int]$hitPid) $expectedPid)) { Stop-XiaoxiSearchSurface "wechat_target_changed" $foreground $hit }
$requireHeaderChange = $candidateMode -like "unique_local_wechat_id_*"
$headerBefore = ""
if ($requireHeaderChange) {
  # No nickname OCR/profile gate: only prove the click did not leave the previous chat unchanged.
  try { $headerBefore = Get-ConversationHeaderHash $expectedHWnd } catch {}
  if (-not $headerBefore) { @{ ok=$false; reason="wechat_search_result_landing_unverified"; rule_id=(Write-XiaoxiFailure "wx1-r047" "wechat_search_result_landing_unverified"); error="无法采集点击前会话状态，任务已暂停"; send_attempted=$false; actionAttempted=$false } | ConvertTo-Json -Compress; exit }
}
# Evidence for a click WeChat does not act on (47d2578f, 2026-11-24: the record could not say where the
# press went or what was over the row). Finite values only: window classes, process names, flags.
if (-not ("XiaoxiClickEvidence" -as [type])) {
Add-Type -TypeDefinition @"
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class XiaoxiClickEvidence {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetKeyboardLayout(uint thread);
  // Visible top-level windows above stopAt in z-order that contain the point: class|pid|extended style.
  public static string[] Above(int x, int y, IntPtr stopAt) {
    var found = new List<string>();
    EnumWindows((h, l) => {
      if (h == stopAt) return false;
      if (!IsWindowVisible(h)) return true;
      RECT r; if (!GetWindowRect(h, out r) || x < r.L || x >= r.R || y < r.T || y >= r.B) return true;
      var s = new StringBuilder(64); GetClassName(h, s, 64); uint pid; GetWindowThreadProcessId(h, out pid);
      found.Add(s.ToString() + "|" + pid + "|" + GetWindowLong(h, -20));
      return found.Count < 6;
    }, IntPtr.Zero);
    return found.ToArray();
  }
  public static uint Thread(IntPtr h) { uint pid; return GetWindowThreadProcessId(h, out pid); }
}
"@
}
$clickStartedAt = [Environment]::TickCount
$clickEvidence = [ordered]@{ x=$clickX; y=$clickY; over_dropdown=($root.ToInt64() -ne $expectedHWnd); covering=@(); keyboard_language=""; header_before=$false }
try {
  $clickEvidence.covering = @([XiaoxiClickEvidence]::Above($clickX, $clickY, $root) | ForEach-Object {
    $parts = $_ -split "[|]"; $exStyle = [int64]$parts[2]
    $processName = ""; try { $processName = (Get-Process -Id ([int]$parts[1]) -ErrorAction Stop).ProcessName } catch {}
    [ordered]@{ class=$parts[0]; process=$processName; layered=(($exStyle -band 0x80000) -ne 0); transparent=(($exStyle -band 0x20) -ne 0); topmost=(($exStyle -band 0x8) -ne 0) } })
  $clickEvidence.keyboard_language = ("{0:x4}" -f ([int64][XiaoxiClickEvidence]::GetKeyboardLayout([XiaoxiClickEvidence]::Thread([IntPtr]$expectedHWnd)) -band 0xFFFF))
} catch {}
if (-not $headerBefore) { try { $headerBefore = Get-ConversationHeaderHash $expectedHWnd } catch {} }
$clickEvidence.header_before = [bool]$headerBefore
# The verified row's own pixels: a retry presses only a row that still looks exactly the same (late
# network rows can push the list down inside the same dropdown window).
function Get-SearchRowHash {
  $rowBitmap = $null; $rowStream = $null; $rowSha = $null
  try {
${WECHAT_SCREEN_PIXELS_POWERSHELL}
    $rowBitmap = [System.Drawing.Bitmap]::new(160, 16); $rowStream = [System.IO.MemoryStream]::new(); $rowSha = [System.Security.Cryptography.SHA256]::Create()
    if (-not [XiaoxiScreenPixels]::Copy($rowBitmap, [Math]::Max(0, $clickX - 80), [Math]::Max(0, $clickY - 8))) { return "" }
    $rowBitmap.Save($rowStream, [System.Drawing.Imaging.ImageFormat]::Png)
    return [Convert]::ToBase64String($rowSha.ComputeHash($rowStream.ToArray()))
  } catch { return "" } finally { if ($rowSha) { $rowSha.Dispose() }; if ($rowStream) { $rowStream.Dispose() }; if ($rowBitmap) { $rowBitmap.Dispose() } }
}
$rowHashBefore = Get-SearchRowHash
# Field (47d2578f, 2026-11-24, search_result_not_opened 44 times in 90 minutes; 166/407/647 on older
# versions): the dropdown listed the verified contact, the click was sent, and WeChat neither opened
# the chat nor closed the dropdown. A press that arrives the instant the cursor jumps onto the row can
# be dropped by WeChat's popup, so the cursor rests on the row (a real move event) before the press.
function Invoke-SearchResultPress([bool]$onlyOverSameDropdown = $false) {
  Assert-XiaoxiSearchSurface $clickX $clickY -AtPoint
  [void][Win32WechatSearchResultClick]::SetCursorPos($clickX,$clickY)
  [Win32WechatSearchResultClick]::mouse_event(0x0001,0,0,0,[UIntPtr]::Zero)
  Start-Sleep -Milliseconds 90
  # A late first click may close the dropdown during the rest: then the point is over the chat list
  # and nothing is pressed.
  if ($onlyOverSameDropdown -and -not (Test-SearchDropdownStillUnderClick)) { return $false }
  Assert-XiaoxiSearchSurface $clickX $clickY -AtPoint -Cursor
  $pressedHit = [XiaoxiSurface]::At($clickX,$clickY)
  if ($pressedHit -ne $hit) { Stop-XiaoxiSearchSurface "wechat_target_changed" ([XiaoxiSurface]::GetForegroundWindow()) $pressedHit }
  [Win32WechatSearchResultClick]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [Win32WechatSearchResultClick]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
  return $true
}
function Resolve-ChatHistoryLanding([IntPtr]$landing) {
  if ($landing.ToInt64() -eq $expectedHWnd -or [Win32WechatSearchResultClick]::Title($landing) -cne "搜索聊天记录") { return }
  $ruleId = Write-XiaoxiFailure "wx1-r050" "exact_search_result_not_found"
  $closed = $false
  if ([uint64][Win32WechatSearchResultClick]::GetLastInputTick() -eq $ownedInputTick) {
    [Win32WechatSearchResultClick]::Close($landing)
    for ($historyWait = 0; $historyWait -lt 20 -and -not $closed; $historyWait++) {
      Start-Sleep -Milliseconds 50
      $closed = -not [Win32WechatSearchResultClick]::Shown($landing) -and [Win32WechatSearchResultClick]::GetForegroundWindow().ToInt64() -eq $expectedHWnd
    }
  }
  # Back in the chat window the person is searched once more by a part of the name (state_machine.cjs); otherwise skipped.
  return @{ ok=$false; reason=$(if ($closed) { "exact_search_result_not_found" } else { "search_result_not_opened" }); rule_id=$ruleId
    error="搜索只找到聊天记录，没有打开这位联系人"; send_attempted=$false; landing_recovered=$closed; actionAttempted=$true; clickObservation=$clickEvidence }
}
# The dropdown is its own WeChat window; while that same window still covers the clicked point the click
# did not open a chat (opening one closes it). Anything else there now (a profile card from a network
# lookup row, another dialog) is never pressed again.
$dropdownHWnd = $hit.ToInt64()
function Test-SearchDropdownStillUnderClick {
  if ($root.ToInt64() -eq $expectedHWnd) { return $false }
  $probe = New-Object Win32WechatSearchResultClick+POINT; $probe.X=$clickX; $probe.Y=$clickY
  return [Win32WechatSearchResultClick]::WindowFromPoint($probe).ToInt64() -eq $dropdownHWnd
}
$script:searchInputPhase = "before_search_result_press"
Assert-XiaoxiSearchSurface $clickX $clickY -AtPoint
if ([uint64][Win32WechatSearchResultClick]::GetLastInputTick() -ne $expectedInputTick) { @{ ok=$false; reason="wechat_external_input_detected"; safety_diagnostics=@{ phase="before_search_result_press" } } | ConvertTo-Json -Compress -Depth 4; exit }
if ([Win32WechatSearchResultClick]::WindowFromPoint($point).ToInt64() -ne $hit.ToInt64()) { Stop-XiaoxiSearchSurface "wechat_target_changed" $foreground ([XiaoxiSurface]::At($clickX,$clickY)) }
[void](Invoke-SearchResultPress)
# Field (user, 2026-11-14): a cursor left on the clicked row sits where the next search's dropdown
# draws a row; WeChat highlights the hovered row and the next result check could fail. Once the click
# is processed, move the cursor (no click) to WeChat's own top strip. Only when nobody touched the
# mouse or keyboard since this click: a person's input is never taken over and is still detected
# below as before. The move is the app's own input, so the owned tick is read once Windows stamped it.
$clickInputTick = [uint64][Win32WechatSearchResultClick]::GetLastInputTick()
$ownedInputTick = $clickInputTick
Start-Sleep -Milliseconds 150
Assert-XiaoxiSearchSurface -OwnedPopup
$clickParked = $false
$parkRect = New-Object Win32WechatSearchResultClick+RECT
if ([uint64][Win32WechatSearchResultClick]::GetLastInputTick() -eq $clickInputTick -and
    [Win32WechatSearchResultClick]::GetWindowRect([IntPtr]$expectedHWnd, [ref]$parkRect)) {
  $parkDpi = [int][Win32WechatSearchResultClick]::GetDpiForWindow([IntPtr]$expectedHWnd); if ($parkDpi -le 0) { $parkDpi = 96 }
  $parkPoint = New-Object Win32WechatSearchResultClick+POINT
  $parkPoint.X = [int]($parkRect.Left + ($parkRect.Right - $parkRect.Left) * 0.5)
  $parkPoint.Y = [int]($parkRect.Top + [Math]::Round(8 * $parkDpi / 96.0))
  $parkHit = [Win32WechatSearchResultClick]::WindowFromPoint($parkPoint)
  if ($parkHit -ne [IntPtr]::Zero -and [Win32WechatSearchResultClick]::GetAncestor($parkHit, 2).ToInt64() -eq $expectedHWnd) {
    Assert-XiaoxiSearchSurface $parkPoint.X $parkPoint.Y -AtPoint -OwnedPopup
    $clickParked = [Win32WechatSearchResultClick]::SetCursorPos($parkPoint.X, $parkPoint.Y)
    $parkCanWait = [Environment]::GetEnvironmentVariable("XIAOXI_UNATTENDED_INPUT") -ne "1"
    for ($parkWait = 0; $parkCanWait -and $clickParked -and $parkWait -lt 25 -and [uint64][Win32WechatSearchResultClick]::GetLastInputTick() -eq $clickInputTick; $parkWait++) {
      Start-Sleep -Milliseconds 20
    }
    $ownedInputTick = [uint64][Win32WechatSearchResultClick]::GetLastInputTick()
  }
}
Start-Sleep -Milliseconds 350
# One more press on the same verified row, only if the dropdown is still there, WeChat is still in
# front and nobody has touched the mouse or keyboard since our own input. Everything below still checks
# where it landed, and the title check that follows still decides whether this is the right chat.
Assert-XiaoxiSearchSurface -OwnedPopup
$resultClickRetried = $false
$clickEvidence.dropdown_after_press = [bool](Test-SearchDropdownStillUnderClick)
# Never in the WeChat-ID modes: they prove the landing only by a changed header, with no name check
# after it, so a press that strayed onto another row would not be caught.
$clickEvidence.retry = $(if (-not $clickEvidence.dropdown_after_press) { "not_needed" } elseif ($requireHeaderChange) { "skipped_wechat_id_mode" } elseif ([Win32WechatSearchResultClick]::GetForegroundWindow().ToInt64() -ne $expectedHWnd) { "skipped_not_foreground" } elseif ([uint64][Win32WechatSearchResultClick]::GetLastInputTick() -ne $ownedInputTick) { "skipped_user_input" } elseif (-not $rowHashBefore -or (Get-SearchRowHash) -ne $rowHashBefore) { "skipped_row_changed" } else { "attempted" })
if ($clickEvidence.retry -eq "attempted") {
  $resultClickRetried = [bool](Invoke-SearchResultPress $true)
  Start-Sleep -Milliseconds 150
  $retryInputTick = [uint64][Win32WechatSearchResultClick]::GetLastInputTick()
  if ($clickParked) { Assert-XiaoxiSearchSurface $parkPoint.X $parkPoint.Y -AtPoint -OwnedPopup }
  if ($clickParked -and [Win32WechatSearchResultClick]::SetCursorPos($parkPoint.X, $parkPoint.Y)) {
    # Same as the first park: the move is ours only once Windows has stamped it.
    for ($parkWait = 0; [Environment]::GetEnvironmentVariable("XIAOXI_UNATTENDED_INPUT") -ne "1" -and $parkWait -lt 25 -and [uint64][Win32WechatSearchResultClick]::GetLastInputTick() -eq $retryInputTick; $parkWait++) { Start-Sleep -Milliseconds 20 }
  }
  $ownedInputTick = [uint64][Win32WechatSearchResultClick]::GetLastInputTick()
  Start-Sleep -Milliseconds 350
  if (-not $resultClickRetried) { $clickEvidence.retry = "skipped_dropdown_closed" }
  $clickEvidence.dropdown_after_retry = [bool](Test-SearchDropdownStillUnderClick)
}
$landingHWnd = [Win32WechatSearchResultClick]::GetForegroundWindow()
[uint32]$landingPid = 0; [void][Win32WechatSearchResultClick]::GetWindowThreadProcessId($landingHWnd, [ref]$landingPid)
$script:searchInputPhase = "search_landing"
if ([int]$landingPid -ne $expectedPid) { Stop-XiaoxiSearchSurface "wechat_window_not_foreground" $landingHWnd }
# Field 2026-12-23 (1.4.35, WeChat 4.2.1.11): the only row for a name was the person's chat history. Pressing it opened the
# separate 搜索聊天记录 window; it then counted as a second main window and the run paused on this contact, again after every
# resume. Nothing was typed or sent. Only that window is closed, and only while nobody used the mouse or keyboard.
$historyResult = Resolve-ChatHistoryLanding $landingHWnd
if ($historyResult) { $historyResult | ConvertTo-Json -Compress -Depth 6; exit }
$landingInspection = @{ inspected=$false; matched=$false }
try { $landingInspection = Get-NetworkLookupLanding ([System.Windows.Automation.AutomationElement]::FromHandle($landingHWnd)) } catch {}
if (-not $landingInspection.inspected) {
  $ruleId = Write-XiaoxiFailure "wx1-r047" "wechat_search_result_landing_unverified"
  @{ ok=$false; reason="wechat_search_result_landing_unverified"; rule_id=$ruleId; error="点击后无法核验落点界面，任务已暂停"; send_attempted=$false; actionAttempted=$true; clickObservation=$clickEvidence } | ConvertTo-Json -Compress -Depth 6
  exit
}
if ($landingInspection.matched) {
  $currentTick = [uint64][Win32WechatSearchResultClick]::GetLastInputTick()
  $ruleId = Write-XiaoxiFailure "wx1-r046" "wechat_search_network_lookup_misclick"
  if ($currentTick -ne $ownedInputTick) { @{ ok=$false; reason="wechat_search_network_lookup_misclick"; rule_id=$ruleId; error="已确认误入网络查找资料页；检测到人工输入，未自动关闭，任务已暂停"; send_attempted=$false; landing_recovered=$false; actionAttempted=$true; poisoned_candidate=@{ fingerprint=$candidateFingerprint; mode=$candidateMode }; safety_diagnostics=@{ phase="before_network_lookup_recovery"; expected_input_tick=$ownedInputTick; current_input_tick=$currentTick }; clickObservation=$clickEvidence } | ConvertTo-Json -Compress -Depth 6; exit }
  Assert-XiaoxiSearchSurface -OwnedPopup
  if ([XiaoxiSurface]::GetForegroundWindow() -ne $landingHWnd -or [XiaoxiSurface]::Owner($landingHWnd) -ne $expectedPid) {
    @{ ok=$false; reason="wechat_search_network_lookup_misclick"; rule_id=$ruleId; send_attempted=$false; landing_recovered=$false; actionAttempted=$true; poisoned_candidate=@{ fingerprint=$candidateFingerprint; mode=$candidateMode }; safety_diagnostics=(Get-XiaoxiForegroundEvidence $expectedPid) } | ConvertTo-Json -Compress -Depth 6
    exit
  }
  [Win32WechatSearchResultClick]::keybd_event(0x1B,0,0,[UIntPtr]::Zero); [Win32WechatSearchResultClick]::keybd_event(0x1B,0,2,[UIntPtr]::Zero)
  Start-Sleep -Milliseconds 150
  $recoveredHWnd = [Win32WechatSearchResultClick]::GetForegroundWindow()
  [uint32]$recoveredPid = 0; [void][Win32WechatSearchResultClick]::GetWindowThreadProcessId($recoveredHWnd, [ref]$recoveredPid)
  $recoveryInspection = @{ inspected=$false; matched=$true }
  try { $recoveryInspection = Get-NetworkLookupLanding ([System.Windows.Automation.AutomationElement]::FromHandle($recoveredHWnd)) } catch {}
  $landingRecovered = [int]$recoveredPid -eq $expectedPid -and $recoveryInspection.inspected -and -not $recoveryInspection.matched
  $recoveryMessage = $(if ($landingRecovered) { "误点网络查找入口，已关闭资料弹窗" } else { "误点网络查找入口，资料弹窗关闭未确认" })
  @{ ok=$false; reason="wechat_search_network_lookup_misclick"; rule_id=$ruleId; error=$recoveryMessage; send_attempted=$false; landing_recovered=$landingRecovered; actionAttempted=$true; poisoned_candidate=@{ fingerprint=$candidateFingerprint; mode=$candidateMode }; clickObservation=$clickEvidence } | ConvertTo-Json -Compress -Depth 6
  exit
}
Assert-XiaoxiSearchSurface
if ($requireHeaderChange) {
  $headerAfter = ""
  try { $headerAfter = Get-ConversationHeaderHash $expectedHWnd } catch {}
  if (-not $headerAfter -or $headerAfter -ceq $headerBefore) { @{ ok=$false; reason="wechat_search_result_landing_unverified"; rule_id=(Write-XiaoxiFailure "wx1-r047" "wechat_search_result_landing_unverified"); error="点击后会话区域未变化，任务已暂停以防触达上一位"; send_attempted=$false; actionAttempted=$true; clickObservation=$clickEvidence } | ConvertTo-Json -Compress -Depth 6; exit }
}
# The chat header compared before/after (it also changes when the dropdown over its left edge closes).
$headerAfterEvidence = ""; try { $headerAfterEvidence = Get-ConversationHeaderHash $expectedHWnd } catch {}
$clickEvidence.header_changed = $(if ($headerBefore -and $headerAfterEvidence) { $headerAfterEvidence -cne $headerBefore } else { $null })
$clickEvidence.elapsed_ms = [Environment]::TickCount - $clickStartedAt
@{ ok=$true; pid=$expectedPid; hWnd=$expectedHWnd; exactSearchOpened=$true; resultClickCursorParked=[bool]$clickParked; resultClickRetried=[bool]$resultClickRetried; clickObservation=$clickEvidence } | ConvertTo-Json -Compress -Depth 5
`;

// What was clicked and what happened after (finite values; touch-workflow.cjs keeps them in the record).
function attachClickEvidence(searchEvidence, resolution, clicked) {
  if (!searchEvidence || typeof searchEvidence !== "object") return;
  const candidate = resolution?.candidate || {};
  searchEvidence.candidate_point = Object.fromEntries(["x", "y", "left", "top", "right", "bottom"]
    .filter((key) => Number.isFinite(Number(candidate[key]))).map((key) => [key, Math.round(Number(candidate[key]))]));
  const click = clicked?.clickObservation;
  if (!click || typeof click !== "object") return;
  // Finite values only, already here: the single-task path stores and logs search_evidence as it is.
  const identifier = (value) => /^[A-Za-z0-9_.:-]{1,64}$/u.test(String(value || "")) ? String(value) : "";
  const flag = (value) => value === true ? true : value === false ? false : null;
  searchEvidence.click_observation = {
    ...Object.fromEntries(["x", "y", "elapsed_ms"].filter((key) => Number.isFinite(Number(click[key]))).map((key) => [key, Number(click[key])])),
    ...Object.fromEntries(["over_dropdown", "header_before", "header_changed", "dropdown_after_press", "dropdown_after_retry"]
      .filter((key) => key in click).map((key) => [key, flag(click[key])])),
    retry: /^[a-z_]{1,32}$/u.test(String(click.retry || "")) ? click.retry : "",
    keyboard_language: /^[0-9a-f]{4}$/u.test(String(click.keyboard_language || "")) ? click.keyboard_language : "",
    covering: (Array.isArray(click.covering) ? click.covering : click.covering && typeof click.covering === "object" ? [click.covering] : [])
      .slice(0, 6).map((window) => ({ class: identifier(window?.class), process: identifier(window?.process),
        layered: window?.layered === true, transparent: window?.transparent === true, topmost: window?.topmost === true }))
  };
}

function searchClickEnvironment(observed, context, resolution) {
  return {
    XIAOXI_EXPECTED_PID: String(observed.pid ?? context.pid ?? ""),
    XIAOXI_EXPECTED_HWND: String(observed.hWnd ?? context.hWnd ?? ""),
    XIAOXI_SEARCH_MODE: String(observed.searchMode || ""),
    XIAOXI_EXPECTED_INPUT_TICK: String(observed.inputLeaseTick ?? ""),
    XIAOXI_SEARCH_RESULT_X: String(resolution.candidate.x),
    XIAOXI_SEARCH_RESULT_Y: String(resolution.candidate.y),
    XIAOXI_SEARCH_CANDIDATE_FINGERPRINT: searchCandidateFingerprint(resolution.mode, resolution.candidate),
    XIAOXI_SEARCH_CANDIDATE_MODE: resolution.mode,
    XIAOXI_SEARCH_CELL_NAME: /_cell$/.test(resolution.mode) ? String(resolution.candidate.name || "") : ""
  };
}

function searchCandidateFingerprint(mode, candidate) {
  return crypto.createHash("sha256").update(JSON.stringify({
    mode: String(mode || ""),
    text: String(candidate?.text || ""),
    name: String(candidate?.name || ""),
    automationId: String(candidate?.automationId || ""),
    left: Number(candidate?.left) || 0,
    top: Number(candidate?.top) || 0,
    right: Number(candidate?.right) || 0,
    bottom: Number(candidate?.bottom) || 0,
    x: Number(candidate?.x) || 0,
    y: Number(candidate?.y) || 0
  })).digest("hex");
}

function inputWechatSearchQuery(query, context = {}) {
  if (!String(query ?? "").trim()) return { ok: false };
  return runPowerShell(SEARCH_SCRIPT, {
    XIAOXI_SEARCH_QUERY: String(query),
    XIAOXI_EXPECTED_PID: String(context.pid ?? ""),
    XIAOXI_EXPECTED_HWND: String(context.hWnd ?? ""),
    XIAOXI_WECHAT_MIN_IDLE_MS: String(context.minIdleMs ?? 0)
  });
}

function runPowerShellAsync(script, env = {}, options = {}) {
  if (unconfirmedPowerShellWorkerCount > 0) {
    return Promise.resolve({
      ok: false,
      reason: "powershell_runtime_quarantined",
      actionAttempted: true
    });
  }
  if (options.ensure !== false) {
    return ensureWechatWindowVisibleAsync({ spawnProcess: options.spawnProcess })
      .then((ensureResult) => runPowerShellAsync(script, env, { ...options, ensure: false, _ensureResult: ensureResult }));
  }
  const ensureResult = options._ensureResult || {};
  // Read-only observations may run in the long-lived host (powershell_host.cjs): about 0.9 s
  // less per call. Whatever goes wrong there before the script ran falls back to a new process.
  if (options.hosted === true && !options.spawnProcess) {
    const host = require("./powershell_host.cjs").powerShellHost();
    if (host) {
      const hostedStart = performance.now();
      const hostedEnv = {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("XIAOXI_"))),
        ...evidenceEnvironment(),
        XIAOXI_WECHAT_EXE: process.env.XIAOXI_WECHAT_EXE || cachedWechatExecutable || "",
        ...env,
        XIAOXI_PARENT_PID: String(process.pid)
      };
      const hostedTimeout = options.timeout === false ? 15000 : (Number(options.timeout) > 0 ? Number(options.timeout) : 15000);
      return host.run(`${DPI_AWARE_POWERSHELL}\n${FAILURE_EVIDENCE_SCRIPT}\n${script}`, hostedEnv, hostedTimeout, options.signal).then((answer) => {
        if (answer?.aborted || options.signal?.aborted) return { ok: false, reason: "powershell_aborted" };
        if (answer?.hostUnavailable) return runPowerShellAsync(script, env, { ...options, hosted: false, ensure: false, _ensureResult: ensureResult });
        const stderr = String(answer?.stderr || "");
        const elapsedMs = Math.round(performance.now() - hostedStart);
        const withEvidence = (value) => workerEvidence(value, {
          evidence: hostedEnv,
          script,
          stdout: answer?.stdout,
          stderr,
          elapsedMs,
          exitCode: answer?.timedOut ? undefined : 0
        });
        if (answer?.timedOut) {
          return withEvidence({
            ok: false,
            reason: "powershell_timeout",
            ...(options.diagnostics === true ? {
              diagnostics: {
                ...readMomentsDiagnostics(stderr, elapsedMs, hostedTimeout),
                timeout_ms: hostedTimeout,
                elapsed_ms: elapsedMs,
                termination_reason: "powershell_timeout"
              }
            } : {})
          });
        }
        const withWindowDiagnostics = (value) => options.windowDiagnostics === true
          ? { ...value, diagnostics: { ...value.diagnostics, ...readWechatWindowDiagnostics(stderr, elapsedMs, hostedTimeout) } }
          : value;
        if (powershellBlockedByAntivirus(stderr)) {
          return withEvidence(withWindowDiagnostics({ ...ANTIVIRUS_BLOCKED_RESULT }));
        }
        const output = String(answer?.stdout || "").trim();
        if (!output) return withEvidence(withWindowDiagnostics({ ok: false, reason: ensureResult?.reason || "powershell_output_invalid" }));
        try {
          const parsed = JSON.parse(output);
          const resolved = !parsed.ok && !parsed.reason
            ? { ...parsed, reason: ensureResult?.reason || "powershell_output_invalid" }
            : parsed;
          return withEvidence(withWindowDiagnostics(resolved));
        } catch {
          return withEvidence(withWindowDiagnostics(ensureResult?.reason ? { ok: false, reason: ensureResult.reason } : { ok: false, reason: "powershell_output_invalid" }));
        }
      });
    }
  }
  const scriptInput = Buffer.from(`${DPI_AWARE_POWERSHELL}\n${FAILURE_EVIDENCE_SCRIPT}\n${script}`, "utf16le").toString("base64");
  const timeout = options.timeout === false ? null : (Number(options.timeout) > 0 ? Number(options.timeout) : 15000);
  const terminationGraceMs = Number(options.terminationGraceMs) > 0
    ? Number(options.terminationGraceMs)
    : 2_000;
  const startedAt = Date.now();
  const monotonicStart = performance.now();
  const evidence = evidenceEnvironment();
  const signal = options.signal;
  const spawnProcess = typeof options.spawnProcess === "function" ? options.spawnProcess : spawn;
  const shellArgs = ["-NoProfile"];
  if (options.sta === true) shellArgs.push("-STA");
  shellArgs.push("-ExecutionPolicy", "Bypass", "-EncodedCommand", POWERSHELL_STDIN_BOOTSTRAP);

  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, reason: "powershell_aborted" });
      return;
    }
    let child;
    try {
      child = spawnProcess("powershell.exe", shellArgs, {
        env: {
          ...process.env,
          ...evidence,
          XIAOXI_WECHAT_EXE: process.env.XIAOXI_WECHAT_EXE || cachedWechatExecutable,
          ...env,
          XIAOXI_PARENT_PID: String(process.pid),
          ...(options.windowDiagnostics === true ? { XIAOXI_WINDOW_STARTED_AT: String(startedAt), XIAOXI_WINDOW_TIMEOUT_MS: String(timeout || 0) } : {})
        },
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch (error) {
      const diagnostics = options.diagnostics === true
        ? { error_code: String(error?.code || "") }
        : undefined;
      resolve(workerEvidence({ ok: false, reason: "powershell_failed", ...(diagnostics ? { diagnostics } : {}) },
        { evidence, script, error, elapsedMs: performance.now() - monotonicStart }));
      return;
    }
    let stdout = "";
    let stderr = "";
    let workerError;
    let workerExitCode;
    let imageProgressBuffer = "";
    const observedImageProgress = [];
    let imageSendAttempted = false;
    let settled = false;
    let timer = null;
    let terminationTimer = null;
    let terminationReason = "";
    let terminationKillAccepted = false;
    let terminationGraceExceeded = false;
    let quarantineRegistered = false;
    const discoverScans = () => Array.from(stderr.matchAll(/moments_discover_scan:elapsed_ms=(\d+),candidates=(\d+),matches=(\d+)/g))
      .slice(-12).map((match) => ({ elapsed_ms: Number(match[1]), candidates: Number(match[2]), matches: Number(match[3]) }));
    const recordImageProgress = (line) => {
      if (!line.startsWith("image_progress:") || line.length > 4096) return;
      try {
        const raw = JSON.parse(line.slice("image_progress:".length));
        const entry = sanitizeImageProgress(raw);
        if (!entry) return;
        if (entry.stage === "click_send" || entry.stage === "post_confirm") imageSendAttempted = true;
        const started = entry.status === "start" ? Date.parse(raw.at) : NaN;
        observedImageProgress.push({ entry, started });
        if (observedImageProgress.length > 40) observedImageProgress.shift();
        try { options.onImageProgress?.({ ...entry }); } catch { /* Progress cannot change the operation. */ }
      } catch { /* Ignore incomplete or unrecognized diagnostic data. */ }
    };
    const imageProgress = () => observedImageProgress.map(({ entry, started }) => ({ ...entry,
      ...(Number.isFinite(started) ? { observed_elapsed_ms: Math.max(0, Date.now() - started) } : {})
    }));
    const imagePreload = () => Array.from(stderr.matchAll(/image_preload:([a-z_]+)(?: elapsed_ms=(\d+))?/g)).slice(-20)
      .map((match) => ({ marker: match[1], ...(match[2] ? { elapsed_ms: Number(match[2]) } : {}) }));
    const terminationDiagnostics = (reason) => options.diagnostics === true ? {
      ...readMomentsDiagnostics(stderr, Date.now() - startedAt, timeout),
      timeout_ms: timeout,
      elapsed_ms: Math.max(0, Date.now() - startedAt),
      termination_reason: reason,
      kill_accepted: terminationKillAccepted,
      grace_exceeded: terminationGraceExceeded,
      stdout_bytes: Buffer.byteLength(stdout),
      stderr_bytes: Buffer.byteLength(stderr),
      // Only expose our fixed stage tokens, never arbitrary stderr content.
      navigation_stage: Array.from(stderr.matchAll(/moments_navigation_stage:([a-z_]+)/g)).at(-1)?.[1] || "",
      image_stage: Array.from(stderr.matchAll(/image_send_stage:([a-z_]+)/g)).at(-1)?.[1] || "",
      image_clipboard_operation: Array.from(stderr.matchAll(/image_clipboard_operation:([a-z_]+)/g)).at(-1)?.[1] || "",
      image_progress: imageProgress(),
      image_send_attempted: imageSendAttempted,
      image_progress_lost: imageProgress().length === 0,
      image_preload: imagePreload(),
      discover_scans: discoverScans()
    } : undefined;
    const unconfirmedTermination = () => ({
      ok: false,
      reason: "powershell_termination_unconfirmed",
      actionAttempted: true,
      ...(options.diagnostics === true ? { diagnostics: terminationDiagnostics(terminationReason || "powershell_termination_unconfirmed") } : {})
    });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(terminationTimer);
      signal?.removeEventListener?.("abort", onAbort);
      const result = options.windowDiagnostics === true
        ? { ...value, diagnostics: { ...value.diagnostics, ...readWechatWindowDiagnostics(stderr, Date.now() - startedAt, timeout) } }
        : value;
      resolve(workerEvidence(result, { evidence, script, stdout, stderr, error: workerError,
        exitCode: workerExitCode, elapsedMs: performance.now() - monotonicStart }));
    };
    const requestTermination = (reason) => {
      if (settled || terminationReason) return;
      terminationReason = reason;
      clearTimeout(timer);
      timer = null;
      try {
        terminationKillAccepted = child.kill() === true;
      } catch {}
      terminationTimer = setTimeout(() => {
        terminationGraceExceeded = true;
        quarantineRegistered = true;
        unconfirmedPowerShellWorkerCount += 1;
        finish(unconfirmedTermination());
      }, terminationGraceMs);
    };
    const onAbort = () => requestTermination("powershell_aborted");
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (settled) return;
      imageProgressBuffer += chunk;
      let newline;
      while ((newline = imageProgressBuffer.indexOf("\n")) >= 0) {
        recordImageProgress(imageProgressBuffer.slice(0, newline).replace(/\r$/u, ""));
        imageProgressBuffer = imageProgressBuffer.slice(newline + 1);
      }
      if (imageProgressBuffer.length > 4096) imageProgressBuffer = "";
    });
    child.on("error", (error) => {
      workerError = error;
      if (terminationReason) return;
      const diagnostics = options.diagnostics === true && options.windowDiagnostics !== true
        ? { error_code: String(error?.code || ""), stderr: stderr.trim().slice(-1200) }
        : undefined;
      finish({ ok: false, reason: "powershell_failed", ...(diagnostics ? { diagnostics } : {}) });
    });
    child.on("close", (status) => {
      workerExitCode = status;
      if (quarantineRegistered) {
        quarantineRegistered = false;
        unconfirmedPowerShellWorkerCount = Math.max(0, unconfirmedPowerShellWorkerCount - 1);
      }
      if (settled) return;
      recordImageProgress(imageProgressBuffer.replace(/\r$/u, ""));
      imageProgressBuffer = "";
      if (terminationReason) {
        return finish(terminationKillAccepted && !terminationGraceExceeded
          ? {
              ok: false,
              reason: terminationReason,
              ...(options.diagnostics === true ? { diagnostics: terminationDiagnostics(terminationReason) } : {})
            }
          : unconfirmedTermination());
      }
      if (status !== 0 && powershellBlockedByAntivirus(stderr)) return finish({ ...ANTIVIRUS_BLOCKED_RESULT });
      if (status !== 0) {
        const diagnostics = options.diagnostics === true && options.windowDiagnostics !== true
          ? { ...terminationDiagnostics("powershell_exit_nonzero"), exit_code: status, stderr: stderr.trim().slice(-5000) }
          : undefined;
        return finish({ ok: false, reason: "powershell_failed", ...(diagnostics ? { diagnostics } : {}) });
      }
      try {
        const output = stdout.trim();
        if (!output) return finish({ ok: false, reason: ensureResult?.reason || "powershell_output_invalid" });
        const parsed = JSON.parse(output);
        if (options.diagnostics === true) {
          const progress = imageProgress();
          parsed.diagnostics = { ...(parsed.diagnostics || {}), image_progress: progress, image_progress_lost: progress.length === 0, image_send_attempted: imageSendAttempted, image_preload: imagePreload() };
        }
        if (options.diagnostics === true && discoverScans().length > 0) {
          parsed.diagnostics = { ...parsed.diagnostics, discover_scans: discoverScans() };
        }
        if (!parsed.ok && !parsed.reason) return finish({ ...parsed, reason: ensureResult?.reason || "powershell_output_invalid" });
        return finish(parsed);
      } catch {
        return finish(ensureResult?.reason ? { ok: false, reason: ensureResult.reason } : { ok: false, reason: "powershell_output_invalid", ...(options.diagnostics === true ? { diagnostics: { stdout: stdout.trim().slice(-3000), stderr: stderr.trim().slice(-3000) } } : {}) });
      }
    });
    child.stdin.on("error", () => undefined);
    signal?.addEventListener?.("abort", onAbort, { once: true });
    timer = timeout === null ? null : setTimeout(() => requestTermination("powershell_timeout"), timeout);
    if (signal?.aborted) onAbort();
    if (!terminationReason) child.stdin.end(scriptInput);
  });
}

function buildSearchEvidence(observed, resolution, query, context) {
  const observation = observed?.searchResultObservation || {};
  const count = (value) => Array.isArray(value) ? value.length : value && typeof value === "object" ? 1 : 0;
  return {
    reason_code: String(resolution.reason || ""),
    resolver_mode: String(resolution.mode || (resolution.reason === "wechat_id_name_conflict" ? "name_conflict" : "identity_unverified")),
    search_query_type: String(context.searchQueryType || "unknown"),
    fallback_reason: String(context.searchFallbackReason || ""),
    candidate_count: Number(resolution.diagnostics?.candidate_count ?? count(observation.uiaCandidates)),
    visual_candidate_count: Number(resolution.diagnostics?.visual_candidate_count ?? count(observation.visualCandidates)),
    ocr_ok: observation.ocrOk === true,
    capture_source: observation.captureSource === "popup" ? "popup" : "formula_fallback",
    popup_candidate_count: Number.isFinite(Number(observation.popupCandidateCount)) ? Number(observation.popupCandidateCount) : 0,
    authorization_decision: resolution.status === "selected" ? "authorized" : "denied",
    rule_id: String(resolution.rule_id || resolution.diagnostics?.rule_id || ""),
    evidence_summary: {
      query_present: Boolean(String(query || "").trim()),
      expected_name_present: Boolean(String(context.searchIdentity.expectedName || "").trim()),
      network_lookup_isolated: resolution.status === "selected" || !["search-r008", "search-r009", "search-r010", "search-r011", "search-r012"].includes(String(resolution.rule_id || "")),
      identity_match: resolution.status === "selected" && !resolution.mode?.startsWith("unique_local_wechat_id_") && resolution.mode !== "name_first_local_row",
      guessed_row: resolution.mode === "name_first_local_row",
      local_candidate_unique: resolution.mode?.startsWith("unique_local_wechat_id_") === true
    },
    ocr_observation: searchObservationEvidence(observation, { query, queryType: context.searchQueryType })
  };
}

// AI 看图兜底 (2026-11-21): when the rules could not pick a row, the app showed the same dropdown
// picture to a vision model, which named one exact, unique contact row (wechat-vision-check.cjs).
// Its point is used only on a dropdown with exactly the same pixels at exactly the same place, so it
// can never land on a different list; the click then goes through the usual landing and title checks.
function visionResolution(observed, point) {
  if (!point || typeof observed?.searchCapturePng !== "string") return null;
  const observation = observed.searchResultObservation || {};
  const bounds = observation.popupBounds;
  if (observation.captureSource !== "popup" || !bounds) return null;
  const width = Number(bounds.right) - Number(bounds.left), height = Number(bounds.bottom) - Number(bounds.top);
  const x = Number(point.x), y = Number(point.y);
  if (!(width > 0 && height > 0 && x > 0 && x < 1 && y > 0 && y < 1)) return null;
  // The picture the model read (our own temp capture, by name and fingerprint) and the one just taken
  // must match pixel for pixel from the top of the panel down past the chosen row; the panel's edges,
  // where the window behind shows through its shadow, are left out (dev machine 2026-11-21).
  let reference, current;
  try {
    if (!/^xiaoxi-search-capture-[a-f0-9]{32}\.png$/u.test(String(point.reference || ""))) return null;
    const bytes = fs.readFileSync(path.join(os.tmpdir(), point.reference));
    if (crypto.createHash("sha256").update(bytes).digest("hex") !== point.capture) return null;
    reference = decodePng(bytes); current = decodePng(Buffer.from(observed.searchCapturePng, "base64"));
  } catch { return null; }
  if (!sameRegion(reference, current, { left: 0.1, right: 0.9, top: 0.04, bottom: Math.min(1, y + 0.08) })) return null;
  const candidate = { x: Math.round(Number(bounds.left) + x * width), y: Math.round(Number(bounds.top) + y * height) };
  return { status: "selected", mode: "vision_row", rule_id: "search-v001", candidate, diagnostics: { vision_point: true } };
}
// The capture's fingerprint, so the app can tell the second run which picture the model looked at.
function searchCaptureSha256(file) {
  try { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); } catch { return ""; }
}

function detachedSearchCapture(observed, resolution, captureFailure = false) {
  const { searchCapturePng, ...safeObserved } = observed;
  if (!captureFailure) return { observed: safeObserved, diagnostics: resolution.diagnostics };
  if (resolution.status === "selected" || typeof searchCapturePng !== "string" || searchCapturePng.length > 8_000_000) {
    return { observed: safeObserved, diagnostics: resolution.diagnostics };
  }
  try {
    const png = Buffer.from(searchCapturePng, "base64");
    if (!png.length || png.length > 5 * 1024 * 1024 || !png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
      return { observed: safeObserved, diagnostics: resolution.diagnostics };
    }
    const file = path.join(os.tmpdir(), `xiaoxi-search-capture-${crypto.randomBytes(16).toString("hex")}.png`);
    fs.writeFileSync(file, png, { flag: "wx", mode: 0o600 });
    return { observed: safeObserved, diagnostics: { ...resolution.diagnostics, search_capture_file: file } };
  } catch { return { observed: safeObserved, diagnostics: resolution.diagnostics }; }
}

// A name search whose rows could not be read is no longer opened with Enter (it opened 搜一搜
// for the query on customer computers, 2026-11-19): the resolver picks the first local row
// above the network rows and it is clicked by mouse like any other result.

function searchCapturePath(result) {
  const file = String(result?.diagnostics?.search_capture_file || "");
  if (!file) return "";
  const resolved = path.resolve(file);
  return path.dirname(resolved) === path.resolve(os.tmpdir())
    && /^xiaoxi-search-capture-[a-f0-9]{32}\.png$/u.test(path.basename(resolved)) ? resolved : "";
}

function searchRereadContactName(context) {
  return ["name", "name_fallback"].includes(context.searchQueryType)
    && context.searchFallbackReason !== "wechat_id_unverified" ? "1" : "";
}

function discardSearchCapture(result) {
  const file = searchCapturePath(result);
  if (file) { try { fs.unlinkSync(file); } catch {} }
}

// Also the title strips of the AI title check (wechat_title_strip.cjs).
function cleanupStaleSearchCaptures(now = Date.now()) {
  const directory = os.tmpdir();
  try {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !/^xiaoxi-(?:search|title)-capture-[a-f0-9]{32}\.png$/u.test(entry.name)) continue;
      const file = path.join(directory, entry.name);
      try {
        const stat = fs.lstatSync(file);
        if (stat.isFile() && !stat.isSymbolicLink() && now - stat.mtimeMs > 24 * 60 * 60 * 1000) fs.unlinkSync(file);
      } catch {}
    }
  } catch {}
}

// The fast way first (user 2026-12-02: 每个人发得更快、不跳过): WeChat 4's own UI Automation tree is read, the result row
// bearing exactly this name is clicked once the list stands still, and the chat counts as open only when its title (left
// of 聊天信息) is that name. Measured on the dev test account: about 3 s, 11 of 12 opens, the 12th stopped by someone at
// the mouse; the screenshot reading took about 7 s and left most skips in the field. Only a clean open is taken: two
// same-named rows, no tree, nothing found, or anything else goes on to the screenshot reading as before.
const UIA_OPEN_MODE = "uia_exact_name_unique";
function openWechatSearchResultByUia(query, context = {}) {
  const name = String(context.searchIdentity?.expectedName || "").trim();
  if (!name || process.env.XIAOXI_TOUCH_UIA_OPEN === "0") return null;
  // A 微信号 search: a row bearing exactly this name in answer to this friend's 微信号 is them. A name search (no 微信号
  // stored, user 2026-12-03: "搜一个'颖'字跳出三个联系人" and the screenshot reading skipped them): only a row under the
  // 联系人 or 最常使用 header counts (a group or a chat can bear a friend's name, review 2026-12-02), and only when exactly one there
  // bears exactly this name; 何颖 and 陈颖 are not 颖. Two friends of one name still go on to the screenshot reading. A chat
  // that opens with a member count is a group: the person is skipped then, the screenshot reading could open it again.
  const byName = context.searchQueryType !== "wechat_id";
  // Self-checks inject their own runner for the screenshot path; the fast path runs only with a real one or its own.
  const runner = typeof context.uiaRunner === "function" ? context.uiaRunner : typeof context.runner === "function" ? null : runPowerShell;
  if (!runner) return null;
  const { DELETE_SCRIPT } = require("./wechat_delete_contact.cjs");
  const started = Date.now();
  const opened = runner(DELETE_SCRIPT, { XIAOXI_DELETE_PHASE: "open", XIAOXI_DELETE_QUERY: String(query), XIAOXI_DELETE_NAME: name, XIAOXI_OPEN_REQUIRE_UNIQUE: "1",
    XIAOXI_OPEN_CONTACT_SECTION: byName ? "1" : "0",
    XIAOXI_WECHAT_MIN_IDLE_MS: String(context.minIdleMs ?? 0),
    XIAOXI_EXPECTED_PID: String(context.pid ?? ""), XIAOXI_EXPECTED_HWND: String(context.hWnd ?? "") }, { ensure: false, timeout: 25000 });
  const ms = Date.now() - started;
  if (["wechat_window_not_foreground", "wechat_target_changed", "wechat_search_input_failed"].includes(opened?.reason)) return opened;
  if (opened?.ok !== true || opened.opened !== true) return { fellBack: String(opened?.reason || "uia_open_failed"), ms, boxSeen: opened?.search_box_seen === true };
  // Done in the window that was asked for, as WeChat itself reports it; another window is not taken.
  const samePid = !context.pid || Number(opened.pid) === Number(context.pid);
  const sameWindow = !context.hWnd || Number(opened.hwnd) === Number(context.hWnd);
  if (!samePid || !sameWindow) return { fellBack: "uia_window_mismatch", ms };
  return { ok: true, pid: Number(opened.pid) || Number(context.pid) || undefined, hWnd: String(context.hWnd || opened.hwnd || "") || undefined, processName: "Weixin", title: name,
    searchQuery: String(query), exactSearchOpened: true, searchResultMode: UIA_OPEN_MODE,
    searchEvidence: { resolver_mode: UIA_OPEN_MODE, rule_id: "search-uia", evidence_summary: { query_present: true, expected_name_present: true, identity_match: true } } };
}

function openWechatSearchResult(query, context = {}) {
  if (!String(query ?? "").trim()) return { ok: false };
  const fast = openWechatSearchResultByUia(query, context);
  if (fast && !fast.fellBack) return fast;
  if (fast?.fellBack === "workflow_paused") return { ok: false, reason: fast.fellBack };
  // A group of this name opened: not a friend, and the screenshot reading could open the same group again.
  if (fast?.fellBack === "search_result_is_group" || fast?.fellBack === "search_result_title_mismatch") {
    // Skipped as an identity not confirmed (the reason touch already explains and retries); the detail says why.
    // With a rule id, so it is counted, retried and reported like every other identity skip (review 2026-12-03).
    const rule = fast.fellBack === "search_result_is_group" ? "search-uia-group" : "search-uia-title";
    return { ok: false, reason: "search_result_identity_unverified", rule_id: rule, diagnostics: { uia_fallback_reason: fast.fellBack, uia_ms: fast.ms, rule_id: rule },
      searchQueryType: String(context.searchQueryType || "unknown"), searchFallbackReason: String(context.searchFallbackReason || "") };
  }
  // Why the fast way was not taken, and what it cost, goes with whatever the screenshot reading returns.
  if (fast?.fellBack) {
    const slow = openWechatSearchResultSlow(query, { ...context, boxSeen: fast.boxSeen });
    if (slow && typeof slow === "object") slow.diagnostics = { ...(slow.diagnostics || {}), uia_fallback_reason: fast.fellBack, uia_ms: fast.ms };
    return slow;
  }
  return openWechatSearchResultSlow(query, context);
}

function openWechatSearchResultSlow(query, context = {}) {
  const runner = typeof context.runner === "function" ? context.runner : runPowerShell;
  const clickRunner = typeof context.clickRunner === "function" ? context.clickRunner : runner;
  if (context.searchIdentity) {
    const observed = runner(SEARCH_SCRIPT, {
      XIAOXI_SEARCH_BOX_SEEN: context.boxSeen ? "1" : "0",
      XIAOXI_SEARCH_QUERY: String(query),
      XIAOXI_OBSERVE_LOCAL_RESULTS: "1",
      XIAOXI_SEARCH_REREAD_CONTACT_NAME: searchRereadContactName(context),
      XIAOXI_EXPECTED_PID: String(context.pid ?? ""),
      XIAOXI_EXPECTED_HWND: String(context.hWnd ?? ""),
      XIAOXI_WECHAT_MIN_IDLE_MS: String(context.minIdleMs ?? 0)
    }, { ensure: false });
    if (!observed?.ok) return observed || { ok: false, reason: "wechat_operation_failed" };
    const identity = { query, expectedName: context.searchIdentity.expectedName, queryType: context.searchQueryType,
        ...(context.searchFallbackReason === NAME_SEGMENT_REASON ? { fallbackReason: NAME_SEGMENT_REASON } : {}) };
      const strict = resolveWechatSearchResultObservation(observed.searchResultObservation, identity);
      const ruled = firstLocalRowFallback(observed.searchResultObservation, identity, strict, String(context.searchFallbackReason || "")) || strict;
      const resolution = ruled.status === "selected" ? ruled : visionResolution(observed, context.visionPoint) || ruled;
    const searchEvidence = buildSearchEvidence(observed, resolution, query, context);
    recordSearchFlightStep(observed, identity, context.searchFallbackReason, resolution);
    const capture = detachedSearchCapture(observed, resolution, context.captureSearchFailure === true);
    if (resolution.status !== "selected") {
      if (!context.runner && evidenceEnvironment().XIAOXI_FAILURE_DIR) {
        try { runPowerShell(`Write-XiaoxiFailure "${resolution.rule_id}" "${resolution.reason}" | Out-Null`, {}, { ensure: false }); } catch {}
      }
      return { ...capture.observed, ok: false, reason: resolution.reason, diagnostics: capture.diagnostics, searchEvidence,
        searchQueryType: String(context.searchQueryType || 'unknown'), searchFallbackReason: String(context.searchFallbackReason || '') };
    }
    const clicked = clickRunner(CLICK_SEARCH_RESULT_SCRIPT, searchClickEnvironment(observed, context, resolution), { ensure: false });
    // The named row moved or doubled before the press: nothing else is clicked from this reading, since the list
    // has moved (a stale point can be another person). The person is skipped and comes back in the retry round.
    attachClickEvidence(searchEvidence, resolution, clicked);
    return clicked?.ok
      ? { ...capture.observed, ...clicked, searchQuery: String(query), searchQueryType: String(context.searchQueryType || "unknown"), searchFallbackReason: String(context.searchFallbackReason || ""), searchResultMode: resolution.mode, searchEvidence }
      : { ...clicked, searchEvidence, searchQueryType: String(context.searchQueryType || 'unknown'), searchFallbackReason: String(context.searchFallbackReason || '') };
  }
  return runner(SEARCH_SCRIPT, {
    XIAOXI_SEARCH_QUERY: String(query),
    XIAOXI_PRESS_ENTER: "1",
    XIAOXI_SEARCH_RESULT_AUTOMATION_ID: String(context.resultAutomationId ?? ""),
    XIAOXI_EXPECTED_PID: String(context.pid ?? ""),
    XIAOXI_EXPECTED_HWND: String(context.hWnd ?? ""),
    XIAOXI_WECHAT_MIN_IDLE_MS: String(context.minIdleMs ?? 0)
  }, { ensure: false });
}

function openWechatSearchResultAsync(query, context = {}) {
  if (!String(query ?? "").trim()) return Promise.resolve({ ok: false });
  const runner = typeof context.runner === "function" ? context.runner : runPowerShellAsync;
  const clickRunner = typeof context.clickRunner === "function" ? context.clickRunner : runner;
  if (context.searchIdentity) {
    return (async () => {
      const observed = await runner(SEARCH_SCRIPT, {
        XIAOXI_SEARCH_QUERY: String(query),
        XIAOXI_OBSERVE_LOCAL_RESULTS: "1",
        XIAOXI_SEARCH_REREAD_CONTACT_NAME: searchRereadContactName(context),
        XIAOXI_EXPECTED_PID: String(context.pid ?? ""),
        XIAOXI_EXPECTED_HWND: String(context.hWnd ?? ""),
        XIAOXI_WECHAT_MIN_IDLE_MS: String(context.minIdleMs ?? 0)
      }, { ensure: false });
      if (!observed?.ok) return observed || { ok: false, reason: "wechat_operation_failed" };
      const identity = { query, expectedName: context.searchIdentity.expectedName, queryType: context.searchQueryType,
        ...(context.searchFallbackReason === NAME_SEGMENT_REASON ? { fallbackReason: NAME_SEGMENT_REASON } : {}) };
      const strict = resolveWechatSearchResultObservation(observed.searchResultObservation, identity);
      const ruled = firstLocalRowFallback(observed.searchResultObservation, identity, strict, String(context.searchFallbackReason || "")) || strict;
      const resolution = ruled.status === "selected" ? ruled : visionResolution(observed, context.visionPoint) || ruled;
      const searchEvidence = buildSearchEvidence(observed, resolution, query, context);
      recordSearchFlightStep(observed, identity, context.searchFallbackReason, resolution);
      const capture = detachedSearchCapture(observed, resolution, context.captureSearchFailure === true);
      if (resolution.status !== "selected") {
        if (!context.runner && evidenceEnvironment().XIAOXI_FAILURE_DIR) {
          try { await runPowerShellAsync(`Write-XiaoxiFailure "${resolution.rule_id}" "${resolution.reason}" | Out-Null`, {}, { ensure: false }); } catch {}
        }
        return { ...capture.observed, ok: false, reason: resolution.reason, diagnostics: capture.diagnostics, searchEvidence,
          searchQueryType: String(context.searchQueryType || 'unknown'), searchFallbackReason: String(context.searchFallbackReason || '') };
      }
      const clicked = await clickRunner(CLICK_SEARCH_RESULT_SCRIPT, searchClickEnvironment(observed, context, resolution), { ensure: false });
      // The named row moved or doubled before the press: nothing else is clicked from this reading, since the list
      // has moved (a stale point can be another person). The person is skipped and comes back in the retry round.
      attachClickEvidence(searchEvidence, resolution, clicked);
      return clicked?.ok
        ? { ...capture.observed, ...clicked, searchQuery: String(query), searchQueryType: String(context.searchQueryType || "unknown"), searchFallbackReason: String(context.searchFallbackReason || ""), searchResultMode: resolution.mode, searchEvidence }
        : { ...clicked, searchEvidence, searchQueryType: String(context.searchQueryType || 'unknown'), searchFallbackReason: String(context.searchFallbackReason || '') };
    })();
  }
  return runner(SEARCH_SCRIPT, {
    XIAOXI_SEARCH_QUERY: String(query),
    XIAOXI_PRESS_ENTER: "1",
    XIAOXI_SEARCH_RESULT_AUTOMATION_ID: String(context.resultAutomationId ?? ""),
    XIAOXI_EXPECTED_PID: String(context.pid ?? ""),
    XIAOXI_EXPECTED_HWND: String(context.hWnd ?? ""),
    XIAOXI_WECHAT_MIN_IDLE_MS: String(context.minIdleMs ?? 0)
  }, { ensure: false });
}

const CONVERSATION_TITLE_SCRIPT = `
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Win32WechatConversationTitle {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr extraData);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
}
"@
${WECHAT_HEADER_TITLE_POWERSHELL}
$expected = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_CONVERSATION")
$expectedPid = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_PID")
$expectedHwnd = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_HWND")
$exactWindowBinding = -not [string]::IsNullOrWhiteSpace($expectedPid) -and -not [string]::IsNullOrWhiteSpace($expectedHwnd)
if (-not $exactWindowBinding) {
  @{ ok = $false; reason = "wechat_window_identity_missing"; rule_id = (Write-XiaoxiFailure "wx1-r039" "wechat_window_identity_missing") } | ConvertTo-Json -Compress
  exit
}
$processNames = @("Weixin", "WeChat")
$matched = $null
$callback = [Win32WechatConversationTitle+EnumWindowsProc]{
  param([IntPtr]$hWnd, [IntPtr]$lParam)
  if ($matched -ne $null) { return $true }
  if ([Win32WechatConversationTitle]::IsWindowVisible($hWnd)) {
    $text = New-Object System.Text.StringBuilder 512
    [void][Win32WechatConversationTitle]::GetWindowText($hWnd, $text, $text.Capacity)
    $title = $text.ToString().Trim()
    $rect = New-Object Win32WechatConversationTitle+RECT
    [void][Win32WechatConversationTitle]::GetWindowRect($hWnd, [ref]$rect)
    $w = $rect.Right - $rect.Left
    $h = $rect.Bottom - $rect.Top
    [uint32]$windowProcessId = 0
    [void][Win32WechatConversationTitle]::GetWindowThreadProcessId($hWnd, [ref]$windowProcessId)
    $proc = Get-Process -Id $windowProcessId -ErrorAction SilentlyContinue
    $matchesExpected = ([string]::IsNullOrWhiteSpace($expectedPid) -or [string]$windowProcessId -eq $expectedPid) -and ([string]::IsNullOrWhiteSpace($expectedHwnd) -or [string]$hWnd.ToInt64() -eq $expectedHwnd)
    if ($proc -and $matchesExpected -and $processNames -contains $proc.ProcessName -and $w -ge 600 -and $h -ge 500) {
      $script:matched = @{ hWnd = $hWnd; title = $title; rect = $rect; processName = $proc.ProcessName; pid = $windowProcessId; focused = ([Win32WechatConversationTitle]::GetForegroundWindow() -eq $hWnd) }
    }
  }
  return $true
}
[void][Win32WechatConversationTitle]::EnumWindows($callback, [IntPtr]::Zero)
if ($matched -eq $null -or [string]::IsNullOrWhiteSpace($expected)) {
  @{ ok = $false; reason = "window_or_expected_missing"; rule_id = (Write-XiaoxiFailure "wx1-r040" "window_or_expected_missing") } | ConvertTo-Json -Compress
  exit
}
if (-not $matched.focused) {
  @{ ok = $false; reason = "wechat_window_not_foreground"; safety_diagnostics = (Get-XiaoxiForegroundEvidence $matched.pid); rule_id = (Write-XiaoxiFailure "wx1-r041" "wechat_window_not_foreground"); processName = $matched.processName; pid = $matched.pid; hWnd = $matched.hWnd.ToInt64() } | ConvertTo-Json -Compress
  exit
}
Start-Sleep -Milliseconds 300
$root = [System.Windows.Automation.AutomationElement]::FromHandle($matched.hWnd)
if ($root -eq $null) {
  @{ ok = $false; title = $matched.title; reason = "automation_root_missing" } | ConvertTo-Json -Compress
  exit
}
$windowRect = $matched.rect
$privateHeader = Get-XiaoxiChatHeader $root $expected
if ($privateHeader -in @("group", "mismatch")) {
  @{ ok = $false; reason = "search_result_identity_unverified"; title = ""; pid = $matched.pid; hWnd = $matched.hWnd.ToInt64() } | ConvertTo-Json -Compress
  exit
}
$titleDpi = [int][Win32WechatConversationTitle]::GetDpiForWindow($matched.hWnd)
if ($titleDpi -le 0) { $titleDpi = 96 }
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$found = $null
$unavailable = $null
function Get-TitleComparisonSummary([string]$value, [string]$wanted) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $hash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($value)))).Replace('-','').ToLowerInvariant().Substring(0,16) }
  finally { $sha.Dispose() }
  $folded = [regex]::Replace($value.Normalize([Text.NormalizationForm]::FormKC), '[\\p{P}\\s]', '')
  $wantedFolded = [regex]::Replace($wanted.Normalize([Text.NormalizationForm]::FormKC), '[\\p{P}\\s]', '')
  return @{ length=$value.Length; sha256_16=$hash; exact=($value -ceq $wanted); punctuation_whitespace_width_only=($value -cne $wanted -and $folded -ceq $wantedFolded) }
}
${WECHAT_TITLE_CHROME_POWERSHELL}
$titleSummaries = [Collections.Generic.List[object]]::new()
for ($i = 0; $i -lt $all.Count; $i++) {
  $item = $all.Item($i)
  $name = $item.Current.Name
  if ([string]::IsNullOrWhiteSpace($name)) { continue }
  $rect = $item.Current.BoundingRectangle
  # The band is in screen pixels, so it scales with the window's DPI.
  $inRightHeader = $rect.Left -ge ($windowRect.Left + 260 * $titleDpi / 96.0) -and $rect.Top -ge ($windowRect.Top + 30 * $titleDpi / 96.0) -and $rect.Top -le ($windowRect.Top + 120 * $titleDpi / 96.0)
  # Window buttons ("微信", "更多", pin, minimise…) are not a chat title: at 225% the unscaled band
  # caught them, and since a UIA title that differs means "another chat", the OCR title read never
  # ran and every chat opened by name was skipped as not opened (one PC, 1.3.35–1.3.45, 2026-11-19).
  $isChrome = Test-WechatTitleChrome $name $item.Current.ControlType.ProgrammaticName
  if ($inRightHeader -and -not $isChrome -and $titleSummaries.Count -lt 10) { $titleSummaries.Add((Get-TitleComparisonSummary $name $expected)) }
  if ($inRightHeader -and @("已停用的微信用户", "已停用微信用户", "该微信用户已停用") -contains $name.Trim()) {
    $unavailable = $name.Trim()
    break
  }
  if ($name.Trim() -ne $expected.Trim()) { continue }
  if ($inRightHeader) {
    $found = $name
    break
  }
}
# WeChat 4.2 exposes no UIA element for the chat title, so every contact opened by name
# was skipped as search_result_not_opened although the right chat was open (13 customer
# PCs, 1.3.13, 2026-11-15; reproduced on the development machine, 4.2.0.13). Read the
# title band with the same OCR check the send step already relies on (one title line,
# letters/digits identical, a cut title shows at least 4 of them); a late title gets one
# more read. Only when UIA shows no title element at all: a UIA title that differs from
# the customer (even by punctuation only) is a different chat, never re-read by OCR. A
# near-ID open (XIAOXI_TITLE_STRICT) accepts no cut title.
$titleMode = $(if ($found -ne $null) { "uia_header" } else { "" })
$titleStrict = [Environment]::GetEnvironmentVariable("XIAOXI_TITLE_STRICT") -eq "1"
if ($found -eq $null -and $unavailable -eq $null -and $titleSummaries.Count -eq 0) {
  $ocrRect = [pscustomobject]@{ Left = [double]$windowRect.Left; Top = [double]$windowRect.Top; Right = [double]$windowRect.Right; Bottom = [double]$windowRect.Bottom
    Width = [double]($windowRect.Right - $windowRect.Left); Height = [double]($windowRect.Bottom - $windowRect.Top) }
  for ($ocrAttempt = 0; $ocrAttempt -lt 2; $ocrAttempt++) {
    if ($ocrAttempt -gt 0) { Start-Sleep -Milliseconds 400 }
    if ([Win32WechatConversationTitle]::GetForegroundWindow() -ne $matched.hWnd) { break }
    if (Test-WechatHeaderTitle $ocrRect $titleDpi $expected (-not $titleStrict)) { $found = $expected; $titleMode = "ocr_header"; break }
  }
}
if ($unavailable -ne $null) {
  @{ ok = $false; reason = "contact_unavailable"; rule_id = (Write-XiaoxiFailure "wx1-r042" "contact_unavailable"); title = $unavailable; windowTitle = $matched.title; processName = $matched.processName; pid = $matched.pid; hWnd = $matched.hWnd.ToInt64() } | ConvertTo-Json -Compress
} else {
  @{ ok = ($found -ne $null); title = $found; titleMode = $titleMode; windowTitle = $matched.title; processName = $matched.processName; pid = $matched.pid; hWnd = $matched.hWnd.ToInt64(); titleComparison = @{ expected=(Get-TitleComparisonSummary $expected $expected); titles=@($titleSummaries.ToArray()); header=$script:headerTitleEvidence } } | ConvertTo-Json -Compress -Depth 6
}
`;

function verifyWechatCurrentConversation(expectedTitle, context = {}) {
  if (!String(expectedTitle ?? "").trim()) return { ok: false };
  // The OCR title read can take several seconds on a busy computer: allow more than the
  // default 15 s so a slow read is not reported as a chat that did not open.
  return runPowerShell(CONVERSATION_TITLE_SCRIPT, {
    XIAOXI_EXPECTED_CONVERSATION: String(expectedTitle),
    XIAOXI_EXPECTED_PID: String(context.expectedPid ?? context.pid ?? ""),
    XIAOXI_EXPECTED_HWND: String(context.expectedHWnd ?? context.hWnd ?? ""),
    XIAOXI_TITLE_STRICT: context.strictTitle === true ? "1" : "",
    XIAOXI_TITLE_NEAR_NAMES: titleNearNamesEnvironment(context.titleNearNames)
  }, { ensure: false, timeout: 30000 });
}

function verifyWechatCurrentConversationAsync(expectedTitle, context = {}) {
  if (!String(expectedTitle ?? "").trim()) return Promise.resolve({ ok: false });
  return runPowerShellAsync(CONVERSATION_TITLE_SCRIPT, {
    XIAOXI_EXPECTED_CONVERSATION: String(expectedTitle),
    XIAOXI_EXPECTED_PID: String(context.expectedPid ?? context.pid ?? ""),
    XIAOXI_EXPECTED_HWND: String(context.expectedHWnd ?? context.hWnd ?? ""),
    XIAOXI_TITLE_STRICT: context.strictTitle === true ? "1" : "",
    XIAOXI_TITLE_NEAR_NAMES: titleNearNamesEnvironment(context.titleNearNames)
  }, { ensure: false, hosted: true, timeout: 30000 });
}

const MESSAGE_DRAFT_SCRIPT = `
${PREPARATION_PERMIT_POWERSHELL}
${WECHAT_PRIVATE_HEADER_POWERSHELL}
${FAILURE_SCREEN_SCRIPT}
${sendPointPowerShell("Win32WechatMessageDraft")}
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
${WECHAT_CLIPBOARD_POWERSHELL}
${WECHAT_SCREEN_PIXELS_POWERSHELL}
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Win32WechatMessageDraft {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public UIntPtr extraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort virtualKey; public ushort scanCode; public uint flags; public uint time; public UIntPtr extraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUT {
    [FieldOffset(0)] public uint type;
    [FieldOffset(8)] public MOUSEINPUT mouseInput;
    [FieldOffset(8)] public KEYBDINPUT keyboardInput;
  }
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr extraData);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT point);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int index);
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDpiAwarenessContext();
  [DllImport("user32.dll")] public static extern int GetAwarenessFromDpiAwarenessContext(IntPtr context);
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
  public static uint GetLastInputTick() {
    LASTINPUTINFO info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(info);
    if (Environment.GetEnvironmentVariable("XIAOXI_UNATTENDED_INPUT") == "1") return 1u; return GetLastInputInfo(ref info) ? info.dwTime : UInt32.MaxValue;
  }
  public static string ClassOf(IntPtr hWnd) {
    StringBuilder text = new StringBuilder(128);
    return hWnd == IntPtr.Zero || GetClassName(hWnd, text, text.Capacity) <= 0 ? "" : text.ToString();
  }
}
"@
$MOUSEEVENTF_LEFTDOWN = 0x0002
$MOUSEEVENTF_LEFTUP = 0x0004
$message = [Environment]::GetEnvironmentVariable("XIAOXI_MESSAGE_DRAFT")
$draftTitle = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_CONVERSATION")
function Assert-DraftChat {
  if (-not $draftTitle) { return }
  try {
    Add-Type -AssemblyName UIAutomationClient
    $chatRoot = [System.Windows.Automation.AutomationElement]::FromHandle($matched.hWnd)
    $header = Get-XiaoxiChatHeader $chatRoot $draftTitle
  } catch { $header = "mismatch" }
  if ($header -in @("group", "mismatch")) {
    Restore-DraftClipboardIfOwned
    @{ ok = $false; reason = "atomic_conversation_changed"; draftVerified = $false } | ConvertTo-Json -Compress
    exit
  }
}
$expectedPid = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_PID")
$expectedHwnd = [Environment]::GetEnvironmentVariable("XIAOXI_EXPECTED_HWND")
$exactWindowBinding = -not [string]::IsNullOrWhiteSpace($expectedPid) -and -not [string]::IsNullOrWhiteSpace($expectedHwnd)
if (-not $exactWindowBinding) {
  @{ ok = $false; reason = "wechat_window_identity_missing"; rule_id = (Write-XiaoxiFailure "wx1-r043" "wechat_window_identity_missing") } | ConvertTo-Json -Compress
  exit
}
$script:draftInputLeaseActive = $false
$script:draftInputLeaseTick = [uint32]::MaxValue
$script:draftClipboardCaptured = $false
$script:draftOldClipboard = ""
$script:draftOwnedClipboardValue = $null
$script:draftInputPhase = "pre_input"

function Set-DraftInputPhase([string]$phase) {
  $script:draftInputPhase = if ([string]::IsNullOrWhiteSpace($phase)) { "input_message" } else { $phase }
}

function Restore-DraftClipboardIfOwned {
  if (-not $script:draftClipboardCaptured -or -not $exactWindowBinding -or
      $null -eq $script:draftOwnedClipboardValue -or $matched -eq $null -or
      [Win32WechatMessageDraft]::GetForegroundWindow() -ne $matched.hWnd) { return }
  if ($script:draftInputLeaseActive -and [Win32WechatMessageDraft]::GetLastInputTick() -ne $script:draftInputLeaseTick) { return }
  try {
    if ([System.Windows.Forms.Clipboard]::ContainsImage() -or
        [System.Windows.Forms.Clipboard]::ContainsFileDropList() -or
        [System.Windows.Forms.Clipboard]::ContainsAudio() -or
        -not [System.Windows.Forms.Clipboard]::ContainsText([System.Windows.Forms.TextDataFormat]::UnicodeText)) { return }
    $currentClipboard = [System.Windows.Forms.Clipboard]::GetText([System.Windows.Forms.TextDataFormat]::UnicodeText)
    if ($currentClipboard -ceq [string]$script:draftOwnedClipboardValue) {
      if ([string]::IsNullOrEmpty([string]$script:draftOldClipboard)) {
        [System.Windows.Forms.Clipboard]::Clear()
      } else {
        [System.Windows.Forms.Clipboard]::SetText([string]$script:draftOldClipboard, [System.Windows.Forms.TextDataFormat]::UnicodeText)
      }
      $script:draftOwnedClipboardValue = $null
    }
  } catch {}
}

function Stop-DraftForActiveUser {
  Restore-DraftClipboardIfOwned
  $currentInputTick = [Win32WechatMessageDraft]::GetLastInputTick()
  $foregroundHWnd = [Win32WechatMessageDraft]::GetForegroundWindow()
  $safety = (Get-XiaoxiForegroundEvidence $matched.pid $foregroundHWnd) + @{
    phase = [string]$script:draftInputPhase
    expected_input_tick = [uint64]$script:draftInputLeaseTick
    current_input_tick = [uint64]$currentInputTick
    expected_hWnd = [int64]$matched.hWnd.ToInt64()
    foreground_hWnd = [int64]$foregroundHWnd.ToInt64()
  }
  if ($foregroundHWnd -ne $matched.hWnd) {
    @{ ok=$false; reason="wechat_window_not_foreground"; safety_diagnostics=$safety; rule_id="wx1-r045" } | ConvertTo-Json -Compress -Depth 4
    exit
  }
  @{ ok = $false; reason = "wechat_user_active"; rule_id = (Write-XiaoxiFailure "wx1-r044" "wechat_user_active"); pid = $matched.pid; hWnd = $matched.hWnd.ToInt64(); safety_diagnostics = $safety } | ConvertTo-Json -Compress
  exit
}

function Assert-ExactDraftLease {
  Assert-XiaoxiPreparationActive { Restore-DraftClipboardIfOwned }
  if ($exactWindowBinding -and (
      [Win32WechatMessageDraft]::GetForegroundWindow() -ne $matched.hWnd -or
      ($script:draftInputLeaseActive -and [Win32WechatMessageDraft]::GetLastInputTick() -ne $script:draftInputLeaseTick))) {
    Stop-DraftForActiveUser
  }
}

function Rebase-ExactDraftInputLease {
  if ($exactWindowBinding) {
    # SendKeys and mouse_event can return before the system counts their last
    # injected event (the Ctrl key-up after ^v landed 16 ms later on a real
    # run), which then read as user input. Take the lease once the tick has
    # held still, as the image sender does.
    $settleStarted = [Environment]::TickCount
    $settleLast = [Win32WechatMessageDraft]::GetLastInputTick()
    $settleStable = 0
    while ($settleStable -lt 2 -and ([Environment]::TickCount - $settleStarted) -lt 250) {
      Start-Sleep -Milliseconds 30
      $settleCurrent = [Win32WechatMessageDraft]::GetLastInputTick()
      if ($settleCurrent -eq $settleLast) { $settleStable++ } else { $settleStable = 0; $settleLast = $settleCurrent }
    }
    $script:draftInputLeaseTick = [Win32WechatMessageDraft]::GetLastInputTick()
    if ($script:draftInputLeaseTick -eq [uint32]::MaxValue) { Stop-DraftForActiveUser }
    $script:draftInputLeaseActive = $true
  }
}

function Normalize-WechatDraftText([string]$value) {
  $normalized = ([string]$value).Replace([Environment]::NewLine, [string][char]10)
  $normalized = $normalized.Replace([string][char]13, [string][char]10)
  return $normalized.TrimEnd([char[]]@([char]0xFFFC))
}

$normalizedMessage = Normalize-WechatDraftText $message
  $processNames = @("Weixin", "WeChat")
$matched = $null
$callback = [Win32WechatMessageDraft+EnumWindowsProc]{
  param([IntPtr]$hWnd, [IntPtr]$lParam)
  if ($matched -ne $null) { return $true }
  if ([Win32WechatMessageDraft]::IsWindowVisible($hWnd)) {
    $text = New-Object System.Text.StringBuilder 512
    [void][Win32WechatMessageDraft]::GetWindowText($hWnd, $text, $text.Capacity)
    $title = $text.ToString().Trim()
    $rect = New-Object Win32WechatMessageDraft+RECT
    [void][Win32WechatMessageDraft]::GetWindowRect($hWnd, [ref]$rect)
    $w = $rect.Right - $rect.Left
    $h = $rect.Bottom - $rect.Top
    [uint32]$windowProcessId = 0
    [void][Win32WechatMessageDraft]::GetWindowThreadProcessId($hWnd, [ref]$windowProcessId)
    $proc = Get-Process -Id $windowProcessId -ErrorAction SilentlyContinue
    $matchesExpected = ([string]::IsNullOrWhiteSpace($expectedPid) -or [string]$windowProcessId -eq $expectedPid) -and ([string]::IsNullOrWhiteSpace($expectedHwnd) -or [string]$hWnd.ToInt64() -eq $expectedHwnd)
    if ($proc -and $matchesExpected -and $processNames -contains $proc.ProcessName -and $w -ge 600 -and $h -ge 500) {
      $focused = [Win32WechatMessageDraft]::GetForegroundWindow() -eq $hWnd
      $script:matched = @{ hWnd = $hWnd; title = $title; focused = $focused; processName = $proc.ProcessName; pid = [int]$windowProcessId }
    }
  }
  return $true
}
[void][Win32WechatMessageDraft]::EnumWindows($callback, [IntPtr]::Zero)
if ($matched -eq $null) {
  @{ ok = $false } | ConvertTo-Json -Compress
  exit
}
if (-not $matched.focused) {
  @{ ok = $false; reason = "wechat_window_not_foreground"; safety_diagnostics = (Get-XiaoxiForegroundEvidence $matched.pid); rule_id = (Write-XiaoxiFailure "wx1-r045" "wechat_window_not_foreground"); processName = $matched.processName; pid = $matched.pid; hWnd = $matched.hWnd.ToInt64() } | ConvertTo-Json -Compress
  exit
}
$script:draftInputLeaseTick = [Win32WechatMessageDraft]::GetLastInputTick()
$script:draftInputLeaseActive = $exactWindowBinding
if ($exactWindowBinding -and $script:draftInputLeaseTick -eq [uint32]::MaxValue) { Stop-DraftForActiveUser }
Start-Sleep -Milliseconds 300
Assert-ExactDraftLease
$sendPointChecked = $false
if ([Environment]::GetEnvironmentVariable("XIAOXI_REQUIRE_VISIBLE_SEND_POINT") -eq "1") {
  $sendRect = New-Object Win32WechatMessageDraft+RECT
  if ([Win32WechatMessageDraft]::GetWindowRect($matched.hWnd, [ref]$sendRect)) {
    $sendPoint = Get-WechatSendPoint $sendRect $matched.hWnd ([uint32]$matched.pid)
    if ($null -ne $sendPoint -and -not (Test-WechatSendPointOwner $sendPoint $matched.hWnd ([uint32]$matched.pid))) {
      Save-XiaoxiFailureScreen "wx1-r049" "wechat_send_point_obscured" "" $sendPoint
      $rule = Write-XiaoxiFailure "wx1-r049" "wechat_send_point_obscured"
      @{ ok = $false; reason = "wechat_send_point_obscured"; rule_id = $rule; frame_code = $script:XiaoxiFailureScreenFrame } | ConvertTo-Json -Compress
      exit
    }
    $sendPointChecked = $null -ne $sendPoint
  }
}
# Keep and put back only the user's text, as the send step does. Reading every
# format of another program's clipboard stopped input (78x, unsupported format)
# and then killed this script before the input click on a customer PC
# (2026-11-07); a non-text clipboard is simply not restored.
$oldClipboard = $null
try {
  if ([System.Windows.Forms.Clipboard]::ContainsText([System.Windows.Forms.TextDataFormat]::UnicodeText)) {
    $oldClipboard = [System.Windows.Forms.Clipboard]::GetText([System.Windows.Forms.TextDataFormat]::UnicodeText)
  }
} catch { $oldClipboard = $null }
$ownedClipboardValue = $null
$script:draftOldClipboard = $oldClipboard
$script:draftClipboardCaptured = $true
$draftVerified = $false
$draftCheck = "clipboard_roundtrip"
$attemptUsed = 0
$usedPoint = $null
$pasteFallbackUsed = $false
function Test-DraftSendButtonGreen($winRect, [int]$dpi) {
  try {
    if ($dpi -lt 72) { $dpi = 96 }
    $scale = [double]$dpi / 96.0
    $rightOffset = [int][Math]::Round(${DRAFT_SEND_BUTTON_OFFSETS.right} * $scale)
    $sx = [int]($winRect.Right - $rightOffset)
    $sy = [int]($winRect.Bottom - [Math]::Round(${DRAFT_SEND_BUTTON_OFFSETS.bottom} * $scale))
    $probe = New-Object Win32WechatMessageDraft+POINT
    $probe.X = $sx; $probe.Y = $sy
    $pw = [Win32WechatMessageDraft]::WindowFromPoint($probe)
    [uint32]$ppid = 0
    if ($pw -ne [IntPtr]::Zero -and [Win32WechatMessageDraft]::GetWindowThreadProcessId($pw, [ref]$ppid) -ne 0 -and
        [int]$ppid -ne [int]$matched.pid -and [Win32WechatMessageDraft]::GetAncestor($pw, 2) -eq $matched.hWnd) {
      $w = $winRect.Right - $winRect.Left
      for ($ex = $sx; $ex -gt ($winRect.Left + $w * 0.40); $ex -= 2) {
        $probe.X = $ex
        $ew = [Win32WechatMessageDraft]::WindowFromPoint($probe)
        [uint32]$epid = 0
        if ($ew -eq [IntPtr]::Zero -or [Win32WechatMessageDraft]::GetWindowThreadProcessId($ew, [ref]$epid) -eq 0 -or
            [Win32WechatMessageDraft]::GetAncestor($ew, 2) -ne $matched.hWnd) { break }
        if ([int]$epid -eq [int]$matched.pid) { $sx = [int]($ex + 1 - $rightOffset); break }
      }
    }
    $halfW = [Math]::Max(6, [int](12 * $scale)); $halfH = [Math]::Max(3, [int](5 * $scale))
    $sample = New-Object System.Drawing.Bitmap(($halfW * 2), ($halfH * 2))
    try {
      if (-not [XiaoxiScreenPixels]::Copy($sample, ($sx - $halfW), ($sy - $halfH))) { return $true }
      $green = 0; $total = 0
      for ($py = 0; $py -lt $sample.Height; $py += 2) {
        for ($px = 0; $px -lt $sample.Width; $px += 2) {
          $pixel = $sample.GetPixel($px, $py); $total++
          if ($pixel.G -gt 120 -and $pixel.G -gt $pixel.R + 40 -and $pixel.G -gt $pixel.B + 25) { $green++ }
        }
      }
      return ($total -eq 0) -or ($green -gt ($total * 0.3))
    } finally { $sample.Dispose() }
  } catch { return $true }
}
# The input box sits on WeChat's bottom toolbar and its height is the user's (WeChat keeps it,
# and resets it after a new login). Fixed ratios started at 84%: on a 200% laptop whose WeChat
# had just logged in again (1.3.23, 2026-11-17) the box began at 87%, the first click landed in
# the chat history and every contact of the night (about 500) failed as target_not_owned.
# Measure from the bottom instead (logical pixels, this window's DPI): 76 and 86 above the
# bottom are inside the text area of the default box (100 high, toolbar in its lowest 55) and
# of any taller one; 84% stays last for an unusually tall box on a short window.
function Get-DraftInputPoints([int]$windowHeight, [int]$dpi) {
  if ($dpi -lt 72) { $dpi = 96 }
  $points = @()
  foreach ($bottomOffset in @(76, 86)) {
    $offsetRatio = $(if ($windowHeight -gt 0) { 1 - ($bottomOffset * $dpi / 96.0) / $windowHeight } else { 0 })
    if ($offsetRatio -ge 0.6 -and $offsetRatio -le 0.95) { $points += @{ xRatio = 0.65; yRatio = [Math]::Round($offsetRatio, 4) } }
  }
  if ($points.Count -eq 0) { $points = @(@{ xRatio = 0.65; yRatio = 0.9 }, @{ xRatio = 0.65; yRatio = 0.88 }) }
  return @($points + @(@{ xRatio = 0.65; yRatio = 0.84 }))
}
$draftDpi = [int][Win32WechatMessageDraft]::GetDpiForWindow($matched.hWnd)
if ($draftDpi -lt 72) { $draftDpi = 96 }
$draftRect = New-Object Win32WechatMessageDraft+RECT
$draftHeight = $(if ([Win32WechatMessageDraft]::GetWindowRect($matched.hWnd, [ref]$draftRect)) { $draftRect.Bottom - $draftRect.Top } else { 0 })
$inputPoints = @(Get-DraftInputPoints $draftHeight $draftDpi)
# What stood at a refused point, for the field report (class names only, no text).
$draftHit = $null
# Process and class names and coordinates only: a window title can carry a customer's name.
function Get-DraftHitEvidence([IntPtr]$hitWindow, [IntPtr]$rootWindow, [int]$hitProcessId, [string]$check) {
  $rootRect = New-Object Win32WechatMessageDraft+RECT
  $hasRoot = $rootWindow -ne [IntPtr]::Zero -and [Win32WechatMessageDraft]::GetWindowRect($rootWindow, [ref]$rootRect)
  $mainRect = New-Object Win32WechatMessageDraft+RECT
  [void][Win32WechatMessageDraft]::GetWindowRect($matched.hWnd, [ref]$mainRect)
  $hitProcess = ""
  try { $hitProcess = [string](Get-Process -Id $hitProcessId -ErrorAction Stop).ProcessName } catch { $hitProcess = "" }
  $awareness = -1
  try { $awareness = [Win32WechatMessageDraft]::GetAwarenessFromDpiAwarenessContext([Win32WechatMessageDraft]::GetThreadDpiAwarenessContext()) } catch { $awareness = -2 }
  return @{ hit_stage = $check; hit_class = [Win32WechatMessageDraft]::ClassOf($hitWindow); root_class = [Win32WechatMessageDraft]::ClassOf($rootWindow)
    hit_process = $(if ($hitProcess -match '^[A-Za-z0-9_.-]{1,60}$') { $hitProcess } else { "" })
    same_process = ($hitProcessId -eq [int]$matched.pid); root_is_main = ($rootWindow -eq $matched.hWnd)
    hit_is_root = ($hitWindow -eq $rootWindow); hit_null = ($hitWindow -eq [IntPtr]::Zero)
    root_ex_style = $(if ($hasRoot) { [Win32WechatMessageDraft]::GetWindowLong($rootWindow, -20) } else { 0 })
    root_rect = $(if ($hasRoot) { @($rootRect.Left, $rootRect.Top, $rootRect.Right, $rootRect.Bottom) } else { @() })
    main_rect = @($mainRect.Left, $mainRect.Top, $mainRect.Right, $mainRect.Bottom)
    point = @([int]$x, [int]$y); thread_dpi_awareness = $awareness
    foreground_is_main = ([Win32WechatMessageDraft]::GetForegroundWindow() -eq $matched.hWnd); attempt = $attempt; dpi = $draftDpi }
}
for ($attempt = 1; $attempt -le $inputPoints.Count; $attempt++) {
  $attemptUsed = $attempt
  Set-DraftInputPhase "pre_input"
  $point = $inputPoints[$attempt - 1]
  Start-Sleep -Milliseconds (200 + (150 * $attempt))
  Assert-DraftChat
  Assert-ExactDraftLease
  if ([Win32WechatMessageDraft]::GetForegroundWindow() -ne $matched.hWnd) {
    $draftCheck = "wechat_window_not_foreground"
    if ($exactWindowBinding) { break }
    continue
  }
  $rect = New-Object Win32WechatMessageDraft+RECT
  if (-not [Win32WechatMessageDraft]::GetWindowRect($matched.hWnd, [ref]$rect)) {
    $draftCheck = "message_input_rect_missing"
    continue
  }
  $x = [int]($rect.Left + (($rect.Right - $rect.Left) * $point.xRatio))
  $y = [int]($rect.Top + (($rect.Bottom - $rect.Top) * $point.yRatio))
  $targetPoint = New-Object Win32WechatMessageDraft+POINT
  $targetPoint.X = $x
  $targetPoint.Y = $y
  $hit = [Win32WechatMessageDraft]::WindowFromPoint($targetPoint)
  $hitRoot = [Win32WechatMessageDraft]::GetAncestor($hit, 2)
  [uint32]$hitPid = 0
  [void][Win32WechatMessageDraft]::GetWindowThreadProcessId($hit, [ref]$hitPid)
  if ($hitRoot -ne $matched.hWnd -or [int]$hitPid -ne [int]$matched.pid -or
    [Win32WechatMessageDraft]::GetForegroundWindow() -ne $matched.hWnd) {
    $draftCheck = "message_input_target_not_owned"
    $draftHit = Get-DraftHitEvidence $hit $hitRoot ([int]$hitPid) "target"
    if ($exactWindowBinding) { break }
    continue
  }
  [void][Win32WechatMessageDraft]::SetCursorPos($x, $y)
  $cursorPoint = New-Object Win32WechatMessageDraft+POINT
  [void][Win32WechatMessageDraft]::GetCursorPos([ref]$cursorPoint)
  $cursorHit = [Win32WechatMessageDraft]::WindowFromPoint($cursorPoint)
  $cursorRoot = [Win32WechatMessageDraft]::GetAncestor($cursorHit, 2)
  [uint32]$cursorPid = 0
  [void][Win32WechatMessageDraft]::GetWindowThreadProcessId($cursorHit, [ref]$cursorPid)
  if ($cursorRoot -ne $matched.hWnd -or [int]$cursorPid -ne [int]$matched.pid -or
      [Win32WechatMessageDraft]::GetForegroundWindow() -ne $matched.hWnd) {
    $draftCheck = "message_input_target_not_owned"
    $draftHit = Get-DraftHitEvidence $cursorHit $cursorRoot ([int]$cursorPid) "cursor"
    if ($exactWindowBinding) { break }
    continue
  }
  [Win32WechatMessageDraft]::mouse_event($MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 50
  [Win32WechatMessageDraft]::mouse_event($MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
  Rebase-ExactDraftInputLease
  Set-DraftInputPhase "after_input_click"
  Start-Sleep -Milliseconds (200 + (150 * $attempt))
  Assert-ExactDraftLease
  if ([Win32WechatMessageDraft]::GetForegroundWindow() -ne $matched.hWnd) {
    $draftCheck = "wechat_window_not_foreground"
    if ($exactWindowBinding) { break }
    continue
  }
  try {
    Set-DraftInputPhase "typing"
    Assert-DraftChat
    Assert-ExactDraftLease
    [System.Windows.Forms.SendKeys]::SendWait("^a")
    Rebase-ExactDraftInputLease
    Start-Sleep -Milliseconds 100
    Assert-ExactDraftLease
    Set-Clipboard -Value $message
    $ownedClipboardValue = [string]$message
    $script:draftOwnedClipboardValue = $ownedClipboardValue
    Start-Sleep -Milliseconds 100
    Assert-ExactDraftLease
    [System.Windows.Forms.SendKeys]::SendWait("^v")
    Rebase-ExactDraftInputLease
    Set-DraftInputPhase "after_paste"
  } catch {
    $draftCheck = "clipboard_write_or_paste_failed"
    continue
  }
  # No read-back of the input box (user decision 2026-11-17: speed; select-all, copy and two waits
  # took about 2-3 s per contact). What could put other text into the box is the clipboard
  # changing between Set-Clipboard and the paste: the clipboard must still hold this message.
  Start-Sleep -Milliseconds 150
  Assert-ExactDraftLease
  if ([Win32WechatMessageDraft]::GetForegroundWindow() -ne $matched.hWnd) {
    $draftCheck = "wechat_focus_lost_after_paste"
    continue
  }
  try {
    Set-DraftInputPhase "clipboard_check"
    $pastedSource = [string](Get-Clipboard -Raw -ErrorAction Stop)
    if ((Normalize-WechatDraftText $pastedSource) -ceq $normalizedMessage) {
      $draftVerified = $true
      $draftCheck = "pasted_owned_clipboard"
      # Field b65acac6 (1.4.0, Win10 Education + Chinese IME / 360): SendWait("^v") held the clipboard
      # intact yet left WeChat's composer empty (gray Send button), whereas Win32 SendInput succeeded.
      # When Send stays gray after ^v, re-paste once via atomic Ctrl+A / Ctrl+V SendInput.
      if (-not (Test-DraftSendButtonGreen $rect $draftDpi)) {
        Assert-ExactDraftLease
        if ([Win32WechatMessageDraft]::GetForegroundWindow() -eq $matched.hWnd) {
          $pasteFallbackUsed = $true
          Set-DraftInputPhase "typing_sendinput_fallback"
          Assert-DraftChat
          Assert-ExactDraftLease
          if (-not [Win32WechatMessageDraft]::SendControlChord(0x41)) { $draftVerified = $false; $draftCheck = "clipboard_write_or_paste_failed" }
          else {
            Rebase-ExactDraftInputLease
            Start-Sleep -Milliseconds 60
            Assert-ExactDraftLease
            if (-not [Win32WechatMessageDraft]::SendControlChord(0x56)) { $draftVerified = $false; $draftCheck = "clipboard_write_or_paste_failed" }
            else {
              Rebase-ExactDraftInputLease
              Set-DraftInputPhase "after_paste"
              Start-Sleep -Milliseconds 180
              Assert-ExactDraftLease
              if ([Win32WechatMessageDraft]::GetForegroundWindow() -ne $matched.hWnd) {
                $draftVerified = $false
                $draftCheck = "wechat_focus_lost_after_paste"
              } elseif ((Normalize-WechatDraftText ([string](Get-Clipboard -Raw -ErrorAction Stop))) -cne $normalizedMessage) {
                $draftVerified = $false
                $draftCheck = "clipboard_changed_before_paste"
              } else {
                $draftCheck = "pasted_owned_clipboard_sendinput"
              }
            }
          }
        }
      }
    } else {
      $draftCheck = "clipboard_changed_before_paste"
    }
  } catch { $draftCheck = "clipboard_check_failed" }
  if ($draftVerified) {
    $usedPoint = $point
    break
  }
}
Restore-DraftClipboardIfOwned
@{ ok = $true; title = $matched.title; focused = $matched.focused; processName = $matched.processName; draftVerified = $draftVerified; draftCheck = $draftCheck; pasteFallback = $pasteFallbackUsed; draftAttempts = $attemptUsed; draftPoint = $usedPoint; send_point_checked = $sendPointChecked
  safety_diagnostics = $(if ($draftVerified) { $null } else { (Get-XiaoxiForegroundEvidence $matched.pid) + @{ input_reason = $draftCheck; input_attempts = $attemptUsed; input_dpi = $draftDpi; input_window_height = $draftHeight
    input_points = @($inputPoints | ForEach-Object { $_.yRatio }); input_hit = $draftHit } }) } | ConvertTo-Json -Compress -Depth 5
`;

function inputWechatMessageDraft(message, context = {}) {
  if (!String(message ?? "").trim()) return { ok: false };
  return runPowerShell(MESSAGE_DRAFT_SCRIPT, {
    XIAOXI_MESSAGE_DRAFT: String(message),
    XIAOXI_EXPECTED_CONVERSATION: String(context.expectedConversation || ""),
    XIAOXI_REQUIRE_VISIBLE_SEND_POINT: context.requireVisibleSendPoint === true ? "1" : "",
    XIAOXI_EXPECTED_PID: String(context.pid ?? ""),
    XIAOXI_EXPECTED_HWND: String(context.hWnd ?? "")
  }, { ensure: false });
}

function inputWechatMessageDraftAsync(message, context = {}) {
  if (!String(message ?? "").trim()) return Promise.resolve({ ok: false });
  return runPowerShellAsync(MESSAGE_DRAFT_SCRIPT, {
    XIAOXI_MESSAGE_DRAFT: String(message),
    XIAOXI_EXPECTED_CONVERSATION: String(context.expectedConversation || ""),
    XIAOXI_EXPECTED_PID: String(context.pid ?? ""),
    XIAOXI_EXPECTED_HWND: String(context.hWnd ?? "")
  }, { ensure: false });
}

module.exports = {
  powershellBlockedByAntivirus,
  workerErrorKinds,
  NORMALIZE_WECHAT_WINDOW_SCRIPT,
  WECHAT_MAIN_WINDOW_RULES_SCRIPT,
  WECHAT_MOMENTS_STANDALONE_WINDOW_LAYOUT_MODE,
  WECHAT_RPA_BACKGROUND_MIN_IDLE_MS,
  WECHAT_RPA_WINDOW_LAYOUTS,
  WECHAT_RPA_WINDOW_LAYOUT_MODE,
  focusWechatWindow,
  focusWechatWindowAsync,
  focusExactWechatRpaSurfaceAsync,
  inspectForegroundWechatMainWindow,
  inspectWechatSendPointAsync,
  inspectForegroundWechatRpaSurface,
  inputWechatMessageDraft,
  inputWechatMessageDraftAsync,
  inputWechatSearchQuery,
  isPreparedWechatRpaLayout,
  normalizeWechatMainWindow,
  normalizeWechatMainWindowAsync,
  prepareWechatRpaWindow,
  prepareWechatRpaWindowAsync,
  resolveWechatRpaWindowTarget,
  openWechatSearchResult,
  openWechatSearchResultAsync,
  searchCaptureSha256,
  visionResolution,
  discardSearchCapture,
  searchCapturePath,
  cleanupStaleSearchCaptures,
  runPowerShell,
  runPowerShellAsync,
  verifyWechatCurrentConversation,
  verifyWechatCurrentConversationAsync
};
