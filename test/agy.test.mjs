import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { buildUsageRows } from "../src/dashboard.mjs";
import { buildModel, slice } from "../dashboard/src/model.ts";
import { buildContextVM } from "../dashboard/src/vm/context.ts";
import { assistant, compaction, cost, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { runLlmtop } from "./fixtures/home.mjs";

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

function makeAgyHome() {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-agy-"));
  const agyHome = join(dir, "agy-home");
  mkdirSync(join(agyHome, "brain"), { recursive: true });
  const cfg = join(dir, "llmtop.config.json");
  writeFileSync(cfg, JSON.stringify({ providers: { agy: { transcripts: agyHome } }, data: "data", prices: "prices.md", timeZone: "Etc/GMT-7" }));
  return { dir, agyHome, cfg, run: (...a) => runLlmtop(cfg, a) };
}

test("agy ingests PLANNER_RESPONSE without subtracting cache_read, splits model/effort, reads summaries.db, and rebuilds from archive", () => {
  const home = makeAgyHome();
  const repo = join(home.dir, "work", "beta");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(home.dir, "prices.md"), `| model | from | input | output | cache read | cache write 5m | cache write 1h |
| --- | --- | --- | --- | --- | --- | --- |
| gemini-4-neon | 2026-10-01 | 3 | 15 | 0.15 | 3 | 3 |
| gemini-4-carbon | 2026-10-01 | 2 | 10 | 0.10 | 2 | 2 |
| gemini-4-carbon | 2026-12-01 | 4 | 20 | 0.20 | 4 | 4 |
| gemini-5-carbon | 2026-12-01 | 4 | 20 | 0.20 | 4 | 4 |
`);

  const convMain = "conv-main-1111";
  const convSub = "conv-sub-2222";
  mkdirSync(join(home.agyHome, "brain", convMain, ".system_generated", "logs"), { recursive: true });
  mkdirSync(join(home.agyHome, "brain", convSub, ".system_generated", "logs"), { recursive: true });

  const sumDb = new DatabaseSync(join(home.agyHome, "conversation_summaries.db"));
  sumDb.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT, agent_name TEXT);");
  sumDb.exec("CREATE TABLE conversation_parents(conversation_id TEXT PRIMARY KEY, parent_id TEXT);");
  sumDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(
    convMain, "Build multi-provider support", JSON.stringify([pathToFileURL(repo).href]), "", "",
  );
  sumDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(
    convSub, "Codebase Research", JSON.stringify([pathToFileURL(repo).href]), convMain, "research",
  );
  sumDb.close();

  writeFileSync(join(home.agyHome, "brain", convMain, ".system_generated", "logs", "transcript.jsonl"), jsonl([
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-26T02:00:00Z", content: "Inspect codebase" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-26T02:00:05Z", model: "gemini-4-neon-xhigh", input_tokens: 1000, cache_read_tokens: 5000, output_tokens: 200, tool_calls: [{ name: "run_command", args: {} }] },
    { step_index: 2, source: "SYSTEM", type: "GENERIC", status: "ERROR", created_at: "2026-11-26T02:00:06Z", content: "", error: "command failed" },
  ]));

  writeFileSync(join(home.agyHome, "brain", convSub, ".system_generated", "logs", "transcript.jsonl"), jsonl([
    { step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-02T02:00:00Z", model: "gemini-4-carbon-medium", input_tokens: 500, cache_read_tokens: 1000, output_tokens: 100, tool_calls: [{ name: "read_file", args: {} }] },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-02T02:01:00Z", model: "gemini-5-carbon-high", input_tokens: 500, cache_read_tokens: 0, output_tokens: 100 },
    { step_index: 2, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", created_at: "2026-12-02T02:02:00Z", content: "# Resuming from a compaction\nSynthetic summary." },
    { step_index: 3, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", created_at: "2026-12-02T02:03:00Z", content: "An unrelated checkpoint" },
  ]));

  assert.equal(home.run("scan").code, 0);

  const u = JSON.parse(home.run("usage", "--since", "2026-11-26", "--until", "2026-12-02", "--by", "model", "--json").stdout);
  assert.equal(u.total.sessions, 1);
  assert.equal(u.total.i, 2000);
  assert.equal(u.total.cr, 6000);
  assert.equal(u.total.o, 400);
  // Cost:
  // 2026-11-26 gemini-4-neon: 1000*3/1e6 + 5000*0.15/1e6 + 200*15/1e6 = 0.00675
  // 2026-12-02 gemini-4-carbon: 500*4/1e6 + 1000*0.20/1e6 + 100*20/1e6 = 0.0042
  // 2026-12-02 gemini-5-carbon: 500*4/1e6 + 100*20/1e6 = 0.004
  assert.ok(Math.abs(u.total.c - 0.01495) < 1e-9);

  const dash = buildUsageRows(loadConfig(home.cfg));
  // A subagent's completed compaction is attached to its parent, with wait still unknown.
  assert.deepEqual(dash.compactions.map((x) => [x[4], x[8]]), [[1, null]]);
  assert.deepEqual(dash.providers, ["Antigravity"]);
  assert.deepEqual(dash.projects, ["beta"]);
  assert.equal(dash.sessions[0].title, "Build multi-provider support");
  assert.deepEqual(dash.models.sort(), ["Gemini Carbon", "Gemini Neon"]);
  assert.equal(dash.subagents.length, 1);
  assert.equal(dash.types[0], "research");
  assert.deepEqual(dash.tools[0], { run_command: [1, 1], read_file: [1, 0] });

  // Delete host dir & database and recover strictly from archive/agy/.
  rmSync(home.agyHome, { recursive: true });
  rmSync(join(home.dir, "data", "usage.db"));
  assert.equal(home.run("scan").code, 0);
  const after = buildUsageRows(loadConfig(home.cfg));
  assert.equal(after.sessions[0].title, "Build multi-provider support");
  assert.deepEqual(after.projects, ["beta"]);
  assert.equal(after.subagents.length, 1);
});

test("multi-provider CLI and dashboard stay in parity and hide providers with no data", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-multi-"));
  const claudeDir = join(dir, "claude");
  const codexDir = join(dir, "codex", "sessions");
  const agyDir = join(dir, "agy");
  mkdirSync(join(codexDir, "2026", "11", "10"), { recursive: true });
  mkdirSync(join(agyDir, "brain", "c1", ".system_generated", "logs"), { recursive: true });
  const repo = join(dir, "work", "gamma");
  mkdirSync(join(repo, ".git"), { recursive: true });

  writeFileSync(join(dir, "prices.md"), `| model | from | input | output | cache read | cache write 5m | cache write 1h |
| --- | --- | --- | --- | --- | --- | --- |
| claude-sonnet-5-5 | 2026-10-01 | 2 | 10 | 0.10 | 2.50 | 4 |
| gpt-6.2-sol | 2026-10-01 | 2 | 10 | 0.10 | 2 | 2 |
| gemini-4-neon | 2026-10-01 | 3 | 15 | 0.15 | 3 | 3 |
`);
  const cfg = join(dir, "llmtop.config.json");
  writeFileSync(cfg, JSON.stringify({
    providers: { claude: { transcripts: claudeDir }, codex: { transcripts: codexDir }, agy: { transcripts: agyDir } },
    data: "data", prices: "prices.md", timeZone: "Etc/GMT-7",
  }));

  writeTranscript(claudeDir, "gamma", sid(1), [
    user("2026-11-10T01:00:00Z", "claude hi", { cwd: repo }),
    assistant("2026-11-10T01:00:05Z", "m1", { input_tokens: 100, output_tokens: 50 }, { model: "claude-sonnet-5-5", rec: { cwd: repo } }),
  ]);
  writeFileSync(join(codexDir, "2026", "11", "10", `rollout-2026-11-10T09-00-00-${sid(2)}.jsonl`), jsonl([
    { timestamp: "2026-11-10T01:00:00Z", type: "session_meta", payload: { id: sid(2), cwd: repo } },
    { timestamp: "2026-11-10T01:00:01Z", type: "turn_context", payload: { model: "gpt-6.2-sol", cwd: repo } },
    { timestamp: "2026-11-10T01:00:02Z", type: "token_usage_record", payload: { response_id: "r1", usage: { input_tokens: 200, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 75 } } },
  ]));
  // Leave AGY empty on first scan -> only Claude and Codex should appear.
  assert.equal(runLlmtop(cfg, ["scan"]).code, 0);
  let dash = buildUsageRows(loadConfig(cfg));
  assert.deepEqual([...dash.providers].sort(), ["Claude", "Codex"]);

  // Now populate AGY and re-scan -> all 3 providers appear and match CLI --by provider & --provider filters.
  writeFileSync(join(agyDir, "brain", "c1", ".system_generated", "logs", "transcript.jsonl"), jsonl([
    { step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-11-10T01:00:00Z", model: "gemini-4-neon-high", input_tokens: 300, cache_read_tokens: 0, output_tokens: 120 },
  ]));
  assert.equal(runLlmtop(cfg, ["scan"]).code, 0);
  dash = buildUsageRows(loadConfig(cfg));
  assert.deepEqual([...dash.providers].sort(), ["Antigravity", "Claude", "Codex"]);

  const byProv = JSON.parse(runLlmtop(cfg, ["usage", "--since", "2026-11-10", "--until", "2026-11-10", "--by", "provider", "--json"]).stdout);
  assert.deepEqual(Object.fromEntries(byProv.groups[0].rows.map((r) => [r.key, r.o])), { Claude: 50, Codex: 75, Antigravity: 120 });

  const onlyCodex = JSON.parse(runLlmtop(cfg, ["usage", "--since", "2026-11-10", "--until", "2026-11-10", "--provider", "codex", "--json"]).stdout);
  assert.equal(onlyCodex.total.o, 75);
  assert.equal(onlyCodex.total.sessions, 1);

  const bad = runLlmtop(cfg, ["usage", "--provider", "nope"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /no provider named nope/);
});

test("agy extracts working time, line diffs, content error markers, skills, and implicit cache rebuilds", () => {
  const home = makeAgyHome();
  const repo = join(home.dir, "work", "epsilon");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(home.dir, "prices.md"), `| model | from | input | output | cache read | cache write 5m | cache write 1h |
| --- | --- | --- | --- | --- | --- | --- |
| gemini-4-neon | 2026-10-01 | 3 | 15 | 0.15 | 3 | 3 |
`);

  const conv = "conv-rich-3333";
  mkdirSync(join(home.agyHome, "brain", conv, ".system_generated", "logs"), { recursive: true });
  const sumDb = new DatabaseSync(join(home.agyHome, "conversation_summaries.db"));
  sumDb.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT, agent_name TEXT);");
  sumDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(conv, "Rich metrics", JSON.stringify([pathToFileURL(repo).href]), "", "");
  sumDb.close();

  writeFileSync(join(home.agyHome, "brain", conv, ".system_generated", "logs", "transcript.jsonl"), jsonl([
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-11-26T02:00:00Z", content: "/plan update file" },
    {
      step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-11-26T02:00:04Z",
      model: "gemini-4-neon-high", input_tokens: 30000, cache_read_tokens: 0, output_tokens: 150,
      tool_calls: [
        { name: "read_file", args: { Path: JSON.stringify("/home/u/.agents/skills/plan/SKILL.md") } },
        { name: "edit_file", args: { Target: JSON.stringify("line1\nold2"), Replacement: JSON.stringify("line1\nnew2\nnew3") } },
        { name: "write_file", args: { Content: JSON.stringify("a\nb\n") } },
      ],
    },
    { step_index: 2, source: "SYSTEM", type: "GENERIC", created_at: "2026-11-26T02:00:06Z", content: "Command exited with code 1\nfailed" },
    { step_index: 3, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-11-26T02:07:06Z", content: "continue" },
    { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-11-26T02:07:09Z", model: "gemini-4-neon-high", input_tokens: 25000, cache_read_tokens: 10000, output_tokens: 80 },
  ]));

  assert.equal(home.run("scan").code, 0);
  const dash = buildUsageRows(loadConfig(home.cfg));
  const sess = dash.sessions[0];
  assert.equal(sess.api, 7);
  assert.equal(sess.tool, 2);
  assert.equal(sess.la, 4);
  assert.equal(sess.lr, 1);
  assert.deepEqual(dash.tools[0].write_file, [1, 1]);
  assert.deepEqual(dash.skills[0].plan, [1, 1, 0, "2026-11-26"]);
  assert.equal(dash.skillSources.plan, "personal");

  const u = JSON.parse(home.run("usage", "--since", "2026-11-26", "--until", "2026-11-26", "--json").stdout);
  assert.equal(u.total.rebuild.start.n, 1);
  assert.equal(u.total.rebuild.idle.n, 1);
  assert.equal(u.total.rebuild.idle.tokens, 25000);
});

test("agy scan cuts preserve timing, tool and skill errors, and models through archive rebuilds", (t) => {
  const at = (s) => `2026-11-26T02:00:${s}Z`;
  const rows = [
    { step_index: 0, type: "USER_INPUT", created_at: at("00"), content: "Run tool" },
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: at("04"), tool_calls: [
      { name: "read_file", args: { Path: "skills/example/SKILL.md" } },
    ] },
    { step_index: 2, type: "GENERIC", created_at: at("06"), status: "ERROR" },
    { step_index: 3, type: "PLANNER_RESPONSE", model: "example-a" },
    { step_index: 4, type: "CHECKPOINT", created_at: at("08"), input_tokens: 100 },
    { step_index: 5, type: "PLANNER_RESPONSE", created_at: at("11"), model: "example-b", input_tokens: 200 },
  ];
  const scan = (home) => {
    const result = home.run("scan");
    assert.equal(result.code, 0, result.stderr);
  };
  const dbPath = (home) => join(home.dir, "data", "usage.db");
  const figures = (home) => {
    const db = new DatabaseSync(dbPath(home), { readOnly: true });
    try {
      const values = (sql) => db.prepare(sql).all().map(Object.values);
      return {
        time: values("SELECT api_ms, tool_ms FROM sessions"),
        tools: values("SELECT name, is_error FROM tool_calls ORDER BY line, id"),
        skills: values("SELECT name, is_error FROM skills ORDER BY line, id"),
        models: values("SELECT model FROM requests ORDER BY line"),
      };
    } finally {
      db.close();
    }
  };
  const ingest = (cut) => {
    const home = makeAgyHome();
    t.after(() => rmSync(home.dir, { recursive: true }));
    const logs = join(home.agyHome, "brain", "conv-cut", ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    const file = join(logs, "transcript.jsonl");
    writeFileSync(file, jsonl(rows.slice(0, cut)));
    scan(home);
    if (cut < rows.length) {
      appendFileSync(file, jsonl(rows.slice(cut)));
      scan(home);
    }
    return home;
  };

  const single = figures(ingest(rows.length));
  assert.deepEqual(single, {
    time: [[7000, 2000]],
    tools: [["read_file", 1]],
    skills: [["example", 1]],
    models: [["example-a"], ["example-b"]],
  });
  const results = [];
  for (let cut = 1; cut < rows.length; cut++) {
    const home = ingest(cut);
    const incremental = figures(home);
    rmSync(home.agyHome, { recursive: true });
    rmSync(dbPath(home));
    scan(home);
    results.push({ cut, incremental, rebuilt: figures(home) });
  }
  assert.deepEqual(results, results.map(({ cut }) => ({ cut, incremental: single, rebuilt: single })));
});

test("agy launched from a non-git folder resolves to the target git repo it edits", () => {
  const home = makeAgyHome();
  const parent = join(home.dir, "umbrella");
  const child = join(parent, "child-repo");
  mkdirSync(join(child, ".git"), { recursive: true });
  writeFileSync(join(home.dir, "prices.md"), `| model | from | input | output | cache read | cache write 5m | cache write 1h |
| --- | --- | --- | --- | --- | --- | --- |
| gemini-4-neon | 2026-10-01 | 3 | 15 | 0.15 | 3 | 3 |
`);

  const conv = "conv-target-4444";
  mkdirSync(join(home.agyHome, "brain", conv, ".system_generated", "logs"), { recursive: true });
  const sumDb = new DatabaseSync(join(home.agyHome, "conversation_summaries.db"));
  sumDb.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT, agent_name TEXT);");
  sumDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(conv, "Target child", JSON.stringify([pathToFileURL(parent).href]), "", "");
  sumDb.close();

  writeFileSync(join(home.agyHome, "brain", conv, ".system_generated", "logs", "transcript.jsonl"), jsonl([
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-11-26T03:00:00Z", content: "edit child" },
    {
      step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-11-26T03:00:02Z",
      model: "gemini-4-neon-high", input_tokens: 100, cache_read_tokens: 0, output_tokens: 20,
      tool_calls: [{ name: "edit_file", args: { Path: JSON.stringify(join(child, "app.ts")), Target: JSON.stringify("a"), Replacement: JSON.stringify("b") } }],
    },
  ]));

  assert.equal(home.run("scan").code, 0);
  const dash = buildUsageRows(loadConfig(home.cfg));
  assert.deepEqual(dash.projects, ["child-repo"]);
});

test("agy counts the tokens of the call that wrote a compaction's summary, once, under the model before it", () => {
  const home = makeAgyHome();
  writeFileSync(join(home.dir, "prices.md"), `| model | from | input | output | cache read | cache write 5m | cache write 1h |
| --- | --- | --- | --- | --- | --- | --- |
| gemini-4-neon | 2026-10-01 | 3 | 15 | 0.15 | 3 | 3 |
`);
  const logs = join(home.agyHome, "brain", "conv-compact", ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const file = join(logs, "transcript.jsonl");
  const at = (s) => `2026-12-02T02:00:${s}Z`;
  writeFileSync(file, jsonl([
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at("00"), content: "Go" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at("05"), model: "gemini-4-neon-high", input_tokens: 2000, cache_read_tokens: 500000, output_tokens: 300 },
  ]));
  assert.equal(home.run("scan").code, 0);

  // The model must survive the scan cut between the response and the checkpoint.
  appendFileSync(file, jsonl([
    { step_index: 2, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", created_at: at("20"), content: "# Resuming from a compaction\nSynthetic summary.", input_tokens: 5000, cache_read_tokens: 510000, output_tokens: 4000 },
    { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at("30"), model: "gemini-4-neon-high", input_tokens: 25000, cache_read_tokens: 0, output_tokens: 100 },
    { step_index: 4, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", created_at: at("40"), content: "No tokens, not a compaction" },
  ]));
  // The same transcript with no tokens on the summary call.
  const plain = makeAgyHome();
  writeFileSync(join(plain.dir, "prices.md"), readFileSync(join(home.dir, "prices.md")));
  const plainLogs = join(plain.agyHome, "brain", "conv-compact", ".system_generated", "logs");
  mkdirSync(plainLogs, { recursive: true });
  writeFileSync(join(plainLogs, "transcript.jsonl"), jsonl(readFileSync(file, "utf8").trim().split("\n").map((l) => {
    const r = JSON.parse(l);
    if (r.step_index === 2) for (const k of ["input_tokens", "cache_read_tokens", "output_tokens"]) delete r[k];
    return r;
  })));
  assert.equal(plain.run("scan").code, 0);
  const bareDash = buildUsageRows(loadConfig(plain.cfg));
  assert.equal(bareDash.compactions[0][14], null);
  const bare = bareDash.context.map((x) => x[6]);
  assert.ok(bare[0].some((x) => x > 0));

  const check = () => {
    const u = JSON.parse(home.run("usage", "--since", "2026-12-02", "--until", "2026-12-02", "--by", "model", "--json").stdout);
    assert.deepEqual([u.total.q, u.total.i, u.total.cr, u.total.o], [3, 32000, 1010000, 4400]);
    assert.ok(Math.abs(u.total.c - (32000 * 3 + 1010000 * 0.15 + 4400 * 15) / 1e6) < 1e-9);
    const dash = buildUsageRows(loadConfig(home.cfg));
    assert.equal(dash.compactions.length, 1);
    const db = new DatabaseSync(join(home.dir, "data", "usage.db"));
    const rows = db.prepare("SELECT model, effort, rebuild FROM requests ORDER BY line").all().map((r) => ({ ...r }));
    db.close();
    // The summary call ran between its line (:20) and the next response (:30).
    assert.equal(u.total.q && dash.sessions[0].api, 15);
    // Replayed at 200K: the summary call reads no context of its own, so the result is that of a transcript without it.
    assert.deepEqual(dash.context.map((x) => x[6]), bare);
    // The rewrite after the compaction keeps its cause: the summary call is no part of the restarted thread.
    assert.deepEqual(rows, [
      { model: "gemini-4-neon", effort: "high", rebuild: null },
      { model: "gemini-4-neon", effort: "high", rebuild: null },
      { model: "gemini-4-neon", effort: "high", rebuild: "compaction" },
    ]);
    const model = buildModel(dash), day = "2026-12-02";
    const filter = { from: day, to: day, provider: -1, machine: -1, project: -1, model: dash.compactions[0][2], effort: -1 };
    const vm = buildContextVM(model, slice(model, filter), [day], filter, "all");
    assert.ok(Math.abs(vm.total - 0.3135) < 1e-9);
    assert.equal(dash.compactions[0][14], 0.1515);
    // Compacting includes the $0.07125 extra cache rewrite after the summary.
    assert.equal(vm.current.compacting, 0.22275);
    assert.equal(vm.replay.recordedCost, 0.22275);
  };
  assert.equal(home.run("scan").code, 0);
  check();
  assert.equal(home.run("scan").code, 0);
  check();

  // A database from before this version is rebuilt from the archive.
  const db = new DatabaseSync(join(home.dir, "data", "usage.db"));
  db.exec("DELETE FROM requests WHERE line = 3; UPDATE meta SET value = '21' WHERE key = 'schema'; PRAGMA user_version = 21");
  db.close();
  assert.equal(home.run("scan").code, 0);
  check();

  // Keep another session warm so a change to either id goes through the batched fetch.
  const other = join(home.agyHome, "brain", "other", ".system_generated", "logs");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "transcript.jsonl"), readFileSync(file, "utf8").split("\n").slice(0, 2).join("\n") + "\n");
  assert.equal(home.run("scan").code, 0);
  const config = loadConfig(home.cfg), cache = {}, now = new Date(at("50"));
  assert.deepEqual(buildUsageRows(config, now, cache), buildUsageRows(config, now));
  const edit = new DatabaseSync(config.database);
  try {
    const { uuid } = edit.prepare("SELECT uuid FROM compactions").get();
    const verify = (cost) => {
      const cached = buildUsageRows(config, now, cache);
      assert.equal(cache.stats.recomputed, 1);
      assert.deepEqual(cached, buildUsageRows(config, now));
      assert.equal(cached.compactions[0][14], cost);
    };
    // Same line and timestamp, different id.
    edit.prepare("UPDATE compactions SET uuid = ?").run(`other-${uuid}`);
    verify(null);
    edit.prepare("UPDATE compactions SET uuid = ?").run(uuid);
    verify(0.1515);
    edit.exec("UPDATE requests SET message_id = message_id || ':other' WHERE line = 3");
    verify(null);
    edit.exec("UPDATE requests SET message_id = substr(message_id, 1, length(message_id) - 6), model = 'unpriced' WHERE line = 3");
    verify(null);
  } finally {
    edit.close();
  }
});

test("agy compactions without a priced call stay empty when their family has a host estimate", (t) => {
  const home = makeAgyHome();
  t.after(() => rmSync(home.dir, { recursive: true, force: true }));
  const transcripts = join(home.dir, "transcripts");
  const config = JSON.parse(readFileSync(home.cfg, "utf8"));
  config.providers.claude = { transcripts };
  writeFileSync(home.cfg, JSON.stringify(config));
  const model = "fixture-model";
  writeFileSync(join(home.dir, "prices.md"), `| model | from | input | output | cache read | cache write 5m | cache write 1h |
| --- | --- | --- | --- | --- | --- | --- |
| ${model} | 2026-12-02 | 2 | 10 | 0.1 | 2 | 2 |
`);
  writeTranscript(transcripts, "fixture", sid(1), [
    assistant("2026-12-02T02:00:00Z", "request", {
      input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
    }, { model }),
    ...compaction("2026-12-02T02:01:00Z"),
    cost(0.004, { modelUsage: { [model]: { costUSD: 0.004, inputTokens: 1000, outputTokens: 200 } } }),
  ]);

  const logs = join(home.agyHome, "brain", "fixture", ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  // Both checkpoints are before the model's first price. Only the second records tokens.
  const checkpoint = { source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "# Resuming from a compaction" };
  writeFileSync(join(logs, "transcript.jsonl"), jsonl([
    { step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-12-01T02:00:00Z", model, input_tokens: 500, output_tokens: 100 },
    { ...checkpoint, step_index: 1, created_at: "2026-12-01T02:01:00Z" },
    { ...checkpoint, step_index: 2, created_at: "2026-12-01T02:02:00Z", input_tokens: 500, output_tokens: 100 },
  ]));
  assert.equal(home.run("scan").code, 0);
  const dash = buildUsageRows(loadConfig(home.cfg));
  const sums = (provider) => dash.compactions.filter((x) => dash.providers[dash.sessions[x[0]].pr] === provider)
    .map((x) => [dash.models[x[2]], x[14]]);
  assert.deepEqual(sums("Claude"), [[model, 0.002]]);
  assert.deepEqual(sums("Antigravity"), [[model, null], [model, null]]);
});

test("agy finds the model of a compaction's summary call when another copy of the conversation was read first", (t) => {
  // The mirror is written by hand: no scan here may reach for the machine.
  process.env.LLMTOP_NO_SYNC = "1";
  t.after(() => { delete process.env.LLMTOP_NO_SYNC; });
  const home = makeAgyHome();
  const rows = [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-02T02:00:00Z", content: "Go" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-02T02:00:05Z", model: "gemini-4-neon-high", input_tokens: 2000, cache_read_tokens: 500000, output_tokens: 300 },
    { step_index: 2, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", created_at: "2026-12-02T02:00:20Z", content: "# Resuming from a compaction\nSynthetic summary.", input_tokens: 5000, cache_read_tokens: 510000, output_tokens: 4000 },
  ];
  const config = JSON.parse(readFileSync(home.cfg, "utf8"));
  writeFileSync(home.cfg, JSON.stringify({ ...config, machines: { box: { host: "box.invalid" } } }));
  const put = (root, lines) => {
    const dir = join(root, "brain", "conv-shared", ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "transcript.jsonl"), jsonl(lines));
  };
  // The machine's archive, mirrored here as its sync does.
  const box = makeAgyHome();
  const mirror = (lines) => {
    put(box.agyHome, lines);
    assert.equal(box.run("scan").code, 0);
    cpSync(join(box.dir, "data", "archive"), join(home.dir, "data", "remotes", "box", "archive"), { recursive: true });
  };
  const models = () => {
    const db = new DatabaseSync(join(home.dir, "data", "usage.db"));
    const out = db.prepare("SELECT model, effort FROM requests ORDER BY line").all().map((r) => `${r.model} ${r.effort}`);
    db.close();
    return out;
  };
  put(home.agyHome, rows.slice(0, 2));
  mirror(rows.slice(0, 2));
  assert.equal(home.run("scan").code, 0);
  mirror(rows);
  assert.equal(home.run("scan").code, 0);
  assert.deepEqual(models(), ["gemini-4-neon high", "gemini-4-neon high"]);
  rmSync(join(home.dir, "data", "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.deepEqual(models(), ["gemini-4-neon high", "gemini-4-neon high"]);
});
