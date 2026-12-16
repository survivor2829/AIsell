"use strict";

// Included in the driver's existing Add-Type block. No window captions or executable paths.
const FOREGROUND_CS = String.raw`
public static class XiaoxiSurface {
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint owner);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, System.Text.StringBuilder name, int size);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
  public static uint Owner(IntPtr window) {
    uint owner = 0;
    if (window != IntPtr.Zero) GetWindowThreadProcessId(window, out owner);
    return owner;
  }
  public static IntPtr At(int x, int y) { return WindowFromPoint(new Point { X=x, Y=y }); }
  // A non-activating capture overlay can own the whole surface while the
  // foreground handle still points at WeChat. Ignore a small floating panel.
  public static IntPtr Cover(IntPtr window, uint owner) {
    Rect r;
    if (!GetWindowRect(window, out r) || r.Right <= r.Left || r.Bottom <= r.Top) return IntPtr.Zero;
    int dx = (r.Right - r.Left) / 4, dy = (r.Bottom - r.Top) / 4;
    IntPtr hit = At(r.Left + dx, r.Top + dy);
    uint pid = Owner(hit);
    if (pid == 0 || pid == owner) return IntPtr.Zero;
    return Owner(At(r.Right - dx, r.Bottom - dy)) == pid ? hit : IntPtr.Zero;
  }
  public static bool UnderCursor(int x, int y) {
    Point point;
    return GetCursorPos(out point) && point.X == x && point.Y == y;
  }
  public static bool Inside(IntPtr window, IntPtr main) { return GetAncestor(window, 2) == main; }
  public static string ClassName(IntPtr window) {
    var name = new System.Text.StringBuilder(128);
    return GetClassName(window, name, name.Capacity) > 0 ? name.ToString() : "";
  }
  public static string ProcessName(uint owner) {
    try { using (var p = System.Diagnostics.Process.GetProcessById((int)owner)) return p.ProcessName; }
    catch { return ""; }
  }
}
`;

const FOREGROUND_PS = String.raw`
function Get-XiaoxiForegroundEvidence([long]$expectedOwner, [IntPtr]$front = [XiaoxiSurface]::GetForegroundWindow(), [IntPtr]$coveredBy = [IntPtr]::Zero) {
  $detail = @{}
  foreach ($kind in @("foreground","hit")) {
    $window = if ($kind -eq "foreground") { $front } else { $coveredBy }
    if ($window -eq [IntPtr]::Zero) { continue }
    $ownerId = [XiaoxiSurface]::Owner($window)
    $processName = [XiaoxiSurface]::ProcessName($ownerId)
    $className = [XiaoxiSurface]::ClassName($window)
    if ($ownerId -ne 0) { $detail[$kind+"_external"] = ($ownerId -ne $expectedOwner -and $processName -notin @("Weixin","WeChat")) }
    foreach ($pair in @(@("process",$processName),@("class",$className))) {
      $token = $pair[1]
      if ($token -match '^[a-z0-9][a-z0-9_.:-]{0,63}$' -and $token -notmatch '^\d+$|sk-|ak-|ltai|wxid|ghp_|token|secret|password|\d{7,}|[a-f0-9]{16,}') {
        $detail[$kind+"_"+$pair[0]] = $token
      }
    }
  }
  return $detail
}
`;

// The two contact readers share the same foreground check and replacement policy.
// A hit test also catches overlays which do not activate their own window.
const SEARCH_SURFACE_PS = String.raw`
function Stop-XiaoxiSearchSurface($reason, [IntPtr]$front, [IntPtr]$coveredBy = [IntPtr]::Zero) {
  $detail = Get-XiaoxiForegroundEvidence $expectedPid $front $coveredBy
  $detail.phase = $script:searchInputPhase
  $detail.search_mode = $script:searchMode
  $rule = if ($reason -eq "wechat_target_changed") { "wx1-r035" }
    elseif ($script:searchInputPhase -eq "search_quiet_check") { "wx1-r038" }
    else { "wx1-r034" }
  @{ ok=$false; stage="open"; reason=$reason; rule_id=$rule; send_attempted=$false; safety_diagnostics=$detail } | ConvertTo-Json -Compress -Depth 4
  exit
}
function Assert-XiaoxiSearchSurface([int]$x = 0, [int]$y = 0, [switch]$AtPoint, [switch]$Cursor, [switch]$MainOnly, [switch]$OwnedPopup) {
  Assert-XiaoxiPreparationActive
  $front = [XiaoxiSurface]::GetForegroundWindow()
  if (-not $expectedPid -or -not $expectedHwnd -or (-not $OwnedPopup -and $front.ToInt64() -ne [long]$expectedHwnd) -or [XiaoxiSurface]::Owner($front) -ne [long]$expectedPid) {
    Stop-XiaoxiSearchSurface "wechat_window_not_foreground" $front
  }
  $cover = [XiaoxiSurface]::Cover($front,[uint32]$expectedPid)
  if ($cover -ne [IntPtr]::Zero) { Stop-XiaoxiSearchSurface "wechat_target_changed" $front $cover }
  if ($AtPoint) {
    $target = [XiaoxiSurface]::At($x,$y)
    if ([XiaoxiSurface]::Owner($target) -ne [long]$expectedPid -or ($MainOnly -and -not [XiaoxiSurface]::Inside($target,$front)) -or
        ($Cursor -and -not [XiaoxiSurface]::UnderCursor($x,$y))) {
      Stop-XiaoxiSearchSurface "wechat_target_changed" $front $target
    }
  }
}
`;

const SEARCH_EDIT_PS = String.raw`
function Find-XiaoxiSearchBox($main) {
  if ($null -eq $main) { return }
  $edit = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Edit)
  $matchesFound = @($main.FindAll([System.Windows.Automation.TreeScope]::Descendants,$edit) | Where-Object {
    $_.Current.Name -in @("搜索","Search") -and -not $_.Current.IsOffscreen -and $_.Current.ProcessId -eq [long]$expectedPid
  })
  if ($matchesFound.Count -gt 1) { Stop-XiaoxiSearchEdit }
  if ($matchesFound.Count -eq 1) { return $matchesFound[0] }
}
function Stop-XiaoxiSearchEdit {
  Assert-XiaoxiSearchSurface
  @{ ok=$false; reason="wechat_search_input_failed"; stage="open"; send_attempted=$false; safety_diagnostics=@{phase=$script:searchInputPhase;search_mode=$script:searchMode} } | ConvertTo-Json -Compress -Depth 4
  exit
}
function Assert-XiaoxiEditFocus($box) {
  if (-not $box.Current.HasKeyboardFocus -or $box.Current.ProcessId -ne [long]$expectedPid -or $box.Current.IsOffscreen) { Stop-XiaoxiSearchEdit }
  $rect = $box.Current.BoundingRectangle
  Assert-XiaoxiSearchSurface ([int]($rect.X+$rect.Width/2)) ([int]($rect.Y+$rect.Height/2)) -AtPoint -MainOnly
}
function Set-XiaoxiSearchText($box, [string]$query, [scriptblock]$unicode) {
  $script:searchInputPhase = "search_query_input"
  if (-not $query -or $query.Length -gt 500 -or $query -match '[\r\n]') { Stop-XiaoxiSearchEdit }
  $value = $null
  if ($box.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$value) -and -not $value.Current.IsReadOnly) {
    $script:searchMode = "uia_value"
    Assert-XiaoxiEditFocus $box
    $value.SetValue($query)
    Assert-XiaoxiSearchSurface
    if (-not [string]::Equals($value.Current.Value, $query, [StringComparison]::Ordinal)) { Stop-XiaoxiSearchEdit }
  } else {
    # Select only this edit's document. Never select the chat draft with Ctrl+A.
    $script:searchMode = "unicode"
    $text = $null
    if (-not $box.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern,[ref]$text)) { Stop-XiaoxiSearchEdit }
    Assert-XiaoxiEditFocus $box
    $text.DocumentRange.Select()
    Assert-XiaoxiEditFocus $box
    & $unicode
    # Input delivery can lag behind SendInput. Never accept a stale or appended query.
    for ($poll=0; $poll -lt 8; $poll++) {
      Assert-XiaoxiSearchSurface
      $actual = $text.DocumentRange.GetText(512).TrimEnd([char]13,[char]10)
      if ([string]::Equals($actual, $query, [StringComparison]::Ordinal)) { break }
      if ($poll -eq 7) { Stop-XiaoxiSearchEdit }
      Start-Sleep -Milliseconds 40
    }
  }
  Assert-XiaoxiSearchSurface
}
`;

module.exports = { FOREGROUND_CS, FOREGROUND_PS, SEARCH_SURFACE_PS, SEARCH_EDIT_PS };
