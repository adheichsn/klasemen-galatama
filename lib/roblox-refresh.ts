import "server-only";
import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import type { NextRequest } from "next/server";
import { getDatabasePool } from "./db";
import { PUBLIC_CHANGE_CHANNEL } from "./public-changes";
import { lookupRobloxProfile } from "./roblox-profile-server";
import { logServerFailure } from "./server-errors";

const WINDOW_MINUTES = 15;
const PER_CLIENT_LIMIT = 60; // Allows onboarding 20+ players while bounding request bursts.
const GLOBAL_LIMIT = 500;
// Namespaced, durable counters in the existing V3.0 rate-limit table. This
// prevents a fresh serverless instance from resetting the request budget.
const CHARGE_SQL = `
INSERT INTO public.weji_arena_login_limits AS old
  (bucket, attempts, window_started, blocked_until, updated_at)
VALUES ($1, 1, now(), NULL, now())
ON CONFLICT (bucket) DO UPDATE SET
 attempts = CASE WHEN old.window_started < now() - interval '15 minutes' THEN 1 ELSE old.attempts + 1 END,
 window_started = CASE WHEN old.window_started < now() - interval '15 minutes' THEN now() ELSE old.window_started END,
 blocked_until = CASE
   WHEN old.blocked_until > now() THEN old.blocked_until
   WHEN old.window_started < now() - interval '15 minutes' THEN NULL
   WHEN old.attempts >= $2 THEN now() + interval '15 minutes'
   ELSE NULL END,
 updated_at = now()
RETURNING (blocked_until IS NOT NULL AND blocked_until > now()) AS denied,
  GREATEST(0, CEIL(EXTRACT(EPOCH FROM (blocked_until - now()))))::integer AS retry_after`;

export class RobloxRateLimitError extends Error {
  constructor(public retryAfter: number) {
    super("Pencarian Roblox terlalu sering. Coba lagi beberapa saat.");
  }
}

/** Charge both budgets even on invalid/unavailable lookups; fail closed on DB outage. */
export async function chargeRobloxLookup(request: NextRequest): Promise<void> {
  const secret = process.env.WEJI_SESSION_SECRET;
  if (!secret) throw new Error("Missing server session secret");
  const ip =
    process.env.VERCEL === "1"
      ? (request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "")
      : "";
  const identity = isIP(ip) ? ip : "unverified-client";
  const hash = createHmac("sha256", secret).update(identity).digest("hex");
  const client = await getDatabasePool().connect();
  try {
    await client.query("BEGIN");
    // Global first, client second: stable lock ordering under concurrency.
    const global = await client.query<{
      denied: boolean;
      retry_after: number | null;
    }>(CHARGE_SQL, ["roblox:global", GLOBAL_LIMIT]);
    const local = await client.query<{
      denied: boolean;
      retry_after: number | null;
    }>(CHARGE_SQL, [`roblox:ip:${hash}`, PER_CLIENT_LIMIT]);
    await client.query("COMMIT");
    if (global.rows[0]?.denied || local.rows[0]?.denied) {
      throw new RobloxRateLimitError(
        Math.max(
          1,
          global.rows[0]?.retry_after ?? 0,
          local.rows[0]?.retry_after ?? 0,
          WINDOW_MINUTES * 60,
        ),
      );
    }
  } catch (error) {
    // If the transaction committed, the rate limit error must not rollback.
    if (!(error instanceof RobloxRateLimitError))
      await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

type StaleRow = { roblox_id: string };
/** Refresh at most 20 *linked* profiles per call. An owner-scoped advisory lock
 * prevents concurrent cron invocations from refreshing the same batch. */
export async function refreshStaleRobloxProfiles(
  limit = 20,
): Promise<{ updated: number; failed: number; skipped: boolean }> {
  const pool = getDatabasePool();
  const lock = await pool.connect();
  try {
    const acquired = await lock.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_lock(32802026) AS ok",
    );
    if (!acquired.rows[0]?.ok) return { updated: 0, failed: 0, skipped: true };
    try {
      const { rows } = await lock.query<StaleRow>(
        `
        SELECT p.roblox_id FROM public.weji_arena_players p
        WHERE p.refreshed_at < now() - interval '24 hours'
          AND EXISTS (SELECT 1 FROM public.weji_arena_player_links l WHERE l.roblox_id = p.roblox_id)
        ORDER BY p.refreshed_at ASC, p.roblox_id ASC LIMIT $1`,
        [Math.max(1, Math.min(20, Math.trunc(limit)))],
      );
      let updated = 0;
      let failed = 0;
      // Sequential, bounded upstream calls avoid a rate-limit burst and make
      // the refresh job predictable for Roblox's public APIs.
      for (const row of rows) {
        try {
          const p = await lookupRobloxProfile(row.roblox_id);
          const result = await lock.query(
            `UPDATE public.weji_arena_players SET
            username=$2, display_name=$3,
            avatar_url=COALESCE($4, avatar_url), refreshed_at=$5
            WHERE roblox_id=$1 AND refreshed_at < $5`,
            [p.robloxId, p.username, p.displayName, p.avatarUrl, p.refreshedAt],
          );
          if (result.rowCount) {
            updated++;
            // Publish only event IDs that are actually public; no profile PII.
            const { rows: events } = await lock.query<{ id: string }>(
              `
              SELECT DISTINCT l.event_id AS id
              FROM public.weji_arena_player_links l
              WHERE l.roblox_id=$1`,
              [p.robloxId],
            );
            if (events.length) {
              const snapshot = await lock.query<{
                payload: {
                  events?: {
                    id: string;
                    published?: boolean;
                    trashedAt?: string | null;
                  }[];
                };
              }>("SELECT payload FROM public.weji_arena_state WHERE id=1");
              const published = new Set(
                (snapshot.rows[0]?.payload.events ?? [])
                  .filter((e) => e.published && !e.trashedAt)
                  .map((e) => e.id),
              );
              for (const event of events)
                if (published.has(event.id)) {
                  await lock.query(
                    `SELECT pg_notify('${PUBLIC_CHANGE_CHANNEL}', $1)`,
                    [event.id],
                  );
                }
            }
          }
        } catch (error) {
          failed++;
          logServerFailure("roblox-profile-refresh", error);
          // The last successful profile remains intact. Next cron can retry.
        }
      }
      return { updated, failed, skipped: false };
    } finally {
      await lock.query("SELECT pg_advisory_unlock(32802026)").catch(() => {});
    }
  } finally {
    lock.release();
  }
}
