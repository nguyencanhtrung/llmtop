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
import { mergeClaude, readQuota, refreshAgy, statuslineText } from "../src/quota.mjs";
import { serve } from "../src/serve.mjs";
import { makeHome } from "./fixtures/home.mjs";

const BIN = join(import.meta.dirname, "..", "bin", "llmtop.mjs");
const tmp = () => mkdtempSync(join(tmpdir(), "llmtop-quota-"));
const win = (m, u, r) => ({ windowMinutes: m, usedPercent: u, resetsAt: r });
const claude = (...windows) => ({ id: "claude", groups: [{ name: null, windows }], extras: {} });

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
  assert.deepEqual(odd.groups[0].windows, [win(null, 1, 9)]);
});

test("claude: a late older reading does not replace a newer one, a new window replaces the old", () => {
  const old = claude(win(300, 60, 1000), win(10080, 20, 9000));
  const late = mergeClaude(old, claude(win(300, 50, 1000), win(10080, 19, 8000)));
  assert.deepEqual(late.groups[0].windows, [win(300, 60, 1000), win(10080, 20, 9000)]); // same window: higher wins; earlier window: ignored
  const fresh = mergeClaude(old, claude(win(300, 3, 19000), win(10080, 30, 9000)));
  assert.deepEqual(fresh.groups[0].windows, [win(300, 3, 19000), win(10080, 30, 9000)]);
  assert.deepEqual(mergeClaude(null, claude(win(300, 1, null))).groups[0].windows, [win(300, 1, null)]);
  // a stored reset further away than the window is long is bad data: the real reading replaces it
  const bogus = mergeClaude({ ...claude(win(300, 12, 9999999999)), updatedAt: 1 }, { ...claude(win(300, 3, 1000)), updatedAt: 800 }, 500);
  assert.deepEqual(bogus.groups[0].windows, [win(300, 3, 1000)]);
  assert.equal(bogus.updatedAt, 800);
  // a late five-hour-only reading from an earlier window keeps the weekly window and the old date
  const dated = { ...claude(win(300, 60, 1000), win(10080, 20, 9000)), updatedAt: 1 };
  const replay = mergeClaude(dated, { ...claude(win(300, 30, 500)), updatedAt: 800 });
  assert.deepEqual(replay.groups[0].windows, [win(300, 60, 1000), win(10080, 20, 9000)]);
  assert.equal(replay.updatedAt, 1);
  // a lower reading of the same window is a delayed one: nothing changes, not even the date
  const lower = mergeClaude(dated, { ...claude(win(300, 30, 1000)), updatedAt: 800 });
  assert.deepEqual(lower.groups[0].windows, [win(300, 60, 1000), win(10080, 20, 9000)]);
  assert.equal(lower.updatedAt, 1);
  // a reading without a reset date belongs to the known window: lower is ignored, higher keeps the known reset
  const NOW = 500;
  assert.equal(mergeClaude(dated, { ...claude(win(300, 30, null)), updatedAt: 800 }, NOW).groups[0].windows[0].usedPercent, 60);
  assert.deepEqual(mergeClaude(dated, { ...claude(win(300, 65, null)), updatedAt: 800 }, NOW).groups[0].windows[0], win(300, 65, 1000));
  assert.deepEqual(mergeClaude(dated, { ...claude(win(300, 30, null)), updatedAt: 800 }, 2000).groups[0].windows[0], win(300, 30, null)); // that window is over
  // a five-hour-only reading of the current window keeps the weekly one and counts as new
  const partial = mergeClaude(dated, { ...claude(win(300, 70, 1000)), updatedAt: 800 });
  assert.deepEqual(partial.groups[0].windows, [win(300, 70, 1000), win(10080, 20, 9000)]);
  assert.equal(partial.updatedAt, 800);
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

test("statusline: parallel sessions end on the highest reading of one window", async () => {
  const data = tmp();
  const at = (u) => JSON.stringify({ rate_limits: { five_hour: { used_percentage: u, resets_at: 99 } } });
  const spawnOne = (u) => new Promise((resolve) => {
    const c = spawn(process.execPath, [BIN, "statusline"], { env: env(data), stdio: ["pipe", "ignore", "ignore"] });
    c.on("close", resolve);
    c.stdin.end(at(u));
  });
  await Promise.all([10, 70, 30, 55, 20, 65, 5, 40].map(spawnOne));
  assert.equal(JSON.parse(readFileSync(join(data, "quota", "claude.json"), "utf8")).groups[0].windows[0].usedPercent, 70);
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
