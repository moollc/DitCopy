"use strict";
// The leak lint (tools/eslint/leak-rules.mjs) must keep catching leaks. A lint that silently finds nothing is worse than none.
// Run: node --test server/lint-rules.test.js     (skipped when the tools are not installed: npm install --prefix tools)
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const ESLINT = path.join(ROOT, "tools", "node_modules", ".bin", process.platform === "win32" ? "eslint.cmd" : "eslint");
const CONFIG = path.join(ROOT, "tools", "eslint", "eslint.config.mjs");
const have = fs.existsSync(ESLINT);

function lint(source) {
  // The file must sit under server/ for the config to apply the leak rules to it.
  const file = path.join(ROOT, "server", `_lint_probe_${process.pid}.js`);
  fs.writeFileSync(file, source);
  try {
    const r = spawnSync(ESLINT, ["-c", CONFIG, "-f", "json", file], { encoding: "utf8", shell: process.platform === "win32" });
    const messages = JSON.parse(r.stdout)[0].messages;
    return messages.map((m) => m.ruleId);
  } finally {
    fs.unlinkSync(file);
  }
}

const LEAKY = `
const { spawn } = require("child_process");
const fs = require("fs");
const seen = new Map();
function run(x) {
  seen.set(x, 1);
  spawn("sleep", ["1"]);
  const fd = fs.openSync("/tmp/x", "a");
  setInterval(() => run(1), 1000);
  fs.writeSync(fd, "x");
}
module.exports = run;
`;

const CLEAN = `
const { spawn } = require("child_process");
const fs = require("fs");
const seen = new Map();
function run(x) {
  seen.set(x, 1); seen.delete(x);
  spawn("sleep", ["1"]).on("error", () => {}).unref();
  const fd = fs.openSync("/tmp/x", "a");
  fs.closeSync(fd);
  const t = setInterval(() => run(1), 1000);
  t.unref();
}
module.exports = run;
`;

test("the leak rules report an unmanaged child, descriptor, timer and growing collection", { skip: !have }, () => {
  const rules = lint(LEAKY);
  for (const id of ["leak/leak-spawn", "leak/leak-open", "leak/leak-timer", "leak/leak-grows"]) assert.ok(rules.includes(id), `${id} was not reported: ${rules}`);
});

test("the same code, managed properly, is clean", { skip: !have }, () => {
  assert.deepStrictEqual(lint(CLEAN), []);
});

test("a leak-ok note with a reason silences exactly its line", { skip: !have }, () => {
  const rules = lint(LEAKY.replace('const seen = new Map();', 'const seen = new Map(); // leak-ok: test').replace('setInterval(() => run(1), 1000);', 'setInterval(() => run(1), 1000); // leak-ok: test'));
  assert.ok(!rules.includes("leak/leak-grows") && !rules.includes("leak/leak-timer"));
  assert.ok(rules.includes("leak/leak-spawn"));
});

test("CI runs the lint and the page audit", () => {
  const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  assert.match(ci, /eslint -c tools\/eslint\/eslint\.config\.mjs/);
  assert.match(ci, /tools\/ui-audit-run\.js/);
});
