"use strict";

const { blockingWindow, inputWindow } = require("../shared/wechat-foreground.cjs");
const { observeWechatAction } = require("./wechat-action-observer.cjs");
const { waitForPreparation, WECHAT_RESPONSE_CS } = require("../shared/wechat-preparation.cjs");

// WM_NULL has no input side effects. Never call UI Automation, focus a window or
// read its title here. Probe each UI thread only once, even with many pop-outs.
const WINDOW_PROBE = String.raw`
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class XiaoxiWindowResponse {
  delegate bool WindowCallback(IntPtr window, IntPtr state);
  [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr state);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int max);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint command);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr window, int index);
${WECHAT_RESPONSE_CS}
  static bool IsTrayWindow(IntPtr window) {
    var name = new StringBuilder(128);
    if (GetClassName(window, name, name.Capacity) == 0) return false;
    var cls = name.ToString();
    if (cls == "mmui::MainWindow" || cls == "WeChatMainWndForPC") return true;
    // Qt main windows recoverable by the window driver, excluding owned popups and tools.
    return cls.EndsWith("QWindowIcon", StringComparison.OrdinalIgnoreCase)
      && GetWindow(window, 4) == IntPtr.Zero && (GetWindowLong(window, -16) & 0x40000) != 0
      && (GetWindowLong(window, -20) & 0x80) == 0;
  }
  public static string Check(uint expectedPid, long handle) {
    var owners = new HashSet<uint>();
    foreach (var name in new [] { "Weixin", "WeChat" })
      foreach (var proc in Process.GetProcessesByName(name))
        using (proc) { owners.Add((uint)proc.Id); }
    if (handle != 0) {
      uint owner;
      var window = new IntPtr(handle);
      if (GetWindowThreadProcessId(window, out owner) == 0 || owner != expectedPid || !owners.Contains(owner)) return "changed";
      return Responds(window) ? "ready" : "hung";
    }
    var seen = new HashSet<uint>();
    string status = "missing";
    bool complete = EnumWindows(delegate(IntPtr window, IntPtr ignored) {
      uint owner;
      uint thread = GetWindowThreadProcessId(window, out owner);
      if (thread == 0 || !owners.Contains(owner) || seen.Contains(thread)) return true;
      if (!IsWindowVisible(window) && !IsTrayWindow(window)) return true;
      seen.Add(thread);
      status = Responds(window) ? "ready" : "hung";
      return status == "ready";
    }, IntPtr.Zero);
    return complete || status == "hung" ? status : "probe_failed";
  }
}
"@
[XiaoxiWindowResponse]::Check([uint32]$env:XIAOXI_PROBE_PID, [long]$env:XIAOXI_PROBE_HWND)
`;

// A busy OCR or window-inspection queue must not look like a hung WeChat.
let reader;
async function probeWindow({ pid, hWnd, signal, timeoutMs }) {
  if (!reader) {
    reader = require("../../rpa/active_touch/powershell_host.cjs").createPowerShellHost();
    process.once("exit", () => reader.stop());
  }
  const answer = await reader.run(WINDOW_PROBE, {
    XIAOXI_PROBE_PID: String(pid || 0), XIAOXI_PROBE_HWND: String(hWnd || 0)
  }, timeoutMs, signal);
  if (answer.timedOut) return "hung";
  return answer.stderr ? "probe_failed" : String(answer.stdout || "").trim();
}

function createWechatResponseGuard({ probe = probeWindow, pause, timeoutMs = 4000 } = {}) {
  return async function checkWechatResponse({ pid, hWnd, signal, isEnabled, bindingLostReason, onResponse } = {}) {
    let cancelled = false;
    const stopped = () => {
      if (signal?.aborted || cancelled) return true;
      try { cancelled = isEnabled ? !isEnabled() : false; }
      catch { cancelled = true; }
      return cancelled;
    };
    if (stopped()) return "workflow_paused";
    const deadline = performance.now() + timeoutMs;
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), timeoutMs);
    // Standalone reply and handoff expose a run check instead of an AbortSignal.
    const monitor = !signal && isEnabled ? setInterval(() => {
      if (stopped()) limit.abort();
    }, 100) : null;
    const combined = signal ? AbortSignal.any([signal, limit.signal]) : limit.signal;
    let status;
    try {
      // Race only the read. Late callbacks never own an action or a send receipt.
      status = await waitForPreparation(probe({ pid, hWnd, signal: combined, timeoutMs }), combined, "hung");
    } catch { status = "probe_failed"; }
    finally { clearTimeout(timer); clearInterval(monitor); }
    if (stopped()) return "workflow_paused";
    if (limit.signal.aborted || performance.now() >= deadline) status = "hung";
    try { onResponse?.(status); } catch { /* Observation cannot change the guard. */ }
    // If no window is open, leave login/restore to the normal preflight.
    if (status === "ready" || (status === "missing" && !hWnd)) return "";
    // A handoff is bound to the original account window. A proven invalid
    // binding needs manual follow-up, not another retry of a dead handle.
    if (status === "changed" && bindingLostReason) return bindingLostReason;
    const reason = status === "hung" ? "wechat_window_unresponsive" : "wechat_response_check_failed";
    // pause() disables the queue synchronously and then drains the current step.
    // Waiting for it inside that same step would deadlock.
    pause?.(reason);
    return reason;
  };
}

// A native worker may detect a hang after the final JS check (for example
// between bitmap and file paste). Only a proven pre-click failure can pause
// as unsent. A cancelled run must not pause its successor.
function guardWechatSend(send, checkWechatResponse, pause, logger, kind = "text") {
  return args => {
    const { actionObserver, ...input } = args;
    async function run(observer) {
      const result = await send({ ...input,
        checkWechatResponse: observeWindowCheck(checkWechatResponse, observer),
        onDiagnostic: actionObserver ? input.onDiagnostic : detail => { observer.diagnostic(detail); input.onDiagnostic?.(detail); }
      });
      const obstructed = ["reply", "handoff"].includes(kind) && blockingWindow(result);
      if (result?.send_attempted === false && (obstructed || result.blocked_reason === "wechat_window_unresponsive")
        && !input.signal?.aborted && input.isExecutionAllowed?.() === true) {
        if (obstructed) pause("wechat_foreground_obstructed", inputWindow(result));
        else pause(result.blocked_reason);
      }
      return result;
    }
    // Batch tasks start their span before restoring the chat. Never count the same send twice.
    return actionObserver ? run(actionObserver) : observeWechatAction(logger, "send", kind, input.signal, run, input.parentTraceId);
  };
}

function observeWindowCheck(check, observer) {
  if (!check) return check;
  return async input => {
    observer.step("window_probe");
    const reason = await check({ ...input, onResponse: observer.window });
    observer.step("window_probe", reason ? "fail" : "ok");
    return reason;
  };
}

// Opening Moments can create a separate window or hang the original one.
// Recheck the returned surface before the first observation or publish action.
function guardMomentsOpen(open, check, logger, kind = "interact") {
  return (options = {}) => observeWechatAction(logger, "open_moments", kind, options.signal, async observer => {
    const probe = observeWindowCheck(check, observer);
    const inspect = window => probe?.({ pid: window?.pid, hWnd: window?.hWnd, signal: options.signal });
    const before = check && await inspect(options.expectedWindow);
    if (before || options.signal?.aborted) return { ok: false, reason: before || "workflow_paused" };
    observer.step("open_window");
    const opened = await open(options);
    observer.step("open_window", opened?.ok ? "ok" : "fail");
    if (options.signal?.aborted) return { ok: false, reason: "workflow_paused" };
    const after = check && await inspect(opened?.ok ? opened : options.expectedWindow);
    return after ? { ok: false, reason: after } : opened;
  });
}

module.exports = { observeWindowCheck, createWechatResponseGuard, guardWechatSend, guardMomentsOpen, WINDOW_PROBE };
