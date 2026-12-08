import { useEffect, useRef, useState } from 'react';
import { BookOpen, Clock3, Film, FolderOpen, Image, MessageCircle, Play, RefreshCw, Search, Smartphone, Target, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { Tutorial, TutorialCatalog, TutorialCategory, TutorialTopic } from './tutorials-types';
import { SpeedVideo } from './SpeedVideo';
import './TutorialsPage.css';

const CATEGORIES = [
  { id: 'short-video' as const, label: '短视频获客', icon: Film },
  { id: 'wechat' as const, label: '微信拓客', icon: MessageCircle },
  { id: 'accounts' as const, label: '账号矩阵', icon: Smartphone },
  { id: 'business' as const, label: 'GEO精准获客', icon: Target },
  { id: 'product-detail' as const, label: '产品详情图', icon: Image },
  { id: 'materials' as const, label: '场景素材库', icon: FolderOpen }
];
const duration = (value: number) => `${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, '0')}`;

export function TutorialsPage({ category: initialCategory = 'short-video', topic: initialTopic = '', compact = false }: {
  category?: TutorialCategory; topic?: TutorialTopic | ''; compact?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [catalog, setCatalog] = useState<TutorialCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');
  const [selection, setSelection] = useState<Tutorial | null>(null);
  const [videoUrl, setVideoUrl] = useState('');
  const [preparing, setPreparing] = useState(false);
  const [progress, setProgress] = useState(0);
  const request = useRef(0);
  const activeId = useRef('');
  const mounted = useRef(true);
  const player = useRef<HTMLDivElement>(null);

  async function load(refresh = true) {
    setLoading(true);
    try {
      const result = await window.xiaoxiTutorials?.list({ refresh });
      if (!mounted.current) return;
      if (!result?.ok || !result.data) { setNotice(result?.error || '教程服务暂时不可用，请稍后刷新。'); return; }
      setCatalog(result.data);
      setNotice(result.data.offline ? '暂未连接教程服务；已准备的教程仍可播放。' : '');
    } catch { if (mounted.current) setNotice('教程未刷新，请检查网络后重试。'); }
    finally { if (mounted.current) setLoading(false); }
  }
  useEffect(() => {
    mounted.current = true;
    void load(false).then(() => { if (mounted.current) void load(true); });
    const unsubscribe = window.xiaoxiTutorials?.onProgress(value => { if (value.id === activeId.current) setProgress(value.percent); });
    return () => { mounted.current = false; request.current++; unsubscribe?.(); if (activeId.current) void window.xiaoxiTutorials?.cancel(activeId.current); };
  }, []);

  function closePlayer() {
    request.current++;
    if (activeId.current) void window.xiaoxiTutorials?.cancel(activeId.current);
    activeId.current = '';
    setSelection(null); setVideoUrl(''); setPreparing(false);
  }
  async function play(item: Tutorial) {
    const current = ++request.current;
    if (activeId.current && activeId.current !== item.id) await window.xiaoxiTutorials?.cancel(activeId.current);
    if (!mounted.current || request.current !== current) return;
    activeId.current = item.id;
    setSelection(item); setVideoUrl(''); setProgress(0); setPreparing(true); setNotice('');
    try {
      const result = await window.xiaoxiTutorials?.play(item.id);
      if (!mounted.current || request.current !== current) return;
      if (!result?.ok || !result.data) setNotice(result?.error || '这段教程暂时无法播放，请重试。');
      else { setVideoUrl(result.data.url); setCatalog(previous => previous ? { ...previous, items: previous.items.map(row => row.id === item.id ? { ...row, availableOffline: true } : row) } : previous); }
    } catch { if (mounted.current && request.current === current) setNotice('这段教程暂时无法播放，请重试。'); }
    finally { if (mounted.current && request.current === current) { setPreparing(false); player.current?.focus(); } }
  }
  // Video wall (user 2026-11-30, version A): one featured video, then a row per feature that has videos;
  // features without videos stay out of sight instead of showing an empty box. Opened from a module, its row comes first.
  const needle = query.trim().toLowerCase();
  const items = (catalog?.items || []).filter(item => !needle || item.title.toLowerCase().includes(needle));
  const ordered = compact ? [...CATEGORIES].sort((a, b) => Number(b.id === initialCategory) - Number(a.id === initialCategory)) : CATEGORIES;
  const rows = ordered.map(row => ({ ...row, items: items.filter(item => item.category === row.id)
    .sort((a, b) => Number(Boolean(initialTopic) && b.topic === initialTopic) - Number(Boolean(initialTopic) && a.topic === initialTopic)) }))
    .filter(row => row.items.length);
  const featured = !compact && !needle ? rows[0]?.items[0] : undefined;
  const card = (item: Tutorial) => <button key={item.id} type="button" className="tutorials-card" onClick={() => void play(item)} disabled={preparing && selection?.id === item.id}>
    <Cover item={item} /><strong>{item.title}</strong></button>;
  return <section className={`tutorials-page${compact ? ' tutorials-compact' : ''}`}>
    <header className="tutorials-top">
      {!compact && <h1>操作教程</h1>}
      <label className="tutorials-search"><Search size={17} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="找一个操作" aria-label="搜索教程标题" /></label>
      <button type="button" className="tutorials-refresh" onClick={() => void load()} disabled={loading} aria-label="刷新教程"><RefreshCw size={18} /></button>
    </header>
    {notice && <p role="status" className="tutorials-notice">{notice}</p>}
    {selection && <div className="tutorials-player" ref={player} tabIndex={-1}>
      <header><h2>{selection.title}</h2><button type="button" onClick={closePlayer} aria-label="关闭教程播放器"><X size={20} /></button></header>
      {videoUrl ? <SpeedVideo src={videoUrl} poster={selection.coverUrl || undefined} controls autoPlay playsInline onError={() => setNotice('这段录屏无法播放，请重试或换一段教程。')} /> : <div className="tutorials-buffer">{preparing ? <><Film size={36} /><strong>正在准备播放 · {progress}%</strong><progress max={100} value={progress} aria-label="教程准备进度" /><button type="button" onClick={closePlayer}>取消</button></> : <><Play size={36} /><p>暂时没能播放这段教程</p><button type="button" className="tutorials-primary" onClick={() => void play(selection)}>重新播放</button></>}</div>}
    </div>}
    {loading && !catalog ? <div className="tutorials-loading" role="status">正在读取教程…</div> : !rows.length ? <div className="tutorials-empty"><BookOpen size={40} /><h3>{needle ? '没有找到这个操作' : '教程正在准备中'}</h3>{needle && <div><button type="button" onClick={() => setQuery('')}>查看全部教程</button></div>}</div> : <>
      {featured && !selection && <button type="button" className="tutorials-featured" onClick={() => void play(featured)}>
        <Cover item={featured} /><span className="tutorials-featured-text"><Category id={featured.category} /><strong>{featured.title}</strong><span className="tutorials-featured-play"><Play size={18} fill="currentColor" />播放 · {duration(featured.durationSeconds)}</span></span>
      </button>}
      {rows.map(row => <section key={row.id} className="tutorials-row" aria-label={row.label}>
        <h2><Category id={row.id} /><span>{row.items.length} 段</span></h2>
        <div className="tutorials-grid">{row.items.map(card)}</div>
      </section>)}
    </>}
  </section>;
}

function Cover({ item }: { item: Tutorial }) {
  return <span className="tutorials-cover">{item.coverUrl ? <img src={item.coverUrl} alt="" loading="lazy" /> : <Film size={44} />}
    <span className="tutorials-play"><Play size={23} fill="currentColor" /></span>
    <span className="tutorials-duration"><Clock3 size={13} />{duration(item.durationSeconds)}</span>
    {item.availableOffline && <span className="tutorials-offline">离线可看</span>}</span>;
}

function Category({ id }: { id: TutorialCategory }) {
  const row = CATEGORIES.find(value => value.id === id);
  const Icon: LucideIcon = row?.icon || Film;
  return <span className={`tutorials-category is-${id}`}><Icon size={16} />{row?.label}</span>;
}
