import { useEffect, useRef, useState } from "react";
import { AGENT_ROLE_IDENTITIES, characterAsset, type AgentRoleKey } from "./role-appearance";
import { lowPowerDevice, useWindowActive } from "./power-saving";

// The employee who does this page's work, in the top bar (user 2026-12-01: 活人感 on every page). The circle shows
// her face framed like the side menu's, on her own colour (user 2026-12-02: a moving clip cut into a small circle
// showed half a head). When the page opens her ring lights up once; pointing at her shows her at work, silent and
// lips closed. Nothing moves on a low-power computer or while the window is not in use.
export function PageMate({ role, name, page, portrait }: { role: AgentRoleKey; name: string; page: string; portrait: string }) {
  const active = useWindowActive();
  const live = active && !lowPowerDevice;
  const [hello, setHello] = useState(0);
  const [open, setOpen] = useState(false);
  const opened = useRef("");
  // Once per page visit, after the page has drawn. Counted when it starts (React's checks mount twice).
  useEffect(() => {
    if (!live || opened.current === page) return;
    const timer = window.setTimeout(() => { opened.current = page; setHello((n) => n + 1); }, 400);
    return () => window.clearTimeout(timer);
  }, [page, live]);
  useEffect(() => { if (!live) setOpen(false); }, [live]);
  const clip = characterAsset(`home/${role}-work.webm`), still = characterAsset(`login/${role}.webp`);
  return <span className="page-mate" onMouseEnter={() => live && setOpen(true)} onMouseLeave={() => setOpen(false)}>
    <span key={hello} className={`page-mate-face${hello ? " is-hello" : ""}`} aria-hidden="true"><img src={portrait} alt="" /></span>
    {open && <span className="page-mate-card" role="status">
      <span className="page-mate-stage"><video src={clip} poster={still} autoPlay muted playsInline /></span>
      <b>{name}</b><small>{AGENT_ROLE_IDENTITIES[role].responsibility} · 正在帮你干活</small>
    </span>}
  </span>;
}
