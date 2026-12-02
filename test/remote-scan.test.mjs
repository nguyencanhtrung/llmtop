// Other machines' archives, mirrored under <data>/remotes/<name>/archive/, scanned beside the local transcripts.
// A "remote" here is a second throwaway home scanned by the real scan; copying its archive folder is what the sync leaves.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadConfig } from "../src/config.mjs";
import { scan } from "../src/scan.mjs";
import { assistant, jsonl, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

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
  assert.deepEqual(query(client, "SELECT source, COUNT(*) n FROM files GROUP BY source ORDER BY source"), [{ source: "box", n: 4 }, { source: "local", n: 1 }]);
  assert.deepEqual(query(client, "SELECT agent_id, session_id, type, tool_use_id FROM subagents"), [{ agent_id: "s1", session_id: a, type: "Explore", tool_use_id: "t9" }]);
  // The mirror is read only, and the local archive keeps local names only.
  assert.deepEqual(tree(mirrorDir(client, "box")), before);
  assert.deepEqual(JSON.parse(readFileSync(join(client.data, "archive", "claude", "projects.json"), "utf8")), { [s]: "demo" });

  // A second scan finds nothing new and still writes nothing to the mirror.
  const again = await scan(configOf(client, ["box"]));
  assert.equal(again.records + again.files + again.generations, 0);
  assert.deepEqual(tree(mirrorDir(client, "box")), before);
});

test("the same archive under two machine names, or a transcript both here and there, counts once", async () => {
  const { remote, s: rs } = await remoteHome();
  const { client } = clientHome();
  // The remote's session also sits in the client's own transcripts, line for line.
  cpSync(join(remote.transcripts, "zeta"), join(client.transcripts, "zeta"), { recursive: true });
  mirror(remote, client, "box");
  mirror(remote, client, "laptop");
  await scan(configOf(client, ["box", "laptop"]));
  assert.deepEqual(tokens(client), { q: 3, o: 100 + 250 + 30, i: 3 + 7 + 1 });
  assert.equal(sessions(client).length, 2);
  assert.equal(query(client, "SELECT COUNT(*) n FROM files WHERE session_id = ?", rs)[0].n, 3);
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
  assert.equal(query(client, "SELECT lines FROM files WHERE source = 'box'")[0].lines, 4);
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
