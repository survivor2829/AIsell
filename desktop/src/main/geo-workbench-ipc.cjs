const path = require("node:path");
const { createSocialAccounts } = require("./social-accounts.cjs");
const { createGeoWorkbench } = require("./geo-workbench.cjs");
const { reportSocialFailure } = require("./social-publish-ipc.cjs");
const { reportFeatureOutcome } = require("./feature-outcome.cjs");
const { createGeoBrowserAdapter, geoPlatformSignedOut, GEO_CHANNELS, GEO_ENGINES, GEO_ACCOUNT_PLATFORMS } = require("./geo-publish-drivers.cjs");

const ACCOUNT_ACTIONS = new Set(["account-add", "account-login", "account-refresh", "account-remove"]);

const VALIDATION_ERROR_CODES = new Set([
  "GEO_BUSY", "GEO_BRAND_REQUIRED", "GEO_ACCOUNT_REQUIRED", "GEO_QUESTION_REQUIRED",
  "GEO_PLAN_NONE", "GEO_PLAN_OPEN", "GEO_STOPPED", "GEO_ACTION_INVALID",
  "GEO_LINK_INVALID", "GEO_PUBLICATION_SETTLED", "GEO_PUBLICATION_OUTCOME",
  "GEO_TITLE_TOO_LONG", "GEO_PLAN_DAY_MISSING", "GEO_CHANNEL_UNAVAILABLE", "GEO_ANSWER_EMPTY"
]);

// GEO keeps its media accounts apart from the short-video accounts of 一键分发: a separate list and
// separate Chrome profiles, so these platforms never show up as video publishing targets.
function registerGeoWorkbenchIpc({ ipcMain, shell, dataDir, deepSeekClient, getMainWindow, logger, evidenceDir, options = {} }) {
  let geo, accounts, initializationError;
  const send = (state) => { const window = getMainWindow(); if (window && !window.isDestroyed()) window.webContents.send("geo:update", state); };
  try {
    accounts = options.accounts || createSocialAccounts({ dataDir: path.join(dataDir, "accounts"), platforms: GEO_ACCOUNT_PLATFORMS, probe: options.probe || geoPlatformSignedOut, onChange: () => geo?.emit() });
    geo = createGeoWorkbench({ dataDir, accounts, channels: GEO_CHANNELS, engines: GEO_ENGINES, adapter: options.adapter || createGeoBrowserAdapter(), onChange: send,
      // Same log and screenshot folder as 一键分发, which failure capsules and the diagnostic package collect.
      onFailure: (failure) => reportSocialFailure({ logger, evidenceDir }, "geo_publish", failure),
      onSuccess: (info) => reportFeatureOutcome(logger, { module: "geo_publish", taskKind: info?.taskKind || "geo_publish", status: "succeeded" }),
      generateText: ({ prompt }) => deepSeekClient.geoContent({ prompt }) });
  } catch (error) {
    const code = String(error?.code || "GEO_UNAVAILABLE");
    try { logger?.event?.("geo_publish", "init_failed", { error_code: code }, { level: "error", code }); } catch {}
    initializationError = { ok: false, code, error: error.code === "GEO_STATE_INVALID" ? error.message : "GEO 暂时无法打开，请重新打开软件。" };
  }
  const known = /^(GEO|SOCIAL)_/;
  const accountStep = async (action, payload) => {
    if (action === "account-add") await accounts.add({ platform: String(payload.platform || ""), label: String(payload.label || "") });
    else if (action === "account-login") await accounts.login(String(payload.id || ""));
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
      return { ok: true, state };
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
