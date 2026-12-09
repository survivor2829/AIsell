// @ts-check
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { classifyByRules } = require("./touch-report.cjs");
const { handoffReasonLabel } = require("./auto-reply-contacts.cjs");
const { readContacts } = require("../../rpa/active_touch/state_machine.cjs");

const DEFAULT_WINDOW_DAYS = 7;
const MAX_WINDOW_DAYS = 90;
const MEDIA_LABELS = new Map([
  [3, "图片"],
  [34, "语音"],
  [43, "视频"],
  [47, "表情"],
  [49, "卡片/链接"]
]);

function clampDays(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_WINDOW_DAYS;
  return Math.max(1, Math.min(MAX_WINDOW_DAYS, Math.round(num)));
}

function readJsonSafe(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function readJsonlSafe(file) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const rows = [];
    for (const line of raw.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        rows.push(JSON.parse(trimmed));
      } catch { /* Ignore partial tail lines. */ }
    }
    return rows;
  } catch {
    return [];
  }
}

function median(values = []) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function roundPct(numerator, denominator) {
  if (!denominator || denominator <= 0) return null;
  return Math.round((numerator / denominator) * 1000) / 10;
}

function contactDisplayName(contact) {
  return String(contact?.remark || contact?.nickname || contact?.name || contact?.id || "未命名联系人");
}

function buildContactMaps(activeTouchDir, currentAccount) {
  const byId = new Map();
  const labelByWxid = new Map();
  const rows = readContacts(activeTouchDir);
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    if (currentAccount && row.wechatAccountId && String(row.wechatAccountId) !== currentAccount) continue;
    const id = String(row.id || row.wxid || row.wechatId || row.name || "").trim();
    const wxid = String(row.wxid || "").trim();
    const label = contactDisplayName(row);
    if (id) byId.set(id, { id, wxid, label });
    if (wxid && !labelByWxid.has(wxid)) labelByWxid.set(wxid, label);
  }
  return { byId, labelByWxid };
}

function isRealWxid(wxid) {
  return Boolean(wxid && !String(wxid).startsWith("visual-inbound-"));
}

function extractIncomingTriage(incoming = []) {
  const textSnippets = incoming
    .filter((msg) => Number(msg.localType) === 1 && String(msg.content || "").trim())
    .map((msg) => String(msg.content).replace(/\s+/gu, " ").trim().slice(0, 300));
  const mediaKinds = [...new Set(incoming
    .filter((msg) => Number(msg.localType) !== 1)
    .map((msg) => MEDIA_LABELS.get(Number(msg.localType)) || "非文字"))];
  return classifyByRules(textSnippets, mediaKinds);
}

function leadRank(category) {
  return category === "inquiry" ? 0 : category === "negative" ? 1 : 2;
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

function createModuleReportsService(options = {}) {
  const activeTouchDir = String(options.activeTouchDir || "");
  const autoReplyDir = String(options.autoReplyDir || "");
  const momentsDir = String(options.momentsDir || "");
  const getAccount = typeof options.getAccount === "function" ? options.getAccount : () => "";
  const getTasks = typeof options.getTasks === "function" ? options.getTasks : () => [];
  const readWorkflowTask = typeof options.readWorkflowTask === "function" ? options.readWorkflowTask : () => null;
  const getReceipts = typeof options.getReceipts === "function" ? options.getReceipts : () => null;
  const scanAutoReplyAsync = typeof options.scanAutoReplyAsync === "function" ? options.scanAutoReplyAsync : null;
  const scanMomentsAsync = typeof options.scanMomentsAsync === "function" ? options.scanMomentsAsync : null;
  const now = typeof options.now === "function" ? options.now : () => new Date();

  function collectTouchSentTimesSec(currentAccount, sinceMs) {
    const map = new Map();
    const tasks = (getTasks() || []).filter((task) => task?.type === "touch"
      && (!currentAccount || !task.accountName || task.accountName === currentAccount));
    for (const task of tasks) {
      const record = readWorkflowTask(task.id);
      if (!record || record.integrity_error || !Array.isArray(record.results)) continue;
      for (const row of record.results) {
        if (!row || row.status !== "sent_verified" || row.needs_internal_review === true) continue;
        const wxid = String(row.contact?.wxid || "").trim();
        if (!wxid) continue;
        const ms = Date.parse(row.verified_at || row.updated_at || "");
        if (!Number.isFinite(ms) || ms < sinceMs) continue;
        if (!map.has(wxid)) map.set(wxid, []);
        map.get(wxid).push(Math.floor(ms / 1000));
      }
    }
    return map;
  }

  function prepareAutoReplyInput({ days = DEFAULT_WINDOW_DAYS } = {}) {
    const windowDays = clampDays(days);
    const nowDate = now();
    const nowMs = nowDate.getTime();
    const sinceMs = nowMs - windowDays * 86_400_000;
    const sinceSec = Math.floor(sinceMs / 1000);
    const todayKey = nowDate.toISOString().slice(0, 10);
    const currentAccount = String(getAccount() || "").trim();

    const state = readJsonSafe(path.join(autoReplyDir, "auto-reply-state.json"), {}) || {};
    const recipientsDoc = readJsonSafe(path.join(autoReplyDir, "workflow-recipients.json"), {}) || {};
    const { byId } = buildContactMaps(activeTouchDir, currentAccount);

    const processed = state.processed && typeof state.processed === "object" ? state.processed : {};
    const guards = state.reply_guards && typeof state.reply_guards === "object" ? state.reply_guards : {};
    const contactStates = state.contact_states && typeof state.contact_states === "object" ? state.contact_states : {};
    const handoffReasonCounts = new Map();

    let handledCount = 0;
    let aiSentCount = 0;
    let answerCount = 0;
    let clarifyCount = 0;
    let handoffCount = 0;
    let silentCount = 0;
    let humanOwnedSkippedCount = 0;
    let issueCount = 0;
    const servedContactIds = new Set();
    const servedSendTimesByWxid = new Map();
    const contactIdByWxid = new Map();

    for (const entry of Object.values(processed)) {
      if (!entry || typeof entry !== "object") continue;
      const atMs = Date.parse(entry.at || "");
      if (!Number.isFinite(atMs) || atMs < sinceMs) continue;
      const status = String(entry.status || "");
      const action = String(entry.action || "");
      const contactId = String(entry.contact_id || "").trim();
      const contactInfo = byId.get(contactId);

      handledCount += 1;
      if (status === "sent_verified") {
        aiSentCount += 1;
        if (contactId) servedContactIds.add(contactId);
        if (action === "answer") answerCount += 1;
        else if (action === "clarify") clarifyCount += 1;
        if (contactInfo?.wxid && isRealWxid(contactInfo.wxid)) {
          const guardMs = guards[contactId]?.delivery_status === "sent_verified" ? Date.parse(guards[contactId].at || "") : NaN;
          const sendSec = Math.floor((Number.isFinite(guardMs) && Math.abs(guardMs - atMs) <= 600_000 ? guardMs : atMs) / 1000);
          if (!servedSendTimesByWxid.has(contactInfo.wxid)) servedSendTimesByWxid.set(contactInfo.wxid, []);
          servedSendTimesByWxid.get(contactInfo.wxid).push(sendSec);
          contactIdByWxid.set(contactInfo.wxid, { contactId, label: contactInfo.label, action });
        }
      } else if (status === "silent") {
        silentCount += 1;
      } else if (status === "human_owned_skipped") {
        humanOwnedSkippedCount += 1;
      } else if (["ai_failed", "outcome_unknown", "cancelled", "cancelled_after_handoff"].includes(status)) {
        issueCount += 1;
      }

      if (action === "handoff") {
        handoffCount += 1;
        const reasonKey = String(entry.reason_code || "unspecified");
        handoffReasonCounts.set(reasonKey, (handoffReasonCounts.get(reasonKey) || 0) + 1);
      }
    }

    const aiDecidedCount = aiSentCount + silentCount;
    const autonomousResolvedCount = Math.max(0, aiDecidedCount - handoffCount);
    const aiAutonomousRate = roundPct(autonomousResolvedCount, aiDecidedCount);
    const handoffRate = roundPct(handoffCount, aiDecidedCount);

    const heldIds = Object.entries(contactStates)
      .filter(([, cfg]) => cfg && cfg.human_owned === true)
      .map(([id]) => id);
    const heldCount = heldIds.length;
    const pendingFollowupCount = Array.isArray(state.manual_followups) ? state.manual_followups.length : 0;

    let enrolledCount = 0;
    const accountMap = recipientsDoc.accounts && typeof recipientsDoc.accounts === "object" ? recipientsDoc.accounts : {};
    if (currentAccount && Array.isArray(accountMap[currentAccount])) {
      enrolledCount = accountMap[currentAccount].length;
    } else if (!currentAccount) {
      enrolledCount = Object.values(accountMap).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0);
    }

    const diagRows = readJsonlSafe(path.join(autoReplyDir, "auto-reply-diagnostics.jsonl"));
    const genDurations = [];
    for (const row of diagRows) {
      if (!row || typeof row !== "object") continue;
      const tsMs = Date.parse(row.ts || "");
      if (!Number.isFinite(tsMs) || tsMs < sinceMs) continue;
      if ((row.event === "reply_decision" || row.event === "reply_send_finished") && Number.isFinite(Number(row.total_ms ?? row.duration_ms))) {
        genDurations.push(Math.max(0, Math.round(Number(row.total_ms ?? row.duration_ms))));
      }
    }

    const handoffReasons = [...handoffReasonCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([code, count]) => ({ code, label: handoffReasonLabel(code) || code, count }));

    const base = {
      windowDays,
      scannedAt: nowDate.toISOString(),
      handledCount,
      aiSentCount,
      answerCount,
      clarifyCount,
      handoffCount,
      silentCount,
      humanOwnedSkippedCount,
      issueCount,
      aiAutonomousRate,
      handoffRate,
      heldCount,
      pendingFollowupCount,
      enrolledCount,
      todayReplyCount: state.daily_date === todayKey ? Number(state.reply_count || 0) : 0,
      uniqueContactsServed: servedContactIds.size,
      recentAiGenMedianMs: median(genDurations),
      handoffReasons
    };

    const wxidSet = new Set(servedSendTimesByWxid.keys());
    for (const heldId of heldIds) {
      const wxid = byId.get(heldId)?.wxid || "";
      if (isRealWxid(wxid)) wxidSet.add(wxid);
    }

    return {
      base,
      sinceSec,
      servedSendTimesByWxid,
      contactIdByWxid,
      heldIds,
      byId,
      processed,
      neededWxids: [...wxidSet]
    };
  }

  function scanAutoReplySync(sinceSec, neededWxids) {
    const receipts = getReceipts();
    if (!Boolean(receipts?.available?.())) {
      return { dbAvailable: false, sessions: null, messagesByWxid: {} };
    }
    const sessions = receipts.recentSessions?.(sinceSec);
    if (!Array.isArray(sessions)) {
      return { dbAvailable: true, sessions: null, messagesByWxid: {} };
    }
    const activeSet = new Set();
    for (const s of sessions) {
      if (s?.username) activeSet.add(String(s.username));
    }
    const requests = neededWxids
      .filter((wxid) => activeSet.has(wxid))
      .map((wxid) => ({ username: wxid, sinceSeconds: sinceSec }));
    const messagesByWxid = (requests.length ? loadMessagesBatch(receipts, requests) : {}) || {};
    return { dbAvailable: true, sessions, messagesByWxid };
  }

  function finalizeAutoReplyReport(prepared, scan) {
    const { base, sinceSec, servedSendTimesByWxid, contactIdByWxid, heldIds, byId, processed } = prepared;
    if (!scan?.dbAvailable) {
      return {
        ...base,
        dbAvailable: false,
        dbNotice: "请保持当前微信登录并完成联系人同步，即可统计真实响应时效、客户追问与人工接管情况。",
        responseLatencyMedianSec: null,
        responseLatencyBuckets: null,
        engagedContacts: null,
        engagementRate: null,
        inquiryContacts: null,
        negativeContacts: null,
        heldFollowedUpCount: null,
        heldAwaitingCount: null,
        topLeads: []
      };
    }

    const sessions = scan.sessions;
    if (!Array.isArray(sessions)) {
      return {
        ...base,
        dbAvailable: false,
        dbNotice: "微信聊天数据库暂时不可读，请确认微信处于登录状态后点击刷新。",
        responseLatencyMedianSec: null,
        responseLatencyBuckets: null,
        engagedContacts: null,
        engagementRate: null,
        inquiryContacts: null,
        negativeContacts: null,
        heldFollowedUpCount: null,
        heldAwaitingCount: null,
        topLeads: []
      };
    }

    const sessionByUser = new Map();
    for (const s of sessions) {
      if (s?.username) sessionByUser.set(String(s.username), s);
    }

    const messagesByWxid = scan.messagesByWxid || {};
    const loadMessages = (wxid) => (Array.isArray(messagesByWxid[wxid]) ? messagesByWxid[wxid] : []);

    const latenciesSec = [];
    const buckets = { under1m: 0, under5m: 0, under30m: 0, over30m: 0 };
    let engagedContacts = 0;
    let inquiryContacts = 0;
    let negativeContacts = 0;
    const topLeads = [];

    for (const [wxid, sendSecs] of servedSendTimesByWxid.entries()) {
      if (!sessionByUser.has(wxid)) continue;
      const msgs = loadMessages(wxid);
      if (!msgs.length) continue;

      const sortedSends = [...sendSecs].sort((a, b) => a - b);
      for (const sendSec of sortedSends) {
        const priorIncoming = msgs.filter((m) => m.sender === wxid && Number(m.createTime) <= sendSec + 120 && Number(m.localType) !== 10000);
        const lastIncoming = priorIncoming.at(-1);
        const matchedOurReply = lastIncoming
          ? msgs.find((m) => m.sender && m.sender !== wxid && Number(m.createTime) >= Number(lastIncoming.createTime) && Math.abs(Number(m.createTime) - sendSec) <= 180)
          : null;
        if (lastIncoming && matchedOurReply) {
          const sec = Math.max(0, Number(matchedOurReply.createTime) - Number(lastIncoming.createTime));
          latenciesSec.push(sec);
          if (sec < 60) buckets.under1m += 1;
          else if (sec < 300) buckets.under5m += 1;
          else if (sec < 1800) buckets.under30m += 1;
          else buckets.over30m += 1;
        }
      }

      const firstSendSec = sortedSends[0];
      const followUpIncoming = msgs.filter((m) => m.sender === wxid && Number(m.createTime) > firstSendSec && Number(m.localType) !== 10000);
      if (followUpIncoming.length > 0) engagedContacts += 1;

      const allIncoming = msgs.filter((m) => m.sender === wxid && Number(m.localType) !== 10000);
      if (allIncoming.length > 0) {
        const triage = extractIncomingTriage(allIncoming);
        if (triage.category === "inquiry") inquiryContacts += 1;
        else if (triage.category === "negative") negativeContacts += 1;
        const meta = contactIdByWxid.get(wxid) || { contactId: wxid, label: wxid, action: "answer" };
        topLeads.push({
          contactId: meta.contactId,
          displayName: meta.label,
          category: triage.category,
          summary: triage.summary,
          action: meta.action,
          messageCount: allIncoming.length,
          lastMessageAt: new Date(Number(allIncoming.at(-1).createTime) * 1000).toISOString()
        });
      }
    }

    let heldFollowedUpCount = 0;
    let heldAwaitingCount = 0;
    const handoffTimeByContact = new Map();
    for (const entry of Object.values(processed)) {
      if (!entry || entry.action !== "handoff" || !entry.contact_id) continue;
      const ms = Date.parse(entry.at || "");
      if (!Number.isFinite(ms)) continue;
      const prev = handoffTimeByContact.get(entry.contact_id) || 0;
      if (ms > prev) handoffTimeByContact.set(entry.contact_id, ms);
    }
    for (const heldId of heldIds) {
      const info = byId.get(heldId);
      const wxid = info?.wxid || "";
      if (!isRealWxid(wxid) || !sessionByUser.has(wxid)) {
        heldAwaitingCount += 1;
        continue;
      }
      const handoffSec = handoffTimeByContact.has(heldId)
        ? Math.floor(handoffTimeByContact.get(heldId) / 1000)
        : sinceSec;
      const msgs = loadMessages(wxid);
      const hasHumanOutgoing = msgs.some((m) => m.sender && m.sender !== wxid && Number(m.createTime) >= handoffSec && Number(m.localType) !== 10000);
      if (hasHumanOutgoing) heldFollowedUpCount += 1;
      else heldAwaitingCount += 1;
    }

    topLeads.sort((a, b) => leadRank(a.category) - leadRank(b.category) || Date.parse(b.lastMessageAt) - Date.parse(a.lastMessageAt));

    return {
      ...base,
      dbAvailable: true,
      dbNotice: "",
      responseLatencyMedianSec: median(latenciesSec),
      responseLatencyBuckets: buckets,
      engagedContacts,
      engagementRate: roundPct(engagedContacts, servedSendTimesByWxid.size),
      inquiryContacts,
      negativeContacts,
      heldFollowedUpCount,
      heldAwaitingCount,
      topLeads: topLeads.slice(0, 20)
    };
  }

  function getAutoReplyReport(opts = {}) {
    const prepared = prepareAutoReplyInput(opts);
    return finalizeAutoReplyReport(prepared, scanAutoReplySync(prepared.sinceSec, prepared.neededWxids));
  }

  async function getAutoReplyReportAsync(opts = {}) {
    const prepared = prepareAutoReplyInput(opts);
    const scan = scanAutoReplyAsync
      ? await scanAutoReplyAsync({ sinceSec: prepared.sinceSec, wxids: prepared.neededWxids }).catch(() => ({ dbAvailable: true, sessions: null, messagesByWxid: {} }))
      : scanAutoReplySync(prepared.sinceSec, prepared.neededWxids);
    return finalizeAutoReplyReport(prepared, scan);
  }

  function prepareMomentsInput({ days = DEFAULT_WINDOW_DAYS } = {}) {
    const windowDays = clampDays(days);
    const nowDate = now();
    const nowMs = nowDate.getTime();
    const sinceMs = nowMs - windowDays * 86_400_000;
    const sinceSec = Math.floor(sinceMs / 1000);
    const currentAccount = String(getAccount() || "").trim();

    const publishState = readJsonSafe(path.join(momentsDir, "publish-state.json"), {}) || {};
    const attempts = Array.isArray(publishState.attempts) ? publishState.attempts : [];
    const tasks = (getTasks() || []).filter((task) => !currentAccount || !task.accountName || task.accountName === currentAccount);
    const publishTaskIds = new Set(tasks.filter((t) => t?.type === "publish").map((t) => String(t.id)));

    let publishCount = 0;
    let publishFailedCount = 0;
    let publishUnknownCount = 0;
    for (const attempt of attempts) {
      if (!attempt || typeof attempt !== "object") continue;
      if (publishTaskIds.size > 0 && attempt.workflow_task_id && !publishTaskIds.has(String(attempt.workflow_task_id))) continue;
      const tsMs = Date.parse(attempt.finished_at || attempt.resolved_at || attempt.started_at || "");
      if (!Number.isFinite(tsMs) || tsMs < sinceMs) continue;
      if (attempt.status === "verified" || attempt.status === "resolved_published") publishCount += 1;
      else if (attempt.status === "failed" || attempt.status === "resolved_not_published") publishFailedCount += 1;
      else if (attempt.status === "outcome_unknown") publishUnknownCount += 1;
    }

    let interactRunsCount = 0;
    let postsScannedCount = 0;
    let likesCount = 0;
    let commentsCount = 0;
    let commentSkippedCount = 0;

    const interactTasks = tasks.filter((t) => t?.type === "interact");
    for (const task of interactTasks) {
      const runs = Array.isArray(task.runs) ? task.runs : [];
      for (const run of runs) {
        const tsMs = Date.parse(run?.completedAt || "");
        if (Number.isFinite(tsMs) && tsMs >= sinceMs) interactRunsCount += 1;
      }
      const runDir = path.join(momentsDir, "planned_runs", String(task.id));
      let usedRunFiles = false;
      try {
        for (const name of fs.readdirSync(runDir)) {
          if (!name.endsWith(".json")) continue;
          const runDoc = readJsonSafe(path.join(runDir, name));
          if (!runDoc) continue;
          const tsMs = Date.parse(runDoc.updated_at || "");
          if (Number.isFinite(tsMs) && tsMs < sinceMs) continue;
          usedRunFiles = true;
          const m = runDoc.metrics || {};
          postsScannedCount += Number(m.processed_count || 0);
          likesCount += Number(m.liked_count || 0);
          commentsCount += Number(m.commented_count || 0);
          commentSkippedCount += Number(m.comment_skipped_count || 0);
        }
      } catch { /* planned_runs directory optional */ }
      if (!usedRunFiles && Number.isFinite(Date.parse(task.completedAt || task.startedAt || "")) && Date.parse(task.completedAt || task.startedAt) >= sinceMs) {
        postsScannedCount += Number(task.progress?.done || 0);
      }
    }

    if (interactTasks.length === 0) {
      const campaignDoc = readJsonSafe(path.join(momentsDir, "state.json"), {})?.moments_campaign;
      if (campaignDoc && Date.parse(campaignDoc.updated_at || campaignDoc.started_at || "") >= sinceMs) {
        interactRunsCount = 1;
        postsScannedCount = Number(campaignDoc.processed_count || 0);
        likesCount = Number(campaignDoc.liked_count || 0);
        commentsCount = Number(campaignDoc.commented_count || 0);
        commentSkippedCount = Number(campaignDoc.comment_skipped_count || 0);
      }
    }

    const base = {
      windowDays,
      scannedAt: nowDate.toISOString(),
      publishCount,
      publishFailedCount,
      publishUnknownCount,
      interactRunsCount,
      postsScannedCount,
      likesCount,
      commentsCount,
      commentSkippedCount
    };

    return { base, sinceMs, sinceSec, currentAccount };
  }

  function scanMomentsSync(sinceSec) {
    const receipts = getReceipts();
    if (!receipts?.available?.()) {
      return { dbAvailable: false, snap: null, sessions: null, messagesByWxid: {} };
    }
    const snap = receipts.momentsSnapshot?.(sinceSec);
    const sessions = receipts.recentSessions?.(sinceSec);
    if (!snap || !Array.isArray(sessions)) {
      return { dbAvailable: true, snap: null, sessions: null, messagesByWxid: {} };
    }
    const sessionByUser = new Map();
    for (const s of sessions) {
      if (s?.username) sessionByUser.set(String(s.username), s);
    }
    const minActionByWxid = new Map();
    const recordTrigger = (wxid, actionSec) => {
      if (!wxid || wxid === snap.selfUsername || !Number.isFinite(actionSec) || actionSec < sinceSec) return;
      const prev = minActionByWxid.get(wxid);
      if (prev === undefined || actionSec < prev) minActionByWxid.set(wxid, actionSec);
    };
    for (const post of Array.isArray(snap.ownPosts) ? snap.ownPosts : []) {
      for (const like of post.likes || []) recordTrigger(like.username, Number(like.createTime || post.createTime));
      for (const comment of post.comments || []) recordTrigger(comment.username, Number(comment.createTime || post.createTime));
    }
    for (const item of Array.isArray(snap.myInteractions) ? snap.myInteractions : []) {
      recordTrigger(item.authorUsername, Number(item.firstInteractionAt));
    }
    const requests = [];
    for (const [wxid, actionSec] of minActionByWxid.entries()) {
      const session = sessionByUser.get(wxid);
      if (session && Number(session.lastTimestamp) >= actionSec) {
        requests.push({ username: wxid, sinceSeconds: actionSec });
      }
    }
    const messagesByWxid = (requests.length ? loadMessagesBatch(receipts, requests) : {}) || {};
    return { dbAvailable: true, snap, sessions, messagesByWxid };
  }

  function finalizeMomentsReport(prepared, scan) {
    const { base, sinceMs, sinceSec, currentAccount } = prepared;
    if (!scan?.dbAvailable) {
      return {
        ...base,
        dbAvailable: false,
        dbNotice: "请保持当前微信登录并完成联系人同步，即可统计朋友圈获赞评论、互动回复与撬动的私聊咨询。",
        ownPostsCount: null,
        likesReceived: null,
        commentsReceived: null,
        verifiedLikesCount: null,
        verifiedCommentsCount: null,
        interactedFriendsCount: null,
        commentReplyBackCount: null,
        commentReplyBackRate: null,
        dmConversionsCount: null,
        dmInquiryCount: null,
        dmNegativeCount: null,
        dmMedianLatencySec: null,
        recentPosts: [],
        dmLeads: []
      };
    }

    const snap = scan.snap;
    const sessions = scan.sessions;
    if (!snap || !Array.isArray(sessions)) {
      return {
        ...base,
        dbAvailable: false,
        dbNotice: "微信朋友圈或聊天数据库暂时不可读，请确认微信处于登录状态后点击刷新。",
        ownPostsCount: null,
        likesReceived: null,
        commentsReceived: null,
        verifiedLikesCount: null,
        verifiedCommentsCount: null,
        interactedFriendsCount: null,
        commentReplyBackCount: null,
        commentReplyBackRate: null,
        dmConversionsCount: null,
        dmInquiryCount: null,
        dmNegativeCount: null,
        dmMedianLatencySec: null,
        recentPosts: [],
        dmLeads: []
      };
    }

    const { labelByWxid } = buildContactMaps(activeTouchDir, currentAccount);
    const labelFor = (wxid) => labelByWxid.get(wxid) || wxid;

    const ownPosts = Array.isArray(snap.ownPosts) ? snap.ownPosts : [];
    const myInteractions = Array.isArray(snap.myInteractions) ? snap.myInteractions : [];

    let likesReceived = 0;
    let commentsReceived = 0;
    const recentPosts = [...ownPosts]
      .sort((a, b) => Number(b.createTime || 0) - Number(a.createTime || 0))
      .map((post) => {
        const lCount = post.likes?.length || 0;
        const cCount = post.comments?.length || 0;
        likesReceived += lCount;
        commentsReceived += cCount;
        return {
          tid: post.tid,
          createTime: post.createTime,
          createdAt: new Date(Number(post.createTime || 0) * 1000).toISOString(),
          excerpt: String(post.text || "").replace(/\s+/gu, " ").trim().slice(0, 48) || "图片/视频朋友圈",
          likesCount: lCount,
          commentsCount: cCount,
          commenters: [...new Set((post.comments || []).map((c) => labelFor(c.username)))].slice(0, 5)
        };
      })
      .slice(0, 10);

    let verifiedLikesCount = 0;
    let verifiedCommentsCount = 0;
    const interactedFriends = new Set();
    let commentedPostCount = 0;
    let commentReplyBackCount = 0;

    for (const item of myInteractions) {
      verifiedLikesCount += Number(item.myLikesCount || 0);
      verifiedCommentsCount += Number(item.myCommentsCount || 0);
      if (item.authorUsername) interactedFriends.add(item.authorUsername);
      if (Number(item.myCommentsCount || 0) > 0) {
        commentedPostCount += 1;
        if (Array.isArray(item.replyBacks) && item.replyBacks.length > 0) commentReplyBackCount += 1;
      }
    }

    const triggerByWxid = new Map();
    const recordTrigger = (wxid, actionSec, source) => {
      if (!wxid || wxid === snap.selfUsername || !Number.isFinite(actionSec) || actionSec < sinceSec) return;
      const existing = triggerByWxid.get(wxid);
      if (!existing || actionSec < existing.actionSec) triggerByWxid.set(wxid, { actionSec, source });
    };
    for (const post of ownPosts) {
      for (const like of post.likes || []) recordTrigger(like.username, Number(like.createTime || post.createTime), "post_engagement");
      for (const comment of post.comments || []) recordTrigger(comment.username, Number(comment.createTime || post.createTime), "post_engagement");
    }
    for (const item of myInteractions) {
      recordTrigger(item.authorUsername, Number(item.firstInteractionAt), "campaign_interaction");
    }

    const sessionByUser = new Map();
    for (const s of sessions) {
      if (s?.username) sessionByUser.set(String(s.username), s);
    }
    const touchSentSecByWxid = collectTouchSentTimesSec(currentAccount, sinceMs);
    const messagesByWxid = scan.messagesByWxid || {};

    let dmConversionsCount = 0;
    let dmInquiryCount = 0;
    let dmNegativeCount = 0;
    const dmLatenciesSec = [];
    const dmLeads = [];

    for (const [wxid, trigger] of triggerByWxid.entries()) {
      const session = sessionByUser.get(wxid);
      if (!session || Number(session.lastTimestamp) < trigger.actionSec) continue;
      const msgs = messagesByWxid[wxid];
      if (!Array.isArray(msgs) || !msgs.length) continue;
      const incoming = msgs.filter((m) => m.sender === wxid && Number(m.createTime) >= trigger.actionSec && Number(m.localType) !== 10000);
      if (!incoming.length) continue;

      const firstIncomingSec = Number(incoming[0].createTime);
      const touchSends = touchSentSecByWxid.get(wxid) || [];
      const attributedToTouch = touchSends.some((touchSec) => touchSec >= trigger.actionSec && touchSec <= firstIncomingSec);
      if (attributedToTouch) continue;

      const triage = extractIncomingTriage(incoming);
      const latencySec = Math.max(0, firstIncomingSec - trigger.actionSec);
      dmConversionsCount += 1;
      dmLatenciesSec.push(latencySec);
      if (triage.category === "inquiry") dmInquiryCount += 1;
      else if (triage.category === "negative") dmNegativeCount += 1;
      dmLeads.push({
        wxid,
        displayName: labelFor(wxid),
        source: trigger.source,
        category: triage.category,
        summary: triage.summary,
        latencySec,
        firstReplyAt: new Date(firstIncomingSec * 1000).toISOString()
      });
    }

    dmLeads.sort((a, b) => leadRank(a.category) - leadRank(b.category) || Date.parse(b.firstReplyAt) - Date.parse(a.firstReplyAt));

    return {
      ...base,
      dbAvailable: true,
      dbNotice: "",
      ownPostsCount: ownPosts.length,
      likesReceived,
      commentsReceived,
      verifiedLikesCount,
      verifiedCommentsCount,
      interactedFriendsCount: interactedFriends.size,
      commentReplyBackCount,
      commentReplyBackRate: roundPct(commentReplyBackCount, commentedPostCount),
      dmConversionsCount,
      dmInquiryCount,
      dmNegativeCount,
      dmMedianLatencySec: median(dmLatenciesSec),
      recentPosts,
      dmLeads: dmLeads.slice(0, 20)
    };
  }

  function getMomentsReport(opts = {}) {
    const prepared = prepareMomentsInput(opts);
    return finalizeMomentsReport(prepared, scanMomentsSync(prepared.sinceSec));
  }

  async function getMomentsReportAsync(opts = {}) {
    const prepared = prepareMomentsInput(opts);
    const scan = scanMomentsAsync
      ? await scanMomentsAsync({ sinceSec: prepared.sinceSec }).catch(() => ({ dbAvailable: true, snap: null, sessions: null, messagesByWxid: {} }))
      : scanMomentsSync(prepared.sinceSec);
    return finalizeMomentsReport(prepared, scan);
  }

  return { getAutoReplyReport, getAutoReplyReportAsync, getMomentsReport, getMomentsReportAsync };
}

module.exports = { createModuleReportsService };
