import { useEffect, useState } from "preact/hooks";
import type { StudioSession, StudioState } from "./session.js";

/** The session's state, redrawn on every change. */
export function useStudio(session: StudioSession): StudioState {
  const [state, setState] = useState(session.state);
  useEffect(() => {
    setState(session.state);
    return session.subscribe(setState);
  }, [session]);
  return state;
}

/** The time, refreshed often enough for countdowns. */
export function useNow(everyMs = 500): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

/** True for `ms` after `copy()` is called, for a "Copied" flash. */
export function useCopied(ms = 1600): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), ms);
    return () => clearTimeout(t);
  }, [copied, ms]);
  return [
    copied,
    (text: string) => {
      void navigator.clipboard?.writeText(text).then(
        () => setCopied(true),
        () => undefined,
      );
    },
  ];
}
