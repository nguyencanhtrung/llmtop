import assert from "node:assert/strict";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.mjs";
import { buildUsageRows } from "../src/dashboard.mjs";
import { scan } from "../src/scan.mjs";
import { buildModel, slice, totals } from "../dashboard/src/model.ts";
import { assistant, cost, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

// Two projects, two days, three model families, a subagent, tool calls and a session without a cost record.
function usageHome() {
  const home = makeHome();
  const docs = join(home.dir, "work");
  for (const p of ["alpha", "beta"]) mkdirSync(join(docs, p, ".git"), { recursive: true });
  const at = (p) => ({ cwd: join(docs, p) });
  const a = sid(60);
  const b = sid(61);
  const c = sid(62);
  writeTranscript(home.transcripts, "alpha", a, [
    user("2026-11-01T01:00:00Z", "first task", at("alpha")),
    assistant("2026-11-01T01:00:05Z", "a1", { output_tokens: 100, input_tokens: 10 }, { content: [{ type: "tool_use", id: "t1", name: "Bash" }], rec: at("alpha") }),
    user("2026-11-01T01:00:06Z", [{ type: "tool_result", tool_use_id: "t1", content: "x", is_error: true }], { ...at("alpha"), toolUseResult: "x" }),
    assistant("2026-11-01T02:30:00Z", "a2", { output_tokens: 300 }, { content: [{ type: "tool_use", id: "t2", name: "Agent" }], rec: at("alpha") }),
    { type: "custom-title", customTitle: "Alpha work" },
    // Haiku has no request in the transcript: its cost lands on the session's first hour.
    cost(5, { modelUsage: { "claude-opus-5-5": { costUSD: 4 }, "claude-haiku-5-5": { costUSD: 1 } } }),
  ]);
  writeTranscript(home.transcripts, "alpha", a, [assistant("2026-11-01T02:31:00Z", "a-sub", { output_tokens: 50 }, { model: "claude-sonnet-5-5", rec: { isSidechain: true, ...at("alpha") } })], { agent: "s1" });
  writeFileSync(join(home.transcripts, "alpha", a, "subagents", "agent-s1.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "t2" }));
  writeTranscript(home.transcripts, "beta", b, [
    user("2026-11-02T16:59:00Z", "second", at("beta")),
    assistant("2026-11-02T17:00:00Z", "b1", { output_tokens: 1000 }, { model: "claude-fable-5-2", rec: at("beta") }),
    cost(2, { modelUsage: { "claude-fable-5-2": { costUSD: 2 } } }),
  ]);
  writeTranscript(home.transcripts, "beta", c, [user("2026-11-02T03:00:00Z", "no cost here", at("beta")), assistant("2026-11-02T03:00:01Z", "c1", { output_tokens: 7 }, { rec: at("beta") })]);
  home.run("scan");
  return { home, a, b, c };
}

const usage = (home, ...args) => {
  const r = home.run("usage", "--since", "2026-11-01", "--until", "2026-11-03", "--json", ...args);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
};

test("every grouping of one window reports the same totals", () => {
  const { home } = usageHome();
  const base = usage(home).total;
  assert.equal(base.o, 100 + 300 + 50 + 1000 + 7);
  assert.equal(base.q, 5);
  assert.equal(Math.round(base.c * 100) / 100, 7);
  // Speed leaves out the session without a cost record, which gives no API time: two minutes for the other two.
  assert.equal(base.tps, (100 + 300 + 50 + 1000) / 120);
  for (const by of ["day", "model", "project", "session", "hour"]) {
    const g = usage(home, "--by", by);
    assert.deepEqual(g.total, base, by);
    const rows = g.groups[0].rows;
    for (const k of ["q", "i", "o", "th", "cr", "cw"]) assert.equal(rows.reduce((n, r) => n + r[k], 0), base[k], `${by} ${k}`);
    assert.ok(Math.abs(rows.reduce((n, r) => n + r.c, 0) - base.c) < 1e-9, `${by} cost`);
  }
});

test("days and hours are local, costs follow their model, and filters narrow", () => {
  const { home, a, c } = usageHome();
  const days = Object.fromEntries(usage(home, "--by", "day").groups[0].rows.map((r) => [r.key, r.o]));
  // 2026-11-02T17:00Z is the 3rd at midnight in UTC+7.
  assert.deepEqual(days, { "2026-11-01": 450, "2026-11-02": 7, "2026-11-03": 1000 });
  const models = Object.fromEntries(usage(home, "--by", "model").groups[0].rows.map((r) => [r.key, Math.round(r.c * 100) / 100]));
  assert.deepEqual(models, { Opus: 4, Fable: 2, Sonnet: 0, Haiku: 1 });
  const hours = Object.fromEntries(usage(home, "--by", "hour").groups[0].rows.map((r) => [r.key, r.o]));
  assert.deepEqual(hours, { 0: 1000, 8: 100, 9: 350, 10: 7 });
  assert.equal(usage(home, "--project", "beta").total.o, 1007);
  assert.equal(usage(home, "--model", "opus").total.o, 407);
  assert.equal(usage(home, "--project", "alpha", "--model", "sonnet").total.o, 50);
  const gaps = usage(home).total.costGaps;
  assert.deepEqual(gaps, [{ id: c, costState: "unknown" }]);
  const session = usage(home, "--by", "session").groups[0].rows.find((r) => r.key === a);
  assert.equal(session.title, "Alpha work");
  assert.equal(session.duration, 90);
  assert.equal(session.owner, 1);
  assert.equal(session.added, 5);
  assert.match(home.run("usage", "--since", "2026-11-01", "--until", "2026-11-03").stdout, /no cost record and no price for a model {2}no cost here/);
  assert.match(home.run("usage", "--project", "nope").stderr, /no project named nope/);
});

test("tool calls and subagents of the sessions in the window", () => {
  const { home } = usageHome();
  assert.deepEqual(usage(home, "--by", "tool").groups[0].rows, [
    { key: "Agent", calls: 1, errors: 0 },
    { key: "Bash", calls: 1, errors: 1 },
  ]);
  assert.deepEqual(usage(home, "--by", "subagent").groups[0].rows, [{ key: "Explore", count: 1, o: 50, models: { Sonnet: 1 } }]);
  assert.deepEqual(usage(home, "--since", "2026-11-03", "--until", "2026-11-03", "--by", "tool").groups[0].rows, []);
});

test("the dashboard rows give the usage totals", () => {
  const { home, a, b, c } = usageHome();
  const data = buildUsageRows(loadConfig(home.config));
  assert.deepEqual(data.sessions.map(({ id, key }) => [id, key]).sort(), [a, b, c].map((id) => [id.slice(0, 8), id]));
  const all = usage(home).total;
  const inWindow = data.facts.filter((f) => f[1] >= "2026-11-01" && f[1] <= "2026-11-03");
  assert.equal(inWindow.reduce((n, f) => n + f[8], 0), all.o);
  assert.ok(Math.abs(inWindow.reduce((n, f) => n + f[12], 0) - all.c) < 1e-9);
});

test("each tool call counts on the request that made it, and each owner message on the request that answered it", () => {
  const { home } = usageHome();
  const data = buildUsageRows(loadConfig(home.config));
  const sum = (j, keep = () => true) => data.facts.filter(keep).reduce((n, f) => n + f[j], 0);
  // [tool calls, failed, owner turns] at 15+1..3: Bash failed on a1 after the first owner message, Agent on a2.
  assert.deepEqual([16, 17, 18].map((j) => sum(j)), [2, 1, 3]);
  const opusFirstHour = (f) => f[1] === "2026-11-01" && f[4] === 0 && f[6] === 1 && f[8] === 100;
  assert.deepEqual([16, 17, 18].map((j) => sum(j, opusFirstHour)), [1, 1, 1]);
});

test("a cost with no request is split by the host's tokens, and web search is what a model cost beyond its tokens", () => {
  const home = makeHome();
  writeFileSync(join(home.dir, "prices.md"), ["| model | from | input | output | cache read | cache write 5m | cache write 1h |", "| --- | --- | --- | --- | --- | --- | --- |",
    "| claude-opus-5-5 | 2026-10-01 | 4 | 20 | 0.20 | 5 | 8 |", "| claude-haiku-5-5 | 2026-10-01 | 0.10 | 0.50 | 0.01 | 0.125 | 0.20 |"].join("\n") + "\n");
  const dir = join(home.dir, "work", "gamma");
  mkdirSync(join(dir, ".git"), { recursive: true });
  const s = sid(70);
  // Opus searched twice and has its request in the transcript; Haiku searched three times in the background, with no request.
  writeTranscript(home.transcripts, "gamma", s, [
    user("2026-11-05T01:00:00Z", "look it up", { cwd: dir }),
    assistant("2026-11-05T01:00:05Z", "g1", { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, { rec: { cwd: dir } }),
    cost(0.114, { modelUsage: {
      "claude-opus-5-5": { costUSD: 0.044, inputTokens: 1000, outputTokens: 1000, webSearchRequests: 2 },
      "claude-haiku-5-5": { costUSD: 0.07, inputTokens: 100000, outputTokens: 20000, cacheReadInputTokens: 1000000, cacheCreationInputTokens: 50000, cacheCreationEphemeral5mInputTokens: 0, cacheCreationEphemeral1hInputTokens: 50000, webSearchRequests: 3 },
    } }),
  ]);
  home.run("scan");
  const data = buildUsageRows(loadConfig(home.config));
  const k = (m) => data.facts.find((f) => f[3] === data.models.indexOf(m))[14].map((x) => Math.round(x * 1e4) / 1e4);
  assert.deepEqual(k("Opus"), [0.004, 0, 0.02, 0.02]);
  assert.deepEqual(k("Haiku"), [0.02, 0.01, 0.01, 0.03]);
  assert.ok(Math.abs(data.facts.reduce((n, f) => n + f[12], 0) - 0.114) < 1e-9);
});

// This machine holds one session (one request: output 100, input 3, host cost $2); the machine "box" holds another
// (two requests: output 250 + 30, input 7 + 1, host cost $3), copied here as a sync leaves it. Nothing is read over ssh.
async function machinesHome() {
  const remote = makeHome();
  const r = sid(81);
  writeTranscript(remote.transcripts, "zeta", r, [
    user("2026-11-02T01:00:00Z", "remote task", { cwd: "/srv/elsewhere/zeta" }),
    assistant("2026-11-02T01:00:05Z", "r1", { output_tokens: 250, input_tokens: 7 }, { rec: { cwd: "/srv/elsewhere/zeta" } }),
    assistant("2026-11-02T01:00:09Z", "r2", { output_tokens: 30, input_tokens: 1 }, { rec: { cwd: "/srv/elsewhere/zeta" } }),
    cost(3),
  ]);
  await scan(loadConfig(remote.config));
  const home = makeHome({ machines: { box: { host: "box" } } });
  const l = sid(80);
  writeTranscript(home.transcripts, "local", l, [user("2026-11-01T01:00:00Z", "local task"), assistant("2026-11-01T01:00:05Z", "l1", { output_tokens: 100, input_tokens: 3 }), cost(2)]);
  cpSync(join(remote.data, "archive"), join(home.data, "remotes", "box", "archive"), { recursive: true });
  await scan(loadConfig(home.config));
  return { home, l, r };
}

test("usage and the page give the same totals per machine, and the machines add up to everything", async () => {
  const { home } = await machinesHome();
  const known = { local: { q: 1, i: 3, o: 100, c: 2, sessions: 1 }, box: { q: 2, i: 8, o: 280, c: 3, sessions: 1 }, all: { q: 3, i: 11, o: 380, c: 5, sessions: 2 } };
  const M = buildModel(buildUsageRows(loadConfig(home.config)));
  assert.deepEqual(M.machines, ["local", "box"]);
  const window = { from: "2026-11-01", to: "2026-11-03", provider: -1, project: -1, model: -1, effort: -1 };
  for (const [name, want] of Object.entries(known)) {
    const cli = usage(home, ...(name === "all" ? [] : ["--machine", name])).total;
    assert.deepEqual({ q: cli.q, i: cli.i, o: cli.o, c: Math.round(cli.c * 1e6) / 1e6, sessions: cli.sessions }, want, `usage ${name}`);
    const page = totals(M, slice(M, { ...window, machine: M.machines.indexOf(name) }));
    assert.deepEqual({ q: page.q, i: page.i, o: page.o, c: Math.round(page.c * 1e6) / 1e6, sessions: page.n }, want, `page ${name}`);
  }
  assert.deepEqual(Object.fromEntries(usage(home, "--by", "machine").groups[0].rows.map((g) => [g.key, g.o])), { box: 280, local: 100 });
  assert.equal(usage(home, "--machine", "box").machine, "box");
  assert.match(home.run("usage", "--since", "2026-11-01", "--until", "2026-11-03", "--machine", "box").stdout, /^Usage 2026-11-01 to 2026-11-03, machine box: 1 sessions/);
  const unknown = home.run("usage", "--machine", "nope");
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /no machine named nope; known: local, box/);
});

test("without machines every session is local, and usage prints the fixture's figures with a null machine filter", () => {
  const { home, c } = usageHome();
  assert.deepEqual(buildUsageRows(loadConfig(home.config)).machineNames, ["local"]);
  // Five requests: 10 + 4 × 1 input, 4 thinking, 100 read from and 20 written to the cache each; $5 + $2 of host cost;
  // 1450 output tokens over the two minutes of API time of the two sessions with a cost record.
  const none = { n: 0, tokens: 0, extra: 0 };
  const total = {
    q: 5, i: 14, o: 100 + 300 + 50 + 1000 + 7, th: 20, cr: 500, cw: 100, c: 7, tokens: 2071,
    rebuild: { start: none, compaction: none, idle: { ...none, gaps: [0, 0, 0] }, other: none },
    sessions: 3, hit: 500 / (500 + 100 + 14), tps: 1450 / 120, costGaps: [{ id: c, costState: "unknown" }], unpriced: ["claude-fable-5-2", "claude-opus-5-5"],
  };
  const all = usage(home);
  assert.deepEqual(Object.keys(all), ["from", "to", "provider", "machine", "project", "model", "effort", "unpriced", "total", "groups"]);
  assert.equal(all.machine, null);
  assert.deepEqual(all.total, total);
  assert.deepEqual(all.groups.map((g) => [g.by, g.rows.map((r) => [r.key, r.o])]), [
    ["day", [["2026-11-01", 450], ["2026-11-02", 7], ["2026-11-03", 1000]]],
    ["model", [["Fable", 1000], ["Opus", 407], ["Sonnet", 50], ["Haiku", 0]]],
  ]);
  assert.deepEqual(usage(home, "--by", "machine").groups[0].rows, [{ key: "local", ...total }]);
  assert.deepEqual(usage(home, "--machine", "local").total, total);
});

test("show reads a record of a session that ran on another machine, and one held by both is one session", async () => {
  const { home, l, r } = await machinesHome();
  const remote = home.run("show", `${r.slice(0, 8)}:3`);
  assert.equal(remote.code, 0, remote.stderr);
  assert.equal(JSON.parse(remote.stdout).message.id, "r2");
  assert.equal(JSON.parse(home.run("show", `${l.slice(0, 8)}:2`).stdout).message.id, "l1");
  // The remote session's transcript now also exists on this machine, one request shorter.
  writeTranscript(home.transcripts, "zeta", r, [
    user("2026-11-02T01:00:00Z", "remote task", { cwd: "/srv/elsewhere/zeta" }),
    assistant("2026-11-02T01:00:05Z", "r1", { output_tokens: 250, input_tokens: 7 }, { rec: { cwd: "/srv/elsewhere/zeta" } }),
  ]);
  // ...with a subagent transcript the machine does not hold.
  writeTranscript(home.transcripts, "zeta", r, [assistant("2026-11-02T01:00:07Z", "r-sub", { output_tokens: 11 }, { rec: { isSidechain: true } })], { agent: "s1" });
  await scan(loadConfig(home.config));
  assert.equal(JSON.parse(home.run("show", `${r.slice(0, 8)}:2`).stdout).message.id, "r1");
  assert.equal(JSON.parse(home.run("show", `${r.slice(0, 8)}:3`).stdout).message.id, "r2");
  assert.match(home.run("show", `${r.slice(0, 8)}:9`).stderr, /the archive has no line 9/);
  // The session is counted for the machine, whose copy is the longer one, and only that copy is read: not this
  // machine's subagent transcript, and not this machine's lines once the machine's copy is gone.
  const sub = home.run("show", `${r.slice(0, 8)}/s1:1`);
  assert.equal(sub.code, 1);
  assert.match(sub.stderr, /no archived transcript matches .*\/s1/);
  rmSync(join(home.data, "remotes", "box", "archive", "claude", "zeta", `${r}.jsonl.zst`));
  const gone = home.run("show", `${r.slice(0, 8)}:2`);
  assert.equal(gone.code, 1);
  assert.match(gone.stderr, /:2: the transcript's copy is gone \(.*remotes.box.archive.claude.zeta.*\); sync machine box again/);
});

test("subagent output and dominant model are summed per subagent across multiple subagents and families in one session", () => {
  const home = makeHome();
  const docs = join(home.dir, "work", "alpha");
  mkdirSync(join(docs, ".git"), { recursive: true });
  const at = { cwd: docs };
  const s = sid(63);
  writeTranscript(home.transcripts, "alpha", s, [
    user("2026-11-01T01:00:00Z", "main", at),
    assistant("2026-11-01T01:00:05Z", "m1", { output_tokens: 200 }, { content: [{ type: "tool_use", id: "t1", name: "Agent" }, { type: "tool_use", id: "t2", name: "Agent" }, { type: "tool_use", id: "t3", name: "Agent" }], rec: at }),
  ]);
  writeTranscript(home.transcripts, "alpha", s, [
    assistant("2026-11-01T01:01:00Z", "s1-a", { output_tokens: 40 }, { model: "claude-sonnet-5-5", rec: { isSidechain: true, ...at } }),
    assistant("2026-11-01T01:01:05Z", "s1-b", { output_tokens: 25 }, { model: "claude-haiku-5-5", rec: { isSidechain: true, ...at } }),
    assistant("2026-11-01T01:01:10Z", "s1-c", { output_tokens: 60 }, { model: "claude-sonnet-5-5", rec: { isSidechain: true, ...at } }),
  ], { agent: "s1" });
  writeFileSync(join(home.transcripts, "alpha", s, "subagents", "agent-s1.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "t1" }));
  writeTranscript(home.transcripts, "alpha", s, [
    assistant("2026-11-01T01:02:00Z", "s2-a", { output_tokens: 30 }, { model: "claude-haiku-5-5", rec: { isSidechain: true, ...at } }),
    assistant("2026-11-01T01:02:05Z", "s2-b", { output_tokens: 10 }, { model: "claude-sonnet-5-5", rec: { isSidechain: true, ...at } }),
  ], { agent: "s2" });
  writeFileSync(join(home.transcripts, "alpha", s, "subagents", "agent-s2.meta.json"), JSON.stringify({ agentType: "Plan", toolUseId: "t2" }));
  writeTranscript(home.transcripts, "alpha", s, [
    assistant("2026-11-01T01:03:00Z", "s3-a", { output_tokens: 15 }, { model: "claude-haiku-5-5", rec: { isSidechain: true, ...at } }),
    assistant("2026-11-01T01:03:05Z", "s3-b", { output_tokens: 15 }, { model: "claude-sonnet-5-5", rec: { isSidechain: true, ...at } }),
  ], { agent: "s3" });
  writeFileSync(join(home.transcripts, "alpha", s, "subagents", "agent-s3.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "t3" }));
  home.run("scan");

  const data = buildUsageRows(loadConfig(home.config));
  assert.deepEqual(
    data.subagents.map((a) => ({ type: data.types[a.type], model: data.models[a.m], parent: data.models[a.parent], o: a.o })),
    [
      { type: "Explore", model: "Sonnet", parent: "Opus", o: 125 },
      { type: "Plan", model: "Haiku", parent: "Opus", o: 40 },
      { type: "Explore", model: "Haiku", parent: "Opus", o: 30 },
    ],
  );
  assert.deepEqual(usage(home, "--by", "subagent").groups[0].rows, [
    { key: "Explore", count: 2, o: 155, models: { Sonnet: 1, Haiku: 1 } },
    { key: "Plan", count: 1, o: 40, models: { Haiku: 1 } },
  ]);
});
