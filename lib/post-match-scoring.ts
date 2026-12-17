import type { ArenaEvent } from "./arena-types";
import { secondsLeft } from "./arena-utils";

/** The deadline is anchored to the SERVER's persisted running clock, including pauses. */
export function matchCutoffMs(
  event: ArenaEvent,
  now = Date.now(),
): number | null {
  if (event.status !== "live" && event.status !== "finished") return null;
  const saved = event.matchCutoffAt ? Date.parse(event.matchCutoffAt) : null;
  if (saved !== null && Number.isFinite(saved)) return saved;
  if (event.timer.runningSince !== null) {
    const deadline = event.timer.runningSince + event.timer.remainingSec * 1000;
    return now >= deadline ? deadline : null;
  }
  if (event.timer.remainingSec > 0) return null;
  // Compatibility with an already-expired, paused match from older versions.
  // The exact deadline cannot be reconstructed if the old timer had pauses.
  // Without a recorded timestamp, the admin explicitly attests that the catch was eligible.
  return null;
}

export function awaitingFinalization(
  event: ArenaEvent,
  now = Date.now(),
): boolean {
  return event.status === "live" && secondsLeft(event.timer, now) === 0;
}

/** Optional evidence is MANUALLY reviewed by the admin; not an official Roblox catch feed. */
export function validateLateCatch(
  event: ArenaEvent,
  caughtAt: string | undefined,
  reference: string | undefined,
  attested: boolean,
  now = Date.now(),
): string | null {
  if (!awaitingFinalization(event, now))
    return "Timer belum memasuki rekap akhir.";
  if (!attested)
    return "Admin wajib mengonfirmasi bahwa ikan diperoleh sebelum batas waktu.";
  if (
    reference &&
    (reference.trim().length < 2 || reference.trim().length > 80)
  )
    return "Jika diisi, referensi bukti harus 2–80 karakter.";
  if (!caughtAt) return null; // Some Roblox notifications do not carry timestamps.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(caughtAt))
    return "Waktu tangkapan harus dalam format UTC ISO yang valid.";
  const timestamp = Date.parse(caughtAt);
  const startedAt = event.startedAt ? Date.parse(event.startedAt) : NaN;
  if (
    !Number.isFinite(timestamp) ||
    !Number.isFinite(startedAt) ||
    timestamp < startedAt
  )
    return "Waktu tangkapan harus sesudah pertandingan dimulai.";
  const cutoff = matchCutoffMs(event, now);
  if (cutoff !== null && timestamp > cutoff)
    return "Tangkapan sesudah batas waktu pertandingan tidak dihitung.";
  if (timestamp > now) return "Waktu tangkapan tidak boleh di masa depan.";
  return null;
}
