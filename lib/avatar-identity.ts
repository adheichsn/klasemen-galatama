import type { ArenaEvent } from "./arena-types";
import {
  identityRosterKey,
  identityRosterMatches,
  safeAvatarUrl,
  validIdentityUsername,
  validRobloxId,
} from "./player-identity";

/** Read-only presentation data; never included in ArenaData or score writes. */
export type AvatarProfile = {
  robloxId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
};

export type AvatarTarget = string | null;

export type AvatarProfiles = Record<string, AvatarProfile>;

export type AvatarLinkRow = {
  event_id: string;
  participant_id: string;
  roster_key: string;
  roblox_id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
};

export function participantAvatarTarget(
  event: ArenaEvent,
  p: ArenaEvent["participants"][number],
): string {
  return JSON.stringify([event.id, p.id, identityRosterKey(event, p)]);
}
export function avatarTarget(
  event: ArenaEvent,
  participantId: string,
): AvatarTarget {
  const p = event.participants.find((p) => p.id === participantId);
  return p ? participantAvatarTarget(event, p) : null;
}

export function rankAvatarTargets(
  event: ArenaEvent,
  id: string,
): AvatarTarget[] {
  if (event.mode === "solo") return [avatarTarget(event, id)];
  // Include legacy contributors credited to this squad by a ledger snapshot.
  const ids = new Set(
    event.participants.filter((p) => p.squadId === id).map((p) => p.id),
  );
  for (const entry of event.entries)
    if (entry.squadId === id) ids.add(entry.participantId);
  return [...ids].map((participantId) => avatarTarget(event, participantId));
}

export function projectAvatarProfiles(
  events: ArenaEvent[],
  rows: AvatarLinkRow[],
): AvatarProfiles {
  // Match by event + immutable participant ID, then verify the link's stored
  // roster fingerprint. The database contains both legacy and V3.2.8A keys.
  const eligible = new Map<
    string,
    { event: ArenaEvent; participant: ArenaEvent["participants"][number] }
  >();
  for (const event of events.filter((e) => !e.trashedAt))
    for (const participant of event.participants) {
      eligible.set(JSON.stringify([event.id, participant.id]), {
        event,
        participant,
      });
    }
  const profiles: AvatarProfiles = {};
  for (const row of rows) {
    const match = eligible.get(
      JSON.stringify([row.event_id, row.participant_id]),
    );
    if (
      !match ||
      !identityRosterMatches(row.roster_key, match.event, match.participant) ||
      !validRobloxId(row.roblox_id) ||
      !validIdentityUsername(row.username)
    )
      continue;
    const key = avatarTarget(match.event, match.participant.id);
    if (key)
      profiles[key] = {
        robloxId: row.roblox_id,
        username: row.username,
        displayName: row.display_name,
        avatarUrl: safeAvatarUrl(row.avatar_url),
      };
  }
  return profiles;
}

export function avatarProfile(
  profiles: AvatarProfiles,
  target: AvatarTarget,
): AvatarProfile | undefined {
  return target && Object.hasOwn(profiles, target)
    ? profiles[target]
    : undefined;
}

/** Legacy aggregate is grouped by recorded username; only decorate when every
 * contributing occurrence resolves to the same confirmed Roblox ID. */
export function consistentAvatarTarget(
  profiles: AvatarProfiles,
  targets: AvatarTarget[],
): AvatarTarget {
  if (!targets.length) return null;
  const first = avatarProfile(profiles, targets[0]);
  return first &&
    targets.every(
      (t) => avatarProfile(profiles, t)?.robloxId === first.robloxId,
    )
    ? targets[0]
    : null;
}
