// Reruns today's recognition code on the exact frames and inputs a failure
// capsule recorded, on this computer. "Same as the field" proves the capsule
// reproduces the failure; after a fix, a changed result proves the fix covers it.
// Usage: npm.cmd run issues:replay -- <capsule id or prefix> [--out <dir>]
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { DEFAULT_OUT } = require("./issues-pull.cjs");
const { find, REPLAYS: ENGINE_REPLAYS } = require("./issues-show.cjs");
const { classifySocialPageProbe } = require("../src/main/social-page-probe.cjs");
const { MOMENTS_VISUAL_READONLY_POWERSHELL } = require("../rpa/active_touch/moments_visual_probe.dev.cjs");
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
    "Fold", "Core", "Like", "Find-CardLabels", "Test-IsLabel", "Test-Under",
    "Test-Follows", "Test-NameOnCard", "Get-IdTail", "Get-IdShape", "Add-IdTail",
    "Get-CardIdBandRect", "Select-CardWechatId", "Find-Label", "Find-WrappedConfirmQuestion", "Read-Confirm"
  ];
  return [
    ...names.slice(0, 3).map((name) => extractDeleteFunction(source, name)),
    cardLabel,
    "$script:labelSet = @()",
    "$wechatId = ''",
    "$idTail = ''",
    ...names.slice(3).map((name) => extractDeleteFunction(source, name))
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
  "Find-MomentsMenuDotsDetailed": {
    kind: "ps_bitmap",
    needsImage: true,
    call: "Find-MomentsMenuDotsDetailed $frame (ConvertTo-ReplayValue $inputs.viewport) (ConvertTo-ReplayValue $inputs.avatars) (ConvertTo-ReplayValue $inputs.localBounds)",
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
    hasInputs: (note) => Array.isArray(note?.ocr_lines) && typeof note?.expectedCore === "string",
    compare(recorded, replayed) {
      const field = { nameShown: Boolean(recorded.result?.nameShown) };
      const now = { nameShown: Boolean(replayed?.nameShown) };
      return { same: field.nameShown === now.nameShown, field, now };
    }
  },
  "Select-CardWechatId": {
    kind: "ps_delete",
    needsImage: false,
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
      return { same, field, now };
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
$request = [IO.File]::ReadAllText($env:XIAOXI_REPLAY_REQUEST, [Text.Encoding]::UTF8) | ConvertFrom-Json
$results = @()
foreach ($item in $request) {
  $bitmap = [System.Drawing.Bitmap]::new($item.image)
  try {
    $copy = $bitmap.Clone([System.Drawing.Rectangle]::new(0, 0, $bitmap.Width, $bitmap.Height), [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $data = $copy.LockBits([System.Drawing.Rectangle]::new(0, 0, $copy.Width, $copy.Height), [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
      $stride = [Math]::Abs([int]$data.Stride); $bytes = New-Object byte[] ($stride * $copy.Height)
      [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $bytes.Length)
    } finally { $copy.UnlockBits($data) }
    $frame = @{ ok = $true; bitmap = $copy; bytes = $bytes; stride = $stride; width = $copy.Width; height = $copy.Height; screenLeft = 0; screenTop = 0 }
    $inputs = $item.inputs
    $output = Invoke-Expression $item.call
    $results += ,@{ step = $item.step; ok = $true; output = $output }
  } catch {
    $results += ,@{ step = $item.step; ok = $false; error = $_.Exception.Message }
  } finally { $bitmap.Dispose() }
}
ConvertTo-Json @($results) -Depth 8 -Compress
`;

const DELETE_HARNESS = String.raw`
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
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
$request = [IO.File]::ReadAllText($env:XIAOXI_REPLAY_REQUEST, [Text.Encoding]::UTF8) | ConvertFrom-Json
$results = @()
foreach ($item in $request) {
  try {
    $inputs = $item.inputs
    if ($item.fn -eq "Test-NameOnCard") {
      $lines = @($inputs.ocr_lines | ForEach-Object { [pscustomobject]@{ text = [string]$_.text; left = [double]$_.left; top = [double]$_.top; right = [double]$_.right; bottom = [double]$_.bottom } })
      $shown = [bool](Test-NameOnCard $lines ([string]$inputs.expectedCore))
      $results += ,@{ step = $item.step; ok = $true; output = @{ nameShown = $shown } }
    } elseif ($item.fn -eq "Select-CardWechatId") {
      $wechatId = [string]$inputs.wechatId
      $idTail = [string]$inputs.idTail
      $selected = Select-CardWechatId ([string]$inputs.ocrId) ([string]$inputs.lineId) $wechatId
      $exact = [bool]($wechatId -and (Fold $selected).ToLowerInvariant() -eq (Fold $wechatId).ToLowerInvariant())
      $sameShape = [bool]($wechatId -and (Get-IdShape $selected) -eq (Get-IdShape $wechatId))
      $results += ,@{ step = $item.step; ok = $true; output = @{ selected = [string]$selected; exact = $exact; sameShape = $sameShape; matched = ($exact -or $sameShape) } }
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
      $results += ,@{ step = $item.step; ok = $true; output = $out }
    } else {
      $results += ,@{ step = $item.step; ok = $false; error = "unsupported_delete_fn" }
    }
  } catch {
    $results += ,@{ step = $item.step; ok = $false; error = $_.Exception.Message }
  }
}
ConvertTo-Json @($results) -Depth 8 -Compress
`;

function replayable(directory) {
  const attDir = path.join(directory, "attachments");
  const flightFile = path.join(attDir, "flight.json");
  const items = [];
  if (fs.existsSync(flightFile)) {
    const steps = JSON.parse(fs.readFileSync(flightFile, "utf8"));
    for (const step of steps) {
      const replayer = REPLAYERS[step.note?.fn];
      if (!replayer) continue;
      const image = step.image ? path.join(attDir, String(step.image).toLowerCase()) : "";
      if (replayer.needsImage !== false) {
        if (step.lossless === true && Boolean(image) && fs.existsSync(image)) items.push({ step, replayer, image });
      } else if (typeof replayer.hasInputs !== "function" || replayer.hasInputs(step.note)) {
        items.push({ step, replayer, image });
      }
    }
  }
  if (fs.existsSync(attDir)) {
    for (const name of fs.readdirSync(attDir).filter((n) => /^report-.*-dom-probe\.json$/.test(n))) {
      try {
        const probeDoc = JSON.parse(fs.readFileSync(path.join(attDir, name), "utf8"));
        const replayer = REPLAYERS.classifySocialPageProbe;
        if (replayer.hasInputs(probeDoc)) {
          items.push({ step: { ts: probeDoc.ts || "", step: `${probeDoc.module || "social"}.dom_probe`, note: probeDoc }, replayer, image: "" });
        }
      } catch {}
    }
  }
  const capFile = path.join(directory, "capsule.json");
  if (fs.existsSync(capFile)) {
    try {
      const doc = JSON.parse(fs.readFileSync(capFile, "utf8"));
      const cap = doc?.capsule || {};
      const replayer = REPLAYERS[cap.code];
      const note = { fn: cap.code, details: cap.details || {}, result: { verdict: "当前规则下仍会失败" } };
      if (replayer && replayer.hasInputs(note)) {
        items.push({ step: { ts: cap.createdAt || cap.lastSeenAt || "", step: `engine.${cap.code}`, note }, replayer, image: "" });
      }
    } catch {}
  }
  return items;
}

function replay(directory, { runPowerShell = runHarness, runDeletePowerShell = runDeleteHarness } = {}) {
  const items = replayable(directory);
  if (!items.length) return { replayed: 0, results: [], verdict: "这个现场包没有可回放的识别记录（缺无损帧或识别输入），只能看截图，不能证实根因。" };

  const outputs = new Array(items.length);
  const bitmapIndices = [], bitmapRequest = [];
  const deleteIndices = [], deleteRequest = [];

  items.forEach(({ step, replayer, image }, index) => {
    const stepLabel = `${step.ts} ${step.step}`;
    if (replayer.kind === "js") {
      try { outputs[index] = { step: stepLabel, ok: true, output: replayer.run(step.note) }; }
      catch (error) { outputs[index] = { step: stepLabel, ok: false, error: error.message }; }
    } else if (replayer.kind === "ps_delete") {
      deleteIndices.push(index);
      deleteRequest.push({ step: stepLabel, fn: step.note.fn, inputs: step.note });
    } else {
      bitmapIndices.push(index);
      bitmapRequest.push({ step: stepLabel, image, call: replayer.call, inputs: step.note });
    }
  });

  if (bitmapRequest.length) {
    const batch = runPowerShell(bitmapRequest);
    bitmapIndices.forEach((origIndex, batchPos) => { outputs[origIndex] = batch[batchPos]; });
  }
  if (deleteRequest.length) {
    const batch = runDeletePowerShell(deleteRequest);
    deleteIndices.forEach((origIndex, batchPos) => { outputs[origIndex] = batch[batchPos]; });
  }

  const results = items.map((item, index) => {
    const stepLabel = `${item.step.ts} ${item.step.step}`;
    const output = outputs[index];
    if (!output?.ok) return { step: stepLabel, error: output?.error || "replay_failed" };
    return { step: stepLabel, ...item.replayer.compare(item.step.note, output.output) };
  });
  const failed = results.filter(result => result.error);
  const different = results.filter(result => !result.error && !result.same);
  const verdict = failed.length ? `有 ${failed.length} 步回放出错，先修回放本身。`
    : different.length ? `${different.length}/${results.length} 步用今天的代码得到不同结果：代码已改变这里的判断（修复生效），或现场与代码版本不符。`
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
  if (child.status !== 0) throw new Error(`replay harness failed: ${String(child.stderr || child.error).slice(-600)}`);
  return JSON.parse(child.stdout.trim());
}

function runHarness(request) {
  return executePowerShellBatch(`${MOMENTS_VISUAL_READONLY_POWERSHELL}\n${HARNESS}`, request);
}

function runDeleteHarness(request) {
  return executePowerShellBatch(`${buildDeletePrelude()}\n${DELETE_HARNESS}`, request);
}

module.exports = { replay, replayable, REPLAYERS, HARNESS, DELETE_HARNESS, buildDeletePrelude };

if (require.main === module) {
  const args = process.argv.slice(2);
  const index = args.indexOf("--out");
  const out = index >= 0 ? args[index + 1] : DEFAULT_OUT;
  const query = args.find((value, position) => !value.startsWith("--") && position !== index + 1) || "";
  try {
    const directory = find(out, query);
    const result = replay(directory);
    for (const item of result.results) console.log(item.error ? `✗ ${item.step} ${item.error}` : `${item.same ? "=" : "≠"} ${item.step} 现场 ${JSON.stringify(item.field)} 现在 ${JSON.stringify(item.now)}`);
    console.log(result.verdict);
    // After a fix is verified, keep this field case so issues:verify reruns it.
    if (args.includes("--keep") && result.replayed && !result.results.some(item => item.error)) {
      console.log(`已保存为现场回放用例：${require("./issues-verify.cjs").keep(directory, out, result)}`);
    }
  } catch (error) { console.error(error.message); process.exit(1); }
}
