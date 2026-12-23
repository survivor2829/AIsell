const fs = require("node:fs");
const path = require("node:path");
const { foregroundPauseText, blockerName } = require("../shared/wechat-foreground.cjs");
const { beginWechatAction } = require("./wechat-action-observer.cjs");
const { randomUUID } = require("node:crypto");
const { writeJsonAtomic } = require("./atomic-file.cjs");
const { WECHAT_RESPONSE_PAUSES } = require("../shared/wechat-preparation.cjs");
const { classifyWechatFailureReason, normalizeFailureReasonCode } = require("../shared/wechat-failure-policy.cjs");
const { createClassificationQualityLedger, THRESHOLD: UNKNOWN_REASON_TASK_THRESHOLD } = require("./classification-quality-ledger.cjs");

const { WORKFLOW_TASK_TRANSITIONS, assertTransition } = require("../shared/wechat-module-state.cjs");

function setWorkflowTaskStatus(task, nextStatus) {
  if (!task) return nextStatus;
  task.status = assertTransition(WORKFLOW_TASK_TRANSITIONS, task.status || "pending", nextStatus, "workflow_task");
  return task.status;
}

const TASK_TYPES = new Set(["touch", "publish", "interact"]);
const TITLES = { touch: "精准触达", publish: "发布朋友圈", interact: "朋友圈互动" };
const WORKFLOW_REASON_CODES = Object.freeze({
  touchTaskPayloadIncomplete: "touch_task_payload_incomplete",
  momentsNoNewPosts: "moments_no_new_posts",
  momentsWorkflowConfigInvalid: "moments_workflow_config_invalid",
  workflowOccurrenceDateInvalid: "workflow_occurrence_date_invalid",
  workflowExecutorUnavailable: "workflow_executor_unavailable",
  touchDraftGenerationFailed: "touch_draft_generation_failed"
});

// Finite classifications keep diagnostic reasons readable without recording customer text.
function workflowFailureReason(failure, fallback = "workflow_exception") {
  const code = String(failure?.code || "");
  if (/^[a-z][a-z0-9_]{1,79}$/u.test(code)) return code;
  const message = String(failure?.message || failure || "");
  // Executors return finite machine-readable reasons for pre-action blocks.
  // Keep those reasons through the workflow boundary instead of replacing them
  // with a generic task_needs_attention event.
  if (/^[a-z][a-z0-9_]{1,79}$/u.test(message)) return message;
  if (/唯一|重名/.test(message)) return "contact_identity_ambiguous";
  if (/专家规则|业务知识|AI专家/.test(message)) return "ai_expert_not_ready";
  if (/账号不一致|账号已变化/.test(message)) return "account_mismatch";
  if (/联系人正在同步/.test(message)) return "contact_sync_running";
  if (/没有待执行任务/.test(message)) return "no_pending_work";
  if (/执行器/.test(message)) return "executor_unavailable";
  if (/任务资料缺失/.test(message)) return "task_payload_missing";
  if (/返回结果无法确认/.test(message)) return "invalid_task_result";
  if (/计划资料|计划数据/.test(message)) return "workflow_data_invalid";
  if (/程序正在退出/.test(message)) return "application_disposing";
  return fallback;
}

// Shown while automatic reply waits for an unfinished touch (touch first, user 2026-11-14).
const TOUCH_FIRST_STATUS = "触达完成后再开始自动回复";

function localDate(value) {
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

// Every completed run of a task, so a daily task's history adds up instead of keeping only its
// latest day (user 2026-10-29: 每天重复也要记录). One entry per occurrence: finishing the same
// occurrence again (e.g. after re-queuing skipped contacts) updates it rather than counting twice.
const RUN_HISTORY_LIMIT = 120;
// One rule for "can be retried in bulk", used by 全部重试 and by the touch-first hold on reply.
const bulkRetryable = (row) => (row?.bulk_retryable ?? row?.retryable) === true;
// Executors keep their detailed results in the owning module.
function workflowProgressSummary(progress) {
  const summary = {};
  if (progress?.pendingComment === true) summary.pendingComment = true;
  for (const field of ["done", "total", "verifiedSent", "protectedParts", "liked", "alreadyLiked", "commented", "skipped", "scanned", "scrolled", "polishFallback"]) {
    if (Number.isSafeInteger(progress?.[field]) && progress[field] >= 0) summary[field] = progress[field];
  }
  if (progress?.verifiedDays && typeof progress.verifiedDays === "object") {
    summary.verifiedDays = Object.fromEntries(Object.entries(progress.verifiedDays).filter(([day, count]) =>
      /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isSafeInteger(count) && count > 0));
  }
  return summary;
}

function recordRun(task) {
  const occurrence = String(task.occurrenceDate || localDate(task.completedAt));
  const run = { occurrence, completedAt: task.completedAt, done: Number(task.progress?.done) || 0, total: Number(task.progress?.total) || 0 };
  if (Number.isSafeInteger(task.progress?.verifiedSent)) {
    run.verifiedSent = task.progress.verifiedSent;
    run.verifiedDays = task.progress.verifiedDays;
  }
  const runs = Array.isArray(task.runs) ? task.runs.filter((entry) => entry.occurrence !== occurrence) : [];
  task.runs = [...runs, run].slice(-RUN_HISTORY_LIMIT);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw new Error("计划资料无法读取，请保留数据并查看日志诊断。", { cause: error });
  }
}

// Customers run WeChat tasks unattended. A failure skips that task and the queue goes on; only
// these mean nothing more can safely run on this computer until WeChat is back to the planned account.
const RUN_STOP_REASONS = new Set(["workflow_account_changed", "account_mismatch", "wechat_account_changed",
  "wechat_account_identity_missing", "wechat_login_required", "application_disposing"]);
const REPLY_ERROR_RETRY_MS = [30_000, 120_000, 300_000];

function createWechatWorkflowController(options) {
  const now = options.now || (() => new Date());
  const executors = options.executors || {};
  const stateFile = path.join(options.rootDir, "wechat_workflow", "state.json");
  const recipientsFile = path.join(options.autoReplyDir, "workflow-recipients.json");
  const savedErrors = new Map();
  const directories = { touch: options.activeTouchDir, publish: options.momentsDir, interact: options.momentsDir };
  const buildIdentity = {
    buildVersion: String(options.appVersion || "unknown"),
    buildId: String(options.buildId || "unknown"),
    buildCommit: String(options.buildCommit || "unknown")
  };
  const buildKey = [buildIdentity.buildVersion, buildIdentity.buildId, buildIdentity.buildCommit].join("|");
  const qualityLedger = createClassificationQualityLedger({ rootDir: options.rootDir, ...buildIdentity, now });
  let store = { version: 1, tasks: [] };
  let recipients = { version: 1, accounts: {} };
  let enabled = false;
  let phase = "paused";
  let currentTaskId = null;
  let currentExecution = null;
  let lastTaskId = null;
  let error = "";
  // Why the run is paused and can simply be continued (user 2026-12-23): 小玺 then offers 继续 instead of
  // showing trouble. "user": the customer is using the computer; "window": another window covers WeChat;
  // "space": double space; "manual": 先暂停. Null for every other pause.
  let pauseNotice = null;
  const PAUSE_KINDS = { user_active: "user", wechat_foreground_obstructed: "window", space_bar: "space", user: "manual", view_progress: "manual" };
  // Covered for so long that the touch itself stopped on this contact: continuing puts it back first. Only a
  // stop seen in this session counts, so an old task never offers itself (or its keys) after a restart.
  let coveredTaskId = null;
  function currentPauseNotice(tasks) {
    if (enabled || phase === "pausing") return null;
    if (pauseNotice) return phase === "paused" && (tasks.some((task) => task.status === "pending" && !task.accountMismatch)
      // Paused for the customer during the last contact: automatic reply was still to come.
      || (pauseNotice.kind === "user" && store.replyEnabled === true && accountRecipients().length > 0 && !touchUnfinished()))
      ? pauseNotice : null;
    // Only while it is the last thing that happened: a later task or a stop with its own reason speaks for itself.
    const stopped = coveredTaskId && coveredTaskId === lastTaskId && phase !== "needs_attention" && tasks.find((task) => task.id === coveredTaskId);
    return stopped?.status === "needs_attention" && stopped.canRetry
      ? { kind: "window", app: "", at: Date.parse(stopped.attentionAt) || 0, taskId: stopped.id } : null;
  }
  let replyStatus = "尚未启动";
  let replyError = "";
  // Automatic reply recovers on its own after an error: 30 s, then 2 min, then every 5 min.
  let replyErrorAt = 0;
  let replyErrorCount = 0;
  const replyErrorActive = () => Boolean(replyError)
    && new Date(now()).getTime() - replyErrorAt < REPLY_ERROR_RETRY_MS[Math.min(Math.max(replyErrorCount, 1), REPLY_ERROR_RETRY_MS.length) - 1];
  let replyBackoff = false;
  let replyExcludedCount = 0;
  let replyExcludedReasons = {};
  let replyEnrollExcludedCount = 0;
  let replyEnrollAmbiguousCount = 0;
  let lastReplyBackoff = "";
  let lastReplySkippedReason = "";
  let loadError = "";
  let timer = null;
  let inFlight = null;
  let stepAbort = null;
  let pauseGeneration = 0;
  let disposed = false;
  let mutation = Promise.resolve();
  let mutating = false;
  let revision = 0;
  let queueRevision = 0;
  let lastReplyDiagnostic = "";
  let lastTaskStartKey = "";
  let lastTaskResultKey = "";
  let lastQueueTransitionKey = "";
  let replyActivated = false;
  let afterMoments = false;
  let cycleStage = "idle";
  const log = (name, details, metadata) => {
    try { options.logger?.event?.("wechat_workflow", name, details, { ...metadata, trace: true }); }
    catch { /* Diagnostics must not change workflow control or send outcomes. */ }
  };
  const beginLog = (name, details, metadata) => {
    try {
      const operation = options.logger?.begin?.("wechat_workflow", name, details, metadata);
      return {
        traceId: operation?.traceId,
        end: (...args) => { try { operation?.end?.(...args); } catch {} },
        fail: (...args) => { try { operation?.fail?.(...args); } catch {} }
      };
    } catch { return null; }
  };
  // A status read asks for the account once per task; it is read once per status instead (main.cjs reads a file).
  let statusAccount = null;
  const getAccount = () => statusAccount ?? String(options.getAccount?.() || "");
  const emit = () => { revision += 1; options.onUpdate?.(status()); };

  try {
    store = readJson(stateFile, store);
    recipients = readJson(recipientsFile, recipients);
    if (store.version !== 1 || !Array.isArray(store.tasks) || recipients.version !== 1 || !recipients.accounts) {
      throw new Error("计划数据版本无法识别，请保留数据并查看日志诊断。");
    }
    const original = JSON.stringify(store);
    for (const task of store.tasks) {
      if (!TASK_TYPES.has(task.type) || !/^[a-f0-9-]{36}$/.test(task.id)) throw new Error("计划数据格式异常，请查看日志诊断。");
      if (task.hasError && !task.error) {
        task.error = readJson(errorFile(task), null)?.message || "任务需要处理，请查看任务详情。";
        savedErrors.set(task.id, task.error);
      }
      if (task.progress) task.progress = workflowProgressSummary(task.progress);
      if (task.type === "touch" && task.progress && task.progress.verifiedSent === undefined
        && (task.startedAt || task.completedAt || task.progress.done > 0)) {
        try {
          const receipt = executors.touch?.receiptProgress?.(task.id);
          const occurrence = task.occurrenceDate || localDate(task.startedAt || task.completedAt);
          if (receipt?.startedAt && [receipt.startedAt, receipt.completedAt].some(at => at && localDate(at) === occurrence)) {
            task.progress.verifiedSent = receipt.verifiedSent;
            task.progress.verifiedDays = receipt.verifiedDays;
            const run = task.runs?.find(entry => entry.occurrence === occurrence && entry.verifiedSent === undefined);
            if (run && receipt.completedAt) {
              run.verifiedSent = receipt.verifiedSent;
              run.verifiedDays = receipt.verifiedDays;
            }
          }
        } catch { /* Leave older runs without readable receipts uncounted. */ }
      }
      if (task.status === "running") setWorkflowTaskStatus(task, task.cancelRequested ? "cancelled" : "pending");
    }
    const clean = persistedStore();
    if (original !== JSON.stringify(clean)) writeJsonAtomic(stateFile, clean);
    replyEnrollExcludedCount = [...store.tasks].reverse().find((task) => Number.isSafeInteger(task.replyEnrollExcluded))?.replyEnrollExcluded || 0;
    replyEnrollAmbiguousCount = [...store.tasks].reverse().find((task) => Number.isSafeInteger(task.replyEnrollAmbiguous))?.replyEnrollAmbiguous || 0;
    lastTaskId = store.tasks.find((task) => task.id === store.lastTaskId)?.id
      || [...store.tasks].reverse().find((task) => ["completed", "needs_attention"].includes(task.status))?.id || null;
  } catch (failure) {
    loadError = failure.message;
    error = loadError;
  }

  function assertHealthy() { if (loadError) throw new Error(loadError); }
  function errorFile(task) {
    return path.join(directories[task.type], "planned_tasks", task.id + ".error.json");
  }
  function persistedStore() {
    return { ...store, tasks: store.tasks.map(task => {
      const { error, hasError, ...summary } = task;
      if (!error) return summary;
      if (savedErrors.get(task.id) !== error) {
        writeJsonAtomic(errorFile(task), { message: error });
        savedErrors.set(task.id, error);
      }
      return { ...summary, hasError: true };
    }) };
  }
  function persist() { assertHealthy(); queueRevision += 1; store.lastTaskId = lastTaskId; writeJsonAtomic(stateFile, persistedStore()); }
  function qualitySummary() { return qualityLedger.summary(); }
  function recordUnknownReason(task, reasonCode) {
    const reason = normalizeFailureReasonCode(reasonCode || "task_attention_reason_missing");
    const { summary } = qualityLedger.record(task, reason);
    if (task) {
      task.unknownReasonQuality ||= { byBuild: {} };
      task.unknownReasonQuality.byBuild ||= {};
      const bucket = task.unknownReasonQuality.byBuild[buildKey] || { pauseCount: 0, reasonCodes: [], needsReview: false };
      bucket.pauseCount += 1;
      if (!bucket.reasonCodes.includes(reason)) bucket.reasonCodes = [...bucket.reasonCodes, reason].sort();
      bucket.needsReview = bucket.pauseCount >= UNKNOWN_REASON_TASK_THRESHOLD;
      task.unknownReasonQuality.byBuild[buildKey] = bucket;
      for (const key of Object.keys(task.unknownReasonQuality.byBuild).slice(0, -8)) delete task.unknownReasonQuality.byBuild[key];
    }
    log("classification.unknown_reason_paused", {
      task_kind: task?.type || "workflow", task_id: task?.id || null, reason,
      build_version: buildIdentity.buildVersion, build_id: buildIdentity.buildId,
      build_commit: buildIdentity.buildCommit, task_unknown_pause_count: task?.unknownReasonQuality?.byBuild?.[buildKey]?.pauseCount || 0,
      build_unknown_pause_count: summary.unknownPauseCount, build_status: summary.status
    }, { level: "warn", code: "classification_unknown_reason" });
  }
  function canRetry(task) {
    if (task.status !== "needs_attention" || task.accountName !== getAccount()) return false;
    try {
      const payload = task.type === "touch" || task.progress?.pendingComment ? readPayload(task) : undefined;
      return executors[task.type]?.canRetryWorkflowTask?.(task, payload) === true;
    }
    catch { return false; }
  }
  function canResumeCancelled(task) {
    if (task.type !== "touch" || task.status !== "cancelled" || task.accountName !== getAccount()) return false;
    const total = Number(task.progress?.total || 0);
    const done = Number(task.progress?.done || 0);
    if (!(total > done)) return false;
    try {
      if (!executors.touch?.hasStartedWorkflowTask?.(task.id)) return true;
      const payload = readPayload(task);
      return executors.touch?.canRetryWorkflowTask?.(task, payload) === true;
    } catch { return false; }
  }
  function describeUnknown(task) {
    if (task.type !== "touch" || task.status !== "needs_attention" || task.accountName !== getAccount()) return null;
    try { return executors.touch?.describeUnknownWorkflowTask?.(task) || null; }
    catch { return null; }
  }
  function unknownResolution(task) {
    const description = describeUnknown(task);
    return description?.required === true ? description : null;
  }
  // 省电 (2026-11-23): 小玺 asks for the status every 750 ms. Reading every task's files each time
  // kept a core a quarter busy on a PC with a long task history and got worse with use, so what a task's
  // files say is reused until the task record, the account or one of its files changes. While nothing
  // runs, the files are only looked at every few seconds (even a stat per file adds up on Windows).
  const IDLE_RECHECK_MS = 3000;
  const fileStamp = (file) => { try { const stat = fs.statSync(file); return `${stat.ino}:${stat.mtimeMs}:${stat.size}`; } catch { return "-"; } };
  const taskViews = new Map();
  function taskView(task) {
    const stamp = executors[task.type]?.workflowTaskStamp;
    const compute = () => ({ retryable: canRetry(task), resumable: canResumeCancelled(task), description: describeUnknown(task), skipped: skippedTouchState(task) });
    if (!stamp) return compute();
    let record, files;
    try {
      record = [getAccount(), JSON.stringify(task)].join("|");
      const saved = taskViews.get(task.id);
      const time = Date.now();
      // Saving another contact invalidates the idle shortcut, not every historical task.
      // A pause acknowledgement must not wait for fresh disk reads of unchanged summaries.
      if (saved?.record === record && (phase === "pausing"
        || (task.status === "running" && currentTaskId === task.id)
        || (!enabled && !inFlight && saved.queueRevision === queueRevision && time - saved.checkedAt < IDLE_RECHECK_MS))) return saved.view;
      files = [fileStamp(taskPath(task)), stamp(task)].join("|");
      if (saved?.record === record && saved.files === files) {
        saved.checkedAt = time;
        saved.queueRevision = queueRevision;
        return saved.view;
      }
    }
    catch { return compute(); }
    const view = compute();
    taskViews.set(task.id, { record, files, view, queueRevision, checkedAt: Date.now() });
    return view;
  }
  function forgetTaskViews() {
    const ids = new Set(store.tasks.map((task) => task.id));
    for (const id of taskViews.keys()) if (!ids.has(id)) taskViews.delete(id);
  }
  const PAYLOAD_CACHE_MAX = 32;
  const skippedPayloadCache = new Map();
  function readPayloadCached(task) {
    const key = `${task.id}|${fileStamp(taskPath(task))}`;
    if (skippedPayloadCache.has(key)) {
      const cached = skippedPayloadCache.get(key);
      skippedPayloadCache.delete(key);
      skippedPayloadCache.set(key, cached);
      return cached;
    }
    const payload = readPayload(task);
    if (skippedPayloadCache.size >= PAYLOAD_CACHE_MAX) {
      skippedPayloadCache.delete(skippedPayloadCache.keys().next().value);
    }
    skippedPayloadCache.set(key, payload);
    return payload;
  }
  function skippedTouchState(task) {
    if (task.type !== "touch" || !executors.touch?.describeSkippedWorkflowTask) return null;
    // The payload names who was skipped from the start as blocked or deleted earlier.
    let payload;
    try { payload = readPayloadCached(task); } catch { payload = undefined; }
    try { return executors.touch.describeSkippedWorkflowTask({ ...task, ...(payload ? { payload } : {}) }); }
    catch { return null; }
  }

  function applyUnknownResolution(task, outcome) {
    const done = Number(outcome?.progress?.done);
    const total = Number(outcome?.progress?.total);
    if (!outcome || !["sent", "not_sent", "skip"].includes(outcome.resolution)
      || !/^[a-f0-9-]{36}$/u.test(String(outcome.resolutionId || ""))
      || typeof outcome.completed !== "boolean" || !Number.isInteger(done) || !Number.isInteger(total)
      || done < 0 || total < done) {
      throw new Error("发送结果处理失败，请保留数据并查看日志。");
    }
    task.progress = { ...task.progress, ...workflowProgressSummary(outcome.progress), done, total };
    task.error = "";
    setWorkflowTaskStatus(task, outcome.completed ? "completed" : "pending");
    if (outcome.completed) {
      if (task.type === "touch") task.skipsHoldReply = true;
      task.completedAt = String(outcome.resolvedAt || new Date(now()).toISOString());
      task.lastCompletedDate = localDate(task.completedAt);
      recordRun(task);
    } else delete task.completedAt;
    delete task.attentionAt;
    delete task.notBefore;
    delete task.waitingReason;
    return {
      resolution: outcome.resolution,
      resolution_id: outcome.resolutionId,
      part_kind: String(outcome.partKind || "text"),
      part_index: Number.isInteger(outcome.partIndex) ? outcome.partIndex : null,
      done, total,
      identity_rotated: outcome.identityRotated === true
    };
  }

  function acknowledgeUnknownResolution(task, resolutionId) {
    try { executors.touch?.acknowledgeUnknownWorkflowResolution?.(task, resolutionId); }
    catch (failure) {
      log("touch.unknown_resolution_ack_failed", { resolution_id: resolutionId, reason: workflowFailureReason(failure) }, { level: "warn", code: "manual_resolution_ack_failed" });
    }
  }

  function reconcileUnknownResolutions() {
    const reconciled = [];
    for (const task of store.tasks) {
      if (task.type !== "touch" || task.status !== "needs_attention" || task.accountName !== getAccount()) continue;
      const { description } = taskView(task);
      if (!description?.reconciliation) continue;
      const diagnostic = applyUnknownResolution(task, description.reconciliation);
      reconciled.push({ task, diagnostic });
    }
    if (!reconciled.length) return;
    enabled = false;
    phase = "paused";
    error = "";
    persist();
    revision += 1;
    for (const { task, diagnostic } of reconciled) {
      acknowledgeUnknownResolution(task, diagnostic.resolution_id);
      log("touch.unknown_resolved", { ...diagnostic, reconciled: true }, { level: "info", code: "manual_resolution_reconciled" });
    }
  }
  function taskPath(task) { return path.join(directories[task.type], "planned_tasks", `${task.id}.json`); }
  function readPayload(task) {
    const file = taskPath(task);
    const reasonCode = task.type === "touch"
      ? WORKFLOW_REASON_CODES.touchTaskPayloadIncomplete
      : WORKFLOW_REASON_CODES.momentsWorkflowConfigInvalid;
    let saved;
    try { saved = readJson(file, null); }
    catch (cause) {
      const failure = new Error(`任务资料缺失或损坏：${file}`, { cause });
      failure.code = reasonCode;
      throw failure;
    }
    if (!saved || saved.id !== task.id || !saved.payload) {
      const failure = new Error(`任务资料缺失或损坏：${file}`);
      failure.code = reasonCode;
      throw failure;
    }
    return saved.payload;
  }
  function writePayload(task, payload) { writeJsonAtomic(taskPath(task), { id: task.id, type: task.type, payload }); }
  // Recipients are saved with the names they had when added. When the customer later renames a
  // remark in WeChat, contact sync updates contacts.json; serve people under their current
  // names, or the chat title no longer matches and the person is silently skipped.
  const contactsFile = path.join(options.activeTouchDir, "contacts.json");
  let cachedContacts = { stamp: "", byId: null };
  let cachedRecipients = { account: "", savedRef: null, stamp: "", list: [] };
  function contactsStamp() {
    try {
      const stat = fs.statSync(contactsFile, { bigint: true });
      return `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
    } catch { return "-"; }
  }
  function latestContactsById() {
    const stamp = contactsStamp();
    if (stamp === "-") {
      cachedContacts = { stamp: "-", byId: null };
      return null;
    }
    if (cachedContacts.stamp === stamp && cachedContacts.byId) return cachedContacts.byId;
    try {
      const latest = JSON.parse(fs.readFileSync(contactsFile, "utf8"));
      const byId = new Map((Array.isArray(latest) ? latest : latest?.contacts || []).filter((contact) => contact?.id).map((contact) => [contact.id, contact]));
      cachedContacts = { stamp, byId };
      return byId;
    } catch { return null; }
  }
  function accountRecipients() {
    const account = getAccount();
    const saved = recipients.accounts[account] || [];
    const byId = latestContactsById();
    if (!byId) return saved;
    const stamp = cachedContacts.stamp;
    if (cachedRecipients.account === account && cachedRecipients.savedRef === saved && cachedRecipients.stamp === stamp) {
      return cachedRecipients.list;
    }
    const resolved = saved.map((person) => {
      const current = byId.get(person.id);
      if (!current || (current.wechatAccountId && person.wechatAccountId && current.wechatAccountId !== person.wechatAccountId)) return person;
      return { ...person, name: current.name ?? person.name, remark: current.remark ?? person.remark,
        nickname: current.nickname ?? person.nickname, wechatId: current.wechatId || person.wechatId };
    });
    cachedRecipients = { account, savedRef: saved, stamp, list: resolved };
    return resolved;
  }

  function waitingTask(account = getAccount()) {
    const time = new Date(now()).getTime();
    return store.tasks
      .filter((task) => task.status === "pending"
        && task.waitingReason
        && Number(task.notBefore) > time
        && (!task.accountName || task.accountName === account))
      .sort((left, right) => Number(left.notBefore) - Number(right.notBefore) || left.sequence - right.sequence)[0] || null;
  }

  function status(request) {
    const outer = statusAccount;
    statusAccount = outer ?? getAccount();
    try { return statusNow(request); }
    finally { statusAccount = outer; }
  }
  function statusNow({ reconcile = true } = {}) {
    if (reconcile && phase !== "pausing") reconcileUnknownResolutions();
    const waiting = ["waiting_safety_interval", "waiting_recovery"].includes(phase) ? waitingTask() : null;
    const view = {
      enabled, phase, currentTaskId, currentExecution, lastTaskId, replyEnabled: store.replyEnabled === true,
      waitingTaskId: waiting?.id || null, waitUntil: waiting?.notBefore || null,
      nextTaskId: nextTask()?.id || null, error, replyStatus: replyStatus === TOUCH_FIRST_STATUS && !touchUnfinished() ? "" : replyStatus, replyError, replyBackoff, replyExcludedCount, replyExcludedReasons, replyEnrollExcludedCount, replyEnrollAmbiguousCount, revision,
      classificationQuality: qualitySummary(),
      tasks: (forgetTaskViews(), store.tasks).map((task) => {
        const { retryable, resumable, description, skipped } = taskView(task);
        const resolution = description?.required === true ? description : null;
        return { ...task, canRetry: retryable, ...(resumable ? { canResume: true } : {}), ...(resolution ? { unknownResolution: resolution } : {}),
          ...(skipped || {}),
          accountMismatch: Boolean(task.accountName && task.accountName !== getAccount()) };
      }),
      recipients: accountRecipients().map((contact) => ({ id: contact.id, label: contact.remark || contact.nickname || contact.name || contact.id }))
    };
    return { ...view, pauseNotice: currentPauseNotice(view.tasks) };
  }

  const controlSnapshot = () => ({ enabled, phase, in_flight: Boolean(inFlight) });

  function enroll(task, payload) {
    if (task.type !== "touch" || task.enrolled) return;
    const existing = new Map((recipients.accounts[task.accountName] || []).map((contact) => [contact.id, contact]));
    const screened = options.reply?.screenWorkflowRecipients?.(payload.contacts || []);
    const accepted = screened ? screened.accepted : payload.contacts || [];
    const excluded = screened?.excluded || [];
    for (const contact of accepted) existing.set(contact.id, contact);
    task.replyEnrollExcluded = excluded.length;
    task.replyEnrollAmbiguous = excluded.filter((item) => item.code === "workflow_recipient_ambiguous").length;
    replyEnrollExcludedCount = excluded.length;
    replyEnrollAmbiguousCount = task.replyEnrollAmbiguous;
    if (excluded.length) log("reply.enroll_excluded", { count: excluded.length,
      ambiguous_count: excluded.filter((item) => item.code === "workflow_recipient_ambiguous").length,
      changed_count: excluded.filter((item) => item.code === "workflow_recipient_changed").length,
      account_count: excluded.filter((item) => item.code === "workflow_account_changed").length }, { level: "warn", code: excluded[0].code });
    const next = { ...recipients, accounts: { ...recipients.accounts, [task.accountName]: [...existing.values()] } };
    writeJsonAtomic(recipientsFile, next);
    recipients = next;
    task.enrolled = true;
    persist();
  }

  function schedule(delay = options.pollIntervalMs ?? 2500) {
    if (!enabled || disposed || options.autoSchedule === false) return;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; tick().catch(fail); }, delay);
    timer.unref?.();
  }

  function fail(failure) {
    const reason = workflowFailureReason(failure);
    if (!classifyWechatFailureReason(reason).known) recordUnknownReason(null, reason);
    enabled = false;
    phase = "needs_attention";
    error = failure?.message || "计划执行异常，请查看任务详情。";
    store.workflowFailureReason = reason;
    clearTimeout(timer);
    emit();
    try { persist(); } catch {}
    log("workflow.failed", { stage: cycleStage, reason, error: failure, cause: failure?.cause }, { level: "error", code: reason });
  }

  // Recipients and tasks belong to the account contacts were synced from, but
  // replies and Moments act on whichever account is logged in. Stop only on
  // a definite switch; an unreadable check must not halt the workflow.
  let accountCheckedAt = 0;
  async function liveAccountChanged(force) {
    const accountName = getAccount();
    if (typeof options.verifyLiveAccount !== "function" || !accountName) return false;
    if (!force && Date.now() - accountCheckedAt < 60_000) return false;
    accountCheckedAt = Date.now();
    let result;
    try { result = await options.verifyLiveAccount(accountName); } catch { return false; }
    if (result?.reason !== "wechat_account_changed" || !enabled) return false;
    fail(Object.assign(new Error("检测到微信已切换到其他账号，自动回复和朋友圈已停止。请切回同步联系人时的账号，或重新同步联系人后再启动。"), { code: "wechat_account_changed" }));
    return true;
  }

  function refreshDay(onTaskFailure) {
    const today = localDate(now());
    let changed = false;
    for (const task of store.tasks) {
      if (task.repeat === "daily" && !["cancelled", "needs_attention", "running"].includes(task.status) && task.occurrenceDate !== today) {
        let payload;
        try { payload = readPayload(task); }
        catch (failure) {
          if (typeof onTaskFailure !== "function" || onTaskFailure(task, failure) !== true) throw failure;
          changed = true;
          continue;
        }
        // Yesterday's unfinished run still reached people: keep it in the history before resetting.
        if (task.status !== "completed" && Number(task.progress?.done) > 0) {
          const occurrence = String(task.occurrenceDate || localDate(task.startedAt || now()));
          const runs = Array.isArray(task.runs) ? task.runs.filter((entry) => entry.occurrence !== occurrence) : [];
          task.runs = [...runs, { occurrence, completedAt: task.startedAt || new Date(`${occurrence}T23:59:00`).toISOString(), done: Number(task.progress.done), total: Number(task.progress?.total) || 0, verifiedSent: task.progress?.verifiedSent, verifiedDays: task.progress?.verifiedDays, unfinished: true }].slice(-RUN_HISTORY_LIMIT);
        }
        setWorkflowTaskStatus(task, "pending");
        task.progress = { done: 0, total: payload.maxPosts };
        task.occurrenceDate = today;
        task.error = "";
        delete task.startedAt;
        delete task.completedAt;
        delete task.notBefore;
        delete task.waitingReason;
        changed = true;
      }
      if (task.status === "pending" && task.scheduledAt && localDate(task.scheduledAt) < today && !task.startedAt) {
        // A crash during the first recipient can leave a send checkpoint before
        // the queue sees its first result. Resume that run, even after midnight.
        if (task.type === "touch" && executors.touch?.hasStartedWorkflowTask?.(task.id)) continue;
        setWorkflowTaskStatus(task, "missed");
        task.missedAt = new Date(now()).toISOString();
        task.error = "已错过原定日期，请重新安排时间。";
        changed = true;
      }
    }
    if (changed) persist();
  }

  function reconcilePublishResults() {
    let changed = false;
    for (const task of store.tasks) {
      if (task.type !== "publish" || task.status !== "needs_attention") continue;
      const receipt = executors.publish?.workflowOutcome?.(task.id);
      if (receipt?.status === "completed") {
        setWorkflowTaskStatus(task, "completed");
        task.progress = workflowProgressSummary(receipt.progress);
        task.error = "";
        task.completedAt = new Date(now()).toISOString();
        task.lastCompletedDate = localDate(now());
        recordRun(task);
        changed = true;
      } else if (receipt?.status === "not_published") {
        setWorkflowTaskStatus(task, "cancelled");
        task.error = "已核实未发布，需要时请重新安排。";
        changed = true;
      }
    }
    if (changed) { persist(); emit(); }
  }

  function dueAt(task) {
    if (task.repeat === "daily" && task.startTime) return new Date(`${localDate(now())}T${task.startTime}:00`).getTime();
    return task.scheduledAt ? new Date(task.scheduledAt).getTime() : null;
  }

  function nextTask(account = getAccount()) {
    const time = new Date(now()).getTime();
    // A touch task waiting out its gap between contacts keeps the turn: Moments
    // must not run in that gap (user 2026-11-04: touch all contacts, then
    // Moments). Do not switch surfaces while waiting for a covered send point either.
    const touchInGap = store.tasks.some((task) => task.type === "touch" && task.status === "pending"
      && ["touch_safety_interval", "wechat_send_point_obscured_wait"].includes(task.waitingReason) && Number(task.notBefore) > time
      && (!task.accountName || task.accountName === account));
    if (touchInGap) return undefined;
    return store.tasks.filter((task) => task.status === "pending" && (!task.notBefore || task.notBefore <= time)
      && (!task.accountName || task.accountName === account) && (dueAt(task) === null || dueAt(task) <= time))
      .sort((left, right) => {
        const leftPriority = left.type === "touch" ? 0 : 1;
        const rightPriority = right.type === "touch" ? 0 : 1;
        if (leftPriority !== rightPriority) return leftPriority - rightPriority;
        const a = dueAt(left); const b = dueAt(right);
        if (a !== null && b === null) return -1;
        if (a === null && b !== null) return 1;
        if (a !== null && b !== null && a !== b) return a - b;
        return left.sequence - right.sequence;
      })[0];
  }

  // Touch first, reply after (user, 2026-11-14): while this account still has a touch task that is not
  // finished (waiting, working or stopped for attention), automatic reply does not start. Field: a touch
  // stopped on its first contact and the workflow went straight to replying, which looked like a reply
  // the customer never arranged cutting into the touch.
  // A touch stopped for attention holds reply until it is dealt with, whatever the date (an unknown
  // send result must never be followed by a reply). Only a task left from before this rule (no
  // attentionAt) never holds it, so an update cannot switch off the reception a customer relies on.
  //
  // 2026-11-18 (user): reply starts only after every touch is really done. On another computer a touch
  // that could not reach people "finished" by skipping them and reply started at once. Now these also
  // hold reply for this account: a touch that missed its date (missedAt) and one that finished with
  // people who can still be retried, until the customer retries them or says 「这些人不再重试」
  // (skippedSettledAt). Both only for tasks this code finished or missed (missedAt, skipsHoldReply are
  // written by it), so an update never switches off the reception a customer relies on because of a
  // task an older version left behind, whatever the clock says. A stopped task without an account can be neither retried nor resolved,
  // so it never holds reply. Cancelled and deleted tasks never hold it.
  function touchHoldsReply(task, account) {
    if (task.type !== "touch") return false;
    const mine = task.accountName === account;
    if (["pending", "running"].includes(task.status)) return !task.accountName || mine;
    if (!mine) return false;
    if (task.status === "needs_attention") return Boolean(task.attentionAt);
    if (task.status === "missed") return Boolean(task.missedAt);
    return task.status === "completed" && task.skipsHoldReply === true && !task.skippedSettledAt && retryableSkips(task) > 0;
  }
  function touchUnfinished() {
    if (retryableSkipCache.size > store.tasks.length) {
      const ids = new Set(store.tasks.map((task) => task.id));
      for (const id of retryableSkipCache.keys()) if (!ids.has(id)) retryableSkipCache.delete(id);
    }
    const account = getAccount();
    return store.tasks.some((task) => touchHoldsReply(task, account));
  }
  // Counting the retryable people reads the task's records. It is remembered per task until the task
  // changes, and for at most a minute, since another task can change who is retryable (blocked, deleted).
  const retryableSkipCache = new Map();
  function retryableSkips(task) {
    const key = [Math.floor(now() / 60_000), task.status, task.progress?.done, task.progress?.total, task.completedAt, task.skippedSettledAt].join("|");
    const cached = retryableSkipCache.get(task.id);
    if (cached?.key === key) return cached.count;
    const count = (skippedTouchState(task)?.skipped_records || []).filter(bulkRetryable).length;
    retryableSkipCache.set(task.id, { key, count });
    return count;
  }


  function settleQueue() {
    if (!enabled) { if (phase !== "needs_attention" && phase !== "pausing") phase = "paused"; return; }
    const account = getAccount();
    const pending = store.tasks.filter((task) => task.status === "pending");
    const blocked = store.tasks.filter((task) => ["needs_attention", "missed"].includes(task.status)
      || (task.status === "pending" && task.accountName && task.accountName !== account));
    const available = pending.filter((task) => !task.accountName || task.accountName === account);
    const waiting = waitingTask(account);
    if (waiting && !nextTask(account)) {
      phase = waiting.waitingReason === "touch_safety_interval" ? "waiting_safety_interval" : "waiting_recovery";
      return;
    }
    if (available.length) {
      phase = nextTask() ? "working" : "scheduled";
      return;
    }
    const replyWanted = store.replyEnabled === true && accountRecipients().length > 0;
    if (replyWanted && !touchUnfinished()) {
      phase = "listening";
      return;
    }
    if (replyWanted && options.reply?.runWorkflowStep) replyStatus = TOUCH_FIRST_STATUS;
    enabled = false;
    clearTimeout(timer);
    phase = blocked.length || store.tasks.some((task) => task.status === "completed") ? "completed" : "idle";
  }

  function assertPlanEditable() {
    if (enabled || inFlight || phase === "pausing") throw new Error("请先暂停程序，再调整本轮任务。");
  }

  function preflightStart() {
    assertHealthy();
    if (disposed) throw new Error("程序正在退出。");
    if (enabled || inFlight || mutating || phase === "pausing") return { alreadyActive: true };
    refreshDay();
    const pendingHere = store.tasks.some((task) => task.status === "pending" && (!task.accountName || task.accountName === getAccount()));
    const replyWanted = store.replyEnabled === true && accountRecipients().length > 0;
    if (!pendingHere && replyWanted && touchUnfinished()) {
      throw new Error("触达任务还没完成，自动回复会在触达完成后开始。请先处理需要处理的触达任务。");
    }
    if (!pendingHere && !replyWanted) {
      throw new Error("没有待执行任务。请将可重试任务重新加入计划；其他未完成任务请先核对结果。");
    }
    return { alreadyActive: false };
  }

  const ALREADY_CAPSULED_REASONS = new Set(["touch_early_failure_paused", "touch_wechat_window_paused", "wechat_send_point_obscured"]);
  function applyTaskAttention(task, reasonCode, message, requiresGlobalAttention = false) {
    reasonCode = normalizeFailureReasonCode(reasonCode);
    const policy = classifyWechatFailureReason(reasonCode);
    setWorkflowTaskStatus(task, "needs_attention");
    task.attentionAt = new Date(now()).toISOString();
    task.error = String(message || "任务需要处理，请查看任务详情。");
    task.reasonCode = reasonCode;
    if (reasonCode === "wechat_send_point_obscured") coveredTaskId = task.id;
    task.reasonClassification = policy.classification;
    if (!policy.known) recordUnknownReason(task, reasonCode);
    const level = ALREADY_CAPSULED_REASONS.has(reasonCode) ? "warn" : "error";
    // Unattended runs skip the task and continue unless the WeChat account itself is in doubt.
    if (!RUN_STOP_REASONS.has(reasonCode)) {
      log("task.local_attention", { task_kind: task.type, task_id: task.id, stage: cycleStage, reason: reasonCode }, { level, code: reasonCode });
      return;
    }
    enabled = false;
    phase = "needs_attention";
    clearTimeout(timer);
    log("task.global_stop", { task_kind: task.type, task_id: task.id, stage: cycleStage, reason: reasonCode || "task_attention_reason_missing" }, { level, code: reasonCode || "task_attention_reason_missing" });
  }

  function handleQueueTaskFailure(task, failure) {
    const reason = workflowFailureReason(failure);
    if (classifyWechatFailureReason(reason).attentionScope !== "task") return false;
    applyTaskAttention(task, reason, failure?.message);
    return true;
  }

  async function runCycle() {
    cycleStage = "queue_prepare";
    assertHealthy();
    let queueChanged = false;
    try {
      refreshDay(handleQueueTaskFailure);
      reconcilePublishResults();
      for (const task of store.tasks) {
        if (task.type !== "touch" || task.enrolled) continue;
        try { enroll(task, readPayload(task)); }
        catch (failure) {
          if (!handleQueueTaskFailure(task, failure)) throw failure;
          queueChanged = true;
        }
      }
      if (queueChanged) { persist(); emit(); }
    } catch (failure) {
      const reason = workflowFailureReason(failure);
      log("queue_prepare.failed", { stage: cycleStage, reason, error: failure, cause: failure?.cause }, { level: "error", code: reason });
      throw failure;
    }
    if (!enabled || mutating) return;
    const finiteWorkPending = store.tasks.some((task) => task.status === "pending"
      && (!task.accountName || task.accountName === getAccount()));
    const people = store.replyEnabled !== true ? [] : accountRecipients();
    // Finite work has absolute priority. Automatic reply is checked only after
    // every planned task has completed or been safely isolated. A send cooldown
    // or a future appointment is still unfinished work, not an empty queue.
    if (!finiteWorkPending && !touchUnfinished() && people.length && options.reply?.runWorkflowStep && !replyErrorActive()) {
      if (await liveAccountChanged(false) || !enabled || mutating) return;
      cycleStage = "reply_step";
      const replyStarted = Date.now();
      phase = "replying";
      replyStatus = "正在检查客户消息";
      if (!replyActivated) {
        replyActivated = true;
        log("reply.activated", { stage: cycleStage, reason: "finite_tasks_drained" }, { level: "info", code: "reply_activated" });
      }
      emit();
      const reply = await options.reply.runWorkflowStep({
        recipients: people, accountName: getAccount(), isEnabled: () => enabled, afterMoments,
        onProgress: (text) => { if (enabled) { replyStatus = text; emit(); } }
      });
      if (reply.status !== "busy" && reply.reasonCode !== "workflow_paused") afterMoments = false;
      replyExcludedCount = reply.excluded_count ?? reply.excludedCount ?? replyExcludedCount;
      replyExcludedReasons = reply.excludedReasons || replyExcludedReasons;
      replyBackoff = reply.status === "backoff";
      replyError = replyBackoff ? "" : reply.error || "";
      if (replyError) { replyErrorAt = new Date(now()).getTime(); replyErrorCount += 1; } else replyErrorCount = 0;
      const replyReason = reply.reasonCode || (reply.error ? workflowFailureReason(reply.error, "reply_needs_attention") : reply.busy || reply.status === "busy" ? "reply_busy" : reply.handled ? "reply_handled" : "reply_idle");
      if (reply.status === "backoff") {
        const key = `${replyReason}:${reply.attempt}`;
        if (key !== lastReplyBackoff) {
          log("reply.backoff", { reason: replyReason, attempt: reply.attempt, retry_after_ms: reply.retryAfterMs,
            eligible_count: reply.eligible_count, alias_count: reply.alias_count, alias_json_length: reply.alias_json_length,
            scope_ms: reply.scope_ms, excluded_count: replyExcludedCount }, { level: "warn", code: replyReason });
          lastReplyBackoff = key;
        }
      } else lastReplyBackoff = "";
      // Empty scans stay quiet; unchanged busy/refusal states do not flood customer logs.
      if (reply.status !== "backoff" && replyReason !== "reply_idle" && (reply.handled || replyReason !== lastReplyDiagnostic)) {
        log("reply.result", { stage: cycleStage, reason: replyReason, handled: Boolean(reply.handled), busy: Boolean(reply.busy || reply.status === "busy"),
          eligible_count: reply.eligible_count, alias_count: reply.alias_count, alias_json_length: reply.alias_json_length,
          scope_ms: reply.scope_ms, excluded_count: replyExcludedCount, duration_ms: Date.now() - replyStarted }, { level: reply.error ? "warn" : "info", code: replyReason });
      }
      lastReplyDiagnostic = replyReason;
      replyStatus = reply.error || reply.progressText || (reply.handled ? replyStatus : "本次未发现待回复消息");
      if (reply.handled || reply.busy || reply.status === "busy") return;
    } else if (!finiteWorkPending && touchUnfinished() && people.length && options.reply?.runWorkflowStep) {
      // Reception waits for the touch (touch first); not an executor fault.
      replyStatus = TOUCH_FIRST_STATUS;
    } else if (!finiteWorkPending && replyErrorActive()) {
      if (lastReplySkippedReason !== "reply_error_sticky") {
        log("reply.step_skipped", { reason: "reply_error_sticky" }, { level: "warn", code: "reply_error_sticky" });
        lastReplySkippedReason = "reply_error_sticky";
      }
    } else if (!finiteWorkPending && !replyErrorActive()) {
      replyError = people.length ? "自动回复执行器不可用" : "";
      if (replyError) { replyErrorAt = new Date(now()).getTime(); replyErrorCount += 1; }
      replyStatus = people.length ? "自动回复执行器不可用" : "暂无接待客户";
      if (people.length) log("reply.blocked", { stage: "reply_step", reason: "executor_unavailable" }, { level: "warn", code: "executor_unavailable" });
    }
    if (!enabled || mutating) return;
    const task = nextTask();
    if (!task) { currentTaskId = null; settleQueue(); emit(); return; }
    // Touch verifies the account inside its own send session.
    if (task.type !== "touch" && (await liveAccountChanged(true) || !enabled || mutating)) return;
    replyActivated = false;
    const executor = executors[task.type];
    cycleStage = "task_prepare";
    const startKey = `${task.id}:${task.progress.done}`;
    const operation = beginLog("task_step", { task_kind: task.type, task_id: task.id, stage: cycleStage }, { trace: startKey !== lastTaskStartKey });
    lastTaskStartKey = startKey;
    currentTaskId = task.id;
    currentExecution = null;
    lastTaskId = task.id;
    phase = "working";
    setWorkflowTaskStatus(task, "running");
    delete task.recovery;
    persist();
    emit();
    let acceptingProgress = true;
    try {
      let result;
      if (!executor?.runWorkflowStep) {
        result = { status: "needs_attention", reasonCode: WORKFLOW_REASON_CODES.workflowExecutorUnavailable, error: "当前版本尚未连接这项任务的执行器。", progress: task.progress };
      } else {
        let payload;
        try { payload = readPayload(task); }
        catch (failure) {
          const reason = workflowFailureReason(failure);
          if (classifyWechatFailureReason(reason).attentionScope !== "task") throw failure;
          result = { status: "needs_attention", reasonCode: reason, error: failure.message, progress: task.progress };
        }
        if (!result) {
          cycleStage = "task_execute";
          stepAbort = new AbortController();
          result = await executor.runWorkflowStep({ ...task, payload }, {
            // Only interrupt reads and preparation. A committed click must finish its receipt.
            signal: stepAbort.signal,
            isEnabled: () => enabled && !task.cancelRequested,
            onProgress: (progress) => {
              if (!acceptingProgress || !enabled || task.cancelRequested || currentTaskId !== task.id
                || !/^[a-z][a-z0-9_-]{0,79}$/u.test(progress?.stage || "")) return;
              const next = { taskId: task.id, stage: progress.stage,
                startedAt: currentExecution?.stage === progress.stage && currentExecution?.partIndex === progress.partIndex
                  && currentExecution?.readAttempt === progress.readAttempt && currentExecution?.retryAttempt === progress.retryAttempt
                  ? currentExecution.startedAt : new Date(now()).getTime(),
                partKind: ["text", "image", "link"].includes(progress.partKind) ? progress.partKind : "",
                textSent: progress.textSent === true };
              for (const key of ["contactIndex", "contactTotal", "partIndex", "partTotal", "verifiedParts", "readAttempt", "retryAttempt", "aiFound"]) {
                if (Number.isSafeInteger(progress[key]) && progress[key] >= 0) next[key] = progress[key];
              }
              if (Number.isSafeInteger(progress.waitUntil) && progress.waitUntil > 0) next.waitUntil = progress.waitUntil;
              if (JSON.stringify(currentExecution) === JSON.stringify(next)) return;
              currentExecution = next;
              emit();
            }
          });
        }
      }
      cycleStage = "task_result";
      if (!result || !["pending", "completed", "needs_attention"].includes(result.status)) throw new Error("任务返回结果无法确认，请查看任务详情。");
      if (result.progress) task.progress = workflowProgressSummary(result.progress);
      if (task.progress.done > 0 || (task.type === "touch" && result.progress?.verifiedSent !== undefined)) {
        task.startedAt ||= new Date(now()).toISOString();
      }
      task.error = result.error || "";
      setWorkflowTaskStatus(task, result.status);
      const pendingDiagnosticReason = String(result?.result?.reason || "");
      const controlledPendingReason = result.status === "pending"
        && (pendingDiagnosticReason === "wechat_operation_busy" || /^message_input_failed_wechat_user_active(?:_attempts_[1-9]\d*)?$/u.test(pendingDiagnosticReason))
        ? pendingDiagnosticReason
        : "";
      const reason = result.reasonCode || controlledPendingReason || (result.status === "needs_attention"
        ? workflowFailureReason(result.error, "task_needs_attention")
        : result.waitingReason === "touch_safety_interval" ? "touch_safety_interval" : "task_step_returned");
      if (result.status === "pending" && reason === "wechat_foreground_obstructed" && enabled && !task.cancelRequested) {
        error = task.error;
        // pauseWorkflow synchronously closes the input permit. Its drain waits for this step.
        void pauseWorkflow(reason, false, result.result).catch(() => {});
      }
      if (task.status === "needs_attention") {
        applyTaskAttention(task, reason, result.error, result.requiresGlobalAttention === true);
      } else if (result.status === "pending" && (result.retryAfterMs > 0 || controlledPendingReason)) {
        task.reasonCode = reason;
        task.reasonClassification = classifyWechatFailureReason(reason).classification;
      } else { delete task.reasonCode; delete task.reasonClassification; }
      if (task.cancelRequested && result.status !== "needs_attention") setWorkflowTaskStatus(task, "cancelled");
      if (task.status === "completed") {
        // Finished by this code: its retryable skips hold reply until settled (2026-11-18 rule).
        if (task.type === "touch") task.skipsHoldReply = true;
        task.completedAt = new Date(now()).toISOString();
        task.lastCompletedDate = localDate(now());
        recordRun(task);
        // The success half of the failure loop: after a fix ships, this shows the
        // same kind of task now completes on the computer that reported it.
        log("task.succeeded", { task_kind: task.type, done: task.progress.done, total: task.progress.total }, { level: "info", code: "ok" });
      }
      const controlledWait = reason === "wechat_operation_busy" || /^message_input_failed_wechat_user_active(?:_attempts_[1-9]\d*)?$/u.test(reason);
      const retryAfterMs = Number(result.retryAfterMs || (result.status === "pending" && controlledWait ? (options.pollIntervalMs ?? 2500) : 0));
      if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
        task.notBefore = new Date(now()).getTime() + retryAfterMs;
        if (result.waitingReason || controlledWait) task.waitingReason = result.waitingReason || reason;
        else delete task.waitingReason;
        if (result.recovery && task.waitingReason) task.recovery = result.recovery;
        else delete task.recovery;
        if (controlledWait) log("task.recovery_wait", {
          task_kind: task.type, task_id: task.id, stage: cycleStage, reason, retry_after_ms: retryAfterMs,
          recovery_action: "bounded_wait_then_retry"
        }, { level: "info", code: reason });
      } else {
        delete task.notBefore;
        delete task.waitingReason;
        delete task.recovery;
      }
      const resultKey = JSON.stringify([task.id, task.status, task.progress.done, task.progress.total, reason]);
      operation?.end?.({ task_kind: task.type, task_id: task.id, stage: cycleStage, status: task.status, reason, error: result.error || "", done: task.progress.done, total: task.progress.total }, { ok: result.status !== "needs_attention", code: reason, trace: resultKey !== lastTaskResultKey });
      lastTaskResultKey = resultKey;
    } catch (failure) {
      operation?.end?.({ task_kind: task.type, task_id: task.id, stage: cycleStage, reason: workflowFailureReason(failure), error: failure }, { ok: false, code: workflowFailureReason(failure) });
      const reason = workflowFailureReason(failure);
      // One unexpected executor error is retried once after a short wait; executors keep their own
      // send receipts, so a retry never repeats a confirmed or unconfirmed send.
      if (!task.exceptionRetried && !RUN_STOP_REASONS.has(reason)) {
        task.exceptionRetried = true;
        setWorkflowTaskStatus(task, "pending");
        task.notBefore = new Date(now()).getTime() + 5000;
        log("task.exception_retry", { task_kind: task.type, task_id: task.id, stage: cycleStage, reason }, { level: "warn", code: reason });
      } else applyTaskAttention(task, reason, failure.message || "任务执行中断，已跳过。", true);
    } finally {
      acceptingProgress = false;
      stepAbort = null;
      if (task.type === "publish" || task.type === "interact") afterMoments = true;
      currentTaskId = null;
      currentExecution = null;
      settleQueue();
      persist();
      const following = nextTask();
      const transitionKey = JSON.stringify([task.id, task.status, task.progress?.done, following?.id || ""]);
      if (transitionKey !== lastQueueTransitionKey) {
        lastQueueTransitionKey = transitionKey;
        const pendingWork = store.tasks.some((item) => item.status === "pending"
          && (!item.accountName || item.accountName === getAccount()));
        log("queue.transition", {
          stage: "task_settled", task_kind: task.type, task_id: task.id, task_status: task.status,
          next_task_kind: following?.type || "", next_task_id: following?.id || "",
          continue_to_next_task: Boolean(following), reply_eligible: !pendingWork && !touchUnfinished() && store.replyEnabled === true && accountRecipients().length > 0
        }, { level: "info", code: following ? "next_finite_task_ready" : pendingWork ? "finite_tasks_waiting" : "finite_tasks_drained" });
      }
      emit();
    }
  }

  async function tick() {
    if (!enabled || disposed || inFlight) return;
    inFlight = runCycle();
    try { await inFlight; }
    catch (failure) {
      log("cycle.exception", { stage: cycleStage, error: failure, reason: workflowFailureReason(failure) }, { level: "error", code: workflowFailureReason(failure) });
      throw failure;
    }
    finally {
      inFlight = null;
      const waiting = waitingTask();
      // The final timer lands on the known deadline; reply still waits for
      // all finite work to finish.
      const poll = options.pollIntervalMs ?? 2500;
      const waitDelay = waiting ? Math.max(0, Number(waiting.notBefore) - new Date(now()).getTime()) : null;
      schedule(nextTask() ? 0 : waitDelay === null ? poll : Math.min(poll, waitDelay));
    }
  }

  function serialize(action) {
    const pending = mutation.then(async () => {
      assertHealthy();
      mutating = true;
      try { return await action(); }
      finally { mutating = false; }
    });
    mutation = pending.catch(() => undefined);
    return pending;
  }

  function normalizedSchedule(input) {
    const repeat = input.repeat === "daily" && input.type === "interact" ? "daily" : null;
    let scheduledAt = input.scheduledAt || null;
    let startTime = input.startTime || null;
    if (scheduledAt) {
      const date = new Date(scheduledAt);
      if (!Number.isFinite(date.getTime())) throw new Error("请选择有效的执行时间。");
      scheduledAt = date.toISOString();
      if (repeat && !startTime) startTime = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
    }
    if (startTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime)) throw new Error("每日时间应为小时和分钟。");
    return { repeat, scheduledAt: repeat ? null : scheduledAt, startTime: repeat ? startTime : null };
  }

  function unwrap(result) {
    if (result?.ok === false) throw new Error(result.error || result.reason || "任务内容未能保存。");
    return result?.payload || result;
  }

  async function saveTask(input, existing) {
    assertPlanEditable();
    if (!TASK_TYPES.has(input.type) || (existing && input.type !== existing.type)) throw new Error("请选择有效的任务类型。");
    if (existing?.progress?.pendingComment) throw new Error("已保留点赞和待发评论，请继续或取消原任务。");
    const completedDaily = existing?.repeat === "daily" && existing.status === "completed";
    const persistedTouchState = existing?.type === "touch"
      && typeof executors.touch?.hasStartedWorkflowTask === "function"
      && executors.touch.hasStartedWorkflowTask(existing.id);
    const startedTouch = existing?.type === "touch" && !completedDaily
      && ["pending", "running"].includes(existing.status)
      && (Number(existing.progress?.done || 0) > 0 || persistedTouchState);
    if (existing && !completedDaily && !startedTouch && (existing.status === "running" || existing.progress.done > 0 || !["pending", "missed"].includes(existing.status))) {
      throw new Error("这项任务已经开始，请使用重复任务建立新的安排。");
    }
    const executor = executors[input.type];
    if (!executor?.prepareWorkflowTask) throw new Error("当前版本尚未连接这项任务的执行器。");
    const accountName = getAccount();
    if (!accountName) throw new Error("请先同步当前微信联系人，确认本次使用的微信账号。");
    const taskId = existing?.id || randomUUID();
    let payload;
    const savedTouch = existing?.type === "touch" ? readPayload(existing) : null;
    const touchInput = savedTouch ? {
      contactIds: savedTouch.contacts.map((contact) => String(contact.id)),
      script: savedTouch.script,
      aiPolish: savedTouch.aiPolish === true,
      imageIds: savedTouch.imageIds || [],
      link: savedTouch.link || "",
      ...input.payload
    } : input.payload;
    if (startedTouch) {
      if (existing.accountName && existing.accountName !== accountName) throw new Error("微信账号已切换，请切回原账号后再编辑这项任务。");
      const saved = savedTouch;
      const selectedIds = Array.isArray(touchInput?.contactIds) ? touchInput.contactIds.map(String) : [];
      const savedIds = (Array.isArray(saved.contacts) ? saved.contacts : []).map((contact) => String(contact?.id || ""));
      if (JSON.stringify(selectedIds) !== JSON.stringify(savedIds)) throw new Error("任务已经开始，不能修改联系人范围。");
      if (typeof executor.updateWorkflowTask !== "function") throw new Error("当前版本不支持编辑进行中的触达任务，请重新添加任务。");
      payload = await executor.updateWorkflowTask(existing.id, {
        ...saved,
        script: String(touchInput?.script || ""),
        aiPolish: touchInput?.aiPolish === true,
        imageIds: touchInput?.imageIds ?? [],
        link: touchInput?.link ?? ""
      }, saved, existing.progress);
    } else {
      payload = unwrap(await executor.prepareWorkflowTask(taskId, (input.type === "touch" ? touchInput : input.payload) || {}));
    }
    const task = {
      id: taskId, type: input.type,
      title: String(input.title ?? existing?.title ?? TITLES[input.type]).trim().slice(0, 100) || TITLES[input.type],
      createdAt: existing?.createdAt || new Date(now()).toISOString(),
      sequence: existing?.sequence ?? Math.max(0, ...store.tasks.map((entry) => entry.sequence || 0)) + 1,
      ...normalizedSchedule({ ...existing, ...input }), accountName, status: "pending", error: "",
      progress: { done: 0, total: 1 }, occurrenceDate: localDate(now()), enrolled: false,
      ...(Array.isArray(existing?.runs) ? { runs: existing.runs } : {})
    };
    task.progress.total = input.type === "touch" ? payload.contacts.length : input.type === "interact" ? payload.maxPosts : 1;
    if (input.type === 'touch') task.aiPolish = payload.aiPolish === true;
    if (startedTouch) {
      task.status = "pending";
      task.progress = { ...existing.progress, total: payload.contacts.length };
      task.startedAt = existing.startedAt;
      task.completedAt = existing.completedAt;
      task.occurrenceDate = existing.occurrenceDate;
      task.enrolled = existing.enrolled;
    }
    if (!task.progress.total) throw new Error("请至少选择一位客户或一个互动目标。");
    if (completedDaily) {
      task.status = "completed";
      task.progress = { ...existing.progress };
      task.lastCompletedDate = existing.lastCompletedDate;
      task.completedAt = existing.completedAt;
      task.startedAt = existing.startedAt;
      task.occurrenceDate = existing.occurrenceDate;
    }
    writePayload(task, payload);
    if (existing) store.tasks[store.tasks.indexOf(existing)] = task;
    else store.tasks.push(task);
    persist();
    enroll(task, payload);
    emit();
    schedule(0);
    return { ok: true, state: status(), task: { ...task } };
  }

  function findTask(id) {
    const task = store.tasks.find((entry) => entry.id === id);
    if (!task) throw new Error("这项任务不存在。");
    return task;
  }

  async function pauseWorkflow(trigger = "user", forRetry = false, obstruction) {
    const generation = ++pauseGeneration;
    const operation = beginLog("pause", {
      stage: "control", trigger_code: trigger, previous_phase: phase, in_flight: Boolean(inFlight)
    }, { trace: true });
    const observer = beginWechatAction(options.logger, "pause", "control", null, operation?.traceId);
    try {
      observer.step("close_permit");
      const kind = forRetry ? "" : PAUSE_KINDS[trigger] || "";
      // Pausing again what is already paused keeps the first reason.
      if (enabled) pauseNotice = kind ? { kind, app: kind === "window" ? blockerName(obstruction) : "", at: new Date(now()).getTime() } : null;
      enabled = false; clearTimeout(timer);
      if (Object.hasOwn(WECHAT_RESPONSE_PAUSES, trigger)) error = WECHAT_RESPONSE_PAUSES[trigger];
      if (trigger === "wechat_foreground_obstructed" && obstruction) error = foregroundPauseText(obstruction) || error;
      stepAbort?.abort();
      observer.step("close_permit", "ok");
      currentExecution = null;
      // An internal handoff from idle reception can still be superseded by
      // editing the plan or explicitly starting it. A user pause cannot.
      phase = forRetry && !inFlight ? "paused" : "pausing";
      emit();
      observer.step("wait_step");
      try {
        await inFlight;
        observer.step("wait_step", "ok");
      } catch (inFlightFailure) {
        observer.step("wait_step", "fail");
        log("control.pause_in_flight_failed", {
          trigger_code: trigger,
          reason: workflowFailureReason(inFlightFailure),
          error: inFlightFailure
        }, { level: "warn", code: workflowFailureReason(inFlightFailure) });
      }
      observer.step("pause_reply");
      await options.reply?.pauseWorkflow?.();
      observer.step("pause_reply", "ok");
      if (!enabled && generation === pauseGeneration) { phase = "paused"; replyStatus = "已暂停"; emit(); }
      const effective = !enabled && generation === pauseGeneration;
      observer.step("pause_effective", effective ? "ok" : "fail");
      observer.finish({ ok: effective });
      operation?.end?.({ stage: "paused" }, { ok: true });
      return { ok: true, state: status() };
    } catch (failure) {
      observer.finish({ reason: "observer_exception" });
      if (!enabled && generation === pauseGeneration) { phase = "paused"; replyStatus = "已暂停"; emit(); }
      operation?.fail?.(failure);
      throw failure;
    }
  }

  async function pauseForRetry(trigger = "retry_skipped") {
    if (!enabled) return 0;
    if (currentTaskId || nextTask()) throw new Error("当前有限任务正在执行，请等待当前步骤结束后再重试跳过联系人。");
    const generation = pauseGeneration + 1;
    const queueAtPause = queueRevision;
    await pauseWorkflow(trigger, true);
    return { generation, queueAtPause };
  }

  function resumeAfterFailedRetry(ticket) {
    if (!ticket || pauseGeneration !== ticket.generation || queueRevision !== ticket.queueAtPause
      || disposed || enabled || phase !== "paused" || nextTask()
      || store.tasks.some((task) => task.status === "pending" && (!task.accountName || task.accountName === getAccount()))) return;
    enabled = true;
    settleQueue();
    if (phase !== "listening") { enabled = false; phase = "paused"; return; }
    options.reply?.resumeWorkflow?.();
    emit(); schedule(0);
  }

  function requeueSkipped(task, contactIds) {
    if (task.type !== "touch" || typeof executors.touch?.retrySkippedWorkflowTask !== "function") throw new Error("这项任务没有可重试的跳过联系人。");
    const retried = executors.touch.retrySkippedWorkflowTask(task, contactIds);
    if (!retried?.ok) throw Object.assign(new Error(retried?.error || "跳过联系人未能重新加入。"), { code: retried?.blocked_reason });
    task.progress = { ...task.progress, done: retried.done ?? retried.task.current_index, total: retried.task.total };
    setWorkflowTaskStatus(task, "pending");
    task.error = "";
    delete task.skippedSettledAt;
    delete task.cancelRequested;
    delete task.reasonCode;
    delete task.reasonClassification;
    delete task.completedAt;
    delete task.lastCompletedDate;
    delete task.attentionAt;
    delete task.notBefore;
    delete task.waitingReason;
    log("touch.skipped_requeued", {
      stage: "retry_skipped", task_kind: task.type, task_id: task.id,
      retried_count: Number(retried.retriedCount || 0), excluded_count: Number(retried.excludedCount || 0),
      excluded_reasons: retried.excludedReasons || {}
    }, { level: "info", code: "retry_skipped_requeued" });
    return retried;
  }

  function requeueTask(task) {
    if (!canRetry(task) && !canResumeCancelled(task)) throw new Error("无法确认这项任务尚未执行，请先核对微信中的实际结果，不能直接重试。");
    setWorkflowTaskStatus(task, "pending"); task.error = "";
    delete task.cancelRequested;
    delete task.reasonCode;
    delete task.reasonClassification;
    delete task.attentionAt;
    delete task.notBefore;
    delete task.waitingReason;
  }

  async function retrySkipped(id, contactIds) {
    const generation = await pauseForRetry("retry_skipped");
    try { return await serialize(() => {
      assertPlanEditable();
      const task = findTask(id);
      const retried = requeueSkipped(task, contactIds);
      phase = "paused";
      persist(); emit();
      return {
        ok: true, state: status(), retriedCount: Number(retried.retriedCount || 0),
        excludedCount: Number(retried.excludedCount || 0), excludedReasons: retried.excludedReasons || {}
      };
    }); }
    catch (failure) { resumeAfterFailedRetry(generation); throw failure; }
  }

  async function settleSkipped(id) {
    return serialize(() => {
      const task = findTask(id);
      if (task.type !== "touch" || task.status !== "completed") throw new Error("只有做完的触达任务可以这样处理。");
      if (task.accountName !== getAccount()) throw new Error("这项任务属于另一个微信账号，请切换到该账号后再处理。");
      const retryableCount = retryableSkips(task);
      if (!(retryableCount > 0)) throw new Error("这项任务没有需要处理的跳过联系人。");
      task.skippedSettledAt = new Date(now()).toISOString();
      log("touch.skipped_settled", { stage: "settle_skipped", task_kind: task.type, task_id: task.id, retryable_count: retryableCount },
        { level: "info", code: "touch_skipped_settled" });
      persist(); emit();
      return { ok: true, state: status() };
    });
  }

  async function retryTask(id, andStart = false) {
    const eligible = findTask(id);
    if (!canRetry(eligible) && !canResumeCancelled(eligible)) throw new Error("无法确认这项任务尚未执行，请先核对微信中的实际结果，不能直接重试。");
    await pauseForRetry("retry_task");
    return serialize(() => {
      assertPlanEditable();
      const task = findTask(id);
      const previousStatus = task.status;
      const previousReason = task.reasonCode;
      requeueTask(task);
      phase = "paused";
      persist(); emit();
      log("task.retry_requested", { stage: "control", task_kind: task.type, task_id: task.id,
        previous_status: previousStatus, reason: previousReason, and_start_requested: andStart === true },
      { code: "retry_task_requested" });
      return { ok: true, state: status() };
    });
  }

  function retryAllEligible(task) {
    if (task.status === "cancelled" || task.progress?.pendingComment || task.accountName !== getAccount() || unknownResolution(task)) return null;
    const skipped = ["completed", "needs_attention"].includes(task.status)
      && task.type === "touch" && skippedTouchState(task)?.skipped_records?.some(bulkRetryable);
    return skipped ? "skipped" : canRetry(task) ? "task" : null;
  }

  async function retryAll(andStart = false) {
    if (!store.tasks.some(retryAllEligible)) throw new Error("没有可重新加入的任务或联系人。");
    const generation = await pauseForRetry("retry_all");
    try { return await serialize(() => {
      assertPlanEditable();
      let taskCount = 0, contactCount = 0, excludedCount = 0, unchangedCount = 0, failedTaskCount = 0;
      for (const task of store.tasks) {
        const eligible = retryAllEligible(task);
        if (!eligible) continue;
        try {
          if (eligible === "skipped") {
            const retried = requeueSkipped(task);
            contactCount += Number(retried.retriedCount || 0);
            excludedCount += Number(retried.excludedCount || 0);
            unchangedCount += Number(retried.excludedReasons?.retry_skipped_identity_unchanged || 0);
          } else {
            const remainingContacts = task.type === "touch" ? Math.max(0, Number(task.progress?.total || 0) - Number(task.progress?.done || 0)) : 0;
            requeueTask(task);
            contactCount += remainingContacts;
          }
          taskCount += 1;
        } catch { failedTaskCount += 1; }
      }
      if (!taskCount) throw new Error("没有可重新加入的任务或联系人。");
      phase = "paused";
      persist(); emit();
      log("task.retry_all_requested", { task_count: taskCount, contact_count: contactCount,
        excluded_count: excludedCount, failed_task_count: failedTaskCount, and_start_requested: andStart === true }, { code: "retry_all_requested" });
      return { ok: true, state: status(), taskCount, contactCount, excludedCount, unchangedCount, failedTaskCount };
    }); }
    catch (failure) { resumeAfterFailedRetry(generation); throw failure; }
  }

  return {
    status, controlSnapshot, tick,
    refresh: () => {
      if (!loadError) { refreshDay(); reconcilePublishResults(); }
      return { ok: !loadError, state: status(), ...(loadError ? { error: loadError } : {}) };
    },
    addTask: (input) => serialize(() => saveTask(input)),
    addRecipients: (contactIds) => serialize(async () => {
      assertPlanEditable();
      const account = getAccount();
      if (!account) throw new Error("请先同步当前微信联系人。");
      if (!options.reply?.prepareWorkflowRecipients) throw new Error("当前版本未连接接待范围设置。");
      const selected = await options.reply.prepareWorkflowRecipients(contactIds);
      assertPlanEditable();
      if (account !== getAccount()) throw new Error("微信账号已变化，请重新选择联系人。");
      const merged = new Map(accountRecipients().map((contact) => [contact.id, contact]));
      for (const contact of selected) merged.set(contact.id, contact);
      const next = { ...recipients, accounts: { ...recipients.accounts, [account]: [...merged.values()] } };
      writeJsonAtomic(recipientsFile, next); recipients = next;
      emit(); return { ok: true, state: status() };
    }),
    setReplyEnabled: (value) => serialize(() => {
      assertPlanEditable();
      store.replyEnabled = value === true;
      persist(); emit(); return { ok: true, state: status() };
    }),
    updateTask: (input) => serialize(() => saveTask(input, findTask(input.id))),
    retryTask,
    retryAll,
    getTask: async (id) => {
      assertHealthy();
      const task = findTask(id);
      const saved = readPayload(task);
      const payload = task.type === "touch" ? { script: saved.script, contactIds: saved.contacts.map((contact) => contact.id),
        aiPolish: saved.aiPolish === true,
        imageIds: saved.imageIds || [], link: saved.link || "" }
        : task.type === "interact" ? { maxPosts: saved.maxPosts, likeEnabled: saved.likeEnabled, commentEnabled: saved.commentEnabled, commentGuidance: saved.commentGuidance }
          : { content: saved.content, sourceTaskId: task.id };
      const media = task.type === "publish" ? (await executors.publish.workflowDraft(task.id))?.media : undefined;
      let images = [], imageError = "";
      if (task.type === "touch" && saved.imageIds?.length) {
        try { images = executors.touch.describeImages(saved.imageIds); }
        catch { imageError = "已保存的图片无法读取，请移除后重新添加。"; images = saved.imageIds.map((id) => ({ id, name: "图片无法读取", preview: "" })); }
      }
      return { ok: true, task: { ...task, payload, ...(media ? { media } : {}), ...(task.type === "touch" ? {
        images, imageError, startedTouch: executors.touch?.hasStartedWorkflowTask?.(task.id) === true
      } : {}) } };
    },
    cancelTask: (id) => serialize(() => {
      assertPlanEditable();
      const task = findTask(id);
      const previousStatus = task.status;
      const previousReason = task.reasonCode || "";
      const hadError = Boolean(task.error);
      if (task.status === "running") {
        task.cancelRequested = true;
        if (currentTaskId === task.id) stepAbort?.abort();
      }
      else if (task.status !== "completed" || task.repeat === "daily") setWorkflowTaskStatus(task, "cancelled");
      log("task.cancelled", {
        task_kind: task.type, task_id: task.id, previous_status: previousStatus, previous_reason: previousReason,
        done: Number(task.progress?.done || 0), total: Number(task.progress?.total || 0),
        remaining: Math.max(0, Number(task.progress?.total || 0) - Number(task.progress?.done || 0)),
        had_error: hadError
      }, { level: "info", code: "task_cancelled" });
      persist(); emit(); return { ok: true, state: status() };
    }),
    retrySkipped,
    settleSkipped,
    resolveTouchUnknown: (id, resolution) => serialize(() => {
      assertPlanEditable();
      const task = findTask(id);
      if (task.type !== "touch" || task.status !== "needs_attention" || task.accountName !== getAccount()) {
        throw new Error("这项任务当前不能处理发送结果。");
      }
      const resolver = executors.touch?.resolveUnknownWorkflowTask;
      if (typeof resolver !== "function" || !unknownResolution(task)) throw new Error("这项任务没有待确认的发送结果。");
      const resolutionId = randomUUID();
      const outcome = resolver(task, resolution, resolutionId);
      const diagnostic = applyUnknownResolution(task, outcome);
      enabled = false;
      phase = "paused";
      error = "";
      persist();
      acknowledgeUnknownResolution(task, resolutionId);
      log("touch.unknown_resolved", { ...diagnostic, reconciled: false }, { level: "info", code: "manual_resolution_recorded" });
      emit();
      return { ok: true, state: status() };
    }),
    deleteTasks: (ids, unsuccessfulOnly = false) => serialize(() => {
      assertHealthy();
      assertPlanEditable();
      if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string")) throw new Error("请选择要删除的任务。");
      const selected = [...new Set(ids)].map(findTask);
      if (selected.some((task) => task.status === "running" || task.id === currentTaskId)) throw new Error("请先停止正在执行的任务。");
      if (unsuccessfulOnly && selected.some((task) => task.status !== "cancelled" &&
          (task.progress?.pendingComment || !["needs_attention", "missed"].includes(task.status)))) {
        throw new Error("任务状态已变化，请重新选择要清理的任务。");
      }
      const removed = new Set(selected.map((task) => task.id));
      // Remove from scheduling and display, retaining payloads and receipts.
      // Archive metadata in the same atomic write so uncertain sends stay auditable.
      store.removedTasks = [...(store.removedTasks || []), ...selected.map((task) => ({ ...task, removedAt: new Date(now()).toISOString() }))];
      store.tasks = store.tasks.filter((task) => !removed.has(task.id));
      if (removed.has(lastTaskId)) lastTaskId = null;
      error = "";
      persist(); emit(); return { ok: true, state: status(), deletedCount: selected.length };
    }),
    removeRecipient: (id) => serialize(() => {
      assertPlanEditable();
      const next = { ...recipients, accounts: { ...recipients.accounts, [getAccount()]: accountRecipients().filter((person) => person.id !== id) } };
      writeJsonAtomic(recipientsFile, next); recipients = next; emit(); return { ok: true, state: status() };
    }),
    preflightStart,
    start: async () => {
      const operation = beginLog("start", { stage: "start_preflight", previous_phase: phase, pending_count: store.tasks.filter((task) => task.status === "pending").length, reply_enabled: store.replyEnabled === true }, { trace: true });
      try {
        const preflight = preflightStart();
        if (preflight.alreadyActive) {
          operation?.end?.({ stage: "start_preflight", reason: "already_active_or_mutating" }, { ok: true });
          return { ok: true, state: status() };
        }
        enabled = true; error = ""; pauseNotice = null; coveredTaskId = null; phase = "listening";
        replyError = "";
        replyBackoff = false;
        lastReplyDiagnostic = "";
        lastReplyBackoff = "";
        lastReplySkippedReason = "";
        options.reply?.resumeWorkflow?.();
        replyStatus = accountRecipients().length ? "准备接待客户" : "暂无接待客户";
        refreshDay(); settleQueue(); emit(); schedule(0);
        operation?.end?.({ stage: "scheduled", status: phase }, { ok: true });
        return { ok: true, state: status() };
      } catch (failure) {
        operation?.end?.({ stage: "start_preflight", reason: workflowFailureReason(failure), error: failure }, { ok: false, code: workflowFailureReason(failure) });
        throw failure;
      }
    },
    pause: pauseWorkflow,
    dispose: async () => {
      const previousPhase = phase;
      const wasInFlight = Boolean(inFlight);
      enabled = false; disposed = true; clearTimeout(timer);
      stepAbort?.abort();
      log("control.disposed", { trigger_code: "app_quit", previous_phase: previousPhase, in_flight: wasInFlight });
      try {
        await inFlight;
      } catch (inFlightFailure) {
        log("control.dispose_in_flight_failed", {
          trigger_code: "app_quit",
          reason: workflowFailureReason(inFlightFailure),
          error: inFlightFailure
        }, { level: "warn", code: workflowFailureReason(inFlightFailure) });
      }
      await options.reply?.pauseWorkflow?.();
    }
  };
}

module.exports = { createWechatWorkflowController, localDate, workflowFailureReason };
