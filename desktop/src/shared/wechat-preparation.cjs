"use strict";

// Only for preparation (a draft, a queued observation or a DB read), never a UI action or its receipt.
// A late result has no continuation into WeChat. The caller checks its run before using the value.
async function waitForPreparation(promise, signal, cancelled) {
  if (!signal) return promise;
  let onAbort;
  const paused = new Promise((resolve) => {
    onAbort = () => resolve(cancelled);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([promise, paused]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

const WECHAT_RESPONSE_PAUSES = Object.freeze({
  wechat_window_unresponsive: "微信暂时没有响应，任务已暂停，已确认的内容不会重发",
  wechat_response_check_failed: "暂时无法确认微信窗口是否响应，任务已暂停，已确认的内容不会重发"
});

// WM_NULL checks the target thread without sending any user input. Share the
// same bounded call between the read-only probe and the final native checks.
const WECHAT_RESPONSE_CS = String.raw`
  [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", ExactSpelling = true)]
  static extern IntPtr ProbeTimeout(IntPtr window, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out UIntPtr result);
  public static bool Responds(IntPtr window) {
    UIntPtr result;
    // SMTO_BLOCK | SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT
    return ProbeTimeout(window, 0, IntPtr.Zero, IntPtr.Zero, 0x23, 1200, out result) != IntPtr.Zero;
  }
`;

module.exports = { waitForPreparation, WECHAT_RESPONSE_PAUSES, WECHAT_RESPONSE_CS };
