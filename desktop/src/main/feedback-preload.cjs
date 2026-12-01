function createFeedbackApi(ipcRenderer) {
  const payload = (value) => ({ id: String(value?.id || ""), text: String(value?.text || ""), category: String(value?.category || ""),
    visibility: value?.visibility === "private" ? "private" : "public", includeDiagnostics: value?.includeDiagnostics !== false,
    context: value?.context ? { module: String(value.context.module || ""), taskId: String(value.context.taskId || ""), page: String(value.context.page || "") } : null,
    // Left out from 2026-11-09 to 2026-11-30: every screenshot customers attached was lost here.
    images: Array.isArray(value?.images) ? value.images.map(String) : [] });
  return {
    publicList: (offset) => ipcRenderer.invoke("feedback:publicList", offset),
    publicImage: (id, index) => ipcRenderer.invoke("feedback:publicImage", { id: String(id || ""), index: Number(index) }),
    publicStats: () => ipcRenderer.invoke("feedback:publicStats"),
    withdraw: (id) => ipcRenderer.invoke("feedback:withdraw", String(id || "")),
    adminAvailable: () => ipcRenderer.invoke("feedback:adminAvailable"),
    adminList: (value) => ipcRenderer.invoke("feedback:adminList", { offset: value?.offset, status: value?.status }),
    adminUpdate: (value) => ipcRenderer.invoke("feedback:adminUpdate", { id: value?.id, status: value?.status, officialReply: value?.officialReply, hidden: value?.hidden }),
    status: () => ipcRenderer.invoke("feedback:status"),
    submit: (value) => ipcRenderer.invoke("feedback:submit", payload(value)),
    saveDraft: (value) => ipcRenderer.invoke("feedback:saveDraft", payload(value)),
    retry: (id) => ipcRenderer.invoke("feedback:retry", String(id || "")),
    refresh: () => ipcRenderer.invoke("feedback:refresh"),
    setNickname: (nickname) => ipcRenderer.invoke("feedback:setNickname", String(nickname || "")),
    dismissNicknamePrompt: () => ipcRenderer.invoke("feedback:dismissNicknamePrompt"),
    onUpdate(callback) {
      const handler = (_event, state) => callback(state);
      ipcRenderer.on("feedback:update", handler);
      return () => ipcRenderer.removeListener("feedback:update", handler);
    }
  };
}
module.exports = { createFeedbackApi };
