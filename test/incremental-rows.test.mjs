import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadConfig } from "../src/config.mjs";
import { buildUsageRows } from "../src/dashboard.mjs";
import { scan } from "../src/scan.mjs";
import { assistant, compaction, cost, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

const PRICE_TABLE = (outPrice) => [
  "| model | from | input | output | cache read | cache write 5m | cache write 1h |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  `| claude-opus-5-5 | 2025-01-01 | 5 | ${outPrice} | 1 | 5 | 5 |`,
  `| claude-sonnet-5-5 | 2025-01-01 | 3 | 15 | 0.3 | 3.75 | 3.75 |`,
  `| claude-fable-5-2 | 2025-01-01 | 2 | 8 | 0.2 | 2.5 | 2.5 |`,
  "",
].join("\n");

test("incremental dashboard row build matches full no-cache build across all mutations", async () => {
  const home = makeHome();
  const rawCfg = JSON.parse(readFileSync(home.config, "utf8"));
  writeFileSync(home.config, JSON.stringify({ ...rawCfg, timeZone: "UTC" }));
  const docs = join(home.dir, "work");
  for (const p of ["alpha", "beta"]) mkdirSync(join(docs, p, ".git"), { recursive: true });
  const at = (p) => ({ cwd: join(docs, p) });
  const s1 = sid(8201);
  const s2 = sid(8202);
  const s3 = sid(8203);

  writeFileSync(loadConfig(home.config).prices, PRICE_TABLE(25));

  writeTranscript(home.transcripts, "alpha", s1, [
    user("2026-11-01T01:00:00Z", "start alpha", at("alpha")),
    assistant("2026-11-01T01:00:05Z", "r1", { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 50000, cache_creation_input_tokens: 10000 }, {
      content: [{ type: "tool_use", id: "t1", name: "Bash" }], rec: at("alpha"),
    }),
    user("2026-11-01T01:00:06Z", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }], at("alpha")),
    assistant("2026-11-01T01:01:00Z", "r2", { input_tokens: 120, output_tokens: 300, cache_read_input_tokens: 60000, cache_creation_input_tokens: 12000 }, {
      content: [{ type: "tool_use", id: "t2", name: "Agent" }], rec: at("alpha"),
    }),
    cost(1.5, { modelUsage: { "claude-opus-5-5": { costUSD: 1.2 }, "claude-haiku-5-5": { costUSD: 0.3 } } }),
  ]);
  writeTranscript(home.transcripts, "alpha", s1, [
    assistant("2026-11-01T01:01:30Z", "r1-sub", { output_tokens: 40 }, { model: "claude-sonnet-5-5", rec: { isSidechain: true, ...at("alpha") } }),
  ], { agent: "sub1" });
  writeFileSync(join(home.transcripts, "alpha", s1, "subagents", "agent-sub1.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "t2" }));

  writeTranscript(home.transcripts, "beta", s2, [
    user("2026-11-01T02:00:00Z", "start beta", at("beta")),
    assistant("2026-11-01T02:00:05Z", "b1", { input_tokens: 80, output_tokens: 150, cache_read_input_tokens: 180000, cache_creation_input_tokens: 20000 }, { model: "claude-fable-5-2", rec: at("beta") }),
    ...compaction("2026-11-01T02:01:00Z", { pre: 200000, post: 18000, ms: 5000, cwd: join(docs, "beta") }),
    assistant("2026-11-01T02:01:10Z", "b2", { input_tokens: 50, output_tokens: 100, cache_read_input_tokens: 15000, cache_creation_input_tokens: 5000 }, { model: "claude-fable-5-2", rec: at("beta") }),
    cost(0.8, { modelUsage: { "claude-fable-5-2": { costUSD: 0.8 } } }),
  ]);

  writeTranscript(home.transcripts, "beta", s3, [
    user("2026-11-01T03:00:00Z", "third session", at("beta")),
    assistant("2026-11-01T03:00:05Z", "c1", { input_tokens: 50, output_tokens: 90, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500 }, { rec: at("beta") }),
  ]);

  await scan(loadConfig(home.config));

  const cache = {};
  let now = new Date("2026-11-01T12:00:00Z");
  const assertMatchesFull = (label) => {
    const cfg = { ...loadConfig(home.config), timeZone: "UTC" };
    const inc = buildUsageRows(cfg, now, cache);
    const full = buildUsageRows(cfg, now);
    assert.equal(JSON.stringify(inc), JSON.stringify(full), label);
  };

  // 1. Initial build computes all 3 sessions, and matches hand-computed tc/ot expectations from main's file+line attribution.
  assertMatchesFull("initial build");
  assert.equal(cache.stats.total, 3);
  assert.equal(cache.stats.recomputed, 3);
  const initRows = buildUsageRows(loadConfig(home.config), now);
  const s1Idx = initRows.sessions.findIndex((s) => s.key === s1);
  const s1MainFacts = initRows.facts.filter((f) => f[0] === s1Idx && f[4] === 0);
  // s1 main has 2 tool calls (Bash, Agent -> tc=2), 1 owner message (start alpha -> ot=1 on main requests).
  assert.equal(s1MainFacts.reduce((n, f) => n + f[16], 0), 2);
  assert.equal(s1MainFacts.reduce((n, f) => n + f[18], 0), 1);

  // 2. Unchanged rebuild recomputes 0 sessions.
  assertMatchesFull("unchanged");
  assert.equal(cache.stats.recomputed, 0);
  assert.equal(cache.stats.replayed, 0);

  // 3. Append lines to one session's transcript and scan.
  writeTranscript(home.transcripts, "alpha", s1, [
    user("2026-11-01T01:05:00Z", "follow up", at("alpha")),
    assistant("2026-11-01T01:05:05Z", "r3", { input_tokens: 60, output_tokens: 110, cache_read_input_tokens: 75000, cache_creation_input_tokens: 5000 }, { rec: at("alpha") }),
  ], { append: true });
  await scan(loadConfig(home.config));
  assertMatchesFull("after append + scan");
  assert.equal(cache.stats.recomputed, 1);

  // 4. Add a compaction to a session and scan.
  writeTranscript(home.transcripts, "alpha", s1, [
    ...compaction("2026-11-01T01:06:00Z", { pre: 250000, post: 22000, ms: 4000, cwd: join(docs, "alpha") }),
    assistant("2026-11-01T01:06:10Z", "r4", { input_tokens: 40, output_tokens: 80, cache_read_input_tokens: 18000, cache_creation_input_tokens: 4000 }, { rec: at("alpha") }),
  ], { append: true });
  await scan(loadConfig(home.config));
  assertMatchesFull("after adding compaction");
  assert.equal(cache.stats.recomputed, 1);

  // 5. Provider postScan-style reassignment of requests to another session in the DB.
  const db = new DatabaseSync(loadConfig(home.config).database);
  try {
    db.prepare("UPDATE requests SET session_id = ?, is_sub = 1 WHERE message_id = ?").run(s1, "c1");
  } finally {
    db.close();
  }
  assertMatchesFull("after postScan-style UPDATE requests");
  assert.equal(cache.stats.recomputed, 2); // s1 and s3 changed; s2 stayed cached.

  // 6. Change the price table (global key invalidates all sessions).
  writeFileSync(loadConfig(home.config).prices, PRICE_TABLE(40));
  assertMatchesFull("after price table change");
  assert.equal(cache.stats.recomputed, 3);

  // 7. Change a project alias (global assembly only).
  const aliasCfg = JSON.parse(readFileSync(home.config, "utf8"));
  const betaId = buildUsageRows(loadConfig(home.config), now).projectIds.find((id) => id.includes("beta"));
  const alphaId = buildUsageRows(loadConfig(home.config), now).projectIds.find((id) => id.includes("alpha"));
  aliasCfg.projectAliases = { [betaId]: alphaId };
  writeFileSync(home.config, JSON.stringify(aliasCfg));
  assertMatchesFull("after project alias change");
  assert.equal(cache.stats.recomputed, 0);
  assert.equal(cache.stats.replayed, 0);

  // 8. Add a registered machine name (global assembly only).
  aliasCfg.machines = { laptop: { host: "laptop.local" } };
  writeFileSync(home.config, JSON.stringify(aliasCfg));
  assertMatchesFull("after machine added");
  assert.equal(cache.stats.recomputed, 0);
  assert.equal(cache.stats.replayed, 0);

  // 9. Day rollover (global assembly only).
  now = new Date("2026-11-02T12:00:00Z");
  assertMatchesFull("after day rollover");
  assert.equal(cache.stats.recomputed, 0);
  assert.equal(cache.stats.replayed, 0);
});

test("attributes owner_messages and tool_calls by file_id + line even when row session_id differs from requests.session_id", async () => {
  const home = makeHome();
  const rawCfg = JSON.parse(readFileSync(home.config, "utf8"));
  writeFileSync(home.config, JSON.stringify({ ...rawCfg, timeZone: "UTC" }));
  const docs = join(home.dir, "work");
  mkdirSync(join(docs, "alpha", ".git"), { recursive: true });
  const at = (p) => ({ cwd: join(docs, p) });
  const parentSid = sid(8210);
  const otherSid = sid(8211);

  writeTranscript(home.transcripts, "alpha", parentSid, [
    user("2026-11-01T01:00:00Z", "parent start", at("alpha")),
    assistant("2026-11-01T01:00:05Z", "p1", { output_tokens: 100 }, {
      content: [{ type: "tool_use", id: "pt1", name: "Agent" }], rec: at("alpha"),
    }),
  ]);
  // Subagent transcript: owner message + request + tool call.
  writeTranscript(home.transcripts, "alpha", parentSid, [
    user("2026-11-01T01:01:00Z", "sub prompt", at("alpha")),
    assistant("2026-11-01T01:01:05Z", "sub-r1", { output_tokens: 50 }, {
      model: "claude-sonnet-5-5",
      content: [{ type: "tool_use", id: "st1", name: "Bash" }],
      rec: { isSidechain: true, ...at("alpha") },
    }),
  ], { agent: "subx" });
  writeFileSync(join(home.transcripts, "alpha", parentSid, "subagents", "agent-subx.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "pt1" }));

  // Another session so otherSid exists in sessions.
  writeTranscript(home.transcripts, "alpha", otherSid, [
    user("2026-11-01T02:00:00Z", "other start", at("alpha")),
    assistant("2026-11-01T02:00:05Z", "o1", { output_tokens: 20 }, at("alpha")),
  ]);

  await scan(loadConfig(home.config));

  // Simulate Codex subagent data shape: owner_messages and tool_calls on the subagent file carry otherSid,
  // while requests.session_id was reassigned to parentSid (and files.session_id stays untouched).
  const db = new DatabaseSync(loadConfig(home.config).database);
  try {
    const subFile = db.prepare("SELECT id FROM files WHERE agent_id = 'subx'").get().id;
    db.prepare("INSERT INTO owner_messages(uuid, file_id, line, session_id, ts, kind, text) VALUES ('om-sub1', ?, 0, ?, '2026-11-01T01:01:00Z', 'user', 'sub prompt')").run(subFile, otherSid);
    db.prepare("UPDATE tool_calls SET session_id = ? WHERE file_id = ?").run(otherSid, subFile);
    db.prepare("UPDATE files SET session_id = ? WHERE id = ?").run(otherSid, subFile);
  } finally {
    db.close();
  }

  const cfg = { ...loadConfig(home.config), timeZone: "UTC" };
  const now = new Date("2026-11-01T12:00:00Z");
  const cache = {};

  // No-cache build and cached build must both attribute ot=1 and tc=1 to parentSid's subagent fact (sub = 1),
  // while sessions.owner counts only owner_messages whose session_id matches the session.
  const full = buildUsageRows(cfg, now);
  const inc = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(inc), JSON.stringify(full));

  const parentIdx = full.sessions.findIndex((s) => s.key === parentSid);
  const otherIdx = full.sessions.findIndex((s) => s.key === otherSid);
  const subFact = full.facts.find((f) => f[0] === parentIdx && f[4] === 1);
  assert.ok(subFact, "expected subagent fact on parent session");
  assert.equal(subFact[16], 1, "tc on subagent fact");
  assert.equal(subFact[18], 1, "ot on subagent fact");
  assert.equal(full.sessions[parentIdx].owner, 1, "sessions.owner follows owner_messages.session_id");
  assert.equal(full.sessions[otherIdx].owner, 2, "otherSid holds its own + reassigned owner_message");

  // Mutating an owner_message in the subagent file (still under otherSid, not parentSid) must dirty parentSid too.
  const db2 = new DatabaseSync(cfg.database);
  try {
    const subFile = db2.prepare("SELECT id FROM files WHERE agent_id = 'subx'").get().id;
    db2.prepare("INSERT INTO owner_messages(uuid, file_id, line, session_id, ts, kind, text) VALUES ('om-extra', ?, 0, ?, '2026-11-01T01:00:59Z', 'user', 'extra')").run(subFile, otherSid);
  } finally {
    db2.close();
  }
  const fullAfter = buildUsageRows(cfg, now);
  const incAfter = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(incAfter), JSON.stringify(fullAfter));
  assert.equal(cache.stats.recomputed, 2); // parentSid (via file_id attribution) and otherSid (via owner_messages.session_id)
  const subFactAfter = incAfter.facts.find((f) => f[0] === incAfter.sessions.findIndex((s) => s.key === parentSid) && f[4] === 1);
  assert.equal(subFactAfter[18], 2, "ot on subagent fact updated after file_id owner_message insert");

  // R1-1: setting is_error = 1 on a tool_call whose session_id is otherSid while its file_id's requests belong to parentSid
  // must invalidate BOTH otherSid (tools[otherIdx]) and parentSid (fact te).
  const db3 = new DatabaseSync(cfg.database);
  try {
    db3.prepare("UPDATE tool_calls SET is_error = 1 WHERE id = 'st1'").run();
  } finally {
    db3.close();
  }
  const fullErr = buildUsageRows(cfg, now);
  const incErr = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(incErr), JSON.stringify(fullErr));
  assert.equal(cache.stats.recomputed, 2);
  const otherErrIdx = incErr.sessions.findIndex((s) => s.key === otherSid);
  const parentErrIdx = incErr.sessions.findIndex((s) => s.key === parentSid);
  assert.deepEqual(incErr.tools[otherErrIdx].Bash, [1, 1]);
  assert.equal(incErr.facts.find((f) => f[0] === parentErrIdx && f[4] === 1)[17], 1);
});

test("R1-2: canonical transcript split across sessions attributes each event once to the winning request", async () => {
  const home = makeHome();
  const rawCfg = JSON.parse(readFileSync(home.config, "utf8"));
  writeFileSync(home.config, JSON.stringify({ ...rawCfg, timeZone: "UTC" }));
  const docs = join(home.dir, "work");
  mkdirSync(join(docs, "alpha", ".git"), { recursive: true });
  const at = (p) => ({ cwd: join(docs, p) });
  const sA = sid(8220);
  const sB = sid(8221);

  writeTranscript(home.transcripts, "alpha", sA, [
    user("2026-11-01T01:00:00Z", "start A", at("alpha")),
    assistant("2026-11-01T01:00:05Z", "reqA", { output_tokens: 10 }, at("alpha")),
    assistant("2026-11-01T01:00:10Z", "reqB", { output_tokens: 20 }, {
      content: [{ type: "tool_use", id: "tb1", name: "Bash" }], rec: at("alpha"),
    }),
  ]);
  writeTranscript(home.transcripts, "alpha", sB, [
    user("2026-11-01T02:00:00Z", "start B", at("alpha")),
    assistant("2026-11-01T02:00:05Z", "reqB-own", { output_tokens: 30 }, at("alpha")),
  ]);
  await scan(loadConfig(home.config));

  // Move reqB (at line 2 in sA's file) to session B while leaving reqA (line 1) in session A.
  const db = new DatabaseSync(loadConfig(home.config).database);
  try {
    db.prepare("UPDATE requests SET session_id = ? WHERE message_id = 'reqB'").run(sB);
  } finally {
    db.close();
  }

  const cfg = { ...loadConfig(home.config), timeZone: "UTC" };
  const now = new Date("2026-11-01T12:00:00Z");
  const cache = {};
  const full = buildUsageRows(cfg, now);
  const inc = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(inc), JSON.stringify(full));

  // Independent expected counts:
  // File A: owner_message at line 0 -> reqA (line 1, sA) gets ot=1; tool_call at line 2 -> reqB (line 2, sB) gets tc=1.
  // File B: owner_message at line 0 -> reqB-own (line 1, sB) gets ot=1.
  // So total (tc, ot): sA = (0, 1), sB = (1, 1). Neither event is double-counted.
  const idxA = full.sessions.findIndex((s) => s.key === sA);
  const idxB = full.sessions.findIndex((s) => s.key === sB);
  const sumFact = (rows, idx, col) => rows.facts.filter((f) => f[0] === idx).reduce((n, f) => n + f[col], 0);
  assert.equal(sumFact(full, idxA, 16), 0, "no-cache sA tc");
  assert.equal(sumFact(full, idxA, 18), 1, "no-cache sA ot");
  assert.equal(sumFact(full, idxB, 16), 1, "no-cache sB tc");
  assert.equal(sumFact(full, idxB, 18), 1, "no-cache sB ot");
  assert.equal(sumFact(inc, idxA, 16), 0, "cached sA tc");
  assert.equal(sumFact(inc, idxA, 18), 1, "cached sA ot");
  assert.equal(sumFact(inc, idxB, 16), 1, "cached sB tc");
  assert.equal(sumFact(inc, idxB, 18), 1, "cached sB ot");

  // Reassign reqB back to sA: both peers must invalidate and update to sA=(1,1), sB=(0,1).
  const db2 = new DatabaseSync(cfg.database);
  try {
    db2.prepare("UPDATE requests SET session_id = ? WHERE message_id = 'reqB'").run(sA);
  } finally {
    db2.close();
  }
  const full2 = buildUsageRows(cfg, now);
  const inc2 = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(inc2), JSON.stringify(full2));
  assert.equal(cache.stats.recomputed, 2);
  assert.equal(sumFact(inc2, inc2.sessions.findIndex((s) => s.key === sA), 16), 1);
  assert.equal(sumFact(inc2, inc2.sessions.findIndex((s) => s.key === sB), 16), 0);
});

test("R1-3 & R1-4: same-length family replacement and equal-output family tie-breaking", async () => {
  const home = makeHome();
  const rawCfg = JSON.parse(readFileSync(home.config, "utf8"));
  writeFileSync(home.config, JSON.stringify({ ...rawCfg, timeZone: "UTC" }));
  const docs = join(home.dir, "work");
  mkdirSync(join(docs, "alpha", ".git"), { recursive: true });
  const at = (p) => ({ cwd: join(docs, p) });
  const sLate = sid(8230);
  const sEarly = sid(8231);

  // Insert Sonnet first (in a later session), then Opus (in an earlier session), each with output = 10.
  writeTranscript(home.transcripts, "alpha", sLate, [
    user("2026-11-02T01:00:00Z", "late", at("alpha")),
    assistant("2026-11-02T01:00:05Z", "m-sonnet", { output_tokens: 10 }, { model: "claude-sonnet-5-5", rec: at("alpha") }),
  ]);
  await scan(loadConfig(home.config));
  writeTranscript(home.transcripts, "alpha", sEarly, [
    user("2026-11-01T01:00:00Z", "early", at("alpha")),
    assistant("2026-11-01T01:00:05Z", "m-opus", { output_tokens: 10 }, { model: "claude-opus-5-5", rec: at("alpha") }),
  ]);
  await scan(loadConfig(home.config));

  const cfg = { ...loadConfig(home.config), timeZone: "UTC" };
  const now = new Date("2026-11-02T12:00:00Z");
  const cache = {};

  // R1-4: equal output (10 == 10) must break ties by global first request rowid: Sonnet (0) before Opus (1).
  const full = buildUsageRows(cfg, now);
  const inc = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(inc), JSON.stringify(full));
  assert.deepEqual(full.models, ["Sonnet", "Opus"]);
  const earlyIdx = full.sessions.findIndex((s) => s.key === sEarly);
  const lateIdx = full.sessions.findIndex((s) => s.key === sLate);
  assert.equal(full.facts.find((f) => f[0] === lateIdx)[3], 0, "Sonnet fact index 0");
  assert.equal(full.facts.find((f) => f[0] === earlyIdx)[3], 1, "Opus fact index 1");

  // R1-3: same-length family replacement ('sonnet' -> 'fable' or 'nova' -> 'opus') must invalidate cache.
  const db = new DatabaseSync(cfg.database);
  try {
    db.prepare("UPDATE requests SET family = 'nova' WHERE message_id = 'm-opus'").run();
    buildUsageRows(cfg, now, cache); // warm with 'nova'
    db.prepare("UPDATE requests SET family = 'opus' WHERE message_id = 'm-opus'").run();
  } finally {
    db.close();
  }
  const full3 = buildUsageRows(cfg, now);
  const inc3 = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(inc3), JSON.stringify(full3));
  assert.equal(cache.stats.recomputed, 1);
  assert.ok(inc3.models.includes("Opus") && !inc3.models.includes("nova"));
});

test("R1-5: partial dirty batch (>200 sessions) reads only dirty sessions' detail rows", async () => {
  const home = makeHome();
  const rawCfg = JSON.parse(readFileSync(home.config, "utf8"));
  writeFileSync(home.config, JSON.stringify({ ...rawCfg, timeZone: "UTC" }));
  const docs = join(home.dir, "work");
  mkdirSync(join(docs, "alpha", ".git"), { recursive: true });
  const at = (p) => ({ cwd: join(docs, p) });
  const sids = [];
  for (let i = 0; i < 250; i++) {
    const id = sid(8300 + i);
    sids.push(id);
    writeTranscript(home.transcripts, "alpha", id, [
      user("2026-11-01T01:00:00Z", `u${i}`, at("alpha")),
      assistant("2026-11-01T01:00:05Z", `m${i}-1`, { output_tokens: 10 }, at("alpha")),
      assistant("2026-11-01T01:00:10Z", `m${i}-2`, { output_tokens: 10 }, at("alpha")),
    ]);
  }
  await scan(loadConfig(home.config));

  const cfg = { ...loadConfig(home.config), timeZone: "UTC" };
  const now = new Date("2026-11-01T12:00:00Z");
  const cache = {};
  buildUsageRows(cfg, now, cache);
  assert.equal(cache.stats.total, 250);
  assert.equal(cache.stats.recomputed, 250);
  assert.equal(cache.stats.rowsRead, 750); // 500 requests + 250 owner_messages (not batched)

  // Mutate 201 sessions' titles (> old 200 threshold, < 250 total).
  const db = new DatabaseSync(cfg.database);
  try {
    db.exec("BEGIN");
    const upd = db.prepare("UPDATE sessions SET title = 'edited' WHERE id = ?");
    for (let i = 0; i < 201; i++) upd.run(sids[i]);
    db.exec("COMMIT");
  } finally {
    db.close();
  }

  const full = buildUsageRows(cfg, now);
  const inc = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(inc), JSON.stringify(full));
  assert.equal(cache.stats.recomputed, 201);
  assert.equal(cache.stats.rowsRead, 201 * 3); // 2 requests + 1 owner_message per dirty session = 603, NOT 750!
});

test("scanning a new session in a new project recomputes only that session", async () => {
  const home = makeHome();
  const rawCfg = JSON.parse(readFileSync(home.config, "utf8"));
  writeFileSync(home.config, JSON.stringify({ ...rawCfg, timeZone: "UTC" }));
  const docs = join(home.dir, "work");
  for (const p of ["alpha", "beta", "gamma"]) mkdirSync(join(docs, p, ".git"), { recursive: true });
  const at = (p) => ({ cwd: join(docs, p) });
  const s1 = sid(8401);
  const s2 = sid(8402);
  const s3 = sid(8403);

  writeTranscript(home.transcripts, "alpha", s1, [
    user("2026-11-01T01:00:00Z", "u1", at("alpha")),
    assistant("2026-11-01T01:00:05Z", "m1", { output_tokens: 10 }, at("alpha")),
  ]);
  writeTranscript(home.transcripts, "beta", s2, [
    user("2026-11-01T02:00:00Z", "u2", at("beta")),
    assistant("2026-11-01T02:00:05Z", "m2", { output_tokens: 20 }, at("beta")),
  ]);
  await scan(loadConfig(home.config));

  const cfg = { ...loadConfig(home.config), timeZone: "UTC" };
  const now = new Date("2026-11-01T12:00:00Z");
  const cache = {};
  const first = buildUsageRows(cfg, now, cache);
  assert.equal(cache.stats.total, 2);
  assert.equal(cache.stats.recomputed, 2);

  // Add a brand-new session in a new project ("gamma") and scan, which updates projects sidecar + projects_hash.
  writeTranscript(home.transcripts, "gamma", s3, [
    user("2026-11-01T03:00:00Z", "u3", at("gamma")),
    assistant("2026-11-01T03:00:05Z", "m3", { output_tokens: 30 }, at("gamma")),
  ]);
  await scan(loadConfig(home.config));

  const full = buildUsageRows(loadConfig(home.config), now);
  const inc = buildUsageRows(loadConfig(home.config), now, cache);
  assert.equal(JSON.stringify(inc), JSON.stringify(full));
  assert.equal(cache.stats.total, 3);
  assert.equal(cache.stats.recomputed, 1);
  assert.equal(inc.projects.length, 3);
  assert.ok(inc.sessions.some((s) => s.key === s3));
});

test("R1-3: detects swapped model/family across reused rowids (generation reset), in-place UPDATE, and cross-session-owned file", async () => {
  const home = makeHome();
  const rawCfg = JSON.parse(readFileSync(home.config, "utf8"));
  writeFileSync(home.config, JSON.stringify({ ...rawCfg, timeZone: "UTC" }));
  const docs = join(home.dir, "work");
  mkdirSync(join(docs, "alpha", ".git"), { recursive: true });
  const at = (p) => ({ cwd: join(docs, p) });
  const s1 = sid(8501);
  const sOther = sid(8502);

  writeTranscript(home.transcripts, "alpha", s1, [
    user("2026-11-01T01:00:00Z", "u1", at("alpha")),
    assistant("2026-11-01T01:00:05Z", "r-h1", { output_tokens: 10 }, { model: "claude-sonnet-5-5", rec: at("alpha") }),
    assistant("2026-11-01T02:00:05Z", "r-h2", { output_tokens: 10 }, { model: "claude-opus-5-5", rec: at("alpha") }),
  ]);
  writeTranscript(home.transcripts, "alpha", sOther, [
    user("2026-11-01T03:00:00Z", "u2", at("alpha")),
    assistant("2026-11-01T03:00:05Z", "r-other", { output_tokens: 5 }, { model: "claude-opus-5-5", rec: at("alpha") }),
  ]);
  await scan(loadConfig(home.config));

  const cfg = { ...loadConfig(home.config), timeZone: "UTC" };
  const now = new Date("2026-11-01T12:00:00Z");
  const modelAtHour = (rows, sessionId, hour) => {
    const si = rows.sessions.findIndex((s) => s.key === sessionId);
    const fact = rows.facts.find((f) => f[0] === si && f[2] === hour);
    return fact ? rows.models[fact[3]] : null;
  };

  // Warm cache: hour 1 = Sonnet, hour 2 = Opus.
  const cache = {};
  const init = buildUsageRows(cfg, now, cache);
  assert.equal(modelAtHour(init, s1, 1), "Sonnet");
  assert.equal(modelAtHour(init, s1, 2), "Opus");

  // (a) Generation reset: bump files.generation, delete s1 requests, reinsert with swapped model/family reusing rowids.
  const db = new DatabaseSync(cfg.database);
  try {
    const fileId = db.prepare("SELECT id FROM files WHERE session_id = ?").get(s1).id;
    const rows = db.prepare("SELECT rowid, * FROM requests WHERE session_id = ? ORDER BY line").all(s1);
    db.exec("BEGIN");
    db.prepare("UPDATE files SET generation = generation + 1 WHERE id = ?").run(fileId);
    db.prepare("DELETE FROM requests WHERE session_id = ?").run(s1);
    const ins = db.prepare(`INSERT INTO requests(rowid, message_id, file_id, line, session_id, agent_id, ts, day, hour, model, family, effort, is_sub, input, output, thinking, cache_read, cache_write, cache_write_1h, rebuild, rebuild_gap, rebuild_extra)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const swapped = rows[rows.length - 1 - i];
      ins.run(r.rowid, r.message_id, r.file_id, r.line, r.session_id, r.agent_id, r.ts, r.day, r.hour, swapped.model, swapped.family, r.effort, r.is_sub, r.input, r.output, r.thinking, r.cache_read, r.cache_write, r.cache_write_1h, r.rebuild, r.rebuild_gap, r.rebuild_extra);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  const fullA = buildUsageRows(cfg, now);
  const incA = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(incA), JSON.stringify(fullA));
  assert.equal(modelAtHour(incA, s1, 1), "Opus", "(a) hour 1 after generation reset");
  assert.equal(modelAtHour(incA, s1, 2), "Sonnet", "(a) hour 2 after generation reset");

  // (b) In-place swap via UPDATE without generation change (swap back to Sonnet at hour 1, Opus at hour 2).
  const db2 = new DatabaseSync(cfg.database);
  try {
    db2.exec("BEGIN");
    db2.prepare("UPDATE requests SET model = 'claude-sonnet-5-5', family = 'sonnet' WHERE message_id = 'r-h1'").run();
    db2.prepare("UPDATE requests SET model = 'claude-opus-5-5', family = 'opus' WHERE message_id = 'r-h2'").run();
    db2.exec("COMMIT");
  } finally {
    db2.close();
  }
  const fullB = buildUsageRows(cfg, now);
  const incB = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(incB), JSON.stringify(fullB));
  assert.equal(modelAtHour(incB, s1, 1), "Sonnet", "(b) hour 1 after in-place UPDATE");
  assert.equal(modelAtHour(incB, s1, 2), "Opus", "(b) hour 2 after in-place UPDATE");

  // (c) Cross-session-owned file: files.session_id = sOther while requests.session_id = s1, then swap in-place.
  const db3 = new DatabaseSync(cfg.database);
  try {
    db3.exec("BEGIN");
    db3.prepare("UPDATE files SET session_id = ? WHERE session_id = ?").run(sOther, s1);
    db3.exec("COMMIT");
  } finally {
    db3.close();
  }
  buildUsageRows(cfg, now, cache); // warm with cross-session file ownership
  const db4 = new DatabaseSync(cfg.database);
  try {
    db4.exec("BEGIN");
    db4.prepare("UPDATE requests SET model = 'claude-opus-5-5', family = 'opus' WHERE message_id = 'r-h1'").run();
    db4.prepare("UPDATE requests SET model = 'claude-sonnet-5-5', family = 'sonnet' WHERE message_id = 'r-h2'").run();
    db4.exec("COMMIT");
  } finally {
    db4.close();
  }
  const fullC = buildUsageRows(cfg, now);
  const incC = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(incC), JSON.stringify(fullC));
  assert.equal(modelAtHour(incC, s1, 1), "Opus", "(c) hour 1 after cross-session file swap");
  assert.equal(modelAtHour(incC, s1, 2), "Sonnet", "(c) hour 2 after cross-session file swap");
});

test("R3-1: detects cross-row swaps of tool_calls.is_error, owner_messages.line, and requests.output", async () => {
  const home = makeHome();
  const rawCfg = JSON.parse(readFileSync(home.config, "utf8"));
  writeFileSync(home.config, JSON.stringify({ ...rawCfg, timeZone: "UTC" }));
  const docs = join(home.dir, "work");
  mkdirSync(join(docs, "alpha", ".git"), { recursive: true });
  const at = (p) => ({ cwd: join(docs, p) });
  const s1 = sid(8601);

  writeTranscript(home.transcripts, "alpha", s1, [
    user("2026-11-01T01:00:00Z", "u1", at("alpha")),
    assistant("2026-11-01T01:00:05Z", "r1", { output_tokens: 10 }, {
      content: [{ type: "tool_use", id: "tc1", name: "Bash" }], rec: at("alpha"),
    }),
    user("2026-11-01T01:00:06Z", [{ type: "tool_result", tool_use_id: "tc1", content: "ok" }], at("alpha")),
    user("2026-11-01T02:00:00Z", "u2", at("alpha")),
    assistant("2026-11-01T02:00:05Z", "r2", { output_tokens: 20 }, {
      content: [{ type: "tool_use", id: "tc2", name: "Bash" }], rec: at("alpha"),
    }),
    user("2026-11-01T02:00:06Z", [{ type: "tool_result", tool_use_id: "tc2", content: "err", is_error: true }], at("alpha")),
  ]);
  await scan(loadConfig(home.config));

  const cfg = loadConfig(home.config);
  const now = new Date("2026-11-01T12:00:00Z");
  const cache = {};
  const hourly = (rows, col) => [1, 2].map((h) => rows.facts.find((f) => f[2] === h)?.[col] ?? 0);

  // Warm cache: te = [0, 1], ot = [1, 1], o = [10, 20].
  const init = buildUsageRows(cfg, now, cache);
  assert.deepEqual(hourly(init, 17), [0, 1], "initial hourly te");
  assert.deepEqual(hourly(init, 18), [1, 1], "initial hourly ot");
  assert.deepEqual(hourly(init, 8), [10, 20], "initial hourly o");

  // 1. Swap tool_calls.is_error (0 <-> 1) between the two rows.
  const db = new DatabaseSync(cfg.database);
  try {
    db.prepare("UPDATE tool_calls SET is_error = 1 - coalesce(is_error, 0) WHERE session_id = ?").run(s1);
  } finally {
    db.close();
  }
  const full1 = buildUsageRows(cfg, now);
  const inc1 = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(inc1), JSON.stringify(full1));
  assert.deepEqual(hourly(inc1, 17), [1, 0], "hourly te after is_error swap");

  // 2. Swap owner_messages placement so both owner messages land before r2 (ot = [0, 2] -> then swap back).
  const db2 = new DatabaseSync(cfg.database);
  try {
    const reqLines = db2.prepare("SELECT line FROM requests WHERE session_id = ? ORDER BY line").all(s1).map((r) => r.line);
    const oms = db2.prepare("SELECT uuid, line FROM owner_messages WHERE session_id = ? ORDER BY line").all(s1);
    db2.exec("BEGIN");
    db2.prepare("UPDATE owner_messages SET line = ? WHERE uuid = ?").run(reqLines[0], oms[0].uuid);
    db2.prepare("UPDATE owner_messages SET line = ? WHERE uuid = ?").run(reqLines[1] - 1, oms[1].uuid);
    db2.exec("COMMIT");
  } finally {
    db2.close();
  }
  const full2 = buildUsageRows(cfg, now);
  const inc2 = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(inc2), JSON.stringify(full2));
  assert.deepEqual(hourly(inc2, 18), [0, 2], "hourly ot after owner_messages line move");

  // 3. Swap requests.output (10 <-> 20) between hour 1 and hour 2.
  const db3 = new DatabaseSync(cfg.database);
  try {
    db3.prepare("UPDATE requests SET output = 30 - output WHERE session_id = ?").run(s1);
  } finally {
    db3.close();
  }
  const full3 = buildUsageRows(cfg, now);
  const inc3 = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(inc3), JSON.stringify(full3));
  assert.deepEqual(hourly(inc3, 8), [20, 10], "hourly o after output swap");
});

test("split-file same-line tie preserves rowid order across partial rebuild", async () => {
  const home = makeHome();
  const rawCfg = JSON.parse(readFileSync(home.config, "utf8"));
  writeFileSync(home.config, JSON.stringify({ ...rawCfg, timeZone: "UTC" }));
  const docs = join(home.dir, "work");
  mkdirSync(join(docs, "alpha", ".git"), { recursive: true });
  const at = (p) => ({ cwd: join(docs, p) });
  const sA = sid(8701);
  const sB = sid(8702);

  writeTranscript(home.transcripts, "alpha", sA, [
    user("2026-11-01T01:00:00Z", "uA", at("alpha")),
    assistant("2026-11-01T01:00:05Z", "rA", { output_tokens: 10 }, at("alpha")),
  ]);
  writeTranscript(home.transcripts, "alpha", sB, [
    user("2026-11-01T02:00:00Z", "uB", at("alpha")),
    assistant("2026-11-01T02:00:05Z", "rB", { output_tokens: 20 }, at("alpha")),
  ]);
  await scan(loadConfig(home.config));

  // Create two mirror copies (local + remote) for sA's file so both map to the same canonical file,
  // put rA in file 1 (line 2, lower rowid) and rB in file 2 (line 2, higher rowid), and one Bash tool call at file 2 line 2.
  const cfg = loadConfig(home.config);
  const db = new DatabaseSync(cfg.database);
  try {
    const f1 = db.prepare("SELECT id, path FROM files WHERE session_id = ? AND kind = 'main'").get(sA);
    const f2Id = db.prepare("INSERT INTO files(source, provider, path, kind, session_id) VALUES ('remote', 'claude', ?, 'main', ?)").run(f1.path, sA).lastInsertRowid;
    db.prepare("UPDATE requests SET file_id = ?, line = 2 WHERE message_id = 'rA'").run(f1.id);
    db.prepare("UPDATE requests SET file_id = ?, line = 2 WHERE message_id = 'rB'").run(f2Id);
    db.prepare("INSERT INTO tool_calls(id, file_id, line, session_id, ts, name, model, is_error) VALUES ('tc-tie', ?, 2, ?, '2026-11-01T02:00:05Z', 'Bash', 'claude-opus-5-5', 0)").run(f2Id, sB);
  } finally {
    db.close();
  }

  const now = new Date("2026-11-01T12:00:00Z");
  const cache = {};
  const tcOf = (rows, id) => rows.facts.filter((f) => f[0] === rows.sessions.findIndex((s) => s.key === id)).reduce((n, f) => n + f[16], 0);

  // Warm cache: rB has higher rowid at line 2, so before(cfid, 2) picks rB -> [tc(A), tc(B)] = [0, 1].
  const init = buildUsageRows(cfg, now, cache);
  assert.deepEqual([tcOf(init, sA), tcOf(init, sB)], [0, 1]);

  // Dirty only sB via title change: partial rebuild must still sort (line, rowid) and keep [tc(A), tc(B)] = [0, 1].
  const db2 = new DatabaseSync(cfg.database);
  try {
    db2.prepare("UPDATE sessions SET title = 'changed' WHERE id = ?").run(sB);
  } finally {
    db2.close();
  }
  const full = buildUsageRows(cfg, now);
  const inc = buildUsageRows(cfg, now, cache);
  assert.equal(JSON.stringify(inc), JSON.stringify(full));
  assert.deepEqual([tcOf(inc, sA), tcOf(inc, sB)], [0, 1]);
});
