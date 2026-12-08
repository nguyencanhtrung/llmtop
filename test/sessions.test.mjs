import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { assistant, compaction, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome, runLlmtop } from "./fixtures/home.mjs";

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

test("sessions filters by canonical --cwd, ignores other-cwd sessions touching repo files, orders by last_ts DESC, and respects --limit", () => {
  const home = makeHome();
  const repoA = join(home.dir, "work", "alpha");
  const repoB = join(home.dir, "work", "beta");
  mkdirSync(join(repoA, ".git"), { recursive: true });
  mkdirSync(join(repoB, ".git"), { recursive: true });
  const linkToA = join(home.dir, "alpha-link");
  symlinkSync(repoA, linkToA);

  const sOld = sid(1);
  const sNew = sid(2);
  const sOtherCwd = sid(3);

  writeTranscript(home.transcripts, "alpha", sOld, [
    user("2026-12-01T01:00:00Z", "older task", { cwd: repoA }),
    assistant("2026-12-01T01:00:05Z", "m1", { output_tokens: 10 }, { rec: { cwd: repoA } }),
    ...compaction("2026-12-01T01:00:10Z", { cwd: repoA }),
  ]);

  writeTranscript(home.transcripts, "alpha", sNew, [
    user("2026-12-02T01:00:00Z", "newer task", { cwd: repoA }),
    assistant("2026-12-02T01:05:00Z", "m2", { output_tokens: 20 }, { rec: { cwd: repoA } }),
  ]);

  // Session launched in repoB that edits a file inside repoA: must NOT match --cwd repoA.
  writeTranscript(home.transcripts, "beta", sOtherCwd, [
    user("2026-12-03T01:00:00Z", "cross-repo edit", { cwd: repoB }),
    assistant("2026-12-03T01:00:05Z", "m3", { output_tokens: 15 }, {
      content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: join(repoA, "README.md") } }],
      rec: { cwd: repoB },
    }),
  ]);

  // Query via symlink with trailing slash.
  const r = home.run("sessions", "--cwd", `${linkToA}/`, "--limit", "1", "--json");
  assert.equal(r.code, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.cwd, realpathSync(repoA));
  assert.equal(data.sessions.length, 1);
  assert.equal(data.sessions[0].id, sNew);
  assert.equal(data.sessions[0].provider, "claude");
  assert.equal(data.sessions[0].source, "local");
  assert.equal(data.sessions[0].cwd, realpathSync(repoA));
  assert.equal(data.sessions[0].project, "alpha");
  assert.equal(data.sessions[0].lines, 2);
  assert.equal(data.sessions[0].compactions, 0);
  assert.equal("tail" in data.sessions[0], false);

  // Without --limit 1, both repoA sessions return in last_ts DESC order (sNew before sOld).
  const rAllA = home.run("sessions", "--cwd", repoA, "--json");
  assert.equal(rAllA.code, 0, rAllA.stderr);
  const allA = JSON.parse(rAllA.stdout);
  assert.deepEqual(allA.sessions.map((s) => s.id), [sNew, sOld]);
  assert.equal(allA.sessions[1].compactions, 1);

  // Omitting --cwd returns sessions across all cwds, with top-level cwd: null.
  const rAll = home.run("sessions", "--json");
  assert.equal(rAll.code, 0, rAll.stderr);
  const all = JSON.parse(rAll.stdout);
  assert.equal(all.cwd, null);
  assert.deepEqual(all.sessions.map((s) => s.id), [sOtherCwd, sNew, sOld]);

  // Human-readable output without --json.
  const rText = home.run("sessions", "--cwd", repoA);
  assert.equal(rText.code, 0, rText.stderr);
  assert.match(rText.stdout, /session\s+last\s+provider/);
  assert.match(rText.stdout, new RegExp(sNew.slice(0, 8)));

  rmSync(home.dir, { recursive: true, force: true });
});

test("sessions --tail extracts text-only last_user and last_assistant across claude, codex, and agy", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-sessions-multi-"));
  const claudeDir = join(dir, "claude");
  const codexDir = join(dir, "codex", "sessions");
  const agyDir = join(dir, "agy");
  mkdirSync(join(codexDir, "2026", "12", "07"), { recursive: true });
  mkdirSync(join(agyDir, "brain", "agy-conv-1", ".system_generated", "logs"), { recursive: true });
  const repo = join(dir, "work", "multi");
  mkdirSync(join(repo, ".git"), { recursive: true });

  const cfg = join(dir, "llmtop.config.json");
  writeFileSync(cfg, JSON.stringify({
    providers: {
      claude: { transcripts: claudeDir },
      codex: { transcripts: codexDir },
      agy: { transcripts: agyDir },
    },
    data: "data",
    prices: "prices.md",
    timeZone: "Etc/GMT-7",
  }));

  const longUser = `  ${"u".repeat(550)}  `;
  const longAssistant = `  ${"a".repeat(850)}  `;

  // Claude: has thinking, text, and a trailing tool_use-only assistant record.
  const claudeId = sid(10);
  writeTranscript(claudeDir, "multi", claudeId, [
    user("2026-12-07T01:00:00Z", longUser, { cwd: repo }),
    assistant("2026-12-07T01:00:05Z", "c-msg-1", { output_tokens: 10 }, {
      content: [
        { type: "thinking", thinking: "secret reasoning" },
        { type: "text", text: "Claude final answer." },
        { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "ls" } },
      ],
      rec: { cwd: repo },
    }),
    user("2026-12-07T01:00:06Z", [{ type: "tool_result", tool_use_id: "tu-1", content: "file.txt" }], { cwd: repo, toolUseResult: "file.txt" }),
    assistant("2026-12-07T01:00:07Z", "c-msg-2", { output_tokens: 5 }, {
      content: [{ type: "tool_use", id: "tu-2", name: "Read", input: { file_path: "a.txt" } }],
      rec: { cwd: repo },
    }),
  ]);

  // Codex: has reasoning, function_call, output_text, and another reasoning item after.
  const codexId = "01a2172a-ef3f-7fa1-b51b-ca3045f10001";
  writeFileSync(join(codexDir, "2026", "12", "07", `rollout-2026-12-07T02-00-00-${codexId}.jsonl`), jsonl([
    { timestamp: "2026-12-07T02:00:00Z", type: "session_meta", payload: { id: codexId, cwd: repo, timestamp: "2026-12-07T02:00:00Z" } },
    { timestamp: "2026-12-07T02:00:01Z", type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "high", cwd: repo } },
    { timestamp: "2026-12-07T02:00:02Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md\nignore" }, { type: "input_text", text: "Codex user prompt" }] } },
    { timestamp: "2026-12-07T02:00:03Z", type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "codex reasoning" }] } },
    { timestamp: "2026-12-07T02:00:04Z", type: "response_item", payload: { type: "function_call", name: "shell", call_id: "c1", arguments: "{}" } },
    { timestamp: "2026-12-07T02:00:05Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: longAssistant }] } },
    { timestamp: "2026-12-07T02:00:06Z", type: "event_msg", payload: { type: "agent_reasoning", text: "trailing reasoning" } },
  ]));

  // Antigravity: summaries.db + PLANNER_RESPONSE with thinking, tool_calls, and content.
  const sumDb = new DatabaseSync(join(agyDir, "conversation_summaries.db"));
  sumDb.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT, agent_name TEXT);");
  sumDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(
    "agy-conv-1", "Agy session", JSON.stringify([pathToFileURL(repo).href]), "", "",
  );
  sumDb.close();

  writeFileSync(join(agyDir, "brain", "agy-conv-1", ".system_generated", "logs", "transcript.jsonl"), jsonl([
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-07T03:00:00Z", content: "Agy user prompt" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-07T03:00:05Z", model: "gemini-4-neon-xhigh", input_tokens: 100, output_tokens: 50, thinking: "agy thinking", content: "Agy assistant reply.", tool_calls: [{ name: "run_command", args: {} }] },
    { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-07T03:00:06Z", model: "gemini-4-neon-xhigh", input_tokens: 10, output_tokens: 5, thinking: "more thinking", tool_calls: [{ name: "read_file", args: {} }] },
  ]));

  const r = runLlmtop(cfg, ["sessions", "--cwd", repo, "--tail", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.sessions.length, 3);

  const byProvider = Object.fromEntries(data.sessions.map((s) => [s.provider, s]));
  assert.equal(byProvider.claude.tail.last_user.length, 500);
  assert.equal(byProvider.claude.tail.last_user, "u".repeat(500));
  assert.equal(byProvider.claude.tail.last_assistant, "Claude final answer.");

  assert.equal(byProvider.codex.tail.last_user, "Codex user prompt");
  assert.equal(byProvider.codex.tail.last_assistant.length, 800);
  assert.equal(byProvider.codex.tail.last_assistant, "a".repeat(800));

  assert.equal(byProvider.agy.tail.last_user, "Agy user prompt");
  assert.equal(byProvider.agy.tail.last_assistant, "Agy assistant reply.");

  rmSync(dir, { recursive: true, force: true });
});

test("sessions runs local-only scan for freshness without SSH sync and honors --no-scan", () => {
  // Configure an unreachable remote machine; sessions must NOT invoke SSH sync.
  const home = makeHome({
    machines: { remote1: { host: "nonexistent.invalid", command: "false" } },
  });
  const repo = join(home.dir, "work", "fresh");
  mkdirSync(join(repo, ".git"), { recursive: true });

  const id = sid(20);
  writeTranscript(home.transcripts, "fresh", id, [
    user("2026-12-07T01:00:00Z", "first turn", { cwd: repo }),
    assistant("2026-12-07T01:00:05Z", "m1", { output_tokens: 10 }, { content: [{ type: "text", text: "first reply" }], rec: { cwd: repo } }),
  ]);

  const r1 = home.run("sessions", "--cwd", repo, "--tail", "--json");
  assert.equal(r1.code, 0, r1.stderr);
  assert.equal(JSON.parse(r1.stdout).sessions[0].tail.last_assistant, "first reply");
  assert.equal(existsSync(join(home.data, "remotes", "remote1", "status.json")), false);

  // Append a new turn on disk and query with --no-scan: should still see old turn.
  writeTranscript(home.transcripts, "fresh", id, [
    user("2026-12-07T01:01:00Z", "second turn", { cwd: repo }),
    assistant("2026-12-07T01:01:05Z", "m2", { output_tokens: 15 }, { content: [{ type: "text", text: "second reply" }], rec: { cwd: repo } }),
  ], { append: true });

  const rNoScan = home.run("sessions", "--cwd", repo, "--tail", "--no-scan", "--json");
  assert.equal(rNoScan.code, 0, rNoScan.stderr);
  assert.equal(JSON.parse(rNoScan.stdout).sessions[0].tail.last_assistant, "first reply");
  assert.equal(existsSync(join(home.data, "remotes", "remote1", "status.json")), false);

  // Query without --no-scan: local scan picks up the appended turn without SSH sync.
  const rFresh = home.run("sessions", "--cwd", repo, "--tail", "--json");
  assert.equal(rFresh.code, 0, rFresh.stderr);
  const fresh = JSON.parse(rFresh.stdout).sessions[0];
  assert.equal(fresh.lines, 4);
  assert.equal(fresh.tail.last_user, "second turn");
  assert.equal(fresh.tail.last_assistant, "second reply");
  assert.equal(existsSync(join(home.data, "remotes", "remote1", "status.json")), false);

  rmSync(home.dir, { recursive: true, force: true });
});

test("sessions handles invalid --limit and empty results", () => {
  const home = makeHome();
  for (const bad of ["0", "-2", "abc", "1.5"]) {
    const r = home.run("sessions", "--limit", bad);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /--limit needs a positive whole number/);
  }

  const missingDir = join(home.dir, "does-not-exist");
  const rEmpty = home.run("sessions", "--cwd", missingDir, "--json");
  assert.equal(rEmpty.code, 0, rEmpty.stderr);
  assert.deepEqual(JSON.parse(rEmpty.stdout), { cwd: missingDir, sessions: [] });

  rmSync(home.dir, { recursive: true, force: true });
});

test("sessions --tail does not split surrogate pairs at truncation boundaries", () => {
  const home = makeHome();
  const repo = join(home.dir, "work", "surrogate");
  mkdirSync(join(repo, ".git"), { recursive: true });

  const id = sid(30);
  writeTranscript(home.transcripts, "surrogate", id, [
    user("2026-12-07T01:00:00Z", `${"a".repeat(499)}😀tail`, { cwd: repo }),
    assistant("2026-12-07T01:00:05Z", "m1", { output_tokens: 10 }, {
      content: [{ type: "text", text: `${"b".repeat(799)}🚀tail` }],
      rec: { cwd: repo },
    }),
  ]);

  const r = home.run("sessions", "--cwd", repo, "--tail", "--json");
  assert.equal(r.code, 0, r.stderr);
  const { tail } = JSON.parse(r.stdout).sessions[0];
  assert.equal(tail.last_user.isWellFormed(), true);
  assert.equal(tail.last_user.length, 499);
  assert.equal(tail.last_user, "a".repeat(499));
  assert.equal(tail.last_assistant.isWellFormed(), true);
  assert.equal(tail.last_assistant.length, 799);
  assert.equal(tail.last_assistant, "b".repeat(799));

  rmSync(home.dir, { recursive: true, force: true });
});

test("sessions --tail --no-scan returns last_assistant: null on corrupt .zst archive", () => {
  const home = makeHome();
  const repo = join(home.dir, "work", "corrupt");
  mkdirSync(join(repo, ".git"), { recursive: true });

  const id = sid(31);
  writeTranscript(home.transcripts, "corrupt", id, [
    user("2026-12-07T01:00:00Z", "user prompt", { cwd: repo }),
    assistant("2026-12-07T01:00:05Z", "m1", { output_tokens: 10 }, {
      content: [{ type: "text", text: "assistant reply" }],
      rec: { cwd: repo },
    }),
  ]);

  // Index first, then corrupt the archived .zst file.
  const rInit = home.run("sessions", "--cwd", repo, "--tail", "--json");
  assert.equal(rInit.code, 0, rInit.stderr);
  assert.equal(JSON.parse(rInit.stdout).sessions[0].tail.last_assistant, "assistant reply");

  const zstPath = join(home.data, "archive", "claude", "corrupt", `${id}.jsonl.zst`);
  assert.equal(existsSync(zstPath), true);
  writeFileSync(zstPath, Buffer.from("not-a-valid-zstd-frame"));

  const rCorrupt = home.run("sessions", "--cwd", repo, "--tail", "--no-scan", "--json");
  assert.equal(rCorrupt.code, 0, rCorrupt.stderr);
  const s = JSON.parse(rCorrupt.stdout).sessions[0];
  assert.equal(s.tail.last_user, "user prompt");
  assert.equal(s.tail.last_assistant, null);

  rmSync(home.dir, { recursive: true, force: true });
});

test("sessions --tail strips Antigravity USER_REQUEST and ADDITIONAL_METADATA wrappers", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-sessions-agy-wrap-"));
  const agyRoot = join(dir, "agy");
  const repo = join(dir, "work", "agy-wrap");
  mkdirSync(join(repo, ".git"), { recursive: true });

  const id = sid(32);
  const logDir = join(agyRoot, "brain", id, ".system_generated", "logs");
  mkdirSync(logDir, { recursive: true });
  const sumDb = new DatabaseSync(join(agyRoot, "conversation_summaries.db"));
  sumDb.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT, agent_name TEXT);");
  sumDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(
    id, "Agy wrapped user", JSON.stringify([pathToFileURL(repo).href]), "", "",
  );
  sumDb.close();

  writeFileSync(
    join(logDir, "transcript.jsonl"),
    jsonl([
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-08T01:00:00Z",
        content: "<USER_REQUEST>\nfix the race condition\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-08T08:00:00+07:00.\n</ADDITIONAL_METADATA>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-08T01:00:05Z",
        model: "gemini-3.1-pro",
        content: "Fixed and verified.",
        tool_calls: [{ name: "read_file", args: { Path: join(repo, "index.js") } }],
        usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0 },
      },
    ]),
  );

  const cfg = join(dir, "llmtop.config.json");
  writeFileSync(cfg, JSON.stringify({
    providers: { agy: { transcripts: agyRoot } },
    data: "data",
    prices: "prices.md",
    timeZone: "Etc/GMT-7",
  }));

  const r1 = runLlmtop(cfg, ["sessions", "--cwd", repo, "--limit", "1", "--tail", "--json"]);
  assert.equal(r1.code, 0, r1.stderr);
  const s1 = JSON.parse(r1.stdout).sessions[0];
  assert.ok(s1);
  assert.equal(s1.tail.last_user, "fix the race condition");
  assert.equal(s1.tail.last_assistant, "Fixed and verified.");

  // Simulate an older DB row that still holds raw XML wrappers and verify read-time unwrapping.
  const db = new DatabaseSync(join(dir, "data", "usage.db"));
  db.prepare("UPDATE owner_messages SET text = ? WHERE session_id = ?").run(
    "<USER_REQUEST>\nlegacy row text\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>",
    id,
  );
  db.close();

  const r2 = runLlmtop(cfg, ["sessions", "--cwd", repo, "--no-scan", "--limit", "1", "--tail", "--json"]);
  assert.equal(r2.code, 0, r2.stderr);
  const s2 = JSON.parse(r2.stdout).sessions[0];
  assert.equal(s2.tail.last_user, "legacy row text");

  rmSync(dir, { recursive: true, force: true });
});
