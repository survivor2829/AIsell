const fs = require("node:fs");
const path = require("node:path");
const { WECHAT_SCREEN_OCR_POWERSHELL, WECHAT_SEARCH_OCR_ROWS_POWERSHELL } = require("../rpa/active_touch/wechat_screen_ocr.cjs");
const { firstLocalContactRow, NETWORK_SEARCH_LABELS, searchObservationEvidence } = require("../rpa/active_touch/wechat_search_result_resolver.cjs");

const FN = "firstLocalContactRow";
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const FALLBACKS = new Set(["wechat_id_empty", "wechat_id_invalid_placeholder", "wechat_id_no_result", "wechat_id_near_title_mismatch"]);
const FAILURE_RULES = {
  exact_search_result_not_found: "search-r015",
  search_result_identity_unverified: "search-r022"
};

function matchesDimensions(file, crop) {
  const header = Buffer.alloc(24);
  let fd;
  try {
    fd = fs.openSync(file, "r");
    return fs.readSync(fd, header, 0, header.length, 0) === header.length
      && header.subarray(0, 8).equals(PNG_SIGNATURE)
      && header.readUInt32BE(16) === crop.right - crop.left
      && header.readUInt32BE(20) === crop.bottom - crop.top;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function photoStep(capsule, reason, passport, expected, image) {
  const data = passport?.diagnostics;
  const ocr = data?.ocr_observation;
  if (!data || !ocr || !image || data.rule_id !== FAILURE_RULES[reason]
    || (typeof capsule.details?.rule_id === "string" && capsule.details.rule_id !== data.rule_id)
    || expected?.identity !== "verified_before_click" || data.search_query_type !== "name_fallback"
    || !FALLBACKS.has(data.fallback_reason) || data.capture_source !== "popup"
    || !Number.isFinite(data.popup_dpi) || data.popup_dpi <= 0 || !data.popup_bounds || !ocr.crop_bounds
    || !["left", "top", "right", "bottom"].every(key => Number.isFinite(ocr.crop_bounds[key]) && data.popup_bounds[key] === ocr.crop_bounds[key])
    || !Array.isArray(ocr.ocr_boxes) || !ocr.ocr_boxes.some(box => box?.equals_query === true)
    || !matchesDimensions(image, ocr.crop_bounds)) return null;
  return {
    ts: capsule.createdAt || capsule.lastSeenAt || "", step: "history.search_crop", image: path.basename(image), lossless: true,
    note: {
      fn: FN, cropBounds: ocr.crop_bounds, popupBounds: data.popup_bounds, popupDpi: data.popup_dpi,
      recordedBoxes: ocr.ocr_boxes, result: { selected: false }, relatedFailure: true
    }
  };
}

const HARNESS = `${WECHAT_SCREEN_OCR_POWERSHELL}
${WECHAT_SEARCH_OCR_ROWS_POWERSHELL}
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$networkLabels = @(${NETWORK_SEARCH_LABELS.map(label => JSON.stringify(label)).join(",")})
$request = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($env:XIAOXI_REPLAY_REQUEST, [Text.Encoding]::UTF8))
$engine = Initialize-XiaoxiOcr
if (-not $engine) {
  ConvertTo-Json -InputObject @(foreach ($item in $request) { @{ step = $item.step; ok = $true; output = @{ unavailable = 'zh_hans_ocr_unavailable' } } }) -Compress
  return
}

function Read-PhotoRows($bitmap, $origin) {
  $ocr = Read-SearchOcrBitmap $bitmap $engine
  $readings = @(@{ result = $ocr; boundaryOnly = $false })
  # Same optional caption recovery as the live 2x search reader.
  if (-not @($ocr.Lines | Where-Object { Test-LocalContactSection $_.Text }).Count) {
    try {
      $readings += @{ result = (Read-XiaoxiSearchCaptionContrast $bitmap $engine); boundaryOnly = $true }
    } catch {}
  }
  foreach ($reading in $readings) {
    foreach ($line in $reading.result.Lines) {
      $text = ([string]$line.Text).Normalize([Text.NormalizationForm]::FormKC).Trim()
      if (-not $text -or ($reading.boundaryOnly -and -not (Test-LocalContactSection $text) -and
        ($text -replace '\\s', '') -notin @('群聊','聊天记录','公众号','小程序','文件','文件传输'))) { continue }
      $words = @($line.Words)
      if (-not $words.Count) { continue }
      $box = Get-XiaoxiOcrBounds $words
      @{
        text = $text
        words = @($words | ForEach-Object { @{ text = [string]$_.Text
          left = [int]($origin.left + $_.BoundingRect.X / 2)
          right = [int]($origin.left + ($_.BoundingRect.X + $_.BoundingRect.Width) / 2) } })
        left = [int]($origin.left + $box.left / 2)
        top = [int]($origin.top + $box.top / 2)
        right = [int]($origin.left + $box.right / 2)
        bottom = [int]($origin.top + $box.bottom / 2)
        x = [int]($origin.left + ($box.left + $box.right) / 4)
        y = [int]($origin.top + ($box.top + $box.bottom) / 4)
      }
    }
  }
}

$results = @(foreach ($item in $request) {
  $source = $null; $scaled = $null; $graphics = $null
  try {
    $source = [System.Drawing.Bitmap]::new([string]$item.image)
    $scaled = [System.Drawing.Bitmap]::new($source.Width * 2, $source.Height * 2, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [System.Drawing.Graphics]::FromImage($scaled)
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.DrawImage($source, 0, 0, $scaled.Width, $scaled.Height)
    $rows = @(Read-PhotoRows $scaled $item.inputs.cropBounds)
    $anchorTexts = @(foreach ($row in $rows) {
      if (@($item.inputs.recordedBoxes | Where-Object { $_.equals_query -and $_.left -eq $row.left -and
        $_.right -eq $row.right -and $_.top -eq $row.top -and $_.bottom -eq $row.bottom }).Count) { $row.text }
    })
    $anchorTexts = @($anchorTexts | Select-Object -Unique)
    $recovered = $null
    if ($anchorTexts.Count -eq 1) {
      $recovered = Find-XiaoxiContactNameInSearchCrop $source $item.inputs.cropBounds $item.inputs.popupDpi $rows $anchorTexts[0] $networkLabels $engine
    }
    @{ step = $item.step; ok = $true; output = @{ rows = $rows; recoveredNameRow = $recovered } }
  } catch {
    @{ step = $item.step; ok = $false; error = $_.Exception.GetType().Name }
  } finally {
    foreach ($resource in @($graphics, $scaled, $source)) { if ($resource) { $resource.Dispose() } }
  }
})
ConvertTo-Json -InputObject $results -Depth 10 -Compress
`;

function sameBox(recorded, read) {
  return ["left", "top", "right", "bottom", "char_count", "first_class", "last_class", "starts_with_wechat_id",
    "contains_network_lookup", "equals_query"].every(key => recorded[key] === read[key])
    && JSON.stringify(recorded.boundary_distance) === JSON.stringify(read.boundary_distance);
}

function comparePhoto(note, output) {
  if (!Array.isArray(output?.rows)) return { unverifiable: output?.unavailable || "search_crop_reading_unavailable" };
  const rows = output.rows;
  if (rows.length !== note.recordedBoxes.length) return { unverifiable: "search_crop_reading_differs" };
  const anchors = note.recordedBoxes.filter(box => box.equals_query);
  const candidates = [...new Set(rows.filter(row => anchors.some(anchor =>
    ["left", "top", "right", "bottom"].every(key => row[key] === anchor[key]))).map(row => row.text))];
  const observation = {
    visualCandidates: rows, popupBounds: note.popupBounds, popupDpi: note.popupDpi,
    cropBounds: note.cropBounds, captureSource: "popup", ocrOk: true,
    recoveredNameRow: candidates.length === 1 ? output.recoveredNameRow : null
  };
  const identities = candidates.filter(query => {
    const unmatched = searchObservationEvidence(observation, { query, queryType: "name" }).ocr_boxes.slice();
    return note.recordedBoxes.every(box => {
      const hit = unmatched.findIndex(row => sameBox(box, row));
      if (hit < 0) return false;
      unmatched.splice(hit, 1);
      return true;
    });
  });
  if (identities.length !== 1) return { unverifiable: "search_crop_reading_differs" };
  const identity = { query: identities[0] };
  const candidate = firstLocalContactRow(observation, identity);
  const field = { selected: note.result.selected };
  const now = { selected: Boolean(candidate) };
  const recoveredExactName = Boolean(candidate && candidate === observation.recoveredNameRow);
  return { same: field.selected === now.selected, field, now, ...(recoveredExactName ? { recoveredExactName: true } : {}) };
}

module.exports = { FN, HARNESS, comparePhoto, photoStep };
