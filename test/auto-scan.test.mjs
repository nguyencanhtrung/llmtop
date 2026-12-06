import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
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

test("saveAutoScan writes config.json atomically, preserves unrelated keys, symlinks, and file mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-autoscan-cfg-"));
  try {
    const targetPath = join(dir, "real-config.json");
    const linkPath = join(dir, "config.json");
    writeFileSync(targetPath, JSON.stringify({ port: 4444, allowedHosts: ["dash.local"] }, null, 2));
    chmodSync(targetPath, 0o600);
    symlinkSync(targetPath, linkPath);

    const config = loadConfig(linkPath);
    assert.equal(config.autoScanConfigured, false);
    assert.deepEqual(config.autoScan, { enabled: false, intervalSec: 60 });

    const saved = saveAutoScan(config, { enabled: true, intervalSec: 120 });
    assert.deepEqual(saved, { enabled: true, intervalSec: 120 });

    assert.equal(lstatSync(linkPath).isSymbolicLink(), true);
    assert.equal(statSync(targetPath).mode & 0o777, 0o600);

    const raw = JSON.parse(readFileSync(targetPath, "utf8"));
    assert.equal(raw.port, 4444);
    assert.deepEqual(raw.allowedHosts, ["dash.local"]);
    assert.deepEqual(raw.autoScan, { enabled: true, intervalSec: 120 });

    const reloaded = loadConfig(linkPath);
    assert.equal(reloaded.autoScanConfigured, true);
    assert.deepEqual(reloaded.autoScan, { enabled: true, intervalSec: 120 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("promptAutoScanSetup handles non-TTY, EOF, already configured, and interactive answers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-autoscan-prompt-"));
  try {
    const configPath = join(dir, "config.json");
    const nonTty = loadConfig(configPath);
    const out = { write: () => {} };
    assert.deepEqual(await promptAutoScanSetup(nonTty, { input: { isTTY: false }, out }), { enabled: false, intervalSec: 60 });
    assert.equal(nonTty.autoScanConfigured, false);

    // Closed stdin / Ctrl-D (EOF) resolves to default disabled instead of hanging.
    const eofIn = new PassThrough();
    eofIn.isTTY = true;
    const eofOut = new PassThrough();
    eofOut.isTTY = true;
    const cEof = loadConfig(configPath);
    eofIn.end();
    assert.deepEqual(await promptAutoScanSetup(cEof, { input: eofIn, out: eofOut }), { enabled: false, intervalSec: 60 });
    assert.equal(cEof.autoScanConfigured, true);

    // Interactive "n" saves disabled explicitly so prompt does not repeat.
    const c1 = { ...loadConfig(configPath), autoScanConfigured: false };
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

test("serve exposes POST /api/settings, validates CSRF/bounds, suppresses no-op logs, and runs local-only auto-scan", async (t) => {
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
  const server = await serve(config, {
    port: 0,
    onScan: () => {
      scanCount += 1;
    },
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const initial = await fetch(`${base}/api/data`).then((r) => r.json());
    assert.deepEqual(initial.autoScan, { enabled: false, intervalSec: 60 });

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

    // Hook setInterval/clearInterval to trigger periodic local-only scan deterministically.
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    let scheduledFn = null;
    let scheduledHandle = null;
    let cleared = false;
    t.mock.method(globalThis, "setInterval", (fn, ms, ...rest) => {
      const h = origSetInterval(fn, ms, ...rest);
      if (ms === 30_000) {
        scheduledFn = fn;
        scheduledHandle = h;
      }
      return h;
    });
    t.mock.method(globalThis, "clearInterval", (h) => {
      if (h && h === scheduledHandle) cleared = true;
      return origClearInterval(h);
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

    // No-op tick must NOT call onScan (keeps serve.log quiet).
    scheduledFn();
    await fetch(`${base}/api/data`).then((r) => r.json());
    assert.equal(scanCount, 0);

    // Append new session, trigger tick, wait for /api/data (serialized behind scan).
    writeTranscript(home.transcripts, "synthetic", sid(701), [
      user("2026-11-01T02:00:00Z", "second", { cwd: home.dir }),
      assistant("2026-11-01T02:00:05Z", "701-a", { input_tokens: 10, output_tokens: 5 }, { rec: { cwd: home.dir } }),
    ]);
    scheduledFn();
    const after = await fetch(`${base}/api/data`).then((r) => r.json());
    assert.equal(scanCount, 1);
    assert.equal(after.sessions.length, 2);
    assert.equal(after.machines[0].lastAttempt, null);

    // Disabling clears the active interval timer.
    const disabled = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-llmtop": "1" },
      body: JSON.stringify({ autoScan: { enabled: false, intervalSec: 30 } }),
    });
    assert.equal(disabled.status, 200);
    assert.equal(cleared, true);
  } finally {
    t.mock.restoreAll();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("auto-scan deduplicates persistent errors across ticks without calling onScan", async (t) => {
  const home = makeHome();
  const configPath = join(home.dir, "config.json");
  const badPrices = join(home.dir, "prices.md");
  writeFileSync(badPrices, "| model | input |\n| --- | --- |\n| bad-row-missing-cols |\n");
  writeFileSync(configPath, JSON.stringify({
    data: home.data,
    prices: badPrices,
    providers: { claude: { transcripts: home.transcripts } },
  }, null, 2));
  writeTranscript(home.transcripts, "synthetic", sid(702), [
    user("2026-11-01T01:00:00Z", "hello", { cwd: home.dir }),
    assistant("2026-11-01T01:00:05Z", "702-a", { input_tokens: 10, output_tokens: 5 }, { rec: { cwd: home.dir } }),
  ]);

  const config = loadConfig(configPath);
  await scan(config);
  let scanCount = 0;
  const server = await serve(config, {
    port: 0,
    onScan: () => {
      scanCount += 1;
    },
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const origSetInterval = globalThis.setInterval;
    let scheduledFn = null;
    t.mock.method(globalThis, "setInterval", (fn, ms, ...rest) => {
      const h = origSetInterval(fn, ms, ...rest);
      if (ms === 30_000) scheduledFn = fn;
      return h;
    });
    const stderrLines = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    t.mock.method(process.stderr, "write", (chunk, ...rest) => {
      const text = String(chunk);
      if (text.includes("llmtop auto-scan")) {
        stderrLines.push(text);
        return true;
      }
      return origWrite(chunk, ...rest);
    });

    const res = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-llmtop": "1" },
      body: JSON.stringify({ autoScan: { enabled: true, intervalSec: 30 } }),
    });
    assert.equal(res.status, 200);
    assert.equal(typeof scheduledFn, "function");

    scheduledFn();
    await fetch(`${base}/api/data`).then((r) => r.json());
    const afterTick1 = stderrLines.length;
    assert.ok(afterTick1 >= 1);

    scheduledFn();
    await fetch(`${base}/api/data`).then((r) => r.json());

    assert.equal(scanCount, 0);
    assert.equal(stderrLines.length, afterTick1);
  } finally {
    t.mock.restoreAll();
    await new Promise((resolve) => server.close(resolve));
  }
});
