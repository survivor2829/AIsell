import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { Film, Flame, Image, Play, Send, Sparkles, UserPlus, Video } from "lucide-react";
import { AGENT_ROLE_ORDER, AGENT_ROLE_IDENTITIES, appearanceFor, characterAsset, type AgentRoleKey, type RolePreferences } from "./role-appearance";
import { dailyActivity, gain, overviewStats, todayActiveCount, todayHighlights, weeklyReport, type ActivityKey, type DayCounts, type OverviewStats, type WeekCount } from "./overview-stats";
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

// Each employee's own number for the week.
type Mate = { value: number | null; unit: string; label: string; week?: WeekCount };
function mateOf(key: AgentRoleKey, s: OverviewStats | undefined): Mate {
  switch (key) {
    case "production": { const n = s?.finished.now ?? null; return { value: n, unit: "条", label: "本周成片", week: s?.finished }; }
    case "agent": { const n = s?.reached.now ?? null; return { value: n, unit: "人", label: "本周触达", week: s?.reached }; }
    case "business": { const n = s?.leads.now ?? null; return { value: n, unit: "条", label: "本周线索", week: s?.leads }; }
    case "operations": { const n = s?.details.now ?? null; return { value: n, unit: "张", label: "本周详情图", week: s?.details }; }
    case "materials": { const n = s ? s.materials ?? 0 : null; return { value: n, unit: "段", label: "素材库" }; }
    case "tutorials": { const n = s?.published.now ?? null; return { value: n, unit: "条", label: "本周发出", week: s?.published }; }
  }
}

// Motion only where it says something, and once: numbers count up when they arrive. Nothing loops; a low-power computer, Windows'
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

// Each output category maps cleanly to its display icon, unit, and AI employee destination.
const ACTIVITY_META: Record<ActivityKey, { icon: typeof Send; label: string; unit: string; role: AgentRoleKey }> = {
  finished: { icon: Film, label: "成片", unit: "条", role: "production" },
  details: { icon: Image, label: "详情图", unit: "张", role: "operations" },
  reached: { icon: UserPlus, label: "触达", unit: "人", role: "agent" },
  published: { icon: Send, label: "发出", unit: "条", role: "tutorials" },
  leads: { icon: Sparkles, label: "新线索", unit: "条", role: "business" }
};

// 主页（用户 2026-12-01：活泼型，不以登录页为标杆，参考 Bento 网格与大厂落地页）：一整面大小不一的格子——
// 左上大标题和主按钮，中间深色格放示例成片，右边「今日产出」和「本周战报」，下面 6 位 AI 员工各一格，大数字是她们自己的成绩。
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
  // The page comes in once: switching to another program and back must not replay it (review 2026-12-01).
  const [entered, setEntered] = useState(false);
  useEffect(() => { if (live) setEntered(true); }, [live]);

  const now = new Date();
  return <div className={`home${live ? " is-live" : ""}${entered ? " is-entered" : ""}`}>
    <Hero greeting={greetingOf(now.getHours())} date={`${now.getMonth() + 1}月${now.getDate()}日 星期${WEEKDAY[now.getDay()]}`} onStart={onStart} live={live} />
    <section className="home-cell home-reel-cell" aria-label="示例成片">
      <p className="home-cell-label is-light"><Video size={18} aria-hidden="true" />示例成片</p>
      <HomeReel />
    </section>
    <Today day={days?.[6]} loaded={days !== null} live={live} onOpenRole={onOpenRole} onStart={onStart} />
    <Week stats={stats} days={days} live={live} onOpenRole={onOpenRole} />
    <section className="home-crew" aria-label="6 位 AI 员工">
      {AGENT_ROLE_ORDER.map((key, index) => <MateCard key={key} role={key} index={index} preferences={preferences} mate={mateOf(key, stats)} live={live} onOpen={() => onOpenRole(key)} />)}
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

function Today({ day, loaded, live, onOpenRole, onStart }: {
  day?: DayCounts; loaded: boolean; live: boolean; onOpenRole: (role: AgentRoleKey) => void; onStart: () => void;
}) {
  const rows = todayHighlights(day, 3);
  const activeTotal = todayActiveCount(day);
  return <section className="home-cell home-today" aria-label="今日产出">
    <div className="home-cell-head">
      <p className="home-cell-label"><span className="home-online" aria-hidden="true" />今日产出</p>
      {activeTotal > rows.length && <span className="home-cell-meta">共 {activeTotal} 类</span>}
    </div>
    {!loaded ? (
      <p className="home-loading">正在读取今日记录…</p>
    ) : rows.length > 0 ? (
      <ul>
        {rows.map((item) => {
          const meta = ACTIVITY_META[item.key];
          return <TodayRow key={item.key} icon={meta.icon} label={meta.label} value={item.value} unit={meta.unit} live={live} onOpen={() => onOpenRole(meta.role)} />;
        })}
      </ul>
    ) : (
      <div className="home-empty">
        <p>今日刚开工，还没有新产出</p>
        <div className="home-empty-actions">
          <button type="button" className="home-quick-btn is-primary" onClick={onStart}>做条视频</button>
          <button type="button" className="home-quick-btn" onClick={() => onOpenRole("agent")}>去触达</button>
        </div>
      </div>
    )}
  </section>;
}
function TodayRow({ icon: Icon, label, value, unit, live, onOpen }: {
  icon: typeof Send; label: string; value: number | null; unit: string; live: boolean; onOpen: () => void;
}) {
  const shown = useCountUp(value, live);
  return <li>
    <button type="button" className="home-today-row" onClick={onOpen} aria-label={`${label} ${value ?? 0} ${unit}，点击查看`}>
      <i aria-hidden="true"><Icon size={20} /></i>
      <span>{label}</span>
      <b>{shown ?? "—"}</b>
      <small>{unit}</small>
    </button>
  </li>;
}

function Week({ stats, days, live, onOpenRole }: {
  stats: OverviewStats | undefined; days: DayCounts[] | null; live: boolean; onOpenRole: (role: AgentRoleKey) => void;
}) {
  const report = useMemo(() => weeklyReport(stats, days, 4), [stats, days]);
  const subtitle = report.activeDays > 0 ? `近 7 天活跃 ${report.activeDays} 天` : "近 7 天";
  return <section className="home-cell home-week" aria-label={`本周战报，${subtitle}`}>
    <div className="home-cell-head">
      <p className="home-cell-label">本周战报</p>
      <span className="home-cell-meta">{subtitle}</span>
    </div>
    {!days ? (
      <p className="home-loading">正在统计近 7 天成果…</p>
    ) : report.items.length > 0 ? (
      <div className="home-week-grid" data-count={report.items.length}>
        {report.items.map((item) => {
          const meta = ACTIVITY_META[item.key];
          return <WeekItemCard key={item.key} icon={meta.icon} label={meta.label} value={item.value} unit={meta.unit} delta={item.gain} live={live} onOpen={() => onOpenRole(meta.role)} />;
        })}
      </div>
    ) : (
      <div className="home-empty">
        <p>近 7 天暂无产出记录</p>
        <span>视频、详情图、触达、分发与线索会自动汇总</span>
      </div>
    )}
  </section>;
}
function WeekItemCard({ icon: Icon, label, value, unit, delta, live, onOpen }: {
  icon: typeof Send; label: string; value: number; unit: string; delta: number; live: boolean; onOpen: () => void;
}) {
  const shown = useCountUp(value, live);
  return <button type="button" className="home-week-item" onClick={onOpen} aria-label={`${label} ${value} ${unit}${delta > 0 ? `，比上周多 ${delta}` : ""}，点击查看`}>
    <span className="home-week-top">
      <i aria-hidden="true"><Icon size={16} /></i>
      <span>{label}</span>
      {delta > 0 && <em className="home-week-gain" title={`比上周多 ${delta}`}>+{delta}</em>}
    </span>
    <span className="home-week-val"><b>{shown ?? value}</b><small>{unit}</small></span>
  </button>;
}

// The home page shows the six still (user 2026-12-02: videos belong on each module's own page, not here).
function MateCard({ role, index, preferences, mate, live, onOpen }: {
  role: AgentRoleKey; index: number; preferences: RolePreferences; mate: Mate; live: boolean; onOpen: () => void;
}) {
  const appearance = appearanceFor(role, preferences[role].appearanceId);
  const shown = useCountUp(mate.value, live);
  const up = mate.week ? gain(mate.week) : 0;
  const card = useRef<HTMLButtonElement>(null), frame = useRef(0);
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
  return <button ref={card} type="button" className={`home-cell home-mate is-${role}`} onClick={onOpen}
    onMouseMove={tilt} onMouseLeave={rest}
    style={{ "--mate-surface": appearance.surface, "--mate-soft": appearance.soft, "--mate-accent": appearance.accent, "--mate-strong": appearance.strong, "--i": index } as CSSProperties}
    aria-label={`${AGENT_ROLE_IDENTITIES[role].responsibility}，${preferences[role].name}，${mate.label} ${mate.value ?? 0} ${mate.unit}`}>
    <span className="home-mate-who"><strong>{AGENT_ROLE_IDENTITIES[role].responsibility}</strong><em>{preferences[role].name}</em></span>
    <span className="home-mate-figure" aria-hidden="true">
      <img src={characterAsset(`login/${role}.webp`)} alt="" />
    </span>
    <span className="home-mate-stat">
      <span className="home-mate-number"><b>{shown ?? "—"}</b><small>{mate.unit}</small>{up > 0 && <i className="home-up" title={`比上周多 ${up}`}><Flame size={15} aria-hidden="true" />+{up}</i>}</span>
      <span className="home-mate-label">{mate.label}</span>
    </span>
  </button>;
}
