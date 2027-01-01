// Other machines' archives, mirrored under <data>/remotes/<name>/archive/, scanned beside the local transcripts.
// A "remote" here is a second throwaway home scanned by the real scan; copying its archive folder is what the sync leaves.
import assert from "node:assert/strict";
import fs, { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { MIRROR_LINE_MAX } from "../src/archive.mjs";
import { loadConfig } from "../src/config.mjs";
import { buildUsageRows } from "../src/dashboard.mjs";
import { machineStatus } from "../src/machines.mjs";
import { scan } from "../src/scan.mjs";
import { usageCommand } from "../src/usage-command.mjs";
import { assistant, compaction, cost, jsonl, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";
import { assertCopyOrderParity, assertRebuildParity } from "./fixtures/parity.mjs";

const configOf = (home, machines = []) => ({ ...loadConfig(home.config), machines: Object.fromEntries(machines.map((m) => [m, {}])) });
const mirrorDir = (client, name) => join(client.data, "remotes", name, "archive");
const mirror = (remote, client, name) => cpSync(join(remote.data, "archive"), mirrorDir(client, name), { recursive: true });
const tree = (dir) => readdirSync(dir, { recursive: true }).map((p) => `${p}:${statSync(join(dir, p)).size}:${statSync(join(dir, p)).mtimeMs}`).sort();

function query(home, sql, ...args) {
  const db = new DatabaseSync(join(home.data, "usage.db"), { readOnly: true });
  try {
    return db.prepare(sql).all(...args).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}
const tokens = (home) => query(home, "SELECT COUNT(*) q, coalesce(SUM(output), 0) o, coalesce(SUM(input), 0) i FROM requests")[0];
const sessions = (home) => query(home, "SELECT id, source, project FROM sessions ORDER BY id");

// A remote with one session of two requests (output 250 + 30, input 7 + 1), already scanned there.
async function remoteHome(k = 2, cwd = "/srv/elsewhere/zeta") {
  const remote = makeHome();
  const s = sid(k);
  writeTranscript(remote.transcripts, "zeta", s, [
    user("2026-11-02T01:00:00Z", "remote task", { cwd }),
    assistant("2026-11-02T01:00:05Z", `r${k}a`, { output_tokens: 250, input_tokens: 7 }, { rec: { cwd } }),
    assistant("2026-11-02T01:00:09Z", `r${k}b`, { output_tokens: 30 }, { rec: { cwd } }),
  ]);
  await scan(configOf(remote));
  return { remote, s };
}

// A client with one local session of one request (output 100, input 3).
function clientHome(k = 1) {
  const client = makeHome();
  const s = sid(k);
  writeTranscript(client.transcripts, "local", s, [user("2026-11-01T01:00:00Z", "local task"), assistant("2026-11-01T01:00:05Z", `l${k}`, { output_tokens: 100, input_tokens: 3 })]);
  return { client, s };
}

test("a mirrored archive adds its usage, with the machine as source and the machine's own project names", async () => {
  // The remote resolved "zeta-app" from the manifest of a clone in a folder with a generic name.
  const remote = makeHome();
  const gone = join(remote.dir, "work", "gone", "checkout");
  const kept = join(remote.dir, "work", "kept", "checkout");
  for (const [dir, name] of [[gone, "zeta-app"], [kept, "eta-app"]]) {
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name }));
  }
  const [a, b, c] = [sid(2), sid(3), sid(4)];
  writeTranscript(remote.transcripts, "zeta", a, [user("2026-11-02T01:00:00Z", "one", { cwd: gone }), assistant("2026-11-02T01:00:05Z", "ra", { output_tokens: 250, input_tokens: 7 }, { rec: { cwd: gone } })]);
  writeTranscript(remote.transcripts, "eta", b, [user("2026-11-02T02:00:00Z", "two", { cwd: kept }), assistant("2026-11-02T02:00:05Z", "rb", { output_tokens: 30 }, { rec: { cwd: kept } })]);
  writeTranscript(remote.transcripts, "theta", c, [user("2026-11-02T03:00:00Z", "three", { cwd: "/srv/elsewhere/theta" }), assistant("2026-11-02T03:00:05Z", "rc", { output_tokens: 5 }, { rec: { cwd: "/srv/elsewhere/theta" } })]);
  writeTranscript(remote.transcripts, "zeta", a, [assistant("2026-11-02T01:00:07Z", "ra-sub", { output_tokens: 11 }, { rec: { isSidechain: true, cwd: gone } })], { agent: "s1" });
  writeFileSync(join(remote.transcripts, "zeta", a, "subagents", "agent-s1.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "t9" }));
  await scan(configOf(remote));

  const { client, s } = clientHome();
  mirror(remote, client, "box");
  // On this disk one folder is gone, one now holds another repository, and one session has no saved name.
  rmSync(gone, { recursive: true });
  writeFileSync(join(kept, "package.json"), JSON.stringify({ name: "wrong-local-repo" }));
  const saved = join(mirrorDir(client, "box"), "claude", "projects.json");
  const names = JSON.parse(readFileSync(saved, "utf8"));
  assert.deepEqual(names, { [a]: "zeta-app", [b]: "eta-app", [c]: "theta" });
  delete names[c];
  writeFileSync(saved, JSON.stringify(names));
  const before = tree(mirrorDir(client, "box"));

  const totals = await scan(configOf(client, ["box"]));
  assert.deepEqual(totals.machineErrors, []);
  assert.deepEqual(tokens(client), { q: 5, o: 100 + 250 + 30 + 5 + 11, i: 3 + 7 + 1 + 1 + 1 });
  assert.deepEqual(sessions(client), [
    { id: s, source: "local", project: "demo" },
    { id: a, source: "box", project: "zeta-app" },
    { id: b, source: "box", project: "eta-app" },
    { id: c, source: "box", project: "theta" },
  ]);
  assert.deepEqual(query(client, "SELECT agent_id, session_id, type, tool_use_id FROM subagents"), [{ agent_id: "s1", session_id: a, type: "Explore", tool_use_id: "t9" }]);
  // The mirror is read only, and the local archive keeps local names only.
  assert.deepEqual(tree(mirrorDir(client, "box")), before);
  assert.deepEqual(JSON.parse(readFileSync(join(client.data, "archive", "claude", "projects.json"), "utf8")), { [s]: "demo" });

  // A second scan finds nothing new and still writes nothing to the mirror.
  const again = await scan(configOf(client, ["box"]));
  assert.equal(again.records + again.files + again.generations, 0);
  assert.deepEqual(tree(mirrorDir(client, "box")), before);
});

// A home that also reads Codex transcripts, from <home>/codex-home/sessions.
const codexDir = (home) => join(home.dir, "codex-home");
const richConfig = (home, machines = []) => ({ ...configOf(home, machines), providers: { ...loadConfig(home.config).providers, codex: { transcripts: join(codexDir(home), "sessions") } } });
const PRICES = ["| model | from | input | output | cache read | cache write 5m | cache write 1h |", "| --- | --- | --- | --- | --- | --- | --- |",
  "| claude-opus-5-5 | 2026-10-01 | 4 | 20 | 0.20 | 5 | 8 |", "| claude-haiku-5-5 | 2026-10-01 | 0.10 | 0.50 | 0.01 | 0.125 | 0.20 |", "| gpt-6.2-sol | 2026-10-01 | 2 | 10 | 0.10 | 2 | 2 |"].join("\n") + "\n";

// Everything `usage --json` prints for the fixtures' window, per grouping, and the rows of the page but the time it was
// built and the names of the machines registered. The page sums its fact, context, compaction and subagent rows under
// any filter and their order is the order they were read in, so they are compared as sets: sorted, and each session
// listing its subagents' rows instead of their positions.
const sorted = (rows) => rows.map((r) => JSON.stringify(r)).sort();
const GROUPINGS = ["day", "hour", "model", "provider", "machine", "effort", "project", "session", "tool", "skill", "subagent"];
async function reported(config) {
  const usage = {};
  for (const by of GROUPINGS) {
    let text = "";
    await usageCommand({ config, options: { since: "2026-11-01", until: "2026-11-30", json: true, by }, out: { write: (t) => { text += t; } } });
    usage[by] = JSON.parse(text);
  }
  const { scanned, machineNames, ...page } = buildUsageRows(config);
  const sessions = page.sessions.map((x) => ({ ...x, subs: sorted(x.subs.map((k) => page.subagents[k])) }));
  return { usage, page: { ...page, sessions, facts: sorted(page.facts), context: sorted(page.context), compactions: sorted(page.compactions), subagents: sorted(page.subagents) } };
}

// A machine that ran a Claude session with a failed tool call, a skill called by the agent and one typed, a compaction,
// a subagent and a host cost record, a second Claude session without one, and a Codex session with a tool call, a
// compaction, ten seconds of API time, three lines added and a subagent of its own. Already scanned there.
async function richRemote() {
  const remote = makeHome();
  writeFileSync(join(remote.dir, "prices.md"), PRICES);
  const [a, b] = [sid(2), sid(3)];
  const at = { cwd: "/srv/elsewhere/zeta" };
  writeTranscript(remote.transcripts, "zeta", a, [
    user("2026-11-02T01:00:00Z", "one", at),
    assistant("2026-11-02T01:00:05Z", "ra", { output_tokens: 250, input_tokens: 7 }, { content: [{ type: "tool_use", id: "t1", name: "Bash" }], rec: at }),
    user("2026-11-02T01:00:06Z", [{ type: "tool_result", tool_use_id: "t1", content: "x", is_error: true }], { ...at, toolUseResult: "x" }),
    assistant("2026-11-02T01:00:09Z", "rb", { output_tokens: 30 }, { content: [{ type: "tool_use", id: "k1", name: "Skill", input: { skill: "review" } }, { type: "tool_use", id: "t2", name: "Agent" }], rec: at }),
    user("2026-11-02T01:00:10Z", [{ type: "text", text: "Base directory for this skill: /srv/elsewhere/zeta/.claude/skills/review" }], { ...at, isMeta: true, sourceToolUseID: "k1" }),
    user("2026-11-02T01:00:20Z", "<command-message>review</command-message>\n<command-name>/review</command-name>", at),
    ...compaction("2026-11-02T01:10:00Z", at),
    assistant("2026-11-02T01:10:30Z", "rc", { output_tokens: 40, cache_creation_input_tokens: 30000 }, { rec: at }),
    { type: "custom-title", customTitle: "Zeta work" },
    cost(3),
  ]);
  writeTranscript(remote.transcripts, "zeta", a, [assistant("2026-11-02T01:00:12Z", "ra-sub", { output_tokens: 11 }, { model: "claude-haiku-5-5", rec: { isSidechain: true, ...at } })], { agent: "s1" });
  writeFileSync(join(remote.transcripts, "zeta", a, "subagents", "agent-s1.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "t2" }));
  writeTranscript(remote.transcripts, "zeta", b, [user("2026-11-03T02:00:00Z", "two", at), assistant("2026-11-03T02:00:05Z", "rd", { output_tokens: 5 }, { model: "claude-haiku-5-5", rec: at })]);

  const rows = (list) => list.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const day = join(codexDir(remote), "sessions", "2026", "11", "10");
  mkdirSync(day, { recursive: true });
  const [mainId, subId] = ["01a2172a-ef3f-7fa1-b51b-ca3045f16001", "01a2172a-ef3f-7fa1-b51b-ca3045f16002"];
  const cwd = "/srv/elsewhere/hooks";
  writeFileSync(join(codexDir(remote), "session_index.jsonl"), rows([{ id: mainId, thread_name: "Fix webhook retries" }]));
  writeFileSync(join(day, `rollout-2026-11-10T09-00-00-${mainId}.jsonl`), rows([
    { timestamp: "2026-11-10T01:00:00Z", type: "session_meta", payload: { id: mainId, cwd } },
    { timestamp: "2026-11-10T01:00:01Z", type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "high", cwd } },
    { timestamp: "2026-11-10T01:00:01Z", type: "event_msg", payload: { type: "task_started" } },
    { timestamp: "2026-11-10T01:00:02Z", type: "event_msg", payload: { type: "user_message", message: "Fix the retry bug" } },
    { timestamp: "2026-11-10T01:00:05Z", type: "response_item", payload: { type: "function_call", name: "shell", call_id: "call_1", arguments: "{}" } },
    { timestamp: "2026-11-10T01:00:06Z", type: "response_item", payload: { type: "function_call_output", call_id: "call_1", output: "Exit code: 1\nboom" } },
    { timestamp: "2026-11-10T01:00:07Z", type: "token_usage_record", payload: { response_id: "resp_1", usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 100 } } },
    { timestamp: "2026-11-10T01:00:08Z", type: "event_msg", payload: { type: "item_completed", item: { type: "FileChange", status: "completed", changes: { [`${cwd}/a.txt`]: { type: "add", content: "a\nb\nc\n" } } } } },
    { timestamp: "2026-11-10T01:00:09Z", type: "compacted", payload: { message: "" } },
    { timestamp: "2026-11-10T01:00:11Z", type: "event_msg", payload: { type: "task_complete", duration_ms: 10000 } },
  ]));
  writeFileSync(join(day, `rollout-2026-11-10T09-01-00-${subId}.jsonl`), rows([
    { timestamp: "2026-11-10T01:01:00Z", type: "session_meta", payload: { id: subId, parent_thread_id: mainId, source: { subagent: { other: "guardian" } }, cwd } },
    { timestamp: "2026-11-10T01:01:01Z", type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "low", cwd } },
    { timestamp: "2026-11-10T01:01:01Z", type: "event_msg", payload: { type: "task_started" } },
    { timestamp: "2026-11-10T01:01:02Z", type: "token_usage_record", payload: { response_id: "resp_sub", usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 50 } } },
    { timestamp: "2026-11-10T01:01:05Z", type: "event_msg", payload: { type: "task_complete", duration_ms: 4000 } },
  ]));
  await scan(richConfig(remote));
  return { remote, a, b, mainId };
}

// A client with its own session, the price table of the fixtures and both providers.
function richClient() {
  const { client } = clientHome();
  writeFileSync(join(client.dir, "prices.md"), PRICES);
  return client;
}

test("the same archive under two machine names reports what one of them reports, in every figure", async () => {
  const { remote, a, mainId } = await richRemote();
  const client = richClient();
  mirror(remote, client, "box");
  await scan(richConfig(client, ["box"]));
  const once = await reported(richConfig(client, ["box"]));
  // The fixture's figures arrive whole, so the comparison below is not one of two empty reports.
  const perSession = Object.fromEntries(once.usage.session.groups[0].rows.map((r) => [r.key, r]));
  assert.deepEqual([perSession[a].o, perSession[a].compactions, perSession[a].owner, perSession[a].c], [250 + 30 + 40 + 11, 1, 2, 3]);
  assert.deepEqual([perSession[mainId].o, perSession[mainId].added, perSession[mainId].compactions], [100 + 50, 3, 1]);
  // API time: the turn's ten seconds less the second its tool call ran, and the subagent's four.
  assert.equal(once.page.sessions.find((x) => x.key === mainId).api, 9 + 4);
  assert.deepEqual(once.usage.subagent.groups[0].rows.map((r) => [r.key, r.count, r.o]).sort(), [["Explore", 1, 11], ["guardian", 1, 50]]);
  assert.deepEqual(once.usage.tool.groups[0].rows.map((r) => [r.key, r.calls, r.errors]).sort(), [["Agent", 1, 0], ["Bash", 1, 1], ["Skill", 1, 0], ["shell", 1, 1]]);
  assert.deepEqual(once.usage.skill.groups[0].rows.map((r) => [r.key, r.uses]), [["review", 2]]);
  assert.deepEqual(once.usage.machine.groups[0].rows.map((r) => [r.key, r.sessions]), [["box", 3], ["local", 1]]);

  mirror(remote, client, "laptop");
  await scan(richConfig(client, ["box", "laptop"]));
  assert.deepEqual(await reported(richConfig(client, ["box", "laptop"])), once);
  // The same after the database is built anew, when the two mirrors are read in another order.
  rmSync(join(client.data, "usage.db"));
  await scan(richConfig(client, ["box", "laptop"]));
  assert.deepEqual(await reported(richConfig(client, ["box", "laptop"])), once);
});

test("a transcript both here and in a mirror reports what this machine alone reports, in every figure", async () => {
  const { remote } = await richRemote();
  const copyHere = (client) => {
    cpSync(join(remote.transcripts, "zeta"), join(client.transcripts, "zeta"), { recursive: true });
    cpSync(codexDir(remote), codexDir(client), { recursive: true });
  };
  // The remote's sessions also sit in the client's own transcripts, line for line.
  const client = richClient();
  copyHere(client);
  await scan(richConfig(client));
  const alone = await reported(richConfig(client));
  assert.equal(alone.usage.day.total.sessions, 4);
  assert.deepEqual(alone.usage.machine.groups[0].rows.map((r) => r.key), ["local"]);

  mirror(remote, client, "box");
  await scan(richConfig(client, ["box"]));
  assert.deepEqual(await reported(richConfig(client, ["box"])), alone);
  rmSync(join(client.data, "usage.db"));
  await scan(richConfig(client, ["box"]));
  assert.deepEqual(await reported(richConfig(client, ["box"])), alone);

  // And when the mirror was there first and the transcripts came to this machine later.
  const later = richClient();
  cpSync(join(client.transcripts, "local"), join(later.transcripts, "local"), { recursive: true });
  mirror(remote, later, "box");
  await scan(richConfig(later, ["box"]));
  copyHere(later);
  await scan(richConfig(later, ["box"]));
  assert.deepEqual(await reported(richConfig(later, ["box"])), alone);
});

test("a session held here and on a machine is counted the same whichever copy was read first, and after a rebuild", async () => {
  // The machine holds the whole session with its host cost record; this machine holds its first three lines, up to an
  // owner message whose answer only the machine has.
  const remote = makeHome();
  const s = sid(81);
  const at = { cwd: "/srv/elsewhere/zeta" };
  const records = [
    user("2026-11-02T01:00:00Z", "task", at),
    assistant("2026-11-02T01:00:05Z", "r1", { output_tokens: 250, input_tokens: 7 }, { rec: at }),
    user("2026-11-02T01:00:07Z", "and then", at),
    assistant("2026-11-02T01:00:09Z", "r2", { output_tokens: 30, input_tokens: 1 }, { rec: at }),
    cost(3),
  ];
  writeTranscript(remote.transcripts, "zeta", s, records);
  await scan(configOf(remote));
  const steps = {
    mirror: (client) => mirror(remote, client, "box"),
    shorter: (client) => writeTranscript(client.transcripts, "zeta", s, records.slice(0, 3)),
  };
  const seen = {};
  for (const order of [["mirror", "shorter"], ["shorter", "mirror"]]) {
    const client = makeHome();
    for (const step of order) {
      steps[step](client);
      await scan(configOf(client, ["box"]));
    }
    seen[`${order[0]} first`] = await reported(configOf(client, ["box"]));
    rmSync(join(client.data, "usage.db"));
    await scan(configOf(client, ["box"]));
    seen[`${order[0]} first, rebuilt`] = await reported(configOf(client, ["box"]));
  }
  // The longer copy is the machine's: the session is its, with its cost and from its first to its last record.
  const first = seen["mirror first"];
  assert.deepEqual(first.usage.machine.groups[0].rows.map((r) => [r.key, r.sessions, r.q, r.o, r.c]), [["box", 1, 2, 280, 3]]);
  assert.deepEqual(first.usage.session.total.costGaps, []);
  assert.equal(first.usage.session.groups[0].rows[0].duration, 9 / 60);
  // Both owner messages are counted on the requests that answered them: the last of a fact row's figures.
  assert.deepEqual(first.page.facts.map((f) => JSON.parse(f).at(-1)), [2]);
  for (const [label, got] of Object.entries(seen)) assert.deepEqual(got, first, label);
  await assertCopyOrderParity({
    makeHome,
    steps: [
      ["mirror", (client) => mirror(remote, client, "box")],
      ["shorter", (client) => writeTranscript(client.transcripts, "zeta", s, records.slice(0, 3))],
    ],
    scan: (client) => scan(configOf(client, ["box"])),
    configOf: (client) => configOf(client, ["box"]),
    since: "2026-11-01",
    until: "2026-11-30",
    known: ["copy-order-ownership", "copy-order-projects-hash"],
    label: "remote mirror vs shorter copy",
  });
});

test("a subagent takes its type from a machine's copy when the copy held here lacks the meta file, also after a rebuild", async () => {
  const { remote, s } = await remoteHome(2);
  const client = makeHome();
  for (const home of [remote, client]) {
    writeTranscript(home.transcripts, "zeta", s, [assistant("2026-11-02T01:00:07Z", "r2-sub", { output_tokens: 11 }, { rec: { uuid: "r2-sub", isSidechain: true } })], { agent: "s1" });
  }
  writeFileSync(join(remote.transcripts, "zeta", s, "subagents", "agent-s1.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "t9" }));
  await scan(configOf(remote));
  const config = configOf(client, ["box"]);
  const subs = () => query(client, "SELECT type, tool_use_id FROM subagents");
  await scan(config);
  assert.deepEqual(subs(), [{ type: null, tool_use_id: null }]);
  mirror(remote, client, "box");
  await scan(config);
  assert.deepEqual(subs(), [{ type: "Explore", tool_use_id: "t9" }]);
  await assertRebuildParity(config);
});

test("a mirror file cut short is its machine's error: the rest is scanned, and the whole file is read later with nothing lost or twice", async () => {
  const { remote: box, s: bs } = await remoteHome(2);
  const { remote: laptop, s: ls } = await remoteHome(5);
  const { client, s } = clientHome();
  mirror(box, client, "box");
  mirror(laptop, client, "laptop");
  const config = configOf(client, ["box", "laptop"]);
  await scan(config);
  assert.deepEqual(tokens(client), { q: 5, o: 100 + 2 * 280, i: 3 + 2 * 8 });

  // The next sync catches box's transcript while a line is being appended: half of the new frame arrives.
  const file = join(mirrorDir(client, "box"), "claude", "zeta", `${bs}.jsonl.zst`);
  const whole = readFileSync(file);
  const frame = zstdCompressSync(Buffer.from(jsonl([assistant("2026-11-02T01:00:20Z", "r2c", { output_tokens: 4000, input_tokens: 9 }, { rec: { sessionId: bs } })])));
  appendFileSync(file, frame.subarray(0, frame.length >> 1));
  // Meanwhile this machine and the other one each made a request.
  writeTranscript(client.transcripts, "local", s, [assistant("2026-11-01T01:00:09Z", "l1b", { output_tokens: 7, input_tokens: 1 }, { rec: { sessionId: s } })], { append: true });
  writeTranscript(laptop.transcripts, "zeta", ls, [assistant("2026-11-02T01:00:20Z", "r5c", { output_tokens: 60, input_tokens: 2 }, { rec: { sessionId: ls } })], { append: true });
  await scan(configOf(laptop));
  mirror(laptop, client, "laptop");

  const cut = await scan(config);
  assert.equal(cut.machineErrors.length, 1);
  assert.equal(cut.machineErrors[0].machine, "box");
  assert.ok(cut.machineErrors[0].error.startsWith(`${join("claude", "zeta", bs)}.jsonl: `), cut.machineErrors[0].error);
  assert.equal(cut.records, 2);
  // What box gave before stays; the two new requests are in, and in the figures.
  assert.deepEqual(tokens(client), { q: 7, o: 100 + 7 + 280 + 280 + 60, i: 3 + 1 + 8 + 8 + 2 });
  const bySession = async () => Object.fromEntries((await reported(config)).usage.session.groups[0].rows.map((r) => [r.key, r.o]));
  assert.deepEqual(await bySession(), { [s]: 107, [bs]: 280, [ls]: 340 });

  // The sync after that brings the frame whole.
  writeFileSync(file, Buffer.concat([whole, frame]));
  const mended = await scan(config);
  assert.deepEqual(mended.machineErrors, []);
  assert.equal(mended.records, 1);
  assert.deepEqual(tokens(client), { q: 8, o: 100 + 7 + 280 + 4000 + 280 + 60, i: 3 + 1 + 8 + 9 + 8 + 2 });
  assert.deepEqual(await bySession(), { [s]: 107, [bs]: 4280, [ls]: 340 });
  assert.equal((await scan(config)).records, 0);
});

test("replacing a partially indexed mirror resets committed batches from the previous copy", async () => {
  const { client } = clientHome();
  const config = configOf(client, ["box"]);
  await scan(config);

  const id = sid(85);
  const file = join(mirrorDir(client, "box"), "claude", "zeta", `${id}.jsonl.zst`);
  mkdirSync(dirname(file), { recursive: true });
  const at = "2026-11-02T01:00:00Z";
  const head = Array.from({ length: 4999 }, () => user(at, "remote task", { sessionId: id }));
  const frame = (output_tokens) => zstdCompressSync(Buffer.from(jsonl([
    ...head, assistant(at, "first", { output_tokens }, { rec: { sessionId: id } }),
  ])));
  const tail = zstdCompressSync(Buffer.from(jsonl([assistant(at, "tail", { output_tokens: 8 }, { rec: { sessionId: id } })])));

  writeFileSync(file, Buffer.concat([frame(2), tail.subarray(0, tail.length >> 1)]));
  assert.equal((await scan(config)).machineErrors.length, 1);
  assert.equal(tokens(client).o, 102);

  writeFileSync(file, Buffer.concat([frame(4), tail]));
  assert.deepEqual((await scan(config)).machineErrors, []);
  assert.equal(tokens(client).o, 112);
});

test("local usage advances while a damaged mirror delays migration reconciliation", async () => {
  const { client, s } = clientHome();
  const { remote } = await remoteHome();
  const { remote: other, s: otherId } = await remoteHome(86);
  mirror(remote, client, "box");
  mirror(other, client, "other");
  const config = configOf(client, ["box", "other"]);
  const parent = dirname(mirrorDir(client, "box"));
  const pointer = join(parent, "archive.current");
  await scan(config);
  assert.equal(tokens(client).o, 660);

  writeFileSync(pointer, "mirror-123456\n");
  assert.match((await scan(config)).machineErrors[0].error, /mirror generation missing/);
  assert.equal(tokens(client).o, 660);

  // Model a successful legacy migration that excluded the damaged transcript.
  mkdirSync(join(parent, "mirror-123456"));
  const otherFile = join(mirrorDir(client, "other"), "claude", "zeta", `${otherId}.jsonl.zst`);
  const complete = readFileSync(otherFile);
  writeFileSync(otherFile, complete.subarray(0, -1));
  writeTranscript(client.transcripts, "local", s, [assistant("2026-11-01T01:00:09Z", "local-new", { output_tokens: 7 }, { rec: { sessionId: s } })], { append: true });

  const reasons = new Set();
  const blocked = await scan(config, { onProgress: ({ reason }) => reasons.add(reason) });
  assert.deepEqual(blocked.machineErrors.map((r) => r.machine).sort(), ["box", "other"]);
  assert.match(blocked.machineErrors.find((r) => r.machine === "box").error, /index reconciliation is pending \(other:/);
  const blockedStatus = Object.fromEntries(machineStatus(config).map((m) => [m.name, m]));
  assert.match(blockedStatus.box.error, /index reconciliation is pending \(other:/);
  assert.ok(blockedStatus.other.error);
  assert.deepEqual([...reasons], ["update"]);
  assert.equal(tokens(client).o, 667);

  writeFileSync(otherFile, complete);
  const refreshed = await scan(config);
  assert.deepEqual(refreshed.machineErrors, []);
  assert.deepEqual(machineStatus(config).map((m) => [m.name, m.error]), [["box", null], ["other", null]]);
  assert.equal(tokens(client).o, 387);
  assert.equal(existsSync(mirrorDir(client, "box")), true);
});

test("a mirror file that is not an archive, or holds a line too long to read, is its machine's error and no one else's", async () => {
  const { remote } = await remoteHome(2);
  const { client, s } = clientHome();
  mirror(remote, client, "box");
  mirror(remote, client, "bomb");
  await scan(configOf(client, ["box", "bomb"]));
  writeFileSync(join(mirrorDir(client, "box"), "claude", "zeta", `${sid(9)}.jsonl.zst`), "not zstd at all\n");
  // A few kilobytes that decompress to one line longer than any transcript line.
  writeFileSync(join(mirrorDir(client, "bomb"), "claude", "zeta", `${sid(8)}.jsonl.zst`), zstdCompressSync(Buffer.alloc(MIRROR_LINE_MAX + 2 ** 20, "a")));
  writeTranscript(client.transcripts, "local", s, [assistant("2026-11-01T01:00:09Z", "l1b", { output_tokens: 7, input_tokens: 1 }, { rec: { sessionId: s } })], { append: true });

  const totals = await scan(configOf(client, ["box", "bomb"]));
  assert.deepEqual(totals.machineErrors.map((e) => e.machine).sort(), ["bomb", "box"]);
  const errors = Object.fromEntries(totals.machineErrors.map((e) => [e.machine, e.error]));
  assert.ok(errors.box.startsWith(`${join("claude", "zeta", sid(9))}.jsonl: `), errors.box);
  assert.match(errors.bomb, new RegExp(`^${join("claude", "zeta", sid(8))}\\.jsonl: .* has a line over ${MIRROR_LINE_MAX} bytes$`));
  assert.deepEqual(tokens(client), { q: 4, o: 100 + 7 + 280, i: 3 + 1 + 8 });
  assert.equal((await reported(configOf(client, ["box", "bomb"]))).usage.day.total.o, 100 + 7 + 280);
});

test("links in a mirror are not followed, and a transcript named after a built-in property is a session like any other", async () => {
  const { remote, s: rs } = await remoteHome(2);
  const { remote: other, s: os } = await remoteHome(5);
  const { client, s } = clientHome();
  mirror(remote, client, "box");
  const zeta = join(mirrorDir(client, "box"), "claude", "zeta");
  // A link to an archive file of this machine outside the mirror, a link to nothing, and a linked projects.json.
  symlinkSync(join(other.data, "archive", "claude", "zeta", `${os}.jsonl.zst`), join(zeta, `${os}.jsonl.zst`));
  symlinkSync(join(client.dir, "nowhere"), join(zeta, `${sid(6)}.jsonl.zst`));
  const names = join(client.dir, "names.json");
  writeFileSync(names, JSON.stringify({ [rs]: "from-a-link" }));
  rmSync(join(mirrorDir(client, "box"), "claude", "projects.json"));
  symlinkSync(names, join(mirrorDir(client, "box"), "claude", "projects.json"));
  writeFileSync(join(zeta, "constructor.jsonl.zst"), zstdCompressSync(Buffer.from(jsonl([
    user("2026-11-02T03:00:00Z", "three", { sessionId: "constructor", cwd: "/srv/elsewhere/theta" }),
    assistant("2026-11-02T03:00:05Z", "rc", { output_tokens: 5, input_tokens: 0 }, { rec: { sessionId: "constructor", cwd: "/srv/elsewhere/theta" } }),
  ]))));
  // A mirror whose provider folder is itself a link.
  mkdirSync(mirrorDir(client, "linked"), { recursive: true });
  symlinkSync(join(other.data, "archive", "claude"), join(mirrorDir(client, "linked"), "claude"));

  const totals = await scan(configOf(client, ["box", "linked"]));
  assert.deepEqual(totals.machineErrors, []);
  assert.deepEqual(tokens(client), { q: 4, o: 100 + 280 + 5, i: 3 + 8 });
  assert.deepEqual(sessions(client), [
    { id: s, source: "local", project: "demo" },
    { id: rs, source: "box", project: "zeta" },
    { id: "constructor", source: "box", project: "theta" },
  ]);
});

test("a mirror's index and summaries name and link that machine's sessions only", async () => {
  const lines = (list) => list.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const client = makeHome();
  const withAll = (machines) => ({ ...configOf(client, machines), providers: { codex: { transcripts: join(codexDir(client), "sessions") }, agy: { transcripts: join(client.dir, "agy-home") } } });
  const [mine, theirs] = ["01a2172a-ef3f-7fa1-b51b-ca3045f16001", "01a2172a-ef3f-7fa1-b51b-ca3045f16002"];
  const rollout = (id, extra = {}) => lines([
    { timestamp: "2026-11-10T01:00:00Z", type: "session_meta", payload: { id, cwd: "/srv/elsewhere/hooks", ...extra } },
    { timestamp: "2026-11-10T01:00:01Z", type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "high" } },
    { timestamp: "2026-11-10T01:00:07Z", type: "token_usage_record", payload: { response_id: `resp_${id}`, usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 100 } } },
  ]);
  const conversation = (text) => lines([
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-26T02:00:00Z", content: text },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-26T02:00:05Z", model: "gemini-4-neon-xhigh", input_tokens: 1000, output_tokens: 200 },
  ]);
  const put = (path, data) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); };
  const brain = (root, id) => join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  put(join(codexDir(client), "sessions", "2026", "11", "10", `rollout-2026-11-10T09-00-00-${mine}.jsonl`), rollout(mine));
  put(join(codexDir(client), "session_index.jsonl"), lines([{ id: mine, thread_name: "Mine" }]));
  put(brain(join(client.dir, "agy-home"), "conv-mine"), conversation("My own conversation"));

  // The machine's files name this machine's sessions, give them a parent among its own, and hold values that are not text.
  const box = mirrorDir(client, "box");
  put(join(box, "codex", "2026", "11", "10", `rollout-2026-11-10T09-00-00-${theirs}.jsonl.zst`), zstdCompressSync(Buffer.from(rollout(theirs))));
  put(join(box, "codex", "session_index.jsonl"), lines([{ id: mine, thread_name: "Renamed from afar" }, { id: theirs, thread_name: { not: "text" } }, { id: theirs, thread_name: "Theirs" }]));
  put(`${brain(join(box, "agy"), "conv-theirs")}.zst`, zstdCompressSync(Buffer.from(conversation("Their conversation"))));
  put(join(box, "agy", "summaries.json"), JSON.stringify({
    "conv-mine": { title: "Renamed from afar", parentId: "conv-theirs", agentName: "research" },
    "conv-theirs": { title: { not: "text" }, cwd: ["/srv"], parentId: 7 },
    constructor: { title: "x" },
  }));

  const totals = await scan(withAll(["box"]));
  assert.deepEqual(totals.machineErrors, []);
  assert.deepEqual(query(client, "SELECT id, source, title FROM sessions ORDER BY id"), [
    { id: mine, source: "local", title: "Mine" },
    { id: theirs, source: "box", title: "Theirs" },
    { id: "conv-mine", source: "local", title: "My own conversation" },
    { id: "conv-theirs", source: "box", title: "Their conversation" },
  ]);
  assert.deepEqual((await reported(withAll(["box"]))).usage.subagent.groups[0].rows, []);
});

test("a mirror that grew adds only its new requests", async () => {
  const { remote, s } = await remoteHome();
  const { client } = clientHome();
  mirror(remote, client, "box");
  await scan(configOf(client, ["box"]));
  assert.equal(tokens(client).o, 100 + 250 + 30);

  writeTranscript(remote.transcripts, "zeta", s, [assistant("2026-11-02T01:05:00Z", "r2c", { output_tokens: 4000, input_tokens: 9 })], { append: true });
  await scan(configOf(remote));
  mirror(remote, client, "box");
  const totals = await scan(configOf(client, ["box"]));
  assert.equal(totals.records, 1);
  assert.equal(totals.generations, 0);
  assert.deepEqual(tokens(client), { q: 4, o: 100 + 250 + 30 + 4000, i: 3 + 7 + 1 + 9 });
});

for (const [label, rewritten] of [
  ["shorter", () => [assistant("2026-11-03T01:00:00Z", "new1", { output_tokens: 6, input_tokens: 2 })]],
  ["longer", () => [
    user("2026-11-03T01:00:00Z", "rewritten ".repeat(400)),
    ...[1, 2, 3, 4].map((n) => assistant(`2026-11-03T01:00:0${n}Z`, `new${n}`, { output_tokens: 6, input_tokens: 2 })),
  ]],
]) {
  test(`a transcript rewritten on the remote (${label} than before) is read anew from the mirror`, async () => {
    const { remote, s } = await remoteHome();
    const { client } = clientHome();
    mirror(remote, client, "box");
    await scan(configOf(client, ["box"]));
    const current = join(mirrorDir(client, "box"), "claude", "zeta", `${s}.jsonl.zst`);
    const sizeBefore = statSync(current).size;

    const records = rewritten();
    writeTranscript(remote.transcripts, "zeta", s, records);
    assert.equal((await scan(configOf(remote))).generations, 1);
    mirror(remote, client, "box");
    assert.ok(existsSync(join(mirrorDir(client, "box"), "claude", "zeta", `${s}.g1.jsonl.zst`)));
    assert.equal(statSync(current).size < sizeBefore, label === "shorter");
    const before = tree(mirrorDir(client, "box"));

    await scan(configOf(client, ["box"]));
    const n = records.filter((r) => r.type === "assistant").length;
    assert.deepEqual(tokens(client), { q: 1 + n, o: 100 + 6 * n, i: 3 + 2 * n });
    assert.deepEqual(query(client, "SELECT message_id FROM requests WHERE message_id LIKE 'r2%'"), []);
    assert.deepEqual(tree(mirrorDir(client, "box")), before);
  });
}

// The two versions hold the same characters in another order, which compresses to the same number of bytes.
test("a rewritten remote transcript whose archive file kept its size is still read anew", async () => {
  const { client } = clientHome();
  const remote = makeHome();
  const s = sid(2);
  const records = (id, out) => jsonl([{ type: "assistant", uuid: `00000000-0000-4000-9000-0000000000${id}`, timestamp: "2026-11-02T01:00:05Z", sessionId: s, cwd: "/srv/elsewhere/zeta",
    message: { id: `same-size-${id}`, model: "claude-opus-5-5", content: [], usage: { input_tokens: 1, output_tokens: out } } }]);
  writeTranscript(remote.transcripts, "zeta", s, null, { raw: records(12, 47) });
  await scan(configOf(remote));
  mirror(remote, client, "box");
  await scan(configOf(client, ["box"]));
  assert.equal(tokens(client).o, 100 + 47);
  const current = join(mirrorDir(client, "box"), "claude", "zeta", `${s}.jsonl.zst`);
  const sizeBefore = statSync(current).size;

  writeTranscript(remote.transcripts, "zeta", s, null, { raw: records(21, 74) });
  await scan(configOf(remote));
  mirror(remote, client, "box");
  assert.equal(statSync(current).size, sizeBefore, "the fixture must keep the archive file's size");
  await scan(configOf(client, ["box"]));
  assert.deepEqual(tokens(client), { q: 2, o: 100 + 74, i: 3 + 1 });
});

test("a mirror written by a newer llmtop is reported for that machine; the rest is still scanned", async () => {
  const { remote } = await remoteHome(2);
  const { remote: newer } = await remoteHome(5);
  const { client } = clientHome();
  mirror(remote, client, "box");
  mirror(newer, client, "future");
  writeFileSync(join(mirrorDir(client, "future"), "VERSION"), "99\n");
  // A mirror without VERSION is the first format.
  rmSync(join(mirrorDir(client, "box"), "VERSION"));

  const totals = await scan(configOf(client, ["future", "box"]));
  assert.equal(totals.machineErrors.length, 1);
  assert.equal(totals.machineErrors[0].machine, "future");
  assert.match(totals.machineErrors[0].error, /written by a newer llmtop \(format 99/);
  assert.deepEqual(tokens(client), { q: 3, o: 100 + 250 + 30, i: 3 + 7 + 1 });
  assert.equal(readFileSync(join(mirrorDir(client, "future"), "VERSION"), "utf8"), "99\n");
  assert.ok(!existsSync(join(mirrorDir(client, "box"), "VERSION")));
});

test("a rebuilt database gets the remote data back from the mirror", async () => {
  const { remote } = await remoteHome();
  const { client } = clientHome();
  mirror(remote, client, "box");
  await scan(configOf(client, ["box"]));
  const before = sessions(client);
  assert.equal(before.filter((x) => x.source === "box").length, 1);
  rmSync(join(client.data, "usage.db"));
  await scan(configOf(client, ["box"]));
  assert.deepEqual(tokens(client), { q: 3, o: 100 + 250 + 30, i: 3 + 7 + 1 });
  assert.deepEqual(sessions(client), before);
});

test("a machine that is no longer registered, or whose mirror is gone, leaves the database with the next scan", async () => {
  const { remote, s: rs } = await remoteHome(2);
  const { remote: other } = await remoteHome(5);
  const { client, s } = clientHome();
  mirror(remote, client, "box");
  mirror(other, client, "laptop");
  await scan(configOf(client, ["box", "laptop"]));
  assert.equal(tokens(client).o, 100 + 2 * (250 + 30));

  // Unregistered: its folder under remotes/ stays and is ignored.
  await scan(configOf(client, ["box"]));
  assert.deepEqual(tokens(client), { q: 3, o: 100 + 250 + 30, i: 3 + 7 + 1 });
  assert.deepEqual(sessions(client).map((x) => [x.id, x.source]), [[s, "local"], [rs, "box"]]);

  // Registered, but the mirror was deleted.
  rmSync(join(client.data, "remotes", "box"), { recursive: true });
  await scan(configOf(client, ["box"]));
  assert.deepEqual(tokens(client), { q: 1, o: 100, i: 3 });
  assert.deepEqual(sessions(client).map((x) => [x.id, x.source]), [[s, "local"]]);
  // Removing a machine must take its rows out of the database itself, which no report shows: counted here.
  assert.deepEqual(query(client, "SELECT DISTINCT source FROM files"), [{ source: "local" }]);
  for (const t of ["records", "owner_messages"]) assert.equal(query(client, `SELECT COUNT(*) n FROM ${t} t JOIN files f ON f.id = t.file_id WHERE f.source <> 'local'`)[0].n, 0, t);
});

test("a registered machine that was never synced, and a config without machines, scan as the local machine alone", async () => {
  const { client, s } = clientHome();
  const plain = await scan(loadConfig(client.config));
  assert.deepEqual(plain.machineErrors, []);
  const totals = await scan(configOf(client, ["never-synced"]));
  assert.deepEqual(totals.machineErrors, []);
  assert.equal(totals.records, 0);
  assert.deepEqual(tokens(client), { q: 1, o: 100, i: 3 });
  assert.deepEqual(sessions(client), [{ id: s, source: "local", project: "demo" }]);
});

test("a mirrored codex archive brings its titles and subagent links from the mirror", async () => {
  const rows = (list) => list.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const remote = makeHome({});
  const codexHome = join(remote.dir, "codex-home");
  const day = join(codexHome, "sessions", "2026", "11", "10");
  mkdirSync(day, { recursive: true });
  const [mainId, subId] = ["01a2172a-ef3f-7fa1-b51b-ca3045f16001", "01a2172a-ef3f-7fa1-b51b-ca3045f16002"];
  const cwd = "/srv/elsewhere/hooks";
  writeFileSync(join(codexHome, "session_index.jsonl"), rows([{ id: mainId, thread_name: "Fix webhook retries" }]));
  writeFileSync(join(day, `rollout-2026-11-10T09-00-00-${mainId}.jsonl`), rows([
    { timestamp: "2026-11-10T01:00:00Z", type: "session_meta", payload: { id: mainId, cwd } },
    { timestamp: "2026-11-10T01:00:01Z", type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "high", cwd } },
    { timestamp: "2026-11-10T01:00:07Z", type: "token_usage_record", payload: { response_id: "resp_1", usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 100 } } },
  ]));
  writeFileSync(join(day, `rollout-2026-11-10T09-01-00-${subId}.jsonl`), rows([
    { timestamp: "2026-11-10T01:01:00Z", type: "session_meta", payload: { id: subId, parent_thread_id: mainId, source: { subagent: { other: "guardian" } }, cwd } },
    { timestamp: "2026-11-10T01:01:01Z", type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "low", cwd } },
    { timestamp: "2026-11-10T01:01:02Z", type: "token_usage_record", payload: { response_id: "resp_sub", usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 50 } } },
  ]));
  const withCodex = (home, machines) => ({ ...configOf(home, machines), providers: { ...loadConfig(home.config).providers, codex: { transcripts: join(home.dir, "codex-home", "sessions") } } });
  await scan(withCodex(remote));

  const { client } = clientHome();
  mirror(remote, client, "box");
  await scan(withCodex(client, ["box"]));
  assert.deepEqual(query(client, "SELECT id, source, provider, project, title FROM sessions WHERE provider = 'codex'"), [{ id: mainId, source: "box", provider: "codex", project: "hooks", title: "Fix webhook retries" }]);
  assert.deepEqual(query(client, "SELECT session_id, is_sub, output FROM requests WHERE session_id = ? ORDER BY is_sub", mainId), [
    { session_id: mainId, is_sub: 0, output: 100 },
    { session_id: mainId, is_sub: 1, output: 50 },
  ]);
  // A provider that is not configured here is not read from the mirror.
  const claudeOnly = makeHome();
  mirror(remote, claudeOnly, "box");
  await scan(configOf(claudeOnly, ["box"]));
  assert.deepEqual(tokens(claudeOnly), { q: 0, o: 0, i: 0 });
});


test("metadata-only mirror project updates refresh unchanged transcripts and unchanged maps skip derivation", async () => {
  const { remote, s } = await remoteHome(98);
  const { client } = clientHome();
  mirror(remote, client, "box");
  const config = configOf(client, ["box"]);
  await scan(config);
  const beforeTokens = tokens(client);
  const saved = join(mirrorDir(client, "box"), "claude", "projects.json");
  writeFileSync(saved, JSON.stringify({ [s]: "renamed-target" }));
  const mirrorBefore = tree(mirrorDir(client, "box"));
  const result = await scan(config);
  assert.equal(result.records + result.files + result.generations, 0);
  assert.equal(sessions(client).find((r) => r.id === s).project, "renamed-target");
  assert.deepEqual(tokens(client), beforeTokens);
  assert.deepEqual(tree(mirrorDir(client, "box")), mirrorBefore);
  // A trigger witnesses actual session writes, independently of metadata key implementation.
  const db = new DatabaseSync(config.database);
  db.exec("CREATE TABLE derive_writes(n INTEGER); CREATE TRIGGER watch_derive AFTER UPDATE ON sessions BEGIN INSERT INTO derive_writes VALUES (1); END");
  db.close();
  writeFileSync(saved, JSON.stringify({ ignored: 42, [s]: "renamed-target" }, null, 2));
  await scan(config);
  assert.deepEqual(query(client, "SELECT * FROM derive_writes"), []);
  const incremental = sessions(client);
  rmSync(config.database);
  await scan(config);
  assert.deepEqual(sessions(client), incremental);
  assert.deepEqual(tokens(client), beforeTokens);
});

test("rejected mirror metadata preserves accepted attribution and recovers without transcript changes", async () => {
  const { remote, s } = await remoteHome(190);
  const { client, s: local } = clientHome(191);
  const { remote: healthy, s: other } = await remoteHome(192);
  mirror(remote, client, "box");
  mirror(healthy, client, "healthy");
  const config = configOf(client, ["box", "healthy"]), root = mirrorDir(client, "box");
  await scan(config);
  const before = tokens(client);
  const version = readFileSync(join(root, "VERSION"));
  writeFileSync(join(root, "VERSION"), "99\n");
  writeFileSync(join(root, "claude", "projects.json"), JSON.stringify({ [s]: "invalid-new-name" }));
  writeFileSync(join(mirrorDir(client, "healthy"), "claude", "projects.json"), JSON.stringify({ [other]: "healthy-new-name" }));
  writeTranscript(client.transcripts, "local", local, [assistant("2026-11-01T01:00:10Z", "local-continued", { output_tokens: 7, input_tokens: 2 })], { append: true });
  const rejected = await scan(config);
  assert.equal(rejected.machineErrors.length, 1);
  assert.equal(sessions(client).find((r) => r.id === s).project, "zeta");
  assert.equal(sessions(client).find((r) => r.id === other).project, "healthy-new-name");
  assert.deepEqual(tokens(client), { q: before.q + 1, o: before.o + 7, i: before.i + 2 });
  const priceTable = (rate) => `| model | from | input | output | cache read | cache write 5m | cache write 1h |
| --- | --- | --- | --- | --- | --- | --- |
| claude-opus-5-5 | 2026-01-01 | ${rate} | ${rate} | ${rate} | ${rate} | ${rate} |
`;
  writeFileSync(config.prices, priceTable(1));
  await scan(config);
  const firstCost = query(client, "SELECT cost FROM sessions WHERE id = ?", s)[0].cost;
  assert.ok(firstCost > 0);
  writeFileSync(config.prices, priceTable(2));
  await scan(config);
  assert.equal(query(client, "SELECT cost FROM sessions WHERE id = ?", s)[0].cost, firstCost * 2,
    "rejected source still recomputes cost from accepted request rows");
  assert.equal(sessions(client).find((r) => r.id === s).project, "zeta");
  writeFileSync(join(root, "VERSION"), version);
  writeFileSync(join(root, "claude", "projects.json"), JSON.stringify({ [s]: "accepted-new-name" }));
  const recovered = await scan(config);
  assert.equal(recovered.machineErrors.length, 0);
  assert.equal(recovered.records, 0);
  assert.equal(sessions(client).find((r) => r.id === s).project, "accepted-new-name");
  assert.equal(sessions(client).find((r) => r.id === other).project, "healthy-new-name");
  assert.deepEqual(tokens(client), { q: before.q + 1, o: before.o + 7, i: before.i + 2 });
});

test("mirror metadata-only updates refresh only changed sessions across rename, same-size rewrite, delete and ID arrival", async (t) => {
  const remote = mkdtempSync(join(tmpdir(), "llmtop-test-"));
  const rx = join(remote, "transcripts");
  const ids = [sid(210), sid(211), sid(212)];
  for (let i = 0; i < ids.length; i++) {
    writeTranscript(rx, `proj-${i}`, ids[i], [
      user("2026-11-01T01:00:00Z", "p", { cwd: `/work/proj-${i}` }),
      assistant("2026-11-01T01:00:05Z", `m-${i}`, { input_tokens: 10, output_tokens: 5 }),
    ]);
  }
  await scan({ ...loadConfig(join(remote, "none.json"), { ...process.env, LLMTOP_DATA: "" }), providers: { claude: { transcripts: rx } }, data: join(remote, "data"), timeZone: "UTC" });
  const { client } = clientHome();
  const localRepo = join(remote, "local-ctrl", "repo");
  mkdirSync(join(localRepo, ".git"), { recursive: true });
  writeFileSync(join(localRepo, ".git", "config"), '[remote "origin"]\n url = https://example.com/team/local-ctrl.git\n');
  writeTranscript(client.transcripts, "local-ctrl", sid(213), [
    user("2026-11-01T01:00:00Z", "p", { cwd: localRepo }),
    assistant("2026-11-01T01:00:05Z", "loc-1", { input_tokens: 10, output_tokens: 5 }, { rec: { cwd: localRepo } }),
    assistant("2026-11-01T01:00:10Z", "loc-2", { input_tokens: 10, output_tokens: 5 }, { rec: { cwd: localRepo } }),
  ]);
  cpSync(join(remote, "data", "archive"), join(mirrorDir(client, "box")), { recursive: true });
  const config = configOf(client, ["box"]);
  await scan(config);

  const installTriggers = () => {
    const d = new DatabaseSync(config.database);
    d.exec("CREATE TABLE writes(id TEXT); CREATE TABLE req_writes(n INTEGER); CREATE TRIGGER w_up AFTER UPDATE ON sessions BEGIN INSERT INTO writes VALUES(NEW.id); END; CREATE TRIGGER w_in AFTER INSERT ON sessions BEGIN INSERT INTO writes VALUES(NEW.id); END; CREATE TRIGGER r_up AFTER UPDATE ON requests BEGIN INSERT INTO req_writes VALUES(1); END;");
    d.close();
  };
  installTriggers();
  const takeWrites = () => {
    const rows = query(client, "SELECT id FROM writes").map((r) => r.id);
    const reqs = query(client, "SELECT n FROM req_writes");
    const d = new DatabaseSync(config.database);
    d.exec("DELETE FROM writes; DELETE FROM req_writes;");
    d.close();
    return { rows, reqs };
  };
  const assertMatchesRebuild = async () => {
    const inc = sessions(client);
    const d = new DatabaseSync(config.database);
    d.exec("DROP TRIGGER w_up; DROP TRIGGER w_in; DROP TRIGGER r_up; DROP TABLE writes; DROP TABLE req_writes;");
    d.close();
    rmSync(config.database);
    await scan(config);
    assert.deepEqual(sessions(client), inc);
    installTriggers();
  };

  const setRebuildSentinel = (sessionId) => {
    const d = new DatabaseSync(config.database);
    d.prepare("UPDATE requests SET rebuild = -1 WHERE session_id = ?").run(sessionId);
    d.exec("DELETE FROM req_writes;");
    d.close();
  };
  const assertRebuildSentinel = (sessionId) => {
    const rows = query(client, "SELECT rebuild FROM requests WHERE session_id = ?", sessionId);
    assert.ok(rows.length > 0 && rows.every((r) => r.rebuild === "-1"), "markRebuilds must stay skipped");
  };

  const cfgReads = [];
  const origRead = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (p, ...rest) => {
    if (typeof p === "string" && p.endsWith("/.git/config")) cfgReads.push(p);
    return origRead(p, ...rest);
  });
  syncBuiltinESMExports();

  try {
    const projPath = join(mirrorDir(client, "box"), "claude", "projects.json");
    const idsPath = join(mirrorDir(client, "box"), "claude", "project-ids.json");

    // 1. Rename one entry -> 1 session write, 0 .git/config reads, 0 request updates
    cfgReads.length = 0;
    setRebuildSentinel(ids[0]);
    writeFileSync(projPath, JSON.stringify({ [ids[0]]: "alpha-0", [ids[1]]: "custom-1", [ids[2]]: "proj-2" }));
    await scan(config);
    assert.deepEqual(cfgReads, []);
    let w = takeWrites();
    assert.deepEqual(w.rows.sort(), [ids[0], ids[1]].sort());
    assert.deepEqual(w.reqs, []);
    assertRebuildSentinel(ids[0]);
    await assertMatchesRebuild();

    // 2. Same-size replacement with restored mtime -> 1 session write, 0 .git/config reads, 0 request updates
    cfgReads.length = 0;
    setRebuildSentinel(ids[0]);
    const st = statSync(projPath);
    writeFileSync(projPath, JSON.stringify({ [ids[0]]: "bravo-0", [ids[1]]: "custom-1", [ids[2]]: "proj-2" }));
    utimesSync(projPath, st.atime, st.mtime);
    await scan(config);
    assert.deepEqual(cfgReads, []);
    w = takeWrites();
    assert.deepEqual(w.rows, [ids[0]]);
    assert.deepEqual(w.reqs, []);
    assertRebuildSentinel(ids[0]);
    await assertMatchesRebuild();

    // 3. Delete one entry -> 1 session write (falls back to basename(cwd) "proj-1"), 0 .git/config reads, 0 request updates
    cfgReads.length = 0;
    setRebuildSentinel(ids[0]);
    writeFileSync(projPath, JSON.stringify({ [ids[0]]: "bravo-0", [ids[2]]: "proj-2" }));
    await scan(config);
    assert.deepEqual(cfgReads, []);
    w = takeWrites();
    assert.deepEqual(w.rows, [ids[1]]);
    assert.deepEqual(w.reqs, []);
    assertRebuildSentinel(ids[0]);
    await assertMatchesRebuild();

    // 4. project-ids.json arrives for one session -> 1 session write, 0 .git/config reads, 0 request updates
    cfgReads.length = 0;
    setRebuildSentinel(ids[0]);
    writeFileSync(idsPath, JSON.stringify({ [ids[2]]: "git:example.com/team/proj-2" }));
    await scan(config);
    assert.deepEqual(cfgReads, []);
    w = takeWrites();
    assert.deepEqual(w.rows, [ids[2]]);
    assert.deepEqual(w.reqs, []);
    assertRebuildSentinel(ids[0]);
    await assertMatchesRebuild();

    // 5. Unchanged repeat scan -> 0 session writes, 0 .git/config reads, 0 request updates
    cfgReads.length = 0;
    setRebuildSentinel(ids[0]);
    await scan(config);
    assert.deepEqual(cfgReads, []);
    w = takeWrites();
    assert.deepEqual(w.rows, []);
    assert.deepEqual(w.reqs, []);
    assertRebuildSentinel(ids[0]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

for (const first of ["mirror", "local"]) {
  test(`rewriting the ${first} copy recovers Claude and Codex figures from the other archive`, async () => {
    const { remote, a, mainId } = await richRemote();
    const client = richClient();
    const config = richConfig(client, ["box"]);
    const copyHere = () => {
      cpSync(join(remote.transcripts, "zeta"), join(client.transcripts, "other"), { recursive: true });
      cpSync(codexDir(remote), codexDir(client), { recursive: true });
    };
    const steps = [() => mirror(remote, client, "box"), copyHere];
    if (first === "local") steps.reverse();
    for (const step of steps) {
      step();
      await scan(config);
    }
    assert.deepEqual(query(client, "SELECT DISTINCT source FROM requests JOIN files ON file_id = files.id WHERE requests.session_id IN (?, ?) ORDER BY source", a, mainId),
      [{ source: first === "mirror" ? "box" : "local" }]);

    const host = first === "mirror" ? remote : client;
    const claude = join(host.transcripts, first === "mirror" ? "zeta" : "other", `${a}.jsonl`);
    const codex = join(codexDir(host), "sessions", "2026", "11", "10", `rollout-2026-11-10T09-00-00-${mainId}.jsonl`);
    for (const [path, n] of [[claude, 2], [codex, 4]]) {
      writeFileSync(path, readFileSync(path, "utf8").split("\n").slice(0, n).join("\n") + "\n");
    }
    if (first === "mirror") {
      await scan(richConfig(remote));
      mirror(remote, client, "box");
      rmSync(client.transcripts, { recursive: true });
      rmSync(codexDir(client), { recursive: true });
    }

    const figures = () => query(client, `SELECT id, cost, api_ms, tool_ms,
      (SELECT count(*) FROM requests WHERE session_id = id) requests,
      (SELECT sum(input + output + thinking + cache_read + cache_write) FROM requests WHERE session_id = id) tokens,
      (SELECT count(*) FROM tool_calls WHERE session_id = sessions.id) tools,
      (SELECT count(*) FROM owner_messages WHERE session_id = id) owners
      FROM sessions WHERE id IN (?, ?) ORDER BY id`, a, mainId);
    const beforeMirror = tree(mirrorDir(client, "box"));
    const update = await scan(config);
    assert.deepEqual(update.machineErrors, []);
    assert.equal(update.generations, 2);
    assert.equal(update.files, first === "mirror" ? 0 : 2);
    assert.deepEqual(tree(mirrorDir(client, "box")), beforeMirror);
    const incremental = figures();
    rmSync(config.database);
    await scan({ ...config, providers: Object.fromEntries(Object.entries(config.providers)
      .map(([name, p]) => [name, { ...p, transcripts: join(client.dir, "absent", name) }])) });
    const fresh = figures();
    assert.deepEqual(fresh.map((r) => r.requests), [4, 2]);
    assert.deepEqual(incremental, fresh);
  });
}

for (const change of ["the next publication omits its damaged copy", "the machine is removed"]) {
  test(`a pending replay allows reconciliation when ${change}`, async () => {
    const { remote, s } = await remoteHome();
    const client = makeHome();
    const config = configOf(client, ["box"]);
    cpSync(join(remote.transcripts, "zeta"), join(client.transcripts, "zeta"), { recursive: true });
    await scan(config);
    mirror(remote, client, "box");
    await scan(config);
    assert.deepEqual(tokens(client), { q: 2, o: 280, i: 8 });

    const mirrored = join(mirrorDir(client, "box"), "claude", "zeta", `${s}.jsonl.zst`);
    writeFileSync(mirrored, "damaged frame\n");
    const live = join(client.transcripts, "zeta", `${s}.jsonl`);
    writeFileSync(live, readFileSync(live, "utf8").split("\n").slice(0, 2).join("\n") + "\n");
    assert.deepEqual((await scan(config)).machineErrors.map((e) => e.machine), ["box"]);

    if (change === "the machine is removed") {
      delete config.machines.box;
    } else {
      const parent = dirname(mirrorDir(client, "box"));
      mkdirSync(join(parent, "mirror-123456"));
      writeFileSync(join(parent, "archive.current"), "mirror-123456\n");
    }
    assert.deepEqual((await scan(config)).machineErrors, []);
    assert.deepEqual(query(client, "SELECT source FROM files"), [{ source: "local" }]);
    assert.deepEqual(tokens(client), { q: 1, o: 250, i: 7 });
    assert.deepEqual((await scan(config)).machineErrors, []);
  });
}

test("a Claude copy with Unicode separators can be rewritten and scanned twice", async () => {
  const client = makeHome();
  const remote = makeHome();
  const id = sid(97);
  const text = "first\u2028second\u2029third";
  const records = [
    user("2026-11-02T01:00:00Z", text),
    assistant("2026-11-02T01:00:01Z", "a", { output_tokens: 20 }),
    assistant("2026-11-02T01:00:02Z", "b", { output_tokens: 30 }),
  ];
  const live = writeTranscript(client.transcripts, "one", id, records);
  writeTranscript(remote.transcripts, "two", id, records);
  await scan(configOf(client));
  await scan(configOf(remote));
  mirror(remote, client, "box");
  const config = configOf(client, ["box"]);
  await scan(config);

  const shorter = jsonl(records.slice(0, 2));
  writeFileSync(live, shorter);
  await scan(config);
  await scan(config);
  const figures = () => ({
    requests: tokens(client),
    records: query(client, "SELECT uuid, line FROM records ORDER BY uuid"),
    files: query(client, "SELECT source, lines, offset FROM files ORDER BY source"),
    owners: query(client, "SELECT text FROM owner_messages"),
  });
  const incremental = figures();
  assert.deepEqual(incremental.requests, { q: 2, o: 50, i: 2 });
  assert.deepEqual(incremental.records.map((r) => r.line), [1, 2, 3]);
  assert.deepEqual(incremental.files, [
    { source: "box", lines: 3, offset: Buffer.byteLength(jsonl(records)) },
    { source: "local", lines: 2, offset: Buffer.byteLength(shorter) },
  ]);
  assert.deepEqual(incremental.owners, [{ text }]);
  assert.equal(JSON.parse(client.run("show", `${id.slice(0, 8)}:2`).stdout).message.id, "a");
  rmSync(config.database);
  await scan(config);
  assert.deepEqual(figures(), incremental);
});
