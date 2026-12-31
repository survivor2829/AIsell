import { AlertTriangle, ArrowLeft, ArrowRight, Ban, BarChart3, Bot, CalendarClock, Check, CheckCircle2, ChevronRight, CircleHelp, Clock3, ImagePlus, List, ListTodo, MessageSquareText, Pause, Pencil, Play, Plus, Repeat2, Send, ThumbsUp, Trash2, TrendingUp, X } from "lucide-react";
import { touchPhase } from "./touch-role";
import { TouchReportPanel, formatReportDuration, formatReportPercent, type TouchReportData, type TouchReportOverview } from "./TouchReportPanel";
import { UnreachableCleanup, cleanupEntryLabel, type UnreachableList } from "./UnreachableCleanup";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { momentsProgressLabel } from "./MomentsCampaignPanel";
import { XiaoxiSprite, type SpriteActivity } from "./XiaoxiSprite";
import { MomentsHero, TouchHero } from "./TouchHero";
import { MomentsReportSection, type AutoReplyReportData, type MomentsReportData } from "./ModuleReportPanel";
import { ModuleFailureBanner } from "./WechatModulePrimitives";
import "./WechatWorkflow.css";

export type WorkflowTaskType = "touch" | "publish" | "interact";
export type WorkflowPayload = {
  contactIds?: string[];
  script?: string;
  aiPolish?: boolean;
  imageIds?: string[];
  link?: string;
  favorite?: TouchFavorite | null;
  content?: string;
  selectionId?: string;
  sourceTaskId?: string;
  maxPosts?: number;
  likeEnabled?: boolean;
  commentEnabled?: boolean;
  commentGuidance?: string;
};
export type WorkflowMedia = {
  media_kind: string;
  media_count: number;
  files: Array<{ name: string; size: number; kind: "image" | "video" }>;
};
type TouchImage = { id: string; name: string; size?: number; preview: string };
export type TouchFavorite = { category: string; title: string; rawName: string; query: string };
type TouchSkipRecord = { contactId: string; displayName: string; index: number; reasonCode: string; blockedReason: string; at: string; traceId: string; status: string; retryable?: boolean; retry_blocked_reason?: string; bulk_retryable?: boolean; bulk_retry_blocked_reason?: string; unreachable_kind?: "blocked" | "deleted"; partial_sent?: boolean; needs_internal_review?: boolean };
export type WorkflowTaskInput = {
  type: WorkflowTaskType;
  title?: string;
  scheduledAt?: string | null;
  repeat?: "daily" | null;
  startTime?: string | null;
  payload: WorkflowPayload;
};
export type WorkflowTask = Omit<WorkflowTaskInput, "payload"> & {
  id: string;
  title: string;
  status: "pending" | "running" | "completed" | "cancelled" | "needs_attention" | "missed";
  createdAt: string;
  progress: { done: number; total: number; verifiedSent?: number; liked?: number; commented?: number; skipped?: number; alreadyLiked?: number; pendingComment?: boolean; polishFallback?: number };
  resumeParts?: { verified: number; total: number };
  error?: string;
  lastCompletedDate?: string;
  media?: WorkflowMedia;
  images?: TouchImage[];
  imageError?: string;
  startedTouch?: boolean;
  aiPolish?: boolean;
  payload?: WorkflowPayload;
  accountMismatch?: boolean;
  canRetry?: boolean;
  canResume?: boolean;
  unknownResolution?: { required: true; contactLabel: string; partKind: "text" | "image" | "link" | string };
  sent_verified_count?: number;
  skipped_breakdown?: { identity: number; ai_failed: number; pre_send: number; outcome_unknown: number; partial_sent?: number; unreachable?: number };
  skipped_records?: TouchSkipRecord[];
  // The customer said 「这些人不再重试」; automatic reply may start after this touch.
  skippedSettledAt?: string;
  // Finished by a version with the touch-first rule: its retryable skips hold automatic reply.
  skipsHoldReply?: boolean;
  // Who blocked (消息被拒收) or deleted (需要朋友验证) the user; both are skipped by later tasks.
  unreachable_summary?: { blocked_count: number; deleted_count: number; blocked: { name: string; found: "this_task" | "earlier" }[]; deleted: { name: string; found: "this_task" | "earlier" }[] };
  reasonCode?: string;
  reasonClassification?: "environment" | "recoverable" | "blocker";
  waitingReason?: string;
  recovery?: { reason: string; partKind: string; textSent: boolean; attempt?: number; maxAttempts?: number };
};
type WorkflowExecution = {
  taskId: string; stage: string; startedAt: number;
  contactIndex?: number; contactTotal?: number;
  partKind: string; partIndex?: number; partTotal?: number; verifiedParts?: number; textSent: boolean;
  readAttempt?: number; retryAttempt?: number; waitUntil?: number; aiFound?: number;
};
export type WorkflowState = {
  enabled: boolean;
  phase: string;
  currentTaskId: string | null;
  currentExecution?: WorkflowExecution | null;
  waitingTaskId?: string | null;
  waitUntil?: number | null;
  nextTaskId: string | null;
  lastTaskId?: string | null;
  progressInTaskbar?: boolean;
  replyEnabled?: boolean;
  tasks: WorkflowTask[];
  recipients: Array<{ id: string; label: string }>;
  error: string;
  replyStatus: string;
  replyError?: string;
  replyBackoff?: boolean;
  replyExcludedCount?: number;
  replyExcludedReasons?: Record<string, number>;
  replyEnrollExcludedCount?: number;
  replyEnrollAmbiguousCount?: number;
  classificationQuality?: { buildVersion: string; buildId: string; buildCommit: string; threshold: number; unknownPauseCount: number; unknownReasonCodes: string[]; affectedTaskCount: number; status: "ok" | "needs_review" };
  contactSync?: { running: boolean; stage: string; contactCount: number; error: string } | null;
  /** The double-space hook is up (space-pause-hotkey.cjs); without it 小玺 shows the 先暂停 link. */
  spacePauseReady?: boolean;
  /** Paused and can simply be continued: why, and which program covered WeChat (wechat-workflow.cjs). */
  pauseNotice?: { kind: "user" | "window" | "space" | "manual"; app: string; at: number; taskId?: string } | null;
  resumeReady?: boolean;
  idleResume?: "" | "waiting" | "soon";
  idleResumeMinutes?: number;
  momentsProgress?: { stage: string; scanned: number; scrolled: number; liked: number; commented: number; skipped?: number; alreadyLiked?: number; skipReason?: string } | null;
  // Automation running outside the app in Chrome (养号, 一键分发), shown by 小玺 as well.
  external?: Array<{ kind: string; title: string; step?: string; detail?: string; done?: number; total?: number; attention?: boolean; pausable?: boolean; spacePause?: boolean }>;
};
export type WorkflowResult = { ok: boolean; started?: boolean; state?: WorkflowState; task?: WorkflowTask; error?: string; retriedCount?: number; taskCount?: number; contactCount?: number; excludedCount?: number; unchangedCount?: number; failedTaskCount?: number; excludedReasons?: Record<string, number> };

function retryNotice(result: WorkflowResult, added: string, andStart = true) {
  if (!andStart) return `${added}。点击启动程序后一起执行。`;
  return result.started === false ? `${added}。程序仍处于暂停状态。` : `${added}，已继续执行。`;
}
export type WorkflowContact = { id: string; name: string; remark?: string; nickname?: string; wechatId?: string; allowed: boolean };

declare global {
  interface Window {
    xiaoxiWorkflow?: {
      status: () => Promise<WorkflowResult>;
      start: () => Promise<WorkflowResult>;
      pause: () => Promise<WorkflowResult>;
      resume: () => Promise<WorkflowResult>;
      chooseTouchImages: () => Promise<{ ok: boolean; canceled?: boolean; images?: TouchImage[]; error?: string }>;
      listTouchFavorites?: () => Promise<{ ok: boolean; items?: TouchFavorite[]; error?: string }>;
      showFloating: () => Promise<WorkflowResult>;
      spriteInteractive?: (interactive: boolean) => void;
      spriteDragStart?: () => void;
      spriteDragEnd?: () => Promise<{ moved: boolean; impact?: number; caught?: boolean }>;
      spriteWalk?: (dx: number) => Promise<{ moved?: number }>;
      spriteWalkStop?: () => void;
      spriteMenu?: () => void;
      spritePeek?: (out: boolean) => void;
      spriteDockState?: () => Promise<{ side: "left" | "right" | null; revealed: boolean; compact?: boolean; strip?: boolean }>;
      onSpriteDock?: (callback: (dock: { side: "left" | "right" | null; revealed: boolean; compact?: boolean; strip?: boolean }) => void) => () => void;
      onSpriteCursor?: (callback: (point: { x: number; y: number }) => void) => () => void;
      onSpriteDrag?: (callback: (speed: { vx: number; vy: number }) => void) => () => void;
      onSpriteSay?: (callback: (line: { text: string; sub?: string; mood?: "done" | "error" | "" }) => void) => () => void;
      showMain: (intent?: { view: WorkflowView }) => Promise<WorkflowResult>;
      onNavigate?: (callback: (intent: { view: WorkflowView }) => void) => () => void;
      addTask: (task: WorkflowTaskInput) => Promise<WorkflowResult>;
      updateTask: (task: WorkflowTaskInput & { id: string }) => Promise<WorkflowResult>;
      cancelTask: (id: string) => Promise<WorkflowResult>;
      deleteTasks: (ids: string[], unsuccessfulOnly?: boolean) => Promise<WorkflowResult>;
      retryTask: (id: string, andStart?: boolean) => Promise<WorkflowResult>;
      retrySkipped: (id: string, contactIds?: string[], andStart?: boolean) => Promise<WorkflowResult>;
      settleSkipped?: (id: string) => Promise<WorkflowResult>;
      retryAllAndStart: () => Promise<WorkflowResult>;
      resolveTouchUnknown: (id: string, resolution: "sent" | "not_sent" | "skip") => Promise<WorkflowResult>;
      getTask: (id: string) => Promise<WorkflowResult>;
      removeRecipient: (id: string) => Promise<WorkflowResult>;
      unreachableList?: () => Promise<UnreachableList>;
      getTouchReport?: (taskId?: string, refreshDb?: boolean, windowDays?: 1 | 3) => Promise<{ ok: boolean; taskId?: string; report?: TouchReportData; overview?: TouchReportOverview; tasks?: Record<string, TouchReportData>; error?: string }>;
      analyzeTouchReport?: (taskId: string, windowDays?: 1 | 3) => Promise<{ ok: boolean; taskId?: string; report?: TouchReportData; overview?: TouchReportOverview; error?: string }>;
      getAutoReplyReport?: (days?: number) => Promise<{ ok: boolean; report?: AutoReplyReportData; error?: string }>;
      getMomentsReport?: (days?: number) => Promise<{ ok: boolean; report?: MomentsReportData; error?: string }>;
      removeUnreachable?: (entries: { accountId: string; key: string }[], deleteInWechat?: boolean) => Promise<UnreachableList>;
      restoreUnreachable?: (entry: { accountId: string; key: string }) => Promise<UnreachableList>;
      stopUnreachableDelete?: () => Promise<UnreachableList>;
      addRecipients: (contactIds: string[]) => Promise<WorkflowResult>;
      setReplyEnabled: (enabled: boolean) => Promise<WorkflowResult>;
      onUpdate: (callback: (result: WorkflowResult) => void) => () => void;
    };
  }
}

const EMPTY_WORKFLOW: WorkflowState = { enabled: false, phase: "idle", currentTaskId: null, nextTaskId: null, tasks: [], recipients: [], error: "", replyStatus: "stopped" };
const TASK_LABELS: Record<WorkflowTaskType, string> = { touch: "精准触达", publish: "发朋友圈", interact: "朋友圈互动" };
const TASK_ICONS = { touch: Send, publish: ImagePlus, interact: ThumbsUp };
const TASK_STATUS: Record<WorkflowTask["status"], string> = { pending: "待执行", running: "进行中", completed: "已完成", cancelled: "已取消", needs_attention: "待处理", missed: "已错过" };
const SYNC_STAGE_LABELS: Record<string, string> = { restarting_wechat: "正在重启微信", waiting_login_window: "请在微信完成登录", waiting_weixin_process: "等待微信启动", waiting_weixin_module: "等待微信加载" };
const TOUCH_PART_LABELS: Record<string, string> = { text: "文字", image: "图片", link: "网址" };
const TOUCH_SKIP_LABELS: Record<string, string> = {
  identity_skipped: "身份不唯一，已跳过",
  ai_failed_skipped: "AI失败，已跳过",
  pre_send_skipped: "明确未发送，恢复失败后已跳过",
  outcome_unknown_skipped: "结果未知，已跳过",
  partial_sent_skipped: "部分已发送，其余内容未发送",
  recipient_unreachable_skipped: "对方已不是好友，消息未送达"
};

function touchSkipLabel(record: TouchSkipRecord) {
  if (record.unreachable_kind === "blocked") return "被对方拉黑（消息被拒收）";
  if (record.unreachable_kind === "deleted") return "对方已删除你（需要朋友验证）";
  if (record.status === "recipient_unreachable_skipped") return TOUCH_SKIP_LABELS[record.status];
  if (record.needs_internal_review || record.status === "outcome_unknown_skipped") return "发送结果未核验";
  if (record.partial_sent) return TOUCH_SKIP_LABELS.partial_sent_skipped;
  return TOUCH_SKIP_LABELS[record.status] || "已跳过";
}

export function useWechatWorkflow() {
  const [state, setState] = useState<WorkflowState>(EMPTY_WORKFLOW);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const runningCall = useRef(false);
  const apply = useCallback((result: WorkflowResult) => {
    if (result.state) setState(result.state);
    if (!result.ok) setError(result.error || "操作未完成，请重试。");
  }, []);

  useEffect(() => {
    const api = window.xiaoxiWorkflow;
    if (!api) {
      setLoading(false);
      setError("当前程序未连接微信拓客服务，请重新打开应用。");
      return;
    }
    let disposed = false;
    let receivedUpdate = false;
    const unsubscribe = api.onUpdate((result) => {
      if (disposed) return;
      receivedUpdate = true;
      apply(result);
      setLoading(false);
    });
    void api.status().then((result) => {
      if (!disposed && !receivedUpdate) apply(result);
    }).catch(() => {
      if (!disposed) setError("读取今日计划失败，请重新打开应用。");
    }).finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; unsubscribe?.(); };
  }, [apply]);

  const run = useCallback(async (operation: () => Promise<WorkflowResult>): Promise<WorkflowResult | null> => {
    if (runningCall.current) return null;
    runningCall.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await operation();
      apply(result);
      return result;
    } catch {
      setError("操作未完成，请查看当前状态后再试。");
      return null;
    } finally {
      runningCall.current = false;
      setBusy(false);
    }
  }, [apply]);

  return { state, loading, busy, error, run };
}

export type WorkflowController = ReturnType<typeof useWechatWorkflow>;

export function workflowStatusText(state: WorkflowState) {
  if (state.contactSync?.running) return "正在同步联系人";
  if (state.phase === "pausing") return "正在暂停";
  if (state.phase === "completed") return "本轮任务已完成";
  if (state.phase === "needs_attention") return "有任务需要处理";
  if (state.phase === "idle") return hasRunnablePlan(state) ? "计划已就绪，等待启动" : "本轮没有待执行任务";
  if (!state.enabled) return state.pauseNotice?.kind === "user" ? "你在用电脑，已自动暂停" : "已暂停";
  if (state.phase === "waiting_for_idle") return "等待电脑空闲";
  if (state.phase === "waiting_safety_interval") {
    const task = state.tasks.find((item) => item.id === state.waitingTaskId);
    return task ? `${TASK_LABELS[task.type]}安全间隔` : "安全间隔后继续";
  }
  if (state.phase === "waiting_recovery") return recoveryWaitText(state.tasks.find((item) => item.id === state.waitingTaskId));
  const task = state.tasks.find((item) => item.id === state.currentTaskId);
  if (state.replyBackoff && !task) return state.replyStatus;
  if (state.replyError && !task) return "自动回复稍后自动重试";
  if (state.phase === "replying") return state.replyStatus || "正在检查客户消息";
  if (state.phase === "listening") return state.replyStatus || "监听新消息";
  if (task) return `正在${TASK_LABELS[task.type]}`;
  if (state.phase === "scheduled") return "等待已安排的执行时间";
  if (state.phase === "queued") {
    const next = state.tasks.find((item) => item.id === state.nextTaskId);
    return next ? `正在继续${TASK_LABELS[next.type]}` : "正在继续执行";
  }
  return state.replyEnabled === true && state.recipients.length ? "监听新消息" : "正在整理本轮结果";
}

const TASK_ERROR_LABELS: Record<string, string> = {
  personal_wechat_main_window_not_found: "未识别到个人微信主窗口；请打开并保持个人微信聊天主界面后重试。",
  wechat_window_ambiguous: "检测到多个个人微信主窗口；请只保留一个可见主窗口后重试。",
  wechat_window_not_ready: "已找到微信主窗口，但当前尺寸不可操作；请展开微信窗口后重试。",
  wechat_window_identity_mismatch: "微信窗口在操作过程中发生变化；请保持当前微信窗口后重试。",
  wechat_search_identity_circuit_open: "这几位联系人在微信里没有找到唯一匹配，已跳过，没有发送。",
  touch_pre_send_failure_streak: "这几位联系人发送前没有准备好，已跳过，没有发送。",
  touch_early_failure_paused: "这台电脑暂时发不出去，问题已经自动上报，不需要您做别的。软件更新修好后，点「继续」接着发剩下的人。",
  touch_wechat_window_paused: "已停在当前联系人。请确认已登录目标账号，只保留一个微信主窗口，再点「重新加入并继续」。",
  wechat_send_point_obscured: "已暂停在当前联系人，进度已保存。请移开挡住微信右下角发送按钮的窗口，再点「重新加入并继续」。",
  powershell_blocked_by_antivirus: "电脑的安全/杀毒软件拦截了发送步骤，消息未发出。请联系技术支持处理后再继续。",
  touch_binding_signature_mismatch: "任务内容与已启动的冻结记录不一致，请新建任务继续。",
  touch_task_file_missing: "触达进度文件缺失，为防止重复发送已暂停，请联系技术支持核查。",
  touch_binding_missing: "触达任务绑定记录缺失，为防止重复发送已暂停，请联系技术支持核查。",
  touch_paused_not_resumable: "当前联系人的发送状态需要人工核对后再继续。",
  batch_authorization_missing: "本次任务授权校验未通过，已暂停发送。",
  powershell_timeout: "微信响应较慢，本次已跳过。",
  moments_publish_outcome_unknown: "已发布。",
  moments_publish_outcome_unknown_requires_resolution: "已发布。",
  powershell_failed: "微信窗口检查未能启动；请确认 AI 获客与微信权限一致，并检查安全软件。"
};
const CLASSIFICATION_ERROR_LABELS: Record<string, string> = {
  environment: "当前运行环境暂不可用；程序会在安全条件恢复后继续。",
  recoverable: "本次操作未执行成功；程序将有界恢复，仍失败时会加入未触达名单。",
  blocker: "本次未能完成，已跳过，不会重复发送。"
};

function taskErrorText(reason: string, reasonCode = "", classification = "") {
  // These two task-level codes cover several different, actionable pause reasons.
  if ((reasonCode === "touch_early_failure_paused" || reasonCode === "touch_wechat_window_paused")
    && /\p{Script=Han}/u.test(reason)) return reason;
  if (TASK_ERROR_LABELS[reasonCode] || TASK_ERROR_LABELS[reason]) return TASK_ERROR_LABELS[reasonCode] || TASK_ERROR_LABELS[reason];
  if (reasonCode === "moments_interaction_incomplete") {
    const detail = momentsProgressLabel(reason, "");
    if (detail && detail !== reason) return detail;
  }
  const label = momentsProgressLabel(reasonCode, reason);
  if (label !== reason && label !== reasonCode) return label;
  const trimmed = String(reason || "").trim();
  if (trimmed && !/^[a-z][a-z0-9_:-]+$/i.test(trimmed)) return trimmed;
  if (classification) return CLASSIFICATION_ERROR_LABELS[classification] || CLASSIFICATION_ERROR_LABELS.blocker;
  return "本次未能完成，已跳过，不会重复发送。";
}

function useRemainingSeconds(waitUntil?: number | null) {
  const [timestamp, setTimestamp] = useState(() => Date.now());
  useEffect(() => {
    if (!waitUntil) return undefined;
    setTimestamp(Date.now());
    const timer = window.setInterval(() => setTimestamp(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [waitUntil]);
  return waitUntil ? Math.max(0, Math.ceil((waitUntil - timestamp) / 1000)) : 0;
}

function recoveryWaitText(task?: WorkflowTask) {
  if (/user_active|external_input_detected/u.test(task?.reasonCode || "")) return "检测到键鼠操作，等待电脑空闲";
  if (task?.waitingReason === "wechat_operation_busy") return "等待其他微信操作结束";
  if (task?.waitingReason === "wechat_identity_recovery") return "正在恢复联系人身份识别";
  if (task?.waitingReason === "wechat_login_wait") return "微信已退出登录，请在电脑上重新登录微信，登录后自动继续";
  if (task?.waitingReason === "wechat_send_point_obscured_wait") return "微信右下角发送按钮被遮挡，等待自动恢复";
  if (task?.waitingReason === "wechat_environment_recovery") return "微信运行条件暂未满足，等待恢复";
  if (task?.reasonCode?.startsWith("image_")) return "图片尚未发送，正在恢复发送前检查";
  return "发送前检查未通过，等待恢复";
}

function waitingDetailText(state: WorkflowState, seconds: number) {
  const task = state.tasks.find((item) => item.id === state.waitingTaskId);
  if (!task) return seconds > 0 ? `${seconds} 秒后继续` : "即将继续";
  const unit = task.type === "touch" ? "位客户" : "项";
  const recovery = task.recovery;
  const partial = recovery?.textSent && recovery.partKind === "image" ? "文字已发送，图片尚未发送。" : "";
  if (task.waitingReason === "wechat_send_point_obscured_wait") {
    return `${partial}进度已保存。请移开挡住微信发送按钮的窗口，${seconds > 0 ? `${seconds} 秒后复查` : "正在复查"}，恢复后自动继续。`;
  }
  const recoveryReason = recovery?.reason ? `${taskErrorText(recovery.reason)}。` : "";
  const attempt = !recoveryReason && recovery?.attempt && recovery.maxAttempts ? `自动恢复 ${recovery.attempt}/${recovery.maxAttempts} 次。` : "";
  const contact = task.type === "touch" && task.waitingReason !== "touch_safety_interval" && task.progress.total > 0
    ? `第 ${Math.min(task.progress.done + 1, task.progress.total)}/${task.progress.total} 位客户。` : "";
  return `${contact}${partial}${recoveryReason}${attempt}${task.title || TASK_LABELS[task.type]}：已完成 ${task.progress.done}/${task.progress.total} ${unit}，${seconds > 0 ? `${seconds} 秒后继续` : "即将继续"}`;
}

const TOUCH_STAGE_LABELS: Record<string, string> = {
  draft_generation: "正在准备文字", prepare_contact: "正在准备联系人", contact_send: "正在准备发送",
  "select-customer": "正在读取联系人", calibrate: "正在准备微信适配", prepare_window: "正在定位微信窗口",
  "click-search-result-dry-run": "正在查找并核验联系人", verify_session: "正在核验聊天对象",
  session_reuse: "正在检查当前聊天", session_reuse_verify: "正在核验当前聊天",
  "input-message-dry-run": "正在输入文字", send: "正在检查发送内容", send_session_check: "正在复核聊天对象",
  before_send_snapshot: "正在检查发送前状态", send_click: "正在发送文字", after_send_confirmation: "正在确认发送结果",
  image_send: "正在准备图片", script_started: "正在启动图片发送", context: "正在检查图片发送环境",
  source_file: "正在校验图片文件", window_binding: "正在核验聊天窗口", clipboard_backup: "正在准备剪贴板",
  existing_draft_clear: "正在清理旧草稿",
  image_load: "正在读取图片", clipboard_bitmap: "正在复制图片", paste: "正在粘贴图片",
  preview_verification: "正在核验图片预览", click_send: "正在发送图片",
  post_confirm: "正在确认图片发送结果", image_retry_wait: "图片发送前检查超时，等待恢复", part_complete: "当前内容已发送并确认"
};

// The footer of 小玺's touch card, never the step itself (the log shows it): that the text already went out
// while pictures are sending (so nobody resends it by hand), a countdown, recovery counts, and how long a
// step has run once it is slow enough to look stuck. Ticks on its own timer.
function useStepFooter(execution: WorkflowExecution | null) {
  const [now, setNow] = useState(() => Date.now());
  const running = Boolean(execution);
  useEffect(() => {
    if (!running) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  if (!execution) return "";
  const seconds = execution.waitUntil ? Math.max(0, Math.ceil((execution.waitUntil - now) / 1000)) : null;
  const elapsed = Math.max(0, Math.floor((now - execution.startedAt) / 1000));
  const recovery = (execution.readAttempt && execution.readAttempt > 1 ? execution.readAttempt - 1 : 0) + (execution.retryAttempt || 0);
  return [execution.textSent && execution.partKind !== "text" ? "文字已发送" : "",
    seconds !== null ? seconds > 0 ? `${seconds} 秒后继续` : "即将继续" : elapsed >= 8 ? `本步骤 ${elapsed} 秒` : "",
    recovery ? `已自动恢复 ${recovery} 次` : "", execution.aiFound ? `AI 帮忙找到 ${execution.aiFound} 位` : ""].filter(Boolean).join(" · ");
}

function useExecutionDetail(execution?: WorkflowExecution | null) {
  const [timestamp, setTimestamp] = useState(() => Date.now());
  const startedAt = execution?.startedAt;
  useEffect(() => {
    if (startedAt === undefined) return undefined;
    setTimestamp(Date.now());
    const timer = window.setInterval(() => setTimestamp(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  if (!execution) return "";
  const contact = execution.contactIndex && execution.contactTotal ? `第 ${execution.contactIndex}/${execution.contactTotal} 位客户` : "";
  const part = execution.partKind === "image" ? `第 ${Math.max(1, (execution.partIndex || 2) - 1)} 张图片`
    : TOUCH_PART_LABELS[execution.partKind] || "";
  const stageLabel = momentsProgressLabel(execution.stage, "");
  const label = TOUCH_STAGE_LABELS[execution.stage] || (stageLabel !== execution.stage ? stageLabel : `正在处理${part || "当前内容"}`);
  const elapsed = Math.max(0, Math.floor((timestamp - execution.startedAt) / 1000));
  const recovery = [execution.readAttempt && execution.readAttempt > 1 ? `读回恢复 ${execution.readAttempt - 1} 次` : "",
    execution.retryAttempt ? `发送前恢复 ${execution.retryAttempt} 次` : ""].filter(Boolean).join(" · ");
  const seconds = execution.waitUntil ? Math.max(0, Math.ceil((execution.waitUntil - timestamp) / 1000)) : null;
  return [contact, execution.textSent && execution.partKind !== "text" ? "文字已发送" : "", part, label, recovery,
    seconds === null ? `本步骤 ${elapsed} 秒` : seconds > 0 ? `${seconds} 秒后继续` : "即将继续"].filter(Boolean).join(" · ");
}

function contactLabel(contact: WorkflowContact) {
  return contact.remark?.trim() || contact.nickname?.trim() || contact.name || contact.wechatId || "未命名联系人";
}

function localDateTime(iso?: string | null) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function formatTaskTime(task: WorkflowTask) {
  if (task.repeat === "daily") return task.startTime ? `每天 ${task.startTime}` : "每天一次";
  if (!task.scheduledAt) return "按顺序执行";
  return new Date(task.scheduledAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

export function hasRunnablePlan(state: WorkflowState) {
  return state.tasks.some((task) => task.status === "pending" && !task.accountMismatch)
    || (state.replyEnabled === true && state.recipients.length > 0);
}

export type WorkflowView = "start" | "history" | "tasks";
export function workflowEntry(state: WorkflowState): "active" | "attention" | "ready" | "history" | "empty" {
  if (state.enabled || state.contactSync?.running || state.phase === "pausing") return "active";
  if (hasRunnablePlan(state)) return "ready";
  if (state.tasks.some(task => task.status === "pending" && task.accountMismatch)) return "attention";
  return state.tasks.length ? "history" : "empty";
}
const ENTRY_LABEL = { active: "查看进度", attention: "查看原因", ready: "启动程序", history: "查看记录", empty: "带我开始" };
function entryView(entry: ReturnType<typeof workflowEntry>): WorkflowView { return entry === "empty" ? "start" : entry === "history" ? "history" : "tasks"; }

export function WorkflowToggle({ workflow, compact = false, onNavigate }: { workflow: WorkflowController; compact?: boolean; onNavigate?: (view: WorkflowView) => void }) {
  const { state, busy, loading, run } = workflow;
  const api = window.xiaoxiWorkflow;
  const entry = workflowEntry(state);
  const navigate = () => onNavigate ? onNavigate(entryView(entry)) : api && void run(() => api.showMain({ view: entryView(entry) }));
  return <button type="button" data-xiaoxi-workflow-start={entry === "ready" ? "true" : undefined}
    className={`${state.enabled ? "secondary-button" : "primary-button"} workflow-toggle`}
    disabled={busy || loading || state.phase === "pausing" || !api}
    onClick={() => { if (!api) return; if (entry !== "active" && entry !== "ready") { navigate(); return; } void run(() => state.contactSync?.running ? api.showFloating() : state.enabled ? api.pause() : api.start()); }}>
    {state.enabled ? <Pause size={16} /> : entry === "ready" ? <Play size={16} /> : <ChevronRight size={16} />}
    {state.phase === "pausing" ? "正在暂停…" : busy ? "处理中…" : state.contactSync?.running ? "查看同步进度" : state.enabled ? (["listening", "replying"].includes(state.phase) ? "停止自动回复" : compact ? "暂停" : "暂停程序") : ENTRY_LABEL[entry]}
  </button>;
}

export function WorkflowLauncher({ workflow, onNavigate }: { workflow: WorkflowController; onNavigate?: (view: WorkflowView) => void }) {
  const { state, busy, loading, run } = workflow;
  const api = window.xiaoxiWorkflow;
  const entry = workflowEntry(state);
  return <button type="button" data-xiaoxi-workflow-start={entry === "ready" ? "true" : undefined}
    className={`launch-button workflow-launcher${entry === "active" ? " is-active" : ""}`} aria-label={entry === "active" ? `微信拓客：${workflowStatusText(state)}，${state.progressInTaskbar ? "暂停并查看进度" : "查看进度"}` : ENTRY_LABEL[entry]}
    disabled={busy || loading || state.phase === "pausing" || !api}
    onClick={() => { if (!api) return; if (entry === "active" || entry === "ready") { void run(() => entry === "active" ? api.showFloating() : api.start()); } else if (onNavigate) onNavigate(entryView(entry)); else void run(() => api.showMain({ view: entryView(entry) })); }}
  >{busy ? "处理中" : entry === "active" ? <>微信拓客 · {workflowStatusText(state)}<ChevronRight size={14} /></> : ENTRY_LABEL[entry]}</button>;
}

export type EditorRequest = { type: WorkflowTaskType; task?: WorkflowTask; repeat?: boolean; prefill?: { key: string; title?: string; contactIds?: string[] } };
type WorkflowPageProps = {
  workflow: WorkflowController;
  contacts: WorkflowContact[];
  mode?: "home" | "touch" | "moments";
  editorRequest?: EditorRequest | null;
  view?: WorkflowView;
  onNavigate?: (view: WorkflowView) => void;
  syncBusy?: boolean;
  syncError?: string;
  onSync: () => void;
  onOpenSettings: (key: "reply" | "expert" | "contact-sync") => void;
};

export function WechatWorkflowPage({ workflow, contacts, mode = "home", editorRequest, view, onNavigate, syncBusy, syncError, onSync, onOpenSettings }: WorkflowPageProps) {
  const [editor, setEditor] = useState<EditorRequest | null>(null);
  useEffect(() => { if (editorRequest) setEditor(editorRequest); }, [editorRequest]);
  const [notice, setNotice] = useState("");
  const [savedTask, setSavedTask] = useState<WorkflowTask | null>(null);
  const [deletion, setDeletion] = useState<{ ids: string[]; bulk: boolean } | null>(null);
  const [cancelConfirm, setCancelConfirm] = useState<string | null>(null);
  // The expanded list includes partial and unconfirmed deliveries.
  const [openSkipList, setOpenSkipList] = useState("");
  const [openReportId, setOpenReportId] = useState("");
  const [reportOverview, setReportOverview] = useState<TouchReportOverview | null>(null);
  const [replyHeldCount, setReplyHeldCount] = useState(0);
  const [reportSummaries, setReportSummaries] = useState<Record<string, TouchReportData>>({});
  const [reportDetails, setReportDetails] = useState<Record<string, TouchReportData>>({});
  const [reportLoadingId, setReportLoadingId] = useState("");
  const [reportAnalyzingId, setReportAnalyzingId] = useState("");
  const [reportWindowDays, setReportWindowDays] = useState<Record<string, 1 | 3>>({});
  const [reportActionError, setReportActionError] = useState<Record<string, string>>({});
  const [cleanupOpen, setCleanupOpen] = useState(false);
  // How many blocked/deleted contacts wait to be cleared: an entry on the touch page even after their tasks are deleted.
  const [cleanupEntry, setCleanupEntry] = useState("");
  const editorAnchor = useRef<HTMLDivElement>(null);
  const lastBackgroundReportRefreshAt = useRef(0);
  const { state, loading, busy, error, run } = workflow;
  const api = window.xiaoxiWorkflow;
  const touchSignature = state.tasks.filter((task) => task.type === "touch").map((task) => `${task.id}:${task.status}:${task.progress?.done || 0}`).join("|");
  const touchReportStructureKey = state.tasks.filter((task) => task.type === "touch").map((task) => `${task.id}:${task.status}`).join("|");
  useEffect(() => {
    if (mode !== "touch" || cleanupOpen) return;
    let cancelled = false;
    void api?.unreachableList?.().then((list) => { if (!cancelled) setCleanupEntry(cleanupEntryLabel(list)); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [api, mode, cleanupOpen, touchSignature]);
  useEffect(() => {
    if ((mode !== "touch" && mode !== "home") || !api?.getTouchReport) return;
    let disposed = false;
    void api.getTouchReport("", false).then((res) => {
      if (disposed || !res?.ok) return;
      if (res.overview) setReportOverview(res.overview);
      if (res.tasks) setReportSummaries(res.tasks);
    }).catch(() => undefined);
    const elapsed = Date.now() - lastBackgroundReportRefreshAt.current;
    if (elapsed < 60_000) {
      return () => { disposed = true; };
    }
    const timer = window.setTimeout(() => {
      lastBackgroundReportRefreshAt.current = Date.now();
      void api.getTouchReport?.("", true).then((res) => {
        if (disposed || !res?.ok) return;
        if (res.overview) setReportOverview(res.overview);
        if (res.tasks) setReportSummaries(res.tasks);
      }).catch(() => undefined);
    }, 300);
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [api, mode, touchReportStructureKey]);
  useEffect(() => {
    if (mode !== "home") return;
    const replyApi = (window as Window & { xiaoxiAutoReply?: { status: () => Promise<{ state?: { held_contacts?: unknown[] } }>; onUpdate?: (cb: (res: { state?: { held_contacts?: unknown[] } }) => void) => () => void } }).xiaoxiAutoReply;
    if (!replyApi?.status) return;
    let active = true;
    void replyApi.status().then((res) => {
      if (active) setReplyHeldCount(Array.isArray(res?.state?.held_contacts) ? res.state!.held_contacts!.length : 0);
    }).catch(() => undefined);
    const off = replyApi.onUpdate?.((res) => {
      if (active) setReplyHeldCount(Array.isArray(res?.state?.held_contacts) ? res.state!.held_contacts!.length : 0);
    });
    return () => { active = false; off?.(); };
  }, [mode]);
  const loadTaskReport = useCallback(async (taskId: string, refreshDb = true, windowDays?: 1 | 3) => {
    if (!api?.getTouchReport || !taskId) return;
    const targetWindow = windowDays ?? reportWindowDays[taskId];
    if (windowDays) setReportWindowDays((prev) => ({ ...prev, [taskId]: windowDays }));
    setReportActionError((prev) => ({ ...prev, [taskId]: "" }));
    setReportLoadingId(taskId);
    try {
      const res = await api.getTouchReport(taskId, refreshDb, targetWindow);
      if (res?.ok && res.report) {
        setReportDetails((prev) => ({ ...prev, [taskId]: res.report! }));
        setReportSummaries((prev) => ({ ...prev, [taskId]: res.report! }));
      } else if (!res?.ok) {
        setReportActionError((prev) => ({ ...prev, [taskId]: res?.error || "刷新触达报告失败，请稍后重试。" }));
      }
    } catch {
      setReportActionError((prev) => ({ ...prev, [taskId]: "刷新触达报告失败，请稍后重试。" }));
    } finally {
      setReportLoadingId((prev) => (prev === taskId ? "" : prev));
    }
  }, [api, reportWindowDays]);
  const analyzeTaskReport = useCallback(async (taskId: string) => {
    if (!api?.analyzeTouchReport || !taskId) return;
    setReportActionError((prev) => ({ ...prev, [taskId]: "" }));
    setReportAnalyzingId(taskId);
    try {
      const res = await api.analyzeTouchReport(taskId, reportWindowDays[taskId]);
      if (res?.ok && res.report) {
        setReportDetails((prev) => ({ ...prev, [taskId]: res.report! }));
        setReportSummaries((prev) => ({ ...prev, [taskId]: res.report! }));
        void api.getTouchReport?.("", false).then((all) => {
          if (all?.ok && all.overview) setReportOverview(all.overview);
        }).catch(() => undefined);
      } else {
        setReportActionError((prev) => ({ ...prev, [taskId]: res?.error || "AI 精准识别未能启动，请稍后重试。" }));
      }
    } catch {
      setReportActionError((prev) => ({ ...prev, [taskId]: "AI 精准识别未能启动，请稍后重试。" }));
    } finally {
      setReportAnalyzingId((prev) => (prev === taskId ? "" : prev));
    }
  }, [api, reportWindowDays]);
  const eligibleContacts = useMemo(() => contacts.filter((contact) => contact.allowed), [contacts]);
  const allowedContactIdSet = useMemo(() => new Set(eligibleContacts.map((contact) => contact.id)), [eligibleContacts]);
  const recipientIdSet = useMemo(() => new Set(state.recipients.map((contact) => contact.id)), [state.recipients]);
  const addInquiriesToReply = useCallback(async (taskId: string, contactIds: string[]) => {
    if (!api?.addRecipients || !contactIds.length) return;
    setReportActionError((prev) => ({ ...prev, [taskId]: "" }));
    const res = await run(() => api.addRecipients(contactIds));
    if (res?.ok) {
      setNotice(`已将 ${contactIds.length} 位有效询盘加入自动回复接待名单，开启程序后会自动跟进。`);
    } else if (res?.error) {
      setReportActionError((prev) => ({ ...prev, [taskId]: res.error! }));
    }
  }, [api, run]);
  const availableTypes: WorkflowTaskType[] = mode === "touch" ? ["touch"] : mode === "moments" ? ["publish", "interact"] : ["touch", "publish", "interact"];
  const tasks = state.tasks.filter((task) => availableTypes.includes(task.type));
  const activeTasks = tasks.filter((task) => !["completed", "cancelled", "needs_attention"].includes(task.status));
  // 2026-11-18: work that waits for the customer is shown first, never folded away in the history —
  // a stopped task, or a finished touch whose skipped people can still be retried (it holds reply).
  // A stopped task the customer can do something about (retry it, or check an unknown send); one that
  // was only skipped stays in the history.
  const waitsForYou = (task: WorkflowTask) => (task.status === "needs_attention" && (task.canRetry || Boolean(task.unknownResolution))) || (task.type === "touch" && task.status === "completed"
    && Boolean(task.skipsHoldReply) && !task.skippedSettledAt && !task.accountMismatch
    && Boolean(task.skipped_records?.some((record) => (record.bulk_retryable ?? record.retryable) === true)));
  const needsYou = tasks.filter(waitsForYou).reverse();
  const history = tasks.filter((task) => ["completed", "cancelled", "needs_attention"].includes(task.status) && !waitsForYou(task)).reverse();
  const unsuccessful = tasks.filter((task) => task.status === "cancelled" || (!task.progress.pendingComment && ["needs_attention", "missed"].includes(task.status)));
  const current = state.tasks.find((task) => task.id === (state.currentTaskId || state.waitingTaskId));
  const next = state.tasks.find((task) => task.id === state.nextTaskId);
  const waitingSeconds = useRemainingSeconds(state.waitUntil);
  const waitingDetail = waitingDetailText(state, waitingSeconds);
  const executionDetail = useExecutionDetail(state.currentExecution);
  const attentionTasks = state.tasks.filter((task) => task.status === "needs_attention");
  const waitingForSchedule = state.tasks.some((task) => task.status === "pending" && !task.accountMismatch && (task.repeat === "daily" || Boolean(task.scheduledAt && Date.parse(task.scheduledAt) > Date.now())));
  const planLocked = state.enabled || state.phase === "pausing";
  const replyOnlyActive = state.enabled && ["listening", "replying"].includes(state.phase) && !state.currentTaskId;
  const addPlannedTask = async (type: WorkflowTaskType) => {
    if (replyOnlyActive) {
      const stopped = api && await run(() => api.pause());
      if (!stopped?.ok) return;
      setNotice("已停止自动回复。安排好新任务后，启动计划；全部任务结束后再开启自动回复。");
    } else setNotice("");
    setEditor({ type });
  };
  const followupInquiries = async (task: WorkflowTask, contactIds: string[]) => {
    if (!contactIds.length) return;
    if (replyOnlyActive) {
      const stopped = api && await run(() => api.pause());
      if (!stopped?.ok) return;
      setNotice("已停止自动回复。写好二次跟进话术后启动程序；全部发完再开启自动回复。");
    } else setNotice("");
    setEditor({
      type: "touch",
      prefill: {
        key: `followup:${task.id}:${Date.now()}`,
        title: `${task.title || "精准触达"} · 询盘二次跟进`,
        contactIds
      }
    });
  };
  const savedPlannedTask = savedTask
    ? state.tasks.find((task) => task.id === savedTask.id && task.status === "pending" && !task.accountMismatch) || null
    : null;
  const runningDetail = state.phase === "completed" ? "本轮已结束，可查看下方结果"
    : state.phase === "needs_attention" ? "请查看下方任务的原因和处理方式"
      : state.waitingTaskId ? waitingDetail
      : !state.enabled ? ""
        : executionDetail || (next ? `下一项：${next.title}`
          : current ? "正在执行本轮已安排任务"
            : waitingForSchedule ? "到达已安排的时间后继续执行"
              : state.replyBackoff ? state.replyStatus : state.replyError || state.replyStatus || (state.replyEnabled !== true ? "自动回复未开启" : "正在准备自动回复"));

  useEffect(() => {
    if (editor) editorAnchor.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [editor]);

  useEffect(() => { setNotice(""); if (state.enabled) setSavedTask(null); }, [state.enabled]);
  useEffect(() => { if (state.enabled) { setDeletion(null); setCancelConfirm(null); } }, [state.enabled]);

  const confirmDelete = async () => {
    if (!api || !deletion) return;
    const result = await run(() => api.deleteTasks(deletion.ids, deletion.bulk));
    if (result?.ok) {
      if (editor?.task && deletion.ids.includes(editor.task.id)) setEditor(null);
      setNotice(`已删除 ${deletion.ids.length} 项任务记录。`);
      setDeletion(null);
    }
  };
  const deletePrompt = (bulk: boolean) => <div className="workflow-delete-prompt" role="group" aria-label="确认删除任务">
    <div><strong>{bulk ? `删除这 ${deletion?.ids.length} 项未完成任务记录？成功记录会保留。` : "删除这项任务记录？后续安排也会停止。"}</strong><p>仅从计划列表移除，不撤回已发送内容，也不移除接待客户。</p></div>
    <div className="workflow-row-actions"><button type="button" className="text-button" data-xiaoxi-workflow-save disabled={busy || planLocked} onClick={() => void confirmDelete()}><Trash2 size={14} />确认删除</button><button type="button" className="text-button workflow-muted-action" disabled={busy} onClick={() => setDeletion(null)}>保留</button></div>
  </div>;

  const openExisting = async (task: WorkflowTask, repeat: boolean) => {
    if (!api) return;
    const result = await run(() => api.getTask(task.id));
    if (result?.ok && result.task) {
      setNotice("");
      setEditor({ type: task.type, task: result.task, repeat });
    }
  };

  const pauseAndEdit = async (task: WorkflowTask) => {
    if (!api) return;
    const paused = await run(() => api.pause());
    if (paused?.ok) await openExisting(task, false);
  };


  // Contacts skipped as not found / not recognised under unchanged logic would fail the same way.
  const unchangedNote = (count: number) => count > 0 ? `，${count} 位上次搜不到或认不准、判断方式没变，重试结果也一样，没有重复加入` : "";
  // Contacts left out for safety (not the unchanged-logic ones, said apart) and whole tasks that could not be re-added.
  const leftOutNote = (excludedCount: unknown, unchanged: number, failedTasks: unknown = 0) => {
    const excluded = Math.max(0, Number(excludedCount || 0) - unchanged);
    const failed = Number(failedTasks || 0);
    return `${excluded > 0 ? `，另有 ${excluded} 位因安全原因未加入` : ""}${failed > 0 ? `，${failed} 项任务这次没能重新加入` : ""}`;
  };
  const retrySkipped = async (task: WorkflowTask, contactIds?: string[], andStart = false) => {
    if (!api) return;
    const result = await run(() => api.retrySkipped(task.id, contactIds, andStart));
    if (result?.ok) {
      const unchanged = Number(result.excludedReasons?.retry_skipped_identity_unchanged || 0);
      setNotice(retryNotice(result, `已重新加入 ${Number(result.retriedCount || 0)} 位联系人${unchangedNote(unchanged)}${leftOutNote(result.excludedCount, unchanged)}`, andStart));
    }
  };

  // 2026-11-18: automatic reply waits until the skipped people of a finished touch are retried or
  // given up on, so a touch never "finishes" into replying by skipping everyone.
  const settleSkipped = async (task: WorkflowTask) => {
    if (!api?.settleSkipped) return;
    const result = await run(() => api.settleSkipped!(task.id));
    if (result?.ok) setNotice((result as { started?: boolean; notice?: string }).started === false
      ? `好的，这些人不再重试。${(result as { notice?: string }).notice || "程序还没启动。"}`
      : "好的，这些人不再重试，程序已启动。其他触达都做完后，自动回复会接着开始。");
  };

  const retryAll = async () => {
    if (!api) return;
    const result = await run(() => api.retryAllAndStart());
    if (!result?.ok) return;
    const unchanged = Number(result.unchangedCount || 0);
    setNotice(retryNotice(result, `已重新加入 ${Number(result.contactCount || 0)} 位联系人、${Number(result.taskCount || 0)} 项任务${unchangedNote(unchanged)}${leftOutNote(result.excludedCount, unchanged, result.failedTaskCount)}`));
  };
  // What "全部重试" really re-adds (the main process applies the same test, wechat-workflow.cjs
  // retryAllEligible): a contact not recognised under the identity logic still in use would fail
  // the same way and is left out. Counting them made the buttons promise people who never came
  // back (customer 1.3.35, 2026-11-18). A single row can still be retried by hand.
  const bulkRetryable = (record: TouchSkipRecord) => (record.bulk_retryable ?? record.retryable) === true;
  const waitsForUpdate = (record: TouchSkipRecord) => record.retryable === true && !bulkRetryable(record);
  const retrySingle = async (task: WorkflowTask) => {
    if (!api) return;
    const result = await run(() => api.retryTask(task.id, true));
    if (result?.ok) setNotice(retryNotice(result, task.type === "touch"
      ? `已重新加入 ${Math.max(0, task.progress.total - task.progress.done)} 位联系人`
      : "已重新加入任务"));
  };
  const bulkRetryTasks = state.tasks.filter((task) => !task.accountMismatch && task.status !== "cancelled" && !task.unknownResolution && !task.progress.pendingComment
    && (task.canRetry || (["completed", "needs_attention"].includes(task.status)
      && task.type === "touch" && task.skipped_records?.some(bulkRetryable))));
  const bulkRetryContacts = bulkRetryTasks.reduce((count, task) => count + (task.skipped_records?.filter(bulkRetryable).length
    || (task.canRetry && task.type === "touch" ? Math.max(0, task.progress.total - task.progress.done) : 0)), 0);

  // 精准触达 task summary, design A chosen 2026-11-18: customers over 30 read big numbers and colours,
  // Keep individual delivery details one click away.
  const touchSummary = (task: WorkflowTask, retryableSkipped: TouchSkipRecord[], retryLocked: boolean, canRetryWhileListening: boolean) => {
    const total = Math.max(0, Number(task.progress?.total) || 0);
    const done = Math.min(total, Math.max(0, Number(task.progress?.done) || 0));
    const records = task.skipped_records || [];
    // Retry eligibility and delivery are different: a missing image can be
    // retried even though the text has already gone out.
    let unreachable = 0, blockedNow = 0, deletedNow = 0, partial = 0, unknown = 0, identity = 0, preSend = 0, aiFailed = 0;
    for (const row of records) {
      if (row.status === "recipient_unreachable_skipped") {
        unreachable++;
        if (row.unreachable_kind === "blocked") blockedNow++;
        if (row.unreachable_kind === "deleted") deletedNow++;
      } else if (row.needs_internal_review || row.status === "outcome_unknown_skipped") unknown++;
      else if (row.partial_sent || row.status === "partial_sent_skipped") partial++;
      else if (row.status === "identity_skipped") identity++;
      else if (row.status === "pre_send_skipped") preSend++;
      else if (row.status === "ai_failed_skipped") aiFailed++;
    }
    const skipped = records.length - unreachable - partial - unknown;
    const sent = Math.min(total, Math.max(0, task.progress.verifiedSent ?? task.sent_verified_count ?? 0));
    const unconfirmed = unknown + Math.max(0, done - records.length - sent);
    const updateWaitingCount = records.filter(waitsForUpdate).length;
    const earlierUnreachable = (task.unreachable_summary?.blocked_count || 0) + (task.unreachable_summary?.deleted_count || 0) > unreachable;
    const waiting = Math.max(0, total - Math.max(done, sent + records.length));
    const percent = total ? Math.floor((sent * 1000) / total) / 10 : 0;
    const radius = 62, circle = 2 * Math.PI * radius;
    const reasonParts = [
      identity ? `身份未确认 ${identity}` : "",
      preSend ? `发送前失败 ${preSend}` : "",
      aiFailed ? `文案生成失败 ${aiFailed}` : ""
    ].filter(Boolean);
    const summaryReport = reportDetails[task.id] || reportSummaries[task.id] || null;
    const hasReportFeedback = summaryReport && summaryReport.feedbackCount !== null;
    const reportOpen = openReportId === task.id;
    const canSettle = retryableSkipped.length > 0 && task.status === "completed" && task.skipsHoldReply && !task.skippedSettledAt && !task.accountMismatch;
    if (!total) return earlierUnreachable ? <div className="touch-sum-actions"><button type="button" className="touch-sum-button" onClick={() => setCleanupOpen(true)}><Ban />清理无效好友</button><button type="button" className="touch-sum-button" aria-expanded={openSkipList === task.id} onClick={() => setOpenSkipList(openSkipList === task.id ? "" : task.id)}><List />{openSkipList === task.id ? "收起名单" : "看拉黑和删除的人"}</button></div> : null;
    return <div className="touch-sum">
      <div className="touch-sum-ring" role="img" aria-label={`已核验发送 ${sent} / ${total} 人`}>
        <svg viewBox="0 0 150 150"><circle cx="75" cy="75" r={radius} className="touch-sum-track" />{percent > 0 && <circle cx="75" cy="75" r={radius} className="touch-sum-done" strokeDasharray={`${(circle * percent) / 100} ${circle}`} transform="rotate(-90 75 75)" />}</svg>
        <div><b>{sent > 0 && !percent ? "<0.1" : percent}%</b><span>已核验 {sent} 人</span><span>共 {total} 人</span></div>
      </div>
      <div className="touch-sum-main">
        <div className="touch-sum-tiles">
          <div className="touch-sum-tile is-green"><i><MessageSquareText /></i><b>{hasReportFeedback ? summaryReport.feedbackCount : "—"}</b><span>已反馈{hasReportFeedback ? ` (${formatReportPercent(summaryReport.feedbackRate)})` : ""}</span></div>
          <div className="touch-sum-tile is-orange"><i><TrendingUp /></i><b>{hasReportFeedback ? summaryReport.inquiryCount : "—"}</b><span>有效询盘{hasReportFeedback ? ` (${formatReportPercent(summaryReport.inquiryRate)})` : ""}</span></div>
          <div className="touch-sum-tile is-gray" title="消息被拒收算被拉黑，需要朋友验证算被删除；这些人以后的触达会自动跳过。"><i><Ban /></i><b>{unreachable}</b><span>拉黑 {blockedNow} · 删除 {deletedNow}</span></div>
          {waiting > 0
            ? <div className="touch-sum-tile is-blue"><i><Clock3 /></i><b>{waiting}</b><span>待处理</span></div>
            : <div className="touch-sum-tile is-blue"><i><Clock3 /></i><b>{summaryReport?.responseTiming?.medianLatencyMs !== null && summaryReport?.responseTiming?.medianLatencyMs !== undefined ? formatReportDuration(summaryReport.responseTiming.medianLatencyMs) : "—"}</b><span>{summaryReport?.bestSlot ? `最佳：${summaryReport.bestSlot.label}` : "响应中位时长"}</span></div>}
        </div>
        <div className="touch-exec-strip">
          <span>已核验发送 {sent}{partial > 0 && ` · 部分发送 ${partial}`}{unconfirmed > 0 && ` · 未核验 ${unconfirmed}`} · 本次跳过 {skipped}{reasonParts.length ? `（${reasonParts.join(" / ")}）` : ""} · 待处理 {waiting}</span>
        </div>
        {!state.enabled && (task.status === "pending" || task.canRetry) && task.resumeParts && <p className="touch-sum-hint">当前联系人已核验 {task.resumeParts.verified}/{task.resumeParts.total} 段，继续时只发剩余 {task.resumeParts.total - task.resumeParts.verified} 段。</p>}
        {unknown > 0 && <p className="touch-sum-hint">结果未确认的内容不会自动重发。请展开名单，在微信中核对后再决定是否补发。</p>}
        <div className="touch-sum-actions">
          <button type="button" className="touch-sum-button is-primary" aria-expanded={reportOpen} onClick={() => {
            const next = reportOpen ? "" : task.id;
            setOpenReportId(next);
            if (next) void loadTaskReport(task.id, true);
          }}><BarChart3 />{reportOpen ? "收起触达报告" : "查看触达报告"}</button>
          {retryableSkipped.length > 0 && <button type="button" className="touch-sum-button" data-xiaoxi-workflow-start disabled={busy || retryLocked} onClick={() => void retrySkipped(task, undefined, true)}><Repeat2 />{canRetryWhileListening ? `暂停自动回复，全部重试 ${retryableSkipped.length} 人` : `全部重试 ${retryableSkipped.length} 人`}</button>}
          {canSettle && <button type="button" className="touch-sum-button is-soft" data-xiaoxi-workflow-start disabled={busy || retryLocked} onClick={() => void settleSkipped(task)}>这些人不再重试，开始自动回复</button>}
          {(unreachable > 0 || earlierUnreachable) && <button type="button" className="touch-sum-button" onClick={() => setCleanupOpen(true)}><Ban />清理无效好友</button>}
          {(records.length > 0 || earlierUnreachable) && <button type="button" className="touch-sum-button" aria-expanded={openSkipList === task.id} onClick={() => setOpenSkipList(openSkipList === task.id ? "" : task.id)}><List />{openSkipList === task.id ? "收起名单" : partial || unknown ? "查看未完整发送名单" : "看跳过了谁"}</button>}
        </div>
        {updateWaitingCount > 0 && <p className="touch-sum-hint">另有 {updateWaitingCount} 位要等软件更新认人方法后才能重试，更新后会自动加回来。</p>}
      </div>
    </div>;
  };

  const taskRow = (task: WorkflowTask) => {
    const Icon = TASK_ICONS[task.type];
    const isWaiting = task.id === state.waitingTaskId;
    const isCurrent = task.id === state.currentTaskId || isWaiting;
    const completedDaily = task.status === "completed" && task.repeat === "daily";
    const retryableSkipped = task.skipped_records?.filter(bulkRetryable) || [];
    const updateWaiting = task.skipped_records?.filter(waitsForUpdate).length || 0;
    const canRetryWhileListening = state.enabled && ["listening", "replying"].includes(state.phase) && !state.currentTaskId;
    const retryLocked = planLocked && !canRetryWhileListening;
    const canEditStartedTouch = !planLocked && task.type === "touch" && task.status === "pending" && Boolean(task.progress?.done);
    const canEdit = !planLocked && !task.progress.pendingComment && (completedDaily || canEditStartedTouch || ((task.status === "pending" || task.status === "missed") && !task.progress?.done));
    const awaitingComment = task.status === "needs_attention" && task.canRetry && task.progress.pendingComment;
    const statusLabel = isWaiting ? (task.waitingReason === "touch_safety_interval" ? "安全间隔" : "等待恢复")
      : awaitingComment ? "待续评" : task.unknownResolution ? "待核对"
        : task.status === "needs_attention" && task.canRetry ? "已暂停" : TASK_STATUS[task.status];
    const canPauseAndEdit = planLocked && task.type === "touch" && !["completed", "cancelled", "needs_attention"].includes(task.status);
    const canCancel = !planLocked && (completedDaily || ["pending", "missed", "needs_attention"].includes(task.status));
    return <li className={`workflow-task-row ${isCurrent ? "is-current" : ""} ${isWaiting ? "is-waiting" : ""}`} key={task.id}>
      <span className="workflow-task-icon"><Icon size={19} /></span>
      <div className="workflow-task-copy">
        <div className="workflow-task-title"><strong>{task.title || TASK_LABELS[task.type]}</strong><span className={`workflow-task-status is-${isWaiting ? "waiting" : task.status}`}>{statusLabel}</span></div>
        <div className="workflow-task-meta"><span><Clock3 size={13} />{formatTaskTime(task)}</span>{task.progress?.total > 0 && <span>{task.type === "touch" && "已处理 "}{task.progress.done}/{task.progress.total} {task.type === "touch" ? "人" : "条"}</span>}{task.repeat === "daily" && task.lastCompletedDate && <span>最近完成：{task.lastCompletedDate}</span>}</div>
        {task.type === "touch" && <p className="touch-sum-mode">AI 润色后发送{task.progress?.polishFallback ? `（${task.progress.polishFallback} 条润色没成功，按原文发了）` : ""}</p>}
        {isWaiting && <p className="workflow-small-note">{task.waitingReason !== "touch_safety_interval" && `${recoveryWaitText(task)}。`}{waitingDetail}</p>}
        {task.id === state.currentExecution?.taskId && <p className="workflow-small-note">{executionDetail}</p>}
        {task.type === "interact" && task.progress.liked !== undefined && <p className="workflow-small-note">累计点赞 {task.progress.liked} · 评论 {task.progress.commented || 0} · 跳过评论 {task.progress.skipped || 0}</p>}
        {task.error && <p className="workflow-task-error">{taskErrorText(task.error, task.reasonCode, task.reasonClassification)}</p>}
        {task.status === "needs_attention" && <p className="workflow-small-note">{awaitingComment
          ? "已保留点赞。继续后会先核对原动态，只补发评论。"
          : task.canRetry ? task.type === "touch" ? "可从未发送的内容继续，已发出的文字和图片不会重发。" : "尚未执行互动，可重新加入并继续。" : task.type === "touch" ? "任务已停止，未确认的内容不会自动重发。" : "本次已跳过，不会重复发送。"}</p>}
        {task.type === "touch" && touchSummary(task, retryableSkipped, retryLocked, canRetryWhileListening)}
        {task.type === "touch" && openReportId === task.id && (() => {
          const panelReport = reportDetails[task.id] || reportSummaries[task.id] || null;
          const inquiryIds = (panelReport?.leads || [])
            .filter((lead) => lead.category === "inquiry")
            .map((lead) => lead.contactId);
          const eligibleInquiryIds = inquiryIds.filter((id) => allowedContactIdSet.has(id));
          const newRecipientInquiryIds = eligibleInquiryIds.filter((id) => !recipientIdSet.has(id)).slice(0, 1000);
          return <TouchReportPanel
            report={panelReport}
            loading={reportLoadingId === task.id}
            analyzing={reportAnalyzingId === task.id}
            actionError={reportActionError[task.id] || ""}
            onRefresh={() => void loadTaskReport(task.id, true)}
            onAnalyze={() => void analyzeTaskReport(task.id)}
            onChangeWindow={(days) => void loadTaskReport(task.id, true, days)}
            onOpenCleanup={() => setCleanupOpen(true)}
            followupBusy={busy}
            planLocked={planLocked}
            canFollowupWhileReplying={replyOnlyActive}
            eligibleInquiryIds={eligibleInquiryIds}
            newRecipientInquiryIds={newRecipientInquiryIds}
            onAddInquiriesToReply={(contactIds) => void addInquiriesToReply(task.id, contactIds)}
            onFollowupInquiries={(contactIds) => void followupInquiries(task, contactIds)}
            unreachablePeople={task.unreachable_summary ? { blocked: task.unreachable_summary.blocked, deleted: task.unreachable_summary.deleted } : undefined}
          />;
        })()}
        {task.type === "touch" && openSkipList === task.id && <section className="touch-sum-list" aria-label="跳过与拉黑删除名单">
          {Boolean(task.skipped_records?.length) && <><h4>未完整发送或待核对 {task.skipped_records!.length} 位</h4>{updateWaiting > 0 && <p className="touch-sum-hint">其中 {updateWaiting} 位已经用当前版本再试过，软件更新认人方法后会自动变回可重试。</p>}
            <ul>{task.skipped_records!.map((record) =>
              <li key={`${record.contactId}-${record.index}`}><span title={record.displayName}>{record.displayName || `第 ${record.index + 1} 位`}</span>
                <small>{touchSkipLabel(record)}</small>
                {record.retryable === true && <button type="button" className="text-button" data-xiaoxi-workflow-save disabled={busy || retryLocked} onClick={() => void retrySkipped(task, [record.contactId])}>{record.partial_sent ? "只重试未发部分" : "重试"}</button>}
                {record.blockedReason && <p className="workflow-skip-reason">{taskErrorText(record.blockedReason)}</p>}
              </li>)}</ul></>}
          {Boolean((task.unreachable_summary?.blocked_count || 0) + (task.unreachable_summary?.deleted_count || 0)) && <><h4>拉黑和删除了你的人（以后自动跳过）</h4>
          <ul>
            {task.unreachable_summary!.blocked.map((person, index) => <li key={`blocked-${index}`}><span title={person.name}>{person.name || "未命名联系人"}</span><small>被拉黑{person.found === "earlier" ? "（此前已发现，本次未发送）" : ""}</small></li>)}
            {task.unreachable_summary!.deleted.map((person, index) => <li key={`deleted-${index}`}><span title={person.name}>{person.name || "未命名联系人"}</span><small>被删除{person.found === "earlier" ? "（此前已发现，本次未发送）" : ""}</small></li>)}
          </ul>
          </>}
        </section>}
        {task.accountMismatch && <p className="workflow-task-error">微信账号已切换，需切回原账号后执行。</p>}
        {task.status === "missed" && <p className="workflow-task-error">这是往日未执行的任务，请修改时间后加入，或取消。</p>}
      </div>
      <div className="workflow-row-actions">
        {task.canRetry && <button className="text-button" data-xiaoxi-workflow-start disabled={busy || retryLocked} onClick={() => void retrySingle(task)}><Repeat2 size={14} />重新加入并继续</button>}
        {task.canResume && <button className="text-button is-resume" data-xiaoxi-workflow-start disabled={busy || retryLocked} onClick={() => void retrySingle(task)}><Play size={14} />继续发送剩余 {Math.max(0, (task.progress?.total || 0) - (task.progress?.done || 0))} 人</button>}
        {canEdit && <button className="text-button" disabled={busy} onClick={() => void openExisting(task, false)}><Pencil size={14} />{completedDaily ? "编辑后续安排" : "编辑"}</button>}
        {canPauseAndEdit && <button className="text-button" disabled={busy} onClick={() => void pauseAndEdit(task)}><Pause size={14} />暂停并编辑</button>}
        {task.status === "completed" && !completedDaily && <button className="text-button" disabled={busy || planLocked} onClick={() => void openExisting(task, true)}><Repeat2 size={14} />再做一次</button>}
        {canCancel && <button type="button" className="text-button workflow-muted-action" disabled={busy} onClick={() => { if (completedDaily) { if (api) void run(() => api.cancelTask(task.id)); } else setCancelConfirm(task.id); }}>{completedDaily ? "取消后续安排" : "取消"}</button>}
        {task.status !== "running" && <button type="button" className="text-button workflow-muted-action" disabled={busy || planLocked} aria-label={`删除${task.title}任务记录`} onClick={() => setDeletion({ ids: [task.id], bulk: false })}><Trash2 size={14} />删除</button>}
      </div>
      {cancelConfirm === task.id && <div className="workflow-delete-prompt" role="group" aria-label="确认取消任务">
        <div><strong>确认取消「{task.title || TASK_LABELS[task.type]}」？</strong><p>{Math.max(0, (task.progress?.total || 0) - (task.progress?.done || 0)) > 0 ? `还有 ${Math.max(0, (task.progress?.total || 0) - (task.progress?.done || 0))} 位联系人还没轮到，取消后不会继续发送（之后仍可点「继续发送剩余 ${Math.max(0, (task.progress?.total || 0) - (task.progress?.done || 0))} 人」恢复）。` : "取消后不会再继续执行这项任务。"}</p></div>
        <div className="workflow-row-actions"><button type="button" className="text-button" disabled={busy} onClick={() => { setCancelConfirm(null); if (api) void run(() => api.cancelTask(task.id)); }}>确认取消</button><button type="button" className="text-button workflow-muted-action" disabled={busy} onClick={() => setCancelConfirm(null)}>保留</button></div>
      </div>}
      {deletion && !deletion.bulk && deletion.ids[0] === task.id && deletePrompt(false)}
    </li>;
  };

  const heroTasks = state.tasks as unknown as Record<string, unknown>[];
  const heroToggle = <WorkflowToggle workflow={workflow} onNavigate={onNavigate} />;
  const addLocked = busy || (planLocked && !replyOnlyActive);
  // 精准触达 and 朋友圈运营 share the full-width page style; 今日计划 keeps its plain header.
  return <section className={`page workflow-page${mode === "home" ? "" : " is-touch"}`}>
    {cleanupOpen && <UnreachableCleanup onClose={() => setCleanupOpen(false)} />}
    {mode === "touch" && cleanupEntry && <button type="button" className="touch-sum-button cleanup-entry" onClick={() => setCleanupOpen(true)}><Ban />{cleanupEntry}</button>}
    {mode === "touch" ? <TouchHero tasks={heroTasks} contactCount={contacts.length} planned={activeTasks.length}
      toggle={heroToggle} onAdd={() => void addPlannedTask("touch")} addDisabled={addLocked} reportOverview={reportOverview} />
    : mode === "moments" ? <MomentsHero tasks={heroTasks} planned={activeTasks.length} toggle={heroToggle} onAdd={(type) => void addPlannedTask(type)} addDisabled={addLocked} />
    : <div className="page-head workflow-page-head">
      <div><h1>今日计划</h1></div>
      {heroToggle}
    </div>}

    <div className={`workflow-running-line ${state.enabled ? "is-on" : ""}`} role="status">
      <span className="workflow-state-dot" />
      <strong>{loading ? "读取计划中…" : workflowStatusText(state)}</strong>
      <span>{runningDetail}</span>
      {state.enabled && attentionTasks.length > 0 && <span className="workflow-attention-inline">有 {attentionTasks.length} 项需处理，其他可执行任务会继续。</span>}
      {state.enabled && <button className="text-button" disabled={busy} onClick={() => api && void run(() => api.showFloating())}>{state.progressInTaskbar ? "暂停并查看进度" : "查看进度"}<ChevronRight size={14} /></button>}
      {!state.enabled && bulkRetryTasks.length > 0 && <button type="button" className="text-button" data-xiaoxi-workflow-start disabled={busy || planLocked} onClick={() => void retryAll()}>全部重新加入并继续（{bulkRetryTasks.length} 项 / {bulkRetryContacts} 人）</button>}
    </div>

    {(error || state.error) && <ModuleFailureBanner message={error || state.error} />}
    {state.classificationQuality?.status === "needs_review" && (
      <ModuleFailureBanner
        message={`当前构建的失败分级表待补全：本轮已暂停 ${state.classificationQuality.unknownPauseCount} 次。未知码：${state.classificationQuality.unknownReasonCodes.join("、")}。请导出诊断信息交技术人员处理。`}
      />
    )}
    {state.replyBackoff ? <div className="workflow-notice" role="status">{state.replyStatus}</div> : state.replyError && <ModuleFailureBanner message={`自动回复需处理：${state.replyError}`} />}
    {mode === "home" && replyHeldCount > 0 && (
      <div className="workflow-notice" role="status">
        <span>🔴 有 <strong>{replyHeldCount}</strong> 位高意向客户已触发真人接手（AI 已单独停手稳住对方），建议去微信发条语音跟进。</span>
        <button type="button" className="text-button" onClick={() => onOpenSettings("reply")}>去查看并恢复 AI <ChevronRight size={14} /></button>
      </div>
    )}
    {notice && <div className="workflow-notice" role="status"><Check size={16} />{notice}</div>}
    {savedPlannedTask && !state.enabled && <div className="workflow-ready-start" role="status">
      <div><strong>已安排：{savedPlannedTask.title || TASK_LABELS[savedPlannedTask.type]}</strong><p>{savedPlannedTask.type === "touch"
        ? `本项会依次触达 ${savedPlannedTask.progress.total} 位客户${state.replyEnabled === true ? "，并继续监听接待范围内的新消息" : ""}。`
        : `本项会执行 ${savedPlannedTask.progress.total} ${savedPlannedTask.type === "interact" ? "条互动" : "条发布"}。`} 启动后会按顺序处理当前可执行任务。</p></div>
      <button type="button" className="primary-button" data-xiaoxi-workflow-start onClick={() => api && void run(() => api.start())} disabled={busy}>启动已安排任务<Play size={16} /></button>
    </div>}

    {mode === "moments" && <MomentsReportSection />}

    {mode === "home" && <div className="workflow-add-row">
      <span>添加任务</span>
      {availableTypes.map((type) => <button type="button" className="secondary-button" key={type} onClick={() => void addPlannedTask(type)} disabled={busy || (planLocked && !replyOnlyActive)}><Plus size={15} />{TASK_LABELS[type]}</button>)}
    </div>}
    {planLocked && !replyOnlyActive && <p className="workflow-small-note">运行中不能增删任务或修改接待范围；需要调整精准触达话术或图片时，可在对应任务上点击“暂停并编辑”。</p>}

    <div ref={editorAnchor} className="workflow-editor-anchor">
      {editor && <WorkflowTaskEditor
        key={`${editor.type}:${editor.task?.id || editor.prefill?.key || "new"}:${editor.repeat ? "repeat" : "edit"}`}
        request={editor}
        workflow={workflow}
        eligible={eligibleContacts}
        eligibleIds={allowedContactIdSet}
        recentInquiryIds={(reportOverview?.inquiryContactIds || []).filter((id) => allowedContactIdSet.has(id))}
        syncBusy={syncBusy}
        syncError={syncError}
        onSync={onSync}
        onCancel={() => setEditor(null)}
        onSaved={(task) => { setEditor(null); setSavedTask(task || null); setNotice(task ? "" : "已加入计划。"); }}
      />}
    </div>

    {needsYou.length > 0 && <section className="workflow-needs-you" aria-label="需要你处理"><div className="workflow-list-head"><h2>需要你处理</h2><span>{needsYou.length} 项</span></div><ul className="workflow-task-list">{needsYou.map(taskRow)}</ul></section>}
    <div className="workflow-list-head"><h2>{mode === "home" ? "待办任务" : "已加入计划"}</h2><span>{activeTasks.length} 项</span>{unsuccessful.length > 0 && <button type="button" className="text-button workflow-cleanup" disabled={busy || planLocked} onClick={() => setDeletion({ ids: unsuccessful.map((task) => task.id), bulk: true })}><Trash2 size={14} />清理已跳过和已取消任务（{unsuccessful.length}）</button>}</div>
    {deletion?.bulk && deletePrompt(true)}
    {loading ? <div className="workflow-loading" aria-label="正在读取任务"><span /><span /><span /></div> : activeTasks.length ? <ul className="workflow-task-list">{activeTasks.map(taskRow)}</ul> : <div className="workflow-empty"><ListTodo size={25} /><div><strong>还没有待办任务</strong><p>{state.recipients.length ? "有客户消息时继续自动回复；需要触达、发布或互动时，在上方添加。" : "从上方添加一项任务。任务结束后，系统会持续接待已加入范围的客户。"}</p></div></div>}

    {history.length > 0 && <details open={view === "history" ? true : undefined} className="workflow-details workflow-history"><summary>已完成与已取消 <span>{history.length} 项</span></summary><ul className="workflow-task-list">{history.map(taskRow)}</ul></details>}

    {mode === "home" && <footer className="workflow-settings-links"><span>基础设置</span><button className="text-button" onClick={() => onOpenSettings("expert")}>您的AI专家<ChevronRight size={14} /></button><button className="text-button" onClick={() => onOpenSettings("contact-sync")}>同步联系人<ChevronRight size={14} /></button><button className="text-button" onClick={() => onOpenSettings("reply")}>自动回复 · {state.recipients.length} 位客户<ChevronRight size={14} /></button></footer>}
  </section>;
}

function WorkflowTaskEditor({ request, workflow, eligible, eligibleIds, recentInquiryIds = [], syncBusy, syncError, onSync, onCancel, onSaved }: {
  request: EditorRequest;
  workflow: WorkflowController;
  eligible: WorkflowContact[];
  eligibleIds: ReadonlySet<string>;
  recentInquiryIds?: string[];
  syncBusy?: boolean;
  syncError?: string;
  onSync: () => void;
  onCancel: () => void;
  onSaved: (task?: WorkflowTask) => void;
}) {
  const { type, task, repeat: duplicate, prefill } = request;
  const payload = task?.payload || {};
  const [title, setTitle] = useState(prefill?.title || task?.title || "");
  const [script, setScript] = useState(payload.script || "");
  // Every touch task polishes with AI (user 2026-11-13: no checkbox; 2026-11-27: older original-text tasks too).
  const aiPolish = true;
  const [images, setImages] = useState<TouchImage[]>(task?.images || []);
  const [favorite, setFavorite] = useState<TouchFavorite | null>(payload.favorite || null);
  const [favoriteCandidates, setFavoriteCandidates] = useState<TouchFavorite[]>([]);
  const [favoriteBusy, setFavoriteBusy] = useState(false);
  const [favoriteError, setFavoriteError] = useState("");
  const [content, setContent] = useState(payload.content || "");
  const [selectedIds, setSelectedIds] = useState<string[]>(prefill?.contactIds || payload.contactIds || []);
  const [query, setQuery] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(60);
  const [media, setMedia] = useState<(WorkflowMedia & { selection_id?: string }) | null>(task?.media || null);
  const [mediaBusy, setMediaBusy] = useState(false);
  const [daily, setDaily] = useState(task ? task.repeat === "daily" && !duplicate : type === "interact");
  const [scheduled, setScheduled] = useState(Boolean(!duplicate && (task?.scheduledAt || task?.startTime)));
  const [scheduledAt, setScheduledAt] = useState(duplicate ? "" : localDateTime(task?.scheduledAt));
  const [startTime, setStartTime] = useState(task?.startTime || "");
  const [maxPosts, setMaxPosts] = useState(payload.maxPosts || 10);
  const [likeEnabled, setLikeEnabled] = useState(payload.likeEnabled !== false);
  const [commentEnabled, setCommentEnabled] = useState(payload.commentEnabled === true);
  const [commentGuidance, setCommentGuidance] = useState(payload.commentGuidance || "");
  const [error, setError] = useState(task?.imageError || "");
  const { busy, state, run } = workflow;
  const locked = busy || mediaBusy || state.enabled || state.phase === "pausing";
  const startedTouchEdit = Boolean(task && !duplicate && type === "touch" && (task.startedTouch || task.progress?.done));
  const filtered = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase();
    return eligible.filter((contact) => !keyword || [contact.name, contact.remark, contact.nickname, contact.wechatId].some((value) => value?.toLocaleLowerCase().includes(keyword)));
  }, [eligible, query]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const missingCount = useMemo(() => selectedIds.filter((id) => !eligibleIds.has(id)).length, [selectedIds, eligibleIds]);
  const formTitle = `${task && !duplicate ? "编辑" : "添加"}${TASK_LABELS[type]}`;

  const chooseMedia = async () => {
    const api = (window as Window & { xiaoxiMomentsPublish?: { chooseMedia: () => Promise<{ ok: boolean; reason?: string; selection?: WorkflowMedia & { selection_id: string } }> } }).xiaoxiMomentsPublish;
    if (!api) { setError("素材选择服务未连接，请重新打开程序。"); return; }
    setMediaBusy(true);
    setError("");
    try {
      const result = await api.chooseMedia();
      if (result.ok && result.selection) setMedia(result.selection);
      else if (result.reason && !/cancel/i.test(result.reason)) setError("未能选择素材，请选择 1–9 张图片或 1 个视频后重试。");
    } catch { setError("选择素材失败，请重试。"); }
    finally { setMediaBusy(false); }
  };

  const chooseTouchImages = async () => {
    if (!window.xiaoxiWorkflow?.chooseTouchImages || locked) return;
    setMediaBusy(true);
    setError("");
    try {
      const result = await window.xiaoxiWorkflow.chooseTouchImages();
      if (result.canceled) return;
      if (!result.ok || !result.images) { setError(result.error || "图片未能添加，请重试。"); return; }
      const combined = [...new Map([...images, ...result.images].map((image) => [image.id, image])).values()];
      if (combined.length > 9) { setError("每项触达最多发送 9 张图片，请移除部分图片后再添加。"); return; }
      setImages(combined);
    } catch { setError("图片未能添加，请重试。"); }
    finally { setMediaBusy(false); }
  };
  const moveImage = (index: number, offset: number) => setImages((current) => {
    const next = [...current];
    [next[index], next[index + offset]] = [next[index + offset], next[index]];
    return next;
  });

  const loadFavorites = async () => {
    if (!window.xiaoxiWorkflow?.listTouchFavorites || locked || favoriteBusy) return;
    setFavoriteBusy(true);
    setFavoriteError("");
    try {
      const result = await window.xiaoxiWorkflow.listTouchFavorites();
      if (!result.ok || !result.items) { setFavoriteError(result.error || "未能读取微信收藏，请先打开电脑微信聊天窗口后重试。"); return; }
      if (!result.items.length) { setFavoriteError("微信收藏里暂时没有可用卡片，请先在手机或电脑微信里收藏链接或视频号。"); setFavoriteCandidates([]); return; }
      setFavoriteCandidates(result.items);
    } catch { setFavoriteError("读取微信收藏失败，请重试。"); }
    finally { setFavoriteBusy(false); }
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!window.xiaoxiWorkflow || locked) return;
    setError("");
    if (type === "touch" && (!selectedIds.length || !script.trim())) { setError("请选择联系人，并填写触达话术。"); return; }
    if (type === "touch" && !startedTouchEdit && missingCount) { setError("部分联系人已不在当前通讯录中，请移除失效联系人后保存。"); return; }
    if (type === "publish" && (!content.trim() || (!media && !task))) { setError("请填写正文，并选择图片或视频。"); return; }
    if (type === "interact" && !likeEnabled && !commentEnabled) { setError("请至少选择点赞或 AI 评论。"); return; }
    if (scheduled && (daily ? !startTime : !scheduledAt)) { setError("请填写执行时间，或取消指定时间。"); return; }
    const input: WorkflowTaskInput = {
      type,
      title: title.trim() || undefined,
      scheduledAt: scheduled && !daily ? new Date(scheduledAt).toISOString() : null,
      repeat: daily && type === "interact" ? "daily" : null,
      startTime: daily && scheduled ? startTime : null,
      payload: type === "touch" ? { contactIds: selectedIds, script, aiPolish, imageIds: images.map((image) => image.id), ...(favorite ? { favorite } : {}) }
        : type === "publish" ? { content: content.trim(), ...(media?.selection_id ? { selectionId: media.selection_id } : duplicate && task ? { sourceTaskId: task.id } : {}) }
          : { maxPosts, likeEnabled, commentEnabled, commentGuidance: commentGuidance.trim() }
    };
    const result = await run(() => task && !duplicate ? window.xiaoxiWorkflow!.updateTask({ ...input, id: task.id }) : window.xiaoxiWorkflow!.addTask(input));
    if (result?.ok) onSaved(result.task);
    else setError(result?.error || "任务未保存，请检查上方提示。");
  };

  return <form className="workflow-editor" onSubmit={(event) => void save(event)} aria-labelledby="workflow-editor-title">
    <div className="workflow-editor-head"><h2 id="workflow-editor-title">{formTitle}</h2><button type="button" className="workflow-icon-button" aria-label="关闭任务编辑" onClick={onCancel} disabled={locked}><X size={19} /></button></div>

    <label className="workflow-field"><span>任务名称 <small>选填</small></span><input value={title} onChange={(event) => setTitle(event.target.value)} disabled={locked} maxLength={80} placeholder={type === "touch" ? "例如：老客户设备回访" : TASK_LABELS[type]} /><small>给这次安排起个名字，方便在任务列表中查找。</small></label>

    {type === "touch" && <>
      <div className="workflow-field-head"><label htmlFor="workflow-contact-search">联系人 <span>已选 {selectedIds.length} 人</span></label><button type="button" className="text-button" onClick={onSync} disabled={locked || syncBusy || state.enabled}>{syncBusy ? "同步中…" : "同步联系人"}</button></div>
      {eligible.length ? <div className="workflow-contact-picker">
        <div className="workflow-contact-toolbar">
          <input id="workflow-contact-search" value={query} onChange={(event) => { setQuery(event.target.value); setVisibleLimit(60); }} placeholder="搜索备注、昵称或微信号" disabled={locked || startedTouchEdit} />
          <button type="button" className="text-button" disabled={locked || startedTouchEdit} onClick={() => setSelectedIds((ids) => [...new Set([...ids, ...filtered.map((contact) => contact.id)])])}>{query ? "选中搜索结果" : "全选"}</button>
          {recentInquiryIds.length > 0 && <button type="button" className="text-button" disabled={locked || startedTouchEdit} title="一键选中近期触达后主动问过价格、参数或合作意向的准客户" onClick={() => setSelectedIds([...new Set(recentInquiryIds)])}>只选近期问价准客户（{recentInquiryIds.length}人）</button>}
          <button type="button" className="text-button" disabled={locked || startedTouchEdit || !selectedIds.length} onClick={() => setSelectedIds([])}>清空</button>
        </div>
        <div className="workflow-contact-list">
          {filtered.slice(0, visibleLimit).map((contact) => <label className="workflow-contact-option" key={contact.id}><input type="checkbox" checked={selectedSet.has(contact.id)} disabled={locked || startedTouchEdit} onChange={(event) => setSelectedIds((ids) => event.target.checked ? [...ids, contact.id] : ids.filter((id) => id !== contact.id))} /><span><strong>{contactLabel(contact)}</strong>{contact.wechatId && <small>{contact.wechatId}</small>}</span></label>)}
          {!filtered.length && <p className="workflow-small-note">没有找到相关联系人。</p>}
          {filtered.length > visibleLimit && <button type="button" className="text-button" onClick={() => setVisibleLimit((limit) => limit + 60)}>显示更多（共 {filtered.length} 人）</button>}
        </div>
      </div> : <p className="workflow-small-note">先同步微信联系人，就可以选择本次触达对象。{state.enabled ? "请先暂停程序再同步。" : ""}</p>}
      {syncError && <p className="workflow-inline-warning" role="alert">{syncError}</p>}
      {missingCount > 0 && <p className="workflow-inline-warning">{missingCount} 位联系人已失效。{startedTouchEdit ? "任务已开始，保留原名单；执行时会核对并跳过失效联系人。" : <button type="button" className="text-button" onClick={() => setSelectedIds((ids) => ids.filter((id) => eligibleIds.has(id)))}>移除失效联系人</button>}</p>}
      <label className="workflow-field"><span>触达话术 · AI 润色</span><textarea value={script} onChange={(event) => setScript(event.target.value)} disabled={locked} placeholder="写下要发的正文，系统会在开头加上称呼和时间问候。" rows={4} /><small>AI 会分段排版、加几个表情，业务信息不增不减；润色失败时按原文发送并在任务上标出。</small></label>
      <div className="workflow-media-field"><div><strong>接着发图片 <small>选填</small></strong><span>按下方顺序逐张发送 · 最多 9 张</span></div><button type="button" data-xiaoxi-touch-images className="secondary-button" disabled={locked || images.length >= 9} onClick={() => void chooseTouchImages()}><ImagePlus size={16} />{mediaBusy ? "正在添加…" : "添加图片"}</button></div>
      {images.length > 0 && <ol className="workflow-touch-images" aria-label="图片发送顺序">{images.map((image, index) => <li key={image.id}>
        <div className="workflow-touch-image-preview">{image.preview ? <img src={image.preview} alt={image.name} /> : <span>图片无法读取</span>}</div>
        <div className="workflow-touch-image-name"><span>{index + 1}. {image.name}</span></div>
        <div className="workflow-touch-image-actions">
          <button type="button" className="workflow-icon-button" aria-label={`将${image.name}前移`} disabled={locked || index === 0} onClick={() => moveImage(index, -1)}><ArrowLeft size={15} /></button>
          <button type="button" className="workflow-icon-button" aria-label={`将${image.name}后移`} disabled={locked || index === images.length - 1} onClick={() => moveImage(index, 1)}><ArrowRight size={15} /></button>
          <button type="button" className="workflow-icon-button" aria-label={`移除${image.name}`} disabled={locked} onClick={() => setImages((current) => current.filter((entry) => entry.id !== image.id))}><X size={15} /></button>
        </div>
      </li>)}</ol>}
      <div className="workflow-media-field"><div><strong>接着发微信收藏卡片 <small>选填（链接卡片 / 视频号 / 小程序）</small></strong><span>零 OCR 直读电脑微信原生「发送收藏」，发出去就是带标题封面的卡片</span></div><button type="button" className="secondary-button" disabled={locked || favoriteBusy} onClick={() => void loadFavorites()}>{favoriteBusy ? "读取中…" : "读取微信收藏"}</button></div>
      {favoriteError && <p className="workflow-inline-warning" role="alert">{favoriteError}</p>}
      {favorite && <div className="workflow-touch-favorite-selected" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "8px 12px", borderRadius: 8, border: "1px solid #e2e8f0", background: "#f8fafc", marginTop: 6 }}>
        <span style={{ fontSize: 13 }}><strong>[{favorite.category}]</strong> {favorite.title}</span>
        <button type="button" className="workflow-icon-button" aria-label="移除收藏卡片" disabled={locked} onClick={() => setFavorite(null)}><X size={15} /></button>
      </div>}
      {favoriteCandidates.length > 0 && <div style={{ display: "grid", gap: 6, maxHeight: 200, overflowY: "auto", marginTop: 8, padding: 8, borderRadius: 8, border: "1px solid #e2e8f0", background: "#fff" }}>
        {favoriteCandidates.map((item, idx) => <button key={`${item.rawName}-${idx}`} type="button" className="text-button" style={{ textAlign: "left", justifyContent: "flex-start", padding: "6px 8px", borderRadius: 6, border: favorite?.rawName === item.rawName ? "1px solid #dc2626" : "1px solid transparent", background: favorite?.rawName === item.rawName ? "#fef2f2" : "transparent" }} onClick={() => { setFavorite(item); setFavoriteCandidates([]); }}>
          <strong>[{item.category}]</strong> {item.title}
        </button>)}
      </div>}
      <p className="workflow-touch-order" aria-live="polite">发送顺序：话术{images.length > 0 ? ` → ${images.length} 张图片` : ""}{task && !duplicate && payload.link ? " → 已保存的网址（保留）" : ""}{favorite ? ` → 收藏卡片（${favorite.category}）` : ""}</p>
      <p className="workflow-small-note">{startedTouchEdit ? "新内容用于尚未开始发送的联系人；部分已发送的联系人会跳过剩余内容，已完成的联系人不会重发。" : "所选客户加入自动接待范围。本次触达完成后不会自动重发。"}</p>
    </>}

    {type === "publish" && <>
      <label className="workflow-field"><span>朋友圈正文</span><textarea value={content} onChange={(event) => setContent(event.target.value)} maxLength={2000} disabled={locked} placeholder="输入这条朋友圈的正文" rows={5} /></label>
      <div className="workflow-media-field"><div><strong>图片或视频</strong><span>1–9 张图片，或 1 个视频</span></div><button type="button" data-xiaoxi-moments-publish-choose className="secondary-button" disabled={locked} onClick={() => void chooseMedia()}><ImagePlus size={16} />{mediaBusy ? "选择中…" : media ? "更换素材" : "选择素材"}</button></div>
      {media && <ul className="workflow-media-list">{media.files?.length ? media.files.map((file, index) => <li key={`${file.name}-${index}`}><ImagePlus size={15} /><span>{file.name}</span><small>{file.kind === "video" ? "视频" : "图片"}</small></li>) : <li>{media.media_kind === "video" ? "1 个视频" : `${media.media_count} 张图片`} · 已保存素材</li>}</ul>}
      {!media && task && <p className="workflow-small-note">将沿用这项任务已保存的素材，也可以重新选择。</p>}
    </>}

    {type === "interact" && <>
      <div className="workflow-interaction-options"><label className="workflow-check"><input type="checkbox" checked={likeEnabled} disabled={locked} onChange={(event) => setLikeEnabled(event.target.checked)} />点赞</label><label className="workflow-check"><input type="checkbox" checked={commentEnabled} disabled={locked} onChange={(event) => setCommentEnabled(event.target.checked)} />AI 评论</label><label className="workflow-count">每次完成 <input type="number" min={1} max={50} value={maxPosts} disabled={locked} onChange={(event) => setMaxPosts(Math.max(1, Math.min(50, Number(event.target.value) || 1)))} /> 条</label></div>
      {commentEnabled && <label className="workflow-field"><span>评论偏好 <small>选填</small></span><textarea value={commentGuidance} maxLength={200} rows={2} disabled={locked} onChange={(event) => setCommentGuidance(event.target.value)} placeholder="例如：语气亲切，只评论产品和工作内容。" /></label>}
      <label className="workflow-check"><input type="checkbox" checked={daily} disabled={locked} onChange={(event) => setDaily(event.target.checked)} />每天执行一次</label>
    </>}

    <div className="workflow-schedule"><label className="workflow-check"><input type="checkbox" checked={scheduled} disabled={locked} onChange={(event) => setScheduled(event.target.checked)} /><CalendarClock size={16} />指定时间 <small>选填</small></label>{scheduled ? <label className="workflow-schedule-input"><span>{daily ? "每天" : "执行时间"}</span><input type={daily ? "time" : "datetime-local"} value={daily ? startTime : scheduledAt} disabled={locked} onChange={(event) => daily ? setStartTime(event.target.value) : setScheduledAt(event.target.value)} /></label> : <span className="workflow-small-note">{daily ? "每天启动后按顺序执行一次" : "不指定时间，按加入顺序执行"}</span>}</div>
    {error && <p className="workflow-inline-warning" role="alert">{error}</p>}
    <div className="workflow-editor-footer"><span>{state.enabled ? "请先暂停，再调整任务" : "保存后，启动程序即可执行"}</span><button type="button" className="secondary-button" onClick={onCancel} disabled={busy}>取消</button><button type="submit" className="primary-button" data-xiaoxi-workflow-save disabled={locked || !window.xiaoxiWorkflow}>{busy ? "保存中…" : task && !duplicate ? "保存任务" : "加入计划"}</button></div>
  </form>;
}


export function WorkflowRecipients({ workflow, contacts = [] }: { workflow: WorkflowController; contacts?: WorkflowContact[] }) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [limit, setLimit] = useState(50);
  const { state, busy, run } = workflow;
  const locked = busy || state.enabled || state.phase === "pausing";
  // Adding opens on its own when nobody is being served yet; otherwise it stays out of the way.
  const [adding, setAdding] = useState(false);
  const addOpen = adding || state.recipients.length === 0;
  const keyword = query.trim().toLocaleLowerCase();
  const filtered = keyword ? state.recipients.filter((contact) => contact.label.toLocaleLowerCase().includes(keyword)) : state.recipients;
  const available = useMemo(() => {
    if (!addOpen) return [];
    const ids = new Set(state.recipients.map((item) => item.id));
    return contacts.filter((contact) => contact.allowed !== false && !ids.has(contact.id));
  }, [addOpen, contacts, state.recipients]);
  const choices = (keyword ? available.filter((contact) => contactLabel(contact).toLocaleLowerCase().includes(keyword)) : available).slice(0, 100);
  const excluded = (state.replyExcludedCount || 0) + (state.replyEnrollAmbiguousCount || 0);
  return <section className="workflow-recipients reply-scope" aria-labelledby="reply-scope-title">
    <div className="reply-scope-head">
      <div><h2 id="reply-scope-title">接待范围<span>{state.recipients.length} 位客户</span></h2></div>
      {!addOpen && <button type="button" className="secondary-button" disabled={locked} onClick={() => { setAdding(true); setQuery(""); }}><Plus size={16} />添加客户</button>}
    </div>
    {addOpen && <div className="reply-scope-add">
      {available.length ? <>
        <input className="workflow-recipient-search" aria-label="搜索可添加联系人" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索客户备注或昵称" />
        <div className="workflow-contact-options">{choices.map((contact) => <label className="workflow-check" key={contact.id}><input type="checkbox" disabled={locked} checked={selected.includes(contact.id)} onChange={(event) => setSelected((ids) => event.target.checked ? [...ids, contact.id] : ids.filter((id) => id !== contact.id))} />{contactLabel(contact)}</label>)}</div>
        {!choices.length && <p className="workflow-small-note">没有匹配的联系人。</p>}
        <div className="reply-scope-add-actions">
          <span>保存后不会发消息，点「启动程序」才开始接待。</span>
          {state.recipients.length > 0 && <button type="button" className="secondary-button" onClick={() => { setAdding(false); setSelected([]); setQuery(""); }}>取消</button>}
          <button type="button" className="primary-button" data-xiaoxi-workflow-save disabled={locked || !selected.length} onClick={() => window.xiaoxiWorkflow && void run(() => window.xiaoxiWorkflow!.addRecipients(selected)).then((result) => { if (result?.ok) { setSelected([]); setAdding(false); setQuery(""); } })}>加入接待（{selected.length} 人）</button>
        </div>
      </> : <p className="reply-scope-empty">{contacts.length ? "可选的联系人都已加入接待。" : "请先同步微信联系人，再回来选择接待客户。"}</p>}
    </div>}
    {state.recipients.length > 0 && <>
      {state.recipients.length > 12 && !addOpen && <input className="workflow-recipient-search" aria-label="搜索接待客户" value={query} onChange={(event) => { setQuery(event.target.value); setLimit(50); }} placeholder="搜索接待客户" />}
      <ul className="reply-scope-list">{(addOpen ? state.recipients : filtered).slice(0, limit).map((contact) => <li key={contact.id}>
        <span className="reply-scope-avatar" aria-hidden="true">{Array.from(contact.label.trim())[0] || "客"}</span>
        <span className="reply-scope-name">{contact.label}</span>
        <button type="button" className="workflow-icon-button" aria-label={`把${contact.label}移出接待`} title="移出接待" disabled={locked} onClick={() => window.xiaoxiWorkflow && void run(() => window.xiaoxiWorkflow!.removeRecipient(contact.id))}><X size={15} /></button>
      </li>)}</ul>
      {!addOpen && !filtered.length && <p className="workflow-small-note">没有找到相关客户。</p>}
      {!addOpen && filtered.length > limit && <button type="button" className="text-button" onClick={() => setLimit((value) => value + 50)}>显示更多</button>}
    </>}
    {excluded > 0 && <p className="reply-scope-note">{excluded} 位客户因重名或资料变化暂不自动回复。</p>}
    <label className="workflow-check reply-scope-toggle"><input type="checkbox" checked={state.replyEnabled === true} disabled={busy || state.enabled || state.phase === "pausing"} onChange={(event) => window.xiaoxiWorkflow && void run(() => window.xiaoxiWorkflow!.setReplyEnabled(event.target.checked))} />全部任务完成或跳过后，开启自动回复</label>
  </section>;
}

// 小玺 (user decisions 2026-10-30): always on screen; it shows whatever runs, WeChat first, then the
// other features that report to it (养号, 一键分发, video work, 精准获客).
export function FloatingWorkflowWindow() {
  const workflow = useWechatWorkflow();
  const { state, error } = workflow;
  const current = state.tasks.find((task) => task.id === (state.currentTaskId || state.waitingTaskId));
  const displayed = current || state.tasks.find((task) => task.id === state.lastTaskId);
  const waitingSeconds = useRemainingSeconds(state.waitUntil);
  const waitingDetail = waitingDetailText(state, waitingSeconds);
  const sync = state.contactSync;
  const moments = sync || state.phase === "replying" ? null : state.momentsProgress;
  const pausing = state.phase === "pausing";
  const wechatActive = Boolean(state.enabled || pausing || sync?.running);
  const outside = (state.external || [])[0];
  // 触达时小玺卡片常驻（用户 2026-11-24 选 C 版）：标题固定“正在联系客户”，下面滚动最近三步（大步骤，不写角色名），
  // 页脚只放等待倒计时和恢复次数；卡片不随步骤重新弹出。
  // The card stays a touch card for the whole touch task: between contacts the executor briefly reports
  // nothing, and the title must not flash back to the generic status. The log starts over per contact.
  const execution = state.currentExecution;
  const touching = !pausing && !sync?.running && state.phase !== "replying" && current?.type === "touch";
  const touchStep = touching && execution?.taskId === current!.id ? execution : null;
  const momentsStep = moments && execution && execution.taskId === current?.id ? execution : null;
  const momentsTitle = momentsStep && momentsProgressLabel(momentsStep.stage, "");
  const executionDetail = useExecutionDetail(touching || momentsStep ? null : execution);
  const contactOwner = useRef("");
  if (touchStep?.contactIndex) contactOwner.current = `${current!.id}:${touchStep.contactIndex}`;
  const waitingObscured = touching && !touchStep && state.phase === "waiting_recovery" && current?.waitingReason === "wechat_send_point_obscured_wait";
  const step = touchStep ? touchPhase(touchStep) : waitingObscured ? "请移开发送按钮上方的窗口" : "";
  const stepFooter = useStepFooter(touchStep || momentsStep) || (waitingObscured ? (waitingSeconds > 0 ? `${waitingSeconds} 秒后复查` : "正在复查") : "");
  // Deleting friends holds WeChat while it runs: 小玺 shows it first, so 先暂停 stops it and not the listening auto-reply.
  const cleanupRun = (state.external || []).find((item) => item.kind === "contactCleanup");
  // Paused and ready to go on (user 2026-12-23): not trouble, so no worried 小玺, just why and 继续.
  const notice = wechatActive || cleanupRun ? null : state.pauseNotice;
  const pausedTask = notice && (state.tasks.find((task) => task.id === (notice.taskId || state.lastTaskId) && task.status !== "completed") || state.tasks.find((task) => task.status === "pending"));
  const activity: SpriteActivity | null = cleanupRun ? { ...cleanupRun } : notice && outside ? {
    // Another feature is working: its progress stays, with 继续 for the paused WeChat run below it.
    ...outside, resumable: state.resumeReady === true, stayable: Boolean(state.idleResume),
    resumeNote: state.idleResume === "soon" ? "微信任务马上自动继续" : notice.kind === "window" ? "微信被挡住，已停下" : "微信任务已停下"
  } : notice ? {
    kind: "wechat", owner: "paused", paused: true,
    title: notice.kind === "user" ? "你在用电脑，我先停下" : notice.kind === "window" ? "微信被挡住，我先停下" : "已经暂停啦",
    detail: state.idleResume === "soon" ? "马上自动继续，动一下鼠标就先不动" : notice.kind === "window" ? notice.app ? `挡住的是${notice.app}，移开${state.idleResume ? "后我会自动继续" : "就能继续"}` : `移开挡住微信的窗口，${state.idleResume ? "我会自动继续" : "就能继续"}` : notice.kind === "user" ? state.idleResume ? `你停手 ${state.idleResumeMinutes || 1} 分钟，我就自动继续` : "用完了就能继续，不会重发" : "随时可以继续，不会重发",
    ...(pausedTask && pausedTask.progress?.total > 0 ? { done: pausedTask.progress.done, total: pausedTask.progress.total } : {}),
    resumable: state.resumeReady === true, stayable: Boolean(state.idleResume),
    spacePause: notice.kind !== "manual" && state.spacePauseReady === true
  } : wechatActive ? {
    kind: "wechat",
    // Waiting for the customer to log in is the headline, not a log line: they have to act.
    title: pausing ? "正在暂停" : sync?.running ? sync.stage === "waiting_login_window" ? SYNC_STAGE_LABELS.waiting_login_window : "正在读取微信联系人"
      : touching ? "正在联系客户" : momentsTitle && momentsTitle !== execution?.stage ? momentsTitle : workflowStatusText(state),
    ...(touching ? { step, owner: contactOwner.current || current!.id, ticking: true }
      : momentsStep ? { ticking: true }
      : sync?.running ? { step: SYNC_STAGE_LABELS[sync.stage] || "读取联系人", owner: "contactSync" } : {}),
    detail: pausing ? "正在保存进度，不会开始下一步"
      : moments && current ? [`已赞 ${moments.liked} · 已评 ${moments.commented}`, stepFooter].filter(Boolean).join(" · ")
      : touching ? stepFooter : executionDetail || (state.waitingTaskId ? waitingDetail : "") || (current && current.title !== TASK_LABELS[current.type] ? current.title : ""),
    ...(!sync && state.phase !== "replying" && displayed && displayed.progress?.total > 0 ? { done: displayed.progress.done, total: displayed.progress.total } : {}),
    pausable: state.enabled && state.phase !== "pausing",
    spacePause: state.spacePauseReady === true
  } : outside ? { ...outside } : null;
  const alert = error || (notice ? "" : state.error) || sync?.error || state.replyError || (!wechatActive && outside?.attention ? outside.detail || "" : "");
  // A pause that took effect just as the last task ended left nothing undone.
  const allDone = state.tasks.find((task) => task.id === state.lastTaskId)?.status === "completed"
    && !state.replyEnabled && !state.tasks.some((task) => ["pending", "needs_attention"].includes(task.status));
  return <XiaoxiSprite workflow={workflow} activity={activity} alert={alert} unfinished={state.phase === "paused" && !allDone} />;
}
