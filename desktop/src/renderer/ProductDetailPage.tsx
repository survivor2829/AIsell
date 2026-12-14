import { CircleAlert, CircleCheck, Copy, LoaderCircle, PlayCircle, RefreshCw, Settings2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import "./ProductDetailPage.css";
import { appearanceFor, portraitAsset, type RolePreference } from "./role-appearance";
import { ProductDetailExamples } from "./ProductDetailExamples";
import { WorkClip } from "./WorkClip";

type ProductDetailState = "unavailable" | "stopped" | "starting" | "failed" | "ready";

type ProductDetailStatus = {
  state: ProductDetailState;
  available: boolean;
  origin: string;
  bootstrapUrl: string;
  version: string;
  capabilities: Record<string, boolean>;
  code: string;
  diagnostics?: { phase: string; elapsedMs: number; exitCode: number | null; signal: string; stderrType: string };
};

type ProductDetailResult = {
  ok: boolean;
  data?: ProductDetailStatus;
  code?: string;
  error?: string;
};

type ProductDetailDownloadUpdate = {
  state: "started" | "completed" | "failed";
  filename: string;
  code?: string;
  location?: string;
  extracted?: number;
};

type ProductDetailDownloadSettings = {
  exportDir: string;
  displayLocation: string;
  autoOpenFolder: boolean;
};

type ProductDetailApi = {
  status: () => Promise<ProductDetailResult>;
  start: () => Promise<ProductDetailResult>;
  restart: () => Promise<ProductDetailResult>;
  stop: () => Promise<ProductDetailResult>;
  onUpdate: (callback: (status: ProductDetailStatus) => void) => () => void;
  openFolder: (filename: string) => Promise<{ ok: boolean; error?: string }>;
  downloadSettings: () => Promise<{ ok: boolean; data?: ProductDetailDownloadSettings; error?: string }>;
  chooseExportDir: () => Promise<{ ok: boolean; canceled?: boolean; data?: ProductDetailDownloadSettings; error?: string }>;
  setAutoOpenFolder: (enabled: boolean) => Promise<{ ok: boolean; data?: ProductDetailDownloadSettings; error?: string }>;
  onDownloadUpdate: (callback: (update: ProductDetailDownloadUpdate) => void) => () => void;
};

declare global {
  interface Window {
    xiaoxiProductDetail?: ProductDetailApi;
  }
}

const EMPTY_STATUS: ProductDetailStatus = {
  state: "unavailable",
  available: false,
  origin: "",
  bootstrapUrl: "",
  version: "",
  capabilities: {},
  code: "PRODUCT_DETAIL_RUNTIME_UNAVAILABLE"
};

const BROWSER_CHECK_COPY = "正在准备浏览器。第一次打开，或杀毒软件正在检查时，可能需要一两分钟，请稍候。";

const STATE_COPY: Record<ProductDetailState, { title: string; description: string }> = {
  unavailable: { title: "工作台暂不可用", description: "请重试打开工作台。如果仍无法打开，可复制下方故障信息联系支持。" },
  stopped: {
    title: "正在准备工作台",
    description: "正在打开产品详情图工作台，请稍候。"
  },
  starting: {
    title: "正在准备工作台",
    description: "正在准备工作台，请稍候。"
  },
  failed: {
    title: "启动失败",
    description: "本地工作台没有成功就绪。可以重试；如果持续失败，请导出日志交给技术人员检查。"
  },
  ready: {
    title: "服务已就绪",
    description: "下方工作台仅连接本机回环服务，关闭软件时服务会一并停止。"
  }
};

const FAILURE_COPY: Record<string, string> = {
  PRODUCT_DETAIL_START_TIMEOUT: "本地组件准备超时。可点击重试；若仍失败，请导出日志，日志会保留卡住的阶段。",
  PRODUCT_DETAIL_EXITED: "本地组件启动时意外退出。请重试；若仍失败，请将下方故障信息和诊断日志交给技术人员。",
  PRODUCT_DETAIL_SPAWN_FAILED: "未能运行本地组件。请检查安全软件是否拦截，以及安装目录是否允许访问。",
  PRODUCT_DETAIL_RUNTIME_LINK_FAILED: "无法准备本地运行目录。请检查软件数据目录是否可写，然后重试。",
  PRODUCT_DETAIL_STOP_TIMEOUT: "上一次本地组件尚未退出。请稍后重试，软件会等待旧组件关闭后再启动。"
};

export function ProductDetailPage({ preference, onPersonalize }: { preference: RolePreference; onPersonalize: () => void }) {
  const appearance = appearanceFor("operations", preference.appearanceId);
  const [status, setStatus] = useState<ProductDetailStatus>(EMPTY_STATUS);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [showExample, setShowExample] = useState(false);
  const page = useRef<HTMLElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  // The folder button belongs to the notice of the image it saved; any other notice has none.
  const [saved, setSaved] = useState<{ notice: string; filename: string } | null>(null);
  const [exportSettings, setExportSettings] = useState<ProductDetailDownloadSettings | null>(null);
  const openFolder = async (filename: string) => {
    const result = await window.xiaoxiProductDetail?.openFolder(filename);
    if (result && !result.ok) { setNotice(result.error || "文件夹打不开，请重试。"); }
  };
  const chooseExportDir = async () => {
    const result = await window.xiaoxiProductDetail?.chooseExportDir?.();
    if (result?.ok && result.data) {
      setExportSettings(result.data);
      if (!result.canceled) {
        setSaved(null);
        setNotice(`已更新保存位置：之后下载的图片会自动按产品名称归类存到「${result.data.displayLocation}」里。`);
      }
    }
  };
  const toggleAutoOpen = async (enabled: boolean) => {
    const result = await window.xiaoxiProductDetail?.setAutoOpenFolder?.(enabled);
    if (result?.ok && result.data) setExportSettings(result.data);
  };
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source === frame.current?.contentWindow && event.data?.type === "xiaoxi-open-folder" && typeof event.data.filename === "string") void openFolder(event.data.filename);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  // The retained page stays mounted behind other modules. Only the visible page owns file drops and pastes.
  useEffect(() => {
    const visible = () => page.current && !page.current.closest("[hidden]");
    const preventNavigation = (event: DragEvent) => {
      const transfer = event.dataTransfer;
      if (!visible() || !transfer?.types.some(type => type === "Files" || type === "text/uri-list")) return;
      event.preventDefault();
      if (event.type === "dragover") transfer.dropEffect = "none";
    };
    const paste = (event: ClipboardEvent) => {
      const target = event.target;
      const workspace = frame.current?.contentWindow;
      if (!visible() || !workspace || !status.origin || event.defaultPrevented || document.querySelector("dialog[open]")) return;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select"))) return;
      const data = event.clipboardData;
      const file = data?.files[0] || Array.from(data?.items || []).find(item => item.kind === "file")?.getAsFile();
      if (!file) return;
      event.preventDefault();
      workspace.postMessage({ type: "xiaoxi:product-image-paste", file }, status.origin);
    };
    window.addEventListener("dragover", preventNavigation, true);
    window.addEventListener("drop", preventNavigation, true);
    window.addEventListener("paste", paste);
    return () => {
      window.removeEventListener("dragover", preventNavigation, true);
      window.removeEventListener("drop", preventNavigation, true);
      window.removeEventListener("paste", paste);
    };
  }, [status.origin]);
  useEffect(() => {
    if (!status.origin) return;
    const receive = (event: MessageEvent) => {
      const element = frame.current;
      if (!element || event.source !== element.contentWindow || event.origin !== status.origin
          || element.closest("[hidden]") || event.data?.type !== "xiaoxi:product-detail-scroll") return;
      const delta = event.data.deltaY;
      if (typeof delta === "number" && Number.isFinite(delta)) {
        element.closest(".content-card")?.scrollBy({ top: Math.max(-800, Math.min(800, delta)), behavior: "instant" });
      }
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [status.origin]);

  const applyResult = (result: ProductDetailResult) => {
    if (result.ok && result.data) {
      setStatus(result.data);
      setNotice("");
      return;
    }
    setStatus((current) => ({
      ...current,
      state: result.code === "PRODUCT_DETAIL_RUNTIME_UNAVAILABLE" ? "unavailable" : "failed",
      origin: "",
      bootstrapUrl: "",
      code: result.code || "PRODUCT_DETAIL_FAILED"
    }));
    setNotice(result.error || "产品详情图桌面连接暂时不可用，请重试。");
  };

  const run = (action: "status" | "start" | "restart" | "stop") => {
    const api = window.xiaoxiProductDetail;
    if (!api) {
      setStatus(EMPTY_STATUS);
      setNotice("当前版本未连接产品详情图桌面服务。");
      return;
    }
    setBusy(true);
    setNotice("");
    void api[action]()
      .then(applyResult)
      .catch(() => {
        setStatus((current) => ({
          ...current,
          state: "failed",
          origin: "",
          bootstrapUrl: "",
          code: "PRODUCT_DETAIL_FAILED"
        }));
        setNotice("产品详情图桌面连接暂时不可用，请重试。");
      })
      .finally(() => {
        setBusy(false);
        setLoadingStatus(false);
      });
  };

  useEffect(() => {
    let active = true;
    const api = window.xiaoxiProductDetail;
    if (!api) {
      setLoadingStatus(false);
      setNotice("当前版本未连接产品详情图桌面服务。");
      return undefined;
    }
    void api.start()
      .then((result) => {
        if (active) applyResult(result);
      })
      .catch(() => {
        if (active) setNotice("读取产品详情图服务状态失败，请重试。");
      })
      .finally(() => {
        if (active) setLoadingStatus(false);
      });
    void api.downloadSettings?.().then((result) => {
      if (active && result?.ok && result.data) setExportSettings(result.data);
    }).catch(() => {});
    const unsubscribe = api.onUpdate((nextStatus) => {
      if (active) {
        setStatus(nextStatus);
        setNotice("");
      }
    });
    const unsubscribeDownload = api.onDownloadUpdate((update) => {
      if (!active) return;
      // The workbench turns its own button into 已下载 or 下载失败 from what really happened on disk.
      if (frame.current) frame.current.contentWindow?.postMessage({ type: "xiaoxi-download", state: update.state, filename: update.filename }, new URL(frame.current.src).origin);
      const place = update.location || "桌面";
      if (update.state === "started") {
        setNotice(`正在保存到「${place}」：${update.filename}`);
      } else if (update.state === "completed") {
        const text = update.extracted
          ? `已解压 ${update.extracted} 张图片到「${place}」`
          : `已保存到「${place}」（文件：${update.filename}）`;
        setNotice(text);
        setSaved({ notice: text, filename: update.filename });
      } else {
        setNotice(`下载失败，请重试：${update.filename}`);
      }
    });
    return () => {
      active = false;
      unsubscribe();
      unsubscribeDownload();
    };
  }, []);

  const displayState = loadingStatus ? "starting" : status.state;
  const copy = STATE_COPY[displayState];
  const canShowWorkspace = status.state === "ready" && Boolean(status.bootstrapUrl);
  const diagnosticText = [
    "产品详情图启动诊断", `状态：${status.state}`, `故障码：${status.code || "无"}`,
    `阶段：${status.diagnostics?.phase || "未知"}`, `组件版本：${status.version || "未就绪"}`,
    ...(status.diagnostics ? [
      `耗时：${status.diagnostics.elapsedMs}ms`, `退出码：${status.diagnostics.exitCode ?? "未知"}`,
      `信号：${status.diagnostics.signal || "无"}`, `异常类型：${status.diagnostics.stderrType || "无"}`
    ] : [])
  ].join("\n");
  const copyDiagnostics = async () => {
    try {
      await navigator.clipboard.writeText(diagnosticText);
      setNotice("已复制故障信息，可发送给技术人员。");
    } catch {
      setNotice("无法自动复制，请选中下方故障信息手动复制。");
    }
  };

  return (
    <section ref={page} className={`page product-detail-page${canShowWorkspace ? " has-workspace" : ""}`}>
      <div className="product-detail-intro">
      <header className="product-detail-guide">
        <button type="button" className="product-detail-persona" onClick={onPersonalize} aria-label="设置产品详情图伙伴的形象与名字"><WorkClip role="operations" appearanceId={appearance.id} still={portraitAsset(appearance)} /></button>
        <div className="product-detail-guide-copy">
          <h1>产品详情图</h1>
          <p className="product-detail-promise">把产品卖点讲清楚，详情图、参数图一起准备。</p>
          <div className="product-detail-guide-actions">
            <button type="button" className="secondary-button" onClick={() => setShowExample(true)}><PlayCircle size={18} />查看生成示例</button>
            {!loadingStatus && ["failed", "unavailable", "stopped"].includes(status.state) && <button type="button" className="primary-button" onClick={() => run(status.state === "failed" ? "restart" : "start")} disabled={busy}><RefreshCw size={16} />重试</button>}
          </div>
        </div>
        <button type="button" className="product-detail-personalize" onClick={onPersonalize}><Settings2 size={16} />形象与名字</button>
      </header>

      <ProductDetailExamples requested={showExample} onOpened={() => setShowExample(false)} />
      </div>

      {!canShowWorkspace && <div className={`product-detail-state is-${displayState}`} aria-live="polite">
        <div className="product-detail-state-icon">
          {displayState === "starting"
            ? <LoaderCircle className="product-detail-spinner" size={22} />
            : displayState === "ready"
              ? <CircleCheck size={22} />
              : <CircleAlert size={22} />}
        </div>
        <div>
          <strong>{copy.title}</strong>
          <p>{displayState === "failed" ? FAILURE_COPY[status.code] || copy.description
            : displayState === "starting" && status.diagnostics?.phase === "browser_check" ? BROWSER_CHECK_COPY
              : copy.description}</p>

          {(displayState === "failed" || displayState === "unavailable") && <details className="product-detail-diagnostics">
            <summary>故障信息</summary>
            <pre>{diagnosticText}</pre>
            <button className="secondary-button" type="button" onClick={() => void copyDiagnostics()}>
              <Copy size={15} />复制故障信息
            </button>
          </details>}
        </div>
      </div>}

      {exportSettings && (
        <div className="product-detail-export-bar" aria-label="详情图保存位置设置">
          <div className="product-detail-export-path">
            <strong>保存位置：</strong>
            <span>{exportSettings.displayLocation || "此电脑 → 图片 → 小玺产品详情图"}</span>
            <small>（按产品标题自动建子文件夹）</small>
          </div>
          <div className="product-detail-export-actions">
            <button type="button" className="secondary-button" onClick={() => void chooseExportDir()}>更改文件夹</button>
            <button type="button" className="secondary-button" onClick={() => void openFolder("")}>打开保存文件夹</button>
            <label className="product-detail-export-toggle">
              <input
                type="checkbox"
                checked={exportSettings.autoOpenFolder}
                onChange={(event) => void toggleAutoOpen(event.target.checked)}
              />
              下载后自动打开文件夹
            </label>
          </div>
        </div>
      )}

      {notice && <div className="touch-notice" role="alert">{notice}{saved && saved.notice === notice && <button type="button" className="text-button" onClick={() => void openFolder(saved.filename)}>立即打开文件夹</button>}</div>}

      {canShowWorkspace && (
        <div className="product-detail-workspace">
          <iframe
            ref={frame}
            key={status.bootstrapUrl}
            title="产品详情图工作台"
            src={status.bootstrapUrl}
            sandbox="allow-forms allow-scripts allow-same-origin allow-downloads"
            referrerPolicy="no-referrer"
          />
        </div>
      )}
    </section>
  );
}
