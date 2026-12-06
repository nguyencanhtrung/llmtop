import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, MAX_AUTO_SCAN_SEC, MIN_AUTO_SCAN_SEC, normalizeAutoScan, saveAutoScan } from "../src/config.mjs";
import { promptAutoScanSetup } from "../src/process.mjs";
import { scan } from "../src/scan.mjs";
import { serve } from "../src/serve.mjs";
import { assistant, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

test("normalizeAutoScan validates defaults, bounds, and invalid inputs", () => {
  assert.deepEqual(normalizeAutoScan(undefined), { enabled: false, intervalSec: 60 });
  assert.deepEqual(normalizeAutoScan({}), { enabled: false, intervalSec: 60 });
  assert.deepEqual(normalizeAutoScan({ enabled: true, intervalSec: MIN_AUTO_SCAN_SEC }), { enabled: true, intervalSec: MIN_AUTO_SCAN_SEC });
  assert.deepEqual(normalizeAutoScan({ enabled: false, intervalSec: MAX_AUTO_SCAN_SEC }), { enabled: false, intervalSec: MAX_AUTO_SCAN_SEC });

  assert.throws(() => normalizeAutoScan(null), /must be an object/);
  assert.throws(() => normalizeAutoScan([]), /must be an object/);
  assert.throws(() => normalizeAutoScan({ enabled: "yes" }), /must be a boolean/);
  assert.throws(() => normalizeAutoScan({ intervalSec: MIN_AUTO_SCAN_SEC - 1 }), /between 15 and 86400/);
  assert.throws(() => normalizeAutoScan({ intervalSec: MAX_AUTO_SCAN_SEC + 1 }), /between 15 and 86400/);
  assert.throws(() => normalizeAutoScan({ intervalSec: 30.5 }), /integer/);
});

test("saveAutoScan writes config.json atomically and preserves unrelated keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-autoscan-cfg-"));
  try {
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({ port: 4444, allowedHosts: ["dash.local"] }, null, 2));
    const config = loadConfig(configPath);
    assert.equal(config.autoScanConfigured, false);
    assert.deepEqual(config.autoScan, { enabled: false, intervalSec: 60 });

    const saved = saveAutoScan(config, { enabled: true, intervalSec: 120 });
    assert.deepEqual(saved, { enabled: true, intervalSec: 120 });

    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(raw.port, 4444);
    assert.deepEqual(raw.allowedHosts, ["dash.local"]);
    assert.deepEqual(raw.autoScan, { enabled: true, intervalSec: 120 });

    const reloaded = loadConfig(configPath);
    assert.equal(reloaded.autoScanConfigured, true);
    assert.deepEqual(reloaded.autoScan, { enabled: true, intervalSec: 120 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("promptAutoScanSetup handles non-TTY, already configured, and interactive answers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-autoscan-prompt-"));
  try {
    const configPath = join(dir, "config.json");
    const nonTty = loadConfig(configPath);
    const out = { write: () => {} };
    assert.deepEqual(await promptAutoScanSetup(nonTty, { input: { isTTY: false }, out }), { enabled: false, intervalSec: 60 });
    assert.equal(nonTty.autoScanConfigured, false);

    // Interactive "n" saves disabled explicitly so prompt does not repeat.
    const c1 = loadConfig(configPath);
    const r1 = await promptAutoScanSetup(c1, { out, ask: async () => "n" });
    assert.deepEqual(r1, { enabled: false, intervalSec: 60 });
    assert.equal(c1.autoScanConfigured, true);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")).autoScan, { enabled: false, intervalSec: 60 });

    // Already configured skips prompt.
    let called = false;
    const c2 = loadConfig(configPath);
    await promptAutoScanSetup(c2, { out, ask: async () => { called = true; return "y"; } });
    assert.equal(called, false);

    // Interactive "y" + "120" enables with 120s.
    const c3 = { ...loadConfig(configPath), autoScanConfigured: false };
    const answers3 = ["y", "120"];
    const r3 = await promptAutoScanSetup(c3, { out, ask: async () => answers3.shift() });
    assert.deepEqual(r3, { enabled: true, intervalSec: 120 });
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")).autoScan, { enabled: true, intervalSec: 120 });

    // Interactive "y" + empty defaults to 60s.
    const c4 = { ...loadConfig(configPath), autoScanConfigured: false };
    const answers4 = ["yes", ""];
    const r4 = await promptAutoScanSetup(c4, { out, ask: async () => answers4.shift() });
    assert.deepEqual(r4, { enabled: true, intervalSec: 60 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serve exposes GET/POST /api/settings, validates CSRF/bounds, and runs local-only auto-scan", async (t) => {
  const home = makeHome();
  const configPath = join(home.dir, "config.json");
  writeFileSync(configPath, JSON.stringify({
    data: home.data,
    providers: { claude: { transcripts: home.transcripts } },
    machines: { box: { host: "nonexistent.invalid", archive: join(home.dir, "box-archive") } },
  }, null, 2));
  writeTranscript(home.transcripts, "synthetic", sid(700), [
    user("2026-11-01T01:00:00Z", "hello", { cwd: home.dir }),
    assistant("2026-11-01T01:00:05Z", "700-a", { input_tokens: 10, output_tokens: 5 }, { rec: { cwd: home.dir } }),
  ]);

  const config = loadConfig(configPath);
  await scan(config);
  let scanCount = 0;
  let lastMachines = null;
  const server = await serve(config, {
    port: 0,
    onScan: (_t, machines) => {
      scanCount += 1;
      lastMachines = machines;
    },
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const initial = await fetch(`${base}/api/data`).then((r) => r.json());
    assert.deepEqual(initial.autoScan, { enabled: false, intervalSec: 60 });

    const settingsGet = await fetch(`${base}/api/settings`).then((r) => r.json());
    assert.deepEqual(settingsGet.autoScan, { enabled: false, intervalSec: 60 });

    // Foreign POST without x-llmtop header is rejected.
    const foreignRes = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ autoScan: { enabled: true, intervalSec: 60 } }),
    });
    assert.equal(foreignRes.status, 403);

    // Invalid bounds are rejected with 400.
    const badBounds = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-llmtop": "1" },
      body: JSON.stringify({ autoScan: { enabled: true, intervalSec: 5 } }),
    });
    assert.equal(badBounds.status, 400);

    // Invalid JSON is rejected with 400.
    const badJson = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-llmtop": "1" },
      body: "{bad",
    });
    assert.equal(badJson.status, 400);

    // Oversized body is rejected with 413.
    const tooBig = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-llmtop": "1" },
      body: JSON.stringify({ autoScan: { enabled: false, intervalSec: 60 }, pad: "x".repeat(9000) }),
    });
    assert.equal(tooBig.status, 413);

    // Hook setInterval with short delay using test mock to trigger periodic local-only scan immediately.
    const origSetInterval = globalThis.setInterval;
    let scheduledFn = null;
    t.mock.method(globalThis, "setInterval", (fn, ms, ...rest) => {
      if (ms === 30_000) scheduledFn = fn;
      return origSetInterval(fn, ms, ...rest);
    });

    const updated = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-llmtop": "1" },
      body: JSON.stringify({ autoScan: { enabled: true, intervalSec: 30 } }),
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(await updated.json(), { autoScan: { enabled: true, intervalSec: 30 } });
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")).autoScan, { enabled: true, intervalSec: 30 });
    assert.equal(typeof scheduledFn, "function");

    // Trigger the scheduled callback; it must scan locally and never invoke SSH machine sync.
    scheduledFn();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(scanCount, 1);
    assert.deepEqual(lastMachines, []);
  } finally {
    t.mock.restoreAll();
    await new Promise((resolve) => server.close(resolve));
  }
});
