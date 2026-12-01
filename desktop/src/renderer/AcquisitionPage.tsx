import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Clock, Download, Filter, Heart, ListX, MessageCircle, Minus, PauseCircle, Pencil, Phone, Play, Plus, RotateCcw, Settings2, ShoppingCart, Square, Star, Tag, Trash2, TriangleAlert, UserCheck, UserPlus, Video, X, type LucideIcon } from "lucide-react";
import type { AcquireAction, AcquireActionKind, AcquireCaps, AcquireLead, AcquireResult, AcquireRun, AcquireState, AcquireTask, AcquireTaskInput } from "./social-acquisition-types";
import type { SocialAccountsState } from "./social-accounts-types";
import { PlatformIcon } from "./PlatformIcon";
import { CartoonAvatar } from "./CartoonAvatar";
import "./SocialAccountsPanel.css";
import "./AcquisitionPage.css";

const DAYS = [[1, "1 天内"], [7, "7 天内"], [30, "30 天内"], [90, "90 天内"]] as const;
const RUN_STATUS: Record<string, string> = { running: "运行中", needs_user: "等你验证", done: "已完成", stopped: "已停下", failed: "没完成" };
const LEAD_STATUS: Record<AcquireLead["status"], string> = { new: "新线索", contacted: "跟进过", ignored: "已忽略" };
const ACTION_NAME: Record<AcquireActionKind, string> = { like: "点赞", follow: "关注" };
const ACTION_STATUS: Record<AcquireAction["status"], string> = { queued: "排队中", running: "进行中", done: "已完成", failed: "没成功", unknown: "已点过", cancelled: "已取消" };
// Pictures before words (user 2026-12-01): a state or an action is an icon, its words are in the tooltip.
const SIGNAL_ICON: [RegExp, LucideIcon][] = [[/^询价$/, Tag], [/^想买$/, ShoppingCart], [/^要联系$/, Phone], [/^问效果$/, Star], [/^全部评论$/, MessageCircle]];
const signalIcon = (signal: string) => SIGNAL_ICON.find(([pattern]) => pattern.test(signal))?.[1] || Filter;
const ACTION_ICON: Record<AcquireActionKind, LucideIcon> = { like: Heart, follow: UserPlus };
const KINDS = ["like", "follow"] as const;
const PLATFORMS = [["douyin", "抖音"], ["kuaishou", "快手"]] as const;
const platformName = (key: string) => PLATFORMS.find(([value]) => value === key)?.[1] || "平台";
const emptyTask = (accountId = "", platform = "douyin"): AcquireTaskInput => ({ name: "", platform, accountId, keywords: "", intentWords: "", days: 30, maxVideos: 10, allComments: false, skipAuthor: true });
const when = (value: string) => { const date = new Date(value); return Number.isNaN(date.getTime()) ? "" : `${date.getMonth() + 1}月${date.getDate()}日`; };
const START_NOTE = "已开始：会打开 Chrome 窗口搜视频、读评论，请不要在窗口里操作。";

// 关键词获客：按关键词搜视频、读评论，把有购买意向的人整理成线索；可以给线索的评论点赞、关注线索。
// 每个动作都有每天上限，平台提示频繁就停到明天，点过但没等到回应的不会再点，也不让客户确认。
export function AcquisitionPage() {
  const api = window.xiaoxiSocialAcquisition, accountsApi = window.xiaoxiSocialAccounts;
  const [state, setState] = useState<AcquireState>();
  const [accounts, setAccounts] = useState<SocialAccountsState>();
  const [form, setForm] = useState<AcquireTaskInput>(emptyTask());
  const [editing, setEditing] = useState(false);
  const [filter, setFilter] = useState<"all" | AcquireLead["status"]>("new");
  const [taskFilter, setTaskFilter] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [capsDraft, setCapsDraft] = useState<AcquireCaps>();
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!api || !accountsApi) { setError("关键词获客服务尚未连接，请重新打开桌面应用。"); return; }
    let active = true;
    const off = [api.onUpdate((next) => { if (active) setState(next); }), accountsApi.onUpdate((next) => { if (active) setAccounts(next); })];
    void api.status().then((result) => { if (!active) return; if (result.state) setState(result.state); if (!result.ok) setError(result.error || "关键词获客记录读取失败。"); });
    void accountsApi.status().then((result) => { if (active && result.state) setAccounts(result.state); });
    return () => { active = false; off.forEach((stop) => stop()); };
  }, [api, accountsApi]);

  const platformAccounts = (accounts?.accounts || []).filter((account) => account.platform === form.platform && account.status === "active");
  const accountOf = (id: string) => (accounts?.accounts || []).find((account) => account.id === id);
  const accountName = (id: string) => accountOf(id)?.label || "账号";
  const canDo = (platform: string, kind: AcquireActionKind) => Boolean(state?.platforms?.[platform]?.[kind]);
  // Opens on a platform the user has an account on; after that the choice is theirs.
  const platformChosen = useRef(false);
  useEffect(() => {
    if (platformChosen.current || !accounts) return;
    platformChosen.current = true;
    const has = (key: string) => accounts.accounts.some((account) => account.platform === key && account.status === "active");
    if (!form.id && !has(form.platform)) { const other = PLATFORMS.find(([key]) => has(key)); if (other) setForm((current) => ({ ...current, platform: other[0], accountId: "" })); }
  }, [accounts]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!form.accountId && platformAccounts[0]) setForm((current) => ({ ...current, accountId: platformAccounts[0].id })); }, [platformAccounts.length, form.platform]); // eslint-disable-line react-hooks/exhaustive-deps
  const runFor = (task: AcquireTask) => state?.runs.find((run) => run.taskId === task.id);
  const runningRun = state?.runs.find((run) => run.id === state.running);
  const actions = state?.actions || [];
  // The latest record of each action per lead (a cancelled one does not count).
  const leadActs = useMemo(() => {
    const map = new Map<string, Partial<Record<AcquireActionKind, AcquireAction>>>();
    for (const action of actions) if (action.leadId && action.status !== "cancelled") { const entry = map.get(action.leadId) || {}; if (!entry[action.kind]) entry[action.kind] = action; map.set(action.leadId, entry); }
    return map;
  }, [actions]);
  // Intent filter (design C, 2026-11-18): one tap shows only the people who asked a price, want to buy…
  const [signalFilter, setSignalFilter] = useState("");
  const baseLeads = useMemo(() => (state?.leads || []).filter((lead) => (filter === "all" || lead.status === filter) && (!taskFilter || lead.taskId === taskFilter)), [state, filter, taskFilter]);
  const signalCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const lead of baseLeads) for (const signal of lead.signals) map.set(signal, (map.get(signal) || 0) + 1);
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  }, [baseLeads]);
  // The six biggest intents, plus the chosen one if it is further down.
  const shownSignals = signalCounts.filter(([signal], index) => index < 6 || signal === signalFilter);
  // A chosen intent that no longer appears (another task, another status) is dropped, never leaving an empty list without a way out.
  useEffect(() => { if (signalFilter && !signalCounts.some(([signal]) => signal === signalFilter)) setSignalFilter(""); }, [signalCounts, signalFilter]);
  const leads = useMemo(() => signalFilter ? baseLeads.filter((lead) => lead.signals.includes(signalFilter)) : baseLeads, [baseLeads, signalFilter]);
  const counts = useMemo(() => ({ all: state?.leads.length || 0, new: state?.leads.filter((lead) => lead.status === "new").length || 0 }), [state]);
  const [moreOpen, setMoreOpen] = useState(false);
  const queued = actions.filter((action) => action.status === "queued").length;
  const visibleLeads = leads.slice(0, 300);
  const pickedLeads = visibleLeads.filter((lead) => picked.has(lead.id));
  const pickedCan = (kind: AcquireActionKind) => pickedLeads.filter((lead) => canDo(lead.platform, kind)).map((lead) => lead.id);
  const anyActionPlatform = visibleLeads.some((lead) => canDo(lead.platform, "like") || canDo(lead.platform, "follow"));

  const run = async (key: string, operation: () => Promise<AcquireResult>, success = "") => {
    setPending(key); setError(""); setNotice("");
    try {
      const result = await operation();
      if (result.state) setState(result.state);
      if (!result.ok) { setError(result.error || "操作未完成，请稍后重试。"); return false; }
      if (success) setNotice(success);
      return true;
    } catch { setError("操作未完成，请稍后重试。"); return false; }
    finally { setPending(""); }
  };
  const saveAndStart = async (startAfter: boolean) => {
    if (!api) return;
    const before = new Set((state?.tasks || []).map((task) => task.id));
    const ok = await run("save", () => api.saveTask(form), startAfter ? "" : "任务已保存。");
    if (!ok) return;
    const latest = await api.status();
    const saved = form.id ? latest.state?.tasks.find((task) => task.id === form.id) : latest.state?.tasks.find((task) => !before.has(task.id));
    setEditing(false); setForm(emptyTask(form.accountId, form.platform));
    if (startAfter && saved) await run("start", () => api.start(saved.id), START_NOTE);
  };
  const edit = (task: AcquireTask) => { setForm({ id: task.id, name: task.name, platform: task.platform, accountId: task.accountId, keywords: task.keywords.join("\n"), intentWords: task.intentWords.join(" "), days: task.days, maxVideos: task.maxVideos, allComments: task.allComments, skipAuthor: task.skipAuthor }); setEditing(true); };
  const queue = (leadIds: string[], kinds: AcquireActionKind[]) => {
    if (!api || !leadIds.length) return;
    const what = kinds.map((kind) => ACTION_NAME[kind]).join("和");
    const caps = state?.caps;
    if (!window.confirm(`给 ${leadIds.length} 个人${kinds.includes("like") ? "的评论" : ""}${what}？\n会用找到他们的那个账号去做，每个动作间隔半分钟到一分钟。\n每个账号每天最多点赞 ${caps?.like ?? 60} 个、关注 ${caps?.follow ?? 30} 个；平台提示频繁就停到明天。`)) return;
    void run("queue", async () => {
      const result = await api.queueActions(leadIds, kinds);
      if (result.ok) { setPicked(new Set()); setNotice(!result.state?.added ? "这些人已经做过或已在排队，没有新加入的。" : result.state.running ? `已加入 ${result.state.added} 个动作，正在依次执行。` : `已加入 ${result.state.added} 个动作。账号正在使用、今天已到上限或在休息，稍后点「继续执行」。`); }
      return result;
    });
  };
  const togglePick = (id: string) => setPicked((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const allPicked = visibleLeads.length > 0 && visibleLeads.every((lead) => picked.has(lead.id));
  const todayRows = Object.entries(state?.today || {});

  const signalMark = (signal: string) => { if (signalIcon(signal) === Filter) return <span key={signal} className="acq-chip">{signal.replace(/^含「(.*)」$/, "$1")}</span>; const Icon = signalIcon(signal); return <span key={signal} className="acq-sign" role="img" title={signal} aria-label={signal}><Icon size={17} /></span>; };
  // One icon is both the button and its result. What was already clicked is never clicked again, and nobody is asked to confirm it.
  const actButton = (lead: AcquireLead, kind: AcquireActionKind, action?: AcquireAction) => {
    if (!action && !canDo(lead.platform, kind)) return null;
    const done = action?.status === "done", Icon = done && kind === "follow" ? UserCheck : ACTION_ICON[kind];
    const free = canDo(lead.platform, kind) && (!action || action.status === "failed");
    const label = action ? `${ACTION_NAME[kind]}${ACTION_STATUS[action.status]}${action.reason ? `：${action.reason}` : ""}` : ACTION_NAME[kind];
    return <button type="button" key={kind} className={`acq-icon is-${kind} is-${action?.status || "none"}`} title={label} aria-label={label} disabled={!free || Boolean(pending)} onClick={() => queue([lead.id], [kind])}>
      <Icon size={22} fill={done && kind === "like" ? "currentColor" : "none"} />{action && ["queued", "running"].includes(action.status) && <Clock className="acq-icon-mark" size={14} />}{action?.status === "failed" && <RotateCcw className="acq-icon-mark" size={14} />}{action?.status === "unknown" && <Minus className="acq-icon-mark" size={14} />}</button>;
  };

  return <div className="acq">
    {(error || notice) && <div className={`social-feedback ${error ? "is-error" : ""}`} role={error ? "alert" : "status"}>{!error && <Check size={16} />}{error || notice}</div>}
    {/* Top and bottom (2026-11-18): the search bar, then the numbers and the words, then the people across the page. */}
    <div className="acq-board"><div className="acq-side">
    {runningRun && <div className={`acq-live ${runningRun.status === "needs_user" ? "is-wait" : ""}`} role="status">
      <span className="acq-live-dot" aria-hidden="true" />
      <div><b>{runningRun.status === "needs_user" ? "请到 Chrome 里完成验证" : RUN_STATUS[runningRun.status]}{runningRun.accountLabel ? ` · ${runningRun.accountLabel}` : ""}</b><span>{runningRun.detail || "处理中…"}</span></div>
      {runningRun.kind === "actions" ? <ul><li title="做完"><Check size={22} /><b>{runningRun.sent || 0}</b></li><li title="没做成"><X size={22} /><b>{runningRun.failed || 0}</b></li><li title="排队"><Clock size={22} /><b>{queued}</b></li></ul>
        : <ul><li title="看过的视频"><Video size={22} /><b>{runningRun.videos}</b></li><li title="有意向的评论"><MessageCircle size={22} /><b>{runningRun.comments}</b></li><li title="新找到的人"><UserPlus size={22} /><b>{runningRun.leads}</b></li></ul>}
      <button type="button" className="acq-stop" disabled={Boolean(pending)} onClick={() => api && void run("stop", () => api.stop())}><Square size={14} />停下</button>
    </div>}

    <div className="acq-grid">
      <section className="acq-card acq-form-card" aria-labelledby="acq-form">
        <div className="acq-sec"><h2 id="acq-form">{form.id ? "修改这个任务" : "找想买的客户"}</h2>{editing && <button type="button" className="social-text-button" onClick={() => { setEditing(false); setForm(emptyTask(form.accountId, form.platform)); }}>取消修改</button>}</div>
        <label className="acq-step is-what"><b><i>1</i>你卖什么？</b><textarea rows={2} value={form.keywords} placeholder={"写客户会搜的词，一行一个，例如：\n洗地机"} onChange={(event) => setForm({ ...form, keywords: event.target.value })} /></label>
        <div className="acq-step is-where"><b><i>2</i>去哪里找、用哪个账号？</b>
        <div className="acq-platforms" role="radiogroup" aria-label="平台">
          {PLATFORMS.map(([key, name]) => <button type="button" role="radio" key={key} aria-checked={form.platform === key} className={form.platform === key ? "is-on" : ""} onClick={() => setForm({ ...form, platform: key, accountId: "" })}><PlatformIcon platform={key} size={26} /><span><b>{name}</b></span></button>)}


        </div>
        {platformAccounts.length ? <div className="acq-form"><select aria-label="用哪个账号" value={form.accountId} onChange={(event) => setForm({ ...form, accountId: event.target.value })}>{platformAccounts.map((account) => <option key={account.id} value={account.id}>{account.label}</option>)}</select></div>
          : <p className="acq-hint is-warn">还没有登录{platformName(form.platform)}账号。先到「成片中心 → 平台账号」添加并扫码。</p>}
        </div>
        <details className="acq-more" open={moreOpen} onToggle={(event) => setMoreOpen(event.currentTarget.open)}><summary>更多设置（一般不用改）</summary>
        <div className="acq-form">



          <label>还有哪些话算想买<span className="social-optional">选填</span><input value={form.intentWords} placeholder="空格分开，例如：租 批发 代理" onChange={(event) => setForm({ ...form, intentWords: event.target.value })} />
            <small>问价、想买、要联系方式、问好不好用，这些已经会自动识别</small></label>
          <div className="acq-row">
            <label>只看多久内的评论<select value={form.days} onChange={(event) => setForm({ ...form, days: Number(event.target.value) })}>{DAYS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
            <label>每个词看几个视频<input type="number" min={1} max={50} value={form.maxVideos} onChange={(event) => setForm({ ...form, maxVideos: Number(event.target.value) })} /></label>
          </div>
          <label className="acq-check"><input type="checkbox" checked={form.skipAuthor} onChange={(event) => setForm({ ...form, skipAuthor: event.target.checked })} />跳过视频作者自己的回复</label>
          <label className="acq-check"><input type="checkbox" checked={form.allComments} onChange={(event) => setForm({ ...form, allComments: event.target.checked })} />所有评论都收（不按意向筛）</label>
        </div>
        </details>
        <div className="acq-actions">
          {(editing || Boolean(state?.running)) && <button type="button" className="secondary-button" disabled={Boolean(pending) || !api || !form.accountId} onClick={() => void saveAndStart(false)}>只保存</button>}
          <button type="button" className="ns-go acq-go" title="只看不发。平台要验证时 Chrome 会跳到前面，点完自动继续。" disabled={Boolean(pending) || !api || Boolean(state?.running) || !form.accountId} onClick={() => void saveAndStart(true)}><Play size={18} />开始找客户</button>
        </div>
      </section>

      <section className="acq-card acq-tasks-card" aria-labelledby="acq-tasks">
        <div className="acq-sec"><h2 id="acq-tasks">找过的词</h2><button type="button" className="social-text-button" onClick={() => { setEditing(false); setForm(emptyTask(form.accountId, form.platform)); }}><Plus size={14} />新建</button></div>
        {(state?.tasks.length || 0) === 0 ? <p className="social-empty">还没有。在上面写上你卖什么，点「开始找客户」。</p> : <ul className="acq-tasks">
          {state!.tasks.map((task) => { const last = runFor(task); const running = state!.running && last?.id === state!.running;
            return <li key={task.id}>
              <PlatformIcon platform={task.platform} size={30} />
              <div className="acq-task-copy"><b title={`${task.accountLabel} · ${task.keywords.length} 个关键词`}>{task.name}</b>
                {last && <div className="acq-task-stats"><span title="看过的视频"><Video size={17} />{last.videos}</span><span title="找到的人"><UserPlus size={17} />{last.leads}</span>
                  <span className={`is-${last.status}`} role="img" title={`${RUN_STATUS[last.status]}${last.reason ? `：${last.reason}` : ""}`} aria-label={RUN_STATUS[last.status]}>{last.status === "done" ? <Check size={18} /> : last.status === "failed" ? <TriangleAlert size={18} /> : last.status === "stopped" ? <PauseCircle size={18} /> : <Clock size={18} />}</span></div>}
                {last?.reason && last.status !== "running" && <small className={`is-${last.status}`}>{last.reason}</small>}</div>
              <div className="acq-task-actions">
                {!running && <button type="button" className="acq-mini is-go" disabled={Boolean(pending) || Boolean(state!.running)} aria-label="开始" title="开始" onClick={() => api && void run(`start-${task.id}`, () => api.start(task.id), START_NOTE)}><Play size={17} /></button>}
                <button type="button" className="acq-mini" aria-label="编辑任务" disabled={Boolean(running)} onClick={() => edit(task)}><Pencil size={14} /></button>
                <button type="button" className="acq-mini" aria-label="删除任务" disabled={Boolean(running) || Boolean(pending)} onClick={() => api && window.confirm(`删除任务「${task.name}」？已找到的线索会保留。`) && void run(`remove-${task.id}`, () => api.removeTask(task.id))}><Trash2 size={14} /></button>
              </div>
            </li>; })}
        </ul>}
      </section>
    </div>

    {(anyActionPlatform || todayRows.length > 0 || queued > 0) && <section className="acq-card acq-today-card" aria-labelledby="acq-today">
      <div className="acq-sec"><h2 id="acq-today">今天</h2>
        {queued > 0 && <span className="acq-count" title="排队"><Clock size={18} />{queued}</span>}
        <div className="acq-filters">
          {queued > 0 && !state?.running && <button type="button" className="acq-mini is-go" disabled={Boolean(pending)} onClick={() => api && void run("resume", () => api.resume(), "继续执行排队的动作。")}><Play size={18} />继续执行</button>}
          {queued > 0 && <button type="button" className="acq-mini" title="取消排队" aria-label="取消排队" disabled={Boolean(pending)} onClick={() => api && window.confirm(`取消 ${queued} 个还没做的动作？`) && void run("cancel", () => api.cancelQueued())}><ListX size={18} /></button>}
          <button type="button" className="acq-mini" title="每天上限" aria-label="每天上限" onClick={() => setCapsDraft(capsDraft ? undefined : state?.caps)}><Settings2 size={18} /></button>
        </div>
      </div>
      {capsDraft && <div className="acq-caps">
        {KINDS.map((kind) => <label key={kind}>每个账号每天{ACTION_NAME[kind]}<input type="number" min={0} max={kind === "like" ? 200 : 100} value={capsDraft[kind]} onChange={(event) => { if (event.target.value !== "") setCapsDraft({ ...capsDraft, [kind]: Number(event.target.value) }); }} /></label>)}
        <button type="button" className="secondary-button" disabled={Boolean(pending)} onClick={() => api && void run("caps", async () => { const result = await api.saveCaps(capsDraft); if (result.ok) setCapsDraft(undefined); return result; }, "上限已保存。")}>保存</button>
        <small>上限设得越高，被平台限制的可能越大。平台一提示频繁，这个账号当天就会停下。</small>
      </div>}
      {todayRows.length > 0 && <ul className="acq-today">
        {todayRows.map(([accountId, today]) => <li key={accountId}>
          <PlatformIcon platform={accountOf(accountId)?.platform === "douyin" ? "douyin" : "kuaishou"} size={28} /><b>{accountName(accountId)}</b>
          {today.pausedUntil && <em title="平台提示频繁，今天已停下"><PauseCircle size={18} />今天已停下</em>}
          {KINDS.map((kind) => { const Icon = ACTION_ICON[kind], cap = state?.caps[kind] || 0; return <span key={kind} className={`acq-meter is-${kind}`} title={`${ACTION_NAME[kind]} ${today[kind]}/${cap}`}><Icon size={20} /><i><i style={{ width: `${cap ? Math.min(100, today[kind] / cap * 100) : 0}%` }} /></i><b>{today[kind]}</b></span>; })}
        </li>)}
      </ul>}
    </section>}

    </div>
    <section className="acq-card" aria-labelledby="acq-leads">
      <div className="acq-sec"><h2 id="acq-leads">找到 {counts.all} 人</h2>
        <div className="acq-filters">
          <select value={taskFilter} onChange={(event) => setTaskFilter(event.target.value)} aria-label="按任务看"><option value="">全部任务</option>{state?.tasks.map((task) => <option key={task.id} value={task.id}>{task.name}</option>)}</select>
          <div className="acq-seg" role="radiogroup" aria-label="按状态看">{(["new", "contacted", "ignored", "all"] as const).map((key) => <button type="button" role="radio" aria-checked={filter === key} key={key} className={filter === key ? "is-on" : ""} onClick={() => setFilter(key)}>{key === "all" ? "全部" : LEAD_STATUS[key]}</button>)}</div>
          <button type="button" className="acq-mini" title="导出表格" aria-label="导出表格" disabled={!counts.all || Boolean(pending)} onClick={() => api && void run("export", async () => { const result = await api.exportCsv(taskFilter); if (result.ok && result.state?.exported) setNotice("线索已导出成表格。"); return result; })}><Download size={18} /></button>
        </div>
      </div>
      {signalCounts.length > 0 && <div className="acq-intents" role="radiogroup" aria-label="按意向看">
        <button type="button" role="radio" aria-checked={!signalFilter} className={!signalFilter ? "is-on" : ""} onClick={() => setSignalFilter("")}>全部 {baseLeads.length}</button>
        {shownSignals.map(([signal, count], index) => <button type="button" role="radio" key={signal} aria-checked={signalFilter === signal} className={`is-tone-${index % 4}${signalFilter === signal ? " is-on" : ""}`} onClick={() => setSignalFilter(signalFilter === signal ? "" : signal)}>{(() => { const Icon = signalIcon(signal); return <Icon size={18} />; })()}{signal} {count}</button>)}
      </div>}
      {visibleLeads.length > 0 && anyActionPlatform && <div className="acq-bulk">
        <label className="acq-check"><input type="checkbox" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(visibleLeads.map((lead) => lead.id)))} />全选</label>
        {pickedLeads.length > 0 && <span>{pickedLeads.length} 人</span>}
        <button type="button" className="acq-mini" disabled={!pickedCan("like").length || Boolean(pending)} onClick={() => queue(pickedCan("like"), ["like"])}><Heart size={17} />点赞</button>
        <button type="button" className="acq-mini" disabled={!pickedCan("follow").length || Boolean(pending)} onClick={() => queue(pickedCan("follow"), ["follow"])}><UserPlus size={17} />关注</button>
        <button type="button" className="acq-mini is-go" disabled={!pickedCan("like").length || Boolean(pending)} onClick={() => queue(pickedCan("like"), ["like", "follow"])}>点赞 + 关注</button>
      </div>}
      {visibleLeads.length === 0 ? <p className="social-empty">{counts.all ? "这个筛选下没有线索。" : "还没有。开始找客户后，问价、想买的人会出现在这里。"}</p> : <ul className="acq-leads">
        {visibleLeads.map((lead) => { const acts = leadActs.get(lead.id) || {};
          return <li key={lead.id} className={`is-${lead.status}`}>
            {anyActionPlatform && <input type="checkbox" className="acq-pick" aria-label={`选择 ${lead.userName}`} disabled={!canDo(lead.platform, "like") && !canDo(lead.platform, "follow")} checked={picked.has(lead.id)} onChange={() => togglePick(lead.id)} />}
            <span className="acq-face"><CartoonAvatar seed={lead.userName || lead.id} size={52} /><span className="acq-face-badge"><PlatformIcon platform={lead.platform === "douyin" ? "douyin" : "kuaishou"} size={20} /></span></span>
            <div className="acq-lead-main">
              <div className="acq-lead-head"><b>{lead.userName || "未知昵称"}</b>{lead.signals.map(signalMark)}<small>{when(lead.commentAt)}{lead.region ? ` · ${lead.region}` : ""}</small></div>
              <p title={lead.comment}>{lead.comment}</p>
            </div>
            <div className="acq-lead-actions">
              <button type="button" className="acq-icon" title={`看视频：${lead.videoTitle || lead.videoId}`} aria-label="看视频" onClick={() => api && void run(`open-${lead.id}`, () => api.openLead(lead.id))}><Play size={22} /></button>
              {KINDS.map((kind) => actButton(lead, kind, acts[kind]))}
              <i />
              {lead.status === "new" && <button type="button" className="acq-icon" title="不要这个人" aria-label="不要这个人" onClick={() => api && void run(`i-${lead.id}`, () => api.setLead(lead.id, "ignored"))}><X size={22} /></button>}
              {lead.status === "ignored" && <button type="button" className="acq-icon" title="恢复" aria-label="恢复" onClick={() => api && void run(`n-${lead.id}`, () => api.setLead(lead.id, acts.like?.status === "done" || acts.follow?.status === "done" ? "contacted" : "new"))}><RotateCcw size={20} /></button>}
            </div>
          </li>; })}
      </ul>}
    </section>
    </div>
  </div>;
}
