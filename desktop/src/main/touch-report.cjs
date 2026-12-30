// @ts-check
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { writeJsonAtomic } = require("./atomic-file.cjs");

const DEFAULT_SHORT_WINDOW_DAYS = 1;
const DEFAULT_LARGE_WINDOW_DAYS = 3;
const LARGE_BATCH_THRESHOLD = 1000;
const SYSTEM_MESSAGE_TYPES = new Set([10000, 10002]);
const AI_BATCH_SIZE = 10;
const MEDIA_LABELS = new Map([
  [3, "图片"],
  [34, "语音"],
  [43, "视频"],
  [47, "表情"],
  [49, "卡片/链接"]
]);
const NEGATIVE_PATTERN = /(?:不需要|不用了|别发|不要发|勿扰|退订|拉黑|删了|骚扰|没兴趣|不考虑)/u;
const INQUIRY_PATTERN = /(?:多少钱|报价|价格|费用|怎么卖|怎么合作|合作|发.{0,6}资料|资料|方案|介绍|参数|型号|试用|样品|演示|培训|报名|时间|地址|在哪|怎么联系|电话|微信|咨询|了解|看看|能做|支持.{0,8}吗|有没有|怎么用)/u;

const SEND_SLOTS = [
  { key: "morning", label: "上午 8–12点", match: (hour) => hour >= 8 && hour <= 11 },
  { key: "noon", label: "中午 12–14点", match: (hour) => hour >= 12 && hour <= 13 },
  { key: "afternoon", label: "下午 14–18点", match: (hour) => hour >= 14 && hour <= 17 },
  { key: "evening", label: "晚上 18–22点", match: (hour) => hour >= 18 && hour <= 21 },
  { key: "other", label: "其他时段", match: () => true }
];

function slotForTimestamp(ms) {
  const hour = new Date(ms).getHours();
  return SEND_SLOTS.find((slot) => slot.match(hour))?.key || "other";
}

function sha256(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex");
}

function readJsonSafe(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function classifyByRules(textSnippets = [], mediaKinds = []) {
  const joined = textSnippets.join("\n").trim();
  const excerpt = joined.replace(/\s+/g, " ").trim().slice(0, 40);
  if (!joined) {
    const mediaText = mediaKinds.length ? mediaKinds.join("、") : "消息";
    return {
      category: "feedback",
      summary: `发来${mediaText}消息，请去微信查看`,
      classifiedBy: "rule"
    };
  }
  if (NEGATIVE_PATTERN.test(joined)) {
    return {
      category: "negative",
      summary: excerpt || "明确表示不需要",
      classifiedBy: "rule"
    };
  }
  if (INQUIRY_PATTERN.test(joined)) {
    return {
      category: "inquiry",
      summary: excerpt || "有进一步咨询意向",
      classifiedBy: "rule"
    };
  }
  return {
    category: "feedback",
    summary: excerpt || "已回复消息",
    classifiedBy: "rule"
  };
}

function contactDisplayName(row) {
  const contact = row?.contact || {};
  return String(contact.remark || contact.nickname || contact.name || row?.name || row?.id || "未命名联系人");
}

function median(sorted) {
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function summarizeReport(report) {
  if (!report) return null;
  const { leads: _leads, ...rest } = report;
  return rest;
}

function loadMessagesBatch(receipts, requests) {
  if (!requests.length) return {};
  if (typeof receipts?.messagesForUsers === "function") {
    return receipts.messagesForUsers(requests);
  }
  const legacyReader = typeof receipts?.["messagesWith"] === "function" ? receipts["messagesWith"] : null;
  if (!legacyReader) return null;
  /** @type {Record<string, any[]>} */
  const out = {};
  for (const req of requests) {
    const rows = legacyReader.call(receipts, req.username, req.sinceSeconds);
    if (!Array.isArray(rows)) return null;
    out[req.username] = rows;
  }
  return out;
}

function createTouchReportService(options = {}) {
  const activeTouchDir = String(options.activeTouchDir || options.dataDir || "");
  const cacheDir = path.join(activeTouchDir, "touch-reports");
  const getAccount = typeof options.getAccount === "function" ? options.getAccount : () => "";
  const getTasks = typeof options.getTasks === "function" ? options.getTasks : () => [];
  const readWorkflowTask = typeof options.readWorkflowTask === "function" ? options.readWorkflowTask : () => null;
  const getReceipts = typeof options.getReceipts === "function" ? options.getReceipts : () => null;
  const scanReceiptsAsync = typeof options.scanReceiptsAsync === "function" ? options.scanReceiptsAsync : null;
  const classifyInquiries = typeof options.classifyInquiries === "function" ? options.classifyInquiries : null;
  const now = typeof options.now === "function" ? options.now : () => new Date();
  /** @type {Map<string, Promise<any>>} */
  const inFlight = new Map();

  const cacheFileFor = (taskId) => path.join(cacheDir, `${sha256(taskId)}.json`);

  function readCache(taskId) {
    return readJsonSafe(cacheFileFor(taskId), null);
  }

  function writeCache(taskId, data) {
    if (!activeTouchDir) return;
    fs.mkdirSync(cacheDir, { recursive: true });
    writeJsonAtomic(cacheFileFor(taskId), data);
  }

  function loadTouchTasksForAccount(accountName) {
    const tasks = getTasks() || [];
    const loaded = [];
    for (const record of tasks) {
      if (!record || record.type !== "touch") continue;
      if (accountName && record.accountName && record.accountName !== accountName) continue;
      const rawTask = readWorkflowTask(record.id);
      loaded.push({ record, task: rawTask && !rawTask.integrity_error ? rawTask : null });
    }
    return loaded;
  }

  function buildNextTouchIndex(loadedTasks) {
    const sentTimesByWxid = new Map();
    for (const { task } of loadedTasks) {
      if (!task || !Array.isArray(task.results)) continue;
      for (const row of task.results) {
        if (row?.status !== "sent_verified") continue;
        const wxid = String(row.contact?.wxid || "").trim();
        const sentAtMs = Date.parse(row.verified_at || row.updated_at || "");
        if (!wxid || !Number.isFinite(sentAtMs)) continue;
        let list = sentTimesByWxid.get(wxid);
        if (!list) {
          list = [];
          sentTimesByWxid.set(wxid, list);
        }
        list.push(sentAtMs);
      }
    }
    for (const list of sentTimesByWxid.values()) {
      list.sort((a, b) => a - b);
    }
    return sentTimesByWxid;
  }

  function nextTouchAfter(sentTimesByWxid, wxid, sentAtMs) {
    const list = sentTimesByWxid.get(wxid);
    if (!list || !list.length) return null;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid] <= sentAtMs) lo = mid + 1;
      else hi = mid;
    }
    return lo < list.length ? list[lo] : null;
  }

  function resolveWindowConfig(entry, collected, requestedWindowDays) {
    const batchSize = Math.max(
      collected.sentRows.length,
      Number(entry?.record?.progress?.total || 0),
      Array.isArray(entry?.task?.results) ? entry.task.results.length : 0
    );
    const defaultWindowDays = batchSize > LARGE_BATCH_THRESHOLD ? DEFAULT_LARGE_WINDOW_DAYS : DEFAULT_SHORT_WINDOW_DAYS;
    let windowDays = defaultWindowDays;
    if (requestedWindowDays !== undefined && requestedWindowDays !== null && Number.isFinite(Number(requestedWindowDays)) && Number(requestedWindowDays) > 0) {
      windowDays = Number(requestedWindowDays) >= 3 ? 3 : 1;
    }
    return { windowDays, defaultWindowDays, batchSize };
  }

  function collectTimedRows(task) {
    const results = Array.isArray(task?.results) ? task.results : [];
    const sentRows = [];
    const unreachableWxids = new Set();
    const unreachableContactIds = new Set();
    let blockedCount = 0;
    let deletedCount = 0;
    let lastActivityMs = Date.parse(task?.completed_at || task?.updated_at || "") || 0;

    for (const row of results) {
      if (row?.status === "recipient_unreachable_skipped") {
        if (row.unreachable_kind === "blocked") blockedCount += 1;
        else if (row.unreachable_kind === "deleted") deletedCount += 1;
        const skippedWxid = String(row.contact?.wxid || "").trim();
        if (skippedWxid) unreachableWxids.add(skippedWxid);
        const skippedId = String(row.id || row.contact?.id || "").trim();
        if (skippedId) unreachableContactIds.add(skippedId);
        continue;
      }
      if (row?.status === "sent_verified") {
        const sentAtMs = Date.parse(row.verified_at || row.updated_at || "");
        if (Number.isFinite(sentAtMs) && sentAtMs > lastActivityMs) lastActivityMs = sentAtMs;
        sentRows.push({
          row,
          contactId: String(row.id || row.contact?.id || ""),
          displayName: contactDisplayName(row),
          wxid: String(row.contact?.wxid || "").trim(),
          sentAtMs: Number.isFinite(sentAtMs) ? sentAtMs : null,
          outreach: String(row.message || task?.script || "").trim()
        });
      }
    }
    return { sentRows, unreachableWxids, unreachableContactIds, blockedCount, deletedCount, lastActivityMs };
  }

  async function scanReceiptsBatch(targets) {
    const minByWxid = new Map();
    let minSentSec = Infinity;
    for (const target of targets) {
      if (target.accountMismatch) continue;
      const rows = Array.isArray(target.sentRows)
        ? target.sentRows
        : (Array.isArray(target.collected?.sentRows) ? target.collected.sentRows : []);
      for (const item of rows) {
        if (!item.wxid || !Number.isFinite(item.sentAtMs)) continue;
        const sec = Math.floor(item.sentAtMs / 1000);
        if (sec < minSentSec) minSentSec = sec;
        const prev = minByWxid.get(item.wxid);
        if (prev === undefined || sec < prev) minByWxid.set(item.wxid, sec);
      }
    }
    const requests = [...minByWxid.entries()].map(([wxid, sinceSec]) => ({ wxid, sinceSec }));
    if (scanReceiptsAsync) {
      try {
        return await scanReceiptsAsync({
          minSentSec: Number.isFinite(minSentSec) ? minSentSec : null,
          requests
        });
      } catch {
        return { dbAvailable: true, sessionsOk: false, messagesByWxid: {} };
      }
    }
    const receipts = getReceipts?.();
    if (!receipts?.available?.()) {
      return { dbAvailable: false, sessionsOk: false, messagesByWxid: {} };
    }
    if (!requests.length || !Number.isFinite(minSentSec)) {
      return { dbAvailable: true, sessionsOk: true, messagesByWxid: {} };
    }
    const sessions = receipts.recentSessions?.(minSentSec);
    if (!Array.isArray(sessions)) {
      return { dbAvailable: true, sessionsOk: false, messagesByWxid: {} };
    }
    const sessionByUser = new Map();
    for (const session of sessions) {
      if (session?.username) sessionByUser.set(String(session.username), Number(session.lastTimestamp || 0));
    }
    const activeRequests = [];
    for (const req of requests) {
      const lastTs = sessionByUser.get(req.wxid);
      if (lastTs === undefined || lastTs < req.sinceSec) continue;
      activeRequests.push({ username: req.wxid, sinceSeconds: req.sinceSec });
    }
    if (!activeRequests.length) {
      return { dbAvailable: true, sessionsOk: true, messagesByWxid: {} };
    }
    const messagesByWxid = loadMessagesBatch(receipts, activeRequests);
    if (!messagesByWxid || typeof messagesByWxid !== "object") {
      return { dbAvailable: true, sessionsOk: false, messagesByWxid: {} };
    }
    return { dbAvailable: true, sessionsOk: true, messagesByWxid };
  }

  async function computeTaskReport(entry, sentTimesByWxid, { refreshDb = true, runAi = false, windowDays = undefined, batchScan = null } = {}) {
    const { record, task } = entry;
    const currentAccount = String(getAccount() || "");
    const accountMismatch = Boolean(record?.accountName && currentAccount && record.accountName !== currentAccount);
    const collected = entry.collected || collectTimedRows(task);
    const { sentRows, unreachableWxids = new Set(), blockedCount, deletedCount, lastActivityMs } = collected;
    const { windowDays: resolvedWindowDays, defaultWindowDays } = resolveWindowConfig(entry, collected, windowDays);
    const windowMs = resolvedWindowDays * 86_400_000;
    const cached = readCache(record.id);

    const excludedContacts = Array.isArray(task?.excluded_contacts) ? task.excluded_contacts : [];
    const earlierBlockedCount = excludedContacts.filter((item) => item?.reason_code === "recipient_blocked_before").length;
    const earlierDeletedCount = excludedContacts.filter((item) => item?.reason_code === "recipient_deleted_before").length;
    const earlierExcludedCount = earlierBlockedCount + earlierDeletedCount;

    const sentCount = sentRows.length;
    const attemptedCount = sentCount + blockedCount + deletedCount;
    const blockRate = attemptedCount > 0 ? blockedCount / attemptedCount : 0;
    const unreachableRate = attemptedCount > 0 ? (blockedCount + deletedCount) / attemptedCount : 0;
    const health = blockRate >= 0.03 ? "high" : blockRate >= 0.01 ? "watch" : "normal";

    const startedAt = String(task?.started_at || record?.startedAt || "");
    const startedMs = Date.parse(startedAt);
    const validDuration = Number.isFinite(startedMs) && lastActivityMs >= startedMs ? lastActivityMs - startedMs : 0;
    const avgPerHour = validDuration >= 1000 && sentCount > 0
      ? Math.round((sentCount / (validDuration / 3_600_000)) * 10) / 10
      : 0;

    const executionTiming = {
      startedAt,
      lastActivityAt: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : "",
      durationMs: validDuration,
      avgPerHour
    };
    const unreachable = {
      blockedCount,
      deletedCount,
      earlierBlockedCount,
      earlierDeletedCount,
      earlierExcludedCount,
      attemptedCount,
      blockRate,
      unreachableRate,
      health
    };

    let dbAvailable = !accountMismatch;
    let dbNotice = "";
    if (accountMismatch) {
      dbNotice = "当前微信账号与该任务账号不一致，切换回原账号后可查看反馈与询盘。";
    } else if (batchScan) {
      dbAvailable = Boolean(batchScan.dbAvailable);
      if (!dbAvailable) {
        dbNotice = "请保持当前微信登录并完成联系人同步，即可自动统计反馈、询盘与响应时效。";
      } else if (!batchScan.sessionsOk) {
        dbAvailable = false;
        dbNotice = "微信聊天数据库暂时不可读，请确认微信处于登录状态后点击刷新。";
      }
    } else if (!scanReceiptsAsync) {
      const receipts = getReceipts?.();
      dbAvailable = Boolean(receipts?.available?.());
      if (!dbAvailable) {
        dbNotice = "请保持当前微信登录并完成联系人同步，即可自动统计反馈、询盘与响应时效。";
      }
    }

    const cachedByContact = cached?.byContact && typeof cached.byContact === "object" ? cached.byContact : {};
    let replyRecords = null;

    if (dbAvailable && refreshDb && batchScan?.sessionsOk) {
      const validTimedRows = sentRows.filter((item) => item.wxid && !unreachableWxids.has(item.wxid) && Number.isFinite(item.sentAtMs));
      const messagesByWxid = batchScan.messagesByWxid || {};
      replyRecords = [];
      for (const item of validTimedRows) {
        const sentSec = Math.floor(item.sentAtMs / 1000);
        const messages = messagesByWxid[item.wxid];
        if (!Array.isArray(messages) || !messages.length) continue;
        const nextSentMs = nextTouchAfter(sentTimesByWxid, item.wxid, item.sentAtMs);
        const windowEndMs = nextSentMs ? Math.min(item.sentAtMs + windowMs, nextSentMs) : item.sentAtMs + windowMs;
        const windowEndSec = Math.ceil(windowEndMs / 1000);
        const incoming = messages.filter((msg) => msg
          && msg.sender === item.wxid
          && Number(msg.createTime) >= sentSec
          && Number(msg.createTime) < windowEndSec
          && !SYSTEM_MESSAGE_TYPES.has(Number(msg.localType)));
        if (!incoming.length) continue;
            const firstReplyAtMs = Number(incoming[0].createTime) * 1000;
            const lastReplyAtMs = Number(incoming.at(-1).createTime) * 1000;
            const latencyMs = Math.max(0, firstReplyAtMs - item.sentAtMs);
            const textSnippets = incoming
              .filter((msg) => Number(msg.localType) === 1 && String(msg.content || "").trim())
              .map((msg) => String(msg.content).replace(/\s+/g, " ").trim().slice(0, 300));
            const mediaKinds = [...new Set(incoming
              .filter((msg) => Number(msg.localType) !== 1)
              .map((msg) => MEDIA_LABELS.get(Number(msg.localType)) || "非文字"))];
            const replyHash = sha256(JSON.stringify(incoming.map((msg) => [
              msg.createTime,
              msg.localType,
              String(msg.content || "").slice(0, 200)
            ])));
            const previous = cachedByContact[item.contactId];
            let triage;
            if (previous && previous.replyHash === replyHash && previous.classifiedBy === "ai") {
              triage = {
                category: previous.category,
                summary: previous.summary,
                classifiedBy: "ai"
              };
            } else {
              triage = classifyByRules(textSnippets, mediaKinds);
            }
            replyRecords.push({
              contactId: item.contactId,
              displayName: item.displayName,
              sentAtMs: item.sentAtMs,
              sentAt: new Date(item.sentAtMs).toISOString(),
              firstReplyAtMs,
              firstReplyAt: new Date(firstReplyAtMs).toISOString(),
              lastReplyAt: new Date(lastReplyAtMs).toISOString(),
              latencyMs,
              textSnippets,
              mediaKinds,
              replyCount: incoming.length,
              replyHash,
              outreach: item.outreach,
              excerpt: textSnippets[0] || `发来${mediaKinds.join("、") || "非文字"}消息`,
              category: triage.category,
              summary: triage.summary,
              classifiedBy: triage.classifiedBy
            });
      }
    }

    let fromCache = false;
    if (replyRecords === null && Array.isArray(cached?.leads)) {
      if (cached.version === 2 && cached.windowDays === resolvedWindowDays) {
        replyRecords = cached.leads.map((lead) => ({ ...lead }));
        fromCache = true;
      } else if (Number(cached.windowDays || 7) > resolvedWindowDays) {
        replyRecords = cached.leads
          .filter((lead) => Number(lead.latencyMs || 0) < windowMs)
          .map((lead) => ({ ...lead }));
        fromCache = true;
      }
    }

    let aiError = "";
    if (dbAvailable && runAi && Array.isArray(replyRecords) && replyRecords.length > 0 && classifyInquiries) {
      const candidates = replyRecords.filter((lead) => lead.textSnippets?.length > 0 && lead.classifiedBy !== "ai");
      for (let offset = 0; offset < candidates.length; offset += AI_BATCH_SIZE) {
        const batch = candidates.slice(offset, offset + AI_BATCH_SIZE);
        try {
          const response = await classifyInquiries({
            items: batch.map((lead) => ({
              id: lead.contactId,
              outreach: lead.outreach,
              replies: lead.textSnippets
            }))
          });
          const byId = new Map((response?.items || []).map((row) => [String(row.id), row]));
          for (const lead of batch) {
            const matched = byId.get(lead.contactId);
            if (matched) {
              lead.category = matched.category;
              lead.summary = matched.summary || lead.summary;
              lead.classifiedBy = "ai";
            }
          }
          // Persist after each batch so already-billed AI classifications stay cached if a later batch fails.
          const nextByContact = { ...cachedByContact };
          for (const lead of replyRecords) {
            nextByContact[lead.contactId] = {
              replyHash: lead.replyHash,
              category: lead.category,
              summary: lead.summary,
              classifiedBy: lead.classifiedBy
            };
          }
          writeCache(record.id, {
            version: 2,
            taskId: record.id,
            windowDays: resolvedWindowDays,
            scannedAt: new Date(now()).toISOString(),
            byContact: nextByContact,
            leads: replyRecords
          });
        } catch (error) {
          aiError = String(error?.message || "AI 询盘识别暂时不可用，当前先展示规则初筛结果。");
          break;
        }
      }
    }

    if (dbAvailable && refreshDb && Array.isArray(replyRecords)) {
      const nextByContact = { ...cachedByContact };
      for (const lead of replyRecords) {
        nextByContact[lead.contactId] = {
          replyHash: lead.replyHash,
          category: lead.category,
          summary: lead.summary,
          classifiedBy: lead.classifiedBy
        };
      }
      writeCache(record.id, {
        version: 2,
        taskId: record.id,
        windowDays: resolvedWindowDays,
        scannedAt: new Date(now()).toISOString(),
        byContact: nextByContact,
        leads: replyRecords
      });
    }

    const hasFeedbackData = Array.isArray(replyRecords);
    const leads = hasFeedbackData
      ? replyRecords
          .map(({ outreach: _outreach, ...publicLead }) => publicLead)
          .sort((left, right) => {
            const rank = (cat) => (cat === "inquiry" ? 0 : cat === "feedback" ? 1 : 2);
            const diff = rank(left.category) - rank(right.category);
            return diff !== 0 ? diff : Number(right.firstReplyAtMs || 0) - Number(left.firstReplyAtMs || 0);
          })
      : [];

    const feedbackCount = hasFeedbackData ? leads.length : null;
    const inquiryCount = hasFeedbackData ? leads.filter((item) => item.category === "inquiry").length : null;
    const negativeCount = hasFeedbackData ? leads.filter((item) => item.category === "negative").length : null;
    const pendingAiCount = hasFeedbackData
      ? leads.filter((item) => item.textSnippets?.length > 0 && item.classifiedBy !== "ai").length
      : 0;
    const aiAnalyzedCount = hasFeedbackData
      ? leads.filter((item) => item.classifiedBy === "ai").length
      : 0;

    const feedbackRate = hasFeedbackData && sentCount > 0 ? feedbackCount / sentCount : hasFeedbackData ? 0 : null;
    const inquiryRate = hasFeedbackData && sentCount > 0 ? inquiryCount / sentCount : hasFeedbackData ? 0 : null;

    let responseTiming = null;
    let sendSlots = [];
    let bestSlot = null;
    if (hasFeedbackData) {
      const latencies = leads.map((item) => Number(item.latencyMs || 0)).sort((a, b) => a - b);
      const buckets = { within10m: 0, within1h: 0, within6h: 0, within24h: 0, within72h: 0, over72h: 0 };
      for (const ms of latencies) {
        if (ms <= 600_000) buckets.within10m += 1;
        else if (ms <= 3_600_000) buckets.within1h += 1;
        else if (ms <= 21_600_000) buckets.within6h += 1;
        else if (ms <= 86_400_000) buckets.within24h += 1;
        else if (ms <= 259_200_000) buckets.within72h += 1;
        else buckets.over72h += 1;
      }
      const totalLatency = latencies.reduce((sum, value) => sum + value, 0);
      responseTiming = {
        avgLatencyMs: latencies.length ? Math.round(totalLatency / latencies.length) : null,
        medianLatencyMs: median(latencies),
        buckets
      };

      const slotMap = new Map(SEND_SLOTS.map((slot) => [slot.key, {
        key: slot.key, label: slot.label, sent: 0, feedback: 0, inquiry: 0, feedbackRate: 0
      }]));
      const leadByContact = new Map(leads.map((lead) => [lead.contactId, lead]));
      for (const item of sentRows) {
        if (!Number.isFinite(item.sentAtMs)) continue;
        const slot = slotMap.get(slotForTimestamp(item.sentAtMs));
        slot.sent += 1;
        const lead = leadByContact.get(item.contactId);
        if (lead) {
          slot.feedback += 1;
          if (lead.category === "inquiry") slot.inquiry += 1;
        }
      }
      sendSlots = [...slotMap.values()].filter((slot) => slot.sent > 0).map((slot) => ({
        ...slot,
        feedbackRate: slot.sent > 0 ? slot.feedback / slot.sent : 0
      }));
      const qualified = sendSlots.filter((slot) => slot.sent >= 5 && slot.feedback > 0);
      const pool = qualified.length ? qualified : sendSlots.filter((slot) => slot.feedback > 0);
      if (pool.length) {
        bestSlot = [...pool].sort((a, b) => (b.feedbackRate - a.feedbackRate) || (b.inquiry - a.inquiry) || (b.feedback - a.feedback))[0];
      }
    }

    return {
      taskId: record.id,
      title: record.title || "精准触达",
      started: Boolean(task),
      sentCount,
      feedbackCount,
      feedbackRate,
      inquiryCount,
      inquiryRate,
      negativeCount,
      pendingAiCount,
      aiAnalyzedCount,
      dbAvailable,
      dbNotice,
      fromCache,
      aiError,
      scannedAt: hasFeedbackData ? (cached?.scannedAt || new Date(now()).toISOString()) : "",
      windowDays: resolvedWindowDays,
      defaultWindowDays,
      unreachable,
      executionTiming,
      responseTiming,
      sendSlots,
      bestSlot,
      leads
    };
  }

  async function runGetReport({ taskId = "", refreshDb = true, runAi = false, windowDays = undefined } = {}) {
    const account = String(getAccount() || "");
    const loadedTasks = loadTouchTasksForAccount(account);
    const sentTimesByWxid = buildNextTouchIndex(loadedTasks);

    if (taskId) {
      const target = loadedTasks.find((entry) => entry.record.id === taskId);
      if (!target) return { ok: false, error: "未找到对应的触达任务。" };
      const collected = collectTimedRows(target.task);
      const accountMismatch = Boolean(target.record?.accountName && account && target.record.accountName !== account);
      const batchScan = refreshDb ? await scanReceiptsBatch([{ ...collected, accountMismatch }]) : null;
      const report = await computeTaskReport(
        { ...target, collected },
        sentTimesByWxid,
        { refreshDb, runAi, windowDays, batchScan }
      );
      return {
        ok: true,
        taskId,
        report,
        overview: {
          sent: report.sentCount,
          feedback: report.feedbackCount ?? 0,
          inquiry: report.inquiryCount ?? 0,
          negative: report.negativeCount ?? 0,
          blocked: report.unreachable.blockedCount,
          deleted: report.unreachable.deletedCount,
          dbAvailable: report.dbAvailable,
          dbNotice: report.dbNotice
        }
      };
    }

    const enriched = loadedTasks.map((entry) => {
      const collected = collectTimedRows(entry.task);
      const accountMismatch = Boolean(entry.record?.accountName && account && entry.record.accountName !== account);
      return { ...entry, collected, accountMismatch };
    });
    const batchScan = refreshDb ? await scanReceiptsBatch(enriched) : null;

    const tasks = {};
    const unreachableContactIds = new Set();
    const latestFeedbackByContact = new Map(); // contactId -> { category, ts }
    const recentCutoffMs = now() - 30 * 86_400_000;
    const overview = {
      sent: 0,
      feedback: 0,
      inquiry: 0,
      negative: 0,
      blocked: 0,
      deleted: 0,
      dbAvailable: true,
      dbNotice: "",
      hasFeedbackData: false,
      inquiryContactIds: []
    };

    for (const entry of enriched) {
      for (const cid of entry.collected?.unreachableContactIds || []) unreachableContactIds.add(cid);
      const report = await computeTaskReport(entry, sentTimesByWxid, { refreshDb, runAi, windowDays, batchScan });
      if (Array.isArray(report.leads)) {
        for (const lead of report.leads) {
          const cid = String(lead?.contactId || "").trim();
          if (!cid) continue;
          const ts = Date.parse(lead.lastReplyAt || lead.firstReplyAt || lead.sentAt || "") || entry.collected?.lastActivityMs || 0;
          const prev = latestFeedbackByContact.get(cid);
          if (!prev || ts >= prev.ts) {
            latestFeedbackByContact.set(cid, { category: lead.category, ts });
          }
        }
      }
      tasks[entry.record.id] = summarizeReport(report);
      overview.sent += report.sentCount;
      overview.blocked += report.unreachable.blockedCount;
      overview.deleted += report.unreachable.deletedCount;
      if (report.feedbackCount !== null) {
        overview.hasFeedbackData = true;
        overview.feedback += report.feedbackCount;
        overview.inquiry += report.inquiryCount || 0;
        overview.negative += report.negativeCount || 0;
      }
      if (!report.dbAvailable && report.dbNotice) {
        overview.dbAvailable = false;
        overview.dbNotice ||= report.dbNotice;
      }
    }
    if (!enriched.length) {
      if (batchScan) overview.dbAvailable = Boolean(batchScan.dbAvailable);
      else if (!scanReceiptsAsync) overview.dbAvailable = Boolean(getReceipts?.()?.available?.());
    }
    overview.inquiryContactIds = [...latestFeedbackByContact.entries()]
      .filter(([cid, info]) => info.category === "inquiry" && !unreachableContactIds.has(cid) && (info.ts <= 0 || info.ts >= recentCutoffMs))
      .sort((a, b) => b[1].ts - a[1].ts)
      .slice(0, 500)
      .map(([cid]) => cid);
    return { ok: true, overview, tasks };
  }

  function getReport({ taskId = "", refreshDb = true, runAi = false, windowDays = undefined } = {}) {
    const windowKey = windowDays !== undefined && windowDays !== null && Number.isFinite(Number(windowDays)) && Number(windowDays) > 0
      ? (Number(windowDays) >= 3 ? 3 : 1)
      : "auto";
    const key = `${String(taskId || "")}|${Boolean(refreshDb)}|${Boolean(runAi)}|${windowKey}`;
    const existing = inFlight.get(key);
    if (existing) return existing;
    const promise = runGetReport({ taskId, refreshDb, runAi, windowDays }).finally(() => {
      inFlight.delete(key);
    });
    inFlight.set(key, promise);
    return promise;
  }

  return { getReport };
}

module.exports = { createTouchReportService, classifyByRules };
