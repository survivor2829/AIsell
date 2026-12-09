import type { ReactNode } from "react";

export type OutcomeKpiTone = "default" | "ok" | "warn" | "danger";

export interface OutcomeKpiItem {
  label: string;
  value: ReactNode;
  tone?: OutcomeKpiTone;
}

export function OutcomeKpiStrip({
  ariaLabel,
  items,
  className = ""
}: {
  ariaLabel: string;
  items: OutcomeKpiItem[];
  className?: string;
}) {
  const toneClass = (tone?: OutcomeKpiTone) =>
    tone === "ok" ? "is-ok" : tone === "warn" ? "is-warn" : tone === "danger" ? "is-danger" : "";
  return (
    <div className={className ? `wechat-outcome-strip ${className}` : "wechat-outcome-strip"} aria-label={ariaLabel}>
      {items.map((item) => (
        <div className="wechat-outcome-tile" key={item.label}>
          <span>{item.label}</span>
          <strong className={toneClass(item.tone)}>{item.value}</strong>
        </div>
      ))}
    </div>
  );
}

export function ModuleTechDetails({
  summary,
  needsAttention = false,
  open,
  className = "wechat-tech-details",
  children
}: {
  summary: string;
  needsAttention?: boolean;
  open?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <details className={className} open={open}>
      <summary>
        {summary}
        {needsAttention ? "（需要留意）" : ""}
      </summary>
      {children}
    </details>
  );
}

export function ModuleFailureBanner({
  title,
  titleId,
  message,
  badge,
  role = "alert",
  className = "workflow-alert"
}: {
  title?: ReactNode;
  titleId?: string;
  message: ReactNode;
  badge?: ReactNode;
  role?: "alert" | "status";
  className?: string;
}) {
  if (title !== undefined) {
    return (
      <section className={className} role={role} aria-labelledby={titleId}>
        <div>
          <strong id={titleId}>{title}</strong>
          <p>{message}</p>
        </div>
        {badge}
      </section>
    );
  }
  return (
    <div className={className} role={role}>
      {message}
    </div>
  );
}
