import { useEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import "./feedback-quick.css";

export type NicknameState = { value: string; pending: boolean; error: string; prompt: boolean };

// 给这台电脑起个名字 (user 2026-11-29): one name per computer, shown in 大家的声音; the developer finds this
// computer's feedback and failures by it. Asked once after install or update until set; editable in 吐槽中心.
// With `required` (user 2026-12-02: no name, no way into 吐槽) it cannot be closed or put off: only a saved name ends it.
// `onLeave` lets a required one be left without a name (the way in stays shut); `inline` sits in the page instead of
// over the whole window, so the menu still works.
export function NicknameDialog({ current, first, required, inline, onLeave, onClose }: { current: NicknameState | undefined; first?: boolean; required?: boolean; inline?: boolean; onLeave?: () => void; onClose: () => void }) {
  const [value, setValue] = useState(current?.value || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(current?.error || "");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  const later = () => { if (required) { onLeave?.(); return; } if (first) void window.xiaoxiFeedback?.dismissNicknamePrompt(); onClose(); };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !busy) later(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  async function save() {
    if (!window.xiaoxiFeedback || busy) return;
    setBusy(true); setError("");
    try {
      const result = await window.xiaoxiFeedback.setNickname(value);
      if (!result.ok) throw new Error(result.error || "暂时保存不了，请稍后再试。");
      onClose();
    } catch (reason) { setError(String((reason as Error)?.message || reason)); input.current?.focus(); }
    finally { setBusy(false); }
  }
  const length = Array.from(value.trim()).length;
  return <div className={inline ? "nick-gate" : "fbq-backdrop"} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) later(); }}>
    <form className="fbq nick" role="dialog" aria-modal={inline ? undefined : true} aria-labelledby="nick-title" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <header><h2 id="nick-title">{first || required ? "给这台电脑起个名字" : "修改昵称"}</h2>
        {(!required || onLeave) && <button type="button" className="fbq-close" aria-label="关闭" disabled={busy} onClick={later}><X size={20} /></button>}</header>
      <input ref={input} className="nick-input" value={value} maxLength={24} disabled={busy} placeholder="例如：深圳王总" aria-describedby="nick-hint"
        aria-invalid={Boolean(error)} onChange={(event) => { setValue(event.target.value); setError(""); }} />
      <p id="nick-hint" className={error ? "fbq-error" : "nick-hint"} role={error ? "alert" : undefined}>{error || (required ? "起好名字才能吐槽，我们靠它找到你的反馈" : "会显示在「大家的声音」")}</p>
      <div className="fbq-actions">
        {first && !required && <button type="button" className="secondary-button" disabled={busy} onClick={later}>以后再说</button>}
        <button type="submit" className="primary-button" disabled={busy || length < 2}>{busy ? "正在保存…" : "保存"}</button>
      </div>
    </form>
  </div>;
}

// Mounted once in the app: opens the dialog by itself while this computer has no name and has not
// been asked in this version.
export function NicknamePrompt() {
  const gated = useGateOpen();
  const [nickname, setNickname] = useState<NicknameState>();
  // Once shown, the dialog stays until it closes itself: saving updates the state mid-request.
  const [open, setOpen] = useState<"no" | "yes" | "done">("no");
  useEffect(() => { if (nickname?.prompt) setOpen((value) => value === "no" ? "yes" : value); }, [nickname?.prompt]);
  useEffect(() => {
    const api = window.xiaoxiFeedback;
    if (!api) return;
    void api.status().then((result) => { if (result.ok && result.data) setNickname(result.data.nickname); }).catch(() => {});
    return api.onUpdate((state) => setNickname(state.nickname));
  }, []);
  // A 吐槽 page asking for the name itself takes over; a name set anywhere ends this question too.
  useEffect(() => { if (nickname?.value?.trim()) setOpen((value) => value === "yes" ? "done" : value); }, [nickname?.value]);
  if (open !== "yes" || gated) return null;
  return <NicknameDialog current={nickname} first onClose={() => setOpen("done")} />;
}

// 吐槽 only with a name (user 2026-12-02: otherwise we cannot tell who is who). Until this computer has a name, the
// name comes first and nothing behind it can be used; once named, the children show as before. Where 吐槽 is not
// connected at all, nothing is asked.
// While a 吐槽 page asks for the name, the first-run question stays away: never two name boxes at once.
let gatesAsking = 0;
const gateListeners = new Set<() => void>();
const gateChanged = () => gateListeners.forEach((listener) => listener());
function useGateOpen() {
  const [open, setOpen] = useState(gatesAsking > 0);
  useEffect(() => { const listener = () => setOpen(gatesAsking > 0); gateListeners.add(listener); listener(); return () => { gateListeners.delete(listener); }; }, []);
  return open;
}

export function NicknameGate({ children, inline, onLeave }: { children: ReactNode; inline?: boolean; onLeave?: () => void }) {
  const [nickname, setNickname] = useState<NicknameState | null>(null);
  const [enabled, setEnabled] = useState(false);
  // Nothing shows until the name is known, so 吐槽 cannot be used for a moment without one. If 吐槽 is not connected
  // or its state cannot be read, nothing is asked (it could not be saved anyway).
  const [loaded, setLoaded] = useState(!window.xiaoxiFeedback);
  useEffect(() => {
    const api = window.xiaoxiFeedback;
    if (!api) return;
    void api.status().then((result) => { if (result.ok && result.data) { setNickname(result.data.nickname || null); setEnabled(result.data.enabled !== false); } })
      .catch(() => {}).finally(() => setLoaded(true));
    return api.onUpdate((state) => { setNickname(state.nickname || null); setEnabled(state.enabled !== false); setLoaded(true); });
  }, []);
  // A name the server turned down comes back empty: the box is asked again, never a blank page.
  const asking = loaded && enabled && nickname !== null && !nickname.value?.trim();
  useEffect(() => { if (!asking) return undefined; gatesAsking += 1; gateChanged(); return () => { gatesAsking -= 1; gateChanged(); }; }, [asking]);
  if (!loaded) return null;
  if (!asking) return <>{children}</>;
  return <NicknameDialog current={nickname} required inline={inline} onLeave={onLeave} onClose={() => {}} />;
}
