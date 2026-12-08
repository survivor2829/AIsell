const assert = require("node:assert/strict");
const { SPRITE_WINDOW, SPRITE_FLOOR_GAP, spriteGround, spritePosition } = require("./floating-progress-window.cjs");

const bounds = { x: 0, y: 0, width: 1920, height: 1080 };
// A visible 48 px taskbar at the bottom: 小玺 stands right on top of it.
const withTaskbar = { bounds, workArea: { x: 0, y: 0, width: 1920, height: 1032 } };
assert.equal(spriteGround(withTaskbar) + SPRITE_WINDOW.height, 1032);
// An auto-hidden or misreported taskbar (customer PC 2026-11-09): the work area is the whole screen, so the
// place the taskbar pops up stays clear.
const hidden = { bounds, workArea: { ...bounds } };
assert.equal(spriteGround(hidden) + SPRITE_WINDOW.height, 1080 - SPRITE_FLOOR_GAP);
// A tall taskbar keeps the work area as the floor; a second screen above the first works the same way.
assert.equal(spriteGround({ bounds, workArea: { x: 0, y: 0, width: 1920, height: 980 } }) + SPRITE_WINDOW.height, 980);
assert.equal(spriteGround({ bounds: { x: 0, y: -900, width: 1600, height: 900 }, workArea: { x: 0, y: -900, width: 1600, height: 900 } }), -SPRITE_FLOOR_GAP - SPRITE_WINDOW.height);
// Older callers pass only a work area.
assert.equal(spriteGround({ x: 0, y: 0, width: 1920, height: 1032 }), 1032 - SPRITE_WINDOW.height);
// A tiny screen never puts 小玺 above the top edge.
assert.equal(spriteGround({ bounds: { x: 0, y: 0, width: 800, height: 300 }, workArea: { x: 0, y: 0, width: 800, height: 300 } }), 0);
assert.deepEqual(spritePosition(hidden, { x: 5000 }), { x: 1920 - SPRITE_WINDOW.width - SPRITE_WINDOW.rightGap, y: spriteGround(hidden) }, "a saved place off this screen is not used");
assert.equal(spritePosition(withTaskbar, { x: 300 }).x, 300);
// During a task 小玺 lets the pointer through where WeChat is put: the work area's top-left 1120×760, or the
// whole work area on a small screen (a 225% laptop, 1120×720 logical: WeChat filled it, 小玺 stood on its input box).
{
  const { insideWechatAutomationArea: inside } = require("./floating-progress-window.cjs");
  const wechat = { width: 1120, height: 760 };
  const big = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }], small = [{ workArea: { x: 0, y: 0, width: 1120, height: 720 } }];
  assert.equal(inside({ x: 728, y: 684 }, small, wechat), true, "the input box of a full-screen WeChat (5a711219)");
  assert.equal(inside({ x: 1500, y: 900 }, big, wechat), false, "beside WeChat on a big screen 小玺 stays clickable");
  assert.equal(inside({ x: 1119, y: 759 }, big, wechat), true);
  assert.equal(inside({ x: 1120, y: 100 }, big, wechat), false);
  assert.equal(inside({ x: 2000, y: 100 }, [...big, { workArea: { x: 1920, y: 0, width: 1920, height: 1040 } }], wechat), true, "WeChat may be on another screen");
  assert.equal(inside({ x: 10, y: 10 }, [], wechat), false);
}
// 小玺 tucks away during a task only where it covers WeChat (90bd8730: drawn over the send button).
{
  const { spriteCoversWechat: covers } = require("./floating-progress-window.cjs");
  const wechat = { width: 1120, height: 760 };
  const small = { x: 0, y: 0, width: 1120, height: 720 }, big = { x: 0, y: 0, width: 1920, height: 1040 };
  assert.equal(covers({ x: 667, y: 460 }, null, false, small, wechat), true, "the 225% laptop: 小玺 stood on the send button");
  assert.equal(covers({ x: 1514, y: 780 }, null, false, big, wechat), false, "beside WeChat on a big screen: left where it is");
  assert.equal(covers({ x: 1000, y: 780 }, null, false, big, wechat), false, "below WeChat's 760: free");
  assert.equal(covers({ x: 1000, y: 700 }, null, false, big, wechat), true);
  assert.equal(covers({ x: -100, y: 460 }, "left", false, small, wechat), false, "tucked: a strip, no bubble");
  assert.equal(covers({ x: 0, y: 460 }, "left", true, small, wechat), true, "leaning out over WeChat");
  const { spriteSafePosition } = require("./floating-progress-window.cjs");
  assert.equal(spriteSafePosition([{ workArea: small }], wechat, { x: 667, y: 460 }), null);
  assert.deepEqual(spriteSafePosition([{ workArea: small }, { workArea: { ...big, x: 1120 } }], wechat, { x: 667, y: 460 }),
    { x: 1120 + 1514, y: 1040 - 260 });
  // A laptop (user 2026-12-07「宠物始终在」): the whole window does not fit right of WeChat, 小玺 alone does.
  const { spriteCompactPosition: compact, SPRITE_COMPACT } = require("./floating-progress-window.cjs");
  const laptop = { x: 0, y: 0, width: 1280, height: 688 }, laptop1366 = { x: 0, y: 0, width: 1366, height: 728 };
  assert.equal(spriteSafePosition([{ workArea: laptop }], wechat, { x: 874, y: 428 }), null, "1920 at 150%: the 400 px window does not fit");
  assert.deepEqual(compact([{ workArea: laptop }], wechat), { x: 1280 - SPRITE_COMPACT.width - 6, y: 688 - 260 });
  assert.deepEqual(compact([{ workArea: laptop1366 }], wechat), { x: 1366 - SPRITE_COMPACT.width - 6, y: 728 - 260 });
  for (const workArea of [laptop, laptop1366]) {
    const at = compact([{ workArea }], wechat);
    assert.equal(covers(at, null, false, workArea, { width: wechat.width + 6, height: wechat.height + 6 }), false, "clear of WeChat with the rounding margin");
    assert.ok(at.x + SPRITE_COMPACT.width <= workArea.width, "whole of it on screen");
  }
  assert.equal(compact([{ workArea: small }], wechat), null, "225%: WeChat fills the screen, the tray it is");
  assert.equal(compact([{ workArea: { x: 0, y: 0, width: 1270, height: 688 } }], wechat), null, "a few pixels short: never over WeChat");
  assert.deepEqual(compact([{ workArea: small }, { workArea: laptop }], wechat), { x: 1280 - SPRITE_COMPACT.width - 6, y: 688 - 260 }, "the next screen");
  // Tier 3 top thin strip on narrow / high-DPI screens (< 1278 px, e.g. 1260x840@200%, 1120x720@225%):
  // sits strictly above WeChat's header band (y + height <= 34) and clear of search/chrome on 1120+.
  const { SPRITE_STRIP, spriteStripBounds: strip } = require("./floating-progress-window.cjs");
  assert.equal(SPRITE_STRIP.height, 30);
  const zhuxinshui = { x: 0, y: 0, width: 1260, height: 792 };
  const s1260 = strip([{ workArea: zhuxinshui }]);
  assert.deepEqual(s1260, { x: 400, y: 0, width: 460, height: 30 });
  assert.ok(s1260.y + s1260.height <= 34, "strictly above WeChat header OCR band");
  assert.ok(s1260.x > 310 && s1260.x + s1260.width < 980, "clear of WeChat search box and window chrome");
  const s1120 = strip([{ workArea: small }]);
  assert.deepEqual(s1120, { x: 330, y: 0, width: 460, height: 30 });
  assert.ok(s1120.y + s1120.height <= 34 && s1120.x > 310 && s1120.x + s1120.width < 980);
  for (const area of [{ x: 0, y: 0, width: 1024, height: 768 }, { x: 0, y: 0, width: 800, height: 600 }, { x: 0, y: 0, width: 400, height: 600 }]) {
    const b = strip([{ workArea: area }]);
    assert.equal(b.height, 30);
    assert.ok(b.y === area.y && b.y + b.height <= 34);
    assert.ok(b.x >= area.x && b.x + b.width <= area.x + area.width);
  }
  assert.equal(strip([], wechat), null);
}
console.log("sprite floor self-check passed");
