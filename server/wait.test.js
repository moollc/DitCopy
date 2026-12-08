"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");
const cli = path.join(__dirname, "..", "ditcopy.js");

function launch(port, id) {
  const child = spawn(process.execPath, [cli, "wait", id], { env: { ...process.env, DITCOPY_PORT: String(port) } });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  return new Promise((resolve, reject) => { child.on("error", reject); child.on("close", (code) => resolve({ code, output })); });
}

test("wait handles an SSE completion, the subscribe race, and failures", async () => {
  for (const scenario of ["event", "race", "failed", "incomplete", "incomplete-event", "unverified", "missing"]) {
    let reads = 0, stream;
    const done = { id: "job-1", status: "done", verify: true, summary: { errors: 0 }, destination_results: [{ status: "verified" }] };
    const server = http.createServer((req, res) => {
      if (req.url === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write(": connected\n\n"); stream = res;
        if (["event", "incomplete-event"].includes(scenario)) setImmediate(() => { stream.write('event: job-finished\ndata: {"id":"job-1","status":"done"}\n\n'); });
      } else {
        reads++;
        const value = scenario === "missing" ? {} : scenario === "failed" ? { ...done, status: "done_with_errors" }
          : (scenario === "incomplete" || (scenario === "incomplete-event" && reads >= 3)) ? { ...done, status: "incomplete" }
          : scenario === "unverified" ? { ...done, verify: false }
            : ((scenario === "race" && reads >= 2) || (scenario === "event" && reads >= 3)) ? done : { id: "job-1", status: "running" };
        res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(value));
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const result = await launch(server.address().port, "job-1");
      assert.equal(result.code, ["event", "race"].includes(scenario) ? 0 : 1, `${scenario}: ${result.output}`);
      if (result.code === 0) assert.match(result.output, /verified/);
      if (scenario.startsWith("incomplete")) assert.match(result.output, /incomplete.*not verified/);
    } finally { if (stream) stream.destroy(); await new Promise((resolve) => server.close(resolve)); }
  }
});
