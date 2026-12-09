const { diagnostics } = require("./diagnostics.cjs");
const { FLOATING_PROGRESS_WINDOW, floatingProgressPosition } = require("./floating-progress-window.cjs");
const { diagnosticCode } = require("./auto-reply-diagnostics.cjs");
const { normalizeText } = require("./auto-reply-text.cjs");

function createAutoReplyFloatingWindow(options = {}) {
  const BrowserWindow = options.BrowserWindow;
  const displayScreen = options.screen;
  const preloadPath = String(options.preloadPath || "");
  const rendererPath = String(options.rendererPath || "");
  const showMainWindow = typeof options.showMainWindow === "function" ? options.showMainWindow : () => {};
  let floatingWindow = null;
  let closingFloatingWindow = false;

  function hideFloatingWindow() {
    if (!floatingWindow || floatingWindow.isDestroyed?.()) return;
    try {
      floatingWindow.hide?.();
    } catch {}
  }

  function closeFloatingWindow() {
    if (!floatingWindow || floatingWindow.isDestroyed?.()) return;
    closingFloatingWindow = true;
    try {
      floatingWindow.close?.();
    } catch {
      closingFloatingWindow = false;
    }
  }

  function recoverFromFloatingLoadFailure(target, details = {}) {
    if (floatingWindow !== target || target?.isDestroyed?.()) return;
    diagnostics().event("auto_reply", "progress_window_load_failed", {
      error_code: diagnosticCode(details.errorCode, "load_failed"),
      error_description: normalizeText(details.errorDescription).slice(0, 200),
      validated_url: normalizeText(details.validatedURL).slice(0, 200)
    }, {
      level: "error",
      code: "progress_window_load_failed",
      phase: "control"
    });
    closeFloatingWindow();
    showMainWindow();
  }

  function createFloatingWindow() {
    if (floatingWindow && !floatingWindow.isDestroyed?.()) {
      if (typeof floatingWindow.showInactive === "function") floatingWindow.showInactive();
      else floatingWindow.show?.();
      return floatingWindow;
    }
    if (typeof BrowserWindow !== "function" || !preloadPath || !rendererPath) return null;
    floatingWindow = new BrowserWindow({
      width: FLOATING_PROGRESS_WINDOW.width,
      height: FLOATING_PROGRESS_WINDOW.height,
      show: false,
      alwaysOnTop: true,
      autoHideMenuBar: true,
      frame: false,
      resizable: false,
      skipTaskbar: true,
      title: "自动回复进度",
      backgroundColor: "#ffffff",
      webPreferences: {
        preload: preloadPath,
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false
      }
    });
    floatingWindow.setMenu?.(null);
    const workArea = displayScreen?.getPrimaryDisplay?.()?.workArea;
    if (workArea) {
      const position = floatingProgressPosition(workArea);
      floatingWindow.setPosition?.(position.x, position.y);
    }
    floatingWindow.on?.("close", (event) => {
      if (closingFloatingWindow) return;
      // The progress surface is only a view of a running task. Closing it must
      // not turn an ordinary return to the main page into a listener pause.
      event?.preventDefault?.();
      hideFloatingWindow();
      showMainWindow();
    });
    floatingWindow.on?.("closed", () => {
      floatingWindow = null;
      closingFloatingWindow = false;
    });
    const target = floatingWindow;
    const devUrl = process.env.VITE_DEV_SERVER_URL;
    try {
      const loadResult = devUrl && typeof target.loadURL === "function"
        ? target.loadURL(`${devUrl}${devUrl.includes("?") ? "&" : "?"}floating=auto-reply`)
        : target.loadFile?.(rendererPath, { query: { floating: "auto-reply" } });
      Promise.resolve(loadResult).catch((error) => recoverFromFloatingLoadFailure(target, {
        errorCode: error?.errno || error?.code || "load_promise_rejected",
        errorDescription: error?.message || "悬浮窗页面加载 Promise 被拒绝",
        validatedURL: devUrl || rendererPath
      }));
    } catch {
      recoverFromFloatingLoadFailure(target, {
        errorCode: "load_call_threw",
        errorDescription: "悬浮窗页面加载调用失败",
        validatedURL: devUrl || rendererPath
      });
      return null;
    }
    return target;
  }

  return {
    createFloatingWindow,
    closeFloatingWindow,
    hideFloatingWindow,
    getFloatingWindow: () => floatingWindow
  };
}

module.exports = {
  createAutoReplyFloatingWindow
};
