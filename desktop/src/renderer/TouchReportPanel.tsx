import { useState } from "react";
import { Ban, Bot, Check, Clock3, Copy, MessageSquareText, RefreshCw, Repeat2, Sparkles, TrendingUp } from "lucide-react";

export type TouchReportLead = {
  contactId: string;
  displayName: string;
  sentAt: string;
  firstReplyAt: string;
  lastReplyAt: string;
  latencyMs: number;
  textSnippets: string[];
  mediaKinds: string[];
  replyCount: number;
  excerpt: string;
  category: "inquiry" | "feedback" | "negative";
  summary: string;
  classifiedBy: "ai" | "rule";
};

export type TouchReportData = {
  taskId: string;
  title: string;
  started: boolean;
  sentCount: number;
  feedbackCount: number | null;
  feedbackRate: number | null;
  inquiryCount: number | null;
  inquiryRate: number | null;
  negativeCount: number | null;
  pendingAiCount: number;
  aiAnalyzedCount: number;
  dbAvailable: boolean;
  dbNotice: string;
  fromCache?: boolean;
  aiError?: string;
  scannedAt: string;
  windowDays: number;
  defaultWindowDays?: number;
  unreachable: {
    blockedCount: number;
    deletedCount: number;
    earlierBlockedCount: number;
    earlierDeletedCount: number;
    earlierExcludedCount: number;
    attemptedCount: number;
    blockRate: number;
    unreachableRate: number;
    health: "normal" | "watch" | "high";
  };
  executionTiming: {
    startedAt: string;
    lastActivityAt: string;
    durationMs: number;
    avgPerHour: number;
  };
  responseTiming: {
    avgLatencyMs: number | null;
    medianLatencyMs: number | null;
    buckets: {
      within10m?: number;
      within1h: number;
      within6h?: number;
      within24h: number;
      within72h: number;
      over72h: number;
    };
  } | null;
  sendSlots: Array<{
    key: string;
    label: string;
    sent: number;
    feedback: number;
    inquiry: number;
    feedbackRate: number;
  }>;
  bestSlot: {
    key: string;
    label: string;
    sent: number;
    feedback: number;
    inquiry: number;
    feedbackRate: number;
  } | null;
  leads: TouchReportLead[];
};

export type TouchReportOverview = {
  sent: number;
  feedback: number;
  inquiry: number;
  negative: number;
  blocked: number;
  deleted: number;
  dbAvailable: boolean;
  dbNotice: string;
  hasFeedbackData?: boolean;
  inquiryContactIds?: string[];
};

export function formatReportPercent(rate: number | null | undefined) {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatReportDuration(ms: number | null | undefined) {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  const totalMinutes = Math.round(ms / 60_000);
  if (totalMinutes < 1) return "1 分钟内";
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours < 24) return mins ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

function formatReplyTime(iso: string) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

const CATEGORY_META: Record<TouchReportLead["category"], { label: string; tone: string }> = {
  inquiry: { label: "有效询盘", tone: "is-inquiry" },
  feedback: { label: "普通反馈", tone: "is-feedback" },
  negative: { label: "明确拒绝", tone: "is-negative" }
};

export function TouchReportPanel({
  report,
  loading,
  analyzing,
  actionError = "",
  onRefresh,
  onAnalyze,
  onChangeWindow,
  onOpenCleanup,
  followupBusy = false,
  planLocked = false,
  canFollowupWhileReplying = false,
  eligibleInquiryIds = [],
  newRecipientInquiryIds = [],
  onAddInquiriesToReply,
  onFollowupInquiries,
  unreachablePeople
}: {
  report: TouchReportData | null;
  loading: boolean;
  analyzing: boolean;
  actionError?: string;
  onRefresh: () => void;
  onAnalyze: () => void;
  onChangeWindow?: (days: 1 | 3) => void;
  onOpenCleanup?: () => void;
  followupBusy?: boolean;
  planLocked?: boolean;
  canFollowupWhileReplying?: boolean;
  eligibleInquiryIds?: string[];
  newRecipientInquiryIds?: string[];
  onAddInquiriesToReply?: (contactIds: string[]) => void;
  onFollowupInquiries?: (contactIds: string[]) => void;
  unreachablePeople?: {
    blocked: { name: string; found: "this_task" | "earlier" }[];
    deleted: { name: string; found: "this_task" | "earlier" }[];
  };
}) {
  const [tab, setTab] = useState<"inquiry" | "feedback" | "unreachable" | "timing">("inquiry");
  const [copiedId, setCopiedId] = useState("");

  if (loading && !report) {
    return <section className="touch-report-panel" aria-label="触达分析报告"><p className="touch-sum-hint">正在汇总触达效果报告…</p></section>;
  }
  if (!report) {
    return <section className="touch-report-panel" aria-label="触达分析报告"><p className="touch-sum-hint">暂无可展示的触达报告，请点击刷新后再试。</p></section>;
  }

  const leads = report.leads || [];
  const inquiryLeads = leads.filter((item) => item.category === "inquiry");
  const visibleLeads = tab === "inquiry" ? inquiryLeads : leads;
  const hasFeedback = report.feedbackCount !== null;
  const { unreachable, executionTiming, responseTiming } = report;
  const healthLabel = unreachable.health === "high" ? "偏高，建议调慢频率或改话术" : unreachable.health === "watch" ? "略高，建议留意" : "健康";

  const copyName = (lead: TouchReportLead) => {
    void navigator.clipboard?.writeText(lead.displayName).then(() => {
      setCopiedId(lead.contactId);
      window.setTimeout(() => setCopiedId((prev) => (prev === lead.contactId ? "" : prev)), 1500);
    }).catch(() => undefined);
  };

  return (
    <section className="touch-report-panel" aria-label="四维触达分析报告">
      <div className="touch-report-head">
        <div>
          <strong>四维触达分析报告</strong>
          <span>
            统计口径：发送后 {report.windowDays} 天内对方主动回复{report.defaultWindowDays === 3 ? "（大批量默认 3 天）" : "（常规默认 1 天）"} · {report.aiAnalyzedCount > 0 ? `已 AI 识别 ${report.aiAnalyzedCount} 人` : "本地关键词初筛"}
            {report.scannedAt ? ` · 更新于 ${formatReplyTime(report.scannedAt)}` : ""}
          </span>
        </div>
        <div className="touch-report-tools">
          {onChangeWindow && (
            <div className="touch-report-window-switch" role="group" aria-label="统计周期">
              <button type="button" className={report.windowDays === 1 ? "is-active" : ""} disabled={loading || analyzing} onClick={() => onChangeWindow(1)}>1 天</button>
              <button type="button" className={report.windowDays >= 3 ? "is-active" : ""} disabled={loading || analyzing} onClick={() => onChangeWindow(3)}>3 天</button>
            </div>
          )}
          <button type="button" className="touch-sum-button" disabled={loading || analyzing} onClick={onRefresh}>
            <RefreshCw size={15} />{loading ? "刷新中…" : "刷新微信反馈"}
          </button>
          {report.dbAvailable && report.pendingAiCount > 0 && (
            <button type="button" className="touch-sum-button is-primary" data-xiaoxi-workflow-save disabled={loading || analyzing} onClick={onAnalyze}>
              <Sparkles size={15} />{analyzing ? "AI 识别中…" : `AI 精准识别询盘 ${report.pendingAiCount} 人（计入算力）`}
            </button>
          )}
        </div>
      </div>

      {!report.dbAvailable && report.dbNotice && (
        <div className="workflow-alert" role="status">{report.dbNotice}</div>
      )}
      {report.aiError && (
        <div className="workflow-alert" role="status">{report.aiError}</div>
      )}
      {actionError && (
        <div className="workflow-alert" role="status">{actionError}</div>
      )}

      <div className="touch-report-kpis">
        <div className="touch-report-kpi">
          <span><MessageSquareText size={15} />客户反馈</span>
          <b>{hasFeedback ? `${report.feedbackCount} 人` : "—"}</b>
          <small>反馈率 {formatReportPercent(report.feedbackRate)}</small>
        </div>
        <div className="touch-report-kpi is-highlight">
          <span><TrendingUp size={15} />有效询盘</span>
          <b>{hasFeedback ? `${report.inquiryCount} 人` : "—"}</b>
          <small>询盘率 {formatReportPercent(report.inquiryRate)}{report.negativeCount ? ` · 拒绝 ${report.negativeCount} 人` : ""}</small>
        </div>
        <div className="touch-report-kpi">
          <span><Ban size={15} />拉黑与删除</span>
          <b>{unreachable.blockedCount} / {unreachable.deletedCount}</b>
          <small>拉黑率 {formatReportPercent(unreachable.blockRate)} · {healthLabel}</small>
        </div>
        <div className="touch-report-kpi">
          <span><Clock3 size={15} />响应与发送时效</span>
          <b>{responseTiming?.medianLatencyMs !== null && responseTiming?.medianLatencyMs !== undefined ? formatReportDuration(responseTiming.medianLatencyMs) : "—"}</b>
          <small>{report.bestSlot ? `最佳时段：${report.bestSlot.label}` : executionTiming.avgPerHour > 0 ? `平均速度 ${executionTiming.avgPerHour} 人/小时` : "等待更多发送记录"}</small>
        </div>
      </div>

      <div className="touch-report-tabs" role="tablist" aria-label="报告维度切换">
        <button type="button" role="tab" aria-selected={tab === "inquiry"} onClick={() => setTab("inquiry")}>有效询盘 ({inquiryLeads.length})</button>
        <button type="button" role="tab" aria-selected={tab === "feedback"} onClick={() => setTab("feedback")}>全部反馈 ({leads.length})</button>
        <button type="button" role="tab" aria-selected={tab === "unreachable"} onClick={() => setTab("unreachable")}>拉黑与删除 ({unreachable.blockedCount + unreachable.deletedCount})</button>
        <button type="button" role="tab" aria-selected={tab === "timing"} onClick={() => setTab("timing")}>时效分析</button>
      </div>

      {(tab === "inquiry" || tab === "feedback") && (
        <div className="touch-report-body">
          {!hasFeedback ? (
            <p className="touch-sum-hint">当前暂未读取到微信聊天数据库，请确认微信已登录后点击「刷新微信反馈」。</p>
          ) : visibleLeads.length === 0 ? (
            <p className="touch-sum-hint">
              {tab === "inquiry"
                ? leads.length > 0
                  ? `暂未筛出明确询盘；已有 ${leads.length} 位客户反馈，可切换「全部反馈」查看或使用 AI 精准识别。`
                  : "暂无客户主动回复，后续可在手机或电脑查看并刷新。"
                : "目前还没有收到对方回复。"}
            </p>
          ) : (
            <>
              {tab === "inquiry" && inquiryLeads.length > 0 && (onAddInquiriesToReply || onFollowupInquiries) && (
                <div className="touch-report-conversion-bar">
                  {onAddInquiriesToReply && (
                    <button
                      type="button"
                      className="touch-sum-button is-primary"
                      data-xiaoxi-workflow-save
                      disabled={planLocked || followupBusy || !newRecipientInquiryIds.length}
                      title={planLocked ? "请先暂停当前运行中的程序再加入接待" : ""}
                      onClick={() => onAddInquiriesToReply(newRecipientInquiryIds)}
                    >
                      <Bot size={15} />
                      {newRecipientInquiryIds.length > 0
                        ? `将 ${newRecipientInquiryIds.length} 位询盘加入自动回复`
                        : eligibleInquiryIds.length > 0
                          ? "询盘已全部在自动回复接待中"
                          : "需先同步联系人后可加入接待"}
                    </button>
                  )}
                  {onFollowupInquiries && (
                    <button
                      type="button"
                      className="touch-sum-button"
                      disabled={followupBusy || !eligibleInquiryIds.length || (planLocked && !canFollowupWhileReplying)}
                      title={planLocked && !canFollowupWhileReplying ? "请先暂停当前运行中的程序再建二次跟进" : ""}
                      onClick={() => onFollowupInquiries(eligibleInquiryIds)}
                    >
                      <Repeat2 size={15} />
                      {`对这 ${eligibleInquiryIds.length} 位询盘建二次跟进`}
                    </button>
                  )}
                </div>
              )}
              <ul className="touch-report-leads">
              {visibleLeads.map((lead) => {
                const meta = CATEGORY_META[lead.category];
                return (
                  <li key={lead.contactId} className="touch-report-lead">
                    <div className="touch-report-lead-top">
                      <strong title={lead.displayName}>{lead.displayName}</strong>
                      <span className={`touch-report-badge ${meta.tone}`}>{meta.label}</span>
                      <small className="touch-report-tag">{lead.classifiedBy === "ai" ? "AI" : "规则"}</small>
                      <span className="touch-report-latency">发后 {formatReportDuration(lead.latencyMs)}回复 · {formatReplyTime(lead.firstReplyAt)}</span>
                      <button type="button" className="text-button touch-report-copy" onClick={() => copyName(lead)}>
                        {copiedId === lead.contactId ? <><Check size={13} />已复制</> : <><Copy size={13} />复制名称</>}
                      </button>
                    </div>
                    <p className="touch-report-summary">{lead.summary}</p>
                    {lead.excerpt && lead.excerpt !== lead.summary && (
                      <p className="touch-report-excerpt">对方原话：{lead.excerpt}</p>
                    )}
                  </li>
                );
              })}
            </ul>
            </>
          )}
        </div>
      )}

      {tab === "unreachable" && (
        <div className="touch-report-body">
          <p className="touch-sum-hint">
            本次新发现拉黑 {unreachable.blockedCount} 人（占比 {formatReportPercent(unreachable.blockRate)}）、已删除 {unreachable.deletedCount} 人；
            {unreachable.earlierExcludedCount > 0 ? ` 另有 ${unreachable.earlierExcludedCount} 人此前已失效，本次未打扰。` : ""}
            {" "}状态判定：{healthLabel}。
          </p>
          {onOpenCleanup && (unreachable.blockedCount + unreachable.deletedCount + unreachable.earlierExcludedCount > 0) && (
            <p style={{ margin: "0 0 10px" }}>
              <button type="button" className="touch-sum-button" onClick={onOpenCleanup}><Ban size={15} />去一键清理无效好友</button>
            </p>
          )}
          {unreachablePeople && (unreachablePeople.blocked.length > 0 || unreachablePeople.deleted.length > 0) && (
            <ul className="touch-report-leads">
              {unreachablePeople.blocked.map((person, index) => (
                <li key={`b-${index}`} className="touch-report-lead">
                  <div className="touch-report-lead-top">
                    <strong>{person.name || "未命名联系人"}</strong>
                    <span className="touch-report-badge is-negative">被拉黑</span>
                    <span className="touch-report-latency">{person.found === "earlier" ? "此前已发现，已自动跳过" : "本次消息被拒收"}</span>
                  </div>
                </li>
              ))}
              {unreachablePeople.deleted.map((person, index) => (
                <li key={`d-${index}`} className="touch-report-lead">
                  <div className="touch-report-lead-top">
                    <strong>{person.name || "未命名联系人"}</strong>
                    <span className="touch-report-badge is-feedback">已删除你</span>
                    <span className="touch-report-latency">{person.found === "earlier" ? "此前已发现，已自动跳过" : "需要朋友验证"}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {tab === "timing" && (
        <div className="touch-report-body touch-report-timing">
          <div className="touch-report-timing-grid">
            <div>
              <h4>客户响应速度分布</h4>
              {!responseTiming ? (
                <p className="touch-sum-hint">需要微信聊天数据库以统计回复速度。</p>
              ) : (
                <ul>
                  <li><span>10 分钟内快速回复</span><b>{responseTiming.buckets.within10m ?? 0} 人</b></li>
                  <li><span>10 分钟–1 小时回复</span><b>{responseTiming.buckets.within1h} 人</b></li>
                  <li><span>1–6 小时回复</span><b>{responseTiming.buckets.within6h ?? 0} 人</b></li>
                  <li><span>6–24 小时回复</span><b>{responseTiming.buckets.within24h} 人</b></li>
                  {report.windowDays >= 3 && <li><span>1–3 天内回复</span><b>{responseTiming.buckets.within72h} 人</b></li>}
                  <li><span>平均 / 中位响应</span><b>{formatReportDuration(responseTiming.avgLatencyMs)} / {formatReportDuration(responseTiming.medianLatencyMs)}</b></li>
                </ul>
              )}
            </div>
            <div>
              <h4>发送时段效果 & 执行效率</h4>
              <ul>
                {report.sendSlots.map((slot) => (
                  <li key={slot.key} className={report.bestSlot?.key === slot.key ? "is-best" : ""}>
                    <span>{slot.label}{report.bestSlot?.key === slot.key ? "（最佳）" : ""}</span>
                    <b>发 {slot.sent} · 反馈 {slot.feedback}（{formatReportPercent(slot.feedbackRate)}）· 询盘 {slot.inquiry}</b>
                  </li>
                ))}
                <li><span>本次任务总耗时</span><b>{executionTiming.durationMs > 0 ? formatReportDuration(executionTiming.durationMs) : "—"}</b></li>
                <li><span>平均发送速度</span><b>{executionTiming.avgPerHour > 0 ? `${executionTiming.avgPerHour} 人/小时` : "—"}</b></li>
              </ul>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
