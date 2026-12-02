import { BusinessDemoReel, MODULE_TAGLINES, VideoExamples, WechatDemoReel } from './VideoExamples';
import { PhoneMatrixDemo } from './PhoneMatrixDemo';
import {
  ArrowRight,
  Bot,
  CheckCircle2,
  Clock3,
  Clapperboard,
  Folder,
  ListTodo,
  MessageCircle,
  Globe2,
  MapPin,
  Palette,
  RadioTower,
  Search,
  Send,
  Share2,
  Smartphone,
  Sparkles,
  Sprout,
  ThumbsUp,
  UserRound,
  UsersRound,
  Video
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType
} from "react";
import type { WorkflowController, WorkflowTask } from "./WechatWorkflow";
import { AGENT_ROLE_IDENTITIES, appearanceFor, appearanceStyle, type WorkspaceRoleKey, type RolePreference } from "./role-appearance";
import type { ContentProduction } from "./content-production-types";
import { lowPowerDevice, useWindowActive } from "./power-saving";
import "./AgentHome.css";

export { AGENT_ROLE_IDENTITIES } from "./role-appearance";
export type { AgentRoleKey } from "./role-appearance";
// Roles whose module home is this page: the three workspaces plus 精准获客 and 账号运营 (小丽, 2026-11-04).
type AgentRoleKey = WorkspaceRoleKey | "business" | "tutorials";

export type AgentHomeTarget =
  | "workflow"
  | "phone-matrix"
  | "nurture"
  | "reply"
  | "expert"
  | "contact-sync"
  | "touch"
  | "moments"
  | "accounts"
  | "product-detail"
  | "materials"
  | "workspace"
  | "finished"
  | "ai-video"
  | "product-video"
  | "business-map"
  | "business-keyword"
  | "business-geo"
  | "publish"
  | "ai-check"
  | "leads"
  | "data";

type RoleCapability = {
  key: AgentHomeTarget;
  label: string;
  description: string;
  icon: ComponentType<{ size?: number; strokeWidth?: number }>;
  available?: boolean;
};

type RoleDefinition = {
  key: AgentRoleKey;
  name: string;
  responsibility: string;
  portraitKey: string;
  // A single still portrait (no idle/motion frames), e.g. business-assistant.png.
  portraitFile?: string;
  intro: string;
  primaryLabel: string;
  primaryTarget: AgentHomeTarget;
  capabilities: RoleCapability[];
};

const ROLE_DEFINITIONS: Record<AgentRoleKey, RoleDefinition> = {
  agent: {
    key: "agent",
    ...AGENT_ROLE_IDENTITIES.agent,
    portraitKey: "xiaoxi-integrated",
    intro: "联系客户、回应咨询，把每次沟通接着做下去。",
    primaryLabel: "联系客户",
    primaryTarget: "touch",
    capabilities: [
      { key: "touch", label: "精准触达", description: "核对联系人后，发送合适的消息", icon: Send },
      { key: "reply", label: "自动回复", description: "按已确认的资料接待咨询，您可随时接手", icon: MessageCircle },
      { key: "moments", label: "朋友圈运营", description: "分享产品与案例，查看客户互动", icon: ThumbsUp },
      { key: "workflow", label: "今日计划", description: "查看今天要做的事", icon: ListTodo },
      { key: "contact-sync", label: "联系人同步", description: "更新本机微信联系人", icon: UsersRound },
      { key: "expert", label: "AI 专家", description: "整理产品和客户资料，让回复更贴合业务", icon: Bot }
    ]
  },
  production: {
    key: "production",
    ...AGENT_ROLE_IDENTITIES.production,
    portraitKey: "xiaohui-integrated",
    intro: "把素材和卖点，做成客户看得懂的短视频。",
    primaryLabel: "制作短视频",
    primaryTarget: "workspace",
    capabilities: [
      { key: "workspace", label: "线索视频混剪", description: MODULE_TAGLINES["ai-editing"], icon: Clapperboard },
      { key: "product-video", label: "场景效果视频", description: MODULE_TAGLINES["product-video"], icon: Video },
      { key: "ai-video", label: "数字人视频", description: "上传您的出镜视频，让数字分身替您讲产品", icon: UserRound }
    ]
  },
  operations: {
    key: "operations",
    ...AGENT_ROLE_IDENTITIES.operations,
    portraitKey: "xiaolian-integrated",
    intro: "把产品卖点讲清楚，详情图、参数图一起准备。",
    primaryLabel: "制作产品详情图",
    primaryTarget: "product-detail",
    capabilities: [
      { key: "product-detail", label: "产品详情图", description: "制作可以发给客户的产品图片", icon: Sparkles }
    ]
  },
  business: {
    key: "business",
    ...AGENT_ROLE_IDENTITIES.business,
    portraitKey: "business-assistant",
    intro: "从同行视频的评论和附近企业里，找出想买的人，整理成线索。",
    primaryLabel: "开始找客户",
    primaryTarget: "business-keyword",
    capabilities: [
      { key: "business-geo", label: "GEO推广", description: "让有需求的客户在 AI 搜索里更容易找到您", icon: Globe2, available: true },
      // Same order as the sidebar (BUSINESS_MODULES).
      { key: "business-map", label: "地图获客", description: "找到附近企业，查资料、留线索、接着跟进", icon: MapPin },
      { key: "business-keyword", label: "关键词获客", description: "从同行视频的评论里，找出问价、想买的人", icon: Search }
    ]
  },
  // 账号运营（用户 2026-11-04）：点开先见小丽，手机矩阵放第一位，养号、一键分发照旧。
  tutorials: {
    key: "tutorials",
    ...AGENT_ROLE_IDENTITIES.tutorials,
    portraitKey: "tutorial-assistant",
    intro: "一台电脑管好几十部手机，新号养起来，视频一键发出去。",
    primaryLabel: "打开手机矩阵",
    primaryTarget: "phone-matrix",
    capabilities: [
      { key: "phone-matrix", label: "手机矩阵", description: "集线器插上电脑，几十部手机一起看、一起操作", icon: Smartphone },
      { key: "nurture", label: "养号", description: "新抖音号按 8 天计划自动刷、自动互动", icon: Sprout },
      { key: "publish", label: "一键分发", description: "一条视频同时发到抖音、快手、小红书、视频号", icon: Share2 }
    ]
  }
};

type ProductionSnapshot = {
  assets: string | null;
  tasks: string | null;
  openTasks: string | null;
  hasOpenTasks: boolean;
  finished: string | null;
  latestTask: ContentProduction | null;
  loading: boolean;
  error: string;
};

type Metric = {
  label: string;
  value: string;
  unit?: string;
  detail: string;
  // Shown even with a number: the customer has something to act on (AGENTS.md 界面设计).
  actionable?: boolean;
  icon: ComponentType<{ size?: number; strokeWidth?: number }>;
  // 没有数字的入口：只留大字，整块可点（用户 2026-11-11：不要「可进入」这种废话）。
  target?: AgentHomeTarget;
};

type ImportantTask = {
  title: string;
  detail: string;
  status: string;
  target: AgentHomeTarget;
  action: string;
};

type PortraitFrame = "idle" | "blink" | "wave";
type DatedWorkflowTask = WorkflowTask & { completedAt?: string };
type FrameAvailability = Partial<Record<PortraitFrame, boolean>>;

const CONTENT_LIST_LIMIT = 500;
const PORTRAIT_FRAMES: PortraitFrame[] = ["idle"];
const EMPTY_FRAME_AVAILABILITY: FrameAvailability = {};
const WORKFLOW_STATUS_LABELS: Record<WorkflowTask["status"], string> = {
  pending: "待执行",
  running: "进行中",
  completed: "已完成",
  cancelled: "已取消",
  needs_attention: "已跳过",
  missed: "已错过"
};
const WORKFLOW_STATUS_PRIORITY: Record<WorkflowTask["status"], number> = {
  running: 0,
  needs_attention: 1,
  missed: 2,
  pending: 3,
  completed: 4,
  cancelled: 5
};

function boundedCount(count: number, returnedCount: number) {
  return `${returnedCount >= CONTENT_LIST_LIMIT ? "≥" : ""}${count}`;
}

function localDateKey(value: Date | string) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function belongsToToday(task: WorkflowTask, today: string) {
  if (task.repeat === "daily") return true;
  if (task.scheduledAt) return localDateKey(task.scheduledAt) === today;
  return true;
}

function completedToday(task: DatedWorkflowTask, today: string) {
  if (task.status !== "completed") return false;
  if (task.lastCompletedDate) return task.lastCompletedDate === today;
  return Boolean(task.completedAt && localDateKey(task.completedAt) === today);
}

function workflowTaskDetail(task: WorkflowTask) {
  if (task.accountMismatch) return "需要切换到任务对应的微信账号";
  if (task.repeat === "daily") return `每天 ${task.startTime || "按加入顺序"}`;
  if (task.scheduledAt) {
    const date = new Date(task.scheduledAt);
    if (!Number.isNaN(date.getTime())) {
      return date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
    }
  }
  return "已加入今日计划";
}

function useProductionSnapshot(enabled: boolean) {
  const [snapshot, setSnapshot] = useState<ProductionSnapshot>({
    assets: null,
    tasks: null,
    openTasks: null,
    hasOpenTasks: false,
    finished: null,
    latestTask: null,
    loading: enabled,
    error: ""
  });

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const api = window.xiaoxiContent;
    if (!api) {
      setSnapshot((current) => ({ ...current, loading: false, error: "内容服务尚未连接" }));
      return;
    }

    setSnapshot((current) => ({ ...current, loading: true, error: "" }));
    try {
      const [assetsResult, tasksResult, finishedResult] = await Promise.all([
        api.library.list({ limit: CONTENT_LIST_LIMIT }),
        api.productions.list({ view: "pending", limit: 1 }),
        api.finished.list({ limit: CONTENT_LIST_LIMIT })
      ]);
      const assetItems = assetsResult.ok && assetsResult.data ? assetsResult.data.items : [];
      const taskItems = tasksResult.ok && tasksResult.data ? tasksResult.data.items : [];
      const summary = tasksResult.ok && tasksResult.data ? tasksResult.data.summary : null;
      const latest = taskItems[0];
      const finishedItems = finishedResult.ok && finishedResult.data ? finishedResult.data.items : [];
      const errors = [assetsResult, tasksResult, finishedResult]
        .filter((result) => !result.ok)
        .map((result) => result.error)
        .filter(Boolean);

      setSnapshot({
        assets: assetsResult.ok && assetsResult.data
          ? boundedCount(assetItems.filter((item) => item.availableLocationCount > 0).length, assetItems.length)
          : null,
        tasks: summary ? String(summary.pending) : null,
        openTasks: summary ? String(summary.needsAttention) : null,
        hasOpenTasks: Boolean(summary?.pending),
        finished: finishedResult.ok && finishedResult.data
          ? boundedCount(finishedItems.filter((item) => item.available !== false).length, finishedItems.length)
          : null,
        latestTask: latest || null,
        loading: false,
        error: errors[0] || ""
      });
    } catch {
      setSnapshot((current) => ({ ...current, loading: false, error: "读取内容数据失败，请稍后重试" }));
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return undefined;
    void refresh();
    const refreshOnFocus = () => void refresh();
    window.addEventListener("focus", refreshOnFocus);
    return () => window.removeEventListener("focus", refreshOnFocus);
  }, [enabled, refresh]);

  return { snapshot, refresh };
}

function usePortraitMotion(role: AgentRoleKey, availableFrames: FrameAvailability) {
  const [motionActive, setMotionActive] = useState(false);
  const [frame, setFrame] = useState<PortraitFrame>("idle");
  const hasWaved = useRef(false);

  useEffect(() => {
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => {
      setMotionActive(!preference.matches && document.visibilityState === "visible" && document.hasFocus());
    };
    update();
    preference.addEventListener("change", update);
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      preference.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, []);

  useEffect(() => {
    if (!motionActive || availableFrames.idle !== true) {
      setFrame("idle");
      return undefined;
    }

    let blinkTimer = 0;
    let blinkEndTimer = 0;
    const scheduleBlink = () => {
      if (availableFrames.blink !== true) return;
      blinkTimer = window.setTimeout(() => {
        setFrame("blink");
        blinkEndTimer = window.setTimeout(() => {
          setFrame("idle");
          scheduleBlink();
        }, 170);
      }, 4200 + Math.round(Math.random() * 2200));
    };

    let waveTimer = 0;
    if (availableFrames.wave === true && !hasWaved.current) {
      hasWaved.current = true;
      setFrame("wave");
      waveTimer = window.setTimeout(() => {
        setFrame("idle");
        scheduleBlink();
      }, 1100);
    } else {
      setFrame("idle");
      scheduleBlink();
    }

    return () => {
      window.clearTimeout(waveTimer);
      window.clearTimeout(blinkTimer);
      window.clearTimeout(blinkEndTimer);
    };
  }, [availableFrames.blink, availableFrames.idle, availableFrames.wave, motionActive, role]);

  // The breathing loop recomposites a large portrait every frame (about 6% of the graphics card at 200%
  // scaling, 2026-11-16): it plays for three breaths whenever the page comes into focus, then rests.
  // Blinking keeps going; it only swaps a frame every few seconds.
  const [breathing, setBreathing] = useState(false);
  useEffect(() => {
    if (!motionActive) { setBreathing(false); return undefined; }
    setBreathing(true);
    // 0.5 s delay + three 5.2 s breaths: it stops on the rest pose.
    const rest = window.setTimeout(() => setBreathing(false), 16_100);
    return () => window.clearTimeout(rest);
  }, [motionActive, role]);

  return { frame, motionActive, breathing };
}

const CLIP_ROLES = new Set(["production", "agent", "operations", "business", "materials", "tutorials"]);
const isAgentRole = (role: string) => CLIP_ROLES.has(role);

function assetUrl(fileName: string) {
  return new URL(`./agent-characters/${fileName}`, document.baseURI).toString();
}

function AgentAtmosphere() {
  return <div className="agent-atmosphere" aria-hidden="true"><div className="agent-atmosphere-pattern" /></div>;
}

function portraitFrameFile(definition: RoleDefinition, frame: string) {
  if (definition.portraitFile) return frame === "idle" ? definition.portraitFile : null;
  return `${definition.portraitKey}-${frame}.png`;
}

// With a clip (her own look only: the clips were made from it), the module's employee does her work once when the page
// opens and again when pointed at (user 2026-12-02: the module page moves, the home page stays still). Silent, lips closed.
function AgentPortrait({ definition, clip }: { definition: RoleDefinition; clip?: string }) {
  const windowActive = useWindowActive();
  const clipLive = Boolean(clip) && windowActive && !lowPowerDevice;
  const [clipFailed, setClipFailed] = useState(false);
  const clipRef = useRef<HTMLVideoElement>(null);
  // Again only once she has finished: sweeping the mouse back and forth must not restart her (user 2026-12-02: it stuttered).
  const replay = () => { const video = clipRef.current; if (!video || !clipLive || (!video.paused && !video.ended)) return; video.currentTime = 0; void video.play().catch(() => {}); };
  const [availableFrames, setAvailableFrames] = useState<FrameAvailability>({});
  const framesResolved = PORTRAIT_FRAMES.every((candidate) => Object.prototype.hasOwnProperty.call(availableFrames, candidate));
  const { frame, breathing } = usePortraitMotion(
    definition.key,
    framesResolved ? availableFrames : EMPTY_FRAME_AVAILABILITY
  );

  useEffect(() => {
    let disposed = false;
    setAvailableFrames({});
    const probes = PORTRAIT_FRAMES.map((candidate) => {
      const probe = new window.Image();
      probe.onload = () => {
        if (!disposed) setAvailableFrames((current) => ({ ...current, [candidate]: true }));
      };
      probe.onerror = () => {
        if (!disposed) setAvailableFrames((current) => ({ ...current, [candidate]: false }));
      };
      const file = portraitFrameFile(definition, candidate);
      if (!file) {
        setAvailableFrames((current) => ({ ...current, [candidate]: false }));
        return probe;
      }
      probe.src = assetUrl(file);
      return probe;
    });
    return () => {
      disposed = true;
      probes.forEach((probe) => {
        probe.onload = null;
        probe.onerror = null;
      });
    };
  }, [definition.portraitKey, definition.portraitFile]);

  const displayedFrame = availableFrames.idle
    ? availableFrames[frame] ? frame : "idle"
    : null;

  return (
    <div className={`agent-portrait-stage ${breathing && !(clip && !clipFailed) ? "is-motion-active" : "is-motion-paused"}`} onMouseEnter={replay}>
      <div className="agent-portrait-canvas">
        {clip && !clipFailed ? (
          <div className="agent-portrait-visual is-clip">
            <video ref={clipRef} className="agent-portrait-image is-clip" src={assetUrl(clip)} poster={assetUrl(portraitFrameFile(definition, "idle") || "")} autoPlay={clipLive} muted playsInline
              aria-label={`${definition.name}数字员工形象`} onError={() => setClipFailed(true)} />
          </div>
        ) : displayedFrame && (
          <div className="agent-portrait-visual">
            <img
              key={displayedFrame}
              className="agent-portrait-image"
              src={assetUrl(portraitFrameFile(definition, displayedFrame) || "")}
              alt={`${definition.name}数字员工形象`}
              draggable={false}
            />
          </div>
        )}
        {!displayedFrame && !(clip && !clipFailed) && (
          <div className="agent-portrait-fallback" role="img" aria-label={`${definition.name}角色形象待替换`}>
            <span className="agent-portrait-orbit" aria-hidden="true" />
            <strong>{definition.name.slice(-1)}</strong>
            <small>正式形象待接入</small>
          </div>
        )}
      </div>
    </div>
  );
}

function MetricStrip({ metrics, onOpen }: { metrics: Metric[]; onOpen: (target: AgentHomeTarget) => void }) {
  return (
    <section className={`agent-metric-strip${metrics.length === 2 ? " is-two" : ""}`} aria-label="业务概览">
      {metrics.map((metric) => {
        const Icon = metric.icon;
        const target = metric.target;
        if (target) return (
          <button type="button" className="agent-metric is-entry" key={metric.label} onClick={() => onOpen(target)}>
            <Icon size={26} strokeWidth={2.3} />
            <strong>{metric.label}</strong>
            <ArrowRight size={22} strokeWidth={2.6} />
          </button>
        );
        return (
          <div className="agent-metric" key={metric.label}>
            <Icon size={20} strokeWidth={2.2} />
            <div>
              <span>{metric.label}</span>
              <p><strong>{metric.value}</strong>{metric.unit && <small>{metric.unit}</small>}</p>
              {(metric.value === "—" || metric.actionable) && <em>{metric.detail}</em>}
            </div>
          </div>
        );
      })}
    </section>
  );
}

function roleStatus(
  role: AgentRoleKey,
  workflowState: WorkflowController["state"],
  workflowLoading: boolean,
  production: ProductionSnapshot,
  workflowError: string
) {
  if (role === "agent") {
    if (workflowLoading) return "正在读取任务";
    if (workflowError) return window.xiaoxiWorkflow ? "任务状态需检查" : "微信服务未连接";
    if (workflowState.contactSync?.running) return "正在同步联系人";
    if (workflowState.enabled) return "正在执行计划";
    return "任务服务已就绪";
  }
  if (role === "production") {
    if (production.loading) return "正在读取内容数据";
    if (production.error && production.assets === null) return "内容服务未连接";
    if (production.hasOpenTasks) return "有内容任务待处理";
    return "在线待命";
  }
  return "在线待命";
}

function buildWechatView(
  workflowState: WorkflowController["state"],
  workflowLoading: boolean,
  contactCount: number,
  error: string
) {
  if (error) return {
    metrics: [
      { label: "微信客户", value: "—", detail: "任务状态读取异常，暂不展示统计", icon: UsersRound },
      { label: "今日待办", value: "—", detail: "等待读取任务数据", icon: Clock3 },
      { label: "今日完成", value: "—", detail: "等待读取任务数据", icon: CheckCircle2 }
    ] as Metric[],
    importantTask: { title: "先检查微信拓客服务", detail: error, status: "需检查", target: "workflow", action: "查看今日计划" } as ImportantTask
  };
  const today = localDateKey(new Date());
  const tasks = workflowState.tasks;
  const pendingStatuses = new Set<WorkflowTask["status"]>(["pending", "running"]);
  const pending = tasks.filter((task) => pendingStatuses.has(task.status) && belongsToToday(task, today)).length;
  const completed = tasks.filter((task) => completedToday(task as DatedWorkflowTask, today)).length;
  const priority = [...tasks].sort((left, right) => (
    WORKFLOW_STATUS_PRIORITY[left.status] - WORKFLOW_STATUS_PRIORITY[right.status]
  )).find((task) => !["completed", "cancelled"].includes(task.status) && (
    ["running", "needs_attention", "missed"].includes(task.status) || belongsToToday(task, today)
  ));

  const metrics: Metric[] = [
    { label: "微信客户", value: String(contactCount), unit: "位", detail: "来自最近一次联系人同步", icon: UsersRound },
    { label: "今日待办", value: workflowLoading ? "—" : String(pending), unit: "项", detail: "待执行与进行中的任务", icon: Clock3 },
    { label: "今日完成", value: workflowLoading ? "—" : String(completed), unit: "项", detail: "按真实任务完成时间统计", icon: CheckCircle2 }
  ];

  const importantTask: ImportantTask = priority
    ? {
      title: priority.title,
      detail: workflowTaskDetail(priority),
      status: WORKFLOW_STATUS_LABELS[priority.status],
      target: "workflow",
      action: "查看任务"
    }
    : {
      title: "今天还没有安排任务",
      detail: "到今日计划里安排给客户发消息或发朋友圈。",
      status: "待安排",
      target: "workflow",
      action: "安排今日任务"
    };

  return { metrics, importantTask };
}

function buildProductionView(snapshot: ProductionSnapshot) {
  const value = (count: string | null) => snapshot.loading ? "—" : count === null ? "—" : count;
  const metrics: Metric[] = [
    { label: "我的素材", value: value(snapshot.assets), unit: snapshot.assets === null ? undefined : "份", detail: "当前可用图片与视频素材", icon: Folder },
    { label: "待完成视频", value: value(snapshot.tasks), unit: snapshot.tasks === null ? undefined : "项", detail: snapshot.openTasks === null ? "尚未读取制作状态" : `${snapshot.openTasks} 项需要您确认或处理`, actionable: Number(snapshot.openTasks) > 0, icon: Clapperboard },
    { label: "可用成片", value: value(snapshot.finished), unit: snapshot.finished === null ? undefined : "条", detail: "本地文件仍可访问的成片", icon: Video }
  ];
  const latest = snapshot.latestTask;
  const importantTask: ImportantTask = latest
    ? {
      title: latest.title || "继续当前内容制作",
      detail: latest.errorMessage || (latest.category === "active" ? "制作正在进行，可以查看进度和已完成的步骤。" : "这项制作需要您的确认，可以打开查看详情。"),
      status: latest.category === "active" ? "进行中" : "需要处理",
      target: "workspace",
      action: "查看这项制作"
    }
    : {
      title: "开始一项新的内容制作",
      detail: snapshot.error || "从我的素材选择内容，进入线索视频混剪开始制作。",
      status: snapshot.error ? "暂未连接" : "待开始",
      target: "workspace",
      action: "打开线索视频混剪"
    };
  return { metrics, importantTask };
}

function buildBusinessView() {
  const metrics: Metric[] = [
    { label: "关键词获客", value: "", detail: "", icon: Search, target: "business-keyword" },
    { label: "地图获客", value: "", detail: "", icon: MapPin, target: "business-map" }
  ];
  const importantTask: ImportantTask = {
    title: "从评论里找到想买的人",
    detail: "输入产品关键词，读同行视频的评论，把问价、要联系方式的人整理成线索。",
    status: "待开始",
    target: "business-keyword",
    action: "开始关键词获客"
  };
  return { metrics, importantTask };
}

function buildAccountOpsView() {
  // 三个「可进入」没有实际数字，不占地方（用户 2026-11-05：一屏看完）。
  const metrics: Metric[] = [];
  const importantTask: ImportantTask = {
    title: "先把手机接上电脑",
    detail: "安卓手机插到集线器上，集线器连到这台电脑，手机就会出现在手机矩阵里，可以一起回桌面、打开微信、一键息屏。",
    status: "待开始",
    target: "phone-matrix",
    action: "打开手机矩阵"
  };
  return { metrics, importantTask };
}

function buildOperationsView() {
  const metrics: Metric[] = [
    { label: "产品详情图", value: "", detail: "", icon: Sparkles, target: "product-detail" }
  ];
  const importantTask: ImportantTask = {
    title: "把产品介绍清楚",
    detail: "准备产品图、卖点和参数，进入详情图工作台。",
    status: "待开始",
    target: "product-detail",
    action: "制作产品详情图"
  };
  return { metrics, importantTask };
}

export function AgentHome({
  role,
  workflow,
  contactCount,
  onOpen,
  preference,
  onPersonalize,
  onOpenProduction
}: {
  role: AgentRoleKey;
  workflow: WorkflowController;
  contactCount: number;
  onOpen: (target: AgentHomeTarget) => void;
  preference: RolePreference;
  onPersonalize: () => void;
  onOpenProduction: (item: ContentProduction) => void;
}) {
  const appearance = appearanceFor(role, preference.appearanceId);
  const definition = { ...ROLE_DEFINITIONS[role], name: preference.name, portraitKey: appearance.portraitKey, portraitFile: (appearance as { portraitFile?: string }).portraitFile };
  const { snapshot, refresh } = useProductionSnapshot(role === "production");
  const workflowState = workflow.state;
  const workflowLoading = workflow.loading;
  const view = useMemo(() => {
    if (role === "agent") return buildWechatView(workflowState, workflowLoading, contactCount, workflow.error);
    if (role === "production") return buildProductionView(snapshot);
    if (role === "business") return buildBusinessView();
    if (role === "tutorials") return buildAccountOpsView();
    return buildOperationsView();
  }, [contactCount, role, snapshot, workflowLoading, workflowState, workflow.error, preference.name]);
  const status = roleStatus(role, workflowState, workflowLoading, snapshot, workflow.error);
  const RoleIcon = role === "agent" ? UsersRound : role === "production" ? Sparkles : role === "business" ? Search : role === "tutorials" ? Smartphone : RadioTower;

  // 右边放视频的员工（用户 2026-11-05：左边人物、右边视频，图文并茂；能做的事挪到下面一整行，一屏看完）。
  const media = role === "production" ? <VideoExamples /> : role === "agent" ? <WechatDemoReel /> : role === "business" ? <BusinessDemoReel /> : role === "tutorials" ? <PhoneMatrixDemo compact /> : null;
  const capabilities = (
      <div className="agent-home-actions">
      <section className="agent-capabilities">
        <div className="agent-section-heading">
          <div><Sparkles size={22} strokeWidth={2.4} /><h2>这里可以做什么</h2></div>
        </div>
        <div className="agent-capability-list">
          {definition.capabilities.map((capability) => {
              const Icon = capability.icon;
              const available = capability.available !== false;
              return (
                <button
                  type="button"
                  key={capability.key}
                  disabled={!available}
                  onClick={() => onOpen(capability.key)}
                >
                  <span className="agent-capability-icon"><Icon size={22} strokeWidth={2.3} /></span>
                  <span className="agent-capability-copy"><strong>{capability.label}</strong><small>{capability.description}</small></span>
                  {available ? <ArrowRight size={18} strokeWidth={2.4} /> : <em>待连接</em>}
                </button>
              );
          })}
        </div>
      </section>
      </div>
  );

  return (
    <div className={`agent-home is-${role}${media ? " has-media" : ""}`} style={appearanceStyle(appearance)} data-appearance={appearance.id}>
      <AgentAtmosphere />
      <div className="agent-home-top">
      <section className="agent-hero">
        <AgentPortrait key={definition.portraitKey} definition={definition} clip={appearance.id === "original" && isAgentRole(role) && !lowPowerDevice ? `home/${role}-work.webm` : undefined} />

        <div className="agent-introduction">
          <div className="agent-status-row">
            <div className="agent-live-status" role="status">
              <span aria-hidden="true" />
              {status}
            </div>
            <div className="agent-personalize"><button type="button" onClick={onPersonalize}><Palette size={15} />形象与名字</button></div>
          </div>
          <h1>我是{definition.name}</h1>
          <h2>{definition.responsibility}</h2>
          <p>{definition.intro}</p>
          <button type="button" className="agent-primary-action" onClick={() => onOpen(definition.primaryTarget)}>
            <RoleIcon size={18} strokeWidth={2.4} />
            {definition.primaryLabel}
            <ArrowRight size={17} strokeWidth={2.4} />
          </button>
        </div>

      </section>

      {media ? <div className="agent-home-media">{media}</div> : capabilities}
      </div>
      {media && capabilities}
      <div className={`agent-home-bottom${view.metrics.length ? "" : " is-single"}`}>
        <section className="agent-important-task">
          <div className="agent-section-heading">
            <div><ListTodo size={20} strokeWidth={2.3} /><h2>接下来做什么</h2></div>
            <span>{view.importantTask.status}</span>
          </div>
          <h3>{view.importantTask.title}</h3>
          <p>{view.importantTask.detail}</p>
          {role === "production" && snapshot.error && (
            <button type="button" className="agent-text-action" onClick={() => void refresh()}>重新读取内容数据</button>
          )}
          <button type="button" className="agent-task-action" onClick={() => role === "production" && snapshot.latestTask ? onOpenProduction(snapshot.latestTask) : onOpen(view.importantTask.target)}>
            {view.importantTask.action}<ArrowRight size={16} strokeWidth={2.4} />
          </button>
        </section>
      {view.metrics.length > 0 && <MetricStrip metrics={view.metrics} onOpen={onOpen} />}
      </div>
    </div>
  );
}
