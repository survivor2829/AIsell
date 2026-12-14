"use strict";

const { parentPort } = require("node:worker_threads");
const { receiptsForDataRoot } = require("../../rpa/wechat_db/wechat-db.cjs");

function handleTouchScan(payload = {}) {
  const receipts = receiptsForDataRoot(payload.dataRoot);
  if (!receipts?.available?.()) {
    return { dbAvailable: false, sessionsOk: false, messagesByWxid: {} };
  }
  const minSentSec = Number(payload.minSentSec);
  if (!Number.isFinite(minSentSec)) {
    return { dbAvailable: true, sessionsOk: true, messagesByWxid: {} };
  }
  const sessions = receipts.recentSessions?.(minSentSec);
  if (!Array.isArray(sessions)) {
    return { dbAvailable: true, sessionsOk: false, messagesByWxid: {} };
  }
  const sessionByUser = new Map();
  for (const s of sessions) {
    if (s?.username) sessionByUser.set(String(s.username), Number(s.lastTimestamp || 0));
  }
  const activeRequests = [];
  for (const item of Array.isArray(payload.requests) ? payload.requests : []) {
    const wxid = String(item?.wxid || "").trim();
    const sinceSec = Number(item?.sinceSec);
    if (!wxid || !Number.isFinite(sinceSec)) continue;
    const lastTs = sessionByUser.get(wxid);
    if (lastTs === undefined || lastTs < sinceSec) continue;
    activeRequests.push({ username: wxid, sinceSeconds: sinceSec });
  }
  if (!activeRequests.length) {
    return { dbAvailable: true, sessionsOk: true, messagesByWxid: {} };
  }
  const messagesByWxid = receipts.messagesForUsers?.(activeRequests);
  if (!messagesByWxid || typeof messagesByWxid !== "object") {
    return { dbAvailable: true, sessionsOk: false, messagesByWxid: {} };
  }
  return { dbAvailable: true, sessionsOk: true, messagesByWxid };
}

function handleAutoReplyScan(payload = {}) {
  const receipts = receiptsForDataRoot(payload.dataRoot);
  if (!receipts?.available?.()) {
    return { dbAvailable: false, sessions: null, messagesByWxid: {} };
  }
  const sinceSec = Number(payload.sinceSec) || 0;
  const sessions = receipts.recentSessions?.(sinceSec);
  if (!Array.isArray(sessions)) {
    return { dbAvailable: true, sessions: null, messagesByWxid: {} };
  }
  const activeSet = new Set();
  for (const s of sessions) {
    if (s?.username) activeSet.add(String(s.username));
  }
  const requests = [];
  for (const rawWxid of Array.isArray(payload.wxids) ? payload.wxids : []) {
    const wxid = String(rawWxid || "").trim();
    if (wxid && activeSet.has(wxid)) {
      requests.push({ username: wxid, sinceSeconds: sinceSec });
    }
  }
  const messagesByWxid = requests.length ? (receipts.messagesForUsers?.(requests) || {}) : {};
  return { dbAvailable: true, sessions, messagesByWxid };
}

function handleMomentsScan(payload = {}) {
  const receipts = receiptsForDataRoot(payload.dataRoot);
  if (!receipts?.available?.()) {
    return { dbAvailable: false, snap: null, sessions: null, messagesByWxid: {} };
  }
  const sinceSec = Number(payload.sinceSec) || 0;
  const snap = receipts.momentsSnapshot?.(sinceSec);
  const sessions = receipts.recentSessions?.(sinceSec);
  if (!snap || !Array.isArray(sessions)) {
    return { dbAvailable: true, snap: null, sessions: null, messagesByWxid: {} };
  }
  const sessionByUser = new Map();
  for (const s of sessions) {
    if (s?.username) sessionByUser.set(String(s.username), Number(s.lastTimestamp || 0));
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
    const lastTs = sessionByUser.get(wxid);
    if (lastTs !== undefined && lastTs >= actionSec) {
      requests.push({ username: wxid, sinceSeconds: actionSec });
    }
  }
  const messagesByWxid = requests.length ? (receipts.messagesForUsers?.(requests) || {}) : {};
  return { dbAvailable: true, snap, sessions, messagesByWxid };
}

const HANDLERS = {
  momentsTimelinePosts: ({ dataRoot }) => {
    const posts = receiptsForDataRoot(dataRoot)?.momentsTimelinePosts({ limit: 120 });
    return posts?.map(({ tid, text, isOwn, myLiked, myCommented }) => ({ tid, text, isOwn, myLiked, myCommented })) ?? null;
  },
  confirmSent: ({ dataRoot, username, sinceSeconds, part }) =>
    receiptsForDataRoot(dataRoot)?.confirmSent(username, sinceSeconds, part) ?? null,
  touchScan: handleTouchScan,
  autoReplyScan: handleAutoReplyScan,
  momentsScan: handleMomentsScan
};

if (parentPort) {
  parentPort.on("message", (msg) => {
    const id = msg?.id;
    try {
      const handler = HANDLERS[msg?.action];
      if (!handler) throw new Error(`Unknown wechat-db-worker action: ${String(msg?.action || "")}`);
      const result = handler(msg.payload);
      parentPort.postMessage({ id, ok: true, result });
    } catch (error) {
      parentPort.postMessage({ id, ok: false, error: String(error?.message || error || "worker_error") });
    }
  });
}
