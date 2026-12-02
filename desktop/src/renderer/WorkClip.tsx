import { useRef, useState } from "react";
import { characterAsset, type AgentRoleKey } from "./role-appearance";
import { lowPowerDevice, useWindowActive } from "./power-saving";

// A module page's employee doing her own work (user 2026-12-02: the module page moves, the home page stays still).
// Silent, lips closed. She plays once when the page opens; pointing at her plays her again only once she has finished:
// sweeping the mouse back and forth must not restart her every time (user 2026-12-02: it stuttered). Her own look only,
// since the clips were made from it; any other look, a low-power computer or a missing clip shows the still picture.
export function WorkClip({ role, appearanceId, still, className = "" }: { role: AgentRoleKey; appearanceId: string; still: string; className?: string }) {
  const active = useWindowActive();
  const live = active && !lowPowerDevice;
  const [failed, setFailed] = useState(false);
  const clip = useRef<HTMLVideoElement>(null);
  if (appearanceId !== "original" || failed || lowPowerDevice) return <img className={className} src={still} alt="" />;
  const again = () => {
    const video = clip.current;
    if (!video || !live || (!video.paused && !video.ended)) return;
    video.currentTime = 0;
    void video.play().catch(() => {});
  };
  return <video ref={clip} className={`${className} work-clip`.trim()} src={characterAsset(`home/${role}-work.webm`)} poster={still}
    autoPlay={live} muted playsInline aria-hidden="true" onMouseEnter={again} onError={() => setFailed(true)} />;
}
