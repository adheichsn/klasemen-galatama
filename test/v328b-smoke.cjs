"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const ts = (() => {
  try {
    return require("typescript");
  } catch {
    return require("/opt/nvm/versions/node/v22.16.0/lib/node_modules/typescript");
  }
})();
const root = path.resolve(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const refresh = read("lib/roblox-refresh.ts");
const route = read("app/api/admin/player-identity/route.ts");
const cron = read("app/api/cron/roblox-profiles/route.ts");
const schedule = JSON.parse(read("vercel.json"));
assert.deepEqual(schedule.crons, [
  { path: "/api/cron/roblox-profiles", schedule: "0 3 * * *" },
]);
assert.match(cron, /!secret/);
assert.match(cron, /Bearer \$\{secret\}/);
assert.match(cron, /refreshStaleRobloxProfiles\(20\)/);
assert.match(route, /chargeRobloxLookup\(request\)/);
assert.match(route, /refreshStaleRobloxProfiles\(5\)/);
assert.match(route, /Retry-After/);
assert.match(route, /getProfileForLink\(body.robloxId, body.username, true\)/);
assert.match(refresh, /pg_try_advisory_lock/);
assert.match(refresh, /24 hours/);
assert.match(refresh, /COALESCE\(\$4, avatar_url\)/);
assert.match(refresh, /published && !e.trashedAt/);
assert.match(refresh, /roblox:global/);
assert.match(refresh, /roblox:ip:/);
assert.match(refresh, /const PER_CLIENT_LIMIT = 60/);
assert.match(refresh, /const GLOBAL_LIMIT = 500/);
assert.match(refresh, /createHmac/);
assert.match(refresh, /try \{/);
let nowQueries = [];
let denied = false;
const connection = {
  async query(sql, args = []) {
    nowQueries.push([sql, args]);
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK")
      return { rows: [] };
    if (sql.includes("weji_arena_login_limits"))
      return {
        rows: [
          {
            denied: denied && args[0].startsWith("roblox:ip:"),
            retry_after: 90,
          },
        ],
      };
    throw new Error("Unexpected SQL: " + sql);
  },
  release() {},
};
const fakePool = { connect: async () => connection };
const filename = path.join(root, "lib/roblox-refresh.ts");
const mod = new Module(filename, module);
mod.filename = filename;
mod.paths = Module._nodeModulePaths(path.dirname(filename));
mod.require = (spec) => {
  if (spec === "server-only") return {};
  if (spec === "./db") return { getDatabasePool: () => fakePool };
  if (spec === "./roblox-profile-server")
    return {
      lookupRobloxProfile: async (id) => ({
        robloxId: id,
        username: "updated_user",
        displayName: "Updated Name",
        avatarUrl: null,
        refreshedAt: new Date().toISOString(),
      }),
    };
  if (spec === "./public-changes")
    return { PUBLIC_CHANGE_CHANNEL: "weji_arena_public_changes" };
  if (spec === "./server-errors") return { logServerFailure: () => {} };
  return require(spec);
};
mod._compile(
  ts.transpileModule(refresh, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText,
  filename,
);
const { chargeRobloxLookup, refreshStaleRobloxProfiles, RobloxRateLimitError } =
  mod.exports;
(async () => {
  process.env.WEJI_SESSION_SECRET =
    "test-only-secret-abcdefghijklmnopqrstuvwxyz";
  process.env.VERCEL = "1";
  const request = {
    headers: {
      get: (name) => (name === "x-forwarded-for" ? "192.0.2.100" : null),
    },
  };
  await chargeRobloxLookup(request);
  assert.equal(
    nowQueries.filter(([q]) => q.includes("weji_arena_login_limits")).length,
    2,
  );
  assert.equal(nowQueries[1][1][0], "roblox:global");
  assert.match(nowQueries[2][1][0], /^roblox:ip:[a-f0-9]{64}$/);
  denied = true;
  await assert.rejects(
    chargeRobloxLookup(request),
    (e) => e instanceof RobloxRateLimitError && e.retryAfter >= 90,
  );
  assert.equal(nowQueries.filter(([q]) => q === "COMMIT").length, 2);
  const notifications = [];
  connection.query = async (sql, args = []) => {
    if (sql.includes("pg_try_advisory_lock")) return { rows: [{ ok: true }] };
    if (sql.includes("pg_advisory_unlock")) return { rows: [{}] };
    if (sql.includes("SELECT p.roblox_id FROM"))
      return { rows: [{ roblox_id: "12345" }] };
    if (sql.includes("UPDATE public.weji_arena_players")) {
      assert.equal(args[0], "12345");
      assert.equal(
        args[3],
        null,
        "failed thumbnails retain previous avatar via COALESCE",
      );
      return { rowCount: 1 };
    }
    if (sql.includes("SELECT DISTINCT l.event_id"))
      return {
        rows: [
          { id: "public-event" },
          { id: "draft-event" },
          { id: "trashed-event" },
        ],
      };
    if (sql.includes("SELECT payload FROM public.weji_arena_state"))
      return {
        rows: [
          {
            payload: {
              events: [
                { id: "public-event", published: true, trashedAt: null },
                { id: "draft-event", published: false, trashedAt: null },
                {
                  id: "trashed-event",
                  published: true,
                  trashedAt: "2026-12-17",
                },
              ],
            },
          },
        ],
      };
    if (sql.includes("pg_notify")) {
      notifications.push(args[0]);
      return { rows: [] };
    }
    throw new Error("unexpected refresh query " + sql);
  };
  assert.deepEqual(await refreshStaleRobloxProfiles(2), {
    updated: 1,
    failed: 0,
    skipped: false,
  });
  assert.deepEqual(
    notifications,
    ["public-event"],
    "draft/trashed event IDs must not be announced",
  );
  console.log(
    "PASS: V3.2.8B cron auth, daily schedule, durable rate limits, admin routes, 24h refresh guard, private boundaries",
  );
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
