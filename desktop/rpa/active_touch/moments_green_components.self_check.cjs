const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  MOMENTS_GREEN_COMPONENTS_CSHARP: csharp,
  MOMENTS_VISUAL_ACTION_POWERSHELL: source
} = require("./moments_visual_action_driver.dev.cjs");

// The comment box and 发送 button finders group WeChat-green pixels into blocks. On a real screenshot that scan is
// compiled (the PowerShell loop cost ~1.4 s per read, about five reads per comment, dev PC 2026-12-03); drawn
// frames in the other self-checks still take the PowerShell loop. Property: on any frame both give the same blocks,
// in the same order, and the same four edge counts.
function extract(name) {
  const match = source.match(new RegExp(`function ${name}\\([\\s\\S]*?\\r?\\n\\}`, "u"));
  assert.ok(match, `${name} should be present`);
  return match[0];
}
assert.match(source, /Add-Type -TypeDefinition @"\r?\n\$\{MOMENTS_GREEN_COMPONENTS_CSHARP\}|XiaoxiGreenComponents/u);

let seed = 20261203;
const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = (n) => Math.floor(random() * n);
// Colours on both sides of the rule g >= 130, g >= r + 45, g >= b + 20.
const greens = [[7, 168, 99], [0, 130, 110], [84, 130, 0], [60, 200, 180]];
const near = [[86, 130, 111], [0, 129, 100], [90, 134, 0], [255, 255, 255], [7, 168, 149]];
function frame(width, height) {
  const stride = width * 4 + 4 * pick(3); // padded rows
  const bytes = Buffer.alloc(stride * height, 0);
  const paint = (x, y, [r, g, b]) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const o = y * stride + x * 4; bytes[o] = b; bytes[o + 1] = g; bytes[o + 2] = r; bytes[o + 3] = 255;
  };
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) paint(x, y, near[pick(near.length)]);
  const shapes = 1 + pick(6);
  for (let k = 0; k < shapes; k++) {
    const colour = greens[pick(greens.length)];
    const left = pick(width), top = pick(height), w = 1 + pick(20), h = 1 + pick(12);
    const hollow = random() < 0.4;
    for (let y = top; y < top + h; y++) for (let x = left; x < left + w; x++) {
      if (!hollow || y === top || y === top + h - 1 || x === left || x === left + w - 1) paint(x, y, colour);
    }
  }
  for (let k = 0; k < 15; k++) paint(pick(width), pick(height), greens[pick(greens.length)]); // stray dots
  return { width, height, stride, bytes };
}
const cases = [];
for (let i = 0; i < 24; i++) {
  const f = frame(30 + pick(30), 20 + pick(20));
  // Scan rectangles may run past the frame: those pixels count as not green.
  const scan = { left: pick(f.width) - 5, top: pick(f.height) - 5, width: 1 + pick(f.width), height: 1 + pick(f.height) };
  const edgeBox = { left: pick(f.width - 10), top: pick(f.height - 8), width: 6 + pick(20), height: 5 + pick(14) };
  cases.push({ f, scan, edgeBox });
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-green-"));
let run;
try {
  const lines = cases.map(({ f, scan, edgeBox }, i) => {
    const file = path.join(dir, `${i}.bin`).replace(/\\/gu, "/");
    fs.writeFileSync(file, f.bytes);
    const meta = `stride = ${f.stride}; width = ${f.width}; height = ${f.height}`;
    const box = `@{ left = ${edgeBox.left}.0; top = ${edgeBox.top}.0; width = ${edgeBox.width}.0; height = ${edgeBox.height}.0 }`;
    return [
      `$raw = [IO.File]::ReadAllBytes("${file}")`,
      `$compiled = @{ bytes = $raw; ${meta} }`,
      `$drawn = @{ raw = $raw; ${meta} }`,
      `$out += ,@{`,
      `  fast = Get-VisualGreenComponents $compiled ${scan.left} ${scan.top} ${scan.width} ${scan.height}`,
      `  slow = Get-VisualGreenComponents $drawn ${scan.left} ${scan.top} ${scan.width} ${scan.height}`,
      `  fastEdges = Get-VisualGreenEdgeCounts $compiled ${box} 3`,
      `  slowEdges = Get-VisualGreenEdgeCounts $drawn ${box} 3`,
      `}`
    ].join("\n");
  });
  const script = path.join(dir, "probe.ps1");
  fs.writeFileSync(script, `﻿$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @"
${csharp}
"@
if (-not ("XiaoxiGreenComponents" -as [type])) { throw "the compiled block finder did not load" }
${extract("Test-VisualWechatGreenPixel")}
# The drawn frame keeps its bytes under another key, so only the PowerShell loop can read it.
function Get-MomentsPixel($frame, [int]$x, [int]$y) {
  if ($x -lt 0 -or $y -lt 0 -or $x -ge $frame.width -or $y -ge $frame.height) { return $null }
  $offset = ($y * $frame.stride) + ($x * 4)
  return @{ b = [int]$frame.raw[$offset]; g = [int]$frame.raw[$offset + 1]; r = [int]$frame.raw[$offset + 2] }
}
${extract("Get-VisualGreenComponents")}
${extract("Get-VisualGreenEdgeCounts")}
$out = @()
${lines.join("\n")}
ConvertTo-Json -InputObject $out -Compress -Depth 6
`, "utf8");
  run = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { encoding: "utf8", timeout: 300000 });
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
assert.equal(run.status, 0, run.stderr || run.stdout);
const out = JSON.parse(run.stdout.trim().split(/\r?\n/u).filter(Boolean).at(-1));
assert.equal(out.length, cases.length);
const blocks = (r) => ({ pixelCount: r.pixelCount, components: (r.components || []).map((c) => [c.minX, c.minY, c.maxX, c.maxY, c.count]) });
let componentTotal = 0;
out.forEach((r, i) => {
  assert.deepEqual(blocks(r.fast), blocks(r.slow), `frame ${i}: compiled and PowerShell blocks differ`);
  assert.deepEqual(r.fastEdges, r.slowEdges, `frame ${i}: compiled and PowerShell edge counts differ`);
  const counted = blocks(r.fast).components.reduce((sum, c) => sum + c[4], 0);
  assert.equal(counted, r.fast.pixelCount, `frame ${i}: block sizes add up to the green pixels`);
  componentTotal += blocks(r.fast).components.length;
});
assert.ok(componentTotal > cases.length, `the frames hold many blocks (${componentTotal})`);
console.log(`moments green components self-check passed: ${cases.length} frames, ${componentTotal} blocks, compiled = PowerShell`);
