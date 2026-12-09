import React from "react";

let installed = false;
const sentRecently = new Map<string, number>();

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

function emitRendererError(kind: string, code: string, component?: string) {
  const sig = `${kind}:${code}:${component || ""}`;
  const now = Date.now();
  const prev = sentRecently.get(sig) || 0;
  if (prev && now - prev < 10_000) return;
  sentRecently.set(sig, now);
  if (sentRecently.size > 50) sentRecently.delete(sentRecently.keys().next().value!);
  try {
    window.xiaoxiDiagnostics?.reportRendererError?.({
      kind,
      code,
      ...(component ? { component } : {})
    });
  } catch {
    // Telemetry must never crash or throw inside the error handler.
  }
}

export function installGlobalRendererErrorTelemetry() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("error", (event) => {
    const code = classifyErrorCode(event.error, "window_error");
    emitRendererError("window_error", code);
  });
  window.addEventListener("unhandledrejection", (event) => {
    const code = classifyErrorCode(event.reason, "unhandled_rejection");
    emitRendererError("unhandled_rejection", code);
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
    emitRendererError("react_error_boundary", classifyErrorCode(error, "react_render_error"), component);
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
