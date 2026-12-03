import { useEffect, useMemo, useRef, useState } from 'react';
import { Ear, ScanFace, Smartphone, Timer } from 'lucide-react';
import type { DigitalHumanResult } from './digital-human-types';
import type { ReferenceAsset, ReferenceHumanApi, ReferenceTask, ViralJob, ViralLibrary, ViralLibraryItem, ViralLibraryScript } from './reference-human-types';
import { FlowFunnel } from './FlowFunnel';
import { tagText } from './flow-funnel';
import { likesText } from './viral-pipeline';
import { barText, currentJob, libraryHeadline, libraryStages, libraryUsage, orderByUsage, READ_ALOUD, SCRIPT_SECONDS, type ScriptSeconds } from './narration-simple';
import referencePolicy from '../shared/reference-human.json';
import './NarrationSimplePage.css';

// 数字人视频（极简版）：第一页看爆款文案库，选一条爆款、选时长，点「仿写」拿到自己的原创稿；第二页上传本人视频，一键出片。
// 原文案只在云端，客户点「仿写」时才在云端改写。字幕模板、配乐、封面、报价、试听都在后台按默认自动完成，不在页面出现。
const api = () => (window as unknown as { xiaoxiDigitalHuman: { reference: ReferenceHumanApi } }).xiaoxiDigitalHuman.reference;
// 结果待核对或需要处理的旧任务：不自动重新购买，要让客户能找到并自己决定。
const STUCK = new Set(['needs_attention', 'outcome_unknown']);
async function unwrap<T>(result: Promise<DigitalHumanResult<T>>): Promise<T> {
  const value = await result; if (!value.ok || value.data === undefined) throw new Error(value.error || '操作未完成，请稍后重试。'); return value.data;
}
// 每条最多花 12 元（用户 2026-12-03：从 8 元提到 12 元，润色后最多 420 字的稿报价 11.84 元，都能出片）；超过仍然拦下。
const MAX_CNY = 12;
// 主进程 spoken-script.cjs 出片时去掉表情和微信表情码（[月亮] 等）；这里只在有表情符号时提示，免得 [重要] 这类真字也被提示。
const UNSPOKEN = /\p{Extended_Pictographic}/u;
const DEVELOPMENT_EDITION = import.meta.env.VITE_XIAOXI_EDITION === 'development';

// 「自己写一篇」（用户 2026-11-04）：不用文案库，下一步里自己写或粘贴；仿写出来的稿在下一步里也能直接改。
const OWN = '__own__';
const TITLE_MAX = 24, SCRIPT_MAX = 500;
const count = (text: string) => [...text.trim()].length;
// 口播大约每秒 4 个字，只用来提示时长。
const speakSeconds = (text: string) => Math.max(1, Math.round(count(text) / 4));
type Edit = { title: string; script: string };

// 一张爆款卡片：先显示爆款标题和真实数据；仿写好之后，下面接着显示客户自己的原创稿。
type Draft = ViralLibraryScript & { seconds: ScriptSeconds; problems: string[]; estimatedSeconds?: number };
function ScriptCard({ item, draft, made, writing, selected, onSelect }: { item: ViralLibraryItem; draft?: Draft; made: number; writing: boolean; selected: boolean; onSelect: () => void }) {
  const tag = item.source.tags.find((t) => t.id !== 'high_likes');
  return (
    <button type="button" className={`ns-card${selected ? ' is-on' : ''}`} aria-pressed={selected} onClick={onSelect}>
      <i className="ns-pick" aria-hidden="true" />
      <span className="ns-src"><span className={`ns-pf is-${item.platform}`}>{item.platform === 'xiaohongshu' ? '红' : '抖'}</span>
        原{item.platform === 'xiaohongshu' ? '笔记' : '视频'} {item.source.likes !== null && <b>{likesText(item.source.likes)} 赞</b>}{tag && <> · {tagText(tag)}</>}{made > 0 && <span className="ns-made">已出片 {made} 次</span>}</span>
      <span className="ns-title">{item.title}</span>
      {draft ? <span className="ns-draft"><span className="ns-draft-k">你的原创稿 · 约 {Math.min(draft.estimatedSeconds ?? draft.seconds, draft.seconds)} 秒</span><b>{draft.title}</b><span className="ns-text">{draft.script}</span>
        {draft.problems.length > 0 && <span className="ns-warn">{draft.problems.join('；')}</span>}</span>
        : writing ? <span className="ns-draft is-writing">{draft ? '正在按这条爆款的结构换一篇' : '正在仿写'}，大约 20～40 秒…</span> : null}
    </button>
  );
}

const SHOOT = [{ icon: Smartphone, text: '竖着拍' }, { icon: ScanFace, text: '正对镜头' }, { icon: Timer, text: '说 10 秒以上' }, { icon: Ear, text: '安静的地方' }];

export function NarrationSimplePage({ onOpenPending }: { onOpenPending?: () => void } = {}) {
  const [page, setPage] = useState<'pick' | 'upload'>('pick');
  const [library, setLibrary] = useState<ViralLibrary | null>(null), [libraryError, setLibraryError] = useState('');
  const [person, setPerson] = useState<ReferenceAsset | null | undefined>(undefined);
  const [selected, setSelected] = useState(''), [jobs, setJobs] = useState<ViralJob[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({}), [want, setWant] = useState<ScriptSeconds>(45);
  const [titles, setTitles] = useState<Record<string, string[]>>({});
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [business, setBusiness] = useState('');
  // 自己写的稿润色过的结果；润色后客户还能再改字。
  const [polished, setPolished] = useState<{ script: string; problems: string[] } | null>(null), [polishFailed, setPolishFailed] = useState(false);
  const [busy, setBusy] = useState(''), [error, setError] = useState('');
  const [cover, setCover] = useState('');
  const [stuck, setStuck] = useState<ReferenceTask[]>([]);
  const lastJob = useRef('');
  const root = useRef<HTMLDivElement>(null);
  const [libraryTry, setLibraryTry] = useState(0);
  // 文案库来自云端；云端读不到时主进程会给本地缓存或安装包自带的一份，只有安装损坏才会读不到。
  useEffect(() => {
    let active = true;
    setLibraryError('');
    void unwrap(api().viralLibrary()).then((data) => { if (!active) return; setLibrary(data); setSelected((current) => current || data.items[0]?.id || ''); })
      .catch((reason) => { if (active) setLibraryError((reason as Error).message || '未知原因'); });
    return () => { active = false; };
  }, [libraryTry]);
  // 流图铺满整行，高度跟着宽度放大（宽屏更舒展），限制在 300～480。
  const flowBox = useRef<HTMLDivElement>(null), [flowHeight, setFlowHeight] = useState(340);

  useEffect(() => {
    let active = true;
    void Promise.allSettled([unwrap(api().workspace()), unwrap(api().assets())]).then(([saved, people]) => {
      if (!active) return;
      const items = people.status === 'fulfilled' ? people.value.items : [];
      const preferred = saved.status === 'fulfilled' ? saved.value.preferences?.referenceAssetId : undefined;
      if (saved.status === 'fulfilled') setBusiness(saved.value.draft?.business || '');
      setPerson(items.find((a) => a.id === preferred) || items[0] || null);
    });
    void unwrap(api().list()).then((references) => {
      if (active) setStuck(references.items.filter((t) => STUCK.has(t.status)));
    }).catch(() => {});
    const off = api().onViralPipeline((state) => setJobs(state.items.filter((j) => j.mode === 'script')));
    void unwrap(api().viralPipelineList()).then((state) => { if (active) setJobs(state.items.filter((j) => j.mode === 'script')); }).catch(() => {});
    return () => { active = false; off(); };
  }, []);
  useEffect(() => { root.current?.scrollIntoView({ block: 'start' }); }, [page]);
  useEffect(() => {
    const box = flowBox.current;
    if (!box) return;
    const fit = () => setFlowHeight(Math.round(Math.max(300, Math.min(480, box.clientWidth * 0.3))));
    const observer = new ResizeObserver(fit); observer.observe(box); fit();
    return () => observer.disconnect();
  }, [page, Boolean(library)]);

  const ready = Boolean(person && person.available !== false && person.voiceSampleReady && person.seconds >= referencePolicy.limits.narrationMinSeconds);
  const consented = Boolean(person?.voiceConsented);
  const own = selected === OWN;
  const pick = library?.items.find((i) => i.id === selected);
  const draft = pick ? drafts[pick.id] : undefined;
  // 最终要念的稿：自己写的，或仿写稿加上客户的改动。
  const final: Edit | undefined = own ? edits[OWN] || { title: '', script: '' } : draft && pick ? edits[pick.id] || { title: draft.title, script: draft.script } : undefined;
  const finalOk = Boolean(final && count(final.title) > 0 && count(final.title) <= TITLE_MAX && count(final.script) > 0 && count(final.script) <= SCRIPT_MAX);
  const edit = (fields: Partial<Edit>) => { if (final) setEdits((all) => ({ ...all, [own ? OWN : pick!.id]: { ...final, ...fields } })); };
  const current = currentJob<ViralJob>(jobs, lastJob.current, { newDraft: page === 'upload' && Boolean(final) });
  const status = barText(current);
  useEffect(() => {
    setCover('');
    if (current?.status === 'done' && current.coverReady) void unwrap(api().viralPipelineCover({ id: current.id })).then((r) => setCover(r.dataUrl)).catch(() => {});
  }, [current?.id, current?.status, current?.coverReady]);

  const flow = useMemo(() => library ? { strands: library.strands, stages: libraryStages(library.stats) } : null, [library]);
  const headline = library ? libraryHeadline(library.stats) : null;
  const made = useMemo(() => libraryUsage(jobs), [jobs]);
  const items = useMemo(() => library ? orderByUsage(library.items, made) : [], [library, made]);

  async function act(name: string, work: () => Promise<void>) {
    if (busy) return;
    setBusy(name); setError('');
    try { await work(); } catch (reason) { setError((reason as Error).message); } finally { setBusy(''); }
  }
  const upload = () => act('upload', async () => {
    const asset = await unwrap(api().importVideo());
    if (!asset) return;
    setPerson(asset);
    // 记住这位出镜人物，下次打开直接用。
    const saved = await unwrap(api().workspace());
    await unwrap(api().saveWorkspace({ ...saved, preferences: { ...saved.preferences, referenceAssetId: asset.id } }));
  });
  const consent = () => act('consent', async () => { if (person) setPerson(await unwrap(api().confirmConsent({ assetId: person.id }))); });
  // 仿写：每点一次是一次新的写稿（用一次套餐额度）；写好的稿子记在这张卡片上，换卡片再回来还在。
  // 已经写过的卡片再点就是「换一篇」：按这条爆款拆好的结构另写一篇，避开这张卡片上写过的标题。
  const write = () => act(`write:${pick?.id}`, async () => {
    if (!pick) return;
    const item = pick, seconds = want, written = titles[item.id] || [];
    const result = await unwrap(api().writeScript({ referenceAssetId: ready ? person!.id : '', industry: '清洁设备渠道商', business,
      libraryId: item.id, targetSeconds: seconds, generationIntentId: crypto.randomUUID(), ...(written.length ? { mode: 'structure' as const, avoidTitles: written.slice(-10) } : {}) }));
    setTitles((all) => ({ ...all, [item.id]: [...(all[item.id] || []), result.title].slice(-10) }));
    // 换了一篇新稿，之前在旧稿上的改动作废。
    setEdits((all) => { const { [item.id]: _old, ...rest } = all; return rest; });
    setDrafts((all) => ({ ...all, [item.id]: { id: item.id, platform: item.platform, title: result.title, script: result.script, emphasisPhrases: result.emphasisPhrases, seconds, problems: result.problems || [], estimatedSeconds: result.estimatedSeconds } }));
  });
  // 开发版：把不适合口播的爆款从云端文案库删掉（以后重新发布也不会再加回来），删完重新读取。
  const removeFromLibrary = () => act('remove', async () => {
    if (!pick || !window.confirm(`从云端文案库删除「${pick.title}」？
所有客户都会看不到这条，以后重新发布也不会再加回来。`)) return;
    await unwrap(api().viralLibraryRemove({ ids: [pick.id] }));
    setSelected(''); setLibraryTry((n) => n + 1);
  });
  // 自己写的稿先让 AI 润色（用户 2026-12-03）：保留原意，数字、英文、符号改成念得准的写法，配音逐字核对才对得上。
  const polish = () => act('polish', async () => {
    if (!own || !final || !count(final.script) || count(final.script) > SCRIPT_MAX) return;
    // 云端没润色成（额度用完、服务不可用）：可以不润色直接出片，跟以前一样。
    const result = await unwrap(api().writeScript({ referenceAssetId: ready ? person!.id : '', industry: '清洁设备渠道商', business, mode: 'polish',
      referenceSource: { platform: 'manual', title: final.title.trim(), body: final.script.trim(), url: '' }, generationIntentId: crypto.randomUUID() }))
      .catch((reason) => { setPolishFailed(true); throw reason; });
    // 客户写了标题就保留，没写才用 AI 起的。
    setEdits((all) => ({ ...all, [OWN]: { title: final.title.trim() || result.title, script: result.script } }));
    setPolished({ script: result.script, problems: result.problems || [] });
  });
  const go = () => act('go', async () => {
    if (!final || !finalOk || !person || (own && !polished && !polishFailed)) return;
    const words = { title: final.title.trim(), script: final.script.trim() };
    let libraryItem: Parameters<ReferenceHumanApi['viralStartScript']>[0]['libraryItem'];
    if (own) libraryItem = { own: true, ...words, emphasisPhrases: [] };
    else if (draft) { const { seconds: _seconds, problems: _problems, estimatedSeconds: _estimated, ...item } = draft; libraryItem = { ...item, ...words }; }
    else return;
    const job = await unwrap(api().viralStartScript({ libraryItem, assetId: person.id, maxCny: MAX_CNY }));
    lastJob.current = job.id;
    // 下一篇要重新润色。
    setPolished(null); setPolishFailed(false);
  });
  const retry = () => act('retry', async () => { if (current) await unwrap(api().viralPipelineRetry({ id: current.id })); });
  const working = status?.tone === 'busy';
  // 一键出片自己的任务在底部栏里处理，这里只数其他旧任务。
  const stuckCount = stuck.filter((t) => !jobs.some((j) => j.taskId === t.id)).length;

  return (
    <div className="ns-page" ref={root}>
      {page === 'pick' ? <>
        {library && flow ? <>
          <div className="ns-kicker">爆款文案库{library.preview && <span className="ns-preview">预览数据，仅开发版可见</span>}{DEVELOPMENT_EDITION && library.offline && <span className="ns-preview">开发版可见：云端没读到，用的是本地兜底</span>}</div>
          <h1 className="ns-h1">{headline!.lead}<br />挑出 <em>{headline!.ready}</em>，选一条就能仿写成你的原创稿。</h1>
          <div className="ns-flow" ref={flowBox}><FlowFunnel strands={flow.strands} stages={flow.stages} height={flowHeight} ambient showOutput outputLabel="爆款文案库" outputNote="选一条，按你要的时长仿写" emptyText=""
            caption="每条线是一条扒到的口播，只有真爆款能过闸门（鼠标移上去看是哪条）" /></div>
          <div className="ns-sec"><b>选一条爆款</b><span>按热度排序 · 仿写只学结构，内容换成你的</span></div>
          <div className="ns-list"><button type="button" className={`ns-card is-own${own ? ' is-on' : ''}`} aria-pressed={own} onClick={() => setSelected(OWN)}>
            <i className="ns-pick" aria-hidden="true" />
            <span className="ns-src">不用文案库</span>
            <span className="ns-title">自己写一篇</span>
            <span className="ns-text">粘贴或自己写</span>
          </button>{items.map((item) => <ScriptCard key={item.id} item={item} draft={drafts[item.id]} made={made[item.id] || 0} writing={busy === `write:${item.id}`} selected={item.id === selected} onSelect={() => setSelected(item.id)} />)}</div>
        </> : libraryError ? <div className="ns-wait is-pending">
          <b>爆款文案库没有读到</b>
          <span>软件里自带的文案库可能损坏了，请重新加载；还不行就重新安装软件。</span>
          <button type="button" className="ns-go is-quiet" onClick={() => setLibraryTry((n) => n + 1)}>重新加载</button>
          {DEVELOPMENT_EDITION && <small>开发版可见：{libraryError}</small>}
        </div> : <div className="ns-skeleton" aria-busy="true" aria-label="正在读取爆款文案库"><i /><i /><i className="is-flow" /></div>}
        {stuckCount > 0 && onOpenPending && <button type="button" className="ns-pending" onClick={onOpenPending}>
          有 {stuckCount} 条以前的视频没做完，软件不会自己重做（免得重复花钱）<b>去看看 →</b></button>}
        <div className="ns-bar"><div className="ns-bar-in">
          <div className="ns-sel">{own ? '自己写一篇' : draft ? `已仿写：${draft.title}` : pick ? pick.title : '选一条爆款'}
            <small>{own ? '下一步写稿' : !pick ? '选好挑时长，点「仿写」' : draft ? '不满意就「换一篇」，下一步还能改字'
              : '点「仿写」生成你的原创稿'}</small></div>
          {pick && <div className="ns-dur" role="group" aria-label="稿子时长">{SCRIPT_SECONDS.map((s) => (
            <button type="button" key={s} className={s === want ? 'is-on' : ''} aria-pressed={s === want} disabled={!!busy}
              onClick={() => setWant(s)}>{s} 秒</button>))}</div>}
          {pick && <button type="button" className={`ns-go${draft ? ' is-quiet' : ''}`} data-xiaoxi-digital-human-action="reference-write-script" disabled={!!busy}
            onClick={() => void write()}>{busy.startsWith('write:') ? (draft ? '正在换…' : '正在仿写…') : draft ? '换一篇' : '仿写'}</button>}
          {DEVELOPMENT_EDITION && pick && !library?.preview && !library?.offline && <button type="button" className="ns-go is-quiet" disabled={!!busy} onClick={() => void removeFromLibrary()}>从文案库删除</button>}
          {(draft || own) && <button type="button" className="ns-go" disabled={!!busy} onClick={() => setPage('upload')}>下一步</button>}
        </div>{error && <p className="ns-error" role="alert">{error}</p>}</div>
      </> : <>
        <button type="button" className="ns-back" disabled={working} onClick={() => setPage('pick')}>{own ? '← 返回' : '← 换一条爆款'}</button>
        {final && <div className="ns-chosen ns-edit">
          <span>{own ? '你的口播稿 · 自己写或粘贴' : '你的原创稿 · 可以直接改'}</span>
          <label><em>标题</em><input value={final.title} disabled={working} placeholder="例如：夜班保洁排不开人怎么办" aria-label="口播稿标题" onChange={(event) => edit({ title: event.target.value })} />
            <small className={count(final.title) > TITLE_MAX ? 'is-over' : ''}>{count(final.title)}/{TITLE_MAX}</small></label>
          <label><em>正文</em><textarea value={final.script} disabled={working} rows={6} placeholder="把要念的话写在这里，500 字以内。" aria-label="口播稿正文" onChange={(event) => edit({ script: event.target.value })} />
            <small className={count(final.script) > SCRIPT_MAX ? 'is-over' : ''}>{count(final.script)}/{SCRIPT_MAX} 字{count(final.script) > 0 && ` · 念出来约 ${speakSeconds(final.script)} 秒`}{UNSPOKEN.test(final.script) && ' · 表情符号会自动去掉，不会念出来'}</small></label>
          {own && polished && polished.problems.length > 0 && final.script === polished.script && <p className="ns-warn">{polished.problems.join('；')}</p>}
        </div>}
        <h1 className="ns-h1 is-small">上传本人视频</h1>
        {/* How to film it, in four pictures (user 2026-12-01: pictures before words). */}
        <ul className="ns-shoot" aria-label="怎么拍">{SHOOT.map(({ icon: Icon, text }) => <li key={text}><Icon size={26} aria-hidden="true" /><b>{text}</b></li>)}</ul>
        <div className="ns-read"><span>可以参考这段（不用照着读）</span><b>{READ_ALOUD}</b></div>
        <div className="ns-person">
          {person?.previewDataUrl ? <img src={person.previewDataUrl} alt="" /> : <i className="ns-ph" aria-hidden="true" />}
          <div className="ns-person-text">
            {ready ? <><b>{person!.name}</b><span>{Math.round(person!.seconds)} 秒 · 本人声音已就绪</span></>
              : <><b>{person ? '这段视频不够用' : '还没有上传视频'}</b><span>{person ? `需要正面出镜、清晰讲话 ${referencePolicy.limits.narrationMinSeconds} 秒以上，请照着上面那段重新录一段` : `支持 mp4、mov，${referencePolicy.limits.narrationMinSeconds} 秒以上就行`}</span></>}
            {ready && !consented && <label className="ns-consent" data-xiaoxi-digital-human-action="reference-confirm-consent">
              <input type="checkbox" disabled={!!busy} onChange={(event) => { if (event.target.checked) void consent(); }} />视频和声音是我本人的</label>}
            {ready && consented && <span className="ns-ok">✓ 已确认是本人</span>}
          </div>
          <button type="button" className={`ns-upload${ready ? ' is-quiet' : ''}`} disabled={!!busy || working || person === undefined} onClick={() => void upload()}>{busy === 'upload' ? '正在处理视频…' : ready ? '换一段' : '选择视频'}</button>
        </div>
        <div className="ns-bar"><div className="ns-bar-in">
          {status && current ? <>
            {cover && <img className="ns-cover" src={cover} alt="封面" />}
            <div className={`ns-sel is-${status.tone}`}>{current.script?.title || current.title}<small>{status.text}</small>
              {working && <i className="ns-progress"><i style={{ width: `${status.progress}%` }} /></i>}</div>
            {status.tone === 'failed' && current.retryable && <button type="button" className="ns-go is-quiet" data-xiaoxi-digital-human-action="reference-viral-pipeline-retry" disabled={!!busy} onClick={() => void retry()}>重试</button>}
            {!working && <button type="button" className="ns-go" onClick={() => { lastJob.current = ''; setPage('pick'); }}>再出一条</button>}
          </> : <>
            <div className="ns-sel">{final?.title.trim() || (own ? '先写好口播稿' : '先选一条爆款并仿写')}
              <small>{own && !polished ? '先点「AI 润色」，改成数字人念得准的稿' : `${final && count(final.script) ? `约 ${speakSeconds(final.script)} 秒 · ` : ''}本人出镜、本人声音 · 字幕、配乐、封面自动完成`}</small></div>
            {own && <button type="button" className={`ns-go${polished ? ' is-quiet' : ''}`} data-xiaoxi-digital-human-action="reference-write-script"
              disabled={!final || !count(final.script) || count(final.script) > SCRIPT_MAX || !!busy} onClick={() => void polish()}>{busy === 'polish' ? '正在润色…' : polished ? '重新润色' : 'AI 润色'}</button>}
            {(!own || polished || polishFailed) && <button type="button" className={`ns-go${own && !polished ? ' is-quiet' : ''}`} data-xiaoxi-digital-human-action="reference-viral-pipeline-start-script" disabled={!finalOk || !ready || !consented || !!busy} onClick={() => void go()}>{busy === 'go' ? '正在开始…' : own && !polished ? '不润色，直接出片' : '一键出片'}</button>}
          </>}
        </div>{error && <p className="ns-error" role="alert">{error}</p>}</div>
      </>}
    </div>
  );
}
