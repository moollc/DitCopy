"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");
const begin = source.indexOf("  function driveKey(");
const end = source.indexOf("  async function loadDriveTargets(", begin);
assert(begin >= 0 && end > begin);

function rig(locked = false) {
  const results = new Map(), blockers = new Map(), rows = new Map(), mounted = new Map();
  const element = () => ({ children: [], className: "", textContent: "", disabled: false,
    classList: { toggle() {}, add() {} }, appendChild(child) { this.children.push(child); },
    setAttribute() {}, addEventListener(name, fn) { this[name] = fn; }, querySelector() { return null; },
  });
  const list = element();
  Object.defineProperty(list, "innerHTML", { set() { this.children = []; } });
  let respond;
  const ctx = { driveResults: results, driveBlockers: blockers, driveRows: rows, mountedDisks: mounted,
    el: { driveActions: list }, isLocked: () => locked, document: { createElement: element },
    api: () => new Promise((resolve) => { respond = resolve; }), pollJob: async () => {}, buildBlockersBox: () => element(),
  };
  vm.createContext(ctx);
  vm.runInContext(source.slice(begin, end) + "\nthis.render = renderDriveActions; this.key = driveKey;", ctx);
  return { ctx, list, results, blockers, respond: (value) => respond(value) };
}
const card = { wholeDisk: "disk7", uuid: "UUID-1", mountPoint: "/Volumes/Card", volumeName: "Card" };
const success = { drive: { message: "Safe to unplug" }, jobId: "job-1" };

test("a successful stop and eject retains confirmation while the job is locked", async () => {
  const { ctx, list, results, respond } = rig(true);
  ctx.render([card]);
  assert.equal(list.children[0].children[2].textContent, "Stop and eject");
  const pending = list.children[0].children[2].click();
  respond(success); await pending;
  assert.equal(results.get("disk7:uuid-1").state, "safe");
  assert.equal(list.children[0].children[1].textContent, "Safe to unplug");
  ctx.render([]);
  assert.equal(list.children[0].children[1].textContent, "Safe to unplug");
});

test("a refresh during a slow eject preserves the confirmed result in the current row", async () => {
  const { ctx, list, results, respond } = rig();
  ctx.render([card]);
  const pending = list.children[0].children[2].click();
  ctx.render([card]);
  assert.equal(list.children[0].children[1].textContent, "Stopping");
  respond(success); await pending;
  assert.equal(results.get("disk7:uuid-1").state, "safe");
  assert.equal(list.children[0].children[1].textContent, "Safe to unplug");
  ctx.render([]);
  assert.equal(list.children[0].children[1].textContent, "Safe to unplug");
});

test("a slow eject still shows confirmation if its drive disappeared during refresh", async () => {
  const { ctx, results, respond } = rig();
  ctx.render([card]); const pending = ctx.el.driveActions.children[0].children[2].click();
  ctx.render([]); respond(success); await pending;
  assert.equal(results.get("disk7:uuid-1").state, "safe");
  assert.equal(ctx.el.driveActions.children.at(-1).children[1].textContent, "Safe to unplug");
});

test("a new mounted card reusing the disk number never inherits the stale confirmation", async () => {
  for (const locked of [false, true]) {
    const { ctx, list, results, blockers, respond } = rig(locked);
    ctx.render([card]); const pending = list.children[0].children[2].click(); respond(success); await pending;
    blockers.set("disk9:old", { blockers: [] });
    ctx.render([{ ...card, uuid: "UUID-2" }]);
    assert.equal(list.children[0].children[1].textContent, "Ready");
    assert.equal(results.size, 0); assert.equal(blockers.size, 0);
    assert.equal(ctx.key({ wholeDisk: "disk7" }), "disk7");
  }
});

test("a replacement mounted while the old eject is pending cannot receive its confirmation", async () => {
  const { ctx, list, results, respond } = rig();
  ctx.render([card]); const pending = list.children[0].children[2].click();
  ctx.render([{ ...card, uuid: "UUID-2" }]); respond(success); await pending;
  assert.equal(results.size, 0);
  assert.equal(list.children[0].children[1].textContent, "Ready");
});
