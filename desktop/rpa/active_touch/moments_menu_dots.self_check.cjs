const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { MOMENTS_VISUAL_READONLY_POWERSHELL } = require("./moments_visual_probe.dev.cjs");

// At 200% one 朋友圈 「··」 button drew three components, paired (1,2) and (2,3) with centres just past the
// 6 px duplicate rule: two menus for one button, neither stable across two frames, so every probe read
// "moments_post_changed" and a campaign paused (dev PC 2026-11-22). A dot already in an accepted button
// belongs to it, whatever the scale. Two real buttons, one per post, stay two.
function frame(dots, dpiScale = 1) {
  const width = 800 * dpiScale, height = 600 * dpiScale, stride = width * 4;
  const bytes = Buffer.alloc(stride * height, 255);
  for (const [left, top, w, h] of dots) {
    for (let y = top; y < top + h; y++) for (let x = left; x < left + w; x++) {
      const o = y * stride + x * 4; bytes[o] = 90; bytes[o + 1] = 90; bytes[o + 2] = 90; bytes[o + 3] = 255;
    }
  }
  return { bytes, stride, width, height, dpiScale };
}
const cases = {
  // Three equal components 4 px apart on one baseline: one button.
  threeComponents: frame([[700, 300, 6, 6], [710, 300, 6, 6], [720, 300, 6, 6]]),
  // Two buttons on two posts: two menus.
  twoButtons: frame([[700, 200, 6, 6], [710, 200, 6, 6], [700, 420, 6, 6], [710, 420, 6, 6]]),
  // 200% feed: a clipped post, an 80px avatar and its 8px dots, then punctuation.
  scaledFeed: frame([[1260, 120, 8, 8], [1276, 120, 8, 8], [320, 320, 80, 80],
    [1260, 524, 8, 8], [1276, 524, 8, 8], [1210, 700, 4, 4], [1218, 700, 4, 4]], 2),
  // Two buttons straddle the edges of the feed gutter. Identical dots just outside must stay out.
  gutterEdges: frame([596, 668, 590, 674].flatMap((x, i) =>
    [[x - 6, 200 + i * 80, 4, 4], [x + 2, 200 + i * 80, 4, 4]]
      .map((rect) => rect.map((n) => Math.round(n * 1.5)))), 1.5)
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-menu-dots-"));
let run;
try {
  const lines = Object.entries(cases).map(([name, f]) => {
    const file = path.join(dir, `${name}.bin`);
    fs.writeFileSync(file, f.bytes);
    return `$frame = @{ ok = $true; bytes = [IO.File]::ReadAllBytes("${file}"); stride = ${f.stride}; width = ${f.width}; height = ${f.height}; dpiScale = ${f.dpiScale} }
$viewport = @{ left = 0.0; top = 0.0; width = ${f.width}.0; height = ${f.height}.0 }
$out["${name}"] = @((Find-MomentsMenuDotsDetailed $frame $viewport).menus).Count
if ($frame.dpiScale -eq 2) {
  $posts = (Get-MomentsVisualPostCandidates $frame $viewport $false).interactionPosts
  $out.scaledTargets = @($posts | ForEach-Object { $_.menuBounds.top + $_.menuBounds.height / 2 })
}`;
  });
  const script = path.join(dir, "probe.ps1");
  fs.writeFileSync(script, `﻿${MOMENTS_VISUAL_READONLY_POWERSHELL}
function Test-XiaoxiFlight { return $false }
$out = @{}
${lines.join("\n")}
$out | ConvertTo-Json -Compress
`, "utf8");
  run = spawnSync("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", script], { encoding: "utf8", timeout: 120000 });
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
assert.equal(run.status, 0, run.stderr || run.stdout);
const counts = JSON.parse(run.stdout.trim().split(/\r?\n/u).filter(Boolean).at(-1));
assert.equal(counts.threeComponents, 1, "three components of one button: one menu");
assert.equal(counts.twoButtons, 2, "one button per post: two menus");
assert.equal(counts.scaledFeed, 2, "200% dots are visible and text fragments are excluded");
assert.equal(counts.gutterEdges, 2, "read whole dots at 150% but require their centre inside the gutter");
assert.deepEqual(counts.scaledTargets, [527.5], "only the post with a visible avatar can be locked");
console.log("moments menu dots self-check passed: a button drawn in three components is one menu");
