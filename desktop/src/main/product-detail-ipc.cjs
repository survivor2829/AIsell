const PRODUCT_DETAIL_CHANNELS = Object.freeze({
  status: "product-detail:status",
  start: "product-detail:start",
  restart: "product-detail:restart",
  stop: "product-detail:stop",
  update: "product-detail:update",
  downloadUpdate: "product-detail:download-update",
  history: "product-detail:history",
  openFolder: "product-detail:open-folder",
  downloadSettings: "product-detail:download-settings",
  chooseExportDir: "product-detail:choose-export-dir",
  setAutoOpenFolder: "product-detail:set-auto-open-folder"
});

const PUBLIC_STATES = new Set([
  "starting",
  "ready",
  "failed",
  "stopped",
  "unavailable"
]);

const PUBLIC_ERRORS = Object.freeze({
  PRODUCT_DETAIL_RUNTIME_UNAVAILABLE: "产品详情图服务尚未安装或未配置。",
  PRODUCT_DETAIL_DATA_DIR_INVALID: "产品详情图数据目录配置无效。",
  PRODUCT_DETAIL_DATA_DIR_FAILED: "产品详情图数据目录无法创建。",
  PRODUCT_DETAIL_PROVIDER_CONFIG_FAILED: "云端图片服务暂不可用，请稍后重试。",
  PRODUCT_DETAIL_RUNTIME_LINK_FAILED: "本地运行目录无法准备，请检查软件数据目录的访问权限后重试。",
  PROVIDER_GATEWAY_UNAVAILABLE: "云端图片服务暂不可用，请稍后重试。",
  PRODUCT_DETAIL_SPAWN_FAILED: "产品详情图服务启动失败，请重试。",
  PRODUCT_DETAIL_READY_INVALID: "产品详情图服务返回了无效的启动信息。",
  PRODUCT_DETAIL_START_TIMEOUT: "产品详情图服务启动超时，请重试。",
  PRODUCT_DETAIL_STOP_TIMEOUT: "产品详情图服务停止超时，请重试。",
  PRODUCT_DETAIL_EXITED: "产品详情图服务已意外停止，请重试。"
});

function publicStatus(value = {}) {
  const state = PUBLIC_STATES.has(value.state) ? value.state : "failed";
  const capabilities = {};
  if (value.capabilities && typeof value.capabilities === "object") {
    for (const [key, enabled] of Object.entries(value.capabilities)) {
      if (/^[a-z0-9_-]{1,64}$/i.test(key) && typeof enabled === "boolean") {
        capabilities[key] = enabled;
      }
    }
  }
  const code = Object.hasOwn(PUBLIC_ERRORS, value.code) ? value.code : "";
  const rawDiagnostics = value.diagnostics;
  const diagnostics = rawDiagnostics && typeof rawDiagnostics === "object" ? {
    phase: /^[a-z_]{1,32}$/.test(rawDiagnostics.phase) ? rawDiagnostics.phase : "",
    elapsedMs: Number.isFinite(rawDiagnostics.elapsedMs) ? Math.max(0, Math.round(rawDiagnostics.elapsedMs)) : 0,
    exitCode: Number.isInteger(rawDiagnostics.exitCode) ? rawDiagnostics.exitCode : null,
    signal: /^[A-Z0-9]{1,16}$/.test(rawDiagnostics.signal) ? rawDiagnostics.signal : "",
    stderrType: /^[A-Za-z]{1,64}$/.test(rawDiagnostics.stderrType) ? rawDiagnostics.stderrType : ""
  } : null;
  return {
    state,
    available: value.available === true,
    origin: state === "ready" ? String(value.origin || "") : "",
    bootstrapUrl: state === "ready" ? String(value.bootstrapUrl || "") : "",
    version: String(value.version || "").slice(0, 64),
    capabilities,
    code,
    ...(diagnostics ? { diagnostics } : {})
  };
}

function publicError(error) {
  const suppliedCode = String(error?.code || "");
  if (Object.hasOwn(PUBLIC_ERRORS, suppliedCode)) {
    return {
      ok: false,
      code: suppliedCode,
      error: PUBLIC_ERRORS[suppliedCode]
    };
  }
  return {
    ok: false,
    code: "PRODUCT_DETAIL_FAILED",
    error: "产品详情图服务暂时不可用，请重试。"
  };
}

function registerProductDetailIpc(options = {}) {
  const ipcMain = options.ipcMain || require("electron").ipcMain;
  const controller = options.controller;
  const getMainWindow = typeof options.getMainWindow === "function"
    ? options.getMainWindow
    : () => null;

  function handle(channel, handler) {
    ipcMain.handle(channel, async (event, ...args) => {
      const window = getMainWindow();
      const contents = window && !window.isDestroyed() && window.webContents;
      if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame)
        return { ok: false, code: "PRODUCT_DETAIL_FORBIDDEN", error: "请在主窗口操作。" };
      try { return await handler(...args); }
      catch (error) { return publicError(error); }
    });
  }
  function invoke(method) {
    return async () => ({ ok: true, data: publicStatus(await controller[method]()) });
  }

  handle(PRODUCT_DETAIL_CHANNELS.status, invoke("status"));
  handle(PRODUCT_DETAIL_CHANNELS.start, invoke("start"));
  handle(PRODUCT_DETAIL_CHANNELS.restart, invoke("restart"));
  handle(PRODUCT_DETAIL_CHANNELS.stop, invoke("stop"));
  // Times of saved detail images (see product-detail-download.cjs); nothing else leaves the main process.
  handle(PRODUCT_DETAIL_CHANNELS.history, async () => ({ ok: true, data: { completed: options.readHistory ? options.readHistory() : [] } }));

  // Opens the folder of the last image saved here (or the export root when no file is named).
  handle(PRODUCT_DETAIL_CHANNELS.openFolder, async (filename) => {
    const error = options.openFolder ? await options.openFolder(String(filename || "").slice(0, 200)) : "unavailable";
    return error ? { ok: false, error: "文件夹打不开，可能已被移动或删除。" } : { ok: true };
  });

  handle(PRODUCT_DETAIL_CHANNELS.downloadSettings, async () => ({
    ok: true,
    data: options.getDownloadSettings ? options.getDownloadSettings() : { exportDir: "", displayLocation: "", autoOpenFolder: true }
  }));

  handle(PRODUCT_DETAIL_CHANNELS.chooseExportDir, async () => {
    const result = options.chooseExportDir ? await options.chooseExportDir() : { canceled: true };
    return {
      ok: true,
      canceled: Boolean(result?.canceled),
      data: result?.data || (options.getDownloadSettings ? options.getDownloadSettings() : { exportDir: "", displayLocation: "", autoOpenFolder: true })
    };
  });

  handle(PRODUCT_DETAIL_CHANNELS.setAutoOpenFolder, async (enabled) => ({
    ok: true,
    data: options.setAutoOpenFolder ? await options.setAutoOpenFolder(Boolean(enabled)) : { exportDir: "", displayLocation: "", autoOpenFolder: Boolean(enabled) }
  }));

  const unsubscribe = controller.onUpdate((status) => {
    const mainWindow = getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      mainWindow.webContents.send(
        PRODUCT_DETAIL_CHANNELS.update,
        publicStatus(status)
      );
    } catch {
      // Window teardown races must not affect the local service.
    }
  });

  return {
    dispose() {
      if (typeof unsubscribe === "function") unsubscribe();
    }
  };
}

module.exports = {
  PRODUCT_DETAIL_CHANNELS,
  publicError,
  publicStatus,
  registerProductDetailIpc
};
