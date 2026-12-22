const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const { createSocialAccounts } = require("./social-accounts.cjs");
const { createGeoWorkbench } = require("./geo-workbench.cjs");
const { createGeoMediaService } = require("./geo-rich-media.cjs");
const { reportSocialFailure } = require("./social-publish-ipc.cjs");
const { reportFeatureOutcome } = require("./feature-outcome.cjs");
const { createGeoBrowserAdapter, geoPlatformSignedOut, GEO_CHANNELS, GEO_ENGINES, GEO_ACCOUNT_PLATFORMS } = require("./geo-publish-drivers.cjs");

const ACCOUNT_ACTIONS = new Set(["account-add", "account-login", "account-refresh", "account-remove"]);

const VALIDATION_ERROR_CODES = new Set([
  "GEO_BUSY", "GEO_BRAND_REQUIRED", "GEO_ACCOUNT_REQUIRED", "GEO_QUESTION_REQUIRED",
  "GEO_PLAN_NONE", "GEO_PLAN_OPEN", "GEO_STOPPED", "GEO_ACTION_INVALID",
  "GEO_LINK_INVALID", "GEO_PUBLICATION_SETTLED", "GEO_PUBLICATION_OUTCOME",
  "GEO_TITLE_TOO_LONG", "GEO_PLAN_DAY_MISSING", "GEO_CHANNEL_UNAVAILABLE", "GEO_ANSWER_EMPTY",
  "GEO_MEDIA_FOLDER_REQUIRED", "GEO_MEDIA_FOLDER_INVALID", "GEO_MEDIA_FOLDER_SENSITIVE", "GEO_MEDIA_OFFLINE",
  "GEO_MAIN_LIBRARY_EMPTY", "GEO_VISION_UNAVAILABLE", "GEO_VISION_FAILED", "GEO_CLIPBOARD_UNAVAILABLE",
  "GEO_AI_IMAGE_LIMIT", "GEO_AI_IMAGE_PENDING", "GEO_AI_IMAGE_UNKNOWN",
  "GEO_CORE_SET", "GEO_CORE_LIMIT", "GEO_QUESTION_LIMIT",
  "GEO_IDEA_TOO_SHORT", "GEO_IDEA_TOO_LONG", "GEO_PLATFORM_LOCKED"
]);

async function rasterizeSvgWithBrowserWindow(BrowserWindow, svg, pngFile) {
  if (typeof BrowserWindow !== "function") return;
  const matchW = svg.match(/\bwidth="(\d+)"/u);
  const matchH = svg.match(/\bheight="(\d+)"/u);
  const scale = 2;
  const rawW = Math.max(400, Math.min(1200, Number(matchW?.[1]) || 820));
  const rawH = Math.max(240, Math.min(1200, Number(matchH?.[1]) || 420));
  const width = rawW * scale;
  const height = rawH * scale;
  const win = new BrowserWindow({
    show: false,
    width,
    height,
    useContentSize: true,
    enableLargerThanScreen: true,
    webPreferences: { offscreen: true, contextIsolation: true, sandbox: true, javascript: false }
  });
  try {
    const html = `<!doctype html><meta charset="utf-8"><body style="margin:0;padding:0;background:#ffffff;overflow:hidden;zoom:${scale}">${svg}</body>`;
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    await new Promise((r) => setTimeout(r, 120));
    const image = await win.webContents.capturePage({ x: 0, y: 0, width, height });
    if (!image.isEmpty()) fs.writeFileSync(pngFile, image.toPNG());
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

// GEO keeps its media accounts apart from the short-video accounts of 一键分发: a separate list and
// separate Chrome profiles, so these platforms never show up as video publishing targets.
function registerGeoWorkbenchIpc({
  ipcMain,
  shell,
  clipboard = null,
  dialog = null,
  BrowserWindow = null,
  nativeImage = null,
  ffmpegPath = "ffmpeg",
  providerGatewayClient = null,
  listMainLibraryPaths = null,
  contentEngineDbPath = "",
  contentEngineDataDir = "",
  dataDir,
  deepSeekClient,
  getMainWindow,
  logger,
  evidenceDir,
  options = {}
}) {
  let geo, accounts, initializationError;
  const send = (state) => { const window = getMainWindow(); if (window && !window.isDestroyed()) window.webContents.send("geo:update", state); };
  try {
    accounts = options.accounts || createSocialAccounts({ dataDir: path.join(dataDir, "accounts"), platforms: GEO_ACCOUNT_PLATFORMS, probe: options.probe || geoPlatformSignedOut, onChange: () => geo?.emit() });
    const media = options.media || createGeoMediaService({
      dataDir,
      ffmpegPath,
      nativeImage,
      gatewayClient: providerGatewayClient,
      contentEngineDbPath,
      contentEngineDataDir,
      rasterizeSvg: BrowserWindow ? (svg, pngFile) => rasterizeSvgWithBrowserWindow(BrowserWindow, svg, pngFile) : null
    });
    const chooseMediaFolder = options.chooseMediaFolder || (dialog ? async () => {
      const parent = getMainWindow();
      const chosen = await dialog.showOpenDialog(parent && !parent.isDestroyed() ? parent : undefined, {
        title: "添加本地或共享网盘素材文件夹（只读，不修改原文件）",
        properties: ["openDirectory"]
      });
      return chosen.canceled ? "" : String(chosen.filePaths?.[0] || "");
    } : null);
    const chooseMediaFiles = options.chooseMediaFiles || (dialog ? async () => {
      const parent = getMainWindow();
      const chosen = await dialog.showOpenDialog(parent && !parent.isDestroyed() ? parent : undefined, {
        title: "导入实拍照片、视频或笔记文档（只读）",
        properties: ["openFile", "multiSelections"],
        filters: [{ name: "图片、视频与笔记", extensions: ["jpg", "jpeg", "png", "webp", "mp4", "mov", "m4v", "txt", "md", "docx"] }]
      });
      return chosen.canceled ? [] : (chosen.filePaths || []).map(String);
    } : null);
    const chooseTopicImages = options.chooseTopicImages || (dialog ? async () => {
      const parent = getMainWindow();
      const chosen = await dialog.showOpenDialog(parent && !parent.isDestroyed() ? parent : undefined, {
        title: "选择 1～3 张这个话题的实拍照片（自动记住，下次直接复用）",
        properties: ["openFile", "multiSelections"],
        filters: [{ name: "实拍照片", extensions: ["jpg", "jpeg", "png", "webp"] }]
      });
      return chosen.canceled ? [] : (chosen.filePaths || []).map(String).slice(0, 6);
    } : null);
    const copyRichHtml = options.copyRichHtml || (clipboard && typeof clipboard.write === "function"
      ? ({ html, plainText }) => clipboard.write({ html: String(html || ""), text: String(plainText || "") })
      : null);
    geo = createGeoWorkbench({ dataDir, accounts, media, chooseMediaFolder, chooseMediaFiles, chooseTopicImages, listMainLibraryPaths: options.listMainLibraryPaths || listMainLibraryPaths, copyRichHtml, channels: GEO_CHANNELS, engines: GEO_ENGINES, adapter: options.adapter || createGeoBrowserAdapter(), onChange: send,
      // Same log and screenshot folder as 一键分发, which failure capsules and the diagnostic package collect.
      onFailure: (failure) => reportSocialFailure({ logger, evidenceDir }, "geo_publish", failure),
      onSuccess: (info) => reportFeatureOutcome(logger, { module: "geo_publish", taskKind: info?.taskKind || "geo_publish", status: "succeeded" }),
      expertPlanText: ({ prompt }) => deepSeekClient.geoExpertPlan({ prompt }),
      semanticCriticText: typeof deepSeekClient?.geoSemanticCritic === "function" ? ({ prompt }) => deepSeekClient.geoSemanticCritic({ prompt }) : null,
      generateText: ({ prompt, expertMode }) => deepSeekClient.geoContent({ prompt, expertMode }) });
  } catch (error) {
    const code = String(error?.code || "GEO_UNAVAILABLE");
    try { logger?.event?.("geo_publish", "init_failed", { error_code: code }, { level: "error", code }); } catch {}
    initializationError = { ok: false, code, error: error.code === "GEO_STATE_INVALID" ? error.message : "GEO 暂时无法打开，请重新打开软件。" };
  }
  const known = /^(GEO|SOCIAL)_/;
  const accountStep = async (action, payload) => {
    if (action === "account-add") await accounts.add({ platform: String(payload.platform || ""), label: String(payload.label || "") });
    else if (action === "account-login") await accounts.login(String(payload.id || ""), { target: payload.target === "works" ? "works" : "home" });
    else if (action === "account-refresh") await accounts.refresh();
    else await accounts.remove(String(payload.id || ""));
    return geo.snapshot();
  };
  // Only the link of a publication the app itself recorded opens, in the user's default browser.
  const openLink = async (payload) => {
    const item = geo.snapshot().publications.find((row) => row.id === String(payload.id || ""));
    const url = new URL(item?.url || "about:blank");
    if (url.protocol !== "https:") throw Object.assign(new Error("这条记录没有可打开的链接。"), { code: "GEO_LINK_INVALID" });
    await shell.openExternal(url.href);
    return geo.snapshot();
  };
  ipcMain.handle("geo:invoke", async (event, action, payload = {}) => {
    const trusted = getMainWindow()?.webContents;
    if (!trusted || event.sender !== trusted || event.senderFrame !== trusted.mainFrame) return { ok: false, code: "GEO_IPC_FORBIDDEN", error: "当前页面无权使用 GEO。" };
    if (initializationError) return initializationError;
    try {
      if (typeof action !== "string" || !payload || typeof payload !== "object" || Array.isArray(payload)) throw Object.assign(new Error("操作参数不对。"), { code: "GEO_ACTION_INVALID" });
      if (ACCOUNT_ACTIONS.has(action)) return { ok: true, state: await accountStep(action, payload) };
      if (action === "open-link") return { ok: true, state: await openLink(payload) };
      const state = await geo.dispatch(action, payload);
      if (state && state.__noState) return { ok: true, result: state.result };
      return { ok: true, state, ...(state?.result ? { result: state.result } : {}) };
    } catch (error) {
      const code = String(error?.code || "GEO_OPERATION_FAILED");
      if (!VALIDATION_ERROR_CODES.has(code)) {
        try {
          logger?.event?.("geo_publish", "invoke_failed", {
            action: String(action || "").slice(0, 48),
            error_code: code
          }, { level: "error", code });
        } catch {}
      }
      return { ok: false, code, error: known.test(code) ? error.message : (/^(AI_|API_KEY_|SECURE_STORAGE_|PROVIDER_GATEWAY_)/.test(code) ? String(error.message) : "操作没有完成，已有内容都保留了，请稍后再试。"), state: geo.snapshot() };
    }
  });
  return { geo, isBusy: () => Boolean(geo?.isBusy()), async dispose() { ipcMain.removeHandler("geo:invoke"); await geo?.dispose(); await accounts?.dispose?.(); } };
}
module.exports = { registerGeoWorkbenchIpc };
