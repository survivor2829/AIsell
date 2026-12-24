import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { onBeat } from "./beat";
import type { WorkflowController } from "./WechatWorkflow";
import { createMascotPet, type PetWork } from "./MascotPet";
import "./XiaoxiSprite.css";

// The company mascot as a desktop pet (user decisions 2026-11-08) that talks in a comic bubble: a warm line
// when something starts, the live title, detail and progress of the work while it runs, a happy or worried
// line when it ends. Touching and playing belong to MascotPet; what is shown about the work belongs here.

// Every run shows the live card (user 2026-11-26: the same card for every feature, not only 精准触达):
// step is the broad step now; the card keeps the last three steps of the current owner and starts over
// when it changes. owner defaults to the feature (kind), so a changing title or detail updates in place.
// ticking: the detail changes every second (touch countdown), so it stays out of the spoken status.
export type SpriteActivity = { kind: string; title: string; step?: string; owner?: string; detail?: string; ticking?: boolean; done?: number; total?: number; attention?: boolean; pausable?: boolean; spacePause?: boolean; paused?: boolean; resumable?: boolean; resumeNote?: string; stayable?: boolean };
type Line = { text: string; sub?: string; mood?: "done" | "error" | "" };

const GREETINGS: [RegExp, string][] = [
  [/朋友圈/, "我来帮你给朋友圈点赞、留言啦～"],
  [/触达|发消息|联系客户/, "我来帮你一个个联系客户啦～"],
  [/回复|接待/, "我帮你看着客户消息，有人找你我就回～"],
  [/联系人/, "我去把微信联系人搬过来～"],
  [/养号/, "我去帮你养号啦，刷刷视频、混个脸熟～"],
  [/分发|发布/, "视频我来帮你发出去～"],
  [/详情图|卖点/, "详情图交给我来画，好了叫你～"],
  [/GEO|文章|豆包/, "文章的事交给我，写好叫你～"],
  [/视频|素材|封面|包装|口播|成片/, "视频交给我来做，好了叫你～"],
  [/找客户|获客|线索/, "我去帮你找找有意向的客户～"],
  [/./, "这件事交给我啦～"]
];
const FINISHED: [RegExp, Line][] = [
  [/^wechat$/, { text: "微信这边都办好啦～", sub: "辛苦你等我一会儿", mood: "done" }],
  [/^nurture$/, { text: "这一轮养号跑完啦～", sub: "账号又涨了点人气", mood: "done" }],
  [/^publish$/, { text: "视频都交给平台啦～", sub: "结果在发布记录里", mood: "done" }],
  [/acquisition/, { text: "找客户这一轮跑完啦～", sub: "线索都放在获客页面里", mood: "done" }]
];
// Light remarks for the quiet moments.
const CHATTER = [
  "记得喝口水呀～", "坐久了，起来伸个懒腰吧～", "有我在，你放心忙别的～", "我在这儿呢，双击我就回到软件～",
  "今天的客户一定会多多的～", "看看远处，让眼睛休息一下～", "今天也辛苦啦～"
];
const pick = <T,>(list: T[]) => list[Math.floor(Math.random() * list.length)];
const greetingFor = (title: string) => (GREETINGS.find(([pattern]) => pattern.test(title)) || GREETINGS[GREETINGS.length - 1])[1];
const workFor = (activity: SpriteActivity | null, alert: string): PetWork => {
  if (alert) return "error";
  if (!activity || activity.paused) return null;
  if (activity.kind === "productDetail") return "drawing";
  return activity.kind === "wechat" || /消息|触达|回复|接待|朋友圈|联系人/.test(activity.title) ? "typing" : "work";
};

// The "working" dots step once a second on the shared heartbeat (beat.ts: resting when hidden, off with
// reduced motion). As an endless CSS animation they kept this transparent always-on-top window redrawing
// at the display rate for the whole task (hours of touch): about a quarter of a CPU core (2026-11-16).
function IngDots() {
  const [step, setStep] = useState(0);
  useEffect(() => onBeat(() => setStep((value) => (value + 1) % 3)), []);
  return <>{[0, 1, 2].map((index) => <i key={index} className={index === step ? "is-up" : undefined} />)}</>;
}

export function XiaoxiSprite({ workflow, activity, alert, unfinished = false }: { workflow: WorkflowController; activity: SpriteActivity | null; alert: string; unfinished?: boolean }) {
  const api = window.xiaoxiWorkflow;
  const [line, setLine] = useState<Line | null>(null);
  const [greeting, setGreeting] = useState("");
  const [typed, setTyped] = useState("");
  const lastKind = useRef("");
  const lastTitle = useRef("");
  const pressed = useRef(false);
  const lineTimer = useRef<number>();
  const host = useRef<HTMLDivElement>(null);
  const pet = useRef<ReturnType<typeof createMascotPet> | null>(null);
  // Tucked into a side of the screen (customer feedback 2026-11-12): only a strip shows, so no bubble until it leans out.
  // compact: a WeChat task on a laptop, 小玺 alone at the bottom-right corner (user 2026-12-07): the card sits above its head.
  // strip: narrow / high-DPI screen (<1278 px), top thin click-through progress strip strictly clear of WeChat controls.
  const [dock, setDock] = useState<{ side: "left" | "right" | null; revealed: boolean; compact?: boolean; strip?: boolean }>({ side: null, revealed: false });
  useEffect(() => {
    const off = api?.onSpriteDock?.(setDock);
    // Restored into its hiding place at launch: ask, since nothing was sent before this page existed.
    void api?.spriteDockState?.().then((state) => { if (state) setDock(state); }).catch(() => undefined);
    return off;
  }, [api]);
  const tucked = Boolean(dock.side) && !dock.revealed;
  // Tucked it hides behind the screen edge and peeks round it; leaning out under the pointer it is caught.
  useEffect(() => { pet.current?.setDock(dock.side, dock.revealed); }, [dock.side, dock.revealed]);
  // What the pet says for fun must never cover the live state of the work.
  const quiet = useRef(true);
  quiet.current = !activity && !alert && !greeting && !line?.mood;

  const show = (next: Line, ms = 5200) => {
    window.clearTimeout(lineTimer.current);
    setLine(next);
    if (ms) lineTimer.current = window.setTimeout(() => setLine(null), ms);
  };

  useEffect(() => {
    if (!host.current) return;
    const created = createMascotPet(host.current, {
      walk: async (dx) => api?.spriteWalk?.(dx),
      stopWalk: () => api?.spriteWalkStop?.(),
      say: (text, ms) => { if (quiet.current) show({ text }, ms); },
      openMain: () => { void api?.showMain(); }
    });
    pet.current = created;
    const offCursor = api?.onSpriteCursor?.((point: { x: number; y: number }) => created.cursor(point.x, point.y));
    const offDrag = api?.onSpriteDrag?.((speed: { vx: number; vy: number }) => created.dragMove(speed.vx, speed.vy));
    return () => { offCursor?.(); offDrag?.(); created.destroy(); pet.current = null; };
  }, [api]);

  // Something started, changed, or ended.
  useEffect(() => {
    const kind = activity?.kind || "";
    if (kind && !activity!.paused && (kind !== lastKind.current || activity!.title !== lastTitle.current) && !lastKind.current) {
      setGreeting(greetingFor(activity!.title));
      window.setTimeout(() => setGreeting(""), 4200);
    }
    // A paused run is not a finished one: no 「都办好啦」.
    // unfinished is about the WeChat run; other features finish on their own.
    if (!kind && lastKind.current && !alert && !(unfinished && lastKind.current === "wechat")) {
      const done = FINISHED.find(([pattern]) => pattern.test(lastKind.current));
      if (done) show(done[1]);
    }
    lastKind.current = kind; lastTitle.current = activity?.title || "";
  }, [activity?.kind, activity?.title, alert]);

  // The live log (user 2026-11-24, version C): the last three broad steps; a new one slides in at the
  // bottom, finished ones are ticked and dimmed. It starts over when the work changes or ends.
  const [steps, setSteps] = useState<{ id: number; text: string }[]>([]);
  const stepId = useRef(0);
  const stepOwner = useRef("");
  useEffect(() => {
    const owner = activity ? activity.owner ?? activity.kind : "";
    const text = activity?.step || "";
    const fresh = owner !== stepOwner.current;
    stepOwner.current = owner;
    if (!owner) { setSteps([]); return; }
    if (fresh) { setSteps(text ? [{ id: ++stepId.current, text }] : []); return; }
    // A step already in the log is not added again (touch: the click after an AI look is the same "找这位客户").
    if (text) setSteps((list) => list.some((item) => item.text === text) ? list : [...list, { id: ++stepId.current, text }].slice(-3));
  }, [activity?.kind, activity?.owner, activity?.step, Boolean(activity)]);

  // One-off lines from the main process (a finished video, a failed job).
  useEffect(() => api?.onSpriteSay?.((said: Line) => show(said, said.mood === "error" ? 9000 : 6000)), [api]);

  // The pet acts out whatever is really going on.
  const work = workFor(activity, alert);
  useEffect(() => { pet.current?.setWork(work); }, [work]);
  useEffect(() => {
    if (line?.mood === "done") pet.current?.celebrate();
    else if (line?.mood === "error") pet.current?.oops();
  }, [line]);

  // Small talk now and then, never over the work.
  useEffect(() => {
    let timer = 0;
    const chatter = () => {
      timer = window.setTimeout(chatter, 60000 + Math.random() * 90000);
      if (quiet.current && Math.random() < .4) show({ text: pick(CHATTER) }, 4200);
    };
    timer = window.setTimeout(chatter, 40000);
    return () => window.clearTimeout(timer);
  }, []);

  // The words being typed out like someone talking.
  const message: Line | null = alert ? { text: "遇到点小麻烦～", sub: alert, mood: "error" }
    : line || (greeting ? { text: greeting, sub: activity?.title } : null);
  useEffect(() => {
    const text = message?.text || "";
    setTyped("");
    if (!text) return;
    let i = 0;
    const timer = window.setInterval(() => { i += 1; setTyped(text.slice(0, i)); if (i >= text.length) window.clearInterval(timer); }, 55);
    return () => window.clearInterval(timer);
  }, [message?.text]);

  const percent = activity?.total ? Math.round((activity.done || 0) / activity.total * 100) : null;
  const interactive = (on: boolean) => { if (!pressed.current) api?.spriteInteractive?.(on); };
  // Holding the pet hands the dragging to the main process; letting go without moving is a touch.
  const down = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    pressed.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    api?.spriteDragStart?.();
  };
  const up = async (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!pressed.current) return;
    pressed.current = false;
    const { clientX, clientY } = event;
    const result = await api?.spriteDragEnd?.();
    if (result?.caught) return; // Picked up again in mid-air: that press finishes the job.
    if (result?.moved) pet.current?.dragEnd(Number(result.impact) || 0);
    else pet.current?.click(clientX, clientY);
  };

  if (dock.strip) {
    const currentStep = steps.length > 0 ? steps[steps.length - 1].text : "";
    const stripTitle = alert ? "遇到点小麻烦" : activity?.title || line?.text || "任务运行中";
    const stripSub = alert || currentStep || activity?.detail || line?.sub || "";
    const stripCount = percent !== null ? (activity!.total === 100 ? `${percent}%` : `${activity!.done}/${activity!.total}`) : "";
    return <main className="floating-shell workflow-floating-shell xiaoxi-shell is-strip">
      <section className={`xiaoxi-strip${alert ? " is-error" : ""}`} role="status" aria-live="polite">
        <span className="xiaoxi-ing"><IngDots /></span>
        <strong className="xiaoxi-strip-title">{stripTitle}</strong>
        {stripSub && <span className="xiaoxi-strip-sub" {...(activity?.ticking ? { "aria-live": "off" as const, "aria-hidden": true } : {})}>{stripSub}</span>}
        {stripCount && <b className="xiaoxi-strip-count">{stripCount}</b>}
        {percent !== null && <span className="xiaoxi-strip-bar" aria-hidden="true"><span style={{ width: `${percent}%` }} /></span>}
        {activity?.pausable && <span className="xiaoxi-strip-hint">{activity.spacePause ? "双击空格暂停" : "托盘可暂停"}</span>}
      </section>
    </main>;
  }

  return <main className={`floating-shell workflow-floating-shell xiaoxi-shell${dock.side === "left" ? " is-dock-left" : ""}${dock.compact ? " is-compact" : ""}`}>
    <div className="xiaoxi-roam">
      {/* The work card mounts once and updates in place: keyed by "work", not by its changing text, so it
          no longer pops again on every step (customer complaint 2026-11-24). One-off lines still pop. */}
      {(message || activity) && !tucked && <section className={`xiaoxi-bubble${message?.mood ? ` is-${message.mood}` : ""}${!message && activity ? " is-card" : ""}`} key={message ? `say:${message.text}` : "work"} role="status" aria-live="polite"
        onPointerEnter={() => interactive(true)} onPointerLeave={() => interactive(false)}>
        {message ? <>
          <strong>{typed}{typed.length < message.text.length && <i className="xiaoxi-caret" />}</strong>
          {message.sub && <span className="xiaoxi-sub">{message.sub}</span>}
        </> : activity && <>
          <span className="xiaoxi-card-head"><strong>{activity.title}</strong>{!activity.paused && <span className="xiaoxi-ing"><IngDots /></span>}
            {percent !== null && <b>{activity.total === 100 ? `${percent}%` : `${activity.done}/${activity.total}`}</b>}</span>
          {steps.length > 0 && <ol className="xiaoxi-log">{steps.map((item, index) => {
            const now = index === steps.length - 1;
            return <li key={item.id} className={now ? "is-now" : undefined}><i aria-hidden="true">{now ? "›" : "✓"}</i>{item.text}</li>;
          })}</ol>}
          {/* The countdown changes every second: kept out of the spoken status. */}
          {activity.detail && <span className="xiaoxi-sub" {...(activity.ticking ? { "aria-live": "off" as const, "aria-hidden": true } : {})}>{activity.detail}</span>}
          {percent !== null && <span className="xiaoxi-bar" aria-hidden="true"><span style={{ width: `${percent}%` }} /></span>}
        </>}
        {/* Always render a clickable "先暂停" fallback alongside the double-space hint so a user
            never loses control if Windows blocks or detaches the global keyboard hook. */}
        {activity?.pausable && <div className="xiaoxi-pause-bar">
          {activity.spacePause && <span className="xiaoxi-space-hint"><b>双击空格</b>暂停</span>}
          <button type="button" className="xiaoxi-link" onClick={() => void (activity.kind === "contactCleanup" ? api?.stopUnreachableDelete?.() : workflow.run(() => api!.pause()))}>先暂停</button>
        </div>}
        {activity?.resumable && <div className="xiaoxi-pause-bar">
          {activity.resumeNote && <span className="xiaoxi-sub">{activity.resumeNote}</span>}
          {!activity.resumeNote && activity.spacePause && <span className="xiaoxi-space-hint"><b>双击空格</b>或</span>}
          <button type="button" className="xiaoxi-resume" data-xiaoxi-workflow-start disabled={workflow.busy} onClick={() => void workflow.run(() => api!.resume())}>继续</button>
          {activity.stayable && <button type="button" className="xiaoxi-link" onClick={() => void workflow.run(() => api!.pause())}>先不继续</button>}
        </div>}
      </section>}
      <button type="button" className="xiaoxi-buddy" aria-label="吉祥物：双击回到软件，按住可以拖动，右键可以藏到边上或先隐藏"
        onClick={(event) => { if (event.detail === 0) void api?.showMain(); }}
        onContextMenu={(event) => { event.preventDefault(); api?.spriteMenu?.(); }}
        onPointerEnter={() => { interactive(true); api?.spritePeek?.(true); }}
        onPointerLeave={() => { interactive(false); pet.current?.leave(); api?.spritePeek?.(false); }}
        onPointerMove={(event) => { if (!pressed.current) pet.current?.hover(event.clientX, event.clientY); }}
        onPointerDown={down} onPointerUp={(event) => void up(event)} onPointerCancel={(event) => void up(event)}>
        <div className="xiaoxi-pet" ref={host} />
      </button>
    </div>
  </main>;
}
