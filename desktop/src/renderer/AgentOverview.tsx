import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { Flame, Play, Send, Sparkles, UserPlus, Video } from "lucide-react";
import { AGENT_ROLE_ORDER, AGENT_ROLE_IDENTITIES, appearanceFor, characterAsset, type AgentRoleKey, type RolePreferences } from "./role-appearance";
import { dailyActivity, gain, overviewStats, type DayCounts, type OverviewStats, type WeekCount } from "./overview-stats";
import { lowPowerDevice, useWindowActive } from "./power-saving";
import { HomeReel } from "./HomeReel";
import { MascotHello } from "./MascotHello";
import "./AgentOverview.css";

type Loose = Record<string, unknown>;
type Api = { [key: string]: ((...args: unknown[]) => Promise<Loose>) | Api };
const api = (name: string) => (window as unknown as Record<string, Api | undefined>)[name];
const items = (value: unknown, ...path: string[]) => {
  let current: unknown = value;
  for (const key of path) current = (current as Loose | undefined)?.[key];
  return Array.isArray(current) ? current as Loose[] : [];
};
type Sources = Omit<Parameters<typeof overviewStats>[0], "workflowTasks">;
// Reads what the other pages already expose; a missing or failing source simply counts as nothing.
async function readSources(): Promise<Sources> {
  const call = async (read: () => Promise<Loose> | undefined) => { try { return await read() ?? {}; } catch { return {}; } };
  const content = api("xiaoxiContent") as Api | undefined;
  const [finished, acquisition, map, publish, materials, tutorials, details] = await Promise.all([
    call(() => ((content?.finished as Api | undefined)?.list as (payload: unknown) => Promise<Loose>)?.({ limit: 500 })),
    call(() => (api("xiaoxiSocialAcquisition")?.status as () => Promise<Loose>)?.()),
    call(() => (api("xiaoxiMapAcquisition")?.invoke as (name: string) => Promise<Loose>)?.("status")),
    call(() => (api("xiaoxiSocialPublish")?.status as () => Promise<Loose>)?.()),
    call(() => (api("xiaoxiOfficialMaterials")?.list as () => Promise<Loose>)?.()),
    call(() => (api("xiaoxiTutorials")?.list as () => Promise<Loose>)?.()),
    call(() => (api("xiaoxiProductDetail")?.history as () => Promise<Loose>)?.())
  ]);
  return {
    finished: items(finished, "data", "items"), acquisitionLeads: items(acquisition, "state", "leads"), mapLeads: items(map, "state", "leads"),
    publishJobs: items(publish, "state", "jobs"), detailSaves: items(details, "data", "completed"),
    materials: materials.ok ? items(materials, "data", "items").length : null,
    tutorials: tutorials.ok && items(tutorials, "data", "items").length ? items(tutorials, "data", "items").length : null
  };
}

// Each employee's own number, and the one line she says when she greets you (with what she did, or what to do first).
type Mate = { value: number | null; unit: string; label: string; week?: WeekCount; line: string };
function mateOf(key: AgentRoleKey, s: OverviewStats | undefined): Mate {
  switch (key) {
    case "production": { const n = s?.finished.now ?? null; return { value: n, unit: "条", label: "本周成片", week: s?.finished, line: n ? `这周做了 ${n} 条，再来一条？` : "素材给我，今天做一条？" }; }
    case "agent": { const n = s?.reached.now ?? null; return { value: n, unit: "人", label: "本周触达", week: s?.reached, line: n ? `这周帮你聊了 ${n} 位客户` : "选好客户，我去挨个聊" }; }
    case "business": { const n = s?.leads.now ?? null; return { value: n, unit: "条", label: "本周线索", week: s?.leads, line: n ? `找到 ${n} 个想买的人，去看看？` : "给我一个词，我去找客户" }; }
    case "operations": { const n = s?.details.now ?? null; return { value: n, unit: "张", label: "本周详情图", week: s?.details, line: n ? `这周出了 ${n} 张详情图` : "一张产品图，整套详情页" }; }
    case "materials": { const n = s ? s.materials ?? 0 : null; return { value: n, unit: "段", label: "素材库", line: n ? `素材库有 ${n} 段了` : "现场画面交给我管" }; }
    case "tutorials": { const n = s?.published.now ?? null; return { value: n, unit: "条", label: "本周发出", week: s?.published, line: n ? `这周发出去 ${n} 条视频` : "几个平台，一键发出去" }; }
  }
}

// Motion only where it says something, and once: numbers count up when they arrive, an employee greets
// when you point at her, one greets you when the page opens. Nothing loops; a low-power computer, Windows'
// "turn off animations" or a window not in use gets the still page (the 省电 rules in power-saving.ts).
function useCountUp(target: number | null, live: boolean) {
  const [shown, setShown] = useState<number | null>(live ? 0 : target);
  const from = useRef(0);
  useEffect(() => {
    if (target === null) { setShown(null); return; }
    if (!live) { setShown(target); from.current = target; return; }
    const start = performance.now(), begin = from.current, span = 900;
    let frame = 0;
    const step = (at: number) => {
      const t = Math.min(1, (at - start) / span), eased = 1 - Math.pow(1 - t, 3);
      setShown(Math.round(begin + (target - begin) * eased));
      if (t < 1) frame = requestAnimationFrame(step); else from.current = target;
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [target, live]);
  return shown;
}

function greetingOf(hour = new Date().getHours()) {
  return hour < 6 ? "夜深了" : hour < 11 ? "早上好" : hour < 14 ? "中午好" : hour < 18 ? "下午好" : "晚上好";
}
const WEEKDAY = "日一二三四五六";
const FIRST_KEY = "home-first-greeter";

// 主页（用户 2026-12-01：活泼型，不以登录页为标杆，参考 Bento 网格与大厂落地页）：一整面大小不一的格子——
// 左上大标题和主按钮，中间深色格放示例成片，右边「今天」和「这 7 天」，下面 6 位 AI 员工各一格，大数字是她们自己的成绩。
export function AgentOverview({ preferences, onOpenRole, onStart, workflowTasks = [] }: {
  preferences: RolePreferences;
  onOpenRole: (role: AgentRoleKey) => void;
  onStart: () => void;
  workflowTasks?: Loose[];
}) {
  // Sources are read on opening and whenever the window comes back; WeChat tasks come live from the app.
  const [sources, setSources] = useState<Sources>();
  const refresh = useCallback(() => { void readSources().then(setSources); }, []);
  const stats = useMemo(() => sources && overviewStats({ ...sources, workflowTasks }), [sources, workflowTasks]);
  const days = useMemo(() => sources ? dailyActivity({ ...sources, workflowTasks }) : null, [sources, workflowTasks]);
  useEffect(() => {
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);
  const active = useWindowActive();
  const live = !lowPowerDevice && active;

  // One employee says hello when the page opens: the one with the best week, otherwise the next in turn.
  const [greeter, setGreeter] = useState<AgentRoleKey | null>(null);
  const greetedOnOpen = useRef(false);
  useEffect(() => {
    if (greetedOnOpen.current || !stats || !live) return;
    greetedOnOpen.current = true;
    const best = AGENT_ROLE_ORDER.map((key) => [key, mateOf(key, stats).week] as const).filter(([, week]) => week && gain(week) > 0)
      .sort((a, b) => gain(b[1]!) - gain(a[1]!))[0]?.[0];
    let next: AgentRoleKey = AGENT_ROLE_ORDER[0];
    try { next = AGENT_ROLE_ORDER[(AGENT_ROLE_ORDER.indexOf(localStorage.getItem(FIRST_KEY) as AgentRoleKey) + 1) % AGENT_ROLE_ORDER.length] || next; localStorage.setItem(FIRST_KEY, next); } catch { /* Only a convenience. */ }
    // After 小玺's wave, not on top of it.
    const timer = window.setTimeout(() => setGreeter(best || next), 2200);
    return () => window.clearTimeout(timer);
  }, [stats, live]);

  const now = new Date();
  return <div className={`home${live ? " is-live" : ""}`}>
    <Hero greeting={greetingOf(now.getHours())} date={`${now.getMonth() + 1}月${now.getDate()}日 星期${WEEKDAY[now.getDay()]}`} onStart={onStart} live={live} />
    <section className="home-cell home-reel-cell" aria-label="示例成片">
      <p className="home-cell-label is-light"><Video size={18} aria-hidden="true" />示例成片</p>
      <HomeReel />
    </section>
    <Today day={days?.[6]} published={stats?.publishedToday ?? null} live={live} />
    <Week days={days} live={live} />
    <section className="home-crew" aria-label="6 位 AI 员工">
      {AGENT_ROLE_ORDER.map((key, index) => <MateCard key={key} role={key} index={index} preferences={preferences} mate={mateOf(key, stats)} live={live}
        greeting={greeter === key} onGreet={() => setGreeter(key)} onDone={() => setGreeter((current) => current === key ? null : current)} onOpen={() => onOpenRole(key)} />)}
    </section>
  </div>;
}

function Hero({ greeting, date, onStart, live }: { greeting: string; date: string; onStart: () => void; live: boolean }) {
  const box = useRef<HTMLElement>(null), frame = useRef(0);
  // A soft light follows the pointer across the headline card (one paint per frame while the pointer moves, none otherwise).
  const follow = (event: MouseEvent<HTMLElement>) => {
    if (!live || frame.current) return;
    const { clientX, clientY } = event;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const rect = box.current?.getBoundingClientRect();
      if (rect) { box.current!.style.setProperty("--mx", `${clientX - rect.left}px`); box.current!.style.setProperty("--my", `${clientY - rect.top}px`); }
    });
  };
  return <section ref={box} className="home-cell home-hero" aria-label="素材进来，客户跟着来" onMouseMove={follow}>
    <p className="home-hello"><span className="home-online" aria-hidden="true" />{greeting} · {date}<b>6 位 AI 员工在线</b></p>
    <h1>素材进来，<br /><em>客户</em>跟着来</h1>
    <button type="button" className="home-start" onClick={onStart}><span><Play size={22} fill="currentColor" aria-hidden="true" />马上做一条</span></button>
    {/* 小玺 waves when the page opens, then watches the pointer; it rests on its own (MascotPet). */}
    <div className="home-mascot"><MascotHello moment="idle" width={200} /></div>
  </section>;
}

function Today({ day, published, live }: { day?: DayCounts; published: number | null; live: boolean }) {
  const rows = [
    { icon: Send, label: "发出", value: published, unit: "条" },
    { icon: UserPlus, label: "触达", value: day ? day.reached : null, unit: "人" },
    { icon: Sparkles, label: "新线索", value: day ? day.leads : null, unit: "条" }
  ];
  return <section className="home-cell home-today" aria-label="今天">
    <p className="home-cell-label"><span className="home-online" aria-hidden="true" />今天</p>
    <ul>{rows.map((row) => <TodayRow key={row.label} {...row} live={live} />)}</ul>
  </section>;
}
function TodayRow({ icon: Icon, label, value, unit, live }: { icon: typeof Send; label: string; value: number | null; unit: string; live: boolean }) {
  const shown = useCountUp(value, live);
  return <li><i aria-hidden="true"><Icon size={20} /></i><span>{label}</span><b>{shown ?? "—"}</b><small>{unit}</small></li>;
}

function Week({ days, live }: { days: DayCounts[] | null; live: boolean }) {
  const totals = (days || []).map((day) => day.finished + day.reached + day.leads);
  const sum = totals.reduce((a, b) => a + b, 0), top = Math.max(1, ...totals);
  const shown = useCountUp(days ? sum : null, live);
  const today = new Date().getDay();
  return <section className="home-cell home-week" aria-label={`这 7 天 AI 员工一共做了 ${sum} 件事`}>
    <p className="home-cell-label">这 7 天</p>
    <p className="home-week-total"><b>{shown ?? "—"}</b><small>件事</small></p>
    <div className="home-bars" aria-hidden="true">
      {Array.from({ length: 7 }, (_, index) => <span key={index} className={index === 6 ? "is-today" : ""} title={`${totals[index] || 0} 件`}>
        <i style={{ "--h": `${Math.max(6, (totals[index] || 0) / top * 100)}%`, "--d": `${index * 60}ms` } as CSSProperties} />
        <small>{index === 6 ? "今" : WEEKDAY[(today - 6 + index + 7) % 7]}</small>
      </span>)}
    </div>
  </section>;
}

function MateCard({ role, index, preferences, mate, live, greeting, onGreet, onDone, onOpen }: {
  role: AgentRoleKey; index: number; preferences: RolePreferences; mate: Mate; live: boolean; greeting: boolean;
  onGreet: () => void; onDone: () => void; onOpen: () => void;
}) {
  const appearance = appearanceFor(role, preferences[role].appearanceId);
  const shown = useCountUp(mate.value, live);
  const up = mate.week ? gain(mate.week) : 0;
  const card = useRef<HTMLButtonElement>(null), frame = useRef(0);
  const [bubble, setBubble] = useState(false);
  const bubbleTimer = useRef(0);
  // The greeting clip plays once and her line stays a little longer, whatever happens to the clip.
  useEffect(() => {
    if (!greeting) return;
    setBubble(true);
    window.clearTimeout(bubbleTimer.current);
    bubbleTimer.current = window.setTimeout(() => setBubble(false), 4200);
  }, [greeting]);
  useEffect(() => () => window.clearTimeout(bubbleTimer.current), []);
  const tilt = (event: MouseEvent<HTMLButtonElement>) => {
    if (!live || frame.current) return;
    const { clientX, clientY } = event;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const rect = card.current?.getBoundingClientRect();
      if (!rect) return;
      const x = (clientX - rect.left) / rect.width, y = (clientY - rect.top) / rect.height;
      card.current!.style.setProperty("--rx", `${((0.5 - y) * 6).toFixed(2)}deg`);
      card.current!.style.setProperty("--ry", `${((x - 0.5) * 8).toFixed(2)}deg`);
      card.current!.style.setProperty("--mx", `${(x * 100).toFixed(1)}%`);
      card.current!.style.setProperty("--my", `${(y * 100).toFixed(1)}%`);
    });
  };
  const rest = () => { card.current?.style.setProperty("--rx", "0deg"); card.current?.style.setProperty("--ry", "0deg"); };
  return <button ref={card} type="button" className={`home-cell home-mate${greeting ? " is-greeting" : ""}`} onClick={onOpen}
    onMouseEnter={() => { if (live && !greeting) onGreet(); }} onMouseMove={tilt} onMouseLeave={rest} onFocus={() => { if (live && !greeting) onGreet(); }}
    style={{ "--mate-surface": appearance.surface, "--mate-soft": appearance.soft, "--mate-accent": appearance.accent, "--mate-strong": appearance.strong, "--i": index } as CSSProperties}
    aria-label={`${AGENT_ROLE_IDENTITIES[role].responsibility}，${preferences[role].name}，${mate.label} ${mate.value ?? 0} ${mate.unit}`}>
    <span className="home-mate-who"><strong>{AGENT_ROLE_IDENTITIES[role].responsibility}</strong><em>{preferences[role].name}</em></span>
    <span className="home-mate-figure" aria-hidden="true">
      {greeting && live
        ? <video src={characterAsset(`login/${role}.webm`)} poster={characterAsset(`login/${role}.webp`)} autoPlay muted playsInline onEnded={onDone} onError={onDone} />
        : <img src={characterAsset(`login/${role}.webp`)} alt="" />}
    </span>
    {bubble && <span className="home-bubble" role="status">{mate.line}</span>}
    <span className="home-mate-stat">
      <span className="home-mate-number"><b>{shown ?? "—"}</b><small>{mate.unit}</small>{up > 0 && <i className="home-up" title={`比上周多 ${up}`}><Flame size={15} aria-hidden="true" />+{up}</i>}</span>
      <span className="home-mate-label">{mate.label}</span>
    </span>
  </button>;
}
