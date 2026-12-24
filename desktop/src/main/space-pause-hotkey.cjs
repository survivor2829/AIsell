// Double press of the space bar pauses a running 微信拓客 (user decision 2026-11-18: anywhere on the
// computer, in place of the small "先暂停" link in 小玺's bubble). While a run is on, WeChat - not
// this app - has the keyboard, so a window shortcut cannot see the key and Electron's globalShortcut
// would take the space bar away from every program. A low-level keyboard hook in its own PowerShell
// process only watches:
// - Only physical presses count. Keys the automation sends are marked injected (LLKHF_INJECTED) and
//   ignored, and messages are pasted, never typed, so a run cannot pause itself.
// - Any other key, or Ctrl/Alt/Shift/Win held, cancels the count: two spaces typed in a sentence or the
//   Ctrl+Space / Shift+Space input-method switches never pause.
// - While a WeChat step is being carried out and WeChat is in front, the space is swallowed so it can
//   never land in a draft being sent. Between steps (auto-reply listening, waiting for the next task)
//   the customer may chat by hand, so nothing is swallowed then; every other program always keeps it.
// The hook only exists while a run can be paused or continued and records no key other than the space bar.
// While a touch runs (setWatch) it also notices the customer using the computer (user 2026-12-23): a
// physical mouse click, wheel or real movement, or any other key. Only that it happened leaves the hook,
// never where the pointer is. The automation's own input is marked injected and never counts.
// It also says when Windows' idle clock started over, to the millisecond: "i" with input the hooks saw, "x"
// without (some keyboards send a signal of their own every 30 seconds; typing in a program run as administrator).
const { spawn } = require("node:child_process");

const DOUBLE_TAP_MS = 450;
const RESTART_AFTER_FAILURE_MS = 60_000;

const HOOK_CSHARP = String.raw`
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

public static class XiaoxiSpacePause {
  [StructLayout(LayoutKind.Sequential)]
  private struct Message { public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam; public uint time; public int x, y; }
  private delegate IntPtr HookCallback(int code, IntPtr message, IntPtr data);
  [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetWindowsHookEx(int hook, HookCallback callback, IntPtr module, uint thread);
  [DllImport("user32.dll")] private static extern bool UnhookWindowsHookEx(IntPtr hook);
  [DllImport("user32.dll")] private static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
  [DllImport("user32.dll")] private static extern int GetMessage(out Message message, IntPtr hwnd, uint min, uint max);
  [DllImport("user32.dll")] private static extern bool PeekMessage(out Message message, IntPtr hwnd, uint min, uint max, uint remove);
  [DllImport("user32.dll")] private static extern bool PostThreadMessage(uint thread, uint message, UIntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string name);

  private static readonly BlockingCollection<string> events = new BlockingCollection<string>(256);
  private static readonly HookCallback callback = OnKeyboard;
  private static readonly ManualResetEventSlim ready = new ManualResetEventSlim(false);
  private static readonly ManualResetEventSlim stopping = new ManualResetEventSlim(false);
  private static readonly HashSet<string> wechatNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "Weixin", "WeChat", "WeChatAppEx" };
  private static IntPtr hook = IntPtr.Zero, lastWindow = IntPtr.Zero;
  private static bool lastWechat, spaceDown;
  private static uint lastSpaceDownTime;
  private static int hasHookSpace, lastHookSpaceTick;
  private static volatile bool swallow, wechatInFront;
  private static uint hookThread;
  private static readonly HookCallback mouseCallback = OnMouse;
  private static IntPtr mouseHook = IntPtr.Zero;
  private static volatile bool watchMouse;
  private static int movedX, movedY, earlierX, earlierY;
  private static uint moveStarted, lastMousePost;
  [StructLayout(LayoutKind.Sequential)] private struct Point { public int x, y; }
  [DllImport("user32.dll")] private static extern bool GetCursorPos(out Point point);
  [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  private static int hookError;
  [StructLayout(LayoutKind.Sequential)] private struct LastInput { public uint size, time; }
  [DllImport("user32.dll")] private static extern bool GetLastInputInfo(ref LastInput info);
  private static int lastHookedTick;
  private static uint clockSeen, clockPending, lastSeenPost;
  private static bool clockStarted, clockWaiting, seenPosted;
  private static void JudgeClock() {
    clockWaiting = false;
    int after = unchecked(Volatile.Read(ref lastHookedTick) - (int)clockPending);
    bool seen = after >= -20 && after < 5000; // Bounded: the tick count wraps, and starts out as 0 here.
    if (!seen) Post("x " + clockPending);
    else if (!seenPosted || unchecked(clockPending - lastSeenPost) >= 1000u) { seenPosted = true; lastSeenPost = clockPending; Post("i " + clockPending); }
  }
  // The hooks may hear of an input a moment after the clock does, so each change is judged a little later.
  private static void WatchClock() {
    var info = new LastInput { size = 8 };
    if (!GetLastInputInfo(ref info)) return;
    if (!clockStarted) { clockStarted = true; clockSeen = info.time; return; }
    if (info.time != clockSeen) {
      if (clockWaiting) JudgeClock();
      clockSeen = clockPending = info.time; clockWaiting = true;
    }
    if (clockWaiting && unchecked((uint)Environment.TickCount - clockPending) >= 75u) JudgeClock();
  }

  private static void Post(string line) { try { events.TryAdd(line); } catch (InvalidOperationException) { } }
  private static bool Held(int key) { return (GetAsyncKeyState(key) & 0x8000) != 0; }
  // Run foreground process lookups on the monitor thread, never inside WH_KEYBOARD_LL (Windows
  // LowLevelHooksTimeout is ~200-300ms and silently drops slow hooks without notifying the process).
  private static void RefreshWechatInFront() {
    IntPtr window = GetForegroundWindow();
    if (window == lastWindow) { wechatInFront = lastWechat; return; }
    bool wechat = false;
    uint pid;
    GetWindowThreadProcessId(window, out pid);
    try { using (var process = System.Diagnostics.Process.GetProcessById((int)pid)) { wechat = wechatNames.Contains(process.ProcessName); } } catch { }
    lastWindow = window; lastWechat = wechat; wechatInFront = wechat;
  }
  private static bool WechatInFront() { return wechatInFront; }
  private static IntPtr OnKeyboard(int code, IntPtr message, IntPtr data) {
    if (code >= 0) {
      int vk = Marshal.ReadInt32(data, 0);
      uint flags = unchecked((uint)Marshal.ReadInt32(data, 8));
      uint time = unchecked((uint)Marshal.ReadInt32(data, 12));
      Volatile.Write(ref lastHookedTick, unchecked((int)time));
      int kind = message.ToInt32();
      bool down = kind == 0x100 || kind == 0x104, up = kind == 0x101 || kind == 0x105;
      if ((flags & 0x10u) == 0) {
        if (vk == 0x20) {
          Volatile.Write(ref lastHookSpaceTick, Environment.TickCount);
          Volatile.Write(ref hasHookSpace, 1);
          // Recover from a missed WM_KEYUP (focus change/popup) after >= 1200ms while still
          // ignoring key auto-repeat while the key stays physically held.
          if (down && (!spaceDown || unchecked(time - lastSpaceDownTime) >= 1200u)) {
            spaceDown = true;
            lastSpaceDownTime = time;
            bool modified = Held(0x11) || Held(0x12) || Held(0x10) || Held(0x5B) || Held(0x5C);
            Post((modified ? "o " : "d ") + time);
          } else if (down) {
            lastSpaceDownTime = time;
          } else if (up) {
            spaceDown = false;
          }
          if (swallow && WechatInFront()) return new IntPtr(1);
        } else if (down) {
          Post("o " + time);
        }
      }
    }
    return CallNextHookEx(IntPtr.Zero, code, message, data);
  }
  // Movement is measured from where the pointer is now, so the automation moving it in between adds
  // nothing. Only the net distance over this second and the one before counts: a jittery
  // sensor goes nowhere, and a move across the boundary still counts whole.
  private static IntPtr OnMouse(int code, IntPtr message, IntPtr data) {
    if (code >= 0) Volatile.Write(ref lastHookedTick, Marshal.ReadInt32(data, 16));
    if (code >= 0 && watchMouse && (Marshal.ReadInt32(data, 12) & 3) == 0) {
      uint time = unchecked((uint)Marshal.ReadInt32(data, 16));
      bool used = message.ToInt32() != 0x200;
      Point now;
      if (!used && GetCursorPos(out now)) {
        uint age = unchecked(time - moveStarted);
        if (age > 1000u) {
          earlierX = age > 2000u ? 0 : movedX; earlierY = age > 2000u ? 0 : movedY;
          movedX = 0; movedY = 0; moveStarted = time;
        }
        movedX += Marshal.ReadInt32(data, 0) - now.x;
        movedY += Marshal.ReadInt32(data, 4) - now.y;
        used = Math.Abs(movedX) + Math.Abs(movedY) >= 60
          || Math.Abs(earlierX + movedX) + Math.Abs(earlierY + movedY) >= 60;
      }
      if (used && unchecked(time - lastMousePost) >= 300u) { movedX = 0; movedY = 0; earlierX = 0; earlierY = 0; lastMousePost = time; Post("m " + time); }
    }
    return CallNextHookEx(IntPtr.Zero, code, message, data);
  }
  private static void SyncMouseHook() {
    if (watchMouse && mouseHook == IntPtr.Zero) {
      movedX = 0; movedY = 0; earlierX = 0; earlierY = 0;
      mouseHook = SetWindowsHookEx(14, mouseCallback, GetModuleHandle(null), 0);
      if (mouseHook == IntPtr.Zero) Post("nomouse " + Marshal.GetLastWin32Error());
    } else if (!watchMouse && mouseHook != IntPtr.Zero) { UnhookWindowsHookEx(mouseHook); mouseHook = IntPtr.Zero; }
  }
  private static void MonitorLoop() {
    bool pollSpaceDown = false;
    bool pollPending = false;
    int pollPendingTick = 0;
    int lastForegroundCheck = 0;
    while (!stopping.IsSet) {
      int tick = Environment.TickCount;
      WatchClock();
      if (lastForegroundCheck == 0 || unchecked((uint)(tick - lastForegroundCheck)) >= 150u) {
        RefreshWechatInFront();
        lastForegroundCheck = tick;
      }
      // Fallback for UIPI-blocked elevated windows or a silently detached Windows LL hook:
      // wait up to 35ms (or until key release) so WH_KEYBOARD_LL always takes priority first.
      bool physicalDown = Held(0x20);
      if (!physicalDown) {
        spaceDown = false;
        pollSpaceDown = false;
        if (pollPending) {
          pollPending = false;
          int hookSeen = Volatile.Read(ref hasHookSpace);
          int hookTick = Volatile.Read(ref lastHookSpaceTick);
          if (hookSeen == 0 || unchecked((uint)(tick - hookTick)) >= 150u) {
            bool modified = Held(0x11) || Held(0x12) || Held(0x10) || Held(0x5B) || Held(0x5C);
            Post((modified ? "o " : "d ") + unchecked((uint)tick));
          }
        }
      } else if (!pollSpaceDown) {
        pollSpaceDown = true;
        pollPending = true;
        pollPendingTick = tick;
      } else if (pollPending && unchecked((uint)(tick - pollPendingTick)) >= 35u) {
        pollPending = false;
        int hookSeen = Volatile.Read(ref hasHookSpace);
        int hookTick = Volatile.Read(ref lastHookSpaceTick);
        if (hookSeen == 0 || unchecked((uint)(tick - hookTick)) >= 150u) {
          bool modified = Held(0x11) || Held(0x12) || Held(0x10) || Held(0x5B) || Held(0x5C);
          Post((modified ? "o " : "d ") + unchecked((uint)tick));
        }
      }
      stopping.Wait(25);
    }
  }
  private static void HookLoop() {
    hookThread = GetCurrentThreadId();
    // Hook points and GetCursorPos must use the same pixels on a scaled screen.
    try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
    Message message;
    PeekMessage(out message, IntPtr.Zero, 0, 0, 0);
    hook = SetWindowsHookEx(13, callback, GetModuleHandle(null), 0);
    if (hook == IntPtr.Zero) hookError = Marshal.GetLastWin32Error();
    ready.Set();
    if (hook == IntPtr.Zero) return;
    try { while (GetMessage(out message, IntPtr.Zero, 0, 0) > 0) { if (message.message == 0x8001u) SyncMouseHook(); } }
    finally { UnhookWindowsHookEx(hook); if (mouseHook != IntPtr.Zero) UnhookWindowsHookEx(mouseHook); }
  }
  public static void Run() {
    RefreshWechatInFront();
    var monitor = new Thread(MonitorLoop);
    monitor.IsBackground = true;
    monitor.Start();
    var worker = new Thread(HookLoop);
    worker.IsBackground = true;
    worker.Start();
    ready.Wait(5000);
    var output = Console.Out;
    if (hook == IntPtr.Zero) { stopping.Set(); output.WriteLine("failed " + hookError); output.Flush(); return; }
    output.WriteLine("ready"); output.Flush();
    // "s1"/"s0" from the desktop app turn swallowing on and off, "w1"/"w0" watching the mouse; it closes this pipe when the run stops
    // or the app exits, and the hook ends with it.
    var parent = new Thread(delegate () {
      try { string command; while ((command = Console.In.ReadLine()) != null) { if (command == "s1") swallow = true; else if (command == "s0") swallow = false; else if (command == "w1" || command == "w0") { watchMouse = command == "w1"; PostThreadMessage(hookThread, 0x8001u, UIntPtr.Zero, IntPtr.Zero); } } } catch { }
      stopping.Set();
      events.CompleteAdding();
    });
    parent.IsBackground = true;
    parent.Start();
    foreach (string line in events.GetConsumingEnumerable()) { output.WriteLine(line); output.Flush(); }
    stopping.Set();
    PostThreadMessage(hookThread, 0x0012u, UIntPtr.Zero, IntPtr.Zero);
    worker.Join(1000);
    monitor.Join(500);
  }
}
`;

// Windows allows 32767 characters on a command line, so comment lines and indentation stay here.
const SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${HOOK_CSHARP.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("//")).join("\n")}
'@
[XiaoxiSpacePause]::Run()
`;

const ENCODED_SCRIPT = Buffer.from(SCRIPT, "utf16le").toString("base64");

// "d <ms>" a bare physical space press, "o <ms>" anything else pressed (another key, or the space
// with a modifier held). Two bare spaces in a row within DOUBLE_TAP_MS are a double press.
function createDoubleTapDetector({ windowMs = DOUBLE_TAP_MS } = {}) {
  let last = null;
  return (line) => {
    const [kind, value] = String(line || "").trim().split(/\s+/u);
    const time = Number(value);
    if (kind === "o") { last = null; return false; }
    if (kind !== "d" || !Number.isFinite(time)) return false;
    // The tick count wraps after 49 days: a negative gap starts over.
    if (last !== null && time - last >= 0 && time - last <= windowMs) { last = null; return true; }
    last = time;
    return false;
  };
}

function createSpacePauseHotkey({ onDoubleTap = () => {}, onActivity = () => {}, onInput = () => {}, onEvent = () => {}, spawnProcess = spawn, platform = process.platform, now = () => Date.now() } = {}) {
  let child = null;
  let failedAt = 0;
  let ready = false;
  let swallowing = false;
  let watching = false;
  const send = () => { try { child?.stdin.write(swallowing ? "s1\n" : "s0\n"); } catch { /* closing */ } };

  const sendWatch = () => { try { child?.stdin.write(watching ? "w1\n" : "w0\n"); } catch { /* closing */ } };

  function failed(process_, kind, details = {}) {
    if (child === process_) { child = null; ready = false; }
    failedAt = now();
    onEvent("unavailable", { kind, ...details });
  }

  function start() {
    if (child || platform !== "win32") return false;
    if (failedAt && now() - failedAt < RESTART_AFTER_FAILURE_MS) return false;
    const detect = createDoubleTapDetector();
    let process_;
    try {
      process_ = spawnProcess("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-EncodedCommand", ENCODED_SCRIPT], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    } catch {
      failedAt = now();
      onEvent("unavailable", { kind: "spawn_failed" });
      return false;
    }
    child = process_;
    let buffered = "";
    process_.stdout.setEncoding?.("utf8");
    process_.stdout.on("data", (chunk) => {
      buffered += String(chunk);
      let end;
      while ((end = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, end).trim();
        buffered = buffered.slice(end + 1);
        if (line === "ready") { if (child === process_) { ready = true; send(); if (watching) sendWatch(); } onEvent("ready", {}); }
        else if (line.startsWith("failed")) failed(process_, "hook_failed", { win_error: Number(line.split(" ")[1]) || 0 });
        else if (line.startsWith("nomouse")) onEvent("mouse_unavailable", { win_error: Number(line.split(" ")[1]) || 0 });
        else if (child === process_) {
          if (line.startsWith("i ") || line.startsWith("x ")) { onInput(line[0] === "i", Number(line.slice(2))); continue; }
          if (line.startsWith("m ")) onActivity("mouse");
          else if (line.startsWith("o ")) onActivity("key");
          if (detect(line)) onDoubleTap();
        }
      }
    });
    process_.on("error", () => failed(process_, "spawn_error"));
    process_.on("exit", (code) => {
      // Stopped by us (stop() already let go of it) or gone on its own: then not restarted at once.
      if (child === process_) failed(process_, `exited_${code}`);
    });
    return true;
  }

  function stop() {
    const running = child;
    child = null;
    ready = false;
    if (!running) return;
    try { running.stdin.end(); } catch { /* already closed */ }
    const timer = setTimeout(() => { if (running.exitCode === null) { try { running.kill(); } catch { /* gone */ } } }, 2000);
    timer.unref?.();
  }

  // Swallow spaces in WeChat only while a step is being carried out (see the top of this file).
  function setSwallow(on) {
    if (swallowing === Boolean(on)) return;
    swallowing = Boolean(on);
    if (ready) send();
  }

  // Watch the mouse only while a touch runs.
  function setWatch(on) {
    if (watching === Boolean(on)) return;
    watching = Boolean(on);
    if (ready) sendWatch();
  }

  return { start, stop, setSwallow, setWatch, running: () => Boolean(child), ready: () => Boolean(child) && ready };
}

module.exports = { createSpacePauseHotkey, createDoubleTapDetector, DOUBLE_TAP_MS, HOOK_CSHARP, ENCODED_SCRIPT };
