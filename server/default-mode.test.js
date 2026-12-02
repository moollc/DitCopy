"use strict";
// Run: node --test server/default-mode.test.js
// End to end with the real engine: a job that names no mode skips files already at the destination (noexist), and force still overwrites.
// Skipped when the engine has not been built (cargo build --release in engine/).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const platform = require("./platform");

const ROOT = path.join(__dirname, "..");
const engine = platform.defaultEnginePath(ROOT);
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function request(port, method, route, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const headers = payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {};
    const req = http.request({ host: "127.0.0.1", port, path: route, method, headers }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => { try { resolve({ status: res.statusCode, json: JSON.parse(text) }); } catch { resolve({ status: res.statusCode, json: null }); } });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function run(port, body) {
  const job = await request(port, "POST", "/api/jobs", { hash: "xxh3", verify: true, ...body });
  assert.ok(job.json && job.json.id, JSON.stringify(job.json));
  let state;
  for (let i = 0; i < 120; i++) {
    state = (await request(port, "GET", `/api/jobs/${job.json.id}`)).json;
    if (state && !["running", "queued", "pausing", "stopping"].includes(state.status)) break;
    await sleep(250);
  }
  assert.equal(state.status, "done", JSON.stringify(state.error || state.summary));
  return { created: job.json, state };
}

test("a job with no mode skips files already present, and force still overwrites them", { skip: !fs.existsSync(engine) && "the engine is not built" }, async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "ditcopy-defmode-"));
  const port = await freePort();
  const env = { ...process.env, DITCOPY_PORT: String(port), DITCOPY_DATA: path.join(work, "data"), DITCOPY_ENGINE: engine, OPEN_BROWSER: "0" };
  const ditcopy = (cmd) => spawnSync(process.execPath, [path.join(ROOT, "ditcopy.js"), cmd], { env, encoding: "utf8", timeout: 60000 });
  try {
    const src = path.join(work, "card");
    fs.mkdirSync(path.join(src, "CLIP"), { recursive: true });
    fs.writeFileSync(path.join(src, "CLIP", "one.mxf"), "new bytes");
    fs.writeFileSync(path.join(src, "CLIP", "two.mxf"), "second");
    const dest = path.join(work, "dest");
    const existing = path.join(dest, "card", "CLIP", "one.mxf");
    fs.mkdirSync(path.dirname(existing), { recursive: true });
    fs.writeFileSync(existing, "old bytes");
    assert.equal(ditcopy("start").status, 0);

    const first = await run(port, { src: [src], dest: [dest] }); // no mode named
    assert.equal(first.state.mode, "noexist", "the job record carries the default mode");
    assert.equal(fs.readFileSync(existing, "utf8"), "old bytes", "the file already at the destination is not overwritten");
    assert.equal(fs.readFileSync(path.join(dest, "card", "CLIP", "two.mxf"), "utf8"), "second", "files that are missing are still copied");

    const forced = await run(port, { src: [src], dest: [dest], mode: "force" });
    assert.equal(forced.state.mode, "force", "force stays selectable");
    assert.equal(fs.readFileSync(existing, "utf8"), "new bytes", "force overwrites");
  } finally {
    ditcopy("stop");
    fs.rmSync(work, { recursive: true, force: true });
  }
});
