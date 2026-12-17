"use client";
import { useEffect, useRef, useState } from "react";
import type {
  ArenaData,
  ArenaEvent,
  EventMode,
  TieBreaker,
  FishRule,
  BonusRule,
  WrittenRule,
  FaqItem,
  Participant,
  Squad,
  ScoreEntry,
} from "@/lib/arena-types";
import { initialArena, newEvent, newId } from "@/lib/arena-data";
import type { EventLifecycleAction } from "@/lib/event-lifecycle";
import { validBannerUrl } from "@/lib/banner";
import {
  ARENA_STORAGE_KEY,
  LEGACY_STORAGE_KEY,
  validArena,
  migrateLegacy,
} from "@/lib/arena-storage";
import { isReversed, secondsLeft, validPoints } from "@/lib/arena-utils";
import { ADMIN_POLL_MS, usableRevision } from "@/lib/realtime-policy";
import {
  addRosterMember,
  addRosterSquad,
  planCsvImport,
  rosterEditable,
  squadLimit,
  playerKey,
  squadKey,
} from "@/lib/roster-management";
import { resetDraftClock } from "@/lib/match-operations";
import type { LiveCommand } from "@/lib/live-command";
import {
  canAssignSquad,
  completeDuoRoster,
  canSwitchMode,
  calculateCatch,
} from "@/lib/arena-rules";

import type { DashboardSummaries } from "@/lib/admin-dashboard";

export function useArena() {
  const [data, setData] = useState<ArenaData>(initialArena);
  const [ready, setReady] = useState(false);
  const [migrated, setMigrated] = useState(false);
  const [revision, setRevision] = useState(0);
  const [summaries, setSummaries] = useState<DashboardSummaries>({});
  const compact = Object.keys(summaries).length > 0;
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [eventBusy, setEventBusy] = useState(false);
  const [connectionError, setConnectionError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [staleRevision, setStaleRevision] = useState<number | null>(null);
  const hydrated = useRef(false);
  const skipDirtyEffect = useRef(false);
  const dataRef = useRef(data);
  const persistedEntryIds = useRef(new Set<string>());
  // Stable monitor state: updated on each render without recreating the poll
  // interval whenever a user types inside the builder.
  const monitorRef = useRef({
    data,
    revision,
    dirty,
    saving,
    eventBusy,
    compact,
  });
  monitorRef.current = { data, revision, dirty, saving, eventBusy, compact };
  useEffect(() => {
    dataRef.current = data;
  }, [data]);
  useEffect(() => {
    let cancelled = false;
    async function loadServer() {
      try {
        const response = await fetch("/api/admin/state?view=dashboard", {
          cache: "no-store",
          credentials: "same-origin",
        });
        if (!response.ok)
          throw new Error(
            response.status === 401
              ? "Sesi panitia habis. Login ulang."
              : "Tidak bisa terhubung ke database. Pastikan DATABASE_URL dan db/schema.sql sudah disiapkan.",
          );
        const snapshot: {
          data: unknown;
          revision: number;
          summaries: DashboardSummaries;
        } = await response.json();
        if (
          !validArena(snapshot.data) ||
          !snapshot.data.events.length ||
          !Number.isSafeInteger(snapshot.revision)
        )
          throw new Error("Data dari server tidak valid.");
        if (cancelled) return;
        setSummaries(snapshot.summaries);
        setData(snapshot.data);
        persistedEntryIds.current = new Set(
          snapshot.data.events.flatMap((ev) =>
            ev.entries.map((entry) => entry.id),
          ),
        );
        setRevision(snapshot.revision);
        setReady(true);
      } catch (error) {
        if (!cancelled)
          setConnectionError(
            error instanceof Error
              ? error.message
              : "Gagal memuat data server.",
          );
      }
    }
    void loadServer();
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    if (!ready) return;
    if (!hydrated.current) {
      hydrated.current = true;
      return;
    }
    if (skipDirtyEffect.current) {
      skipDirtyEffect.current = false;
      return;
    }
    setDirty(true);
  }, [ready, data]);
  const confirmedExit = useRef(false);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (confirmedExit.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const save = async () => {
    if (
      compact ||
      !ready ||
      saving ||
      eventBusy ||
      !dirty ||
      staleRevision !== null
    )
      return false;
    const snapshot = dataRef.current;
    setSaving(true);
    setSaveError("");
    try {
      const response = await fetch("/api/admin/state", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revision, data: snapshot }),
      });
      const result = await response.json();
      if (!response.ok)
        throw new Error(result.error || "Gagal menyimpan data.");
      setRevision(result.revision);
      setStaleRevision(null);
      if (dataRef.current === snapshot && validArena(result.data)) {
        // Use canonical server timestamps (not the browser clock) after Save.
        skipDirtyEffect.current = true;
        dataRef.current = result.data;
        persistedEntryIds.current = new Set(
          result.data.events.flatMap((ev: ArenaEvent) =>
            ev.entries.map((entry: ScoreEntry) => entry.id),
          ),
        );
        setData(result.data);
        setDirty(false);
      }
      return true;
    } catch (error) {
      setSaveError(
        error instanceof Error ? error.message : "Gagal menyimpan data.",
      );
      return false;
    } finally {
      setSaving(false);
    }
  };
  const matchLock = useRef(false);
  /** Apply a committed server snapshot without flagging it as a local edit. */
  const acceptRemoteSnapshot = (snapshot: {
    data: ArenaData;
    revision: number;
    summaries?: DashboardSummaries;
  }) => {
    const selectedId = dataRef.current.activeEventId;
    const selectedStillExists = snapshot.data.events.some(
      (event) => event.id === selectedId && !event.trashedAt,
    );
    const next = selectedStillExists
      ? { ...snapshot.data, activeEventId: selectedId }
      : snapshot.data;
    skipDirtyEffect.current = true;
    dataRef.current = next;
    persistedEntryIds.current = new Set(
      next.events.flatMap((event) => event.entries.map((entry) => entry.id)),
    );
    setData(next);
    setSummaries(snapshot.summaries ?? {});
    setRevision(snapshot.revision);
    setStaleRevision(null);
    setDirty(false);
    setSaveError("");
  };
  /** Explicitly discards local edits only after the user confirms in UI. */
  const reloadServer = async (): Promise<boolean> => {
    if (saving || eventBusy || matchLock.current) return false;
    setEventBusy(true);
    try {
      const response = await fetch(
        compact ? "/api/admin/state?view=dashboard" : "/api/admin/state",
        { cache: "no-store", credentials: "same-origin" },
      );
      if (!response.ok) throw new Error();
      const payload = await response.json();
      if (!validArena(payload.data) || !usableRevision(payload.revision))
        throw new Error();
      acceptRemoteSnapshot(payload);
      return true;
    } catch {
      setSaveError("Gagal memuat data terbaru dari server. Coba lagi.");
      return false;
    } finally {
      setEventBusy(false);
    }
  };
  // Dashboard reflects scoring performed in another admin browser.
  // NEVER replace a local unsaved builder edit with another browser's data.
  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    let busy = false;
    let suspended = false;
    const probe = async () => {
      if (disposed || suspended || busy) return;
      busy = true;
      try {
        const response = await fetch("/api/admin/revision", {
          cache: "no-store",
          credentials: "same-origin",
        });
        if (!response.ok || disposed) return;
        const payload: unknown = await response.json();
        const nextRevision = (payload as { revision?: unknown })?.revision;
        if (!usableRevision(nextRevision)) return;
        const current = monitorRef.current;
        if (nextRevision === current.revision) {
          // A notification racing with our own successful save is not a conflict.
          setStaleRevision(null);
          return;
        }
        if (
          current.dirty ||
          current.saving ||
          current.eventBusy ||
          matchLock.current
        ) {
          setStaleRevision(nextRevision);
          return;
        }
        const fresh = await fetch(
          current.compact
            ? "/api/admin/state?view=dashboard"
            : "/api/admin/state",
          { cache: "no-store", credentials: "same-origin" },
        );
        if (!fresh.ok) return;
        const snapshot = await fresh.json();
        if (
          disposed ||
          !validArena(snapshot.data) ||
          !usableRevision(snapshot.revision)
        )
          return;
        const latest = monitorRef.current;
        // A user edit, mode switch, save or new revision started meanwhile.
        if (
          latest.data !== current.data ||
          latest.dirty ||
          latest.saving ||
          latest.eventBusy ||
          latest.revision !== current.revision ||
          matchLock.current
        ) {
          if (nextRevision !== latest.revision) setStaleRevision(nextRevision);
          return;
        }
        acceptRemoteSnapshot(snapshot);
      } catch {
        // Transient offline/database failures must not destroy local edits.
      } finally {
        busy = false;
      }
    };
    const onResume = () => {
      suspended = false;
      void probe();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") void probe();
    };
    const onHide = () => {
      suspended = true;
    };
    const timer = window.setInterval(() => void probe(), ADMIN_POLL_MS);
    window.addEventListener("online", onResume);
    window.addEventListener("pageshow", onResume);
    window.addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onVisibility);
    void probe();
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("online", onResume);
      window.removeEventListener("pageshow", onResume);
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [ready]);
  const restoreBrowserBackup = () => {
    if (typeof window === "undefined") return false;
    try {
      const current = localStorage.getItem(ARENA_STORAGE_KEY);
      const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
      const raw = current || legacy;
      if (!raw) return false;
      const parsed: unknown = JSON.parse(raw);
      const converted = validArena(parsed) ? parsed : migrateLegacy(parsed);
      if (!converted || !converted.events.length) return false;
      setSummaries({});
      setData(converted);
      setMigrated(true);
      return true;
    } catch {
      return false;
    }
  };
  const active =
    data.events.find((e) => e.id === data.activeEventId) || data.events[0];
  const pendingMatch = useRef<{
    key: string;
    revision: number;
    operationId: string;
  } | null>(null);
  const [matchBusy, setMatchBusy] = useState(false);
  const runMatch = async (command: LiveCommand): Promise<string | null> => {
    if (staleRevision !== null)
      return "Data pertandingan sudah berubah. Muat data terbaru terlebih dahulu.";
    if (dirty) return "Simpan perubahan konfigurasi terlebih dahulu.";
    if (!ready || saving || eventBusy || matchLock.current)
      return "Tunggu proses sebelumnya selesai.";
    const key = JSON.stringify([active.id, command]);
    const pending = pendingMatch.current;
    const operation =
      pending?.key === key && pending.revision === revision
        ? pending
        : { key, revision, operationId: newId() };
    pendingMatch.current = operation;
    matchLock.current = true;
    setMatchBusy(true);
    try {
      const response = await fetch(
        compact ? "/api/admin/match?view=dashboard" : "/api/admin/match",
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            eventId: active.id,
            revision,
            operationId: operation.operationId,
            command,
          }),
        },
      );
      const result = await response.json();
      if (
        result.snapshot &&
        validArena(result.snapshot.data) &&
        Number.isSafeInteger(result.snapshot.revision)
      ) {
        const fresh = result.snapshot.data as ArenaData;
        const updated = fresh.events.some(
          (e) => e.id === active.id && !e.trashedAt,
        )
          ? { ...fresh, activeEventId: active.id }
          : fresh;
        skipDirtyEffect.current = true;
        dataRef.current = updated;
        setSummaries(result.snapshot.summaries || {});
        setData(updated);
        setRevision(result.snapshot.revision);
        persistedEntryIds.current = new Set(
          updated.events.flatMap((e) => e.entries.map((x) => x.id)),
        );
      } else if (response.ok) {
        const entry: ScoreEntry | null = result.entry;
        const updated = {
          ...data,
          events: data.events.map((e) =>
            e.id === active.id
              ? {
                  ...e,
                  status: result.status,
                  timer: result.timer,
                  startedAt: result.startedAt,
                  finishedAt: result.finishedAt,
                  entries: entry ? [entry, ...e.entries] : e.entries,
                }
              : e,
          ),
        };
        skipDirtyEffect.current = true;
        if (entry) persistedEntryIds.current.add(entry.id);
        dataRef.current = updated;
        setData(updated);
        setRevision(result.revision);
      }
      if (result.snapshot || response.ok) setStaleRevision(null);
      if (response.status < 500) pendingMatch.current = null;
      if (!response.ok) return result.error || "Aksi belum tersimpan.";
      setSaveError("");
      return null;
    } catch {
      return "Konfirmasi server belum diterima. Coba kirim kembali.";
    } finally {
      matchLock.current = false;
      setMatchBusy(false);
    }
  };
  const requireFull = async (): Promise<ArenaData | null> => {
    if (!compact) return dataRef.current;
    if (matchLock.current || dirty) return null;
    matchLock.current = true;
    setEventBusy(true);
    try {
      const response = await fetch("/api/admin/state", { cache: "no-store" });
      if (!response.ok) throw new Error();
      const snapshot = await response.json();
      if (
        !validArena(snapshot.data) ||
        !Number.isSafeInteger(snapshot.revision)
      )
        throw new Error();
      const next: ArenaData = snapshot.data;
      skipDirtyEffect.current = true;
      dataRef.current = next;
      persistedEntryIds.current = new Set(
        next.events.flatMap((e) => e.entries.map((row) => row.id)),
      );
      setRevision(snapshot.revision);
      setSummaries({});
      setData(next);
      return next;
    } catch {
      setSaveError("Gagal memuat riwayat lengkap. Coba lagi.");
      return null;
    } finally {
      matchLock.current = false;
      setEventBusy(false);
    }
  };
  const update = (fn: (e: ArenaEvent) => ArenaEvent, allowFinished = false) =>
    setData((prev) => ({
      ...prev,
      events: prev.events.map((e) =>
        e.id === prev.activeEventId &&
        (allowFinished || e.status !== "finished")
          ? fn(e)
          : e,
      ),
    }));
  const setActive = (id: string) => {
    if (id === data.activeEventId || !data.events.some((e) => e.id === id))
      return;
    skipDirtyEffect.current = true;
    setData((prev) => ({ ...prev, activeEventId: id }));
  };
  const create = (mode: EventMode = "solo") => {
    const e = newEvent(`Galatama ${mode.toUpperCase()} Baru`, mode);
    setData((prev) => ({
      ...prev,
      activeEventId: e.id,
      events: [e, ...prev.events],
    }));
    return e.id;
  };
  const createHistorical = (mode: EventMode = "solo") => {
    const event = newEvent("Arsip Galatama Historis", mode);
    event.historical = true;
    setData((prev) => ({
      ...prev,
      activeEventId: event.id,
      events: [event, ...prev.events],
    }));
    return event.id;
  };
  const duplicate = (id: string) => {
    const source = data.events.find((e) => e.id === id);
    if (!source) return;
    const copiedBonuses = source.bonuses.map((b) => ({ ...b, id: newId() }));
    const tieBonusIndex = source.bonuses.findIndex(
      (b) => b.id === source.tieBonusId,
    );
    const copy: ArenaEvent = {
      ...source,
      id: newId(),
      title: `${source.title} (Salinan)`,
      status: "draft",
      startedAt: undefined,
      finishedAt: undefined,
      historical: undefined,
      historicalRecordedAt: undefined,
      historicalPodium: undefined,
      published: false,
      featured: false,
      createdAt: new Date().toISOString(),
      entries: [],
      participants: [],
      fish: source.fish.map((f) => ({ ...f, id: newId() })),
      bonuses: copiedBonuses,
      tieBonusId: tieBonusIndex >= 0 ? copiedBonuses[tieBonusIndex].id : null,
      writtenRules: source.writtenRules.map((r) => ({ ...r, id: newId() })),
      faqs: source.faqs.map((q) => ({ ...q, id: newId() })),
      squads: source.squads.map((s) => ({
        ...s,
        id: newId(),
        captainId: null,
      })),
      rosterLocked: false,
      timer: {
        durationSec: source.timer.durationSec,
        remainingSec: source.timer.durationSec,
        runningSince: null,
      },
    };
    setData((prev) => ({
      ...prev,
      activeEventId: copy.id,
      events: [copy, ...prev.events],
    }));
  };
  // Trash, restore, and permanent deletion MUST commit through the dedicated
  // server endpoint. Never emulate deletion with local snapshot editing.
  const eventLifecycle = async (
    id: string,
    action: EventLifecycleAction,
    confirmTitle?: string,
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!ready || saving || eventBusy || dirty)
      return {
        ok: false,
        error: dirty
          ? "Simpan perubahan ke Server terlebih dahulu sebelum mengelola Trash."
          : "Operasi belum siap. Coba lagi setelah penyimpanan selesai.",
      };
    setEventBusy(true);
    try {
      const response = await fetch("/api/admin/events", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, action, revision, confirmTitle }),
      });
      const result: {
        error?: string;
        revision?: number;
        data?: unknown;
      } = await response.json();
      if (
        !response.ok ||
        !validArena(result.data) ||
        !Number.isSafeInteger(result.revision)
      )
        return { ok: false, error: result.error || "Gagal memperbarui Trash." };
      skipDirtyEffect.current = true;
      setData(result.data);
      dataRef.current = result.data;
      setRevision(result.revision as number);
      setStaleRevision(null);
      persistedEntryIds.current = new Set(
        result.data.events.flatMap((ev: ArenaEvent) =>
          ev.entries.map((entry: ScoreEntry) => entry.id),
        ),
      );
      setDirty(false);
      setSaveError("");
      return { ok: true };
    } catch {
      return { ok: false, error: "Tidak bisa terhubung ke server. Coba lagi." };
    } finally {
      setEventBusy(false);
    }
  };
  const finalizeHistorical = async (confirmTitle: string, podium: string[]) => {
    if (
      !ready ||
      saving ||
      eventBusy ||
      dirty ||
      !active?.historical ||
      active.status !== "draft"
    )
      return {
        ok: false,
        error: dirty
          ? "Klik Simpan ke Server terlebih dahulu."
          : "Draft historis belum siap.",
      };
    setEventBusy(true);
    try {
      const response = await fetch("/api/admin/historical", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          eventId: active.id,
          revision,
          confirmTitle,
          podium,
        }),
      });
      const result: { error?: string; data?: unknown; revision?: number } =
        await response.json();
      if (
        !response.ok ||
        !validArena(result.data) ||
        !Number.isSafeInteger(result.revision)
      )
        return {
          ok: false,
          error: result.error || "Gagal mengunci hasil historis.",
        };
      skipDirtyEffect.current = true;
      dataRef.current = result.data;
      setData(result.data);
      setRevision(result.revision as number);
      setStaleRevision(null);
      persistedEntryIds.current = new Set(
        result.data.events.flatMap((ev: ArenaEvent) =>
          ev.entries.map((entry: ScoreEntry) => entry.id),
        ),
      );
      setDirty(false);
      setSaveError("");
      return { ok: true };
    } catch {
      return {
        ok: false,
        error: "Server tidak bisa dihubungi. Data historis belum difinalisasi.",
      };
    } finally {
      setEventBusy(false);
    }
  };
  const field = <
    K extends keyof Pick<
      ArenaEvent,
      "title" | "subtitle" | "location" | "host" | "eventDate"
    >,
  >(
    key: K,
    value: ArenaEvent[K],
  ) =>
    update((e) => ({
      ...e,
      [key]: value.slice(0, key === "subtitle" ? 180 : 100),
    }));
  const mode = (value: EventMode) =>
    update((e) =>
      !canSwitchMode(e)
        ? e
        : { ...e, mode: value, squadSizeLimit: value === "duo" ? 2 : 0 },
    );
  const setTie = (value: TieBreaker, bonusId: string | null) =>
    update((e) => ({ ...e, tieBreaker: value, tieBonusId: bonusId }));
  const banner = (value: string) => {
    if (!validBannerUrl(value)) return;
    update((e) => ({ ...e, bannerUrl: value }), true);
  };
  const feature = (value: boolean) =>
    update(
      (e) =>
        e.historical && e.status === "draft" ? e : { ...e, featured: value },
      true,
    );
  const publish = (value: boolean) =>
    update(
      (e) =>
        e.historical && e.status === "draft" ? e : { ...e, published: value },
      true,
    );
  const setDuration = (mins: number) =>
    update((e) => {
      const sec = Math.round(mins * 60);
      return e.status === "draft" &&
        Number.isSafeInteger(sec) &&
        sec >= 60 &&
        sec <= 86400
        ? {
            ...e,
            timer: { durationSec: sec, remainingSec: sec, runningSince: null },
          }
        : e;
    });
  const resetTimer = () => update(resetDraftClock);
  const addFish = (name: string, points: number) => {
    if (!name.trim() || !validPoints(points)) return;
    update((e) =>
      e.fish.length >= 500
        ? e
        : {
            ...e,
            fish: [
              ...e.fish,
              {
                id: newId(),
                name: name.trim().slice(0, 70),
                points,
                enabled: true,
              },
            ],
          },
    );
  };
  const changeFish = (id: string, fields: Partial<FishRule>) =>
    update((e) => ({
      ...e,
      fish: e.fish.map((f) => (f.id === id ? { ...f, ...fields } : f)),
    }));
  const removeFish = (id: string) =>
    update((e) => ({ ...e, fish: e.fish.filter((f) => f.id !== id) }));
  const addBonus = (name: string, points: number) => {
    if (!name.trim() || !validPoints(points)) return;
    update((e) =>
      e.bonuses.length >= 200
        ? e
        : {
            ...e,
            bonuses: [
              ...e.bonuses,
              {
                id: newId(),
                name: name.trim().slice(0, 70),
                points,
                enabled: true,
              },
            ],
          },
    );
  };
  const changeBonus = (id: string, fields: Partial<BonusRule>) =>
    update((e) => ({
      ...e,
      bonuses: e.bonuses.map((b) => (b.id === id ? { ...b, ...fields } : b)),
    }));
  const removeBonus = (id: string) =>
    update((e) => ({ ...e, bonuses: e.bonuses.filter((b) => b.id !== id) }));
  const addRule = (group: string, content: string) => {
    if (!content.trim()) return;
    update((e) => ({
      ...e,
      writtenRules: [
        ...e.writtenRules,
        {
          id: newId(),
          group: group.trim().slice(0, 60) || "Umum",
          content: content.trim().slice(0, 1000),
        },
      ],
    }));
  };
  const changeRule = (id: string, fields: Partial<WrittenRule>) =>
    update((e) => ({
      ...e,
      writtenRules: e.writtenRules.map((r) =>
        r.id === id ? { ...r, ...fields } : r,
      ),
    }));
  const removeRule = (id: string) =>
    update((e) => ({
      ...e,
      writtenRules: e.writtenRules.filter((r) => r.id !== id),
    }));
  const addFaq = (question: string, answer: string) => {
    if (!question.trim() || !answer.trim()) return;
    update((e) => ({
      ...e,
      faqs: [
        ...e.faqs,
        {
          id: newId(),
          question: question.trim().slice(0, 250),
          answer: answer.trim().slice(0, 2000),
        },
      ],
    }));
  };
  const changeFaq = (id: string, fields: Partial<FaqItem>) =>
    update((e) => ({
      ...e,
      faqs: e.faqs.map((f) => (f.id === id ? { ...f, ...fields } : f)),
    }));
  const removeFaq = (id: string) =>
    update((e) => ({ ...e, faqs: e.faqs.filter((f) => f.id !== id) }));
  const addSquad = (name: string) =>
    update((e) => addRosterSquad(e, name) || e);
  const changeSquad = (id: string, fields: Partial<Squad>) =>
    update((e) => {
      if (!rosterEditable(e)) return e;
      const item = e.squads.find((s) => s.id === id);
      if (!item) return e;
      if (
        fields.name !== undefined &&
        (!fields.name.trim() ||
          e.squads.some(
            (s) =>
              s.id !== id && squadKey(s.name) === squadKey(fields.name || ""),
          ))
      )
        return e;
      if (
        fields.captainId &&
        !e.participants.some(
          (p) => p.id === fields.captainId && p.squadId === id,
        )
      )
        return e;
      return {
        ...e,
        squads: e.squads.map((s) =>
          s.id === id
            ? { ...s, ...fields, name: (fields.name ?? s.name).slice(0, 70) }
            : s,
        ),
      };
    });
  const removeSquad = (id: string) =>
    update((e) =>
      !rosterEditable(e) || e.participants.some((p) => p.squadId === id)
        ? e
        : { ...e, squads: e.squads.filter((s) => s.id !== id) },
    );
  const setRosterLocked = (locked: boolean) =>
    update((e) =>
      e.status === "draft" &&
      e.entries.length === 0 &&
      (!locked || completeDuoRoster(e))
        ? { ...e, rosterLocked: locked }
        : e,
    );
  const setSquadSizeLimit = (limit: number) =>
    update((e) => {
      if (
        !rosterEditable(e) ||
        e.mode !== "squad" ||
        !Number.isSafeInteger(limit) ||
        limit < 0 ||
        limit > 100
      )
        return e;
      if (
        limit > 0 &&
        e.squads.some(
          (s) =>
            e.participants.filter((p) => p.squadId === s.id).length > limit,
        )
      )
        return e;
      return { ...e, squadSizeLimit: limit };
    });
  const addParticipant = (
    name: string,
    username: string,
    squadId: string | null,
  ) => update((e) => addRosterMember(e, name, username, squadId) || e);
  const importRosterCsv = (text: string) => {
    const e = dataRef.current.events.find(
      (event) => event.id === dataRef.current.activeEventId,
    );
    if (!e) return false;
    const plan = planCsvImport(e, text);
    if (!plan.prepared) return false;
    update((current) =>
      current.id === e.id && rosterEditable(current)
        ? planCsvImport(current, text).prepared || current
        : current,
    );
    return true;
  };
  const changeParticipant = (id: string, fields: Partial<Participant>) =>
    update((e) => {
      const existing = e.participants.find((p) => p.id === id);
      if (!existing) return e;
      if (
        !rosterEditable(e) &&
        Object.keys(fields).some((key) => key !== "checkedIn")
      )
        return e;
      if (fields.username !== undefined) {
        const clean = fields.username.trim().replace(/^@/, "");
        if (
          clean.length > 20 ||
          (clean && !/^[a-zA-Z0-9_]{1,20}$/.test(clean)) ||
          (clean &&
            e.participants.some(
              (p) => p.id !== id && playerKey(p.username) === playerKey(clean),
            ))
        )
          return e;
        fields = { ...fields, username: clean };
      }
      if (fields.squadId !== undefined && fields.squadId !== existing.squadId) {
        if (!canAssignSquad(e, id, fields.squadId)) return e;
        if (
          fields.squadId &&
          squadLimit(e) > 0 &&
          e.participants.filter((p) => p.squadId === fields.squadId).length >=
            squadLimit(e)
        )
          return e;
      }
      const nextSquads =
        fields.squadId !== undefined && fields.squadId !== existing.squadId
          ? e.squads.map((s) =>
              s.captainId === id ? { ...s, captainId: null } : s,
            )
          : e.squads;
      return {
        ...e,
        squads: nextSquads,
        participants: e.participants.map((p) =>
          p.id === id
            ? {
                ...p,
                ...fields,
                name:
                  fields.name !== undefined ? fields.name.slice(0, 80) : p.name,
                squadId:
                  e.mode === "solo"
                    ? null
                    : fields.squadId === undefined
                      ? p.squadId
                      : fields.squadId,
              }
            : p,
        ),
      };
    });
  const removeParticipant = (id: string) =>
    update((e) =>
      !rosterEditable(e) || e.entries.some((s) => s.participantId === id)
        ? e
        : {
            ...e,
            squads: e.squads.map((s) =>
              s.captainId === id ? { ...s, captainId: null } : s,
            ),
            participants: e.participants.filter((p) => p.id !== id),
          },
    );
  const addCatch = (
    participantId: string,
    fishId: string,
    bonusIds: string[],
    quantity: number,
    catchRef = "",
  ) => {
    const e = active;
    if (
      !e ||
      !completeDuoRoster(e) ||
      !e.participants.some((p) => p.id === participantId) ||
      !(e.status === "live" || (e.historical && e.status === "draft")) ||
      (!e.historical &&
        (e.timer.runningSince === null ||
          secondsLeft(e.timer, Date.now()) <= 0)) ||
      (e.mode !== "solo" &&
        !e.participants.find((p) => p.id === participantId)?.squadId)
    )
      return false;
    const reference = catchRef.trim();
    if (
      reference &&
      (reference.length < 2 ||
        reference.length > 80 ||
        e.entries.some(
          (item) =>
            item.catchRef?.toLocaleUpperCase("id-ID") ===
            reference.toLocaleUpperCase("id-ID"),
        ))
    )
      return false;
    const result = calculateCatch(e, fishId, bonusIds, quantity);
    if (!result) return false;
    const { fish, bonuses, delta } = result;
    const entry: ScoreEntry = {
      id: newId(),
      participantId,
      squadId:
        e.mode !== "solo"
          ? e.participants.find((p) => p.id === participantId)?.squadId
          : null,
      kind: "catch",
      ...(reference ? { catchRef: reference } : {}),
      delta,
      description: `${fish.name} ×${quantity}${bonuses.length ? ` • ${bonuses.map((b) => b.name).join(", ")}` : ""}`,
      fishId,
      fishName: fish.name,
      basePoints: fish.points,
      quantity,
      bonuses,
      createdAt: new Date().toISOString(),
    };
    update((event) => ({ ...event, entries: [entry, ...event.entries] }));
    return true;
  };
  const addManual = (participantId: string, points: number, reason: string) => {
    if (
      !validPoints(points) ||
      points === 0 ||
      !reason.trim() ||
      !active ||
      !completeDuoRoster(active) ||
      !(
        active.status === "live" ||
        (active.historical && active.status === "draft")
      ) ||
      !active.participants.some(
        (p) =>
          p.id === participantId && (active.mode === "solo" || !!p.squadId),
      )
    )
      return false;
    const entry: ScoreEntry = {
      id: newId(),
      participantId,
      squadId:
        active.mode !== "solo"
          ? active.participants.find((p) => p.id === participantId)?.squadId
          : null,
      kind: "manual",
      delta: points,
      description: reason.trim().slice(0, 300),
      createdAt: new Date().toISOString(),
    };
    update((e) => ({ ...e, entries: [entry, ...e.entries] }));
    return true;
  };
  const reverse = (id: string) =>
    update((e) => {
      const original = e.entries.find((en) => en.id === id);
      if (
        original &&
        !persistedEntryIds.current.has(id) &&
        original.kind !== "reversal"
      ) {
        // A pending local-only input can be discarded; a saved score needs a reversal.
        return { ...e, entries: e.entries.filter((item) => item.id !== id) };
      }
      if (
        !original ||
        original.kind === "reversal" ||
        isReversed(e.entries, id) ||
        !(e.status === "live" || (e.historical && e.status === "draft"))
      )
        return e;
      const reversal: ScoreEntry = {
        id: newId(),
        participantId: original.participantId,
        squadId:
          original.squadId ??
          e.participants.find((p) => p.id === original.participantId)?.squadId,
        kind: "reversal",
        delta: -original.delta,
        description: `Pembatalan: ${original.description}`,
        reversesEntryId: original.id,
        createdAt: new Date().toISOString(),
      };
      return { ...e, entries: [reversal, ...e.entries] };
    });
  const setHistoricalOfficialPoints = (
    participantId: string,
    total: number,
  ) => {
    const event = dataRef.current.events.find(
      (item) => item.id === dataRef.current.activeEventId,
    );
    if (
      !event ||
      !event.historical ||
      event.status !== "draft" ||
      !Number.isSafeInteger(total) ||
      Math.abs(total) > 1_000_000
    )
      return false;
    const participant = event.participants.find((p) => p.id === participantId);
    if (!participant || (event.mode !== "solo" && !participant.squadId))
      return false;
    const current = event.entries.reduce(
      (sum, entry) =>
        sum + (entry.participantId === participantId ? entry.delta : 0),
      0,
    );
    const adjustment = total - current;
    if (adjustment === 0) return true;
    if (!validPoints(adjustment)) return false;
    return addManual(
      participantId,
      adjustment,
      "Rekonsiliasi total poin resmi • arsip historis",
    );
  };
  const importBackup = (value: unknown) => {
    const candidate = validArena(value) ? value : migrateLegacy(value);
    if (!candidate || !candidate.events.length) return false;
    setSummaries({});
    setData(candidate);
    return true;
  };
  return {
    summaries,
    requireFull,
    allowConfirmedExit: () => {
      confirmedExit.current = true;
    },
    data,
    active,
    ready,
    migrated,
    revision,
    dirty,
    saving,
    eventBusy,
    connectionError,
    saveError,
    staleRevision,
    reloadServer,
    save,
    restoreBrowserBackup,
    setActive,
    create,
    createHistorical,
    finalizeHistorical,
    duplicate,
    eventLifecycle,
    field,
    mode,
    setTie,
    publish,
    banner,
    feature,
    runMatch,
    matchBusy,
    setDuration,
    resetTimer,
    addFish,
    changeFish,
    removeFish,
    addBonus,
    changeBonus,
    removeBonus,
    addRule,
    changeRule,
    removeRule,
    addFaq,
    changeFaq,
    removeFaq,
    addSquad,
    changeSquad,
    removeSquad,
    setRosterLocked,
    setSquadSizeLimit,
    addParticipant,
    importRosterCsv,
    changeParticipant,
    removeParticipant,
    addCatch,
    addManual,
    setHistoricalOfficialPoints,
    reverse,
    importBackup,
  };
}
export type ArenaStore = ReturnType<typeof useArena>;
