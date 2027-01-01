import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { quotaFromUsage } from "../src/providers/agy.mjs";
import { quotaFromStatusline } from "../src/providers/claude.mjs";
import { latestQuota, quotaFromEvent } from "../src/providers/codex.mjs";
import { mergeClaude, readQuota, refreshAgy, statuslineCommand, statuslineText } from "../src/quota.mjs";
import { scan } from "../src/scan.mjs";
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

const usageJson = (groupName, remaining) => JSON.stringify({
  command: { data: { groups: [{ name: groupName, buckets: [{ id: "w", window: "weekly", remaining_fraction: remaining, reset_time: "" }] }] } },
});

const agyConfigWithRoots = (dir, roots) => {
  const cfgPath = join(dir, "config.json");
  writeFileSync(cfgPath, JSON.stringify({
    data: join(dir, "data"),
    providers: { agy: { transcripts: join(dir, "host-agy"), roots } },
  }));
  return loadConfig(cfgPath, {});
};

test("agy roots: two with commands, one without; entries, labels, snapshots, and removed root hidden", async () => {
  const dir = tmp();
  const r1 = join(dir, "agent-1");
  const r2 = join(dir, "agent-2");
  const r3 = join(dir, "agent-3");
  const log = join(dir, "ran.log");
  const cmd1 = script(`echo "r1" >> "${log}"\necho '${usageJson("G1", 0.25)}'`);
  const cmd2 = script(`echo "r2" >> "${log}"\necho '${usageJson("G2", 0.75)}'`);
  const hostCmd = script(`echo "host" >> "${log}"\necho '${usageJson("GH", 0.5)}'`);
  const config = agyConfigWithRoots(dir, [
    { path: r1, label: "agent-1", quotaCommand: [cmd1] },
    { path: r2, quotaCommand: [cmd2] },
    { path: r3, label: "agent-3" },
  ]);
  const [root1, root2] = config.providers.agy.roots;

  const initial = readQuota(config).providers;
  assert.equal(initial.length, 5);
  assert.deepEqual(initial.map((p) => [p.id, p.account, p.label, p.status, p.hint]), [
    ["claude", undefined, undefined, "empty", "claude-statusline"],
    ["codex", undefined, undefined, "empty", "codex-none"],
    ["agy", undefined, undefined, "empty", "agy-refresh"],
    ["agy", root1.key, "agent-1", "empty", "agy-refresh"],
    ["agy", root2.key, r2, "empty", "agy-refresh"],
  ]);

  // GET/readQuota and scan run no command
  await scan(config);
  assert.throws(() => readFileSync(log, "utf8"));

  await refreshAgy(config, { command: hostCmd });
  const p1 = await refreshAgy(config, { account: root1.key });
  const p2 = await refreshAgy(config, { account: root2.key });
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["host", "r1", "r2"]);
  assert.equal(p1.account, root1.key);
  assert.equal(p1.label, "agent-1");
  assert.equal(p1.groups[0].windows[0].usedPercent, 75);
  assert.equal(p2.account, root2.key);
  assert.equal(p2.label, r2);
  assert.equal(p2.groups[0].windows[0].usedPercent, 25);

  assert.equal(JSON.parse(readFileSync(join(config.data, "quota", "agy.json"), "utf8")).groups[0].name, "GH");
  assert.equal(JSON.parse(readFileSync(join(config.data, "quota", `agy-${root1.key}.json`), "utf8")).groups[0].name, "G1");
  assert.equal(JSON.parse(readFileSync(join(config.data, "quota", `agy-${root2.key}.json`), "utf8")).groups[0].name, "G2");

  // Removing a root or removing its quotaCommand hides its old snapshot
  const shrunk = agyConfigWithRoots(dir, [{ path: r1, label: "agent-1" }]);
  assert.deepEqual(readQuota(shrunk).providers.map((p) => [p.id, p.account]), [
    ["claude", undefined],
    ["codex", undefined],
    ["agy", undefined],
  ]);
});

test("agy roots: failure, timeout, no limits and missing host agy stay isolated and keep old figures", async () => {
  const dir = tmp();
  const rOk = join(dir, "ok");
  const rFail = join(dir, "fail");
  const rTimeout = join(dir, "timeout");
  const rEmpty = join(dir, "empty");
  const rMissing = join(dir, "missing");
  const secret = "SECRET-ARG-VALUE";

  const seed = (path, label, cmd) => ({ path, label, quotaCommand: cmd });
  const goodCmd = script(`echo '${usageJson("OK", 0.4)}'`);
  const oldCmd = script(`echo '${usageJson("OLD", 0.2)}'`);
  const config0 = agyConfigWithRoots(dir, [
    seed(rOk, "ok", [goodCmd]),
    seed(rFail, "fail", [oldCmd]),
    seed(rTimeout, "timeout", [oldCmd]),
    seed(rEmpty, "empty", [oldCmd]),
    seed(rMissing, "missing", [join(dir, "no-such-bin"), secret]),
  ]);
  const [kOk, kFail, kTimeout, kEmpty, kMissing] = config0.providers.agy.roots.map((r) => r.key);
  await refreshAgy(config0, { account: kFail });
  await refreshAgy(config0, { account: kTimeout });
  await refreshAgy(config0, { account: kEmpty });

  const config = agyConfigWithRoots(dir, [
    seed(rOk, "ok", [goodCmd]),
    seed(rFail, "fail", [script("exit 3"), secret]),
    seed(rTimeout, "timeout", [script("sleep 5"), secret]),
    seed(rEmpty, "empty", [script(`echo '{"command":{"data":{"groups":[]}}}'`), secret]),
    seed(rMissing, "missing", [join(dir, "no-such-bin"), secret]),
  ]);

  // Host missing does not stop roots
  await assert.rejects(refreshAgy(config, { command: join(dir, "no-host-agy") }), (e) => e.quotaCode === "agy-missing");
  const updatedOk = await refreshAgy(config, { account: kOk });
  assert.equal(updatedOk.groups[0].windows[0].usedPercent, 60);

  await assert.rejects(refreshAgy(config, { account: kFail }), (e) => e.status === 502 && e.quotaCode === "agy-failed" && !e.message.includes(secret));
  await assert.rejects(refreshAgy(config, { account: kTimeout, timeout: 150 }), (e) => e.status === 502 && e.quotaCode === "agy-failed" && !e.message.includes(secret));
  await assert.rejects(refreshAgy(config, { account: kEmpty }), (e) => e.status === 502 && e.quotaCode === "agy-no-limits" && !e.message.includes(secret));
  await assert.rejects(refreshAgy(config, { account: kMissing }), (e) => e.status === 502 && e.quotaCode === "agy-command-missing" && !e.message.includes(secret));

  const after = readQuota(config).providers;
  const byAccount = Object.fromEntries(after.filter((p) => p.account).map((p) => [p.account, p]));
  assert.equal(byAccount[kOk].groups[0].windows[0].usedPercent, 60);
  assert.equal(byAccount[kFail].groups[0].windows[0].usedPercent, 80);
  assert.equal(byAccount[kTimeout].groups[0].windows[0].usedPercent, 80);
  assert.equal(byAccount[kEmpty].groups[0].windows[0].usedPercent, 80);
  assert.equal(byAccount[kMissing].status, "empty");
});

test("agy roots: arguments with spaces, semicolons and $(...) arrive unchanged without a shell", async () => {
  const dir = tmp();
  const out = join(dir, "args.json");
  const tricky = "hello world; touch " + join(dir, "pwned") + " $(echo nope)";
  const dump = script(`node -e 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))' "${out}" "$@" >/dev/null\necho '${usageJson("ARGS", 0.5)}'`);
  const config = agyConfigWithRoots(dir, [{ path: join(dir, "r"), label: "r", quotaCommand: [dump, tricky] }]);
  const key = config.providers.agy.roots[0].key;
  await refreshAgy(config, { account: key });
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), [tricky]);
  assert.throws(() => readFileSync(join(dir, "pwned"), "utf8"));
});

test("API: agy account query, unknown 404, body/query injection ignored, no command leak, GET runs nothing", async () => {
  const dir = tmp();
  const dist = tmp();
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>app</title>");
  const secret = "PRIVATE-CMD-MARKER";
  const log = join(dir, "ran.log");
  const okCmd = script(`echo "ok" >> "${log}"\necho '${usageJson("OK", 0.3)}'`);
  const badCmd = script(`echo "bad" >> "${log}"\nexit 3`);
  const injectCmd = script(`echo "INJECTED" >> "${log}"\necho '${usageJson("INJ", 0.9)}'`);
  const config = agyConfigWithRoots(dir, [
    { path: join(dir, "a1"), label: "a1", quotaCommand: [okCmd, secret] },
    { path: join(dir, "a2"), label: "a2", quotaCommand: [badCmd, secret] },
    { path: join(dir, "a3"), label: "a3", quotaCommand: [join(dir, "missing-bin"), secret] },
  ]);
  const [k1, k2, k3] = config.providers.agy.roots.map((r) => r.key);
  const server = await serve(config, { port: 0, dist });
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = (qs, body) => fetch(`${url}/api/quota/agy${qs}`, {
    method: "POST",
    headers: { "x-llmtop": "1", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  try {
    const getText = await fetch(`${url}/api/quota`).then((r) => r.text());
    assert.ok(!getText.includes(secret));
    assert.ok(!getText.includes(okCmd));
    assert.throws(() => readFileSync(log, "utf8"));

    // Unknown and empty account -> 404, nothing runs
    assert.equal((await post("?account=unknown")).status, 404);
    assert.equal((await post("?account=")).status, 404);
    assert.throws(() => readFileSync(log, "utf8"));

    // Injected quotaCommand in body or query has no effect
    const rOk = await post(`?account=${k1}&quotaCommand=${encodeURIComponent(injectCmd)}`, { quotaCommand: [injectCmd] });
    assert.equal(rOk.status, 200);
    const okText = await rOk.text();
    assert.equal(JSON.parse(okText).groups[0].name, "OK");
    assert.ok(!okText.includes(secret));
    assert.equal(readFileSync(log, "utf8").trim(), "ok");

    // Failures never leak command or arguments
    const rBad = await post(`?account=${k2}`);
    assert.equal(rBad.status, 502);
    const badText = await rBad.text();
    assert.equal(JSON.parse(badText).code, "agy-failed");
    assert.ok(!badText.includes(secret));
    assert.ok(!badText.includes(badCmd));

    // A failed root refresh clears its in-flight entry so the next POST starts a new run.
    const rBad2 = await post(`?account=${k2}`);
    assert.equal(rBad2.status, 502);
    assert.equal((await rBad2.json()).code, "agy-failed");
    assert.equal(readFileSync(log, "utf8").trim().split("\n").filter((l) => l === "bad").length, 2);

    // Same for the host agy command.
    const hostBin = tmp();
    const hostLog = join(dir, "host-bad.log");
    writeFileSync(join(hostBin, "agy"), `#!/bin/sh\necho "host-bad" >> "${hostLog}"\nexit 3\n`);
    chmodSync(join(hostBin, "agy"), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${hostBin}:${savedPath}`;
    try {
      const h1 = await post("");
      assert.equal(h1.status, 502);
      assert.equal((await h1.json()).code, "agy-failed");
      const h2 = await post("");
      assert.equal(h2.status, 502);
      assert.equal((await h2.json()).code, "agy-failed");
      assert.equal(readFileSync(hostLog, "utf8").trim().split("\n").filter((l) => l === "host-bad").length, 2);
    } finally {
      process.env.PATH = savedPath;
    }

    const rMiss = await post(`?account=${k3}`);
    assert.equal(rMiss.status, 502);
    const missText = await rMiss.text();
    assert.equal(JSON.parse(missText).code, "agy-command-missing");
    assert.ok(!missText.includes(secret));
    assert.ok(!missText.includes("missing-bin"));
  } finally {
    server.close();
  }
});

const waitForFile = async (p, timeoutMs = 3000) => {
  const start = Date.now();
  while (!existsSync(p)) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${p}`);
    await new Promise((r) => setTimeout(r, 15));
  }
};

test("API: overlapping POSTs for one account run once and different accounts run in parallel", async () => {
  const dir = tmp();
  const dist = tmp();
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>app</title>");
  const gate = join(dir, "gate");
  const started1 = join(dir, "started-1");
  const started2 = join(dir, "started-2");
  const log1 = join(dir, "log-1");
  const log2 = join(dir, "log-2");
  const cmd1 = script(`echo run >> "${log1}"\ntouch "${started1}"\nwhile [ ! -f "${gate}" ]; do sleep 0.02; done\necho '${usageJson("A1", 0.4)}'`);
  const cmd2 = script(`echo run >> "${log2}"\ntouch "${started2}"\nwhile [ ! -f "${gate}" ]; do sleep 0.02; done\necho '${usageJson("A2", 0.6)}'`);
  const config = agyConfigWithRoots(dir, [
    { path: join(dir, "a1"), label: "a1", quotaCommand: [cmd1] },
    { path: join(dir, "a2"), label: "a2", quotaCommand: [cmd2] },
  ]);
  const [k1, k2] = config.providers.agy.roots.map((r) => r.key);
  const server = await serve(config, { port: 0, dist });
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = (k) => fetch(`${url}/api/quota/agy?account=${k}`, { method: "POST", headers: { "x-llmtop": "1" } });
  try {
    const p1a = post(k1);
    await waitForFile(started1);
    const p1b = post(k1);
    const p2 = post(k2);
    // Both account 1 and account 2 are executing at the same time before gate is created.
    await waitForFile(started2);
    writeFileSync(gate, "go");
    const [r1a, r1b, r2] = await Promise.all([p1a, p1b, p2]);
    assert.equal(r1a.status, 200);
    assert.equal(r1b.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(readFileSync(log1, "utf8").trim().split("\n").length, 1);
    assert.equal(readFileSync(log2, "utf8").trim().split("\n").length, 1);

    // A later POST after completion runs account 1 again.
    const r1c = await post(k1);
    assert.equal(r1c.status, 200);
    assert.equal(readFileSync(log1, "utf8").trim().split("\n").length, 2);
  } finally {
    writeFileSync(gate, "go");
    server.close();
  }
});

test("agy host: without quotaCommand, fake agy receives exact default arguments", async () => {
  const dir = tmp();
  const argsFile = join(dir, "host-args.json");
  const hostCmd = script(`node -e 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))' "${argsFile}" "$@" >/dev/null\necho '${usageJson("H", 0.5)}'`);
  const config = agyConfigWithRoots(dir, []);
  await refreshAgy(config, { command: hostCmd });
  assert.deepEqual(JSON.parse(readFileSync(argsFile, "utf8")), ["--print", "/usage", "--output-format", "json"]);
});

const waitForExit = async (pid, timeoutMs = 2000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === "ESRCH") return true;
      throw err;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
};

test("agy timeout: host and root commands that ignore SIGTERM are killed with SIGKILL, keep last figures, and allow a later refresh", async () => {
  await Promise.all(["host", "root"].map(async (mode) => {
    const dir = tmp();
    const pidFile = join(dir, "cmd.pid");
    const goodCmd = script(`echo '${usageJson("GOOD", 0.3)}'`);
    const oldCmd = script(`echo '${usageJson("OLD", 0.25)}'`);
    const stubbornCmd = script(`trap '' TERM\necho $$ > "${pidFile}"\nwhile true; do sleep 0.05; done`);

    const seedCfg = mode === "host"
      ? agyConfigWithRoots(dir, [])
      : agyConfigWithRoots(dir, [{ path: join(dir, "r1"), label: "r1", quotaCommand: [oldCmd] }]);
    const account = mode === "host" ? undefined : seedCfg.providers.agy.roots[0].key;
    await refreshAgy(seedCfg, mode === "host" ? { command: oldCmd } : { account });

    const runCfg = mode === "host"
      ? seedCfg
      : agyConfigWithRoots(dir, [{ path: join(dir, "r1"), label: "r1", quotaCommand: [stubbornCmd] }]);

    let watchdog;
    try {
      const start = Date.now();
      const timed = Promise.race([
        refreshAgy(runCfg, mode === "host" ? { command: stubbornCmd, timeout: 1000 } : { account, timeout: 1000 }),
        new Promise((_, reject) => {
          watchdog = setTimeout(() => reject(new Error(`${mode}: command did not stop after timeout`)), 5000);
        }),
      ]);
      await assert.rejects(timed, (e) => e.status === 502 && e.quotaCode === "agy-failed");
      clearTimeout(watchdog);
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 5000, `${mode}: timeout took ${elapsed} ms`);

      const pid = Number(readFileSync(pidFile, "utf8").trim());
      assert.ok(Number.isInteger(pid) && pid > 0, `${mode}: invalid pid ${pid}`);
      assert.ok(await waitForExit(pid), `${mode}: process ${pid} is still alive after timeout`);

      const kept = readQuota(runCfg).providers.find((p) => p.id === "agy" && p.account === account);
      assert.equal(kept.groups[0].windows[0].usedPercent, 75);

      const recoverCfg = mode === "host"
        ? seedCfg
        : agyConfigWithRoots(dir, [{ path: join(dir, "r1"), label: "r1", quotaCommand: [goodCmd] }]);
      const recovered = await refreshAgy(recoverCfg, mode === "host" ? { command: goodCmd } : { account });
      assert.equal(recovered.groups[0].windows[0].usedPercent, 70);
    } finally {
      clearTimeout(watchdog);
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
        }
      }
    }
  }));
});
