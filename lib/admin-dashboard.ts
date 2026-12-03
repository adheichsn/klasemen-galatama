import type { ArenaData, ArenaEvent, ScoreEntry } from "./arena-types";
import { standings } from "./arena-utils";

export function catchKey(player: string, fish: string, quantity: number, bonuses: string[]) {
  return JSON.stringify([player, fish, quantity, [...bonuses].sort()]);
}

export function historyPage(entries: ScoreEntry[], offset: number, size = 25) {
  const rows = entries.slice(offset, offset + size);
  const ids = new Set(rows.map(row => row.id));
  return {
    rows,
    cancelled: entries.flatMap(row =>
      row.reversesEntryId && ids.has(row.reversesEntryId) ? [row.reversesEntryId] : []),
  };
}

function summarize(e: ArenaEvent, now: number) {
  const cancelled = new Set(e.entries.map(row => row.reversesEntryId));
  const members = new Map(e.participants.map(p => [p.id, { ...p, points: 0, catches: 0 }]));
  const recent = new Map<string, number>();
  let points = 0, catches = 0;
  for (const row of e.entries) {
    const member = members.get(row.participantId);
    points += row.delta;
    if (member) member.points += row.delta;
    if (row.kind !== "catch" || cancelled.has(row.id)) continue;
    const qty = row.quantity || 1;
    catches += qty;
    if (member) member.catches += qty;
    const time = Date.parse(row.createdAt);
    if (row.fishId && time > now - 45_000) {
      const key = catchKey(row.participantId, row.fishId, qty, (row.bonuses || []).map(b => b.id));
      recent.set(key, Math.max(recent.get(key) || 0, time));
    }
  }
  const contributions: Record<string, Array<typeof e.participants[number] & {points: number; catches: number}>> = Object.create(null);
  for (const member of members.values()) {
    if (member.squadId) (contributions[member.squadId] ??= []).push(member);
  }
  for (const group of Object.values(contributions))
    group.sort((a,b) => b.points - a.points || a.name.localeCompare(b.name));
  return { count: e.entries.length, points, catches, ranking: standings(e), contributions,
    recent: Object.fromEntries(recent), cancelled: historyPage(e.entries, 0, 6).cancelled };
}
export type DashboardSummaries = Record<string, ReturnType<typeof summarize>>;
export function dashboardSnapshot(snapshot: {data: ArenaData; revision: number}) {
  const summaries: DashboardSummaries = Object.create(null);
  const active = snapshot.data.events.find(e => e.id === snapshot.data.activeEventId) || snapshot.data.events[0];
  if (active?.historical && active.status === "draft") return { ...snapshot, summaries };
  const now = Date.now();
  const events = snapshot.data.events.map(event => {
    if (event.entries.length <= 6 || (event.historical && event.status === "draft")) return event;
    summaries[event.id] = summarize(event, now);
    return { ...event, entries: event.entries.slice(0, 6) };
  });
  return { revision: snapshot.revision, data: { ...snapshot.data, events }, summaries };
}
