"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Radio, RefreshCw, WifiOff } from "lucide-react";
import {
  FALLBACK_POLL_MS,
  reconnectDelay,
  revisionChanged,
  usablePublicVersion,
} from "@/lib/realtime-policy";

/**
 * Serverless LISTEN is only a best-effort hint. The public revision endpoint is
 * the durable fallback: a small SELECT instead of an entire RSC page refresh.
 * Even when a second browser is in the background or SSE is disconnected, the
 * next permitted poll/visibility recovery checks for committed database changes.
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
  const [pollHealthy, setPollHealthy] = useState(true);

  useEffect(() => {
    let alive = true;
    let suspended = false;
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let inFlight: AbortController | null = null;
    let retries = 0;
    let lastRefresh = 0;
    let knownRevision: string | null = null;
    let hiddenEventNotified = false;
    const visible = () => document.visibilityState === "visible";
    const monitoring = () => alive && !suspended && (!!eventId || visible());

    const refresh = () => {
      refreshTimer = null;
      if (!monitoring()) return;
      lastRefresh = Date.now();
      router.refresh();
    };
    const queueRefresh = (delayMs = 0) => {
      if (!monitoring()) return;
      // Coalesce simultaneous SSE / polling / recovery hints.
      const wait = Math.max(delayMs, 1000 - (Date.now() - lastRefresh));
      if (wait <= 0) {
        if (refreshTimer) clearTimeout(refreshTimer);
        refresh();
      } else if (!refreshTimer) {
        refreshTimer = setTimeout(refresh, wait);
      }
    };

    async function checkRevision(forceRefresh = false) {
      if (!monitoring()) return;
      if (!eventId) {
        // Error pages without an event ID have no inexpensive revision scope.
        queueRefresh(0);
        return;
      }
      if (inFlight) return;
      const controller = new AbortController();
      inFlight = controller;
      const timeout = setTimeout(() => controller.abort(), 7000);
      try {
        const response = await fetch(
          `/api/public/revision?eventId=${encodeURIComponent(eventId)}`,
          { cache: "no-store", signal: controller.signal },
        );
        if (!alive || suspended || controller.signal.aborted) return;
        if (response.status === 404) {
          // A formerly public event was unpublished or moved to Trash.
          if (!hiddenEventNotified) {
            hiddenEventNotified = true;
            queueRefresh(0);
          }
          return;
        }
        if (!response.ok) {
          setPollHealthy(false);
          return;
        }
        const payload: unknown = await response.json();
        const revision = (payload as { version?: unknown })?.version;
        if (!usablePublicVersion(revision)) {
          setPollHealthy(false);
          return;
        }
        setPollHealthy(true);
        hiddenEventNotified = false;
        // On first load, refresh once to close the SSR -> subscription gap.
        const changed = revisionChanged(knownRevision, revision);
        knownRevision = revision;
        if (changed || forceRefresh) queueRefresh(0);
      } catch {
        if (alive && !suspended && !controller.signal.aborted)
          setPollHealthy(false);
      } finally {
        clearTimeout(timeout);
        if (inFlight === controller) inFlight = null;
      }
    }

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
        // The broker may have missed events during startup: verify revision.
        void checkRevision();
      });
      next.addEventListener("update", () => {
        if (source !== next) return;
        // Identity notifications may arrive without a tournament JSON revision.
        void checkRevision(true);
      });
      next.addEventListener("degraded", () => {
        if (alive && source === next) setConnected(false);
        // Keep the stream: the database broker may reconnect in-place.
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
      next.onerror = retry;
    };

    const recover = () => {
      if (!monitoring()) return;
      clearRetry();
      void checkRevision();
      connect();
    };
    const onVisibilityChange = () => {
      if (visible()) recover();
    };
    const onPageHide = () => {
      suspended = true;
      closeSource();
      clearRetry();
      if (inFlight) inFlight.abort();
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = null;
      setConnected(false);
    };
    const onPageShow = () => {
      suspended = false;
      recover();
    };
    const onOffline = () => {
      setConnected(false);
      setPollHealthy(false);
      closeSource();
    };
    const poll = window.setInterval(
      () => void checkRevision(),
      Math.max(5000, intervalMs),
    );
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", recover);
    window.addEventListener("offline", onOffline);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("pagehide", onPageHide);
    void checkRevision();
    connect();
    return () => {
      alive = false;
      closeSource();
      clearRetry();
      if (inFlight) inFlight.abort();
      if (refreshTimer) clearTimeout(refreshTimer);
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", recover);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [eventId, intervalMs, router, streamingEnabled]);

  return (
    <span
      role="status"
      className={`inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[10px] font-extrabold ${dark ? "bg-white/10 text-blue-100" : "bg-blue-50 text-blue-700"}`}
    >
      {streamingEnabled && connected ? (
        <Radio size={13} className="text-emerald-400" />
      ) : pollHealthy ? (
        <RefreshCw size={13} className="text-blue-500" />
      ) : (
        <WifiOff size={13} className="opacity-70" />
      )}
      {streamingEnabled && connected
        ? "Live tersambung | sinkron otomatis"
        : pollHealthy
          ? `Sinkron otomatis | cek ${Math.round(Math.max(5000, intervalMs) / 1000)} detik`
          : "Koneksi terputus | mencoba kembali"}
    </span>
  );
}

export function PublicEventUnavailable() {
  return (
    <main className="mx-auto max-w-lg space-y-3 p-6">
      <h1 className="text-lg font-bold">
        Data pertandingan sementara tidak tersedia
      </h1>
      <p>Halaman ini akan mencoba terhubung kembali secara otomatis.</p>
      <PublicAutoRefresh streamingEnabled={false} />
    </main>
  );
}
