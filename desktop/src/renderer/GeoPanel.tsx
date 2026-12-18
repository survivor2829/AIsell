import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, Ban, Check, CheckCircle2, ChevronRight, Clock, Copy, ExternalLink, Eye, FileText, FolderOpen, Globe, Image as ImageIcon, LayoutDashboard, Loader2, Pencil, Plus, RefreshCw, RotateCcw, Send, Sparkles, Trash2, Users, X } from "lucide-react";
import type { GeoAccount, GeoArticle, GeoBrand, GeoCoverMode, GeoMediaAsset, GeoMediaSlot, GeoPlanItem, GeoPublication, GeoResult, GeoState } from "./geo-types";
import "./GeoPanel.css";

// GEO in the Apple-like layout the user chose (2026-11-26): one thing per screen on the first visit, then one home
// page — four rings for the four assistants, three numbers, the one thing to do today, and the customers' questions.
type Sheet = { kind: "plan" } | { kind: "article"; id: string } | { kind: "paste" } | { kind: "paste-answer"; questionId?: string } | { kind: "question"; id: string } | { kind: "inquiry" } | { kind: "accounts" } | { kind: "company" } | { kind: "records" };
type GeoTab = "overview" | "accounts" | "check" | "articles" | "publish";
type Look = { short: string; color: string };
type Run = (key: string, action: string, payload?: Record<string, unknown>, success?: string) => Promise<GeoResult | undefined>;
type Open = (sheet: Sheet) => void;
type Action = { label: string; onClick: () => void };
type Task = { title: string; desc: string; tone?: "live" | "warn"; progress?: number; primary?: Action; secondary?: Action };

const ENGINE_LOOK: Record<string, Look> = { doubao: { short: "豆", color: "#ff7a45" }, qianwen: { short: "千", color: "#7c5cff" }, deepseek: { short: "D", color: "#3b82f6" }, yuanbao: { short: "元", color: "#10b981" } };
const PLATFORM_LOOK: Record<string, Look> = { toutiao: { short: "头", color: "#f04142" }, baijiahao: { short: "百", color: "#2f6bff" }, sohu: { short: "搜", color: "#e8960c" }, zhihu: { short: "知", color: "#1772f6" } };
const GREY: Look = { short: "·", color: "#a1a1a6" };
const STATUS_TEXT: Record<GeoPublication["status"], string> = { scheduled: "按计划待发", queued: "马上发", running: "正在发", public: "已发出", reviewing: "平台审核中", failed: "没发出", unknown: "等平台结果", cancelled: "已取消" };
const GROUPS = ["本地", "场景", "价格", "选购", "售后", "大词"];
const VIA = ["电话", "微信", "抖音私信", "上门", "其他"];
const FROM = ["豆包", "千问", "DeepSeek", "元宝", "抖音", "搜公司名", "其他", "不记得"];
const WEEKDAY = "日一二三四五六";
const pad = (value: number) => String(value).padStart(2, "0");
const dateOf = (iso?: string) => { const date = new Date(iso || ""); return Number.isNaN(date.getTime()) ? null : date; };
const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
function dayName(iso?: string) {
  const date = dateOf(iso);
  if (!date) return "";
  const diff = Math.round((startOfDay(date) - startOfDay(new Date())) / 86_400_000);
  if (diff === 0) return "今天";
  if (diff === 1) return "明天";
  if (diff === -1) return "昨天";
  return `${date.getMonth() + 1}月${date.getDate()}日 周${WEEKDAY[date.getDay()]}`;
}
const timeOf = (iso?: string) => { const date = dateOf(iso); return date ? `${pad(date.getHours())}:${pad(date.getMinutes())}` : ""; };
const when = (iso?: string) => (iso && dateOf(iso) ? `${dayName(iso)} ${timeOf(iso)}` : "");
const percent = (part: number, whole: number) => (whole ? Math.round(part / whole * 100) : 0);
const progressOf = (state: GeoState) => (state.progress?.total ? percent(state.progress.done, state.progress.total) : 0);
const channelName = (state: GeoState, id: string) => state.channels.find((item) => item.id === id)?.name || id;
const engineName = (state: GeoState, id = "doubao") => state.engines.find((item) => item.id === id)?.name || id;
const accountsOf = (state: GeoState, platform: string) => state.accounts.accounts.filter((account) => account.platform === platform);
const publishingAccounts = (state: GeoState) => state.accounts.accounts.filter((account) => account.status === "active" && state.channels.some((item) => item.id === account.platform && item.available));
const aiReady = (state: GeoState) => state.engines.some((engine) => engine.available && accountsOf(state, engine.id).some((account) => account.status === "active"));
function resolveVerifyAccountId(state: GeoState, item: { accountId: string; platform: string }): string {
  const list = state.accounts.accounts;
  return list.find((a) => a.id === item.accountId)?.id
    || list.find((a) => a.platform === item.platform && a.status === "active")?.id
    || list.find((a) => a.platform === item.platform)?.id
    || "";
}
function PubStatusBadge({ status, reason, detail }: { status: GeoPublication["status"]; reason?: string; detail?: string }) {
  const tip = [STATUS_TEXT[status], detail || reason].filter(Boolean).join(" · ");
  const icon = status === "public" ? <CheckCircle2 size={16} />
    : status === "failed" ? <AlertCircle size={16} />
      : status === "running" || status === "queued" ? <Loader2 size={16} className="ga-spin" />
        : status === "cancelled" ? <Ban size={15} />
          : <Clock size={16} />;
  return <span className={`ga-status-icon is-${status}`} title={tip} aria-label={STATUS_TEXT[status]}>{icon}</span>;
}
const sortedQuestions = (state: GeoState) => [...state.questions].sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group));
const brandNames = (brand: GeoBrand) => [brand.name, ...brand.aliases].filter(Boolean);
const brandForm = (brand: GeoBrand) => ({ name: brand.name, services: brand.services, regions: brand.regions.join("、"), cases: brand.cases, aliases: brand.aliases.join("、"), restrictions: brand.restrictions, voice: brand.voice || "" });

function Mark({ look, dim }: { look: Look; dim?: boolean }) {
  return <span className={`ga-mark${dim ? " is-dim" : ""}`} style={{ "--c": look.color } as CSSProperties} aria-hidden="true">{look.short}</span>;
}
function Tag({ group }: { group: string }) {
  return <span className={`ga-tag${group === "大词" ? " is-big" : ""}`}>{group}</span>;
}
function highlight(text: string, names: string[]): ReactNode[] {
  const wanted = names.filter(Boolean).sort((a, b) => b.length - a.length);
  if (!wanted.length) return [text];
  const pattern = new RegExp(`(${wanted.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  return text.split(pattern).map((part, index) => (wanted.some((name) => name.toLowerCase() === part.toLowerCase()) ? <mark key={index}>{part}</mark> : <span key={index}>{part}</span>));
}

function renderInlineBold(text: string): ReactNode[] {
  return String(text || "").split(/(==[^=\n]{1,60}==|\*\*[^*]+\*\*)/g).map((part, idx) => {
    if (part.startsWith("==") && part.endsWith("==") && part.length > 4) {
      return <mark key={idx} className="ga-inline-red">{part.slice(2, -2)}</mark>;
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={idx} className="ga-inline-strong">{part.slice(2, -2)}</strong>;
    }
    return <span key={idx}>{part}</span>;
  });
}

function expertAsset(file: string) {
  return new URL(`./geo-experts/${file}`, document.baseURI).toString();
}

const GEO_EXPERTS = [
  { key: "planner" as const, title: "选题总编", job: "定好题 · 找角度", file: "planner.png", accent: "#d97706" },
  { key: "visual" as const, title: "配图导演", job: "挑原图 · AI补图", file: "visual.png", accent: "#0284c7" },
  { key: "writer" as const, title: "金牌主笔", job: "写好文 · 加Emoji", file: "writer.png", accent: "#7c3aed" },
  { key: "critic" as const, title: "审校主编", job: "标重点 · 精排版", file: "critic.png", accent: "#c91429" }
];

const SOURCE_BADGE: Record<GeoMediaSlot["kind"], string> = {
  library: "实拍素材",
  chart: "麦肯锡专业图表",
  table_card: "对比矩阵图",
  ai: "AI 场景补图"
};

function articleBadgeSummary(article: GeoArticle): string {
  const parts: string[] = [];
  if (article.targetPersonaLabel) parts.push(article.targetPersonaLabel);
  parts.push(`${article.body.length} 字`);
  const slots = article.mediaSlots || [];
  const photos = slots.filter((s) => s.kind === "library" || s.kind === "ai").length;
  const charts = slots.filter((s) => s.kind === "chart" || s.kind === "table_card").length;
  if (photos > 0) parts.push(`${photos} 张实拍/配图`);
  if (charts > 0) parts.push(`${charts} 张专业图表`);
  else if (article.table) parts.push("含对比表");
  return parts.join(" · ");
}

function countBrandMentions(text: string, brand: GeoBrand): number {
  const names = [brand.name, ...brand.aliases].map((n) => n.trim()).filter((n) => n.length >= 2);
  if (!names.length || !text) return 0;
  const pattern = new RegExp(names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi");
  return (text.match(pattern) || []).length;
}

function MediaLibraryBar({ state, run, busy }: { state: GeoState; run: Run; busy: boolean }) {
  const media = state.media;
  const libAssets = (media?.assets || []).filter((a) => a.kind === "photo" || a.kind === "video_frame");
  const sources = media?.sources || [];
  const total = media?.visionTotalCount ?? libAssets.length;
  const recentFocus = media?.recentFocus || [];
  const notesCount = media?.notesCount || 0;

  return <div className="ga-media-bar">
    <div className="ga-media-top">
      <div className="ga-media-stat-row">
        <span className="ga-media-big-pill" title="已接入的实拍图和视频画面数量">
          <ImageIcon size={16} />
          <strong>{total > 0 ? `${total} 张图/视频` : "连接你的图库或网盘"}</strong>
        </span>
        {notesCount > 0 && <span className="ga-media-big-pill" title="已读懂的笔记和文档">
          <FileText size={15} />
          <strong>{notesCount} 份文档</strong>
        </span>}
        {recentFocus.slice(0, 4).map((topic) => (
          <span key={topic} className="ga-source-pill">{topic.replace(/^\d+[.、]/u, "")}</span>
        ))}
      </div>
      <div className="ga-actions">
        <button type="button" className="ga-btn sm is-quiet" disabled={busy} title="添加本地或共享网盘文件夹" onClick={() => void run("choose-media", "choose-media-folder", {}, "已连上文件夹，正在挑高清图。")}><FolderOpen size={15} /><strong>选择素材文件夹</strong></button>
        <button type="button" className="ga-btn sm is-quiet" disabled={busy} title="直接导入几张照片、视频或文档" onClick={() => void run("import-files", "import-media-files", {}, "图片和文档已导入。")}><Plus size={15} /><strong>上传图片/视频</strong></button>
        <button type="button" className="ga-btn sm is-quiet" disabled={busy} title="复用软件主素材库里的视频和图片" onClick={() => void run("sync-main", "sync-main-library", {}, "软件已有素材已导入。")}><ImageIcon size={15} /><strong>导入软件已有素材</strong></button>
        {sources.some((s) => s.kind === "folder") && <button type="button" className="ga-btn sm is-ghost" disabled={busy} title="扫描网盘或文件夹里刚传的新图新视频" onClick={() => void run("refresh-media", "refresh-media-folder", {}, "已刷新最新上传的图和视频。")}><RefreshCw size={14} /><strong>刷新最新素材</strong></button>}
      </div>
    </div>
    {sources.length > 0 && <div className="ga-source-pills" aria-label="已连接目录">
      {sources.map((src) => (
        <span key={src.id} className={`ga-source-pill${src.online === false ? " is-offline" : ""}`}>
          <i className={`ga-dot is-${src.online === false ? "warn" : "ok"}`} />
          <span>{src.label}（{src.count}）{src.online === false ? " · 离线缓存" : ""}</span>
          <button type="button" className="ga-icon" style={{ padding: 2 }} aria-label={`移除 ${src.label}`} disabled={busy} onClick={() => void run(`rm-src-${src.id}`, "remove-media-source", { id: src.id }, "已移除。")}><X size={12} /></button>
        </span>
      ))}
    </div>}
  </div>;
}

export function GeoPanel() {
  const api = window.xiaoxiGeo;
  const [state, setState] = useState<GeoState>();
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [step, setStep] = useState<1 | 2 | 3 | null>(null);
  const [skipped, setSkipped] = useState(false);
  const [activeTab, setActiveTab] = useState<GeoTab>("overview");

  useEffect(() => {
    if (!api) { setError("GEO 服务还没有连接，请重新打开软件。"); return; }
    let active = true;
    const off = api.onUpdate((next) => { if (active) setState(next); });
    void api.invoke("status").then((result) => { if (!active) return; if (result.state) setState(result.state); if (!result.ok) setError(result.error || "GEO 记录读取失败。"); });
    return () => { active = false; off(); };
  }, [api]);
  useEffect(() => { if (!toast) return undefined; const timer = window.setTimeout(() => setToast(""), 2800); return () => window.clearTimeout(timer); }, [toast]);
  const needed = !state || skipped ? null : !state.brand.name || !state.brand.services ? 1 : !state.questions.length ? 2 : !state.visibilityRuns.length && !state.publications.length && !state.plan ? 3 : null;
  // The questions step stays until the user has looked at the list: AI suggestions arriving must not skip past it.
  useEffect(() => { if (needed === 2 && step === null) setStep(2); }, [needed, step]);
  useEffect(() => {
    if (!sheet) return undefined;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setSheet(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sheet]);

  const run: Run = async (key, action, payload = {}, success = "") => {
    if (!api) return undefined;
    setPending(key); setError("");
    try {
      const result = await api.invoke(action, payload);
      if (result.state) setState(result.state);
      if (!result.ok) setError(result.error || "操作没有完成，请稍后再试。");
      else if (success) setToast(success);
      return result;
    } catch { setError("操作没有完成，请稍后再试。"); return undefined; }
    finally { setPending(""); }
  };
  // One tap on a platform: make its entry if there is none, then open its own sign-in window.
  const connect = async (platform: string) => {
    if (!state) return;
    let account = accountsOf(state, platform).find((item) => item.status !== "active");
    if (!account) {
      const added = await run(`add-${platform}`, "account-add", { platform });
      account = added?.ok ? added.state?.accounts.accounts.filter((item) => item.platform === platform && item.status !== "active").at(-1) : undefined;
    }
    if (account) await run(`login-${account.id}`, "account-login", { id: account.id }, "登录窗口打开了，扫码后会自动认出来。");
  };

  if (!state) return <div className="ga">{error ? <p className="ga-error" role="alert">{error}</p> : <p className="ga-muted">正在打开…</p>}</div>;
  const onboarding = step ?? needed;
  const busy = Boolean(pending) || Boolean(state.busy);
  return <div className="ga">
    {error && <div className="ga-error" role="alert"><span>{error}</span><button type="button" aria-label="关闭提示" onClick={() => setError("")}><X size={16} /></button></div>}
    {onboarding
      ? <Onboarding state={state} step={onboarding} reach={needed ?? 3} go={setStep} run={run} busy={busy} connect={connect} onSkip={() => { setSkipped(true); setStep(null); }} onOpenAccounts={() => { setSkipped(true); setStep(null); setActiveTab("accounts"); }} />
      : <GeoWorkbench state={state} activeTab={activeTab} setActiveTab={setActiveTab} run={run} busy={busy} open={setSheet} connect={connect} />}
    {sheet && createPortal(<div className="ga-portal"><SheetView key={JSON.stringify(sheet)} sheet={sheet} state={state} run={run} busy={busy} open={setSheet} close={() => setSheet(null)} connect={connect} /></div>, document.body)}
    {toast && <div className="ga-toast" role="status">{toast}</div>}
  </div>;
}

/* ---------- first visit: three steps ---------- */
function Steps({ step, reach, go }: { step: number; reach: number; go: (step: 1 | 2 | 3) => void }) {
  return <ol className="ga-steps" aria-label="开通步骤">{["公司", "问题", "扫码"].map((name, index) => {
    const number = (index + 1) as 1 | 2 | 3;
    return <li key={name}><button type="button" className={step === number ? "is-on" : step > number ? "is-done" : ""} aria-current={step === number ? "step" : undefined} disabled={number > reach} onClick={() => go(number)}><i>{step > number ? <Check size={13} /> : number}</i>{name}</button></li>;
  })}</ol>;
}
function Onboarding({ state, step, reach, go, run, busy, connect, onSkip, onOpenAccounts }: { state: GeoState; step: 1 | 2 | 3; reach: number; go: (step: 1 | 2 | 3 | null) => void; run: Run; busy: boolean; connect: (platform: string) => Promise<void>; onSkip: () => void; onOpenAccounts: () => void }) {
  const [form, setForm] = useState(() => brandForm(state.brand));
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) => setForm({ ...form, [key]: event.target.value });
  if (step === 1) return <section className="ga-ob">
    <Steps step={1} reach={reach} go={go} />
    <h1>你是做什么的？</h1>
    <p className="ga-lead">AI 只用你填的真实信息写内容，不会编。</p>
    <div className="ga-card ga-form">
      <label className="ga-field"><span>公司名</span><input value={form.name} placeholder="例如：成都洁美清洁设备" onChange={set("name")} /></label>
      <label className="ga-field"><span>卖什么，有什么特点</span><textarea rows={3} value={form.services} placeholder="例如：商用洗地机销售和租赁，成都市内可以上门演示，提供维修保养" onChange={set("services")} /></label>
      <label className="ga-field"><span>在哪做生意</span><input value={form.regions} placeholder="例如：成都、重庆" onChange={set("regions")} /></label>
      <details className="ga-more"><summary>更多（选填，写得越具体文章越有用）</summary>
        <label className="ga-field"><span>真实案例</span><textarea rows={3} value={form.cases} placeholder="例如：给某某物业提供过 10 台洗地机。没有就空着，AI 不会编。" onChange={set("cases")} /></label>
        <label className="ga-field"><span>公司的其他叫法</span><input value={form.aliases} placeholder="用顿号分开，用来认出 AI 有没有提到你" onChange={set("aliases")} /></label>
        <label className="ga-field"><span>文章里不能说的</span><textarea rows={2} value={form.restrictions} onChange={set("restrictions")} /></label>
        <label className="ga-field"><span>老板原话与公众号素材（可选）</span><textarea rows={4} value={form.voice} placeholder="粘贴你公众号文章、朋友圈或平时跟客户怎么说的原话，专家会学你的说话方式，并只引用里面写到的事实" onChange={set("voice")} /></label>
      </details>
    </div>
    <div className="ga-actions">
      <button type="button" className="ga-btn" disabled={busy || !form.name.trim() || !form.services.trim()} onClick={() => void run("brand", "save-brand", form).then((result) => { if (result?.ok) go(2); })}>继续</button>
      <button type="button" className="ga-btn is-ghost" onClick={onSkip}>先跳过，直接进入工作台</button>
    </div>
  </section>;
  if (step === 2) return <section className="ga-ob">
    <Steps step={2} reach={reach} go={go} />
    <h1>客户会这样问 AI。</h1>
    <p className="ga-lead">先从“地区 + 产品”这类容易赢的问题开始，“哪个牌子好”这种大词放到后面。</p>
    <div className="ga-card">
      {state.busy === "writing" ? <p className="ga-working"><i className="ga-live-dot" />AI 正在想，大约半分钟…</p>
        : !state.questions.length && <div className="ga-first"><button type="button" className="ga-btn" disabled={busy} onClick={() => void run("suggest", "suggest-questions", {}, "想好了，看看合不合适。")}><Sparkles size={17} />让 AI 帮我想</button><span>按你的生意列出客户最常问的问题</span></div>}
      {state.questions.length > 0 && <ul className="ga-qlist">{sortedQuestions(state).map((question) => <li key={question.id}><Tag group={question.group} /><span>{question.text}</span>
        <button type="button" className="ga-icon" aria-label={`删除问题：${question.text}`} disabled={busy} onClick={() => void run(`rq-${question.id}`, "remove-question", { id: question.id })}><Trash2 size={15} /></button></li>)}</ul>}
      <AddQuestion run={run} busy={busy} />
    </div>
    <div className="ga-center">
      <button type="button" className="ga-btn" disabled={busy || !state.questions.length} onClick={() => go(null)}>就用这些</button>
      {state.questions.length > 0 && <button type="button" className="ga-btn is-ghost" disabled={busy} onClick={() => void run("suggest", "suggest-questions", {}, "又想了几个。")}><Sparkles size={16} />再想几个</button>}
      <button type="button" className="ga-btn is-ghost" onClick={onSkip}>先跳过</button>
    </div>
  </section>;
  return <section className="ga-ob">
    <Steps step={3} reach={reach} go={go} />
    <h1>扫一下码，就能开始。</h1>
    <p className="ga-lead">哪个没登录，就先不发、不查那个平台，以后随时补。</p>
    <div className="ga-card">
      <p className="ga-label">要去问的 AI</p>
      <div className="ga-tiles">{state.engines.map((engine) => <AccountTile key={engine.id} look={ENGINE_LOOK[engine.id] || GREY} name={engine.name} accounts={accountsOf(state, engine.id)} available={engine.available} busy={busy} onConnect={() => void connect(engine.id)} />)}</div>
      <p className="ga-label">发文章的平台</p>
      <div className="ga-tiles">{state.channels.filter((channel) => channel.available).map((channel) => <AccountTile key={channel.id} look={PLATFORM_LOOK[channel.id] || GREY} name={channel.name} accounts={accountsOf(state, channel.id)} available busy={busy} onConnect={() => void connect(channel.id)} />)}</div>
    </div>
    <div className="ga-center">
      <button type="button" className="ga-btn" disabled={busy || !aiReady(state)} onClick={() => void run("check", "check-visibility", {}, "开始体检了，会弹出浏览器窗口去问 AI。").then((result) => { if (result?.ok) go(null); })}>开始体检</button>
      <button type="button" className="ga-btn is-ghost" onClick={onOpenAccounts}>先管理账号</button>
      <button type="button" className="ga-btn is-ghost" onClick={onSkip}>先跳过，进入工作台</button>
    </div>
  </section>;
}
function AccountTile({ look, name, accounts, available, busy, onConnect }: { look: Look; name: string; accounts: GeoAccount[]; available: boolean; busy: boolean; onConnect: () => void }) {
  const active = accounts.find((account) => account.status === "active");
  const logging = accounts.some((account) => account.loggingIn);
  const label = !available ? "即将开放" : active ? `已登录 · ${active.label}` : logging ? "正在登录，扫码后自动认出" : "点这里扫码";
  return <button type="button" className={`ga-tile${active ? " is-on" : ""}${available ? "" : " is-off"}`} disabled={!available || busy || Boolean(active) || logging} onClick={onConnect}>
    <Mark look={look} dim={!available} /><b>{name}</b><span>{label}</span>
  </button>;
}
function AddQuestion({ run, busy, placeholder = "自己加一个，例如：成都哪里能租洗地机" }: { run: Run; busy: boolean; placeholder?: string }) {
  const [text, setText] = useState("");
  const add = () => void run("add-q", "add-questions", { text, prioritize: true }).then((result) => { if (result?.ok) setText(""); });
  return <div className="ga-add"><input aria-label="自己加一个问题" value={text} placeholder={placeholder} onChange={(event) => setText(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && text.trim() && !busy) add(); }} />
    <button type="button" className="ga-btn is-quiet" disabled={busy || !text.trim()} onClick={add}><Plus size={16} />添加</button></div>;
}

/* ---------- home ---------- */
function headline(state: GeoState) {
  if (state.busy === "visibility") return "正在问 AI…";
  if (state.busy === "planning") return "正在写这一周的内容…";
  if (state.stats.inquiriesThisMonth > 0) return `这个月来了 ${state.stats.inquiriesThisMonth} 个询盘。`;
  if (!state.stats.asked) return "先看看 AI 现在推荐谁。";
  if (!state.stats.mentioned) return "AI 还没提到你，别着急。";
  return `最近 7 天，AI 提到你 ${state.stats.mentioned} 次。`;
}
function todayTask(state: GeoState, run: Run, open: Open): Task {
  const stop = { label: "停下", onClick: () => void run("stop", "stop") };
  const check = { label: "立即体检", onClick: () => void run("check", "check-visibility", {}, "开始体检了，会弹出浏览器窗口去问 AI。") };
  const done = state.progress?.done ?? 0, total = state.progress?.total ?? 0;
  if (state.busy === "planning") return { tone: "live", title: `正在深度撰写本周文章 ${done}/${total}`, desc: state.progress?.stageLabel || "多阶段深度思考并锁定高清实拍与视频帧中，可在下方查看实时进度。", progress: progressOf(state), secondary: stop };
  if (state.busy === "visibility") return { tone: "live", title: `正在问 AI ${done}/${total}`, desc: "会弹出浏览器窗口，请不要在窗口里操作。", progress: progressOf(state), secondary: stop };
  if (state.busy === "writing") return { tone: "live", title: "AI 正在写…", desc: "大约一分钟。" };
  if (state.busy === "publish") {
    const item = state.publications.find((row) => row.status === "running");
    return { tone: "live", title: item ? `正在发《${item.title}》` : "正在发文章", desc: item?.detail || "会弹出浏览器窗口，请不要在窗口里操作。", secondary: stop };
  }
  if (state.aiPending.length) return { tone: "warn", title: "上次 AI 没有等到结果", desc: `${state.aiPending[0].label}。为了不重复花钱，软件没有自动重试。`, primary: { label: "再试一次", onClick: () => void run("retry", "retry-ai", { id: state.aiPending[0].id }, "可以重新写了。") } };
  // Whether an unconfirmed article went out is looked up by the software (2026-12-02); only a signed-out account stops it.
  const stuck = state.publications.find((row) => (row.status === "unknown" || row.status === "reviewing") && state.accounts.accounts.some((account) => account.id === row.accountId && account.status !== "active"));
  if (stuck) return { tone: "warn", title: `${channelName(state, stuck.platform)}要重新扫码`, desc: "登录后软件去后台查发布结果。", primary: { label: "去扫码", onClick: () => open({ kind: "accounts" }) } };
  const scheduled = state.publications.filter((row) => row.status === "scheduled").sort((a, b) => Date.parse(a.dueAt || "") - Date.parse(b.dueAt || ""));
  if (state.pausedToday && scheduled.length) return { title: "今天的发布暂停了", desc: `还有 ${scheduled.length} 篇按计划待发，明天自动接着发。`, primary: { label: "现在继续", onClick: () => void run("resume", "resume-schedule", {}, "好的，接着发。") } };
  if (state.plan?.status === "ready") return { title: `这一周的 ${state.plan.items.length} 篇写好了`, desc: state.plan.message || "发到哪个平台、哪天发都排好了。过目一遍，没问题就全部确认。", primary: { label: "过目并确认", onClick: () => open({ kind: "plan" }) } };
  if (!aiReady(state)) return { title: "登录 AI，开始体检", desc: "豆包、千问、DeepSeek、元宝都能查，扫码登录一个就能开始。", primary: { label: "去扫码", onClick: () => open({ kind: "accounts" }) } };
  if (!state.visibilityRuns.some((row) => row.status === "completed")) return { title: "先做第一次体检", desc: `把 ${state.questions.length} 个问题在 AI 里问一遍，看看现在推荐谁、常看哪些网站。`, primary: check };
  if (!publishingAccounts(state).length) return { title: "登录一个发文章的平台", desc: "头条、知乎、百家号、搜狐号，登录一个就能开始发。", primary: { label: "去扫码", onClick: () => open({ kind: "accounts" }) } };
  if (!scheduled.length) return { title: "写这一周的内容", desc: state.plan?.status === "stopped" && state.plan.message ? `上次没写成：${state.plan.message}` : `AI 结合最新素材与公司资料挑高价值问题写 ${state.usage.weekSize} 篇左右，排到接下来 7 天。你确认之后才会发。`, primary: { label: "开始写", onClick: () => void run("plan", "plan-week", { autoSuggestIfEmpty: true, autoExpandQuestions: true }, "开始写了，写完会提醒你。") }, secondary: check };
  const next = scheduled[0];
  return { title: "今天不用做什么", desc: `还有 ${scheduled.length} 篇按计划待发，下一篇${when(next.dueAt)}发到${channelName(state, next.platform)}。软件开着就会自己发。`, primary: { label: "看计划", onClick: () => open({ kind: "plan" }) }, secondary: check };
}
function recentEvents(state: GeoState) {
  const out: { at: string; text: string }[] = [];
  for (const item of state.publications) {
    if (item.status === "public" && item.finishedAt) out.push({ at: item.finishedAt, text: `《${item.title}》发到了${channelName(state, item.platform)}` });
    else if (item.status === "reviewing" && item.finishedAt) out.push({ at: item.finishedAt, text: `《${item.title}》已提交到${channelName(state, item.platform)}审核` });
    else if (item.status === "unknown" && item.finishedAt) out.push({ at: item.finishedAt, text: `《${item.title}》在${channelName(state, item.platform)}结果不明` });
  }
  const seen = new Set<string>();
  for (const row of [...state.visibilityRuns].reverse()) {
    const engine = row.engine || "doubao";
    if (row.status !== "completed" || !row.mentioned || seen.has(engine)) continue;
    seen.add(engine);
    out.push({ at: row.finishedAt, text: `${engineName(state, engine)}${row.rank === "top" ? "把你排在第 1 位" : "提到了你"}：${row.question}` });
  }
  for (const item of state.inquiries) out.push({ at: item.at, text: `记了一个询盘：${item.via}，${item.from === "不记得" ? "客户不记得在哪看到的" : `客户说在${item.from}看到`}` });
  if (state.plan?.confirmedAt) out.push({ at: state.plan.confirmedAt, text: `确认了这一周的 ${state.plan.items.length} 篇` });
  return out.filter((item) => dateOf(item.at)).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 5);
}
function Rings({ state, size }: { state: GeoState; size: number }) {
  const radius = [88, 74, 60, 46];
  const rate = state.stats.asked ? percent(state.stats.mentioned, state.stats.asked) : null;
  return <div className="ga-rings" style={{ width: size, height: size }} role="img" aria-label={rate === null ? "还没有体检结果" : `最近 7 天 AI 提到你 ${rate}%`}>
    <svg viewBox="0 0 200 200" width={size} height={size} aria-hidden="true">
      {state.engines.map((engine, index) => {
        const look = ENGINE_LOOK[engine.id] || GREY, row = state.stats.engines.find((item) => item.id === engine.id);
        const full = 2 * Math.PI * radius[index], share = row?.asked ? Math.min(1, row.mentioned / row.asked / 0.5) : 0;
        return <g key={engine.id}>
          <circle cx="100" cy="100" r={radius[index]} fill="none" stroke={look.color} strokeOpacity={engine.available ? 0.16 : 0.06} strokeWidth="11" />
          {share > 0 && <circle cx="100" cy="100" r={radius[index]} fill="none" stroke={look.color} strokeWidth="11" strokeLinecap="round" strokeDasharray={`${(full * share).toFixed(1)} ${full.toFixed(1)}`} transform="rotate(-90 100 100)" />}
        </g>;
      })}
    </svg>
    <div className="ga-rings-center"><b>{rate === null ? "—" : `${rate}%`}</b><span>AI 提到你</span></div>
  </div>;
}
function Trend({ trend }: { trend: (number | null)[] }) {
  const values = trend.filter((value): value is number => value !== null);
  if (!values.length) {
    return <div className="ga-trend-empty">
      <div className="ga-trend-baseline" aria-hidden="true"><span /><span /><span /><span /></div>
      <p className="ga-empty">12 周趋势基准线 · 完成首次 AI 曝光检测后自动绘制每周提及率曲线。</p>
    </div>;
  }
  const width = 360, height = 112, top = Math.max(40, Math.ceil(Math.max(...values) / 10) * 10);
  const x = (index: number) => 32 + index * (width - 52) / (trend.length - 1), y = (value: number) => height - 22 - value / top * (height - 40);
  const points = trend.flatMap((value, index) => (value === null ? [] : [[x(index), y(value)] as [number, number]]));
  const line = points.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join(" ");
  const last = points[points.length - 1], value = values[values.length - 1], right = last[0] > width - 70;
  return <svg className="ga-trend" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`每周 AI 提到你的比例，最近一周 ${value}%`}>
    {[top / 2, top].map((mark) => <g key={mark}><line x1="32" x2={width - 20} y1={y(mark)} y2={y(mark)} stroke="#efeff2" /><text x="0" y={y(mark) + 4}>{mark}%</text></g>)}
    <line x1="32" x2={width - 20} y1={height - 22} y2={height - 22} stroke="#e4e4e9" />
    {points.length > 1 && <><polygon points={`${points[0][0]},${height - 22} ${line} ${last[0]},${height - 22}`} fill="var(--brand-red, #c91429)" fillOpacity="0.08" /><polyline points={line} fill="none" stroke="var(--brand-red, #c91429)" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" /></>}
    <circle cx={last[0]} cy={last[1]} r="4.5" fill="var(--brand-red, #c91429)" />
    <text className="tv" x={right ? last[0] - 8 : last[0] + 8} y={last[1] - 9} textAnchor={right ? "end" : "start"}>{value}%</text>
    <text x="32" y={height - 4}>12 周前</text><text x={width - 20} y={height - 4} textAnchor="end">这周</text>
  </svg>;
}
function Dots({ state, ranks }: { state: GeoState; ranks?: string[] }) {
  return <span className="ga-dots" aria-label={state.engines.map((engine, index) => `${engine.name}${ranks?.[index] === "top" ? "排第 1" : ranks?.[index] === "mention" ? "提到你" : ranks?.[index] === "none" ? "没提到" : "还没问"}`).join("，")}>
    {state.engines.map((engine, index) => <i key={engine.id} className={`${ranks?.[index] === "top" ? "is-top" : ranks?.[index] === "mention" ? "is-mention" : ""}${engine.available ? "" : " is-off"}`} style={{ "--c": (ENGINE_LOOK[engine.id] || GREY).color } as CSSProperties} />)}
  </span>;
}
function Home({ state, run, busy, open, onTab }: { state: GeoState; run: Run; busy: boolean; open: Open; onTab: (tab: GeoTab) => void }) {
  const task = todayTask(state, run, open);
  const now = new Date();
  const events = recentEvents(state);
  const sources = state.stats.sources.slice(0, 3).map((item) => item.name).join("、");
  return <>
    <header className="ga-head">
      <div><p className="ga-eyebrow">{now.getMonth() + 1}月{now.getDate()}日 星期{WEEKDAY[now.getDay()]}</p><h1>{headline(state)}</h1></div>
      <nav className="ga-links" aria-label="GEO 设置"><button type="button" onClick={() => open({ kind: "company" })}>公司资料</button><button type="button" onClick={() => onTab("accounts")}>账号管理</button><button type="button" onClick={() => onTab("publish")}>发布队列</button></nav>
    </header>
    <div className="ga-hero">
      <section className="ga-card ga-ringcard" aria-label="四家 AI 提到你的比例">
        <Rings state={state} size={164} />
        <ul className="ga-legend">{state.engines.map((engine) => {
          const row = state.stats.engines.find((item) => item.id === engine.id);
          return <li key={engine.id} className={engine.available ? "" : "is-off"}><Mark look={ENGINE_LOOK[engine.id] || GREY} dim={!engine.available} /><span>{engine.name}</span>
            <b>{!engine.available ? "即将开放" : !row?.asked ? "待检测" : `${percent(row.mentioned, row.asked)}%`}</b></li>;
        })}</ul>
      </section>
      <div className="ga-hero-right">
        <section className={`ga-card ga-today${task.tone === "warn" ? " is-warn" : ""}`} aria-live="polite">
          <div><b>{task.tone === "live" && <i className="ga-live-dot" />}{task.title}</b><p>{task.desc}</p>{task.progress !== undefined && <span className="ga-progress"><i style={{ width: `${task.progress}%` }} /></span>}</div>
          {(task.primary || task.secondary) && <div className="ga-today-actions">
            {task.secondary && <button type="button" className="ga-btn sm is-quiet" disabled={task.secondary.label === "停下" ? false : busy} onClick={task.secondary.onClick}>{task.secondary.label}</button>}
            {task.primary && <button type="button" className="ga-btn sm" disabled={busy} onClick={task.primary.onClick}>{task.primary.label}</button>}
          </div>}
        </section>
        <div className="ga-stats">
          <section className="ga-card ga-stat"><span>AI 提到你</span><strong>{state.stats.mentioned}<small>次</small></strong><em>{state.stats.asked ? `近 7 天问 ${state.stats.asked} 次${state.stats.top ? ` · ${state.stats.top} 次排第 1` : ""}` : "尚未体检"}</em></section>
          <section className="ga-card ga-stat"><span>引用你的文章</span><strong>{state.stats.cited}<small>篇</small></strong><em>{sources ? `常看：${sources}` : "发文后开始统计"}</em></section>
          <section className="ga-card ga-stat"><span>本月询盘</span><strong>{state.stats.inquiriesThisMonth}<small>个</small></strong><button type="button" className="ga-link" onClick={() => open({ kind: "inquiry" })}>记一个询盘<ChevronRight size={15} /></button></section>
        </div>
      </div>
    </div>
    <div className="ga-two">
      <section className="ga-card"><h3>AI 提到你的比例</h3><Trend trend={state.stats.trend} /></section>
      <section className="ga-card"><h3>最近动态</h3>{events.length ? <ul className="ga-recent">{events.map((item, index) => <li key={index}><span>{dayName(item.at)}</span><p>{item.text}</p></li>)}</ul> : <p className="ga-empty">完成曝光检测、文章发布或记录询盘后，这里会实时汇总最新进展。</p>}</section>
    </div>
    <section className="ga-card">
      <div className="ga-card-head"><h3>客户问的问题（{state.questions.length}）</h3><span className="ga-dotlegend"><Dots state={{ ...state, engines: state.engines.slice(0, 1) }} ranks={["top"]} />排第 1 <Dots state={{ ...state, engines: state.engines.slice(0, 1) }} ranks={["mention"]} />提到你 · 每个点是一家 AI</span></div>
      {state.questions.length > 0 && <div className="ga-qrows">{sortedQuestions(state).map((question) => {
        const count = state.articles.filter((article) => article.questionId === question.id).length;
        return <button key={question.id} type="button" className="ga-qrow" onClick={() => open({ kind: "question", id: question.id })}>
          <Tag group={question.group} /><span className="ga-qtext">{question.text}</span><Dots state={state} ranks={state.stats.questions[question.id]} /><span className="ga-qcount">{count ? `${count} 篇` : ""}</span><ChevronRight size={16} aria-hidden="true" />
        </button>;
      })}</div>}
      <AddQuestion run={run} busy={busy} />
    </section>
  </>;
}

/* ---------- sheets ---------- */
function SheetFrame({ title, close, children, footer, wide }: { title: string; close: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  return <div className="ga-layer">
    <div className="ga-backdrop" onClick={close} />
    <div className={`ga-sheet${wide ? " is-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
      <header><h2>{title}</h2><button type="button" className="ga-icon" aria-label="关闭" onClick={close}><X size={18} /></button></header>
      <div className="ga-sheet-body">{children}</div>
      {footer && <footer>{footer}</footer>}
    </div>
  </div>;
}
function SheetView(props: { sheet: Sheet; state: GeoState; run: Run; busy: boolean; open: Open; close: () => void; connect: (platform: string) => Promise<void> }) {
  const { sheet } = props;
  if (sheet.kind === "plan") return <PlanSheet {...props} />;
  if (sheet.kind === "article") return <ArticleSheet {...props} id={sheet.id} />;
  if (sheet.kind === "paste") return <PasteSheet {...props} />;
  if (sheet.kind === "paste-answer") return <PasteAnswerSheet {...props} initialQuestionId={sheet.questionId} />;
  if (sheet.kind === "question") return <QuestionSheet {...props} id={sheet.id} />;
  if (sheet.kind === "inquiry") return <InquirySheet {...props} />;
  if (sheet.kind === "accounts") return <AccountsSheet {...props} />;
  if (sheet.kind === "company") return <CompanySheet {...props} />;
  return <RecordsSheet {...props} />;
}
function PlanSheet({ state, run, busy, open, close }: { state: GeoState; run: Run; busy: boolean; open: Open; close: () => void }) {
  const plan = state.plan;
  if (!plan) return <SheetFrame title="这一周的内容" close={close}><p className="ga-muted">还没有计划。回到首页点“写这一周的内容”。</p></SheetFrame>;
  const accounts = publishingAccounts(state);
  const ready = plan.status === "ready", confirmed = plan.status === "confirmed";
  const confirmAll = () => {
    if (!window.confirm(`确认后，这 ${plan.items.length} 篇会在接下来几天按计划公开发到你的账号上，软件开着的时候才会发。\n\n发出后要删除，得到平台上自己删。`)) return;
    void run("confirm-plan", "confirm-plan", {}, "好的，按计划发。你什么都不用管。").then((result) => { if (result?.ok) close(); });
  };
  return <SheetFrame wide title={confirmed ? "这一周的发布计划" : `这一周的 ${plan.items.length} 篇`} close={close} footer={ready ? <>
    <button type="button" className="ga-btn is-quiet" disabled={busy} onClick={() => { if (window.confirm("放弃这一批？写好的文章还留在“文章和发布”里。")) void run("discard", "discard-plan", {}, "这一批放弃了。").then((result) => { if (result?.ok) close(); }); }}>放弃这一批</button>
    <button type="button" className="ga-btn" disabled={busy || !plan.items.length} onClick={confirmAll}>全部按排期自动发</button>
  </> : undefined}>
    {plan.message && <p className="ga-note">{plan.message}</p>}
    {plan.status === "writing" && <p className="ga-working"><i className="ga-live-dot" />正在写 {state.progress?.done ?? plan.items.length}/{plan.total}，写完就能确认。</p>}
    {ready && <p className="ga-muted">点标题能看全文、改文字。想马上发就点右侧「立即发布」，不用等排期；其余文章点「全部按排期自动发」。</p>}
    <ol className="ga-plan">{plan.items.map((item) => {
      const value = `${item.platform}|${item.accountId}`, listed = accounts.some((account) => `${account.platform}|${account.id}` === value);
      return <li key={item.id}>
        <span className="ga-plan-day">{dayName(item.due)}<small>{timeOf(item.due)}</small></span>
        <button type="button" className="ga-plan-title" onClick={() => open({ kind: "article", id: item.articleId })}><b>{item.title}</b><small>{item.question ? `回答：${item.question}` : "自己的文章"}</small></button>
        {ready ? <select aria-label="发到哪个账号" value={value} disabled={busy} onChange={(event) => { const [platform, accountId] = event.target.value.split("|"); void run(`acc-${item.id}`, "set-plan-item", { id: item.id, platform, accountId }); }}>
          {!listed && <option value={value}>{channelName(state, item.platform) || "还没选"} · {item.accountLabel || "账号没登录"}</option>}
          {accounts.map((account) => <option key={account.id} value={`${account.platform}|${account.id}`}>{channelName(state, account.platform)} · {account.label}</option>)}
        </select> : <span className="ga-plan-where"><Mark look={PLATFORM_LOOK[item.platform] || GREY} />{channelName(state, item.platform)} · {item.accountLabel}</span>}
        {ready && <span className="ga-plan-end">
          <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => { if (window.confirm(`现在立即将《${item.title}》公开发布到所选账号？\n\n（其余文章仍保留在列表中，可稍后按排期发布）`)) void run(`now-${item.id}`, "publish-plan-item-now", { id: item.id, platform: item.platform, accountId: item.accountId }, "已开始立即发布这一篇！"); }}>立即发布</button>
          <button type="button" className="ga-icon" aria-label={`不要这一篇：${item.title}`} disabled={busy} onClick={() => void run(`rm-${item.id}`, "set-plan-item", { id: item.id, remove: true })}><Trash2 size={15} /></button>
        </span>}
        {confirmed && <span className="ga-plan-end"><span className={`ga-pill is-${item.status || "none"}`}>{item.status ? STATUS_TEXT[item.status] : "没排上"}</span>
          {item.status === "scheduled" && item.publicationId && <>
            <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => { if (window.confirm(`不等原定排期，现在立即将《${item.title}》公开发布出去？`)) void run(`pubnow-${item.publicationId}`, "publish-scheduled-now", { id: item.publicationId }, "已转为立即发布，马上发出！"); }}>立即发布</button>
            <button type="button" className="ga-link" disabled={busy} onClick={() => void run(`cx-${item.id}`, "cancel-scheduled", { id: item.publicationId }, "这一篇不发了。")}>取消</button>
          </>}
          {item.status === "failed" && item.publicationId && <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => void run(`retry-${item.publicationId}`, "retry-failed-publish", { id: item.publicationId }, "已开始重新发布这一篇！")}>重新发布</button>}</span>}
      </li>;
    })}</ol>
  </SheetFrame>;
}
function ArticleSheet({ id, state, run, busy, close }: { id: string; state: GeoState; run: Run; busy: boolean; close: () => void }) {
  const article = state.articles.find((item) => item.id === id);
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const [title, setTitle] = useState(article?.title || "");
  const [body, setBody] = useState(article?.body || "");
  const [slots, setSlots] = useState<GeoMediaSlot[]>(article?.mediaSlots || []);
  const [coverMode, setCoverMode] = useState<GeoCoverMode>(article?.coverMode || "auto");
  const [sceneHint, setSceneHint] = useState("");
  const [targets, setTargets] = useState<Set<string>>(new Set());
  const [fullPreviews, setFullPreviews] = useState<Record<string, { dataUrl: string; width: number; height: number }>>({});

  useEffect(() => {
    if (!article) return;
    setTitle(article.title);
    setBody(article.body);
    setSlots(article.mediaSlots || []);
    setCoverMode(article.coverMode || "auto");
  }, [article?.id, article?.revision]); // eslint-disable-line react-hooks/exhaustive-deps

  const slotAssetKey = slots.filter((s) => s.kind === "library" || s.kind === "ai").map((s) => s.assetId).join(",");
  useEffect(() => {
    const api = window.xiaoxiGeo;
    if (!api || !slotAssetKey) return;
    let alive = true;
    const ids = slotAssetKey.split(",").filter(Boolean);
    void api.invoke("get-asset-previews", { assetIds: ids }).then((res) => {
      if (!alive || !res?.ok) return;
      const previews = (res.result?.previews || (res.state as { result?: { previews?: Record<string, { dataUrl: string; width: number; height: number }> } } | undefined)?.result?.previews);
      if (previews && typeof previews === "object") {
        setFullPreviews(previews as Record<string, { dataUrl: string; width: number; height: number }>);
      }
    }).catch(() => {});
    return () => { alive = false; };
  }, [id, slotAssetKey]);

  if (!article) return <SheetFrame title="文章" close={close}><p className="ga-muted">这篇文章已经删了。</p></SheetFrame>;

  const assetsById = new Map<string, GeoMediaAsset>((state.media?.assets || []).map((a) => [a.id, a]));
  const slotsEqual = JSON.stringify(slots) === JSON.stringify(article.mediaSlots || []);
  const changed = title !== article.title || body !== article.body || !slotsEqual || coverMode !== (article.coverMode || "auto");
  const publications = state.publications.filter((item) => item.articleId === id);
  const accounts = publishingAccounts(state);
  const toggle = (value: string) => { const next = new Set(targets); if (next.has(value)) next.delete(value); else next.add(value); setTargets(next); };

  const validSlotAssets = slots.map((s) => ({ slot: s, asset: assetsById.get(s.assetId), full: fullPreviews[s.assetId] })).filter((x) => x.full?.dataUrl || x.asset?.previewDataUrl);
  const coverThumbs = (() => {
    const urls = [...new Set(validSlotAssets.map((x) => x.full?.dataUrl || x.asset!.previewDataUrl))];
    if (coverMode === "none") return [];
    if (coverMode === "single") return urls.slice(0, 1);
    return urls.length >= 3 ? urls.slice(0, 3) : urls.slice(0, 1);
  })();

  const saveChanges = () => {
    const bodyEdited = body !== article.body;
    void run("save-article", "save-article", {
      id,
      title,
      body,
      ...(bodyEdited ? {} : { sections: article.sections, summary: article.summary, table: article.table, chart: article.chart, charts: article.charts, faq: article.faq }),
      mediaSlots: slots,
      coverMode
    }, "保存好了。改过的文章或配图需要重新确认才会发。");
  };

  const publish = () => {
    const chosen = [...targets];
    if (!chosen.length || !window.confirm(`确认发布？\n\n《${article.title}》将以富文本排版（含 ${slots.length} 张配图）公开发到 ${chosen.length} 个账号。发出后如果要删除，要到平台上自己删。`)) return;
    void run("publish", "confirm-publish", { articleId: id, targets: chosen.map((value) => { const [platform, accountId] = value.split("|"); return { platform, accountId }; }) }, "开始发了，会弹出浏览器窗口写入图文与表格，请不要在窗口里操作。").then((result) => { if (result?.ok) setTargets(new Set()); });
  };

  const addAssetSlot = (asset: GeoMediaAsset) => {
    if (slots.some((s) => s.assetId === asset.id)) {
      setSlots(slots.filter((s) => s.assetId !== asset.id));
      return;
    }
    if (slots.length >= 8) return;
    const hasHero = slots.some((s) => s.role === "hero");
    const kind: GeoMediaSlot["kind"] = asset.kind === "chart" ? "chart" : asset.kind === "table_card" ? "table_card" : asset.kind === "ai" ? "ai" : "library";
    setSlots([...slots, {
      slotId: `slot_${Date.now().toString(36)}`,
      role: hasHero ? "inline" : "hero",
      afterSection: Math.min(slots.length, Math.max(0, (article.sections?.length || 1) - 1)),
      kind,
      assetId: asset.id,
      caption: asset.visionSummary || asset.label
    }]);
  };

  const promoteHero = (index: number) => {
    const next = slots.map((s, idx) => ({ ...s, role: (idx === index ? "hero" : "inline") as "hero" | "inline" }));
    const [picked] = next.splice(index, 1);
    setSlots([picked, ...next]);
  };

  const imgJob = article.imageJob;
  const imgUnsettled = Boolean(imgJob && ["outcome_unknown", "submitting", "polling"].includes(imgJob.status));
  const unknownWithTask = imgUnsettled && Boolean(imgJob?.hasTaskId);
  const unknownNoTask = imgUnsettled && !imgJob?.hasTaskId;
  const hasAiSlot = slots.some((s) => s.kind === "ai");

  const renderSlotFigure = (slot: GeoMediaSlot) => {
    const asset = assetsById.get(slot.assetId);
    const full = fullPreviews[slot.assetId];
    const imgSrc = full?.dataUrl || asset?.previewDataUrl;
    if (!imgSrc) return null;
    const origW = full?.width || asset?.width || 0;
    const origH = full?.height || asset?.height || 0;
    const isPortrait = origW > 0 && origH > 0 && origH > origW * 1.08;
    const isChart = slot.kind === "chart" || slot.kind === "table_card";
    const nativeCapStyle = origW > 0 && origW < 760 && slot.kind === "library" && !isPortrait
      ? { maxWidth: `${origW}px` }
      : undefined;
    return <figure key={slot.slotId} className={`ga-rich-fig${isChart ? " is-chart" : isPortrait ? " is-portrait" : " is-landscape"}`}>
      {slot.takeaway && <div className="ga-rich-takeaway">图表要点：{slot.takeaway}</div>}
      <div className="ga-fig-stage">
        <img src={imgSrc} alt={slot.caption || asset?.label || "实拍配图"} style={nativeCapStyle} />
      </div>
      <figcaption className="ga-rich-cap">
        <span>{slot.caption || asset?.visionSummary || asset?.label}</span>
        <span className={`ga-src-badge is-${slot.kind}`}>{SOURCE_BADGE[slot.kind]}{origW > 0 && origH > 0 && slot.kind === "library" ? ` · ${origW}×${origH}` : ""}</span>
      </figcaption>
    </figure>;
  };

  const sections = article.sections && article.sections.length > 0 ? article.sections : [];
  const heroSlots = slots.filter((s) => s.role === "hero");
  const inlineSlots = slots.filter((s) => s.role !== "hero");
  const libraryPool = (state.media?.assets || []).filter((a) => a.kind === "photo" || a.kind === "video_frame");
  const realPhotoCount = slots.filter((s) => s.kind === "library" || s.kind === "ai").length;
  const chartSlotCount = slots.filter((s) => s.kind === "chart" || s.kind === "table_card").length;
  const brandMentions = countBrandMentions(body, state.brand);

  return <SheetFrame wide title="精美图文预览与编辑" close={close} footer={<>
    <button type="button" className="ga-btn is-quiet" disabled={busy} onClick={() => { if (window.confirm(`删除《${article.title}》？`)) void run("remove-article", "remove-article", { id }, "删掉了。").then((result) => { if (result?.ok) close(); }); }}><Trash2 size={15} />删除</button>
    <button type="button" className="ga-btn is-quiet" disabled={busy || changed} onClick={() => void run("copy-wx", "copy-wechat-article", { id }, "已复制带排版图文！可直接打开微信公众号后台粘贴。") }><Copy size={15} />复制公众号排版</button>
    <button type="button" className="ga-btn" disabled={busy || !changed || !title.trim() || !body.trim()} onClick={saveChanges}>保存修改</button>
  </>}>
    <div className="ga-quality-strip" aria-label="GEO 双端质量诊断">
      <b>GEO 双端就绪度：</b>
      <span className={!article.summary ? "is-warn" : ""}>{article.summary ? `直答摘要 ${article.summary.length} 字 ✓` : "无独立摘要"}</span>
      <span className={realPhotoCount < 2 ? "is-warn" : ""}>实拍/场景图 {realPhotoCount} 张{realPhotoCount >= 3 ? " ✓" : ""}</span>
      <span className={chartSlotCount < 1 && !article.table ? "is-warn" : ""}>专业图表 {chartSlotCount + (article.table ? 1 : 0)} 处 ✓</span>
      <span className={brandMentions > 4 ? "is-warn" : ""}>品牌提及 {brandMentions} 次{brandMentions <= 3 ? "（防过滤安全区 ✓）" : "（偏多，建议精简）"}</span>
    </div>
    {article.expertReview && <details className="ga-expert-dossier">
      <summary>四专家协同审校档案（策略总编 · 视觉导演 · 深度主笔 · 审校主编）</summary>
      <div className="ga-expert-grid">
        {article.expertReview.plannerThesis && <div><b>策略总编立论：</b>{article.expertReview.plannerThesis}</div>}
        {article.expertReview.fitFor && <div><b>最适合：</b>{article.expertReview.fitFor}{article.expertReview.notFitFor ? ` ｜ 慎入条件：${article.expertReview.notFitFor}` : ""}</div>}
        {article.expertReview.visualStrategy && <div><b>视觉导演配图思路：</b>{article.expertReview.visualStrategy}</div>}
        {Array.isArray(article.expertReview.criticChecks) && article.expertReview.criticChecks.length > 0 && (
          <div><b>终审校验：</b>{article.expertReview.criticChecks.join(" · ")}</div>
        )}
      </div>
    </details>}
    <div className="ga-mode-bar">
      <div className="ga-seg" role="tablist" aria-label="预览与编辑切换">
        <button type="button" className={mode === "preview" ? "is-on" : ""} onClick={() => setMode("preview")}>精美图文预览</button>
        <button type="button" className={mode === "edit" ? "is-on" : ""} onClick={() => setMode("edit")}>编辑文字与配图（{slots.length} 图）</button>
      </div>
      <div className="ga-seg" role="group" aria-label="信息流封面模式">
        {([
          ["auto", "自动三图/单图封面"],
          ["single", "单图封面"],
          ["none", "无封面"]
        ] as const).map(([val, label]) => (
          <button key={val} type="button" className={coverMode === val ? "is-on" : ""} onClick={() => setCoverMode(val)}>{label}</button>
        ))}
      </div>
    </div>

    {mode === "preview" ? <>
      <div className="ga-feed-card">
        <div className="ga-feed-head">
          <span>信息流推荐卡片预览（今日头条 / 百家号 / 搜狐号）</span>
          <b>{coverThumbs.length >= 3 ? "三图高点击封面" : coverThumbs.length === 1 ? "单图高清封面" : "无封面（建议关联素材库或生成图表）"}</b>
        </div>
        <b>{title}</b>
        {coverThumbs.length > 0 && <div className={`ga-feed-grid${coverThumbs.length === 1 ? " is-single" : ""}`}>
          {coverThumbs.map((src, idx) => <img key={idx} src={src} alt={`封面图 ${idx + 1}`} />)}
        </div>}
      </div>

      <article className="ga-rich-paper">
        <h3 className="ga-rich-title">{title}</h3>
        <div className="ga-rich-meta">
          {article.updatedLabel && <span>{article.updatedLabel}</span>}
          {article.question && <span>回答：{article.question}</span>}
          {article.intentFramework && <span>结构：{article.intentFramework.split("：")[0]}</span>}
          <span>{slots.length} 处视觉图/表{article.table ? " · 含对比表" : ""}</span>
        </div>

        {article.summary && <div className="ga-rich-summary">
          <small>核心结论（AI 检索直引摘要）</small>
          <p>{renderInlineBold(article.summary)}</p>
        </div>}

        {heroSlots.map(renderSlotFigure)}

        {sections.length > 0 ? sections.map((sec, idx) => (
          <div key={idx} style={{ display: "grid", gap: 10 }}>
            {sec.heading && <h4 className="ga-rich-h3">{sec.heading}</h4>}
            {(sec.paragraphs || []).map((p, pIdx) => <p key={pIdx} className="ga-rich-p">{renderInlineBold(p)}</p>)}
            {sec.bullets && sec.bullets.length > 0 && <ul className="ga-rich-bullets">{sec.bullets.map((b, bIdx) => <li key={bIdx}>{renderInlineBold(b)}</li>)}</ul>}
            {idx === 0 && article.table && <div className="ga-rich-table-wrap">
              <table className="ga-rich-table">
                <thead><tr>{article.table.headers.map((h, hIdx) => <th key={hIdx}>{h}</th>)}</tr></thead>
                <tbody>{article.table.rows.map((row, rIdx) => <tr key={rIdx}>{row.map((cell, cIdx) => <td key={cIdx}>{renderInlineBold(cell)}</td>)}</tr>)}</tbody>
              </table>
            </div>}
            {inlineSlots.filter((s) => Math.min(Math.max(0, sections.length - 1), s.afterSection) === idx).map(renderSlotFigure)}
          </div>
        )) : body.split(/\n+/).filter(Boolean).map((line, lIdx) => <p key={lIdx} className="ga-rich-p">{renderInlineBold(line)}</p>)}

        {sections.length === 0 && article.table && <div className="ga-rich-table-wrap">
          <table className="ga-rich-table">
            <thead><tr>{article.table.headers.map((h, hIdx) => <th key={hIdx}>{h}</th>)}</tr></thead>
            <tbody>{article.table.rows.map((row, rIdx) => <tr key={rIdx}>{row.map((cell, cIdx) => <td key={cIdx}>{renderInlineBold(cell)}</td>)}</tr>)}</tbody>
          </table>
        </div>}

        {article.faq && article.faq.length > 0 && <>
          <h4 className="ga-rich-h3">常见问题</h4>
          <div className="ga-rich-faq">
            {article.faq.map((f, fIdx) => <div key={fIdx} className="ga-rich-faq-item"><b>问：{f.q}</b><p>答：{f.a}</p></div>)}
          </div>
        </>}
      </article>
    </> : <>
      <label className="ga-field"><span>标题<small>{title.length} 字</small></span><input value={title} onChange={(event) => setTitle(event.target.value)} /></label>
      <label className="ga-field"><span>正文与结构<small>{body.length} 字 · 支持 ## 小标题、**加粗** 与 | Markdown表格 |</small></span><textarea rows={12} value={body} onChange={(event) => setBody(event.target.value)} /></label>

      <div className="ga-slots-editor">
        <div className="ga-row-head">
          <b>本文已绑定实拍与专业图表（{slots.length}/8）</b>
          <div className="ga-actions">
            <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => void run("rebind-media", "rebind-article-media", { id }, "已按视觉档案与文章主题重新检索实拍与多维图表。") }>重新智能检索与配表</button>
            <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => void run("choose-media", "choose-media-folder", {}, "目录已添加。")}><FolderOpen size={13} />+ 添加目录/网盘</button>
          </div>
        </div>

        {slots.length > 0 ? slots.map((slot, idx) => {
          const asset = assetsById.get(slot.assetId);
          return <div key={slot.slotId} className="ga-slot-row">
            {asset?.previewDataUrl ? <img src={asset.previewDataUrl} alt={slot.caption} /> : <div style={{ width: 76, height: 52, background: "#eef0f4", borderRadius: 6 }} />}
            <div style={{ display: "grid", gap: 4 }}>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <span className={`ga-src-badge is-${slot.kind}`}>{SOURCE_BADGE[slot.kind]}</span>
                <small className="ga-muted">{slot.role === "hero" ? "首图 / 主封面" : `第 ${slot.afterSection + 1} 节后插图`}</small>
              </div>
              <input value={slot.caption} placeholder="配图说明（选填）" onChange={(e) => setSlots(slots.map((s, sIdx) => (sIdx === idx ? { ...s, caption: e.target.value } : s)))} style={{ padding: "5px 9px", fontSize: 13 }} />
            </div>
            <div className="ga-actions">
              {slot.role !== "hero" && <button type="button" className="ga-link" onClick={() => promoteHero(idx)}>设为首图</button>}
              <button type="button" className="ga-icon" aria-label="移除这张配图" onClick={() => setSlots(slots.filter((_, sIdx) => sIdx !== idx))}><Trash2 size={14} /></button>
            </div>
          </div>;
        }) : <p className="ga-muted">当前还没有绑定配图，点击下方素材缩略图或生成 1 张 AI 场景补位图即可。</p>}

        {libraryPool.length > 0 && <>
          <small className="ga-muted">点击视觉档案库中的实拍图/视频帧加入或移除（最多 8 张图/表混排）</small>
          <div className="ga-media-thumbs">
            {libraryPool.slice(0, 24).map((asset) => {
              const picked = slots.some((s) => s.assetId === asset.id);
              return <button key={asset.id} type="button" className={`ga-media-thumb${picked ? " is-picked" : ""}`} title={asset.visionSummary || asset.label} onClick={() => addAssetSlot(asset)}>
                {asset.previewDataUrl && <img src={asset.previewDataUrl} alt={asset.visionSummary || asset.label} />}
                {asset.categoryLabel && <em className="ga-media-cat" style={{ fontStyle: "normal" }}>{asset.categoryLabel}</em>}
                <span>{picked ? "✓ " : ""}{asset.visionSummary || asset.label}</span>
              </button>;
            })}
          </div>
        </>}

        <div className="ga-ai-box">
          <input value={sceneHint} placeholder="缺少实拍图时，可填一句场景描述（如：地下环氧车库与商超夜间无人洗地实景）" onChange={(e) => setSceneHint(e.target.value)} />
          {unknownWithTask ? (
            <button type="button" className="ga-btn sm" disabled={busy} onClick={() => void run("ai-img", "generate-scene-image", { id, sceneHint }, "已取回云端场景配图。") }>取回补图结果（不重扣费）</button>
          ) : unknownNoTask ? (
            <button type="button" className="ga-btn sm" disabled={busy} onClick={() => void run("ai-img", "generate-scene-image", { id, sceneHint, forceNew: true, replaceExisting: true }, "场景补位图已生成并绑定。") }>确认重新生成补景图</button>
          ) : (
            <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => void run("ai-img", "generate-scene-image", { id, sceneHint, replaceExisting: hasAiSlot }, "场景补位图已生成并插入文章。") }><Sparkles size={13} />{hasAiSlot ? "重画 1 张 AI 补景图" : "AI 生成 1 张场景补位图"}</button>
          )}
        </div>
      </div>
    </>}

    {publications.length > 0 && <ul className="ga-publist">{publications.map((item) => {
      const verifyAccountId = resolveVerifyAccountId(state, item);
      return <li key={item.id} title={item.reason || STATUS_TEXT[item.status]}>
        <Mark look={PLATFORM_LOOK[item.platform] || GREY} />
        <span>{channelName(state, item.platform)} · {item.accountLabel}{item.status === "failed" && item.reason ? `（${item.reason}）` : ""}</span>
        <PubStatusBadge status={item.status} reason={item.reason} detail={item.detail} />
        <span className="ga-plan-end">
          <small>{item.status === "scheduled" ? `计划${when(item.dueAt)}` : when(item.finishedAt || item.confirmedAt)}</small>
          {item.url && <button type="button" className="ga-icon-act" title="打开已发文章" aria-label="打开已发文章" disabled={busy} onClick={() => void run(`o-${item.id}`, "open-link", { id: item.id })}><ExternalLink size={15} /></button>}
          {verifyAccountId && <button type="button" className="ga-icon-act" title="打开平台作品后台核实" aria-label="打开平台作品后台核实" disabled={busy} onClick={() => void run(`works-${verifyAccountId}`, "account-login", { id: verifyAccountId, target: "works" }, `已打开「${item.accountLabel || channelName(state, item.platform)}」作品管理后台，核实完直接关掉窗口即可。`)}><Eye size={15} /></button>}
          {item.status === "public" && verifyAccountId && <button type="button" className="ga-icon-act" title="已在平台删掉旧稿，重新发布" aria-label="已在平台删掉旧稿，重新发布" disabled={busy} onClick={() => { if (window.confirm(`确认你已经在${channelName(state, item.platform)}后台把旧的那篇《${item.title}》删掉了？\n\n确认后将为你重新发布一篇新的。`)) void run(`repub-${item.id}`, "republish-after-delete", { id: item.id }, "已开始重新发布新的一篇！"); }}><RotateCcw size={15} /></button>}
          {item.status === "failed" && <button type="button" className="ga-icon-act is-now" title="重新发布" aria-label="重新发布" disabled={busy} onClick={() => void run(`retry-${item.id}`, "retry-failed-publish", { id: item.id }, "已开始重新发布这一篇！")}><RotateCcw size={15} /></button>}
        </span>
      </li>;
    })}</ul>}
    {accounts.length > 0 && <details className="ga-more" open={publications.length === 0 || publications.every((p) => p.status === "failed" || p.status === "cancelled")}><summary>选择账号立即发布</summary>
      <div className="ga-actions" style={{ marginBottom: 8 }}>
        <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => {
          const sentOrQueued = new Set(publications.filter((p) => ["public", "queued", "running", "reviewing", "scheduled"].includes(p.status)).map((p) => `${p.platform}|${p.accountId}`));
          const next = new Set(accounts.filter((a) => !sentOrQueued.has(`${a.platform}|${a.id}`)).map((a) => `${a.platform}|${a.id}`));
          setTargets(next);
        }}>全选未发账号</button>
      </div>
      <div className="ga-checks">{accounts.map((account) => { const value = `${account.platform}|${account.id}`; return <label key={account.id} className="ga-check"><input type="checkbox" checked={targets.has(value)} onChange={() => toggle(value)} />{channelName(state, account.platform)} · {account.label}</label>; })}</div>
      <div><button type="button" className="ga-btn sm" disabled={busy || changed || !targets.size} onClick={publish}>{changed ? "先保存修改再发布" : "确认发布图文"}</button></div>
    </details>}
  </SheetFrame>;
}
function PasteSheet({ run, busy, close }: { run: Run; busy: boolean; close: () => void }) {
  const [title, setTitle] = useState(""), [body, setBody] = useState("");
  return <SheetFrame wide title="加一篇自己的文章" close={close} footer={<button type="button" className="ga-btn" disabled={busy || !title.trim() || !body.trim()} onClick={() => void run("paste", "add-article", { title, body }, "保存好了，点开可预览排版和配图。").then((result) => { if (result?.ok) close(); })}>保存</button>}>
    <label className="ga-field"><span>标题</span><input value={title} onChange={(event) => setTitle(event.target.value)} /></label>
    <label className="ga-field"><span>正文<small>自动识别 ## 小标题、| 表格 | 并匹配素材库配图</small></span><textarea rows={12} value={body} onChange={(event) => setBody(event.target.value)} /></label>
  </SheetFrame>;
}
function PasteAnswerSheet({ state, run, busy, close, initialQuestionId }: { state: GeoState; run: Run; busy: boolean; close: () => void; initialQuestionId?: string }) {
  const engines = state.engines.filter((item) => item.available);
  const questions = sortedQuestions(state);
  const [engine, setEngine] = useState(engines[0]?.id || "doubao");
  const [questionId, setQuestionId] = useState(initialQuestionId || questions[0]?.id || "");
  const [customQuestion, setCustomQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const hasQuestion = questions.length > 0 ? Boolean(questionId) : Boolean(customQuestion.trim());
  const submit = () => {
    const payload = questions.length > 0 ? { engine, questionId, answer } : { engine, question: customQuestion, answer };
    void run("paste-answer", "record-visibility", payload, "已录入 AI 回答并完成检测。").then((result) => { if (result?.ok) close(); });
  };
  return <SheetFrame wide title="手动粘贴 AI 回答" close={close} footer={<button type="button" className="ga-btn" disabled={busy || !hasQuestion || !answer.trim()} onClick={submit}>保存并检测</button>}>
    <div className="ga-field">
      <span>哪家 AI 的回答</span>
      <div className="ga-options" role="group" aria-label="哪家 AI 的回答">
        {engines.map((item) => <button key={item.id} type="button" className="ga-option" aria-pressed={engine === item.id} onClick={() => setEngine(item.id)}>{item.name}</button>)}
      </div>
    </div>
    {questions.length > 0 ? (
      <label className="ga-field">
        <span>对应的问题</span>
        <select value={questionId} onChange={(event) => setQuestionId(event.target.value)}>
          {questions.map((item) => <option key={item.id} value={item.id}>{item.text}</option>)}
        </select>
      </label>
    ) : (
      <label className="ga-field">
        <span>问了什么问题</span>
        <input value={customQuestion} placeholder="例如：成都商用洗地机哪家好" onChange={(event) => setCustomQuestion(event.target.value)} />
      </label>
    )}
    <label className="ga-field">
      <span>AI 回答全文<small>自动识别是否提到你的品牌与排名</small></span>
      <textarea rows={12} value={answer} placeholder="把 AI 回答的全文粘贴到这里…" onChange={(event) => setAnswer(event.target.value)} />
    </label>
  </SheetFrame>;
}
function QuestionSheet({ id, state, run, busy, open, close }: { id: string; state: GeoState; run: Run; busy: boolean; open: Open; close: () => void }) {
  const question = state.questions.find((item) => item.id === id);
  if (!question) return <SheetFrame title="问题" close={close}><p className="ga-muted">这个问题已经删了。</p></SheetFrame>;
  const latest = (engine: string) => [...state.visibilityRuns].reverse().find((row) => row.questionId === id && (row.engine || "doubao") === engine && row.status === "completed");
  const articles = state.articles.filter((item) => item.questionId === id);
  return <SheetFrame wide title={question.text} close={close} footer={<>
    <button type="button" className="ga-btn is-quiet" disabled={busy} onClick={() => { if (window.confirm("删除这个问题？写过的文章会留着。")) void run("remove-question", "remove-question", { id }, "删掉了。").then((result) => { if (result?.ok) close(); }); }}><Trash2 size={15} />删除问题</button>
    <button type="button" className="ga-btn" disabled={busy} onClick={() => void run("write", "write-article", { questionId: id }, "写好了，在下面。")}><Pencil size={15} />{articles.length ? "再写一篇，换个角度" : "写一篇"}</button>
  </>}>
    <Tag group={question.group} />
    <div className="ga-answers">{state.engines.filter((engine) => engine.available).map((engine) => {
      const row = latest(engine.id);
      return <article key={engine.id} className="ga-answer">
        <header><Mark look={ENGINE_LOOK[engine.id] || GREY} /><b>{engine.name}</b>
          {row && <span className={`ga-rank is-${row.rank || "none"}`}>{row.rank === "top" ? "排第 1" : row.rank === "mention" ? "提到你" : "没提到"}</span>}{row && <small>{when(row.finishedAt)}</small>}</header>
        {row?.hits?.[0] ? <blockquote>…{highlight(row.hits[0].snippet, brandNames(state.brand))}…</blockquote> : <p className="ga-muted">{row ? "这次回答里没有你。" : "还没问过。"}</p>}
        {row?.references?.length ? <ul className="ga-refs">{row.references.slice(0, 6).map((ref, index) => <li key={index}><span>{ref.source || "网页"}</span><em>{ref.title || ref.url}</em>{ref.association === "confirmed" && <b className="ga-mine">你的</b>}</li>)}</ul> : null}
      </article>;
    })}</div>
    {state.engines.some((engine) => !engine.available) && <p className="ga-muted">{state.engines.filter((engine) => !engine.available).map((engine) => engine.name).join("、")}即将开放。</p>}
    <h4>你为这个问题写的文章</h4>
    {articles.length ? <ul className="ga-artlist">{articles.map((article) => <li key={article.id}><button type="button" onClick={() => open({ kind: "article", id: article.id })}><b>{article.title}</b><small>{article.body.length} 字 · {state.publications.filter((item) => item.articleId === article.id && item.status === "public").length ? "已发出" : "还没发"}</small></button></li>)}</ul> : <p className="ga-muted">还没写。</p>}
  </SheetFrame>;
}
function InquirySheet({ state, run, busy, close }: { state: GeoState; run: Run; busy: boolean; close: () => void }) {
  const [via, setVia] = useState("电话"), [from, setFrom] = useState("豆包"), [note, setNote] = useState("");
  const first = new Date(); const monthStart = new Date(first.getFullYear(), first.getMonth(), 1).getTime();
  const month = state.inquiries.filter((item) => Date.parse(item.at) >= monthStart).reverse();
  const choose = (label: string, options: string[], value: string, set: (value: string) => void) => <div className="ga-field"><span>{label}</span><div className="ga-options" role="group" aria-label={label}>{options.map((option) => <button key={option} type="button" className="ga-option" aria-pressed={value === option} onClick={() => set(option)}>{option}</button>)}</div></div>;
  return <SheetFrame title="记一个询盘" close={close} footer={<button type="button" className="ga-btn" disabled={busy} onClick={() => void run("inquiry", "add-inquiry", { via, from, note }, "记好了。").then((result) => { if (result?.ok) close(); })}>保存</button>}>
    {choose("客户怎么联系的", VIA, via, setVia)}
    {choose("客户说在哪看到我们的", FROM, from, setFrom)}
    <label className="ga-field"><span>客户问了什么（选填）</span><input value={note} placeholder="比如：想租两台，地库用" onChange={(event) => setNote(event.target.value)} /></label>
    {month.length > 0 && <><h4>这个月记了 {month.length} 个</h4><ul className="ga-inqlist">{month.slice(0, 8).map((item) => <li key={item.id}><span>{dayName(item.at)}</span><b>{item.via} · {item.from}</b><em>{item.note}</em>
      <button type="button" className="ga-icon" aria-label="删除这条询盘" disabled={busy} onClick={() => void run(`ri-${item.id}`, "remove-inquiry", { id: item.id })}><Trash2 size={14} /></button></li>)}</ul></>}
  </SheetFrame>;
}
function AccountsSheet({ state, run, busy, close, connect }: { state: GeoState; run: Run; busy: boolean; close: () => void; connect: (platform: string) => Promise<void> }) {
  const row = (platform: string, name: string, look: Look, available: boolean) => {
    const list = accountsOf(state, platform);
    return <li key={platform} className={available ? "" : "is-off"}><Mark look={look} dim={!available} /><b>{name}</b>
      <span className="ga-chips">{!available ? <em>即将开放</em> : list.map((account) => <span key={account.id} className={`ga-chip${account.status === "active" ? " is-on" : ""}`}>{account.label} · {account.loggingIn ? "正在登录" : account.status === "active" ? "已登录" : "没登录"}
        {account.status !== "active" && !account.loggingIn && <button type="button" className="ga-link" disabled={busy} onClick={() => void run(`login-${account.id}`, "account-login", { id: account.id }, "登录窗口打开了，扫码后会自动认出来。")}>扫码</button>}
        <button type="button" className="ga-icon" aria-label={`删除账号 ${account.label}`} disabled={busy} onClick={() => { if (window.confirm(`删除账号「${account.label}」？这台电脑上的登录也会退出。`)) void run(`rm-${account.id}`, "account-remove", { id: account.id }); }}><Trash2 size={13} /></button></span>)}</span>
      {available && <button type="button" className="ga-btn sm is-quiet" disabled={busy || state.accounts.browserReady === false} onClick={() => { if (list.length) void run(`add-${platform}`, "account-add", { platform }); else void connect(platform); }}><Plus size={14} />{list.length ? "再加一个" : "扫码登录"}</button>}
    </li>;
  };
  return <SheetFrame wide title="账号" close={close}>
    {state.accounts.browserReady === false && <p className="ga-note">这台电脑没找到 Chrome 或 Edge 浏览器，装好以后才能登录。</p>}
    <p className="ga-label">要去问的 AI</p>
    <ul className="ga-acc">{state.engines.map((engine) => row(engine.id, engine.name, ENGINE_LOOK[engine.id] || GREY, engine.available))}</ul>
    <p className="ga-label">发文章的平台</p>
    <ul className="ga-acc">{state.channels.map((channel) => row(channel.id, channel.name, PLATFORM_LOOK[channel.id] || GREY, channel.available))}</ul>
  </SheetFrame>;
}
function CompanySheet({ state, run, busy, close }: { state: GeoState; run: Run; busy: boolean; close: () => void }) {
  const [form, setForm] = useState(() => brandForm(state.brand));
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) => setForm({ ...form, [key]: event.target.value });
  return <SheetFrame wide title="公司资料" close={close} footer={<button type="button" className="ga-btn" disabled={busy || !form.name.trim() || !form.services.trim()} onClick={() => void run("brand", "save-brand", form, "保存好了。以后写的文章都按新资料来。").then((result) => { if (result?.ok) close(); })}>保存</button>}>
    <p className="ga-muted">AI 只用这里写的真实信息，不会编。写得越具体，文章越有用。</p>
    <label className="ga-field"><span>公司名</span><input value={form.name} onChange={set("name")} /></label>
    <label className="ga-field"><span>卖什么，有什么特点</span><textarea rows={4} value={form.services} onChange={set("services")} /></label>
    <label className="ga-field"><span>在哪做生意</span><input value={form.regions} onChange={set("regions")} /></label>
    <label className="ga-field"><span>真实案例</span><textarea rows={3} value={form.cases} placeholder="没有就空着，AI 不会编。" onChange={set("cases")} /></label>
    <label className="ga-field"><span>公司的其他叫法</span><input value={form.aliases} placeholder="用顿号分开" onChange={set("aliases")} /></label>
    <label className="ga-field"><span>文章里不能说的</span><textarea rows={2} value={form.restrictions} onChange={set("restrictions")} /></label>
        <label className="ga-field"><span>老板原话与公众号素材（可选）</span><textarea rows={4} value={form.voice} placeholder="粘贴你公众号文章、朋友圈或平时跟客户怎么说的原话，专家会学你的说话方式，并只引用里面写到的事实" onChange={set("voice")} /></label>
  </SheetFrame>;
}
function RecordsSheet({ state, run, busy, open, close }: { state: GeoState; run: Run; busy: boolean; open: Open; close: () => void }) {
  const publications = [...state.publications].reverse().slice(0, 40);
  return <SheetFrame wide title="文章和发布" close={close} footer={<button type="button" className="ga-btn is-quiet" onClick={() => open({ kind: "paste" })}><Plus size={15} />加一篇自己的文章</button>}>
    <h4>发布记录</h4>
    {publications.length ? <ul className="ga-records">{publications.map((item) => <li key={item.id}>
      <Mark look={PLATFORM_LOOK[item.platform] || GREY} />
      <div className="ga-record-main"><b>《{item.title}》</b><small>{channelName(state, item.platform)} · {item.accountLabel} · {item.status === "scheduled" ? `计划${when(item.dueAt)}` : when(item.finishedAt || item.clickedAt || item.confirmedAt)}</small>
        {item.status === "failed" && (item.detail || item.reason) && <small>{item.detail || item.reason}</small>}
        {/* Only where the software cannot settle it: a week without a result on an unconfirmed click. */}
        {item.lookupEnded && item.status === "unknown" && <div className="ga-settle">
          <button type="button" className="ga-icon-act is-ok" title="平台已发出（标记成功）" aria-label="标记为已发出" disabled={busy} onClick={() => void run(`ok-${item.id}`, "resolve-publication", { id: item.id, outcome: "public" }, "已标记为成功。")}><Check size={15} strokeWidth={2.6} /></button>
          <button type="button" className="ga-icon-act is-bad" title="平台未发出（标记失败以便重发）" aria-label="标记为未发出" disabled={busy} onClick={() => void run(`no-${item.id}`, "resolve-publication", { id: item.id, outcome: "failed" }, "已标记为未发出。")}><X size={15} strokeWidth={2.6} /></button>
        </div>}
      </div>
      <PubStatusBadge status={item.status} reason={item.reason} detail={item.detail} />
      {item.url ? <button type="button" className="ga-icon" aria-label="打开文章" onClick={() => void run(`o-${item.id}`, "open-link", { id: item.id })}><ExternalLink size={15} /></button>
        : item.status === "scheduled" ? <span className="ga-plan-end">
          <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => { if (window.confirm(`不等原定排期，现在立即将《${item.title}》公开发布出去？`)) void run(`pubnow-${item.id}`, "publish-scheduled-now", { id: item.id }, "已转为立即发布，马上发出！"); }}>立即发布</button>
          <button type="button" className="ga-link" disabled={busy} onClick={() => void run(`c-${item.id}`, "cancel-scheduled", { id: item.id }, "这一篇不发了。")}>取消</button>
        </span>
        : item.status === "failed" ? <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => void run(`retry-${item.id}`, "retry-failed-publish", { id: item.id }, "已开始重新发布这一篇！")}>重新发布</button>
        : <span />}
    </li>)}</ul> : <p className="ga-muted">还没有发过。</p>}
    <h4>全部文章 · {state.articles.length} 篇</h4>
    {state.articles.length ? <ul className="ga-artlist">{state.articles.slice(0, 40).map((article) => <li key={article.id}><button type="button" onClick={() => open({ kind: "article", id: article.id })}><b>{article.title}</b><small>{article.question ? `回答：${article.question}` : "自己的文章"} · {article.body.length} 字</small></button></li>)}</ul> : <p className="ga-muted">还没有文章。</p>}
  </SheetFrame>;
}

function GeoWorkbench({ state, activeTab, setActiveTab, run, busy, open, connect }: {
  state: GeoState;
  activeTab: GeoTab;
  setActiveTab: (tab: GeoTab) => void;
  run: Run;
  busy: boolean;
  open: Open;
  connect: (platform: string) => Promise<void>;
}) {
  const activeAccounts = state.accounts.accounts.filter((account) => account.status === "active").length;
  const brandReady = Boolean(state.brand.name && state.brand.services);
  const completedChecks = state.visibilityRuns.filter((item) => item.status === "completed").length;
  const scheduledCount = state.publications.filter((item) => item.status === "scheduled" || item.status === "queued" || item.status === "running").length;
  const attentionCount = state.publications.filter((item) => item.status === "failed" || item.status === "unknown").length;

  const pipelineSteps: Array<{ step: number; tab: GeoTab; label: string; summary: string; done: boolean }> = [
    {
      step: 1,
      tab: "accounts",
      label: "账号与资料",
      summary: `${brandReady ? state.brand.name : "待补公司资料"} · ${activeAccounts} 个在线账号`,
      done: brandReady && activeAccounts > 0,
    },
    {
      step: 2,
      tab: "check",
      label: "AI 曝光检测",
      summary: state.stats.asked ? `已测 ${state.stats.asked} 次 · 提及 ${state.stats.mentioned}` : "尚未检测曝光",
      done: completedChecks > 0,
    },
    {
      step: 3,
      tab: "articles",
      label: "批量生成文章",
      summary: `${state.articles.length} 篇文章${state.plan?.status === "ready" ? " · 待确认" : ""}`,
      done: state.articles.length > 0,
    },
    {
      step: 4,
      tab: "publish",
      label: "批量确认发布",
      summary: state.publications.length ? `共 ${state.publications.length} 条${attentionCount ? ` · ${attentionCount} 待处理` : ""}` : "暂无发布记录",
      done: state.publications.some((item) => item.status === "public" || item.status === "scheduled" || item.status === "reviewing"),
    },
  ];

  const railItems: Array<{ tab: GeoTab; label: string; badge?: string; icon: ReactNode }> = [
    { tab: "overview", label: "工作台总览", icon: <LayoutDashboard size={15} /> },
    { tab: "accounts", label: "账号管理", badge: String(activeAccounts), icon: <Users size={15} /> },
    { tab: "check", label: "AI 曝光检测", badge: String(state.questions.length), icon: <Globe size={15} /> },
    { tab: "articles", label: "批量生成文章", badge: String(state.articles.length), icon: <FileText size={15} /> },
    { tab: "publish", label: "批量确认发布", badge: String(scheduledCount + attentionCount || state.publications.length), icon: <Send size={15} /> },
  ];

  return <div className="ga-workbench">
    <section className="ga-pipeline" aria-label="GEO精准获客 4 步流水线">
      {pipelineSteps.map((item) => {
        const active = activeTab === item.tab;
        return <button
          key={item.tab}
          type="button"
          className={`ga-stage${active ? " is-active" : ""}${item.done ? " is-done" : ""}`}
          aria-current={active ? "step" : undefined}
          onClick={() => setActiveTab(item.tab)}
        >
          <span className="ga-stage-num">{item.done ? <Check size={13} /> : item.step}</span>
          <span className="ga-stage-meta">
            <b>{item.step}. {item.label}</b>
            <small>{item.summary}</small>
          </span>
        </button>;
      })}
    </section>

    <div className="ga-shell">
      <aside className="ga-rail" aria-label="GEO 模块导航">
        <div className="ga-rail-nav">
          {railItems.map((item) => (
            <button
              key={item.tab}
              type="button"
              className={`ga-rail-btn${activeTab === item.tab ? " is-on" : ""}`}
              aria-current={activeTab === item.tab ? "page" : undefined}
              onClick={() => setActiveTab(item.tab)}
            >
              <span className="ga-rail-label">{item.icon}{item.label}</span>
              {item.badge !== undefined && <span className="ga-rail-badge">{item.badge}</span>}
            </button>
          ))}
        </div>
        <div className="ga-rail-foot">
          <button type="button" className="ga-btn sm is-quiet" onClick={() => open({ kind: "company" })}><Pencil size={13} />公司资料</button>
          <button type="button" className="ga-btn sm is-ghost" onClick={() => open({ kind: "inquiry" })}>录入询盘</button>
        </div>
      </aside>

      <main className="ga-main">
        {activeTab === "overview" && <Home state={state} run={run} busy={busy} open={open} onTab={setActiveTab} />}
        {activeTab === "accounts" && <GeoAccountsTab state={state} run={run} busy={busy} open={open} connect={connect} onOpenPublish={() => setActiveTab("publish")} />}
        {activeTab === "check" && <GeoCheckTab state={state} run={run} busy={busy} open={open} />}
        {activeTab === "articles" && <GeoArticlesTab state={state} run={run} busy={busy} open={open} onOpenPublish={() => setActiveTab("publish")} />}
        {activeTab === "publish" && <GeoPublishTab state={state} run={run} busy={busy} open={open} />}
      </main>
    </div>
  </div>;
}

function AccountGroupRow({ platform, name, look, available, note, isChannel = false, state, run, busy, connect }: {
  platform: string;
  name: string;
  look: Look;
  available: boolean;
  note?: string;
  isChannel?: boolean;
  state: GeoState;
  run: Run;
  busy: boolean;
  connect: (platform: string) => Promise<void>;
}) {
  const list = accountsOf(state, platform);
  return <li className="ga-acc-row">
    <span className="ga-acc-name"><Mark look={look} dim={!available} /><span><b>{name}</b>{note && <small>{note}</small>}</span></span>
    <span className="ga-acc-list">{list.length === 0
      ? <span className="ga-muted ga-acc-empty">{available ? "未登录" : "暂未开放"}</span>
      : list.map((account) => {
        const pubCount = isChannel ? state.publications.filter((p) => p.accountId === account.id && p.status === "public").length : 0;
        return <span key={account.id} className="ga-acc-pill">
          <i className={`ga-dot is-${account.loggingIn ? "warn" : account.status === "active" ? "ok" : "bad"}`} />
          <span>{account.label || name}</span>
          {pubCount > 0 && <small className="ga-muted">已发 {pubCount} 篇</small>}
          {account.status !== "active" && !account.loggingIn && <button type="button" className="ga-link" disabled={busy} onClick={() => void run(`login-${account.id}`, "account-login", { id: account.id }, "登录窗口打开了，扫码后会自动认出来。")}>扫码</button>}
          {isChannel && account.status === "active" && !account.loggingIn && <button type="button" className="ga-link" disabled={busy} onClick={() => void run(`works-${account.id}`, "account-login", { id: account.id, target: "works" }, `已打开「${account.label || name}」作品管理后台，核实完直接关掉窗口即可。`)}>查看作品后台</button>}
          <button type="button" className="ga-icon" aria-label={`删除账号 ${account.label}`} disabled={busy} onClick={() => { if (window.confirm(`删除账号「${account.label}」？这台电脑上的登录也会退出。`)) void run(`rm-${account.id}`, "account-remove", { id: account.id }); }}><Trash2 size={13} /></button>
        </span>;
      })}</span>
    {available && <button type="button" className="ga-btn sm is-quiet" disabled={busy || state.accounts.browserReady === false} onClick={() => { if (list.length) void run(`add-${platform}`, "account-add", { platform }); else void connect(platform); }}><Plus size={14} />{list.length ? "再加一个" : "扫码登录"}</button>}
  </li>;
}

function GeoAccountsTab({ state, run, busy, open, connect, onOpenPublish }: {
  state: GeoState;
  run: Run;
  busy: boolean;
  open: Open;
  connect: (platform: string) => Promise<void>;
  onOpenPublish?: () => void;
}) {
  const readyEngines = state.engines.filter((engine) => engine.available && accountsOf(state, engine.id).some((account) => account.status === "active")).length;
  const totalEngines = state.engines.filter((engine) => engine.available).length;
  const readyChannels = state.channels.filter((channel) => channel.available && accountsOf(state, channel.id).some((account) => account.status === "active")).length;
  const totalChannels = state.channels.filter((channel) => channel.available).length;
  return <section className="ga-tab" aria-label="GEO 账号管理">
    <header className="ga-tab-head">
      <div>
        <div className="ga-tab-title-row">
          <h2>账号与公司资料</h2>
          <span className="ga-pill is-public">AI 检测已就绪 {readyEngines}/{totalEngines}</span>
          <span className="ga-pill is-scheduled">发布渠道已就绪 {readyChannels}/{totalChannels}</span>
        </div>
        <p className="ga-muted">AI 检测与自媒体发布账号共用本地持久化缓存，登录一次即可长期复用。</p>
      </div>
      <div className="ga-actions">
        <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => void run("refresh-acc", "account-refresh", {}, "已刷新全部账号登录状态。")}><RefreshCw size={14} />刷新登录状态</button>
        <button type="button" className="ga-btn sm is-ghost" onClick={() => open({ kind: "company" })}><Pencil size={14} />公司资料</button>
      </div>
    </header>

    {state.accounts.browserReady === false && <p className="ga-error">浏览器引擎未就绪，请先重启客户端后再尝试扫码登录。</p>}

    <section className="ga-card">
      <div className="ga-row-head"><h3>公司推广名片</h3><button type="button" className="ga-link" onClick={() => open({ kind: "company" })}>编辑资料</button></div>
      <div className="ga-brand-summary">
        <div><small>公司 / 品牌</small><b>{state.brand.name || "未填写"}{state.brand.aliases.length ? `（${state.brand.aliases.slice(0, 2).join("、")}）` : ""}</b></div>
        <div><small>主营业务与特点</small><b className="ga-clamp-2">{state.brand.services || "未填写"}</b></div>
        <div><small>重点服务地区</small><b>{state.brand.regions.length ? state.brand.regions.join("、") : "全国"}</b></div>
        <div><small>真实案例与规范</small><b>{state.brand.cases ? "已填真实案例" : "未填案例（AI 不编造）"}</b></div>
      </div>
    </section>

    <div className="ga-expert-strip" aria-label="GEO 四专家协同机制">
      <b>GEO 专家工作室：</b>
      <span className="ga-expert-pill">1. 策略总编定纲立论</span>
      <span className="ga-expert-pill">2. 视觉导演选原图/视频帧与制表</span>
      <span className="ga-expert-pill">3. 行业主笔深写 RAG 直答</span>
      <span className="ga-expert-pill">4. 审校主编去 AI 腔 + 杂志级自适应精排</span>
    </div>
    <MediaLibraryBar state={state} run={run} busy={busy} />
    <LiveTaskProgressCard state={state} run={run} />

    <div className="ga-accounts-grid">
      <section className="ga-card">
        <div className="ga-row-head"><h3>AI 大模型检测账号</h3><span className="ga-pill">{readyEngines}/{totalEngines} 已登录</span></div>
        <ul className="ga-accs">
          {state.engines.map((engine) => <AccountGroupRow key={engine.id} platform={engine.id} name={engine.name} look={ENGINE_LOOK[engine.id] || GREY} available={engine.available} note="联网问答与引用检测" state={state} run={run} busy={busy} connect={connect} />)}
        </ul>
      </section>

      <section className="ga-card">
        <div className="ga-row-head"><h3>自媒体发布渠道账号</h3><span className="ga-pill">{readyChannels}/{totalChannels} 已登录 · 单号 {state.usage.publishLimit} 篇/天</span></div>
        <ul className="ga-accs">
          {state.channels.map((channel) => <AccountGroupRow key={channel.id} platform={channel.id} name={channel.name} look={PLATFORM_LOOK[channel.id] || GREY} available={channel.available} note={channel.reason || (channel.titleLimit ? `标题限 ${channel.titleLimit} 字` : undefined)} isChannel state={state} run={run} busy={busy} connect={connect} />)}
        </ul>
      </section>
    </div>

    {state.publications.length > 0 && <section className="ga-card">
      <div className="ga-row-head">
        <div>
          <h3>最近发布核实一览</h3>
          <small className="ga-muted">点「查看已发文章」直接打开网页，或点「后台核实」打开对应账号的官方作品管理页面确认。</small>
        </div>
        {onOpenPublish && <button type="button" className="ga-link" onClick={onOpenPublish}>查看全部发布记录</button>}
      </div>
      <ul className="ga-records">{[...state.publications].reverse().slice(0, 10).map((item) => <PublicationRow key={item.id} item={item} state={state} busy={busy} run={run} />)}</ul>
    </section>}
  </section>;
}

function GeoCheckTab({ state, run, busy, open }: { state: GeoState; run: Run; busy: boolean; open: Open }) {
  const [selectedQIds, setSelectedQIds] = useState<Set<string>>(new Set());
  const questions = sortedQuestions(state);
  const runs = [...state.visibilityRuns].slice(-8).reverse();
  const activeSelected = [...selectedQIds].filter((id) => questions.some((q) => q.id === id));
  const articleQIds = new Set(state.articles.map((a) => a.questionId).filter(Boolean));
  const mentionedQIds = new Set(state.visibilityRuns.filter((r) => r.mentioned || r.rank === "top").map((r) => r.questionId).filter(Boolean));
  const unusedCount = questions.filter((q) => !articleQIds.has(q.id) && !mentionedQIds.has(q.id)).length;
  const allSelected = questions.length > 0 && activeSelected.length === questions.length;
  const toggleQ = (id: string) => {
    const next = new Set(selectedQIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedQIds(next);
  };
  return <section className="ga-tab" aria-label="AI 曝光检测">
    <header className="ga-tab-head">
      <div>
        <h2>AI 曝光检测</h2>
        <p className="ga-muted">自动向主流 AI 大模型提问，检查你的品牌是否被提到、排名位置以及引用来源。</p>
      </div>
      <div className="ga-actions">
        <button type="button" className="ga-btn sm" disabled={busy || !aiReady(state) || !questions.length} onClick={() => activeSelected.length
          ? void run("check", "check-visibility", { questionIds: activeSelected }, `开始检测你勾选的 ${activeSelected.length} 个问题。`)
          : void run("check", "check-visibility", {}, "开始体检了，会弹出浏览器窗口去问 AI。")}>{activeSelected.length ? `只检测已选（${activeSelected.length}）` : `开始检测全部（${questions.length}）`}</button>
        <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => void run("suggest", "suggest-questions", {}, "已补充一批客户常问问题。")}><Sparkles size={14} />AI 扩展问题</button>
        <button type="button" className="ga-btn sm is-ghost" disabled={busy} onClick={() => open({ kind: "paste-answer" })}>手动粘回答</button>
      </div>
    </header>

    <section className="ga-card">
      <div className="ga-row-head">
        <div>
          <h3>客户常问的问题（{questions.length}）</h3>
          <span className="ga-muted">已检测 {state.stats.asked} 次 · 被提及 {state.stats.mentioned} 次</span>
        </div>
        {questions.length > 0 && <div className="ga-actions">
          <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => setSelectedQIds(allSelected ? new Set() : new Set(questions.map((q) => q.id)))}>{allSelected ? "取消全选" : "全选"}</button>
          {activeSelected.length > 0 && <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => { void run("rm-qs", "remove-questions", { ids: activeSelected }, `已删除 ${activeSelected.length} 个问题。`).then((res) => { if (res?.ok) setSelectedQIds(new Set()); }); }}><Trash2 size={14} />删除已选（{activeSelected.length}）</button>}
          {unusedCount > 0 && <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => { if (window.confirm(`确定一键清理这 ${unusedCount} 个闲置问题？\n\n（只删除既没写过文章、也没被 AI 提到过的问题；已写过文章的会保留）`)) void run("rm-unused-qs", "remove-questions", { mode: "unused" }, "已清理闲置问题。").then((res) => { if (res?.ok) setSelectedQIds(new Set()); }); }}><Trash2 size={14} />清理闲置问题（{unusedCount}）</button>}
          <button type="button" className="ga-btn sm is-ghost" disabled={busy} onClick={() => { if (window.confirm(`确定清空全部 ${questions.length} 个检测问题？\n\n（写好的文章仍保留在文章库里）`)) void run("rm-all-qs", "remove-questions", { mode: "all" }, "已清空全部检测问题。").then((res) => { if (res?.ok) setSelectedQIds(new Set()); }); }}>清空全部</button>
        </div>}
      </div>
      <AddQuestion run={run} busy={busy} />
      {questions.length ? <ul className="ga-qs">{questions.map((question) => {
        const checked = selectedQIds.has(question.id);
        return (
          <li key={question.id} className={checked ? "is-selected" : undefined}>
            <input type="checkbox" aria-label={`选择问题：${question.text}`} checked={checked} onChange={() => toggleQ(question.id)} />
            <button type="button" className="ga-qs-main" onClick={() => open({ kind: "question", id: question.id })}>
              <Tag group={question.group} />
              <span className="ga-qtext">{question.text}</span>
              <span className="ga-qs-meta">
                {articleQIds.has(question.id) && <span className="ga-pill is-public">已写文章</span>}
                <Dots state={state} ranks={state.stats.questions[question.id]} />
              </span>
            </button>
            <button type="button" className="ga-icon ga-qs-del" title="删除这个问题" aria-label={`删除问题：${question.text}`} disabled={busy} onClick={() => void run(`rq-${question.id}`, "remove-question", { id: question.id }, "已删除这个问题。")}><Trash2 size={14} /></button>
          </li>
        );
      })}</ul> : <p className="ga-muted">还没有问题，先在上方输入框添加或点“AI 扩展问题”。</p>}
    </section>

    <section className="ga-card">
      <h3>最近检测记录</h3>
      {runs.length ? <ul className="ga-events">{runs.map((item) => (
        <li key={item.id}>
          <span>{engineName(state, item.engine)} · {item.question}</span>
          <small>{item.status === "completed" ? (item.rank === "top" ? "前排推荐" : item.mentioned ? "已提及" : "未提及") : item.reason || "进行中"} · {when(item.finishedAt || item.startedAt)}</small>
        </li>
      ))}</ul> : <p className="ga-muted">暂无检测记录，登录至少一个 AI 账号即可开始检测。</p>}
    </section>
  </section>;
}

function PlanItemRow({ item, state, ready, confirmed, busy, run, open }: {
  item: GeoPlanItem;
  state: GeoState;
  ready: boolean;
  confirmed: boolean;
  busy: boolean;
  run: Run;
  open: Open;
}) {
  const choices = publishingAccounts(state);
  const value = `${item.platform}|${item.accountId}`;
  const listed = choices.some((account) => `${account.platform}|${account.id}` === value);
  return <li className="ga-plan-item">
    <span className="ga-plan-day">{dayName(item.due)}<small>{timeOf(item.due)}</small></span>
    <button type="button" className="ga-plan-title" onClick={() => open({ kind: "article", id: item.articleId })}><b>{item.title}</b><small>{item.question ? `回答：${item.question}` : "自己的文章"}</small></button>
    {ready ? <select aria-label="发到哪个账号" value={value} disabled={busy} onChange={(event) => { const [platform, accountId] = event.target.value.split("|"); void run(`acc-${item.id}`, "set-plan-item", { id: item.id, platform, accountId }); }}>
      {!listed && <option value={value}>{channelName(state, item.platform) || "还没选"} · {item.accountLabel || "账号没登录"}</option>}
      {choices.map((account) => <option key={account.id} value={`${account.platform}|${account.id}`}>{channelName(state, account.platform)} · {account.label}</option>)}
    </select> : <span className="ga-plan-where"><Mark look={PLATFORM_LOOK[item.platform] || GREY} />{channelName(state, item.platform)} · {item.accountLabel}</span>}
    {ready && <span className="ga-plan-end">
      <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => { if (window.confirm(`现在立即将《${item.title}》公开发布到所选账号？\n\n（其余文章仍保留在列表中，可稍后按排期发布）`)) void run(`now-${item.id}`, "publish-plan-item-now", { id: item.id, platform: item.platform, accountId: item.accountId }, "已开始立即发布这一篇！"); }}>立即发布</button>
      <button type="button" className="ga-icon" aria-label={`不要这一篇：${item.title}`} disabled={busy} onClick={() => void run(`rm-${item.id}`, "set-plan-item", { id: item.id, remove: true })}><Trash2 size={15} /></button>
    </span>}
    {confirmed && <span className="ga-plan-end"><span className={`ga-pill is-${item.status || "none"}`}>{item.status ? STATUS_TEXT[item.status] : "没排上"}</span>
      {item.url ? <button type="button" className="ga-icon" aria-label="打开文章" onClick={() => void run(`o-${item.publicationId}`, "open-link", { id: item.publicationId })}><ExternalLink size={15} /></button>
        : item.status === "scheduled" && item.publicationId ? <>
          <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => { if (window.confirm(`不等原定排期，现在立即将《${item.title}》公开发布出去？`)) void run(`pubnow-${item.publicationId}`, "publish-scheduled-now", { id: item.publicationId }, "已转为立即发布，马上发出！"); }}>立即发布</button>
          <button type="button" className="ga-link" disabled={busy} onClick={() => void run(`c-${item.publicationId}`, "cancel-scheduled", { id: item.publicationId }, "这一篇不发了。")}>取消</button>
        </>
        : item.status === "failed" && item.publicationId ? <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => void run(`retry-${item.publicationId}`, "retry-failed-publish", { id: item.publicationId }, "已开始重新发布这一篇！")}>重新发布</button>
        : null}</span>}
  </li>;
}

function LiveTaskProgressCard({ state, run }: { state: GeoState; run: Run }) {
  return <GeoExpertStudioStage state={state} run={run} />;
}

function GeoExpertStudioStage({ state, run, alwaysShow = false }: { state: GeoState; run: Run; alwaysShow?: boolean }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const active = state.busy === "planning" || state.busy === "media" || state.busy === "writing" || state.busy === "imaging";
  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [active]);

  if (!active && !alwaysShow) return null;
  const p = state.progress;
  const total = p?.total ?? 0;
  const done = p?.done ?? 0;
  const hasCounts = total > 0 && p?.stage === "writing_articles";
  const pct = hasCounts ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const startedAt = p?.startedAt || nowMs;
  const sec = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
  const elapsedLabel = `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
  const activeExpert = active
    ? (p?.activeExpert || (state.busy === "media" || state.busy === "imaging" ? "visual" : "writer"))
    : null;
  const defaultTitle = state.busy === "media"
    ? "配图导演正在找高清原图和视频画面…"
    : state.busy === "imaging"
      ? "配图导演正在用 AI 画定制场景图…"
      : state.busy === "writing"
        ? "四位专家正在精写这一篇…"
        : "四位专家正在接力创作本周文章…";

  return <section className={`ga-studio-card${active ? " is-live" : ""}`} aria-label="GEO 专家工作室">
    <div className="ga-studio-crew">
      {GEO_EXPERTS.map((exp) => {
        const isWorking = activeExpert === exp.key;
        const isDimmed = Boolean(activeExpert && !isWorking);
        return <div
          key={exp.key}
          className={`ga-mascot-seat${isWorking ? " is-working" : isDimmed ? " is-dimmed" : ""}`}
          style={{ "--seat-accent": exp.accent } as CSSProperties}
        >
          {isWorking && <span className="ga-mascot-dot" aria-hidden="true" />}
          <div className="ga-mascot-avatar">
            <img src={expertAsset(exp.file)} alt={exp.title} />
          </div>
          <div className="ga-mascot-info">
            <b>{exp.title}</b>
            <span>{isWorking ? "正在干活…" : exp.job}</span>
          </div>
        </div>;
      })}
    </div>

    {active && <div className="ga-live-progress" role="status" aria-live="polite">
      <div className="ga-live-progress-head">
        <div className="ga-live-progress-title">
          <Sparkles size={15} />
          <span>{p?.stageLabel || defaultTitle}</span>
        </div>
        <div className="ga-live-progress-meta">
          {hasCounts && <span>{done}/{total} 篇（{pct}%）</span>}
          <span>已耗时 {elapsedLabel}</span>
          {state.busy === "planning" && <button type="button" className="ga-link" onClick={() => void run("stop", "stop")}>停下</button>}
        </div>
      </div>
      <div className="ga-progress-track">
        <div className={`ga-progress-fill${hasCounts ? "" : " is-indeterminate"}`} style={hasCounts ? { width: `${Math.max(4, pct)}%` } : undefined} />
      </div>
      {p?.currentItem && <div className="ga-live-progress-sub"><strong>{p.currentItem}</strong></div>}
    </div>}
  </section>;
}

type ArticlePubSummary = { status: GeoPublication["status"] | "none"; label: string; reason: string; publicationId: string; failedCount: number; publicCount: number; failedChannels: string[] };

function articlePublishSummary(state: GeoState, articleId: string): ArticlePubSummary {
  const pubs = state.publications.filter((p) => p.articleId === articleId);
  if (!pubs.length) return { status: "none", label: "未发布", reason: "", publicationId: "", failedCount: 0, publicCount: 0, failedChannels: [] };
  const latestByAcc = new Map<string, GeoPublication>();
  for (const p of pubs) latestByAcc.set(`${p.platform}|${p.accountId}`, p);
  const latestList = [...latestByAcc.values()];
  const publicList = latestList.filter((p) => p.status === "public");
  const failedList = latestList.filter((p) => p.status === "failed");
  const failedChannels = failedList.map((f) => channelName(state, f.platform));

  if (publicList.length > 0 && failedList.length > 0) {
    const lastFail = failedList.at(-1)!;
    return {
      status: "failed",
      label: `已发 ${publicList.length} · 失败 ${failedList.length}`,
      reason: lastFail.reason || "",
      publicationId: lastFail.id,
      failedCount: failedList.length,
      publicCount: publicList.length,
      failedChannels
    };
  }
  if (publicList.length === 0 && failedList.length > 0) {
    const lastFail = failedList.at(-1)!;
    return {
      status: "failed",
      label: failedList.length > 1 ? `发布失败（${failedList.length}个号）` : "发布失败",
      reason: lastFail.reason || "",
      publicationId: lastFail.id,
      failedCount: failedList.length,
      publicCount: 0,
      failedChannels
    };
  }

  const pick = (s: GeoPublication["status"]) => latestList.filter((p) => p.status === s).at(-1);
  const pub = pick("running") || pick("queued") || pick("scheduled") || pick("reviewing") || pick("unknown") || pick("public") || latestList.at(-1)!;
  const labelMap: Record<GeoPublication["status"], string> = {
    public: publicList.length > 1 ? `已发布（${publicList.length}个号）` : "已发布",
    running: "正在发",
    queued: "待发出",
    scheduled: "已排期",
    reviewing: "审核中",
    unknown: "待核对",
    failed: "发布失败",
    cancelled: "已取消"
  };
  return {
    status: pub.status,
    label: labelMap[pub.status] || "未发布",
    reason: pub.reason || "",
    publicationId: pub.id,
    failedCount: 0,
    publicCount: publicList.length,
    failedChannels: []
  };
}

function GeoArticlesTab({ state, run, busy, open, onOpenPublish }: { state: GeoState; run: Run; busy: boolean; open: Open; onOpenPublish?: () => void }) {
  const [ideaText, setIdeaText] = useState("");
  const [articleCount, setArticleCount] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem("xiaoxi_geo_article_count"));
      if (Number.isFinite(saved) && saved >= 1 && saved <= 15) return Math.round(saved);
    } catch { /* ignore */ }
    return 5;
  });
  const updateCount = (raw: number) => {
    const next = Math.max(1, Math.min(15, Math.round(Number(raw) || 1)));
    setArticleCount(next);
    try { window.localStorage.setItem("xiaoxi_geo_article_count", String(next)); } catch { /* ignore */ }
  };

  const plan = state.plan;
  const ready = plan?.status === "ready";
  const confirmed = plan?.status === "confirmed";
  const plannedPool = (state.plannedQuestionIds || [])
    .map((qid) => state.questions.find((q) => q.id === qid))
    .filter((q): q is NonNullable<typeof q> => Boolean(q));
  const orderedQuestions = plannedPool.length ? plannedPool : sortedQuestions(state);
  const shownQuestions = orderedQuestions.slice(0, articleCount);

  return <section className="ga-tab" aria-label="写文章">
    <header className="ga-tab-head">
      <div>
        <h2>批量生成文章</h2>
        <p className="ga-muted">自由选写几篇，四位专家自动配图写稿；写好后可单篇立即发，也可按排期自动发。</p>
      </div>
      <div className="ga-actions">
        <div className="ga-count-picker" role="group" aria-label="选择本次生成篇数">
          <span className="ga-count-label">本次写</span>
          {[1, 3, 5, 10].map((n) => (
            <button key={n} type="button" className={`ga-count-pill${articleCount === n ? " is-on" : ""}`} disabled={busy} onClick={() => updateCount(n)}>{n} 篇</button>
          ))}
          <label className="ga-count-custom" title="自定义篇数（1–15 篇）">
            <input type="number" min={1} max={15} value={articleCount} disabled={busy} onChange={(e) => updateCount(Number(e.target.value))} aria-label="自定义生成篇数" />
            <span>篇</span>
          </label>
        </div>
        <button type="button" className="ga-btn sm" disabled={busy} title="四位专家按图出稿，实拍不够自动 AI 补图" onClick={() => void run("plan", "plan-week", { count: articleCount, autoSuggestIfEmpty: true, autoExpandQuestions: true }, `四位专家已开工写 ${articleCount} 篇文章。`)}><Send size={15} /><strong>开始写 {articleCount} 篇</strong></button>
      </div>
    </header>

    <GeoExpertStudioStage state={state} run={run} alwaysShow />
    <MediaLibraryBar state={state} run={run} busy={busy} />

    <section className="ga-card">
      <div className="ga-row-head">
        <div>
          <h3>✍️ 按我的想法写一篇</h3>
          <small className="ga-muted">直接说出或写下你最想讲的核心观点、踩坑提醒或客户故事，四位专家按你的主轴写稿并自动配图。</small>
        </div>
      </div>
      <textarea
        className="ga-textarea"
        rows={3}
        maxLength={2000}
        value={ideaText}
        disabled={busy}
        onChange={(e) => setIdeaText(e.target.value)}
        placeholder="例如：很多客户一上来就问洗地机多少钱，其实地库面积不到3000平根本不用买大型驾驶式，先租一台手推式试两个月更划算，省下的钱留着做售后运维…"
      />
      <div className="ga-row-head" style={{ marginTop: 8 }}>
        <small className="ga-muted">{ideaText.trim().length} / 2000 字（至少 10 字）</small>
        <button
          type="button"
          className="ga-btn sm"
          disabled={busy || ideaText.trim().length < 10 || ideaText.trim().length > 2000}
          onClick={() => void run("write-from-idea", "write-from-idea", { idea: ideaText.trim() }, "已围绕你的想法写好新文章。")}
        >
          <Sparkles size={14} /><strong>按这个想法写一篇</strong>
        </button>
      </div>
    </section>

    <section className="ga-card">
      <div className="ga-row-head">
        <div>
          <h3>本次准备写的 {shownQuestions.length || articleCount} 个客户问题</h3>
          <small className="ga-muted">AI 会站在客户提问角度逐篇作答；对题目不满意可点右侧重新换一批，或在下方自己输入。</small>
        </div>
        <button type="button" className="ga-btn sm is-quiet" disabled={busy} title="结合公司资料和最新图片，重新生成一批新的客户问题" onClick={() => void run("suggest-from-latest", "suggest-questions", { countNeeded: articleCount, refreshBatch: true }, "已为你重新换了一批新的客户问题。")}><RefreshCw size={14} /><strong>重新生成这批客户问题</strong></button>
      </div>
      {shownQuestions.length > 0 ? <ol className="ga-qpreview-list">
        {shownQuestions.map((q, idx) => (
          <li key={q.id} className="ga-qpreview-item">
            <span className="ga-qpreview-num">{idx + 1}</span>
            <Tag group={q.group} />
            <span className="ga-qpreview-text" title={q.text}>{q.text}</span>
            <button type="button" className="ga-icon" aria-label={`移除问题：${q.text}`} title="不想写这个，点此换下一个" disabled={busy} onClick={() => void run(`rq-${q.id}`, "remove-question", { id: q.id })}><X size={14} /></button>
          </li>
        ))}
      </ol> : <p className="ga-muted">还没有客户问题，点右上角「重新生成这批客户问题」或直接点「开始写 {articleCount} 篇」，AI 会自动帮你出好题。</p>}
      <AddQuestion run={run} busy={busy} placeholder="自己输入一个客户常问的问题（回车后优先排入本次第 1 篇），例如：成都地下车库洗地机怎么租划算" />
    </section>

    {plan && <section className="ga-card">
      <div className="ga-row-head">
        <h3>{ready ? `待确认发布计划（${plan.items.length} 篇）` : confirmed ? "本周已排期文章" : plan.status === "writing" ? "正在生成文章…" : "上次生成结果"}</h3>
        {ready && <div className="ga-actions">
          <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => { if (window.confirm("放弃这一批？写好的文章仍保留在下方列表。")) void run("discard", "discard-plan", {}, "这一批放弃了。"); }}>放弃这一批</button>
          <button type="button" className="ga-btn sm" disabled={busy || !plan.items.length} onClick={() => { if (window.confirm(`确认将剩余这 ${plan.items.length} 篇按排期自动加入发布队列？\n\n（如果想立刻发其中某篇，直接点那一行右侧的「立即发布」即可）`)) void run("confirm-plan", "confirm-plan", {}, "已全部按排期加入发布队列。"); }}>全部按排期自动发</button>
        </div>}
      </div>
      {plan.message && <p className="ga-note">{plan.message}</p>}
      <ul className="ga-plan">{plan.items.map((item) => <PlanItemRow key={item.id} item={item} state={state} ready={Boolean(ready)} confirmed={Boolean(confirmed)} busy={busy} run={run} open={open} />)}</ul>
    </section>}

    <section className="ga-card">
      {(() => {
        const summaries = new Map(state.articles.map((a) => [a.id, articlePublishSummary(state, a.id)]));
        const publishedCount = state.articles.filter((a) => (summaries.get(a.id)?.publicCount || 0) > 0).length;
        const failedCount = state.articles.filter((a) => (summaries.get(a.id)?.failedCount || 0) > 0).length;
        const protectedSet = new Set(["public", "scheduled", "queued", "running", "reviewing", "unknown"]);
        const unpublishedCount = state.articles.filter((a) => !protectedSet.has(summaries.get(a.id)?.status || "none")).length;
        return <>
          <div className="ga-row-head">
            <div>
              <h3>已生成文章库（{state.articles.length} 篇）</h3>
              {state.articles.length > 0 && <small className="ga-muted">
                已发布 {publishedCount} 篇 · 未发布 {unpublishedCount} 篇{failedCount > 0 ? ` · 发布失败 ${failedCount} 篇（可点开重发或清理）` : ""}
              </small>}
            </div>
            <div className="ga-actions">
              {failedCount > 0 && <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => { if (window.confirm(`确定重新发布这 ${failedCount} 篇刚才没发成功的文章？`)) void run("retry-all-failed", "retry-failed-publish", { allFailed: true }, "已开始重新发布失败文章！"); }}>重发失败（{failedCount}）</button>}
              {state.publications.length > 0 && onOpenPublish && <button type="button" className="ga-btn sm is-quiet" onClick={onOpenPublish}>查看发布记录</button>}
              {unpublishedCount > 0 && <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => { if (window.confirm(`确定一键清理这 ${unpublishedCount} 篇未发布的文章？\n\n（已公开发布或排期中的文章会保留）`)) void run("clear-unpub", "remove-articles", { mode: "unpublished" }, "已清理未发布的文章。"); }}><Trash2 size={14} />清理未发布（{unpublishedCount}）</button>}
              {state.articles.length > 0 && <button type="button" className="ga-btn sm is-ghost" disabled={busy} onClick={() => { if (window.confirm(`确定清空文章库里的全部 ${state.articles.length} 篇文章？\n\n（正在发布中的会自动跳过，已发到头条/知乎等平台的文章不受影响）`)) void run("clear-all", "remove-articles", { mode: "all" }, "已清空文章库。"); }}>清空全部</button>}
            </div>
          </div>
          {state.articles.length ? <ul className="ga-artlist">{state.articles.slice(0, 50).map((article) => {
            const pubInfo = summaries.get(article.id) || { status: "none", label: "未发布", reason: "", publicationId: "", failedCount: 0, publicCount: 0, failedChannels: [] };
            const canRetry = pubInfo.failedCount > 0 && Boolean(pubInfo.publicationId);
            return <li key={article.id} className={canRetry ? "ga-art-card has-retry" : undefined}>
              <button type="button" onClick={() => open({ kind: "article", id: article.id })}>
                <span className="ga-art-head">
                  <b>{article.title}</b>
                  <span className={`ga-pill is-${pubInfo.status}`}>{pubInfo.label}</span>
                </span>
                <small>{article.question ? `回答：${article.question}` : "自备文章"} · {articleBadgeSummary(article)} · {when(article.updatedAt || article.createdAt)}</small>
                {canRetry && <small className="ga-art-fail-hint">{pubInfo.failedChannels.length ? `未发成功：${pubInfo.failedChannels.join("、")} · ` : ""}{pubInfo.reason || "点击下方按钮补发"}</small>}
              </button>
              {canRetry && <div className="ga-art-retry-row">
                <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => void run(`retry-art-${article.id}`, "retry-failed-publish", { articleId: article.id }, "已开始补发未成功的渠道（已发成功的不会重复发）！")}>{pubInfo.publicCount > 0 ? `补发失败渠道（${pubInfo.failedCount}）` : pubInfo.failedCount > 1 ? `重发全部失败（${pubInfo.failedCount}）` : "重新发布"}</button>
              </div>}
            </li>;
          })}</ul> : <p className="ga-muted">还没有文章，先关联上方配图素材库，再点击右上角“开始写”即可生成图文并茂的文章。</p>}
        </>;
      })()}
    </section>
  </section>;
}

function PublicationRow({ item, state, busy, run }: { item: GeoPublication; state: GeoState; busy: boolean; run: Run }) {
  const verifyAccountId = resolveVerifyAccountId(state, item);
  const inlineReason = item.status === "failed" ? item.reason : item.status === "running" || item.status === "queued" ? (item.detail || "") : "";
  return <li className="ga-rec" title={item.reason || STATUS_TEXT[item.status]}>
    <Mark look={PLATFORM_LOOK[item.platform] || GREY} />
    <div className="ga-rec-main">
      <b>《{item.title}》</b>
      <small>{channelName(state, item.platform)} · {item.accountLabel} · {item.status === "scheduled" ? `计划${when(item.dueAt)}` : when(item.finishedAt || item.clickedAt || item.confirmedAt)}{inlineReason ? ` · ${inlineReason}` : ""}</small>
    </div>
    <PubStatusBadge status={item.status} reason={item.reason} detail={item.detail} />
    {item.lookupEnded && item.status === "unknown" ? <span className="ga-resolve">
      <button type="button" className="ga-icon-act is-ok" title="平台已发出（标记成功）" aria-label="标记为已发出" disabled={busy} onClick={() => void run(`ok-${item.id}`, "resolve-publication", { id: item.id, outcome: "public" }, "已标记为成功。")}><Check size={15} strokeWidth={2.6} /></button>
      <button type="button" className="ga-icon-act is-bad" title="平台未发出（标记失败以便重发）" aria-label="标记为未发出" disabled={busy} onClick={() => void run(`no-${item.id}`, "resolve-publication", { id: item.id, outcome: "failed" }, "已标记为未发出。")}><X size={15} strokeWidth={2.6} /></button>
    </span> : <span />}
    <span className="ga-plan-end">
      {item.url && <button type="button" className="ga-icon-act" title="打开已发文章" aria-label="打开已发文章" disabled={busy} onClick={() => void run(`o-${item.id}`, "open-link", { id: item.id })}><ExternalLink size={15} /></button>}
      {verifyAccountId && <button type="button" className="ga-icon-act" title="打开平台作品后台核实" aria-label="打开平台作品后台核实" disabled={busy} onClick={() => void run(`works-${verifyAccountId}`, "account-login", { id: verifyAccountId, target: "works" }, `已打开「${item.accountLabel || channelName(state, item.platform)}」作品管理后台，核实完直接关掉窗口即可。`)}><Eye size={15} /></button>}
      {item.status === "public" && verifyAccountId && <button type="button" className="ga-icon-act" title="已在平台删掉旧稿，重新发布" aria-label="已在平台删掉旧稿，重新发布" disabled={busy} onClick={() => { if (window.confirm(`确认你已经在${channelName(state, item.platform)}后台把旧的那篇《${item.title}》删掉了？\n\n确认后将为你重新发布一篇新的。`)) void run(`repub-${item.id}`, "republish-after-delete", { id: item.id }, "已开始重新发布新的一篇！"); }}><RotateCcw size={15} /></button>}
      {item.status === "scheduled" ? <>
        <button type="button" className="ga-icon-act is-now" title="立即发布" aria-label="立即发布" disabled={busy} onClick={() => { if (window.confirm(`不等原定排期，现在立即将《${item.title}》公开发布出去？`)) void run(`pubnow-${item.id}`, "publish-scheduled-now", { id: item.id }, "已转为立即发布，马上发出！"); }}><Send size={14} /></button>
        <button type="button" className="ga-icon-act" title="取消排期" aria-label="取消排期" disabled={busy} onClick={() => void run(`c-${item.id}`, "cancel-scheduled", { id: item.id }, "这一篇不发了。")}><X size={15} /></button>
      </> : item.status === "failed" ? (
        <button type="button" className="ga-icon-act is-now" title="重新发布" aria-label="重新发布" disabled={busy} onClick={() => void run(`retry-${item.id}`, "retry-failed-publish", { id: item.id }, "已开始重新发布这一篇！")}><RotateCcw size={15} /></button>
      ) : null}
    </span>
  </li>;
}

function GeoPublishTab({ state, run, busy, open }: { state: GeoState; run: Run; busy: boolean; open: Open }) {
  const [filter, setFilter] = useState<"all" | "scheduled" | "public" | "attention">("all");
  const scheduledRows = state.publications.filter((item) => item.status === "scheduled" || item.status === "queued" || item.status === "running");
  const publicRows = state.publications.filter((item) => item.status === "public" || item.status === "reviewing");
  const attentionRows = state.publications.filter((item) => item.status === "failed" || item.status === "unknown");
  const rows = [...state.publications].reverse().filter((item) => {
    if (filter === "scheduled") return item.status === "scheduled" || item.status === "queued" || item.status === "running";
    if (filter === "public") return item.status === "public" || item.status === "reviewing";
    if (filter === "attention") return item.status === "failed" || item.status === "unknown";
    return true;
  });
  const plan = state.plan;
  const planReady = plan?.status === "ready";
  const planWriting = plan?.status === "writing";
  const readyAccounts = publishingAccounts(state);

  return <section className="ga-tab" aria-label="批量确认发布">
    <header className="ga-tab-head">
      <div>
        <h2>批量确认发布与状态追踪</h2>
        <p className="ga-muted">集中确认待发队列、取消不需要的篇目，或核对平台审核结果。</p>
      </div>
      <div className="ga-actions">
        {state.pausedToday && scheduledRows.length > 0 && <button type="button" className="ga-btn sm" disabled={busy} onClick={() => void run("resume", "resume-schedule", {}, "好的，接着发。")}>继续今日发布</button>}
        <button type="button" className="ga-btn sm is-quiet" onClick={() => open({ kind: "paste" })}><Plus size={14} />粘贴文章发布</button>
        <button type="button" className="ga-btn sm is-ghost" onClick={() => open({ kind: "inquiry" })}>录入客户询盘</button>
      </div>
    </header>

    <div className="ga-pub-kpis" role="group" aria-label="发布状态筛选">
      {([
        ["all", "全部记录", state.publications.length],
        ["scheduled", "待发队列", scheduledRows.length],
        ["public", "已发出 / 审核中", publicRows.length],
        ["attention", "失败 / 待处理", attentionRows.length],
      ] as const).map(([key, label, count]) => (
        <button key={key} type="button" className={`ga-pub-kpi${filter === key ? " is-active" : ""}`} aria-pressed={filter === key} onClick={() => setFilter(key)}>
          <span>{label}</span>
          <strong>{count}</strong>
        </button>
      ))}
    </div>

    <div className="ga-pub-rule">
      <span>自动发布时段 08:00–22:00 · 单账号上限 {state.usage.publishLimit} 篇/天 · 获客分工：发「头条」喂豆包 · 发「知乎」喂 DeepSeek · 发「百家/搜狐」喂千问 · 点「复制公众号排版」发公众号喂元宝（默认不挂 AI 声明）</span>
      <span>当前可用发布账号：{readyAccounts.length} 个</span>
    </div>

    <LiveTaskProgressCard state={state} run={run} />

    {(planReady || planWriting) && plan && <section className="ga-card">
      <div className="ga-row-head">
        <h3>{planReady ? `待确认本周计划（${plan.items.length} 篇）` : `正在生成本周计划（${state.progress?.done ?? plan.items.length}/${plan.total}）`}</h3>
        {planReady && <div className="ga-actions">
          <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => { if (window.confirm("放弃这一批？写好的文章仍保留在文章库里。")) void run("discard", "discard-plan", {}, "这一批放弃了。"); }}>放弃这一批</button>
          <button type="button" className="ga-btn sm" disabled={busy || !plan.items.length} onClick={() => { if (window.confirm(`确认后，剩余这 ${plan.items.length} 篇会在接下来几天按计划公开发到你的账号上，软件开着的时候才会发。\n\n发出后要删除，得到平台上自己删。`)) void run("confirm-plan", "confirm-plan", {}, "好的，按计划发。"); }}>全部按排期自动发</button>
        </div>}
      </div>
      {plan.message && <p className="ga-note">{plan.message}</p>}
      <ul className="ga-plan">{plan.items.map((item) => <PlanItemRow key={item.id} item={item} state={state} ready={Boolean(planReady)} confirmed={false} busy={busy} run={run} open={open} />)}</ul>
    </section>}

    <section className="ga-card">
      <div className="ga-row-head">
        <h3>{filter === "all" ? `发布记录（${rows.length}）` : `筛选结果（${rows.length}）`}</h3>
        {filter !== "all" && <button type="button" className="ga-link" onClick={() => setFilter("all")}>查看全部记录</button>}
      </div>
      {rows.length ? <ul className="ga-records">{rows.slice(0, 60).map((item) => <PublicationRow key={item.id} item={item} state={state} busy={busy} run={run} />)}</ul>
        : filter === "all" && state.articles.length > 0 ? <div className="ga-pub-empty">
          <p className="ga-muted">还没有发布记录，可以从下面已写好的文章里选一篇直接选账号发送，或一键排期本周内容。</p>
          <ul className="ga-artlist">{state.articles.slice(0, 6).map((article) => (
            <li key={article.id}>
              <button type="button" onClick={() => open({ kind: "article", id: article.id })}>
                <b>{article.title}</b>
                <small>{article.question ? `回答：${article.question}` : "自备文章"} · {article.body.length} 字 · 点此选账号发布</small>
              </button>
            </li>
          ))}</ul>
          <div className="ga-actions">
            <button type="button" className="ga-btn sm" disabled={busy || !readyAccounts.length} onClick={() => void run("plan", "plan-week", { autoSuggestIfEmpty: true, autoExpandQuestions: true }, "开始生成本周文章了。")}>一键排期本周文章（{state.usage.weekSize} 篇）</button>
            <button type="button" className="ga-btn sm is-quiet" onClick={() => open({ kind: "paste" })}>粘贴自有文章发布</button>
          </div>
        </div>
        : <div className="ga-pub-empty">
          <p className="ga-muted">{filter === "all" ? "当前还没有待发或已发记录。先批量生成本周文章或粘贴一篇自有文章，即可在这里集中确认发布。" : "当前筛选条件下暂无发布记录。"}</p>
          <div className="ga-actions">
            {filter !== "all" && state.publications.length > 0 && <button type="button" className="ga-btn sm is-quiet" onClick={() => setFilter("all")}>查看全部 {state.publications.length} 条记录</button>}
            <button type="button" className="ga-btn sm" disabled={busy || !readyAccounts.length} onClick={() => void run("plan", "plan-week", { autoSuggestIfEmpty: true, autoExpandQuestions: true }, "开始生成本周文章了。")}>批量生成本周文章</button>
            <button type="button" className="ga-btn sm is-quiet" onClick={() => open({ kind: "paste" })}>粘贴自有文章</button>
          </div>
        </div>}
    </section>
  </section>;
}
