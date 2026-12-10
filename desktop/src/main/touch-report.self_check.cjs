const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createTouchReportService } = require("./touch-report.cjs");

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xiaoxi-touch-report-"));
  try {
    const activeTouchDir = path.join(root, "active_touch");
    fs.mkdirSync(activeTouchDir, { recursive: true });

    const t1Sent1 = "2026-12-08T01:30:00.000Z"; // 09:30 local (UTC+8)
    const t1Sent2 = "2026-12-08T01:35:00.000Z";
    const t1Sent3 = "2026-12-08T01:40:00.000Z";
    const t1Sent4 = "2026-12-08T01:45:00.000Z";
    const t2Sent1 = "2026-12-08T03:00:00.000Z"; // Later send to wxid_1

    const tasks = [
      { id: "task-1", type: "touch", title: "1212机器人培训", accountName: "acct-a", startedAt: t1Sent1 },
      { id: "task-2", type: "touch", title: "第二轮跟进", accountName: "acct-a", startedAt: t2Sent1 }
    ];

    const taskStates = {
      "task-1": {
        id: "task-1",
        started_at: t1Sent1,
        completed_at: "2026-12-08T02:30:00.000Z",
        excluded_contacts: [{ reason_code: "recipient_blocked_before", contact: { id: "c0" } }],
        results: [
          {
            id: "c1", status: "sent_verified", verified_at: t1Sent1, message: "张总您好，邀请参加培训",
            contact: { id: "c1", remark: "张总-物业", wxid: "wxid_1" }
          },
          {
            id: "c2", status: "sent_verified", verified_at: t1Sent2, message: "李总您好，邀请参加培训",
            contact: { id: "c2", nickname: "李工", wxid: "wxid_2" }
          },
          {
            id: "c3", status: "sent_verified", verified_at: t1Sent3, message: "王总您好",
            contact: { id: "c3", name: "王总", wxid: "wxid_3" }
          },
          {
            id: "c4", status: "sent_verified", verified_at: t1Sent4, message: "赵总您好",
            contact: { id: "c4", name: "赵总", wxid: "wxid_4" }
          },
          {
            id: "c5", status: "recipient_unreachable_skipped", unreachable_kind: "blocked",
            contact: { id: "c5", name: "拉黑客户", wxid: "wxid_5" }
          },
          {
            id: "c6", status: "recipient_unreachable_skipped", unreachable_kind: "deleted",
            contact: { id: "c6", name: "删除客户", wxid: "wxid_6" }
          }
        ]
      },
      "task-2": {
        id: "task-2",
        started_at: t2Sent1,
        completed_at: "2026-12-08T03:05:00.000Z",
        results: [
          {
            id: "c1", status: "sent_verified", verified_at: t2Sent1, message: "张总，补充发您议程",
            contact: { id: "c1", remark: "张总-物业", wxid: "wxid_1" }
          }
        ]
      }
    };

    const t1Sec1 = Math.floor(Date.parse(t1Sent1) / 1000);
    const t1Sec2 = Math.floor(Date.parse(t1Sent2) / 1000);
    const t1Sec3 = Math.floor(Date.parse(t1Sent3) / 1000);
    const t1Sec4 = Math.floor(Date.parse(t1Sent4) / 1000);
    const t2Sec1 = Math.floor(Date.parse(t2Sent1) / 1000);

    let dbAvailable = true;
    const mockReceipts = {
      available: () => dbAvailable,
      // Note: unread is 0 across the board (simulating user opened & cleared red dot on phone!).
      recentSessions: () => [
        { username: "wxid_1", unread: 0, lastTimestamp: t2Sec1 + 180 },
        { username: "wxid_2", unread: 0, lastTimestamp: t1Sec2 + 600 },
        { username: "wxid_3", unread: 0, lastTimestamp: t1Sec3 + 120 },
        { username: "wxid_4", unread: 0, lastTimestamp: t1Sec4 + 48 * 3600 },
        { username: "wxid_5", unread: 0, lastTimestamp: t1Sec1 + 120 }
      ],
      messagesWith: (username) => {
        if (username === "wxid_1") {
          return [
            { createTime: t1Sec1 + 60, localType: 1, sender: "wxid_self", content: "张总您好" },
            // Reply before task-2 -> attributed to task-1!
            { createTime: t1Sec1 + 600, localType: 1, sender: "wxid_1", content: "多少钱一套？发份资料看看" },
            // System notices (10000 / 10002) -> ignored
            { createTime: t1Sec1 + 610, localType: 10000, sender: "wxid_1", content: "系统提示" },
            { createTime: t1Sec1 + 615, localType: 10002, sender: "wxid_1", content: "撤回了一条消息" },
            // Reply after task-2 -> attributed to task-2 ONLY, never task-1!
            { createTime: t2Sec1 + 180, localType: 1, sender: "wxid_1", content: "议程收到了，报名怎么弄" }
          ];
        }
        if (username === "wxid_2") {
          // Non-text voice + image replies only
          return [
            { createTime: t1Sec2 + 300, localType: 34, sender: "wxid_2", content: "" },
            { createTime: t1Sec2 + 600, localType: 3, sender: "wxid_2", content: "" }
          ];
        }
        if (username === "wxid_3") {
          return [{ createTime: t1Sec3 + 120, localType: 1, sender: "wxid_3", content: "暂时不需要，别发了" }];
        }
        if (username === "wxid_4") {
          // Outgoing + 10002 system notice + 48h reply (excluded by 1d default, included by 3d toggle)
          return [
            { createTime: t1Sec4 + 30, localType: 1, sender: "wxid_self", content: "赵总您好" },
            { createTime: t1Sec4 + 60, localType: 10002, sender: "wxid_4", content: "系统通知" },
            { createTime: t1Sec4 + 48 * 3600, localType: 1, sender: "wxid_4", content: "请问多少钱" }
          ];
        }
        if (username === "wxid_5") {
          return [{ createTime: t1Sec1 + 120, localType: 1, sender: "wxid_5", content: "拉黑后不应计入" }];
        }
        return [];
      }
    };

    let aiCalls = 0;
    let failAi = false;
    const service = createTouchReportService({
      activeTouchDir,
      getAccount: () => "acct-a",
      getTasks: () => tasks,
      readWorkflowTask: (id) => taskStates[id],
      getReceipts: () => mockReceipts,
      classifyInquiries: async ({ items }) => {
        aiCalls += 1;
        if (failAi) throw new Error("算力余额不足");
        return {
          items: items.map((item) => ({
            id: item.id,
            category: item.replies.some((text) => text.includes("不要")) ? "negative" : "inquiry",
            summary: item.replies[0].slice(0, 20)
          }))
        };
      }
    });

    // 1. Mobile-read / cleared-red-dot replies + non-text replies + cross-task dedupe + adaptive 1d default
    const res1 = await service.getReport({ taskId: "task-1", refreshDb: true, runAi: false });
    assert.equal(res1.ok, true);
    assert.equal(res1.report.windowDays, 1, "batches <= 1000 default to 1-day window");
    assert.equal(res1.report.defaultWindowDays, 1);
    assert.equal(res1.report.sentCount, 4);
    assert.equal(res1.report.feedbackCount, 3, "wxid_1, wxid_2 (voice/image), wxid_3 replied; wxid_4 48h reply is outside 1d default & 10002 ignored");
    assert.equal(res1.report.responseTiming.buckets.within10m, 3);
    assert.equal(res1.report.inquiryCount, 1, "rule triage marks wxid_1 as inquiry");
    assert.equal(res1.report.negativeCount, 1, "rule triage marks wxid_3 as negative");
    assert.equal(res1.report.unreachable.blockedCount, 1);
    assert.equal(res1.report.unreachable.deletedCount, 1);
    assert.equal(res1.report.unreachable.earlierExcludedCount, 1);
    const wx1Lead = res1.report.leads.find((lead) => lead.contactId === "c1");
    assert.equal(wx1Lead.replyCount, 1, "reply after task-2 must NOT be attributed to task-1");
    assert.equal(wx1Lead.latencyMs, 600_000);
    const wx2Lead = res1.report.leads.find((lead) => lead.contactId === "c2");
    assert.match(wx2Lead.summary, /语音.*图片/);

    // Explicit 3-day toggle picks up wxid_4's 48h reply; shrinking cached 3d -> 1d offline filters out >24h lead
    const res1ThreeDay = await service.getReport({ taskId: "task-1", refreshDb: true, runAi: false, windowDays: 3 });
    assert.equal(res1ThreeDay.report.windowDays, 3);
    assert.equal(res1ThreeDay.report.feedbackCount, 4, "3-day window includes wxid_4's 48h reply");
    assert.equal(res1ThreeDay.report.responseTiming.buckets.within72h, 1);
    const res1BackToOne = await service.getReport({ taskId: "task-1", refreshDb: false, runAi: false, windowDays: 1 });
    assert.equal(res1BackToOne.report.windowDays, 1);
    assert.equal(res1BackToOne.report.feedbackCount, 3, "shrinking cached 3d -> 1d excludes >24h leads");

    // Re-refresh task-1 with default 1d before testing AI on 1d leads
    await service.getReport({ taskId: "task-1", refreshDb: true, runAi: false });

    const res2 = await service.getReport({ taskId: "task-2", refreshDb: true, runAi: false });
    assert.equal(res2.report.feedbackCount, 1);
    assert.equal(res2.report.leads[0].latencyMs, 180_000, "task-2 attributes the post-t2 reply only");

    // 1b. Overview scan (taskId: "") exercises scanReceiptsBatch(enriched) cleanly without TypeError
    const overviewRes = await service.getReport({ taskId: "", refreshDb: true, runAi: false });
    assert.equal(overviewRes.ok, true);
    assert.equal(overviewRes.overview.sent, 5);
    assert.equal(overviewRes.overview.feedback, 4);
    assert.equal(overviewRes.tasks["task-1"].sentCount, 4);
    assert.equal(overviewRes.tasks["task-2"].sentCount, 1);

    // 2. AI inquiry classification + cache reuse (second call invokes AI 0 times)
    const aiRes1 = await service.getReport({ taskId: "task-1", refreshDb: true, runAi: true });
    assert.equal(aiCalls, 1, "text replies sent to AI once");
    assert.equal(aiRes1.report.aiAnalyzedCount, 2, "c1 and c3 have text replies; c2 is non-text");
    assert.equal(aiRes1.report.pendingAiCount, 0);

    const aiRes2 = await service.getReport({ taskId: "task-1", refreshDb: true, runAi: true });
    assert.equal(aiCalls, 1, "unchanged replies reuse cache and do NOT re-bill AI");
    assert.equal(aiRes2.report.aiAnalyzedCount, 2);

    // 3. Graceful AI fallback on task-2
    failAi = true;
    const aiFailRes = await service.getReport({ taskId: "task-2", refreshDb: true, runAi: true });
    assert.match(aiFailRes.report.aiError, /算力余额不足/);
    assert.equal(aiFailRes.report.feedbackCount, 1, "DB feedback is preserved when AI fails");
    assert.equal(aiFailRes.report.inquiryCount, 1, "rule fallback classifies inquiry");

    // 4. dbAvailable: false degradation for an uncached task
    dbAvailable = false;
    tasks.push({ id: "task-3", type: "touch", title: "离线任务", accountName: "acct-a", startedAt: t1Sent1 });
    taskStates["task-3"] = {
      id: "task-3",
      started_at: t1Sent1,
      completed_at: t2Sent1,
      results: [
        { id: "c10", status: "sent_verified", verified_at: t1Sent1, contact: { id: "c10", wxid: "wxid_10" } },
        { id: "c11", status: "recipient_unreachable_skipped", unreachable_kind: "blocked", contact: { id: "c11" } }
      ]
    };
    const degraded = await service.getReport({ taskId: "task-3", refreshDb: true, runAi: false });
    assert.equal(degraded.report.dbAvailable, false);
    assert.equal(degraded.report.feedbackCount, null, "never show fake zero when DB is unavailable");
    assert.equal(degraded.report.inquiryCount, null);
    assert.ok(degraded.report.dbNotice.length > 0);
    assert.equal(degraded.report.unreachable.blockedCount, 1, "unreachable still works offline");
    assert.ok(degraded.report.executionTiming.durationMs > 0);

    // 5. 8,000-contact synthetic benchmark (< 2000ms)
    dbAvailable = true;
    const bigResults = [];
    const baseMs = Date.parse("2026-12-08T00:00:00.000Z");
    const activeSessions = [];
    for (let i = 0; i < 8000; i += 1) {
      const wxid = `wxid_big_${i}`;
      const at = new Date(baseMs + i * 5000).toISOString();
      bigResults.push({
        id: `big-${i}`,
        status: "sent_verified",
        verified_at: at,
        message: "您好，邀请了解方案",
        contact: { id: `big-${i}`, name: `客户${i}`, wxid }
      });
      if (i < 120) {
        activeSessions.push({
          username: wxid,
          unread: 0,
          lastTimestamp: Math.floor((baseMs + i * 5000) / 1000) + (i === 1 ? 48 * 3600 : 120)
        });
      }
    }
    tasks.push({ id: "task-8k", type: "touch", title: "8000人触达", accountName: "acct-a", startedAt: new Date(baseMs).toISOString() });
    taskStates["task-8k"] = { id: "task-8k", started_at: new Date(baseMs).toISOString(), completed_at: new Date(baseMs + 8000 * 5000).toISOString(), results: bigResults };
    const bigService = createTouchReportService({
      activeTouchDir,
      getAccount: () => "acct-a",
      getTasks: () => [tasks.at(-1)],
      readWorkflowTask: (id) => taskStates[id],
      getReceipts: () => ({
        available: () => true,
        recentSessions: () => activeSessions,
        messagesWith: (username, sinceSec) => [{
          createTime: sinceSec + (username === "wxid_big_1" ? 48 * 3600 : 60),
          localType: 1,
          sender: username,
          content: "多少钱"
        }]
      })
    });
    const benchStart = Date.now();
    const bigRes = await bigService.getReport({ taskId: "task-8k", refreshDb: true, runAi: false });
    const elapsedMs = Date.now() - benchStart;
    assert.equal(bigRes.report.windowDays, 3, "batches > 1000 default to 3-day window");
    assert.equal(bigRes.report.defaultWindowDays, 3);
    assert.equal(bigRes.report.sentCount, 8000);
    assert.equal(bigRes.report.feedbackCount, 120);
    assert.equal(bigRes.report.inquiryCount, 120);
    assert.equal(bigRes.report.responseTiming.buckets.within72h, 1);
    assert.ok(elapsedMs < 2000, `8,000-contact report took ${elapsedMs}ms, expected < 2000ms`);

    // 6. Static UI regressions: click-gate on AI analyze & add-to-reply buttons, no >3d bucket, AI error surfaced
    const panelSrc = fs.readFileSync(path.join(__dirname, "../renderer/TouchReportPanel.tsx"), "utf8");
    const workflowSrc = fs.readFileSync(path.join(__dirname, "../renderer/WechatWorkflow.tsx"), "utf8");
    assert.match(panelSrc, /data-xiaoxi-workflow-save[^>]*onClick=\{onAnalyze\}/, "AI analyze button must carry data-xiaoxi-workflow-save");
    assert.match(panelSrc, /data-xiaoxi-workflow-save[\s\S]*onAddInquiriesToReply/, "Add-to-reply button must carry data-xiaoxi-workflow-save");
    assert.equal(panelSrc.includes("3 天以上回复"), false, "TouchReportPanel must not render 3 天以上回复");
    assert.match(workflowSrc, /analyzeTouchReport[\s\S]*?setReportActionError/, "WechatWorkflow must surface analyzeTouchReport errors");

    console.log(`touch-report self-check passed (8,000-contact scan: ${elapsedMs}ms)`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
