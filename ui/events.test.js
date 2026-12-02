"use strict";
// Run: node --test ui/events.test.js
// The page listens on /api/events and attaches to a job started elsewhere without a reload. app.js is one big closure around the
// page, so the attach function and the listener are cut out of its source and run here with stand-ins for the page.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { shouldAttachStarted } = require("./attach-rule");

const source = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");
const between = (from, to) => {
  const a = source.indexOf(from);
  const b = source.indexOf(to, a);
  assert.ok(a > 0 && b > a, `${from} is in app.js`);
  return source.slice(a, b);
};

function page(over = {}) {
  const log = [];
  const handlers = {};
  const sources = [];
  const ctx = {
    DitAttach: { shouldAttachStarted },
    el: { run: { disabled: false }, cancel: { disabled: true } },
    starting: false, pollTimer: null, activeJobId: null, showingFinishedJob: false,
    resetProgress: () => log.push("reset"),
    pollJob: async () => { log.push("poll"); },
    setInterval: (fn, ms) => { log.push(`interval ${ms}`); return 42; },
    EventSource: class { constructor(url) { this.url = url; sources.push(this); } addEventListener(name, fn) { handlers[name] = fn; } },
    JSON, ...over,
  };
  vm.createContext(ctx);
  vm.runInContext(between("async function attachStarted", "  async function startJob") + "\nthis.attachStarted = attachStarted; this.listenForJobs = listenForJobs;", ctx);
  return { ctx, log, handlers, sources };
}

test("the page opens /api/events when it loads", () => {
  assert.match(source, /listenForJobs\(\);\s*$/m, "listenForJobs runs at start-up");
  const { ctx, sources } = page();
  ctx.listenForJobs();
  assert.strictEqual(sources.length, 1);
  assert.strictEqual(sources[0].url, "/api/events");
});

test("a job-started event attaches the idle page to that job without a reload", async () => {
  const { ctx, log, handlers } = page({ showingFinishedJob: true });
  ctx.listenForJobs();
  await handlers["job-started"]({ data: JSON.stringify({ id: "job-9", status: "queued" }) });
  assert.strictEqual(ctx.activeJobId, "job-9");
  assert.strictEqual(ctx.showingFinishedJob, false, "the finished job on screen gives way");
  assert.strictEqual(ctx.pollTimer, 42, "polling has started");
  assert.deepStrictEqual(log, ["reset", "interval 400", "poll"], "the panels are cleared, the timer starts, the job is fetched at once");
  assert.strictEqual(ctx.el.run.disabled, true);
  assert.strictEqual(ctx.el.cancel.disabled, false);
});

test("a job-started event does not disturb a page that is starting or watching a job", async () => {
  for (const busy of [{ starting: true }, { pollTimer: 7, activeJobId: "job-1" }]) {
    const { ctx, log, handlers } = page(busy);
    ctx.listenForJobs();
    await handlers["job-started"]({ data: JSON.stringify({ id: "job-2" }) });
    assert.deepStrictEqual(log, []);
    assert.notStrictEqual(ctx.activeJobId, "job-2");
  }
});

test("a broken event is ignored", async () => {
  const { ctx, log, handlers } = page();
  ctx.listenForJobs();
  await handlers["job-started"]({ data: "not json" });
  assert.deepStrictEqual(log, []);
});
