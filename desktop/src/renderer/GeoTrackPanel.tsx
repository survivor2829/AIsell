import { useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import type { GeoResult, GeoState, GeoTrackCell } from "./geo-types";

type Run = (key: string, action: string, payload?: Record<string, unknown>, success?: string) => Promise<GeoResult | undefined>;
const RANK = { top: "排第 1", mention: "提到你", none: "没提到" } as const;
const day = (iso: string) => { const date = new Date(iso); return Number.isNaN(date.getTime()) ? "" : `${date.getMonth() + 1} 月 ${date.getDate()} 日`; };
const cellText = (cell: GeoTrackCell) => cell.unread ? "没读到" : cell.rank ? RANK[cell.rank] : "还没查";
const cellClass = (cell: GeoTrackCell) => cell.unread ? "is-unknown" : cell.rank === "top" ? "is-top" : cell.rank === "mention" ? "is-public" : "is-none";

// 固定题库: the same questions asked every week, so the numbers can be compared (demo agreed 2026-12-22).
export function GeoTrackPanel({ state, run, busy, ready, channelName, onQuestion, onAnswer, onArticle }: {
  state: GeoState; run: Run; busy: boolean; ready: boolean; channelName: (id: string) => string; onQuestion: (id: string) => void; onAnswer: (id: string, engine: string) => void; onArticle: (id: string) => void;
}) {
  const track = state.track;
  const [tab, setTab] = useState<"questions" | "articles" | "archive">("questions");
  const [draft, setDraft] = useState<string | null>(null);
  const [swap, setSwap] = useState<{ id: string; text: string } | null>(null);
  const [restoring, setRestoring] = useState<{ id: string; text: string } | null>(null);
  const engineName = (id: string) => state.engines.find((engine) => engine.id === id)?.name || id;
  const checking = state.busy === "visibility";
  const session = !busy && state.lastCheckSession?.interrupted ? state.lastCheckSession : null;
  const left = session ? Math.max(0, session.questionIds.length * (session.engines?.length || 0) - session.completedPairs.length) : 0;

  if (!track.rows.length) {
    const text = draft ?? state.questions.slice(0, track.limit).map((question) => question.text).join("\n");
    const count = text.split("\n").filter((line) => line.trim()).length;
    return <section className="ga-card ga-track">
      <div><h3>固定题库</h3><p className="ga-muted">选最多 {track.limit} 道客户最常问的题，每周用同样的话去问 AI，才看得出文章有没有用。题目里不要写公司名。</p></div>
      <label className="ga-field"><span>一行一道题<small>{count}/{track.limit}</small></span><textarea rows={10} value={text} onChange={(event) => setDraft(event.target.value)} /></label>
      <div className="ga-actions"><button type="button" className="ga-btn sm" disabled={busy || !count || count > track.limit} onClick={() => void run("core-set", "set-core-questions", { texts: text }, "题库定好了。").then((result) => { if (result?.ok) setDraft(null); })}>就用这 {count} 道题</button></div>
    </section>;
  }

  const toggleAuto = () => {
    if (!track.auto && !window.confirm(`开启自动复查？\n\n· 每周把 ${track.rows.length} 道题问一遍，每轮最多 ${state.usage.askLimit} 次\n· 新文章发出后第 3 天，先单独查它对应的题\n· 用你已登录的 AI 账号提问，到时会弹出浏览器窗口\n· 只在软件开着的白天（9–21 点）进行\n· 不会自动写文章，也不会自动发布`)) return;
    void run("auto-check", "set-auto-check", { on: !track.auto }, track.auto ? "自动复查已关闭。" : "自动复查已开启。");
  };
  const points = track.trend.flatMap((value, index) => value === null ? [] : [{ value, label: index === track.trend.length - 1 ? "最近 7 天" : `${track.trend.length - 1 - index} 周前` }]).slice(-6);

  return <section className="ga-card ga-track">
    <div className="ga-row-head">
      <div><h3>固定题库</h3><p className="ga-muted">{track.auto ? (track.nextAt ? `下次自动复查：${day(track.nextAt)}（软件开着、9–21 点）` : "自动复查已开启") : "自动复查没开，要查请点「现在查一次」"}</p></div>
      <div className="ga-actions">
        <button type="button" className={`ga-switch${track.auto ? " is-on" : ""}`} role="switch" aria-checked={track.auto} disabled={busy && !checking} onClick={toggleAuto}><i aria-hidden="true" />自动复查</button>
        {!checking && <button type="button" className="ga-btn sm" disabled={busy || !ready} onClick={() => void run("core-check", "check-visibility", { questionIds: track.rows.map((row) => row.id) }, "开始检测，会弹出浏览器窗口去问 AI。")}><RefreshCw size={13} />现在查一次</button>}
      </div>
    </div>
    {checking && <div className="ga-vis-banner is-running"><span><Loader2 size={14} className="ga-spin" /> 正在检测（{state.progress?.done || 0}/{state.progress?.total || 0}）</span>
      <button type="button" className="ga-btn sm is-quiet" onClick={() => void run("stop-vis", "stop", {}, "已暂停，查完的结果都保留了。")}>暂停</button></div>}
    {session && <div className="ga-vis-banner is-paused">
      <span>上一轮还有 {left ? `${left} 项` : "一部分"}没查到。这些不算“没提到”，也不计入比例。</span>
      <span className="ga-actions"><button type="button" className="ga-btn sm is-now" disabled={busy || !ready} onClick={() => void run("resume-vis", "check-visibility", { resume: true }, "只查剩下的，已查完的不重复问。")}>接着查</button>
        <button type="button" className="ga-btn sm is-quiet" onClick={() => void run("dismiss-vis", "dismiss-check-session", {}, "好的，这一轮就到这里。")}>先这样</button></span>
    </div>}
    <div className="ga-track-sum">
      <div><strong>{track.known ? track.mentioned : "—"}</strong><span>{track.known ? ` / ${track.known} 项提到你，${track.top} 项排第 1` : "还没有结果"}</span><p className="ga-muted">一道题问一家 AI 算一项，看最近一次的结果。</p></div>
      <div>{points.length ? <div className="ga-track-bars">{points.map((point) => <span key={point.label}><b>{point.value}%</b><i style={{ height: `${Math.max(2, point.value * .7)}px` }} />{point.label}</span>)}</div> : null}
        <p className="ga-muted">{track.trendPairs ? `每周提到你的比例，只比较同一批 ${track.trendPairs} 项。` : "查过之后，这里显示每周提到你的比例。"}</p></div>
    </div>
    <div className="ga-links" role="tablist" aria-label="固定题库内容">
      {([["questions", `题库（${track.rows.length}）`], ["articles", `文章效果（${track.effects.length}）`], ["archive", `归档（${track.archive.length}）`]] as const).map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? "is-on" : ""} onClick={() => setTab(id)}>{label}</button>)}
    </div>

    {tab === "questions" && <>
      {swap && <div className="ga-track-edit">
        <label className="ga-field"><span>把「{track.rows.find((row) => row.id === swap.id)?.text}」换成</span><input autoFocus maxLength={200} value={swap.text} onChange={(event) => setSwap({ ...swap, text: event.target.value })} /></label>
        <p className="ga-muted">原来的题和历史记录会放进归档。新题从下一次检测开始积累结果。</p>
        <div className="ga-actions"><button type="button" className="ga-btn sm" disabled={busy || !swap.text.trim()} onClick={() => void run("core-swap", "swap-core-question", swap, "换好了，原来的题在归档里。").then((result) => { if (result?.ok) setSwap(null); })}>换成这道</button><button type="button" className="ga-btn sm is-quiet" onClick={() => setSwap(null)}>取消</button></div>
      </div>}
      <p className="ga-muted">点「提到你」「没提到」这些结果，可以看那家 AI 的回答原文。</p>
      <div className="ga-track-scroll"><table>
        <thead><tr><th>客户会问的问题</th>{state.engines.map((engine) => <th key={engine.id}>{engine.name}</th>)}<th><span className="ga-sr">操作</span></th></tr></thead>
        <tbody>{track.rows.map((row) => <tr key={row.id}><td><button type="button" className="ga-track-q" onClick={() => onQuestion(row.id)}>{row.text}</button></td>
          {row.cells.map((cell) => <td key={cell.engine}>{cell.at ? <button type="button" className={`ga-pill ga-track-cell ${cellClass(cell)}`} title={`${day(cell.at)}查的，点开看${engineName(cell.engine)}的回答`} onClick={() => onAnswer(row.id, cell.engine)}>{cellText(cell)}</button> : <span className={`ga-pill ${cellClass(cell)}`}>{cellText(cell)}</span>}</td>)}
          <td><button type="button" className="ga-link" disabled={busy} onClick={() => setSwap({ id: row.id, text: "" })}>换题</button></td></tr>)}</tbody>
      </table></div>
    </>}

    {tab === "articles" && (track.effects.length ? <ul className="ga-track-list">{track.effects.map((item, index) => {
      const hits = item.results.filter((row) => row.after === "top" || row.after === "mention"), asked = item.results.some((row) => row.after);
      return <li key={item.articleId || index}>
        <div>{item.articleId ? <button type="button" className="ga-track-q" onClick={() => onArticle(item.articleId)}>{item.title}</button> : <b>{item.title}</b>}<small className="ga-muted">{day(item.publishedAt)}发到{item.platforms.map(channelName).join("、")}{item.question ? ` · 对应：${item.question}` : ""}</small></div>
        <div className="ga-track-two">
          <p className={item.cited.length ? "is-on" : ""}><b>{item.cited.length ? "这篇文章被引用了" : "这篇文章还没被引用"}</b><span>{item.cited.map((row) => `${engineName(row.engine)}（${day(row.at)}，问“${row.question}”时）`).join("；") || "被 AI 引用后，会写明是哪家、哪天。"}</span></p>
          <p className={hits.length ? "is-on" : ""}><b>{!asked ? "发文后还没查过这道题" : hits.length ? `这道题有 ${hits.length} 家提到你` : "这道题还没有 AI 提到你"}</b><span>{hits.map((row) => `${engineName(row.engine)}${row.after === "top" ? "排第 1" : "提到你"}${row.before === "none" ? "（发文前没提到）" : ""}`).join("、") || "用同一道题比较发文前后。"}</span></p>
        </div>
      </li>;
    })}</ul> : <p className="ga-muted">文章公开后，这里会显示哪家 AI 引用了它。</p>)}
    {tab === "articles" && track.effects.length > 0 && <p className="ga-muted">两件事分开看：AI 引用了文章，不一定会提到公司；提到公司，也不一定是因为这篇文章。</p>}

    {tab === "archive" && (track.archive.length ? <ul className="ga-track-list">{track.archive.map((item) => <li key={item.id}>
      <div className="ga-row-head"><div><b>{item.text}</b><small className="ga-muted">{day(item.archivedAt)}归档 · 保留了 {item.checks} 次检测记录</small></div>{restoring?.id !== item.id && <button type="button" className="ga-link" disabled={busy} onClick={() => setRestoring({ id: item.id, text: item.text })}>放回题库</button>}</div>
      {restoring?.id === item.id && <div className="ga-track-edit"><p>换下哪一道？</p>{track.rows.map((row) => <button key={row.id} type="button" className="ga-track-pick" disabled={busy} onClick={() => void run("core-restore", "swap-core-question", { id: row.id, text: item.text }, "放回去了，历史记录也接上了。").then((result) => { if (result?.ok) setRestoring(null); })}>{row.text}</button>)}<button type="button" className="ga-link" onClick={() => setRestoring(null)}>取消</button></div>}
    </li>)}</ul> : <p className="ga-muted">换掉或删除的题会放在这里，历史记录都保留。</p>)}
  </section>;
}
