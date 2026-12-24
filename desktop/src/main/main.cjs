const { app, BrowserWindow, crashReporter, dialog, ipcMain, nativeImage, net, Notification, powerMonitor, protocol, safeStorage, screen, session, shell, clipboard, Menu } = require("electron");
// 免费体验 (2026-11-18): installed before any feature registers its requests. The trial flag is
// cached and refreshed whenever the account changes (account-store onChange below).
let trialAccountSignedIn = false;
let notifyTrialBlocked = () => {};
// A request no one classified for the trial is reported as an error once the logger exists.
const unclassifiedTrialChannels = [];
let reportUnclassifiedTrialChannel = (channel, detail) => unclassifiedTrialChannels.push([channel, detail]);
require("./demo-mode-guard.cjs").installDemoModeGuard(ipcMain, { isDemo: () => trialAccountSignedIn, onBlocked: (channel) => notifyTrialBlocked(channel),
  onUnclassified: (channel, detail) => reportUnclassifiedTrialChannel(channel, detail) });
if (!app.isPackaged) require("./development-dependencies.cjs").configureDevelopmentDependencies();
const fs = require("node:fs");
const startupTiming = global.__xiaoxiStartupTiming ||= require('./startup-timing.cjs').createStartupTiming();
startupTiming.mark('main_loaded');
const path = require("node:path");
const { optionalExportPath, pictureExportDir } = require("./export-paths.cjs");
const { createRendererRecovery, startLocalCrashDumps, pruneCrashDumps } = require("./renderer-recovery.cjs");
const components = require("./component-paths.cjs");
const ROLLBACK_REASON_CODES = [
  [/上次未能完成启动/, "previous_launch_unfinished"],
  [/更新文件或准备记录不可用/, "update_files_unavailable"],
  [/新版引导未能启动/, "new_bootstrap_failed"],
  [/新版未能启动/, "new_version_not_started"],
  [/更新未完成/, "update_incomplete"]
];
function reportUpdateRollback(logger) {
  try {
    const selection = components.readJson(components.updatePaths(app.getPath("userData")).selection, {});
    const reason = String(selection?.failure || "");
    if (!reason) return;
    const code = (ROLLBACK_REASON_CODES.find(([pattern]) => pattern.test(reason)) || [null, "other"])[1];
    // Its own module: "maintenance" never becomes a field capsule, so the rollbacks that kept a
    // customer on 1.3.0 for days (eb308612, 2026-11-16..18) never reached the reports.
    logger.event("update", "update.rolled_back", { reason_code: code, running_version: components.businessVersion(app) },
      { level: "error", code: `update_rolled_back_${code}` });
  } catch { /* Reporting must never block startup. */ }
}
const productBrand = require("../../product-brand.json");
const installerTargets = require("../../installer-targets.json");
const { windowLayout, keepWindowInWorkArea } = require("./window-layout.cjs");
const { configureActiveTouchRuntime, runActiveTouch } = require("./active-touch-ipc.cjs");
const { registerAutoReplyIpc } = require("./auto-reply-ipc.cjs");
const { createAiExpertStore } = require("./ai-expert.cjs");
const { registerAiExpertIpc } = require("./ai-expert-ipc.cjs");
const { registerContactSyncIpc } = require("./contact-sync-ipc.cjs");
const { migrateLegacyRuntimeData, resolveRuntimePaths } = require("./runtime-data.cjs");
const { registerTouchTaskIpc } = require("./touch-task-ipc.cjs");
const { registerWechatWorkflowIpc } = require("./wechat-workflow-ipc.cjs");
const { createRuntimeCoordinator } = require("./runtime-coordinator.cjs");
const { DEEPSEEK_MODEL, createDeepSeekClient, createDeepSeekKeyStore } = require("./deepseek-api.cjs");
const { registerDeepSeekApiIpc } = require("./deepseek-api-ipc.cjs");
const { configureDiagnostics, diagnostics } = require("./diagnostics.cjs");
const { registerDiagnosticsIpc } = require("./diagnostics-ipc.cjs");
const { createTaskPassportStore } = require("./task-passport.cjs");
const { cloudConfig, resolveReleaseChannel, gatewayChannelFor } = require("./cloud-config.cjs");
const { createCloudMaintenance } = require("./cloud-maintenance.cjs");
const { registerCloudMaintenanceIpc } = require("./cloud-maintenance-ipc.cjs");
const { createRolePreferences, registerRolePreferencesIpc } = require("./role-preferences.cjs");
const { createFeedbackController } = require("./feedback-controller.cjs");
const { createFailureCapsules } = require("./failure-capsule.cjs");
const { createEnvironmentCheckup } = require("./environment-checkup.cjs");
const { findBrowser } = require("./social-browser.cjs");
const { nurtureActivity, publishActivity } = require("./sprite-activity.cjs");
const { createSpriteFeeds, tapRendererUpdates } = require("./sprite-feeds.cjs");
const { createFeedbackAdmin } = require("./feedback-admin.cjs");
const { registerFeedbackIpc } = require("./feedback-ipc.cjs");
const { createLicenseStore, registerLicenseAuthIpc } = require("./license-auth-ipc.cjs");
const { createAccountStore } = require("./account-store.cjs");
const { registerAccountAuthIpc } = require("./account-auth-ipc.cjs");
// Customers run WeChat tasks unattended. The WeChat drivers (PowerShell children inherit this)
// then stop treating any mouse or keyboard activity on the computer as a reason to abort a step;
// the foreground window and click target are still checked before every action.
if (!process.env.XIAOXI_UNATTENDED_INPUT) process.env.XIAOXI_UNATTENDED_INPUT = "1";
const { createProviderGatewayClient } = require("./provider-gateway-client.cjs");
const { developmentEdition, pilotEdition, preloadFile, rendererDir } = require("./edition.cjs");
const {
  createProductDetailAiSettingsStore
} = require("./product-detail-ai-settings.cjs");
const {
  registerProductDetailAiSettingsIpc
} = require("./product-detail-ai-settings-ipc.cjs");
const { createProductDetailSidecar } = require("./product-detail-sidecar.cjs");
const {
  EXPORT_ROOT_NAME: PRODUCT_DETAIL_EXPORT_ROOT_NAME,
  formatFriendlyLocation,
  isAllowedProductDetailUrl,
  readDownloadSettings,
  registerProductDetailDownloads,
  readProductDetailHistory,
  saveDownloadSettings
} = require("./product-detail-download.cjs");
const { ingestProductDetailImagesToLibrary } = require("./product-detail-material-ingest.cjs");
const { registerProductDetailIpc } = require("./product-detail-ipc.cjs");
const { runProductDetailReleaseSmoke } = require("./product-detail-release-smoke.cjs");
const { createContentEngineSidecar } = require("./content-engine-sidecar.cjs");
const { registerContentEngineIpc } = require("./content-engine-ipc.cjs");
const { registerBusinessWorkbenchIpc } = require('./business-workbench-ipc.cjs');
const { registerKeywordAcquisitionIpc } = require("./keyword-acquisition-ipc.cjs");
const { registerSocialAccountsIpc } = require("./social-accounts-ipc.cjs");
const { registerSocialPublishIpc } = require("./social-publish-ipc.cjs");
const { registerSocialAcquisitionIpc } = require("./social-acquisition-ipc.cjs");
const { registerGeoWorkbenchIpc } = require("./geo-workbench-ipc.cjs");
const { registerSocialNurtureIpc } = require("./social-nurture-ipc.cjs");
const { registerPhoneMatrixIpc } = require("./phone-matrix-ipc.cjs");
const { registerDigitalHumanIpc } = require("./digital-human-ipc.cjs");
const { createVoiceCloneClient } = require("./voice-clone-client.cjs");
const { registerProductVideoIpc } = require("./product-video-ipc.cjs");
const { createCoverPriceReader, createPriceReader, createReferencePriceReader } = require("./product-video-pricing.cjs");
const { createProductAudioPreparer } = require("./product-video-audio.cjs");
const { createBailianApiKeyStore } = require("./bailian-api-key.cjs");
const { createVolcengineTtsKeyStore, createVolcengineAsrStore } = require("./volcengine-tts-settings.cjs");
const {
  registerContentMediaProtocol,
  registerContentMediaScheme
} = require("./content-media-protocol.cjs");
const {
  resolveDevelopmentProductDetailLaunch,
  resolveDevelopmentContentEngineLaunch
} = require("./development-sidecar-runtime.cjs");
const {
  resolveRemotionRuntimeEnvironment,
  verifyPackagedRuntimeInBackground
} = require("./remotion-runtime-environment.cjs");
const {
  resolveContentEngineBundledFont,
  resolveContentEngineMediaToolsEnvironment
} = require("./content-engine-media-tools.cjs");

let mainWindow = null;
let disarmRealSend = null;
let touchTaskController = null;
const lineOcrReportedKinds = new Set();
let autoReplyController = null;
let workflowController = null;
// 小玺's feeds from the features that do not report to it themselves.
let spriteFeeds = null;
let environmentCheckup = null;
let momentsCampaignController = null;
let momentsPublishController = null;
let productDetailController = null;
let productDetailIpcRegistration = null;
let productDetailDownloadRegistration = null;
let contentEngineController = null;
let contentEngineIpcRegistration = null;
let keywordAcquisitionRegistration = null;
let socialAccountsRegistration = null;
let socialPublishRegistration = null;
let socialAcquisitionRegistration = null;
let geoWorkbenchRegistration = null;
let socialNurtureRegistration = null;
let phoneMatrixRegistration = null;
let businessWorkbenchRegistration = null;
let digitalHumanRegistration = null;
let productVideoRegistration = null;
let quitCleanupStarted = false;
let quitCleanupComplete = false;
let cloudMaintenance = null;
let feedbackController = null;
let failureCapsules = null;
let feedbackAdmin = null;
let providerGatewayClient = null;
let eventLoopWatchdog = null;
let wechatDbWorker = null;
let wechatActionDbWorker = null;
let taskPassportStore = null;
let developmentContentEngineLaunch = null;
let developmentProductDetailLaunch = null;

const PROVIDER_CONSUMER_RESTART_STATES = new Set(["ready", "starting", "failed"]);
const productDetailReleaseSmokeMode = app.isPackaged
  && process.env.XIAOXI_PRODUCT_DETAIL_RELEASE_SMOKE === "1";
const productDetailReleaseSmokeDataDirRaw = String(
  process.env.XIAOXI_PRODUCT_DETAIL_RELEASE_SMOKE_DATA_DIR || ""
).trim();
const productDetailReleaseSmokeDataDir = productDetailReleaseSmokeDataDirRaw
  ? path.resolve(productDetailReleaseSmokeDataDirRaw)
  : "";
const productDetailReleaseSmokeDataDirIsValid = !productDetailReleaseSmokeMode
  || (
    path.isAbsolute(productDetailReleaseSmokeDataDirRaw)
    && productDetailReleaseSmokeDataDir !== path.parse(productDetailReleaseSmokeDataDir).root
  );

registerContentMediaScheme(protocol);

function restartProductDetailForProviderChange() {
  const state = productDetailController?.status().state;
  if (!PROVIDER_CONSUMER_RESTART_STATES.has(state)) return undefined;
  return productDetailController.restart();
}

function productDetailRuntimePath() {
  if (app.isPackaged) {
    return path.join(
      components.resourcesPath(),
      "product-detail",
      "product-detail-server.exe"
    );
  }
  developmentProductDetailLaunch ||= resolveDevelopmentProductDetailLaunch();
  return developmentProductDetailLaunch.runtimePath;
}

function contentEngineRuntimePath() {
  if (app.isPackaged) {
    return path.join(
      components.resourcesPath(),
      "content-engine",
      "content-engine-worker.exe"
    );
  }
  developmentContentEngineLaunch ||= resolveDevelopmentContentEngineLaunch();
  return developmentContentEngineLaunch.runtimePath;
}

function productDetailRuntimeEnvironment() {
  if (app.isPackaged) {
    return {
      XIAOXI_PRODUCT_DETAIL_BROWSER_PATH: path.join(
        components.resourcesPath(),
        "content-engine",
        "browser",
        "chrome.exe"
      ),
      // The package carries no Node.js of its own for Playwright; this
      // executable runs its driver (the sidecar sets ELECTRON_RUN_AS_NODE).
      PLAYWRIGHT_NODEJS_PATH: process.execPath
    };
  }
  const configured = String(process.env.XIAOXI_PRODUCT_DETAIL_BROWSER_PATH || "").trim();
  if (configured) return { XIAOXI_PRODUCT_DETAIL_BROWSER_PATH: configured };
  return {};
}

function restartImageProviderConsumers() {
  const restarts = [restartProductDetailForProviderChange()];
  const contentState = contentEngineController?.status().state;
  if (PROVIDER_CONSUMER_RESTART_STATES.has(contentState)) {
    restarts.push(contentEngineController.restart());
  }
  return Promise.all(restarts.filter(Boolean));
}

function providerGatewaySupports(provider) {
  const status = providerGatewayClient?.status();
  return Boolean(status?.ready && status.capabilities?.[provider] === true);
}
// The content and product-detail engines send stored-prompt tokens; they get the gateway only when it puts the wording
// back (prompt_library). With an older gateway they report the cloud service as unavailable instead of sending tokens.
function engineGatewaySupports(provider) {
  return providerGatewaySupports(provider) && providerGatewaySupports("prompt_library");
}

function contentEngineRuntimeArgs() {
  if (app.isPackaged) return [];
  developmentContentEngineLaunch ||= resolveDevelopmentContentEngineLaunch();
  return developmentContentEngineLaunch.runtimeArgs;
}

let verifiedRemotionRuntime = null;
async function verifyRemotionRuntime() {
  if (!app.isPackaged) return;
  const resourcesPath = components.resourcesPath();
  try {
    const runtime = await verifyPackagedRuntimeInBackground(resourcesPath, {
      cacheFile: path.join(app.getPath("userData"), "content-engine", "remotion-runtime-verification.json")
    });
    verifiedRemotionRuntime = { resourcesPath, runtime };
  } catch (error) {
    console.warn(`Remotion runtime verification failed: ${error.message}`);
    // Never fall back to the synchronous hash in beginStart; report the runtime as unavailable instead.
    throw Object.assign(new Error(error.message), { code: "component_runtime_verification_failed" });
  }
}

function remotionRuntimeEnvironment() {
  const resourcesPath = components.resourcesPath();
  return resolveRemotionRuntimeEnvironment({
    environment: process.env,
    executablePath: process.execPath,
    isPackaged: app.isPackaged,
    moduleDir: __dirname,
    resourcesPath,
    verifiedRuntime: verifiedRemotionRuntime?.resourcesPath === resourcesPath ? verifiedRemotionRuntime.runtime : null
  });
}

function contentEngineRuntimeEnvironment(runtimePath, dataDir) {
  return {
    XIAOXI_DISABLE_PAID_CALLS: developmentEdition && process.env.XIAOXI_DISABLE_PAID_CALLS === '1' ? '1' : '0',
    ...remotionRuntimeEnvironment(),
    ...resolveContentEngineMediaToolsEnvironment({
      runtimePath,
      isPackaged: app.isPackaged,
      dataDir
    })
  };
}

function isAllowedProductDetailFrameNavigation(targetUrl) {
  const sidecarOrigin = productDetailController?.status().origin;
  return isAllowedProductDetailUrl(targetUrl, sidecarOrigin);
}

function rendererBuildInfo() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, `../../${rendererDir}/build-edition.json`), "utf8"));
  } catch {
    return {};
  }
}

// ponytail: keep test data separate from the delivery profile.
if (productDetailReleaseSmokeMode && productDetailReleaseSmokeDataDirIsValid) {
  app.setPath("userData", productDetailReleaseSmokeDataDir);
} else if (developmentEdition) {
  const developmentProfile = String(process.env.XIAOXI_DEV_PROFILE_DIR || '').trim();
  if (developmentProfile && (!path.isAbsolute(developmentProfile) || path.resolve(developmentProfile) === path.parse(developmentProfile).root)) throw new Error('开发隔离资料目录必须是非磁盘根目录的绝对路径。');
  app.setPath("userData", developmentProfile || path.join(app.getPath("appData"), "xiaoxi-active-touch-test"));
} else if (pilotEdition) {
  app.setPath("userData", path.join(app.getPath("appData"), "xiaoxi-active-touch-delivery"));
}

// After userData is set: dumps live with this edition's data, on this computer only.
if (!productDetailReleaseSmokeMode && startLocalCrashDumps({ crashReporter })) {
  setTimeout(() => { try { pruneCrashDumps(app.getPath("crashDumps")); } catch { /* next start */ } }, 60_000).unref?.();
}
let rendererMode = "login", rendererRecovery = null;

// Right-click 剪切/复制/粘贴/全选 in every input, for customers who do not know Ctrl+V.
require("./edit-context-menu.cjs").installEditContextMenu({ app, Menu, BrowserWindow });

const gotSingleInstanceLock = productDetailReleaseSmokeMode || global.__xiaoxiStableLock || app.requestSingleInstanceLock();

function productDetailWebPreferences() {
  return {
    preload: path.join(__dirname, preloadFile),
    sandbox: false,
    contextIsolation: true,
    nodeIntegration: false,
    backgroundThrottling: false
  };
}

ipcMain.on("window-chrome:set-mode", (event, mode) => {
  if (event.sender !== mainWindow?.webContents || !["login", "workspace"].includes(mode)) return;
  rendererMode = mode;
  if (mode === "workspace") rendererRecovery?.settled();
  // 小玺 is on screen from the moment the user is in the app (user decision 2026-10-30).
  if (mode === "workspace") {
    void workflowController?.showSprite?.();
    // After sign-in the AI gateway is up, so the one background check sees the real state.
    if (environmentCheckup && !environmentCheckup.last()) setTimeout(() => void environmentCheckup.run().catch(() => {}), 15000).unref?.();
  }
  mainWindow.setTitleBarOverlay({ color: mode === "login" ? "#f8f4f0" : "#c91429", symbolColor: mode === "login" ? "#302a2b" : "#ffffff", height: 36 });
});
ipcMain.handle("window-chrome:recovered", (event) => event.sender === mainWindow?.webContents && rendererRecovery?.shouldReenter() === true);
ipcMain.on('startup:mark', (event, stage) => {
  if (event.sender === mainWindow?.webContents && ['renderer_loaded', 'login_visible', 'login_interactive'].includes(stage)) startupTiming.mark(stage);
});

function createWindow() {
  startupTiming.mark('window_creating');
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  mainWindow = new BrowserWindow({
    ...windowLayout(display.workArea),
    autoHideMenuBar: true,
    backgroundColor: "#f8f4f0",
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#f8f4f0", symbolColor: "#302a2b", height: 36 },
    icon: path.join(__dirname, `../../${rendererDir}/app-icon.ico`),
    title: productBrand.displayName.replace(/版本$/u, ""),
    webPreferences: productDetailWebPreferences()
  });
  keepWindowInWorkArea(mainWindow, screen);
  tapRendererUpdates(mainWindow.webContents, (channel, state) => spriteFeeds?.onRendererUpdate(channel, state));

  const crashWindow = mainWindow;
  const recovery = rendererRecovery = createRendererRecovery({
    webContents: crashWindow.webContents,
    allowed: () => !quitCleanupStarted && !crashWindow.isDestroyed() && !productDetailReleaseSmokeMode
      && (!global.__xiaoxiComponents || Boolean(global.__xiaoxiComponents.healthy || global.__xiaoxiComponents.proven)),
    inWorkspace: () => rendererMode === "workspace",
    ask: async () => {
      const { response } = await dialog.showMessageBox(crashWindow, { type: "warning", noLink: true, defaultId: 0, cancelId: 0,
        buttons: ["重新打开界面", "退出软件"], message: "界面连续出错，已停止自动恢复。", detail: "正在做的任务不受影响；退出软件会让任务暂停。" });
      return response === 1 ? "quit" : "reload";
    },
    quit: () => app.quit(),
    // ".recovered" is kept in the log and lets the next crash be recorded again.
    log: (event, details) => event === "reloaded" ? diagnostics().event("renderer", "process.recovered", details)
      : diagnostics().event("renderer", `recovery_${event}`, details, { level: "error", code: `recovery_${event}` })
  });
  mainWindow.setMenu(null);
  mainWindow.webContents.once('did-finish-load', () => startupTiming.mark('window_loaded'));
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => {
    event.preventDefault();
  });
  mainWindow.webContents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame || !isAllowedProductDetailFrameNavigation(event.url)) {
      event.preventDefault();
    }
  });
  mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    // Only a new version's first page can prove it broken; a page that failed or crashed later (memory,
    // a GPU driver) is not undone by going back a version (2026-11-30).
    if (isMainFrame && errorCode !== -3 && !global.__xiaoxiComponents?.healthy && !global.__xiaoxiComponents?.proven) components.invalidateVerification();
    if (isMainFrame && errorCode !== -3) void recovery.onLoadFailed();
    diagnostics().event("renderer", "load_failed", { error_code: errorCode, error: errorDescription, url: validatedUrl }, { level: "error", code: `load_${errorCode}` });
  });
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    if (details.reason !== "clean-exit" && !global.__xiaoxiComponents?.healthy && !global.__xiaoxiComponents?.proven) components.invalidateVerification();
    diagnostics().event("renderer", "process_gone", details, { level: "fatal", code: details.reason || "renderer_gone" });
    void recovery.onGone(details);
    // What the page would have switched off itself, unless a running batch still needs it. The permission to send
    // belongs to tasks in this process too and is left alone. None of it may get in the way of coming back.
    const screensIdle = () => !phoneMatrixRegistration?.batch.status()?.running;
    for (const stop of [() => screensIdle() && phoneMatrixRegistration?.screens.stopAll(), () => screensIdle() && phoneMatrixRegistration?.matrix.stop(),
      () => pruneCrashDumps(app.getPath("crashDumps"))]) {
      try { stop(); } catch (error) { diagnostics().event("renderer", "cleanup_failed", { error_code: String(error?.code || error?.name || "unknown") }, { level: "error", code: "cleanup_failed" }); }
    }
  });
  mainWindow.on("unresponsive", () => diagnostics().event("renderer", "unresponsive", {}, { level: "error", code: "renderer_unresponsive" }));
  mainWindow.on("responsive", () => diagnostics().event("renderer", "responsive"));
  mainWindow.on("close", () => {
    const workflow = workflowController?.controlSnapshot?.();
    try { diagnostics().event("app", "window_closing", { workflow_phase: workflow?.phase,
      workflow_enabled: workflow?.enabled }, { trace: true }); } catch {}
    void keywordAcquisitionRegistration?.dispose().catch(() => undefined);
    void socialAcquisitionRegistration?.dispose().catch(() => undefined);
    void geoWorkbenchRegistration?.dispose().catch(() => undefined);
    void socialNurtureRegistration?.dispose().catch(() => undefined);
    void socialPublishRegistration?.dispose().catch(() => undefined);
    // Phone screens hold adb processes on the phones; closing the window ends them.
    phoneMatrixRegistration?.screens.stopAll();
    void phoneMatrixRegistration?.matrix.endServer?.().catch(() => undefined);
    void socialAccountsRegistration?.dispose().catch(() => undefined);
    autoReplyController?.pause("app_closed");
    touchTaskController?.pause("应用窗口已关闭，任务已暂停");
    momentsCampaignController?.pauseForAppClose();
    disarmRealSend?.();
  });
  mainWindow.on("blur", () => {
    if (developmentEdition) disarmRealSend?.();
  });
  mainWindow.on("minimize", () => {
    if (developmentEdition) disarmRealSend?.();
  });
  // With backgroundThrottling off the page cannot tell it is minimized; say so, or animations and decoding never rest.
  const reportShown = () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("window-chrome:shown", mainWindow.isVisible() && !mainWindow.isMinimized());
  };
  for (const change of ["minimize", "restore", "hide", "show"]) mainWindow.on(change, reportShown);
  // A page that came back while minimized starts out believing it is on screen.
  mainWindow.webContents.on("did-finish-load", () => { recovery.onLoaded(); reportShown(); });
  mainWindow.on("closed", () => {
    mainWindow = null;
    // The hidden workflow window must not keep Windows running after exit.
    if (process.platform !== "darwin") app.quit();
  });

  if (!app.isPackaged && process.env.VITE_DEV_SERVER_URL) {
    mainWindow.__xiaoxiLoaded = mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    mainWindow.__xiaoxiLoaded = mainWindow.loadFile(path.join(__dirname, `../../${rendererDir}/index.html`));
  }
}

function completeProductDetailReleaseSmoke() {
  void runProductDetailReleaseSmoke({
    BrowserWindow,
    controller: productDetailController,
    dataDir: productDetailReleaseSmokeDataDir,
    preloadPath: path.join(__dirname, preloadFile),
    webPreferences: productDetailWebPreferences(),
    // The existing IPC sender check also applies to the isolated packaged smoke window.
    onWindow: (window) => { mainWindow = window; }
  }).then(
    () => {
      console.log("product-detail packaged main-process smoke passed");
      process.exitCode = 0;
      app.quit();
    },
    (error) => {
      console.error(`product-detail packaged main-process smoke failed: ${error instanceof Error ? error.message : "unknown failure"}`);
      process.exitCode = 1;
      app.quit();
    }
  );
}

if (!productDetailReleaseSmokeDataDirIsValid) {
  console.error("product-detail packaged main-process smoke requires an absolute fresh data directory");
  process.exitCode = 1;
  app.exit(1);
} else if (!gotSingleInstanceLock) {
  if (!app.isPackaged && developmentEdition) {
    dialog.showErrorBox("内部开发版未启动", "已安装的程序仍在运行，占用了同一份测试数据。请先暂停任务并完全退出已安装的程序，再重新运行“启动内部开发版.cmd”。刚才显示的旧窗口没有加载本次源码修复。");
    app.exit(1);
  } else {
    if (productDetailReleaseSmokeMode) process.exitCode = 1;
    app.quit();
  }
} else {
  app.on("second-instance", () => {
    diagnostics().event("app", "second_instance_requested");
    if (!mainWindow) createWindow();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    let runtime;
    try {
      if (productDetailReleaseSmokeMode || developmentEdition && process.env.XIAOXI_DEV_PROFILE_DIR) {
        runtime = {
          ...resolveRuntimePaths(app.getPath("userData")),
          migrated: [],
          keptExisting: [],
          archived: [],
          splitState: [],
          skippedForeignInstall: true
        };
        fs.mkdirSync(runtime.rootDir, { recursive: true });
      } else {
        runtime = migrateLegacyRuntimeData({ appPath: app.getAppPath(), userDataDir: app.getPath("userData") });
      }
    } catch {
      if (productDetailReleaseSmokeMode) {
        console.error("product-detail packaged main-process smoke failed: isolated runtime setup failed");
        process.exitCode = 1;
        app.exit(1);
      } else {
        dialog.showErrorBox("数据迁移失败", "旧版本联系人或任务未能安全迁移，程序已停止启动；原数据不会被删除。");
        app.quit();
      }
      return;
    }
    const build = rendererBuildInfo();
    const appInfo = {
      name: app.getName(),
      version: components.businessVersion(app),
      edition: developmentEdition ? "development" : pilotEdition ? "pilot" : "unknown",
      data_profile: developmentEdition ? "test" : pilotEdition ? "delivery" : "unknown",
      build_id: build.buildId || process.env.XIAOXI_BUILD_ID || "",
      build_commit: build.buildCommit || process.env.XIAOXI_BUILD_COMMIT || "",
      source_dirty: build.sourceDirty === true,
      packaged: app.isPackaged
    };
    const logger = configureDiagnostics({ rootDir: runtime.rootDir, appInfo });
    process.env.XIAOXI_INTERNAL_DIAGNOSTICS = logger.internalEnabled ? "1" : "0";
    // In-process RPA has no CLI --data-dir; share the same evidence directory.
    process.env.XIAOXI_FAILURE_DIR = path.join(runtime.rootDir, "failure-evidence");
    // The per-step flight recorder keeps real screen content, so it follows the
    // same internal profile that keeps unmasked failure screenshots.
    if (logger.internalEnabled) process.env.XIAOXI_FLIGHT_DIR = require("./flight-recorder.cjs").flightDirectory(runtime.rootDir);
    startupTiming.attach(logger);
    startupTiming.mark('local_runtime_ready');
    taskPassportStore = createTaskPassportStore({
      rootDir: runtime.rootDir,
      onWriteFailure: (detail) => logger.event("task_passport", "write_failed", detail, { level: "warn", code: "task_passport_write_failed" })
    });
    // A journal can cross its 30-day expiry during installation. Preserve the
    // snapshot's files for the helper's post-startup data confirmation; the next
    // normal launch resumes ordinary retention.
    taskPassportStore.cleanup({ defer: process.argv.includes("--xiaoxi-updated-launch") });
    logger.subscribe((entry) => taskPassportStore.observeDiagnostic(entry));
    // The log keeps only a safe summary; the capsule keeps the stack that locates the bug.
    const crashCapsule = (event, error) => failureCapsules?.record({ source: "crash", module: "app", event,
      code: typeof error?.code === "string" ? error.code : event, level: "fatal", message: String(error?.message || error || ""), traceback: String(error?.stack || "") });
    process.on("uncaughtException", (error) => { logger.event("app", "uncaught_exception", { error }, { level: "fatal", code: error?.code || "uncaught_exception" }); crashCapsule("uncaught_exception", error); });
    process.on("unhandledRejection", (error) => { logger.event("app", "unhandled_rejection", { error }, { level: "error", code: error?.code || "unhandled_rejection" }); crashCapsule("unhandled_rejection", error); });
    logger.environment({
      displays: screen.getAllDisplays().map((display) => ({
        id: display.id,
        bounds: display.bounds,
        work_area: display.workArea,
        scale_factor: display.scaleFactor,
        rotation: display.rotation,
        internal: display.internal
      }))
    });
    logger.event("runtime", "migration_finished", {
      migrated_count: runtime.migrated.length,
      kept_existing_count: runtime.keptExisting.length,
      archived_count: runtime.archived.length,
      split_state_count: runtime.splitState.length,
      skipped_foreign_install: runtime.skippedForeignInstall
    });
    const coordinator = createRuntimeCoordinator(runtime.rootDir);
    const releaseChannel = resolveReleaseChannel({ developmentEdition, userData: app.getPath("userData") });
    const maintenanceConfig = cloudConfig({ developmentEdition, channel: releaseChannel });
    const installTarget = installerTargets[maintenanceConfig.channel]
      || (maintenanceConfig.channel === "beta" ? installerTargets.test : null);
    // 打开即更新：检查完更新之前不启动任何业务任务（update-launch-gate.cjs）。
    // The hold is set before any service is created so none of them resumes work early. The relaunch
    // right after an update skips the gate: the helper is waiting for this version to report healthy.
    const updateHolds = { install: false, launch: !productDetailReleaseSmokeMode && app.isPackaged && maintenanceConfig.enabled === true
      && !process.argv.includes("--xiaoxi-updated-launch") };
    const applyUpdateHold = () => { global.__xiaoxiUpdateHold = updateHolds.launch || updateHolds.install; };
    applyUpdateHold();
    let openLaunchGate;
    const launchGateOpened = new Promise(resolve => { openLaunchGate = resolve; });
    if (!updateHolds.launch) openLaunchGate();
    const licenseStore = createLicenseStore({ rootDir: runtime.rootDir, safeStorage });
    // Phone + password accounts (device token on this computer); the license stays for the transition.
    const accountStore = createAccountStore({ rootDir: runtime.rootDir, safeStorage,
      onChange: (current) => {
        trialAccountSignedIn = current?.authorized === true && current?.demo === true;
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("account:changed");
      } });
    try { const current = accountStore.status(); trialAccountSignedIn = current.authorized === true && current.demo === true; } catch { trialAccountSignedIn = false; }
    // Requests nobody classified for the trial, registered before the logger existed or after.
    // Registering one is a warning for every account; a trial user reaching it is an error (field report).
    reportUnclassifiedTrialChannel = (channel, detail) => {
      try { logger.event("app", "trial_channel_unclassified", { request_kind: String(channel).replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 80) },
        { level: detail?.used ? "error" : "warn", code: "trial_channel_unclassified" }); } catch {}
    };
    for (const [channel, detail] of unclassifiedTrialChannels.splice(0)) reportUnclassifiedTrialChannel(channel, detail);
    // A refused action in the trial: the page shows the advisor's contact once in a while, not per click.
    let trialPromptAt = 0;
    notifyTrialBlocked = () => {
      if (Date.now() - trialPromptAt < 4000 || !mainWindow || mainWindow.isDestroyed()) return;
      trialPromptAt = Date.now();
      mainWindow.webContents.send("account:trial-blocked");
    };
    // Whose 算力 a call uses, as a short digest: each login settles only its own videos.
    const billingAccount = () => {
      const id = String(accountStore.status().licenseId || licenseStore.status().licenseId || "");
      return id ? require("node:crypto").createHash("sha256").update(id).digest("hex").slice(0, 24) : "";
    };
    const gatewayChannel = gatewayChannelFor(maintenanceConfig.channel);
    providerGatewayClient = createProviderGatewayClient({
      config: {
        blockPaidCalls: developmentEdition && process.env.XIAOXI_DISABLE_PAID_CALLS === '1',
        enabled: !productDetailReleaseSmokeMode && developmentEdition && maintenanceConfig.enabled === true,
        origin: maintenanceConfig.origin,
        caPem: maintenanceConfig.caPem
      },
      licenseStore,
      accountStore,
      appId: maintenanceConfig.appId,
      channel: gatewayChannel,
      version: components.businessVersion(app),
      buildId: build.buildId || process.env.XIAOXI_BUILD_ID || "",
      billingOutboxDir: path.join(app.getPath("userData"), "billing-outbox"),
      billingAccount,
      installId: (() => {
        try { return fs.readFileSync(path.join(logger.logsDir, "install-id"), "utf8").trim(); }
        catch { return ""; }
      })()
    });
    // Provider readiness gates sidecar spawning, never the local login window.
    let providerSession = providerGatewayClient.initialize().then(gatewayStatus => {
      startupTiming.mark('gateway_session_finished');
      logger.event('provider_gateway', 'session_initialized', {
        state: gatewayStatus.ready ? 'ready' : 'unavailable',
        code: gatewayStatus.code || '',
        channel: gatewayChannel,
        ...(gatewayStatus.errorReason ? { reason: gatewayStatus.errorReason } : {})
      }, gatewayStatus.ready ? { trace: true } : { level: 'error', code: gatewayStatus.code || 'provider_gateway_unavailable' });
      return gatewayStatus;
    });
    const waitForProviderSession = async () => {
      let pending;
      do { pending = providerSession; await pending; } while (pending !== providerSession);
    };
    // Who is signed in: the account when the gateway is on, otherwise the offline license.
    const identityStatus = () => providerGatewayClient.isEnabled() ? accountStore.status() : licenseStore.status();
    const onIdentityChanged = async ({ action }) => {
        if (action === "logged_out") rendererRecovery?.settled();
        contentEngineController?.invalidateCatalogs?.();
        // A login change during startup must not reuse the former identity's session.
        // A password login already opened its session; logins by license or device renew it.
        providerSession = providerSession.then(() => action === 'logged_out'
          ? providerGatewayClient.invalidate() : action === 'logged_in' ? providerGatewayClient.status() : providerGatewayClient.initialize({ force: true }));
        try { await businessWorkbenchRegistration?.refreshAccount?.(); }
        catch { logger.event('map_acquisition', 'account_refresh_failed', { code: 'LOCAL_ACCOUNT_UNAVAILABLE' }, { level: 'error', code: 'LOCAL_ACCOUNT_UNAVAILABLE' }); }
        await waitForProviderSession();
        const refreshedGatewayStatus = providerGatewayClient?.status();
        logger.event("provider_gateway", action === "logged_out" ? "session_invalidated" : "session_refreshed", {
          state: refreshedGatewayStatus?.ready ? "ready" : "unavailable",
          code: refreshedGatewayStatus?.code || ""
        }, action !== "logged_out" && !refreshedGatewayStatus?.ready
          ? { level: "error", code: refreshedGatewayStatus?.code || "provider_gateway_unavailable" }
          : { trace: true });
        await restartImageProviderConsumers();
      };
    registerLicenseAuthIpc({ ipcMain, store: licenseStore, onChanged: onIdentityChanged });
    registerAccountAuthIpc({ ipcMain, accountStore, licenseStore, gatewayClient: providerGatewayClient, onChanged: onIdentityChanged });
    const deepSeekKeyStore = createDeepSeekKeyStore({ rootDir: runtime.rootDir, safeStorage });
    const bailianKeyStore = createBailianApiKeyStore({
      rootDir: path.join(app.getPath("userData"), "content-engine"),
      safeStorage
    });
    const deepSeekClient = createDeepSeekClient({ keyStore: deepSeekKeyStore, gatewayClient: providerGatewayClient });
    const volcengineTtsKeyStore = createVolcengineTtsKeyStore({ rootDir: path.join(app.getPath("userData"), "content-engine"), safeStorage });
    const volcengineArkKeyStore = createVolcengineTtsKeyStore({ rootDir: path.join(app.getPath("userData"), "content-engine"), safeStorage, filename: "volcengine-ark-api-key.bin" });
    const volcengineAsrStore = createVolcengineAsrStore({ rootDir: path.join(app.getPath("userData"), "content-engine"), safeStorage });
    const aiExpertStore = createAiExpertStore({ rootDir: runtime.rootDir });
    const productDetailDataDir = path.join(app.getPath("userData"), "product-detail");
    const productDetailAiSettingsStore = createProductDetailAiSettingsStore({
      rootDir: productDetailDataDir,
      safeStorage
    });
    const getProductDetailProviderEnvironment = () => {
      const providerEnvironment = { DEEPSEEK_MODEL };
      if (providerGatewayClient?.status().ready && maintenanceConfig.caPem) {
        providerEnvironment.XIAOXI_PROVIDER_GATEWAY_ORIGIN = maintenanceConfig.origin;
        providerEnvironment.XIAOXI_PROVIDER_GATEWAY_CA_PEM = maintenanceConfig.caPem;
      }
      if (engineGatewaySupports("deepseek")) {
        providerEnvironment.DEEPSEEK_API_KEY = providerGatewayClient.token();
        providerEnvironment.DEEPSEEK_API_URL = providerGatewayClient.url("/deepseek/v1/chat/completions");
      }
      if (engineGatewaySupports("apimart")) {
        providerEnvironment.REFINE_API_KEY = providerGatewayClient.token();
        providerEnvironment.REFINE_API_BASE_URL = providerGatewayClient.url("/apimart");
      }
      return providerEnvironment;
    };
    coordinator.initialize();
    productDetailController = createProductDetailSidecar({
      beforeStart: async () => {
        // Detail rendering also uses the content engine's bundled browser.
        await Promise.all([components.ensureRuntimeGroup("detail"), components.ensureRuntimeGroup("content")]);
        await waitForProviderSession();
      },
      runtimePath: productDetailRuntimePath(),
      runtimeArgs: app.isPackaged ? [] : developmentProductDetailLaunch.runtimeArgs,
      dataDir: productDetailDataDir,
      getTrustedRuntimeEnvironment: productDetailRuntimeEnvironment,
      getProviderEnvironment: productDetailReleaseSmokeMode || developmentEdition && process.env.XIAOXI_DISABLE_PAID_CALLS === '1'
        ? () => ({})
        : getProductDetailProviderEnvironment
    });
    const productDetailDownloadSettingsFile = path.join(productDetailDataDir, "download-settings.json");
    const getProductDetailExportRoot = () => {
      const configured = readDownloadSettings(productDetailDownloadSettingsFile).exportDir;
      return configured || pictureExportDir(app, PRODUCT_DETAIL_EXPORT_ROOT_NAME);
    };
    const getDesktopPath = () => optionalExportPath(app, "desktop");
    const formatProductDetailLocation = (rootDir, folderName) => formatFriendlyLocation({
      rootDir, folderName, picturesDir: optionalExportPath(app, "pictures"), desktopDir: getDesktopPath()
    });
    const getProductDetailDownloadSettings = () => {
      const settings = readDownloadSettings(productDetailDownloadSettingsFile);
      return {
        exportDir: settings.exportDir,
        displayLocation: formatProductDetailLocation(getProductDetailExportRoot()) || "请选择保存文件夹",
        autoOpenFolder: settings.autoOpenFolder
      };
    };
    productDetailIpcRegistration = registerProductDetailIpc({
      controller: productDetailController,
      getMainWindow: () => mainWindow,
      openFolder: async (filename) => {
        const root = getProductDetailExportRoot();
        const folder = filename ? (productDetailDownloadRegistration?.savedFolder(filename) || root) : root;
        if (root && folder === root) {
          try { fs.mkdirSync(root, { recursive: true }); } catch {}
        }
        return folder ? shell.openPath(folder) : "nothing saved yet";
      },
      readHistory: () => readProductDetailHistory(path.join(productDetailDataDir, "made-history.json")),
      getDownloadSettings: getProductDetailDownloadSettings,
      chooseExportDir: async () => {
        const chosen = await dialog.showOpenDialog(mainWindow, {
          title: "选择产品详情图保存文件夹",
          defaultPath: getProductDetailExportRoot(),
          properties: ["openDirectory", "createDirectory"]
        });
        if (!chosen.canceled && chosen.filePaths?.[0]) {
          saveDownloadSettings(productDetailDownloadSettingsFile, { exportDir: chosen.filePaths[0] });
        }
        return { canceled: chosen.canceled, data: getProductDetailDownloadSettings() };
      },
      setAutoOpenFolder: (enabled) => {
        saveDownloadSettings(productDetailDownloadSettingsFile, { autoOpenFolder: enabled });
        return getProductDetailDownloadSettings();
      }
    });
    if (productDetailReleaseSmokeMode) {
      completeProductDetailReleaseSmoke();
      return;
    }
    configureActiveTouchRuntime({ dataDir: runtime.activeTouchDir, coordinator });
    const internalRealSend = developmentEdition || pilotEdition ? require("../../rpa/active_touch/state_machine.dev.cjs") : null;
    const { createWechatResponseGuard, guardWechatSend } = require("./wechat-response-guard.cjs");
    const pauseForWechat = (reason, obstruction) => {
      if (workflowController?.controlSnapshot().enabled) {
        void workflowController.pause(reason, false, obstruction).catch(() => {}); // The controller records pause failures.
      } else if (autoReplyController?.status().status === "running") {
        autoReplyController.pause(reason, obstruction);
      }
    };
    const checkWechatResponse = createWechatResponseGuard({ pause: pauseForWechat });
    const guardedSend = (send, kind) => guardWechatSend(send, checkWechatResponse, pauseForWechat, logger, kind);
    const momentsCampaign = developmentEdition || pilotEdition
      ? require("./moments-campaign-ipc.cjs")
      : null;
    const momentsPublish = developmentEdition || pilotEdition
      ? require("./moments-publish-ipc.cjs")
      : null;
    // Live decisions must not wait behind a full report scan. Both workers start lazily.
    if (internalRealSend) {
      wechatActionDbWorker = require("./wechat-db-worker-client.cjs").createWechatDbWorkerClient({
        rootDir: runtime.rootDir, logger, timeoutMs: 15_000
      });
    }
    if (momentsCampaign) {
      momentsCampaignController = momentsCampaign.registerMomentsCampaignIpc({
        checkWechatResponse, pauseForWechat,
        workflowManaged: true,
        baseDir: runtime.momentsDir,
        loadTimelinePosts: () => wechatActionDbWorker.momentsTimelinePosts(),
        coordinator,
        deepSeekClient,
        getMainWindow: () => mainWindow,
        BrowserWindow,
        screen,
        preloadPath: path.join(__dirname, preloadFile),
        rendererPath: path.join(__dirname, `../../${rendererDir}/index.html`),
        passport: taskPassportStore
      });
    }
    if (momentsPublish) {
      momentsPublishController = momentsPublish.registerMomentsPublishIpc({
        checkWechatResponse, pauseForWechat,
        baseDir: runtime.momentsDir,
        coordinator,
        dialog,
        logger,
        passport: taskPassportStore,
        getMainWindow: () => mainWindow
      });
      momentsPublishController.initialize();
    }
    if (internalRealSend) disarmRealSend = () => internalRealSend.setRealSendArm(runtime.activeTouchDir, false);
    registerContactSyncIpc({
      dataDir: runtime.contactSyncDir, activeTouchDir: runtime.activeTouchDir, coordinator, logger,
      withProgress: (operation, readProgress) => workflowController.runContactSync(operation, readProgress)
    });
    // 体检 in the background: once per computer, what every feature needs is checked and only problems are
    // reported to support; the customer sees nothing (user decision 2026-10-30: the button and window went).
    environmentCheckup = createEnvironmentCheckup({ rootDir: runtime.rootDir, logger,
      getDisplay: () => screen.getPrimaryDisplay(), gatewayStatus: () => providerGatewayClient?.status(), findBrowser });
    registerDiagnosticsIpc({ autoReplyDir: runtime.autoReplyDir, appInfo, screen,
      passport: taskPassportStore,
      getWechatState: () => {
        const snapshot = (read) => {
          try { return read() ?? { available: false }; }
          catch (error) { return { available: false, error }; }
        };
        const workflow = snapshot(() => workflowController?.status({ reconcile: false }));
        return {
          coordinator: snapshot(() => coordinator.status()),
          workflow,
          touch: snapshot(() => touchTaskController?.diagnosticSnapshot(workflow.currentTaskId || workflow.waitingTaskId || workflow.lastTaskId)),
          auto_reply: snapshot(() => autoReplyController?.status()),
          moments_publish: snapshot(() => momentsPublishController?.status()),
          moments_interact: snapshot(() => momentsCampaignController?.status())
        };
      },
      getFeedbackLatest: () => feedbackController?.status()?.items?.[0] || null });
    registerDeepSeekApiIpc({
      keyStore: deepSeekKeyStore,
      client: deepSeekClient,
      onChanged: restartProductDetailForProviderChange
    });
    registerProductDetailAiSettingsIpc({
      store: productDetailAiSettingsStore,
      managed: true,
      onChanged: restartImageProviderConsumers
    });
    const contentEnginePath = contentEngineRuntimePath();
    const contentEngineDataDir = path.join(app.getPath("userData"), "content-engine");
    const contentProvider = require('./content-provider-session.cjs').createContentProviderSession({
      gateway: providerGatewayClient, config: maintenanceConfig, model: DEEPSEEK_MODEL, billingAccount,
      supports: providerGatewaySupports, engineSupports: engineGatewaySupports, getController: () => contentEngineController,
    });
    contentEngineController = createContentEngineSidecar({
      logger,
      getCatalogScope: contentProvider.configuration,
      beforeStart: async () => {
        await components.ensureRuntimeGroup("content");
        await verifyRemotionRuntime();
        await waitForProviderSession();
      },
      runtimePath: contentEnginePath,
      runtimeArgs: contentEngineRuntimeArgs(),
      dataDir: contentEngineDataDir,
      getTrustedRuntimeEnvironment: () => contentEngineRuntimeEnvironment(
        contentEnginePath,
        contentEngineDataDir
      ),
      getProviderEnvironment: contentProvider.environment
    });
    for (const [controller, prefix] of [[productDetailController, "resources/product-detail/"], [contentEngineController, "resources/content-engine/"]]) {
      controller.onUpdate(state => {
        if (!["failed", "unavailable"].includes(state.state)) return;
        const decision = components.serviceRollbackDecision(state.code);
        if (decision.basis === "not_a_start_failure") return;
        // The failure that decided it travels with the event; a rollback is an error, so it reaches the
        // field reports with its cause (8a275cd0's rollbacks were only warnings without the code).
        logger.event("app", "service_failure_version_decision", { service_kind: prefix.split("/")[1], rollback_code: decision.basis,
          failure_code: String(state.code || "").toLowerCase().slice(0, 64) },
          { level: decision.rollback ? "error" : "warn", code: decision.rollback ? "version_rollback_requested" : "version_kept" });
        if (decision.rollback) components.invalidateVerification();
      });
    }
    const officialMaterials = require('./official-materials-ipc.cjs').registerOfficialMaterials({
      ipcMain, getMainWindow: () => mainWindow, rootDir: runtime.rootDir,
      appDir: path.resolve(__dirname, '../..'), config: maintenanceConfig,
      gatewayClient: providerGatewayClient, contentEngine: contentEngineController, shell
    });
    const tutorials = require('./tutorials-ipc.cjs').registerTutorials({
      ipcMain, getMainWindow: () => mainWindow, rootDir: runtime.rootDir, config: maintenanceConfig
    });
    registerContentMediaProtocol({
      protocol,
      net,
      resolveOfficialMedia: id => officialMaterials.resolveMedia(id) || tutorials.resolveMedia(id),
      controller: contentEngineController
    });
    const beforeContentProviderWork = contentProvider.beforeWork;
    const readCoverPrices = createCoverPriceReader({ fetch: net.fetch.bind(net), gatewayClient: providerGatewayClient });
    contentEngineIpcRegistration = registerContentEngineIpc({
      controller: contentEngineController,
      providerCapabilityStatus: providerGatewaySupports,
      beforeProviderWork: beforeContentProviderWork,
      dialog,
      shell,
      getMainWindow: () => mainWindow
    });
    // Requests call ensureReady themselves. Opening the login page must not
    // start or verify the browser/media runtime before a feature needs it.
    keywordAcquisitionRegistration = registerKeywordAcquisitionIpc({
      ipcMain, BrowserWindow, session, getMainWindow: () => mainWindow,
      dataDir: path.join(runtime.rootDir, "keyword_acquisition"),
      expertStore: aiExpertStore, deepSeekClient
    });
    socialAccountsRegistration = registerSocialAccountsIpc({ ipcMain, getMainWindow: () => mainWindow,
      dataDir: path.join(runtime.rootDir, "social_accounts"), logger });
    socialAcquisitionRegistration = registerSocialAcquisitionIpc({ ipcMain, dialog, shell, getMainWindow: () => mainWindow,
      dataDir: path.join(runtime.rootDir, "social_acquisition"), accounts: socialAccountsRegistration.accounts,
      logger, evidenceDir: path.join(runtime.rootDir, "failure-evidence") });
    geoWorkbenchRegistration = registerGeoWorkbenchIpc({
      ipcMain,
      shell,
      clipboard,
      dialog,
      BrowserWindow,
      nativeImage,
      ffmpegPath: app.isPackaged ? path.join(path.dirname(contentEngineRuntimePath()), "media-tools", "ffmpeg.exe") : process.env.XIAOXI_FFMPEG_PATH || "ffmpeg",
      providerGatewayClient,
      contentEngineDataDir,
      contentEngineDbPath: path.join(contentEngineDataDir, "content-engine.sqlite3"),
      listMainLibraryPaths: async () => {
        if (!contentEngineController) return [];
        if (contentEngineController.status().state === "stopped" && contentEngineController.status().available) {
          await contentEngineController.start();
        }
        const listed = await contentEngineController.listAssets({ includeArchived: false, limit: 48 });
        const { resolvedAbsolutePath } = require("./content-engine-ipc.cjs");
        const paths = [];
        for (const item of listed?.items || []) {
          try {
            const resolved = await contentEngineController.resolveAssetPath(item.id);
            if (resolved?.asset_id === item.id) paths.push(resolvedAbsolutePath(resolved));
          } catch {}
        }
        return paths;
      },
      deepSeekClient,
      getMainWindow: () => mainWindow,
      dataDir: path.join(runtime.rootDir, "geo_workbench"),
      logger,
      evidenceDir: path.join(runtime.rootDir, "failure-evidence")
    });
    socialPublishRegistration = registerSocialPublishIpc({ ipcMain, getMainWindow: () => mainWindow, copyClient: deepSeekClient,
      ffmpegPath: app.isPackaged ? path.join(path.dirname(contentEngineRuntimePath()), "media-tools", "ffmpeg.exe") : process.env.XIAOXI_FFMPEG_PATH || "ffmpeg",
      dataDir: path.join(runtime.rootDir, "social_publish"), accounts: socialAccountsRegistration.accounts,
      logger, evidenceDir: path.join(runtime.rootDir, "failure-evidence"),
      onState: (state) => workflowController?.setExternalActivity?.("publish", publishActivity(state)),
      resolveFinishedVideo: async (finishedVideoId) => {
        const result = await contentEngineController.resolveFinishedPath(finishedVideoId);
        if (result?.finished_video_id !== finishedVideoId) throw new Error("finished video mismatch");
        return require("./content-engine-ipc.cjs").resolvedAbsolutePath(result);
      },
      // What the finished video says, for writing its publish copy; an older engine gives nothing.
      resolveFinishedFacts: async (finishedVideoId) => {
        const result = await contentEngineController.resolveFinishedPath(finishedVideoId);
        if (result?.finished_video_id !== finishedVideoId) throw new Error("finished video mismatch");
        return { spoken_text: String(result.spoken_text || ""), brand_name: String(result.brand_name || "") };
      },
      // The finished video's own cover, published with it; an engine without cover paths gives none.
      resolveFinishedCover: async (finishedVideoId) => {
        const result = await contentEngineController.resolveFinishedPath(finishedVideoId);
        if (result?.finished_video_id !== finishedVideoId) throw new Error("finished video mismatch");
        const cover = String(result.cover_path || "");
        return cover && path.isAbsolute(cover) ? require("./content-engine-ipc.cjs").resolvedAbsolutePath({ absolute_path: cover }) : "";
      } });
    // 养号 shares the accounts and hands its day-8 test video to 一键分发.
    // 手机矩阵: Android phones on a USB hub (user project of 2026-10-30).
    phoneMatrixRegistration = registerPhoneMatrixIpc({ ipcMain, dialog, shell, getMainWindow: () => mainWindow, dataDir: path.join(runtime.rootDir, "phone_matrix"),
      screenshotDir: pictureExportDir(app, "手机矩阵截图"), logger,
      onActivity: (activity) => workflowController?.setExternalActivity?.("phones", activity),
      sayDone: (line) => workflowController?.say?.(line) });
    socialNurtureRegistration = registerSocialNurtureIpc({ ipcMain, getMainWindow: () => mainWindow, accounts: socialAccountsRegistration.accounts,
      dataDir: path.join(runtime.rootDir, "social_nurture"), logger, evidenceDir: path.join(runtime.rootDir, "failure-evidence"),
      onState: (state) => workflowController?.setExternalActivity?.("nurture", nurtureActivity(state)),
      publish: (payload) => socialPublishRegistration.submitFinished(payload) });
    businessWorkbenchRegistration = registerBusinessWorkbenchIpc({ ipcMain, BrowserWindow, session, dialog, shell,
      dataDir: runtime.rootDir, getMainWindow: () => mainWindow, deepSeekClient, gatewayClient: providerGatewayClient, clipboard, logger, getLicenseStatus: identityStatus });
    const usedDigitalHumanClicks = new Set();
    const readVideoPrices = createPriceReader({ fetch: net.fetch.bind(net), gatewayClient: providerGatewayClient });
    const prepareWorkbenchNarration = async (payload) => {
      await beforeContentProviderWork([]);
      try { return await contentEngineController.prepareVideoNarration(payload); }
      catch (error) {
        if (/CONTENT_ENGINE_.*(?:TIMEOUT|EXIT|STOP|WRITE)/u.test(error.code || '')) error.outcomeUnknown = true;
        throw error;
      }
    };
    const packageWorkbenchVideo = async (payload) => {
      if (!payload.prepared_transcript) await beforeContentProviderWork(["volcengine_asr"]);
      else await contentEngineController.start();
      return contentEngineController.importBaseVideo(payload);
    };
    const selectWorkbenchMusic = async ({ durationSeconds }) => {
      try {
        await contentEngineController.start();
        return await contentEngineController.selectVideoMusic(durationSeconds);
      } catch { return { status: 'unavailable', message: '音乐库暂不可用，本片保留讲解。' }; }
    };
    digitalHumanRegistration = registerDigitalHumanIpc({
      ipcMain, dialog, getMainWindow: () => mainWindow, logger,
      rootDir: path.join(runtime.rootDir, "digital_human"),
      gatewayClient: providerGatewayClient,
      readReferencePrices: createReferencePriceReader({ fetch: net.fetch.bind(net) }),
      readCoverPrices,
      getGeneratedVideo: (id) => contentEngineController.getGeneratedVideo(id),
      // 爆款一键成片：成片文件路径、本地大字封面字体（缺字体时只影响封面）、完成提醒
      resolveGeneratedVideoPath: (id) => contentEngineController.resolveGeneratedVideoPath(id, "video"),
      developmentEdition,
      coverFontFile: (() => { try { return app.isPackaged ? resolveContentEngineBundledFont(contentEngineRuntimePath()) : path.join(__dirname, "..", "..", "sidecars", "content-engine", "content_engine", "assets", "fonts", "NotoSansSC-Variable.ttf"); } catch { return undefined; } })(),
      notify: (title, body) => { try { if (Notification.isSupported()) new Notification({ title, body: String(body || "").slice(0, 120) }).show(); } catch { /* 提醒失败不影响任务 */ } },
      generateCover: async (id, design, control) => { await beforeContentProviderWork(['apimart']); return contentEngineController.regenerateCover(id, design, control); },
      voiceCloneClient: createVoiceCloneClient({ gatewayClient: providerGatewayClient, rootDir: path.join(runtime.rootDir, "digital_human", "voice-clones"),
        ffmpegPath: app.isPackaged ? path.join(path.dirname(contentEngineRuntimePath()), "media-tools", "ffmpeg.exe") : process.env.XIAOXI_FFMPEG_PATH || "ffmpeg" }),
      selectMusic: selectWorkbenchMusic,
      ffmpegPath: app.isPackaged
        ? path.join(path.dirname(contentEngineRuntimePath()), "media-tools", "ffmpeg.exe")
        : process.env.XIAOXI_FFMPEG_PATH || "ffmpeg",
      requireTrustedClick: (event, payload, action) => {
        const token = String(payload?.clickToken || "");
        const prefix = `digital-human:${action}:`;
        const uuid = token.startsWith(prefix) ? token.slice(prefix.length) : "";
        if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(uuid)
            || usedDigitalHumanClicks.has(token) || !mainWindow || mainWindow.isDestroyed()
            || event.sender !== mainWindow.webContents || !mainWindow.isFocused()) {
          throw Object.assign(new Error("请点击页面按钮开始制作。"), { code: "trusted_user_click_required" });
        }
        usedDigitalHumanClicks.add(token);
        if (usedDigitalHumanClicks.size > 200) usedDigitalHumanClicks.delete(usedDigitalHumanClicks.values().next().value);
      },
      packageVideo: packageWorkbenchVideo,
      queryPackaging: (id) => contentEngineController.getTask(id)
    });
    const usedProductVideoClicks = new Set();
    productVideoRegistration = registerProductVideoIpc({
      ipcMain, dialog, getMainWindow: () => mainWindow, logger,
      rootDir: path.join(runtime.rootDir, "product_video"),
      writeStory: (messages) => deepSeekClient.videoStory(messages),
      listVoices: async () => { await contentEngineController.start(); return contentEngineController.listAutoMixVoicePersonas(); },
      defaultExportDir: optionalExportPath(app, "downloads"),
      gatewayClient: providerGatewayClient,
      readPrices: readVideoPrices,
      packageVideo: packageWorkbenchVideo,
      queryPackaging: (id) => contentEngineController.getTask(id),
      resolvePackagingVideo: (id) => contentEngineController.resolveGeneratedVideoPath(id),
      prepareAudio: createProductAudioPreparer({ gatewayClient: providerGatewayClient,
        prepareNarration: prepareWorkbenchNarration,
        selectMusic: selectWorkbenchMusic }),
      ffmpegPath: app.isPackaged
        ? path.join(path.dirname(contentEngineRuntimePath()), "media-tools", "ffmpeg.exe")
        : process.env.XIAOXI_FFMPEG_PATH || "ffmpeg",
      imageThumbnail: (bytes) => nativeImage.createFromBuffer(bytes).resize({ width: 320 }).toDataURL(),
      requireTrustedClick: (event, payload, action) => {
        const token = String(payload?.clickToken || "");
        const prefix = `product-video:${action}:`;
        const uuid = token.startsWith(prefix) ? token.slice(prefix.length) : "";
        if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(uuid)
            || usedProductVideoClicks.has(token) || !mainWindow || mainWindow.isDestroyed()
            || event.sender !== mainWindow.webContents || !mainWindow.isFocused()) {
          throw Object.assign(new Error("请点击页面按钮开始制作。"), { code: "trusted_user_click_required" });
        }
        usedProductVideoClicks.add(token);
        if (usedProductVideoClicks.size > 200) usedProductVideoClicks.delete(usedProductVideoClicks.values().next().value);
      }
    });
    registerAiExpertIpc({ store: aiExpertStore, deepSeekClient, isAutoReplyRunning: () => ["starting", "running"].includes(autoReplyController?.status().status) });
    if (internalRealSend) {
      autoReplyController = registerAutoReplyIpc({
        getMainWindow: () => mainWindow,
        BrowserWindow,
        screen,
        preloadPath: path.join(__dirname, preloadFile),
        rendererPath: path.join(__dirname, `../../${rendererDir}/index.html`),
        dataDir: runtime.autoReplyDir,
        activeTouchDir: runtime.activeTouchDir,
        coordinator,
        deepSeekClient,
        expertStore: aiExpertStore,
        singleContactScopeRequired: developmentEdition,
        send: guardedSend(internalRealSend.executeVerifiedContactSend, "reply"),
        sendHandoff: guardedSend(internalRealSend.executeVerifiedFileHelperSend, "handoff"),
        runStep: (command, args, owner) => runActiveTouch([command, ...args], {
          development: true,
          owner,
          phase: `auto-reply:${command}`,
          dataDir: runtime.autoReplyDir
        }),
        passport: taskPassportStore
      });
    }
    // The chat-title reader shares the product-detail runtime; it starts on the first touch step.
    require("./line-ocr-service.cjs").configureLineOcrService({
      // Packaged: through the product-detail service's short junction (line-ocr-launch.cjs).
      resolveLaunch: app.isPackaged
        ? require("./line-ocr-launch.cjs").createLineOcrLaunch({ runtimePath: productDetailRuntimePath, dataDir: path.join(app.getPath("userData"), "product-detail") })
        : () => ({ runtimePath: productDetailRuntimePath(), runtimeArgs: developmentProductDetailLaunch?.runtimeArgs || [] }),
      onEvent: (event, details, local) => {
        // The first failure of each kind in a run is an error with a full report attached to its capsule (the
        // reader's own start-up output and what its folder holds); repeats only count as warnings.
        // A missing runtime in a development checkout (no built sidecar) is expected: only a warning.
        const firstFailure = event === "unavailable" && !lineOcrReportedKinds.has(details?.kind)
          && (app.isPackaged || details?.kind !== "runtime_missing");
        if (firstFailure) {
          lineOcrReportedKinds.add(details?.kind);
          try {
            const report = require("./line-ocr-report.cjs");
            report.writeLineOcrStartupReport(runtime.rootDir, report.buildLineOcrStartupReport({
              details, launch: local?.launch, stderr: local?.stderr, appVersion: components.businessVersion(app) }));
          } catch { /* the event below still goes out */ }
        }
        // Its own module: not a WeChat failure, so no desktop screenshot is taken for it.
        try { diagnostics().event("line_ocr", `line_ocr.${event}`, details, { level: firstFailure ? "error" : event === "unavailable" ? "warn" : "info", ...(details?.kind ? { code: `line_ocr_${details.kind}` } : {}) }); } catch { /* never blocks */ }
      }
    });
    // Checked once soon after launch, so a reader that cannot start is reported even before any
    // touch run (and the customer never has to do anything for it).
    if (app.isPackaged) setTimeout(() => { require("./line-ocr-service.cjs").lineOcrService()?.probe().catch(() => {}); }, 45_000).unref?.();
    // AI 看图兜底 (微信之眼): what the rules could not read goes to the vision model through the account's gateway.
    // One for touch and 清理好友 alike (user 2026-11-26: reuse touch's AI, do not build another).
    const wechatEyes = require("./wechat-vision-check.cjs").createWechatEyes({ gatewayClient: providerGatewayClient, logger });
    touchTaskController = registerTouchTaskIpc({
      receipts: wechatActionDbWorker,
      getMainWindow: () => mainWindow,
      dataDir: runtime.activeTouchDir,
      coordinator,
      deepSeekClient,
      appVersion: components.businessVersion(app),
      buildId: build.buildId || process.env.XIAOXI_BUILD_ID || "",
      buildCommit: build.buildCommit || process.env.XIAOXI_BUILD_COMMIT || "",
      executionMode: "real_send",
      checkWechatResponse,
      realSendExecutor: guardedSend(internalRealSend.executeVerifiedContactSend),
      wechatEyes,
      verifyRealSendSession: internalRealSend.refreshRealSendSession,
      verifyMessageBubble: internalRealSend.verifyMessageBubble,
      detectDeliveryNotice: internalRealSend ? require("../../rpa/active_touch/wechat_delivery_notice.cjs").detectWechatDeliveryNoticeAsync : undefined,
      onPause: disarmRealSend || undefined,
      passport: taskPassportStore
    });
    // A blank-page desktop icon (cfe8221b, 2026-11-21): our own shortcuts are pointed back at this program.
    // Even a repair goes to the field reports (only error-level entries do): it is how we learn the cause.
    if (app.isPackaged && process.platform === "win32" && global.__xiaoxiComponents?.mode === "application") setTimeout(() => {
      try {
        const found = require("./shortcut-repair.cjs").repairShortcuts({ shell, executable: process.execPath,
          folders: [app.getPath("desktop"), path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs")] });
        // Each place and kind once: a shortcut that cannot be fixed would otherwise report on every start.
        const seenFile = path.join(app.getPath("userData"), "shortcut-reports.json");
        let seen = [];
        try { seen = JSON.parse(fs.readFileSync(seenFile, "utf8")); } catch { seen = []; }
        const fresh = found.filter((row) => row.state !== "ok" && !seen.includes(`${row.place}:${row.state}:${row.missing || ""}`));
        for (const item of fresh) logger.event("app", "shortcut_checked", item, { level: "error", code: `shortcut_${item.state}` });
        if (fresh.length) fs.writeFileSync(seenFile, JSON.stringify([...seen, ...fresh.map((row) => `${row.place}:${row.state}:${row.missing || ""}`)].slice(-50)));
      } catch { /* The icon is a convenience; the app runs without it. */ }
    }, 15_000).unref?.();
    const getWorkflowAccount = () => {
      try { return String(JSON.parse(fs.readFileSync(path.join(runtime.contactSyncDir, "state.json"), "utf8")).account_name || ""); }
      catch { return ""; }
    };
    eventLoopWatchdog = require("./event-loop-watchdog.cjs").startEventLoopWatchdog({ logger });
    wechatDbWorker = require("./wechat-db-worker-client.cjs").createWechatDbWorkerClient({ rootDir: runtime.rootDir, logger });
    const touchReportService = require("./touch-report.cjs").createTouchReportService({
      activeTouchDir: runtime.activeTouchDir,
      dataRoot: runtime.rootDir,
      getAccount: getWorkflowAccount,
      getTasks: () => workflowController?.status({ reconcile: false })?.tasks || [],
      readWorkflowTask: (id) => touchTaskController.diagnosticSnapshot(id),
      getReceipts: () => require("../../rpa/wechat_db/wechat-db.cjs").receiptsForDataRoot(runtime.rootDir),
      scanReceiptsAsync: (args) => wechatDbWorker.touchScan(args),
      classifyInquiries: (input) => deepSeekClient.classifyTouchInquiries(input)
    });
    const moduleReportsService = require("./module-reports.cjs").createModuleReportsService({
      activeTouchDir: runtime.activeTouchDir,
      autoReplyDir: runtime.autoReplyDir,
      momentsDir: runtime.momentsDir,
      getAccount: getWorkflowAccount,
      getTasks: () => workflowController?.status({ reconcile: false })?.tasks || [],
      readWorkflowTask: (id) => touchTaskController.diagnosticSnapshot(id),
      getReceipts: () => require("../../rpa/wechat_db/wechat-db.cjs").receiptsForDataRoot(runtime.rootDir),
      scanAutoReplyAsync: (args) => wechatDbWorker.autoReplyScan(args),
      scanMomentsAsync: (args) => wechatDbWorker.momentsScan(args)
    });
    workflowController = registerWechatWorkflowIpc({
      ...runtime,
      logger,
      coordinator,
      createSpacePauseHotkey: require("./space-pause-hotkey.cjs").createSpacePauseHotkey,
      idleSeconds: () => powerMonitor.getSystemIdleTime(),
      screenBusy: () => require("./screen-busy.cjs").screenBusy(),
      updatePending: () => Boolean(global.__xiaoxiUpdateHold || cloudMaintenance?.status().updateRequested),
      screenLocked: () => powerMonitor.getSystemIdleState(60) === "locked",
      appVersion: components.businessVersion(app),
      buildId: build.buildId || process.env.XIAOXI_BUILD_ID || "",
      buildCommit: build.buildCommit || process.env.XIAOXI_BUILD_COMMIT || "",
      getMomentsProgress: (task) => momentsCampaignController?.workflowProgress(task),
      getMainWindow: () => mainWindow,
      isQuitting: () => quitCleanupStarted,
      preloadPath: path.join(__dirname, preloadFile),
      rendererPath: path.join(__dirname, `../../${rendererDir}/index.html`),
      spritePlaceFile: path.join(runtime.rootDir, "sprite-place.json"),
      getAccount: getWorkflowAccount,
      touchReport: touchReportService,
      moduleReports: moduleReportsService,
      // Deleting a friend in WeChat is a real WeChat write: shipped where the other real operations are.
      deleteWechatContact: internalRealSend ? require("../../rpa/active_touch/wechat_delete_contact.cjs").deleteWechatContact : undefined,
      readCleanupFriendState: internalRealSend ? (contact) =>
        require("../../rpa/wechat_db/wechat-db.cjs").receiptsForDataRoot(path.dirname(runtime.contactSyncDir))?.contactFriendState(contact) : undefined,
      wechatEyes,
      verifyLiveAccount: internalRealSend ? (accountId, timeout) => {
        let wechatRoot = "";
        try { wechatRoot = String(JSON.parse(fs.readFileSync(path.join(runtime.contactSyncDir, "state.json"), "utf8")).wechat_root || ""); } catch {}
        return require("../../rpa/active_touch/wechat_window_driver.dev.cjs").verifyLoggedInWechatAccountAsync(accountId, wechatRoot, timeout);
      } : undefined,
      executors: {
        touch: {
          prepareWorkflowTask: (_id, payload) => touchTaskController.prepareWorkflowTask(payload),
          updateWorkflowTask: touchTaskController.updateWorkflowTask,
          hasStartedWorkflowTask: touchTaskController.hasStartedWorkflowTask,
          runWorkflowStep: touchTaskController.runWorkflowStep,
          receiptProgress: touchTaskController.receiptProgress,
          canRetryWorkflowTask: touchTaskController.canRetryWorkflowTask,
          describeUnknownWorkflowTask: touchTaskController.describeUnknownWorkflowTask,
          resolveUnknownWorkflowTask: touchTaskController.resolveUnknownWorkflowTask,
          acknowledgeUnknownWorkflowResolution: touchTaskController.acknowledgeUnknownWorkflowResolution,
          describeSkippedWorkflowTask: touchTaskController.describeSkippedWorkflowTask,
          retrySkippedWorkflowTask: touchTaskController.retrySkippedWorkflowTask,
          workflowTaskStamp: touchTaskController.workflowTaskStamp,
          describeImages: touchTaskController.describeImages,
          importImages: touchTaskController.importImages
        },
        publish: momentsPublishController,
        interact: momentsCampaignController
      },
      reply: autoReplyController
    });
    spriteFeeds = createSpriteFeeds({ sprite: () => workflowController, contentEngine: () => contentEngineController,
      productDetailHistory: () => readProductDetailHistory(path.join(app.getPath("userData"), "product-detail", "made-history.json")),
      productDetailStatus: () => productDetailController?.refineActivity?.(),
      productVideoTasks: () => productVideoRegistration?.service?.isBusy?.() ? productVideoRegistration.service.list().items : [],
      referenceTasks: () => digitalHumanRegistration?.service?.referenceTasks?.() || [] });
    spriteFeeds.start();
    createWindow();
    registerRolePreferencesIpc({ ipcMain, controller: createRolePreferences({ rootDir: runtime.rootDir }), getMainWindow: () => mainWindow });
    if (!productDetailReleaseSmokeMode) {
      feedbackController = createFeedbackController({ rootDir: runtime.rootDir, config: maintenanceConfig,
        version: components.businessVersion(app), buildId: build.buildId, logger, safeStorage,
        identity: () => cloudMaintenance?.identity(), relatedCapsules: query => failureCapsules?.related(query) || [] });
      feedbackAdmin = createFeedbackAdmin({ config: maintenanceConfig });
      registerFeedbackIpc({ ipcMain, admin: feedbackAdmin, controller: feedbackController, getMainWindow: () => mainWindow });
      feedbackController.start();
      cloudMaintenance = createCloudMaintenance({
        rootDir: runtime.rootDir, config: maintenanceConfig,
        version: components.businessVersion(app), buildId: build.buildId, logger,
        componentBaseRoot: app.isPackaged ? components.currentRoot() : null, userData: app.getPath("userData"),
        getLicenseStatus: identityStatus,
        canInstall: () => app.isPackaged && process.platform === "win32" && maintenanceConfig.enabled === true
          && Boolean(installTarget)
          && path.dirname(process.execPath).toLowerCase() === path.join(process.env.LOCALAPPDATA || "", "Programs", installTarget.installDirectoryName).toLowerCase()
      });
      let maintenanceStage;
      cloudMaintenance.onUpdate(state => {
        if (state.stage === maintenanceStage) return;
        maintenanceStage = state.stage;
        if (app.isPackaged && !quitCleanupStarted && !state.updateRequested && ["ready", "current", "error"].includes(state.stage)) {
          void require("./update-exit-maintenance.cjs").prepareExitMaintenance({ profile: app.getPath("userData"), runtimeRoot: components.currentRoot() })
            .catch(error => logger.event("app", "exit_helper_prepare_deferred", { code: error.code || error.message }));
        }
      });
      let workflowPause = null;
      const updater = require("./update-coordinator.cjs").createUpdateCoordinator({
        controller: cloudMaintenance, setHold: value => { updateHolds.install = value; applyUpdateHold(); },
        prepare: async () => {
          const workflow = workflowController?.status();
          if (workflow?.enabled && !workflowPause) {
            workflowPause = workflowController.pause("update");
            workflowPause.catch(() => {});
          }
          if (workflow?.enabled || workflow?.phase === "pausing" || workflow?.contactSync?.running || coordinator.status().lock) return "正在等待微信操作完成并保存结果。";
          if (workflowPause) await workflowPause;
          const states = await Promise.all([productVideoRegistration?.service?.prepareForUpdate(), digitalHumanRegistration?.service?.prepareForUpdate()]);
          if (states.some(state => state?.busy)) return "正在等待视频任务保存。";
          const content = contentEngineController?.updateStatus();
          if (content?.pending || (content?.alive && content.state !== "ready")) return "正在等待当前内容任务完成。";
          const summary = content?.state === "ready" ? await contentEngineController.productionSummary() : { active: 0 };
          const product = await productDetailController?.prepareUpdate(true);
          return summary.active > 0 || product?.busy ? "正在等待图片和视频制作完成。" : "";
        },
        release: async () => {
          workflowPause = null;
          productVideoRegistration?.service?.resumeAfterUpdate();
          digitalHumanRegistration?.service?.resumeAfterUpdate();
          await productDetailController?.prepareUpdate(false).catch(() => {});
        }, quit: () => app.quit()
      });
      // 打开即更新：新版下载校验好后，在不打断任何任务、用户没在操作时自动安装重启。
      let presentingUntil = 0;
      const autoUpdate = require("./update-auto.cjs").createAutoUpdate({
        controller: cloudMaintenance, request: updater.request, cancel: updater.cancel,
        claim: () => cloudMaintenance.claimAutoInstall(), release: () => cloudMaintenance.releaseAutoInstall(),
        reading: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()),
        idleSeconds: () => powerMonitor.getSystemIdleTime(),
        busy: async () => {
          const workflow = workflowController?.status();
          if (workflow?.enabled || workflow?.phase === "pausing" || workflow?.contactSync?.running || coordinator.status().lock
            || workflowController?.idleResumePending?.()) return true;
          if (productVideoRegistration?.service?.isBusy?.() || digitalHumanRegistration?.service?.isBusy?.()) return true;
          // 地图、关键词等浏览器任务在跑，或者有登录/悬浮窗口正显示着，都算在用。
          if (businessWorkbenchRegistration?.controllers?.get("map-acquisition")?.snapshot().busy) return true;
          if (keywordAcquisitionRegistration?.snapshot?.().runs?.some(run => run.status === "running")) return true;
          if (socialPublishRegistration?.isBusy() || socialAcquisitionRegistration?.isBusy() || geoWorkbenchRegistration?.isBusy() || socialNurtureRegistration?.isBusy()) return true;
          if (phoneMatrixRegistration?.batch.status()?.running) return true;
          if (BrowserWindow.getAllWindows().some(window => window !== mainWindow && !window.isDestroyed() && window.isVisible() && !workflowController?.isIdleSprite?.(window))) return true;
          const content = contentEngineController?.updateStatus();
          if (content?.pending || (content?.alive && content.state !== "ready")) return true;
          if (content?.state === "ready" && (await contentEngineController.productionSummary()).active > 0) return true;
          // Last, because it is slow: the update window must not come up over a film or a presentation.
          if (Date.now() < presentingUntil) return true;
          const presenting = await require("./screen-busy.cjs").presenting().catch(() => false);
          if (presenting) presentingUntil = Date.now() + 5 * 60_000;
          return presenting;
        }
      });
      registerCloudMaintenanceIpc({ ipcMain, controller: cloudMaintenance, getMainWindow: () => mainWindow,
        restart: () => { autoUpdate.userRequested(); return updater.request(); }, cancelUpdate: updater.cancel });
      if (updateHolds.launch) {
        // Started before cloudMaintenance.start(), so the gate owns the launch check.
        void require("./update-launch-gate.cjs").createLaunchGate({
          controller: cloudMaintenance, request: updater.request,
          retryAfterRollback: () => components.claimRollbackRetry(),
          setHold: value => { updateHolds.launch = value; applyUpdateHold(); },
          publish: state => cloudMaintenance.setLaunchGate(state),
          onOpen: (reason, gate) => {
            // A diagnostic write failure must never strand the services waiting for startup.
            openLaunchGate();
            productVideoRegistration?.service?.resumeAfterUpdate();
            digitalHumanRegistration?.service?.resumeAfterUpdate();
            // total = failed attempts before opening; with elapsed_ms it shows how long the customer waited.
            // Traced so it reaches the report: an untraced info event stays on this computer.
            logger.event("maintenance", "launch_gate_open", { reason, elapsed_ms: gate?.elapsedMs, total: gate?.attempts }, { trace: true });
            // A download that kept failing is a real reason a computer cannot update: report it with the cause.
            if (reason === "download_failing") {
              const now = cloudMaintenance.status();
              logger.event("update", "update.download_retry_limit", { next_version: String(now.nextVersion || "").slice(0, 20),
                failure_code: String(now.errorCode || "").slice(0, 64), downloaded_bytes: Number(now.downloadedBytes) || 0, total_bytes: Number(now.totalBytes) || 0,
                slow_reconnects: Number(now.downloadSlowReconnects) || 0, elapsed_ms: gate?.elapsedMs, total: gate?.attempts },
                { level: "error", code: "update_download_retry_limit" });
            }
          }
        }).start();
      }
      cloudMaintenance.start();
      void launchGateOpened.then(() => { if (!quitCleanupStarted) autoUpdate.start(); });
      failureCapsules = createFailureCapsules({
        rootDir: runtime.rootDir, logger, engineLogsDir: path.join(app.getPath("userData"), "content-engine", "logs"),
        serviceLogsDirs: { product_detail: path.join(app.getPath("userData"), "product-detail", "logs") },
        network: maintenanceConfig.enabled ? require("./cloud-transport.cjs").createTransport(maintenanceConfig) : null,
        identity: () => cloudMaintenance?.identity(), isEnabled: () => cloudMaintenance?.consentEnabled() === true,
        environment: () => ({ version: components.businessVersion(app), buildId: build.buildId, edition: appInfo.edition,
          dataProfile: appInfo.data_profile, os: require("node:os").release(), osVersion: require("node:os").version(),
          memoryMb: Math.round(require("node:os").totalmem() / 1048576), freeMemoryMb: Math.round(require("node:os").freemem() / 1048576),
          cpus: require("node:os").cpus().length, uptimeS: Math.round(process.uptime()),
          displays: screen.getAllDisplays().map(display => ({ width: display.size.width, height: display.size.height, scale: display.scaleFactor })) })
      });
      failureCapsules.start();
    }
    productDetailDownloadRegistration = registerProductDetailDownloads({
      session: mainWindow.webContents.session,
      getMainWindow: () => mainWindow,
      getProductDetailOrigin: () => productDetailController?.status().origin || "",
      getDesktopPath,
      getExportRoot: getProductDetailExportRoot,
      formatLocation: formatProductDetailLocation,
      shouldAutoOpenFolder: () => readDownloadSettings(productDetailDownloadSettingsFile).autoOpenFolder,
      onCompletedFolder: (dir) => { void shell.openPath(dir); },
      onCompletedImages: ({ productTitle, filePaths }) => ingestProductDetailImagesToLibrary({
        controller: contentEngineController,
        productTitle,
        filePaths,
        logger,
      }),
      diagnostics: logger,
      historyFile: path.join(app.getPath("userData"), "product-detail", "made-history.json")
    });
    // Daily Moments automation drives WeChat, so it waits for the launch update check.
    void launchGateOpened.then(() => momentsCampaignController?.initialize());
    logger.event("app", "ready", { window_created: true });
    // A rollback used to leave no trace: the startup guard runs before diagnostics exist. Report the
    // reason the launcher recorded, once (it is cleared after this version starts healthy).
    reportUpdateRollback(logger);
    const readyWindow = mainWindow;
    // Health must not wait for the launch gate: closing during an update download would otherwise
    // leave boot-attempt.json behind and roll back a working version on the next launch.
    // Nor may it give up after a fixed 15 s: a slow laptop, a fresh boot or an antivirus scan could
    // render later, the version was never marked healthy and the next launch rolled it back
    // (「已恢复上一版本」 over and over, user report 2026-11-16). Keep checking while the window exists.
    // Every 100 ms for the first 15 s (an ordinary launch is marked at once), then every 2 s for up to
    // 10 minutes; a renderer that never answers one check cannot stall the loop.
    const windowCreatedAt = Date.now();
    const pageRendered = async () => {
      while (!readyWindow.isDestroyed() && Date.now() - windowCreatedAt < 600_000) {
        try {
          const rendered = await Promise.race([
            readyWindow.webContents.executeJavaScript("Boolean(document.getElementById('root')?.childElementCount)"),
            new Promise((resolve) => setTimeout(() => resolve(false), 5000))
          ]);
          if (rendered) {
            const seconds = Math.round((Date.now() - windowCreatedAt) / 1000);
            if (seconds >= 15) logger.event("app", "health_late", { seconds });
            return true;
          }
        } catch { /* Page still loading or reloading. */ }
        await new Promise((resolve) => setTimeout(resolve, Date.now() - windowCreatedAt < 15_000 ? 100 : 2000));
      }
      return false;
    };
    Promise.resolve(readyWindow.__xiaoxiLoaded).catch(() => {}).then(pageRendered).then(async ready => {
      if (!ready) return;
      // Read before markHealthy(): it clears a rollback's failure text once the start is healthy.
      let selectionFailureAtStart = "";
      try { selectionFailureAtStart = String(components.readJson(components.updatePaths(app.getPath("userData")).selection, {})?.failure || ""); } catch { /* Reported without it. */ }
      components.markHealthy(); cloudMaintenance?.refreshLocalState();
      // Retry only previously registered retirement, after the real page works.
      // Current/candidate versions stay protected; old backups are pruned by startup maintenance.
      // An update helper that failed after the app had exited left its reason only in its status file.
      try {
        const userData = app.getPath("userData");
        require("./update-failure-report.cjs").reportHelperFailures({
          jobsDir: components.updatePaths(userData).jobs,
          roots: { profile: userData, install: path.dirname(process.execPath), temp: require("node:os").tmpdir() },
          log: (details) => logger.event("update", "update.helper_failed", details, { level: "error", code: details.error_code, phase: details.failure_phase })
        });
      } catch { /* Reporting never blocks the started app. */ }
      // A start on an older version than last time is reported with how it happened (version-history.cjs).
      try {
        const userData = app.getPath("userData");
        require("./version-history.cjs").recordVersionHistory({
          file: path.join(userData, "data", "version-history.json"),
          version: components.businessVersion(app), installerVersion: app.getVersion(),
          selectionFailure: selectionFailureAtStart,
          log: (details) => logger.event("update", "app.version_downgraded", details, { level: "error", code: `app_version_downgraded_${details.downgrade_kind}` })
        });
      } catch { /* Reporting never blocks the started app. */ }
      if (app.isPackaged) {
        // Health was recorded above. Routine updates may still be writing files after the gate opens.
        await launchGateOpened;
        await cloudMaintenance?.whenCheckFinished();
        if (quitCleanupStarted || cloudMaintenance?.status().updateRequested) return;
        // 小玺 shows the cleanup while old backups go; the result reaches the field reports (user 2026-11-29).
        const storage = require("./storage-cleanup-feedback.cjs").storageCleanupFeedback({
          sprite: () => workflowController,
          log: (event, details, options) => logger.event("maintenance", event, details, options)
        });
        await require("./update-startup-maintenance.cjs").maintainAfterStartup(components.updatePaths(app.getPath("userData")).directory,
          { profile: app.getPath("userData"), version: components.businessVersion(app), runtimeRoot: components.currentRoot(), helperRuntime: (() => {
            // This program's own updater copy is reused by the next update; it stays.
            try { const installed = global.__xiaoxiComponents?.installedRoot || path.dirname(process.execPath);
              return require("./update-helper.cjs").helperRuntimeIdentity(installed, global.__xiaoxiComponents?.applicationRoot || path.join(installed, "resources", "app")); } catch { return ""; }
          })() }, storage)
          .catch(error => { storage.failed(error); logger.event("app", "startup_housekeeping_deferred", { code: error.code || error.message }); });
        await require("./update-exit-maintenance.cjs").prepareExitMaintenance({ profile: app.getPath("userData"), runtimeRoot: components.currentRoot() });
      }
    }).catch(error => logger.event("app", "startup_housekeeping_deferred", { code: error.code || "housekeeping_failed" }));

    app.on("activate", () => {
      if (!mainWindow) createWindow();
      if (mainWindow) mainWindow.show();
    });
  }).catch(error => {
    try { diagnostics().event('startup', 'initialization_failed', { error }, { level: 'fatal' }); } catch {}
    if (productDetailReleaseSmokeMode) console.error(error);
    else dialog.showErrorBox('软件未能启动', String(error.message || error));
    app.exit(1);
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", (event) => {
    try { require("./line-ocr-service.cjs").lineOcrService()?.stop(); } catch { /* best effort */ }
    if (quitCleanupComplete) return;
    event.preventDefault();
    if (quitCleanupStarted) return;
    quitCleanupStarted = true;
    const workflow = workflowController?.controlSnapshot?.();
    // stage/phase tell whether the app was closed in the middle of an update, and at which step;
    // done/total are the KB downloaded by then (the download's own record is cut off by the quit).
    const updating = (() => { try { return cloudMaintenance?.status(); } catch { return null; } })();
    const updateState = { stage: updating?.stage, phase: updating?.launchGate?.phase,
      ...(updating?.stage === "downloading" ? { done: Math.round((updating.downloadedBytes || 0) / 1024), total: Math.round((updating.totalBytes || 0) / 1024) } : {}) };
    try { diagnostics().event("app", "quit_requested", { workflow_phase: workflow?.phase,
      workflow_enabled: workflow?.enabled, ...updateState }, { trace: true }); } catch {}
    cloudMaintenance?.stop();
    failureCapsules?.stop();
    feedbackController?.stop();
    feedbackAdmin?.stop();
    eventLoopWatchdog?.stop();
    const cleanupTimeout = new Promise((resolve) => {
      setTimeout(resolve, 8_000);
    });
    Promise.race([
      Promise.allSettled([
        Promise.resolve(keywordAcquisitionRegistration?.dispose()),
        Promise.resolve(socialAcquisitionRegistration?.dispose()),
        Promise.resolve(geoWorkbenchRegistration?.dispose()),
        Promise.resolve(socialNurtureRegistration?.dispose()),
        Promise.resolve(phoneMatrixRegistration?.dispose()),
        Promise.resolve(socialPublishRegistration?.dispose()),
        Promise.resolve(socialAccountsRegistration?.dispose()),
        Promise.resolve(businessWorkbenchRegistration?.dispose()),
        Promise.resolve(digitalHumanRegistration?.close()),
        Promise.resolve(productVideoRegistration?.close()),
        Promise.resolve(productDetailController?.dispose()),
        Promise.resolve(contentEngineController?.dispose()),
        Promise.resolve(workflowController?.dispose()),
        Promise.resolve(momentsPublishController?.dispose()),
        Promise.resolve(wechatDbWorker?.dispose()),
        Promise.resolve(wechatActionDbWorker?.dispose()),
        Promise.resolve(providerGatewayClient?.close())
      ]),
      cleanupTimeout
    ]).catch(() => undefined).finally(async () => {
      productDetailIpcRegistration?.dispose();
      productDetailDownloadRegistration?.dispose();
      contentEngineIpcRegistration?.dispose();
      momentsCampaignController?.dispose();
      await cloudMaintenance?.installOnExit();
      if (app.isPackaged && !cloudMaintenance?.status().updateRequested) {
        try {
          await require("./update-exit-maintenance.cjs").launchExitMaintenance({
            profile: app.getPath("userData"), runtimeRoot: components.currentRoot()
          });
        } catch (error) { diagnostics().event("app", "exit_housekeeping_deferred", { code: error.code || "housekeeping_failed" }); }
      }
      quitCleanupComplete = true;
      app.quit();
    });
  });
}
