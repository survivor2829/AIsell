import { useEffect, useState } from "react";
import { AppWindow, Camera, Clapperboard, FolderOpen, House, ImageUp, MapPin, MessageSquareText, Moon, PackagePlus, Radar, RotateCw, Square, Sun, Volume1, Volume2, X } from "lucide-react";

// 手机矩阵 batch actions on the ticked phones (part 4): one press, every ticked phone does it, and the
// progress card says which phones are done and which did not make it and why.
export type PickedFileItem = { id: string; name: string };
export type BatchResult = { serial: string; status: "waiting" | "running" | "done" | "failed" | "skipped"; error: string; hint: string };
export type BatchState = { id: number; kind: string; label: string; total: number; done: number; failed: number; running: boolean; stopping: boolean; folder: string; waitingUser: number; results: BatchResult[] };
export type BatchApi = {
  batchStart: (kind: string, serials: string[], options?: Record<string, unknown>) => Promise<{ ok: boolean; state?: BatchState; error?: string }>;
  batchStop: () => Promise<{ ok: boolean; state?: BatchState | null }>;
  batchStatus: () => Promise<{ ok: boolean; state?: BatchState | null }>;
  pickFiles: (kind: string) => Promise<{ ok: boolean; state?: PickedFileItem[] }>;
  openFolder: (folder: string) => Promise<{ ok: boolean; state?: boolean }>;
  onBatch: (callback: (state: BatchState | null) => void) => () => void;
};

// The apps people open most on these phones; any other app goes in by its package name.
const APPS = [
  { name: "抖音", pkg: "com.ss.android.ugc.aweme" }, { name: "抖音极速版", pkg: "com.ss.android.ugc.aweme.lite" },
  { name: "快手", pkg: "com.smile.gifmaker" }, { name: "快手极速版", pkg: "com.kuaishou.nebula" },
  { name: "小红书", pkg: "com.xingin.xhs" }, { name: "微信", pkg: "com.tencent.mm" }
];

const PUBLISH_PLATFORMS = [
  { id: "douyin", label: "抖音" },
  { id: "kuaishou", label: "快手" },
  { id: "shipinhao", label: "视频号" },
  { id: "xhs", label: "小红书" }
];

const PATROL_PLATFORMS = [
  { id: "douyin", label: "抖音" },
  { id: "kuaishou", label: "快手" },
  { id: "xhs", label: "小红书" }
];

const HOOK_OPTIONS = [
  { id: "quote_sheet", label: "选型算账表", desc: "按业务规模与场景聊投入产出账，引发好奇" },
  { id: "trial_video", label: "同场景实测原片", desc: "聊真实工况效果与关键细节实测，勾进主页" },
  { id: "pitfall_list", label: "避坑参数清单", desc: "提醒核对真实配置与本地售后保障，建立专业感" }
];

type Panel = "" | "dispatch_video" | "dispatch_patrol" | "text" | "open" | "reboot";

export function PhoneBatchBar({ api, serials, names }: { api: BatchApi; serials: string[]; names: Record<string, string> }) {
  const [batch, setBatch] = useState<BatchState | null>(null);
  const [panel, setPanel] = useState<Panel>("");
  const [text, setText] = useState("");
  const [pkg, setPkg] = useState("");
  const [dispatchFiles, setDispatchFiles] = useState<PickedFileItem[]>([]);
  const [dispatchPlatform, setDispatchPlatform] = useState("douyin");
  const [dispatchLocations, setDispatchLocations] = useState("");
  const [dispatchTitle, setDispatchTitle] = useState("");
  const [dispatchTopic, setDispatchTopic] = useState("");
  const [patrolPlatform, setPatrolPlatform] = useState("douyin");
  const [patrolAccounts, setPatrolAccounts] = useState("");
  const [patrolHook, setPatrolHook] = useState("quote_sheet");
  const [message, setMessage] = useState("");
  const [closed, setClosed] = useState(0);
  useEffect(() => {
    let active = true;
    const off = api.onBatch((state) => { if (active) setBatch(state); });
    void api.batchStatus().then((result) => { if (active && result.state) setBatch(result.state); });
    return () => { active = false; off(); };
  }, [api]);

  const busy = Boolean(batch?.running);
  const disabled = busy || !serials.length;
  const start = async (kind: string, options: Record<string, unknown> = {}) => {
    setMessage("");
    const result = await api.batchStart(kind, serials, options);
    if (!result.ok) { setMessage(result.error || "没开始，请再试一次。"); return; }
    if (result.state) setBatch(result.state);
    setPanel("");
  };
  const withFiles = async (kind: "install" | "media") => {
    const picked = (await api.pickFiles(kind)).state || [];
    if (!picked.length) return;
    await start(kind, kind === "install" ? { apkId: picked[0].id } : { fileIds: picked.map((item) => item.id) });
  };
  const pickDispatchVideos = async () => {
    setMessage("");
    const picked = (await api.pickFiles("video")).state || [];
    if (picked.length) setDispatchFiles(picked.slice(0, 50));
  };
  const toggle = (next: Panel) => { setPanel(panel === next ? "" : next); setMessage(""); };
  const parsedPois = [...new Set(dispatchLocations.split(/[\r\n,，;；]+/).map((s) => s.trim().slice(0, 40)).filter(Boolean))].slice(0, 50);
  const parsedPeers = [...new Set(patrolAccounts.split(/[\r\n,，;；]+/).map((s) => s.replace(/^@+/, "").trim().slice(0, 40)).filter(Boolean))].slice(0, 60);

  const doneOk = batch?.results.filter((item) => item.status === "done").length || 0;
  const skippedCount = batch?.results.filter((item) => item.status === "skipped").length || 0;
  const failed = batch?.results.filter((item) => item.status === "failed") || [];
  const asking = batch?.running ? batch.results.filter((item) => item.hint) : [];
  const showCard = batch && batch.id !== closed;
  const batchSummaryText = batch
    ? batch.running
      ? `${batch.stopping ? "正在停下" : "进行中"} · ${batch.done}/${batch.total}`
      : batch.failed === 0 && skippedCount === 0
        ? `${doneOk} 部都做好了`
        : [
            doneOk > 0 ? `${doneOk} 部做好` : "",
            batch.failed > 0 ? `${batch.failed} 部没成` : "",
            skippedCount > 0 ? `${skippedCount} 部已停下跳过` : ""
          ].filter(Boolean).join("，")
    : "";
  return <div className="pm-batch">
    <div className="pm-batch-bar" role="toolbar" aria-label="批量操作勾选的手机">
      <span className="pm-batch-title">批量操作 <small>{serials.length ? `对勾选的 ${serials.length} 部` : "先勾选手机"}</small></span>
      <button type="button" className="is-accent" disabled={disabled} aria-expanded={panel === "dispatch_video"} onClick={() => toggle("dispatch_video")}><Clapperboard size={16} />派片挂定位发</button>
      <button type="button" className="is-accent" disabled={disabled} aria-expanded={panel === "dispatch_patrol"} onClick={() => toggle("dispatch_patrol")}><Radar size={16} />盯同行抢首评</button>
      <button type="button" disabled={disabled} onClick={() => void withFiles("install")}><PackagePlus size={16} />装 App</button>
      <button type="button" disabled={disabled} onClick={() => void withFiles("media")}><ImageUp size={16} />传到相册</button>
      <button type="button" disabled={disabled} aria-expanded={panel === "text"} onClick={() => toggle("text")}><MessageSquareText size={16} />发文字</button>
      <button type="button" disabled={disabled} aria-expanded={panel === "open"} onClick={() => toggle("open")}><AppWindow size={16} />打开 App</button>
      <button type="button" disabled={disabled} onClick={() => void start("key", { key: "home" })}><House size={16} />回桌面</button>
      <button type="button" disabled={disabled} onClick={() => void start("key", { key: "wake" })}><Sun size={16} />亮屏</button>
      <button type="button" disabled={disabled} onClick={() => void start("key", { key: "sleep" })}><Moon size={16} />息屏</button>
      <button type="button" disabled={disabled} onClick={() => void start("key", { key: "volume_up" })}><Volume2 size={16} />音量+</button>
      <button type="button" disabled={disabled} onClick={() => void start("key", { key: "volume_down" })}><Volume1 size={16} />音量-</button>
      <button type="button" disabled={disabled} onClick={() => void start("screenshot", { names: Object.fromEntries(serials.map((serial) => [serial, names[serial] || serial])) })}><Camera size={16} />截图</button>
      <button type="button" disabled={disabled} aria-expanded={panel === "reboot"} onClick={() => toggle("reboot")}><RotateCw size={16} />重启</button>
    </div>

    {panel === "dispatch_video" && <form className="pm-batch-panel pm-dispatch-panel" onSubmit={(event) => {
      event.preventDefault();
      void start("dispatch_video", { fileIds: dispatchFiles.map((item) => item.id), platform: dispatchPlatform, locations: dispatchLocations, title: dispatchTitle, topic: dispatchTopic });
    }}>
      <p><strong>一机一卡独立流量 + 临时挂 POI 定位错片发布：</strong>选多条视频会自动按「1 台手机分 1 条不同视频」错开派发；填多个定位词也会自动错开组合轮流挂上，不绑死手机。</p>
      <div className="pm-dispatch-grid">
        <div className="pm-dispatch-step">
          <span className="pm-field-label">1. 选择要派发的视频</span>
          <div className="pm-batch-row">
            <button type="button" onClick={() => void pickDispatchVideos()}><Clapperboard size={15} />{dispatchFiles.length ? `重新选视频（已选 ${dispatchFiles.length} 条）` : "选多条本地视频"}</button>
            {dispatchFiles.length > 0 && <span className="pm-dispatch-hint">预览：{dispatchFiles.slice(0, 3).map((item) => item.name).join("、")}{dispatchFiles.length > 3 ? ` 等 ${dispatchFiles.length} 条` : ""}</span>}
          </div>
          {dispatchFiles.length > 0 && dispatchFiles.length < serials.length && (
            <small className="pm-dispatch-sub">提示：已选 {dispatchFiles.length} 条视频少于勾选的 {serials.length} 部手机，超出部分将循环视频并自动错开定位组合（选满 {serials.length} 条可做到完全一机一片）。</small>
          )}
        </div>
        <div className="pm-dispatch-step">
          <span className="pm-field-label">2. 发布到哪个平台</span>
          <div className="pm-pill-group" role="radiogroup" aria-label="发布平台">
            {PUBLISH_PLATFORMS.map((item) => <button type="button" key={item.id} aria-pressed={dispatchPlatform === item.id} onClick={() => setDispatchPlatform(item.id)}>{item.label}</button>)}
          </div>
        </div>
        <label className="pm-dispatch-step">
          <span className="pm-field-label"><MapPin size={14} /> 3. 本次临时 POI 定位词（选填，填 1 个或多个用逗号隔开，自动轮流分给手机）</span>
          <input value={dispatchLocations} maxLength={400} onChange={(event) => setDispatchLocations(event.target.value)}
            placeholder="例如：青浦展训中心，昆山模具工业园，嘉定汽车城（留空则不挂定位）" />
          {parsedPois.length > 0 && <small className="pm-dispatch-sub">本次已去重识别 {parsedPois.length} 个定位，将按勾选手机顺序（第 1 台→{parsedPois[0]}{parsedPois[1] ? `、第 2 台→${parsedPois[1]}` : ""}…）轮流错开挂载</small>}
        </label>
        <div className="pm-batch-row">
          <input value={dispatchTitle} maxLength={100} onChange={(event) => setDispatchTitle(event.target.value)} placeholder="统一标题文案（选填，留空默认用每条视频文件名）" aria-label="统一标题文案" />
          <input value={dispatchTopic} maxLength={100} onChange={(event) => setDispatchTopic(event.target.value)} placeholder="话题标签（选填，如 #清洁设备 #工厂实拍）" aria-label="话题标签" />
          <button type="submit" className="is-primary" disabled={!dispatchFiles.length}>一键派给 {serials.length} 部手机去发</button>
        </div>
      </div>
    </form>}
    {panel === "dispatch_patrol" && <form className="pm-batch-panel pm-dispatch-panel" onSubmit={(event) => {
      event.preventDefault();
      void start("dispatch_patrol", { accounts: patrolAccounts, platform: patrolPlatform, hookPreset: patrolHook, splitAcrossPhones: true });
    }}>
      <p><strong>盯死同行大号新片抢前排专业评：</strong>填好要盯的同行大号，系统会自动平分给勾选的 {serials.length} 部手机盯它们最新发布的视频，用懂行算账口吻留干货评点（绝不留微信号防封号），有人回私信立刻在上方亮红灯。</p>
      <div className="pm-dispatch-grid">
        <div className="pm-dispatch-step">
          <span className="pm-field-label">1. 巡逻平台</span>
          <div className="pm-pill-group" role="radiogroup" aria-label="巡逻平台">
            {PATROL_PLATFORMS.map((item) => <button type="button" key={item.id} aria-pressed={patrolPlatform === item.id} onClick={() => setPatrolPlatform(item.id)}>{item.label}</button>)}
          </div>
        </div>
        <label className="pm-dispatch-step">
          <span className="pm-field-label">2. 要盯紧的同行大号名称（逗号或换行隔开，自动分给各手机避免撞车）</span>
          <textarea rows={2} value={patrolAccounts} maxLength={1200} onChange={(event) => setPatrolAccounts(event.target.value)}
            placeholder="例如：某某清洁设备厂家，某某洗地机源头厂，某某环卫机械…" />
          {parsedPeers.length > 0 && <small className="pm-dispatch-sub">共 {parsedPeers.length} 个同行号 · 勾选 {serials.length} 部手机将各自错开盯防，不扎堆同一视频</small>}
        </label>
        <div className="pm-dispatch-step">
          <span className="pm-field-label">3. 评论区专业勾人话术方向（不带联系方式）</span>
          <div className="pm-hook-cards" role="radiogroup" aria-label="专业钩子方向">
            {HOOK_OPTIONS.map((item) => <button type="button" key={item.id} aria-pressed={patrolHook === item.id} onClick={() => setPatrolHook(item.id)}>
              <strong>{item.label}</strong><span>{item.desc}</span>
            </button>)}
          </div>
        </div>
        <div className="pm-batch-row">
          <button type="submit" className="is-primary" disabled={!parsedPeers.length}>下发给 {serials.length} 部手机开始巡逻</button>
        </div>
      </div>
    </form>}
    {panel === "text" && <form className="pm-batch-panel" onSubmit={(event) => { event.preventDefault(); void start("text", { text }); }}>
      <p>先在每部手机上点好输入框（可以用上面的同步操作一起点），再把文字一次发过去。中文也可以。</p>
      <div className="pm-batch-row"><input value={text} maxLength={2000} onChange={(event) => setText(event.target.value)} placeholder="要发到手机上的文字" aria-label="要发到手机上的文字" />
        <button type="submit" className="is-primary" disabled={!text.trim()}>发到 {serials.length} 部手机</button></div>
    </form>}
    {panel === "open" && <div className="pm-batch-panel">
      <p>勾选的手机一起打开这个 App：</p>
      <div className="pm-batch-apps">{APPS.map((app) => <button type="button" key={app.pkg} onClick={() => void start("open", { pkg: app.pkg, appName: app.name })}>{app.name}</button>)}</div>
      <form className="pm-batch-row" onSubmit={(event) => { event.preventDefault(); void start("open", { pkg }); }}>
        <input value={pkg} onChange={(event) => setPkg(event.target.value)} placeholder="其他 App 的包名，例如 com.xingin.xhs" aria-label="App 包名" />
        <button type="submit" disabled={!pkg.trim()}>打开</button>
      </form>
    </div>}
    {panel === "reboot" && <div className="pm-batch-panel is-warn">
      <p>重启 {serials.length} 部手机？重启要一两分钟，期间画面会断开，开机后会自动连回来。</p>
      <div className="pm-batch-row"><button type="button" onClick={() => setPanel("")}>先不重启</button><button type="button" className="is-primary" onClick={() => void start("reboot")}>确认重启</button></div>
    </div>}
    {message && <p className="pm-alert" role="alert">{message}</p>}

    {showCard && <section className={`pm-batch-card${batch.running ? "" : batch.failed ? " is-failed" : skippedCount ? " is-stopped" : " is-done"}`} aria-live="polite">
      <header>
        <strong>{batch.label}</strong>
        <span>{batchSummaryText}</span>
        {batch.running ? <button type="button" disabled={batch.stopping} onClick={() => void api.batchStop()}><Square size={14} />停下</button>
          : <button type="button" className="pm-close" aria-label="收起结果" onClick={() => setClosed(batch.id)}><X size={16} /></button>}
      </header>
      <i className="pm-batch-progress"><b style={{ width: `${batch.total ? (batch.done / batch.total) * 100 : 0}%` }} /></i>
      {asking.length > 0 && <div className="pm-batch-ask" role="alert"><p>{asking[0].hint}</p><span>等你点的手机：{asking.map((item) => names[item.serial] || item.serial).join("、")}</span></div>}
      {failed.length > 0 && <ul className="pm-batch-failed">{failed.map((item) => <li key={item.serial}><b>{names[item.serial] || item.serial}</b>{item.error}</li>)}</ul>}
      {!batch.running && batch.folder && <button type="button" className="pm-batch-folder" onClick={() => void api.openFolder(batch.folder)}><FolderOpen size={16} />打开截图文件夹</button>}
    </section>}
  </div>;
}
