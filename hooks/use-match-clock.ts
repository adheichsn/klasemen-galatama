"use client";
import type { ArenaEvent } from "@/lib/arena-types";
import { secondsLeft } from "@/lib/arena-utils";
import { useEffect, useRef, useState } from "react";
import {
  clockFromAnchor,
  makeClockAnchor,
  type ClockAnchor,
} from "@/lib/realtime-policy";

export function useMatchClock(id: string, enabled = true) {
  const [now, setNow] = useState<number | null>(null);
  const [synced, setSynced] = useState(false);
  const anchorRef = useRef<ClockAnchor | null>(null);

  useEffect(() => {
    if (!enabled) return;
    setSynced(false);
    let active = true;
    let syncSequence = 0;
    let pending: AbortController | null = null;
    const initialMono = performance.now();
    anchorRef.current = { serverAtMs: Date.now(), observedMonoMs: initialMono };
    const tick = () => {
      if (!active || !anchorRef.current) return;
      setNow(clockFromAnchor(anchorRef.current, performance.now()));
    };
    tick();

    async function syncClock() {
      if (document.visibilityState !== "visible" || pending) return;
      const seq = ++syncSequence;
      const controller = new AbortController();
      pending = controller;
      const timeout = window.setTimeout(() => controller.abort(), 8000);
      const sent = performance.now();
      try {
        const response = await fetch("/api/public/time", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("Time service unavailable");
        const payload: unknown = await response.json();
        const received = performance.now();
        const serverTime = (payload as { serverTime?: unknown })?.serverTime;
        if (typeof serverTime !== "number") throw new Error("Invalid clock");
        const anchor = makeClockAnchor(serverTime, sent, received);
        if (!active || seq !== syncSequence || !anchor) return;
        anchorRef.current = anchor;
        setSynced(true);
        tick();
      } catch {
        // Continue estimating from the last monotonic anchor while offline.
        if (active && seq === syncSequence) setSynced(false);
      } finally {
        window.clearTimeout(timeout);
        if (pending === controller) pending = null;
      }
    }

    void syncClock();
    const ticker = window.setInterval(tick, 1000);
    const resync = window.setInterval(() => void syncClock(), 30_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        tick();
        void syncClock();
      }
    };
    const onOffline = () => setSynced(false);
    window.addEventListener("online", onVisible);
    window.addEventListener("offline", onOffline);
    window.addEventListener("pageshow", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      syncSequence++;
      if (pending) pending.abort();
      window.clearInterval(ticker);
      window.clearInterval(resync);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("pageshow", onVisible);
    };
  }, [id, enabled]);

  return { now, synced };
}

export function useMatchRemaining(event: ArenaEvent) {
  const ticking = event.status === "live" && event.timer.runningSince !== null;
  const { now } = useMatchClock(event.id, ticking);
  return secondsLeft(event.timer, now ?? Date.now());
}
