"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createModuleReportsService } = require("./module-reports.cjs");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-module-reports-"));
try {
  const activeTouchDir = path.join(root, "active_touch");
  const autoReplyDir = path.join(root, "auto_reply");
  const momentsDir = path.join(root, "moments");
  fs.mkdirSync(activeTouchDir, { recursive: true });
  fs.mkdirSync(autoReplyDir, { recursive: true });
  fs.mkdirSync(path.join(momentsDir, "planned_runs", "interact-1"), { recursive: true });

  const nowMs = Date.parse("2026-12-08T12:00:00Z");
  const nowSec = Math.floor(nowMs / 1000);
  const wxidAlice = "wxid_alice";
  const wxidBob = "wxid_bob";
  const wxidCharlie = "wxid_charlie";

  fs.writeFileSync(path.join(activeTouchDir, "contacts.json"), JSON.stringify([
    { id: "c-alice", wxid: wxidAlice, name: "王总", wechatAccountId: "acct_1" },
    { id: "c-bob", wxid: wxidBob, name: "李经理", wechatAccountId: "acct_1" },
    { id: "c-charlie", wxid: wxidCharlie, name: "张总", wechatAccountId: "acct_1" }
  ]));

  // Auto Reply persisted fixtures
  fs.writeFileSync(path.join(autoReplyDir, "workflow-recipients.json"), JSON.stringify({
    version: 1,
    accounts: { acct_1: [{ id: "c-alice" }, { id: "c-bob" }] }
  }));
  fs.writeFileSync(path.join(autoReplyDir, "auto-reply-state.json"), JSON.stringify({
    daily_date: "2026-12-08",
    reply_count: 3,
    processed: {
      fp1: { status: "sent_verified", action: "answer", contact_id: "c-alice", at: new Date((nowSec - 1800) * 1000).toISOString() },
      fp2: { status: "sent_verified", action: "handoff", reason_code: "explicit_human_request", contact_id: "c-bob", at: new Date((nowSec - 900) * 1000).toISOString() },
      fp3: { status: "silent", action: "silent", contact_id: "visual-inbound-abc", at: new Date((nowSec - 600) * 1000).toISOString() },
      fp_old: { status: "sent_verified", action: "answer", contact_id: "c-alice", at: new Date((nowSec - 40 * 86400) * 1000).toISOString() }
    },
    reply_guards: {
      "c-alice": { delivery_status: "sent_verified", at: new Date((nowSec - 1800) * 1000).toISOString() },
      "c-bob": { delivery_status: "sent_verified", at: new Date((nowSec - 900) * 1000).toISOString() }
    },
    contact_states: {
      "c-bob": { human_owned: true }
    },
    manual_followups: [{ contact_id: "c-bob" }]
  }));
  fs.writeFileSync(path.join(autoReplyDir, "auto-reply-diagnostics.jsonl"), [
    JSON.stringify({ ts: new Date((nowSec - 1800) * 1000).toISOString(), event: "reply_send_finished", duration_ms: 1200 }),
    JSON.stringify({ ts: new Date((nowSec - 900) * 1000).toISOString(), event: "reply_send_finished", total_ms: 1800 })
  ].join("\n") + "\n");

  // Moments persisted fixtures
  fs.writeFileSync(path.join(momentsDir, "publish-state.json"), JSON.stringify({
    attempts: [
      { workflow_task_id: "pub-1", status: "verified", finished_at: new Date((nowSec - 3600) * 1000).toISOString() },
      { workflow_task_id: "pub-2", status: "failed", finished_at: new Date((nowSec - 3000) * 1000).toISOString() }
    ]
  }));
  fs.writeFileSync(path.join(momentsDir, "planned_runs", "interact-1", "2026-12-08.json"), JSON.stringify({
    updated_at: new Date((nowSec - 1200) * 1000).toISOString(),
    metrics: { processed_count: 10, liked_count: 7, already_liked_count: 2, commented_count: 3, comment_skipped_count: 1, scroll_count: 4 }
  }));

  const taskTouchDir = path.join(activeTouchDir, "touch_touch-1");
  fs.mkdirSync(taskTouchDir, { recursive: true });
  const touchTaskRecord = {
    results: [{ status: "sent_verified", contact: { wxid: wxidCharlie }, verified_at: new Date((nowSec - 200) * 1000).toISOString() }]
  };

  let dbOnline = false;
  const mockReceipts = {
    available: () => dbOnline,
    recentSessions: () => [
      { username: wxidAlice, lastTimestamp: nowSec - 1500 },
      { username: wxidBob, lastTimestamp: nowSec - 300 },
      { username: wxidCharlie, lastTimestamp: nowSec - 100 }
    ],
    messagesWith: (username) => {
      if (username === wxidAlice) {
        return [
          { createTime: nowSec - 1820, localType: 1, sender: wxidAlice, content: "你们报价是多少？" },
          { createTime: nowSec - 1800, localType: 1, sender: "self", content: "马上发您资料" },
          { createTime: nowSec - 1500, localType: 1, sender: wxidAlice, content: "好的发我一份方案" }
        ];
      }
      if (username === wxidBob) {
        return [
          { createTime: nowSec - 930, localType: 1, sender: wxidBob, content: "能安排专人联系我吗" },
          { createTime: nowSec - 900, localType: 1, sender: "self", content: "已转人工经理" },
          { createTime: nowSec - 300, localType: 1, sender: "self", content: "王经理来加您微信对接" }
        ];
      }
      if (username === wxidCharlie) {
        return [
          { createTime: nowSec - 100, localType: 1, sender: wxidCharlie, content: "收到，发资料给我看看" }
        ];
      }
      return [];
    },
    momentsSnapshot: () => ({
      selfUsername: "self",
      ownPosts: [
        {
          tid: "t1",
          createTime: nowSec - 3600,
          text: "新款智能清洁机器人到货啦",
          likes: [{ username: wxidAlice, createTime: nowSec - 3500 }],
          comments: [{ username: wxidAlice, content: "多少钱？", createTime: nowSec - 3400 }]
        }
      ],
      myInteractions: [
        {
          tid: "t2",
          authorUsername: wxidCharlie,
          postCreateTime: nowSec - 4000,
          myLikesCount: 1,
          myCommentsCount: 1,
          firstInteractionAt: nowSec - 1200,
          firstCommentAt: nowSec - 1200,
          replyBacks: [{ username: wxidCharlie, content: "谢谢支持", createTime: nowSec - 1100, isAuthor: true }]
        }
      ]
    })
  };

  const svc = createModuleReportsService({
    activeTouchDir,
    autoReplyDir,
    momentsDir,
    getAccount: () => "acct_1",
    getTasks: () => [
      { id: "pub-1", type: "publish", accountName: "acct_1" },
      { id: "pub-2", type: "publish", accountName: "acct_1" },
      { id: "interact-1", type: "interact", accountName: "acct_1", runs: [{ completedAt: new Date((nowSec - 1200) * 1000).toISOString() }] },
      { id: "touch-1", type: "touch", accountName: "acct_1" }
    ],
    readWorkflowTask: (id) => (id === "touch-1" ? touchTaskRecord : null),
    getReceipts: () => mockReceipts,
    now: () => new Date(nowMs)
  });

  // 1. Offline degradation: SQLite metrics MUST be null (never 0)
  const offlineReply = svc.getAutoReplyReport({ days: 7 });
  assert.equal(offlineReply.dbAvailable, false);
  assert.ok(offlineReply.dbNotice);
  assert.equal(offlineReply.responseLatencyMedianSec, null);
  assert.equal(offlineReply.engagedContacts, null);
  assert.equal(offlineReply.heldFollowedUpCount, null);
  assert.equal(offlineReply.handledCount, 3);
  assert.equal(offlineReply.aiSentCount, 2);
  assert.equal(offlineReply.handoffCount, 1);
  assert.equal(offlineReply.heldCount, 1);
  assert.equal(offlineReply.enrolledCount, 2);
  assert.equal(offlineReply.recentAiGenMedianMs, 1500);

  const offlineMoments = svc.getMomentsReport({ days: 7 });
  assert.equal(offlineMoments.dbAvailable, false);
  assert.equal(offlineMoments.likesReceived, null);
  assert.equal(offlineMoments.dmConversionsCount, null);
  assert.equal(offlineMoments.publishCount, 1);
  assert.equal(offlineMoments.publishFailedCount, 1);
  assert.equal(offlineMoments.likesCount, 7);
  assert.equal(offlineMoments.commentsCount, 3);

  // 2. Online SQLite attribution
  dbOnline = true;
  const onlineReply = svc.getAutoReplyReport({ days: 7 });
  assert.equal(onlineReply.dbAvailable, true);
  assert.equal(onlineReply.responseLatencyMedianSec, 25); // median of [20s, 30s] = 25s
  assert.equal(onlineReply.responseLatencyBuckets.under1m, 2);
  assert.equal(onlineReply.engagedContacts, 1); // Alice followed up
  assert.equal(onlineReply.engagementRate, 50); // 1/2
  assert.equal(onlineReply.inquiryContacts, 1); // Alice asked 报价/方案
  assert.equal(onlineReply.heldFollowedUpCount, 1); // Bob received manual outgoing message after handoff
  assert.equal(onlineReply.heldAwaitingCount, 0);
  assert.equal(onlineReply.topLeads[0].displayName, "王总");
  assert.equal(onlineReply.topLeads[0].category, "inquiry");

  const onlineMoments = svc.getMomentsReport({ days: 7 });
  assert.equal(onlineMoments.dbAvailable, true);
  assert.equal(onlineMoments.ownPostsCount, 1);
  assert.equal(onlineMoments.likesReceived, 1);
  assert.equal(onlineMoments.commentsReceived, 1);
  assert.equal(onlineMoments.commentReplyBackCount, 1);
  assert.equal(onlineMoments.commentReplyBackRate, 100);
  // Alice's post_engagement triggered before Alice's messages at nowSec-1820/-1500;
  // Charlie was sent a Touch at nowSec-200 between interaction (-1200) and reply (-100), so Touch double-attribution guard excludes Charlie!
  assert.equal(onlineMoments.dmConversionsCount, 1);
  assert.equal(onlineMoments.dmInquiryCount, 1);
  assert.equal(onlineMoments.dmLeads.length, 1);
  assert.equal(onlineMoments.dmLeads[0].displayName, "王总");

  console.log("module-reports self-check passed");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
