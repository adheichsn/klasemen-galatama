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
const source = (path) =>
  fs.readFileSync(require("node:path").join(root, path), "utf8");
let pool;
const cache = new Map();
function load(file) {
  if (cache.has(file)) return cache.get(file).exports;
  const abs = path.resolve(root, file);
  const m = new Module(abs, module);
  m.filename = abs;
  m.paths = Module._nodeModulePaths(path.dirname(abs));
  cache.set(file, m);
  m.require = (dep) =>
    dep === "server-only"
      ? {}
      : dep === "./db"
        ? { getDatabasePool: () => pool }
        : dep.startsWith("./")
          ? load(
              path.relative(root, path.resolve(path.dirname(abs), dep + ".ts")),
            )
          : require(dep);
  m._compile(
    ts.transpileModule(source(file), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
      },
    }).outputText,
    abs,
  );
  return m.exports;
}
const { identityRosterKey, identityRosterMatches } = load(
  "lib/player-identity.ts",
);
const { projectAvatarProfiles, avatarTarget, avatarProfile } = load(
  "lib/avatar-identity.ts",
);
const { getIdentityIndex, getProfileForLink, setPlayerLink } = load(
  "lib/player-identity-db.ts",
);
const participant = {
  id: "p1",
  name: "BABI_KECAP",
  username: "sysfish2",
  checkedIn: true,
  squadId: null,
};
const event = {
  id: "christmas",
  createdAt: "2026-12-17T00:00:00Z",
  status: "draft",
  published: true,
  participants: [participant],
  entries: [],
  title: "Christmas Island",
};
const legacy = JSON.stringify([
  event.createdAt,
  participant.name,
  participant.username.toLowerCase(),
]);
const renamed = { ...participant, name: "Alias yang berbeda" };
assert.equal(
  identityRosterMatches(legacy, event, renamed),
  true,
  "cosmetic roster rename must preserve legacy link",
);
assert.equal(
  identityRosterMatches(identityRosterKey(event, participant), event, renamed),
  true,
  "new roster key ignores cosmetic name",
);
assert.equal(
  identityRosterMatches(legacy, event, {
    ...renamed,
    username: "different_account",
  }),
  false,
  "username changes invalidate old link",
);
assert.equal(
  identityRosterMatches(
    legacy,
    { ...event, createdAt: "another event creation time" },
    participant,
  ),
  false,
);
assert.equal(identityRosterMatches("bad-json", event, participant), false);
const empty = { ...participant, username: "" };
const emptyLegacy = JSON.stringify([event.createdAt, empty.name, ""]);
assert.equal(
  identityRosterMatches(emptyLegacy, event, { ...empty, name: "new name" }),
  false,
  "blank username must retain strong name check",
);
const row = {
  event_id: event.id,
  participant_id: participant.id,
  roster_key: legacy,
  roblox_id: "11616543470",
  username: "sysfish2",
  display_name: "klayiiee",
  avatar_url: "https://tr.rbxcdn.com/headshot.png",
};
const target = avatarTarget(event, renamed.id);
const maps = projectAvatarProfiles(
  [{ ...event, participants: [renamed] }],
  [row],
);
assert.equal(avatarProfile(maps, target).displayName, "klayiiee");
assert.equal(
  avatarProfile(
    projectAvatarProfiles(
      [{ ...event, participants: [{ ...renamed, username: "someoneElse" }] }],
      [row],
    ),
    avatarTarget(event, { ...renamed, username: "someoneElse" }),
  ),
  undefined,
);
assert.deepEqual(
  projectAvatarProfiles(
    [{ ...event, published: false, trashedAt: "2026-12-17" }],
    [row],
  ),
  {},
);

const profile = {
  robloxId: "11616543470",
  username: "sysfish2",
  displayName: "klayiiee",
  avatarUrl: "https://tr.rbxcdn.com/headshot.png",
  refreshedAt: new Date().toISOString(),
};
const cached = { ...profile, displayName: "OLD ROBLOX DISPLAY" };
let fetchCalls = 0;
const originalFetch = global.fetch;
global.fetch = async (url) => {
  fetchCalls++;
  if (url === "https://users.roblox.com/v1/users/11616543470")
    return Response.json({
      id: 11616543470,
      name: "sysfish2",
      displayName: "klayiiee",
      isBanned: false,
    });
  if (
    String(url).startsWith(
      "https://thumbnails.roblox.com/v1/users/avatar-headshot",
    )
  )
    return Response.json({
      data: [
        {
          targetId: 11616543470,
          state: "Completed",
          imageUrl: profile.avatarUrl,
        },
      ],
    });
  throw Error("unexpected upstream " + url);
};
let queries = [];
let indexLinks = [row];
const state = { revision: 9, payload: { events: [event] } };
const client = {
  release() {},
  async query(sql, args = []) {
    queries.push([sql, args]);
    if (sql.includes("SELECT revision, payload")) return { rows: [state] };
    if (sql.includes("SELECT * FROM public.weji_arena_players"))
      return {
        rows: [
          {
            roblox_id: profile.robloxId,
            username: profile.username,
            display_name: cached.displayName,
            avatar_url: profile.avatarUrl,
            refreshed_at: new Date(),
          },
        ],
      };
    if (sql === "SELECT * FROM public.weji_arena_player_links")
      return { rows: indexLinks };
    if (
      sql.includes(
        "FROM public.weji_arena_player_links WHERE event_id = $1 AND participant_id = $2",
      )
    )
      return { rows: [{ roblox_id: profile.robloxId }] };
    if (sql.includes("participant_id <>")) return { rows: [] };
    if (sql.includes("SELECT DISTINCT event_id"))
      return { rows: [{ event_id: "christmas" }, { event_id: "private" }] };
    return { rows: [] };
  },
};
pool = { connect: async () => client, query: client.query };
(async () => {
  try {
    const fromCache = await getProfileForLink(
      profile.robloxId,
      profile.username,
    );
    assert.equal(fromCache.displayName, "OLD ROBLOX DISPLAY");
    assert.equal(fetchCalls, 0);
    const live = await getProfileForLink(
      profile.robloxId,
      profile.username,
      true,
    );
    assert.equal(live.displayName, "klayiiee");
    assert.ok(fetchCalls >= 2, "confirmation must check Roblox itself");
    assert.equal(
      (await getIdentityIndex()).events[0].participants[0].stale,
      false,
    );
    const input = {
      eventId: "christmas",
      participantId: "p1",
      revision: 9,
      expectedId: profile.robloxId,
      profile: live,
    };
    queries = [];
    const before = JSON.stringify(state);
    await setPlayerLink(input);
    assert.equal(
      JSON.stringify(state),
      before,
      "no mutation of event score or recorded roster",
    );
    assert.ok(
      queries.some(([sql]) => sql.includes("COALESCE(EXCLUDED.avatar_url")),
      "preserve avatar when Roblox CDN is unavailable",
    );
    const notifications = queries.filter(([sql]) => sql.includes("pg_notify"));
    assert.equal(notifications.length, 1);
    assert.deepEqual(notifications[0][1], ["christmas"]);
    const commit = queries.findIndex(([sql]) => sql === "COMMIT");
    assert.ok(
      commit >= 0 &&
        commit > queries.findIndex(([sql]) => sql.includes("pg_notify")),
    );
    queries = [];
    state.payload.events = [{ ...event, published: false }];
    await setPlayerLink(input);
    assert.equal(
      queries.some(([sql]) => sql.includes("pg_notify")),
      false,
      "private event should not be announced",
    );
    state.payload.events = [event];
    const playerUi = source("components/player-avatar.tsx");
    assert.match(playerUi, /Tercatat saat event: \{recordedName\}/);
    assert.match(playerUi, /\{currentName\}[\s\S]*?<\/Link>[\s\S]*?currentName/);
    const adminUi = source("components/admin/player-identity-panel.tsx");
    assert.match(adminUi, /Nama roster yang tersimpan:/);
    assert.match(adminUi, /linked\?\.displayName\?\.trim\(\)/);
    const api = source("app/api/admin/player-identity/route.ts");
    assert.match(
      api,
      /getProfileForLink\(body.robloxId, body.username, true\)/,
    );
    assert.match(api, /sameOrigin\(request\)/);
    assert.match(api, /isAdminAuthenticated/);
    console.log(
      "PASS: V3.2.8A legacy name keys, avatar projection, old-name preservation, Roblox freshness at confirm, private notification boundaries, CSRF/auth and UI primary display",
    );
  } finally {
    global.fetch = originalFetch;
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
