const FLOATING_PROGRESS_WINDOW = Object.freeze({
  width: 292,
  height: 286,
  rightGap: 22
});

function floatingProgressPosition(workArea) {
  return {
    x: Math.round(Number(workArea?.x) || 0)
      + Math.round(Number(workArea?.width) || 0)
      - FLOATING_PROGRESS_WINDOW.width
      - FLOATING_PROGRESS_WINDOW.rightGap,
    y: Math.round(Number(workArea?.y) || 0)
      + Math.round(((Number(workArea?.height) || 0) - FLOATING_PROGRESS_WINDOW.height) / 2)
  };
}

// The mascot (user decisions 2026-11-08): a transparent always-on window, the pet at its right and its
// speech bubble to the left, standing on the bottom edge of the screen. Only its left-right place is kept.
const SPRITE_WINDOW = Object.freeze({ width: 400, height: 260, rightGap: 6 });

function spriteArea(workArea) {
  return { x: Math.round(Number(workArea?.x) || 0), y: Math.round(Number(workArea?.y) || 0), width: Math.round(Number(workArea?.width) || 0), height: Math.round(Number(workArea?.height) || 0) };
}
// 小玺 always lands where the whole of it can be seen (customer PC 2026-11-09: it fell behind a dark
// taskbar and was gone). Windows can report the space above the taskbar as the whole screen (an
// auto-hidden or misreported taskbar), so the floor also keeps a taskbar's height clear of the screen's
// bottom edge when no taskbar is reported there. Takes a display ({ bounds, workArea }) or, from older callers, just a work area.
const SPRITE_FLOOR_GAP = 64;
function spriteFloor(display) {
  const area = spriteArea(display?.workArea || display), bottom = area.y + area.height;
  if (!display?.bounds) return bottom;
  const screen = spriteArea(display.bounds);
  // Nothing taken off the bottom: an auto-hidden taskbar pops up there, so leave room for it.
  return bottom >= screen.y + screen.height ? screen.y + screen.height - SPRITE_FLOOR_GAP : bottom;
}
function spriteGround(display) {
  const area = spriteArea(display?.workArea || display);
  return Math.max(area.y, spriteFloor(display) - SPRITE_WINDOW.height);
}
// 小玺 is drawn at the right end of its window (the bubble on its left). Tucked against a side of the
// screen (customer feedback 2026-11-12「悬浮宠物碍事…靠近左右侧贴边隐藏」) only a strip of it shows;
// with the pointer on that strip it leans out whole. Tucked on the left the window's layout is mirrored
// (小玺 at the window's left end, the bubble on its right), so leaning out keeps the bubble on screen.
const SPRITE_PET = Object.freeze({ left: SPRITE_WINDOW.width - 146, width: 146, peek: 46 });
function spriteDockX(workArea, side, revealed = false) {
  const area = spriteArea(workArea), screenRight = area.x + area.width;
  if (side === "left") return revealed ? area.x : area.x - SPRITE_PET.width + SPRITE_PET.peek;
  return revealed ? screenRight - SPRITE_WINDOW.width - SPRITE_WINDOW.rightGap : screenRight - SPRITE_PET.left - SPRITE_PET.peek;
}
// Where 小玺 itself is on screen for a window at x: [left, right).
function spritePetSpan(x, side = null) {
  const left = side === "left" ? x : x + SPRITE_PET.left;
  return { left, right: left + SPRITE_PET.width };
}
// An outward drag must end at the edge. Grabbing the visible strip and pulling inward can leave
// most of the pet off-screen at release, so the window overhang alone cannot indicate a tuck.
function spriteDockSide(workArea, x, startX, cursorX) {
  const area = spriteArea(workArea), pet = spritePetSpan(x);
  const edgeZone = 8, right = area.x + area.width, movement = cursorX - startX;
  if (movement <= -edgeZone && cursorX >= area.x && cursorX < area.x + edgeZone && pet.left < area.x - 20) return "left";
  if (movement >= edgeZone && cursorX >= right - edgeZone && cursorX < right && pet.right > right + 20) return "right";
  return null;
}
function spritePosition(display, saved = null) {
  const area = spriteArea(display?.workArea || display), right = area.x + area.width - SPRITE_WINDOW.width - SPRITE_WINDOW.rightGap;
  if (["left", "right"].includes(saved?.dock)) return { x: spriteDockX(area, saved.dock), y: spriteGround(display) };
  const onScreen = Number.isFinite(saved?.x) && saved.x >= area.x && saved.x <= right;
  return { x: onScreen ? Math.round(saved.x) : right, y: spriteGround(display) };
}
// It strolls on the right half only: WeChat sits at the top left and its automation reads that part of the screen.
function spriteWalkRange(workArea, currentX) {
  const area = spriteArea(workArea);
  return { min: Math.min(Math.round(currentX), area.x + Math.round(area.width / 2)), max: area.x + area.width - SPRITE_WINDOW.width - SPRITE_WINDOW.rightGap };
}
// True when the point is where the automation puts WeChat's main window: the top-left of a display's
// work area, at most wechatArea (logical pixels) in size. 小玺 lets the pointer through there during a task.
function insideWechatAutomationArea(point, displays, wechatArea) {
  return (displays || []).some((display) => {
    const area = display?.workArea;
    return Boolean(area) && point.x >= area.x && point.x < area.x + Math.min(area.width, wechatArea.width)
      && point.y >= area.y && point.y < area.y + Math.min(area.height, wechatArea.height);
  });
}
// Whether 小玺's window at (x, y) covers the place WeChat is put for automation on that display. Tucked
// against a side only a strip of 小玺 shows and its bubble is hidden: that never covers WeChat's chat.
function spriteCoversWechat({ x, y }, dock, revealed, workArea, wechatArea) {
  if (dock && !revealed) return false;
  const area = spriteArea(workArea);
  const right = area.x + Math.min(area.width, wechatArea.width), bottom = area.y + Math.min(area.height, wechatArea.height);
  return x < right && x + SPRITE_WINDOW.width > area.x && y < bottom && y + SPRITE_WINDOW.height > area.y;
}

function spriteOverlapsWechat(position, display, wechatArea) {
  // The Win32 adapter allows a few pixels of rounding at each edge of the stable window.
  const protectedArea = { width: wechatArea.width + SPRITE_WINDOW.rightGap, height: wechatArea.height + SPRITE_WINDOW.rightGap };
  return spriteCoversWechat(position, null, false, display.workArea, protectedArea);
}

function spriteFitsOutsideWechat(position, display, wechatArea) {
  const { x, y, width, height } = spriteArea(display.workArea);
  return position.x >= x && position.y >= y
    && position.x + SPRITE_WINDOW.width <= x + width
    && position.y + SPRITE_WINDOW.height <= y + height
    && !spriteOverlapsWechat(position, display, wechatArea);
}

function spriteSafePosition(displays, wechatArea, preferred) {
  if (displays.some((display) => spriteFitsOutsideWechat(preferred, display, wechatArea))) return preferred;
  for (const display of displays) {
    const position = spritePosition(display);
    if (spriteFitsOutsideWechat(position, display, wechatArea)) return position;
  }
  return null;
}

// 小玺 on its own, no card beside it (user 2026-12-07「宠物始终在…放到最右边，不会挡到微信触达」): on a
// laptop (1920 at 150% = 1280 logical, 1366 at 100%) the 400 px window does not fit right of WeChat's
// 1120 px and 小玺 used to disappear into the tray, where nobody looked. 小玺 itself is SPRITE_PET.width
// wide: a window that narrow stands at the bottom-right corner, clear of WeChat, with a short card above
// its head. The same protected margin as spriteOverlapsWechat. Null when even that does not fit (a
// screen narrower than about 1280: WeChat fills it, and 小玺 would stand on its send button).
const SPRITE_COMPACT = Object.freeze({ width: SPRITE_PET.width, height: SPRITE_WINDOW.height });
function spriteCompactPosition(displays, wechatArea) {
  for (const display of displays || []) {
    const area = spriteArea(display?.workArea);
    const position = { x: area.x + area.width - SPRITE_COMPACT.width - SPRITE_WINDOW.rightGap, y: spriteGround(display) };
    if (position.x < area.x || position.y < area.y) continue;
    const wechatRight = area.x + Math.min(area.width, wechatArea.width + SPRITE_WINDOW.rightGap);
    const wechatBottom = area.y + Math.min(area.height, wechatArea.height + SPRITE_WINDOW.rightGap);
    if (position.x >= wechatRight || position.y >= wechatBottom) return position;
  }
  return null;
}

const SPRITE_STRIP = Object.freeze({ minWidth: 280, maxWidth: 460, height: 30, sideReserve: 200, minMargin: 8 });
function spriteStripBounds(displays) {
  const display = (displays || []).find((item) => {
    const area = spriteArea(item?.workArea);
    return area.width > 0 && area.height > 0;
  });
  if (!display) return null;
  const area = spriteArea(display.workArea);
  const maxFit = Math.max(120, area.width - SPRITE_STRIP.minMargin * 2);
  const width = Math.min(maxFit, Math.min(SPRITE_STRIP.maxWidth, Math.max(SPRITE_STRIP.minWidth, area.width - SPRITE_STRIP.sideReserve)));
  const x = area.x + Math.round((area.width - width) / 2);
  return { x, y: area.y, width, height: SPRITE_STRIP.height };
}

module.exports = {
  insideWechatAutomationArea,
  spriteCoversWechat,
  spriteOverlapsWechat,
  spriteFitsOutsideWechat,
  spriteSafePosition,
  SPRITE_COMPACT,
  spriteCompactPosition,
  SPRITE_STRIP,
  spriteStripBounds,
  FLOATING_PROGRESS_WINDOW,
  floatingProgressPosition,
  SPRITE_WINDOW,
  SPRITE_FLOOR_GAP,
  spriteGround,
  spritePosition,
  spriteDockX,
  spriteDockSide,
  spritePetSpan,
  spriteWalkRange
};
