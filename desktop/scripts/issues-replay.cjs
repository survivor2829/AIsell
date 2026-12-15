// Reruns today's recognition code on the exact frames and inputs a failure
// capsule recorded, on this computer. "Same as the field" proves the capsule
// reproduces the failure; after a fix, a changed result proves the fix covers it.
// Usage: npm.cmd run issues:replay -- <capsule id or prefix> [--out <dir>]
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseArgs } = require("node:util");
const { DEFAULT_OUT } = require("./issues-pull.cjs");
const { find, assessCompleteness, REPLAYS: ENGINE_REPLAYS } = require("./issues-show.cjs");
const searchPhoto = require("./issues-wechat-search-photo.cjs");
const { historicalSteps, normalizeWechatFailureReason } = require("./issues-wechat-history.cjs");
const { classifySocialPageProbe } = require("../src/main/social-page-probe.cjs");
const { MOMENTS_VISUAL_READONLY_POWERSHELL } = require("../rpa/active_touch/moments_visual_probe.dev.cjs");
const { WECHAT_HEADER_REPLAY_POWERSHELL } = require("../rpa/active_touch/wechat_header_title.cjs");
const { resolveWechatSearchResultObservation, firstLocalRowFallback } = require("../rpa/active_touch/wechat_search_result_resolver.cjs");

const BOOT = Buffer.from('$ProgressPreference="SilentlyContinue";$raw=[Console]::In.ReadToEnd();$text=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($raw));. ([ScriptBlock]::Create($text))', "utf16le").toString("base64");

function extractDeleteFunction(source, name) {
  const start = source.indexOf(`\nfunction ${name}(`);
  if (start < 0) {
    const bareStart = source.indexOf(`\nfunction ${name} `);
    if (bareStart < 0) throw new Error(`Missing ${name} in wechat_delete_contact_visual.cjs`);
    const lineEnd = source.indexOf("\n", bareStart + 1);
    const end = source.slice(bareStart + 1, lineEnd).trimEnd().endsWith("}") ? lineEnd : source.indexOf("\n}", bareStart + 1) + 2;
    return source.slice(bareStart + 1, end);
  }
  const lineEnd = source.indexOf("\n", start + 1);
  const end = source.slice(start + 1, lineEnd).trimEnd().endsWith("}") ? lineEnd : source.indexOf("\n}", start + 1) + 2;
  return source.slice(start + 1, end);
}

function buildDeletePrelude() {
  const { VISUAL_DELETE_SCRIPT } = require("../rpa/active_touch/wechat_delete_contact_visual.cjs");
  const source = VISUAL_DELETE_SCRIPT.replace(/\r\n/g, "\n");
  const cardLabel = source.match(/\$script:cardLabel = [^\n]*/u)?.[0] || "$script:cardLabel = '^.{0,2}称\\s*[:：.]?'";
  const names = [
    "Fold", "Convert-FlagEmojis", "Core", "Like", "Find-CardLabels", "Test-IsLabel", "Test-Under",
    "Test-Follows", "Test-NameOnCard", "Get-IdTail", "Get-IdShape", "Add-IdTail",
    "Get-CardIdBandRect", "Select-CardWechatId", "Find-Label", "Find-WrappedConfirmQuestion", "Read-Confirm"
  ];
  return [
    ...names.slice(0, 4).map((name) => extractDeleteFunction(source, name)),
    cardLabel,
    "$script:labelSet = @()",
    "$wechatId = ''",
    "$idTail = ''",
    ...names.slice(4).map((name) => extractDeleteFunction(source, name))
  ].join("\n");
}

function pickConfirmSummary(value) {
  return {
    matched: Boolean(value?.matched),
    by: String(value?.by || ""),
    hasButton: Boolean(value?.hasButton),
    hasCancel: Boolean(value?.hasCancel),
    symbolConfirmWindow: Boolean(value?.symbolConfirmWindow),
    wrappedConfirmWindow: Boolean(value?.wrappedConfirmWindow)
  };
}

// Recognition functions a flight step can name, with how to execute and compare them.
const REPLAYERS = {
  [searchPhoto.FN]: { kind: "ps_search_photo", needsImage: true, substep: true, compare: searchPhoto.comparePhoto },
  "Find-MomentsMenuDotsDetailed": {
    kind: "ps_bitmap",
    needsImage: true,
    substep: true,
    call: "$frame.dpiScale = $inputs.profile.dpiScale; Find-MomentsMenuDotsDetailed $frame (ConvertTo-ReplayValue $inputs.viewport) (ConvertTo-ReplayValue $inputs.avatars) (ConvertTo-ReplayValue $inputs.localBounds)",
    compare(recorded, replayed) {
      const centres = list => (list || []).map(menu => [Math.round(Number(menu.centerX)), Math.round(Number(menu.centerY))]).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
      const left = centres(recorded.menus), right = centres(replayed.menus);
      const same = left.length === right.length && left.every(([x, y], index) => Math.abs(x - right[index][0]) <= 1 && Math.abs(y - right[index][1]) <= 1);
      return { same, field: left, now: right };
    }
  },
  "resolveWechatSearchResultObservation": {
    kind: "js",
    needsImage: false,
    hasInputs: (note) => Boolean(note?.observation && note?.identity),
    run(inputs) {
      const strict = resolveWechatSearchResultObservation(inputs.observation || {}, inputs.identity || {});
      const resolution = firstLocalRowFallback(inputs.observation || {}, inputs.identity || {}, strict, String(inputs.fallbackReason || "")) || strict;
      return {
        status: String(resolution.status || ""),
        mode: String(resolution.mode || ""),
        rule_id: String(resolution.rule_id || resolution.diagnostics?.rule_id || ""),
        reason: String(resolution.reason || ""),
        ...(resolution.status === "selected" && resolution.candidate && Number.isFinite(Number(resolution.candidate.x)) && Number.isFinite(Number(resolution.candidate.y))
          ? { candidate: { x: Math.round(Number(resolution.candidate.x)), y: Math.round(Number(resolution.candidate.y)) } }
          : {})
      };
    },
    compare(recorded, replayed) {
      const pick = (value) => ({
        status: String(value?.status || ""),
        mode: String(value?.mode || ""),
        rule_id: String(value?.rule_id || ""),
        reason: String(value?.reason || ""),
        ...(value?.candidate ? { candidate: value.candidate } : {})
      });
      const field = pick(recorded.result);
      const now = pick(replayed);
      const sameDecision = field.status === now.status && field.mode === now.mode && field.rule_id === now.rule_id && field.reason === now.reason;
      const sameCandidate = field.status !== "selected" || (
        Boolean(field.candidate) === Boolean(now.candidate)
        && (!field.candidate || (Math.abs(field.candidate.x - now.candidate.x) <= 2 && Math.abs(field.candidate.y - now.candidate.y) <= 2))
      );
      return { same: sameDecision && sameCandidate, field, now };
    }
  },
  "Test-NameOnCard": {
    kind: "ps_delete",
    needsImage: false,
    substep: true,
    hasInputs: (note) => Array.isArray(note?.ocr_lines) && typeof note?.expectedCore === "string",
    compare(recorded, replayed) {
      const field = { nameShown: Boolean(recorded.result?.nameShown) };
      const now = { nameShown: Boolean(replayed?.nameShown) };
      return { same: field.nameShown === now.nameShown, field, now };
    }
  },
  "Test-WechatHeaderTitle": {
    kind: "ps_header",
    needsImage: false,
    hasInputs: note => typeof note.expectedTitle === "string" && typeof note.allowCutTitle === "boolean"
      && Array.isArray(note.ocr_lines) && typeof note.result?.matched === "boolean",
    compare(recorded, replayed) {
      const field = { matched: recorded.result.matched };
      const now = { matched: Boolean(replayed?.matched) };
      return { same: field.matched === now.matched, field, now };
    }
  },
  "Select-CardWechatId": {
    kind: "ps_delete",
    needsImage: false,
    substep: true,
    hasInputs: (note) => typeof note?.ocrId === "string" && typeof note?.wechatId === "string",
    compare(recorded, replayed) {
      const field = {
        matched: Boolean(recorded?.result?.matched),
        exact: Boolean(recorded?.result?.exact),
        sameShape: Boolean(recorded?.result?.sameShape)
      };
      const now = {
        matched: Boolean(replayed?.matched),
        exact: Boolean(replayed?.exact),
        sameShape: Boolean(replayed?.sameShape)
      };
      const same = field.matched === now.matched && field.exact === now.exact && field.sameShape === now.sameShape;
      return { same, field, now };
    }
  },
  "Read-Confirm": {
    kind: "ps_delete",
    needsImage: false,
    hasInputs: (note) => Array.isArray(note?.ocr_lines) && typeof note?.name === "string",
    compare(recorded, replayed) {
      const field = pickConfirmSummary(recorded.result);
      const now = pickConfirmSummary(replayed);
      const same = Object.keys(field).every((key) => field[key] === now[key]);
      return { same: recorded.comparison === "decision" ? field.matched === now.matched : same, field, now };
    }
  },
  "classifySocialPageProbe": {
    kind: "js",
    needsImage: false,
    hasInputs: (note) => Boolean(note?.probe),
    run(inputs) {
      const out = classifySocialPageProbe(inputs);
      return { cause: String(out?.cause || ""), confidence: String(out?.confidence || "") };
    },
    compare(recorded, replayed) {
      const field = { cause: String(recorded?.result?.cause || "") };
      const now = { cause: String(replayed?.cause || "") };
      return { same: field.cause === now.cause, field, now };
    }
  },
  ...Object.fromEntries(["auto_mix_music_not_audible", "narrated_copy_too_long", "auto_mix_voice_verification_failed"].map((code) => [code, {
    kind: "js",
    needsImage: false,
    hasInputs: (note) => Boolean(note?.details && typeof ENGINE_REPLAYS[code] === "function" && ENGINE_REPLAYS[code](note.details)),
    run(inputs) {
      return ENGINE_REPLAYS[code](inputs.details || {});
    },
    compare(recorded, replayed) {
      const field = { verdict: String(recorded?.result?.verdict || "") };
      const now = replayed && typeof replayed === "object" ? replayed : { verdict: String(replayed?.verdict || "") };
      return { same: field.verdict === String(now.verdict || ""), field, now };
    }
  }]))
};

const HARNESS = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
function ConvertTo-ReplayValue($value) {
  if ($null -eq $value) { return $null }
  if ($value -is [System.Management.Automation.PSCustomObject]) {
    $table = @{}
    foreach ($property in $value.PSObject.Properties) { $table[$property.Name] = ConvertTo-ReplayValue $property.Value }
    return $table
  }
  if ($value -is [System.Collections.IEnumerable] -and $value -isnot [string]) { return ,@($value | ForEach-Object { ConvertTo-ReplayValue $_ }) }
  return $value
}
$request = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($env:XIAOXI_REPLAY_REQUEST, [Text.Encoding]::UTF8))
$results = @(foreach ($item in $request) {
  $bitmap = $null
  $copy = $null
  try {
    $bitmap = [System.Drawing.Bitmap]::new($item.image)
    $copy = $bitmap.Clone([System.Drawing.Rectangle]::new(0, 0, $bitmap.Width, $bitmap.Height), [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $data = $copy.LockBits([System.Drawing.Rectangle]::new(0, 0, $copy.Width, $copy.Height), [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
      $stride = [Math]::Abs([int]$data.Stride); $bytes = New-Object byte[] ($stride * $copy.Height)
      [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $bytes.Length)
    } finally { $copy.UnlockBits($data) }
    $frame = @{ ok = $true; bitmap = $copy; bytes = $bytes; stride = $stride; width = $copy.Width; height = $copy.Height; screenLeft = 0; screenTop = 0 }
    $inputs = $item.inputs
    $output = Invoke-Expression $item.call
    @{ step = $item.step; ok = $true; output = $output }
  } catch {
    @{ step = $item.step; ok = $false; error = $_.Exception.Message }
  } finally {
    if ($copy) { $copy.Dispose() }
    if ($bitmap) { $bitmap.Dispose() }
  }
})
ConvertTo-Json @($results) -Depth 8 -Compress
`;

const DELETE_HARNESS = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
function Get-Popups { @(22) }
function Wait-For($probe, $ms) { & $probe }
function Forced($stage) { $false }
function Ask-Eyes { $null }
function Uncover($h) {}
function Rect($h) { $script:replayRect }
function Read-Lines($left,$top,$width,$height,$scale) {
  if ($scale -eq 2 -and $null -ne $script:replayLines2x) { return $script:replayLines2x }
  return $script:replayLines
}
function Read-ConfirmLineText($line,$rect) {
  if ($null -ne $script:replayShortReads -and $script:replayShortReads.Count -gt 0) {
    $hit = $script:replayShortReads | Where-Object { $_.line -eq [string]$line.text -or (Fold $_.line) -eq (Fold [string]$line.text) } | Select-Object -First 1
    if ($hit) { return $hit.reading }
  }
  return $script:replayShortRead
}
$mainHwnd = 11
$request = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($env:XIAOXI_REPLAY_REQUEST, [Text.Encoding]::UTF8))
$results = @(foreach ($item in $request) {
  try {
    $inputs = $item.inputs
    if ($item.fn -eq "Test-NameOnCard") {
      $lines = @($inputs.ocr_lines | ForEach-Object { [pscustomobject]@{ text = [string]$_.text; left = [double]$_.left; top = [double]$_.top; right = [double]$_.right; bottom = [double]$_.bottom } })
      $shown = [bool](Test-NameOnCard $lines ([string]$inputs.expectedCore))
      @{ step = $item.step; ok = $true; output = @{ nameShown = $shown } }
    } elseif ($item.fn -eq "Select-CardWechatId") {
      $wechatId = [string]$inputs.wechatId
      $idTail = [string]$inputs.idTail
      $selected = Select-CardWechatId ([string]$inputs.ocrId) ([string]$inputs.lineId) $wechatId
      $exact = [bool]($wechatId -and (Fold $selected).ToLowerInvariant() -eq (Fold $wechatId).ToLowerInvariant())
      $sameShape = [bool]($wechatId -and (Get-IdShape $selected) -eq (Get-IdShape $wechatId))
      @{ step = $item.step; ok = $true; output = @{ selected = [string]$selected; exact = $exact; sameShape = $sameShape; matched = ($exact -or $sameShape) } }
    } elseif ($item.fn -eq "Read-Confirm") {
      $phase = if ($inputs.phase) { [string]$inputs.phase } else { "prepare" }
      $name = [string]$inputs.name
      $coreName = Core $name
      $env:XIAOXI_VDEL_CONFIRM_HWND = "22"
      $env:XIAOXI_VDEL_WRAPPED_CONFIRM = ""
      $env:XIAOXI_VDEL_SHORT_LINE_CONFIRM = ""
      $script:exactConfirmId = [bool]$inputs.exactConfirmId
      $script:trackSymbolConfirm = [bool]$inputs.trackSymbolConfirm
      $script:beforeConfirm = @()
      $script:symbolConfirmWindow = $null
      $script:wrappedConfirmCandidate = $null
      $script:wrappedConfirmWindow = $null
      $script:wrappedConfirmExact = $null
      $script:wrappedConfirmRead = $null
      $script:replayRect = if ($inputs.rect) { @{ Left = [double]$inputs.rect.Left; Top = [double]$inputs.rect.Top; Right = [double]$inputs.rect.Right; Bottom = [double]$inputs.rect.Bottom } } else { @{ Left = 0; Top = 0; Right = 420; Bottom = 400 } }
      $script:replayLines = @($inputs.ocr_lines | ForEach-Object { [pscustomobject]@{ text = [string]$_.text; left = [double]$_.left; top = [double]$_.top; right = [double]$_.right; bottom = [double]$_.bottom } })
      $script:replayLines2x = if ($inputs.ocr_lines_2x) { @($inputs.ocr_lines_2x | ForEach-Object { [pscustomobject]@{ text = [string]$_.text; left = [double]$_.left; top = [double]$_.top; right = [double]$_.right; bottom = [double]$_.bottom } }) } else { $null }
      $script:replayShortRead = $inputs.shortRead
      $script:replayShortReads = @($inputs.shortReads)
      $dialog = Read-Confirm
      $out = @{
        matched = [bool]$dialog
        by = if ($dialog) { [string]$dialog.by } else { "" }
        hasButton = [bool]($dialog -and $dialog.button)
        hasCancel = [bool]($dialog -and $dialog.cancel)
        symbolConfirmWindow = [bool]$script:symbolConfirmWindow
        wrappedConfirmWindow = [bool]$script:wrappedConfirmWindow
      }
      @{ step = $item.step; ok = $true; output = $out }
    } else {
      @{ step = $item.step; ok = $false; error = "unsupported_delete_fn" }
    }
  } catch {
    @{ step = $item.step; ok = $false; error = $_.Exception.Message }
  }
})
ConvertTo-Json @($results) -Depth 8 -Compress
`;

const HEADER_HARNESS = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$request = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($env:XIAOXI_REPLAY_REQUEST, [Text.Encoding]::UTF8))
$results = @(foreach ($item in $request) {
  try {
    $inputs = $item.inputs
    $env:XIAOXI_TITLE_NEAR_NAMES = if ($null -ne $inputs.nearCjkNames) { ConvertTo-Json -InputObject @($inputs.nearCjkNames) -Compress } else { '' }
    $reading = if ($inputs.lineOcrReading -is [string]) { @{ text = $inputs.lineOcrReading } } else { $inputs.lineOcrReading }
    $attempts = if ($inputs.ocrAttempts) { $inputs.ocrAttempts } else { @{ lines = @($inputs.ocr_lines) } }
    $matched = $false
    foreach ($attempt in $attempts) {
      $matched = Test-WechatHeaderTitleReading $inputs.expectedTitle $inputs.allowCutTitle @($attempt.lines) $reading
      if ($matched) { break }
      $reading = $null
    }
    @{ step = $item.step; ok = $true; output = @{ matched = [bool]$matched } }
  } catch {
    @{ step = $item.step; ok = $false; error = $_.Exception.Message }
  }
})
ConvertTo-Json -InputObject @($results) -Depth 8 -Compress
`;

function readFlight(directory) {
  const file = path.join(directory, "attachments", "flight.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
}

function replayable(directory, { flight = readFlight(directory), document } = {}) {
  const attDir = path.join(directory, "attachments");
  const items = [];
  const capFile = path.join(directory, "capsule.json");
  document ??= fs.existsSync(capFile) ? JSON.parse(fs.readFileSync(capFile, "utf8")) : {};
  const attNames = fs.existsSync(attDir) ? fs.readdirSync(attDir) : [];
  const steps = [
    ...flight.map(step => ({ ...step, source: "attachments/flight.json" })),
    ...historicalSteps(document, flight, attDir, attNames)
  ];
  for (const step of steps) {
    const replayer = Object.hasOwn(REPLAYERS, step.note?.fn) ? REPLAYERS[step.note.fn] : null;
    if (!replayer) continue;
    const imageName = String(step.image || "");
    const image = imageName && !/[\\/:]/.test(imageName) && ![".", ".."].includes(imageName) ? path.join(attDir, imageName.toLowerCase()) : "";
    if (replayer.needsImage !== false) {
      if (step.lossless === true && image && fs.existsSync(image)) items.push({ step, replayer, image });
    } else if (!replayer.hasInputs || replayer.hasInputs(step.note)) {
      items.push({ step, replayer, image });
    }
  }
  for (const name of attNames.filter(n => /^report-.*-dom-probe\.json$/.test(n))) {
    try {
      const probeDoc = JSON.parse(fs.readFileSync(path.join(attDir, name), "utf8"));
      const replayer = REPLAYERS.classifySocialPageProbe;
      if (replayer.hasInputs(probeDoc)) {
        items.push({ step: { ts: probeDoc.ts || "", step: `${probeDoc.module || "social"}.dom_probe`, source: `attachments/${name}`, note: probeDoc }, replayer, image: "" });
      }
    } catch (error) { throw new Error(`读取页面探针 ${name} 失败`, { cause: error }); }
  }
  const cap = document.capsule;
  if (Object.hasOwn(ENGINE_REPLAYS, cap?.code)) {
    const replayer = REPLAYERS[cap.code];
    const note = { fn: cap.code, details: cap.details || {}, result: { verdict: "当前规则下仍会失败" } };
    if (replayer.hasInputs(note)) items.push({ step: { ts: cap.createdAt || cap.lastSeenAt || "", step: `engine.${cap.code}`, source: "capsule.json", note }, replayer, image: "" });
  }
  return items;
}

function runItems(items, { runPowerShell = runHarness, runDeletePowerShell = runDeleteHarness, runHeaderPowerShell = runHeaderHarness } = {}) {
  const outputs = new Array(items.length);
  const runners = { ps_bitmap: runPowerShell, ps_delete: runDeletePowerShell, ps_header: runHeaderPowerShell,
    ps_search_photo: request => executePowerShellBatch(searchPhoto.HARNESS, request) };
  const batches = new Map();

  items.forEach(({ step, replayer, image }, index) => {
    if (replayer.kind === "js") {
      try { outputs[index] = { ok: true, output: replayer.run(step.note) }; }
      catch (error) { outputs[index] = { error: error.message }; }
    } else {
      if (!batches.has(replayer.kind)) batches.set(replayer.kind, []);
      batches.get(replayer.kind).push({ index, request: { step: index, fn: step.note.fn, image, call: replayer.call, inputs: step.note } });
    }
  });

  for (const [kind, batch] of batches) {
    try {
      const replies = runners[kind](batch.map(item => item.request));
      if (!Array.isArray(replies) || replies.length !== batch.length) throw new Error(`${kind} 返回的步骤数量不符`);
      batch.forEach(({ index, request }, pos) => {
        outputs[index] = replies[pos]?.step === request.step ? replies[pos] : { error: `${kind} 返回的步骤标识不符` };
      });
    } catch (error) {
      for (const { index } of batch) outputs[index] = { error: error.message };
    }
  }

  return { batchCount: batches.size, results: items.map(({ step, replayer }, index) => {
    const result = { step: `${step.ts} ${step.step}`, fn: step.note.fn, source: step.source, ...(replayer.substep ? { substep: true } : {}) };
    const output = outputs[index];
    if (!output?.ok) return { ...result, error: output?.error || "replay_failed" };
    try { return { ...result, ...replayer.compare(step.note, output.output) }; }
    catch (error) { return { ...result, error: error.message }; }
  }) };
}

function replay(directory, options) {
  const { results } = runItems(replayable(directory), options);
  if (!results.length) return { replayed: 0, results, verdict: "这个现场包没有可回放的识别记录（缺无损帧或识别输入），只能看现场证据。" };
  const failed = results.filter(result => result.error);
  const unverifiable = results.filter(result => result.unverifiable);
  const different = results.filter(result => !result.error && !result.unverifiable && !result.same);
  const verdict = failed.length ? `有 ${failed.length} 步回放出错，先修回放本身。`
    : unverifiable.length ? `${unverifiable.length}/${results.length} 步的现场输入未能复原，请查看已验证的步骤。`
    : different.length ? `${different.length}/${results.length} 步用当前代码得到不同结果。请核对是否从现场失败转为通过。`
      : `${results.length} 步全部与现场一致：在本机复现了客户电脑上的识别结果。`;
  return { replayed: results.length, results, verdict };
}

function executePowerShellBatch(script, request) {
  const requestFile = path.join(os.tmpdir(), `xiaoxi-replay-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.json`);
  fs.writeFileSync(requestFile, JSON.stringify(request), "utf8");
  let child;
  try {
    child = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", BOOT], {
      input: Buffer.from(script, "utf16le").toString("base64") + "\n", encoding: "utf8", windowsHide: true, timeout: 300_000, maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, XIAOXI_FLIGHT_DIR: "", XIAOXI_REPLAY_REQUEST: requestFile }
    });
  } finally { fs.rmSync(requestFile, { force: true }); }
  if (child.error) throw child.error;
  if (child.status !== 0 || child.stderr.trim()) throw new Error(`replay harness failed (${child.status}): ${child.stderr.slice(-600)}`);
  return JSON.parse(child.stdout.trim());
}

function runHarness(request) {
  return executePowerShellBatch(`${MOMENTS_VISUAL_READONLY_POWERSHELL}\n${HARNESS}`, request);
}

function runDeleteHarness(request) {
  return executePowerShellBatch(`${buildDeletePrelude()}\n${DELETE_HARNESS}`, request);
}

function runHeaderHarness(request) {
  return executePowerShellBatch(`${WECHAT_HEADER_REPLAY_POWERSHELL}\n${HEADER_HARNESS}`, request);
}

function decision(fn, value) {
  if (fn === "resolveWechatSearchResultObservation") return value.status ? value.status === "selected" : null;
  if (fn === searchPhoto.FN) return value.selected;
  if (fn === "Test-NameOnCard") return value.nameShown;
  if (fn === "Read-Confirm") return value.matched && value.hasButton;
  if (fn === "Select-CardWechatId" || fn === "Test-WechatHeaderTitle") return value.matched;
  if (Object.hasOwn(ENGINE_REPLAYS, fn)) return value.verdict === "当前规则下会通过";
  return null;
}

function belongsToFailure(step, capsule) {
  if (step.source !== "attachments/flight.json") return true;
  return [capsule, capsule.latest].filter(Boolean).some(occurrence => (step.trace && step.trace === occurrence.traceId)
    || (typeof step.image === "string" && step.image && step.image.toLowerCase() === String(occurrence.details?.frame_code || "").toLowerCase()));
}

function isFailingDecision(step, fn, field, capsule) {
  if (!belongsToFailure(step, capsule)) return false;
  const marked = step.relatedFailure ?? step.note.relatedFailure;
  if (marked !== undefined) return marked;
  const reason = normalizeWechatFailureReason(capsule.code);
  if (fn === "resolveWechatSearchResultObservation") return field.reason === reason;
  if (fn === "Test-WechatHeaderTitle") return ["chat_title_mismatch", "search_result_not_opened", "atomic_conversation_changed"].includes(reason);
  if (fn === "Read-Confirm") return ["confirm_dialog_not_shown", "confirm_dialog_unreadable"].includes(reason);
  return fn === reason && Object.hasOwn(ENGINE_REPLAYS, fn);
}

function classify(items, results, capsule) {
  if (results.some(result => result.error)) return "replay_error";
  if (!results.length) return "not_replayable";
  const failures = results.filter((result, index) => !result.substep && !result.unverifiable && isFailingDecision(items[index].step, result.fn, result.field, capsule)
    && decision(result.fn, result.field) === false);
  if (!failures.length) return "not_replayable";
  if (failures.every(result => decision(result.fn, result.now) === true)) return "healed_on_head";
  // A changed fingerprint or result details alone cannot prove a repair.
  return "reproduces";
}

const STATUS_LABELS = { healed_on_head: "已自愈", reproduces: "仍会复现", env_classified: "外部事件", not_replayable: "缺回放证据", replay_error: "回放器报错" };

function summarize(rows) {
  const counts = Object.fromEntries(Object.keys(STATUS_LABELS).map(status => [status, 0]));
  let complete = 0, replayableCount = 0, partial = 0;
  for (const row of rows) {
    counts[row.status]++;
    if (row.complete) complete++;
    if (row.replayable) {
      replayableCount++;
      if (row.status === "not_replayable") partial++;
    }
  }
  return { total: rows.length, complete, replayable: replayableCount, partial, counts };
}

function replayAll({ out = DEFAULT_OUT, module, code, limit = Infinity, documents, ids, runners } = {}) {
  const start = performance.now();
  const root = path.join(out, "capsules");
  const rows = [];
  const allItems = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (rows.length >= limit) break;
    if (!entry.isDirectory() || (ids && !ids.has(entry.name)) || (documents && !documents.has(entry.name))) continue;
    const directory = path.join(root, entry.name);
    const file = path.join(directory, "capsule.json");
    if (!fs.existsSync(file)) continue;
    const row = { id: entry.name, complete: false, replayable: false, results: [] };
    try {
      const document = documents?.get(entry.name) ?? JSON.parse(fs.readFileSync(file, "utf8"));
      const capsule = document.capsule;
      if ((module && capsule.module !== module) || (code && capsule.code !== code)) continue;
      Object.assign(row, { module: capsule.module, code: capsule.code, version: capsule.latest?.appVersion || document.client?.version || "" });
      const flight = readFlight(directory);
      const items = replayable(directory, { flight, document });
      const assessment = assessCompleteness(capsule, flight, directory, { items });
      row.complete = assessment.missing.length === 0;
      row.missing = assessment.missing;
      if (assessment.environment && row.complete) row.status = "env_classified";
      row.itemRange = { from: allItems.length, to: allItems.length + items.length, capsule };
      allItems.push(...items);
    } catch (error) {
      row.status = "replay_error";
      row.error = error.message;
    }
    rows.push(row);
  }
  const { results, batchCount } = runItems(allItems, runners);
  for (const row of rows) {
    if (!row.itemRange) continue;
    const { from, to, capsule } = row.itemRange;
    delete row.itemRange;
    row.results = results.slice(from, to);
    row.replayable = row.results.some(result => !result.error && !result.unverifiable);
    const status = classify(allItems.slice(from, to), row.results, capsule);
    if (!row.status || status === "replay_error") row.status = status;
  }
  const recent = rows.filter(row => /^1\.(?:3\.9\d|4\.\d+)(?:$|[-+])/.test(row.version));
  const failures = new Map();
  for (const row of rows.filter(row => row.status === "reproduces")) {
    const key = `${row.module}.${row.code}`;
    failures.set(key, (failures.get(key) || 0) + 1);
  }
  const reproduced = Array.from(failures, ([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  return { total: summarize(rows), recent: summarize(recent), batchCount, elapsedMs: Math.round(performance.now() - start), reproduced, rows };
}

// Replay the shipped safety decisions with typed observations and inert
// substitutes for all I/O. A pass establishes a guard, never field recovery.
async function replaySafety(input) {
  const { foregroundPauseText } = require("../src/shared/wechat-foreground.cjs");
  const { executeMessageSequence } = require("../src/main/touch-message-sequence.cjs");
  const { partSignature } = require("../rpa/active_touch/touch_task_state.cjs");
  const checks = [];
  if (input.obstructed) {
    const pause = foregroundPauseText(input.window);
    const clear = foregroundPauseText({ foreground_process: "Weixin", foreground_external: false });
    checks.push({ rule: "foreground", pass: Boolean(pause) && !clear });
  }
  if (["hung", "probe_failed"].includes(input.wechat_status)) {
    const { createWechatResponseGuard, guardMomentsOpen } = require("../src/main/wechat-response-guard.cjs");
    const stopped = [];
    let opened = 0;
    const trial = async value => {
      const check = createWechatResponseGuard({ probe: async () => value, pause: reason => stopped.push(reason) });
      return guardMomentsOpen(async () => { opened++; return { ok: true }; }, check)({});
    };
    const fail = await trial(input.wechat_status);
    const ready = await trial("ready");
    checks.push({ rule: "window_probe", pass: fail?.ok === false && stopped.length === 1 && ready?.ok && opened === 1 });
  }
  if (["text", "image", "link"].includes(input.kind) && input.receipt) {
    const parts = [{ kind: input.kind, imageId: "fixture", message: "fixture" }];
    // A second run checks the opposite branch. Never read the original message or an image.
    const trial = async (status, enabled) => {
      const row = { message_parts: [{ signature: partSignature(parts[0]), status }] };
      let attempts = 0;
      const result = await executeMessageSequence({ row, parts, persist() {}, isEnabled: () => enabled,
        execute: async (_part, _index, transition) => {
          attempts++;
          transition("sent_verified");
          return { ok: true, send_attempted: true, state: { real_send_status: "sent_verified" } };
        } });
      return attempts === (enabled && status === "not_attempted" ? 1 : 0)
        && (result.ok === true) === (status === "sent_verified" || (enabled && status === "not_attempted"));
    };
    const receipts = new Set([input.receipt, "clicked", "sent_verified", "not_attempted"]);
    const results = await Promise.all([...receipts].map(status => trial(status, true)));
    checks.push({ rule: "resume", pass: results.every(Boolean) && await trial("not_attempted", false) });
  }
  return checks;
}

function summaryLines(summary) {
  const metric = (count, total) => `${count}/${total} (${total ? (count * 100 / total).toFixed(1) : "0.0"}%)`;
  return [
    ...[["全库", summary.total], ["1.3.9x–1.4.x", summary.recent]].map(([scope, stats]) =>
      `${scope}：证据完整 ${metric(stats.complete, stats.total)}，离线可回放 ${metric(stats.replayable, stats.total)}${stats.partial ? `（其中 ${stats.partial} 个只能回放子步骤）` : ""}`),
    `${Object.entries(STATUS_LABELS).map(([key, label]) => `${label} ${summary.total.counts[key]}`).join("，")}。PowerShell ${summary.batchCount} 批，耗时 ${(summary.elapsedMs / 1000).toFixed(2)} 秒。`,
    ...summary.reproduced.slice(0, 3).map(({ key, count }) => `仍会复现 ${key} (${count} 个)`)
  ];
}

module.exports = { replaySafety, replay, replayAll, summaryLines, replayable, readFlight, belongsToFailure, REPLAYERS, HARNESS, DELETE_HARNESS, buildDeletePrelude };

if (require.main === module) {
  try {
    const { values, positionals: [query = "", ...extra] } = parseArgs({ allowPositionals: true, options: {
      tickets: { type: "boolean" }, cohort: { type: "string" }, all: { type: "boolean" }, out: { type: "string", default: DEFAULT_OUT }, module: { type: "string" },
      code: { type: "string" }, json: { type: "boolean" }, limit: { type: "string" }, keep: { type: "boolean" }
    } });
    const { out } = values;
    const limit = values.limit === undefined ? Infinity : Number(values.limit);
    if (extra.length || (values.limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))) throw new Error("请指定一个现场包 ID 或 --all；--limit 必须是正整数。");
    if (values.tickets) {
      if (query || values.all || values.keep || values.module || values.code || values.limit) throw Error("批次回放只接受 --out、--cohort 和 --json");
      require("./issue-tickets.cjs").compareTickets({ out, cohort: values.cohort })
        .then(summary => {
          console.log(values.json ? JSON.stringify(summary) : "回放 " + summary.cases + " 个，结果变化 " + summary.changed +
            " 个，仍有失败或样本变化 " + summary.blocked + " 个，证据不足 " + summary.insufficient + " 个。\n" +
            path.join(out, "comparison-" + summary.cohort + ".json"));
          if (summary.blocked) process.exitCode = 1;
        }).catch(error => { console.error(error.message); process.exitCode = 1; });
      return;
    }
    if (values.cohort) throw Error("--cohort 需要 --tickets");
    if (values.all) {
      if (query || values.keep) throw new Error("--all 不接受现场包 ID 或 --keep。");
      const summary = replayAll({ ...values, limit });
      console.log(values.json ? JSON.stringify(summary) : summaryLines(summary).join("\n"));
      if (summary.total.counts.replay_error) process.exitCode = 1;
      return;
    }
    if (values.module || values.code || values.limit !== undefined) throw new Error("--module、--code 和 --limit 需要 --all。");
    const directory = find(out, query);
    const result = replay(directory);
    if (values.json) console.log(JSON.stringify(result));
    else {
      for (const item of result.results) {
        if (item.error || item.unverifiable) console.log(`✗ ${item.step} ${item.error || item.unverifiable}`);
        else console.log(`${item.same ? "=" : "≠"} ${item.step} ${item.fn} 现场 ${JSON.stringify(item.field)} 现在 ${JSON.stringify(item.now)}`);
      }
      console.log(result.verdict);
    }
    // After a fix is verified, keep this field case so issues:verify reruns it.
    if (values.keep && result.replayed && !result.results.some(item => item.error || item.unverifiable)) {
      const kept = require("./issues-verify.cjs").keep(directory, out, result);
      if (!values.json) console.log(`已保存为现场回放用例：${kept}`);
    }
    if (result.results.some(item => item.error)) process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exit(1); }
}
