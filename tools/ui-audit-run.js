#!/usr/bin/env node
"use strict";
// Runs tools/ui-audit.js against the real page in a real Chrome, in three states: idle, after a finished copy (every panel
// opened), and in a narrow window. Starts and stops its own DitCopy server on a spare port. Exit 1 on any violation.
//   node tools/ui-audit-run.js [--show]      (--show prints every violation, otherwise the first 12)
// Needs Chrome, Chromium or Edge installed and `npm install --prefix tools` once. CI does both.
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const audit = fs.readFileSync(path.join(__dirname, "ui-audit.js"), "utf8");
const show = process.argv.includes("--show");

function chrome() {
  const candidates = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"];
  return candidates.find((c) => c && fs.existsSync(c));
}
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

async function main() {
  const exe = chrome();
  if (!exe) { console.error("UI AUDIT FAILED: no Chrome, Chromium or Edge found (set CHROME_PATH)"); process.exit(2); }
  let puppeteer;
  try { puppeteer = require("puppeteer-core"); } catch { console.error("UI AUDIT FAILED: run `npm install --prefix tools` first"); process.exit(2); }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "ditcopy-ui-audit-"));
  const port = await freePort();
  const env = { ...process.env, DITCOPY_PORT: String(port), DITCOPY_DATA: path.join(work, "data"), OPEN_BROWSER: "0" };
  const run = (cmd) => spawnSync(process.execPath, [path.join(ROOT, "ditcopy.js"), cmd], { env, encoding: "utf8", timeout: 60000 });
  const started = run("start");
  if (started.status !== 0) { console.error("UI AUDIT FAILED: the server did not start\n" + started.stdout + started.stderr); process.exit(2); }
  // a small real card to copy, so the finished state has content in every panel
  const src = path.join(work, "card");
  fs.mkdirSync(path.join(src, "CLIP"), { recursive: true });
  for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(src, "CLIP", `C000${i}.MXF`), Buffer.alloc(200000 * i, i));
  const base = `http://127.0.0.1:${port}`;
  let failed = false;
  const browser = await puppeteer.launch({ executablePath: exe, headless: "new", args: ["--no-sandbox", "--disable-gpu"] });
  try {
    const page = await browser.newPage();
    const report = async (label) => {
      const r = await page.evaluate(audit);
      const list = show ? r.violations : r.violations.slice(0, 12);
      console.log(`${r.violations.length ? "FAIL" : "ok  "} ${label}: ${r.checked.controls} controls, ${r.checked.textBlocks} text blocks, window ${r.checked.window}, ${r.violations.length} violation(s)`);
      for (const v of list) console.log(`       ${v.rule}  ${v.what}  ${v.detail}`);
      if (r.violations.length > list.length) console.log(`       ... ${r.violations.length - list.length} more (run with --show)`);
      if (r.violations.length) failed = true;
    };
    await page.setViewport({ width: 1294, height: 836 });
    await page.goto(base, { waitUntil: "networkidle0" });
    await report("idle, 1294x836");

    // run a real copy through the page, then audit with every panel opened
    await page.evaluate((s, d) => {
      document.getElementById("src").value = s;
      document.getElementById("dest").value = d;
      document.getElementById("src").dispatchEvent(new Event("input", { bubbles: true }));
    }, src, path.join(work, "backup"));
    await page.evaluate(() => document.getElementById("btn-run").click());
    await page.waitForFunction(() => /Done|Failed/.test(document.getElementById("state-line").textContent), { timeout: 60000 });
    await page.evaluate(() => document.querySelectorAll("details").forEach((d) => (d.open = true)));
    await report("after a finished copy, all panels open");

    await page.setViewport({ width: 800, height: 700 });
    await report("narrow window, 800x700");
  } finally {
    await browser.close();
    run("stop");
    fs.rmSync(work, { recursive: true, force: true });
  }
  console.log(failed ? "ui audit: problems reported above" : "ui audit: clean");
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error("UI AUDIT FAILED: " + e.message); process.exit(2); });
