// Deleting a friend by looking at the screen, for a WeChat that gives no UI Automation tree (user 2026-11-26:
// b070e34b, 4.2.0.52 on a 200% laptop, showed only its outer window, so the UIA steps in wechat_delete_contact.cjs
// found nothing; touch kept working there because it reads the screen). Same path as the UIA steps, read the way
// touch reads: screen copy (wechat_screen_pixels.cjs) and Windows OCR (wechat_screen_ocr.cjs).
//
// prepare: the open chat (opened and title-checked by the caller with touch's own search) → its "…" (聊天信息) →
// the one member left of 添加 → profile card: the name, and the 微信号 when the list has one → the card's "…" →
// 删除联系人 → the confirm naming this person. Nothing is deleted. commit: the same confirm read again, its 删除
// pressed, then the card and the confirm must be gone. Every press first checks nobody else used the mouse or
// keyboard since our own last input. Anything that does not match closes what we opened (WM_CLOSE, never Esc:
// Esc hides WeChat 4) and stops.
//
// 1.3.76 (b070e34b field run on 1.3.75, user: "我们的AI呢？"): Windows' OCR joined a label with its neighbour into one
// line (the member's name and 添加 read as "钱总一添加") and cannot read emoji in a name (秋🌸花姐 in the confirm), and
// every whole-line comparison then missed. Labels are now found by their own characters inside a line (Find-Label),
// names are compared by their letters and digits only (Core), and when the screen still cannot be read the picture
// goes to the same vision model touch uses (Ask-Eyes → wechat-vision-check.cjs deleteStep). The model only lists what
// it sees; the code picks the one element and every identity check stays as it is.
const { WECHAT_SCREEN_PIXELS_POWERSHELL } = require("./wechat_screen_pixels.cjs");
const { WECHAT_SCREEN_OCR_POWERSHELL } = require("./wechat_screen_ocr.cjs");
const { WECHAT_HEADER_BOUNDS_POWERSHELL } = require("./wechat_header_title.cjs");

const VISUAL_DELETE_SCRIPT = String.raw`
$ErrorActionPreference = "Stop"
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
${WECHAT_SCREEN_PIXELS_POWERSHELL}
${WECHAT_SCREEN_OCR_POWERSHELL}
${WECHAT_HEADER_BOUNDS_POWERSHELL}
if (-not ("XiaoxiVisualDelete" -as [type])) {
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;
public static class XiaoxiVisualDelete {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  public static int[] Cursor() { POINT p; return GetCursorPos(out p) ? new[] { p.X, p.Y } : new[] { int.MinValue, int.MinValue }; }
  // A key or mouse button held right now.
  public static bool AnyKeyDown() { for (int vk = 1; vk < 255; vk++) { if ((GetAsyncKeyState(vk) & 0x8000) != 0) return true; } return false; }
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  // Which process owns the top-level window under a screen point.
  // The top-level window under a screen point (to tell the card from the chat window drawn over it).
  public static long RootAt(int x, int y) { var p = new POINT { X = x, Y = y }; return GetAncestor(WindowFromPoint(p), 2).ToInt64(); }
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  // Above every other window without moving it: briefly topmost, then back to normal (another program's window may not
  // be brought forward with SetForegroundWindow alone).
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
  // A window already always-on-top keeps that: it is only brought to the top of its layer.
  public static void Lift(IntPtr h) {
    if ((GetWindowLong(h, -20) & 0x8) != 0) { SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x0013); return; }
    SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, 0x0013); SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, 0x0013);
  }
  public static uint OwnerAt(int x, int y) { var p = new POINT { X = x, Y = y }; IntPtr root = GetAncestor(WindowFromPoint(p), 2); uint pid; GetWindowThreadProcessId(root, out pid); return pid; }
  public static uint LastInput() { var i = new LASTINPUTINFO(); i.cbSize = (uint)Marshal.SizeOf(i);
    if (Environment.GetEnvironmentVariable("XIAOXI_UNATTENDED_INPUT") == "1") return 1u; return GetLastInputInfo(ref i) ? i.dwTime : UInt32.MaxValue; }
  public static List<long> Windows(uint pid) {
    var list = new List<long>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && IsWindowVisible(h)) list.Add(h.ToInt64()); return true; }, IntPtr.Zero);
    return list;
  }
  // Every "…" (three small dark dots in a row, equal size and spacing) in a region of a bitmap, as centres.
  public static List<int[]> Dots(Bitmap b, int left, int top, int width, int height) {
    int right = Math.Min(b.Width, left + width), bottom = Math.Min(b.Height, top + height);
    left = Math.Max(0, left); top = Math.Max(0, top);
    var seen = new bool[b.Width, b.Height];
    var blobs = new List<int[]>();
    for (int y = top; y < bottom; y++) for (int x = left; x < right; x++) {
      if (seen[x, y] || !Dark(b.GetPixel(x, y))) continue;
      int minX = x, maxX = x, minY = y, maxY = y, count = 0;
      var stack = new Stack<Point>(); stack.Push(new Point(x, y)); seen[x, y] = true;
      while (stack.Count > 0 && count < 400) {
        var p = stack.Pop(); count++;
        minX = Math.Min(minX, p.X); maxX = Math.Max(maxX, p.X); minY = Math.Min(minY, p.Y); maxY = Math.Max(maxY, p.Y);
        foreach (var q in new[] { new Point(p.X + 1, p.Y), new Point(p.X - 1, p.Y), new Point(p.X, p.Y + 1), new Point(p.X, p.Y - 1) })
          if (q.X >= left && q.X < right && q.Y >= top && q.Y < bottom && !seen[q.X, q.Y] && Dark(b.GetPixel(q.X, q.Y))) { seen[q.X, q.Y] = true; stack.Push(q); }
      }
      int w = maxX - minX + 1, h = maxY - minY + 1;
      if (w >= 2 && h >= 2 && w <= 9 && h <= 9 && Math.Abs(w - h) <= 2) blobs.Add(new[] { (minX + maxX) / 2, (minY + maxY) / 2, w });
    }
    blobs.Sort((a, c) => a[0].CompareTo(c[0]));
    var found = new List<int[]>();
    for (int i = 0; i < blobs.Count; i++) for (int j = i + 1; j < blobs.Count; j++) {
      int gap = blobs[j][0] - blobs[i][0];
      if (gap < blobs[i][2] + 1 || gap > blobs[i][2] * 4 + 4 || Math.Abs(blobs[j][1] - blobs[i][1]) > 1) continue;
      for (int k = j + 1; k < blobs.Count; k++) {
        if (Math.Abs(blobs[k][0] - blobs[j][0] - gap) > 1 || Math.Abs(blobs[k][1] - blobs[i][1]) > 1) continue;
        if (Math.Abs(blobs[k][2] - blobs[i][2]) > 1 || Math.Abs(blobs[j][2] - blobs[i][2]) > 1) continue;
        found.Add(new[] { blobs[j][0], blobs[j][1] });
      }
    }
    return found;
  }
  // The block (an avatar) nearest left of x0 in rows top..bottom: columns holding non-background pixels, grouped.
  public static int[] BlockLeftOf(Bitmap b, int x0, int top, int bottom) {
    Color bg = b.GetPixel(Math.Max(0, x0 - 2), Math.Max(0, top));
    int right = -1, left = -1;
    for (int x = Math.Min(b.Width - 1, x0 - 4); x >= 0; x--) {
      bool ink = false;
      for (int y = Math.Max(0, top); y <= Math.Min(b.Height - 1, bottom); y++) { Color c = b.GetPixel(x, y); if (Math.Abs(c.R - bg.R) + Math.Abs(c.G - bg.G) + Math.Abs(c.B - bg.B) > 60) { ink = true; break; } }
      if (ink && right < 0) right = x;
      if (!ink && right >= 0) { left = x + 1; break; }
    }
    if (right < 0 || left < 0) return null;
    int t = -1, bm = -1;
    for (int y = Math.Max(0, top); y <= Math.Min(b.Height - 1, bottom); y++) {
      bool ink = false;
      for (int x = left; x <= right; x++) { Color c = b.GetPixel(x, y); if (Math.Abs(c.R - bg.R) + Math.Abs(c.G - bg.G) + Math.Abs(c.B - bg.B) > 60) { ink = true; break; } }
      if (ink) { if (t < 0) t = y; bm = y; }
    }
    return t < 0 ? null : new[] { left, t, right, bm };
  }
  static bool Dark(Color c) { return c.R < 140 && c.G < 140 && c.B < 140 && Math.Abs(c.R - c.G) < 30 && Math.Abs(c.G - c.B) < 30; }
}
// Every mouse or keyboard event while a delete runs, except our own marked presses (see Lease-Broken). Counts only:
// no key, text or point is kept. Unattended runs (XIAOXI_UNATTENDED_INPUT=1) never count anything.
public static class XiaoxiDeleteInputGuard {
  delegate IntPtr HookProc(int code, IntPtr message, IntPtr data);
  [StructLayout(LayoutKind.Sequential)] struct MouseData { public int X, Y; public uint MouseInfo, Flags, Time; public UIntPtr Extra; }
  [StructLayout(LayoutKind.Sequential)] struct Msg { public IntPtr Hwnd; public uint Message; public IntPtr W, L; public uint Time; public int X, Y; }
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int hook, HookProc callback, IntPtr module, uint thread);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
  [DllImport("user32.dll")] static extern int GetMessage(out Msg message, IntPtr hwnd, uint min, uint max);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
  public static readonly UIntPtr Marker = new UIntPtr(0x58564445u);
  static readonly bool Unattended = Environment.GetEnvironmentVariable("XIAOXI_UNATTENDED_INPUT") == "1";
  static readonly HookProc mouse = OnMouse, keyboard = OnKeyboard;
  static readonly System.Threading.ManualResetEventSlim ready = new System.Threading.ManualResetEventSlim(false);
  static System.Threading.Thread worker;
  static volatile bool started;
  static int external, ignored;
  public static int Ignored { get { return System.Threading.Volatile.Read(ref ignored); } }
  // The first such event, by kind only (mouse_move / mouse_0x201 / key), and whether software injected it.
  public static volatile string First = "";
  public static int External { get { return System.Threading.Volatile.Read(ref external); } }
  public static bool Available { get { return started && worker != null && worker.IsAlive; } }
  public static bool Start() {
    if (worker != null) return Available;
    worker = new System.Threading.Thread(Run) { IsBackground = true };
    worker.Start();
    ready.Wait(3000);
    return Available;
  }
  static void Run() {
    IntPtr module = GetModuleHandle(null);
    IntPtr m = SetWindowsHookEx(14, mouse, module, 0), k = SetWindowsHookEx(13, keyboard, module, 0);
    started = m != IntPtr.Zero && k != IntPtr.Zero;
    ready.Set();
    if (!started) return;
    Msg msg; while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) { }
  }
  // Never throws: an exception on this thread would end the whole delete without a result.
  static IntPtr OnMouse(int code, IntPtr message, IntPtr data) {
    try {
      if (code >= 0 && !Unattended) {
        var e = (MouseData)Marshal.PtrToStructure(data, typeof(MouseData)); uint flags = e.Flags; UIntPtr extra = e.Extra;
        if (!((flags & 1u) != 0 && extra == Marker)) {
          if (System.Threading.Interlocked.Increment(ref external) == 1) First = (message.ToInt32() == 0x200 ? "mouse_move" : "mouse_0x" + message.ToInt32().ToString("x")) + ((flags & 1u) != 0 ? "_injected" : "");
        }
      }
    } catch { System.Threading.Interlocked.Increment(ref external); }
    return CallNextHookEx(IntPtr.Zero, code, message, data);
  }
  static IntPtr OnKeyboard(int code, IntPtr message, IntPtr data) {
    try { if (code >= 0 && !Unattended) {
      int vk = Marshal.ReadInt32(data, 0); bool injected = (Marshal.ReadInt32(data, 8) & 0x10) != 0;
      bool down = message.ToInt32() == 0x100 || message.ToInt32() == 0x104;
      // VK_NONAME (0xFC) sent by software is no key at all: 微信输入法 (WeType) sends it when a card or menu takes the
      // focus (dev machine, 2026-11-26, every run at the same step). It types nothing, so it is only counted.
      if (injected && vk == 0xFC) { if (down) System.Threading.Interlocked.Increment(ref ignored); }
      else if (System.Threading.Interlocked.Increment(ref external) == 1) First = "key" + (injected ? "_injected_0x" + vk.ToString("x") : "");
    } } catch { System.Threading.Interlocked.Increment(ref external); }
    return CallNextHookEx(IntPtr.Zero, code, message, data);
  }
}
"@
}
[void][XiaoxiVisualDelete]::SetProcessDPIAware()
$phase = [string]$env:XIAOXI_VDEL_PHASE
$name = [string]$env:XIAOXI_DELETE_NAME
$wechatId = [string]$env:XIAOXI_DELETE_WECHAT_ID
$uniqueName = $env:XIAOXI_DELETE_UNIQUE_NAME -eq "1"
# The chat title could not be confirmed: only an exactly matching 微信号 on the card lets the delete go on.
$requireId = $env:XIAOXI_DELETE_REQUIRE_ID -eq "1"
$confirm = $env:XIAOXI_DELETE_CONFIRM -eq "1"
$mainHwnd = [int64]$env:XIAOXI_EXPECTED_HWND
$pid0 = [uint32]$env:XIAOXI_EXPECTED_PID
$engine = Initialize-XiaoxiOcr
function Out-Result($ok, $stage, $reason, $extra = @{}) {
  # A stop that closed nothing (no card open yet) still leaves its picture, with the reason.
  if (-not $ok -and -not $script:stopFrameSaved -and (Get-Command Save-DeleteFrame -ErrorAction SilentlyContinue)) { $script:stopFrameSaved = $true; Save-DeleteFrame "stop" @{ reason = [string]$reason; stage = [string]$stage } }
  if (-not $ok -and (Get-Command Add-XiaoxiFlightNote -ErrorAction SilentlyContinue)) { Add-XiaoxiFlightNote "cleanup.result" @{ phase = $phase; stage = [string]$stage; reason = [string]$reason } }
  $result = @{ ok = [bool]$ok; stage = [string]$stage; reason = [string]$reason; visual = $true }
  if ($script:deleteFrame) { $result.frame_code = $script:deleteFrame }
  if ($script:confirmHandled) { $result.confirm_handled = $true }
  # Every stop on commit before the press: 删除 was certainly not pressed, so it may be tried again.
  if (-not $ok -and $phase -eq "commit" -and -not $script:pressedCommit -and -not $extra.outcomeUnknown) { $result.notClicked = $true }
  foreach ($key in $extra.Keys) { $result[$key] = $extra[$key] }
  if (@($script:eyes).Count) { $result.eyes = @($script:eyes) }
  if ($script:quietTicks) { $result.input_ticks_ignored = [int]$script:quietTicks }
  if ($script:guard -and [XiaoxiDeleteInputGuard]::Ignored) { $result.input_noname_keys = [int][XiaoxiDeleteInputGuard]::Ignored }
  if ($script:inputReason) { $result.input_reason = [string]$script:inputReason }
  if ($script:raised) { $result.windows_raised = [int]$script:raised }
  if ($script:stillCovered) { $result.windows_still_covered = [int]$script:stillCovered }
  $result | ConvertTo-Json -Compress -Depth 5
  exit 0
}

# Windows' OCR misreads small gray text by a character or two (查找聊天内容 → 亘找孽天内容): a label counts when
# all but a couple of its characters are there, in order.
function Like([string]$text, [string]$target, [int]$slack = 2) {
  # A label, not a sentence: chat messages that mention these words are longer than the label.
  if ($text.Length -gt $target.Length + 2) { return $false }
  $i = 0; $hit = 0
  foreach ($ch in $target.ToCharArray()) { $j = $text.IndexOf($ch, $i); if ($j -ge 0) { $hit++; $i = $j + 1 } }
  return $hit -ge [Math]::Max(2, $target.Length - $slack)
}
function Fold([string]$text) { ([string]$text).Normalize([Text.NormalizationForm]::FormKC) -replace '[\s​-‏﻿]', '' }
function Convert-FlagEmojis([string]$text) {
  return [regex]::Replace([string]$text, '\uD83C[\uDDE6-\uDDFF]', { param($m) [string][char](0x41 + ([int][char]$m.Value[1] - 0xDDE6)) })
}
$plainName = Fold ($name -replace '\[[^\[\]]{1,12}\]', '')
# A name by its letters and digits: OCR cannot read emoji or symbols (秋🌸花姐 read without the flower), so both sides
# drop them before comparing. A name with fewer than two such characters is never confirmed by its text alone.
function Core([string]$text) { (Fold ($text -replace '\[[^\[\]]{1,12}\]', '')) -replace '[^\p{L}\p{N}]', '' }
$coreName = Core $name
# The card's name as WeChat lays it out: a long name wraps onto two or three lines (长沙骏晴t8杨高见 / 15116497065, 浩阳
# 1.3.96, 2026-12-03: 145 people skipped as chat_title_mismatch). Lines that follow each other closely, left-aligned,
# form one block; the whole block must equal the name exactly. A block is never cut: its first half, its second half or
# the block plus a character are other people (长沙骏晴t8杨高见, 15116497065, 长沙骏晴t8杨高见 / 5). A line starting with a
# card label (昵称, 微信号, 地区: the lines right under the name) never belongs to a name's block. The name heads its column:
# a block starting below other text in the same column (a 昵称 value or a signature read apart, the second line of a
# longer name) is not it (second review 2026-12-03). The card is read with a margin, so text beside it (the chat's side
# panel, a desktop icon) does not count. Only a name on one line may carry one more character at its end, the person
# icon read as a letter.
# The card's label rows are found from its 微信号 row, never from what a line merely looks like: OCR misreads labels on
# customers' cards (昵称 as 坭称, 日尼称; 微信号 as 信号, 微信号.), while a wrapped name's next line, or a chat preview left
# of the card, may look like a label (号:王五, 王小区:好的) and must not cut a name or move the column (fifth review
# 2026-12-03). The 微信号 row: a line reading 信号 then a 微信号 character, the rightmost such (the card lies right of the
# chat list). Labels are that row, every line in its column from it down, and the 昵称 row above it: going up line by
# line (at most 3), the first that reads as …称 at the label's text height, including any wrapped value in between.
$script:cardLabel = '^.{0,2}称\s*[:：.]?'
$script:labelSet = @()
function Find-CardLabels($sorted) {
  $id = @($sorted | Where-Object { (Fold $_.text) -match '^.{0,2}信号\s*[:：.]?\s*[A-Za-z0-9_-]' } | Sort-Object { -$_.left }) | Select-Object -First 1
  if (-not $id) { return @() }
  $h = [Math]::Max(1, $id.bottom - $id.top)
  $labels = @($sorted | Where-Object { $_.top -ge $id.top - $h / 2 -and [Math]::Abs($_.left - $id.left) -le $h * 1.5 })
  $cur = $id; $between = @()
  for ($i = 0; $i -lt 3; $i++) {
    # A wrapped value continues to the right of the label column.
    $above = @($sorted | Where-Object { $_.bottom -le $cur.top + $h / 2 -and $cur.top - $_.bottom -le $h -and $_.left -ge $id.left - $h * 1.5 -and $_.left -le $id.left + $h * 4 } | Sort-Object { -$_.top }) | Select-Object -First 1
    if (-not $above) { break }
    if ((Fold $above.text) -match $script:cardLabel -and [Math]::Abs(($above.bottom - $above.top) - $h) -le $h * 0.25) { $labels += @($between) + @($above); break }
    $between += $above; $cur = $above
  }
  return $labels
}
function Test-IsLabel($line) { foreach ($l in $script:labelSet) { if ([object]::ReferenceEquals($l, $line)) { return $true } }; return $false }
function Test-Under($upper, $lower) {
  $uh = [Math]::Max(1, $upper.bottom - $upper.top)
  $lh = [Math]::Max(1, $lower.bottom - $lower.top)
  $minH = [Math]::Min($uh, $lh)
  return ($lower.top -gt $upper.top -and $lower.top -ge ($upper.bottom - $minH * 0.4) -and
    ($lower.top - $upper.bottom) -le $uh -and [Math]::Abs($lower.left - $upper.left) -le ($minH * 1.5))
}
function Test-Follows($upper, $lower) { return ((Test-Under $upper $lower) -and -not (Test-IsLabel $upper) -and -not (Test-IsLabel $lower)) }
function Test-NameOnCard($lines, [string]$core) {
  if ($core.Length -lt 2) { return $false }
  $sorted = @($lines | Where-Object { $_ -and $_.text -and (Core $_.text) } | Sort-Object { $_.top })
  # A card read without its 微信号 row shows no name it can be checked by.
  $script:labelSet = @(Find-CardLabels $sorted)
  if (-not $script:labelSet.Count) { return $false }
  $column = @($script:labelSet | ForEach-Object { $_.left } | Sort-Object)[0]
  $firstLabel = @($script:labelSet | ForEach-Object { $_.top } | Sort-Object)[0]
  foreach ($start in $sorted) {
    $startHeight = [Math]::Max(1, $start.bottom - $start.top)
    # Nothing with letters above it in its column (the "…" beside the name is no letter).
    $above = @($sorted | Where-Object { -not [object]::ReferenceEquals($_, $start) -and $_.bottom -le $start.top + $startHeight / 2 -and
      $_.left -lt $start.right -and $_.right -gt $start.left })
    if ($above.Count) { continue }
    # And it starts in the card's label column, above the labels: the name, 昵称, 微信号 and 地区 share one left edge.
    # A value read apart from its label (昵称：/ 张三, 个性签名 张三, a misread label) lies right of that column or below
    # the labels; the chat list left of the card lies left of it (fourth review and 浩阳's frames, 2026-12-03).
    if ([Math]::Abs($start.left - $column) -gt $startHeight * 1.5 -or $start.bottom -gt $firstLabel + $startHeight / 2) { continue }
    # Only the first line of a block starts one.
    if (@($sorted | Where-Object { -not [object]::ReferenceEquals($_, $start) -and (Test-Follows $_ $start) }).Count) { continue }
    $block = @($start); $last = $start
    while ($block.Count -le 3) {
      $next = @($sorted | Where-Object { -not [object]::ReferenceEquals($_, $last) -and (Test-Follows $last $_) } | Sort-Object { $_.top }) | Select-Object -First 1
      if (-not $next) { break }
      $block += $next; $last = $next
    }
    if ($block.Count -gt 3) { continue }
    $joined = -join @($block | ForEach-Object { Core $_.text })
    if ($joined -eq $core) { return $true }
    if ($block.Count -ge 2) {
      $tail = $block[-1]
      if (($tail.bottom - $tail.top) -le $startHeight * 0.65 -and ($tail.right - $tail.left) -le $startHeight * 0.85 -and (Core $tail.text).Length -eq 1) {
        $withoutIcon = -join @($block[0..($block.Count - 2)] | ForEach-Object { Core $_.text })
        if ($withoutIcon -eq $core) { return $true }
      }
    }
    # The person icon as one more letter: only on a name of one line with nothing but a label row right under it.
    $under = @($sorted | Where-Object { -not [object]::ReferenceEquals($_, $start) -and (Test-Under $start $_) -and -not (Test-IsLabel $_) })
    if ($block.Count -eq 1 -and -not $under.Count -and $joined.StartsWith($core) -and $joined.Length -eq $core.Length + 1) { return $true }
  }
  return $false
}
# A long 微信号 wraps too (wxid_xflubl4u9c7v / 22): the line right below the 微信号 line, starting under its value and
# holding only 微信号 characters, is its end.
function Get-IdTail($lines, $idLine) {
  if (-not $idLine) { return "" }
  $height = [Math]::Max(1, $idLine.bottom - $idLine.top)
  $next = @($lines | Where-Object { $_.top -gt $idLine.top + $height / 2 -and $_.top - $idLine.bottom -le $height * 0.6 -and $_.left -gt $idLine.left + $height -and
    [Math]::Abs(($_.bottom - $_.top) - $height) -le $height * 0.3 } | Sort-Object { $_.top }) | Select-Object -First 1
  if ($next -and (Fold $next.text) -match '^[A-Za-z0-9_-]{1,20}$') { return (Fold $next.text) }
  return ""
}
# Characters Windows' OCR mistakes for each other in a 微信号 (lk13702070643 read as lkl3702070643, 浩阳 1.3.96): 1, l,
# I and | are one, 0 and o are one. Used only when the name on the card matched as well.
function Get-IdShape([string]$text) { (((Fold $text).ToLowerInvariant() -replace '[il|]', '1') -replace 'o', '0') -replace 'vv', 'w' }
function Rect([int64]$h) { $r = New-Object XiaoxiVisualDelete+RECT; [void][XiaoxiVisualDelete]::GetWindowRect([IntPtr]$h, [ref]$r); $r }
# OCR lines of a screen rectangle, in screen coordinates: @{ text; left; top; right; bottom; x; y }.
function Read-Lines([int]$left, [int]$top, [int]$width, [int]$height, [int]$scale = 3) {
  $script:lastReadCopyOk = $false
  if ($width -lt 8 -or $height -lt 8) { return @() }
  $bitmap = New-Object System.Drawing.Bitmap $width, $height
  $big = $null
  try {
    if (-not [XiaoxiScreenPixels]::Copy($bitmap, $left, $top)) { return @() }
    $script:lastReadCopyOk = $true
    $big = New-Object System.Drawing.Bitmap ($width * $scale), ($height * $scale)
    $g = [System.Drawing.Graphics]::FromImage($big); $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($bitmap, 0, 0, $width * $scale, $height * $scale); $g.Dispose()
    $ocr = Read-SearchOcrBitmap $big $engine
    # The flight record's note: what the last reading saw, so a stop shows what the decision was made on.
    $script:lastRead = @{ rect = @($left, $top, $width, $height); lines = @($ocr.Lines | Select-Object -First 25 | ForEach-Object { [string]$_.Text }) }
    @($ocr.Lines | ForEach-Object {
      $words = @($_.Words); if (-not $words.Count) { return }
      $l = ($words | ForEach-Object { $_.BoundingRect.X } | Measure-Object -Minimum).Minimum / $scale + $left
      $t = ($words | ForEach-Object { $_.BoundingRect.Y } | Measure-Object -Minimum).Minimum / $scale + $top
      $r = ($words | ForEach-Object { $_.BoundingRect.X + $_.BoundingRect.Width } | Measure-Object -Maximum).Maximum / $scale + $left
      $b = ($words | ForEach-Object { $_.BoundingRect.Y + $_.BoundingRect.Height } | Measure-Object -Maximum).Maximum / $scale + $top
      $parts = @($words | ForEach-Object { $box = $_.BoundingRect; @{ t = (Fold $_.Text); l = $box.X / $scale + $left; r = ($box.X + $box.Width) / $scale + $left;
        top = $box.Y / $scale + $top; b = ($box.Y + $box.Height) / $scale + $top } })
      @{ text = (Fold (($words | ForEach-Object { $_.Text }) -join "")); left = $l; top = $t; right = $r; bottom = $b; x = ($l + $r) / 2; y = ($t + $b) / 2; words = $parts }
    })
  } finally { $bitmap.Dispose(); if ($big) { $big.Dispose() } }
}
function Find-Dots([int]$left, [int]$top, [int]$width, [int]$height) {
  $script:lastDotsCopyOk = $false
  $bitmap = New-Object System.Drawing.Bitmap ([Math]::Max(1, $width)), ([Math]::Max(1, $height))
  try {
    if (-not [XiaoxiScreenPixels]::Copy($bitmap, $left, $top)) { return @() }
    $script:lastDotsCopyOk = $true
    # Only dots on WeChat itself: a card's window includes a see-through shadow, and dots behind it belong to
    # another program (dev machine 2026-11-26: a terminal's "…" behind the card's shadow).
    @([XiaoxiVisualDelete]::Dots($bitmap, 0, 0, $width, $height) | ForEach-Object { @{ x = $_[0] + $left; y = $_[1] + $top } } |
      Where-Object { [XiaoxiVisualDelete]::OwnerAt([int]$_.x, [int]$_.y) -eq $pid0 })
  } finally { $bitmap.Dispose() }
}
# A label by its own characters inside an OCR line, at its own place: Windows' OCR joins a label with its neighbour
# (b070e34b, 2026-11-26: "钱总一添加" for the member's name and 添加), so a whole-line comparison misses it. Lines
# longer than maxLine are sentences, not labels.
function Find-Label($lines, [string]$target, [int]$maxLine = 0) {
  foreach ($line in @($lines)) {
    if (-not $line -or ($maxLine -gt 0 -and $line.text.Length -gt $maxLine)) { continue }
    $chars = New-Object System.Collections.ArrayList
    foreach ($w in @($line.words)) { $n = ([string]$w.t).Length; for ($k = 0; $k -lt $n; $k++) {
      [void]$chars.Add(@{ c = $w.t[$k]; l = $w.l + ($w.r - $w.l) * $k / $n; r = $w.l + ($w.r - $w.l) * ($k + 1) / $n; t = $w.top; b = $w.b }) } }
    $text = -join @($chars | ForEach-Object { $_.c })
    $i = $text.IndexOf($target, [StringComparison]::Ordinal)
    if ($i -lt 0) { continue }
    $span = @($chars[$i..($i + $target.Length - 1)])
    $l = ($span | ForEach-Object { $_.l } | Measure-Object -Minimum).Minimum; $r = ($span | ForEach-Object { $_.r } | Measure-Object -Maximum).Maximum
    $t = ($span | ForEach-Object { $_.t } | Measure-Object -Minimum).Minimum; $b = ($span | ForEach-Object { $_.b } | Measure-Object -Maximum).Maximum
    return @{ text = $target; left = $l; top = $t; right = $r; bottom = $b; x = ($l + $r) / 2; y = ($t + $b) / 2; line = $line.text }
  }
  return $null
}
# AI 看图 (微信之眼), as touch: the picture of one screen area is handed to the desktop app through a folder it watches
# (XIAOXI_VDEL_ASK_DIR); the app asks the vision model and answers with the points it picked, as fractions of the
# picture. Without the folder, or without an answer in time, the step stops as before.
$askDir = [string]$env:XIAOXI_VDEL_ASK_DIR
# Development only: these steps go to the vision model even when the screen reading found them (to test that path live).
$forcedEyes = @(([string]$env:XIAOXI_VDEL_FORCE_EYES) -split ',' | Where-Object { $_ })
function Forced([string]$kind) { $askDir -and $forcedEyes -contains $kind }
$script:eyes = @()
function Ask-Eyes([string]$kind, [int]$left, [int]$top, [int]$width, [int]$height) {
  if (-not $askDir -or -not (Test-Path -LiteralPath $askDir) -or $width -lt 20 -or $height -lt 20) { return $null }
  $id = "$phase-$kind-$($script:eyes.Count + 1)"
  $file = Join-Path $askDir "$id.png"
  $bitmap = New-Object System.Drawing.Bitmap $width, $height
  $big = $null
  try {
    if (-not [XiaoxiScreenPixels]::Copy($bitmap, $left, $top)) { return $null }
    # Small text is enlarged first: at 100% the model read 城胜 as 戚胜 on the confirm (dev machine, 2026-11-26). The
    # answer is in fractions of the picture, so the size does not change where anything is pressed.
    # Bounded: a full-height panel on a 200% screen is not doubled into a multi-megabyte picture.
    $zoom = if ($width -lt 600 -and ($width * $height * 4) -le 2500000) { 2 } else { 1 }
    if ($zoom -gt 1) {
      $big = New-Object System.Drawing.Bitmap ($width * $zoom), ($height * $zoom)
      $g = [System.Drawing.Graphics]::FromImage($big); $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.DrawImage($bitmap, 0, 0, $width * $zoom, $height * $zoom); $g.Dispose()
      $big.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
    } else { $bitmap.Save($file, [System.Drawing.Imaging.ImageFormat]::Png) }
  } finally { $bitmap.Dispose(); if ($big) { $big.Dispose() } }
  $request = @{ id = $id; kind = $kind; file = $file } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText((Join-Path $askDir "$id.req.tmp"), $request, (New-Object Text.UTF8Encoding $false))
  Move-Item -LiteralPath (Join-Path $askDir "$id.req.tmp") -Destination (Join-Path $askDir "$id.req.json") -Force
  $answerFile = Join-Path $askDir "$id.res.json"
  $stop = [Environment]::TickCount + 40000
  $answer = $null
  while ([Environment]::TickCount -lt $stop) {
    if (Test-Path -LiteralPath $answerFile) { $answer = [IO.File]::ReadAllText($answerFile, [Text.Encoding]::UTF8) | ConvertFrom-Json; break }
    Start-Sleep -Milliseconds 200
  }
  $script:eyes += "$($kind):$(if ($answer -and $answer.ok) { 'found' } elseif ($answer) { [string]$answer.reason } else { 'no_answer' })"
  if (-not $answer) { return $null }
  # 停止 pressed while the model looked: stop here, close what was opened.
  if ([string]$answer.reason -eq "stopped") { Close-Opened; Out-Result $false $kind "stopped_by_user" }
  # Points in screen pixels; only points inside the picture.
  $points = @{}
  if ($answer.points) { foreach ($p in $answer.points.PSObject.Properties) {
    $fx = [double]$p.Value.x; $fy = [double]$p.Value.y
    if ($fx -gt 0 -and $fx -lt 1 -and $fy -gt 0 -and $fy -lt 1) { $points[$p.Name] = @{ x = $left + $fx * $width; y = $top + $fy * $height } } } }
  return @{ ok = [bool]$answer.ok; group = [bool]$answer.group; reason = [string]$answer.reason; points = $points }
}
# Our own input only: nobody else may use the mouse or keyboard while a delete runs. Read from the input events themselves,
# as touch's search does (wechat_search_input.cjs): a low-level hook on its own thread counts every mouse or keyboard
# event that is not our own press (ours carry Marker as their extra info). The last-input time alone is not proof: on
# the dev machine it moved every 30 s with no input event at all (2026-11-26), and stopped runs for nobody. Only when the
# hook cannot start does that time decide, as before.
$script:guard = $false
try { $script:guard = [XiaoxiDeleteInputGuard]::Start() } catch { $script:guard = $false }
$script:lease = [XiaoxiVisualDelete]::LastInput()
$script:cursor = [XiaoxiVisualDelete]::Cursor()
$script:quietTicks = 0
function Lease-Broken {
  if ($script:guard) {
    if ([XiaoxiDeleteInputGuard]::External -gt 0) { $script:inputReason = "input_event_" + [XiaoxiDeleteInputGuard]::First; return $true }
    if (-not [XiaoxiDeleteInputGuard]::Available) { $script:inputReason = "input_guard_lost"; return $true }
    $now = [XiaoxiVisualDelete]::LastInput()
    if ($now -ne $script:lease) {
      # A second check in case Windows dropped the hook without a word (a callback past its time limit): with the time
      # moved, the cursor away from where we left it or a key or button held is a person all the same.
      $c = [XiaoxiVisualDelete]::Cursor()
      if ($c[0] -ne [int]::MinValue -and $script:cursor[0] -ne [int]::MinValue -and ([Math]::Abs($c[0] - $script:cursor[0]) -gt 2 -or [Math]::Abs($c[1] - $script:cursor[1]) -gt 2)) { $script:inputReason = "input_time_cursor_moved"; return $true }
      if ([XiaoxiVisualDelete]::AnyKeyDown()) { $script:inputReason = "input_time_key_held"; return $true }
      # Otherwise the time moved with no event: counted for the report, never a reason to stop.
      $script:quietTicks++; $script:lease = $now
    }
    return $false
  }
  if ([XiaoxiVisualDelete]::LastInput() -ne $script:lease) { $script:inputReason = "input_time"; return $true }
  return $false
}
# Which of our windows a point is meant for: the topmost window this run opened that holds it (they come first, in
# z-order), else the chat window.
function Target-Window($x, $y) {
  foreach ($h in @(Get-Popups) + @($mainHwnd)) { $r = Rect $h; if ($x -gt $r.Left + 2 -and $x -lt $r.Right - 2 -and $y -gt $r.Top + 2 -and $y -lt $r.Bottom - 2) { return $h } }
  return $null
}
# One of our windows in front. Never the chat window over an open card or confirm: on a small screen they overlap, and
# raising the chat window hid them (b070e34b, 1.3.77: the confirm's 删除 was pressed on the chat window drawn over it,
# and the card and confirm could not be read).
function Raise-Window($h) {
  if ($h -ne $mainHwnd) { [XiaoxiVisualDelete]::Lift([IntPtr]$h) }
  [void][XiaoxiVisualDelete]::SetForegroundWindow([IntPtr]$h); [void][XiaoxiVisualDelete]::BringWindowToTop([IntPtr]$h); Start-Sleep -Milliseconds 250
}
# A window this run opened must be fully in view before it is read or pressed: its centre and four inner points show it.
function Uncover($h) {
  if (-not $h -or $h -eq $mainHwnd) { return }
  $r = Rect $h; $w = $r.Right - $r.Left; $hh = $r.Bottom - $r.Top
  # Our own menu or confirm over the card is expected; only the chat window or another program counts as cover, and a
  # point off the screen (a card hanging over the edge) is not looked at.
  $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $covered = { $ours = @(Get-Popups); foreach ($p in @(@(0.5, 0.5), @(0.15, 0.15), @(0.85, 0.15), @(0.15, 0.85), @(0.85, 0.85))) {
    $px = [int]($r.Left + $w * $p[0]); $py = [int]($r.Top + $hh * $p[1])
    if (-not $screen.Contains($px, $py)) { continue }
    $at = [XiaoxiVisualDelete]::RootAt($px, $py); if ($at -ne $h -and $ours -notcontains $at) { return $true } }; return $false }
  if (& $covered) { Raise-Window $h; $script:raised++; if (& $covered) { $script:stillCovered++ } }
}
$script:raised = 0; $script:stillCovered = 0
function Press($x, $y, [string]$stage, [int64]$expectedHwnd = 0) {
  # Only a real point inside one of WeChat's windows is ever pressed (a lost value once made it (0, 0)).
  if ($null -eq $x -or $null -eq $y -or [double]::IsNaN([double]$x) -or [double]::IsNaN([double]$y)) { Close-Opened; Out-Result $false $stage "visual_point_invalid" }
  $inside = $false
  foreach ($h in @($mainHwnd) + @(Get-Popups)) { $r = Rect $h; if ($x -gt $r.Left + 2 -and $x -lt $r.Right - 2 -and $y -gt $r.Top + 2 -and $y -lt $r.Bottom - 2) { $inside = $true } }
  if (-not $inside) { Close-Opened; Out-Result $false $stage "visual_point_invalid" }
  $x = [double]$x; $y = [double]$y
  if (Lease-Broken) { Close-Opened; Out-Result $false $stage $(if ($script:inputReason -eq "input_guard_lost") { "wechat_input_lease_unavailable" } else { "wechat_external_input_detected" }) }
  $target = if ($expectedHwnd) { $expectedHwnd } else { Target-Window $x $y }
  $popups = @(Get-Popups)
  $ours = { $front = [XiaoxiVisualDelete]::GetForegroundWindow().ToInt64(); $front -eq $mainHwnd -or @(Get-Popups) -contains $front }
  # Right under the point: the chat window for a press on it, any window this run opened for a press on one of them
  # (WeChat may draw a frame or shadow window with a card).
  $onTarget = { $at = [XiaoxiVisualDelete]::RootAt([int]$x, [int]$y); if ($expectedHwnd -or $target -eq $mainHwnd) { $at -eq $target } else { @(Get-Popups) -contains $at } }
  # The window meant is brought to the front when something else is, or covers the point. The chat window never while a
  # card, menu or confirm is open (it would hide them): then the press stops instead.
  if (-not (& $ours) -or -not (& $onTarget)) {
    if ($target -ne $mainHwnd) { Raise-Window $target; $script:raised++ }
    elseif (-not $popups.Count) { Raise-Window $mainHwnd; $script:raised++ }
  }
  # Windows may refuse the switch (another program in front, 2026-11-26 on the dev machine): never press then.
  if (-not (& $ours)) { Close-Opened; Out-Result $false $stage "wechat_window_not_foreground" }
  # The point itself must be on the window meant, not on another window (even WeChat's own) drawn over it.
  if (-not (& $onTarget)) {
    Close-Opened; Out-Result $false $stage $(if ([XiaoxiVisualDelete]::OwnerAt([int]$x, [int]$y) -eq $pid0) { "wechat_target_covered" } else { "wechat_target_changed" })
  }
  if (Lease-Broken) { Close-Opened; Out-Result $false $stage $(if ($script:inputReason -eq "input_guard_lost") { "wechat_input_lease_unavailable" } else { "wechat_external_input_detected" }) }
  [void][XiaoxiVisualDelete]::SetCursorPos([int]$x, [int]$y); Start-Sleep -Milliseconds 90
  if ($expectedHwnd) {
    $cursorNow = [XiaoxiVisualDelete]::Cursor()
    if ($cursorNow[0] -ne [int]$x -or $cursorNow[1] -ne [int]$y) { Close-Opened; Out-Result $false $stage "wechat_external_input_detected" }
    if (-not (& $onTarget)) { Close-Opened; Out-Result $false $stage "wechat_target_covered" }
  }
  # Development only: every check of the commit press ran; stop just before it and close what was opened.
  if ($stage -eq "commit" -and $env:XIAOXI_VDEL_NO_PRESS -eq "1") { Close-Opened; Out-Result $false "commit" "dry_commit_reached" }
  if ($stage -eq "commit") { $script:pressedCommit = $true }
  # Marked as ours, so the input guard does not take our own press for someone else's.
  [XiaoxiVisualDelete]::mouse_event(2, 0, 0, 0, [XiaoxiDeleteInputGuard]::Marker); Start-Sleep -Milliseconds 50; [XiaoxiVisualDelete]::mouse_event(4, 0, 0, 0, [XiaoxiDeleteInputGuard]::Marker)
  Start-Sleep -Milliseconds 120
  $script:lease = [XiaoxiVisualDelete]::LastInput()
  $script:cursor = [XiaoxiVisualDelete]::Cursor()
}
# WeChat's windows other than the chat window (card, menu, confirm).
# Only windows that appeared after this delete began: the user's own detached chats or image viewers are never taken
# for the card, closed, or counted (the prepare run's baseline is handed to commit).
function Get-WechatWindows { @([XiaoxiVisualDelete]::Windows($pid0) | Where-Object { $_ -ne $mainHwnd } | Where-Object { $r = Rect $_; ($r.Right - $r.Left) -gt 60 -and ($r.Bottom - $r.Top) -gt 40 }) }
# An empty list handed in is still a list (no other window was open): only prepare takes its own.
# @( ) outside the if: an empty list must stay a list (PowerShell turns an empty statement result into $null).
# Handles may be negative (bit 31 sign-extended by ToInt64), so a sign is allowed.
$script:baseline = @(if ($env:XIAOXI_VDEL_HAS_BASELINE -eq "1") { [string]$env:XIAOXI_VDEL_BASELINE -split ',' | Where-Object { $_ -match '^-?[0-9]+$' } | ForEach-Object { [int64]$_ } } else { Get-WechatWindows })
$script:baselineReady = $true
function Get-Popups { @(Get-WechatWindows | Where-Object { $script:baseline -notcontains $_ }) }
# Anything that breaks midway: close what this run opened and say so. After the press on commit the result is
# unknown (never retried); before it, nothing was deleted.
trap {
  # The picture of the moment it broke, before anything is closed.
  if (-not $script:stopFrameSaved -and (Get-Command Save-DeleteFrame -ErrorAction SilentlyContinue)) {
    $script:stopFrameSaved = $true; try { Save-DeleteFrame "stop" @{ reason = "visual_script_failed" }; $trapFrame = [string]$script:deleteFrame } catch { }
  }
  if ($script:baselineReady -and (Get-Command Get-Popups -ErrorAction SilentlyContinue)) {
    foreach ($h in @(Get-Popups)) { try { [void][XiaoxiVisualDelete]::SendMessage([IntPtr]$h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) } catch { } }
  }
  if ($script:pressedCommit) { @{ ok = $false; stage = "commit"; reason = "delete_outcome_unknown"; outcomeUnknown = $true; visual = $true; frame_code = $trapFrame; confirm_handled = [bool]$script:confirmHandled } | ConvertTo-Json -Compress; exit 0 }
  @{ ok = $false; stage = $(if ($phase -eq "commit") { "commit" } else { "script" }); reason = "visual_script_failed"; notClicked = ($phase -eq "commit"); visual = $true; frame_code = $trapFrame;
    script_line = [int]$_.InvocationInfo.ScriptLineNumber; error_type = [string]$_.Exception.GetType().Name; error_text = ([string]$_.Exception.Message).Substring(0, [Math]::Min(200, ([string]$_.Exception.Message).Length)) } | ConvertTo-Json -Compress
  exit 0
}
# Flight record (internal profile only, XIAOXI_FLIGHT_DIR): the chat window and the windows this run opened, as one
# frame per step. 清理无效好友 had none, so its failures arrived with a picture taken after the card and confirm were
# closed, never what the step decided on (浩阳, 1.3.91, 2026-12-03: 82 confirms not seen, nothing to show why).
# Records only: nothing here reads, moves or presses anything for the delete itself.
# One frame per step, a handful per person: never dropped by the 400 ms throttle meant for screens read in a loop (the
# confirm frame comes about 450 ms after the menu frame, dev test account 2026-12-03).
function Save-DeleteFrame([string]$step, $note = @{}, [switch]$Lossless, [int64]$CaptureWindow = 0) {
  $script:deleteFrame = $null
  if (-not $env:XIAOXI_FLIGHT_DIR -or -not (Get-Command Save-XiaoxiFlightFrame -ErrorAction SilentlyContinue)) { return }
  try {
    $handles = @($mainHwnd) + @(if ($script:baselineReady) { Get-Popups })
    $confirmDiagnostic = $step -eq 'confirm_unread' -or $note.fn -eq 'Read-Confirm'
    $rects = @(if ($CaptureWindow) { Rect $CaptureWindow } elseif ($confirmDiagnostic -and $Lossless) { $note.rect } else { $handles | ForEach-Object { Rect $_ } }) |
      Where-Object { ($_.Right - $_.Left) -gt 0 -and ($_.Bottom - $_.Top) -gt 0 }
    if (-not $rects.Count) { return }
    $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $l = [Math]::Max($screen.Left, ($rects | ForEach-Object { $_.Left } | Measure-Object -Minimum).Minimum)
    $t = [Math]::Max($screen.Top, ($rects | ForEach-Object { $_.Top } | Measure-Object -Minimum).Minimum)
    $r = [Math]::Min($screen.Right, ($rects | ForEach-Object { $_.Right } | Measure-Object -Maximum).Maximum)
    $b = [Math]::Min($screen.Bottom, ($rects | ForEach-Object { $_.Bottom } | Measure-Object -Maximum).Maximum)
    if (($r - $l) -lt 8 -or ($b - $t) -lt 8) { return }
    $note = $note.Clone()
    $note.phase = [string]$phase
    $note.popups = $handles.Count - 1
    $note.at = @([int]$l, [int]$t)
    if (-not $confirmDiagnostic -and $script:lastRead -and -not $note.ContainsKey('read')) { $note.read = $script:lastRead }
    $bitmap = New-Object System.Drawing.Bitmap ([int]($r - $l)), ([int]($b - $t))
    if ($Lossless) {
      try { if ([XiaoxiScreenPixels]::Copy($bitmap, [int]$l, [int]$t)) { $script:deleteFrame = Save-XiaoxiFlightFrame ("cleanup." + $step) $bitmap $note -Force -Lossless -PassThru } }
      finally { $bitmap.Dispose() }
    } else {
      try { if ([XiaoxiScreenPixels]::Copy($bitmap, [int]$l, [int]$t)) { $script:deleteFrame = Save-XiaoxiFlightFrame ("cleanup." + $step) $bitmap $note -Force -PassThru } }
      finally { $bitmap.Dispose() }
    }
  } catch { }
}
# Every stop closes what was opened: the picture is taken first, while the card, menu or confirm is still there.
function Close-Opened {
  if (-not $script:stopFrameSaved) { $script:stopFrameSaved = $true; Save-DeleteFrame "stop" }
  foreach ($h in @(Get-Popups)) { [void][XiaoxiVisualDelete]::SendMessage([IntPtr]$h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }
}
function Wait-For([scriptblock]$probe, [int]$ms = 3000) {
  $stop = [Environment]::TickCount + $ms
  do { $value = & $probe; if ($value) { return $value }; Start-Sleep -Milliseconds 250 } while ([Environment]::TickCount -lt $stop)
  return $null
}
function Find-WrappedConfirmQuestion($lines, [string]$expectedName, $rect) {
  $expected = Fold (Convert-FlagEmojis $expectedName)
  $quotedQuestion = '^删除["“”](?<contact>.+)["“”]\?$'
  for ($i = 0; $i + 1 -lt $lines.Count; $i++) {
    $first = $lines[$i]
    $firstFold = Fold $first.text
    if ($firstFold -notmatch '^删除["“”].+' -or $firstFold -match '["“”]\?$') { continue }
    # The capture can include chat labels at the left edge of the popup's native window.
    $next = $lines | Select-Object -Skip ($i + 1) | Where-Object { $_.right -gt $first.left -and $_.left -lt $first.right } | Select-Object -First 1
    $nextFold = if ($next) { Fold $next.text } else { "" }
    if (-not $next -or $next.top -le $first.top -or $next.top - $first.bottom -gt [Math]::Max(1, $first.bottom - $first.top) -or
        $nextFold -in @('取消', '删除', '取消删除')) { continue }
    $buttonLabels = @($lines | Where-Object { $_.top -gt $next.bottom } | ForEach-Object { Fold $_.text })
    if (-not ($buttonLabels -contains '删除' -or $buttonLabels -contains '取消删除' -or $buttonLabels -contains '删除取消')) { continue }
    $script:wrappedConfirmCandidate = $script:confirmReadHwnd
    if ($nextFold -notmatch '.+["“”]\?$') { continue }
    if ((Fold ($first.text + $next.text)) -notmatch $quotedQuestion) { continue }
    # Observation only: a fresh popup with a two-line question and its own delete button can be reported even if OCR missed the name.
    $script:wrappedConfirmWindow = $script:confirmReadHwnd
    if ($buttonLabels -notcontains '删除') { continue }
    $observed = $Matches.contact
    if ($observed -cne $expected) {
      # Windows OCR can misread characters or drop a dash in the wrapped name. The second engine must read the complete quoted name exactly.
      if (-not $rect) { continue }
      $firstRead = Read-ConfirmLineText $first $rect
      if ($firstRead) { $script:confirmShortReadCount++ }
      if ($firstRead -and [double]$firstRead.score -ge 0.8 -and
          (Fold ($firstRead.text + $next.text)) -match $quotedQuestion -and $Matches.contact -ceq $expected) {
        $script:wrappedConfirmExact = $script:confirmReadHwnd
        return $next
      }
      $nextRead = Read-ConfirmLineText $next $rect
      if ($nextRead) { $script:confirmShortReadCount++ }
      if (-not $nextRead -or [double]$nextRead.score -lt 0.8) { continue }
      $firstText = if ($firstRead -and [double]$firstRead.score -ge 0.8) { @($first.text, $firstRead.text) } else { @($first.text) }
      if (-not ($firstText | Where-Object {
        (Fold ($_ + $nextRead.text)) -match $quotedQuestion -and $Matches.contact -ceq $expected
      })) { continue }
    }
    $script:wrappedConfirmExact = $script:confirmReadHwnd
    return $next
  }
  return $null
}
function Read-ConfirmLineText($line, $rect) {
  if (-not $env:XIAOXI_LINE_OCR_URL) { return $null }
  $pad = [int][Math]::Ceiling(($line.bottom - $line.top) / 2)
  $left = [Math]::Max($rect.Left, [int][Math]::Floor($line.left) - $pad)
  $top = [Math]::Max($rect.Top, [int][Math]::Floor($line.top) - $pad)
  $width = [Math]::Min($rect.Right, [int][Math]::Ceiling($line.right) + $pad) - $left
  $height = [Math]::Min($rect.Bottom, [int][Math]::Ceiling($line.bottom) + $pad) - $top
  if ($width -lt 8 -or $height -lt 6) { return $null }
  if (-not $script:confirmLineBudgetStarted) { $script:confirmLineBudgetStarted = $true; $script:lineOcrBudget.Restart() }
  $crop = New-Object Drawing.Bitmap $width, $height
  $large = $null
  try {
    if (-not [XiaoxiScreenPixels]::Copy($crop, $left, $top)) { return $null }
    $large = New-Object Drawing.Bitmap ($width * 3), ($height * 3)
    $g = [Drawing.Graphics]::FromImage($large)
    try { $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic; $g.DrawImage($crop, 0, 0, $large.Width, $large.Height) }
    finally { $g.Dispose() }
    return Read-SearchLineOcr $large 0 0 $large.Width $large.Height
  } finally { $crop.Dispose(); if ($large) { $large.Dispose() } }
}
# The confirm: a line naming this person with 删除, and a separate 删除 button, on any WeChat window.
function Read-Confirm([switch]$Still) {
  # A name of symbols (嫔@^_^ keeps one letter, 浩阳 1.3.96: the confirm stood open and was never taken) cannot be
  # found in the question. Such a person reached the confirm only with the card's 微信号 matched (the card step stops
  # otherwise), so the question is taken from a window this run opened by its shape alone: 删除 then a quote, or a question.
  $short = $coreName.Length -lt 2
  if ($coreName.Length -eq 0) { return $null }
  $shortQuestion = '^删除["“”](?<contact>[^"“”]+)["“”]\?$'
  $wrappedCommit = $phase -eq "commit" -and $env:XIAOXI_VDEL_WRAPPED_CONFIRM -eq "1"
  $shortLineCommit = $short -and $phase -eq "commit" -and $env:XIAOXI_VDEL_SHORT_LINE_CONFIRM -eq "1"
  foreach ($h in @(Get-Popups) + @($mainHwnd)) {
    if ($short -and $h -eq $mainHwnd) { continue }
    # At commit (a new process) only the very confirm prepare checked: another 删除 question that appeared meanwhile is not it.
    if ($short -and $phase -eq "commit" -and [string]$h -ne [string]$env:XIAOXI_VDEL_CONFIRM_HWND) { continue }
    if ($wrappedCommit -and ($h -eq $mainHwnd -or [string]$h -ne [string]$env:XIAOXI_VDEL_CONFIRM_HWND)) { continue }
    # At prepare only a window the 删除联系人 press opened: not the card or the menu (a signature can read 删除"…"?).
    if ($phase -eq "prepare" -and @($script:beforeConfirm) -contains $h) { continue }
    if (-not $Still) { Uncover $h }
    $r = Rect $h
    $width = $r.Right - $r.Left; $height = $r.Bottom - $r.Top
    $scale = if ($wrappedCommit -and $env:XIAOXI_VDEL_CONFIRM_SCALE -ne "3") { 2 } else { 3 }
    $lines = @(Read-Lines $r.Left $r.Top $width $height $scale | Sort-Object { $_.top })
    $confirmLineCount = $lines.Count
    $confirmLineCount2x = $null
    $script:confirmShortReadCount = 0
    $recordConfirmMiss = {
      if ($h -ne $mainHwnd) {
        $replayNote = @{
          fn = "Read-Confirm"
          phase = [string]$phase
          exactConfirmId = [bool]$script:exactConfirmId
          trackSymbolConfirm = [bool]$script:trackSymbolConfirm
          rect = @{ Left = [int]$r.Left; Top = [int]$r.Top; Right = [int]$r.Right; Bottom = [int]$r.Bottom }
          # Keep the decision and OCR counts; contact names and OCR text stay in memory.
          ocr_line_count = $confirmLineCount
          result = @{ matched = $false; by = ""; hasButton = $false; hasCancel = $false; symbolConfirmWindow = [bool]$script:symbolConfirmWindow; wrappedConfirmWindow = [bool]$script:wrappedConfirmWindow }
        }
        if ($null -ne $confirmLineCount2x) { $replayNote.ocr_line_count_2x = $confirmLineCount2x }
        if ($script:confirmShortReadCount) { $replayNote.short_read_count = $script:confirmShortReadCount }
        $script:lastConfirmReplay = $replayNote
      }
    }
    # Wrapped names go through the exact two-line check below.
    $question = $null
    $fromWrappedRead = $wrappedCommit
    $fromShortLineRead = $false
    for ($i = 0; -not $wrappedCommit -and -not $shortLineCommit -and $i -lt $lines.Count -and -not $question; $i++) {
      $text = $lines[$i].text
      $folded = Fold $text
      if ($folded -notmatch '删除' -or $folded -eq '删除联系人' -or $folded -eq '删除') { continue }
      if ($short) {
        $looksLikeQuestion = $folded -match '^删除["“”＂]' -or $folded -match '^删除.{1,24}[?？]$'
        # The row under the question may be text below the avatar; it cannot identify the subject of 删除.
        $named = $folded -match $shortQuestion -and (Core $Matches.contact) -ceq $coreName
        if ($named -and $looksLikeQuestion) { $question = $lines[$i] }
        if ($script:trackSymbolConfirm -and -not $named -and $looksLikeQuestion) {
          $labels = @($lines | Where-Object { $_.top -gt $lines[$i].bottom } | ForEach-Object { Fold $_.text })
          # A fresh window with the delete question and both buttons is positive evidence.
          if ((($labels -contains '删除') -and ($labels -contains '取消')) -or
              ($labels -contains '取消删除') -or ($labels -contains '删除取消')) { $script:symbolConfirmWindow = $h }
        }
      }
      elseif ((Core $text).Contains($coreName)) { $question = $lines[$i] }
    }
    # At this customer's scale, 3x OCR dropped digits on the second line; 2x kept the full quoted name.
    # Try it only on the fresh popup after an exact profile ID match (or unique-name match with no stored ID), and recheck that same popup at commit.
    $script:confirmReadHwnd = $h
    $allowWrapped = [bool]($script:exactConfirmId -or ($uniqueName -and -not $wechatId -and $nameShown))
    if ($wrappedCommit) { $question = Find-WrappedConfirmQuestion $lines $name $r }
    elseif (-not $short -and $phase -eq "prepare" -and $h -ne $mainHwnd) {
      $wrappedQuestion = Find-WrappedConfirmQuestion $lines $name $(if ($allowWrapped) { $r })
      if ($allowWrapped -and $wrappedQuestion) { $question = $wrappedQuestion; $fromWrappedRead = $true }
      elseif ($allowWrapped -and (-not $question -or $script:wrappedConfirmCandidate -eq $h)) {
        $scale = 2
        $lines = @(Read-Lines $r.Left $r.Top $width $height 2 | Sort-Object { $_.top })
        $confirmLineCount2x = $lines.Count
        $question = Find-WrappedConfirmQuestion $lines $name $r
        $fromWrappedRead = [bool]$question
      }
      # A detected wrapped question must satisfy the full-name and ID/unique-name checks before any delete.
      if (-not $fromWrappedRead -and $script:wrappedConfirmCandidate -eq $h) { & $recordConfirmMiss; return $null }
    }
    # The Windows engine read 删除"O®"? as 删除°C@"?. Re-read only the question line after an exact card ID check.
    if (-not $question -and $short -and ($shortLineCommit -or ($phase -eq 'prepare' -and $script:exactConfirmId)) -and
        $name -match '[\p{P}\p{S}]') {
      $hint = $lines | Where-Object { (Fold $_.text) -match '^删除(?:["“”].{1,24}|.{1,24}\?)$' } | Select-Object -First 1
      if ($hint -and @($lines | Where-Object { (Fold $_.text) -eq '删除' -and $_.top -gt $hint.bottom }).Count) {
        $reading = Read-ConfirmLineText $hint $r
        if ($reading) { $script:confirmShortReadCount++ }
        if ($reading -and [double]$reading.score -ge 0.8 -and (Fold $reading.text) -match $shortQuestion -and
            (Core $Matches.contact) -ceq $coreName) { $question = $hint; $fromShortLineRead = $true }
      }
    }
    if (-not $question) { & $recordConfirmMiss; continue }
    # The buttons may be read as one line (取消删除).
    $below = @($lines | Where-Object { $_.top -gt $question.bottom })
    # A line reading exactly 删除 first; else the lowest short line holding it (the buttons sit at the bottom).
    $button = $below | Where-Object { (Fold $_.text) -eq '删除' } | Select-Object -Last 1
    if (-not $button -and -not $fromWrappedRead -and -not $fromShortLineRead) { $button = Find-Label @($below | Sort-Object { $_.top } -Descending) '删除' 6 }
    $cancel = $below | Where-Object { (Fold $_.text) -eq '取消' } | Select-Object -Last 1
    if (-not $cancel) { $cancel = Find-Label @($below | Sort-Object { $_.top } -Descending) '取消' 6 }
    return @{ hwnd = $h; button = $button; cancel = $cancel; scale = $scale; by = $(if ($fromWrappedRead) { "wrapped_ocr" } elseif ($fromShortLineRead) { "short_line_ocr" } else { "ocr" }) }
  }
  return $null
}

# The confirm read from the screen, else by the vision model on the topmost window this run opened, never the chat window (the app checks that
# its question names this person with 删除). An AI-found 删除 must lie inside that window.
function Find-Confirm([int]$ms) {
  $dialog = Wait-For { Read-Confirm } $ms
  if ($phase -eq "prepare" -and $script:wrappedConfirmCandidate -and @(Get-Popups) -contains $script:wrappedConfirmCandidate) {
    if ($dialog -and $dialog.by -eq "wrapped_ocr" -and -not (Forced "confirm")) { return $dialog }
    return $null
  }
  if ($dialog -and $dialog.button -and -not (Forced "confirm")) { return $dialog }
  # A name of symbols is confirmed only by the checks in Read-Confirm (its letter, the window the press opened, the same
  # window at commit): the vision model sees none of them, so it is never asked (third review 2026-12-03).
  if ($phase -eq "commit" -and $env:XIAOXI_VDEL_WRAPPED_CONFIRM -eq "1") { return $dialog }
  if ($coreName.Length -lt 2) { return $dialog }
  $h = if ($dialog) { $dialog.hwnd } else {
    Get-Popups | Where-Object { $phase -ne "prepare" -or @($script:beforeConfirm) -notcontains $_ } | Select-Object -First 1
  }
  # Only a window this run opened: a 删除 on the chat window itself (multi-select bar, a message) is never asked about.
  if (-not $h -or $h -eq $mainHwnd) { return $dialog }
  # At commit (a new process) the vision model is asked only about the very window prepare confirmed: another 删除
  # dialog that appeared meanwhile is never pressed (fourth review 2026-12-03).
  if ($phase -eq "commit" -and [string]$h -ne [string]$env:XIAOXI_VDEL_CONFIRM_HWND) { return $dialog }
  Uncover $h
  $r = Rect $h
  $ai = Ask-Eyes "confirm" $r.Left $r.Top ($r.Right - $r.Left) ($r.Bottom - $r.Top)
  if (-not $ai -or -not $ai.ok -or -not $ai.points.delete) { return $dialog }
  $b = $ai.points.delete
  if ($b.x -le $r.Left -or $b.x -ge $r.Right -or $b.y -le $r.Top -or $b.y -ge $r.Bottom) { return $dialog }
  $c = $ai.points.cancel
  if ($c -and ($c.x -le $r.Left -or $c.x -ge $r.Right -or $c.y -le $r.Top -or $c.y -ge $r.Bottom)) { $c = $null }
  return @{ hwnd = $h; button = $b; cancel = $c; by = "ai" }
}
function Test-ReadbackTitle($text, [string]$expectedCore) {
  $title = Core $text
  $cut = $text -match '(…|\.{2,})$'
  return ($title -eq $expectedCore -or ($expectedCore.Length -ge 3 -and (Like $title $expectedCore 1)) -or
    ($cut -and $title.Length -ge 2 -and $expectedCore.StartsWith($title)))
}
function Get-DeleteReadbackKind($head, [string]$expectedCore, $rect) {
  if ($expectedCore.Length -lt 2) { return "short_title_unverifiable" }
  $rows = @($head | Where-Object { $_.left -ge $rect.Left -and $_.left -lt $rect.TitleStartRight -and
    $_.top -ge $rect.Top -and ($_.top + $_.bottom) / 2 -le $rect.TitleBottom -and (Core $_.text).Length -ge 2 })
  if ($rows.Count -ne 1) { return "title_unreadable" }
  $title = $rows[0]
  if (Test-ReadbackTitle $title.text $expectedCore) { return "same_title_visible" }
  # Absence in one OCR result is not enough: a field frame still showed the old title when Windows misread it.
  $second = Read-ConfirmLineText $title $rect
  if (-not $second -or [double]$second.score -lt 0.8) { return "title_unverified" }
  if (Test-ReadbackTitle $second.text $expectedCore) { return "same_title_visible" }
  if ((Core $second.text) -ceq (Core $title.text)) { return "title_changed" }
  return "title_unverified"
}
function Test-DeleteReadbackWindow {
  return (-not (Lease-Broken) -and [XiaoxiVisualDelete]::GetForegroundWindow().ToInt64() -eq $mainHwnd)
}
$main = Rect $mainHwnd
$mw = $main.Right - $main.Left; $mh = $main.Bottom - $main.Top
if (-not $engine) { if ($phase -eq "commit") { Close-Opened }; Out-Result $false "visual" "ocr_unavailable" }
if ($mw -lt 300 -or $mh -lt 300) { if ($phase -eq "commit") { Close-Opened }; Out-Result $false "window" "wechat_main_window_not_found" }

if ($phase -eq "commit") {
  if ($env:XIAOXI_VDEL_COVER_TEST -eq "1") { Raise-Window $mainHwnd }
  $dialog = Find-Confirm 1500
  if (-not $dialog -or -not $dialog.button) { Close-Opened; Out-Result $false "commit" "confirm_dialog_gone" @{ notClicked = $true } }
  Save-DeleteFrame "commit" @{ by = [string]$dialog.by }
  $expectedHwnd = if ($dialog.by -eq "wrapped_ocr" -or $coreName.Length -lt 2) { $dialog.hwnd } else { 0 }
  Press $dialog.button.x $dialog.button.y "commit" $expectedHwnd
  # Deleted when the confirm and the card are gone and the chat of this person is closed (its title no longer shown).
  # After the press nothing is moved: the check only looks.
  $gone = Wait-For { if (-not (Read-Confirm -Still) -and -not @(Get-Popups).Count) { $true } } 4000
  $verifyKind = "popups_not_cleared"
  if ($gone) {
    $script:confirmHandled = $true
    $dpi = [XiaoxiVisualDelete]::GetDpiForWindow([IntPtr]$mainHwnd)
    $readVerifyState = {
      $currentMain = Rect $mainHwnd
      $cmw = $currentMain.Right - $currentMain.Left; $cmh = $currentMain.Bottom - $currentMain.Top
      $band = Get-WechatHeaderBounds $currentMain $dpi
      if (-not (Test-DeleteReadbackWindow)) { return @{ kind = "readback_interrupted" } }
      if (-not $band) { return @{ kind = "title_unreadable" } }
      $paneBand = New-Object System.Drawing.Bitmap ([int]($band.Right - $band.Left)), ([int]($band.Bottom - $band.Top))
      try { if ([XiaoxiScreenPixels]::Copy($paneBand, $band.Left, $band.Top)) { $band.Left += [int](Get-WechatTitleLeft $paneBand) } } finally { $paneBand.Dispose() }
      $band.TitleStartRight = $band.Left + 64 * $dpi / 96.0
      $band.TitleBottom = $band.Bottom
      # Leave room for glyphs extending below the title band; candidate centres must still lie within it.
      $band.Bottom = [Math]::Min($currentMain.Bottom, $band.Bottom + [Math]::Ceiling(12 * $dpi / 96.0))
      $head = @(Read-Lines $band.Left $band.Top ($band.Right - $band.Left) ($band.Bottom - $band.Top))
      $headCopyOk = [bool]$script:lastReadCopyOk
      $script:confirmLineBudgetStarted = $false
      $script:lineOcrIdErrors = 0
      $vk = Get-DeleteReadbackKind $head $coreName $band
      if (-not (Test-DeleteReadbackWindow) -or -not $headCopyOk) { return @{ kind = "readback_interrupted" } }
      if (($vk -eq "title_unreadable" -or $vk -eq "short_title_unverifiable") -and $head.Count -eq 0) {
        $headerDots = @(Find-Dots ($currentMain.Left + [int]($cmw * 0.6)) $currentMain.Top ([int]($cmw * 0.4)) ([Math]::Max(40, [int]($cmh * 0.1))))
        if (-not $script:lastDotsCopyOk) { return @{ kind = "readback_interrupted" } }
        if ($headerDots.Count -eq 0) { return @{ kind = "chat_cleared_candidate" } }
      }
      return @{ kind = $vk }
    }
    $state = & $readVerifyState
    $verifyKind = $state.kind
    for ($retry = 0; $retry -lt 4 -and $verifyKind -eq "same_title_visible"; $retry++) {
      Start-Sleep -Milliseconds 500
      $state = & $readVerifyState
      $verifyKind = $state.kind
    }
    if ($verifyKind -eq "chat_cleared_candidate") {
      Start-Sleep -Milliseconds 300
      $state2 = & $readVerifyState
      if ($state2.kind -eq "chat_cleared_candidate") { Out-Result $true "commit" "" @{ deleted = $true; verify_kind = "chat_cleared" } }
      $verifyKind = $state2.kind
    }
    if ($verifyKind -eq "title_changed") { Out-Result $true "commit" "" @{ deleted = $true } }
  }
  Save-DeleteFrame "stop" @{ reason = "delete_outcome_unknown"; stage = "verify"; verify_kind = $verifyKind }
  $script:stopFrameSaved = $true
  Out-Result $false "verify" "delete_outcome_unknown" @{ outcomeUnknown = $true }
}

# Look only (development): what the steps below would see, nothing pressed.
if ($phase -eq "probe") {
  $band = [Math]::Max(40, [int]($mh * 0.1))
  $dots = @(Find-Dots ($main.Left + [int]($mw * 0.6)) $main.Top ([int]($mw * 0.4)) $band)
  $right = @(Read-Lines ($main.Left + [int]($mw * 0.55)) $main.Top ([int]($mw * 0.45)) $mh)  # same crop as $panelProbe
  Out-Result $true "probe" "" @{ window = @($main.Left, $main.Top, $mw, $mh); band = $band; dots = @($dots | ForEach-Object { "$($_.x),$($_.y)" });
    lines = @($right | Select-Object -First 25 | ForEach-Object { "$([int]$_.left),$([int]$_.top) $($_.text) like:$((Like $_.text '查找聊天内容'))" }) }
}
Save-DeleteFrame "start"
# 1. The chat's "…" (聊天信息): the rightmost three dots in the band of the chat title, unless the panel is open.
$script:panelReads = 0; $script:panelLines = 0
$panelProbe = { $lines = @(Read-Lines ($main.Left + [int]($mw * 0.55)) $main.Top ([int]($mw * 0.45)) $mh); $script:panelReads++; $script:panelLines = $lines.Count
  # Two of its labels in one column: a short chat message alone (say 消息免打扰) is not the panel.
  $labels = @($lines | Where-Object { (Like $_.text '查找聊天内容' 2) -or (Like $_.text '消息免打扰' 1) -or (Like $_.text '置顶聊天' 1) } | Sort-Object { $_.top })
  foreach ($a in $labels) { if (@($labels | Where-Object { $_ -ne $a -and [Math]::Abs($_.left - $a.left) -le 12 }).Count) { return $a } }
  return $null }
$script:panelPresses = @()
$panel = & $panelProbe
# A press right after the chat opened can be swallowed while WeChat still switches (seen on the dev machine):
# settle first, and press once more when the panel does not come.
for ($try = 0; -not $panel -and $try -lt 2; $try++) {
  Start-Sleep -Milliseconds 600
  $band = [Math]::Max(40, [int]($mh * 0.1))
  # @( ) around the sort too: one result would otherwise be a bare hashtable, and [0] of it is $null.
  $dots = @(@(Find-Dots ($main.Left + [int]($mw * 0.6)) $main.Top ([int]($mw * 0.4)) $band) | Sort-Object { $_.x } -Descending)
  if (-not $dots.Count) { Out-Result $false "member" "chat_info_button_not_found" }
  $script:panelPresses += "$($dots[0].x),$($dots[0].y)"
  Press $dots[0].x $dots[0].y "member"
  # The panel slides in and one reading takes about a second: wait before looking, and long enough. A second
  # press on an open panel would close it again.
  Start-Sleep -Milliseconds 800
  $panel = Wait-For $panelProbe 4000
}
if (-not $panel) { Close-Opened; Out-Result $false "member" "chat_info_panel_not_shown" @{ presses = $script:panelPresses; reads = $script:panelReads; last_line_count = $script:panelLines } }
Save-DeleteFrame "panel" @{ presses = @($script:panelPresses).Count }

# 2. The one member: the avatar left of 添加 on its row (its label is too small to read reliably; who it is is
# checked on the card). A group's panel lists group settings and is refused.
$lines = @(Read-Lines ([int]$panel.left - 30) $main.Top ($main.Right - [int]$panel.left + 30) ($main.Bottom - $main.Top))
$groupLabels = @(@('群聊名称', '群公告', '我在本群的昵称', '显示群成员昵称') | Where-Object { $label = $_; $lines | Where-Object { Like $_.text $label 1 } })
if ($groupLabels.Count -ge 2) { Close-Opened; Out-Result $false "member" "chat_member_mismatch" @{ group = $true } }
# 添加 sits above the panel's labels, under its box; it may be read in one line with the member's name.
$add = Find-Label @($lines | Where-Object { $_.top -lt $panel.top }) '添加' 26
$block = $null
if ($add) {
  $addHeight = $add.bottom - $add.top
  $rowTop = [int]($add.top - 5 * $addHeight); $rowBottom = [int]$add.top - 2
  # Start left of the 添加 box, which is wider than its label (about 2.8 label heights across).
  $scanRight = [int]($add.x - 2 * $addHeight)
  if (($scanRight - $panel.left + 30) -ge 8 -and ($rowBottom - $rowTop) -ge 8) {
    $shot = New-Object System.Drawing.Bitmap ([int]($scanRight - $panel.left + 30)), ([int]($rowBottom - $rowTop))
    try {
      [void][XiaoxiScreenPixels]::Copy($shot, [int]$panel.left - 30, $rowTop)
      $block = [XiaoxiVisualDelete]::BlockLeftOf($shot, $shot.Width - 2, 0, $shot.Height - 1)
    } finally { $shot.Dispose() }
  }
}
if ($block -and -not (Forced "member")) { $avatarX = [int]$panel.left - 30 + ($block[0] + $block[2]) / 2; $avatarY = $rowTop + ($block[1] + $block[3]) / 2 }
else {
  # The vision model on the panel: one member's avatar, not a group. Who it is is still checked on the card.
  $ai = Ask-Eyes "member" ([int]$panel.left - 30) $main.Top ($main.Right - [int]$panel.left + 30) ($main.Bottom - $main.Top)
  if ($ai -and $ai.group) { Close-Opened; Out-Result $false "member" "chat_member_mismatch" @{ group = $true } }
  if (-not $ai -or -not $ai.ok -or -not $ai.points.main) { Close-Opened; Out-Result $false "member" "chat_member_not_found" @{ add_found = [bool]$add; line_count = $lines.Count } }
  $avatarX = $ai.points.main.x; $avatarY = $ai.points.main.y
}
Press $avatarX $avatarY "profile"

# 3. The profile card: a new WeChat window showing this name, and the same 微信号 when the list has one.
$card = Wait-For { @(Get-Popups) | Select-Object -First 1 } 3000
if (-not $card) { Close-Opened; Out-Result $false "profile" "profile_card_not_found" }
Start-Sleep -Milliseconds 400
# Development only: the chat window brought over the card, as happened on the 200% laptop (1.3.77).
if ($env:XIAOXI_VDEL_COVER_TEST -eq "1") { Raise-Window $mainHwnd }
Uncover $card
$cr = Rect $card; $cw = $cr.Right - $cr.Left; $ch = $cr.Bottom - $cr.Top
$cardLines = @(Read-Lines $cr.Left $cr.Top $cw $ch)
# The whole line, or the line with one extra character (the card's small person icon read as a character).
$nameShown = Test-NameOnCard $cardLines $coreName
$nameByLineOcr = $false
if (-not $nameShown -and $coreName.Length -ge 2 -and $script:labelSet.Count -gt 0 -and $env:XIAOXI_LINE_OCR_URL) {
  $column = @($script:labelSet | ForEach-Object { $_.left } | Sort-Object)[0]
  $firstLabelObj = @($script:labelSet | Sort-Object { $_.top })[0]
  $firstLabel = $firstLabelObj.top
  $labelHeight = [Math]::Max(12, [int]($firstLabelObj.bottom - $firstLabelObj.top))
  # Only when Windows OCR read zero text in the card's name column above the labels (never overrides a different read name).
  $aboveInCol = @($cardLines | Where-Object { $_ -and $_.text -and (Core $_.text) -and $_.bottom -le $firstLabel + $labelHeight / 2 -and [Math]::Abs($_.left - $column) -le $labelHeight * 2.5 })
  if (-not $aboveInCol.Count) {
    $nameLeft = [Math]::Max([int]$cr.Left + 4, [int]$column - 6)
    $nameRight = [int]$cr.Right - [Math]::Max(64, [int][Math]::Ceiling($cw * 0.16))
    $nameTop = [Math]::Max([int]$cr.Top + 16, [int]($firstLabel - $labelHeight * 2.7))
    $nameBottom = [Math]::Max($nameTop + 8, [int]($firstLabel - 3))
    if (($nameRight - $nameLeft) -ge 20 -and ($nameBottom - $nameTop) -ge 10) {
      $nameBitmap = New-Object System.Drawing.Bitmap ($nameRight - $nameLeft), ($nameBottom - $nameTop)
      try {
        if ([XiaoxiScreenPixels]::Copy($nameBitmap, $nameLeft, $nameTop)) {
          $script:lineOcrBudget.Restart(); $script:lineOcrIdErrors = 0
          $nameReading = Read-SearchLineOcr $nameBitmap 0 0 $nameBitmap.Width $nameBitmap.Height
          if ($nameReading -and [double]$nameReading.score -ge 0.8 -and (Core ([string]$nameReading.text)) -ceq $coreName) {
            $nameShown = $true
            $nameByLineOcr = $true
          }
        }
      } finally { $nameBitmap.Dispose() }
    }
  } else {
    $maxH = ($aboveInCol | ForEach-Object { [Math]::Max(1, $_.bottom - $_.top) } | Measure-Object -Maximum).Maximum
    $nameRows = @($aboveInCol | Where-Object { ($_.bottom - $_.top) -gt $maxH * 0.65 -or ($_.right - $_.left) -gt $maxH * 0.85 } | Sort-Object { $_.top })
    if ($nameRows.Count -ge 1 -and $nameRows.Count -le 3) {
      $nameLeft = [Math]::Max([int]$cr.Left + 4, [int]$column - 6)
      $nameRight = [int]$cr.Right - [Math]::Max(64, [int][Math]::Ceiling($cw * 0.16))
      $script:lineOcrBudget.Restart(); $script:lineOcrIdErrors = 0
      $ppTexts = @(); $allConfident = $true
      foreach ($row in $nameRows) {
        $rowTop = [Math]::Max([int]$cr.Top + 4, [int]($row.top - 4))
        $rowBottom = [Math]::Min([int]($firstLabel - 2), [int]($row.bottom + 4))
        $rw = $nameRight - $nameLeft; $rh = $rowBottom - $rowTop
        if ($rw -lt 20 -or $rh -lt 8) { $allConfident = $false; break }
        $rowBitmap = New-Object System.Drawing.Bitmap $rw, $rh
        $rowBig = $null
        try {
          if (-not [XiaoxiScreenPixels]::Copy($rowBitmap, $nameLeft, $rowTop)) { $allConfident = $false; break }
          $rowBig = New-Object System.Drawing.Bitmap ($rw * 2), ($rh * 2)
          $rg = [System.Drawing.Graphics]::FromImage($rowBig)
          try { $rg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic; $rg.DrawImage($rowBitmap, 0, 0, $rowBig.Width, $rowBig.Height) }
          finally { $rg.Dispose() }
          $nameReading = Read-SearchLineOcr $rowBig 0 0 $rowBig.Width $rowBig.Height
          if (-not $nameReading -or [double]$nameReading.score -lt 0.8) { $allConfident = $false; break }
          $ppTexts += [string]$nameReading.text
        } finally { $rowBitmap.Dispose(); if ($rowBig) { $rowBig.Dispose() } }
      }
      if ($allConfident -and $ppTexts.Count -eq $nameRows.Count -and (Core ($ppTexts -join '')) -ceq $coreName) {
        $nameShown = $true
        $nameByLineOcr = $true
      }
    }
  }
}
$idLine = $cardLines | Where-Object { $_.text -match '^微信号[:：]?(.+)$' } | Select-Object -First 1
$idTail = Get-IdTail $cardLines $idLine
# The tail is taken only where it completes a reading that the stored 微信号 starts with: a line below that is not the
# 微信号's end (a region read without its label) never changes the reading.
function Add-IdTail([string]$read) {
  $base = (Fold $read).ToLowerInvariant(); $stored = (Fold $wechatId).ToLowerInvariant()
  # Only a tail that makes exactly the stored 微信号: never a reading built from another person's 微信号 and a line below.
  if ($idTail -and $base -and ($base + (Fold $idTail).ToLowerInvariant()) -eq $stored) { return $read + $idTail }
  return $read
}
function Get-CardIdBandRect($idLine, $cardRect, [int]$padRight = 40) {
  $cardWidth = [Math]::Max(1, [int]($cardRect.Right - $cardRect.Left))
  # WeChat's Qt profile popup includes a ~30px transparent drop shadow on the right edge; stay inside the white card.
  $innerRight = [int]$cardRect.Right - [Math]::Max(34, [int][Math]::Ceiling($cardWidth * 0.09))
  $left = [Math]::Max([int]$cardRect.Left + 4, [int]$idLine.left - 6)
  $right = [Math]::Min([int]$idLine.right + $padRight, $innerRight)
  $right = [Math]::Max($left + 20, $right)
  $top = [Math]::Max([int]$cardRect.Top + 4, [int]$idLine.top - 5)
  $bottom = [Math]::Min([int]$cardRect.Bottom - 4, [int]$idLine.bottom + 5)
  return @{ Left = $left; Top = $top; Right = $right; Bottom = $bottom; Width = [Math]::Max(1, $right - $left); Height = [Math]::Max(1, $bottom - $top) }
}
# Windows' OCR drops a single character that wrapped onto the card's second line. Only when
# the stored 微信号 is the reading plus one to three characters: the line reader reads that place, and it must show exactly those.
function Read-CardIdTail([string]$read, [string]$stored, $idLine, $cardRect) {
  $base = (Fold $read).ToLowerInvariant(); $full = (Fold $stored).ToLowerInvariant()
  $missing = $full.Length - $base.Length
  if (-not $base -or $missing -lt 1 -or $missing -gt 3 -or -not $full.StartsWith($base, [StringComparison]::Ordinal)) { return "" }
  $band = Get-CardIdBandRect $idLine $cardRect 40
  $height = [Math]::Max(1, [int]$idLine.bottom - [int]$idLine.top)
  $top = [int]$idLine.bottom + [Math]::Max(1, [int]($height * 0.05)); $rows = [int]($height * 1.3)
  if ($rows -lt 6 -or $top + $rows -gt [int]$cardRect.Bottom - 4) { return "" }
  $below = $null; $big = $null; $graphics = $null
  try {
    $below = New-Object System.Drawing.Bitmap $band.Width, $rows
    if (-not [XiaoxiScreenPixels]::Copy($below, $band.Left, $top)) { return "" }
    $big = New-Object System.Drawing.Bitmap ($band.Width * 3), ($rows * 3)
    $graphics = [System.Drawing.Graphics]::FromImage($big)
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.DrawImage($below, 0, 0, $big.Width, $big.Height)
    $script:lineOcrBudget.Restart(); $script:lineOcrIdErrors = 0
    $reading = Read-SearchLineOcr $big 0 0 $big.Width $big.Height
    if ($reading -and [double]$reading.score -ge 0.8 -and (Fold ([string]$reading.text)).ToLowerInvariant() -ceq $full.Substring($base.Length)) { return (Fold ([string]$reading.text)) }
    return ""
  } finally { foreach ($resource in @($graphics, $big, $below)) { if ($null -ne $resource) { $resource.Dispose() } } }
}
function Select-CardWechatId([string]$ocrId, [string]$lineId, [string]$wechatId) {
  $candidates = @($lineId, $ocrId) | Where-Object { $_ } | ForEach-Object { Add-IdTail $_ }
  if (-not $candidates.Count) { return "" }
  if ($wechatId) {
    $stored = (Fold $wechatId).ToLowerInvariant()
    foreach ($candidate in $candidates) {
      if ((Fold $candidate).ToLowerInvariant() -eq $stored) { return $candidate }
    }
    $storedShape = Get-IdShape $wechatId
    foreach ($candidate in $candidates) {
      if ((Get-IdShape $candidate) -eq $storedShape) { return $candidate }
    }
  }
  return $candidates[0]
}
$ocrShownId = if ($idLine) { Add-IdTail ([regex]::Match($idLine.text, '^微信号[:：]?(.+)$').Groups[1].Value) } else { "" }
$shownId = $ocrShownId
$idBand = $null
$lineIdRead = ""
$normal = { param($text) ([string]$text -replace '[\s​-‏﻿]', '').ToLowerInvariant() }
# The 微信号 is small gray text that Windows' OCR can shorten (14 characters read as 12 on the dev machine): its line
# alone is read again at larger scales, and a reading equal to the stored 微信号 counts. An exact match cannot be
# made up from another person's 微信号, so extra readings never let a different person through.
# First the desktop app's PP-OCRv4 line reader (the one touch uses for this caption), when it runs.
if ($idLine -and $wechatId -and (& $normal $shownId) -ne (& $normal $wechatId)) {
  $idBand = Get-CardIdBandRect $idLine $cr 40
  $bandBitmap = New-Object System.Drawing.Bitmap $idBand.Width, $idBand.Height
  try {
    if ([XiaoxiScreenPixels]::Copy($bandBitmap, $idBand.Left, $idBand.Top)) {
      $script:lineOcrBudget.Restart(); $script:lineOcrIdErrors = 0
      # At twice the size: at the original size a run of one character (88888888) is read one short.
      $lineReading = Read-SearchLineOcrScaled $bandBitmap 0 0 $idBand.Width $idBand.Height
      if ($lineReading -and [double]$lineReading.score -ge 0.8) {
        $read = [regex]::Match((Fold ([string]$lineReading.text)), '微信号[:：]?(.+)$').Groups[1].Value
        if ($read) { $lineIdRead = $read; $idCheck_line = $true; $shownId = Select-CardWechatId $ocrShownId $lineIdRead $wechatId }
      }
    }
  } finally { $bandBitmap.Dispose() }
}
if ($idLine -and $wechatId -and (& $normal $shownId) -ne (& $normal $wechatId)) {
  $zoomBand = if ($idBand) { $idBand } else { Get-CardIdBandRect $idLine $cr 40 }
  foreach ($zoom in 4, 5, 6) {
    $again = @(Read-Lines $zoomBand.Left $zoomBand.Top $zoomBand.Width $zoomBand.Height $zoom) |
      Where-Object { $_.text -match '微信号[:：]?(.+)$' } | Select-Object -First 1
    if ($again) { $read = [regex]::Match($again.text, '微信号[:：]?(.+)$').Groups[1].Value; $read = Add-IdTail $read; if ((& $normal $read) -eq (& $normal $wechatId)) { $shownId = $read; break } }
  }
}
if ($idLine -and $wechatId -and $env:XIAOXI_LINE_OCR_URL -and (& $normal $shownId) -ne (& $normal $wechatId)) {
  foreach ($read in @($lineIdRead, $ocrShownId) | Where-Object { $_ } | Select-Object -Unique) {
    $wrappedTail = Read-CardIdTail $read $wechatId $idLine $cr
    if ($wrappedTail -and (& $normal ($read + $wrappedTail)) -eq (& $normal $wechatId)) { $idTail = $wrappedTail; $shownId = $read + $wrappedTail; $idCheck_line = $true; break }
  }
}
$idCheck = @{ id_label_kind = $(if ($idLine) { "inline" } else { "none" }); id_value_kind = "ocr"; shown_length = $shownId.Length; stored_length = $wechatId.Length;
  same_ignoring_case = ((& $normal $shownId) -eq (& $normal $wechatId)) }
$idCheck.id_wrapped = [bool]($idTail -and $shownId.EndsWith($idTail))
# Same shape (only 1/l/I or 0/o differ) counts only beside the name: two checks that each passed, never one alone.
# Never where the 微信号 alone must decide ($requireId: the title was not confirmed, or the row came from a 微信号 one or
# two characters off): two friends may differ by exactly a 1 and an l.
# And only when the 微信号 search itself opened this chat: opened by name, two friends of one name differ only by the
# 微信号, perhaps by just a 1 and an l (second review 2026-12-03).
$openedById = $env:XIAOXI_DELETE_OPENED_BY_ID -eq "1"
$idCheck.same_shape = [bool]($openedById -and -not $requireId -and $wechatId -and $shownId -and $nameShown -and (Get-IdShape $shownId) -eq (Get-IdShape $wechatId))
$idCheck.id_check_state = if (-not $wechatId) { "no_stored_id" } elseif ($idCheck.same_ignoring_case -or $idCheck.same_shape) { "matched" } elseif ($shownId) { "mismatch" } elseif ($uniqueName) { "degraded_unread" } else { "unread" }
# A 微信号 read on the card that differs is another person (or a misreading): always stop, a delete cannot be undone.
$idCheck.line_reader = [bool]$idCheck_line
$cardNote = @{
  name_shown = [bool]$nameShown; name_by_line_ocr = [bool]$nameByLineOcr; id_check_state = [string]$idCheck.id_check_state; card_lines = @($cardLines | Select-Object -First 25 | ForEach-Object { [string]$_.text })
  # Where each line stood (left, top, height): the name check is by layout, so a skipped card is replayed from these.
  card_boxes = @($cardLines | Select-Object -First 25 | ForEach-Object { "{0},{1},{2}" -f [int]$_.left, [int]$_.top, [int]($_.bottom - $_.top) })
  fn = "Test-NameOnCard"; expectedCore = [string]$coreName
  ocr_lines = @($cardLines | Select-Object -First 30 | ForEach-Object { @{ text = [string]$_.text; left = [int]$_.left; top = [int]$_.top; right = [int]$_.right; bottom = [int]$_.bottom } })
  result = @{ nameShown = [bool]$nameShown }
}
if ($idBand) { $cardNote.id_band = @($idBand.Left, $idBand.Top, $idBand.Width, $idBand.Height) }
if ($lineIdRead) { $cardNote.line_id_read = $lineIdRead }
if (-not $nameShown) { Save-DeleteFrame "card" $cardNote -Lossless } else { Save-DeleteFrame "card" $cardNote }
if (-not $nameShown -and $idCheck.id_check_state -ne "matched") { Close-Opened; Out-Result $false "profile" "chat_title_mismatch" @{ id_check = $idCheck } }
if ($idCheck.id_check_state -eq "mismatch") { Close-Opened; Out-Result $false "profile" "profile_wechat_id_mismatch" @{ id_check = $idCheck } }
if ($idCheck.id_check_state -eq "unread") { Close-Opened; Out-Result $false "profile" "profile_wechat_id_unreadable" @{ id_check = $idCheck } }
if ($requireId -and $idCheck.id_check_state -ne "matched") { Close-Opened; Out-Result $false "profile" "chat_title_mismatch" @{ id_check = $idCheck } }

# 4. The card's "…" (on the name's row, top right) → 删除联系人. A card without it is not a friend any more.
$more = @(Find-Dots ($cr.Left + [int]($cw * 0.5)) $cr.Top ([int]($cw * 0.5)) ([int]($ch * 0.3))) | Sort-Object { $_.x } -Descending | Select-Object -First 1
# No "…": not a friend any more only when the card shows 发消息 without 语音聊天/视频聊天 (dev machine 2026-11-26);
# otherwise the dots were just not seen (dark mode, animation) and the person may be tried again.
if (Forced "card_more") { $more = $null }
if (-not $more) {
  $notFriend = ($cardLines | Where-Object { Like $_.text '发消息' 0 }) -and -not ($cardLines | Where-Object { (Like $_.text '语音聊天' 1) -or (Like $_.text '视频聊天' 1) })
  if ($notFriend) { Close-Opened; Out-Result $false "menu" "contact_not_friend" @{ id_check = $idCheck } }
  Uncover $card
  $ai = Ask-Eyes "card_more" $cr.Left $cr.Top $cw ([int]($ch * 0.4))
  if (-not $ai -or -not $ai.ok -or -not $ai.points.main) { Close-Opened; Out-Result $false "menu" "profile_more_not_found" @{ id_check = $idCheck } }
  $more = $ai.points.main
}
Press $more.x $more.y "menu"
$item = Wait-For {
  foreach ($h in @(Get-Popups)) { Uncover $h; $r = Rect $h; $hit = Find-Label @(Read-Lines $r.Left $r.Top ($r.Right - $r.Left) ($r.Bottom - $r.Top)) '删除联系人' 10; if ($hit) { return $hit } }
} 3000
if (Forced "menu_item") { $item = $null }
if (-not $item) {
  # The menu is the topmost window this run opened other than the card (or drawn on the card itself).
  $menuWindow = @(Get-Popups | Where-Object { $_ -ne $card }) | Select-Object -First 1
  if (-not $menuWindow) { $menuWindow = $card }
  Uncover $menuWindow
  $r = Rect $menuWindow
  $ai = Ask-Eyes "menu_item" $r.Left $r.Top ($r.Right - $r.Left) ($r.Bottom - $r.Top)
  if (-not $ai -or -not $ai.ok -or -not $ai.points.main) { Close-Opened; Out-Result $false "menu" "delete_menu_item_not_found" @{ id_check = $idCheck } }
  $item = $ai.points.main
}
Save-DeleteFrame "menu"
$script:exactConfirmId = $idCheck.id_check_state -eq 'matched' -and $idCheck.same_ignoring_case
$script:wrappedConfirmAllowed = $script:exactConfirmId -or ($uniqueName -and -not $wechatId -and $nameShown)
$script:beforeConfirm = @(Get-Popups)
Press $item.x $item.y "confirm"

# 5. The confirm names this person; it is left open for commit (or cancelled on a look-only run).
$script:trackSymbolConfirm = $confirm -and $coreName.Length -eq 1 -and $name -match '[\p{P}\p{S}]' -and $idCheck.id_check_state -eq 'matched'
$dialog = Find-Confirm 4000
$confirmResult = @{ id_check = $idCheck; confirm_checked = [bool]($dialog -and $dialog.button -and $dialog.by -ne 'ai') }
if ($confirm -and $script:exactConfirmId -and $script:wrappedConfirmCandidate) {
  $confirmResult.long_confirm = if ($dialog -and $dialog.hwnd -eq $script:wrappedConfirmExact -and $dialog.button -and $dialog.by -eq 'wrapped_ocr') { 'passed' }
    elseif ($script:wrappedConfirmWindow -and (-not $dialog -or ($dialog.hwnd -eq $script:wrappedConfirmWindow -and -not $dialog.button))) { 'recurred' }
    else { 'inconclusive' }
  if (-not $dialog -and @(Get-Popups) -contains $script:wrappedConfirmCandidate) {
    $note = @{ confirm_observation = "long_confirmation_unread" }
    if ($script:lastConfirmReplay) { $note = $script:lastConfirmReplay + $note }
    Save-DeleteFrame "confirm_unread" $note -Lossless -CaptureWindow $script:wrappedConfirmCandidate
    $script:stopFrameSaved = $true
  }
}
if ($script:trackSymbolConfirm) {
  $confirmResult.symbol_confirm = if ($dialog -and $dialog.button) { 'passed' }
    elseif (-not $dialog -and $script:symbolConfirmWindow) { 'recurred' }
    else { 'inconclusive' }
  if ($confirmResult.symbol_confirm -eq 'recurred' -and @(Get-Popups) -contains $script:symbolConfirmWindow) {
    $note = @{ confirm_observation = "symbol_name_unread" }
    if ($script:lastConfirmReplay) { $note = $script:lastConfirmReplay + $note }
    Save-DeleteFrame "confirm_unread" $note -Lossless -CaptureWindow $script:symbolConfirmWindow
    $script:stopFrameSaved = $true
  }
}
if (-not $dialog) {
  if (-not $script:stopFrameSaved -and $script:lastConfirmReplay) { $script:stopFrameSaved = $true; Save-DeleteFrame "stop" $script:lastConfirmReplay -Lossless }
  Close-Opened; Out-Result $false "confirm" "confirm_dialog_not_shown" $confirmResult
}
Save-DeleteFrame "confirm" @{ by = [string]$dialog.by; button = [bool]$dialog.button; cancel = [bool]$dialog.cancel }
# From here a stop presses 取消 before closing: the confirm frame above is its picture, not a stop frame taken after.
$script:stopFrameSaved = $true
if (-not $dialog.button) { if ($dialog.cancel) { Press $dialog.cancel.x $dialog.cancel.y "confirm" }; Close-Opened; Out-Result $false "confirm" "confirm_button_not_found" $confirmResult }
if (-not $confirm) {
  if ($dialog.cancel) { Press $dialog.cancel.x $dialog.cancel.y "confirm" }
  Close-Opened; Out-Result $false "confirm" "dry_run_stopped_before_delete" @{ dryRun = $true; reached = "confirm"; id_check = $idCheck }
}
$confirmResult.ready = $true
$confirmResult.baseline = @($script:baseline) -join ','
$confirmResult.confirm_hwnd = [string]$dialog.hwnd
$confirmResult.wrapped_confirm = $dialog.by -eq "wrapped_ocr"
$confirmResult.short_line_confirm = $dialog.by -eq "short_line_ocr"
$confirmResult.confirm_scale = $dialog.scale
Out-Result $true "confirm" "" $confirmResult
`;

module.exports = { VISUAL_DELETE_SCRIPT };
