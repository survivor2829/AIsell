import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import "./feedback-quick.css";

export type NicknameState = { value: string; pending: boolean; error: string; prompt: boolean };

// 给这台电脑起个名字 (user 2026-11-29): one name per computer, shown in 大家的声音; the developer finds this
// computer's feedback and failures by it. Asked once after install or update until set; editable in 吐槽中心.
export function NicknameDialog({ current, first, onClose }: { current: NicknameState | undefined; first?: boolean; onClose: () => void }) {
  const [value, setValue] = useState(current?.value || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(current?.error || "");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  const later = () => { if (first) void window.xiaoxiFeedback?.dismissNicknamePrompt(); onClose(); };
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
  return <div className="fbq-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) later(); }}>
    <form className="fbq nick" role="dialog" aria-modal="true" aria-labelledby="nick-title" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <header><h2 id="nick-title">{first ? "给这台电脑起个名字" : "修改昵称"}</h2>
        <button type="button" className="fbq-close" aria-label="关闭" disabled={busy} onClick={later}><X size={20} /></button></header>
      <input ref={input} className="nick-input" value={value} maxLength={24} disabled={busy} placeholder="例如：深圳王总" aria-describedby="nick-hint"
        aria-invalid={Boolean(error)} onChange={(event) => { setValue(event.target.value); setError(""); }} />
      <p id="nick-hint" className={error ? "fbq-error" : "nick-hint"} role={error ? "alert" : undefined}>{error || "会显示在「大家的声音」"}</p>
      <div className="fbq-actions">
        {first && <button type="button" className="secondary-button" disabled={busy} onClick={later}>以后再说</button>}
        <button type="submit" className="primary-button" disabled={busy || length < 2}>{busy ? "正在保存…" : "保存"}</button>
      </div>
    </form>
  </div>;
}

// Mounted once in the app: opens the dialog by itself while this computer has no name and has not
// been asked in this version.
export function NicknamePrompt() {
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
  if (open !== "yes") return null;
  return <NicknameDialog current={nickname} first onClose={() => setOpen("done")} />;
}
