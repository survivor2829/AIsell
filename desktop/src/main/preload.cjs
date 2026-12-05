const { contextBridge, ipcRenderer: electronRenderer } = require("electron");
const { plainRenderer } = require("../shared/plain-words.cjs");
// Everything the page receives passes here: errors lose the names of our AI suppliers.
const ipcRenderer = plainRenderer(electronRenderer);
const {
  createMomentsCampaignApi,
  createMomentsPublishApi,
  createPreloadApis
} = require("./preload-api.cjs");

const apis = createPreloadApis(ipcRenderer);
for (const [name, domain] of [['xiaoxiMapAcquisition', 'map-acquisition']]) {
  contextBridge.exposeInMainWorld(name, require('./business-workbench-preload.cjs').createBusinessWorkbenchApi(ipcRenderer, domain));
}
contextBridge.exposeInMainWorld("xiaoxiOfficialMaterials", require("./official-materials-preload.cjs").createOfficialMaterialsApi(ipcRenderer));
contextBridge.exposeInMainWorld("xiaoxiTutorials", require("./tutorials-preload.cjs").createTutorialsApi(ipcRenderer));
contextBridge.exposeInMainWorld("xiaoxiDigitalHuman", require("./digital-human-preload.cjs").createDigitalHumanApi(ipcRenderer));
contextBridge.exposeInMainWorld("xiaoxiProductVideo", require("./product-video-preload.cjs").createProductVideoApi(ipcRenderer));
contextBridge.exposeInMainWorld("xiaoxiKeywordAcquisition", require("./keyword-acquisition-preload.cjs").createKeywordAcquisitionApi(ipcRenderer));
contextBridge.exposeInMainWorld("xiaoxiSocialAccounts", require("./social-accounts-preload.cjs").createSocialAccountsApi(ipcRenderer));
contextBridge.exposeInMainWorld("xiaoxiSocialPublish", require("./social-publish-preload.cjs").createSocialPublishApi(ipcRenderer));
contextBridge.exposeInMainWorld("xiaoxiSocialAcquisition", require("./social-acquisition-preload.cjs").createSocialAcquisitionApi(ipcRenderer));
contextBridge.exposeInMainWorld("xiaoxiGeo", require("./geo-preload.cjs").createGeoApi(ipcRenderer));
contextBridge.exposeInMainWorld("xiaoxiSocialNurture", require("./social-nurture-preload.cjs").createSocialNurtureApi(ipcRenderer));
contextBridge.exposeInMainWorld("xiaoxiPhoneMatrix", require("./phone-matrix-preload.cjs").createPhoneMatrixApi(ipcRenderer));
contextBridge.exposeInMainWorld("xiaoxiLicenseAuth", apis.licenseAuth);
contextBridge.exposeInMainWorld("xiaoxiAccount", apis.account);
contextBridge.exposeInMainWorld("xiaoxiWindowChrome", { setMode: (mode) => ipcRenderer.send("window-chrome:set-mode", mode),
  recovered: () => ipcRenderer.invoke("window-chrome:recovered"),
  onShownChange: (callback) => { const listener = (_event, shown) => callback(shown === true); ipcRenderer.on("window-chrome:shown", listener); return () => ipcRenderer.removeListener("window-chrome:shown", listener); } });
contextBridge.exposeInMainWorld('xiaoxiStartup', { mark: stage => ipcRenderer.send('startup:mark', stage) });
contextBridge.exposeInMainWorld("xiaoxiWorkflow", apis.workflow);
const momentsCampaign = createMomentsCampaignApi(ipcRenderer);
const momentsPublish = createMomentsPublishApi(ipcRenderer);
contextBridge.exposeInMainWorld("xiaoxiAutoReply", apis.autoReply);
contextBridge.exposeInMainWorld("xiaoxiAiExpert", apis.aiExpert);
contextBridge.exposeInMainWorld("xiaoxiContactSync", apis.contactSync);
contextBridge.exposeInMainWorld("xiaoxiDeepSeekApi", { status: apis.deepSeekApi.status });
contextBridge.exposeInMainWorld("xiaoxiDiagnostics", apis.diagnostics);
contextBridge.exposeInMainWorld("xiaoxiCloudMaintenance", apis.cloudMaintenance);
contextBridge.exposeInMainWorld("xiaoxiRolePreferences", apis.rolePreferences);
contextBridge.exposeInMainWorld("xiaoxiFeedback", apis.feedback);
const { status, volcengineTtsStatus, volcengineArkStatus, volcengineAsrStatus, bailianKeyStatus,
  chooseCacheDirectory, updateCacheLimit } = apis.content.settings;
contextBridge.exposeInMainWorld("xiaoxiContent", { ...apis.content, settings: { status, volcengineTtsStatus,
  volcengineArkStatus, volcengineAsrStatus, bailianKeyStatus, chooseCacheDirectory, updateCacheLimit } });
contextBridge.exposeInMainWorld("xiaoxiProductDetail", apis.productDetail);
contextBridge.exposeInMainWorld("xiaoxiProductDetailAiSettings", { status: apis.productDetailAiSettings.status });
contextBridge.exposeInMainWorld("xiaoxiTouchTask", apis.touchTask);
contextBridge.exposeInMainWorld("xiaoxiMomentsCampaign", momentsCampaign);
contextBridge.exposeInMainWorld("xiaoxiMomentsPublish", momentsPublish);
