/** Post-Match scoring: admin attestation, optional evidence, never backdate server write time. */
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
const cache = {};
function load(rel) {
  const file = path.resolve(root, rel);
  if (cache[file]) return cache[file].exports;
  const result = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const mod = new Module(file, module);
  cache[file] = mod;
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod.require = (spec) =>
    spec.startsWith("./")
      ? load(path.join(path.dirname(file), spec + ".ts"))
      : require(spec);
  mod._compile(result, file);
  return mod.exports;
}
const { newEvent } = load("lib/arena-data.ts");
const { startMatch, finishMatch, pauseMatch, validateMatchTransition } = load(
  "lib/match-operations.ts",
);
const { applyLiveCommand } = load("lib/live-command.ts");
const { prepareSnapshot } = load("lib/score-integrity.ts");
const { validArena } = load("lib/arena-storage.ts");
const { standings } = load("lib/arena-utils.ts");
const { awaitingFinalization, matchCutoffMs, validateLateCatch } = load(
  "lib/post-match-scoring.ts",
);
const t = Date.UTC(2026, 11, 17, 13, 0, 0);
const one = newEvent("Christmas Island", "solo");
one.fish = [
  { id: "secret", name: "Snowdrift Whale", points: 3, enabled: true },
];
one.bonuses = [{ id: "festive", name: "Festive", points: 2, enabled: true }];
one.participants = [
  {
    id: "p1",
    name: "Player",
    username: "example_player",
    checkedIn: true,
    squadId: null,
  },
];
one.timer.durationSec = 90;
const data = (e) => ({ version: 2, activeEventId: e.id, events: [e] });
let result = prepareSnapshot(data(one), data(startMatch(one, t - 10_000)), t);
assert.equal(result.ok, true, result.error);
const live = result.data.events[0];
const after = t + 100_000;
const cutoff = t + 90_000;
assert.equal(awaitingFinalization(live, after), true);
assert.equal(matchCutoffMs(live, after), cutoff);
assert.equal(
  pauseMatch(live, after),
  live,
  "do not erase expiry timestamp via Pause",
);
const regular = applyLiveCommand(
  live,
  {
    kind: "catch",
    player: "p1",
    fish: "secret",
    bonuses: ["festive"],
    quantity: 1,
    reference: "SS-01",
  },
  "op-regular",
  after,
);
assert.equal(
  regular,
  null,
  "after-expiry catch requires explicit admin confirmation",
);
const noRef = applyLiveCommand(
  live,
  {
    kind: "catch",
    player: "p1",
    fish: "secret",
    bonuses: ["festive"],
    quantity: 1,
    reference: "",
    verifiedBeforeDeadline: true,
  },
  "op-noref",
  after,
);
assert.ok(noRef, "admin confirmation suffices without photo or reference");
assert.equal(noRef.entries[0].catchRef, undefined);
assert.equal(validateLateCatch(live, undefined, undefined, true, after), null);
assert.match(
  validateLateCatch(live, undefined, undefined, false, after),
  /mengonfirmasi/,
);
assert.equal(prepareSnapshot(data(live), data(noRef), after).ok, true);
assert.match(validateLateCatch(live, undefined, "X", true, after), /2–80/);
assert.equal(
  applyLiveCommand(
    live,
    {
      kind: "catch",
      player: "p1",
      fish: "secret",
      bonuses: [],
      quantity: 1,
      reference: "SS-02",
      verifiedBeforeDeadline: true,
      caughtAt: new Date(cutoff + 1_000).toISOString(),
    },
    "op-too-late",
    after,
  ),
  null,
);
assert.match(
  validateLateCatch(
    live,
    new Date(cutoff + 1_000).toISOString(),
    "SS-02",
    true,
    after,
  ),
  /sesudah batas waktu/,
);
const entry = applyLiveCommand(
  live,
  {
    kind: "catch",
    player: "p1",
    fish: "secret",
    bonuses: ["festive"],
    quantity: 1,
    reference: "SS-03",
    verifiedBeforeDeadline: true,
    caughtAt: new Date(cutoff - 10_000).toISOString(),
  },
  "op-postmatch",
  after,
);
assert.ok(entry);
assert.equal(entry.entries[0].postMatch, true);
assert.equal(entry.entries[0].delta, 5);
assert.equal(
  entry.entries[0].caughtAt,
  new Date(cutoff - 10_000).toISOString(),
);
assert.equal(entry.entries[0].createdAt, new Date(after).toISOString());
assert.equal(entry.matchCutoffAt, new Date(cutoff).toISOString());
assert.equal(validArena(data(entry)), true);
result = prepareSnapshot(data(live), data(entry), after);
assert.equal(result.ok, true, result.error);
assert.equal(
  result.data.events[0].entries[0].createdAt,
  new Date(after).toISOString(),
);
assert.equal(result.activity[0].details.postMatch, "true");
assert.equal(result.activity[0].details.verifiedBy, "panitia");
assert.equal(standings(result.data.events[0])[0].points, 5);
const verified = result.data.events[0];
const noTime = applyLiveCommand(
  verified,
  {
    kind: "catch",
    player: "p1",
    fish: "secret",
    bonuses: [],
    quantity: 1,
    reference: "SS-04",
    verifiedBeforeDeadline: true,
  },
  "op-no-time",
  after + 1_000,
);
assert.ok(noTime, "admin can record catch without timestamp");
const dup = applyLiveCommand(
  verified,
  {
    kind: "catch",
    player: "p1",
    fish: "secret",
    bonuses: [],
    quantity: 1,
    reference: "SS-03",
    verifiedBeforeDeadline: true,
  },
  "op-duplicate",
  after + 1_000,
);
assert.ok(
  dup,
  "command build can be attempted; database integrity enforces reference uniqueness",
);
assert.match(
  prepareSnapshot(data(verified), data(dup), after + 1_000).error,
  /Referensi/,
);
result = prepareSnapshot(data(verified), data(noTime), after + 1_000);
assert.equal(result.ok, true, result.error);
const two = result.data.events[0];
assert.equal(two.entries.filter((e) => e.kind === "catch").length, 2);
assert.equal(standings(two)[0].points, 8);
const reverse = applyLiveCommand(
  two,
  { kind: "reverse", entryId: "op-postmatch" },
  "op-reversal",
  after + 2_000,
);
assert.ok(reverse);
result = prepareSnapshot(data(two), data(reverse), after + 2_000);
assert.equal(result.ok, true, result.error);
assert.equal(standings(result.data.events[0])[0].points, 3);
const finished = finishMatch(result.data.events[0], after + 3_000);
const finishRes = prepareSnapshot(result.data, data(finished), after + 3_000);
assert.equal(finishRes.ok, true, finishRes.error);
assert.equal(finishRes.data.events[0].status, "finished");
assert.equal(validateMatchTransition(result.data, finishRes.data), null);
assert.equal(
  applyLiveCommand(
    finishRes.data.events[0],
    {
      kind: "catch",
      player: "p1",
      fish: "secret",
      bonuses: [],
      quantity: 1,
      reference: "SS-05",
      verifiedBeforeDeadline: true,
    },
    "op-locked",
    after + 4_000,
  ),
  null,
);
assert.match(validateMatchTransition(finishRes.data, result.data), /terkunci/);
// DUO team scoring and evidence same rules.
const duo = newEvent("DUO Event", "duo");
duo.fish = [{ id: "f", name: "Secret", points: 2, enabled: true }];
duo.squads = [{ id: "t1", name: "Team", color: "#2563eb" }];
duo.participants = [
  { id: "p1", name: "A", username: "player_a", checkedIn: true, squadId: "t1" },
  { id: "p2", name: "B", username: "player_b", checkedIn: true, squadId: "t1" },
];
duo.timer.durationSec = 60;
const duel = startMatch(duo, t);
assert.equal(duel.status, "live");
const lateDuo = applyLiveCommand(
  duel,
  {
    kind: "catch",
    player: "p2",
    fish: "f",
    bonuses: [],
    quantity: 2,
    reference: "PAIR-01",
    verifiedBeforeDeadline: true,
  },
  "duo-late",
  t + 65_000,
);
assert.ok(lateDuo);
assert.equal(lateDuo.entries[0].squadId, "t1");
assert.equal(standings(lateDuo)[0].points, 4);
// Before 00:00, ordinary real-time catch still works.
const normal = applyLiveCommand(
  duel,
  {
    kind: "catch",
    player: "p1",
    fish: "f",
    bonuses: [],
    quantity: 1,
    reference: "",
  },
  "duo-normal",
  t + 30_000,
);
assert.ok(normal);
assert.equal(normal.entries[0].postMatch, undefined);
assert.equal(prepareSnapshot(data(duel), data(normal), t + 30_000).ok, true);
// Source UI/API evidence integration.
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
assert.match(
  read("components/arena-score-modal.tsx"),
  /verifiedBeforeDeadline/,
);
assert.match(read("components/arena-score-modal.tsx"), /datetime-local/);
assert.match(read("components/live-match-clock.tsx"), /MENUNGGU FINALISASI/);
assert.match(read("app/api/admin/match/route.ts"), /isAdminAuthenticated/);
console.log(
  "PASS: V3.2.8C after-00:00 admin-verified catches, optional evidence, immutable cutoff, server timestamps, DUO points, corrections, final lock",
);
