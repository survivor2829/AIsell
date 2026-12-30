const fs = require("node:fs");
const path = require("node:path");
const { optionalExportPath } = require("./export-paths.cjs");
const { diagnostics } = require("./diagnostics.cjs");
const { publicBatch, registerNarratedBatchIpc } = require("./narrated-batch-ipc.cjs");
const {
  CONTENT_ENGINE_CHANNELS,
  MAX_DIAGNOSTIC_TASK_STATES,
  PROBE_STATUSES,
  TASK_STATES,
  TERMINAL_TASK_STATES,
  BATCH_NOTIFICATION_STATUSES,
  PAGE_ONLY_ERROR_CODES,
  PUBLIC_ERRORS,
  RIGHTS_STATUSES,
  providerCapabilitiesForTask
} = require("./content-engine-schema.cjs");
const {
  batchOutcome,
  diagnosticCode,
  opaqueId,
  publicAsset,
  publicAutoMixPlanV2,
  publicError,
  publicExportPackage,
  publicFinished,
  publicMixCandidate,
  publicMixProject,
  publicMusicCatalogTrack,
  publicProduction,
  publicProductionSummary,
  publicQueueItem,
  publicStatus,
  publicTask,
  rawDiagnosticCode,
  resolvedAbsolutePath,
  safePublicText,
  safeText,
  safeVideoFilename,
  stripPrivateValue
} = require("./content-engine-public.cjs");
const {
  assertKeys,
  invalid,
  validateId,
  validateLimit,
  validatePayload,
  validateProbeLimit,
  validateTitle,
  validateVoicePersonaId
} = require("./content-engine-validators.cjs");
const { registerContentEngineSettingsIpc } = require("./content-engine-settings-ipc.cjs");
const { registerContentEngineAutoMixIpc } = require("./content-engine-automix-ipc.cjs");
const { registerContentEngineMixIpc } = require("./content-engine-mix-ipc.cjs");

function registerContentEngineIpc(options = {}) {
  const electron = options.electron || require("electron");
  const ipcMain = options.ipcMain || electron.ipcMain;
  const dialog = options.dialog || electron.dialog;
  const shell = options.shell || electron.shell;
  const app = options.app || electron.app;
  const controller = options.controller;
  const bailianKeyStore = options.bailianKeyStore;
  const consumedAutoMixClickTokens = new Set();
  const observedTaskStates = new Map();
  const sessionTaskIds = new Set();
  const observedOperationFailures = new Map();
  const shownNotifications = new Set();
  const diagnosticLogger = options.diagnosticLogger || diagnostics();
  const requestedDiagnosticSessionStartedAt = Number(options.diagnosticSessionStartedAt);
  const diagnosticSessionStartedAt = Number.isFinite(requestedDiagnosticSessionStartedAt)
    ? requestedDiagnosticSessionStartedAt
    : Date.now();
  const getMainWindow = typeof options.getMainWindow === "function"
    ? options.getMainWindow
    : () => null;
  const notificationFactory = typeof options.notificationFactory === "function"
    ? options.notificationFactory
    : typeof electron.Notification === "function"
      ? (details) => new electron.Notification(details)
      : null;

  function focusMainWindow() {
    const window = getMainWindow();
    if (!window || window.isDestroyed()) return;
    try {
      if (typeof window.isMinimized === "function" && window.isMinimized()
          && typeof window.restore === "function") window.restore();
      if (typeof window.show === "function") window.show();
      if (typeof window.focus === "function") window.focus();
    } catch {
      // Window teardown races must not affect the content engine.
    }
  }

  function showOperationalNotification(title, body, dedupeKey) {
    const key = safeText(dedupeKey, 240);
    if (!notificationFactory || !key || shownNotifications.has(key)) return;
    try {
      if (typeof electron.Notification?.isSupported === "function"
          && !electron.Notification.isSupported()) return;
      const notification = notificationFactory({
        title: safePublicText(title, 80) || "内容制作提醒",
        body: safePublicText(body, 240) || "内容制作需要处理，请打开应用查看详情。"
      });
      if (!notification || typeof notification.show !== "function") return;
      shownNotifications.add(key);
      while (shownNotifications.size > 500) {
        shownNotifications.delete(shownNotifications.values().next().value);
      }
      if (typeof notification.on === "function") notification.on("click", focusMainWindow);
      notification.show();
    } catch {
      // Notifications are an auxiliary surface; IPC results remain authoritative.
    }
  }

  function notifyTaskFailure(item, taskId, errorCode) {
    const detail = safePublicText(item?.errorMessage, 180);
    const code = safeText(errorCode, 64);
    showOperationalNotification(
      "内容制作需要处理",
      detail || (code ? `任务已失败（${code}），请打开应用查看详情。` : "任务已失败，请打开应用查看详情。"),
      `task-failed:${taskId}`
    );
  }

  const reportedBatchOutcomes = new Set();
  function reportBatchOutcome(batch) {
    const outcome = batchOutcome(batch, sessionTaskIds, reportedBatchOutcomes);
    if (outcome) diagnosticLogger.event("content_engine", "batch_completed", outcome.details, outcome.options);
  }

  function notifyBatchResult(batch) {
    try { reportBatchOutcome(batch); } catch { /* Diagnostics never change the result shown. */ }
    const status = safeText(batch?.status, 64);
    const batchId = safeText(batch?.batch_id || batch?.batchId, 160);
    if (!batchId || !sessionTaskIds.has(batch.task_id) || !BATCH_NOTIFICATION_STATUSES.has(status)) return;
    const completed = Number.isSafeInteger(batch?.completed_count)
      ? Math.max(0, batch.completed_count)
      : null;
    const target = Number.isSafeInteger(batch?.target_count) && batch.target_count > 0
      ? batch.target_count
      : null;
    const progress = completed !== null && target !== null ? `已完成 ${completed} / ${target} 条。` : "";
    const message = status === "completed_with_errors"
      ? `批量创作已部分完成。${progress}仍有作品未完成，请打开应用查看详情。`
      : status === "insufficient_materials"
        ? "批量创作暂未得到足够的合格作品，请打开应用补充或调整素材。"
        : status === "outcome_unknown"
          ? "批量创作调用结果待核对，请打开应用查看服务记录；不会自动重复提交。"
          : `批量创作${status === "failed" ? "失败" : "需要处理"}。${progress}请打开应用查看详情。`;
    showOperationalNotification("批量创作提醒", message, `batch:${batchId}:${batch.task_id}:${status}`);
  }

  function shouldNotifyOperationError(code, operationName) {
    // Background reads and automatic draft saves (including the workbench
    // restoring its cached draft on open) report their error to the page. Only
    // work the user started, or an actual task failure, should interrupt the
    // desktop. An unregistered code only reaches the user as the generic
    // CONTENT_ENGINE_FAILED text, and validation the user can fix on the page is
    // not a desktop-level event either.
    if (!Object.hasOwn(PUBLIC_ERRORS, code)
        || PAGE_ONLY_ERROR_CODES.has(code)
        || code === "CONTENT_ENGINE_RUNTIME_UNAVAILABLE"
        || /^(list-|get-)/u.test(operationName)
        || /(?:^|-)status$/u.test(operationName)
        || ["batch-save", "batch-get", "batch-list", "batch-collections",
          "production-summary", "provider-usage", "generated-media-url"].includes(operationName)) return false;
    return code.startsWith("cloud_")
      || code.startsWith("volcengine_")
      || code.startsWith("auto_mix_voice_")
      || code.startsWith("auto_mix_music_")
      || code.startsWith("provider_")
      || code.startsWith("CONTENT_ENGINE_");
  }

  async function observeReturnedResult(data, operationName) {
    if (data && typeof data === "object") {
      if (['batch-scripts', 'batch-confirm', 'batch-samples', 'batch-continue', 'batch-recommend'].includes(operationName) && data.task_id) {
        sessionTaskIds.add(data.task_id);
      }
      notifyBatchResult(data);
      if (operationName.startsWith("batch-") && data.batch_id
          && !data.status && typeof controller?.getNarratedBatch === "function") {
        try {
          notifyBatchResult(publicBatch(await controller.getNarratedBatch(data.batch_id)));
        } catch {
          // The action result remains usable even when a notification-only refresh races teardown.
        }
      }
    }
  }

  function requireTrustedAutoMixClick(event, clickToken, operation) {
    const token = String(clickToken || "");
    const expectedPrefix = `${operation}:`;
    const uuid = token.startsWith(expectedPrefix)
      ? token.slice(expectedPrefix.length)
      : "";
    const window = getMainWindow();
    if (
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(uuid)
      || consumedAutoMixClickTokens.has(token)
      || !window
      || window.isDestroyed()
      || event?.sender !== window.webContents
      || !window.isFocused()
    ) {
      invalid("trusted_user_click_required");
    }
    consumedAutoMixClickTokens.add(token);
    while (consumedAutoMixClickTokens.size > 200) {
      consumedAutoMixClickTokens.delete(consumedAutoMixClickTokens.values().next().value);
    }
  }

  function rememberReturnedTask(data) {
    if (!data || typeof data !== "object" || !data.taskId) return;
    const taskId = opaqueId(data.taskId, "task");
    if (!taskId) return;
    sessionTaskIds.delete(taskId);
    sessionTaskIds.add(taskId);
    if (sessionTaskIds.size > MAX_DIAGNOSTIC_TASK_STATES) {
      sessionTaskIds.delete(sessionTaskIds.values().next().value);
    }
    if (TASK_STATES.has(data.status)) {
      observeTask(data, {
        rawStatus: data.status,
        belongsToCurrentSession: true,
        trustedCurrent: true
      });
    }
  }

  function rememberTaskState(taskId, status, updatedAtValue, { trustedCurrent = false } = {}) {
    const previous = observedTaskStates.get(taskId);
    const previousUpdatedAtMs = previous?.updatedAtMs ?? null;
    const parsedUpdatedAt = Date.parse(updatedAtValue || "");
    const updatedAtMs = Number.isFinite(parsedUpdatedAt) ? parsedUpdatedAt : null;
    const needsConflictConfirmation = !trustedCurrent
      && previous?.trustedCurrent === true
      && previous.status !== status
      && !TERMINAL_TASK_STATES.has(previous.status)
      && previousUpdatedAtMs === null;
    const pendingConflict = previous?.pendingConflict;
    const confirmsPendingConflict = needsConflictConfirmation
      && pendingConflict?.status === status
      && (
        pendingConflict.updatedAtMs === null
        || updatedAtMs === null
        || updatedAtMs >= pendingConflict.updatedAtMs
      );
    if (needsConflictConfirmation && !confirmsPendingConflict) {
      observedTaskStates.delete(taskId);
      observedTaskStates.set(taskId, {
        ...previous,
        pendingConflict: { status, updatedAtMs }
      });
      if (observedTaskStates.size > MAX_DIAGNOSTIC_TASK_STATES) {
        observedTaskStates.delete(observedTaskStates.keys().next().value);
      }
      return { ignored: true, previousStatus: previous.status };
    }
    const isOlderObservation = !trustedCurrent
      && previous
      && previousUpdatedAtMs !== null
      && updatedAtMs !== null
      && updatedAtMs < previousUpdatedAtMs;
    const isUnorderedTerminalConflict = !trustedCurrent
      && previous
      && TERMINAL_TASK_STATES.has(previous.status)
      && previous.status !== status
      && previousUpdatedAtMs !== null
      && (updatedAtMs === null || updatedAtMs === previousUpdatedAtMs);
    const isStaleAgainstTrustedCurrent = !trustedCurrent
      && previous?.trustedCurrent === true
      && previous.status !== status
      && (
        (previousUpdatedAtMs === null && TERMINAL_TASK_STATES.has(previous.status))
        || (
          previousUpdatedAtMs !== null
          && (updatedAtMs === null || updatedAtMs <= previousUpdatedAtMs)
        )
      );
    if (isOlderObservation || isUnorderedTerminalConflict || isStaleAgainstTrustedCurrent) {
      return { ignored: true, previousStatus: previous.status };
    }
    const effectiveUpdatedAtMs = previousUpdatedAtMs !== null
      && (updatedAtMs === null || (trustedCurrent && updatedAtMs < previousUpdatedAtMs))
      ? previousUpdatedAtMs
      : updatedAtMs;
    const remainsTrustedCurrent = previous?.trustedCurrent === true
      && previous.status === status;
    observedTaskStates.delete(taskId);
    observedTaskStates.set(taskId, {
      status,
      updatedAtMs: effectiveUpdatedAtMs,
      trustedCurrent: trustedCurrent || remainsTrustedCurrent
    });
    if (observedTaskStates.size > MAX_DIAGNOSTIC_TASK_STATES) {
      observedTaskStates.delete(observedTaskStates.keys().next().value);
    }
    if (TERMINAL_TASK_STATES.has(status)) {
      sessionTaskIds.delete(taskId);
    }
    return { ignored: false, previousStatus: previous?.status };
  }

  function observeTask(item, options = {}) {
    const rawStatus = String(options.rawStatus || item?.status || "");
    if (!TASK_STATES.has(rawStatus)) return;
    const taskId = opaqueId(item?.taskId, "task");
    if (!taskId) return;
    const belongsToCurrentSession = options.belongsToCurrentSession === true
      || sessionTaskIds.has(taskId);
    const observation = rememberTaskState(taskId, rawStatus, item?.updatedAt, {
      trustedCurrent: options.trustedCurrent === true
    });
    if (observation.ignored) return;
    const previousStatus = observation.previousStatus;
    if (previousStatus === "failed" && rawStatus !== "failed") {
      diagnosticLogger.recover?.("content_engine");
    }
    // Successes per version, next to the failures in the capsules: a new
    // version that makes a kind of production fail more shows up by number. A
    // narrated batch task completes even when its items failed; batches report
    // their own outcome below.
    if (rawStatus === "completed" && previousStatus !== "completed" && item?.taskType !== "narrated_batch_v1"
        && (previousStatus !== undefined || belongsToCurrentSession)) {
      diagnosticLogger.event("content_engine", "task_completed", { task_kind: safeText(item?.taskType, 64) || "unknown" },
        { level: "info", trace: true, code: "ok" });
    }
    if (rawStatus !== "failed" || previousStatus === "failed") return;
    const updatedAt = Date.parse(item?.updatedAt || "");
    const failedDuringCurrentSession = Number.isFinite(updatedAt)
      && updatedAt >= diagnosticSessionStartedAt;
    if (
      previousStatus === undefined
      && !failedDuringCurrentSession
      && !belongsToCurrentSession
    ) return;
    const errorCode = diagnosticCode(item?.errorCode);
    // Same rule as a failed IPC call: an unregistered code stays locatable.
    const rawCode = errorCode === "unknown_error" ? rawDiagnosticCode(item?.errorCode) : null;
    diagnosticLogger.event(
      "content_engine",
      "task_terminal",
      {
        task_id: taskId,
        error_code: errorCode,
        ...(rawCode ? { raw_code: rawCode } : {})
      },
      {
        level: "error",
        code: errorCode,
        dedupeKey: taskId
      }
    );
    notifyTaskFailure(item, taskId, errorCode);
  }

  function handle(channel, operation) {
    const operationName = String(channel || "content-engine:operation")
      .replace(/^content-engine:/u, "")
      .replace(/[^a-z0-9_-]/giu, "_");
    ipcMain.handle(channel, async (_event, payload) => {
      try {
        const data = await operation(validatePayload(payload), _event);
        if (observedOperationFailures.delete(operationName)) {
          diagnosticLogger.recover?.("content_engine");
        }
        rememberReturnedTask(data);
        await observeReturnedResult(data, operationName);
        return { ok: true, data };
      } catch (error) {
        const errorCode = diagnosticCode(error?.code);
        if (shouldNotifyOperationError(safeText(error?.code, 64), operationName)) {
          const publicFailure = publicError(error);
          showOperationalNotification(
            "内容制作需要处理",
            publicFailure.error,
            `operation-failed:${operationName}:${errorCode}`
          );
        }
        const rawCode = errorCode === "unknown_error" ? rawDiagnosticCode(error?.code) : null;
        const failureKey = rawCode ? `${errorCode}:${rawCode}` : errorCode;
        if (errorCode === "CONTENT_DIALOG_CANCELLED") {
          if (observedOperationFailures.delete(operationName)) {
            diagnosticLogger.recover?.("content_engine");
          }
        } else if (observedOperationFailures.get(operationName) !== failureKey) {
          observedOperationFailures.set(operationName, failureKey);
          // The logger folds repeats by event and code, and every unknown code is
          // logged as unknown_error, so the raw code has to be part of its key too.
          diagnosticLogger.event(
            "content_engine",
            `${operationName}.failed`,
            { error_code: errorCode, ...(rawCode ? { raw_code: rawCode } : {}) },
            { level: "error", code: errorCode, ...(rawCode ? { dedupeKey: failureKey } : {}) }
          );
        }
        return publicError(error);
      }
    });
  }

  function droppedPaths(value) {
    const refuse = (code) => { throw Object.assign(new Error(code), { code }); };
    if (!Array.isArray(value) || value.length < 1) refuse("dropped_paths_empty");
    if (value.length > 500) refuse("dropped_paths_too_many");
    return [...new Set(value.map((item) => {
      const text = typeof item === "string" ? item : "";
      // Absolute local or network paths only; never device namespaces or control characters.
      if (!text || text.length > 32000 || /[\u0000-\u001f]/u.test(text) || !path.isAbsolute(text) || /^[\\/]{2}[?.][\\/]/u.test(text)) {
        refuse("dropped_paths_invalid");
      }
      return path.normalize(text);
    }))];
  }

  function openDialog(properties, filters, title) {
    const window = getMainWindow();
    const dialogOptions = { title, properties, filters };
    return window && !window.isDestroyed()
      ? dialog.showOpenDialog(window, dialogOptions)
      : dialog.showOpenDialog(dialogOptions);
  }

  handle(CONTENT_ENGINE_CHANNELS.status, async () => {
    const status = controller.status();
    // Content pages wait for readiness before requesting history. Their first
    // status request must start the lazy worker, without retrying a failed run.
    return publicStatus(status.state === "stopped" && status.available && !global.__xiaoxiUpdateHold
      ? await controller.start()
      : status);
  });
  registerNarratedBatchIpc({ handle, controller, validateId, validateVoicePersonaId, assertKeys, invalid, openDialog, requireTrustedAutoMixClick, shell, beforeProviderWork: options.beforeProviderWork });
  handle(CONTENT_ENGINE_CHANNELS.restart, async () => publicStatus(
    await controller.restart()
  ));
  handle(CONTENT_ENGINE_CHANNELS.listAssets, async (payload) => {
    const result = await controller.listAssets({
      includeArchived: payload.includeArchived === true,
      limit: validateLimit(payload.limit)
    });
    return { items: (result?.items || []).map(publicAsset) };
  });
  handle(CONTENT_ENGINE_CHANNELS.chooseFiles, async () => {
    const selection = await openDialog(
      ["openFile", "multiSelections"],
      undefined,
      "选择需要登记的素材"
    );
    if (selection.canceled || selection.filePaths.length === 0) {
      throw Object.assign(new Error("dialog cancelled"), {
        code: "CONTENT_DIALOG_CANCELLED"
      });
    }
    const result = await controller.importFiles(selection.filePaths);
    return {
      cancelled: false,
      items: (result?.items || []).map(publicAsset),
      createdAssets: Number(result?.created_assets || 0),
      createdLocations: Number(result?.created_locations || 0),
      skippedCount: Number(result?.skipped_count || 0),
      skipped: Array.isArray(result?.skipped)
        ? result.skipped.slice(0, 500).map((item) => ({
          index: Number.isInteger(item?.index) ? item.index : -1,
          reason: safeText(item?.reason, 64)
        }))
        : []
    };
  });
  handle(CONTENT_ENGINE_CHANNELS.chooseFolder, async (payload) => {
    const selection = await openDialog(
      ["openDirectory"],
      undefined,
      "选择需要登记的素材文件夹"
    );
    if (selection.canceled || selection.filePaths.length === 0) {
      throw Object.assign(new Error("dialog cancelled"), {
        code: "CONTENT_DIALOG_CANCELLED"
      });
    }
    const result = await controller.importFolder(
      selection.filePaths[0],
      payload.recursive !== false
    );
    return {
      cancelled: false,
      items: (result?.items || []).map(publicAsset),
      createdAssets: Number(result?.created_assets || 0),
      createdLocations: Number(result?.created_locations || 0),
      skippedCount: Number(result?.skipped_count || 0),
      skipped: Array.isArray(result?.skipped)
        ? result.skipped.slice(0, 500).map((item) => ({
          index: Number.isInteger(item?.index) ? item.index : -1,
          reason: safeText(item?.reason, 64)
        }))
        : [],
      taskId: safeText(result?.task_id, 80) || null,
      status: TASK_STATES.has(result?.status) ? result.status : null,
      hasMore: result?.has_more === true,
      processedEntries: Number(result?.processed_entries || 0)
    };
  });
  // Files and folders dragged into the window (user request 2026-11-18). The renderer gets the
  // paths from the preload (webUtils.getPathForFile, Electron 32 has no File.path); the engine
  // still checks every file itself (absolute, a regular file, no links, a supported format).
  handle(CONTENT_ENGINE_CHANNELS.importPaths, async (payload) => {
    const paths = droppedPaths(payload.paths);
    // Checked off the main thread's blocking calls: a dropped file on an offline network drive must
    // not freeze every window while Windows waits for it.
    const stats = await Promise.all(paths.map((value) => fs.promises.stat(value).catch(() => null)));
    const files = [], folders = [];
    stats.forEach((stat, index) => {
      if (stat?.isDirectory()) folders.push(paths[index]);
      else if (stat?.isFile()) files.push(paths[index]);
    });
    if (!files.length && !folders.length) throw Object.assign(new Error("dropped_paths_empty"), { code: "dropped_paths_empty" });
    // What was imported stays imported: a folder that cannot be read is reported as skipped and the
    // rest of the drop still reaches the batch. Skipped entries carry no index (they come from
    // separate imports and could not point back to one dropped item).
    const results = [], failedFolders = [];
    if (files.length) results.push(await controller.importFiles(files));
    for (const folder of folders) {
      try { results.push(await controller.importFolder(folder, true)); } catch (error) {
        // The engine itself stopping is not an unreadable folder: say what really happened.
        if (!files.length && folders.length === 1 || /^CONTENT_ENGINE_/u.test(String(error?.code || ""))) throw error;
        failedFolders.push(folder);
      }
    }
    const skipped = [...results.flatMap((result) => Array.isArray(result?.skipped) ? result.skipped : []),
      ...failedFolders.map(() => ({ reason: "folder_unreadable" }))];
    return {
      cancelled: false,
      items: results.flatMap((result) => result?.items || []).map(publicAsset),
      createdAssets: results.reduce((sum, result) => sum + Number(result?.created_assets || 0), 0),
      createdLocations: results.reduce((sum, result) => sum + Number(result?.created_locations || 0), 0),
      skippedCount: results.reduce((sum, result) => sum + Number(result?.skipped_count || 0), 0) + failedFolders.length,
      unreadableFolders: failedFolders.length,
      skipped: skipped.slice(0, 500).map((item) => ({
        index: -1,
        reason: safeText(item?.reason, 64)
      })),
      hasMore: results.some((result) => result?.has_more === true)
    };
  });
  handle(CONTENT_ENGINE_CHANNELS.probeAsset, async (payload) => publicAsset(
    await controller.probeAsset(validateId(payload.assetId, "asset"))
  ));
  handle(CONTENT_ENGINE_CHANNELS.probePending, async (payload) => {
    const result = await controller.probePending(validateProbeLimit(payload.limit));
    return {
      items: (result?.items || []).map(publicAsset),
      processedCount: Number(result?.processed_count || 0),
      remainingCount: Number(result?.remaining_count || 0)
    };
  });
  handle(CONTENT_ENGINE_CHANNELS.updateAssetRights, async (payload) => {
    const assetId = validateId(payload.assetId, "asset");
    const rightsStatus = String(payload.rightsStatus || "");
    if (!RIGHTS_STATUSES.has(rightsStatus)) {
      throw Object.assign(new Error("invalid rights status"), {
        code: "invalid_rights_status"
      });
    }
    return publicAsset(await controller.updateAssetRights(assetId, rightsStatus));
  });
  handle(CONTENT_ENGINE_CHANNELS.archiveAsset, async (payload) => {
    const item = await controller.archiveAsset(
      validateId(payload.assetId, "asset")
    );
    return publicAsset(item);
  });
  handle(CONTENT_ENGINE_CHANNELS.restoreAsset, async (payload) => {
    const item = await controller.restoreAsset(
      validateId(payload.assetId, "asset")
    );
    return publicAsset(item);
  });
  handle(CONTENT_ENGINE_CHANNELS.revealAsset, async (payload) => {
    const assetId = validateId(payload.assetId, "asset");
    const result = await controller.resolveAssetPath(assetId);
    if (result?.asset_id !== assetId) {
      throw Object.assign(new Error("asset resolution mismatch"), {
        code: "CONTENT_ENGINE_RESPONSE_INVALID"
      });
    }
    const trustedPath = resolvedAbsolutePath(result);
    shell.showItemInFolder(trustedPath);
    return { available: true, revealed: true };
  });
  handle(CONTENT_ENGINE_CHANNELS.listTasks, async (payload) => {
    const status = payload.status === undefined || payload.status === null
      ? undefined
      : String(payload.status);
    if (status && !TASK_STATES.has(status)) {
      throw Object.assign(new Error("invalid status"), { code: "invalid_status" });
    }
    const result = await controller.listTasks({
      status,
      limit: validateLimit(payload.limit)
    });
    const rawItems = Array.isArray(result?.items) ? result.items : [];
    const items = rawItems.map(publicTask);
    for (const [index, item] of items.entries()) {
      const rawStatus = String(rawItems[index]?.status || "");
      observeTask(item, { rawStatus });
    }
    return { items };
  });
  handle(CONTENT_ENGINE_CHANNELS.productionSummary, async () => publicProductionSummary(
    await controller.productionSummary()
  ));
  handle(CONTENT_ENGINE_CHANNELS.providerUsage, async (payload) => {
    const taskId = payload.taskId ? validateId(payload.taskId, "task") : undefined;
    const batchId = payload.batchId ? validateId(payload.batchId, "narrated_batch") : undefined;
    if (!taskId && !batchId) throw Object.assign(new Error("invalid id"), { code: "invalid_id" });
    const result = await controller.getProviderUsage({ taskId, batchId, limit: validateLimit(payload.limit, 100) });
    const metrics = ["input_tokens", "output_tokens", "cached_tokens", "total_tokens", "requested_characters", "billed_characters", "requested_audio_ms", "audio_ms", "generated_audio_ms"];
    const fields = ["call_id", "task_id", "task_type", "project_id", "batch_id", "run_id", "session_id", "provider", "kind", "model", "requested_model", "purpose", "operation_id", "started_at", "finished_at", "elapsed_ms", "attempt", "correction_attempt", "client_request_id", "request_id", "log_id", "http_status", "provider_code", "error_origin", "retry_after_seconds", "transport_error", "outcome", "error_code", ...metrics];
    const counters = ["calls", "llm_calls", "tts_calls", "asr_calls", "succeeded_calls", "rejected_calls", "failed_calls", "invalid_response_calls", "outcome_unknown_calls", ...metrics, ...metrics.map((key) => `unknown_${key}_calls`)];
    return {
      items: (Array.isArray(result?.items) ? result.items : []).map((row) => Object.fromEntries(fields.map((key) => [key, row[key] ?? null]))),
      totals: Object.fromEntries(counters.map((key) => [key, Number.isFinite(result?.totals?.[key]) ? result.totals[key] : null])),
      truncated: result?.truncated === true, amount: null, cost_status: "provider_bill_required"
    };
  });
  handle(CONTENT_ENGINE_CHANNELS.getTask, async (payload) => {
    const raw = await controller.getTask(validateId(payload.taskId, "task"));
    const task = publicTask(raw);
    observeTask(task, { rawStatus: String(raw?.status || "") });
    return task;
  });
  handle(CONTENT_ENGINE_CHANNELS.listProductions, async (payload) => {
    const view = payload.view ?? "pending";
    const offset = payload.offset ?? 0;
    const limit = payload.limit ?? 20;
    if (!["pending", "active", "needs_attention", "history", "archived", "all"].includes(view)
      || !Number.isSafeInteger(offset) || offset < 0
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw Object.assign(new Error("invalid production pagination"), { code: "invalid_limit" });
    }
    const result = await controller.listProductions({ view, offset, limit });
    const rawItems = Array.isArray(result?.items) ? result.items : [];
    for (const item of rawItems) {
      const current = Array.isArray(item.steps) ? item.steps.find((step) => step?.task_id === item.task_id) : null;
      if (current && !item.archived) observeTask(publicTask(current), { rawStatus: String(current.status || "") });
    }
    return {
      items: rawItems.map(publicProduction),
      total: Number.isSafeInteger(result?.total) ? result.total : 0,
      offset, limit, hasMore: result?.has_more === true,
      summary: publicProductionSummary(result?.summary)
    };
  });
  for (const [channel, method] of [
    [CONTENT_ENGINE_CHANNELS.pauseTask, "pauseTask"],
    [CONTENT_ENGINE_CHANNELS.cancelTask, "cancelTask"]
  ]) {
    handle(channel, async (payload) => publicTask(
      await controller[method](validateId(payload.taskId, "task"))
    ));
  }
  handle(CONTENT_ENGINE_CHANNELS.resumeTask, async (payload) => {
    const taskId = validateId(payload.taskId, "task");
    const task = await controller.getTask(taskId);
    const requiredCapabilities = providerCapabilitiesForTask(task);
    if (requiredCapabilities.length) await options.beforeProviderWork?.(requiredCapabilities);
    return publicTask(await controller.resumeTask(taskId));
  });
  handle(CONTENT_ENGINE_CHANNELS.listFinished, async (payload) => {
    const result = await controller.listFinished(validateLimit(payload.limit));
    return { items: (result?.items || []).map(publicFinished) };
  });
  handle(CONTENT_ENGINE_CHANNELS.chooseAndRegisterFinished, async (payload) => {
    const selection = await openDialog(
      ["openFile"],
      undefined,
      "选择需要登记的成片"
    );
    if (selection.canceled || selection.filePaths.length === 0) {
      throw Object.assign(new Error("dialog cancelled"), {
        code: "CONTENT_DIALOG_CANCELLED"
      });
    }
    const taskId = payload.taskId
      ? validateId(payload.taskId, "task")
      : undefined;
    const result = await controller.registerFinished(selection.filePaths[0], {
      title: validateTitle(payload.title),
      taskId,
      metadata: {}
    });
    return publicFinished(result);
  });
  handle(CONTENT_ENGINE_CHANNELS.openFinished, async (payload) => {
    const finishedVideoId = validateId(payload.finishedVideoId, "finished");
    const result = await controller.resolveFinishedPath(finishedVideoId);
    if (result?.finished_video_id !== finishedVideoId) {
      throw Object.assign(new Error("finished resolution mismatch"), {
        code: "CONTENT_ENGINE_RESPONSE_INVALID"
      });
    }
    const trustedPath = resolvedAbsolutePath(result);
    const shellError = await shell.openPath(trustedPath);
    if (shellError) {
      throw Object.assign(new Error("open failed"), {
        code: "CONTENT_ENGINE_OPEN_FAILED"
      });
    }
    return { opened: true };
  });
  handle(CONTENT_ENGINE_CHANNELS.revealFinished, async (payload) => {
    const finishedVideoId = validateId(payload.finishedVideoId, "finished");
    const result = await controller.resolveFinishedPath(finishedVideoId);
    if (result?.finished_video_id !== finishedVideoId) {
      throw Object.assign(new Error("finished resolution mismatch"), {
        code: "CONTENT_ENGINE_RESPONSE_INVALID"
      });
    }
    const trustedPath = resolvedAbsolutePath(result);
    shell.showItemInFolder(trustedPath);
    return { available: true, revealed: true };
  });
  handle(CONTENT_ENGINE_CHANNELS.downloadFinished, async (payload) => {
    assertKeys(payload, new Set(["finishedVideoId"]));
    const finishedVideoId = validateId(payload.finishedVideoId, "finished");
    const result = await controller.resolveFinishedPath(finishedVideoId);
    if (result?.finished_video_id !== finishedVideoId) {
      invalid("CONTENT_ENGINE_RESPONSE_INVALID");
    }
    const trustedPath = resolvedAbsolutePath(result);
    return {
      finishedVideoId,
      ...(await saveVideoToChosenLocation(trustedPath))
    };
  });
  handle(CONTENT_ENGINE_CHANNELS.deleteFinished, async (payload) => {
    assertKeys(payload, new Set(["finishedVideoId"]));
    const finishedVideoId = validateId(payload.finishedVideoId, "finished");
    const result = await controller.deleteFinished(finishedVideoId);
    return {
      deleted: true,
      finishedVideoId,
      diskDeleted: Boolean(result?.disk_deleted)
    };
  });
  registerContentEngineSettingsIpc({ handle, controller, options, openDialog, bailianKeyStore });
  registerContentEngineAutoMixIpc({ handle, controller, options, shell, openDialog, requireTrustedAutoMixClick, saveVideoToChosenLocation });
  registerContentEngineMixIpc({ handle, controller, shell });

  async function saveVideoToChosenLocation(trustedPath, variant = "video") {
    const image = variant === "thumbnail";
    const extension = image ? path.extname(trustedPath).toLowerCase() : ".mp4";
    if (image && ![".jpg", ".jpeg", ".png", ".webp"].includes(extension)) invalid("CONTENT_ENGINE_RESPONSE_INVALID");
    const filename = image ? `视频封面${extension}` : safeVideoFilename(path.basename(trustedPath));
    const defaultPath = path.join(optionalExportPath(app, "downloads"), filename);
    const selected = await saveDialog(
      defaultPath,
      [{ name: image ? "封面图片" : "MP4 视频", extensions: [extension.slice(1)] }],
      image ? "保存封面" : "保存成片"
    );
    if (selected?.canceled || !selected?.filePath) {
      return { canceled: true };
    }
    let destination = String(selected.filePath);
    if (!path.isAbsolute(destination)) invalid("CONTENT_ENGINE_DOWNLOAD_PATH_INVALID");
    if (!destination.toLowerCase().endsWith(extension)) destination += extension;
    if (path.resolve(destination).toLowerCase() === trustedPath.toLowerCase()) {
      invalid("CONTENT_ENGINE_DOWNLOAD_SOURCE");
    }
    try {
      await fs.promises.copyFile(trustedPath, destination);
    } catch {
      invalid("CONTENT_ENGINE_DOWNLOAD_FAILED");
    }
    return { canceled: false, filename: path.basename(destination) };
  }

  function saveDialog(defaultPath, filters, title) {
    const window = getMainWindow();
    const dialogOptions = {
      title,
      defaultPath,
      properties: ["showOverwriteConfirmation"],
      filters
    };
    return window && !window.isDestroyed()
      ? dialog.showSaveDialog(window, dialogOptions)
      : dialog.showSaveDialog(dialogOptions);
  }

  const unsubscribe = controller.onUpdate((status) => {
    const window = getMainWindow();
    if (!window || window.isDestroyed()) return;
    try {
      window.webContents.send(
        CONTENT_ENGINE_CHANNELS.update,
        publicStatus(status)
      );
    } catch {
      // Window teardown races must not affect the worker.
    }
  });

  return {
    dispose() {
      if (typeof unsubscribe === "function") unsubscribe();
    }
  };
}

module.exports = {
  batchOutcome,
  CONTENT_ENGINE_CHANNELS,
  publicAsset,
  publicError,
  publicFinished,
  publicMixCandidate,
  publicMixProject,
  publicAutoMixPlanV2,
  publicMusicCatalogTrack,
  publicExportPackage,
  publicQueueItem,
  publicStatus,
  publicTask,
  registerContentEngineIpc,
  resolvedAbsolutePath,
  stripPrivateValue
};
