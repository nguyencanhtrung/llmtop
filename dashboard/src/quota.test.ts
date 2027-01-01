import assert from "node:assert/strict";
import { test } from "node:test";
import { agyRefreshUrl, buildProviderVM, elapsedFraction, formatAge, formatDuration, freshness, leftPercent, providerKey, refreshAgyAccounts, replaceProvider, STALE_SECONDS, toneOf, windowLabel, type QuotaProvider } from "./vm/quota.ts";

const now = 1_000_000;

const VI = { d: " ngày", h: " giờ", min: " phút", limit: "giới hạn" };

test("window labels come from the length, never a fixed pair", () => {
  assert.equal(windowLabel(300), "5h");
  assert.equal(windowLabel(10080), "7d");
  assert.equal(windowLabel(1440), "1d");
  assert.equal(windowLabel(4320), "3d");
  assert.equal(windowLabel(120), "2h");
  assert.equal(windowLabel(45), "45 min");
  assert.equal(windowLabel(90), "90 min");
  assert.equal(windowLabel(null), "limit");
  assert.equal(windowLabel(0), "limit");
});

test("window labels use the language's units", () => {
  assert.equal(windowLabel(300, VI), "5 giờ");
  assert.equal(windowLabel(10080, VI), "7 ngày");
  assert.equal(windowLabel(4320, VI), "3 ngày");
  assert.equal(windowLabel(45, VI), "45 phút");
  assert.equal(windowLabel(null, VI), "giới hạn");
  assert.equal(windowLabel(-5, VI), "giới hạn");
});

test("tone thresholds: under 60 ok, 60 to 85 warn, above 85 danger", () => {
  assert.deepEqual([0, 59.9, 60, 85, 85.1, 100].map(toneOf), ["ok", "ok", "warn", "warn", "danger", "danger"]);
});

test("the elapsed marker is the share of the window gone, bounded, and needs both numbers", () => {
  const w = { windowMinutes: 300, usedPercent: 10, resetsAt: now + 150 * 60 };
  assert.equal(elapsedFraction(w, now), 0.5);
  assert.equal(elapsedFraction({ ...w, resetsAt: now + 400 * 60 }, now), 0); // window not started yet
  assert.equal(elapsedFraction({ ...w, resetsAt: now - 10 }, now), 1);
  assert.equal(elapsedFraction({ ...w, resetsAt: null }, now), null);
  assert.equal(elapsedFraction({ ...w, windowMinutes: null }, now), null);
});

test("durations and ages", () => {
  assert.equal(formatDuration(2 * 3600 + 14 * 60 + 5), "2h 14m");
  assert.equal(formatDuration(3 * 86400 + 6 * 3600), "3d 6h");
  assert.equal(formatDuration(5 * 60), "5m");
  assert.equal(formatDuration(20), "<1m");
  assert.equal(formatDuration(-5), "<1m");
  assert.equal(formatAge(12), "12s");
  assert.equal(formatAge(23 * 60 + 5), "23m");
  assert.equal(formatAge(5 * 3600), "5h");
  assert.equal(formatAge(3 * 86400), "3d");
});

test("stale after ten minutes; no update time gives no line", () => {
  assert.deepEqual(freshness(now - STALE_SECONDS, now), { age: STALE_SECONDS, stale: false });
  assert.equal(freshness(now - STALE_SECONDS - 1, now)?.stale, true);
  assert.equal(freshness(null, now), null);
  assert.equal(freshness(now + 30, now)?.age, 0);
});

const claude: QuotaProvider = {
  id: "claude", plan: "max", updatedAt: now - 5, status: "ok",
  groups: [{ name: null, windows: [{ windowMinutes: 300, usedPercent: 72, resetsAt: now + 7200 }, { windowMinutes: 10080, usedPercent: 130, resetsAt: now - 1 }] }],
  extras: { costUsd: 1.5 },
};

test("a provider shows the windows it has, a passed reset is flagged, an unknown plan is kept", () => {
  const vm = buildProviderVM({ ...claude, plan: "enterprise-x" }, now);
  assert.equal(vm.kind, "meters");
  assert.equal(vm.plan, "enterprise-x");
  const [a, b] = vm.groups[0].windows;
  assert.deepEqual([a.percent, a.tone, a.reset, a.remaining], [72, "warn", false, 7200]);
  assert.equal(a.elapsed, (300 * 60 - 7200) / (300 * 60));
  assert.equal(a.left, 28);
  assert.equal(b.left, null);
  assert.deepEqual([b.percent, b.used, b.reset, b.remaining, b.elapsed], [100, 100, true, 0, null]);
  assert.deepEqual(vm.extras, { costUsd: 1.5 });
});

test("a single window is not padded with a missing one; empty groups drop out", () => {
  const vm = buildProviderVM({ ...claude, groups: [{ name: "A", windows: [{ windowMinutes: null, usedPercent: 3, resetsAt: null }] }, { name: "B", windows: [] }] }, now);
  assert.equal(vm.groups.length, 1);
  assert.equal(vm.groups[0].windows.length, 1);
  assert.deepEqual([vm.groups[0].windows[0].remaining, vm.groups[0].windows[0].elapsed], [null, null]);
});

test("no windows or an empty status is the empty state, unsupported its own", () => {
  assert.equal(buildProviderVM({ ...claude, groups: [] }, now).kind, "empty");
  assert.equal(buildProviderVM({ ...claude, status: "empty", hint: "run it" }, now).hint, "run it");
  assert.equal(buildProviderVM({ id: "agy", plan: null, updatedAt: null, status: "unsupported", groups: [] }, now).kind, "unsupported");
});

test("left percent: rounded, clamped, none for an expired window", () => {
  assert.equal(leftPercent(72), 28);
  assert.equal(leftPercent(72.4), 28);
  assert.equal(leftPercent(72.6), 27);
  assert.equal(leftPercent(12.5), 87); // used shows 13, so left is 87, not 88
  assert.equal(leftPercent(130), 0);
  assert.equal(leftPercent(-5), 100);
  assert.equal(leftPercent(NaN), 100);
  assert.equal(leftPercent(40, true), null);
});

test("providerKey, replaceProvider and agyRefreshUrl distinguish host and root agy accounts", () => {
  const host: QuotaProvider = { id: "agy", plan: null, updatedAt: 1, status: "ok", groups: [{ name: "H", windows: [{ windowMinutes: 300, usedPercent: 10, resetsAt: null }] }] };
  const root1: QuotaProvider = { id: "agy", account: "abc123", label: "agent-1", plan: null, updatedAt: 1, status: "ok", groups: [{ name: "R1", windows: [{ windowMinutes: 300, usedPercent: 20, resetsAt: null }] }] };
  const root2: QuotaProvider = { id: "agy", account: "def456", label: "agent-2", plan: null, updatedAt: 1, status: "empty", hint: "agy-refresh", groups: [] };
  assert.equal(providerKey(host), "agy");
  assert.equal(providerKey(root1), "agy:abc123");
  assert.equal(agyRefreshUrl(host), "/api/quota/agy");
  assert.equal(agyRefreshUrl(root1), "/api/quota/agy?account=abc123");
  assert.equal(agyRefreshUrl({ account: "a b" }), "/api/quota/agy?account=a%20b");

  const updated = replaceProvider([claude, host, root1, root2], { ...root1, updatedAt: 99 });
  assert.equal(updated[1].updatedAt, 1);
  assert.equal(updated[2].updatedAt, 99);
  assert.equal(updated[3].status, "empty");
});

test("refreshAgyAccounts refreshes all agy accounts in parallel with independent state and errors", async () => {
  const host: QuotaProvider = { id: "agy", plan: null, updatedAt: 1, status: "ok", groups: [] };
  const rootOk: QuotaProvider = { id: "agy", account: "r1", label: "agent-1", plan: null, updatedAt: 1, status: "empty", groups: [] };
  const rootErr: QuotaProvider = { id: "agy", account: "r2", label: "agent-2", plan: null, updatedAt: 1, status: "ok", groups: [] };
  const rootReject: QuotaProvider = { id: "agy", account: "r3", label: "agent-3", plan: null, updatedAt: 1, status: "empty", groups: [] };
  const unsup: QuotaProvider = { id: "agy", account: "r4", plan: null, updatedAt: null, status: "unsupported", groups: [] };

  const started: string[] = [];
  const succeeded: string[] = [];
  const errors: [string, string, string][] = [];
  const done: string[] = [];
  const called: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

  const run = refreshAgyAccounts(
    [claude, host, rootOk, rootErr, rootReject, unsup],
    async (url) => {
      called.push(url);
      if (url === "/api/quota/agy") {
        await firstGate;
        return { ...host, updatedAt: 10 };
      }
      if (url === "/api/quota/agy?account=r1") return { ...rootOk, status: "ok", updatedAt: 20 };
      if (url === "/api/quota/agy?account=r2") return { error: "failed", code: "agy-command-missing" };
      throw Object.assign(new Error("502 boom"), { code: "agy-failed" });
    },
    {
      onStart: (k) => started.push(k),
      onSuccess: (k) => succeeded.push(k),
      onError: (k, c, m) => errors.push([k, c, m]),
      onDone: (k) => done.push(k),
    },
  );

  // While the first request is still held open, all other agy requests must have started already.
  assert.deepEqual(called, ["/api/quota/agy", "/api/quota/agy?account=r1", "/api/quota/agy?account=r2", "/api/quota/agy?account=r3"]);
  assert.deepEqual(started, ["agy", "agy:r1", "agy:r2", "agy:r3"]);
  releaseFirst();
  await run;

  assert.deepEqual(succeeded.sort(), ["agy", "agy:r1"]);
  assert.deepEqual(errors, [["agy:r2", "agy-command-missing", "failed"], ["agy:r3", "agy-failed", "502 boom"]]);
  assert.deepEqual(done.sort(), ["agy", "agy:r1", "agy:r2", "agy:r3"]);
});
