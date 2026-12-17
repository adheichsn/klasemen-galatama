# WEJI ARENA V3.2.8A — Roblox Display Identity & Link Stability

**Source baseline:** `klasemen-galatama-main(20261217-091928).zip`

## Why this update

The previous admin panel showed the recorded tournament roster label (for example, `BABI_KECAP`) even after linking a verified Roblox account whose current Display Name was `klayiiee`. The original linkage fingerprint also included this cosmetic label, so a Draft roster label edit could make an existing link appear stale. A profile lookup immediately followed by confirmation could return the older 24-hour cached profile rather than the freshly previewed Display Name.

## Changes

1. **Display current Roblox identity first.** `PlayerIdentity` now shows the confirmed Roblox `displayName` (falling back to username) as the primary label, with `Tercatat saat event: <old name>` when different. The Roblox username remains visible.
2. **Admin participant select follows the linked account.** Once confirmed, the selector shows the Roblox Display Name and includes the original roster label for clarity. Admin confirmation explicitly says scoring/roster were not rewritten.
3. **Roster name-independent matching for registered usernames.** New identity fingerprints use the immutable event creation marker and normalized registered username, _not_ the mutable roster label. For participants without a registered username, the recorded name remains part of the identity fingerprint for safety.
4. **Backwards compatibility.** Old V3.2A–V3.2.7 links are accepted when the event marker and registered username match. Replacing/changing the registered username continues to mark the old link stale. No automatic matching based on Display Name, avatar, or similarity.
5. **Fresh verification during link confirmation.** The server re-checks the chosen Roblox User ID instead of using the older cached profile in this security-sensitive step. If username changes between lookup and confirm, the operation responds with a conflict and asks the admin to search again. The regular cached helper path is retained for other consumers.
6. **Avatar resilience.** A temporary Roblox thumbnail error does not overwrite an existing valid avatar URL with `NULL`.
7. **Realtime identity hint.** Successful link/unlink emits PostgreSQL `NOTIFY` for relevant _published, non-trashed_ events (including other events sharing the same Roblox ID), within the transaction. Event-page SSE consumers may refresh; polling remains the fallback. The admin avatar scope listens for identity changes.

## Explicit non-goals

- **No snapshot rewrite.** Recorded roster names in Draft, LIVE, and FINISHED snapshots are _preserved_; scoring, podium, entries, timers, and results remain untouched. This release changes the _presentation of confirmed identity_, not the historical name itself.
- **No automated 24-hour Roblox refresh.** Cached profiles do not update by themselves after 24 hours. Re-search and confirm a linked account to refresh now; automatic scheduled refresh and lookup throttling belong to V3.2.8B.
- **No scheduled kickoff / auto-finish change.** Those belong to V3.2.8C.
- **No database migration** and **no new environment variables**.
- Directory/Hall-of-Fame tabs without active event polling may still need a manual refresh or navigation to show updates. SSE is best-effort with Vercel serverless.

## Installation

1. Back up the current Git revision and Supabase database.
2. Extract `WEJI_ARENA_V3_2_8A_PATCH_ONLY_20261217.zip` over the **same** project root as `package.json`, preserving `.env.local`.
3. **Do not** rerun `db/schema.sql` or any migrations.
4. Run `npm ci`, `npm run test:smoke`, `npm run test:source`, `npm run typecheck`, `npm run build`, then `npm run dev`.
5. If the project is already connected to Vercel, push only after local QA passes. Supabase remains unchanged.

## Critical QA: Christmas Island

1. In Admin > Profil Pemain, select `GALATAMA: CHRISTMAS ISLAND`, participant `BABI_KECAP (@sysfish2)`.
2. Search for `sysfish2`, confirm **Roblox User ID** belongs to the intended player, then click **Konfirmasi & simpan profil**. Searching alone does not save the link.
3. Check the connected count increases from **15/16 to 16/16**, assuming this was the one missing link.
4. Check `klayiiee` appears as the primary Roblox display label; the old `BABI_KECAP` roster label remains visible as historical context.
5. On the event page/leaderboard, verify the same Roblox ID and avatar and the _unchanged_ points and podium. For an already open public tab without an active stream, refresh the page.
6. In a separate Draft _test_ event, link a participant, edit only the recorded participant name, save, and verify the confirmed account remains linked. Then change the **username** in the test roster; ensure old link becomes stale until reconfirmed.
7. Re-search an account whose Roblox Display Name has changed; after confirming, the saved profile should reflect the new name, not an older cached value.
8. Confirm no other users' avatar, score, team, or historical result changes. Check one published and one unpublished event if possible.

## Verification performed in development

- `npm run test:smoke`: all 23 legacy suites plus V3.2.8A suite passed.
- `npm run test:source`: 133 TS/TSX syntax files and 3 CSS files parsed.
- New mocked tests cover old/new fingerprint compatibility, changed username rejection, blank username safety, current Roblox profile verification, score immutability, notification privacy, and UI presentation.
- Full Next.js production build, real Roblox API, and real Supabase/Vercel integration require testing in your environment. **Not claimed as passed** here.

## Rollback

A code rollback does **not** restore stale roster-name-dependent behavior safely for links written using the new fingerprint. Restore the backed-up source only as a controlled operation, not by silently mixing pre-V3.2.8A binaries and new link data. No database rows or schema are migrated by this patch itself.
