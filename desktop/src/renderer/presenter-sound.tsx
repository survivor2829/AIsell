import { useEffect, useState } from "react";
import { Volume2, VolumeX } from "lucide-react";
import type { AgentRoleKey } from "./role-appearance";

// What each AI employee says out loud (user 2026-12-01: 嘴动就要有声音). The clips' lips follow these exact words,
// read by a voice designed for each one, so the caption shown beside her is word for word what she says.
export const SPOKEN_GREETING: Record<AgentRoleKey, string> = {
  production: "你好，我是小影。素材交给我，视频我来做！",
  agent: "你好，我是小微。客户的消息，我帮你回复。",
  business: "你好，我是小睿。想买的客户，我帮你找出来。",
  operations: "你好，我是小绘。产品详情图，交给我来排。",
  materials: "你好，我是小禾。现场素材，我帮你管好。",
  tutorials: "你好，我是小丽。几个平台，我帮你一起发。"
};
export const SPOKEN_CHEER = "这周干得不错，继续加油！";

// One switch for every speaking clip, remembered on this computer. On unless the customer turned it off:
// a voice is what makes them feel there, and an office that needs quiet turns it off once.
const KEY = "presenter-sound";
const listeners = new Set<(on: boolean) => void>();
const read = () => { try { return localStorage.getItem(KEY) !== "off"; } catch { return true; } };
export function usePresenterSound(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(read);
  useEffect(() => { listeners.add(setOn); return () => { listeners.delete(setOn); }; }, []);
  const set = (value: boolean) => {
    try { localStorage.setItem(KEY, value ? "on" : "off"); } catch { /* Only a convenience. */ }
    listeners.forEach((listener) => listener(value));
  };
  return [on, set];
}

export function SoundToggle({ className = "" }: { className?: string }) {
  const [on, set] = usePresenterSound();
  const label = on ? "关掉员工说话的声音" : "打开员工说话的声音";
  return <button type="button" className={`presenter-sound ${className}`} aria-pressed={on} aria-label={label} title={label} onClick={() => set(!on)}>
    {on ? <Volume2 size={18} aria-hidden="true" /> : <VolumeX size={18} aria-hidden="true" />}
  </button>;
}

// A speaking clip plays on its own once per launch in each place (sign-in, home); after that only when asked for.
const spoke = new Set<string>();
export const mayGreetOnItsOwn = (place: "login" | "home") => !spoke.has(place);
export const greetedOnItsOwn = (place: "login" | "home") => { spoke.add(place); };
