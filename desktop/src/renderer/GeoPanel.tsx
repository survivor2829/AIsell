import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, ArrowRight, Award, Ban, BarChart3, Bookmark, Bot, Briefcase, Building2, Check, CheckCircle2, ChevronLeft, ChevronRight, Clock, Copy, ExternalLink, Eye, FileText, FolderOpen, Globe, Image as ImageIcon, Layers, LayoutDashboard, Link2, Loader2, MapPin, Pencil, PhoneCall, Plus, QrCode, Radar, RefreshCw, RotateCcw, RotateCw, Send, Sparkles, Star, Trash2, Users, X, ZoomIn } from "lucide-react";
import type { GeoAccount, GeoAlignPhotoItem, GeoArticle, GeoBrand, GeoCoverMode, GeoIdeaAlignPlan, GeoMediaAsset, GeoMediaSlot, GeoPlanItem, GeoPublication, GeoResult, GeoState, GeoTopicVaultEntry } from "./geo-types";
import { GeoReport } from "./GeoReport";
import { GeoTrackPanel } from "./GeoTrackPanel";
import "./GeoPanel.css";

// GEO in the Apple-like layout the user chose (2026-11-26): one thing per screen on the first visit, then one home
// page — four rings for the four assistants, three numbers, the one thing to do today, and the customers' questions.
type Sheet = { kind: "plan" } | { kind: "article"; id: string; initialPlatform?: string } | { kind: "paste" } | { kind: "paste-answer"; questionId?: string } | { kind: "question"; id: string } | { kind: "answer"; id: string; engine: string } | { kind: "accounts" } | { kind: "company" } | { kind: "records" };
type GeoTab = "overview" | "accounts" | "check" | "articles" | "publish";
type Look = { id?: string; short: string; label: string; color: string; gradient?: string };
type Run = (key: string, action: string, payload?: Record<string, unknown>, success?: string) => Promise<GeoResult | undefined>;
type Open = (sheet: Sheet) => void;
type Action = { label: string; onClick: () => void };
type Task = { title: string; desc: string; tone?: "live" | "warn"; progress?: number; primary?: Action; secondary?: Action };

const ENGINE_LOOK: Record<string, Look> = {
  doubao: { id: "doubao", short: "豆", label: "豆包", color: "#f0531c", gradient: "linear-gradient(145deg, #ff965c, #f0531c)" },
  qianwen: { id: "qianwen", short: "千", label: "千问", color: "#5b38ed", gradient: "linear-gradient(145deg, #9378ff, #5b38ed)" },
  deepseek: { id: "deepseek", short: "D", label: "DeepSeek", color: "#1c60e8", gradient: "linear-gradient(145deg, #559bff, #1c60e8)" },
  yuanbao: { id: "yuanbao", short: "元", label: "元宝", color: "#059669", gradient: "linear-gradient(145deg, #2cd49e, #059669)" }
};
const PLATFORM_LOOK: Record<string, Look> = {
  toutiao: { id: "toutiao", short: "头", label: "头条", color: "#d81b23", gradient: "linear-gradient(145deg, #ff5a5a, #d81b23)" },
  baijiahao: { id: "baijiahao", short: "百", label: "百家号", color: "#1c54ee", gradient: "linear-gradient(145deg, #4f8cff, #1c54ee)" },
  sohu: { id: "sohu", short: "搜", label: "搜狐号", color: "#dd7800", gradient: "linear-gradient(145deg, #ffb930, #dd7800)" },
  zhihu: { id: "zhihu", short: "知", label: "知乎", color: "#0d5ef2", gradient: "linear-gradient(145deg, #3393ff, #0d5ef2)" },
  wechat_mp: { id: "wechat_mp", short: "公", label: "公众号", color: "#06ab51", gradient: "linear-gradient(145deg, #29d873, #06ab51)" },
  web: { id: "web", short: "网", label: "网页", color: "#64748b", gradient: "linear-gradient(145deg, #94a3b8, #475569)" }
};
const GREY: Look = { id: "web", short: "·", label: "其他", color: "#a1a1a6", gradient: "linear-gradient(145deg, #c7c7cc, #8e8e93)" };

function brandGlyph(id?: string): ReactNode {
  switch (id) {
    case "doubao":
      return <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="7" /><path d="M9.5 10.5h.01M14.5 10.5h.01" /><path d="M9.5 14.2c1.2 1.3 3.8 1.3 5 0" /></svg>;
    case "qianwen":
      return <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3l2.6 5.6L20 11l-5.4 2.4L12 19l-2.6-5.6L4 11l5.4-2.4L12 3z" /></svg>;
    case "deepseek":
      return <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 13c2.5-4 7-6 12-4 2.5 1 4 2.5 4 4s-1.5 3-4 4c-5 2-9.5 0-12-4z" /><circle cx="15" cy="12" r="1.2" fill="currentColor" /></svg>;
    case "yuanbao":
      return <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 10c2-3 12-3 14 0" /><path d="M4 12c0 3.5 3.6 6 8 6s8-2.5 8-6" /><path d="M9.5 10.5a2.5 2.5 0 0 1 5 0" /></svg>;
    case "toutiao":
      return <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="5" width="16" height="14" rx="2.5" /><path d="M8 9.5h8M8 13h5M8 16h3" /></svg>;
    case "baijiahao":
      return <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="9" cy="9" r="2" /><circle cx="15" cy="9" r="2" /><path d="M7.5 15.5a4.5 4.5 0 0 1 9 0v1.5h-9z" /></svg>;
    case "sohu":
      return <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 7l4 3h6l4-3v6c0 4-3.1 6.5-7 6.5S5 17 5 13V7z" /></svg>;
    case "zhihu":
      return <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 6h14v10h-6l-4 3v-3H5z" /></svg>;
    case "wechat_mp":
      return <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 11a6.5 5.5 0 0 1 13 0c0 3-2.9 5.5-6.5 5.5-.8 0-1.6-.1-2.3-.3L5 17.5l.8-2.6A5.2 5.2 0 0 1 4 11z" /><path d="M16.5 9.5a5 4 0 0 1 3.5 4c0 1.3-.6 2.5-1.6 3.3l.6 1.9-2.2-1a5.8 5.8 0 0 1-1.3.2" /></svg>;
    default:
      return null;
  }
}
const STATUS_TEXT: Record<GeoPublication["status"], string> = { scheduled: "待按点发", queued: "正在发布…", running: "正在发布…", public: "已发布", reviewing: "已发布", failed: "未发成功", unknown: "待核对", cancelled: "已取消" };
const GROUPS = ["本地", "场景", "价格", "选购", "售后", "大词"];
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
const channelName = (state: GeoState, id: string) => state.channels.find((item) => item.id === id)?.name || (id === "wechat_mp" ? "微信公众号" : id);
const engineName = (state: GeoState, id = "doubao") => state.engines.find((item) => item.id === id)?.name || id;
const accountsOf = (state: GeoState, platform: string) => state.accounts.accounts.filter((account) => account.platform === platform);
const publishingAccounts = (state: GeoState) => state.accounts.accounts.filter((account) => account.status === "active" && state.channels.some((item) => item.id === account.platform && item.available));
// One round asks a limited number in all, shared by the assistants signed in.
const roundSize = (state: GeoState) => Math.max(1, Math.floor(state.usage.askLimit / Math.max(1, state.engines.filter((engine) => engine.available && accountsOf(state, engine.id).some((account) => account.status === "active")).length)));
const aiReady = (state: GeoState) => state.engines.some((engine) => engine.available && accountsOf(state, engine.id).some((account) => account.status === "active"));
function resolveVerifyAccountId(state: GeoState, item: { accountId: string; platform: string }): string {
  const list = state.accounts.accounts;
  return list.find((a) => a.id === item.accountId)?.id
    || list.find((a) => a.platform === item.platform && a.status === "active")?.id
    || list.find((a) => a.platform === item.platform)?.id
    || "";
}
function PubStatusBadge({ status, reason, detail }: { status: GeoPublication["status"]; reason?: string; detail?: string }) {
  const isPublished = status === "public" || status === "reviewing";
  const label = isPublished ? "已发布" : STATUS_TEXT[status];
  const tip = isPublished ? "已发布" : [label, detail || reason].filter(Boolean).join(" · ");
  const icon = isPublished ? <CheckCircle2 size={18} strokeWidth={2.5} />
    : status === "failed" ? <AlertCircle size={18} strokeWidth={2.4} />
      : status === "running" || status === "queued" ? <Loader2 size={18} className="ga-spin" strokeWidth={2.5} />
        : status === "cancelled" ? <Ban size={17} strokeWidth={2.3} />
          : <Clock size={18} strokeWidth={2.4} />;
  return <span className={`ga-status-badge is-${isPublished ? "public" : status}`} title={tip} aria-label={label}>{icon}<span>{label}</span></span>;
}
const sortedQuestions = (state: GeoState) => [...state.questions].sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group));
const brandNames = (brand: GeoBrand) => [brand.name, ...brand.aliases].filter(Boolean);
const brandForm = (brand: GeoBrand) => ({ name: brand.name, services: brand.services, regions: brand.regions.join("、"), cases: brand.cases, aliases: brand.aliases.join("、"), restrictions: brand.restrictions, voice: brand.voice || "", hotline: brand.hotline || "", officialChannel: brand.officialChannel || "" });

function Mark({ look, dim, title, size = "lg" }: { look: Look; dim?: boolean; title?: string; size?: "md" | "lg" }) {
  const glyph = brandGlyph(look.id);
  const style = { "--c": look.color, "--g": look.gradient || look.color } as CSSProperties;
  return <span className={`ga-mark is-${size}${dim ? " is-dim" : ""}`} style={style} title={title || look.label} aria-hidden={title ? undefined : true}>{glyph || look.short}</span>;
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

const ALL_TARGET_PLATFORMS = [
  { id: "toutiao", name: "今日头条", limit: 28, auto: true },
  { id: "baijiahao", name: "百家号", limit: 30, auto: true },
  { id: "sohu", name: "搜狐号", limit: 36, auto: true },
  { id: "zhihu", name: "知乎", limit: 40, auto: true },
  { id: "wechat_mp", name: "微信公众号", limit: 32, auto: false }
] as const;

function platformLabelOf(platformId?: string): string {
  const hit = ALL_TARGET_PLATFORMS.find((p) => p.id === platformId);
  return hit ? hit.name : (platformId || "");
}

function platformLimitOf(platformId?: string): number {
  const hit = ALL_TARGET_PLATFORMS.find((p) => p.id === platformId);
  return hit ? hit.limit : 0;
}

function countBrandMentions(text: string, brand: GeoBrand): number {
  const names = [brand.name, ...brand.aliases].map((n) => n.trim()).filter((n) => n.length >= 2);
  if (!names.length || !text) return 0;
  const pattern = new RegExp(names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi");
  return (text.match(pattern) || []).length;
}

type MediaBrowserItem = GeoAlignPhotoItem & { subFolder?: string; curated?: boolean };
type MediaBrowserData = {
  total: number;
  photoTotal?: number;
  curatedCount?: number;
  offset: number;
  limit: number;
  folders: { name: string; count: number }[];
  items: MediaBrowserItem[];
};

function MediaLibraryBar({ state, run, busy, onCuratedChange }: { state: GeoState; run: Run; busy: boolean; onCuratedChange?: (curatedIds: string[]) => void }) {
  const [manageOpen, setManageOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [activeFolder, setActiveFolder] = useState("");
  const [filterMode, setFilterMode] = useState<"all" | "photo" | "curated">("all");
  const [pageOffset, setPageOffset] = useState(0);
  const [browserData, setBrowserData] = useState<MediaBrowserData>({ total: 0, photoTotal: 0, curatedCount: 0, offset: 0, limit: 48, folders: [], items: [] });
  const [loadingPage, setLoadingPage] = useState(false);
  const [lightbox, setLightbox] = useState<MediaBrowserItem | null>(null);
  const [hdPreviews, setHdPreviews] = useState<Record<string, { dataUrl: string; width: number; height: number }>>({});
  const PAGE_SIZE = 48;
  const media = state.media;
  const sources = media?.sources || [];
  const primaryFolder = sources.find((s) => s.kind === "folder") || null;
  const cleanFolderName = primaryFolder ? primaryFolder.label.replace(/^网盘\s*·\s*/u, "") : "";
  const total = media?.visionTotalCount ?? (media?.assets || []).filter((a) => (a.kind === "photo" || a.kind === "video_frame") && !a.detached).length;
  const curatedIds = media?.curatedIds || [];
  const curatedSet = new Set(curatedIds);
  const curatedCount = curatedIds.length || media?.curatedCount || 0;

  useEffect(() => {
    if (!lightbox || !window.xiaoxiGeo || hdPreviews[lightbox.id]) return;
    let alive = true;
    const id = lightbox.id;
    void window.xiaoxiGeo.invoke("get-asset-previews", { assetIds: [id] }).then((res) => {
      if (!alive || !res?.ok) return;
      const previews = (res.result as { previews?: Record<string, { dataUrl: string; width: number; height: number }> } | undefined)?.previews;
      const hit = previews?.[id];
      if (hit?.dataUrl) {
        setHdPreviews((prev) => ({ ...prev, [id]: hit }));
      }
    }).catch(() => {});
    return () => { alive = false; };
  }, [lightbox?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setLightbox(null); return; }
      const list = browserData.items;
      const idx = list.findIndex((it) => it.id === lightbox.id);
      if (idx < 0) return;
      if (e.key === "ArrowLeft" && idx > 0) setLightbox(list[idx - 1]);
      if (e.key === "ArrowRight" && idx < list.length - 1) setLightbox(list[idx + 1]);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightbox, browserData.items]);

  useEffect(() => {
    const timer = window.setTimeout(() => { setDebouncedQuery(query); setPageOffset(0); }, 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!manageOpen || !window.xiaoxiGeo) return;
    let alive = true;
    setLoadingPage(true);
    void window.xiaoxiGeo.invoke("list-media-assets", {
      query: debouncedQuery,
      folder: activeFolder,
      kind: filterMode === "photo" ? "photo" : "all",
      curatedOnly: filterMode === "curated",
      offset: pageOffset,
      limit: PAGE_SIZE
    }).then((res) => {
      if (!alive || !res?.ok) return;
      const data = res.result as MediaBrowserData | undefined;
      if (data && Array.isArray(data.items)) setBrowserData(data);
    }).finally(() => { if (alive) setLoadingPage(false); });
    return () => { alive = false; };
  }, [manageOpen, debouncedQuery, activeFolder, filterMode, pageOffset, total]);

  const toggleCurated = (assetId: string) => {
    if (!window.xiaoxiGeo) return;
    const prevIds = [...curatedIds];
    const wasOn = curatedSet.has(assetId);
    const nextIds = wasOn ? prevIds.filter((id) => id !== assetId) : [...prevIds, assetId];
    onCuratedChange?.(nextIds);
    setBrowserData((prev) => {
      const nextCount = nextIds.length;
      if (filterMode === "curated" && wasOn) {
        return { ...prev, total: Math.max(0, prev.total - 1), curatedCount: nextCount, items: prev.items.filter((it) => it.id !== assetId) };
      }
      return { ...prev, curatedCount: nextCount, items: prev.items.map((it) => (it.id === assetId ? { ...it, curated: !wasOn } : it)) };
    });
    setLightbox((prev) => (prev && prev.id === assetId ? { ...prev, curated: !wasOn } : prev));
    void window.xiaoxiGeo.invoke("set-curated-media", { op: "toggle", assetIds: [assetId] }).then((res) => {
      const serverIds = (res?.result as { curatedIds?: string[] } | undefined)?.curatedIds;
      if (res?.ok && Array.isArray(serverIds)) {
        onCuratedChange?.(serverIds);
      } else {
        onCuratedChange?.(prevIds);
      }
    }).catch(() => { onCuratedChange?.(prevIds); });
  };

  const clearCurated = () => {
    if (!window.xiaoxiGeo || curatedCount === 0) return;
    if (curatedCount >= 5 && !window.confirm(`确定清空已精选的 ${curatedCount} 张图？`)) return;
    const prevIds = [...curatedIds];
    onCuratedChange?.([]);
    setBrowserData((prev) => ({
      ...prev,
      curatedCount: 0,
      ...(filterMode === "curated" ? { total: 0, items: [] } : { items: prev.items.map((it) => ({ ...it, curated: false })) })
    }));
    setLightbox((prev) => (prev ? { ...prev, curated: false } : prev));
    void window.xiaoxiGeo.invoke("set-curated-media", { op: "clear" }).then((res) => {
      const serverIds = (res?.result as { curatedIds?: string[] } | undefined)?.curatedIds;
      if (res?.ok && Array.isArray(serverIds)) onCuratedChange?.(serverIds);
      else onCuratedChange?.(prevIds);
    }).catch(() => { onCuratedChange?.(prevIds); });
  };

  const removeCuratedBatch = (ids: string[]) => {
    if (!window.xiaoxiGeo || !ids.length) return;
    const dropSet = new Set(ids);
    const prevIds = [...curatedIds];
    const nextIds = prevIds.filter((id) => !dropSet.has(id));
    onCuratedChange?.(nextIds);
    setBrowserData((prev) => ({
      ...prev,
      curatedCount: nextIds.length,
      ...(filterMode === "curated"
        ? { total: Math.max(0, prev.total - ids.length), items: prev.items.filter((it) => !dropSet.has(it.id)) }
        : { items: prev.items.map((it) => (dropSet.has(it.id) ? { ...it, curated: false } : it)) })
    }));
    setLightbox((prev) => (prev && dropSet.has(prev.id) ? { ...prev, curated: false } : prev));
    void window.xiaoxiGeo.invoke("set-curated-media", { op: "remove", assetIds: ids }).then((res) => {
      const serverIds = (res?.result as { curatedIds?: string[] } | undefined)?.curatedIds;
      if (res?.ok && Array.isArray(serverIds)) onCuratedChange?.(serverIds);
      else onCuratedChange?.(prevIds);
    }).catch(() => { onCuratedChange?.(prevIds); });
  };

  const rotateItem = (assetId: string, deltaDeg: number) => {
    void run(`rot-${assetId}-${deltaDeg}`, "rotate-media-asset", { assetId, deltaDeg }, deltaDeg < 0 ? "已左转 90°。" : "已右转 90°。").then((res) => {
      const updated = res?.result as GeoAlignPhotoItem | undefined;
      if (!res?.ok || !updated?.id) return;
      setBrowserData((prev) => ({ ...prev, items: prev.items.map((it) => (it.id === updated.id ? { ...it, ...updated } : it)) }));
      setLightbox((prev) => (prev && prev.id === updated.id ? { ...prev, ...updated } : prev));
      setHdPreviews((prev) => {
        if (!prev[updated.id]) return prev;
        const copy = { ...prev };
        delete copy[updated.id];
        return copy;
      });
    });
  };
  const deleteItem = (assetId: string, label: string) => {
    if (!window.confirm(`确定从配图库删掉「${label || "这张图"}」？\n\n不会删除你电脑或网盘里的原文件，以后写文章也不再自动配它。`)) return;
    void run(`del-${assetId}`, "delete-media-asset", { assetId }, "已删掉，以后不再使用。").then((res) => {
      if (!res?.ok) return;
      if (curatedSet.has(assetId)) onCuratedChange?.(curatedIds.filter((id) => id !== assetId));
      setBrowserData((prev) => ({ ...prev, total: Math.max(0, prev.total - 1), curatedCount: curatedSet.has(assetId) ? Math.max(0, (prev.curatedCount ?? curatedCount) - 1) : prev.curatedCount, items: prev.items.filter((it) => it.id !== assetId) }));
      if (lightbox?.id === assetId) setLightbox(null);
    });
  };

  const curPage = Math.floor(pageOffset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(browserData.total / PAGE_SIZE));
  const awkwardCuratedIds = filterMode === "curated"
    ? browserData.items.filter((it) => it.humanDemeanor === "awkward_freeze").map((it) => it.id)
    : [];
  const lbIdx = lightbox ? browserData.items.findIndex((it) => it.id === lightbox.id) : -1;
  const lbHd = lightbox ? hdPreviews[lightbox.id] : undefined;

  return <div className="ga-media-bar">
    <div className="ga-media-top">
      <div className="ga-media-stat-row">
        <span className="ga-media-big-pill">
          <FolderOpen size={15} />
          <strong>{cleanFolderName ? `配图文件夹：${cleanFolderName}` : "还没选配图文件夹"}</strong>
        </span>
        {total > 0 && <button
          type="button"
          className={`ga-curated-pill${curatedCount > 0 ? " is-on" : ""}`}
          title="点此直达精选类目，集中查看或一键取消不要的精选图"
          onClick={() => { setManageOpen(true); setFilterMode("curated"); setPageOffset(0); }}
        >
          {curatedCount > 0 ? <><Star size={13} />精选类目（{curatedCount} 张）· 点此管理</> : "未挑精选图 · 点此去挑"}
        </button>}
      </div>
      <div className="ga-actions">
        <button type="button" className="ga-btn sm is-quiet" disabled={busy} title="切换成只使用你新选的文件夹" onClick={() => void run("choose-media", "choose-media-folder", {}, "已切换配图文件夹，现在只从这里挑图。")}><FolderOpen size={14} /><strong>{cleanFolderName ? "换文件夹" : "选配图文件夹"}</strong></button>
        <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => void run("import-files", "import-media-files", {}, "照片已加入。")}><Plus size={14} /><strong>传照片</strong></button>
        {total > 0 && <button type="button" className={`ga-btn sm ${curatedCount > 0 && !manageOpen ? "" : "is-quiet"}`} onClick={() => { setManageOpen((v) => !v); setPageOffset(0); }}><ImageIcon size={14} /><strong>{manageOpen ? "收起" : `挑精选图（${total}）`}</strong></button>}
        {primaryFolder && <button type="button" className="ga-icon" aria-label="刷新文件夹" disabled={busy} title="重新扫描这个文件夹里新放进去的素材" onClick={() => void run("refresh-media", "refresh-media-folder", {}, "已刷新最新照片和视频画面。")}><RefreshCw size={15} /></button>}
      </div>
    </div>
    {manageOpen && <div className="ga-lib-manager">
      <div className="ga-row-head" style={{ gap: 10 }}>
        <div className="ga-choice-list">
          <button type="button" className={`ga-choice-pill${filterMode === "curated" ? " is-on" : ""}`} style={{ padding: "4px 11px", fontSize: 14.5 }} onClick={() => { setFilterMode("curated"); setPageOffset(0); }}><Star size={12} />精选类目（{curatedCount}）</button>
          <button type="button" className={`ga-choice-pill${filterMode === "photo" ? " is-on" : ""}`} style={{ padding: "4px 11px", fontSize: 14.5 }} onClick={() => { setFilterMode("photo"); setPageOffset(0); }}>只看实拍{typeof browserData.photoTotal === "number" ? `（${browserData.photoTotal}）` : ""}</button>
          <button type="button" className={`ga-choice-pill${filterMode === "all" ? " is-on" : ""}`} style={{ padding: "4px 11px", fontSize: 14.5 }} onClick={() => { setFilterMode("all"); setPageOffset(0); }}>全部（{total}）</button>
        </div>
        <div className="ga-actions" style={{ gap: 8 }}>
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜文件夹或画面" style={{ width: 190, padding: "5px 10px", fontSize: 14.5 }} />
          {curatedCount > 0 && <button type="button" className="ga-btn sm is-quiet" onClick={clearCurated}>清空全部精选</button>}
        </div>
      </div>
      {awkwardCuratedIds.length > 0 && <div className="ga-curated-warn-bar">
        <span><AlertCircle size={14} />当前精选里有 <b>{awkwardCuratedIds.length}</b> 张疑似闭眼/表情欠佳的图，建议移出以免影响宣传效果。</span>
        <button type="button" className="ga-btn sm is-now" onClick={() => removeCuratedBatch(awkwardCuratedIds)}>一键移出这 {awkwardCuratedIds.length} 张</button>
      </div>}
      {browserData.folders.length > 1 && <div className="ga-choice-list">
        <button type="button" className={`ga-choice-pill${activeFolder === "" ? " is-on" : ""}`} style={{ padding: "4px 10px", fontSize: 14 }} onClick={() => { setActiveFolder(""); setPageOffset(0); }}>全部</button>
        {browserData.folders.map((f) => (
          <button key={f.name} type="button" className={`ga-choice-pill${activeFolder === f.name ? " is-on" : ""}`} style={{ padding: "4px 10px", fontSize: 14 }} onClick={() => { setActiveFolder(f.name); setPageOffset(0); }}>{f.name}（{f.count}）</button>
        ))}
      </div>}
      <small className="ga-muted" style={{ fontSize: 14 }}>提示：点图片可直接放大看高清原图（支持 ← → 键盘翻看），点「加入精选 / 移出精选」按钮勾选。</small>
      {loadingPage ? <p className="ga-muted">正在加载照片…</p> : browserData.items.length === 0 ? <p className="ga-muted" style={{ padding: "16px 0", textAlign: "center" }}>{filterMode === "curated" ? "精选类目目前是空的，点「只看实拍」或「全部」去挑选喜欢的图。" : "当前筛选下没有素材。"}</p> : <div className="ga-align-photo-grid">
        {browserData.items.map((a) => {
          const isCurated = curatedSet.has(a.id) || Boolean(a.curated);
          const isAwkward = a.humanDemeanor === "awkward_freeze";
          return <div key={a.id} className={`ga-align-photo${isCurated ? " is-on" : ""}`}>
            <div className="ga-align-stage" title="点击放大查看高清原图" onClick={() => setLightbox(a)}>
              {a.previewDataUrl && <img src={a.previewDataUrl} alt={a.visionSummary || a.label} decoding="async" style={a.rotation ? { transform: `rotate(${a.rotation}deg)` } : undefined} />}
              <button
                type="button"
                className={`ga-pick-badge${isCurated ? " is-on" : ""}`}
                title={isCurated ? "点击取消精选" : "点击加入精选"}
                onClick={(e) => { e.stopPropagation(); toggleCurated(a.id); }}
              >{isCurated ? <><Check size={12} />已精选</> : <><Star size={11} />精选</>}</button>
              <span className="ga-align-zoom-hint"><ZoomIn size={11} />放大</span>
              <span className="ga-align-subtag">{a.subFolder || "素材"}{a.kind === "video_frame" ? " · 截帧" : ""}</span>
              {isAwkward && <span className="ga-media-warn-tag" title="AI 审图检测到人物可能闭眼或表情欠佳">疑似闭眼</span>}
              <button type="button" className="ga-align-del" disabled={busy} title="从素材库删掉" onClick={(e) => { e.stopPropagation(); deleteItem(a.id, a.visionSummary || a.label); }}><Trash2 size={12} /></button>
            </div>
            <div className="ga-align-cap" title={a.visionSummary || a.label}>{a.visionSummary || a.label}</div>
            <div className="ga-align-actions">
              <button type="button" className={isCurated ? "is-curated-btn" : ""} onClick={() => toggleCurated(a.id)}>{isCurated ? <><X size={12} />移出精选</> : <><Star size={12} />加入精选</>}</button>
              <button type="button" disabled={busy} onClick={() => rotateItem(a.id, -90)}><RotateCcw size={12} />左转</button>
              <button type="button" disabled={busy} onClick={() => rotateItem(a.id, 90)}><RotateCw size={12} />右转</button>
            </div>
          </div>;
        })}
      </div>}
      {browserData.total > PAGE_SIZE && <div className="ga-row-head" style={{ justifyContent: "center", gap: 12, paddingTop: 6 }}>
        <button type="button" className="ga-btn sm is-quiet" disabled={pageOffset === 0 || loadingPage} onClick={() => setPageOffset(Math.max(0, pageOffset - PAGE_SIZE))}>上一页</button>
        <span className="ga-muted" style={{ fontSize: 14.5 }}>第 {curPage} / {totalPages} 页</span>
        <button type="button" className="ga-btn sm is-quiet" disabled={pageOffset + PAGE_SIZE >= browserData.total || loadingPage} onClick={() => setPageOffset(pageOffset + PAGE_SIZE)}>下一页</button>
      </div>}
    </div>}
    {lightbox && createPortal(<div className="ga-portal">
      <div className="ga-lightbox-backdrop" onClick={() => setLightbox(null)}>
        <div className="ga-lightbox-card" role="dialog" aria-modal="true" aria-label="查看大图" onClick={(e) => e.stopPropagation()}>
          <div className="ga-row-head">
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
              {lbIdx >= 0 && <span className="ga-muted" style={{ fontSize: 14.5, fontWeight: 800 }}>{lbIdx + 1} / {browserData.items.length}</span>}
              <b>{lightbox.visionSummary || lightbox.label}（{lbHd?.width || lightbox.width}×{lbHd?.height || lightbox.height}）</b>
              {lightbox.humanDemeanor === "awkward_freeze" && <span className="ga-media-warn-pill">AI 提示：疑似闭眼/表情欠佳</span>}
            </div>
            <button type="button" className="ga-icon" aria-label="关闭大图" onClick={() => setLightbox(null)}><X size={18} /></button>
          </div>
          <div className="ga-lightbox-stage">
            <button type="button" className="ga-lightbox-nav is-prev" aria-label="上一张" disabled={lbIdx <= 0} onClick={() => { if (lbIdx > 0) setLightbox(browserData.items[lbIdx - 1]); }}><ChevronLeft size={22} /></button>
            <img src={lbHd?.dataUrl || lightbox.previewDataUrl} alt={lightbox.visionSummary || lightbox.label} style={lightbox.rotation && !lbHd ? { transform: `rotate(${lightbox.rotation}deg)` } : undefined} />
            <button type="button" className="ga-lightbox-nav is-next" aria-label="下一张" disabled={lbIdx < 0 || lbIdx >= browserData.items.length - 1} onClick={() => { if (lbIdx >= 0 && lbIdx < browserData.items.length - 1) setLightbox(browserData.items[lbIdx + 1]); }}><ChevronRight size={22} /></button>
          </div>
          <div className="ga-row-head" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <small className="ga-muted">键盘 ← / → 切换上一张/下一张，Esc 关闭</small>
            <div className="ga-actions" style={{ gap: 8 }}>
              <button type="button" className={`ga-btn sm ${curatedSet.has(lightbox.id) ? "is-now" : ""}`} onClick={() => toggleCurated(lightbox.id)}>
                {curatedSet.has(lightbox.id) ? <><X size={14} />取消精选</> : <><Star size={14} />加入精选</>}
              </button>
              <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => rotateItem(lightbox.id, -90)}><RotateCcw size={14} />左转 90°</button>
              <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => rotateItem(lightbox.id, 90)}><RotateCw size={14} />右转 90°</button>
              <button type="button" className="ga-btn sm is-quiet" style={{ color: "#b91c1c" }} disabled={busy} onClick={() => deleteItem(lightbox.id, lightbox.visionSummary || lightbox.label)}><Trash2 size={14} />从素材库删掉</button>
            </div>
          </div>
        </div>
      </div>
    </div>, document.body)}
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

  const updateCuratedIds = (nextIds: string[]) => {
    setState((prev) => (prev?.media ? { ...prev, media: { ...prev.media, curatedIds: nextIds, curatedCount: nextIds.length } } : prev));
  };

  if (!state) return <div className="ga">{error ? <p className="ga-error" role="alert">{error}</p> : <p className="ga-muted">正在打开…</p>}</div>;
  const onboarding = step ?? needed;
  const busy = Boolean(pending) || Boolean(state.busy);
  return <div className="ga">
    {error && <div className="ga-error" role="alert"><span>{error}</span><button type="button" aria-label="关闭提示" onClick={() => setError("")}><X size={16} /></button></div>}
    {onboarding
      ? <Onboarding state={state} step={onboarding} reach={needed ?? 3} go={setStep} run={run} busy={busy} connect={connect} onSkip={() => { setSkipped(true); setStep(null); }} onOpenAccounts={() => { setSkipped(true); setStep(null); setActiveTab("accounts"); }} />
      : <GeoWorkbench state={state} activeTab={activeTab} setActiveTab={setActiveTab} run={run} busy={busy} open={setSheet} connect={connect} onCuratedChange={updateCuratedIds} />}
    {sheet && createPortal(<div className="ga-portal"><SheetView key={JSON.stringify(sheet)} sheet={sheet} state={state} run={run} busy={busy} open={setSheet} close={() => setSheet(null)} connect={connect} error={error} clearError={() => setError("")} /></div>, document.body)}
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
      <label className="ga-field"><span>公司名</span><input value={form.name} placeholder="例如：XX智能装备 / XX门窗工程" onChange={set("name")} /></label>
      <label className="ga-field"><span>卖什么，有什么特点</span><textarea rows={3} value={form.services} placeholder="例如：主营产品或核心服务、交付特色、可上门或实地考察范围" onChange={set("services")} /></label>
      <label className="ga-field"><span>在哪做生意</span><input value={form.regions} placeholder="例如：成都、重庆" onChange={set("regions")} /></label>
      <details className="ga-more"><summary>更多（选填，写得越具体文章越有用）</summary>
        <label className="ga-field"><span>真实案例</span><textarea rows={3} value={form.cases} placeholder="例如：给某园区/客户交付过具体项目。没有就空着，AI 不会编。" onChange={set("cases")} /></label>
        <label className="ga-field"><span>公司的其他叫法</span><input value={form.aliases} placeholder="用顿号分开，用来认出 AI 有没有提到你" onChange={set("aliases")} /></label>
        <label className="ga-field"><span>文章里不能说的</span><textarea rows={2} value={form.restrictions} onChange={set("restrictions")} /></label>
        <label className="ga-field"><span>老板原话与公众号素材（可选）</span><textarea rows={4} value={form.voice} placeholder="粘贴你公众号文章、朋友圈或平时跟客户怎么说的原话，专家会学你的说话方式，并只引用里面写到的事实" onChange={set("voice")} /></label>
        <label className="ga-field"><span>官方咨询电话 / 400热线（选填）</span><input value={form.hotline} placeholder="例如：400-800-1000（仅附在微信公众号专稿文末，头条/百家/知乎等公域自动隐藏防限流）" onChange={set("hotline")} /></label>
        <label className="ga-field"><span>全网同名公众号 / 官网（选填）</span><input value={form.officialChannel} placeholder="例如：同名公众号「XX科技」· www.example.com（统一检索入口，方便客户与 AI 找到你）" onChange={set("officialChannel")} /></label>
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
  if (!state.stats.asked) return "先看看 AI 现在推荐谁。";
  if (!state.stats.mentioned) return "AI 还没提到你，别着急。";
  return `最近 7 天，查的 ${state.stats.asked} 项里有 ${state.stats.mentioned} 项提到你。`;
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
  const out: { at: string; kind: "pub" | "ai" | "plan" | "warn"; text: string }[] = [];
  for (const item of state.publications) {
    if ((item.status === "public" || item.status === "reviewing") && item.finishedAt) out.push({ at: item.finishedAt, kind: "pub", text: `《${item.title}》→ ${channelName(state, item.platform)}` });
    else if (item.status === "unknown" && item.finishedAt) out.push({ at: item.finishedAt, kind: "warn", text: `《${item.title}》待核对 · ${channelName(state, item.platform)}` });
  }
  const seen = new Set<string>();
  for (const row of [...state.visibilityRuns].reverse()) {
    const engine = row.engine || "doubao";
    if (row.status !== "completed" || !row.mentioned || seen.has(engine)) continue;
    seen.add(engine);
    out.push({ at: row.finishedAt, kind: "ai", text: `${engineName(state, engine)}${row.rank === "top" ? " #1" : " 提及"}：${row.question}` });
  }
  if (state.plan?.confirmedAt) out.push({ at: state.plan.confirmedAt, kind: "plan", text: `排期确认 ${state.plan.items.length} 篇` });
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
  const events = recentEvents(state);
  const sources = state.stats.sources.slice(0, 3).map((item) => item.name).join("、");
  const publishedTotal = state.publications.filter((item) => item.status === "public" || item.status === "reviewing").length;
  const scheduledTotal = state.publications.filter((item) => item.status === "scheduled" || item.status === "queued" || item.status === "running").length;
  return <>
    <header className="ga-head">
      <div><h1>{headline(state)}</h1></div>
    </header>
    <div className="ga-hero">
      <section className="ga-card ga-ringcard" aria-label="四家 AI 提到你的比例">
        <Rings state={state} size={188} />
        <ul className="ga-legend">{state.engines.map((engine) => {
          const row = state.stats.engines.find((item) => item.id === engine.id);
          return <li key={engine.id} className={engine.available ? "" : "is-off"}><Mark look={ENGINE_LOOK[engine.id] || GREY} dim={!engine.available} size="md" /><span>{engine.name}</span>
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
          <section className="ga-card ga-stat"><div className="ga-stat-head"><i className="ga-stat-icon is-brand"><Radar size={21} strokeWidth={2.4} /></i><span className="ga-stat-label">AI 提及</span></div><strong>{state.track.known ? state.track.mentioned : state.stats.mentioned}<small>项</small></strong><em>{state.track.known ? `题库 ${state.track.known} 项${state.track.top ? ` · #1 ${state.track.top}` : ""}` : state.stats.asked ? `近 7 天 ${state.stats.asked} 项` : "待检测"}</em></section>
          <section className="ga-card ga-stat"><div className="ga-stat-head"><i className="ga-stat-icon is-info"><Link2 size={21} strokeWidth={2.4} /></i><span className="ga-stat-label">文章引用</span></div><strong>{state.stats.cited}<small>篇</small></strong><em>{state.stats.suspected ? `待核对 ${state.stats.suspected} 篇` : sources || "发文后统计"}</em></section>
          <button type="button" className="ga-card ga-stat ga-stat-btn" onClick={() => onTab("publish")}><div className="ga-stat-head"><i className="ga-stat-icon is-ok"><Send size={20} strokeWidth={2.4} /></i><span className="ga-stat-label">已发公开</span></div><strong>{publishedTotal}<small>篇</small></strong><em>{scheduledTotal ? `排期中 ${scheduledTotal} 篇` : `共写 ${state.articles.length} 篇`}</em></button>
        </div>
      </div>
    </div>
    <div className="ga-two">
      <section className="ga-card"><h3>AI 提到你的比例</h3><Trend trend={state.stats.trend} />{state.stats.trendPairs > 0 && <p className="ga-muted">只比较每周都有结果的同一批 {state.stats.trendPairs} 项（一个问题问一家 AI 算一项）。</p>}</section>
      <section className="ga-card"><h3>最近动态</h3>{events.length ? <ul className="ga-recent">{events.map((item, index) => <li key={index}><span className="ga-recent-icon">{item.kind === "pub" ? <Send size={15} strokeWidth={2.3} /> : item.kind === "ai" ? <Sparkles size={15} strokeWidth={2.3} /> : item.kind === "warn" ? <AlertCircle size={15} strokeWidth={2.3} /> : <Clock size={15} strokeWidth={2.3} />}</span><span>{dayName(item.at)}</span><p>{item.text}</p></li>)}</ul> : <p className="ga-empty">完成检测或发布后自动汇总。</p>}</section>
    </div>
    <section className="ga-card">
      <div className="ga-card-head"><h3>客户问的问题（{state.questions.length}）</h3><span className="ga-dotlegend"><Dots state={{ ...state, engines: state.engines.slice(0, 1) }} ranks={["top"]} />排第 1 <Dots state={{ ...state, engines: state.engines.slice(0, 1) }} ranks={["mention"]} />提到你 · 每个点是一家 AI</span></div>
      {state.questions.length > 0 && <div className="ga-qrows">{sortedQuestions(state).map((question) => {
        const count = state.articles.filter((article) => article.questionId === question.id).length;
        return <button key={question.id} type="button" className="ga-qrow" onClick={() => open({ kind: "question", id: question.id })}>
          <Tag group={question.group} /><span className="ga-qtext">{question.text}</span><Dots state={state} ranks={state.stats.questions[question.id]} /><span className="ga-qcount">{count ? `${count} 篇` : ""}</span><ChevronRight size={18} aria-hidden="true" />
        </button>;
      })}</div>}
      <AddQuestion run={run} busy={busy} />
    </section>
  </>;
}

/* ---------- sheets ---------- */
function SheetFrame({ title, close, children, footer, wide, error, clearError }: { title: string; close: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean; error?: string; clearError?: () => void }) {
  return <div className="ga-layer">
    <div className="ga-backdrop" onClick={close} />
    <div className={`ga-sheet${wide ? " is-wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
      <header><h2>{title}</h2><button type="button" className="ga-icon" aria-label="关闭" onClick={close}><X size={18} /></button></header>
      <div className="ga-sheet-body">
        {error && <div className="ga-error ga-sheet-error" role="alert"><span>{error}</span>{clearError && <button type="button" aria-label="关闭提示" onClick={clearError}><X size={16} /></button>}</div>}
        {children}
      </div>
      {footer && <footer>{footer}</footer>}
    </div>
  </div>;
}
function SheetView(props: { sheet: Sheet; state: GeoState; run: Run; busy: boolean; open: Open; close: () => void; connect: (platform: string) => Promise<void>; error?: string; clearError?: () => void }) {
  const { sheet } = props;
  if (sheet.kind === "plan") return <PlanSheet {...props} />;
  if (sheet.kind === "article") return <ArticleSheet {...props} id={sheet.id} initialPlatform={sheet.initialPlatform} />;
  if (sheet.kind === "paste") return <PasteSheet {...props} />;
  if (sheet.kind === "paste-answer") return <PasteAnswerSheet {...props} initialQuestionId={sheet.questionId} />;
  if (sheet.kind === "answer") return <AnswerSheet {...props} id={sheet.id} engine={sheet.engine} />;
  if (sheet.kind === "question") return <QuestionSheet {...props} id={sheet.id} />;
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
      const lockedPlat = state.articles.find((a) => a.id === item.articleId)?.targetPlatform || "";
      const rowAccounts = lockedPlat ? accounts.filter((account) => account.platform === lockedPlat) : accounts;
      const alreadyDispatched = Boolean(item.status && !["failed", "cancelled"].includes(item.status));
      const value = `${item.platform}|${item.accountId}`, listed = rowAccounts.some((account) => `${account.platform}|${account.id}` === value);
      return <li key={item.id}>
        <span className="ga-plan-day">{dayName(item.due)}<small>{timeOf(item.due)}</small></span>
        <button type="button" className="ga-plan-title" onClick={() => open({ kind: "article", id: item.articleId })}><b>{item.title}</b><small>{item.question ? `回答：${item.question}` : "自己的文章"}</small></button>
        {ready && !alreadyDispatched ? <select aria-label="发到哪个账号" value={value} disabled={busy} onChange={(event) => { const [platform, accountId] = event.target.value.split("|"); void run(`acc-${item.id}`, "set-plan-item", { id: item.id, platform, accountId }); }}>
          {!listed && <option value={value}>{channelName(state, item.platform) || "还没选"} · {item.accountLabel || "账号没登录"}</option>}
          {rowAccounts.map((account) => <option key={account.id} value={`${account.platform}|${account.id}`}>{channelName(state, account.platform)} · {account.label}</option>)}
        </select> : <span className="ga-plan-where"><Mark look={PLATFORM_LOOK[item.platform] || GREY} />{channelName(state, item.platform)} · {item.accountLabel}</span>}
        {ready && (alreadyDispatched ? <span className="ga-plan-end"><span className={`ga-pill is-${item.status}`}>{item.status ? STATUS_TEXT[item.status] : "已提交"}</span></span> : <span className="ga-plan-end">
          <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => { if (window.confirm(`现在立即将《${item.title}》公开发布到所选账号？\n\n（其余文章仍保留在列表中，可稍后按排期发布）`)) void run(`now-${item.id}`, "publish-plan-item-now", { id: item.id, platform: item.platform, accountId: item.accountId }, "已开始立即发布这一篇！"); }}>立即发布</button>
          <button type="button" className="ga-icon" aria-label={`不要这一篇：${item.title}`} disabled={busy} onClick={() => void run(`rm-${item.id}`, "set-plan-item", { id: item.id, remove: true })}><Trash2 size={15} /></button>
        </span>)}
        {confirmed && <span className="ga-plan-end"><span className={`ga-pill is-${item.status || "none"}`}>{item.status ? STATUS_TEXT[item.status] : "未发布"}</span>
          {item.status === "scheduled" && item.publicationId && <>
            <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => { if (window.confirm(`不等原定排期，现在立即将《${item.title}》公开发布出去？`)) void run(`pubnow-${item.publicationId}`, "publish-scheduled-now", { id: item.publicationId }, "已转为立即发布，马上发出！"); }}>立即发布</button>
            <button type="button" className="ga-link" disabled={busy} onClick={() => void run(`cx-${item.id}`, "cancel-scheduled", { id: item.publicationId }, "这一篇不发了。")}>取消</button>
          </>}
          {item.status === "failed" && item.publicationId && <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => void run(`retry-${item.publicationId}`, "retry-failed-publish", { id: item.publicationId }, "已开始重新发布这一篇！")}>重新发布</button>}</span>}
      </li>;
    })}</ol>
  </SheetFrame>;
}
function ArticleSheet({ id, initialPlatform, state, run, busy, open, close, error, clearError }: { id: string; initialPlatform?: string; state: GeoState; run: Run; busy: boolean; open: Open; close: () => void; error?: string; clearError?: () => void }) {
  const article = state.articles.find((item) => item.id === id);
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const [title, setTitle] = useState(article?.title || "");
  const [body, setBody] = useState(article?.body || "");
  const [slots, setSlots] = useState<GeoMediaSlot[]>(article?.mediaSlots || []);
  const [coverMode, setCoverMode] = useState<GeoCoverMode>(article?.coverMode || "auto");
  const [sceneHint, setSceneHint] = useState("");
  const [targets, setTargets] = useState<Set<string>>(new Set());
  const [fullPreviews, setFullPreviews] = useState<Record<string, { dataUrl: string; width: number; height: number }>>({});
  const [editingTodo, setEditingTodo] = useState<string | null>(null);
  const [todoDraft, setTodoDraft] = useState("");
  const [rewriteMenuIdx, setRewriteMenuIdx] = useState<number | null>(null);
  const [pickerMode, setPickerMode] = useState<"all" | "photo" | "curated">("all");
  const [pickerQuery, setPickerQuery] = useState("");
  const [pickerDebouncedQuery, setPickerDebouncedQuery] = useState("");
  const [pickerOffset, setPickerOffset] = useState(0);
  const [pickerData, setPickerData] = useState<MediaBrowserData>({ total: 0, photoTotal: 0, curatedCount: 0, offset: 0, limit: 24, folders: [], items: [] });
  const [pickerLoaded, setPickerLoaded] = useState(false);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [extraAssets, setExtraAssets] = useState<Record<string, GeoMediaAsset>>({});
  const [editLightbox, setEditLightbox] = useState<{ id: string; label: string; previewDataUrl: string; width: number; height: number; rotation?: number; humanDemeanor?: string; kind?: string; fromPicker?: boolean } | null>(null);
  const PICKER_PAGE_SIZE = 24;
  const lockedPlatform = article?.targetPlatform || "";
  const lockedPlatformName = lockedPlatform ? platformLabelOf(lockedPlatform) : "";
  const titleSafeLimit = lockedPlatform ? platformLimitOf(lockedPlatform) : 0;
  const targetPlatHint = lockedPlatform || initialPlatform || article?.recommendedPlatform || "";

  useEffect(() => {
    if (!article) return;
    setTitle(article.title);
    setBody(article.body);
    setSlots(article.mediaSlots || []);
    setCoverMode(article.coverMode || "auto");
  }, [article?.id, article?.revision]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!article || !targetPlatHint) return;
    const sentOrQueued = new Set(
      state.publications
        .filter((p) => p.articleId === article.id && ["public", "queued", "running", "reviewing", "scheduled"].includes(p.status))
        .map((p) => `${p.platform}|${p.accountId}`)
    );
    const preferred = publishingAccounts(state).find((a) => a.platform === targetPlatHint && !sentOrQueued.has(`${a.platform}|${a.id}`));
    if (preferred) {
      setTargets(new Set([`${preferred.platform}|${preferred.id}`]));
    }
  }, [article?.id, targetPlatHint]); // eslint-disable-line react-hooks/exhaustive-deps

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

  useEffect(() => {
    const timer = window.setTimeout(() => { setPickerDebouncedQuery(pickerQuery); setPickerOffset(0); }, 200);
    return () => window.clearTimeout(timer);
  }, [pickerQuery]);

  useEffect(() => {
    const api = window.xiaoxiGeo;
    if (mode !== "edit" || !api) return;
    let alive = true;
    setPickerLoading(true);
    void api.invoke("list-media-assets", {
      query: pickerDebouncedQuery,
      kind: pickerMode === "photo" ? "photo" : "all",
      curatedOnly: pickerMode === "curated",
      offset: pickerOffset,
      limit: PICKER_PAGE_SIZE
    }).then((res) => {
      if (!alive || !res?.ok) return;
      const data = res.result as MediaBrowserData | undefined;
      if (data && Array.isArray(data.items)) {
        setPickerData(data);
        setPickerLoaded(true);
      }
    }).finally(() => { if (alive) setPickerLoading(false); });
    return () => { alive = false; };
  }, [mode, pickerDebouncedQuery, pickerMode, pickerOffset, state.media?.curatedIds?.length]);

  useEffect(() => {
    const api = window.xiaoxiGeo;
    if (!editLightbox || !api || fullPreviews[editLightbox.id]) return;
    let alive = true;
    const targetId = editLightbox.id;
    void api.invoke("get-asset-previews", { assetIds: [targetId] }).then((res) => {
      if (!alive || !res?.ok) return;
      const previews = (res.result?.previews || (res.state as { result?: { previews?: Record<string, { dataUrl: string; width: number; height: number }> } } | undefined)?.result?.previews) as Record<string, { dataUrl: string; width: number; height: number }> | undefined;
      const hit = previews?.[targetId];
      if (hit?.dataUrl) setFullPreviews((prev) => ({ ...prev, [targetId]: hit }));
    }).catch(() => {});
    return () => { alive = false; };
  }, [editLightbox?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!editLightbox) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setEditLightbox(null); return; }
      if (!editLightbox.fromPicker) return;
      const list = pickerLoaded ? pickerData.items : (state.media?.assets || []).filter((a) => (a.kind === "photo" || a.kind === "video_frame") && !a.detached).slice(0, 24);
      const idx = list.findIndex((it) => it.id === editLightbox.id);
      if (idx < 0) return;
      const toLb = (it: MediaBrowserItem | GeoMediaAsset) => ({
        id: it.id, label: it.visionSummary || it.label, previewDataUrl: it.previewDataUrl,
        width: it.width, height: it.height, rotation: it.rotation, humanDemeanor: it.humanDemeanor, kind: it.kind, fromPicker: true
      });
      if (e.key === "ArrowLeft" && idx > 0) setEditLightbox(toLb(list[idx - 1]));
      if (e.key === "ArrowRight" && idx < list.length - 1) setEditLightbox(toLb(list[idx + 1]));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editLightbox, pickerLoaded, pickerData.items, state.media?.assets]);

  if (!article) return <SheetFrame title="文章" close={close}><p className="ga-muted">这篇文章已经删了。</p></SheetFrame>;

  const assetsById = new Map<string, GeoMediaAsset>([
    ...Object.entries(extraAssets),
    ...(state.media?.assets || []).map((a) => [a.id, a] as [string, GeoMediaAsset])
  ]);
  const slotsEqual = JSON.stringify(slots) === JSON.stringify(article.mediaSlots || []);
  const changed = title !== article.title || body !== article.body || !slotsEqual || coverMode !== (article.coverMode || "auto");
  const publications = state.publications.filter((item) => item.articleId === id);
  const accounts = publishingAccounts(state);
  const toggle = (value: string) => { const next = new Set(targets); if (next.has(value)) next.delete(value); else next.add(value); setTargets(next); };

  const validSlotAssets = slots.map((s) => ({ slot: s, asset: assetsById.get(s.assetId), full: fullPreviews[s.assetId] })).filter((x) => x.full?.dataUrl || x.asset?.previewDataUrl);
  const coverThumbs = (() => {
    const photoOnly = validSlotAssets.filter((x) => x.slot.kind === "library" || x.slot.kind === "ai");
    const source = photoOnly.length > 0 ? photoOnly : validSlotAssets;
    const urls = [...new Set(source.map((x) => x.full?.dataUrl || x.asset!.previewDataUrl))];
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

  const simpleHashIdx = (key: string, mod: number) => {
    let h = 2166136261;
    for (let i = 0; i < key.length; i++) {
      h ^= key.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return mod > 0 ? (h >>> 0) % mod : 0;
  };
  const scoreTextToSection = (slotText: string, secText: string) => {
    const runs = String(slotText || "").match(/[\u4e00-\u9fa5]{2,}/g) || [];
    const seen = new Set<string>();
    const stop = new Set(["怎么", "如何", "什么", "可以", "这个", "那个", "自己", "一个", "没有", "就是", "现场"]);
    let score = 0;
    for (const run of runs) {
      for (let i = 0; i <= run.length - 2; i++) {
        const bg = run.slice(i, i + 2);
        if (stop.has(bg) || seen.has(bg)) continue;
        seen.add(bg);
        if (secText.includes(bg)) score += 1;
      }
    }
    return score;
  };

  const addAssetSlot = (asset: GeoMediaAsset) => {
    if (slots.some((s) => s.assetId === asset.id)) {
      setSlots(slots.filter((s) => s.assetId !== asset.id));
      return;
    }
    if (slots.length >= 8) return;
    const hasHero = slots.some((s) => s.role === "hero");
    const kind: GeoMediaSlot["kind"] = asset.kind === "chart" ? "chart" : asset.kind === "table_card" ? "table_card" : asset.kind === "ai" ? "ai" : "library";
    const secs = article.sections || [];
    let afterSection = 0;
    if (hasHero && secs.length > 0) {
      const tableSec = article.table ? (secs.length >= 3 ? 1 : 0) : -1;
      const occupancy = Array.from({ length: secs.length }, (_, i) => (i === tableSec ? 1 : 0));
      for (const s of slots) {
        if (s.role === "hero") continue;
        const idx = Math.max(0, Math.min(secs.length - 1, Number(s.afterSection) || 0));
        occupancy[idx] += 1;
      }
      const assetText = [asset.visionSummary, asset.label, ...(asset.tags || [])].filter(Boolean).join(" ");
      const scores = secs.map((sec) => scoreTextToSection(assetText, `${sec.heading || ""} ${(sec.paragraphs || []).join(" ")}`));
      const bestScore = Math.max(0, ...scores);
      const minOcc = Math.min(...occupancy);
      if (bestScore > 0) {
        const bestSec = scores.indexOf(bestScore);
        if (occupancy[bestSec] === minOcc || occupancy[bestSec] === 0) {
          afterSection = bestSec;
        } else {
          const cand = Array.from({ length: secs.length }, (_, i) => i)
            .sort((a, b) => occupancy[a] - occupancy[b] || scores[b] - scores[a]);
          afterSection = cand[0];
        }
      } else {
        const tied = occupancy.map((c, i) => (c === minOcc ? i : -1)).filter((i) => i >= 0);
        afterSection = tied[simpleHashIdx(asset.id, tied.length)];
      }
    }
    if (!slots.some((s) => s.assetId === asset.id)) {
      setExtraAssets((prev) => ({ ...prev, [asset.id]: asset }));
    }
    setSlots([...slots, {
      slotId: `slot_${Date.now().toString(36)}`,
      role: hasHero ? "inline" : "hero",
      afterSection,
      kind,
      assetId: asset.id,
      caption: ""
    }]);
  };

  const toMediaAsset = (item: MediaBrowserItem | GeoMediaAsset): GeoMediaAsset => ({
    id: item.id,
    kind: (item.kind === "video_frame" ? "video_frame" : "photo"),
    label: item.label || "",
    visionSummary: item.visionSummary || "",
    tags: "tags" in item && Array.isArray(item.tags) ? item.tags : [],
    width: item.width || 0,
    height: item.height || 0,
    rotation: item.rotation || 0,
    userTopicUpload: Boolean(item.userTopicUpload),
    usableForArticle: item.usableForArticle,
    humanDemeanor: item.humanDemeanor,
    curated: item.curated,
    previewDataUrl: item.previewDataUrl || "",
    createdAt: "createdAt" in item && item.createdAt ? item.createdAt : ""
  });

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
        <img src={imgSrc} alt={isChart ? (slot.caption || asset?.label || "图表") : ""} style={nativeCapStyle} />
      </div>
      {isChart && (slot.caption || asset?.label) && <figcaption className="ga-rich-cap">
        <span>{slot.caption || asset?.label}</span>
        <span className={`ga-src-badge is-${slot.kind}`}>{SOURCE_BADGE[slot.kind]}</span>
      </figcaption>}
    </figure>;
  };

  const sections = article.sections && article.sections.length > 0 ? article.sections : [];
  const heroSlots = slots.filter((s) => s.role === "hero");
  const inlineSlots = slots.filter((s) => s.role !== "hero" && !(article.table && s.kind === "table_card"));
  const libraryPool = (state.media?.assets || []).filter((a) => (a.kind === "photo" || a.kind === "video_frame") && !a.detached);
  const realPhotoCount = slots.filter((s) => s.kind === "library" || s.kind === "ai").length;
  const chartSlotCount = slots.filter((s) => s.kind === "chart" || s.kind === "table_card").length;
  const brandMentions = countBrandMentions(body, state.brand);

  const applyTodoFill = (token: string, value: string) => {
    const clean = value.trim();
    if (!clean) { setEditingTodo(null); return; }
    const replaceIn = (s?: string) => {
      if (!s || !s.includes(token)) return s;
      return s
        .split(token)
        .join(clean)
        .replace(/为准([\u4e00-\u9fa5]{2,})/g, "：$1");
    };
    const nextSections = sections.map((sec) => ({
      heading: replaceIn(sec.heading) || "",
      paragraphs: (sec.paragraphs || []).map((p) => replaceIn(p) || ""),
      bullets: (sec.bullets || []).map((b) => replaceIn(b) || "")
    }));
    const nextTable = article.table ? {
      ...article.table,
      caption: replaceIn(article.table.caption),
      rows: article.table.rows.map((row) => row.map((cell) => replaceIn(cell) || ""))
    } : null;
    const nextFaq = (article.faq || []).map((f) => ({
      q: replaceIn(f.q) || f.q,
      a: replaceIn(f.a) || f.a
    }));
    const nextSummary = replaceIn(article.summary);
    const nextBody = replaceIn(body) || body;
    void run("save-article", "save-article", {
      id,
      title,
      body: nextBody,
      sections: nextSections,
      summary: nextSummary,
      table: nextTable,
      chart: article.chart,
      charts: article.charts,
      faq: nextFaq,
      mediaSlots: slots,
      coverMode
    }, "已补填并保存，下次写同话题会自动带上。").then((res) => { if (res?.ok) { setEditingTodo(null); setTodoDraft(""); } });
  };

  const renderTextWithTodos = (text: string): ReactNode[] => {
    const parts = String(text || "").split(/(【待(?:填|确认)[^】]{0,24}】)/g);
    return parts.map((chunk, idx) => {
      if (/^【待(?:填|确认)[^】]{0,24}】$/.test(chunk)) {
        if (editingTodo === chunk) {
          return <span key={idx} className="ga-todo-inline">
            <input value={todoDraft} autoFocus placeholder="填好点确定" onChange={(e) => setTodoDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") applyTodoFill(chunk, todoDraft); if (e.key === "Escape") setEditingTodo(null); }} />
            <button type="button" className="ga-btn sm" disabled={busy} onClick={() => applyTodoFill(chunk, todoDraft)}>确定</button>
          </span>;
        }
        return <button key={idx} type="button" className="ga-todo-chip" title="点此补填真实内容" onClick={() => { setEditingTodo(chunk); setTodoDraft(""); }}>{chunk}</button>;
      }
      return <span key={idx}>{renderInlineBold(chunk)}</span>;
    });
  };

  return <SheetFrame wide title={lockedPlatformName ? `【${lockedPlatformName}专稿】预览与编辑` : "精美图文预览与编辑"} close={close} error={error} clearError={clearError} footer={<>
    <button type="button" className="ga-btn is-quiet" disabled={busy} onClick={() => { if (window.confirm(`删除《${article.title}》？`)) void run("remove-article", "remove-article", { id }, "删掉了。").then((result) => { if (result?.ok) close(); }); }}><Trash2 size={15} />删除</button>
    <button type="button" className={`ga-btn ${lockedPlatform === "wechat_mp" ? "" : "is-quiet"}`} disabled={busy || changed} onClick={() => void run("copy-wx", "copy-wechat-article", { id }, "已复制带排版图文！可直接打开微信公众号后台粘贴。") }><Copy size={15} />{lockedPlatform === "wechat_mp" ? "一键复制微信公众号排版" : "复制公众号排版"}</button>
    <button type="button" className="ga-btn" disabled={busy || !changed || !title.trim() || !body.trim()} onClick={saveChanges}>保存修改</button>
  </>}>
    <div className="ga-quality-strip" aria-label="GEO 双端质量诊断">
      <b>GEO 双端就绪度：</b>
      {lockedPlatformName && <span className="ga-plat-badge">【{lockedPlatformName}专稿】</span>}
      {titleSafeLimit > 0 && <span className={title.length > titleSafeLimit ? "is-warn" : ""}>标题 {title.length}/{titleSafeLimit} 字{title.length > titleSafeLimit ? "（超长，请改短）" : " ✓"}</span>}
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
          {article.targetAudience && <span>写给：{article.targetAudience}</span>}
          {article.question && <span>回答：{article.question}</span>}
          <span>{heroSlots.length + inlineSlots.length} 处视觉图/表{article.table ? " · 含对比表" : ""}</span>
        </div>

        {article.summary && <div className="ga-rich-summary">
          <small>核心结论（AI 检索直引摘要）</small>
          <p>{renderTextWithTodos(article.summary)}</p>
        </div>}

        {heroSlots.map(renderSlotFigure)}

        {sections.length > 0 ? (() => {
          const tableSection = article.table ? (sections.length >= 3 ? 1 : 0) : -1;
          const occupancy = Array.from({ length: sections.length }, (_, i) => (i === tableSection ? 1 : 0));
          const bySec = sections.map(() => [] as GeoMediaSlot[]);
          const scored = inlineSlots.map((slot, origIdx) => {
            const asset = assetsById.get(slot.assetId);
            const text = [slot.caption, slot.takeaway, asset?.visionSummary, asset?.label, ...(asset?.tags || [])].filter(Boolean).join(" ");
            const scores = sections.map((sec) => scoreTextToSection(text, `${sec.heading || ""} ${(sec.paragraphs || []).join(" ")}`));
            return { slot, origIdx, scores, bestScore: Math.max(0, ...scores) };
          });
          for (const item of scored.filter((x) => x.bestScore > 0).sort((a, b) => b.bestScore - a.bestScore || a.origIdx - b.origIdx)) {
            const minOcc = Math.min(...occupancy);
            const bestSec = item.scores.indexOf(item.bestScore);
            let pick = bestSec;
            if (occupancy[bestSec] > minOcc && occupancy[bestSec] > 0) {
              pick = Array.from({ length: sections.length }, (_, i) => i)
                .sort((a, b) => occupancy[a] - occupancy[b] || item.scores[b] - item.scores[a])[0];
            }
            bySec[pick].push(item.slot);
            occupancy[pick] += 1;
          }
          scored.filter((x) => x.bestScore <= 0).forEach((item, idx) => {
            const minOcc = Math.min(...occupancy);
            const tied = occupancy.map((c, i) => (c === minOcc ? i : -1)).filter((i) => i >= 0);
            const pick = tied[simpleHashIdx(`${item.slot.assetId || item.slot.slotId}:${idx}`, tied.length)];
            bySec[pick].push(item.slot);
            occupancy[pick] += 1;
          });
          return sections.map((sec, idx) => {
            const paras = sec.paragraphs || [];
            const secSlots = bySec[idx] || [];
            const hasTableHere = Boolean(article.table && idx === tableSection);
            const shouldSplitMid = secSlots.length >= 1 && (secSlots.length + (hasTableHere ? 1 : 0)) >= 2 && paras.length >= 2;
            const midSlots = shouldSplitMid ? [secSlots[0]] : [];
            const endSlots = shouldSplitMid ? secSlots.slice(1) : secSlots;
            const midSplitIdx = paras.length >= 2 ? Math.max(0, Math.floor(paras.length / 2) - 1) : -1;
            return <div key={idx} style={{ display: "grid", gap: 10 }}>
              <div className="ga-rich-sec-head">
                {sec.heading ? <h4 className="ga-rich-h3">{sec.heading}</h4> : <span />}
                <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => setRewriteMenuIdx(rewriteMenuIdx === idx ? null : idx)}>改这段</button>
              </div>
              {rewriteMenuIdx === idx && <div className="ga-rewrite-bar">
                <span>让小睿重写这一段：</span>
                {([["colloquial", "更口语"], ["short", "更简短"], ["local", "加本地服务细节"]] as const).map(([rm, rl]) => (
                  <button key={rm} type="button" className="ga-choice-pill" disabled={busy} onClick={() => void run("rw-sec", "rewrite-article-section", { id, sectionIndex: idx, mode: rm }, `已把这一段改得${rl}。`).then((res) => { if (res?.ok) setRewriteMenuIdx(null); })}>{rl}</button>
                ))}
              </div>}
              {paras.map((p, pIdx) => <div key={pIdx} style={{ display: "grid", gap: 10 }}>
                <p className="ga-rich-p">{renderTextWithTodos(p)}</p>
                {midSlots.length > 0 && pIdx === midSplitIdx && midSlots.map(renderSlotFigure)}
              </div>)}
              {sec.bullets && sec.bullets.length > 0 && <ul className="ga-rich-bullets">{sec.bullets.map((b, bIdx) => <li key={bIdx}>{renderTextWithTodos(b)}</li>)}</ul>}
              {hasTableHere && article.table && <div className="ga-rich-table-wrap">
                <table className="ga-rich-table">
                  <thead><tr>{article.table.headers.map((h, hIdx) => <th key={hIdx}>{h}</th>)}</tr></thead>
                  <tbody>{article.table.rows.map((row, rIdx) => <tr key={rIdx}>{row.map((cell, cIdx) => <td key={cIdx}>{renderTextWithTodos(cell)}</td>)}</tr>)}</tbody>
                </table>
              </div>}
              {endSlots.map(renderSlotFigure)}
            </div>;
          });
        })() : body.split(/\n+/).filter(Boolean).map((line, lIdx) => <p key={lIdx} className="ga-rich-p">{renderTextWithTodos(line)}</p>)}

        {sections.length === 0 && article.table && <div className="ga-rich-table-wrap">
          <table className="ga-rich-table">
            <thead><tr>{article.table.headers.map((h, hIdx) => <th key={hIdx}>{h}</th>)}</tr></thead>
            <tbody>{article.table.rows.map((row, rIdx) => <tr key={rIdx}>{row.map((cell, cIdx) => <td key={cIdx}>{renderTextWithTodos(cell)}</td>)}</tr>)}</tbody>
          </table>
        </div>}

        {article.faq && article.faq.length > 0 && <>
          <h4 className="ga-rich-h3">常见问题</h4>
          <div className="ga-rich-faq">
            {article.faq.map((f, fIdx) => <div key={fIdx} className="ga-rich-faq-item"><b>问：{renderTextWithTodos(f.q)}</b><p>答：{renderTextWithTodos(f.a)}</p></div>)}
          </div>
        </>}
        {lockedPlatform === "wechat_mp" && (state.brand.hotline || state.brand.officialChannel) && (
          <section className="ga-wx-contact-card" aria-label="微信公众号官方咨询名片预览">
            <div className="ga-wx-contact-head">
              <b>官方咨询与业务对接</b>
              <span>仅公众号排版附带 · 公域自动隐藏防限流</span>
            </div>
            <p className="ga-wx-contact-brand">{state.brand.name}{state.brand.regions.length ? <small>（{state.brand.regions.slice(0, 3).join(" · ")}）</small> : null}</p>
            {state.brand.hotline && <p className="ga-wx-contact-line">全国咨询热线：<strong>{state.brand.hotline}</strong></p>}
            {state.brand.officialChannel && <p className="ga-wx-contact-line">官方检索入口：<strong>{state.brand.officialChannel}</strong></p>}
            <p className="ga-wx-contact-note">如需核对文中方案细节、费用测算或预约实地考察对接，可通过上方官方渠道联系。</p>
          </section>
        )}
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
          const thumbSrc = fullPreviews[slot.assetId]?.dataUrl || asset?.previewDataUrl;
          return <div key={slot.slotId} className="ga-slot-row">
            {thumbSrc ? <button
              type="button"
              className="ga-slot-thumb-btn"
              title="点击放大查看高清原图"
              onClick={() => setEditLightbox({
                id: slot.assetId,
                label: slot.caption || asset?.visionSummary || asset?.label || "配图",
                previewDataUrl: thumbSrc,
                width: fullPreviews[slot.assetId]?.width || asset?.width || 0,
                height: fullPreviews[slot.assetId]?.height || asset?.height || 0,
                rotation: asset?.rotation,
                humanDemeanor: asset?.humanDemeanor,
                kind: slot.kind,
                fromPicker: false
              })}
            >
              <img src={thumbSrc} alt={slot.caption} />
            </button> : <div style={{ width: 76, height: 52, background: "#eef0f4", borderRadius: 6 }} />}
            <div style={{ display: "grid", gap: 4 }}>
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                <span className={`ga-src-badge is-${slot.kind}`}>{SOURCE_BADGE[slot.kind]}</span>
                <small className="ga-muted">{slot.role === "hero" ? "首图 / 主封面" : `第 ${slot.afterSection + 1} 节后插图`}</small>
                {asset?.humanDemeanor === "awkward_freeze" && <span className="ga-media-warn-pill">疑似闭眼</span>}
              </div>
              <input value={slot.caption} placeholder="配图说明（选填）" onChange={(e) => setSlots(slots.map((s, sIdx) => (sIdx === idx ? { ...s, caption: e.target.value } : s)))} style={{ padding: "5px 9px", fontSize: 14.5 }} />
            </div>
            <div className="ga-actions">
              {slot.kind === "library" && <>
                <button type="button" className="ga-link" disabled={busy} title="逆时针旋转 90°" onClick={() => void run(`rot-l-${slot.assetId}`, "rotate-media-asset", { assetId: slot.assetId, deltaDeg: -90 }, "图片已左转 90°。")}>左转</button>
                <button type="button" className="ga-link" disabled={busy} title="顺时针旋转 90°" onClick={() => void run(`rot-r-${slot.assetId}`, "rotate-media-asset", { assetId: slot.assetId, deltaDeg: 90 }, "图片已右转 90°。")}>右转</button>
                <button type="button" className="ga-link" style={{ color: "#b91c1c" }} disabled={busy} title="从 GEO 素材库彻底删除并屏蔽此图" onClick={() => { if (window.confirm("从 GEO 素材库删掉这张图？（不会删你电脑或网盘里的原文件，以后写文章不再自动配它）")) void run(`del-lib-${slot.assetId}`, "delete-media-asset", { assetId: slot.assetId }, "已从素材库删掉。"); }}>删库图</button>
              </>}
              {slot.role !== "hero" && <button type="button" className="ga-link" onClick={() => promoteHero(idx)}>设为首图</button>}
              <button type="button" className="ga-icon" aria-label="移除这张配图" onClick={() => setSlots(slots.filter((_, sIdx) => sIdx !== idx))}><Trash2 size={14} /></button>
            </div>
          </div>;
        }) : <p className="ga-muted">当前还没有绑定配图，点击下方素材的「+ 选入本文」或生成 1 张 AI 场景补位图即可。</p>}

        {(libraryPool.length > 0 || pickerLoaded) && (() => {
          const curatedTotal = state.media?.curatedIds?.length ?? pickerData.curatedCount ?? 0;
          const totalLib = state.media?.visionTotalCount ?? libraryPool.length;
          const listItems: (MediaBrowserItem | GeoMediaAsset)[] = pickerLoaded ? pickerData.items : libraryPool.slice(0, 24);
          const curPage = Math.floor(pickerOffset / PICKER_PAGE_SIZE) + 1;
          const totalPages = Math.max(1, Math.ceil(pickerData.total / PICKER_PAGE_SIZE));
          const curatedSetForEdit = new Set(state.media?.curatedIds || []);
          return <>
            <div className="ga-row-head" style={{ gap: 8, flexWrap: "wrap", paddingTop: 4 }}>
              <div className="ga-choice-list">
                <button type="button" className={`ga-choice-pill${pickerMode === "curated" ? " is-on" : ""}`} style={{ padding: "3px 10px", fontSize: 14 }} onClick={() => { setPickerMode("curated"); setPickerOffset(0); }}><Star size={11} />精选（{curatedTotal}）</button>
                <button type="button" className={`ga-choice-pill${pickerMode === "photo" ? " is-on" : ""}`} style={{ padding: "3px 10px", fontSize: 14 }} onClick={() => { setPickerMode("photo"); setPickerOffset(0); }}>只看实拍{typeof pickerData.photoTotal === "number" && pickerLoaded ? `（${pickerData.photoTotal}）` : ""}</button>
                <button type="button" className={`ga-choice-pill${pickerMode === "all" ? " is-on" : ""}`} style={{ padding: "3px 10px", fontSize: 14 }} onClick={() => { setPickerMode("all"); setPickerOffset(0); }}>全部（{totalLib}）</button>
              </div>
              <input value={pickerQuery} onChange={(e) => setPickerQuery(e.target.value)} placeholder="搜画面或文件夹" style={{ width: 160, padding: "4px 9px", fontSize: 14.5 }} />
            </div>
            <small className="ga-muted">点图片可放大查看高清原图（看清是否闭眼），点「+ 选入本文 / ✓ 已选」按钮加入或移除（最多 8 张）。</small>
            {pickerLoading ? <p className="ga-muted">正在加载素材…</p> : listItems.length === 0 ? <p className="ga-muted" style={{ padding: "10px 0", textAlign: "center" }}>{pickerMode === "curated" ? "还没有精选图，可切到「只看实拍」或「全部」挑选。" : "当前筛选下没有素材。"}</p> : <div className="ga-media-thumbs">
              {listItems.map((asset) => {
                const picked = slots.some((s) => s.assetId === asset.id);
                const isCur = curatedSetForEdit.has(asset.id) || Boolean(asset.curated);
                const isAwkward = asset.humanDemeanor === "awkward_freeze";
                const desc = asset.visionSummary || asset.label;
                return <div key={asset.id} className={`ga-media-thumb${picked ? " is-picked" : ""}`}>
                  <div
                    className="ga-media-thumb-stage"
                    title="点击放大查看高清原图"
                    onClick={() => setEditLightbox({
                      id: asset.id, label: desc, previewDataUrl: asset.previewDataUrl,
                      width: asset.width, height: asset.height, rotation: asset.rotation,
                      humanDemeanor: asset.humanDemeanor, kind: asset.kind, fromPicker: true
                    })}
                  >
                    {asset.previewDataUrl && <img src={asset.previewDataUrl} alt={desc} style={asset.rotation ? { transform: `rotate(${asset.rotation}deg)` } : undefined} />}
                    {isCur && <em className="ga-media-cat is-curated" style={{ fontStyle: "normal" }}>★ 精选</em>}
                    {!isCur && "categoryLabel" in asset && asset.categoryLabel && <em className="ga-media-cat" style={{ fontStyle: "normal" }}>{asset.categoryLabel}</em>}
                    <span className="ga-media-thumb-zoom"><ZoomIn size={11} /></span>
                    {isAwkward && <span className="ga-media-warn-tag" title="AI 审图检测到人物可能闭眼或表情欠佳">疑似闭眼</span>}
                  </div>
                  <div className="ga-media-thumb-cap" title={desc}>{desc}</div>
                  <button
                    type="button"
                    className={`ga-media-thumb-pick${picked ? " is-picked" : ""}`}
                    disabled={!picked && slots.length >= 8}
                    onClick={() => addAssetSlot(toMediaAsset(asset))}
                  >
                    {picked ? <><Check size={12} />已选 · 移出</> : slots.length >= 8 ? "已满 8 张" : <><Plus size={12} />选入本文</>}
                  </button>
                </div>;
              })}
            </div>}
            {pickerLoaded && pickerData.total > PICKER_PAGE_SIZE && <div className="ga-row-head" style={{ justifyContent: "center", gap: 10, paddingTop: 4 }}>
              <button type="button" className="ga-btn sm is-quiet" disabled={pickerOffset === 0 || pickerLoading} onClick={() => setPickerOffset(Math.max(0, pickerOffset - PICKER_PAGE_SIZE))}>上一页</button>
              <span className="ga-muted" style={{ fontSize: 14.5 }}>第 {curPage} / {totalPages} 页</span>
              <button type="button" className="ga-btn sm is-quiet" disabled={pickerOffset + PICKER_PAGE_SIZE >= pickerData.total || pickerLoading} onClick={() => setPickerOffset(pickerOffset + PICKER_PAGE_SIZE)}>下一页</button>
            </div>}
          </>;
        })()}

        <div className="ga-ai-box">
          <input value={sceneHint} placeholder="缺少实拍图时，可填一句场景描述（如：现代化车间产线实景 / 商业门店交付现场）" onChange={(e) => setSceneHint(e.target.value)} />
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
      return <li key={item.id} title={item.status === "public" || item.status === "reviewing" ? "已发布" : (item.reason || STATUS_TEXT[item.status])}>
        <Mark look={PLATFORM_LOOK[item.platform] || GREY} />
        <span>{channelName(state, item.platform)} · {item.accountLabel}{item.status === "failed" && item.reason ? `（${item.reason}）` : ""}</span>
        <PubStatusBadge status={item.status} reason={item.reason} detail={item.detail} />
        <span className="ga-plan-end">
          <small>{item.status === "scheduled" ? `计划${when(item.dueAt)}` : when(item.finishedAt || item.confirmedAt)}</small>
          {item.url && <button type="button" className="ga-act-btn is-compact" title="打开已发文章" aria-label="打开已发文章" disabled={busy} onClick={() => void run(`o-${item.id}`, "open-link", { id: item.id })}><ExternalLink size={15} strokeWidth={2.3} />看文章</button>}
          {verifyAccountId && <button type="button" className="ga-act-btn is-compact" title="打开平台作品后台核实" aria-label="打开平台作品后台核实" disabled={busy} onClick={() => void run(`works-${verifyAccountId}`, "account-login", { id: verifyAccountId, target: "works" }, `已打开「${item.accountLabel || channelName(state, item.platform)}」作品管理后台，核实完直接关掉窗口即可。`)}><Eye size={15} strokeWidth={2.3} />核实</button>}
          {(item.status === "public" || item.status === "reviewing") && verifyAccountId && <button type="button" className="ga-act-btn is-compact" title="已在平台删掉旧稿，重新发布" aria-label="已在平台删掉旧稿，重新发布" disabled={busy} onClick={() => { if (window.confirm(`确认你已经在${channelName(state, item.platform)}后台把旧的那篇《${item.title}》删掉了？\n\n确认后将为你重新发布一篇新的。`)) void run(`repub-${item.id}`, "republish-after-delete", { id: item.id }, "已开始重新发布新的一篇！"); }}><RotateCcw size={15} strokeWidth={2.3} />重发</button>}
          {item.status === "failed" && <button type="button" className="ga-act-btn is-now is-compact" title="重新发布" aria-label="重新发布" disabled={busy} onClick={() => void run(`retry-${item.id}`, "retry-failed-publish", { id: item.id }, "已开始重新发布这一篇！")}><RotateCcw size={15} strokeWidth={2.3} />重发</button>}
        </span>
      </li>;
    })}</ul>}
    {lockedPlatform === "wechat_mp" ? <div className="ga-wechat-lock-box">
      <div>
        <b>【微信公众号专稿】</b>
        <p className="ga-muted">这篇已按公众号阅读节奏与排版打磨好，点右侧按钮一键复制，打开微信公众平台直接粘贴即可。</p>
        {!state.brand.hotline && !state.brand.officialChannel && (
          <p className="ga-muted" style={{ marginTop: 4 }}>想在公众号文末自动带上 400 热线和同名公众号入口？<button type="button" className="ga-link" style={{ marginLeft: 4 }} onClick={() => open({ kind: "company" })}>去填 400 电话 / 同名公号名片</button></p>
        )}
      </div>
      <button type="button" className="ga-btn" disabled={busy || changed} onClick={() => void run("copy-wx", "copy-wechat-article", { id }, "已复制带排版图文！可直接打开微信公众号后台粘贴。")}><Copy size={15} />{changed ? "先保存修改再复制" : "一键复制微信公众号排版"}</button>
    </div> : (() => {
      const visibleAccounts = lockedPlatform ? accounts.filter((a) => a.platform === lockedPlatform) : accounts;
      if (lockedPlatform && visibleAccounts.length === 0) {
        return <div className="ga-more" style={{ padding: "12px 14px" }}>
          <p className="ga-note">这篇是【{lockedPlatformName}专稿】，只能发到{lockedPlatformName}账号。你当前还没登录{lockedPlatformName}，请先去「账号与资料」扫码登录。</p>
        </div>;
      }
      if (!visibleAccounts.length) return null;
      return <details className="ga-more" open={Boolean(targetPlatHint) || publications.length === 0 || publications.every((p) => p.status === "failed" || p.status === "cancelled")}><summary>{lockedPlatformName ? `发布到${lockedPlatformName}账号（专稿锁定）` : "选择账号立即发布"}</summary>
        {error && <div className="ga-error ga-sheet-error" role="alert" style={{ marginBottom: 8 }}><span>{error}</span>{clearError && <button type="button" aria-label="关闭提示" onClick={clearError}><X size={15} /></button>}</div>}
        {lockedPlatformName ? <p className="ga-strike-tip">已锁定【{lockedPlatformName}专稿】，仅可发到{lockedPlatformName}账号，避免串平台影响推荐。</p>
          : targetPlatHint ? <p className="ga-strike-tip">已帮你选好「{channelName(state, targetPlatHint)}」账号，确认没问题就能发。</p> : null}
        {!lockedPlatform && <div className="ga-actions" style={{ marginBottom: 8 }}>
          <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => {
            const sentOrQueued = new Set(publications.filter((p) => ["public", "queued", "running", "reviewing", "scheduled"].includes(p.status)).map((p) => `${p.platform}|${p.accountId}`));
            const next = new Set(visibleAccounts.filter((a) => !sentOrQueued.has(`${a.platform}|${a.id}`)).map((a) => `${a.platform}|${a.id}`));
            setTargets(next);
          }}>全选未发账号</button>
        </div>}
        <div className="ga-checks">{visibleAccounts.map((account) => { const value = `${account.platform}|${account.id}`; return <label key={account.id} className="ga-check"><input type="checkbox" checked={targets.has(value)} onChange={() => toggle(value)} />{channelName(state, account.platform)} · {account.label}</label>; })}</div>
        <div><button type="button" className="ga-btn sm" disabled={busy || changed || !targets.size || (titleSafeLimit > 0 && title.length > titleSafeLimit)} onClick={publish}>{changed ? "先保存修改再发布" : titleSafeLimit > 0 && title.length > titleSafeLimit ? `标题超 ${titleSafeLimit} 字，请先改短` : "确认发布图文"}</button></div>
      </details>;
    })()}
    {editLightbox && (() => {
      const lbList: (MediaBrowserItem | GeoMediaAsset)[] = editLightbox.fromPicker
        ? (pickerLoaded ? pickerData.items : libraryPool.slice(0, 24))
        : [];
      const lbIdx = editLightbox.fromPicker ? lbList.findIndex((it) => it.id === editLightbox.id) : -1;
      const lbHd = fullPreviews[editLightbox.id];
      const slotIndex = slots.findIndex((s) => s.assetId === editLightbox.id);
      const isPicked = slotIndex >= 0;
      const isHero = isPicked && slots[slotIndex].role === "hero";
      const navTo = (it: MediaBrowserItem | GeoMediaAsset) => setEditLightbox({
        id: it.id, label: it.visionSummary || it.label, previewDataUrl: it.previewDataUrl,
        width: it.width, height: it.height, rotation: it.rotation,
        humanDemeanor: it.humanDemeanor, kind: it.kind, fromPicker: true
      });
      const canRotate = !editLightbox.kind || editLightbox.kind === "photo" || editLightbox.kind === "video_frame" || editLightbox.kind === "library";
      return createPortal(<div className="ga-portal">
        <div className="ga-lightbox-backdrop" onClick={() => setEditLightbox(null)}>
          <div className="ga-lightbox-card" role="dialog" aria-modal="true" aria-label="查看大图" onClick={(e) => e.stopPropagation()}>
            <div className="ga-row-head">
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
                {editLightbox.fromPicker && lbIdx >= 0 && <span className="ga-muted" style={{ fontSize: 14.5, fontWeight: 800 }}>{lbIdx + 1} / {lbList.length}</span>}
                <b>{editLightbox.label}（{lbHd?.width || editLightbox.width}×{lbHd?.height || editLightbox.height}）</b>
                {editLightbox.humanDemeanor === "awkward_freeze" && <span className="ga-media-warn-pill">AI 提示：疑似闭眼/表情欠佳</span>}
              </div>
              <button type="button" className="ga-icon" aria-label="关闭大图" onClick={() => setEditLightbox(null)}><X size={18} /></button>
            </div>
            <div className="ga-lightbox-stage">
              {editLightbox.fromPicker && <button type="button" className="ga-lightbox-nav is-prev" aria-label="上一张" disabled={lbIdx <= 0} onClick={() => { if (lbIdx > 0) navTo(lbList[lbIdx - 1]); }}><ChevronLeft size={22} /></button>}
              <img src={lbHd?.dataUrl || editLightbox.previewDataUrl} alt={editLightbox.label} style={editLightbox.rotation && !lbHd ? { transform: `rotate(${editLightbox.rotation}deg)` } : undefined} />
              {editLightbox.fromPicker && <button type="button" className="ga-lightbox-nav is-next" aria-label="下一张" disabled={lbIdx < 0 || lbIdx >= lbList.length - 1} onClick={() => { if (lbIdx >= 0 && lbIdx < lbList.length - 1) navTo(lbList[lbIdx + 1]); }}><ChevronRight size={22} /></button>}
            </div>
            <div className="ga-row-head" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <small className="ga-muted">{editLightbox.fromPicker ? "键盘 ← / → 切换上一张/下一张，Esc 关闭" : "Esc 关闭"}</small>
              <div className="ga-actions" style={{ gap: 8 }}>
                <button
                  type="button"
                  className={`ga-btn sm ${isPicked ? "is-now" : ""}`}
                  disabled={!isPicked && slots.length >= 8}
                  onClick={() => {
                    const hit = lbList.find((x) => x.id === editLightbox.id) || assetsById.get(editLightbox.id);
                    if (hit) addAssetSlot(toMediaAsset(hit));
                    else if (isPicked) setSlots(slots.filter((_, sIdx) => sIdx !== slotIndex));
                  }}
                >
                  {isPicked ? <><X size={14} />已选 · 移出本文</> : slots.length >= 8 ? "已满 8 张" : <><Plus size={14} />选入本文</>}
                </button>
                {isPicked && !isHero && <button type="button" className="ga-btn sm is-quiet" onClick={() => promoteHero(slotIndex)}>设为首图</button>}
                {canRotate && <>
                  <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => void run(`rot-l-${editLightbox.id}`, "rotate-media-asset", { assetId: editLightbox.id, deltaDeg: -90 }, "图片已左转 90°。").then((r) => { if (r?.ok) setFullPreviews((p) => { const c = { ...p }; delete c[editLightbox.id]; return c; }); })}><RotateCcw size={14} />左转 90°</button>
                  <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => void run(`rot-r-${editLightbox.id}`, "rotate-media-asset", { assetId: editLightbox.id, deltaDeg: 90 }, "图片已右转 90°。").then((r) => { if (r?.ok) setFullPreviews((p) => { const c = { ...p }; delete c[editLightbox.id]; return c; }); })}><RotateCw size={14} />右转 90°</button>
                </>}
              </div>
            </div>
          </div>
        </div>
      </div>, document.body);
    })()}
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
  const shown = (engine: string) => state.track.rows.find((row) => row.id === id)?.cells.find((cell) => cell.engine === engine)?.runId;
  const latest = (engine: string) => state.visibilityRuns.find((row) => row.id === shown(engine)) || [...state.visibilityRuns].reverse().find((row) => row.questionId === id && (row.engine || "doubao") === engine && row.status === "completed");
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
// Footnote numbers of the web page come along as "-\n1\n-\n2"; they say nothing here.
const withoutFootnotes = (text: string) => text.replace(/[ \t]*-\n\d{1,3}(?:\n-\n\d{1,3})*(?=\n|$)/g, "");
// What one assistant answered to one 固定题.
function AnswerSheet({ id, engine, state, open, close }: { id: string; engine: string; state: GeoState; open: Open; close: () => void }) {
  const row = state.track.rows.find((item) => item.id === id), cell = row?.cells.find((item) => item.engine === engine);
  const answer = cell?.runId ? state.visibilityRuns.find((item) => item.id === cell.runId) : undefined;
  return <SheetFrame wide title={`${engineName(state, engine)}的回答`} close={close} footer={<button type="button" className="ga-btn is-quiet" onClick={() => open({ kind: "question", id })}>看 4 家 AI 的对比</button>}>
    <p><b>问：{row?.text || "这道题已经换掉了"}</b></p>
    {cell?.unread && <p className="ga-note">{when(cell.at)}那次没读到回答{cell.reason ? `：${cell.reason}` : "。"}{answer ? " 下面是更早一次的回答。" : ""}</p>}
    {answer ? <>
      <p><span className={`ga-rank is-${answer.rank || "none"}`}>{answer.rank === "top" ? "排第 1" : answer.rank === "mention" ? "提到你" : "没提到"}</span> <small className="ga-muted">{when(answer.finishedAt)}</small></p>
      <div className="ga-answer-full">{highlight(withoutFootnotes(answer.answer || "") || "这次没有存下回答原文。", brandNames(state.brand))}</div>
      <h4>它参考的文章（{answer.references?.length || 0}）</h4>
      {answer.references?.length ? <ul className="ga-refs">{answer.references.map((ref, index) => <li key={index}><span>{ref.source || "网页"}</span><em>{ref.title || ref.url}</em>{ref.association === "confirmed" && <b className="ga-mine">你的</b>}</li>)}</ul> : <p className="ga-muted">这次没有读到参考文章。</p>}
    </> : !cell?.unread && <p className="ga-muted">还没有这家 AI 的回答。</p>}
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
    <label className="ga-field"><span className="ga-field-lbl"><Building2 size={14} />公司名</span><input value={form.name} onChange={set("name")} /></label>
    <label className="ga-field"><span className="ga-field-lbl"><Briefcase size={14} />卖什么，有什么特点</span><textarea rows={4} value={form.services} onChange={set("services")} /></label>
    <label className="ga-field"><span className="ga-field-lbl"><MapPin size={14} />在哪做生意</span><input value={form.regions} onChange={set("regions")} /></label>
    <label className="ga-field"><span className="ga-field-lbl"><Award size={14} />真实案例</span><textarea rows={3} value={form.cases} placeholder="没有就空着，AI 不会编。" onChange={set("cases")} /></label>
    <label className="ga-field"><span className="ga-field-lbl"><FileText size={14} />公司的其他叫法</span><input value={form.aliases} placeholder="用顿号分开" onChange={set("aliases")} /></label>
    <label className="ga-field"><span className="ga-field-lbl"><Ban size={14} />文章里不能说的</span><textarea rows={2} value={form.restrictions} onChange={set("restrictions")} /></label>
    <label className="ga-field"><span className="ga-field-lbl"><Sparkles size={14} />老板原话与公众号素材（可选）</span><textarea rows={4} value={form.voice} placeholder="粘贴你公众号文章、朋友圈或平时跟客户怎么说的原话，专家会学你的说话方式，并只引用里面写到的事实" onChange={set("voice")} /></label>
    <label className="ga-field"><span className="ga-field-lbl"><PhoneCall size={14} />官方咨询电话 / 400热线（选填）</span><input value={form.hotline} placeholder="仅附在公众号文末，公域平台自动隐藏" onChange={set("hotline")} /></label>
    <label className="ga-field"><span className="ga-field-lbl"><Globe size={14} />全网同名公众号 / 官网（选填）</span><input value={form.officialChannel} placeholder="例如：同名公众号「XX科技」" onChange={set("officialChannel")} /></label>
  </SheetFrame>;
}
function RecordsSheet({ state, run, busy, open, close }: { state: GeoState; run: Run; busy: boolean; open: Open; close: () => void }) {
  const publications = [...state.publications].reverse().slice(0, 40);
  return <SheetFrame wide title="文章和发布" close={close} footer={<button type="button" className="ga-btn is-quiet" onClick={() => open({ kind: "paste" })}><Plus size={15} />加一篇自己的文章</button>}>
    <h4>发布记录</h4>
    {publications.length ? <ul className="ga-records">{publications.map((item) => <li key={item.id} className="ga-rec">
      <Mark look={PLATFORM_LOOK[item.platform] || GREY} />
      <div className="ga-rec-main">
        <b>《{item.title}》</b>
        {item.status === "failed" && (item.detail || item.reason) && <small className="ga-rec-reason">{item.detail || item.reason}</small>}
      </div>
      <div className="ga-rec-meta">
        <span className="ga-rec-chip">{channelName(state, item.platform)} · {item.accountLabel}</span>
        <span className="ga-rec-chip is-time"><Clock size={14} strokeWidth={2.3} />{item.status === "scheduled" ? `计划 ${when(item.dueAt)}` : when(item.finishedAt || item.clickedAt || item.confirmedAt)}</span>
      </div>
      <div className="ga-rec-status">
        <PubStatusBadge status={item.status} reason={item.reason} detail={item.detail} />
        {/* Only where the software cannot settle it: a week without a result on an unconfirmed click. */}
        {item.lookupEnded && item.status === "unknown" && <span className="ga-resolve">
          <button type="button" className="ga-act-btn is-ok" title="平台已发出（标记成功）" aria-label="标记为已发出" disabled={busy} onClick={() => void run(`ok-${item.id}`, "resolve-publication", { id: item.id, outcome: "public" }, "已标记为成功。")}><Check size={15} strokeWidth={2.6} />已发出</button>
          <button type="button" className="ga-act-btn is-bad" title="平台未发出（标记失败以便重发）" aria-label="标记为未发出" disabled={busy} onClick={() => void run(`no-${item.id}`, "resolve-publication", { id: item.id, outcome: "failed" }, "已标记为未发出。")}><X size={15} strokeWidth={2.6} />未发出</button>
        </span>}
      </div>
      <span className="ga-rec-actions">
        {item.url ? <button type="button" className="ga-act-btn" aria-label="打开文章" onClick={() => void run(`o-${item.id}`, "open-link", { id: item.id })}><ExternalLink size={15} strokeWidth={2.3} />看文章</button>
          : item.status === "scheduled" ? <>
            <button type="button" className="ga-act-btn is-now" disabled={busy} onClick={() => { if (window.confirm(`不等原定排期，现在立即将《${item.title}》公开发布出去？`)) void run(`pubnow-${item.id}`, "publish-scheduled-now", { id: item.id }, "已转为立即发布，马上发出！"); }}><Send size={15} strokeWidth={2.3} />立即发布</button>
            <button type="button" className="ga-act-btn" disabled={busy} onClick={() => void run(`c-${item.id}`, "cancel-scheduled", { id: item.id }, "这一篇不发了。")}><X size={15} strokeWidth={2.3} />取消</button>
          </>
          : item.status === "failed" ? <button type="button" className="ga-act-btn is-now" disabled={busy} onClick={() => void run(`retry-${item.id}`, "retry-failed-publish", { id: item.id }, "已开始重新发布这一篇！")}><RotateCcw size={15} strokeWidth={2.3} />重新发布</button>
          : null}
      </span>
    </li>)}</ul> : <p className="ga-muted">还没有发过。</p>}
    <h4>全部文章 · {state.articles.length} 篇</h4>
    {state.articles.length ? <ul className="ga-artlist">{state.articles.slice(0, 40).map((article) => <li key={article.id}><button type="button" onClick={() => open({ kind: "article", id: article.id })}><b>{article.title}</b><small>{article.question ? `回答：${article.question}` : "自己的文章"} · {article.body.length} 字</small></button></li>)}</ul> : <p className="ga-muted">还没有文章。</p>}
  </SheetFrame>;
}

function GeoWorkbench({ state, activeTab, setActiveTab, run, busy, open, connect, onCuratedChange }: {
  state: GeoState;
  activeTab: GeoTab;
  setActiveTab: (tab: GeoTab) => void;
  run: Run;
  busy: boolean;
  open: Open;
  connect: (platform: string) => Promise<void>;
  onCuratedChange?: (curatedIds: string[]) => void;
}) {
  const activeAccounts = state.accounts.accounts.filter((account) => account.status === "active").length;
  const brandReady = Boolean(state.brand.name && state.brand.services);
  const completedChecks = state.visibilityRuns.filter((item) => item.status === "completed").length;
  const scheduledCount = state.publications.filter((item) => item.status === "scheduled" || item.status === "queued" || item.status === "running").length;
  const attentionCount = state.publications.filter((item) => item.status === "failed" || item.status === "unknown").length;

  const railItems: Array<{ tab: GeoTab; label: string; badge?: string; done?: boolean; icon: ReactNode }> = [
    { tab: "overview", label: "工作台总览", icon: <LayoutDashboard size={20} strokeWidth={2.3} /> },
    { tab: "accounts", label: "账号与资料", badge: String(activeAccounts), done: brandReady && activeAccounts > 0, icon: <Users size={20} strokeWidth={2.3} /> },
    { tab: "check", label: "AI 曝光检测", badge: String(state.questions.length), done: completedChecks > 0, icon: <Radar size={20} strokeWidth={2.3} /> },
    { tab: "articles", label: "批量生成文章", badge: String(state.articles.length), done: state.articles.length > 0, icon: <FileText size={20} strokeWidth={2.3} /> },
    { tab: "publish", label: "批量确认发布", badge: String(scheduledCount + attentionCount || state.publications.length), done: state.publications.some((item) => item.status === "public" || item.status === "scheduled" || item.status === "reviewing"), icon: <Send size={20} strokeWidth={2.3} /> },
  ];

  return <div className="ga-workbench">
    <div className="ga-shell">
      <aside className="ga-rail ga-pipeline" aria-label="GEO精准获客导航">
        <div className="ga-rail-nav">
          {railItems.map((item) => (
            <button
              key={item.tab}
              type="button"
              className={`ga-rail-btn${activeTab === item.tab ? " is-on" : ""}${item.done ? " is-done" : ""}`}
              aria-current={activeTab === item.tab ? "page" : undefined}
              onClick={() => setActiveTab(item.tab)}
            >
              <span className="ga-rail-label">{item.icon}<span>{item.label}</span></span>
              {item.badge !== undefined && <span className="ga-rail-badge">{item.badge}</span>}
            </button>
          ))}
        </div>
        <div className="ga-rail-foot">
          <button type="button" className="ga-btn sm is-quiet" onClick={() => open({ kind: "company" })}><Building2 size={18} strokeWidth={2.3} /><span>公司资料</span></button>
        </div>
      </aside>

      <main className="ga-main">
        {activeTab === "overview" && <Home state={state} run={run} busy={busy} open={open} onTab={setActiveTab} />}
        {activeTab === "accounts" && <GeoAccountsTab state={state} run={run} busy={busy} open={open} connect={connect} onOpenPublish={() => setActiveTab("publish")} onCuratedChange={onCuratedChange} />}
        {activeTab === "check" && <GeoCheckTab state={state} run={run} busy={busy} open={open} />}
        {activeTab === "articles" && <GeoArticlesTab state={state} run={run} busy={busy} open={open} onOpenPublish={() => setActiveTab("publish")} onCuratedChange={onCuratedChange} />}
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
          {account.status !== "active" && !account.loggingIn && <button type="button" className="ga-link" disabled={busy} onClick={() => void run(`login-${account.id}`, "account-login", { id: account.id }, "登录窗口打开了，扫码后会自动认出来。")}><QrCode size={15} strokeWidth={2.3} />扫码</button>}
          {isChannel && account.status === "active" && !account.loggingIn && <button type="button" className="ga-act-btn is-compact" title="查看作品管理后台" aria-label="查看作品管理后台" disabled={busy} onClick={() => void run(`works-${account.id}`, "account-login", { id: account.id, target: "works" }, `已打开「${account.label || name}」作品管理后台，核实完直接关掉窗口即可。`)}><ExternalLink size={15} strokeWidth={2.3} />后台</button>}
          <button type="button" className="ga-icon" aria-label={`删除账号 ${account.label}`} disabled={busy} onClick={() => { if (window.confirm(`删除账号「${account.label}」？这台电脑上的登录也会退出。`)) void run(`rm-${account.id}`, "account-remove", { id: account.id }); }}><Trash2 size={15} strokeWidth={2.2} /></button>
        </span>;
      })}</span>
    {available && <button type="button" className="ga-btn sm is-quiet" disabled={busy || state.accounts.browserReady === false} onClick={() => { if (list.length) void run(`add-${platform}`, "account-add", { platform }); else void connect(platform); }}>{list.length ? <Plus size={16} strokeWidth={2.4} /> : <QrCode size={16} strokeWidth={2.3} />}{list.length ? "加一个号" : "扫码登录"}</button>}
  </li>;
}

function GeoAccountsTab({ state, run, busy, open, connect, onOpenPublish, onCuratedChange }: {
  state: GeoState;
  run: Run;
  busy: boolean;
  open: Open;
  connect: (platform: string) => Promise<void>;
  onOpenPublish?: () => void;
  onCuratedChange?: (curatedIds: string[]) => void;
}) {
  const readyEngines = state.engines.filter((engine) => engine.available && accountsOf(state, engine.id).some((account) => account.status === "active")).length;
  const totalEngines = state.engines.filter((engine) => engine.available).length;
  const readyChannels = state.channels.filter((channel) => channel.available && accountsOf(state, channel.id).some((account) => account.status === "active")).length;
  const totalChannels = state.channels.filter((channel) => channel.available).length;
  return <section className="ga-tab" aria-label="GEO 账号管理">
    <header className="ga-tab-head">
      <div className="ga-tab-title-row">
        <h2>账号与资料</h2>
        <span className="ga-pill is-public" title="已登录 AI 检测账号"><Bot size={13} />{readyEngines}/{totalEngines}</span>
        <span className="ga-pill is-scheduled" title="已登录自媒体发布账号"><Send size={12} />{readyChannels}/{totalChannels}</span>
      </div>
      <div className="ga-actions">
        <button type="button" className="ga-btn sm is-quiet" disabled={busy} title="刷新全部账号登录状态" onClick={() => void run("refresh-acc", "account-refresh", {}, "已刷新全部账号登录状态。")}><RefreshCw size={14} />刷新</button>
        <button type="button" className="ga-btn sm" onClick={() => open({ kind: "company" })}><Building2 size={14} />公司资料</button>
      </div>
    </header>

    {state.accounts.browserReady === false && <p className="ga-error">浏览器引擎未就绪，请先重启客户端后再尝试扫码登录。</p>}

    <section className="ga-card">
      <div className="ga-row-head"><h3 className="ga-h3-icon"><Building2 size={18} strokeWidth={2.3} />公司资料</h3><button type="button" className="ga-link" onClick={() => open({ kind: "company" })}><Pencil size={15} strokeWidth={2.3} />编辑资料</button></div>
      <div className="ga-brand-summary">
        <div><small><Building2 size={16} strokeWidth={2.2} />品牌</small><b>{state.brand.name || "未填"}{state.brand.aliases.length ? `（${state.brand.aliases.slice(0, 2).join("、")}）` : ""}</b></div>
        <div><small><Briefcase size={16} strokeWidth={2.2} />业务</small><b className="ga-clamp-2">{state.brand.services || "未填"}</b></div>
        <div><small><MapPin size={16} strokeWidth={2.2} />地区</small><b>{state.brand.regions.length ? state.brand.regions.join("、") : "全国"}</b></div>
        <div><small><Award size={16} strokeWidth={2.2} />案例</small><b>{state.brand.cases ? "已填写" : "待补充"}</b></div>
        <div><small><PhoneCall size={16} strokeWidth={2.2} />名片</small><b>{state.brand.hotline || state.brand.officialChannel ? [state.brand.hotline, state.brand.officialChannel].filter(Boolean).join(" · ") : "未填"}</b></div>
      </div>
    </section>

    <MediaLibraryBar state={state} run={run} busy={busy} onCuratedChange={onCuratedChange} />
    <LiveTaskProgressCard state={state} run={run} />

    <div className="ga-accounts-grid">
      <section className="ga-card">
        <div className="ga-row-head"><h3 className="ga-h3-icon"><Bot size={16} />AI 检测</h3><span className="ga-pill">{readyEngines}/{totalEngines}</span></div>
        <ul className="ga-accs">
          {state.engines.map((engine) => <AccountGroupRow key={engine.id} platform={engine.id} name={engine.name} look={ENGINE_LOOK[engine.id] || GREY} available={engine.available} state={state} run={run} busy={busy} connect={connect} />)}
        </ul>
      </section>

      <section className="ga-card">
        <div className="ga-row-head"><h3 className="ga-h3-icon"><Send size={16} />发布平台</h3><span className="ga-pill">{readyChannels}/{totalChannels} · ≤{state.usage.publishLimit}/天</span></div>
        <ul className="ga-accs">
          {state.channels.map((channel) => <AccountGroupRow key={channel.id} platform={channel.id} name={channel.name} look={PLATFORM_LOOK[channel.id] || GREY} available={channel.available} note={channel.reason || (channel.titleLimit ? `≤${channel.titleLimit}字` : undefined)} isChannel state={state} run={run} busy={busy} connect={connect} />)}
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
  const [focusQId, setFocusQId] = useState<string>("");
  const [engineFilter, setEngineFilter] = useState<string>("all");
  const [showAllWinners, setShowAllWinners] = useState(false);
  const [expandedWinRank, setExpandedWinRank] = useState<number | null>(null);
  const [detail, setDetail] = useState<"" | "bank" | "others" | "sources" | "effects" | "records">("");

  const questions = sortedQuestions(state);
  const defaultFocus = questions.find((q) => Boolean(state.winnerAnalyses?.[q.id]?.winners?.length))?.id || questions[0]?.id || "";
  const activeFocusId = questions.some((q) => q.id === focusQId) ? focusQId : defaultFocus;
  const focusQuestion = questions.find((q) => q.id === activeFocusId) || null;
  const analysis = focusQuestion ? state.winnerAnalyses?.[focusQuestion.id] : undefined;

  const activeSelected = [...selectedQIds].filter((id) => questions.some((q) => q.id === id));
  const articleQIds = new Set(state.articles.map((a) => a.questionId).filter(Boolean));
  const mentionedQIds = new Set(state.visibilityRuns.filter((r) => r.mentioned || r.rank === "top").map((r) => r.questionId).filter(Boolean));
  const unusedCount = questions.filter((q) => !state.track.rows.some((row) => row.id === q.id) && !articleQIds.has(q.id) && !mentionedQIds.has(q.id)).length;
  const perRound = roundSize(state);
  const checkLabel = (words: string, count: number) => count > perRound ? `检测这一轮（${perRound}/${count}）` : `${words}（${count}）`;
  const checkNote = (count: number) => count > perRound ? `这一轮先查最久没查的 ${perRound} 个，还剩 ${count - perRound} 个，查完再点一次接着查。` : `开始检测 ${count} 个问题。`;
  const allSelected = questions.length > 0 && activeSelected.length === questions.length;
  const isChecking = state.busy === "visibility";
  const hasInterrupted = Boolean(!busy && state.lastCheckSession?.interrupted);
  const runs = [...state.visibilityRuns].slice(-40).reverse();

  const toggleQ = (id: string) => {
    const next = new Set(selectedQIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedQIds(next);
  };

  const filteredWinners = (analysis?.winners || []).filter((w) => engineFilter === "all" || w.engines.includes(engineFilter));
  const shownWinners = showAllWinners ? filteredWinners : filteredWinners.slice(0, 5);
  const pctDone = state.progress?.total ? Math.round((state.progress.done / state.progress.total) * 100) : 0;

  const trackPanel = (view: "questions" | "articles" | "archive") => <GeoTrackPanel state={state} view={view} run={run} busy={busy} channelName={(id) => channelName(state, id)} onQuestion={(id) => open({ kind: "question", id })} onAnswer={(id, engine) => open({ kind: "answer", id, engine })} onArticle={(id) => open({ kind: "article", id })} />;
  if (!detail && state.track.rows.length) return <section className="ga-tab" aria-label="AI 曝光检测">
    <GeoReport state={state} run={run} busy={busy} ready={aiReady(state)} mark={(id) => <Mark look={ENGINE_LOOK[id] || GREY} />} onQuestion={(id) => open({ kind: "question", id })} onAnswer={(id, engine) => open({ kind: "answer", id, engine })} onDetail={() => setDetail("bank")} onAccounts={() => open({ kind: "accounts" })} />
  </section>;
  const page = detail || "bank";

  return <section className="ga-tab" aria-label="AI 曝光检测">
    <header className="ga-tab-head">
      <div>
        {state.track.rows.length > 0 && <button type="button" className="ga-link" onClick={() => setDetail("")}><ChevronLeft size={16} />返回报告</button>}
        <h2>详细数据</h2>
      </div>
      <div className="ga-actions">
        {isChecking ? (
          <button type="button" className="ga-btn sm is-quiet" onClick={() => void run("stop-vis", "stop", {}, "已暂停检测，已查完的结果都保留了。")}>暂停检测</button>
        ) : <>
          {hasInterrupted && <button type="button" className="ga-btn sm is-now" disabled={busy || !aiReady(state)} onClick={() => void run("resume-vis", "check-visibility", { resume: true }, "继续检测剩余未查完的项…")}>继续上次检测</button>}
          <button type="button" className="ga-btn sm" disabled={busy || !aiReady(state) || !questions.length} onClick={() => activeSelected.length
            ? void run("check", "check-visibility", { questionIds: activeSelected }, checkNote(activeSelected.length))
            : void run("check", "check-visibility", {}, checkNote(questions.length))}>{activeSelected.length ? checkLabel("检测已选", activeSelected.length) : checkLabel("开始检测全部", questions.length)}</button>
        </>}
        <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => void run("suggest", "suggest-questions", {}, "已补充一批客户常问问题。")}><Sparkles size={14} />AI 扩展问题</button>
        <button type="button" className="ga-btn sm is-ghost" disabled={busy} onClick={() => open({ kind: "paste-answer" })}>手动粘回答</button>
      </div>
    </header>

    <div className="ga-links ga-detail-tabs" role="tablist" aria-label="详细数据">
      {([["bank", "固定题库"], ["others", "所有问题"], ["sources", "AI 参考了谁"], ["effects", "文章效果"], ["records", "检测记录"]] as const).map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={page === id} className={page === id ? "is-on" : ""} onClick={() => setDetail(id)}>{label}</button>)}
    </div>

    {isChecking && <div className="ga-vis-banner is-running">
      <span><Loader2 size={14} className="ga-spin" /> {state.progress?.stageLabel || "正在查询 4 家 AI 的回答和参考来源…"}（{state.progress?.done || 0}/{state.progress?.total || 0}）</span>
      <div className="ga-vis-prog"><i style={{ width: `${pctDone}%` }} /></div>
    </div>}
    {hasInterrupted && !state.track.rows.length && <div className="ga-vis-banner is-paused">
      <span>上次检测未全部完成（已完成 {state.lastCheckSession?.completedPairs.length || 0} 项，已有结果均已保留）。</span>
      <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => void run("resume-vis", "check-visibility", { resume: true }, "继续检测剩余未查完的项…")}>继续上次检测</button>
    </div>}

    {page === "bank" && <>{trackPanel("questions")}{state.track.archive.length > 0 && <><h3>归档的题（{state.track.archive.length}）</h3>{trackPanel("archive")}</>}</>}
    {page === "effects" && trackPanel("articles")}

    {page === "others" && <section className="ga-card">
      <div className="ga-row-head">
        <div>
          <h3>客户常问的问题（{questions.length}）</h3>
          <span className="ga-muted">近 7 天查 {state.stats.asked} 项 · 提到 {state.stats.mentioned} 项</span>
        </div>
        {questions.length > 0 && <div className="ga-actions">
          <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => setSelectedQIds(allSelected ? new Set() : new Set(questions.map((q) => q.id)))}>{allSelected ? "取消全选" : "全选"}</button>
          {activeSelected.length > 0 && <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => { void run("rm-qs", "remove-questions", { ids: activeSelected }, "已删除，查过或写过的题在归档里。固定题会保留。").then((res) => { if (res?.ok) setSelectedQIds(new Set()); }); }}><Trash2 size={14} />删除已选（{activeSelected.length}）</button>}
          {unusedCount > 0 && <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => { if (window.confirm(`确定一键清理这 ${unusedCount} 个闲置问题？\n\n（只删除既没写过文章、也没被 AI 提到过的问题；已写过文章的会保留）`)) void run("rm-unused-qs", "remove-questions", { mode: "unused" }, "已清理闲置问题。").then((res) => { if (res?.ok) setSelectedQIds(new Set()); }); }}><Trash2 size={14} />清理闲置问题（{unusedCount}）</button>}
          <button type="button" className="ga-btn sm is-ghost" disabled={busy} onClick={() => { if (window.confirm(`确定清空检测问题？\n\n（固定题和写好的文章会保留，查过的题会放进归档）`)) void run("rm-all-qs", "remove-questions", { mode: "all" }, "已清空，固定题还在。").then((res) => { if (res?.ok) setSelectedQIds(new Set()); }); }}>清空全部</button>
        </div>}
      </div>
      <AddQuestion run={run} busy={busy} />
      {questions.length ? <ul className="ga-qs">{questions.map((question) => {
        const checked = selectedQIds.has(question.id);
        const isFocus = question.id === activeFocusId;
        return (
          <li key={question.id} className={`${checked ? "is-selected" : ""}${isFocus ? " is-focus" : ""}`}>
            <input type="checkbox" aria-label={`选择问题：${question.text}`} checked={checked} onChange={() => toggleQ(question.id)} />
            <button type="button" className="ga-qs-main" onClick={() => { setFocusQId(question.id); setExpandedWinRank(null); setShowAllWinners(false); setDetail("sources"); }}>
              <Tag group={question.group} />
              <span className="ga-qtext">{question.text}</span>
              <span className="ga-qs-meta">
                {articleQIds.has(question.id) && <span className="ga-pill is-public">已写文章</span>}
                <Dots state={state} ranks={state.stats.questions[question.id]} />
              </span>
            </button>
            <button type="button" className="ga-link" disabled={busy || !aiReady(state)} onClick={() => void run(`chk-${question.id}`, "check-visibility", { questionIds: [question.id] }, "正在向 4 家 AI 单独复查这个问题…")}>查这题</button>
            <button type="button" className="ga-link" onClick={() => open({ kind: "question", id: question.id })}>原文</button>
            <button type="button" className="ga-icon ga-qs-del" title={state.track.rows.some((row) => row.id === question.id) ? "固定题请到「固定题库」点「换题」" : "删除这个问题"} aria-label={`删除问题：${question.text}`} disabled={busy || state.track.rows.some((row) => row.id === question.id)} onClick={() => void run(`rq-${question.id}`, "remove-question", { id: question.id }, "已删除这个问题。")}><Trash2 size={14} /></button>
          </li>
        );
      })}</ul> : <p className="ga-muted">还没有问题，先在上方输入框添加或点“AI 扩展问题”。</p>}
    </section>}

    {page === "sources" && questions.length > 0 && <label className="ga-field"><span>看哪道题</span><select value={activeFocusId} onChange={(event) => { setFocusQId(event.target.value); setExpandedWinRank(null); setShowAllWinners(false); }}>{questions.map((question) => <option key={question.id} value={question.id}>{question.text}</option>)}</select></label>}
    {page === "sources" && focusQuestion && <section className="ga-card">
      <div className="ga-row-head">
        <div>
          <h3>AI 回答时参考了谁</h3>
          <small className="ga-muted">{analysis?.winners?.length ? (analysis.seededOnly ? "点右侧按钮分析这些文章好在哪" : `已分析 ${analysis.winners.length} 篇参考文章 · 更新于 ${when(analysis.analyzedAt)}`) : "检测后会列出 AI 回答时参考的文章"}</small>
        </div>
        <div className="ga-actions">
          <button type="button" className="ga-btn sm is-quiet" disabled={busy || !aiReady(state)} onClick={() => void run(`chk-${focusQuestion.id}`, "check-visibility", { questionIds: [focusQuestion.id] }, "正在向 4 家 AI 单独复查这个问题…")}><RefreshCw size={13} />单独复查这题</button>
          <button type="button" className="ga-btn sm is-quiet" disabled={busy || !analysis?.winners?.length} onClick={() => void run("win-an", "analyze-winner-sources", { questionId: focusQuestion.id, force: true }, "已分析完参考文章。")}><RefreshCw size={13} />{analysis?.seededOnly ? "分析内容" : "重新分析"}</button>
          {filteredWinners.length > 5 && <button type="button" className="ga-btn sm is-ghost" onClick={() => setShowAllWinners(!showAllWinners)}>{showAllWinners ? "收起" : `展开全部 ${filteredWinners.length} 条`}</button>}
        </div>
      </div>

      {analysis && analysis.winners.length > 0 ? <>
        <div className="ga-trait-grid">
          {analysis.traits.map((t) => (
            <div key={t.label} className="ga-trait-card">
              <div className="ga-trait-top"><span>{t.icon} {t.label}</span><b>{t.hits}/{t.total}</b></div>
              <div className="ga-win-bar"><i style={{ width: `${t.total ? Math.round((t.hits / t.total) * 100) : 0}%`, background: "#2563eb" }} /></div>
            </div>
          ))}
        </div>
        <div className="ga-links ga-win-filter" role="group" aria-label="只看某一家 AI 参考的文章">
          {[{ id: "all", name: "全部" }, ...state.engines.filter((e) => e.available)].map((item) => <button key={item.id} type="button" className={engineFilter === item.id ? "is-on" : ""} aria-pressed={engineFilter === item.id} onClick={() => { setEngineFilter(item.id); setExpandedWinRank(null); setShowAllWinners(false); }}>{item.name}（{item.id === "all" ? analysis.winners.length : analysis.winners.filter((w) => w.engines.includes(item.id)).length}）</button>)}
        </div>
        <div className="ga-win-list">
          {!shownWinners.length && <p className="ga-muted">这份列表里没有{engineName(state, engineFilter)}参考的文章。</p>}
          {shownWinners.map((w) => {
            const expanded = expandedWinRank === w.rank;
            return <div key={`${w.rank}-${w.title}`} className="ga-win-item">
              <button type="button" className="ga-win-row" onClick={() => setExpandedWinRank(expanded ? null : w.rank)}>
                <span className="ga-win-rank">#{w.rank}</span>
                <Mark look={PLATFORM_LOOK[w.platform] || GREY} />
                <span className="ga-win-title">{w.title}</span>
                <span className="ga-win-tags">
                  {w.tags.map((tag) => <span key={tag} className={`ga-win-pill ${w.mine ? "is-ok" : w.blocked ? "is-gray" : "is-blue"}`}>{tag}</span>)}
                </span>
                <span className="ga-win-engines">
                  {w.engines.map((eid) => <Mark key={eid} look={ENGINE_LOOK[eid] || GREY} />)}
                </span>
              </button>
              {expanded && <div className="ga-win-detail">
                <div><b className="is-opp">为什么被引用</b>{w.opp}</div>
                <div><b className="is-gap">咱们怎么写更好</b>{w.gap}</div>
              </div>}
            </div>;
          })}
        </div>
      </> : <p className="ga-muted">这个问题还没查到参考文章。点上方「开始检测全部」或在问题上点「原文」手动粘回答。</p>}
    </section>}

    {page === "sources" && focusQuestion && analysis && analysis.strikes.length > 0 && <section className="ga-card">
      <div className="ga-row-head">
        <div>
          <h3>缺哪家 AI，就发去对应平台</h3>
          <small className="ga-muted">哪个 AI 没提到你，就发到它最常参考的平台。</small>
        </div>
      </div>
      <div className="ga-strike-grid">
        {analysis.strikes.map((s) => {
          const engLook = ENGINE_LOOK[s.targetEngine] || GREY;
          const platLook = PLATFORM_LOOK[s.platform] || GREY;
          const matchingArts = state.articles.filter((a) => a.questionId === focusQuestion.id && (a.recommendedPlatform === s.platform || state.publications.some((p) => p.articleId === a.id && p.platform === s.platform)));
          const existingArt = matchingArts[0] || null;
          const isPub = matchingArts.some((a) => state.publications.some((p) => p.articleId === a.id && p.platform === s.platform && (p.status === "public" || p.status === "reviewing")));
          return <div key={s.id} className="ga-strike-card">
            <div className="ga-strike-head">
              <span className="ga-strike-route">
                <Mark look={engLook} />给{engineName(state, s.targetEngine)}看
                <small className="ga-muted">→ 发到</small>
                <Mark look={platLook} />{channelName(state, s.platform)}
              </span>
              <span className={`ga-pill ${isPub ? "is-public" : "is-none"}`}>{isPub ? "已发布" : s.platform === "wechat_mp" ? "需自己粘贴发布" : "未发布"}</span>
            </div>
            <small className="ga-muted">{s.why}</small>
            <div className="ga-strike-pts">{s.points.map((pt) => <span key={pt} className="ga-win-pill is-blue">✓ {pt}</span>)}</div>
            <div className="ga-strike-foot">
              {existingArt && <button type="button" className="ga-btn sm is-quiet" onClick={() => open({ kind: "article", id: existingArt.id, initialPlatform: s.platform })}>查看稿件</button>}
              <button type="button" className="ga-btn sm" disabled={busy} onClick={() => void run(`strike-${s.id}`, "write-targeted-strike", { questionId: focusQuestion.id, targetEngine: s.targetEngine, platform: s.platform }, s.platform === "wechat_mp" ? "已写好公众号文章，点「复制」后到公众号后台粘贴发布。" : `已帮你写好适合「${channelName(state, s.platform)}」的文章，账号也选好了。`).then((res) => {
                const artId = (res?.result as { articleId?: string } | undefined)?.articleId;
                if (res?.ok && artId) open({ kind: "article", id: artId, initialPlatform: s.platform });
              })}>一键写一篇</button>
            </div>
          </div>;
        })}
      </div>
    </section>}

    {page === "records" && <section className="ga-card">
      <h3>最近检测记录</h3>
      <ul className="ga-events">{runs.map((item) => (
        <li key={item.id}>
          <span>{engineName(state, item.engine)} · {item.question}</span>
          <small>{item.status === "completed" ? (item.rank === "top" ? "前排推荐" : item.mentioned ? "已提及" : "未提及") : item.reason || "进行中"} · {when(item.finishedAt || item.startedAt)}</small>
        </li>
      ))}</ul>
    </section>}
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
  const lockedPlat = state.articles.find((a) => a.id === item.articleId)?.targetPlatform || "";
  const choices = lockedPlat ? publishingAccounts(state).filter((account) => account.platform === lockedPlat) : publishingAccounts(state);
  const alreadyDispatched = Boolean(item.status && !["failed", "cancelled"].includes(item.status));
  const value = `${item.platform}|${item.accountId}`;
  const listed = choices.some((account) => `${account.platform}|${account.id}` === value);
  return <li className="ga-plan-item">
    <span className="ga-plan-day">{dayName(item.due)}<small>{timeOf(item.due)}</small></span>
    <button type="button" className="ga-plan-title" onClick={() => open({ kind: "article", id: item.articleId })}><b>{item.title}</b><small>{item.question ? `回答：${item.question}` : "自己的文章"}</small></button>
    {ready && !alreadyDispatched ? <select aria-label="发到哪个账号" value={value} disabled={busy} onChange={(event) => { const [platform, accountId] = event.target.value.split("|"); void run(`acc-${item.id}`, "set-plan-item", { id: item.id, platform, accountId }); }}>
      {!listed && <option value={value}>{channelName(state, item.platform) || "还没选"} · {item.accountLabel || "账号没登录"}</option>}
      {choices.map((account) => <option key={account.id} value={`${account.platform}|${account.id}`}>{channelName(state, account.platform)} · {account.label}</option>)}
    </select> : <span className="ga-plan-where"><Mark look={PLATFORM_LOOK[item.platform] || GREY} />{channelName(state, item.platform)} · {item.accountLabel}</span>}
    {ready && (alreadyDispatched ? <span className="ga-plan-end"><span className={`ga-pill is-${item.status}`}>{item.status ? STATUS_TEXT[item.status] : "已提交"}</span></span> : <span className="ga-plan-end">
      <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => { if (window.confirm(`现在立即将《${item.title}》公开发布到所选账号？\n\n（其余文章仍保留在列表中，可稍后按排期发布）`)) void run(`now-${item.id}`, "publish-plan-item-now", { id: item.id, platform: item.platform, accountId: item.accountId }, "已开始立即发布这一篇！"); }}>立即发布</button>
      <button type="button" className="ga-icon" aria-label={`不要这一篇：${item.title}`} disabled={busy} onClick={() => void run(`rm-${item.id}`, "set-plan-item", { id: item.id, remove: true })}><Trash2 size={15} /></button>
    </span>)}
    {confirmed && <span className="ga-plan-end"><span className={`ga-pill is-${item.status || "none"}`}>{item.status ? STATUS_TEXT[item.status] : "未发布"}</span>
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
          {typeof p?.estimatedRemainingSec === "number" && p.estimatedRemainingSec > 0 && (
            <span>预计还需约 {p.estimatedRemainingSec <= 45 ? "<1" : Math.max(1, Math.ceil(p.estimatedRemainingSec / 60))} 分钟</span>
          )}
          <span>已耗时 {elapsedLabel}</span>
          {(state.busy === "planning" || state.busy === "writing") && <button type="button" className="ga-link" onClick={() => void run("stop", "stop")}>停下</button>}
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
  const publishedList = latestList.filter((p) => p.status === "public" || p.status === "reviewing");
  const failedList = latestList.filter((p) => p.status === "failed");
  const activeList = latestList.filter((p) => p.status === "running" || p.status === "queued");
  const failedChannels = failedList.map((f) => channelName(state, f.platform));

  if (activeList.length > 0) {
    const active = activeList.at(-1)!;
    return {
      status: active.status,
      label: "正在发布…",
      reason: active.detail || "",
      publicationId: active.id,
      failedCount: failedList.length,
      publicCount: publishedList.length,
      failedChannels
    };
  }
  if (failedList.length > 0) {
    const lastFail = failedList.at(-1)!;
    return {
      status: "failed",
      label: "未发布",
      reason: lastFail.reason || "",
      publicationId: lastFail.id,
      failedCount: failedList.length,
      publicCount: publishedList.length,
      failedChannels
    };
  }
  if (publishedList.length > 0) {
    return {
      status: "public",
      label: "已发布",
      reason: "",
      publicationId: publishedList.at(-1)!.id,
      failedCount: 0,
      publicCount: publishedList.length,
      failedChannels: []
    };
  }
  return {
    status: "none",
    label: "未发布",
    reason: "",
    publicationId: latestList.at(-1)?.id || "",
    failedCount: 0,
    publicCount: 0,
    failedChannels: []
  };
}

function GeoArticlesTab({ state, run, busy, open, onOpenPublish, onCuratedChange }: { state: GeoState; run: Run; busy: boolean; open: Open; onOpenPublish?: () => void; onCuratedChange?: (curatedIds: string[]) => void }) {
  const [ideaText, setIdeaText] = useState("");
  const [alignPlan, setAlignPlan] = useState<GeoIdeaAlignPlan | null>(null);
  const [alignOptimizedIdea, setAlignOptimizedIdea] = useState("");
  const [alignAudience, setAlignAudience] = useState("");
  const [alignPoints, setAlignPoints] = useState<string[]>([]);
  const [alignDetail, setAlignDetail] = useState("");
  const [alignMediaChoice, setAlignMediaChoice] = useState<"photo" | "ai">("ai");
  const [alignPhotoIds, setAlignPhotoIds] = useState<string[]>([]);
  const [alignLightbox, setAlignLightbox] = useState<GeoAlignPhotoItem | null>(null);
  const [vaultOpen, setVaultOpen] = useState(false);
  const [articleCount, setArticleCount] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem("xiaoxi_geo_article_count"));
      if (Number.isFinite(saved) && saved >= 1 && saved <= 15) return Math.round(saved);
    } catch { /* ignore */ }
    return 3;
  });
  const onlineAutoPlatforms = [...new Set(publishingAccounts(state).map((a) => a.platform))];
  const [selectedPlatforms, setSelectedPlatforms] = useState<string[]>(() => {
    try {
      const raw = JSON.parse(window.localStorage.getItem("xiaoxi_geo_target_platforms") || "[]");
      if (Array.isArray(raw)) {
        const valid = raw.filter((x): x is string => typeof x === "string" && ALL_TARGET_PLATFORMS.some((p) => p.id === x));
        if (valid.length) return valid;
      }
    } catch { /* ignore */ }
    const initOnline = [...new Set(publishingAccounts(state).map((a) => a.platform))];
    return initOnline.length ? initOnline : ["toutiao"];
  });
  const toggleTargetPlatform = (pid: string) => {
    setSelectedPlatforms((prev) => {
      const next = prev.includes(pid) ? (prev.length > 1 ? prev.filter((x) => x !== pid) : prev) : [...prev, pid];
      try { window.localStorage.setItem("xiaoxi_geo_target_platforms", JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  };
  const updateCount = (raw: number) => {
    const next = Math.max(1, Math.min(15, Math.round(Number(raw) || 1)));
    setArticleCount(next);
    try { window.localStorage.setItem("xiaoxi_geo_article_count", String(next)); } catch { /* ignore */ }
  };
  const batchTotalArticles = articleCount * selectedPlatforms.length;
  const batchEstMin = Math.max(1, Math.round(batchTotalArticles * 1.4));
  const ideaEstMin = Math.max(1, Math.round(selectedPlatforms.length * 1.4));

  const vaultEntries = Object.values(state.topicVault?.topics || {}) as GeoTopicVaultEntry[];
  const vaultPhotoCount = vaultEntries.reduce((sum, t) => sum + (t.assetIds?.length || 0), 0);
  const vaultCount = vaultEntries.filter((t) => (t.assetIds?.length || 0) > 0 || (t.sellingPoints?.length || 0) > 0 || t.customDetail).length;
  const mediaAssetsById = new Map<string, GeoMediaAsset>((state.media?.assets || []).map((a) => [a.id, a]));
  const batchModes = state.topicVault?.batchMediaModes || {};

  const questionMediaStatus = (qText: string, qId: string) => {
    if (batchModes[qId] === "ai") return { kind: "ai" as const, topicName: "" };
    const matchedVault = vaultEntries.find((t) => (t.assetIds?.length || 0) > 0 && (
      (t.topicName && t.topicName.length >= 2 && qText.includes(t.topicName))
      || (t.keywords || []).some((kw) => kw.length >= 2 && qText.includes(kw))
    ));
    if (matchedVault) return { kind: "vault" as const, topicName: matchedVault.topicName };
    const nicheMatch = qText.match(/无人机|割草机?|送餐|机器狗/u);
    if (nicheMatch) {
      const kw = nicheMatch[0].replace(/机$/u, "");
      const hasLibHit = (state.media?.assets || []).some((a) => (a.kind === "photo" || a.kind === "video_frame") && !a.detached && `${a.visionSummary || ""} ${a.label || ""} ${(a.tags || []).join(" ")}`.includes(kw));
      if (!hasLibHit) return { kind: "missing" as const, topicName: nicheMatch[0] };
    }
    return { kind: "ready" as const, topicName: "" };
  };

  const startIdeaAlign = () => {
    const trimmed = ideaText.trim();
    if (trimmed.length < 10) return;
    void run("align-idea", "prepare-idea-align", { idea: trimmed }).then((res) => {
      const plan = res?.result as unknown as GeoIdeaAlignPlan | undefined;
      if (!res?.ok || !plan?.topicKey) return;
      setAlignPlan(plan);
      setAlignOptimizedIdea(plan.optimizedIdea || trimmed);
      setAlignAudience(plan.defaultAudience || plan.audiences[0] || "");
      setAlignPoints((plan.rememberedPoints && plan.rememberedPoints.length > 0) ? plan.rememberedPoints : (plan.sellingPoints || []).slice(0, 3));
      setAlignDetail(plan.defaultCustomDetail || "");
      setAlignPhotoIds(plan.matchedPhotoIds || []);
      setAlignMediaChoice((plan.matchedPhotoIds || []).length > 0 ? "photo" : "ai");
    });
  };

  const handleUploadTopicPhotos = (target?: { topicKey: string; topicName: string; keywords: string[] }) => {
    const info = target || (alignPlan ? { topicKey: alignPlan.topicKey, topicName: alignPlan.topicName, keywords: alignPlan.keywords } : null);
    if (!info) return;
    void run("import-topic-media", "import-topic-media", info, "照片已存好，下次写同话题自动复用。").then((res) => {
      const importedIds = (res?.result as { importedIds?: string[] } | undefined)?.importedIds || [];
      if (!res?.ok || !importedIds.length || !alignPlan || alignPlan.topicKey !== info.topicKey) return;
      const merged = [...new Set([...importedIds, ...(alignPlan.matchedPhotoIds || [])])];
      const nextById = new Map<string, GeoMediaAsset>((res.state?.media?.assets || []).map((a) => [a.id, a]));
      const addedItems: GeoAlignPhotoItem[] = importedIds.map((pid) => {
        const a = nextById.get(pid);
        return {
          id: pid,
          label: a?.label || "已上传照片",
          visionSummary: a?.visionSummary || "",
          width: a?.width || 0,
          height: a?.height || 0,
          rotation: a?.rotation || 0,
          userTopicUpload: true,
          previewDataUrl: a?.previewDataUrl || ""
        };
      });
      setAlignPlan({
        ...alignPlan,
        matchedPhotoIds: merged,
        matchedPhotos: [...addedItems, ...(alignPlan.matchedPhotos || []).filter((p) => !importedIds.includes(p.id))],
        missingPhotos: false
      });
      setAlignPhotoIds((prev) => [...new Set([...importedIds, ...prev])]);
      setAlignMediaChoice("photo");
    });
  };

  const rotateAlignPhoto = (pid: string, deltaDeg: number) => {
    void run(`rot-${pid}-${deltaDeg}`, "rotate-media-asset", { assetId: pid, deltaDeg }, deltaDeg < 0 ? "已左转 90°。" : "已右转 90°。").then((res) => {
      const updated = res?.result as GeoAlignPhotoItem | undefined;
      if (!res?.ok || !updated?.id) return;
      setAlignPlan((prev) => prev ? {
        ...prev,
        matchedPhotos: (prev.matchedPhotos || []).map((p) => (p.id === updated.id ? { ...p, ...updated } : p))
      } : prev);
      setAlignLightbox((prev) => (prev && prev.id === updated.id ? { ...prev, ...updated } : prev));
    });
  };

  const deleteAlignPhoto = (pid: string, label: string) => {
    if (!window.confirm(`确定从 GEO 素材库删掉「${label || "这张图"}」？\n\n不会删除你电脑或网盘里的原文件，以后写文章也不再自动配它。`)) return;
    void run(`del-${pid}`, "delete-media-asset", { assetId: pid }, "已从素材库删掉，以后不再使用。").then((res) => {
      if (!res?.ok) return;
      setAlignPhotoIds((prev) => prev.filter((id) => id !== pid));
      setAlignPlan((prev) => {
        if (!prev) return prev;
        const nextIds = (prev.matchedPhotoIds || []).filter((id) => id !== pid);
        const nextPhotos = (prev.matchedPhotos || []).filter((p) => p.id !== pid);
        return { ...prev, matchedPhotoIds: nextIds, matchedPhotos: nextPhotos, missingPhotos: nextIds.length === 0 };
      });
      if (alignLightbox?.id === pid) setAlignLightbox(null);
    });
  };

  const confirmWriteFromIdea = (skipAlign = false) => {
    const trimmed = ideaText.trim();
    if (trimmed.length < 10) return;
    const payload = skipAlign || !alignPlan
      ? { idea: trimmed, platforms: selectedPlatforms }
      : {
        idea: trimmed,
        platforms: selectedPlatforms,
        alignment: {
          topicKey: alignPlan.topicKey,
          topicName: alignPlan.topicName,
          keywords: alignPlan.keywords,
          optimizedIdea: alignOptimizedIdea.trim() || trimmed,
          audience: alignAudience,
          sellingPoints: alignPoints,
          customDetail: alignDetail.trim(),
          mediaChoice: alignMediaChoice,
          selectedPhotoIds: alignMediaChoice === "photo" ? alignPhotoIds : [],
          saveAssetIds: true
        }
      };
    void run("write-from-idea", "write-from-idea", payload, selectedPlatforms.length > 1 ? `已按所选 ${selectedPlatforms.length} 个平台生成专属稿件。` : "已围绕你的想法写好新文章。").then((res) => {
      if (!res?.ok) return;
      setAlignPlan(null);
      const createdId = (res.result as { articleId?: string } | undefined)?.articleId;
      if (createdId && selectedPlatforms.length === 1) open({ kind: "article", id: createdId });
    });
  };

  const plan = state.plan;
  const ready = plan?.status === "ready";
  const confirmed = plan?.status === "confirmed";
  const writtenQuestionIds = new Set(state.articles.map((a) => a.questionId).filter(Boolean));
  const plannedPool = (state.plannedQuestionIds || [])
    .map((qid) => state.questions.find((q) => q.id === qid))
    .filter((q): q is NonNullable<typeof q> => Boolean(q) && !writtenQuestionIds.has(q!.id));
  const unwrittenFallback = sortedQuestions(state).filter((q) => !writtenQuestionIds.has(q.id));
  const orderedQuestions = plannedPool.length ? plannedPool : unwrittenFallback;
  const shownQuestions = orderedQuestions.slice(0, articleCount);

  return <section className="ga-tab" aria-label="写文章">
    <header className="ga-tab-head">
      <div className="ga-formula-bar" aria-label="生成数量预览">
        <h2 className="ga-h3-icon"><Sparkles size={20} strokeWidth={2.3} />批量生成</h2>
        <span className="ga-formula-pill"><FileText size={16} strokeWidth={2.3} />{articleCount} 题</span>
        <span className="ga-formula-op">×</span>
        <span className="ga-formula-marks">{selectedPlatforms.map((pid) => <Mark key={pid} look={PLATFORM_LOOK[pid] || GREY} size="md" title={platformLabelOf(pid)} />)}</span>
        <span className="ga-formula-op">=</span>
        <span className="ga-formula-pill is-strong">共写 {batchTotalArticles} 篇</span>
        <span className="ga-formula-pill"><Clock size={15} strokeWidth={2.3} />约 {batchEstMin} 分钟</span>
      </div>
      <div className="ga-actions">
        <button type="button" className="ga-btn sm is-quiet" title="已记住的专属照片与卖点" onClick={() => setVaultOpen((v) => !v)}><Star size={16} strokeWidth={2.3} />记住 {vaultCount + vaultPhotoCount}</button>
        <div className="ga-count-picker" role="group" aria-label="选择本次题目数">
          {[1, 2, 3, 5].map((n) => (
            <button key={n} type="button" className={`ga-count-pill${articleCount === n ? " is-on" : ""}`} disabled={busy} onClick={() => updateCount(n)}>{n}</button>
          ))}
          <label className="ga-count-custom" title="自定义题目数（1–15 题）">
            <input type="number" min={1} max={15} value={articleCount} disabled={busy} onChange={(e) => updateCount(Number(e.target.value))} aria-label="自定义题目数" />
            <span>题</span>
          </label>
        </div>
        <button type="button" className="ga-btn sm" disabled={busy || !selectedPlatforms.length} title={`按 ${articleCount} 题 × ${selectedPlatforms.length} 平台生成专属稿件`} onClick={() => void run("plan", "plan-week", { questionCount: articleCount, count: articleCount, platforms: selectedPlatforms, autoSuggestIfEmpty: true, autoExpandQuestions: true }, `四位专家已开工写 ${batchTotalArticles} 篇分平台专稿（预计约 ${batchEstMin} 分钟）。`)}><Send size={17} strokeWidth={2.3} /><strong>生成 {batchTotalArticles} 篇</strong></button>
      </div>
    </header>

    <div className="ga-platform-picker" role="group" aria-label="预选目标平台">
      <b><Send size={17} strokeWidth={2.3} /><span>发布平台：</span></b>
      <div className="ga-choice-list">
        {ALL_TARGET_PLATFORMS.map((plat) => {
          const isOn = selectedPlatforms.includes(plat.id);
          const isOnline = onlineAutoPlatforms.includes(plat.id);
          return <button key={plat.id} type="button" className={`ga-choice-pill ga-plat-pill${isOn ? " is-on" : ""}`} disabled={busy} onClick={() => toggleTargetPlatform(plat.id)}>
            <Mark look={PLATFORM_LOOK[plat.id] || GREY} size="md" />
            <span>{plat.name}</span>
            {plat.auto ? <i className={`ga-dot is-${isOnline ? "ok" : "warn"}`} title={isOnline ? "已登录" : "待扫码"} /> : <Copy size={14} strokeWidth={2.3} />}
          </button>;
        })}
      </div>
    </div>

    <GeoExpertStudioStage state={state} run={run} alwaysShow />
    <MediaLibraryBar state={state} run={run} busy={busy} onCuratedChange={onCuratedChange} />

    {vaultOpen && <section className="ga-card ga-vault-card">
      <div className="ga-row-head">
        <h3 style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><Star size={16} />已记住的专属照片与卖点</h3>
        <button type="button" className="ga-btn sm is-quiet" onClick={() => setVaultOpen(false)}><X size={14} />收起</button>
      </div>
      {vaultCount === 0 && vaultPhotoCount === 0
        ? <p className="ga-muted">还没有记住的内容。传过专属照片或勾选过卖点写完一篇后，这里会自动存好，下次写同话题直接带出。</p>
        : <div className="ga-vault-list">
          {vaultEntries.filter((t) => (t.assetIds?.length || 0) > 0 || (t.sellingPoints?.length || 0) > 0 || t.customDetail).map((entry) => (
            <div key={entry.topicKey} className="ga-vault-item">
              <div className="ga-row-head">
                <b>话题：{entry.topicName}{entry.audience ? `（默认写给：${entry.audience}）` : ""}</b>
                <button type="button" className="ga-link" disabled={busy} onClick={() => void run(`clr-${entry.topicKey}`, "clear-topic-vault", { topicKey: entry.topicKey }, "已清除这个话题的记忆。")}>清掉记忆</button>
              </div>
              {entry.sellingPoints?.length > 0 && <small className="ga-muted">记住的卖点：{entry.sellingPoints.join("、")}{entry.customDetail ? `（${entry.customDetail}）` : ""}</small>}
              {(entry.assetIds?.length || 0) > 0 && <small className="ga-muted">专属照片：{entry.assetIds.length} 张（同话题写稿优先复用）</small>}
            </div>
          ))}
        </div>}
    </section>}

    {state.aiPending.length > 0 && <section className="ga-card ga-pending-warn" role="alert">
      <div className="ga-row-head">
        <div>
          <b>上次请求网络超时，结果未确认</b>
          <p className="ga-muted">{state.aiPending[0].label}。为避免重复扣算力，系统没有自动重发。</p>
        </div>
        <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => void run("retry-ai", "retry-ai", { id: state.aiPending[0].id }, "已解锁，可以重新生成。")}>确认未出稿，解锁重试</button>
      </div>
    </section>}

    <section className="ga-card">
      <div className="ga-row-head">
        <div>
          <h3>✍️ 按我的想法写一篇</h3>
          <small className="ga-muted">写下你想讲的核心观点，点下面按钮，小睿会先跟你核对 3 件小事再动笔。</small>
        </div>
      </div>
      <textarea
        className="ga-textarea"
        rows={3}
        maxLength={2000}
        value={ideaText}
        disabled={busy}
        onChange={(e) => { setIdeaText(e.target.value); if (alignPlan) setAlignPlan(null); }}
        placeholder="例如：很多客户一上来只比单价，其实先算清后期耗材、人工和维护成本，选对合作方案反而省心省钱…"
      />
      <div className="ga-row-head" style={{ marginTop: 8 }}>
        <small className="ga-muted">{ideaText.trim().length} / 2000 字（至少 10 字）· 将按上方已选 {selectedPlatforms.length} 个平台生成 {selectedPlatforms.length} 篇专稿（预计约 {ideaEstMin} 分钟）</small>
        <button
          type="button"
          className="ga-btn sm"
          disabled={busy || ideaText.trim().length < 10 || ideaText.trim().length > 2000 || !selectedPlatforms.length}
          onClick={startIdeaAlign}
        >
          <Sparkles size={14} /><strong>{state.busy === "aligning" ? "正在读你的想法…" : `按这个想法写 ${selectedPlatforms.length} 篇专稿`}</strong>
        </button>
      </div>

      {alignPlan && <div className="ga-align-box">
        <div className="ga-row-head">
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <b>小睿先跟你确认 3 件事</b>
            <span className="ga-pill is-scheduled">根据「{alignPlan.topicName}」生成</span>
            {alignPlan.hasRemembered && <span className="ga-pill is-public"><Star size={12} />已带出上次记住的内容</span>}
          </div>
          <button type="button" className="ga-link" disabled={busy} onClick={() => confirmWriteFromIdea(true)}>不用问了，直接写</button>
        </div>

        <div className="ga-align-row">
          <div className="ga-align-label"><Sparkles size={15} /><span>{alignPlan.wasOptimized ? "已优化为客观表述（可微调）" : "本篇核心立意（可微调）"}</span></div>
          <textarea
            className="ga-textarea"
            rows={2}
            maxLength={2000}
            value={alignOptimizedIdea}
            disabled={busy}
            onChange={(e) => setAlignOptimizedIdea(e.target.value)}
          />
          {alignPlan.optimizeNote && <small className="ga-muted">{alignPlan.optimizeNote}</small>}
        </div>

        <div className="ga-align-row">
          <div className="ga-align-label"><Users size={15} /><span>1. 这篇主要写给谁看？</span></div>
          <div className="ga-choice-list">
            {alignPlan.audiences.map((aud) => (
              <button key={aud} type="button" className={`ga-choice-pill${alignAudience === aud ? " is-on" : ""}`} onClick={() => setAlignAudience(aud)}>{aud}</button>
            ))}
          </div>
        </div>

        <div className="ga-align-row">
          <div className="ga-align-label"><Bookmark size={15} /><span>2. 勾几个真实卖点（答一次自动记住，小书签＝下次不用重填）</span></div>
          <div className="ga-choice-list">
            {alignPlan.sellingPoints.map((pt) => {
              const isOn = alignPoints.includes(pt);
              const isSaved = alignPlan.rememberedPoints.includes(pt);
              return <button key={pt} type="button" className={`ga-choice-pill${isOn ? " is-on" : ""}${isSaved && !isOn ? " is-saved" : ""}`} onClick={() => setAlignPoints((prev) => (prev.includes(pt) ? prev.filter((x) => x !== pt) : [...prev, pt]))}>
                {isSaved && <Star size={12} />}{pt}
              </button>;
            })}
          </div>
          <input value={alignDetail} onChange={(e) => setAlignDetail(e.target.value)} placeholder={`${alignPlan.detailLabel}：${alignPlan.detailHint}`} />
        </div>

        <div className="ga-align-row">
          <div className="ga-row-head">
            <div className="ga-align-label"><ImageIcon size={15} /><span>3. 这篇文章怎么配图？</span></div>
            {alignPlan.matchedPhotoIds.length > 0 && <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => setAlignMediaChoice((m) => (m === "ai" ? "photo" : "ai"))}>{alignMediaChoice === "ai" ? "改回用实拍图" : "改用 AI 封面"}</button>}
          </div>

          {alignPlan.matchedPhotoIds.length === 0 ? <>
            <p className="ga-note">素材库里没找到「{alignPlan.topicName}」的实拍照片，选一种方式：</p>
            <div className="ga-media-opt-grid">
              <button type="button" className="ga-media-opt" disabled={busy} onClick={() => handleUploadTopicPhotos()}>
                <ImageIcon size={20} />
                <span><b>从电脑选 1～3 张照片</b><small>传一次自动存好，下次写同话题直接复用</small></span>
              </button>
              <button type="button" className={`ga-media-opt${alignMediaChoice === "ai" ? " is-on" : ""}`} disabled={busy} onClick={() => setAlignMediaChoice("ai")}>
                <Sparkles size={20} />
                <span><b>手头没照片，让 AI 配封面图</b><small>正文只放对比表，绝不硬塞无关机器照片</small></span>
              </button>
            </div>
          </> : alignMediaChoice === "ai" ? (
            <p className="ga-muted">已选：首屏由 AI 生成 16:9 定制封面图（正文不塞无关照片）。</p>
          ) : <>
            <div className="ga-align-photo-grid">
              {alignPlan.matchedPhotoIds.map((pid) => {
                const direct = (alignPlan.matchedPhotos || []).find((p) => p.id === pid);
                const snapAsset = mediaAssetsById.get(pid);
                const item: GeoAlignPhotoItem | null = direct || (snapAsset ? {
                  id: snapAsset.id,
                  label: snapAsset.label,
                  visionSummary: snapAsset.visionSummary,
                  width: snapAsset.width,
                  height: snapAsset.height,
                  rotation: snapAsset.rotation,
                  userTopicUpload: snapAsset.userTopicUpload,
                  previewDataUrl: snapAsset.previewDataUrl
                } : null);
                if (!item) return null;
                const isOn = alignPhotoIds.includes(pid);
                return <div key={pid} className={`ga-align-photo${isOn ? " is-on" : ""}`}>
                  <div className="ga-align-stage" onClick={() => setAlignPhotoIds((prev) => (prev.includes(pid) ? prev.filter((x) => x !== pid) : [...prev, pid]))}>
                    {item.previewDataUrl && <img src={item.previewDataUrl} alt={item.visionSummary || item.label} style={item.rotation ? { transform: `rotate(${item.rotation}deg)` } : undefined} />}
                    <span className={`ga-align-tag${item.userTopicUpload ? " is-saved" : ""}`}>{item.userTopicUpload ? "★ 上次传过" : "素材库已有"}{isOn ? " · 已选" : ""}</span>
                    <button type="button" className="ga-align-del" disabled={busy} title="从 GEO 素材库删掉" onClick={(e) => { e.stopPropagation(); deleteAlignPhoto(pid, item.visionSummary || item.label); }}><Trash2 size={12} /></button>
                  </div>
                  <div className="ga-align-cap" title={item.visionSummary || item.label}>{item.visionSummary || item.label}</div>
                  <div className="ga-align-actions">
                    <button type="button" disabled={busy} onClick={() => rotateAlignPhoto(pid, -90)}><RotateCcw size={12} />左转</button>
                    <button type="button" disabled={busy} onClick={() => rotateAlignPhoto(pid, 90)}><RotateCw size={12} />右转</button>
                    <button type="button" onClick={() => setAlignLightbox(item)}><ZoomIn size={12} />放大</button>
                  </div>
                </div>;
              })}
              <button type="button" className="ga-align-add" disabled={busy} onClick={() => handleUploadTopicPhotos()}><Plus size={18} /><span>再从电脑加照片</span></button>
            </div>
            {alignLightbox && createPortal(<div className="ga-portal">
              <div className="ga-lightbox-backdrop" onClick={() => setAlignLightbox(null)}>
                <div className="ga-lightbox-card" role="dialog" aria-modal="true" aria-label="查看大图" onClick={(e) => e.stopPropagation()}>
                  <div className="ga-row-head">
                    <b>{alignLightbox.visionSummary || alignLightbox.label}（{alignLightbox.width}×{alignLightbox.height}）</b>
                    <button type="button" className="ga-icon" aria-label="关闭大图" onClick={() => setAlignLightbox(null)}><X size={18} /></button>
                  </div>
                  <div className="ga-lightbox-stage">
                    <img src={alignLightbox.previewDataUrl} alt={alignLightbox.visionSummary || alignLightbox.label} style={alignLightbox.rotation ? { transform: `rotate(${alignLightbox.rotation}deg)` } : undefined} />
                  </div>
                  <div className="ga-row-head" style={{ justifyContent: "flex-end", gap: 8 }}>
                    <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => rotateAlignPhoto(alignLightbox.id, -90)}><RotateCcw size={14} />左转 90°</button>
                    <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => rotateAlignPhoto(alignLightbox.id, 90)}><RotateCw size={14} />右转 90°</button>
                    <button type="button" className="ga-btn sm is-quiet" style={{ color: "#b91c1c" }} disabled={busy} onClick={() => deleteAlignPhoto(alignLightbox.id, alignLightbox.visionSummary || alignLightbox.label)}><Trash2 size={14} />从素材库删掉</button>
                  </div>
                </div>
              </div>
            </div>, document.body)}
          </>}
        </div>

        <div className="ga-row-head" style={{ justifyContent: "flex-end", gap: 8 }}>
          <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => setAlignPlan(null)}>收起</button>
          <button type="button" className="ga-btn sm" disabled={busy} onClick={() => confirmWriteFromIdea(false)}><Check size={14} /><strong>确认，开始写这篇文章</strong></button>
        </div>
      </div>}
    </section>

    <section className="ga-card">
      <div className="ga-row-head">
        <div>
          <h3>本次准备写的 {shownQuestions.length || articleCount} 个客户问题</h3>
          <small className="ga-muted">AI 会站在客户提问角度逐篇作答；缺照片的行可以直接点「选照片」或「用AI封面」。</small>
        </div>
        <button type="button" className="ga-btn sm is-quiet" disabled={busy} title="结合公司资料和最新图片，重新生成一批新的客户问题" onClick={() => void run("suggest-from-latest", "suggest-questions", { countNeeded: articleCount, refreshBatch: true }, "已为你重新换了一批新的客户问题。")}><RefreshCw size={14} /><strong>重新生成这批客户问题</strong></button>
      </div>
      {shownQuestions.length > 0 ? <ol className="ga-qpreview-list">
        {shownQuestions.map((q, idx) => {
          const mediaSt = questionMediaStatus(q.text, q.id);
          return <li key={q.id} className="ga-qpreview-item">
            <span className="ga-qpreview-num">{idx + 1}</span>
            <Tag group={q.group} />
            <span className="ga-qpreview-text" title={q.text}>{q.text}</span>
            {mediaSt.kind === "vault" && <span className="ga-pill is-public" title="已自动复用你上传过的专属照片"><Star size={11} />专属图</span>}
            {mediaSt.kind === "ai" && <span className="ga-pill is-scheduled">AI封面</span>}
            {mediaSt.kind === "missing" && <span className="ga-qpreview-fix">
              <span className="ga-pill is-warn">缺图</span>
              <button type="button" className="ga-link" disabled={busy} onClick={() => handleUploadTopicPhotos({ topicKey: `q_${q.id.slice(0, 8)}`, topicName: mediaSt.topicName, keywords: [mediaSt.topicName] })}>选照片</button>
              <button type="button" className="ga-link" disabled={busy} onClick={() => void run(`bai-${q.id}`, "set-batch-topic-media-mode", { questionId: q.id, mode: "ai" }, "已为这个问题设为 AI 封面。")}>AI封面</button>
            </span>}
            <button type="button" className="ga-icon" aria-label={`移除问题：${q.text}`} title="不想写这个，点此换下一个" disabled={busy} onClick={() => void run(`rq-${q.id}`, "remove-question", { id: q.id })}><X size={14} /></button>
          </li>;
        })}
      </ol> : state.questions.length > 0 ? <p className="ga-muted">现有 {state.questions.length} 个客户问题都已生成过文章（已自动跳过），点右上角「重新生成这批客户问题」、在下方输入新问题，或直接点「开始写 {batchTotalArticles} 篇」自动出新题。</p> : <p className="ga-muted">还没有客户问题，点右上角「重新生成这批客户问题」或直接点「开始写 {articleCount} 篇」，AI 会自动帮你出好题。</p>}
      <AddQuestion run={run} busy={busy} placeholder="自己输入一个客户常问的问题（回车后优先排入本次第 1 篇），例如：本地选靠谱厂家合作要先核对哪几项" />
    </section>

    {plan && (() => {
      const pendingReadyCount = ready ? plan.items.filter((it) => !it.status || ["failed", "cancelled"].includes(it.status)).length : 0;
      if (ready && pendingReadyCount === 0) return null;
      return <section className="ga-card">
      <div className="ga-row-head">
        <h3>{ready ? `待确认发布计划（${pendingReadyCount} 篇）` : confirmed ? "本周已排期文章" : plan.status === "writing" ? "正在生成文章…" : "上次生成结果"}</h3>
        {ready && <div className="ga-actions">
          <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => { if (window.confirm("放弃这一批？写好的文章仍保留在下方列表。")) void run("discard", "discard-plan", {}, "这一批放弃了。"); }}>放弃这一批</button>
          <button type="button" className="ga-btn sm" disabled={busy || !pendingReadyCount} onClick={() => { if (window.confirm(`确认将剩余这 ${pendingReadyCount} 篇按排期自动加入发布队列？\n\n（如果想立刻发其中某篇，直接点那一行右侧的「立即发布」即可）`)) void run("confirm-plan", "confirm-plan", {}, "已全部按排期加入发布队列。"); }}>全部按排期自动发</button>
        </div>}
      </div>
      {plan.message && <p className="ga-note">{plan.message}</p>}
      <ul className="ga-plan">{plan.items.map((item) => <PlanItemRow key={item.id} item={item} state={state} ready={Boolean(ready)} confirmed={Boolean(confirmed)} busy={busy} run={run} open={open} />)}</ul>
    </section>;
    })()}

    <section className="ga-card">
      {(() => {
        const summaries = new Map(state.articles.map((a) => [a.id, articlePublishSummary(state, a.id)]));
        const publishedCount = state.articles.filter((a) => summaries.get(a.id)?.status === "public").length;
        const failedCount = state.articles.filter((a) => (summaries.get(a.id)?.failedCount || 0) > 0).length;
        const protectedSet = new Set(["public", "scheduled", "queued", "running", "reviewing", "unknown"]);
        const totalUnpublishedCount = state.articles.length - publishedCount;
        const cleanableUnpublishedCount = state.articles.filter((a) => !protectedSet.has(summaries.get(a.id)?.status || "none") && (summaries.get(a.id)?.publicCount || 0) === 0).length;
        const latestBatchId = state.articles.find((a) => a.batchGroupId)?.batchGroupId || "";
        const latestBatchArticles = latestBatchId ? state.articles.filter((a) => a.batchGroupId === latestBatchId) : [];
        const latestBatchAutoUnpub = latestBatchArticles.filter((a) => a.targetPlatform && a.targetPlatform !== "wechat_mp" && !protectedSet.has(summaries.get(a.id)?.status || "none"));
        const latestBatchWechat = latestBatchArticles.filter((a) => a.targetPlatform === "wechat_mp");
        return <>
          <div className="ga-row-head">
            <div>
              <h3>已生成文章库（{state.articles.length} 篇）</h3>
              {state.articles.length > 0 && <small className="ga-muted">
                已发布 {publishedCount} 篇 · 未发布 {totalUnpublishedCount} 篇
              </small>}
            </div>
            <div className="ga-actions">
              {failedCount > 0 && <button type="button" className="ga-btn sm is-now" disabled={busy} onClick={() => { if (window.confirm(`确定重新发布这 ${failedCount} 篇刚才没发成功的文章？`)) void run("retry-all-failed", "retry-failed-publish", { allFailed: true }, "已开始重新发布失败文章！"); }}>重发失败（{failedCount}）</button>}
              {state.publications.length > 0 && onOpenPublish && <button type="button" className="ga-btn sm is-quiet" onClick={onOpenPublish}>查看发布记录</button>}
              {cleanableUnpublishedCount > 0 && <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => { if (window.confirm(`确定一键清理这 ${cleanableUnpublishedCount} 篇未发布的文章？\n\n（已发布或排期中的文章会保留）`)) void run("clear-unpub", "remove-articles", { mode: "unpublished" }, "已清理未发布的文章。"); }}><Trash2 size={14} />清理未发布（{cleanableUnpublishedCount}）</button>}
              {state.articles.length > 0 && <button type="button" className="ga-btn sm is-ghost" disabled={busy} onClick={() => { if (window.confirm(`确定清空文章库里的全部 ${state.articles.length} 篇文章？\n\n（正在发布中的会自动跳过，已发到头条/知乎等平台的文章不受影响）`)) void run("clear-all", "remove-articles", { mode: "all" }, "已清空文章库。"); }}>清空全部</button>}
            </div>
          </div>
          {latestBatchArticles.length > 0 && (latestBatchAutoUnpub.length > 0 || latestBatchWechat.length > 0) && <div className="ga-batch-bar">
            <span><b>最新一组分平台专稿（{latestBatchArticles.length} 篇）</b>：自动一一对应各自平台账号，绝不串台</span>
            <div className="ga-actions">
              {latestBatchAutoUnpub.length > 0 && <button type="button" className="ga-btn sm" disabled={busy} onClick={() => { if (window.confirm(`确认一键把这 ${latestBatchAutoUnpub.length} 篇专稿分别发布到各自对应的平台账号？`)) void run("batch-pub", "publish-batch-matched", { batchGroupId: latestBatchId }, "已按平台一一对应加入发布队列！"); }}><Send size={14} /><strong>一键对应发布各平台（{latestBatchAutoUnpub.length}）</strong></button>}
              {latestBatchWechat.length > 0 && <button type="button" className="ga-btn sm is-quiet" disabled={busy} onClick={() => void run("copy-wx-batch", "copy-wechat-article", { id: latestBatchWechat[0].id }, "已复制公众号专稿排版，打开微信公众平台直接粘贴即可！")}><Copy size={14} />复制公众号专稿</button>}
            </div>
          </div>}
          {state.articles.length ? <ul className="ga-artlist">{state.articles.slice(0, 50).map((article) => {
            const pubInfo = summaries.get(article.id) || { status: "none", label: "未发布", reason: "", publicationId: "", failedCount: 0, publicCount: 0, failedChannels: [] };
            const canRetry = pubInfo.failedCount > 0 && Boolean(pubInfo.publicationId);
            const slots = article.mediaSlots || [];
            const photoCount = slots.filter((s) => s.kind === "library" || s.kind === "ai").length;
            const chartCount = slots.filter((s) => s.kind === "chart" || s.kind === "table_card").length;
            const statusKey: GeoPublication["status"] = pubInfo.status === "none" ? "scheduled" : pubInfo.status;
            return <li key={article.id} className={canRetry ? "ga-art-card has-retry" : undefined}>
              <button type="button" onClick={() => open({ kind: "article", id: article.id })}>
                <span className="ga-art-head">
                  <span className="ga-art-title-wrap">
                    {article.targetPlatform && <Mark look={PLATFORM_LOOK[article.targetPlatform] || GREY} size="md" title={platformLabelOf(article.targetPlatform)} />}
                    <b>{article.title}</b>
                  </span>
                  {article.targetPlatform === "wechat_mp" && pubInfo.status === "none"
                    ? <span className="ga-status-badge is-scheduled" title="待复制发公众号" aria-label="待复制"><Copy size={16} strokeWidth={2.3} /><span>待复制</span></span>
                    : <PubStatusBadge status={statusKey} reason={pubInfo.reason} />}
                </span>
                <span className="ga-art-metrics">
                  <span title="正文字数"><FileText size={15} strokeWidth={2.2} />{article.body.length} 字</span>
                  {photoCount > 0 && <span title={`${photoCount} 张实拍/配图`}><ImageIcon size={15} strokeWidth={2.2} />{photoCount} 图</span>}
                  {chartCount > 0 && <span title={`${chartCount} 张专业图表`}><BarChart3 size={15} strokeWidth={2.2} />{chartCount} 表</span>}
                  <span title={when(article.updatedAt || article.createdAt)}><Clock size={15} strokeWidth={2.2} />{dayName(article.updatedAt || article.createdAt)}</span>
                </span>
                {article.question && <small className="ga-art-q" title={article.question}>{article.question}</small>}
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
  const timeText = item.status === "scheduled" ? `计划 ${when(item.dueAt)}` : when(item.finishedAt || item.clickedAt || item.confirmedAt);
  return <li className="ga-rec" title={item.status === "public" || item.status === "reviewing" ? "已发布" : (item.reason || STATUS_TEXT[item.status])}>
    <Mark look={PLATFORM_LOOK[item.platform] || GREY} />
    <div className="ga-rec-main">
      <b>《{item.title}》</b>
      {inlineReason && <small className="ga-rec-reason">{inlineReason}</small>}
    </div>
    <div className="ga-rec-meta">
      <span className="ga-rec-chip">{channelName(state, item.platform)} · {item.accountLabel}</span>
      {timeText && <span className="ga-rec-chip is-time"><Clock size={15} strokeWidth={2.3} />{timeText}</span>}
    </div>
    <div className="ga-rec-status">
      <PubStatusBadge status={item.status} reason={item.reason} detail={item.detail} />
      {item.lookupEnded && item.status === "unknown" && <span className="ga-resolve">
        <button type="button" className="ga-act-btn is-ok" title="平台已发出（标记成功）" aria-label="标记为已发出" disabled={busy} onClick={() => void run(`ok-${item.id}`, "resolve-publication", { id: item.id, outcome: "public" }, "已标记为成功。")}><Check size={15} strokeWidth={2.6} />已发出</button>
        <button type="button" className="ga-act-btn is-bad" title="平台未发出（标记失败以便重发）" aria-label="标记为未发出" disabled={busy} onClick={() => void run(`no-${item.id}`, "resolve-publication", { id: item.id, outcome: "failed" }, "已标记为未发出。")}><X size={15} strokeWidth={2.6} />未发出</button>
      </span>}
    </div>
    <span className="ga-rec-actions">
      {item.url && <button type="button" className="ga-act-btn" title="打开已发文章" aria-label="打开已发文章" disabled={busy} onClick={() => void run(`o-${item.id}`, "open-link", { id: item.id })}><ExternalLink size={16} strokeWidth={2.3} />看文章</button>}
      {verifyAccountId && <button type="button" className="ga-act-btn" title="打开平台作品后台核实" aria-label="打开平台作品后台核实" disabled={busy} onClick={() => void run(`works-${verifyAccountId}`, "account-login", { id: verifyAccountId, target: "works" }, `已打开「${item.accountLabel || channelName(state, item.platform)}」作品管理后台，核实完直接关掉窗口即可。`)}><Eye size={16} strokeWidth={2.3} />后台核实</button>}
      {(item.status === "public" || item.status === "reviewing") && verifyAccountId && <button type="button" className="ga-act-btn" title="已在平台删掉旧稿，重新发布" aria-label="已在平台删掉旧稿，重新发布" disabled={busy} onClick={() => { if (window.confirm(`确认你已经在${channelName(state, item.platform)}后台把旧的那篇《${item.title}》删掉了？\n\n确认后将为你重新发布一篇新的。`)) void run(`repub-${item.id}`, "republish-after-delete", { id: item.id }, "已开始重新发布新的一篇！"); }}><RotateCcw size={16} strokeWidth={2.3} />删后重发</button>}
      {item.status === "scheduled" ? <>
        <button type="button" className="ga-act-btn is-now" title="立即发布" aria-label="立即发布" disabled={busy} onClick={() => { if (window.confirm(`不等原定排期，现在立即将《${item.title}》公开发布出去？`)) void run(`pubnow-${item.id}`, "publish-scheduled-now", { id: item.id }, "已转为立即发布，马上发出！"); }}><Send size={16} strokeWidth={2.3} />立即发布</button>
        <button type="button" className="ga-act-btn" title="取消排期" aria-label="取消排期" disabled={busy} onClick={() => void run(`c-${item.id}`, "cancel-scheduled", { id: item.id }, "这一篇不发了。")}><X size={16} strokeWidth={2.3} />取消</button>
      </> : item.status === "failed" ? (
        <button type="button" className="ga-act-btn is-now" title="重新发布" aria-label="重新发布" disabled={busy} onClick={() => void run(`retry-${item.id}`, "retry-failed-publish", { id: item.id }, "已开始重新发布这一篇！")}><RotateCcw size={16} strokeWidth={2.3} />重新发布</button>
      ) : null}
    </span>
  </li>;
}

function GeoPublishTab({ state, run, busy, open }: { state: GeoState; run: Run; busy: boolean; open: Open }) {
  const [filter, setFilter] = useState<"all" | "public" | "unpublished">("all");
  const scheduledRows = state.publications.filter((item) => item.status === "scheduled" || item.status === "queued" || item.status === "running");
  const publicRows = state.publications.filter((item) => item.status === "public" || item.status === "reviewing");
  const unpublishedRows = state.publications.filter((item) => item.status !== "public" && item.status !== "reviewing");
  const rows = [...state.publications].reverse().filter((item) => {
    if (filter === "public") return item.status === "public" || item.status === "reviewing";
    if (filter === "unpublished") return item.status !== "public" && item.status !== "reviewing";
    return true;
  });
  const plan = state.plan;
  const planReady = plan?.status === "ready";
  const planWriting = plan?.status === "writing";
  const readyAccounts = publishingAccounts(state);

  return <section className="ga-tab" aria-label="批量确认发布">
    <header className="ga-tab-head">
      <div className="ga-tab-title-row">
        <h2 className="ga-h3-icon"><Send size={16} />批量确认发布</h2>
        <span className="ga-pill is-public" title="可用发布账号"><Users size={12} />{readyAccounts.length}</span>
      </div>
      <div className="ga-actions">
        {state.pausedToday && scheduledRows.length > 0 && <button type="button" className="ga-btn sm" disabled={busy} onClick={() => void run("resume", "resume-schedule", {}, "好的，接着发。")}>继续今日发布</button>}
        <button type="button" className="ga-btn sm is-quiet" onClick={() => open({ kind: "paste" })}><Plus size={14} />粘贴文章</button>
      </div>
    </header>

    <div className="ga-pub-kpis" role="group" aria-label="发布状态筛选">
      {([
        ["all", "全部记录", state.publications.length, <Layers size={20} strokeWidth={2.3} key="i" />],
        ["public", "已发布", publicRows.length, <CheckCircle2 size={20} strokeWidth={2.3} key="i" />],
        ["unpublished", "未发布", unpublishedRows.length, <Clock size={20} strokeWidth={2.3} key="i" />],
      ] as const).map(([key, label, count, icon]) => (
        <button key={key} type="button" className={`ga-pub-kpi${filter === key ? " is-active" : ""}`} aria-pressed={filter === key} onClick={() => setFilter(key)}>
          <span className="ga-stat-label">{icon}{label}</span>
          <strong>{count}</strong>
        </button>
      ))}
    </div>

    <div className="ga-flow-strip" aria-label="自动发布时间与平台对应AI">
      <div className="ga-schedule-card">
        <i className="ga-schedule-icon" aria-hidden="true"><Clock size={24} strokeWidth={2.5} /></i>
        <div>
          <strong>每天 08:00–22:00 自动发布</strong>
          <span>每号每天最多 {state.usage.publishLimit} 篇 · 开着软件按点发</span>
        </div>
      </div>
      <div className="ga-route-card">
        <span className="ga-route-node"><Mark look={PLATFORM_LOOK.toutiao} size="md" title="今日头条" /><b>头条</b></span>
        <ArrowRight size={18} strokeWidth={2.6} className="ga-route-arrow" />
        <span className="ga-route-node"><Mark look={ENGINE_LOOK.doubao} size="md" title="豆包" /><b>豆包</b></span>
      </div>
      <div className="ga-route-card">
        <span className="ga-route-node"><Mark look={PLATFORM_LOOK.zhihu} size="md" title="知乎" /><b>知乎</b></span>
        <ArrowRight size={18} strokeWidth={2.6} className="ga-route-arrow" />
        <span className="ga-route-node"><Mark look={ENGINE_LOOK.deepseek} size="md" title="DeepSeek" /><b>DeepSeek</b></span>
      </div>
      <div className="ga-route-card">
        <span className="ga-route-node"><Mark look={PLATFORM_LOOK.baijiahao} size="md" title="百家号" /><Mark look={PLATFORM_LOOK.sohu} size="md" title="搜狐号" /><b>百家·搜狐</b></span>
        <ArrowRight size={18} strokeWidth={2.6} className="ga-route-arrow" />
        <span className="ga-route-node"><Mark look={ENGINE_LOOK.qianwen} size="md" title="千问" /><b>千问</b></span>
      </div>
      <div className="ga-route-card">
        <span className="ga-route-node"><Mark look={PLATFORM_LOOK.wechat_mp} size="md" title="公众号" /><b>公众号</b></span>
        <ArrowRight size={18} strokeWidth={2.6} className="ga-route-arrow" />
        <span className="ga-route-node"><Mark look={ENGINE_LOOK.yuanbao} size="md" title="元宝" /><b>元宝</b></span>
      </div>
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
