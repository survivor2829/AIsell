import { useState, type ReactNode } from "react";
import { CheckCircle2, Clock3, MessageCircle, Users } from "lucide-react";
import { CartoonAvatar } from "./CartoonAvatar";

export type CommunityStats = {
  total: number; people: number; statuses: { pending: number; in_progress: number; resolved: number };
  days: { date: string; count: number }[]; ranking: { nickname: string; count: number; avatarSeed?: string }[];
};

const SHOWN = 9; // Three columns of three.
const STATUS = [
  { key: "resolved", label: "已解决", color: "var(--board-good)" },
  { key: "in_progress", label: "处理中", color: "var(--board-info)" },
  { key: "pending", label: "待处理", color: "var(--board-warn)" },
] as const;

// 大家的声音 board (user 2026-11-30, version B): numbers and pictures first, the posts below.
export function CommunityBoard({ stats, me }: { stats: CommunityStats; me?: string }) {
  const [all, setAll] = useState(false);
  const open = stats.statuses.pending + stats.statuses.in_progress;
  const ranking = all ? stats.ranking : stats.ranking.slice(0, SHOWN);
  const top = stats.ranking[0]?.count || 1;
  const mine = me ? stats.ranking.findIndex(person => person.nickname === me) : -1;
  return <section className="community-board" aria-label="大家的吐槽统计">
    <div className="board-tiles">
      <Tile icon={<MessageCircle size={20} />} tone="brand" value={stats.total} label="条吐槽" />
      <Tile icon={<Users size={20} />} tone="info" value={stats.people} label="人参与" />
      <Tile icon={<CheckCircle2 size={20} />} tone="good" value={stats.statuses.resolved} label="已解决" />
      <Tile icon={<Clock3 size={20} />} tone="warn" value={open} label="还没解决" />
    </div>
    <div className="board-panels">
      <figure className="board-panel"><figcaption>最近 30 天每天的吐槽</figcaption><DayBars days={stats.days} /></figure>
      <figure className="board-panel"><figcaption>处理进度</figcaption><Progress stats={stats} /></figure>
      <figure className="board-panel board-ranking">
        <figcaption>谁吐槽最多{mine >= 0 && <span>我排第 {mine + 1}</span>}</figcaption>
        <ol>{ranking.map((person, index) => <li key={index} className={person.nickname === me ? "is-me" : ""}>
          <span className="board-rank">{index + 1}</span>
          <CartoonAvatar seed={person.avatarSeed || person.nickname} size={28} />
          <span className="board-name">{person.nickname}</span>
          <span className="board-bar"><span style={{ width: `${Math.max(4, person.count / top * 100)}%` }} /></span>
          <strong>{person.count}</strong>
        </li>)}</ol>
        {stats.ranking.length > SHOWN && <button type="button" className="board-more" onClick={() => setAll(value => !value)}>{all ? "收起" : stats.people > stats.ranking.length ? `看前 ${stats.ranking.length} 名` : `看全部 ${stats.people} 人`}</button>}
      </figure>
    </div>
  </section>;
}

function Tile({ icon, tone, value, label }: { icon: ReactNode; tone: string; value: number; label: string }) {
  return <div className={`board-tile is-${tone}`}><i>{icon}</i><div><strong>{value}</strong><span>{label}</span></div></div>;
}

function DayBars({ days }: { days: CommunityStats["days"] }) {
  const width = 640, height = 190, base = 166, left = 24;
  const peak = Math.max(1, ...days.map(day => day.count));
  const step = (width - left) / Math.max(1, days.length);
  const short = (date: string) => date.slice(5).replace("-", "/");
  return <svg className="board-days" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`最近 30 天共 ${days.reduce((sum, day) => sum + day.count, 0)} 条，单日最多 ${peak} 条`}>
    <line x1={left} x2={width} y1={base} y2={base} className="board-axis" />
    <text x={left - 4} y={18} textAnchor="end" className="board-tick">{peak}</text>
    <text x={left - 4} y={base} textAnchor="end" className="board-tick">0</text>
    {days.map((day, index) => {
      const barHeight = day.count / peak * (base - 10);
      const x = left + index * step + 1;
      return <g key={day.date}>
        <rect x={x - 1} y={0} width={step} height={base} fill="transparent"><title>{`${short(day.date)}：${day.count} 条`}</title></rect>
        {day.count > 0 && <rect x={x} y={base - barHeight} width={Math.max(2, step - 5)} height={barHeight} rx={Math.min(3, step / 3)}
          className={index === days.length - 1 ? "board-today" : "board-day"}><title>{`${short(day.date)}：${day.count} 条`}</title></rect>}
        {(index === 0 || index === days.length - 1 || index === Math.floor(days.length / 2)) && <text x={index === days.length - 1 ? width : index === 0 ? x : x + step / 2} y={base + 19} textAnchor={index === days.length - 1 ? "end" : index === 0 ? "start" : "middle"} className="board-tick">{index === days.length - 1 ? "今天" : short(day.date)}</text>}
      </g>;
    })}
  </svg>;
}

function Progress({ stats }: { stats: CommunityStats }) {
  const total = Math.max(1, stats.total), radius = 46, circle = 2 * Math.PI * radius;
  let offset = 0;
  return <div className="board-progress">
    <svg viewBox="0 0 120 120" role="img" aria-label={STATUS.map(part => `${part.label} ${stats.statuses[part.key]} 条`).join("，")}>
      <circle cx="60" cy="60" r={radius} className="board-ring" />
      {STATUS.map(part => {
        const length = stats.statuses[part.key] / total * circle;
        const arc = <circle key={part.key} cx="60" cy="60" r={radius} fill="none" stroke={part.color} strokeWidth="16"
          strokeDasharray={`${Math.max(0, length - (length > 4 ? 2 : 0))} ${circle}`} strokeDashoffset={-offset} transform="rotate(-90 60 60)"><title>{`${part.label} ${stats.statuses[part.key]} 条`}</title></circle>;
        offset += length;
        return arc;
      })}
      <text x="60" y="58" textAnchor="middle" className="board-percent">{Math.round(stats.statuses.resolved / total * 100)}%</text>
      <text x="60" y="76" textAnchor="middle" className="board-tick">已解决</text>
    </svg>
    <ul>{STATUS.map(part => <li key={part.key}><i style={{ background: part.color }} />{part.label}<strong>{stats.statuses[part.key]}</strong></li>)}</ul>
  </div>;
}
