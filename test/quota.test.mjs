import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { quotaFromUsage } from "../src/providers/agy.mjs";
import { quotaFromStatusline } from "../src/providers/claude.mjs";
import { latestQuota, quotaFromEvent } from "../src/providers/codex.mjs";
import { mergeClaude, readQuota, refreshAgy, statuslineCommand, statuslineText } from "../src/quota.mjs";
import { serve } from "../src/serve.mjs";
import { makeHome } from "./fixtures/home.mjs";

const BIN = join(import.meta.dirname, "..", "bin", "llmtop.mjs");
const tmp = () => mkdtempSync(join(tmpdir(), "llmtop-quota-"));
const win = (m, u, r) => ({ windowMinutes: m, usedPercent: u, resetsAt: r });
// a Claude window carries the statusline key it came from
const KEYS = { 300: "five_hour", 10080: "seven_day" };
const kwin = (m, u, r, key = KEYS[m]) => ({ key, ...win(m, u, r) });
const claude = (...windows) => ({ id: "claude", updatedAt: 0, groups: [{ name: null, windows }], extras: {} });

test("claude: both windows, one window, none, unknown window", () => {
  const both = quotaFromStatusline({ rate_limits: { five_hour: { used_percentage: 31, resets_at: 1000 }, seven_day: { used_percentage: 13, resets_at: 2000 } }, cost: { total_cost_usd: 1.5 } }, 50);
  assert.deepEqual(both.groups[0].windows.map((w) => w.windowMinutes), [300, 10080]);
  assert.equal(both.extras.costUsd, 1.5);
  assert.equal(both.updatedAt, 50);
  assert.equal(statuslineText(both, 500), "5h 31% · 7d 13%");
  assert.equal(statuslineText(both, 1500), "5h reset · 7d 13%"); // the five-hour window ended at 1000
  assert.equal(quotaFromStatusline({ rate_limits: { seven_day: { used_percentage: 5 } } }).groups[0].windows.length, 1);
  assert.equal(quotaFromStatusline({ rate_limits: {} }), null);
  assert.equal(quotaFromStatusline({}), null);
  const odd = quotaFromStatusline({ rate_limits: { thirty_day: { used_percentage: 1, resets_at: 9 }, spend_limit: { used_percentage: 99 } } });
  assert.deepEqual(odd.groups[0].windows, [kwin(null, 1, 9, "thirty_day")]);
});

test("claude: a late older reading does not replace a newer one, a new window replaces the old", () => {
  const old = claude(kwin(300, 60, 1000), kwin(10080, 20, 9000));
  const late = mergeClaude(old, claude(kwin(300, 50, 1000), kwin(10080, 19, 8000)));
  assert.deepEqual(late.groups[0].windows, [kwin(300, 60, 1000), kwin(10080, 20, 9000)]); // same window: higher wins; earlier window: ignored
  const fresh = mergeClaude(old, claude(kwin(300, 3, 19000), kwin(10080, 30, 9000)));
  assert.deepEqual(fresh.groups[0].windows, [kwin(300, 3, 19000), kwin(10080, 30, 9000)]);
  assert.deepEqual(mergeClaude(null, claude(kwin(300, 1, null))).groups[0].windows, [kwin(300, 1, null)]);
  // a stored reset further away than the window is long is bad data: the real reading replaces it
  const bogus = mergeClaude({ ...claude(kwin(300, 12, 9999999999)), updatedAt: 1 }, { ...claude(kwin(300, 3, 1000)), updatedAt: 60 }, 500);
  assert.deepEqual(bogus.groups[0].windows, [kwin(300, 3, 1000)]);
  assert.equal(bogus.updatedAt, 60);
  // a late five-hour-only reading from an earlier window keeps the weekly window and the old date
  const dated = { ...claude(kwin(300, 60, 1000), kwin(10080, 20, 9000)), updatedAt: 1 };
  const replay = mergeClaude(dated, { ...claude(kwin(300, 30, 500)), updatedAt: 60 });
  assert.deepEqual(replay.groups[0].windows, [kwin(300, 60, 1000), kwin(10080, 20, 9000)]);
  assert.equal(replay.updatedAt, 1);
  // a lower reading of the same window is a delayed one: nothing changes, not even the date
  const lower = mergeClaude(dated, { ...claude(kwin(300, 30, 1000)), updatedAt: 60 });
  assert.deepEqual(lower.groups[0].windows, [kwin(300, 60, 1000), kwin(10080, 20, 9000)]);
  assert.equal(lower.updatedAt, 1);
  // a reading long after the stored one is still compared: a stale session cannot lower a figure
  const stale = mergeClaude(dated, { ...claude(kwin(300, 40, 1000), kwin(10080, 18, 9000)), updatedAt: 5000 });
  assert.deepEqual(stale.groups[0].windows, [kwin(300, 60, 1000), kwin(10080, 20, 9000)]);
  assert.equal(stale.updatedAt, 1);
  // a reading without a reset date belongs to the known window: lower is ignored, higher keeps the known reset
  const NOW = 500;
  assert.equal(mergeClaude(dated, { ...claude(kwin(300, 30, null)), updatedAt: 60 }, NOW).groups[0].windows[0].usedPercent, 60);
  assert.deepEqual(mergeClaude(dated, { ...claude(kwin(300, 65, null)), updatedAt: 60 }, NOW).groups[0].windows[0], kwin(300, 65, 1000));
  assert.deepEqual(mergeClaude(dated, { ...claude(kwin(300, 30, null)), updatedAt: 60 }, 2000).groups[0].windows[0], kwin(300, 30, null)); // that window is over
  // a five-hour-only reading of the current window keeps the weekly one and counts as new
  const partial = mergeClaude(dated, { ...claude(kwin(300, 70, 1000)), updatedAt: 60 });
  assert.deepEqual(partial.groups[0].windows, [kwin(300, 70, 1000), kwin(10080, 20, 9000)]);
  assert.equal(partial.updatedAt, 60);
  // a stored file of another shape is replaced by the next reading instead of blocking every save
  for (const bad of [{ groups: [{ windows: {} }] }, { groups: [{ windows: [null, 3] }] }, { groups: "x" }]) {
    assert.deepEqual(mergeClaude(bad, claude(kwin(300, 5, 100))).groups[0].windows, [kwin(300, 5, 100)]);
  }
  // two windows with names this code does not know stay apart
  const twin = claude(kwin(null, 40, 9, "seven_day_a"), kwin(null, 10, 9, "seven_day_b"));
  assert.deepEqual(mergeClaude(twin, claude(kwin(null, 40, 9, "seven_day_a"), kwin(null, 10, 9, "seven_day_b"))).groups[0].windows.map((w) => w.usedPercent), [40, 10]);
});

test("claude: legacy keyless windows merge by length and unknown-length keyless windows are dropped", () => {
  const legacy = { ...claude(win(300, 19, 1000), win(10080, 82, 9000), win(1440, 50, 5000)), updatedAt: 1 };
  const merged = mergeClaude(legacy, { ...claude(kwin(300, 7, 2000), kwin(10080, 80, 9000)), updatedAt: 60 }, 500);
  const wins = merged.groups[0].windows;
  assert.equal(wins.length, 2);
  assert.equal(wins[0].key, "five_hour");
  assert.equal(wins[0].windowMinutes, 300);
  assert.equal(wins[0].usedPercent, 7);
  assert.equal(wins[0].resetsAt, 2000);
  assert.equal(wins[1].key, "seven_day");
  assert.equal(wins[1].windowMinutes, 10080);
  assert.equal(wins[1].usedPercent, 82);
  assert.equal(wins[1].resetsAt, 9000);
  assert.equal(merged.updatedAt, 60);

  // stored keyless window also wins on later reset; keyless null-length window is dropped
  const legacyLater = { ...claude(win(300, 19, 2000), win(null, 10, 3000)), updatedAt: 1 };
  const kept = mergeClaude(legacyLater, { ...claude(kwin(300, 30, 1000)), updatedAt: 60 }, 500);
  assert.equal(kept.groups[0].windows.length, 1);
  assert.equal(kept.groups[0].windows[0].key, "five_hour");
  assert.equal(kept.groups[0].windows[0].windowMinutes, 300);
  assert.equal(kept.groups[0].windows[0].usedPercent, 19);
  assert.equal(kept.groups[0].windows[0].resetsAt, 2000);
  assert.equal(kept.updatedAt, 1);
});

test("claude: mixed snapshot with both keyless and keyed windows collapses duplicates by merge rule", () => {
  const mixed = { ...claude(kwin(300, 20, 2000), win(300, 90, 2000)), updatedAt: 1 };
  const merged = mergeClaude(mixed, { ...claude(kwin(300, 30, 2000)), updatedAt: 60 }, 500);
  assert.equal(merged.groups[0].windows.length, 1);
  assert.equal(merged.groups[0].windows[0].key, "five_hour");
  assert.equal(merged.groups[0].windows[0].windowMinutes, 300);
  assert.equal(merged.groups[0].windows[0].usedPercent, 90);
  assert.equal(merged.groups[0].windows[0].resetsAt, 2000);
  assert.equal(merged.updatedAt, 1);

  // reading containing only seven_day collapses the duplicate five_hour windows into one
  const only7d = mergeClaude(mixed, { ...claude(kwin(10080, 15, 9000)), updatedAt: 60 }, 500);
  assert.equal(only7d.groups[0].windows.length, 2);
  assert.equal(only7d.groups[0].windows[0].key, "five_hour");
  assert.equal(only7d.groups[0].windows[0].windowMinutes, 300);
  assert.equal(only7d.groups[0].windows[0].usedPercent, 90);
  assert.equal(only7d.groups[0].windows[0].resetsAt, 2000);
  assert.equal(only7d.groups[0].windows[1].key, "seven_day");
  assert.equal(only7d.groups[0].windows[1].windowMinutes, 10080);
  assert.equal(only7d.groups[0].windows[1].usedPercent, 15);
  assert.equal(only7d.groups[0].windows[1].resetsAt, 9000);
  assert.equal(only7d.updatedAt, 60);
});

test("claude: implausible stored duplicate never displaces a valid stored window in either order", () => {
  const valid = kwin(300, 90, 2000);
  const bogus = win(300, 20, 9999999999);
  const incoming = { ...claude(kwin(300, 30, 2000)), updatedAt: 60 };
  for (const windows of [[valid, bogus], [bogus, valid]]) {
    const merged = mergeClaude({ ...claude(...windows), updatedAt: 1 }, incoming, 500);
    assert.equal(merged.groups[0].windows.length, 1);
    assert.equal(merged.groups[0].windows[0].key, "five_hour");
    assert.equal(merged.groups[0].windows[0].windowMinutes, 300);
    assert.equal(merged.groups[0].windows[0].usedPercent, 90);
    assert.equal(merged.groups[0].windows[0].resetsAt, 2000);
    assert.equal(merged.updatedAt, 1);
  }
});

test("claude: unmatched implausible stored window is preserved when incoming omits its key", () => {
  const stored = { ...claude(kwin(300, 20, 9999999999)), updatedAt: 1 };
  const merged = mergeClaude(stored, { ...claude(kwin(10080, 10, 9000)), updatedAt: 60 }, 500);
  const wins = merged.groups[0].windows;
  assert.equal(wins.length, 2);
  assert.equal(wins[0].key, "five_hour");
  assert.equal(wins[0].windowMinutes, 300);
  assert.equal(wins[0].usedPercent, 20);
  assert.equal(wins[0].resetsAt, 9999999999);
  assert.equal(wins[1].key, "seven_day");
  assert.equal(wins[1].windowMinutes, 10080);
  assert.equal(wins[1].usedPercent, 10);
  assert.equal(wins[1].resetsAt, 9000);
  assert.equal(merged.updatedAt, 60);
});

const event = (at, rl) => JSON.stringify({ timestamp: at, payload: { type: "token_count", rate_limits: rl } });
const primary = (u) => ({ used_percent: u, window_minutes: 300, resets_at: 1 });
const rollout = (dir, name, ...lines) => {
  mkdirSync(join(dir, "2026", "01", "02"), { recursive: true });
  writeFileSync(join(dir, "2026", "01", "02", name), `${lines.join("\n")}\n`);
};

test("codex: windows, plan passes through, missing secondary, no limits", () => {
  const q = quotaFromEvent(JSON.parse(event("2026-01-02T03:04:05Z", { plan_type: "future-plan", primary: primary(31), secondary: { used_percent: 13, window_minutes: 10080, resets_at: 8 }, credits: { has_credits: false, unlimited: false, balance: "0" } })));
  assert.equal(q.plan, "future-plan");
  assert.equal(q.windows.length, 2);
  assert.equal(q.credits, "none");
  assert.equal(quotaFromEvent(JSON.parse(event("2026-01-02T03:04:05Z", { primary: primary(4), secondary: null }))).windows.length, 1);
  assert.deepEqual(quotaFromEvent(JSON.parse(event("2026-01-02T03:04:05Z", { primary: null, secondary: null }))).windows, []);
  assert.equal(quotaFromEvent({ payload: { type: "other" } }), null);
});

test("codex: credits with no balance give no credits line", () => {
  const q = quotaFromEvent(JSON.parse(event("2026-01-02T03:04:05Z", { primary: primary(1), credits: { has_credits: true, unlimited: false, balance: null } })));
  assert.equal(q.credits, null);
});

test("codex: the newest event by timestamp wins, not the newest file", () => {
  const dir = tmp();
  rollout(dir, "rollout-2026-01-02T10-00-00-b.jsonl", event("2026-01-02T10:00:00Z", { plan_type: "plus", primary: primary(80) }));
  rollout(dir, "rollout-2026-01-02T09-00-00-a.jsonl", event("2026-01-02T11:00:00Z", { plan_type: "plus", primary: primary(20) })); // older file name, later event
  const q = latestQuota(dir);
  assert.equal(q.groups[0].windows[0].usedPercent, 20);
  assert.equal(q.updatedAt, Date.parse("2026-01-02T11:00:00Z") / 1000);
});

test("codex: a credits-only newest event keeps the windows; more than five files; a long suffix; no data", () => {
  const dir = tmp();
  for (let i = 0; i < 8; i++) rollout(dir, `rollout-2026-01-02T0${i}-00-00-x.jsonl`, i === 0 ? event("2026-01-02T00:30:00Z", { plan_type: "pro", primary: primary(7), credits: { has_credits: true, unlimited: false, balance: "12" } }) : "{}");
  const q = latestQuota(dir);
  assert.equal(q.groups[0].windows[0].usedPercent, 7);
  assert.equal(q.plan, "pro");
  assert.equal(q.extras.credits, "12");
  const far = tmp(); // windows, 400 KiB of other records, then a credits-only event: the tail must grow to find the windows
  rollout(far, "rollout-a.jsonl", event("2026-01-02T00:10:00Z", { plan_type: "plus", primary: primary(5) }), JSON.stringify({ filler: "x".repeat(400 * 1024) }), event("2026-01-02T00:20:00Z", { credits: { has_credits: true, unlimited: false, balance: "9" } }));
  const f = latestQuota(far);
  assert.equal(f.groups[0].windows[0].usedPercent, 5);
  assert.equal(f.extras.credits, "9");
  assert.equal(latestQuota(join(dir, "none")), null);
  const split = tmp();
  rollout(split, "rollout-a.jsonl", event("2026-01-02T10:00:00Z", { primary: primary(33) }), event("2026-01-02T11:00:00Z", { credits: { has_credits: true, unlimited: false, balance: "4" } }));
  const s = latestQuota(split);
  assert.equal(s.groups[0].windows[0].usedPercent, 33); // the credits-only event is newer but carries no windows
  assert.equal(s.extras.credits, "4");
  const gap = tmp(); // windows, 5 MiB of other records, then credits: the tail grows until the windows turn up
  rollout(gap, "rollout-a.jsonl", event("2026-01-02T00:10:00Z", { plan_type: "plus", primary: primary(5) }), ...Array.from({ length: 5 }, () => JSON.stringify({ filler: "x".repeat(1024 * 1024) })), event("2026-01-02T00:20:00Z", { credits: { has_credits: true, unlimited: false, balance: "3" } }));
  rollout(gap, "rollout-b.jsonl", event("2026-01-02T00:05:00Z", { primary: primary(1) }));
  const g = latestQuota(gap); // 5 MiB apart, still in reach: the newer windows and the credits both come from the first file
  assert.equal(g.groups[0].windows[0].usedPercent, 5);
  assert.equal(g.updatedAt, Date.parse("2026-01-02T00:10:00Z") / 1000);
  assert.equal(g.extras.credits, "3");
  const only = tmp();
  rollout(only, "rollout-a.jsonl", event("2026-01-02T00:20:00Z", { credits: { has_credits: false } }));
  assert.equal(latestQuota(only), null);
});

test("agy: groups and buckets; untouched window has no reset time; malformed shapes give nothing", () => {
  const usage = { command: { data: { groups: [
    { name: "G1", buckets: [{ id: "g1-weekly", window: "weekly", remaining_fraction: 0.75, reset_time: "2026-01-02T00:00:00Z" }, { id: "g1-5h", window: "5h", remaining_fraction: 1, reset_time: "" }, null] },
    { name: "Empty", buckets: [] },
  ] } } };
  const p = quotaFromUsage(usage, 5);
  assert.equal(p.groups.length, 1);
  assert.deepEqual(p.groups[0].windows, [win(10080, 25, Date.parse("2026-01-02T00:00:00Z") / 1000), win(300, 0, null)]);
  for (const bad of [{}, { command: { data: { groups: "x" } } }, { command: { data: { groups: [{ buckets: null }, null] } } }]) assert.equal(quotaFromUsage(bad), null);
});

const script = (body) => {
  const p = join(tmp(), "agy");
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
};

test("agy refresh: success stores it; every failure rejects with 502 and keeps the last good snapshot", async () => {
  const data = tmp();
  const config = { data, providers: {} };
  const good = JSON.stringify({ command: { data: { groups: [{ name: "G", buckets: [{ id: "w", window: "weekly", remaining_fraction: 0.5, reset_time: "" }] }] } } });
  const p = await refreshAgy(config, { command: script(`echo '${good}'`) });
  assert.equal(p.groups[0].windows[0].usedPercent, 50);
  assert.equal(readQuota(config).providers[2].groups[0].name, "G");
  assert.equal((await refreshAgy(config, { command: script(`echo '${good}'`) })).id, "agy");
  const kept = readQuota(config).providers[2]; // the baseline is read after the last success, so a changed clock second cannot differ
  await assert.rejects(refreshAgy(config, { command: script("exit 3") }), (e) => e.quotaCode === "agy-failed");
  for (const body of ["echo 'not json'", "exit 3", `echo '{"command":{"data":{"groups":"x"}}}'`, `echo '{"command":{"data":{"groups":[{"buckets":null}]}}}'`]) {
    await assert.rejects(refreshAgy(config, { command: script(body) }), (e) => e.status === 502);
  }
  await assert.rejects(refreshAgy(config, { command: join(data, "missing") }), (e) => e.quotaCode === "agy-missing");
  assert.deepEqual(readQuota(config).providers[2], kept);
  const blocked = join(tmp(), "file");
  writeFileSync(blocked, "x");
  await assert.rejects(refreshAgy({ data: blocked }, { command: script(`echo '${good}'`) }), (e) => e.status === 502 && /cannot store/.test(e.message));
});

const env = (data) => ({ ...process.env, LLMTOP_DATA: data, LLMTOP_CONFIG: join(data, "none.json") });
const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 40, resets_at: 9999999999 } } });
const run = (data, stdin, ...args) => spawnSync(process.execPath, [BIN, "statusline", ...args], { input: stdin, encoding: "utf8", env: env(data) });

test("statusline: saves the snapshot, prints a line, --then keeps the other command's output exactly", () => {
  const data = tmp();
  assert.equal(run(data, input).stdout, "5h 40%\n");
  assert.equal(JSON.parse(readFileSync(join(data, "quota", "claude.json"), "utf8")).groups[0].windows[0].usedPercent, 40);
  assert.equal(run(data, input, "--then", "cat | wc -c | tr -d ' '").stdout, `${input.length}\n`);
  assert.deepEqual(readQuota({ data, providers: {} }).providers.map((p) => [p.id, p.status]), [["claude", "ok"], ["codex", "empty"], ["agy", "empty"]]);
});

test("statusline: --then output and input pass through as raw bytes", () => {
  const data = tmp();
  const r = spawnSync(process.execPath, [BIN, "statusline", "--then", "printf '\\377\\000ok'; cat >/dev/null"], { input: Buffer.from(input), env: env(data) });
  assert.deepEqual([...r.stdout], [0xff, 0x00, 0x6f, 0x6b]);
});

test("statusline: parallel sessions keep a valid reading; highest re-sent wins", async () => {
  const data = tmp();
  const snapFile = join(data, "quota", "claude.json");
  const readings = [10, 70, 30, 55, 20, 65, 5, 40];
  const at = (u) => JSON.stringify({ rate_limits: { five_hour: { used_percentage: u, resets_at: 99 } } });
  const spawnOne = (u) => new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, "statusline"], { env: env(data), stdio: ["pipe", "ignore", "ignore"] });
    c.on("close", resolve);
    c.stdin.end(at(u));
  });
  await Promise.all(readings.map(spawnOne));
  // Contention past the 200 ms lock budget may drop some readings, but at least one writer succeeds.
  const snap = JSON.parse(readFileSync(snapFile, "utf8"));
  assert.ok(readings.includes(snap.groups[0].windows[0].usedPercent));
  // Sending the highest reading without contention ends at 70, and a lower one does not replace it.
  assert.equal(run(data, at(70)).status, 0);
  assert.equal(JSON.parse(readFileSync(snapFile, "utf8")).groups[0].windows[0].usedPercent, 70);
  assert.equal(run(data, at(40)).status, 0);
  assert.equal(JSON.parse(readFileSync(snapFile, "utf8")).groups[0].windows[0].usedPercent, 70);
});

test("statusline: a held lock skips saving, prints its own reading, and a later call saves it", async () => {
  const { withLock } = await import("../src/lock.mjs");
  const data = tmp();
  const snapFile = join(data, "quota", "claude.json");
  const at = (u) => JSON.stringify({ rate_limits: { five_hour: { used_percentage: u, resets_at: 9999999999 } } });
  assert.equal(run(data, at(40)).status, 0);
  const before = readFileSync(snapFile, "utf8");
  await withLock(join(data, "quota", "claude.lock"), async () => {
    const r = await new Promise((resolve) => {
      const c = spawn(process.execPath, [BIN, "statusline"], { env: env(data), stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      c.stdout.on("data", (d) => { out += d; });
      c.on("close", (code) => resolve({ code, out }));
      c.stdin.end(at(65));
    });
    assert.equal(r.code, 0);
    assert.equal(r.out, "5h 65%\n");
    assert.equal(readFileSync(snapFile, "utf8"), before);
  });
  const after = run(data, at(65));
  assert.equal(after.status, 0);
  assert.equal(after.stdout, "5h 65%\n");
  assert.equal(JSON.parse(readFileSync(snapFile, "utf8")).groups[0].windows[0].usedPercent, 65);
});

test("statusline: waiting on the lock reads the snapshot written before release", async () => {
  const { withLock } = await import("../src/lock.mjs");
  const data = tmp();
  const snapFile = join(data, "quota", "claude.json");
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  let call;
  try {
    await withLock(join(data, "quota", "claude.lock"), async () => {
      call = statuslineCommand({
        config: { data, providers: {} },
        options: {},
        input: JSON.stringify({ rate_limits: { five_hour: { used_percentage: 40, resets_at: resetsAt } } }),
        out: { write() {} },
      });
      writeFileSync(snapFile, JSON.stringify(claude(kwin(300, 70, resetsAt))));
    });
    assert.equal(await call, 0);
    assert.equal(JSON.parse(readFileSync(snapFile, "utf8")).groups[0].windows[0].usedPercent, 70);
  } finally {
    await call;
  }
});

test("statusline: a held lock costs well under a second and still chains", async () => {
  const { withLock } = await import("../src/lock.mjs");
  const data = tmp();
  await withLock(join(data, "quota", "claude.lock"), async () => {
    const t = Date.now();
    const r = await new Promise((resolve) => {
      const c = spawn(process.execPath, [BIN, "statusline", "--then", "printf '[mine]'"], { env: env(data), stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      c.stdout.on("data", (d) => { out += d; });
      c.on("close", (code) => resolve({ code, out }));
      c.stdin.end(input);
    });
    assert.equal(r.out, "[mine]");
    assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
  });
});

test("statusline: without --then the line still shows the reading when it cannot be saved", () => {
  const blocked = join(tmp(), "file");
  writeFileSync(blocked, "x");
  assert.equal(run(blocked, input).stdout, "5h 40%\n");
});

test("statusline: bad input keeps the last snapshot; an unwritable data folder still chains", () => {
  const data = tmp();
  run(data, input);
  const r = run(data, "not json");
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "\n");
  assert.equal(JSON.parse(readFileSync(join(data, "quota", "claude.json"), "utf8")).groups[0].windows[0].usedPercent, 40);
  const blocked = join(tmp(), "file");
  writeFileSync(blocked, "x");
  const chained = run(blocked, input, "--then", "printf '[mine]'");
  assert.equal(chained.status, 0);
  assert.equal(chained.stdout, "[mine]");
});

test("API: the agy POST runs the CLI outside the queue and answers with data or a coded error", async () => {
  const home = makeHome();
  const dist = tmp();
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>app</title>");
  const bin = tmp();
  const good = JSON.stringify({ command: { data: { groups: [{ name: "G", buckets: [{ id: "w", window: "weekly", remaining_fraction: 0.5, reset_time: "" }] }] } } });
  const fake = (body) => { writeFileSync(join(bin, "agy"), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, "agy"), 0o755); };
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  const server = await serve(loadConfig(home.config), { port: 0, dist });
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = () => fetch(`${url}/api/quota/agy`, { method: "POST", headers: { "x-llmtop": "1" } });
  try {
    fake(`echo '${good}'`);
    const ok = await post();
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).groups[0].windows[0].usedPercent, 50);
    assert.equal((await fetch(`${url}/api/quota`).then((r) => r.json())).providers[2].groups[0].name, "G");
    fake("exit 3");
    const bad = await post();
    assert.equal(bad.status, 502);
    assert.equal((await bad.json()).code, "agy-failed");
  } finally {
    process.env.PATH = path;
    server.close();
  }
});

test("API: GET /api/quota works without a database; the agy POST needs the page header", async () => {
  const home = makeHome();
  const dist = tmp();
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>app</title>");
  const server = await serve(loadConfig(home.config), { port: 0, dist });
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const q = await fetch(`${url}/api/quota`).then((r) => r.json());
    assert.deepEqual(q.providers.map((p) => [p.id, p.hint]), [["claude", "claude-statusline"], ["codex", "codex-none"], ["agy", "agy-refresh"]]);
    assert.equal((await fetch(`${url}/api/quota/agy`, { method: "POST" })).status, 403);
  } finally {
    server.close();
  }
});
