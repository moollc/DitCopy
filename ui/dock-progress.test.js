const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const source = fs.readFileSync(require.resolve("./app.js"), "utf8");

test("job progress is sent to the native dock bridge and favicon ring", () => {
  assert.match(source, /window\.webkit\?\.messageHandlers\?\.dockProgress\?\.postMessage\(\{ active, progress: value \}\)/);
  assert.match(source, /faviconLink\.href = canvas\.toDataURL\("image\/png"\)/);
  assert.match(source, /if \(!active\) \{ faviconLink\.href = originalFavicon; return; \}/);
  assert.match(source, /dockActive = \["running", "queued", "pausing", "stopping", "verifying"\]/);
  assert.match(source, /copied_files \|\| 0\).*skipped_files \|\| 0/);
  assert.match(source, /context\.arc\(32, 32, 29, -Math\.PI \/ 2/);
});
