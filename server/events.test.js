"use strict";
// Run: node --test server/events.test.js
// End to end with the real engine: an open page listening on /api/events is told at once when a job starts and when it ends,
// and a page that leaves is forgotten. Skipped when the engine has not been built (cargo build --release in engine/).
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

/** Open /api/events and collect what arrives. waitFor resolves once the collected text matches, or fails after a timeout. */
function listen(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/events" }, (res) => {
      let text = "";
      const waiters = [];
      res.setEncoding("utf8");
      res.on("data", (d) => { text += d; for (const w of waiters.slice()) w.check(); });
      resolve({
        status: res.statusCode,
        type: res.headers["content-type"],
        text: () => text,
        close: () => req.destroy(),
        waitFor: (re, ms = 20000) => new Promise((ok, no) => {
          const w = { check: () => { const m = text.match(re); if (m) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(t); ok(m); } } };
          const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); no(new Error(`no ${re} in: ${text}`)); }, ms);
          waiters.push(w);
          w.check();
        }),
      });
    });
    req.on("error", reject);
  });
}

test("an open page is told when a job starts and when it ends", { skip: !fs.existsSync(engine) && "the engine is not built" }, async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "ditcopy-events-"));
  const port = await freePort();
  const env = { ...process.env, DITCOPY_PORT: String(port), DITCOPY_DATA: path.join(work, "data"), DITCOPY_ENGINE: engine, OPEN_BROWSER: "0" };
  const ditcopy = (cmd) => spawnSync(process.execPath, [path.join(ROOT, "ditcopy.js"), cmd], { env, encoding: "utf8", timeout: 60000 });
  let first;
  let second;
  try {
    const src = path.join(work, "card");
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, "a.mxf"), "clip");
    assert.equal(ditcopy("start").status, 0);

    first = await listen(port);
    second = await listen(port);
    assert.equal(first.status, 200);
    assert.match(first.type, /^text\/event-stream/);
    await first.waitFor(/: connected/);

    // a job started from the API, with no page involved, reaches both open pages
    const job = await request(port, "POST", "/api/jobs", { src: [src], dest: [path.join(work, "dest")], hash: "xxh3", verify: true });
    assert.equal(job.status, 201, JSON.stringify(job.json));
    for (const page of [first, second]) {
      const started = await page.waitFor(/event: job-started\ndata: (\{[^\n]*\})/);
      assert.equal(JSON.parse(started[1]).id, job.json.id, "the event names the job that was created");
    }
    const ended = await first.waitFor(/event: job-finished\ndata: (\{[^\n]*\})/);
    assert.equal(JSON.parse(ended[1]).id, job.json.id);
    assert.equal(JSON.parse(ended[1]).status, "done");

    // a page that closes is dropped: the server keeps working and the other page still hears the next job
    second.close();
    const next = await request(port, "POST", "/api/jobs", { src: [src], dest: [path.join(work, "dest2")], hash: "xxh3", verify: true });
    assert.equal(next.status, 201);
    await first.waitFor(new RegExp(`event: job-started\\ndata: \\{[^\\n]*${next.json.id}`));
  } finally {
    if (first) first.close();
    if (second) second.close();
    ditcopy("stop");
    fs.rmSync(work, { recursive: true, force: true });
  }
});
