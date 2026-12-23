// Windows' own OCR on a bitmap, shared by every step that reads WeChat from the screen: touch's search (since
// 1.2.x, wechat_window_driver.cjs) and deleting friends on a WeChat that gives no UI Automation tree (1.3.75,
// wechat_delete_contact_visual.cjs). Moved here unchanged from the touch search script so both read the same way.
// Initialize-XiaoxiOcr loads the WinRT types and returns a Chinese engine, or $null when this Windows has none.
// Read-SearchLineOcr asks the desktop app's PP-OCRv4 line reader (when it runs) to read one small band again.
const WECHAT_SCREEN_OCR_POWERSHELL = String.raw`
function Initialize-XiaoxiOcr {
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
  return [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new("zh-Hans-CN"))
}
function Wait-SearchWinRt($operation, [Type]$resultType, [int]$timeoutMs = 1800, $watch = $null, [int]$budgetMs = 0) {
  if ($script:searchAsTaskMethod -eq $null) { throw "windows_runtime_as_task_missing" }
  if ($watch) {
    $timeoutMs = [Math]::Min($timeoutMs, $budgetMs - [int]$watch.ElapsedMilliseconds)
    if ($timeoutMs -le 0) { throw "windows_runtime_task_timeout" }
  }
  $task = $script:searchAsTaskMethod.MakeGenericMethod($resultType).Invoke($null, @($operation))
  if (-not $task.Wait($timeoutMs)) { throw "windows_runtime_task_timeout" }
  return $task.Result
}
function Read-SearchOcrBitmap($bitmap, $engine, $watch = $null, [int]$budgetMs = 0) {
  $memory = $null; $random = $null; $software = $null; $writer = $null
  try {
    $memory = [IO.MemoryStream]::new()
    $bitmap.Save($memory, [System.Drawing.Imaging.ImageFormat]::Png)
    $random = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
    $writer = [Windows.Storage.Streams.DataWriter]::new($random)
    $writer.WriteBytes($memory.ToArray())
    [void](Wait-SearchWinRt ($writer.StoreAsync()) ([uint32]) 1800 $watch $budgetMs)
    [void](Wait-SearchWinRt ($writer.FlushAsync()) ([bool]) 1800 $watch $budgetMs)
    [void]$writer.DetachStream(); $writer.Dispose(); $writer = $null; $random.Seek(0)
    $decoder = Wait-SearchWinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($random)) ([Windows.Graphics.Imaging.BitmapDecoder]) 1800 $watch $budgetMs
    $software = Wait-SearchWinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap]) 1800 $watch $budgetMs
    return (Wait-SearchWinRt ($engine.RecognizeAsync($software)) ([Windows.Media.Ocr.OcrResult]) 2200 $watch $budgetMs)
  } finally {
    if ($writer) { $writer.Dispose() }; if ($software) { $software.Dispose() }; if ($random) { $random.Dispose() }; if ($memory) { $memory.Dispose() }
  }
}

function Read-XiaoxiSearchCaptionContrast($bitmap, $engine) {
  $enhanced = $null; $graphics = $null; $attributes = $null
  try {
    $enhanced = [System.Drawing.Bitmap]::new($bitmap.Width, $bitmap.Height)
    $graphics = [System.Drawing.Graphics]::FromImage($enhanced)
    $attributes = [System.Drawing.Imaging.ImageAttributes]::new()
    $matrix = [System.Drawing.Imaging.ColorMatrix]::new([single[][]]@(
      @(.897,.897,.897,0,0), @(1.761,1.761,1.761,0,0), @(.342,.342,.342,0,0), @(0,0,0,1,0), @(-2,-2,-2,0,1)))
    $attributes.SetColorMatrix($matrix)
    $graphics.DrawImage($bitmap, [System.Drawing.Rectangle]::new(0,0,$bitmap.Width,$bitmap.Height),
      0,0,$bitmap.Width,$bitmap.Height,[System.Drawing.GraphicsUnit]::Pixel,$attributes)
    return (Read-SearchOcrBitmap $enhanced $engine)
  } finally {
    foreach ($resource in @($attributes,$graphics,$enhanced)) { if ($resource) { $resource.Dispose() } }
  }
}

# Before the first click, recover an exact text row when the 2x read saw a
# contact heading and the network boundary but no name in between.
function Find-XiaoxiContactNameInSearchCrop($source, $origin, [double]$dpi, $rows, [string]$query, $networkLabels, $engine) {
  if ($dpi -le 0 -or $query.Length -lt 2) { return }
  $fold = { param($text) ([string]$text).Normalize([Text.NormalizationForm]::FormKC) -replace '\s', '' }
  $wanted = & $fold $query
  if ($wanted.Length -lt 2) { return }
  $columns = $dpi / 96.0
  $contactLabels = @('常用','最常使用','联系人','最近联系人','好友','聯絡人','最近聯絡人')
  $otherLabels = @('群聊','聊天记录','公众号','小程序','文件','文件传输','群組','聊天記錄','公眾號','檔案','檔案傳輸')
  # 最常使用 is often read as 常便用/常使用 (field 2026-12-22): the same loose rule as Test-LocalContactSection.
  $isContactLabel = { param($text) $text -in $contactLabels -or $text -match '^.?常.{0,2}用$' }
  $header = $rows | Where-Object {
    $column = ($_.left - $origin.left) / $columns
    $column -ge 24 -and $column -le 60 -and (& $isContactLabel (& $fold $_.text))
  } | Sort-Object top | Select-Object -First 1
  if (-not $header) { return }
  $ends = @(foreach ($row in $rows) {
    $text = & $fold $row.text
    $col = ($row.left - $origin.left) / $columns
    $nextContactHeader = $row.top -ge $header.bottom -and $col -ge 24 -and $col -le 60 -and (& $isContactLabel $text)
    if ($nextContactHeader -or $text -in $otherLabels -or $text.Contains('查找') -or ($networkLabels | Where-Object { $text.Contains([string]$_) })) { [int]$row.top }
  })
  if (-not $ends.Count) { return }
  $bottom = ($ends | Measure-Object -Minimum).Minimum
  $height = $bottom - $origin.top
  if ($bottom -le $header.bottom -or $height -gt $source.Height) { return }
  # Avatar specks (left of the names) and the row's info icon (right edge, read as "G)") are not a read name.
  $between = @($rows | Where-Object { $_.top -ge $header.bottom -and $_.top -lt $bottom -and
    ($_.right - $origin.left) / $columns -gt 74 -and ($_.left - $origin.left) -lt $source.Width - 60 * $columns })
  # Text read there is read again only for one single contact row that is not already the wanted name (5 read as S,
  # 于 as 二); several rows stay as they were read.
  if ($between.Count -and ($bottom - $header.bottom -gt 100 * $columns -or
      @($between | Where-Object { (& $fold $_.text) -ceq $wanted }).Count)) { return }

  $scale = 5
  $maxDimension = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
  if ($source.Width * $scale -gt $maxDimension -or $height * $scale -gt $maxDimension) { return }
  $scaled = $null; $graphics = $null
  try {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $scaled = [System.Drawing.Bitmap]::new($source.Width * $scale, $height * $scale)
    $graphics = [System.Drawing.Graphics]::FromImage($scaled)
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.DrawImage($source, [System.Drawing.Rectangle]::new(0, 0, $scaled.Width, $scaled.Height),
      0, 0, $source.Width, $height, [System.Drawing.GraphicsUnit]::Pixel)
    $ocr = Read-SearchOcrBitmap $scaled $engine $watch 1800
    $matches = @(foreach ($line in $ocr.Lines) {
      if ((& $fold $line.Text) -cne $wanted) { continue }
      $words = @($line.Words)
      if (-not $words.Count) { continue }
      $box = Get-XiaoxiOcrBounds $words
      $left = $origin.left + $box.left / $scale
      $top = $origin.top + $box.top / $scale
      $right = $origin.left + $box.right / $scale
      $lineBottom = $origin.top + $box.bottom / $scale
      if ($top -lt $header.bottom -or $lineBottom -gt $bottom -or $left -le $origin.left + 60 * $columns -or
        $left -gt $origin.left + $source.Width * 0.8 -or $right -gt $origin.left + $source.Width) { continue }
      @{ left = $left; top = $top; right = $right; bottom = $lineBottom
        x = [int](($left + $right) / 2); y = [int](($top + $lineBottom) / 2) }
    })
    if ($matches.Count -eq 1) { return $matches[0] }
    if (($bottom - $header.bottom) -le 120 * $columns) {
      $bandLeft = [int][Math]::Max(0, [Math]::Floor(72 * $columns))
      $bandRight = [int][Math]::Min($source.Width, [Math]::Ceiling($source.Width - 52 * $columns))
      $bandTop = [int][Math]::Max(0, $header.bottom - $origin.top + 4)
      $bandBottom = [int][Math]::Min($source.Height, $bottom - $origin.top - 4)
      if (($bandRight - $bandLeft) -ge 16 -and ($bandBottom - $bandTop) -ge 12) {
        $minGx = $bandRight; $maxGx = $bandLeft; $minGy = $bandBottom; $maxGy = $bandTop; $hasGreen = $false
        for ($py = $bandTop; $py -lt $bandBottom; $py++) {
          for ($px = $bandLeft; $px -lt $bandRight; $px++) {
            $pxc = $source.GetPixel($px, $py)
            if (($pxc.G - $pxc.R) -gt 40 -and ($pxc.G - $pxc.B) -gt 20) {
              $hasGreen = $true
              if ($px -lt $minGx) { $minGx = $px }
              if ($px -gt $maxGx) { $maxGx = $px }
              if ($py -lt $minGy) { $minGy = $py }
              if ($py -gt $maxGy) { $maxGy = $py }
            }
          }
        }
        $cropX = if ($hasGreen) { [int][Math]::Max($bandLeft, $minGx - 10) } else { $bandLeft }
        $cropY = if ($hasGreen) { [int][Math]::Max($bandTop, $minGy - 10) } else { $bandTop }
        $cropR = if ($hasGreen) { [int][Math]::Min($bandRight, $maxGx + 11) } else { $bandRight }
        $cropB = if ($hasGreen) { [int][Math]::Min($bandBottom, $maxGy + 11) } else { $bandBottom }
        $cropW = $cropR - $cropX; $cropH = $cropB - $cropY
        if ($cropW -ge 16 -and $cropH -ge 12) {
          $lineScaled = $null; $lineGraphics = $null
          try {
            $script:lineOcrBudget.Restart(); $script:lineOcrIdErrors = 0
            $lineScaled = [System.Drawing.Bitmap]::new($cropW * 2, $cropH * 2)
            $lineGraphics = [System.Drawing.Graphics]::FromImage($lineScaled)
            $lineGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $lineGraphics.DrawImage($source, [System.Drawing.Rectangle]::new(0, 0, $lineScaled.Width, $lineScaled.Height),
              $cropX, $cropY, $cropW, $cropH, [System.Drawing.GraphicsUnit]::Pixel)
            $reading = Read-SearchLineOcr $lineScaled 0 0 $lineScaled.Width $lineScaled.Height
          } finally {
            if ($lineGraphics) { $lineGraphics.Dispose() }
            if ($lineScaled) { $lineScaled.Dispose() }
          }
          if ($reading -and [double]$reading.score -ge 0.8 -and (& $fold ([string]$reading.text)) -ceq $wanted) {
            return @{
              left = $origin.left + $cropX; top = $origin.top + $cropY
              right = $origin.left + $cropX + $cropW; bottom = $origin.top + $cropY + $cropH
              x = [int]($origin.left + $cropX + $cropW / 2); y = [int]($origin.top + $cropY + $cropH / 2)
            }
          }
        }
      }
    }
  } catch {
    # A failed optional read cannot authorize a click.
  } finally {
    if ($graphics) { $graphics.Dispose() }
    if ($scaled) { $scaled.Dispose() }
  }
}
# The "微信号：…" caption read again by the chat-title reader (PP-OCRv4, served by the desktop
# app). Windows' OCR misread this small gray caption on 100% screens (a letter as "×", a dot
# inside 微信号): on the development machine (2026-11-20) two of six real contacts were then
# "not found"; the reader read all six exactly. Without the reader, or with a doubtful reading,
# Windows' reading stays. The reader may only cost accuracy, never the search: 1.5 s per caption,
# 3 s for all of them, and no more calls after one failed.
$script:lineOcrIdRows = 0; $script:lineOcrIdReplaced = 0; $script:lineOcrIdErrors = 0; $script:lineOcrIdError = ""
# Counted from the first reading, not from the start of the script: typing the query, waiting for the rows and Windows'
# own reading take about 3 s, so on customer computers the reader was never asked (1.4.33-1.4.35, 2026-12-22).
$script:lineOcrBudget = [Diagnostics.Stopwatch]::new()
function Read-SearchLineOcr($source, [int]$x, [int]$y, [int]$width, [int]$height) {
  $lineOcrUrl = [Environment]::GetEnvironmentVariable("XIAOXI_LINE_OCR_URL")
  $lineOcrToken = [Environment]::GetEnvironmentVariable("XIAOXI_LINE_OCR_TOKEN")
  if ($width -lt 8 -or $height -lt 6) { return $null }
  # Why no reading was made is kept: a silent skip could not be told from "nothing to read".
  if (-not ($lineOcrUrl -match '^http://127[.]0[.]0[.]1:[0-9]+/read$') -or $lineOcrToken.Length -lt 32) {
    if (-not $script:lineOcrIdError) { $script:lineOcrIdError = 'LineReaderNotRunning' }; return $null
  }
  if ($script:lineOcrIdErrors -gt 0) { return $null }
  if (-not $script:lineOcrBudget.IsRunning) { $script:lineOcrBudget.Start() }
  if ($script:lineOcrBudget.ElapsedMilliseconds -gt 3000) {
    if (-not $script:lineOcrIdError) { $script:lineOcrIdError = 'LineReaderBudgetUsed' }; return $null
  }
  $band = $null; $pngStream = $null
  try {
    $band = $source.Clone([System.Drawing.Rectangle]::new($x, $y, $width, $height), $source.PixelFormat)
    $pngStream = [IO.MemoryStream]::new(); $band.Save($pngStream, [System.Drawing.Imaging.ImageFormat]::Png)
    $request = [System.Net.HttpWebRequest]::Create($lineOcrUrl)
    $request.Method = 'POST'; $request.Timeout = 1500; $request.ReadWriteTimeout = 1500; $request.Proxy = $null
    $request.ContentType = 'image/png'; $request.Headers.Add('X-Xiaoxi-Token', $lineOcrToken)
    $request.ServicePoint.Expect100Continue = $false
    $payload = $pngStream.ToArray(); $request.ContentLength = $payload.Length
    $requestStream = $request.GetRequestStream(); $requestStream.Write($payload, 0, $payload.Length); $requestStream.Close()
    $response = $request.GetResponse()
    try { $reader = [IO.StreamReader]::new($response.GetResponseStream(), [Text.Encoding]::UTF8); return ($reader.ReadToEnd() | ConvertFrom-Json) } finally { $response.Close() }
  } catch { $script:lineOcrIdErrors++; $script:lineOcrIdError = $_.Exception.GetType().Name; return $null } finally { foreach ($resource in @($pngStream, $band)) { if ($null -ne $resource) { $resource.Dispose() } } }
}
# The same band at twice the size. On 19 captions from customer screens (2026-12-22) the reader read 15 IDs right at
# the original size (it drops a doubled letter or an underscore) and all 19 at twice the size.
function Read-SearchLineOcrScaled($source, [int]$x, [int]$y, [int]$width, [int]$height) {
  if ($width -lt 8 -or $height -lt 6) { return $null }
  $scaled = $null; $graphics = $null
  try {
    $scaled = [System.Drawing.Bitmap]::new($width * 2, $height * 2)
    $graphics = [System.Drawing.Graphics]::FromImage($scaled)
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.DrawImage($source, [System.Drawing.Rectangle]::new(0, 0, $scaled.Width, $scaled.Height),
      $x, $y, $width, $height, [System.Drawing.GraphicsUnit]::Pixel)
    return (Read-SearchLineOcr $scaled 0 0 $scaled.Width $scaled.Height)
  } finally { foreach ($resource in @($graphics, $scaled)) { if ($null -ne $resource) { $resource.Dispose() } } }
}
`;

const WECHAT_SEARCH_OCR_ROWS_POWERSHELL = String.raw`
function Test-LocalContactSection($value) {
  $text = [Text.RegularExpressions.Regex]::Replace(([string]$value).Normalize([Text.NormalizationForm]::FormKC), '\s+', '').ToLowerInvariant()
  return $text -match '^.?常.{0,2}用$' -or $text -in @('联系人','最近联系人','好友')
}

# Windows often misses the popup's small gray first caption (联系人/最常使用), and without it neither a name nor an ID row can
# be placed. Reads that one caption again; returns a row only when it is a contact caption.
function Read-XiaoxiFirstSearchCaption($source, $origin, $popup, [double]$dpi) {
  if ($dpi -le 0) { return }
  $unit = $dpi / 96.0
  $x = [int]($popup.left - $origin.left + 28 * $unit); $y = [int]($popup.top - $origin.top + 10 * $unit)
  $width = [int](132 * $unit); $height = [int](28 * $unit)
  if ($x -lt 0 -or $y -lt 0 -or $x + $width -gt $source.Width -or $y + $height -gt $source.Height) { return }
  $reading = Read-SearchLineOcrScaled $source $x $y $width $height
  if (-not $reading -or [double]$reading.score -lt 0.9 -or -not (Test-LocalContactSection $reading.text)) { return }
  $text = ([string]$reading.text).Trim()
  $left = [int]($popup.left + 36 * $unit); $right = [int]($popup.left + 84 * $unit)
  $top = [int]($popup.top + 18 * $unit); $bottom = [int]($popup.top + 32 * $unit)
  return @{ text = $text; words = @(@{ text = $text; left = $left; right = $right }); left = $left; top = $top; right = $right; bottom = $bottom
    x = [int](($left + $right) / 2); y = [int](($top + $bottom) / 2); lineOcr = $true }
}

function Get-XiaoxiOcrBounds($words) {
  return @{
    left = ($words | ForEach-Object { [double]$_.BoundingRect.X } | Measure-Object -Minimum).Minimum
    top = ($words | ForEach-Object { [double]$_.BoundingRect.Y } | Measure-Object -Minimum).Minimum
    right = ($words | ForEach-Object { [double]($_.BoundingRect.X + $_.BoundingRect.Width) } | Measure-Object -Maximum).Maximum
    bottom = ($words | ForEach-Object { [double]($_.BoundingRect.Y + $_.BoundingRect.Height) } | Measure-Object -Maximum).Maximum
  }
}
`;

module.exports = { WECHAT_SCREEN_OCR_POWERSHELL, WECHAT_SEARCH_OCR_ROWS_POWERSHELL };
