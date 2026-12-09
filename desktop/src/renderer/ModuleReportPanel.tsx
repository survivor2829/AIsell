import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { formatReportDuration } from "./TouchReportPanel";
import { ModuleFailureBanner, ModuleTechDetails, OutcomeKpiStrip } from "./WechatModulePrimitives";
import "./WechatModulePolish.css";

export type AutoReplyLead = {
  contactId: string;
  displayName: string;
  category: "inquiry" | "feedback" | "negative";
  summary: string;
  action: string;
  messageCount: number;
  lastMessageAt: string;
};

export type AutoReplyReportData = {
  windowDays: number;
  scannedAt: string;
  handledCount: number;
  aiSentCount: number;
  answerCount: number;
  clarifyCount: number;
  handoffCount: number;
  silentCount: number;
  humanOwnedSkippedCount: number;
  issueCount: number;
  aiAutonomousRate: number | null;
  handoffRate: number | null;
  heldCount: number;
  pendingFollowupCount: number;
  enrolledCount: number;
  todayReplyCount: number;
  uniqueContactsServed: number;
  recentAiGenMedianMs: number | null;
  handoffReasons: Array<{ code: string; label: string; count: number }>;
  dbAvailable: boolean;
  dbNotice: string;
  responseLatencyMedianSec: number | null;
  responseLatencyBuckets: { under1m: number; under5m: number; under30m: number; over30m: number } | null;
  engagedContacts: number | null;
  engagementRate: number | null;
  inquiryContacts: number | null;
  negativeContacts: number | null;
  heldFollowedUpCount: number | null;
  heldAwaitingCount: number | null;
  topLeads: AutoReplyLead[];
};

export type MomentsDmLead = {
  wxid: string;
  displayName: string;
  source: "post_engagement" | "campaign_interaction";
  category: "inquiry" | "feedback" | "negative";
  summary: string;
  latencySec: number;
  firstReplyAt: string;
};

export type MomentsRecentPost = {
  tid: string;
  createTime: number;
  createdAt: string;
  excerpt: string;
  likesCount: number;
  commentsCount: number;
  commenters: string[];
};

export type MomentsReportData = {
  windowDays: number;
  scannedAt: string;
  publishCount: number;
  publishFailedCount: number;
  publishUnknownCount: number;
  interactRunsCount: number;
  postsScannedCount: number;
  likesCount: number;
  commentsCount: number;
  commentSkippedCount: number;
  dbAvailable: boolean;
  dbNotice: string;
  ownPostsCount: number | null;
  likesReceived: number | null;
  commentsReceived: number | null;
  verifiedLikesCount: number | null;
  verifiedCommentsCount: number | null;
  interactedFriendsCount: number | null;
  commentReplyBackCount: number | null;
  commentReplyBackRate: number | null;
  dmConversionsCount: number | null;
  dmInquiryCount: number | null;
  dmNegativeCount: number | null;
  dmMedianLatencySec: number | null;
  recentPosts: MomentsRecentPost[];
  dmLeads: MomentsDmLead[];
};

function fmtPct(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value.toFixed(1)}%`;
}

function fmtLatencySec(sec: number | null | undefined) {
  if (sec === null || sec === undefined || !Number.isFinite(sec) || sec < 0) return "—";
  if (sec < 60) return `${Math.round(sec)} 秒`;
  return formatReportDuration(sec * 1000);
}

const LEAD_CATEGORY_LABEL: Record<string, string> = {
  inquiry: "有效询盘",
  feedback: "普通反馈",
  negative: "明确拒绝"
};

function ReportHeader({
  title,
  days,
  loading,
  onDaysChange,
  onRefresh
}: {
  title: string;
  days: number;
  loading: boolean;
  onDaysChange: (days: number) => void;
  onRefresh: () => void;
}) {
  return (
    <div className="module-report-head">
      <strong>{title}</strong>
      <div className="module-report-actions">
        {[7, 30].map((option) => (
          <button
            key={option}
            type="button"
            className={`text-button${days === option ? " is-active" : ""}`}
            disabled={loading}
            onClick={() => onDaysChange(option)}
          >
            近 {option} 天
          </button>
        ))}
        <button type="button" className="text-button" disabled={loading} onClick={onRefresh}>
          <RefreshCw size={13} />
          {loading ? "统计中…" : "刷新"}
        </button>
      </div>
    </div>
  );
}

export function AutoReplyReportSection() {
  const api = window.xiaoxiWorkflow;
  const [days, setDays] = useState(7);
  const [report, setReport] = useState<AutoReplyReportData | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (targetDays: number) => {
    if (!api?.getAutoReplyReport) return;
    setLoading(true);
    try {
      const res = await api.getAutoReplyReport(targetDays);
      if (res?.ok && res.report) setReport(res.report);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load(days);
  }, [days, load]);

  if (!api?.getAutoReplyReport || !report) return null;

  return (
    <section className="module-report-card" aria-label="自动回复效果报告">
      <ReportHeader
        title={`自动回复效果归因（近 ${report.windowDays} 天）`}
        days={days}
        loading={loading}
        onDaysChange={setDays}
        onRefresh={() => void load(days)}
      />
      <OutcomeKpiStrip
        ariaLabel="自动回复关键效果"
        items={[
          { label: "AI 独立解决率", value: fmtPct(report.aiAutonomousRate), tone: (report.aiAutonomousRate ?? 0) >= 70 ? "ok" : "default" },
          { label: "转人工率", value: fmtPct(report.handoffRate), tone: (report.handoffRate ?? 0) > 30 ? "warn" : "default" },
          { label: "响应中位时效", value: fmtLatencySec(report.responseLatencyMedianSec) },
          {
            label: "识别询盘",
            value: report.inquiryContacts === null ? "—" : `${report.inquiryContacts} 人`,
            tone: (report.inquiryContacts ?? 0) > 0 ? "ok" : "default"
          }
        ]}
      />
      <p className="module-report-sub">
        窗口已发送 {report.aiSentCount} 条 · 覆盖 {report.uniqueContactsServed} 位客户 · 静默忽略 {report.silentCount} 条
        {report.dbAvailable && ` · 客户追问 ${report.engagedContacts ?? 0} 人（${fmtPct(report.engagementRate)}） · 待人工已跟进 ${report.heldFollowedUpCount ?? 0}/待跟进 ${report.heldAwaitingCount ?? 0}`}
      </p>
      {!report.dbAvailable && report.dbNotice && <ModuleFailureBanner role="status" className="workflow-alert" message={report.dbNotice} />}
      {(report.topLeads.length > 0 || report.handoffReasons.length > 0) && (
        <ModuleTechDetails summary={`客户线索与转人工详情（${report.topLeads.length} 条）`}>
          {report.handoffReasons.length > 0 && (
            <p className="module-report-sub">
              转人工主因：{report.handoffReasons.map((r) => `${r.label}(${r.count})`).join("、")}
            </p>
          )}
          {report.topLeads.length > 0 && (
            <ul className="module-report-list">
              {report.topLeads.slice(0, 8).map((lead) => (
                <li key={lead.contactId}>
                  <strong>{lead.displayName}</strong>
                  <span>{LEAD_CATEGORY_LABEL[lead.category] || lead.category}</span>
                  <span>{lead.summary}</span>
                </li>
              ))}
            </ul>
          )}
        </ModuleTechDetails>
      )}
    </section>
  );
}

export function MomentsReportSection() {
  const api = window.xiaoxiWorkflow;
  const [days, setDays] = useState(7);
  const [report, setReport] = useState<MomentsReportData | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (targetDays: number) => {
    if (!api?.getMomentsReport) return;
    setLoading(true);
    try {
      const res = await api.getMomentsReport(targetDays);
      if (res?.ok && res.report) setReport(res.report);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load(days);
  }, [days, load]);

  if (!api?.getMomentsReport || !report) return null;

  return (
    <section className="module-report-card" aria-label="朋友圈效果归因报告">
      <ReportHeader
        title={`朋友圈运营效果归因（近 ${report.windowDays} 天）`}
        days={days}
        loading={loading}
        onDaysChange={setDays}
        onRefresh={() => void load(days)}
      />
      <OutcomeKpiStrip
        ariaLabel="朋友圈关键效果"
        items={[
          {
            label: "发圈获赞 / 评论",
            value: report.likesReceived === null ? "—" : `${report.likesReceived} / ${report.commentsReceived ?? 0}`
          },
          {
            label: "互动获回复率",
            value: fmtPct(report.commentReplyBackRate),
            tone: (report.commentReplyBackRate ?? 0) > 0 ? "ok" : "default"
          },
          {
            label: "撬动私聊",
            value: report.dmConversionsCount === null ? "—" : `${report.dmConversionsCount} 人`,
            tone: (report.dmConversionsCount ?? 0) > 0 ? "ok" : "default"
          },
          {
            label: "私聊询盘",
            value: report.dmInquiryCount === null ? "—" : `${report.dmInquiryCount} 人`,
            tone: (report.dmInquiryCount ?? 0) > 0 ? "ok" : "default"
          }
        ]}
      />
      <p className="module-report-sub">
        窗口已发圈 {report.publishCount} 条 · 互动点赞 {report.likesCount} 个 · 评论 {report.commentsCount} 条
        {report.dbAvailable && ` · 触达好友 ${report.interactedFriendsCount ?? 0} 位 · 私聊中位延迟 ${fmtLatencySec(report.dmMedianLatencySec)}`}
      </p>
      {!report.dbAvailable && report.dbNotice && <ModuleFailureBanner role="status" className="workflow-alert" message={report.dbNotice} />}
      {(report.dmLeads.length > 0 || report.recentPosts.length > 0) && (
        <ModuleTechDetails summary={`撬动私聊名单与近期发圈反馈（${report.dmLeads.length} 位私聊）`}>
          {report.dmLeads.length > 0 && (
            <ul className="module-report-list">
              {report.dmLeads.slice(0, 8).map((lead) => (
                <li key={lead.wxid}>
                  <strong>{lead.displayName}</strong>
                  <span>{LEAD_CATEGORY_LABEL[lead.category] || lead.category}</span>
                  <span>{lead.summary}</span>
                </li>
              ))}
            </ul>
          )}
          {report.recentPosts.length > 0 && (
            <ul className="module-report-list">
              {report.recentPosts.slice(0, 5).map((post) => (
                <li key={post.tid}>
                  <strong>{post.excerpt}</strong>
                  <span>赞 {post.likesCount} · 评 {post.commentsCount}</span>
                </li>
              ))}
            </ul>
          )}
        </ModuleTechDetails>
      )}
    </section>
  );
}
