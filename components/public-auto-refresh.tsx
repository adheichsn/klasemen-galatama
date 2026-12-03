"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Radio, WifiOff } from "lucide-react";
import { FALLBACK_POLL_MS, reconnectDelay } from "@/lib/realtime-policy";

/**
 * LISTEN/NOTIFY is a low-latency hint, not the source of truth. Fresh scores are
 * always fetched through the filtered public server page. Event monitors keep
 * polling even when SSE is healthy, so missed hints / serverless restarts recover.
 */
export default function PublicAutoRefresh({
  eventId,
  intervalMs = FALLBACK_POLL_MS,
  dark = false,
  streamingEnabled = true,
}: {
  eventId?: string;
  intervalMs?: number;
  dark?: boolean;
  streamingEnabled?: boolean;
}) {
  const router = useRouter();
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    let alive = true;
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let retries = 0;
    let lastRefresh = 0;
    const visible = () => document.visibilityState === "visible";

    let suspended = false;
    // A spectator window may be covered by the admin window throughout a match.
    const monitoring = () => alive && !suspended && (!!eventId || visible());
    const refresh = () => {
      refreshTimer = null;
      if (!monitoring()) return;
      lastRefresh = Date.now();
      router.refresh();
    };
    const queueRefresh = (delayMs = 0) => {
      if (!monitoring()) return;
      const wait = Math.max(delayMs, 900 - (Date.now() - lastRefresh));
      if (wait <= 0) {
        if (refreshTimer) clearTimeout(refreshTimer);
        refresh();
      } else if (!refreshTimer) {
        refreshTimer = setTimeout(refresh, wait);
      }
    };

    const closeSource = () => {
      const previous = source;
      source = null;
      if (previous) {
        previous.onerror = null;
        previous.close();
      }
    };
    const clearRetry = () => {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
    };
    const connect = () => {
      if (
        !monitoring() ||
        !eventId ||
        !streamingEnabled ||
        typeof EventSource === "undefined" ||
        source
      )
        return;
      const next = new EventSource(
        `/api/public/stream?eventId=${encodeURIComponent(eventId)}`,
      );
      source = next;
      next.addEventListener("connected", () => {
        if (!alive || source !== next) return;
        retries = 0;
        setConnected(true);
        // Catch any updates missed between SSR and the successful subscription.
        queueRefresh(0);
      });
      next.addEventListener("update", () => {
        if (source === next) queueRefresh(0);
      });
      next.addEventListener("degraded", () => {
        if (alive && source === next) setConnected(false);
        // Keep this SSE open: the broker may reconnect without changing HTTP.
      });
      const retry = () => {
        if (!alive || source !== next) return;
        setConnected(false);
        closeSource();
        if (!monitoring() || retryTimer) return;
        const delay = reconnectDelay(retries++, Math.random());
        retryTimer = setTimeout(() => {
          retryTimer = null;
          connect();
        }, delay);
      };
      next.addEventListener("reconnect", retry);
      // Own the retry lifecycle instead of allowing EventSource to issue rapid
      // native retries on failing endpoints or short-lived serverless functions.
      next.onerror = retry;
    };

    const recover = () => {
      if (!monitoring()) return;
      clearRetry();
      queueRefresh(0);
      connect();
    };
    const onVisibilityChange = () => {
      if (visible()) recover();
    };
    const onPageHide = () => {
      suspended = true;
      closeSource();
      clearRetry();
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = null;
      setConnected(false);
    };
    const onPageShow = () => {
      suspended = false;
      recover();
    };
    const poll = window.setInterval(
      () => queueRefresh(0),
      Math.max(5000, intervalMs),
    );
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", recover);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("pagehide", onPageHide);
    connect();
    return () => {
      alive = false;
      closeSource();
      clearRetry();
      if (refreshTimer) clearTimeout(refreshTimer);
      window.clearInterval(poll);
      window.removeEventListener("online", recover);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [eventId, intervalMs, router, streamingEnabled]);

  return (
    <span
      role="status"
      className={`inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[10px] font-extrabold ${dark ? "bg-white/10 text-blue-100" : "bg-blue-50 text-blue-700"}`}
    >
      {streamingEnabled && connected ? (
        <Radio size={13} className="text-emerald-400" />
      ) : (
        <WifiOff size={13} className="opacity-70" />
      )}
      {streamingEnabled && connected
        ? "Terhubung | update otomatis"
        : `Mode cadangan | refresh ${Math.round(Math.max(5000, intervalMs) / 1000)} detik`}
    </span>
  );
}

export function PublicEventUnavailable() {
  return (
    <main className="mx-auto max-w-lg space-y-3 p-6">
      <h1 className="text-lg font-bold">Data pertandingan sementara tidak tersedia</h1>
      <p>Halaman ini akan mencoba terhubung kembali secara otomatis.</p>
      <PublicAutoRefresh streamingEnabled={false} />
    </main>
  );
}
