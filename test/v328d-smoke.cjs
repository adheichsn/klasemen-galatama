/* V3.2.8D revision probes, watcher reconnection, privacy and multi-admin safety. */
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Module = require("node:module");
const ts = (() => {
  try {
    return require("typescript");
  } catch {
    return require("/opt/nvm/versions/node/v22.16.0/lib/node_modules/typescript");
  }
})();
const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
function compiled(file, jsx = false) {
  return ts.transpileModule(read(file), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: jsx ? ts.JsxEmit.ReactJSX : undefined,
    },
  }).outputText;
}
function load(file, mocks = {}) {
  const full = path.join(root, file);
  const instance = new Module(full, module);
  instance.filename = full;
  instance.paths = Module._nodeModulePaths(path.dirname(full));
  instance.require = (id) => (id in mocks ? mocks[id] : require(id));
  instance._compile(compiled(file), full);
  return instance.exports;
}
const policy = load("lib/realtime-policy.ts");
assert.equal(policy.FALLBACK_POLL_MS, 10_000);
assert.equal(policy.usableRevision(0), true);
assert.equal(policy.usableRevision(-1), false);
assert.equal(policy.usableRevision("12"), false);
assert.equal(policy.usablePublicVersion("14:1766000100000:12"), true);
for (const value of ["14", "14:-1:3", "", "1:2:3:4", 123, null, "1:x:2"])
  assert.equal(policy.usablePublicVersion(value), false);
assert.equal(policy.revisionChanged("2:10:1", "2:10:1"), false);
assert.equal(policy.revisionChanged("2:10:1", "2:11:1"), true);
assert.equal(policy.revisionChanged("2:10:1", "2:10:2"), true);
assert.equal(policy.revisionChanged("2:10:1", "3:10:1"), true);

const headers = { "Cache-Control": "no-store" };
let visibility = true,
  version = "7:10:2";
const { GET: publicRevision } = load("app/api/public/revision/route.ts", {
  "next/server": {
    NextResponse: {
      json: (body, init = {}) => ({
        status: init.status ?? 200,
        headers: init.headers,
        body,
      }),
    },
  },
  "@/lib/db": {
    getPublishedEventRevision: async () => (visibility ? version : null),
  },
  "@/lib/public-changes": {
    validPublicEventId: (id) =>
      typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id),
  },
  "@/lib/server-errors": {
    logServerFailure() {
      throw new Error("Unexpected failure");
    },
  },
});
const request = (id) => ({
  nextUrl: new URL("https://example.com/api/public/revision?eventId=" + id),
});
const { GET: adminRevision } = load("app/api/admin/revision/route.ts", {
  "next/server": {
    NextResponse: {
      json: (body, init = {}) => ({
        status: init.status ?? 200,
        headers: init.headers,
        body,
      }),
    },
  },
  "@/lib/auth": { isAdminAuthenticated: async () => false },
  "@/lib/db": { getArenaRevision: async () => 9 },
  "@/lib/server-errors": { logServerFailure() {} },
});

async function testRoutes() {
  assert.equal((await publicRevision(request("event-1"))).status, 200);
  assert.equal(
    (await publicRevision(request("event-1"))).body.version,
    version,
  );
  assert.match(
    (await publicRevision(request("event-1"))).headers["Cache-Control"],
    /no-store/,
  );
  assert.equal((await publicRevision(request("bad%20id"))).status, 400);
  visibility = false;
  assert.equal((await publicRevision(request("event-1"))).status, 404);
  assert.equal(
    (await publicRevision(request("event-1"))).body.version,
    undefined,
  );
  assert.equal((await adminRevision()).status, 401);
  assert.match(read("lib/db.ts"), /COALESCE\(event->>'trashedAt'/);
  assert.match(read("lib/db.ts"), /weji_arena_player_links/);
  assert.match(read("lib/db.ts"), /weji_arena_identity_audit/);
  assert.match(
    read("lib/db.ts"),
    /SELECT revision FROM weji_arena_state WHERE id = 1/,
  );
  assert.match(
    read("components/arena-app.tsx"),
    /store\.staleRevision !== null/,
  );
  assert.match(read("components/arena-app.tsx"), /store\.reloadServer\(\)/);
  assert.match(
    read("hooks/use-arena.ts"),
    /current\.dirty \|\| current\.saving \|\| current\.eventBusy \|\| matchLock\.current/,
  );
  assert.match(read("hooks/use-arena.ts"), /acceptRemoteSnapshot\(snapshot\)/);
  assert.match(
    read("hooks/use-match-clock.ts"),
    /window\.addEventListener\("online"/,
  );
  assert.match(read("lib/live-command.ts"), /validateLateCatch/);
}

async function testWatcher() {
  const doc = new EventTarget();
  doc.visibilityState = "hidden";
  const win = new EventTarget();
  const intervals = [];
  let cleanup,
    refreshes = 0,
    polling = 0;
  let now = 10_000;
  let currentVersion = "11:5:0";
  let unavailable = false,
    offline = false;
  let timeoutId = 0;
  const timeouts = new Map();
  class Stream extends EventTarget {
    close() {
      this.closed = true;
    }
  }
  const events = [];
  const React = {
    useState: (initial) => [initial, () => {}],
    useEffect: (effect) => {
      cleanup = effect();
    },
  };
  const exports = {};
  const modules = {
    react: React,
    "react/jsx-runtime": { jsx: () => null, jsxs: () => null },
    "next/navigation": { useRouter: () => ({ refresh: () => refreshes++ }) },
    "lucide-react": {},
    "@/lib/realtime-policy": policy,
  };
  win.setInterval = (fn) => {
    intervals.push(fn);
    return intervals.length;
  };
  win.clearInterval = (id) => {
    intervals[id - 1] = () => {};
  };
  const fakeFetch = async (_uri, _opts) => {
    polling++;
    if (offline) throw new Error("disconnected");
    if (unavailable) return { ok: false, status: 404 };
    return {
      ok: true,
      status: 200,
      json: async () => ({ version: currentVersion }),
    };
  };
  vm.runInNewContext(compiled("components/public-auto-refresh.tsx", true), {
    exports,
    require: (id) => modules[id],
    document: doc,
    window: win,
    fetch: fakeFetch,
    AbortController,
    setTimeout: (fn) => {
      const id = ++timeoutId;
      timeouts.set(id, fn);
      return id;
    },
    clearTimeout: (id) => timeouts.delete(id),
    Date: { now: () => now },
    EventSource: class extends Stream {
      constructor() {
        super();
        events.push(this);
      }
    },
  });
  exports.default({ eventId: "match", streamingEnabled: false });
  const settle = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  };
  const runTimers = () => {
    now += 1500;
    for (const [id, fn] of [...timeouts]) {
      timeouts.delete(id);
      fn();
    }
  };
  await settle();
  assert.equal(refreshes, 1, "first probe closes SSR to polling race");
  assert.equal(events.length, 0, "polling-only does not open SSE");
  intervals[0]();
  await settle();
  runTimers();
  assert.equal(refreshes, 1, "unchanged data does not fetch full RSC page");
  currentVersion = "12:5:0";
  intervals[0]();
  await settle();
  runTimers();
  assert.equal(refreshes, 2, "background browser catches committed score");
  currentVersion = "12:6:0";
  intervals[0]();
  await settle();
  runTimers();
  assert.equal(refreshes, 3, "Roblox avatar update triggers refresh");
  offline = true;
  intervals[0]();
  await settle();
  runTimers();
  assert.equal(refreshes, 3, "offline polling never guesses data");
  offline = false;
  currentVersion = "13:6:0";
  win.dispatchEvent(new Event("online"));
  await settle();
  runTimers();
  assert.equal(refreshes, 4, "reconnect fetches latest data without clicking");
  unavailable = true;
  intervals[0]();
  await settle();
  runTimers();
  assert.equal(refreshes, 5, "unpublished event refreshes to notFound");
  intervals[0]();
  await settle();
  runTimers();
  assert.equal(refreshes, 5, "unpublished event does not spam refresh");
  win.dispatchEvent(new Event("pagehide"));
  intervals[0]();
  await settle();
  runTimers();
  assert.equal(refreshes, 5, "suspended page does not poll");
  cleanup();
  // SSE delivers a fast hint even when only a Roblox display name changed.
  unavailable = false;
  offline = false;
  const beforeStream = refreshes;
  exports.default({ eventId: "match", streamingEnabled: true });
  await settle();
  runTimers();
  assert.equal(events.length, 1, "SSE opened when session listener is enabled");
  events[0].dispatchEvent(new Event("connected"));
  await settle();
  runTimers();
  const beforeHint = refreshes;
  events[0].dispatchEvent(new Event("update"));
  await settle();
  runTimers();
  assert.equal(
    refreshes,
    beforeHint + 1,
    "SSE change refreshes even with unchanged version",
  );
  events[0].onerror();
  await settle();
  runTimers();
  assert.equal(events.length, 2, "broken SSE retries without clicking");
  win.dispatchEvent(new Event("pagehide"));
  assert.ok(events[1].closed, "pagehide closes SSE");
  cleanup();
  assert.ok(refreshes > beforeStream);
  assert.ok(polling >= 6);
}

Promise.resolve()
  .then(testRoutes)
  .then(testWatcher)
  .then(
    () => {
      console.log(
        "PASS: V3.2.8D isolated revision probe, admin auth, avatar version, hidden spectator, reconnect, offline and privacy",
      );
    },
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
