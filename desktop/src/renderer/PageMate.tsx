import { useEffect, useRef, useState } from "react";
import { characterAsset, type AgentRoleKey } from "./role-appearance";
import { lowPowerDevice, useWindowActive } from "./power-saving";

// The face of a role in the side menu. The role whose module is open comes alive (user 2026-12-02: the module's own
// employee should move, not a head in the top bar): she does her work once when her module opens, and again when
// pointed at. The work clips are silent with lips closed. Still on a low-power computer or while the window is not in use.
export function NavRoleAvatar({ role, portrait, surface, alive, page }: { role: AgentRoleKey; portrait: string; surface: string; alive: boolean; page: string }) {
  const active = useWindowActive();
  const live = alive && active && !lowPowerDevice;
  const [playing, setPlaying] = useState(false);
  const opened = useRef("");
  // Once each time her module is opened. Counted when it starts (React's checks mount twice).
  useEffect(() => {
    if (!alive) { opened.current = ""; setPlaying(false); return; }
    if (!live || opened.current) return;
    const timer = window.setTimeout(() => { opened.current = page; setPlaying(true); }, 300);
    return () => window.clearTimeout(timer);
  }, [alive, live, page]);
  useEffect(() => { if (!live) setPlaying(false); }, [live]);
  return <span className={`nav-role-avatar is-${role}${alive ? " is-alive" : ""}`} style={{ background: surface }} aria-hidden="true"
    onMouseEnter={() => { if (live) setPlaying(true); }}>
    {playing ? <video className="nav-role-clip" src={characterAsset(`home/${role}-work.webm`)} poster={portrait} autoPlay muted playsInline
      onEnded={() => setPlaying(false)} onError={() => setPlaying(false)} />
      : <img src={portrait} alt="" />}
  </span>;
}
