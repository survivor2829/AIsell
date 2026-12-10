import React from "react";

let installed = false;
let activeViewId = "";
const sentRecently = new Map<string, number>();

type RendererErrorPayload = {
  kind: string;
  code: string;
  component?: string;
  route?: string;
  frames?: string[];
};

const SECRET_TOKEN_RE = /(?:sk-|ak-|ltai)/i;
const STACK_FRAME_RE = /([^\s()@"'`<>?#/\\]+\.(?:[cm]?[jt]sx?|mjs|html))(?:\?[^:\s)]*)?:(\d{1,7})(?::(\d{1,7}))?/i;

export function setRendererActiveView(view: string) {
  activeViewId = toSafeToken(view, "", 64);
}

function toSafeToken(value: unknown, fallback: string, maxLen = 64): string {
  const cleaned = String(value || "")
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, maxLen);
  return /^[a-z0-9][a-z0-9_.:-]*$/.test(cleaned) ? cleaned : fallback;
}

function classifyErrorCode(error: unknown, fallback: string): string {
  if (error && typeof error === "object") {
    const rec = error as { code?: unknown; name?: unknown; message?: unknown };
    if (typeof rec.code === "string" && /^[a-z0-9_.:-]{2,64}$/i.test(rec.code.trim())) {
      return toSafeToken(rec.code, fallback);
    }
    if (typeof rec.message === "string" && /Loading chunk|Failed to fetch dynamically imported module/i.test(rec.message)) {
      return "chunk_load_error";
    }
    if (typeof rec.name === "string" && rec.name.trim()) {
      return toSafeToken(rec.name, fallback);
    }
  }
  return fallback;
}

function scrubStackFrame(rawLine: unknown): string {
  const line = String(rawLine || "").trim();
  if (!line || SECRET_TOKEN_RE.test(line)) return "";
  const match = STACK_FRAME_RE.exec(line);
  if (!match) return "";
  const file = match[1].replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64);
  if (!file || !/^[A-Za-z0-9]/.test(file) || SECRET_TOKEN_RE.test(file)) return "";
  return match[3] ? `${file}:${match[2]}:${match[3]}` : `${file}:${match[2]}`;
}

export function extractSafeStackFrames(
  error: unknown,
  limit = 3,
  fallback?: { filename?: unknown; lineno?: unknown; colno?: unknown }
): string[] {
  const frames: string[] = [];
  const push = (frame: string) => {
    if (frame && frames.length < limit && !frames.includes(frame)) {
      frames.push(frame);
    }
  };
  if (error && typeof error === "object" && typeof (error as { stack?: unknown }).stack === "string") {
    for (const line of (error as { stack: string }).stack.split(/\r?\n/)) {
      push(scrubStackFrame(line));
      if (frames.length >= limit) break;
    }
  }
  if (!frames.length && fallback?.filename && Number(fallback.lineno) > 0) {
    const synthetic = `${String(fallback.filename)}:${Number(fallback.lineno)}${Number(fallback.colno) > 0 ? `:${Number(fallback.colno)}` : ""}`;
    push(scrubStackFrame(synthetic));
  }
  return frames;
}

export function detectCurrentRoute(): string {
  if (activeViewId) return activeViewId;
  if (typeof window === "undefined") return "";
  try {
    const floating = new URLSearchParams(window.location?.search || "").get("floating");
    if (floating) return toSafeToken(`floating_${floating}`, "floating", 64);
    const hash = String(window.location?.hash || "").replace(/^#+\/?/, "").split("?")[0];
    if (hash) {
      const token = toSafeToken(hash.replace(/\//g, "_"), "", 64);
      if (token) return token;
    }
    if (typeof document !== "undefined") {
      const node = document.querySelector?.("[data-active-view], [data-route], [data-page]");
      const attr = node?.getAttribute("data-active-view")
        || node?.getAttribute("data-route")
        || node?.getAttribute("data-page");
      if (attr) {
        const token = toSafeToken(attr, "", 64);
        if (token) return token;
      }
    }
    const pathname = String(window.location?.pathname || "");
    const base = pathname.split(/[\\/]/).filter(Boolean).pop() || "";
    if (!base || /^index\.html?$/i.test(base)) return "main";
    return toSafeToken(base.replace(/\.html?$/i, ""), "main", 64);
  } catch {
    return "";
  }
}

function emitRendererError(
  kind: string,
  code: string,
  options: { component?: string; error?: unknown; fallbackFrame?: { filename?: unknown; lineno?: unknown; colno?: unknown } } = {}
) {
  const component = options.component;
  const route = detectCurrentRoute();
  const frames = extractSafeStackFrames(options.error, 3, options.fallbackFrame);
  const sig = `${kind}:${code}:${component || ""}:${route}:${frames[0] || ""}`;
  const now = Date.now();
  const prev = sentRecently.get(sig) || 0;
  if (prev && now - prev < 10_000) return;
  sentRecently.set(sig, now);
  if (sentRecently.size > 50) sentRecently.delete(sentRecently.keys().next().value!);
  try {
    const payload: RendererErrorPayload = {
      kind,
      code,
      ...(component ? { component } : {}),
      ...(route ? { route } : {}),
      ...(frames.length ? { frames } : {})
    };
    const report = window.xiaoxiDiagnostics?.reportRendererError as ((data: RendererErrorPayload) => void) | undefined;
    report?.(payload);
  } catch {
    // Telemetry must never crash or throw inside the error handler.
  }
}

export function installGlobalRendererErrorTelemetry() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("error", (event) => {
    const code = classifyErrorCode(event.error, "window_error");
    emitRendererError("window_error", code, {
      error: event.error,
      fallbackFrame: { filename: event.filename, lineno: event.lineno, colno: event.colno }
    });
  });
  window.addEventListener("unhandledrejection", (event) => {
    const code = classifyErrorCode(event.reason, "unhandled_rejection");
    emitRendererError("unhandled_rejection", code, { error: event.reason });
  });
}

type Props = { children: React.ReactNode };
type State = { hasError: boolean; code: string };

export class RendererErrorBoundary extends React.Component<Props, State> {
  state: State = { hasError: false, code: "" };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, code: classifyErrorCode(error, "react_render_error") };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    const match = /in\s+([A-Z][A-Za-z0-9_]{1,40})/.exec(String(info?.componentStack || ""));
    const component = match ? toSafeToken(match[1], "", 48) : undefined;
    emitRendererError("react_error_boundary", classifyErrorCode(error, "react_render_error"), {
      component,
      error
    });
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div
        role="alert"
        style={{
          minHeight: "100vh",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: "12px",
          padding: "24px",
          textAlign: "center",
          background: "#f8fafc",
          color: "#0f172a"
        }}
      >
        <h2 style={{ margin: 0, fontSize: "18px", fontWeight: 600 }}>页面遇到了一点异常，工作数据都已保留</h2>
        <p style={{ margin: 0, fontSize: "13px", color: "#475569" }}>
          异常已自动记录（{this.state.code || "react_render_error"}），点击下方按钮即可恢复。
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            padding: "8px 18px",
            borderRadius: "8px",
            border: "none",
            background: "#dc2626",
            color: "#ffffff",
            cursor: "pointer",
            fontSize: "14px",
            fontWeight: 500
          }}
        >
          刷新页面
        </button>
      </div>
    );
  }
}
