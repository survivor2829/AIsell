const { WECHAT_SCREEN_PIXELS_POWERSHELL } = require("./wechat_screen_pixels.cjs");
const { WECHAT_RENDER_SURFACE_POWERSHELL } = require("./wechat_render_surface.cjs");
const MOMENTS_VISUAL_READONLY_POWERSHELL = String.raw`
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.DataWriter, Windows.Foundation, ContentType=WindowsRuntime]

Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class Win32WechatMomentsVisualReadOnly {
  // Keep the inner scan in C#: it runs thousands of times per frame.
  public static double[] MeasureAvatar(byte[] bytes, int stride, int width, int height, int left, int top, int size) {
    if (size <= 0 || left < 0 || top < 0 || left + size > width || top + size > height)
      return new double[] { 0, 0 };
    // Beyond the old 52px cap the entire avatar should fit, including pale
    // portraits. Compare with the nearby background and require a clean ring
    // on every side so a clipped media tile cannot stand in for an avatar.
    bool scaled = size > 52;
    int sample = Math.Max(0, top - 4) * stride + Math.Max(0, left - 4) * 4;
    int cutoff = scaled ? Math.Max(218, Math.Min(bytes[sample], Math.Min(bytes[sample + 1], bytes[sample + 2])) - 2) : 218;
    int foreground = 0, total = 0;
    for (int y = top; y < top + size; y += 4) {
      for (int x = left; x < left + size; x += 4) {
        int offset = y * stride + x * 4;
        if (bytes[offset + 2] < cutoff || bytes[offset + 1] < cutoff || bytes[offset] < cutoff) foreground++;
        total++;
      }
    }
    if (total == 0) return new double[] { 0, 0 };
    double foregroundRatio = (double)foreground / total;
    if (scaled ? foregroundRatio < 0.33 : foregroundRatio < 0.16 || foregroundRatio > 0.98) return new double[] { 0, 0 };
    int ring = Math.Max(3, (int)Math.Round(size * 0.1));
    int ringLight = 0, ringTotal = 0;
    int[] sideLight = new int[4], sideTotal = new int[4];
    for (int y = top - ring; y < top + size + ring; y += 4) {
      for (int x = left - ring; x < left + size + ring; x += 4) {
        if (x >= left && x < left + size && y >= top && y < top + size) continue;
        int side = y < top ? 0 : y >= top + size ? 1 : x < left ? 2 : 3;
        sideTotal[side]++;
        if (x >= 0 && y >= 0 && x < width && y < height) {
          int offset = y * stride + x * 4;
          if (bytes[offset + 2] >= cutoff && bytes[offset + 1] >= cutoff && bytes[offset] >= cutoff) {
            ringLight++; sideLight[side]++;
          }
        }
        ringTotal++;
      }
    }
    if (ringTotal == 0) return new double[] { 0, 0 };
    double ringRatio = (double)ringLight / ringTotal;
    bool isolated = true;
    for (int side = 0; side < 4; side++) {
      if (sideTotal[side] == 0 || (double)sideLight[side] / sideTotal[side] < (scaled ? 0.80 : 0.50)) { isolated = false; break; }
    }
    return new double[] { isolated ? 1 : 0, foregroundRatio * 0.68 + ringRatio * 0.32, foregroundRatio, ringRatio };
  }
  private static bool SelectedGreen(byte[] bytes, int offset) {
    int blue = bytes[offset], green = bytes[offset + 1], red = bytes[offset + 2];
    return green >= 105 && green - red >= 30 && green - blue >= 12;
  }
  public static double SelectedGreenRatio(byte[] bytes, int stride, int left, int top, int right, int bottom) {
    int selected = 0, total = 0;
    for (int y = top; y < bottom; y += 2) {
      for (int x = left; x < right; x += 2) {
        if (SelectedGreen(bytes, y * stride + x * 4)) selected++;
        total++;
      }
    }
    return total == 0 ? 0.0 : (double)selected / total;
  }
  // The left rail's glyphs: green, or neutral and unlike the background (r, g, b; r < 0: background unknown).
  private static bool RailGreen(byte[] bytes, int offset) {
    int blue = bytes[offset], green = bytes[offset + 1], red = bytes[offset + 2];
    return green >= 100 && green - red >= 25 && green - blue >= 10;
  }
  private static bool RailActive(byte[] bytes, int offset, int r, int g, int b) {
    if (RailGreen(bytes, offset)) return true;
    int blue = bytes[offset], green = bytes[offset + 1], red = bytes[offset + 2], sum = red + green + blue;
    if (Math.Max(red, Math.Max(green, blue)) - Math.Min(red, Math.Min(green, blue)) > 32 || sum < 84 || sum > 615) return false;
    return r < 0 || Math.Abs(red - r) >= 24 || Math.Abs(green - g) >= 24 || Math.Abs(blue - b) >= 24;
  }
  // Largest 16-level colour bucket: pixels in all, pixels in it, and its red, green and blue sums.
  public static long[] RailBackground(byte[] bytes, int stride, int left, int top, int right, int bottom) {
    var count = new long[4096]; var red = new long[4096]; var green = new long[4096]; var blue = new long[4096];
    long total = 0;
    for (int y = top; y < bottom; y++) {
      for (int x = left; x < right; x++) {
        int offset = y * stride + x * 4;
        int key = (bytes[offset + 2] >> 4) << 8 | (bytes[offset + 1] >> 4) << 4 | bytes[offset] >> 4;
        count[key]++; red[key] += bytes[offset + 2]; green[key] += bytes[offset + 1]; blue[key] += bytes[offset]; total++;
      }
    }
    int best = 0;
    for (int key = 1; key < 4096; key++) if (count[key] > count[best]) best = key;
    return new long[] { total, count[best], red[best], green[best], blue[best] };
  }
  // The number of glyph pixels, then every row that has one.
  public static int[] RailRows(byte[] bytes, int stride, int left, int top, int right, int bottom, int r, int g, int b) {
    var rows = new List<int>(); rows.Add(0);
    for (int y = top; y < bottom; y++) {
      int active = 0;
      for (int x = left; x < right; x++) if (RailActive(bytes, y * stride + x * 4, r, g, b)) active++;
      if (active > 0) { rows[0] += active; rows.Add(y); }
    }
    return rows.ToArray();
  }
  // active, green, min x, min y, max x, max y, then pixels and total of: corners, ring, both diagonals.
  public static int[] RailShape(byte[] bytes, int stride, int width, int height, int left, int top, int right, int bottom, int r, int g, int b) {
    var s = new int[] { 0, 0, int.MaxValue, int.MaxValue, -1, -1, 0, 0, 0, 0, 0, 0, 0, 0 };
    left = Math.Max(0, left); top = Math.Max(0, top); right = Math.Min(width, right); bottom = Math.Min(height, bottom);
    for (int y = top; y < bottom; y++) {
      for (int x = left; x < right; x++) {
        int offset = y * stride + x * 4;
        if (!RailActive(bytes, offset, r, g, b)) continue;
        s[0]++; if (RailGreen(bytes, offset)) s[1]++;
        s[2] = Math.Min(s[2], x); s[3] = Math.Min(s[3], y); s[4] = Math.Max(s[4], x); s[5] = Math.Max(s[5], y);
      }
    }
    if (s[0] == 0) return s;
    double w = s[4] - s[2] + 1, h = s[5] - s[3] + 1;
    double cx = s[2] + (w - 1.0) / 2.0, cy = s[3] + (h - 1.0) / 2.0, hw = Math.Max(1.0, w / 2.0), hh = Math.Max(1.0, h / 2.0);
    for (int y = s[3]; y <= s[5]; y++) {
      for (int x = s[2]; x <= s[4]; x++) {
        double nx = (x - cx) / hw, ny = (y - cy) / hh, d = nx * nx + ny * ny;
        int active = RailActive(bytes, y * stride + x * 4, r, g, b) ? 1 : 0;
        if (d > 1.05) { s[7]++; s[6] += active; }
        if (d >= 0.45 && d <= 1.10) { s[9]++; s[8] += active; }
        if (Math.Abs(nx + ny) < 0.18) { s[11]++; s[10] += active; }
        if (Math.Abs(nx - ny) < 0.18) { s[13]++; s[12] += active; }
      }
    }
    return s;
  }
  public static int[] SelectedGreenRows(byte[] bytes, int stride, int left, int top, int right, int bottom) {
    var rows = new List<int>();
    for (int y = top; y <= bottom; y++) {
      int selected = 0, total = 0;
      for (int x = left; x <= right; x += 4) {
        if (SelectedGreen(bytes, y * stride + x * 4)) selected++;
        total++;
      }
      if (total > 0 && (double)selected / total >= 0.55) rows.Add(y);
    }
    return rows.ToArray();
  }
  public static int[] SelectedGreenColumns(byte[] bytes, int stride, int left, int top, int right, int bottom) {
    var columns = new List<int>();
    for (int x = left; x <= right; x++) {
      int selected = 0, total = 0;
      for (int y = top; y <= bottom; y += 2) {
        if (SelectedGreen(bytes, y * stride + x * 4)) selected++;
        total++;
      }
      if (total > 0 && (double)selected / total >= 0.45) columns.Add(x);
    }
    return columns.ToArray();
  }
  public static double LightRatio(byte[] bytes, int stride, int left, int top, int right, int bottom) {
    int light = 0, total = 0;
    for (int y = top; y < bottom; y += 2) {
      for (int x = left; x < right; x += 2) {
        int offset = y * stride + x * 4;
        if (bytes[offset + 2] >= 218 && bytes[offset + 1] >= 218 && bytes[offset] >= 218) light++;
        total++;
      }
    }
    return total == 0 ? 0.0 : (double)light / total;
  }
  public struct AvatarPeak { public int Left, Top; public double Score; }
  public static AvatarPeak[] AvatarPeaks(byte[] bytes, int stride, int width, int height, int[] columns, int top, int bottom, int size) {
    var peaks = new List<AvatarPeak>();
    foreach (int x in columns) {
      for (int y = top; y <= bottom; y += 4) {
        double[] measure = MeasureAvatar(bytes, stride, width, height, x, y, size);
        if (measure[0] == 1) peaks.Add(new AvatarPeak { Left = x, Top = y, Score = measure[1] });
      }
    }
    return peaks.ToArray();
  }
  public struct MenuComponent { public int Left, Right, Top, Bottom, Width, Height, Count; public double CenterX, CenterY; }
  public static MenuComponent[] MenuComponents(byte[] bytes, int stride, int left, int top, int right, int bottom, double scale) {
    int width = right - left, height = bottom - top;
    // At 200% the 4-DIP dots occupy 8x8 px. Small punctuation and sparse
    // strokes in the same gutter must not become interaction anchors.
    int minDot = Math.Max(3, (int)Math.Floor(3 * scale)), maxDot = Math.Max(7, (int)Math.Ceiling(4.5 * scale));
    var mask = new bool[width * height];
    for (int x = 0; x < width; x++) {
      for (int y = 0; y < height; y++) {
        int offset = (top + y) * stride + (left + x) * 4;
        int blue = bytes[offset], green = bytes[offset + 1], red = bytes[offset + 2];
        int maximum = Math.Max(red, Math.Max(green, blue)), minimum = Math.Min(red, Math.Min(green, blue));
        mask[y * width + x] = maximum <= 205 && maximum - minimum <= 90;
      }
    }
    var components = new List<MenuComponent>();
    var queue = new Queue<int>();
    int[] dx = { -1, 1, 0, 0 }, dy = { 0, 0, -1, 1 };
    for (int seed = 0; seed < mask.Length; seed++) {
      if (!mask[seed]) continue;
      mask[seed] = false;
      queue.Enqueue(seed);
      int minX = seed % width, maxX = minX, minY = seed / width, maxY = minY, count = 0;
      while (queue.Count > 0) {
        int current = queue.Dequeue(), x = current % width, y = current / width;
        minX = Math.Min(minX, x); maxX = Math.Max(maxX, x); minY = Math.Min(minY, y); maxY = Math.Max(maxY, y); count++;
        for (int direction = 0; direction < 4; direction++) {
          int nextX = x + dx[direction], nextY = y + dy[direction];
          if (nextX < 0 || nextY < 0 || nextX >= width || nextY >= height) continue;
          int next = nextY * width + nextX;
          if (mask[next]) { mask[next] = false; queue.Enqueue(next); }
        }
      }
      int componentWidth = maxX - minX + 1, componentHeight = maxY - minY + 1;
      if (componentWidth >= minDot && componentWidth <= maxDot && componentHeight >= minDot && componentHeight <= maxDot
          && Math.Abs(componentWidth - componentHeight) <= 2 && count >= 0.60 * componentWidth * componentHeight) {
        components.Add(new MenuComponent { Left = left + minX, Right = left + maxX, Top = top + minY, Bottom = top + maxY,
          Width = componentWidth, Height = componentHeight, Count = count, CenterX = left + (minX + maxX) / 2.0, CenterY = top + (minY + maxY) / 2.0 });
      }
    }
    return components.ToArray();
  }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
}
"@
[void][Win32WechatMomentsVisualReadOnly]::SetThreadDpiAwarenessContext([IntPtr](-4))
$script:momentsMenuAboveWhitespaceMinimum = 0.66
$script:momentsMenuLeftWhitespaceMinimum = 0.60

function Wait-MomentsWinRt($operation, [Type]$resultType) {
  $method = [System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object { $_.Name -eq "AsTask" -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 } |
    Select-Object -First 1
  if ($method -eq $null) { throw "windows_runtime_as_task_missing" }
  $task = $method.MakeGenericMethod($resultType).Invoke($null, @($operation))
  if (-not $task.Wait(1500)) { throw "windows_runtime_task_timeout" }
  return $task.Result
}

function Get-MomentsVisualRuntimeId([System.Windows.Automation.AutomationElement]$element) {
  try {
    $runtimeId = $element.GetRuntimeId()
    if ($runtimeId -and $runtimeId.Count -gt 0) { return [string]($runtimeId -join ".") }
  } catch {}
  return ""
}

${WECHAT_RENDER_SURFACE_POWERSHELL}

function Test-MomentsVisualViewportOwned($windowRect, [IntPtr]$expectedHWnd, [int]$expectedPid) {
  $width = [double]($windowRect.Right - $windowRect.Left)
  $height = [double]($windowRect.Bottom - $windowRect.Top)
  $windowArea = $width * $height
  if ($width -le 0 -or $height -le 0) { return $false }
  $xRatios = if ($width -ge 700) { @(0.36, 0.58, 0.80) } else { @(0.20, 0.50, 0.80) }
  $yRatios = @(0.18, 0.50, 0.78)
  $ownedCount = 0
  $occludedCount = 0
  $centerDirectlyOwned = $false
  for ($xi = 0; $xi -lt 3; $xi++) {
    for ($yi = 0; $yi -lt 3; $yi++) {
      $point = New-Object Win32WechatMomentsVisualReadOnly+POINT
      $point.X = [int][Math]::Round($windowRect.Left + ($width * $xRatios[$xi]))
      $point.Y = [int][Math]::Round($windowRect.Top + ($height * $yRatios[$yi]))
      $hit = [Win32WechatMomentsVisualReadOnly]::WindowFromPoint($point)
      if ($hit -eq [IntPtr]::Zero) { return $false }
      $hitRoot = [Win32WechatMomentsVisualReadOnly]::GetAncestor($hit, 2)
      [uint32]$hitPid = 0
      [void][Win32WechatMomentsVisualReadOnly]::GetWindowThreadProcessId($hit, [ref]$hitPid)
      $directOwned = ($hitRoot -eq $expectedHWnd) -or ([int]$hitPid -eq $expectedPid)
      $cloaked = 0
      $isCloaked = ($hitRoot -ne [IntPtr]::Zero) -and (-not $directOwned) -and
        ([Win32WechatMomentsVisualReadOnly]::DwmGetWindowAttribute($hitRoot, 14, [ref]$cloaked, 4) -eq 0) -and
        ($cloaked -ne 0)
      if ($xi -eq 1 -and $yi -eq 1) {
        $centerDirectlyOwned = $directOwned
      }
      if ($directOwned -or $isCloaked) {
        $ownedCount += 1
        continue
      }
      if ($xi -eq 1 -and $yi -eq 1) { return $false }
      $occludedCount += 1
      if ($occludedCount -ge 2) { return $false }
      $foreignRect = New-Object Win32WechatMomentsVisualReadOnly+RECT
      $rectTarget = if ($hitRoot -ne [IntPtr]::Zero) { $hitRoot } else { $hit }
      if (-not [Win32WechatMomentsVisualReadOnly]::GetWindowRect($rectTarget, [ref]$foreignRect)) { return $false }
      $foreignWidth = [Math]::Max(0.0, [double]($foreignRect.Right - $foreignRect.Left))
      $foreignHeight = [Math]::Max(0.0, [double]($foreignRect.Bottom - $foreignRect.Top))
      $foreignArea = $foreignWidth * $foreignHeight
      if ($foreignArea -le 0 -or $foreignArea -ge (0.08 * $windowArea)) { return $false }
    }
  }
  if ($ownedCount -eq 9) { return $true }
  return $ownedCount -ge 8 -and $occludedCount -eq 1 -and $centerDirectlyOwned
}

# Flight recorder hooks stay inert where the evidence script is not loaded.
function Test-XiaoxiFlight {
  if ($null -eq $script:XiaoxiFlightOn) {
    $script:XiaoxiFlightOn = [bool]$env:XIAOXI_FLIGHT_DIR -and [bool](Get-Command Save-XiaoxiFlightFrame -ErrorAction SilentlyContinue)
  }
  return $script:XiaoxiFlightOn
}

function Get-MomentsVisualFrame(
  [IntPtr]$hWnd,
  $windowRect,
  [int]$expectedPid,
  [bool]$activate = $false,
  [bool]$requireFullViewportOwnership = $true
) {
  if (-not [Win32WechatMomentsVisualReadOnly]::IsWindowVisible($hWnd) -or [Win32WechatMomentsVisualReadOnly]::IsIconic($hWnd)) {
    return @{ ok = $false; reason = "moments_window_not_found" }
  }
  if ($activate) {
    return @{ ok = $false; reason = "moments_foreground_handoff_not_allowed" }
  }
  $foregroundReady = [Win32WechatMomentsVisualReadOnly]::GetForegroundWindow() -eq $hWnd
  if (-not $foregroundReady) {
    return @{
      ok = $false
      reason = "moments_window_not_foreground"
      expectedHWnd = [int64]$hWnd
      actualForegroundHWnd = [int64][Win32WechatMomentsVisualReadOnly]::GetForegroundWindow()
    }
  }
  if ($requireFullViewportOwnership -and -not (Test-MomentsVisualViewportOwned $windowRect $hWnd $expectedPid)) {
    return @{ ok = $false; reason = "moments_window_obscured" }
  }
  $width = [int]($windowRect.Right - $windowRect.Left)
  $height = [int]($windowRect.Bottom - $windowRect.Top)
  if ($width -lt 300 -or $height -lt 300) { return @{ ok = $false; reason = "moments_window_identity_mismatch" } }
  $bitmap = $null
  $graphics = $null
  try {
    $bitmap = [System.Drawing.Bitmap]::new($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
${WECHAT_SCREEN_PIXELS_POWERSHELL}
    if (-not [XiaoxiScreenPixels]::Copy($bitmap, [int]$windowRect.Left, [int]$windowRect.Top)) { throw "screen_copy_failed" }
  } catch {
    if ($bitmap) { $bitmap.Dispose() }
    return @{ ok = $false; reason = "moments_visual_capture_failed" }
  } finally {
    if ($graphics) { $graphics.Dispose() }
  }
  try {
    $lockRect = [System.Drawing.Rectangle]::new(0, 0, $width, $height)
    $bitmapData = $bitmap.LockBits($lockRect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
      $stride = [Math]::Abs([int]$bitmapData.Stride)
      $bytes = New-Object byte[] ($stride * $height)
      [System.Runtime.InteropServices.Marshal]::Copy($bitmapData.Scan0, $bytes, 0, $bytes.Length)
    } finally {
      $bitmap.UnlockBits($bitmapData)
    }
  } catch {
    $bitmap.Dispose()
    return @{ ok = $false; reason = "moments_visual_capture_failed" }
  }
  $dpiScale = 1.0
  try { $dpiScale = [Win32WechatMomentsVisualReadOnly]::GetDpiForWindow($hWnd) / 96.0 } catch {}
  if (Test-XiaoxiFlight) { Save-XiaoxiFlightFrame 'moments.frame' $bitmap @{ left = [int]$windowRect.Left; top = [int]$windowRect.Top; hwnd = [int64]$hWnd } }
  return @{
    ok = $true
    dpiScale = $dpiScale
    bitmap = $bitmap
    bytes = $bytes
    stride = $stride
    width = $width
    height = $height
    screenLeft = [int]$windowRect.Left
    screenTop = [int]$windowRect.Top
  }
}

function Close-MomentsVisualFrame($frame) {
  try { if ($frame -and $frame.bitmap) { $frame.bitmap.Dispose() } } catch {}
}

function Normalize-MomentsStableContentText([string]$value) {
  if ([string]::IsNullOrWhiteSpace($value)) { return "" }
  $normalized = $value.Normalize([Text.NormalizationForm]::FormKC)
  # Relative-time labels are presentation state, not post identity. Limit the
  # removal to the UI suffix so ordinary body text is not silently discarded.
  $normalized = [Text.RegularExpressions.Regex]::Replace(
    $normalized,
    "(?:刚刚|昨天|[0-9]+\s*(?:秒|分钟|小时|天)前)(?=(?:\s|赞|点赞|取消|取消赞|评论|删除)*$)",
    ""
  )
  return [Text.RegularExpressions.Regex]::Replace($normalized, "\s+", "").Trim()
}

function Get-MomentsBoundedEditDistance([string]$left, [string]$right, [int]$maximumDistance) {
  if ([Math]::Abs($left.Length - $right.Length) -gt $maximumDistance) { return $maximumDistance + 1 }
  $rightLength = $right.Length
  $infinity = $maximumDistance + 1
  $previous = New-Object int[] ($rightLength + 1)
  $initialEnd = [Math]::Min($rightLength, $maximumDistance)
  for ($column = 0; $column -le $initialEnd; $column++) { $previous[$column] = $column }
  if ($initialEnd -lt $rightLength) { $previous[$initialEnd + 1] = $infinity }
  for ($row = 1; $row -le $left.Length; $row++) {
    $current = New-Object int[] ($rightLength + 1)
    $start = [Math]::Max(1, $row - $maximumDistance)
    $end = [Math]::Min($rightLength, $row + $maximumDistance)
    if ($row -le $maximumDistance) { $current[0] = $row } else { $current[0] = $infinity }
    if ($start -gt 1) { $current[$start - 1] = $infinity }
    $rowMinimum = $infinity
    for ($column = $start; $column -le $end; $column++) {
      $substitutionCost = if ($left[$row - 1] -ceq $right[$column - 1]) { 0 } else { 1 }
      $current[$column] = [Math]::Min(
        [Math]::Min($previous[$column] + 1, $current[$column - 1] + 1),
        $previous[$column - 1] + $substitutionCost
      )
      $rowMinimum = [Math]::Min($rowMinimum, $current[$column])
    }
    if ($end -lt $rightLength) { $current[$end + 1] = $infinity }
    if ($rowMinimum -gt $maximumDistance) { return $infinity }
    $previous = $current
  }
  return [int]$previous[$rightLength]
}

function Test-MomentsStableContentSimilarity([string]$first, [string]$second) {
  $left = Normalize-MomentsStableContentText $first
  $right = Normalize-MomentsStableContentText $second
  if (-not $left -or -not $right) { return $false }
  if ($left -ceq $right) { return $true }
  $maximumLength = [Math]::Max($left.Length, $right.Length)
  $minimumLength = [Math]::Min($left.Length, $right.Length)
  if ($minimumLength -lt 16 -or $maximumLength -gt 512) { return $false }
  $allowed = [Math]::Min(3, [Math]::Max(1, [int][Math]::Floor($maximumLength * 0.04)))
  $distance = Get-MomentsBoundedEditDistance $left $right $allowed
  return $distance -le $allowed -and ([double]$distance / [double]$maximumLength) -le 0.07
}

function Test-MomentsStablePostIdentityText(
  [string]$firstIdentity,
  [string]$secondIdentity,
  [string]$firstAnchor,
  [string]$secondAnchor
) {
  if (Test-MomentsStableContentSimilarity $firstIdentity $secondIdentity) { return $true }
  if ([string]::IsNullOrWhiteSpace($firstAnchor) -or [string]::IsNullOrWhiteSpace($secondAnchor)) {
    return $false
  }
  return Test-MomentsStableContentSimilarity $firstAnchor $secondAnchor
}

function Get-MomentsPixel($frame, [int]$x, [int]$y) {
  if ($x -lt 0 -or $y -lt 0 -or $x -ge $frame.width -or $y -ge $frame.height) { return $null }
  $offset = ($y * $frame.stride) + ($x * 4)
  return @{
    b = [int]$frame.bytes[$offset]
    g = [int]$frame.bytes[$offset + 1]
    r = [int]$frame.bytes[$offset + 2]
  }
}

function Test-MomentsDarkNeutralPixel($pixel) {
  if ($pixel -eq $null) { return $false }
  $maximum = [Math]::Max($pixel.r, [Math]::Max($pixel.g, $pixel.b))
  $minimum = [Math]::Min($pixel.r, [Math]::Min($pixel.g, $pixel.b))
  return $minimum -ge 35 -and $maximum -le 180 -and ($maximum - $minimum) -le 55
}

function Get-MomentsPatchLightRatio($frame, [int]$left, [int]$top, [int]$right, [int]$bottom) {
  return [Win32WechatMomentsVisualReadOnly]::LightRatio($frame.bytes, $frame.stride,
    [Math]::Max(0, $left), [Math]::Max(0, $top), [Math]::Min($frame.width, $right), [Math]::Min($frame.height, $bottom))
}

function Get-MomentsVisualFeedScanProfile($viewportBounds, $avatarCandidates = $null, [double]$dpiScale = 1.0) {
  if ($dpiScale -lt 0.75 -or $dpiScale -gt 4.0) { $dpiScale = 1.0 }
  $viewportRight = [double]$viewportBounds.left + [double]$viewportBounds.width
  $avatarSize = [int][Math]::Max(32.0, [Math]::Min([Math]::Max(52.0, 40.0 * $dpiScale), [Math]::Round([double]$viewportBounds.width * 0.09)))
  $anchorCandidates = New-Object System.Collections.Generic.List[double]
  [void]$anchorCandidates.Add([double]$viewportBounds.left + ([double]$viewportBounds.width * 0.055))
  [void]$anchorCandidates.Add(
    [double]$viewportBounds.left + ([double]$viewportBounds.width / 2.0) - ($avatarSize * 5.0)
  )
  foreach ($avatar in @($avatarCandidates)) {
    if ($avatar -ne $null -and [double]$avatar.width -gt 0 -and [double]$avatar.height -gt 0) {
      [void]$anchorCandidates.Add([double]$avatar.left)
    }
  }

  $anchors = New-Object System.Collections.Generic.List[double]
  foreach ($candidate in @($anchorCandidates.ToArray())) {
    $clamped = [Math]::Max(
      [double]$viewportBounds.left,
      [Math]::Min($viewportRight - $avatarSize, [double]$candidate)
    )
    $duplicate = $false
    foreach ($existing in $anchors) {
      if ([Math]::Abs([double]$existing - $clamped) -le 2.0) { $duplicate = $true; break }
    }
    if (-not $duplicate) { [void]$anchors.Add($clamped) }
  }

  $avatarXPositions = New-Object System.Collections.Generic.HashSet[int]
  foreach ($anchor in $anchors) {
    # Centered feeds can put the avatar a full text-column gap left of the
    # estimated anchor. Include that lane instead of scanning only the body.
    for ($offset = -($avatarSize * 2); $offset -le $avatarSize; $offset += 4) {
      $x = [int][Math]::Round([Math]::Max(
        [double]$viewportBounds.left,
        [Math]::Min($viewportRight - $avatarSize, [double]$anchor + $offset)
      ))
      [void]$avatarXPositions.Add($x)
    }
    foreach ($offset in @(-2, 0, 2)) {
      $x = [int][Math]::Round([Math]::Max(
        [double]$viewportBounds.left,
        [Math]::Min($viewportRight - $avatarSize, [double]$anchor + $offset)
      ))
      [void]$avatarXPositions.Add($x)
    }
  }

  $menuBands = New-Object System.Collections.Generic.List[object]
  # Large avatars also occur in narrow standalone windows at Windows scaling.
  # The centred wide feed depends on available column width, not avatar size.
  $expandedLayout = [double]$viewportBounds.width -ge ($avatarSize * 16.0)
  # The avatar size above is an estimate, so a ~800 px integrated
  # Moments pane (WeChat 4.1 with the 发现 column) reads as narrow while its feed is
  # centred. Avatars actually seen well inside the pane prove the centred feed; the
  # locked post's own verified avatar alone is enough when re-finding its menu.
  $seenAvatarOffsets = @(@($avatarCandidates) | Where-Object { $_ -ne $null -and [double]$_.width -gt 0 } |
    ForEach-Object { [double]$_.left - [double]$viewportBounds.left } | Sort-Object)
  if (-not $expandedLayout -and $seenAvatarOffsets.Count -ge 1 -and
    [double]$seenAvatarOffsets[[int][Math]::Floor($seenAvatarOffsets.Count / 2)] -ge ([double]$viewportBounds.width * 0.12)) {
    $expandedLayout = $true
  }
  $rightGutterLeftRatio = $(if ($expandedLayout) { 0.74 } else { 0.86 })
  $rightGutterRightRatio = $(if ($expandedLayout) { 0.84 } else { 0.95 })
  $rightGutterLeft = [Math]::Floor([double]$viewportBounds.left + ([double]$viewportBounds.width * $rightGutterLeftRatio))
  $rightGutterRight = [Math]::Ceiling([double]$viewportBounds.left + ([double]$viewportBounds.width * $rightGutterRightRatio))
  if (($rightGutterRight - $rightGutterLeft) -ge 12.0) {
    [void]$menuBands.Add(@{ left = [double]$rightGutterLeft; right = [double]$rightGutterRight })
  }
  return @{
    avatarSize = $avatarSize
    dpiScale = $dpiScale
    avatarXPositions = @($avatarXPositions | Sort-Object)
    menuBands = @($menuBands.ToArray())
  }
}

function Get-MomentsInteractionWhitespaceEvidence($frame, $menu, [double]$avatarSize, $viewportBounds) {
  $aboveDepth = [Math]::Max(44.0, $avatarSize * 1.1)
  $leftDepth = [Math]::Max(52.0, $avatarSize * 1.2)
  $aboveTop = [int][Math]::Max([double]$viewportBounds.top, [double]$menu.centerY - $aboveDepth)
  $aboveBottom = [int][Math]::Floor([double]$menu.centerY - 14.0)
  $leftEdge = [int][Math]::Max([double]$viewportBounds.left, [double]$menu.centerX - $leftDepth)
  $leftRight = [int][Math]::Floor([double]$menu.centerX - 20.0)
  $aboveRatio = Get-MomentsPatchLightRatio $frame ([int]([double]$menu.centerX - 18.0)) $aboveTop ([int]([double]$menu.centerX + 19.0)) $aboveBottom
  $leftRatio = Get-MomentsPatchLightRatio $frame $leftEdge ([int]([double]$menu.centerY - 12.0)) $leftRight ([int]([double]$menu.centerY + 13.0))
  return @{
    ok = $aboveBottom -gt $aboveTop -and $leftRight -gt $leftEdge -and
      $aboveRatio -ge $script:momentsMenuAboveWhitespaceMinimum -and
      $leftRatio -ge $script:momentsMenuLeftWhitespaceMinimum
    aboveRatio = $aboveRatio
    leftRatio = $leftRatio
  }
}

function Find-MomentsMenuDotsDetailed($frame, $viewportBounds = $null, $avatarCandidates = $null, $localBounds = $null) {
  # The interaction button lives in a dedicated right gutter. We classify the
  # icon by connected components: this WeChat render profile draws the menu
  # as two compact, separated dots on one baseline. Text ellipses use three
  # much smaller components, while a disclosure chevron is one component.
  $frameBounds = @{ left = 0.0; top = 0.0; width = [double]$frame.width; height = [double]$frame.height }
  $scanViewport = $viewportBounds
  if (-not (Test-MomentsVisualBoundsInside $scanViewport $frameBounds)) {
    $scanViewport = $script:momentsVisualViewportBounds
  }
  if (-not (Test-MomentsVisualBoundsInside $scanViewport $frameBounds)) {
    $scanViewport = $frameBounds
  }
  $viewportRight = [double]$scanViewport.left + [double]$scanViewport.width
  $viewportBottom = [double]$scanViewport.top + [double]$scanViewport.height
  $scanProfile = Get-MomentsVisualFeedScanProfile $scanViewport $avatarCandidates $frame.dpiScale
  $scanBands = @($scanProfile.menuBands)
  if ($scanBands.Count -eq 0) {
    if (Test-XiaoxiFlight) { Add-XiaoxiFlightNote 'moments.menu_scan' @{ fn = 'Find-MomentsMenuDotsDetailed'; viewport = $scanViewport; avatars = @($avatarCandidates); localBounds = $localBounds; profile = $scanProfile; menus = @(); result = 'no_scan_band' } }
    return @{
      menus = @()
      diagnostics = @{
        componentCount = 0
        rawCandidateCount = 0
        acceptedCandidateCount = 0
        rejectedWhitespaceCount = 0
        rejectedAvatarLaneCount = 0
      }
    }
  }
  # The gutter constrains the centre of the button. Read whole dots at both
  # edges so the band itself never cuts a valid dot into a text fragment.
  $maxGap = [Math]::Max(8.0, [Math]::Ceiling(4.5 * $scanProfile.dpiScale))
  $maxSpan = [Math]::Max(28.0, 3.0 * $maxGap)
  $padding = [Math]::Ceiling($maxSpan / 2) + 1
  $gutter = $scanBands[0]
  $xStart = [int][Math]::Max([double]$scanViewport.left, $gutter.left - $padding)
  $xEnd = [int][Math]::Min($viewportRight, $gutter.right + $padding)
  if (Test-MomentsVisualBoundsInside $localBounds $scanViewport) {
    $xStart = [int][Math]::Max($xStart, [Math]::Floor([double]$localBounds.left))
    $xEnd = [int][Math]::Min($xEnd, [Math]::Ceiling([double]$localBounds.left + [double]$localBounds.width))
  }
  $gutterWidth = $xEnd - $xStart
  $yStart = [int][Math]::Max(
    [double]$scanViewport.top,
    [double]$scanViewport.top + [Math]::Max(48.0, [Math]::Floor([double]$scanViewport.height * 0.04))
  )
  $yEnd = [int][Math]::Min(
    $viewportBottom - 12.0,
    [double]$scanViewport.top + [Math]::Ceiling([double]$scanViewport.height * 0.99)
  )
  if (Test-MomentsVisualBoundsInside $localBounds $scanViewport) {
    $yStart = [int][Math]::Max($yStart, [Math]::Floor([double]$localBounds.top))
    $yEnd = [int][Math]::Min($yEnd, [Math]::Ceiling([double]$localBounds.top + [double]$localBounds.height))
  }
  $gutterHeight = $yEnd - $yStart
  if ($gutterWidth -lt 12 -or $gutterHeight -lt 12) {
    return @{ menus = @(); diagnostics = @{ componentCount = 0; rawCandidateCount = 0; acceptedCandidateCount = 0; rejectedWhitespaceCount = 0; rejectedAvatarLaneCount = 0 } }
  }
  $components = [Win32WechatMomentsVisualReadOnly]::MenuComponents($frame.bytes, $frame.stride, $xStart, $yStart, $xEnd, $yEnd, $scanProfile.dpiScale)
  $ordered = @($components | Sort-Object { [double]$_.centerY }, { [double]$_.centerX })
  $menus = New-Object System.Collections.Generic.List[object]
  # A dot already in an accepted button belongs to that button. At 200% one 「··」 drew three
  # components, paired as (1,2) and (2,3) with centres 6-7 px apart, just past the 6 px rule below:
  # two menus for one button, so neither proved stable and the post read as changed (dev PC 2026-11-22).
  $usedComponents = New-Object System.Collections.Generic.HashSet[int]
  $rawCandidateCount = 0
  $rejectedWhitespaceCount = 0
  $rejectedAvatarLaneCount = 0
  for ($firstIndex = 0; $firstIndex -lt $ordered.Count; $firstIndex++) {
    for ($secondIndex = $firstIndex + 1; $secondIndex -lt $ordered.Count; $secondIndex++) {
      $first = $ordered[$firstIndex]; $second = $ordered[$secondIndex]
      if ($first.width -lt 4 -or $first.height -lt 3 -or $first.count -lt 10) { break }
      if ($second.width -lt 4 -or $second.height -lt 3 -or $second.count -lt 10) { continue }
      if ([Math]::Abs($first.centerY - $second.centerY) -gt 2.0) {
        if ($second.centerY -gt ($first.centerY + 2.0)) { break }
        continue
      }
      $gapOne = $second.left - $first.right - 1
      if ($gapOne -lt 2 -or $gapOne -gt $maxGap -or
        [Math]::Abs($first.width - $second.width) -gt 2 -or
        [Math]::Abs($first.height - $second.height) -gt 2 -or
        [Math]::Abs($first.count - $second.count) -gt 12) { continue }
      $matched = @($first, $second)
      $centerX = [double](($matched | ForEach-Object { [double]$_.centerX } | Measure-Object -Average).Average)
      if ($centerX -lt $gutter.left -or $centerX -ge $gutter.right) { continue }
      $centerY = [double](($matched | ForEach-Object { [double]$_.centerY } | Measure-Object -Average).Average)
      $span = [double]$matched[-1].right - [double]$matched[0].left + 1
      if ($span -lt 5 -or $span -gt $maxSpan) { continue }
      $lightRatio = Get-MomentsPatchLightRatio $frame ([int]($centerX - 18)) ([int]($centerY - 12)) ([int]($centerX + 19)) ([int]($centerY + 13))
      if ($lightRatio -lt 0.58) { continue }
      $rawCandidateCount += 1
      $candidateMenu = @{ centerX = $centerX; centerY = $centerY; bounds = @{ left = $centerX - 18; top = $centerY - 12; width = 36; height = 24 } }
      $whitespace = Get-MomentsInteractionWhitespaceEvidence $frame $candidateMenu ([double]$scanProfile.avatarSize) $scanViewport
      if (-not $whitespace.ok) { $rejectedWhitespaceCount += 1; continue }
      if (@($avatarCandidates).Count -gt 0) {
        $laneMatches = @($avatarCandidates | Where-Object {
          $horizontalSpan = [double]$candidateMenu.centerX - [double]$_.left
          [double]$_.top -le ([double]$candidateMenu.centerY - ([double]$scanProfile.avatarSize * 1.2)) -and
            $horizontalSpan -ge ([double]$scanProfile.avatarSize * 3.0) -and
            $horizontalSpan -le ([double]$scanViewport.width * 0.95)
        })
        if ($laneMatches.Count -eq 0) { $rejectedAvatarLaneCount += 1; continue }
      }
      $duplicate = $usedComponents.Contains($firstIndex) -or $usedComponents.Contains($secondIndex)
      foreach ($existing in $menus) {
        if ([Math]::Abs($existing.centerX - $centerX) -le 6 -and [Math]::Abs($existing.centerY - $centerY) -le 10) { $duplicate = $true; break }
      }
      if (-not $duplicate) {
        [void]$usedComponents.Add($firstIndex); [void]$usedComponents.Add($secondIndex)
        [void]$menus.Add(@{
          centerX = $centerX
          centerY = $centerY
          bounds = $candidateMenu.bounds
          aboveWhitespaceRatio = [double]$whitespace.aboveRatio
          leftWhitespaceRatio = [double]$whitespace.leftRatio
        })
      }
      break
    }
  }
  $accepted = @($menus.ToArray() | Sort-Object { [double]$_.centerY }, { [double]$_.centerX })
  if ((Test-XiaoxiFlight) -and $frame.bitmap) {
    # The exact frame and inputs: issues:replay reruns this function on them.
    Save-XiaoxiFlightFrame 'moments.menu_scan' $frame.bitmap @{ fn = 'Find-MomentsMenuDotsDetailed'; viewport = $viewportBounds; scanViewport = $scanViewport
      avatars = @($avatarCandidates); localBounds = $localBounds; profile = $scanProfile; menus = $accepted
      counts = @{ components = [int]$components.Count; raw = [int]$rawCandidateCount; whitespace = [int]$rejectedWhitespaceCount; avatarLane = [int]$rejectedAvatarLaneCount } } -Force -Lossless
  }
  return @{
    menus = $accepted
    diagnostics = @{
      componentCount = [int]$components.Count
      rawCandidateCount = [int]$rawCandidateCount
      acceptedCandidateCount = [int]$accepted.Count
      rejectedWhitespaceCount = [int]$rejectedWhitespaceCount
      rejectedAvatarLaneCount = [int]$rejectedAvatarLaneCount
    }
  }
}

function Find-MomentsMenuDots($frame, $viewportBounds = $null, $avatarCandidates = $null) {
  $result = Find-MomentsMenuDotsDetailed $frame $viewportBounds $avatarCandidates $null
  return @($result.menus)
}

function Resolve-MomentsInteractionAnchor(
  $frame,
  $viewportBounds,
  $expectedMenuBounds,
  $expectedAvatarBounds,
  [string]$expectedAvatarHash,
  [double]$tolerance = 12.0
) {
  if (-not (Test-MomentsVisualBoundsInside $expectedMenuBounds $viewportBounds) -or
    ($expectedAvatarBounds -ne $null -and -not (Test-MomentsVisualBoundsInside $expectedAvatarBounds $viewportBounds))) {
    return @{ ok = $false; reason = "moments_visual_target_lock_invalid"; diagnostics = @{ rawCandidateCount = 0; acceptedCandidateCount = 0 } }
  }
  if ($expectedAvatarBounds -ne $null -and $expectedAvatarHash) {
    $avatarHash = Get-MomentsAvatarHash $frame $expectedAvatarBounds
    $avatarHashMatched = [bool]($avatarHash -and [string]$avatarHash -ceq $expectedAvatarHash)
  } else {
    $avatarHash = ""
    $avatarHashMatched = $true
  }
  $localBounds = @{
    left = [Math]::Max([double]$viewportBounds.left, [double]$expectedMenuBounds.left - $tolerance)
    top = [Math]::Max([double]$viewportBounds.top, [double]$expectedMenuBounds.top - $tolerance)
    width = [double]$expectedMenuBounds.width + ($tolerance * 2.0)
    height = [double]$expectedMenuBounds.height + ($tolerance * 2.0)
  }
  $viewportRight = [double]$viewportBounds.left + [double]$viewportBounds.width
  $viewportBottom = [double]$viewportBounds.top + [double]$viewportBounds.height
  $localBounds.width = [Math]::Min([double]$localBounds.width, $viewportRight - [double]$localBounds.left)
  $localBounds.height = [Math]::Min([double]$localBounds.height, $viewportBottom - [double]$localBounds.top)
  $avatars = $(if ($expectedAvatarBounds -ne $null) { @($expectedAvatarBounds) } else { @() })
  $read = Find-MomentsMenuDotsDetailed $frame $viewportBounds $avatars $localBounds
  $matches = @($read.menus | Where-Object {
    [Math]::Abs([double]$_.bounds.left - [double]$expectedMenuBounds.left) -le $tolerance -and
      [Math]::Abs([double]$_.bounds.top - [double]$expectedMenuBounds.top) -le $tolerance -and
      [Math]::Abs([double]$_.bounds.width - [double]$expectedMenuBounds.width) -le 3.0 -and
      [Math]::Abs([double]$_.bounds.height - [double]$expectedMenuBounds.height) -le 3.0
  })
  $diagnostics = @{
    componentCount = [int]$read.diagnostics.componentCount
    rawCandidateCount = [int]$read.diagnostics.rawCandidateCount
    acceptedCandidateCount = [int]$matches.Count
    rejectedWhitespaceCount = [int]$read.diagnostics.rejectedWhitespaceCount
    rejectedAvatarLaneCount = [int]$read.diagnostics.rejectedAvatarLaneCount
    searchBounds = $localBounds
    avatarHashMatched = $avatarHashMatched
  }
  if ($matches.Count -eq 0) { return @{ ok = $false; reason = "moments_menu_not_found"; diagnostics = $diagnostics } }
  if ($matches.Count -ne 1) { return @{ ok = $false; reason = "moments_menu_ambiguous"; diagnostics = $diagnostics } }
  return @{ ok = $true; reason = ""; menu = $matches[0]; avatarHash = $avatarHash; diagnostics = $diagnostics }
}

function Test-MomentsVisualBoundsInside($inner, $outer) {
  if ($inner -eq $null -or $outer -eq $null) { return $false }
  return [double]$inner.width -gt 0 -and [double]$inner.height -gt 0 -and
    [double]$outer.width -gt 0 -and [double]$outer.height -gt 0 -and
    [double]$inner.left -ge [double]$outer.left -and [double]$inner.top -ge [double]$outer.top -and
    ([double]$inner.left + [double]$inner.width) -le ([double]$outer.left + [double]$outer.width) -and
    ([double]$inner.top + [double]$inner.height) -le ([double]$outer.top + [double]$outer.height)
}

function Find-MomentsAvatarForMenu($frame, $menus, [int]$menuIndex, $viewportBounds, $visibleAvatars = $null) {
  $menu = $menus[$menuIndex]
  $profile = Get-MomentsVisualFeedScanProfile $viewportBounds $visibleAvatars $frame.dpiScale
  $size = [int]$profile.avatarSize
  $viewportBottom = [double]$viewportBounds.top + [double]$viewportBounds.height
  $previousMenuY = if ($menuIndex -gt 0) { [double]$menus[$menuIndex - 1].centerY } else { [double]$viewportBounds.top }
  $yStart = [int][Math]::Max([double]$viewportBounds.top, [Math]::Round($previousMenuY + ($size * 0.45)))
  $yEnd = [int][Math]::Min($viewportBottom - $size, [Math]::Floor($menu.centerY - ($size * 1.6)))
  if ($yEnd -lt $yStart) { return @{ ok = $false; reason = "moments_visual_avatar_not_found" } }
  if ($visibleAvatars -ne $null) {
    $avatars = @($visibleAvatars)
  } else {
    $avatars = @(Find-MomentsVisibleAvatars $frame $viewportBounds)
  }
  $candidates = @($avatars | Where-Object {
    [double]$_.top -ge $yStart -and [double]$_.top -le $yEnd -and
      ([double]$_.left + [double]$_.width) -lt ([double]$menu.centerX - ($size * 1.5))
  })
  if ($candidates.Count -eq 0) { return @{ ok = $false; reason = "moments_visual_avatar_not_found" } }
  # Prefer the isolated avatar evidence, not the image/text patch nearest
  # the footer. Distance is only a tie-breaker within the same post interval.
  $ordered = @($candidates | Sort-Object @{ Expression = { [double]$_.score }; Descending = $true }, @{ Expression = {
    [double]$menu.centerY - ([double]$_.top + [double]$_.height)
  }; Descending = $false })
  $best = $ordered[0]
  if ($ordered.Count -gt 1) {
    $bestGap = [double]$menu.centerY - ([double]$best.top + [double]$best.height)
    $nextGap = [double]$menu.centerY - ([double]$ordered[1].top + [double]$ordered[1].height)
    if ([Math]::Abs($bestGap - $nextGap) -le ($size * 0.20) -and
      [Math]::Abs([double]$best.top - [double]$ordered[1].top) -gt ($size * 0.35)) {
      return @{ ok = $false; reason = "moments_visual_avatar_ambiguous" }
    }
  }
  return @{ ok = $true; bounds = @{ left = [double]$best.left; top = [double]$best.top; width = [double]$size; height = [double]$size }; score = $best.score }
}

function Find-MomentsVisibleAvatars($frame, $viewportBounds) {
  $profile = Get-MomentsVisualFeedScanProfile $viewportBounds $null $frame.dpiScale
  $size = [int]$profile.avatarSize
  $viewportBottom = [double]$viewportBounds.top + [double]$viewportBounds.height
  $peaks = [Win32WechatMomentsVisualReadOnly]::AvatarPeaks($frame.bytes, $frame.stride, $frame.width, $frame.height,
    [int[]]$profile.avatarXPositions, [int][Math]::Ceiling([double]$viewportBounds.top), [int][Math]::Floor($viewportBottom - $size), $size)
  $avatars = New-Object System.Collections.Generic.List[object]
  foreach ($peak in @($peaks | Sort-Object @{ Expression = { [double]$_.score }; Descending = $true }, @{ Expression = { [double]$_.top }; Descending = $false })) {
    $duplicate = $false
    foreach ($existing in $avatars) {
      if ([Math]::Abs([double]$existing.left - [double]$peak.left) -le ($size * 0.9) -and
        [Math]::Abs([double]$existing.top - [double]$peak.top) -le ($size * 1.15)) { $duplicate = $true; break }
    }
    if (-not $duplicate) {
      [void]$avatars.Add(@{
        left = [double]$peak.left
        top = [double]$peak.top
        width = [double]$size
        height = [double]$size
        score = [double]$peak.score
      })
    }
  }
  return @($avatars.ToArray() | Sort-Object { [double]$_.top }, { [double]$_.left })
}

function Get-MomentsTightAvatarRect($frame, $rect) {
  # WeChat 4.2 draws ~40 px avatars where detection uses a 52 px estimate on a
  # 4 px scan step, so the detected box drifts a few pixels between frames and
  # its pixel hash changes (2026-11-04: the locked post was never found again
  # after scrolling to its menu). Hash the avatar's own extent instead: the
  # pixels that differ from the feed background around the detected box.
  # When that extent is unclear the detected box is used unchanged.
  $pad = 6
  $left = [int][Math]::Max(0, [Math]::Floor([double]$rect.left) - $pad)
  $top = [int][Math]::Max(0, [Math]::Floor([double]$rect.top) - $pad)
  $right = [int][Math]::Min($frame.width, [Math]::Ceiling([double]$rect.left + [double]$rect.width) + $pad)
  $bottom = [int][Math]::Min($frame.height, [Math]::Ceiling([double]$rect.top + [double]$rect.height) + $pad)
  if (($right - $left) -lt 24 -or ($bottom - $top) -lt 24) { return $rect }
  $corner = ($top * $frame.stride) + ($left * 4)
  $bgB = [int]$frame.bytes[$corner]; $bgG = [int]$frame.bytes[$corner + 1]; $bgR = [int]$frame.bytes[$corner + 2]
  $minX = $right; $minY = $bottom; $maxX = -1; $maxY = -1
  for ($y = $top; $y -lt $bottom; $y++) {
    $row = $y * $frame.stride
    for ($x = $left; $x -lt $right; $x++) {
      $i = $row + ($x * 4)
      $difference = [Math]::Abs([int]$frame.bytes[$i] - $bgB) + [Math]::Abs([int]$frame.bytes[$i + 1] - $bgG) + [Math]::Abs([int]$frame.bytes[$i + 2] - $bgR)
      if ($difference -gt 30) {
        if ($x -lt $minX) { $minX = $x }; if ($x -gt $maxX) { $maxX = $x }
        if ($y -lt $minY) { $minY = $y }; if ($y -gt $maxY) { $maxY = $y }
      }
    }
  }
  if ($maxX -lt 0) { return $rect }
  $width = $maxX - $minX + 1; $height = $maxY - $minY + 1
  # Touching the searched border means the extent continues outside it.
  if ($minX -le $left -or $minY -le $top -or $maxX -ge ($right - 1) -or $maxY -ge ($bottom - 1)) { return $rect }
  if ($width -lt 24 -or $height -lt 24 -or [Math]::Abs($width - $height) -gt [Math]::Max(3, $width * 0.15)) { return $rect }
  return @{ left = [double]$minX; top = [double]$minY; width = [double]$width; height = [double]$height }
}

function Get-MomentsAvatarHash($frame, $rect) {
  return Get-MomentsPixelHash $frame (Get-MomentsTightAvatarRect $frame $rect)
}

function Get-MomentsPixelHash($frame, $rect) {
  $left = [int][Math]::Max(0, [Math]::Floor([double]$rect.left))
  $top = [int][Math]::Max(0, [Math]::Floor([double]$rect.top))
  $right = [int][Math]::Min($frame.width, [Math]::Ceiling([double]$rect.left + [double]$rect.width))
  $bottom = [int][Math]::Min($frame.height, [Math]::Ceiling([double]$rect.top + [double]$rect.height))
  if ($right -le $left -or $bottom -le $top) { return "" }
  $rowWidth = ($right - $left) * 4
  $buffer = New-Object byte[] ($rowWidth * ($bottom - $top))
  $destination = 0
  for ($y = $top; $y -lt $bottom; $y++) {
    [Array]::Copy($frame.bytes, ($y * $frame.stride) + ($left * 4), $buffer, $destination, $rowWidth)
    $destination += $rowWidth
  }
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $digest = $sha.ComputeHash($buffer) } finally { $sha.Dispose() }
  return ([BitConverter]::ToString($digest).Replace("-", "").ToLowerInvariant())
}

function Get-MomentsAvatarAnchorHashes($frame, $rect) {
  # Keep exact interior pixels, allowing only a one-pixel detection offset.
  $rect = Get-MomentsTightAvatarRect $frame $rect
  $size = [Math]::Floor([Math]::Min([double]$rect.width, [double]$rect.height)) - 8
  if ($size -lt 24) { return @() }
  $hashes = @()
  for ($dy = -1; $dy -le 1; $dy++) {
    for ($dx = -1; $dx -le 1; $dx++) {
      $crop = @{ left=([Math]::Floor([double]$rect.left)+4+$dx); top=([Math]::Floor([double]$rect.top)+4+$dy); width=$size; height=$size }
      $hashes += Get-MomentsPixelHash $frame $crop
    }
  }
  return @($hashes | Select-Object -Unique)
}

function ConvertTo-MomentsOcrBitmap($frame, $rect) {
  $left = [int][Math]::Max(0, [Math]::Floor([double]$rect.left))
  $top = [int][Math]::Max(0, [Math]::Floor([double]$rect.top))
  $right = [int][Math]::Min($frame.width, [Math]::Ceiling([double]$rect.left + [double]$rect.width))
  $bottom = [int][Math]::Min($frame.height, [Math]::Ceiling([double]$rect.top + [double]$rect.height))
  if ($right -le $left -or $bottom -le $top) { return $null }
  return $frame.bitmap.Clone(
    [System.Drawing.Rectangle]::new($left, $top, $right - $left, $bottom - $top),
    [System.Drawing.Imaging.PixelFormat]::Format32bppArgb
  )
}

function Get-MomentsOcrObservationFromBitmap($crop) {
  $memory = $null
  $random = $null
  $software = $null
  try {
    $memory = [IO.MemoryStream]::new()
    $crop.Save($memory, [System.Drawing.Imaging.ImageFormat]::Png)
    $bytes = $memory.ToArray()
    $random = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
    $writer = [Windows.Storage.Streams.DataWriter]::new($random)
    $writer.WriteBytes($bytes)
    [void](Wait-MomentsWinRt ($writer.StoreAsync()) ([uint32]))
    [void](Wait-MomentsWinRt ($writer.FlushAsync()) ([bool]))
    [void]$writer.DetachStream()
    $writer.Dispose()
    $random.Seek(0)
    $decoder = Wait-MomentsWinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($random)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $software = Wait-MomentsWinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $language = [Windows.Globalization.Language]::new("zh-Hans-CN")
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
    if ($engine -eq $null) { return @{ ok = $false; reason = "moments_visual_ocr_unavailable" } }
    $result = Wait-MomentsWinRt ($engine.RecognizeAsync($software)) ([Windows.Media.Ocr.OcrResult])
    $lines = New-Object System.Collections.Generic.List[object]
    $words = New-Object System.Collections.Generic.List[object]
    foreach ($line in $result.Lines) {
      $lineParts = New-Object System.Collections.Generic.List[string]
      $lineLeft = [double]::PositiveInfinity
      $lineTop = [double]::PositiveInfinity
      $lineRight = [double]::NegativeInfinity
      $lineBottom = [double]::NegativeInfinity
      foreach ($word in $line.Words) {
        $wordText = ([string]$word.Text).Normalize([Text.NormalizationForm]::FormKC).Trim()
        if (-not $wordText) { continue }
        $box = $word.BoundingRect
        [void]$lineParts.Add($wordText)
        $lineLeft = [Math]::Min($lineLeft, [double]$box.X)
        $lineTop = [Math]::Min($lineTop, [double]$box.Y)
        $lineRight = [Math]::Max($lineRight, [double]($box.X + $box.Width))
        $lineBottom = [Math]::Max($lineBottom, [double]($box.Y + $box.Height))
        [void]$words.Add(@{
          text = $wordText
          compact = [Text.RegularExpressions.Regex]::Replace($wordText, "\s+", "")
          bounds = @{ left = [double]$box.X; top = [double]$box.Y; width = [double]$box.Width; height = [double]$box.Height }
        })
      }
      if ($lineParts.Count -eq 0) { continue }
      $lineText = [string]::Join(" ", $lineParts.ToArray())
      $compact = [Text.RegularExpressions.Regex]::Replace($lineText, "\s+", "")
      [void]$lines.Add(@{
        text = $lineText
        compact = $compact
        bounds = @{ left = $lineLeft; top = $lineTop; width = $lineRight - $lineLeft; height = $lineBottom - $lineTop }
      })
    }
    $normalizedText = [string]::Join(" ", @($lines.ToArray() | ForEach-Object { $_.compact }))
    $normalizedText = [Text.RegularExpressions.Regex]::Replace($normalizedText.Normalize([Text.NormalizationForm]::FormKC), "\s+", " ").Trim()
    $layoutRows = @($lines.ToArray() | ForEach-Object {
      @($_.compact, [Math]::Round($_.bounds.left, 1), [Math]::Round($_.bounds.top, 1), [Math]::Round($_.bounds.width, 1), [Math]::Round($_.bounds.height, 1))
    })
    $layoutJson = $(if ($layoutRows.Count -eq 0) { "[]" } else { $layoutRows | ConvertTo-Json -Compress -Depth 4 })
    $layoutBytes = [Text.Encoding]::UTF8.GetBytes($layoutJson)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $layoutDigest = $sha.ComputeHash($layoutBytes) } finally { $sha.Dispose() }
    $layoutHash = [BitConverter]::ToString($layoutDigest).Replace("-", "").ToLowerInvariant()
    return @{ ok = $true; text = $normalizedText; lines = $lines.ToArray(); words = $words.ToArray(); layoutHash = $layoutHash }
  } catch {
    return @{ ok = $false; reason = "moments_visual_ocr_failed"; detail = [string]$_.Exception.Message }
  } finally {
    if ($software) { $software.Dispose() }
    if ($random) { $random.Dispose() }
    if ($memory) { $memory.Dispose() }
  }
}

function Get-MomentsOcrObservation($frame, $rect) {
  $crop = ConvertTo-MomentsOcrBitmap $frame $rect
  if ($crop -eq $null) { return @{ ok = $false; reason = "moments_visual_ocr_region_invalid" } }
  try {
    $observation = Get-MomentsOcrObservationFromBitmap $crop
    if (Test-XiaoxiFlight) {
      Add-XiaoxiFlightNote 'moments.ocr' @{ rect = $rect; ok = [bool]$observation.ok; reason = $observation.reason
        lines = @($observation.lines | Select-Object -First 80 | ForEach-Object { @{ text = $_.compact; bounds = $_.bounds } }) }
    }
    return $observation
  } finally {
    $crop.Dispose()
  }
}

# Calibrating OCR to the PC it runs on. Windows OCR misreads Chinese drawn small: WeChat's 14 dp list text
# at 100% is about 14 px and a contact's name came back with two of three characters wrong (dev PC,
# 2026-11-22), read right at twice the size. It also refuses images larger than MaxImageDimension. So the
# text is resampled to about 28 px from the window's DPI, never past that limit for the whole window, and
# left alone when it is already close. Every reader of the same chat uses the same factor, so a message
# read in one step reads the same in the next.
function Get-MomentsTextOcrFactor([double]$dpiScale, [double]$frameWidth, [double]$frameHeight) {
  $glyph = 14.0 * [Math]::Max(0.5, [Math]::Min(4.0, $dpiScale))
  $factor = [Math]::Max(0.5, [Math]::Min(2.0, 28.0 / $glyph))
  $limit = 2600.0
  try { $limit = [double][Windows.Media.Ocr.OcrEngine]::MaxImageDimension } catch {}
  $longest = [Math]::Max(1.0, [Math]::Max($frameWidth, $frameHeight))
  if ($longest * $factor -gt $limit) { $factor = $limit / $longest }
  if ([Math]::Abs($factor - 1.0) -lt 0.15 -and $longest -le $limit) { $factor = 1.0 }
  return [Math]::Round($factor, 3)
}

function Get-MomentsResampledOcrObservation($frame, $rect, [double]$factor = 1.0) {
  if ([Math]::Abs($factor - 1.0) -lt 0.001) { return Get-MomentsOcrObservation $frame $rect }
  $crop = ConvertTo-MomentsOcrBitmap $frame $rect
  if ($crop -eq $null) { return @{ ok = $false; reason = "moments_visual_ocr_region_invalid" } }
  $scaled = $null
  $graphics = $null
  try {
    $scaledWidth = [Math]::Max(1, [int][Math]::Round($crop.Width * $factor))
    $scaledHeight = [Math]::Max(1, [int][Math]::Round($crop.Height * $factor))
    $scaled = [System.Drawing.Bitmap]::new($scaledWidth, $scaledHeight, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [System.Drawing.Graphics]::FromImage($scaled)
    $graphics.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
    $graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $graphics.DrawImage($crop, [System.Drawing.Rectangle]::new(0, 0, $scaledWidth, $scaledHeight), 0, 0, $crop.Width, $crop.Height, [System.Drawing.GraphicsUnit]::Pixel)
    $graphics.Dispose()
    $graphics = $null
    $ocr = Get-MomentsOcrObservationFromBitmap $scaled
    if (-not $ocr.ok) { return $ocr }
    foreach ($item in @(@($ocr.lines) + @($ocr.words))) {
      if ($item -eq $null) { continue }
      foreach ($name in @("left", "top", "width", "height")) { $item.bounds.$name = [double]$item.bounds.$name / $factor }
    }
    $ocr["ocrFactor"] = $factor
    return $ocr
  } catch {
    return @{ ok = $false; reason = "moments_visual_ocr_failed"; detail = [string]$_.Exception.Message }
  } finally {
    if ($graphics) { $graphics.Dispose() }
    if ($scaled) { $scaled.Dispose() }
    $crop.Dispose()
  }
}

function Get-MomentsDownscaledOcrObservation($frame, $rect, [int]$factor = 1) {
  $safeFactor = [Math]::Max(1, [Math]::Min($factor, 3))
  if ($safeFactor -le 1) { return Get-MomentsOcrObservation $frame $rect }
  $crop = ConvertTo-MomentsOcrBitmap $frame $rect
  if ($crop -eq $null) { return @{ ok = $false; reason = "moments_visual_ocr_region_invalid" } }
  $scaled = $null
  $graphics = $null
  try {
    $scaledWidth = [Math]::Max(1, [int][Math]::Round($crop.Width / [double]$safeFactor))
    $scaledHeight = [Math]::Max(1, [int][Math]::Round($crop.Height / [double]$safeFactor))
    $scaled = [System.Drawing.Bitmap]::new(
      $scaledWidth,
      $scaledHeight,
      [System.Drawing.Imaging.PixelFormat]::Format32bppArgb
    )
    $graphics = [System.Drawing.Graphics]::FromImage($scaled)
    $graphics.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $graphics.DrawImage(
      $crop,
      [System.Drawing.Rectangle]::new(0, 0, $scaledWidth, $scaledHeight),
      0,
      0,
      $crop.Width,
      $crop.Height,
      [System.Drawing.GraphicsUnit]::Pixel
    )
    $ocr = Get-MomentsOcrObservationFromBitmap $scaled
    if (-not $ocr.ok) { return $ocr }
    foreach ($line in @($ocr.lines)) {
      $line.bounds.left = [double]$line.bounds.left * $safeFactor
      $line.bounds.top = [double]$line.bounds.top * $safeFactor
      $line.bounds.width = [double]$line.bounds.width * $safeFactor
      $line.bounds.height = [double]$line.bounds.height * $safeFactor
    }
    foreach ($word in @($ocr.words)) {
      $word.bounds.left = [double]$word.bounds.left * $safeFactor
      $word.bounds.top = [double]$word.bounds.top * $safeFactor
      $word.bounds.width = [double]$word.bounds.width * $safeFactor
      $word.bounds.height = [double]$word.bounds.height * $safeFactor
    }
    $ocr["downscaleFactor"] = $safeFactor
    return $ocr
  } finally {
    if ($graphics) { $graphics.Dispose() }
    if ($scaled) { $scaled.Dispose() }
    $crop.Dispose()
  }
}

function Get-MomentsScaledOcrObservation($frame, $rect, [int]$scale = 3) {
  $crop = ConvertTo-MomentsOcrBitmap $frame $rect
  if ($crop -eq $null) { return @{ ok = $false; reason = "moments_visual_ocr_region_invalid" } }
  $scaled = $null
  $graphics = $null
  try {
    $safeScale = [Math]::Max(2, [Math]::Min($scale, 4))
    $scaled = [System.Drawing.Bitmap]::new(
      $crop.Width * $safeScale,
      $crop.Height * $safeScale,
      [System.Drawing.Imaging.PixelFormat]::Format32bppArgb
    )
    $graphics = [System.Drawing.Graphics]::FromImage($scaled)
    $graphics.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
    $graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $graphics.DrawImage(
      $crop,
      [System.Drawing.Rectangle]::new(0, 0, $scaled.Width, $scaled.Height),
      0,
      0,
      $crop.Width,
      $crop.Height,
      [System.Drawing.GraphicsUnit]::Pixel
    )
    $graphics.Dispose()
    $graphics = $null
    $observation = Get-MomentsOcrObservationFromBitmap $scaled
    if (-not $observation.ok) { return $observation }
    foreach ($line in @($observation.lines)) {
      if ($line -eq $null) { continue }
      foreach ($name in @("left", "top", "width", "height")) {
        $line.bounds.$name = [double]$line.bounds.$name / $safeScale
      }
    }
    foreach ($word in @($observation.words)) {
      if ($word -eq $null) { continue }
      foreach ($name in @("left", "top", "width", "height")) {
        $word.bounds.$name = [double]$word.bounds.$name / $safeScale
      }
    }
    return $observation
  } catch {
    return @{ ok = $false; reason = "moments_visual_ocr_failed"; detail = [string]$_.Exception.Message }
  } finally {
    if ($graphics) { $graphics.Dispose() }
    if ($scaled) { $scaled.Dispose() }
    $crop.Dispose()
  }
}

function Get-MomentsHighContrastOcrObservation($frame, $rect, [int]$scale = 4, [bool]$lightBackground = $false) {
  $crop = ConvertTo-MomentsOcrBitmap $frame $rect
  if ($crop -eq $null) { return @{ ok = $false; reason = "moments_visual_ocr_region_invalid" } }
  $binary = $null
  $scaled = $null
  $graphics = $null
  try {
    $safeScale = [Math]::Max(2, [Math]::Min($scale, 5))
    $padding = 16
    $binary = [System.Drawing.Bitmap]::new($crop.Width, $crop.Height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    for ($y = 0; $y -lt $crop.Height; $y++) {
      for ($x = 0; $x -lt $crop.Width; $x++) {
        $color = $crop.GetPixel($x, $y)
        $maximum = [Math]::Max([int]$color.R, [Math]::Max([int]$color.G, [int]$color.B))
        $minimum = [Math]::Min([int]$color.R, [Math]::Min([int]$color.G, [int]$color.B))
        $isLightNeutral = $minimum -ge $(if ($lightBackground) { 128 } else { 138 }) -and ($maximum - $minimum) -le 72
        if ($lightBackground) { $isLightNeutral = -not $isLightNeutral }
        $binary.SetPixel($x, $y, $(if ($isLightNeutral) { [System.Drawing.Color]::Black } else { [System.Drawing.Color]::White }))
      }
    }
    $scaled = [System.Drawing.Bitmap]::new(
      ($crop.Width * $safeScale) + ($padding * 2),
      ($crop.Height * $safeScale) + ($padding * 2),
      [System.Drawing.Imaging.PixelFormat]::Format32bppArgb
    )
    $graphics = [System.Drawing.Graphics]::FromImage($scaled)
    $graphics.Clear([System.Drawing.Color]::White)
    $graphics.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
    $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
    $graphics.DrawImage(
      $binary,
      [System.Drawing.Rectangle]::new($padding, $padding, $crop.Width * $safeScale, $crop.Height * $safeScale),
      0,
      0,
      $crop.Width,
      $crop.Height,
      [System.Drawing.GraphicsUnit]::Pixel
    )
    $graphics.Dispose()
    $graphics = $null
    $observation = Get-MomentsOcrObservationFromBitmap $scaled
    if (-not $observation.ok) { return $observation }
    foreach ($line in @($observation.lines)) {
      if ($line -eq $null) { continue }
      $line.bounds.left = ([double]$line.bounds.left - $padding) / $safeScale
      $line.bounds.top = ([double]$line.bounds.top - $padding) / $safeScale
      $line.bounds.width = [double]$line.bounds.width / $safeScale
      $line.bounds.height = [double]$line.bounds.height / $safeScale
    }
    foreach ($word in @($observation.words)) {
      if ($word -eq $null) { continue }
      $word.bounds.left = ([double]$word.bounds.left - $padding) / $safeScale
      $word.bounds.top = ([double]$word.bounds.top - $padding) / $safeScale
      $word.bounds.width = [double]$word.bounds.width / $safeScale
      $word.bounds.height = [double]$word.bounds.height / $safeScale
    }
    return $observation
  } catch {
    return @{ ok = $false; reason = "moments_visual_ocr_failed"; detail = [string]$_.Exception.Message }
  } finally {
    if ($graphics) { $graphics.Dispose() }
    if ($scaled) { $scaled.Dispose() }
    if ($binary) { $binary.Dispose() }
    $crop.Dispose()
  }
}

function Get-MomentsPostIdentityText($ocr, $postRect, $menuBounds) {
  # Keep the post's own rows through the menu row. Likes and comments render
  # below that row, so they remain part of the full snapshot but not identity.
  $menuRowBottom = [double]$menuBounds.top + [double]$menuBounds.height - [double]$postRect.top
  $identityLines = @($ocr.lines | Where-Object {
    $lineCenterY = [double]$_.bounds.top + ([double]$_.bounds.height / 2.0)
    $lineCenterY -le $menuRowBottom
  } | Sort-Object { [double]$_.bounds.top }, { [double]$_.bounds.left })
  $identityText = [string]::Join(" ", @($identityLines | ForEach-Object { [string]$_.compact }))
  return [Text.RegularExpressions.Regex]::Replace(
    $identityText.Normalize([Text.NormalizationForm]::FormKC),
    "\\s+",
    " "
  ).Trim()
}

function Get-MomentsPostStableAnchorText($ocr, $postRect, $avatarBounds) {
  # Author and fixed body lines render beside the avatar. A playing video or
  # photo is below this band, so its changing OCR must not veto a same-post
  # relock. Require at least two lines; author-only posts keep the strong path.
  $avatarRowTop = [double]$avatarBounds.top - [double]$postRect.top
  $avatarRowBottom = $avatarRowTop + [double]$avatarBounds.height
  $anchorLines = @($ocr.lines | Where-Object {
    $lineCenterY = [double]$_.bounds.top + ([double]$_.bounds.height / 2.0)
    $lineCenterY -ge $avatarRowTop -and $lineCenterY -le $avatarRowBottom
  } | Sort-Object { [double]$_.bounds.top }, { [double]$_.bounds.left })
  if ($anchorLines.Count -lt 2) { return "" }
  $anchorText = [string]::Join(" ", @($anchorLines | ForEach-Object { [string]$_.compact }))
  $normalized = [Text.RegularExpressions.Regex]::Replace(
    $anchorText.Normalize([Text.NormalizationForm]::FormKC),
    "\\s+",
    " "
  ).Trim()
  if ($normalized.Length -lt 16) { return "" }
  return $normalized
}

function Get-MomentsPostContentText($ocr, $postRect, $avatarBounds, $menuBounds = $null) {
  $bodyTop = [double]$avatarBounds.top + ([double]$avatarBounds.height / 2.0) - [double]$postRect.top
  $bodyBottom = if ($menuBounds) { [double]$menuBounds.top - [double]$postRect.top } else { [double]$postRect.height }
  if (-not $menuBounds) {
    $footer = @($ocr.lines | Where-Object {
      ([string]$_.compact -match '^(刚刚|昨天|前天|今天|\d+(分钟|小时|天)前|\d{1,2}月\d{1,2}日)') -and
      [double]$_.bounds.top -gt $bodyTop
    } | Sort-Object { [double]$_.bounds.top } | Select-Object -First 1)
    if ($footer.Count -gt 0) { $bodyBottom = [double]$footer[0].bounds.top }
  }
  $lines = @($ocr.lines | Where-Object {
    $centerY = [double]$_.bounds.top + ([double]$_.bounds.height / 2.0)
    $centerY -gt $bodyTop -and $centerY -lt $bodyBottom -and [string]$_.compact -notmatch '^(全文|收起)$'
  } | Sort-Object { [double]$_.bounds.top }, { [double]$_.bounds.left })
  return [string]::Join([Environment]::NewLine, @($lines | ForEach-Object { [string]$_.compact }))
}

function Get-MomentsVisualPostCandidates($frame, $viewportBounds, [bool]$includeText = $true, $previousRead = $null) {
  $frameBounds = @{ left = 0.0; top = 0.0; width = [double]$frame.width; height = [double]$frame.height }
  if (-not (Test-MomentsVisualBoundsInside $viewportBounds $frameBounds)) {
    return @{ menus = @(); posts = @(); interactionPosts = @(); postBoundaries = @(); visibleAvatars = @() }
  }
  $viewportHash = Get-MomentsPixelHash $frame $viewportBounds
  $sameViewport = $previousRead -ne $null -and $viewportHash -and
    [string]$previousRead.viewportHash -ceq $viewportHash
  foreach ($coordinate in @("left", "top", "width", "height")) {
    if ($previousRead -eq $null -or [double]$previousRead.viewportBounds.$coordinate -ne [double]$viewportBounds.$coordinate) { $sameViewport = $false }
  }
  # Reuse only geometry from a byte-identical viewport. Text is still read from
  # the second frame; any pixel or bounds change takes the normal full scan.
  if ($sameViewport) {
    $visibleAvatars = @($previousRead.visibleAvatars)
    $menuRead = @{ menus = @($previousRead.menus); diagnostics = $previousRead.menuDiagnostics }
  } else {
    $visibleAvatars = @(Find-MomentsVisibleAvatars $frame $viewportBounds)
    $menuRead = Find-MomentsMenuDotsDetailed $frame $viewportBounds $visibleAvatars
  }
  $menus = @($menuRead.menus | Where-Object { Test-MomentsVisualBoundsInside $_.bounds $viewportBounds })
  $posts = New-Object System.Collections.Generic.List[object]
  $interactionPosts = New-Object System.Collections.Generic.List[object]
  $postBoundaries = New-Object System.Collections.Generic.List[object]
  for ($index = 0; $index -lt $menus.Count; $index++) {
    $menu = $menus[$index]
    $avatar = Find-MomentsAvatarForMenu $frame $menus $index $viewportBounds $visibleAvatars
    if (-not $avatar.ok -or -not (Test-MomentsVisualBoundsInside $avatar.bounds $viewportBounds)) {
      [void]$postBoundaries.Add(@{
        ok = $false
        menuBounds = $menu.bounds
        reason = $(if ($avatar.reason) { [string]$avatar.reason } else { "moments_visual_avatar_not_found" })
      })
      continue
    }
    $viewportRight = [double]$viewportBounds.left + [double]$viewportBounds.width
    $viewportBottom = [double]$viewportBounds.top + [double]$viewportBounds.height
    $postLeft = [Math]::Max([double]$viewportBounds.left, [double]$avatar.bounds.left - 6.0)
    $postTop = [Math]::Max([double]$viewportBounds.top, [double]$avatar.bounds.top - 6.0)
    [void]$postBoundaries.Add(@{
      ok = $true
      top = $postTop
      menuBounds = $menu.bounds
      avatarBounds = $avatar.bounds
    })
    $postRight = [Math]::Min($viewportRight, [double]$menu.bounds.left + [double]$menu.bounds.width + 5.0)
    $unclippedPostBottom = [double]$menu.bounds.top + [double]$menu.bounds.height + [Math]::Max(48.0, [double]$avatar.bounds.height * 1.35)
    $postBottom = [Math]::Min($viewportBottom, $unclippedPostBottom)
    if ($postRight -le $postLeft -or $postBottom -le $postTop) { continue }
    $postRect = @{ left = $postLeft; top = $postTop; width = $postRight - $postLeft; height = $postBottom - $postTop }
    $menuHash = Get-MomentsPixelHash $frame $menu.bounds
    $tightAvatar = Get-MomentsTightAvatarRect $frame $avatar.bounds
    $avatarHash = Get-MomentsPixelHash $frame $tightAvatar
    if (-not $menuHash -or -not $avatarHash) { continue }
    [void]$interactionPosts.Add(@{
      text = ""
      identityText = ("interaction-anchor:{0}:{1}" -f $avatarHash, $menuHash)
      stableAnchorText = ""
      structureVerified = $true
      interactionOnly = $true
      regionHash = $menuHash
      menuHash = $menuHash
      avatarHash = $avatarHash
      layoutHash = $menuHash
      bounds = $postRect
      menuBounds = $menu.bounds
      avatarBounds = $avatar.bounds
      partialVisible = $unclippedPostBottom -gt $viewportBottom
    })
    if (-not $includeText) { continue }
    $ocr = Get-MomentsOcrObservation $frame $postRect
    if (-not $ocr.ok -or -not $ocr.text -or $ocr.text.Length -lt 8 -or $ocr.text.Length -gt 2000) { continue }
    $identityText = Get-MomentsPostIdentityText $ocr $postRect $menu.bounds
    $stableAnchorText = Get-MomentsPostStableAnchorText $ocr $postRect $avatar.bounds
    if (-not $identityText -or $identityText.Length -gt 2000) { continue }
    $regionHash = Get-MomentsPixelHash $frame $postRect
    if (-not $regionHash) { continue }
    # The footer can change immediately after a Like. Bind a paused comment
    # to the exact author and body pixels above it, not the mutable OCR row.
    $bodyHeight = [double]$menu.bounds.top - [double]$tightAvatar.top
    $bodyHash = ""
    if ($bodyHeight -ge [double]$tightAvatar.height) {
      $bodyHash = Get-MomentsPixelHash $frame @{
        left = $tightAvatar.left; top = $tightAvatar.top
        width = $postRight - [double]$tightAvatar.left; height = $bodyHeight
      }
    }
    $hasTopRightAdBadge = @($ocr.lines | Where-Object {
      $_.bounds -ne $null -and
      [double]$_.bounds.top -le ([double]$avatar.bounds.height + 18.0) -and
      [double]$_.bounds.left -ge ([double]$postRect.width * 0.58) -and
      [string]$_.text -match '广告'
    }).Count -gt 0
    [void]$posts.Add(@{
      text = [string]$ocr.text
      identityText = [string]$identityText
      stableAnchorText = [string]$stableAnchorText
      isAd = [bool]$hasTopRightAdBadge
      regionHash = $regionHash
      bodyHash = $bodyHash
      avatarHash = $avatarHash
      layoutHash = [string]$ocr.layoutHash
      bounds = $postRect
      menuBounds = $menu.bounds
      avatarBounds = $avatar.bounds
      partialVisible = $unclippedPostBottom -gt $viewportBottom
      ocrLines = $ocr.lines
      contentText = Get-MomentsPostContentText $ocr $postRect $avatar.bounds $menu.bounds
      avatarAnchorHashes = @(Get-MomentsAvatarAnchorHashes $frame $avatar.bounds)
    })
  }
  return @{
    menus = $menus
    viewportHash = $viewportHash
    viewportBounds = $viewportBounds
    geometryReused = [bool]$sameViewport
    posts = @($posts.ToArray() | Sort-Object { $_.bounds.top })
    interactionPosts = @($interactionPosts.ToArray() | Sort-Object { $_.bounds.top })
    menuDiagnostics = $menuRead.diagnostics
    postBoundaries = @($postBoundaries.ToArray() | Sort-Object { [double]$_.menuBounds.top })
    visibleAvatars = $visibleAvatars
  }
}

function Get-MomentsVisualReadingCandidates($frame, $viewportBounds, $visibleAvatars = $null) {
  $frameBounds = @{ left = 0.0; top = 0.0; width = [double]$frame.width; height = [double]$frame.height }
  if (-not (Test-MomentsVisualBoundsInside $viewportBounds $frameBounds)) { return @() }
  if ($visibleAvatars -ne $null) {
    $avatars = @($visibleAvatars)
  } else {
    $avatars = @(Find-MomentsVisibleAvatars $frame $viewportBounds)
  }
  $viewportRight = [double]$viewportBounds.left + [double]$viewportBounds.width
  $viewportBottom = [double]$viewportBounds.top + [double]$viewportBounds.height
  $readingCandidates = New-Object System.Collections.Generic.List[object]
  # All post avatars share the leading column. Blue comment text and image
  # details to its right can pass the coarse square detector, but are not posts.
  if ($avatars.Count -gt 0) {
    $leadingAvatar = @($avatars | Sort-Object { [double]$_.left })[0]
    $avatars = @($avatars | Where-Object {
      [Math]::Abs([double]$_.left - [double]$leadingAvatar.left) -le ([double]$leadingAvatar.width * 0.35)
    })
  }
  for ($index = 0; $index -lt $avatars.Count; $index++) {
    $avatar = $avatars[$index]
    # Author text beside a real avatar is not a second post on the same row.
    $strongerSameRow = @($avatars | Where-Object {
      [Math]::Abs([double]$_.top - [double]$avatar.top) -lt ([double]$avatar.height / 2.0) -and
      [double]$_.score -gt [double]$avatar.score
    })
    if ($strongerSameRow.Count -gt 0) { continue }
    $postLeft = [Math]::Max([double]$viewportBounds.left, [double]$avatar.left - 6.0)
    $postTop = [Math]::Max([double]$viewportBounds.top, [double]$avatar.top - 6.0)
    # Text and thumbnails beside the avatar must not split a reading region.
    $nextTop = $viewportBottom
    foreach ($candidate in $avatars) {
      if ([double]$candidate.top -gt ([double]$avatar.top + [double]$avatar.height) -and
        [Math]::Abs([double]$candidate.left - [double]$avatar.left) -le ([double]$avatar.width * 0.35)) {
        $nextTop = [Math]::Min($nextTop, [double]$candidate.top - 12.0)
      }
    }
    $postRight = [Math]::Min($viewportRight, [double]$viewportBounds.left + ([double]$viewportBounds.width * 0.95))
    $postBottom = [Math]::Min($viewportBottom, $nextTop)
    if ($postRight -le $postLeft -or $postBottom -le ($postTop + [double]$avatar.height)) { continue }
    $postRect = @{ left = $postLeft; top = $postTop; width = $postRight - $postLeft; height = $postBottom - $postTop }
    $ocr = Get-MomentsOcrObservation $frame $postRect
    if (-not $ocr.ok) { continue }
    $stableAnchorText = Get-MomentsPostStableAnchorText $ocr $postRect $avatar
    if (-not $stableAnchorText -or $stableAnchorText.Length -gt 2000) { continue }
    $regionHash = Get-MomentsPixelHash $frame $postRect
    $avatarHash = Get-MomentsAvatarHash $frame $avatar
    if (-not $regionHash -or -not $avatarHash) { continue }
    [void]$readingCandidates.Add(@{
      text = [string]$ocr.text
      identityText = [string]$ocr.text
      contentText = Get-MomentsPostContentText $ocr $postRect $avatar
      stableAnchorText = [string]$stableAnchorText
      structureVerified = $true
      regionHash = [string]$regionHash
      avatarHash = [string]$avatarHash
      layoutHash = [string]$ocr.layoutHash
      bounds = $postRect
      avatarBounds = $avatar
      partialVisible = $true
      bodyOnly = $true
      avatarAnchorHashes = @(Get-MomentsAvatarAnchorHashes $frame $avatar)
    })
  }
  return @($readingCandidates.ToArray() | Sort-Object { [double]$_.bounds.top })
}
`;

module.exports = { MOMENTS_VISUAL_READONLY_POWERSHELL };
