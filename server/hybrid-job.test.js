"use strict";
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const volumes = require("./volumes");

test("check and saved-job APIs bind an unambiguous mounted destination", async (t) => {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ditcopy-bind-")));
  const src = path.join(work, "source");
  const mount = path.join(work, "test volume");
  const dest = path.join(mount, "new", "backup");
  fs.mkdirSync(src);
  fs.mkdirSync(mount);
  fs.writeFileSync(path.join(src, "clip"), "synthetic media");
  const volumeUuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const row = { mount, filesystem: "fixture", volumeUuid, totalBytes: 4096, availBytes: 4096 };
  const listing = [row];
  t.mock.method(volumes, "loadDf", async () => listing);
  const previous = process.env.DITCOPY_DATA;
  process.env.DITCOPY_DATA = path.join(work, "data");
  const { server } = require("./server");
  if (previous === undefined) delete process.env.DITCOPY_DATA;
  else process.env.DITCOPY_DATA = previous;
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(work, { recursive: true });
  });
  await once(server, "listening");

  const post = async (route, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const fields = { src: [src], dest: [dest] };
  const binding = { path: dest, identity: `volume-uuid:${volumeUuid}`, root: mount, name: path.basename(mount) };
  const check = await post("/api/check", fields);
  assert.equal(check.status, 200);
  assert.deepEqual(check.body.errors, []);
  assert.deepEqual(check.body.volumeBindings, [binding]);

  const saved = await post("/api/saved-jobs", { ...fields, name: "fixture", parallelSmall: false });
  assert.equal(saved.status, 201);
  assert.equal(saved.body.job.parallelSmall, false);
  assert.deepEqual(saved.body.job.volumeBindings, [binding]);

  listing.push({ ...row, mount: path.join(work, "cloned UUID"), filesystem: "second fixture" });
  const ambiguous = await post("/api/check", fields);
  assert.match(ambiguous.body.errors.join("|"), /Volume identity is ambiguous/);
  assert.deepEqual(ambiguous.body.volumeBindings, []);
  listing.splice(0);
  const disconnected = await post("/api/check", { ...fields, volumeBindings: [binding] });
  assert.match(disconnected.body.errors.join("|"), /Selected volume changed or is unavailable/);
});

test("parallelSmall defaults on, can be disabled, and sets the engine flag", () => {
  const { normalizeJobBody, buildEngineArgs } = require("./server");
  const fields = { src: ["card"], dest: ["backup"] };
  const hybrid = normalizeJobBody(fields);
  const serial = normalizeJobBody({ ...fields, parallelSmall: false });
  assert.equal(hybrid.parallelSmall, true);
  assert.equal(serial.parallelSmall, false);
  assert(buildEngineArgs({ ...hybrid, id: "hybrid" }, hybrid.src, hybrid.dest).includes("--parallel-small"));
  assert(!buildEngineArgs({ ...serial, id: "serial" }, serial.src, serial.dest).includes("--parallel-small"));
});
