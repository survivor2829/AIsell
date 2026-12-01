import { useEffect, useState } from "react";
import { ExampleBanner } from "./VideoExamples";

// Someone who already uses a feature opens on the work, not on its introduction; a newcomer sees it as before (user 2026-12-01).
// The answer is remembered, so the page neither waits nor jumps the next time.
const key = (topic: string) => `used-before:${topic}`;
const remembered = (topic: string) => { try { return localStorage.getItem(key(topic)) === "1"; } catch { return false; } };
const remember = (topic: string) => { try { localStorage.setItem(key(topic), "1"); } catch { /* Only a convenience. */ } };

/** undefined while not known yet. A slow answer counts as a newcomer for this visit only. */
export function useUsedBefore(topic: string, check: () => Promise<boolean>) {
  const [used, setUsed] = useState<boolean | undefined>(() => remembered(topic) || undefined);
  useEffect(() => {
    if (used) return;
    let active = true;
    const timer = window.setTimeout(() => { if (active) setUsed((value) => value ?? false); }, 1500);
    void Promise.resolve().then(check).catch(() => false).then((answer) => {
      if (answer) remember(topic);
      if (active) setUsed((value) => value ?? answer);
    });
    return () => { active = false; window.clearTimeout(timer); };
  }, [topic]); // eslint-disable-line react-hooks/exhaustive-deps
  return used;
}

export function UsedExample({ topic, check }: { topic: Parameters<typeof ExampleBanner>[0]["topic"]; check: () => Promise<boolean> }) {
  const used = useUsedBefore(topic, check);
  return used === undefined ? null : <ExampleBanner topic={topic} folded={used} />;
}
