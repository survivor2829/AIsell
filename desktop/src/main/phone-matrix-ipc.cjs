const { createPhoneMatrix, VENDOR_DIR } = require("./phone-matrix.cjs");
const { createPhoneScreens, serverPathIn } = require("./phone-screens.cjs");
const { createPhoneBatch } = require("./phone-batch.cjs");
const { reportFeatureOutcome } = require("./feature-outcome.cjs");
const crypto = require("node:crypto");
const path = require("node:path");

const MAX_PICKED_TOKENS = 500;

// 手机矩阵: the page reads the phone list, edits a phone's name / number / note / group, and gets
// updates as phones are plugged in or allow debugging.
// onActivity: what 小玺 shows while a batch runs; sayDone: 小玺's one line when it ends.
function registerPhoneMatrixIpc({ ipcMain, dialog, shell, dataDir, screenshotDir, getMainWindow, logger, onActivity = () => {}, sayDone = () => {}, options = {} }) {
  const toPage = (channel, payload) => { const window = getMainWindow(); if (window && !window.isDestroyed()) window.webContents.send(channel, payload); };
  const matrix = createPhoneMatrix({ dataDir, ...options, onChange: (state) => toPage("phone-matrix:update", state) });
  const screens = createPhoneScreens({ adbPath: matrix.adbPath, serverPath: options.serverPath || serverPathIn(VENDOR_DIR), send: toPage });
  const batch = createPhoneBatch({ adbPath: matrix.adbPath, screenshotDir, paste: (serial, text) => screens.paste(serial, text),
    onState: (state) => { toPage("phone-matrix:batch", state); onActivity(batchActivity(state)); },
    onFailure: ({ kind, code }) => logger?.event?.("phone_matrix", "batch_phone_failed", { batch_kind: kind }, { level: "error", code: String(code).toLowerCase() }) });
  // Renderer zero-path registry (SECURITY.md §2): renderer only sees opaque selection IDs + basenames.
  const pickedFiles = new Map(); // tokenId -> absolutePath
  const rememberPickedFile = (filePath) => {
    const id = `pmf_${crypto.randomBytes(12).toString("hex")}`;
    pickedFiles.set(id, filePath);
    while (pickedFiles.size > MAX_PICKED_TOKENS) {
      const oldest = pickedFiles.keys().next().value;
      if (!oldest) break;
      pickedFiles.delete(oldest);
    }
    return { id, name: path.basename(filePath) };
  };
  const resolveBatchOptions = (kind, rawOptions = {}) => {
    const safe = { ...(rawOptions && typeof rawOptions === "object" ? rawOptions : {}) };
    // Strip any direct raw paths from renderer IPC so unchosen local paths can never be pushed over ADB.
    delete safe.apk;
    delete safe.files;
    if (kind === "install") {
      const apkPath = pickedFiles.get(String(safe.apkId || ""));
      if (!apkPath) throw Object.assign(new Error("请重新选择要安装的 .apk 文件。"), { code: "PHONE_BATCH_INPUT" });
      delete safe.apkId;
      safe.apk = apkPath;
    } else if (kind === "media" || kind === "dispatch_video") {
      const ids = Array.isArray(safe.fileIds) ? safe.fileIds.map(String) : [];
      const resolved = ids.map((id) => pickedFiles.get(id)).filter(Boolean);
      if (!resolved.length) throw Object.assign(new Error("请先通过文件选择框选好要发送的视频或图片。"), { code: "PHONE_BATCH_INPUT" });
      delete safe.fileIds;
      safe.files = resolved;
    }
    return safe;
  };
  const fromPage = (event) => { const trusted = getMainWindow()?.webContents; return Boolean(trusted && event.sender === trusted); };
  const methods = {
    status: () => matrix.snapshot(),
    // Checking for phones starts tasklist and adb every 3 seconds, so it runs only while the page is open.
    checkPhones: (payload) => { if (payload?.on === true) matrix.start(); else matrix.stop(); return matrix.snapshot(); },
    refresh: async () => { await matrix.poll(); return matrix.snapshot(); },
    update: (payload) => matrix.update(String(payload?.serial || ""), {
      ...(payload?.name !== undefined ? { name: payload.name } : {}), ...(payload?.note !== undefined ? { note: payload.note } : {}),
      ...(payload?.number !== undefined ? { number: payload.number } : {}), ...(payload?.group !== undefined ? { group: payload.group } : {})
    }),
    forget: (payload) => matrix.forget(String(payload?.serial || "")),
    takeoverOpen: (payload) => {
      screens.clearPendingInputs?.();
      return matrix.takeoverOpen(String(payload?.serial || ""), { platform: String(payload?.platform || "") });
    },
    markTakenOver: (payload) => matrix.markTakenOver(String(payload?.serial || ""), {
      id: String(payload?.id || ""),
      platform: String(payload?.platform || ""),
      name: String(payload?.name || "")
    }),
    // Batch actions answer at once with the batch; its progress comes through phone-matrix:batch.
    batchStart: (payload) => {
      const kind = String(payload?.kind || "");
      const optionsResolved = resolveBatchOptions(kind, payload?.options);
      const { batch: started, finished } = batch.start({ kind, serials: Array.isArray(payload?.serials) ? payload.serials : [], options: optionsResolved });
      void finished.then((done) => {
        if (done) {
          const okCount = done.results.filter((item) => item.status === "done").length;
          const skippedCount = done.results.filter((item) => item.status === "skipped").length;
          if (done.failed === 0 && skippedCount === 0 && okCount > 0) {
            reportFeatureOutcome(logger, { module: "phone_matrix", taskKind: "phone_batch", status: "succeeded", done: okCount, total: done.total });
          } else if (done.failed > 0) {
            reportFeatureOutcome(logger, { module: "phone_matrix", taskKind: "phone_batch", status: okCount > 0 ? "degraded" : "failed", done: okCount, total: done.total });
          }
        }
        sayDone(batchSummary(done));
      });
      return started;
    },
    batchStop: () => batch.stop(),
    batchStatus: () => batch.status(),
    // The files for 传到相册 / 装 App, chosen in the system dialog.
    pickFiles: async (payload) => {
      const kind = String(payload?.kind || "");
      const apk = kind === "install";
      const videoOnly = kind === "video";
      const settings = {
        title: apk ? "选要安装的 App（.apk）" : videoOnly ? "选要按一机一片派发给手机的视频（可多选）" : "选要传到手机相册的视频或图片",
        properties: apk ? ["openFile"] : ["openFile", "multiSelections"],
        filters: apk
          ? [{ name: "安卓安装包", extensions: ["apk"] }]
          : videoOnly
            ? [{ name: "视频文件", extensions: ["mp4", "mov", "m4v", "3gp", "webm"] }]
            : [{ name: "视频和图片", extensions: ["mp4", "mov", "m4v", "3gp", "webm", "jpg", "jpeg", "png", "gif", "webp", "heic"] }]
      };
      const window = getMainWindow();
      const result = await (window ? dialog.showOpenDialog(window, settings) : dialog.showOpenDialog(settings));
      return result.canceled ? [] : result.filePaths.map(rememberPickedFile);
    },
    openFolder: async (payload) => {
      const folder = String(payload?.folder || "");
      // Only a folder this page made (the screenshots), never any path the page names.
      const root = path.resolve(screenshotDir || "");
      if (!screenshotDir || !path.resolve(folder).startsWith(root + path.sep)) return false;
      return (await shell.openPath(folder)) === "";
    },
    // The phones whose screens the page shows now, and the one opened large.
    watch: async (payload) => {
      const serials = Array.isArray(payload?.serials) ? payload.serials.map(String).slice(0, 80) : [];
      void screens.watch({ serials, main: String(payload?.main || "") });
      return matrix.snapshot();
    }
  };
  // Touches and keys go straight through, without a reply, so dragging on a screen keeps up.
  const onInput = (event, payload) => {
    if (!fromPage(event)) return;
    const targets = Array.isArray(payload?.targets) ? payload.targets.map(String).slice(0, 80) : [];
    screens.input({ targets, kind: String(payload?.kind || ""), action: Number(payload?.action) || 0, x: Number(payload?.x), y: Number(payload?.y),
      keycode: Number(payload?.keycode) || 0, text: String(payload?.text || "").slice(0, 2000), on: payload?.on === true,
      jitterMs: Math.max(0, Math.min(5000, Number(payload?.jitterMs) || 0)) });
  };
  ipcMain.on("phone-matrix:input", onInput);
  const channels = Object.keys(methods).map((name) => `phone-matrix:${name}`);
  for (const [name, method] of Object.entries(methods)) ipcMain.handle(`phone-matrix:${name}`, async (event, payload) => {
    const trusted = getMainWindow()?.webContents;
    if (!trusted || event.sender !== trusted) return { ok: false, code: "PHONE_IPC_FORBIDDEN", error: "当前页面无权操作手机矩阵。" };
    try { return { ok: true, state: await method(payload, event) }; }
    catch (error) { return { ok: false, code: error.code || "PHONE_OPERATION_FAILED", error: /^PHONE_/.test(String(error.code || "")) ? error.message : "操作未完成，请稍后重试。" }; }
  });
  return { matrix, screens, batch, dispose() { matrix.stop(); screens.stopAll(); batch.stop(); ipcMain.removeListener("phone-matrix:input", onInput); channels.forEach((channel) => ipcMain.removeHandler(channel)); } };
}

// 小玺 while a batch runs: what it does and how far along it is.
function batchActivity(state) {
  if (!state?.running) return null;
  if (state.waitingUser) return { title: `手机矩阵 · ${state.label}`, detail: `有 ${state.waitingUser} 部手机在等你在手机上确认安装`, attention: true, done: state.done, total: state.total };
  return { title: `手机矩阵 · ${state.label}`, detail: `${state.done}/${state.total} 部手机${state.failed ? `，${state.failed} 部没成` : ""}${state.stopping ? "，正在停下" : ""}`, done: state.done, total: state.total };
}
function batchSummary(state) {
  const ok = state.results.filter((item) => item.status === "done").length;
  const skipped = state.results.filter((item) => item.status === "skipped").length;
  if (!state.failed && !skipped) return { text: `${state.label}：${ok} 部手机都做好了`, mood: "done" };
  if (!state.failed && skipped) return { text: `${state.label}：已停下（${ok} 部做好，${skipped} 部跳过）`, mood: "done" };
  return { text: `${state.label}：${ok} 部做好，${state.failed} 部没成${skipped ? `，${skipped} 部跳过` : ""}`, sub: "回到手机矩阵看是哪几部", mood: "error" };
}

module.exports = { registerPhoneMatrixIpc, batchActivity, batchSummary };
