import { useEffect, useRef, useState } from "react";
import { AGENT_ROLE_IDENTITIES, characterAsset, type AgentRoleKey } from "./role-appearance";
import { lowPowerDevice, useWindowActive } from "./power-saving";

// The employee who does this page's work, in the top bar (user 2026-12-01: 活人感 on every page). Her face shows her
// silent work clip once when the page opens; pointing at her shows the whole clip. The work clips keep their lips
// closed, so nothing seems said without a sound. Still on a low-power computer or when the window is not in use.
export function PageMate({ role, name, page }: { role: AgentRoleKey; name: string; page: string }) {
  const active = useWindowActive();
  const live = active && !lowPowerDevice;
  const [playing, setPlaying] = useState(false);
  const [open, setOpen] = useState(false);
  const opened = useRef("");
  // Once per page visit, after the page has drawn.
  useEffect(() => {
    if (!live || opened.current === page) return;
    // Counted when she starts, so a mount that is dropped and made again (React's checks) still plays.
    const timer = window.setTimeout(() => { opened.current = page; setPlaying(true); }, 600);
    return () => window.clearTimeout(timer);
  }, [page, live]);
  useEffect(() => { if (!live) { setPlaying(false); setOpen(false); } }, [live]);
  const still = characterAsset(`login/${role}.webp`), clip = characterAsset(`home/${role}-work.webm`);
  const job = AGENT_ROLE_IDENTITIES[role].responsibility;
  return <span className="page-mate" onMouseEnter={() => live && setOpen(true)} onMouseLeave={() => setOpen(false)}>
    <span className="page-mate-face" aria-hidden="true">
      {playing && !open ? <video key={`${role}-${page}`} src={clip} poster={still} autoPlay muted playsInline onEnded={() => setPlaying(false)} onError={() => setPlaying(false)} />
        : <img src={still} alt="" />}
    </span>
    {open && <span className="page-mate-card" role="status">
      <span className="page-mate-stage"><video src={clip} poster={still} autoPlay muted playsInline /></span>
      <b>{name}</b><small>{job} · 正在帮你干活</small>
    </span>}
  </span>;
}
