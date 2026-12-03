const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { MOMENTS_VISUAL_ACTION_POWERSHELL: source } = require("./moments_visual_action_driver.dev.cjs");

// WeChat 4.2's "··" menu is read by its UI Automation names (赞 / 取消, 评论). On the dev PC the screen reading
// could not read 赞 there, so every like stopped at moments_menu_ambiguous (2026-12-02). This checks the rule that
// decides whether a menu found in the tree is the one this run opened, over measured and generated menus.
function extract(name) {
  const match = source.match(new RegExp(`function ${name}\\([\\s\\S]*?\\r?\\n\\}`, "u"));
  assert.ok(match, `${name} should be present`);
  return match[0];
}
const functions = ["Test-VisualBounds", "Test-VisualBoundsInside", "Test-VisualBoundsInsideWithTolerance", "Resolve-UiaTimelineMenu", "Test-UiaTimelineMenuDrawn"]
  .map(extract).join("\n\n");

// The read stays read-only and the action never trusts a tree menu without the check.
assert.doesNotMatch(extract("Get-UiaTimelineMenuSnapshot"), /SetCursorPos|mouse_event|Invoke-Visual|SendKeys|Keyboard|Clipboard/u);
assert.match(extract("Read-UiaTimelineMenu"), /Resolve-UiaTimelineMenu \(Get-UiaTimelineMenuSnapshot \$lock\) \$lock \$menu/u);
assert.match(extract("Read-OpenVisualMenu"), /\$uiaRead = Read-UiaTimelineMenu \$lock \$menu[\s\S]*verify_outcome[\s\S]*\$uiaAgain = Read-UiaTimelineMenu \$lock \$menu[\s\S]*if \(\$uiaRead\.ok\) \{/u);
// Review 2026-12-03: the named menu must also be drawn on screen.
assert.match(extract("Read-UiaTimelineMenu"), /Test-UiaTimelineMenuDrawn \$frame \$read\.menuSurface/u);

// Measured on WeChat 4.2.0.53 at 100 %, window at (0, 0): menu 747,675 181x36; 赞 747,675 90x36; 评论 838,675 90x36;
// the dots the probe found: left 929.5, middle 692.5.
function measured({ originX = 0, originY = 0, scale = 1, like = "赞", shift = [0, 0], extra = [], menuCount = 1, edit } = {}) {
  const s = (v) => v * scale;
  const box = (l, t, w, h) => ({ left: originX + s(l) + s(shift[0]), top: originY + s(t) + s(shift[1]), width: s(w), height: s(h) });
  const snapshot = {
    ok: true,
    menuCount,
    menuBounds: box(747, 675, 181, 36),
    buttons: [
      { name: like, bounds: box(747, 675, 90, 36), enabled: true, offscreen: false },
      { name: "", bounds: box(773, 683, 20, 20), enabled: true, offscreen: false },
      { name: "评论", bounds: box(838, 675, 90, 36), enabled: true, offscreen: false },
      ...extra.map((b) => ({ ...b, bounds: box(...b.box) }))
    ]
  };
  if (edit) edit(snapshot);
  const lock = {
    scale,
    windowRect: { Left: originX, Top: originY },
    relativeRenderPaneBounds: { left: s(300), top: s(32), width: s(812), height: s(720) }
  };
  const menu = { bounds: { left: s(929.5), top: s(680.5), width: s(36), height: s(24) }, centerY: s(692.5) };
  return { snapshot, lock, menu };
}

const cases = {
  measured: measured(),
  liked: measured({ like: "取消" }),
  movedWindow: measured({ originX: 2133, originY: 417 }),
  doubleScale: measured({ scale: 2, originX: -2560 }),
  ignoresOtherButtons: measured({ extra: [{ name: "分享", box: [700, 675, 40, 36], enabled: true, offscreen: false }] }),
  noMenu: measured({ menuCount: 0 }),
  twoMenus: measured({ menuCount: 2 }),
  unreadable: { snapshot: { ok: false, reason: "moments_uia_menu_unreadable" }, lock: measured().lock, menu: measured().menu },
  twoLikes: measured({ extra: [{ name: "赞", box: [760, 675, 20, 36], enabled: true, offscreen: false }] }),
  noComment: measured({ edit: (x) => { x.buttons = x.buttons.filter((b) => b.name !== "评论"); } }),
  swapped: measured({ edit: (x) => { const [l, , c] = x.buttons; [l.bounds, c.bounds] = [c.bounds, l.bounds]; } }),
  disabled: measured({ edit: (x) => { x.buttons[0].enabled = false; } }),
  offscreen: measured({ edit: (x) => { x.buttons[2].offscreen = true; } }),
  buttonOutsideMenu: measured({ edit: (x) => { x.buttons[2].bounds.left += 40; } }),
  // Another post's menu: a whole post higher, or the left edge where the dots are not.
  otherPost: measured({ shift: [0, -300] }),
  farLeft: measured({ shift: [-60, 0] }),
  overDots: measured({ shift: [20, 0] }),
  outsidePane: measured({ edit: (x) => { x.menuBounds.top = 10; } }),
  // Review 2026-12-03: a menu the tree marks off screen is not the one showing.
  menuOffscreen: measured({ edit: (x) => { x.menuOffscreen = true; } })
};

// Generated: the menu moved by (dx, dy) against the dots, the window anywhere, at 100 %, 125 %, 150 % or 200 %.
let seed = 20261202;
const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const generated = [];
for (let i = 0; i < 120; i++) {
  const scale = [1, 1.25, 1.5, 2][Math.floor(random() * 4)];
  const dx = Math.round(random() * 80 - 50);
  const dy = Math.round(random() * 70 - 35);
  const originX = Math.round(random() * 4000 - 2000);
  const originY = Math.round(random() * 1400 - 200);
  generated.push({ dx, dy, scale, ...measured({ scale, originX, originY, shift: [dx, dy] }) });
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-uia-menu-"));
let run;
try {
  const input = path.join(dir, "cases.json");
  fs.writeFileSync(input, JSON.stringify({ cases, generated }), "utf8");
  const script = path.join(dir, "probe.ps1");
  fs.writeFileSync(script, `﻿[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
${functions}
function ConvertTo-Hash($value) {
  if ($value -is [System.Management.Automation.PSCustomObject]) {
    $hash = @{}; foreach ($p in $value.PSObject.Properties) { $hash[$p.Name] = ConvertTo-Hash $p.Value }; return $hash
  }
  if ($value -is [System.Array]) { return ,@($value | ForEach-Object { ConvertTo-Hash $_ }) }
  return $value
}
$data = ConvertTo-Hash (Get-Content -Raw -Encoding UTF8 "${input.replace(/\\/gu, "/")}" | ConvertFrom-Json)
$out = @{ cases = @{}; generated = @() }
foreach ($name in $data.cases.Keys) { $c = $data.cases[$name]; $out.cases[$name] = Resolve-UiaTimelineMenu $c.snapshot $c.lock $c.menu }
foreach ($c in $data.generated) { $out.generated += ,(Resolve-UiaTimelineMenu $c.snapshot $c.lock $c.menu) }
# Drawn: the measured menu grey (77,81,84) with white text strokes; the feed (white, a photo); a menu half drawn.
function New-DrawnFrame([int[]]$fill, [double]$share) {
  $width = 200; $height = 40; $stride = $width * 4; $bytes = New-Object byte[] ($stride * $height)
  for ($y = 0; $y -lt $height; $y++) { for ($x = 0; $x -lt $width; $x++) {
    $o = ($y * $stride) + ($x * 4)
    $colour = $(if ($x -lt $width * $share) { $fill } else { @(250, 250, 250) })
    if (($x % 23) -eq 0 -or ($y % 17) -eq 0) { $colour = @(255, 255, 255) }
    $bytes[$o] = $colour[2]; $bytes[$o + 1] = $colour[1]; $bytes[$o + 2] = $colour[0]; $bytes[$o + 3] = 255 } }
  return @{ bytes = $bytes; stride = $stride; width = $width; height = $height }
}
$box = @{ left = 0.0; top = 0.0; width = 200.0; height = 40.0 }
$out.drawn = @{
  menu = Test-UiaTimelineMenuDrawn (New-DrawnFrame @(77, 81, 84) 1.0) $box
  feed = Test-UiaTimelineMenuDrawn (New-DrawnFrame @(250, 250, 250) 1.0) $box
  greenPhoto = Test-UiaTimelineMenuDrawn (New-DrawnFrame @(40, 120, 60) 1.0) $box
  halfDrawn = Test-UiaTimelineMenuDrawn (New-DrawnFrame @(77, 81, 84) 0.45) $box
  offFrame = Test-UiaTimelineMenuDrawn (New-DrawnFrame @(77, 81, 84) 1.0) @{ left = 150.0; top = 0.0; width = 200.0; height = 40.0 }
}
$out | ConvertTo-Json -Compress -Depth 8
`, "utf8");
  run = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { encoding: "utf8", timeout: 120000 });
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
assert.equal(run.status, 0, run.stderr || run.stdout);
const out = JSON.parse(run.stdout.trim().split(/\r?\n/u).filter(Boolean).at(-1));
const near = (a, b) => Math.abs(a - b) < 0.01;

// The measured menu: 赞 at its window-relative place, the menu surface the click check is given.
const m = out.cases.measured;
assert.equal(m.ok, true, JSON.stringify(m));
assert.equal(m.menuState, "赞");
assert.ok(near(m.like.centerX, 792) && near(m.like.centerY, 693), JSON.stringify(m.like));
assert.ok(near(m.comment.centerX, 883), JSON.stringify(m.comment));
assert.deepEqual(m.menuSurface, { left: 747, top: 675, width: 181, height: 36 });
assert.equal(m.diagnostics.likeResolutionMode, "uia_name");
assert.equal(out.cases.liked.menuState, "取消", "an already liked post reads 取消");
assert.equal(out.cases.ignoresOtherButtons.ok, true, "other buttons are not entries");
assert.deepEqual(out.drawn, { menu: true, feed: false, greenPhoto: false, halfDrawn: false, offFrame: false }, "the menu counts only where its grey is drawn");

// Window-relative results do not depend on where the window is; at 200 % they are twice the 100 % ones.
for (const key of ["like", "comment"]) {
  assert.ok(near(out.cases.movedWindow[key].centerX, m[key].centerX) && near(out.cases.movedWindow[key].centerY, m[key].centerY));
  assert.ok(near(out.cases.doubleScale[key].centerX, 2 * m[key].centerX) && near(out.cases.doubleScale[key].centerY, 2 * m[key].centerY));
}

for (const [name, reason] of Object.entries({
  noMenu: "moments_uia_menu_missing",
  twoMenus: "moments_uia_menu_ambiguous",
  unreadable: "moments_uia_menu_unreadable",
  twoLikes: "moments_uia_menu_entries_ambiguous",
  noComment: "moments_uia_menu_entries_ambiguous",
  swapped: "moments_uia_menu_entries_ambiguous",
  disabled: "moments_uia_menu_entry_invalid",
  offscreen: "moments_uia_menu_entry_invalid",
  buttonOutsideMenu: "moments_uia_menu_entry_invalid",
  otherPost: "moments_uia_menu_not_at_dots",
  farLeft: "moments_uia_menu_not_at_dots",
  overDots: "moments_uia_menu_not_at_dots",
  outsidePane: "moments_uia_menu_outside_pane",
  menuOffscreen: "moments_uia_menu_offscreen"
})) {
  assert.equal(out.cases[name].ok, false, `${name} must not be trusted`);
  assert.equal(out.cases[name].reason, reason, `${name}: ${JSON.stringify(out.cases[name])}`);
}

// Property: a generated menu is trusted exactly when its right edge is within 24 px left / 8 px right of the dots'
// left edge and the dots' middle is within its height (2 px slack), all in scaled pixels; then 赞 is inside it.
assert.equal(out.generated.length, generated.length);
let trusted = 0;
generated.forEach((g, i) => {
  const r = out.generated[i];
  // Menu right edge 928 + dx against dots left 929.5; dots middle 692.5 against menu 675 + dy .. 711 + dy.
  const expected = g.dx >= -22 && g.dx <= 9 && g.dy >= -20 && g.dy <= 19;
  assert.equal(r.ok, expected, `dx ${g.dx} dy ${g.dy} scale ${g.scale}: ${JSON.stringify(r)}`);
  if (r.ok) {
    trusted += 1;
    const surface = r.menuSurface;
    assert.ok(r.like.centerX > surface.left && r.like.centerX < surface.left + surface.width / 2, "赞 is the left half");
    assert.ok(r.like.centerY > surface.top && r.like.centerY < surface.top + surface.height);
  }
});
assert.ok(trusted > 10 && trusted < generated.length - 10, `both outcomes generated (${trusted} trusted)`);
console.log(`moments UIA menu self-check passed: ${Object.keys(cases).length} cases, ${generated.length} generated menus`);
