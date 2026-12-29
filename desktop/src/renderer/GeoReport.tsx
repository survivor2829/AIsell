import type { ReactNode } from "react";
import { AlertCircle, Check, Clock, FileText, Link2, Loader2, MessageCircle, Minus, RefreshCw, Trophy } from "lucide-react";
import type { GeoResult, GeoState, GeoTrackCell } from "./geo-types";

type Run = (key: string, action: string, payload?: Record<string, unknown>, success?: string) => Promise<GeoResult | undefined>;
const named = (cell?: GeoTrackCell) => cell?.rank === "top" || cell?.rank === "mention";
const day = (iso: string) => { const date = new Date(iso); return Number.isNaN(date.getTime()) ? "" : `${date.getMonth() + 1} 月 ${date.getDate()} 日`; };
const LOOK = {
  top: { cls: "is-top", label: "排第 1", icon: <><Trophy size={16} strokeWidth={2.4} /><span>首推</span></> },
  mention: { cls: "is-hit", label: "提到你", icon: <><Check size={17} strokeWidth={2.8} /><span>提及</span></> },
  none: { cls: "is-no", label: "没提到", icon: <><Minus size={16} strokeWidth={2.5} /><span>未提</span></> },
  unread: { cls: "is-unread", label: "没读到", icon: <><AlertCircle size={16} strokeWidth={2.4} /><span>未读</span></> },
  "": { cls: "is-empty", label: "还没查", icon: <><Clock size={15} strokeWidth={2.3} /><span>待查</span></> }
} as const;

// AI 曝光检测 on one page, for the owner (user 2026-12-22, after 大家的声音): the conclusion, four numbers, every question
// against every assistant, and what to write next. Everything else is behind 详细数据.
export function GeoReport({ state, run, busy, ready, mark, onQuestion, onAnswer, onDetail, onAccounts }: {
  state: GeoState; run: Run; busy: boolean; ready: boolean; mark: (engine: string) => ReactNode;
  onQuestion: (id: string) => void; onAnswer: (id: string, engine: string) => void; onDetail: () => void; onAccounts: () => void;
}) {
  const { track } = state, engines = state.engines.filter((engine) => engine.available);
  const checking = state.busy === "visibility", session = !busy && state.lastCheckSession?.interrupted ? state.lastCheckSession : null;
  const left = session ? Math.max(0, session.questionIds.length * (session.engines?.length || 0) - session.completedPairs.length) : 0;
  const rows = track.rows.map((row) => ({ ...row, hits: row.cells.filter(named).length, read: row.cells.filter((cell) => cell.rank).length }));
  const hitRows = rows.filter((row) => row.hits), best = [...rows].sort((a, b) => b.hits - a.hits)[0], checkedRows = rows.filter((row) => row.read);
  const perEngine = engines.map((engine) => {
    const cells = track.rows.map((row) => row.cells.find((cell) => cell.engine === engine.id));
    return { ...engine, hits: cells.filter(named).length, read: cells.filter((cell) => cell?.rank).length, likes: state.stats.engineAppetites?.[engine.id], online: state.accounts.accounts.some((account) => account.platform === engine.id && account.status === "active") };
  });
  const silent = perEngine.filter((engine) => engine.read && !engine.hits), lastAt = track.rows.flatMap((row) => row.cells.map((cell) => cell.at)).filter(Boolean).sort().at(-1) || "";
  const cited = track.effects.filter((item) => item.cited.length).length;
  const points = track.trend.filter((value): value is number => value !== null), change = points.length > 1 ? points[points.length - 1] - points[points.length - 2] : null;
  // Closest to a result first: an assistant already cites the company's article there; then questions nobody wrote about.
  const next = checkedRows.filter((row) => !row.hits).map((row) => {
    const by = engines.filter((engine) => state.visibilityRuns.some((item) => item.questionId === row.id && item.engine === engine.id && item.references?.some((ref) => ref.association === "confirmed")));
    const written = state.articles.filter((article) => article.questionId === row.id).length;
    return { ...row, order: by.length ? 0 : written ? 2 : 1, why: by.length ? `${by.map((engine) => engine.name).join("、")}引用过你的文章，只差提到公司名` : written ? `写过 ${written} 篇，还没有 AI 提到你` : "还没写过文章" };
  }).sort((a, b) => a.order - b.order).slice(0, 3);
  const summary = !track.known ? "还没有结果，点「现在查一次」开始。"
    : !hitRows.length ? `查过的 ${checkedRows.length} 道题，还没有 AI 提到你。`
      : `做得最好的是「${best.text}」，${best.hits} 家 AI 提到你。${checkedRows.length > hitRows.length ? `还有 ${checkedRows.length - hitRows.length} 道题没有一家提到你` : "每道题都有 AI 提到你"}${silent.length ? `，${silent.map((engine) => engine.name).join("、")} 一次都没提到` : ""}。`;
  const tiles = [
    { icon: <MessageCircle size={24} strokeWidth={2.3} />, tone: "brand", value: track.known ? track.mentioned : "—", of: track.known ? ` / ${track.known}` : "", label: change === null ? "次回答提到你" : `次回答提到你 · 比上周${change === 0 ? "持平" : `${change > 0 ? "多" : "少"} ${Math.abs(change)} 个百分点`}` },
    { icon: <Trophy size={24} strokeWidth={2.3} />, tone: "good", value: track.known ? track.top : "—", of: "", label: "次排第 1" },
    { icon: <FileText size={24} strokeWidth={2.3} />, tone: "info", value: track.known ? hitRows.length : "—", of: track.known ? ` / ${checkedRows.length}` : "", label: "道题有 AI 提到你" },
    { icon: <Link2 size={24} strokeWidth={2.3} />, tone: "warn", value: cited, of: "", label: "篇文章被 AI 引用过" }
  ];

  return <div className="ga-rp">
    <header className="ga-rp-head">
      <div><h2>AI 曝光报告</h2><span className="ga-muted">{lastAt ? `最近一次检测：${day(lastAt)}` : "还没检测过"}</span></div>
      <div className="ga-actions">
        <button type="button" className="ga-btn sm is-quiet" onClick={onDetail}>详细数据</button>
        {checking ? <button type="button" className="ga-btn sm is-quiet" onClick={() => void run("stop-vis", "stop", {}, "已暂停，查完的结果都保留了。")}>暂停</button>
          : <button type="button" className="ga-btn sm" disabled={busy || !ready} onClick={() => void run("core-check", "check-visibility", { questionIds: track.rows.map((row) => row.id) }, "开始检测，会弹出浏览器窗口去问 AI。")}><RefreshCw size={14} />现在查一次</button>}
      </div>
    </header>
    {checking ? <p className="ga-rp-sum"><Loader2 size={15} className="ga-spin" /> 正在检测（{state.progress?.done || 0}/{state.progress?.total || 0}），结果会陆续出现在下面。</p>
      : session ? <div className="ga-rp-sum is-warn"><span>上一轮还有 {left ? `${left} 项` : "一部分"}没查到，不算“没提到”。</span><span className="ga-actions">
        <button type="button" className="ga-btn sm is-now" disabled={busy || !ready} onClick={() => void run("resume-vis", "check-visibility", { resume: true }, "只查剩下的，已查完的不重复问。")}>接着查</button>
        <button type="button" className="ga-btn sm is-quiet" onClick={() => void run("dismiss-vis", "dismiss-check-session", {}, "好的，这一轮就到这里。")}>先这样</button></span></div>
        : <p className="ga-rp-sum">{summary}</p>}
    <div className="ga-rp-tiles">{tiles.map((tile) => <div key={tile.label} className={`ga-rp-tile is-${tile.tone}`}><i aria-hidden="true">{tile.icon}</i><div><strong>{tile.value}<small>{tile.of}</small></strong><span>{tile.label}</span></div></div>)}</div>
    <div className="ga-rp-body">
      <section className="ga-rp-panel" aria-label="每道题的结果">
        <div className="ga-rp-title">
          <h3>每道题，哪家 AI 提到你</h3>
          <div className="ga-rp-legend" aria-label="状态图例">
            <span className="ga-rp-leg-item"><i className="ga-rp-leg-icon is-top"><Trophy size={13} strokeWidth={2.4} /></i>首推</span>
            <span className="ga-rp-leg-item"><i className="ga-rp-leg-icon is-hit"><Check size={14} strokeWidth={3} /></i>提及</span>
            <span className="ga-rp-leg-item"><i className="ga-rp-leg-icon is-no"><Minus size={14} strokeWidth={2.5} /></i>未提</span>
            <span className="ga-rp-leg-item"><i className="ga-rp-leg-icon is-empty"><Clock size={13} strokeWidth={2.3} /></i>待查</span>
          </div>
        </div>
        <table className="ga-rp-grid"><thead><tr><th scope="col">客户会问的问题</th>{engines.map((engine) => <th scope="col" key={engine.id}><span className="ga-rp-th">{mark(engine.id)}<span>{engine.name}</span></span></th>)}</tr></thead>
          <tbody>{rows.map((row) => <tr key={row.id}>
            <th scope="row"><button type="button" title={row.text} onClick={() => onQuestion(row.id)}>{row.text}</button></th>
            {engines.map((engine) => { const cell = row.cells.find((item) => item.engine === engine.id), meta = LOOK[cell?.unread ? "unread" : cell?.rank || ""];
              const tip = `${engine.name}：${meta.label}${cell?.at ? `（${day(cell.at)}）` : ""}`;
              return <td key={engine.id}><button type="button" className={`ga-rp-cell ${meta.cls}`} disabled={!cell?.at} title={tip} aria-label={tip} onClick={() => onAnswer(row.id, engine.id)}>{meta.icon}</button></td>; })}
          </tr>)}</tbody></table>
      </section>
      <div className="ga-rp-side">
        <section className="ga-rp-panel"><div className="ga-rp-title"><h3>各家 AI 的成绩</h3><small className="ga-muted">提到你的题数</small></div>
          <ul className="ga-rp-ai">{perEngine.map((engine) => <li key={engine.id}>
            {mark(engine.id)}
            <div><div className="ga-rp-ai-top"><b>{engine.name}</b>{engine.online ? <span className="ga-muted" title={engine.likes?.hasData ? `${engine.likes.primaryName}占它参考来源的 ${engine.likes.primaryShare}%` : undefined}>{engine.likes?.hasData ? `文章${engine.likes.primaryShare < 10 ? "可试" : "优先"}发${engine.likes.primaryName}` : ""}</span> : <button type="button" className="ga-link" onClick={onAccounts}>去扫码</button>}</div>
              <div className="ga-rp-bar" title={`${engine.name}：${engine.read} 道题里 ${engine.hits} 道提到你`}><i style={{ width: `${engine.read ? engine.hits / engine.read * 100 : 0}%` }} /></div></div>
            <strong>{engine.hits}<small>/{engine.read}</small></strong>
          </li>)}</ul></section>
        <section className="ga-rp-panel"><div className="ga-rp-title"><h3>接下来先写哪题</h3></div>
          {next.length ? <ol className="ga-rp-next">{next.map((item) => <li key={item.id}><button type="button" title={item.text} onClick={() => onQuestion(item.id)}><b>{item.text}</b><small>{item.why}</small></button></li>)}</ol>
            : <p className="ga-muted">{track.known ? "每道题都有 AI 提到你了。" : "查过一次后，这里会给出建议。"}</p>}</section>
      </div>
    </div>
  </div>;
}
