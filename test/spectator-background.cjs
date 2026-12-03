// Run with node test/spectator-background.cjs.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const ts = require("typescript");
const component = ts.transpileModule(fs.readFileSync(require.resolve("../components/public-auto-refresh.tsx"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 }
}).outputText;

function mount(streamingEnabled) {
  const doc = new EventTarget();
  const win = new EventTarget();
  doc.visibilityState = "hidden";
  let now = 10000, refreshes = 0, cleanup, poll;
  const timers = new Map();
  let serial = 0;
  const streams = [];
  class Stream extends EventTarget {
    constructor() { super(); streams.push(this); }
    close() { this.closed = true; }
  }
  win.setInterval = callback => { poll = callback; return 1; };
  win.clearInterval = () => { poll = undefined; };
  const modules = {
    react: { useState: () => [false, () => {}], useEffect: effect => { cleanup = effect(); } },
    "react/jsx-runtime": { jsx: () => null, jsxs: () => null },
    "next/navigation": { useRouter: () => ({ refresh: () => refreshes++ }) },
    "lucide-react": {},
    "@/lib/realtime-policy": { FALLBACK_POLL_MS: 15000, reconnectDelay: () => 1000 }
  };
  const exports = {};
  vm.runInNewContext(component, {
    exports, require: key => modules[key], document: doc, window: win, EventSource: Stream,
    Date: { now: () => now }, setTimeout: fn => { timers.set(++serial, fn); return serial; },
    clearTimeout: id => timers.delete(id)
  });
  exports.default({ eventId: "match", streamingEnabled });
  return {
    doc, win, streams, cleanup, count: () => refreshes, poll: () => poll(),
    tick: () => { now += 2000; for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } }
  };
}

const live = mount(true);
assert.equal(live.streams.length, 1);
live.streams[0].dispatchEvent(new Event("connected"));
live.doc.dispatchEvent(new Event("visibilitychange"));
assert.ok(!live.streams[0].closed);
live.tick();
live.streams[0].dispatchEvent(new Event("update"));
assert.equal(live.count(), 2);
live.streams[0].onerror();
live.tick();
assert.equal(live.streams.length, 2);
live.win.dispatchEvent(new Event("pagehide"));
assert.ok(live.streams[1].closed);
live.poll();
assert.equal(live.count(), 2);
live.win.dispatchEvent(new Event("pageshow"));
assert.equal(live.streams.length, 3);
assert.equal(live.count(), 3);
live.cleanup();
assert.ok(live.streams[2].closed);

const fallback = mount(false);
fallback.poll();
fallback.tick();
fallback.poll();
assert.equal(fallback.count(), 2);
assert.equal(fallback.streams.length, 0);
fallback.cleanup();
console.log("PASS: hidden spectator updates, reconnect, fallback polling, page restore and cleanup without focus or clicks.");
