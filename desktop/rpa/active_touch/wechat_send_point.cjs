const WECHAT_SEND_BUTTON_OFFSETS = { right: 64, bottom: 42 };

// Both the draft preflight and the final click resolve the same native point.
function sendPointPowerShell(nativeClass) {
  return `
function Get-WechatSendPoint($clickRect, [IntPtr]$hWnd, [uint32]$expectedPid) {
  $dpi = 96
  try {
    $windowDpi = [int][${nativeClass}]::GetDpiForWindow($hWnd)
    if ($windowDpi -gt 0) { $dpi = $windowDpi }
  } catch {}
  $dpiScale = [double]$dpi / 96.0
  $sendRightOffsetDip = ${WECHAT_SEND_BUTTON_OFFSETS.right}
  $sendBottomOffsetDip = ${WECHAT_SEND_BUTTON_OFFSETS.bottom}
  $sendX = [int]($clickRect.Right - [Math]::Round($sendRightOffsetDip * $dpiScale))
  $sendY = [int]($clickRect.Bottom - [Math]::Round($sendBottomOffsetDip * $dpiScale))
  $clickWidth = $clickRect.Right - $clickRect.Left
  $clickHeight = $clickRect.Bottom - $clickRect.Top
  # WeChat's side panel (e.g. 搜一搜, opened by a name search with no exact
  # friend) widens the window, so the send button sits at the chat panel's right
  # edge, not the window's (field 2026-11-07). The panel is a child of this
  # WeChat window drawn by WeChat's embedded browser process (WeChatAppEx).
  # Only then walk left along the send row to where WeChat's own surface
  # begins; anything else keeps the obscured stop below.
  $panelProbe = New-Object ${nativeClass}+POINT
  $panelProbe.X = $sendX
  $panelProbe.Y = $sendY
  $panelWindow = [${nativeClass}]::WindowFromPoint($panelProbe)
  [uint32]$panelPid = 0
  if ($panelWindow -ne [IntPtr]::Zero -and [${nativeClass}]::GetWindowThreadProcessId($panelWindow, [ref]$panelPid) -ne 0 -and
      $panelPid -ne [uint32][int]$expectedPid -and [${nativeClass}]::GetAncestor($panelWindow, 2).ToInt64() -eq $hWnd.ToInt64() -and
      (Get-Process -Id $panelPid -ErrorAction SilentlyContinue).ProcessName -eq "WeChatAppEx") {
    for ($edgeX = $sendX; $edgeX -gt ($clickRect.Left + $clickWidth * 0.40); $edgeX -= 2) {
      $panelProbe.X = $edgeX
      $edgeWindow = [${nativeClass}]::WindowFromPoint($panelProbe)
      [uint32]$edgePid = 0
      if ($edgeWindow -eq [IntPtr]::Zero -or [${nativeClass}]::GetWindowThreadProcessId($edgeWindow, [ref]$edgePid) -eq 0 -or
          [${nativeClass}]::GetAncestor($edgeWindow, 2).ToInt64() -ne $hWnd.ToInt64()) { break }
      if ($edgePid -eq [uint32][int]$expectedPid) {
        $sendX = [int]($edgeX + 1 - [Math]::Round($sendRightOffsetDip * $dpiScale))
        $clickWidth = $edgeX + 1 - $clickRect.Left
        break
      }
    }
  }
  $sendPointValid = $sendX -ge ($clickRect.Left + ($clickWidth * 0.70)) -and $sendX -lt $clickRect.Right -and
    $sendY -ge ($clickRect.Top + ($clickHeight * 0.65)) -and $sendY -lt $clickRect.Bottom
  if (-not $sendPointValid) { return $null }
  $point = New-Object ${nativeClass}+POINT
  $point.X = $sendX
  $point.Y = $sendY
  return $point
}

function Test-WechatSendPointOwner($point, [IntPtr]$hWnd, [uint32]$expectedPid) {
  $hit = [${nativeClass}]::WindowFromPoint($point)
  [uint32]$hitPid = 0
  return $hit -ne [IntPtr]::Zero -and
    [${nativeClass}]::GetWindowThreadProcessId($hit, [ref]$hitPid) -ne 0 -and
    $hitPid -eq $expectedPid -and [${nativeClass}]::GetAncestor($hit, 2) -eq $hWnd
}
`;
}

module.exports = { WECHAT_SEND_BUTTON_OFFSETS, sendPointPowerShell };
