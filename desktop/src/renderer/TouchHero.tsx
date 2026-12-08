import { useState, type ReactNode } from "react";
import { ImagePlus, PlayCircle, Plus, ThumbsUp } from "lucide-react";
import { runDone, taskRuns, weekCount } from "./overview-stats";
import { atTutorialSpeed } from "./SpeedVideo";
import type { TouchReportOverview } from "./TouchReportPanel";
import { DemoPlayer } from "./VideoExamples";
import "./TouchHero.css";

type Loose = Record<string, unknown>;
const asset = (file: string) => new URL(`./video-examples/${file}`, document.baseURI).toString();

// How much tasks of one type did this week and today (people reached, posts published, interactions),
// counting every run of a daily task and what an unfinished run has already done.
export function runNumbers(tasks: Loose[], type: string, now = Date.now()) {
  const runs = taskRuns(tasks, type);
  const today = new Date(now).toDateString();
  return {
    week: weekCount(runs, ["completedAt"], now, runDone).now,
    today: runs.filter((run) => new Date(String(run.completedAt)).toDateString() === today).reduce((sum, run) => sum + runDone(run), 0)
  };
}

// Once a task of this kind has run, the page opens on the work (user 2026-12-01).
const ranBefore = (tasks: Loose[], type: string) => taskRuns(tasks, type).length > 0;

// 微信拓客各页的页头（用户 2026-10-29：页面放大后太空，要饱满、大气）：和主页同一套浅色大卡片，
// 左边标题、按钮和数字，右边是真实操作录屏，点一下弹出大窗播放（用户 2026-11-13）。
export function PageHero({ label, title, lead, actions, kpis, video, seconds, compact = false }: {
  label: string; title: ReactNode; lead: string; actions: ReactNode;
  kpis: { value: ReactNode; unit: string; label: string }[]; video: string; seconds: number; compact?: boolean;
}) {
  const [playing, setPlaying] = useState(false);
  return <section className={`touch-hero${compact ? " is-compact" : ""}`} aria-label={label}>
    <div className="touch-hero-copy">
      {compact ? <h1 className="touch-hero-sr">{label}</h1> : <><h1>{title}</h1><p>{lead}</p></>}
      <div className="touch-actions">{actions}</div>
    </div>
    <dl className="touch-kpis">
      {kpis.map((kpi) => <div key={kpi.label}><dt>{kpi.label}</dt><dd><b>{kpi.value}</b><small>{kpi.unit}</small></dd></div>)}
    </dl>
    <div className="touch-demo">
      {compact ? <button type="button" className="touch-demo-open" aria-label={`${label}操作演示`} title="看操作演示" onClick={() => setPlaying(true)}><PlayCircle size={26} aria-hidden="true" /></button> :
      <button type="button" className="touch-demo-poster" aria-label={`放大播放${label}操作演示`} onClick={() => setPlaying(true)}>
        <img src={asset(`${video}.jpg`)} alt="" /><span><PlayCircle size={56} aria-hidden="true" /></span><small>真实操作录屏 · {atTutorialSpeed(seconds)}</small>
      </button>}
      {playing && <DemoPlayer file={video} onClose={() => setPlaying(false)} />}
    </div>
  </section>;
}

export function TouchHero({ tasks, contactCount, planned, toggle, onAdd, addDisabled, reportOverview }: {
  tasks: Loose[]; contactCount: number; planned: number; toggle: ReactNode; onAdd: () => void; addDisabled: boolean;
  reportOverview?: TouchReportOverview | null;
}) {
  const numbers = runNumbers(tasks, "touch");
  const showOutcomes = Boolean(reportOverview && reportOverview.sent > 0);
  const blockDenominator = reportOverview ? Math.max(1, reportOverview.sent + reportOverview.blocked) : 1;
  const kpis = showOutcomes && reportOverview
    ? [
        { value: numbers.week, unit: "人", label: "本周已触达" },
        {
          value: reportOverview.dbAvailable ? reportOverview.feedback : "—",
          unit: reportOverview.dbAvailable ? `人 (${((reportOverview.feedback / Math.max(1, reportOverview.sent)) * 100).toFixed(1)}%)` : "",
          label: "客户反馈"
        },
        {
          value: reportOverview.dbAvailable ? reportOverview.inquiry : "—",
          unit: reportOverview.dbAvailable ? "人" : "",
          label: "有效询盘"
        },
        {
          value: ((reportOverview.blocked / blockDenominator) * 100).toFixed(1),
          unit: "%",
          label: "拉黑率"
        }
      ]
    : [
        { value: numbers.week, unit: "人", label: "本周已触达" },
        { value: numbers.today, unit: "人", label: "今天已触达" },
        { value: contactCount, unit: "位", label: "已同步联系人" },
        { value: planned, unit: "项", label: "计划中任务" }
      ];
  return <PageHero compact={ranBefore(tasks, "touch") || planned > 0} label="精准触达" title={<>选好客户，<br /><em>AI 帮你</em>挨个聊</>}
    lead="按你的话术和图片，一个个发给选定的客户，发完自动接着跟进。" video="wechat-touch" seconds={68}
    actions={<><button type="button" className="touch-add" onClick={onAdd} disabled={addDisabled}><Plus size={20} />新建触达任务</button><div className="touch-toggle">{toggle}</div></>}
    kpis={kpis} />;
}

export function MomentsHero({ tasks, planned, toggle, onAdd, addDisabled }: {
  tasks: Loose[]; planned: number; toggle: ReactNode; onAdd: (type: "publish" | "interact") => void; addDisabled: boolean;
}) {
  const posts = runNumbers(tasks, "publish");
  const interactions = runNumbers(tasks, "interact");
  return <PageHero compact={ranBefore(tasks, "publish") || ranBefore(tasks, "interact") || planned > 0} label="朋友圈运营" title={<>朋友圈天天有动静，<br /><em>AI 帮你</em>发和互动</>}
    lead="写好文案、选好图片，按时间自动发朋友圈；再给客户的动态点赞评论，让客户常常看到你。" video="wechat-moments" seconds={65}
    actions={<><button type="button" className="touch-add" onClick={() => onAdd("publish")} disabled={addDisabled}><ImagePlus size={20} />发朋友圈</button>
      <button type="button" className="touch-add is-light" onClick={() => onAdd("interact")} disabled={addDisabled}><ThumbsUp size={20} />朋友圈互动</button>
      <div className="touch-toggle">{toggle}</div></>}
    kpis={[
      { value: posts.week, unit: "条", label: "本周已发" },
      { value: posts.today, unit: "条", label: "今天已发" },
      { value: interactions.week, unit: "次", label: "本周互动" },
      { value: planned, unit: "项", label: "计划中任务" }
    ]} />;
}
