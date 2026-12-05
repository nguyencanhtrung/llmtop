import assert from "node:assert/strict";
import { test } from "node:test";
import { buildModel, slice, type Filter, type Payload, type Session } from "./model.ts";
import { DEFAULTS } from "./state.ts";
import { makeFmt } from "./format.ts";
import { paletteFilters, suggestFilters } from "./vm/palette.ts";
import { bootVM, emptyRangeInfo, errorInfo, scanShare } from "./vm/specialStates.ts";
import { buildActivityVM } from "./vm/activity.ts";
import { buildColorVM } from "./vm/colors.ts";
import { buildContextVM } from "./vm/context.ts";
import { buildModelsVM } from "./vm/models.ts";
import { buildOverviewVM } from "./vm/overview.ts";
import { buildProjectsVM } from "./vm/projects.ts";
import { buildSessionsVM } from "./vm/sessions.ts";
import { buildSubagentsVM } from "./vm/subagents.ts";

const today = "2026-11-07", yesterday = "2026-11-06";
const session = (id: string, p: number, pr: number, day: string, parent: number): Session => ({
  id, p, pr, title: id, day, hour: 8, min: 0, dur: 3, api: 60, tool: 30, owner: 3, compact: 1, la: 4, lr: 2,
  parent, subs: [], cost: 0, costState: "ok", out: 60, runs: [[2, 4]], unpriced: [], priceOff: [],
});
const fact = (s: number, m: number, d: string, o: number, sub = 0): Payload["facts"][number] =>
  [s, d, 8, m, sub, sub ? 1 : 2, 4, 16, o, 8, 4, 0, o / 10, null, [o / 20, 0, o / 20, 0], 0, 0, 0, 0];

const payload: Payload = {
  today, scanned: today, transcripts: 3,
  models: ["shared", "swift", "unknown"], providers: ["Claude", "Codex", "agy"],
  projects: ["orchard", "bakery", "c", "d", "e", "f", "g"], types: ["reviewer"], efforts: ["low", "medium", "high"],
  sessions: [session("Alpha", 0, 0, today, 0), session("Beta", 1, 2, today, 1), session("Prior", 0, 2, yesterday, 0)],
  facts: [fact(0, 0, today, 30), fact(0, 1, today, 10, 1), fact(1, 1, today, 50), fact(2, 0, yesterday, 80)],
  subagents: [{ s: 0, type: 0, m: 1, parent: 0, o: 10 }],
  tools: [{ edit: [3, 1] }, {}, {}], skills: [{ review: [1, 2, 0, today] }, {}, {}], skillSources: { review: "project" },
  compactions: [[0, today, 0, 2, 0, 1, 200000, 0, 2400, 30000, 1, null, null, 4, 2, 1, 180000]],
  context: [[0, today, 0, 2, [1, 2, 1], [2, 3], [2, 1, 2, 3, 1, 1, 1, 1]]],
  edges: [300000], points: [300000], fires: { 0: 200000 },
};
const model = buildModel(payload);
const filter: Filter = { from: today, to: today, project: -1, provider: -1, machine: -1, model: -1, effort: -1 };
const facts = slice(model, filter);

test("overview retains the current default and counts sessions under their main model", () => {
  const vm = buildOverviewVM(model, facts, [today], filter, { ...DEFAULTS, metric: "sess" });
  assert.equal(vm.split, "model");
  assert.equal(vm.hourly, true);
  assert.deepEqual(vm.rows[8], [1, 1, 0]);
  assert.equal(vm.now.c, 9);
  assert.equal(vm.prev?.c, 8);
  assert.equal(vm.now.o, 90);
  assert.equal(vm.totalTokens, 174);
  assert.deepEqual(vm.series.out, [90]);
  assert.deepEqual(vm.top.map((r) => r.s), [1, 0]);
  assert.equal(buildOverviewVM(model, facts, [today], filter, { metric: "out", split: "kind" }).split, "model");
  assert.deepEqual(buildOverviewVM(model, facts, [today], filter, { metric: "cost", split: "kind" }).sums, [4.5, 0, 4.5]);
});

test("activity counts each session once and keeps heatmap requests separate from session overlap", () => {
  const vm = buildActivityVM(model, facts, [today], filter, "req");
  assert.equal(vm.w.owner, 6);
  assert.equal(vm.p?.owner, 3);
  assert.equal(vm.perTurnNow, 30);
  assert.deepEqual(vm.lineRows[8], [8, 4]);
  assert.equal(vm.heat.weekend, 12);
  assert.equal(vm.heat.most, 2);
  assert.equal(vm.tools.errs, 1);
  assert.equal(vm.skills.uses, 3);
});

test("context distinguishes reading costs, compaction costs and simulated replay", () => {
  const vm = buildContextVM(model, facts, [today], filter, "all");
  assert.deepEqual(vm.current, { count: 1, compacting: 3, reading: 4.5 });
  assert.equal(vm.prior.reading, 4);
  assert.equal(vm.compactions.fire, 200000);
  assert.deepEqual(vm.compactions.adjacent, { before: 180000, after: 30000, count: 1 });
  assert.equal(vm.compactions.intervals[0].kept, 30000);
  assert.deepEqual(vm.reading.per, [0.5, 2 / 3]);
  assert.equal(vm.replay.base?.total, 3);
  assert.equal(buildContextVM(model, facts, [today], filter, "long").replay.hasRows, false);
});

test("models keeps cost parts and counts sessions by their main thread's effort", () => {
  const vm = buildModelsVM(model, facts);
  assert.deepEqual(vm.providerCosts, [
    { provider: 0, models: [{ model: 0, cost: 3 }, { model: 1, cost: 1 }], cost: 4 },
    { provider: 2, models: [{ model: 1, cost: 5 }], cost: 5 },
  ]);
  assert.equal(vm.providerCosts.reduce((sum, provider) => sum + provider.cost, 0), vm.all.c);
  assert.deepEqual(vm.per.map((r) => r.parts), [[1.5, 0, 1.5, 0, 0], [3, 0, 3, 0, 0]]);
  assert.deepEqual(vm.efforts.lv, [1, 2]);
  assert.deepEqual(vm.efforts.n, [0, 2]);
  assert.equal(vm.behaviors[0].tools, null);
});

test("project rows sort independently from the treemap metric", () => {
  const vm = buildProjectsVM(model, facts, "out", { k: "project", dir: -1 });
  assert.deepEqual(vm.rows.map((r) => r.p), [0, 1]);
  assert.deepEqual(vm.items, [{ p: 1, v: 50 }, { p: 0, v: 40 }]);
  assert.equal(vm.total, 90);
});

test("session search includes project and provider names and paginates after sorting", () => {
  const vm = buildSessionsVM(model, facts, { q: "", sort: "out", dir: -1 }, 1);
  assert.deepEqual(vm.rows.map((r) => r.s), [1]);
  assert.equal(vm.total, 2);
  assert.equal(buildSessionsVM(model, facts, { q: " ORCHARD CLAUDE ", sort: "out", dir: -1 }, 10).total, 1);
  assert.equal(buildSessionsVM(model, facts, { q: "no match", sort: "out", dir: -1 }, 10).total, 0);
});

test("subagents retain routes, type output and request-weighted effort comparisons", () => {
  const vm = buildSubagentsVM(model, facts, -1);
  assert.equal(vm.subOut, 10);
  assert.equal(vm.subRequests, 4);
  assert.equal(vm.same, 0);
  assert.deepEqual(vm.routes.map((r) => r.row), [[0, 1, 0]]);
  assert.equal(vm.types[0].o, 10);
  assert.equal(vm.lo, 4);
  assert.equal(buildSubagentsVM(model, facts, 0).subs.length, 0);
});

test("color assignments use all facts, the Antigravity alias and the full project ranking", () => {
  const vm = buildColorVM(model);
  assert.deepEqual(vm.providers, ["--prov-claude", "--prov-codex", "--prov-antigravity"]);
  assert.deepEqual(vm.modelProviders, [2, 2, -1]);
  assert.deepEqual(vm.models, ["--model-antigravity-1", "--model-antigravity-2", "--prov-unknown"]);
  assert.equal(vm.projects[6], "--proj-other");
  assert.equal(vm.projectInk[2], "--proj-ink-3");
  assert.deepEqual(buildColorVM(buildModel({ ...payload, providers: ["Claude", "Codex", "Antigravity", "A", "B", "C"] })).providers,
    ["--prov-claude", "--prov-codex", "--prov-antigravity", "--prov-4", "--prov-5", "--prov-unknown"]);
});

test("palette combines model and project terms and recognizes prefixed filters", () => {
  const candidates = paletteFilters(model);
  assert.deepEqual(suggestFilters(candidates, "shared orch")[0], [
    { key: "model", value: "shared" }, { key: "project", value: "orchard" },
  ]);
  assert.deepEqual(suggestFilters(candidates, "provider:cla")[0], [{ key: "provider", value: "Claude" }]);
});

test("special states widen the current window and keep scan paths out of labels", () => {
  const emptyDay = "2026-11-08";
  assert.deepEqual(emptyRangeInfo(model, { ...filter, from: emptyDay, to: emptyDay }), {
    last: today, from: today, to: emptyDay, days: 2,
  });
  assert.deepEqual(errorInfo("500 could not read /synthetic/transcripts/example.jsonl"), { status: "500", file: "example.jsonl" });
  assert.deepEqual(errorInfo("403 the llmtop API answers only on localhost; add the host to allowedHosts"), { status: "403", file: undefined, reason: "the llmtop API answers only on localhost; add the host to allowedHosts" });
  assert.deepEqual(errorInfo("500 403 not a reason"), { status: "500", file: undefined });
  assert.equal(bootVM(null, false, "403 add the host to allowedHosts").detail, "add the host to allowedHosts");
  assert.equal(bootVM(null, false, "500 add the host").detail, undefined);
  assert.equal(scanShare({ reason: "first", step: "read", done: 1, total: 4, bytes: 300, totalBytes: 400 }), .75);
});

test("dashboard currency keeps cents below ten thousand", () => {
  assert.equal(makeFmt("en").usd(9876.5), "$9,876.50");
  assert.equal(makeFmt("en").usd(12345.49), "$12,345");
});

test("related sessions match the selected event scope without dropping other data from those sessions", () => {
  const S = { q: "", sort: "out", dir: -1 } as const;
  const rebuildCounts = [0, 0, 0, 0, 0, 0, 1, 100, 1, 0, 0, 0, 1, 0, 0];
  const betaRebuilt = facts.map((entry) => entry.s === 1 ? { ...entry, rb: rebuildCounts } : entry);
  assert.deepEqual(buildSessionsVM(model, betaRebuilt, { ...S, sessionsBy: "rebuild" }, 10, filter).rows.map(({ s }) => s), [1]);
  assert.deepEqual(buildSessionsVM(model, facts, { ...S, sessionsBy: "subagent" }, 10, filter).rows.map(({ s, o }) => [s, o]), [[0, 40]]);
  assert.deepEqual(buildSessionsVM(model, facts, { ...S, sessionsBy: "compaction" }, 10, filter).rows.map(({ s }) => s), [0]);
  assert.equal(buildSessionsVM(model, facts, { ...S, sessionsBy: "compaction" }, 10, { ...filter, model: 1 }).total, 0);
});

test("bootVM maps loading, find, read, finish and error", () => {
  const reading = {
    reason: "rebuild", step: "read", done: 1563, total: 2441, bytes: 181600000, totalBytes: 284000000,
  } as const;
  const waiting = {
    reason: "first", share: null, done: null, total: null, mb: null, mbTotal: null, status: undefined,
  } as const;
  assert.deepEqual(bootVM(reading, false), { phase: "loading", ...waiting });
  assert.deepEqual(bootVM(null, true), { phase: "find", ...waiting });
  assert.deepEqual(bootVM({ ...reading, step: "find", done: 10, bytes: 0, totalBytes: 0 }, true), {
    phase: "find", reason: "rebuild", share: null, done: 10, total: 2441, mb: 0, mbTotal: 0, status: undefined,
  });
  assert.deepEqual(bootVM({ reason: "update", step: "sync", done: 1, total: 2, bytes: 0, totalBytes: 0 }, true), {
    phase: "sync", reason: "first", share: null, done: null, total: null, mb: null, mbTotal: null, status: undefined,
  });
  assert.deepEqual(bootVM(reading, true), {
    phase: "read", reason: "rebuild", share: 181600000 / 284000000, done: 1563, total: 2441, mb: 182, mbTotal: 284, status: undefined,
  });
  assert.deepEqual(bootVM({ ...reading, reason: "update", step: "finish", done: 2441 }, true), {
    phase: "finish", reason: "update", share: 1, done: 2441, total: 2441, mb: 182, mbTotal: 284, status: undefined,
  });
  assert.deepEqual(bootVM(reading, false, "HTTP 500 synthetic failure at /fixtures/demo.jsonl"), {
    phase: "error", ...waiting, status: "500",
  });
  assert.deepEqual(bootVM(null, false, "offline"), { phase: "error", ...waiting });
  assert.equal(bootVM({ ...reading, totalBytes: 0 }, true).share, 1563 / 2441);
  assert.equal(bootVM({ ...reading, totalBytes: 0, total: 0 }, true).share, null);
});
