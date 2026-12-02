"use strict";
// Run: node --test server/job-events.test.js
const test = require("node:test");
const assert = require("node:assert");
const E = require("./job-events");

const ev = (type, n, extra) => ({ type, n, ...extra });

test("a finished job keeps its file results and markers and only the latest of the bulk chatter", () => {
  const events = [ev("start", 0)];
  for (let i = 0; i < 500; i++) events.push(ev("progress", i), ev("phase_progress", i), ev("heartbeat", i));
  events.push(ev("file", 1, { status: "copied", path: "a" }), ev("file", 2, { status: "verified", path: "a" }), ev("done", 0));
  const kept = E.trimBulkEvents(events, 50);
  assert.equal(kept.filter((e) => e.type === "progress").length, 50);
  assert.equal(kept.filter((e) => e.type === "progress")[0].n, 450, "the latest ones are kept, in order");
  assert.deepStrictEqual(kept.filter((e) => ["start", "file", "done"].includes(e.type)).map((e) => e.type), ["start", "file", "file", "done"]);
  assert.ok(kept.length < events.length / 5);
  assert.deepStrictEqual(E.trimBulkEvents([], 5), []);
});

test("errors are collected for the page, capped, with the true total", () => {
  const events = [];
  for (let i = 0; i < 1500; i++) events.push(ev("file", i, { status: "error", path: "p" + i }));
  events.push(ev("error", 0, { message: "x" }), ev("file", 9, { status: "copied" }), ev("progress", 1));
  const { list, total } = E.errorEvents(events, 1000);
  assert.equal(total, 1501);
  assert.equal(list.length, 1000);
  assert.equal(list.at(-1).type, "error");
});

test("error counts grow from appended events and restart after a trim", () => {
  let visits = 0;
  const events = Array.from({ length: 5000 }, (_, n) => ({
    n, get type() { visits++; return "progress"; },
  }));
  const first = ev("error", 1);
  events.push(first);
  assert.deepStrictEqual(E.errorEvents(events), { list: [first], total: 1 });
  const latest = ev("file", 2, { status: "error" });
  events.push(latest);
  assert.deepStrictEqual(E.errorEvents(events), { list: [first, latest], total: 2 });
  assert.equal(visits, 5000, "status polls must not reread the old events");
  assert.deepStrictEqual(E.errorEvents(E.trimBulkEvents(events)), { list: [first, latest], total: 2 });
});

test("the oldest idle jobs are forgotten, running ones never", () => {
  const jobs = new Map();
  for (let i = 0; i < 10; i++) jobs.set("j" + i, { id: "j" + i, createdAt: `2026-01-0${i}`, status: i === 0 ? "running" : "done" });
  const dropped = E.pruneOldest(jobs, 5, (j) => j.status === "running");
  assert.equal(dropped, 5);
  assert.ok(jobs.has("j0"), "the oldest job is still running, so it stays");
  assert.ok(jobs.has("j9") && !jobs.has("j1"));
  assert.equal(E.pruneOldest(jobs, 50, () => false), 0);
});
