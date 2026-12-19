// Extra folders of a provider on this machine: `providers.<name>.roots`, each read like `transcripts`.
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createApi } from "../src/api.mjs";
import { loadConfig } from "../src/config.mjs";
import { buildUsageRows } from "../src/dashboard.mjs";
import { scan, scanReport } from "../src/scan.mjs";
import { collectDataTargets } from "../src/uninstall.mjs";
import { usageCommand } from "../src/usage-command.mjs";
import { assistant, jsonl, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { runLlmtop } from "./fixtures/home.mjs";

// A throwaway home with a first folder per provider and, through `set`, any extra ones.
function makeRoots() {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-roots-"));
  const at = (...p) => join(dir, ...p);
  const first = { claude: at("claude", "projects"), codex: at("codex", "sessions"), agy: at("agy") };
  for (const p of Object.values(first)) mkdirSync(p, { recursive: true });
  const file = at("llmtop.config.json");
  const set = (roots = {}, extra = {}) => writeFileSync(file, JSON.stringify({
    providers: Object.fromEntries(Object.entries(first).map(([name, transcripts]) => [name, { transcripts, ...(roots[name] ? { roots: roots[name] } : {}) }])),
    data: "data", prices: "prices.md", timeZone: "UTC", ...extra,
  }));
  set();
  return { dir, at, first, file, set, config: () => loadConfig(file), scan: () => scan(loadConfig(file)), run: (...a) => runLlmtop(file, a) };
}

function query(h, sql, ...args) {
  const db = new DatabaseSync(h.at("data", "usage.db"), { readOnly: true });
  try {
    return db.prepare(sql).all(...args).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}
const total = (h) => query(h, "SELECT COUNT(*) q, coalesce(SUM(output), 0) o FROM requests")[0];
const tree = (dir) => readdirSync(dir, { recursive: true }).map((p) => { const s = statSync(join(dir, p)); return `${p}:${s.size}:${s.mtimeMs}:${s.mode}`; }).sort();

async function usage(h, options) {
  let text = "";
  await usageCommand({ config: h.config(), options: { since: "2026-01-01", until: "2026-12-31", json: true, ...options }, out: { write: (s) => { text += s; } } });
  return JSON.parse(text);
}

const claudeSession = (root, k, output, { slug = "alpha", cwd = "/work/alpha", append = false } = {}) => writeTranscript(root, slug, sid(k), [
  user(`2026-11-0${k}T01:00:00Z`, `task ${k}`, { cwd, uuid: `u-${k}` }),
  assistant(`2026-11-0${k}T01:00:05Z`, `m-${k}`, { output_tokens: output }, { rec: { cwd, uuid: `a-${k}` } }),
], { append });

const agyFile = (root, id) => join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
function agySession(root, id, output, ts = "2026-11-05T02:00:00Z") {
  mkdirSync(dirname(agyFile(root, id)), { recursive: true });
  writeFileSync(agyFile(root, id), jsonl([
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: ts, content: "go" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, model: "gemini-4-neon-high", input_tokens: 10, cache_read_tokens: 0, output_tokens: output },
  ]));
}
function agySummaries(root, rows, { wal = false } = {}) {
  const db = new DatabaseSync(join(root, "conversation_summaries.db"));
  if (wal) db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT, agent_name TEXT)");
  for (const [id, title, cwd, parent = "", agent = ""] of rows) db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)").run(id, title, JSON.stringify([pathToFileURL(cwd).href]), parent, agent);
  return db;
}

const CODEX = (n) => `01a2172a-ef3f-7fa1-b51b-ca3045f1600${n}`;
function codexSession(sessions, n, output, title) {
  const day = join(sessions, "2026", "11", "10");
  mkdirSync(day, { recursive: true });
  writeFileSync(join(dirname(sessions), "session_index.jsonl"), jsonl([{ id: CODEX(n), thread_name: title }]));
  writeFileSync(join(day, `rollout-2026-11-10T09-00-00-${CODEX(n)}.jsonl`), jsonl([
    { timestamp: "2026-11-10T01:00:00Z", type: "session_meta", payload: { id: CODEX(n), cwd: "/work/codex" } },
    { timestamp: "2026-11-10T01:00:01Z", type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "high", cwd: "/work/codex" } },
    { timestamp: "2026-11-10T01:00:07Z", type: "token_usage_record", payload: { response_id: `resp_${n}`, usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: output } } },
  ]));
}

test("roots: paths expand like transcripts, and a bad list, path or label is an error naming the key", () => {
  const h = makeRoots();
  h.set({ claude: [{ path: "more/projects", label: "work" }, { path: "/opt/claude" }] });
  const { claude, codex } = h.config().providers;
  assert.equal(claude.transcripts, h.first.claude);
  assert.deepEqual(claude.roots.map((r) => [r.path, r.label]), [[h.at("more", "projects"), "work"], ["/opt/claude", undefined]]);
  assert.notEqual(claude.roots[0].key, claude.roots[1].key);
  assert.deepEqual(codex.roots, []);
  for (const [roots, pattern] of [
    [{ path: "x" }, /must be a list/], [["x"], /needs a path/], [[{ label: "a" }], /needs a path/], [[{ path: " " }], /needs a path/],
    [[{ path: "x", label: "Two Words" }], /label must be/], [[{ path: "x", label: "local" }], /names this machine/],
    [[{ path: "x" }, { path: "./x" }], /listed twice/], [[{ path: h.first.claude }], /listed twice/],
    [[{ path: "x", label: "box" }], /name of a registered machine/],
  ]) {
    h.set({ claude: roots }, { machines: { box: { host: "box" } } });
    assert.throws(() => h.config(), (err) => pattern.test(err.message) && err.message.includes("providers.claude.roots"), JSON.stringify(roots));
  }
  h.set({ claude: [{ path: "x", label: "work" }] });
  const r = h.run("machine", "add", "work", "host");
  assert.equal(r.code, 1);
  assert.match(r.stderr, /already the label of a folder/);
});

test("every provider reads its extra roots with their metadata, writes nothing there and keeps their archives apart", async () => {
  const h = makeRoots();
  const [work, slot, codex] = [h.at("claude-work", "projects"), h.at("slot"), h.at("codex-2", "sessions")];
  claudeSession(h.first.claude, 1, 10);
  claudeSession(work, 2, 20);
  writeTranscript(work, "alpha", sid(2), [assistant("2026-11-02T01:00:07Z", "m-sub", { output_tokens: 3 }, { rec: { isSidechain: true } })], { agent: "s1" });
  writeFileSync(join(work, "alpha", sid(2), "subagents", "agent-s1.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "t1" }));
  codexSession(h.first.codex, 1, 30, "First codex");
  codexSession(codex, 2, 40, "Second codex");
  agySession(slot, "conv-main", 50);
  agySession(slot, "conv-sub", 5);
  // A live writer: its rows are still in the WAL, and its files must be left exactly as they are.
  const live = agySummaries(slot, [["conv-main", "Slot task", "/work/slot"], ["conv-sub", "Helper", "/work/slot", "conv-main", "research"]], { wal: true });
  h.set({ claude: [{ path: work }], codex: [{ path: codex }], agy: [{ path: slot }] });
  const before = [work, slot, h.at("codex-2")].map(tree);
  const t = await h.scan();
  assert.deepEqual([work, slot, h.at("codex-2")].map(tree), before);
  live.close();
  assert.deepEqual(t.rootErrors, []);
  assert.deepEqual(total(h), { q: 7, o: 158 });
  assert.deepEqual(query(h, "SELECT id, source, project, title FROM sessions ORDER BY id"), [
    { id: sid(1), source: "local", project: "alpha", title: "task 1" },
    { id: sid(2), source: "local", project: "alpha", title: "task 2" },
    { id: CODEX(1), source: "local", project: "codex", title: "First codex" },
    { id: CODEX(2), source: "local", project: "codex", title: "Second codex" },
    { id: "conv-main", source: "local", project: "slot", title: "Slot task" },
  ]);
  assert.deepEqual(query(h, "SELECT agent_id, type FROM subagents ORDER BY agent_id"), [{ agent_id: "conv-sub", type: "research" }, { agent_id: "s1", type: "Explore" }]);

  // An unchanged scan reads nothing again, and a database rebuilt without the folders holds the same.
  const again = await h.scan();
  assert.deepEqual([again.records, again.files, again.copied], [0, 0, 0]);
  assert.match(h.run("show", `${sid(2).slice(0, 8)}:1`).stdout, /task 2/);
  const figures = () => query(h, "SELECT s.id, s.title, s.project, SUM(r.output) o FROM sessions s JOIN requests r ON r.session_id = s.id GROUP BY s.id ORDER BY s.id");
  const was = figures();
  for (const d of [h.at("claude-work"), slot, h.at("codex-2"), h.at("data", "usage.db")]) rmSync(d, { recursive: true });
  h.set();
  await h.scan();
  assert.deepEqual(figures(), was);
});

test("two roots holding the same relative path keep both transcripts' bytes, and grow on their own", async () => {
  const h = makeRoots();
  const [a, b] = [h.at("a"), h.at("b")];
  h.set({ claude: [{ path: a }, { path: b }] });
  claudeSession(a, 1, 10);
  claudeSession(b, 1, 10);
  writeTranscript(b, "alpha", sid(1), [assistant("2026-11-01T01:00:09Z", "m-only-b", { output_tokens: 7 }, { rec: { uuid: "only-b" } })], { append: true });
  await h.scan();
  assert.equal(query(h, "SELECT COUNT(*) n FROM files")[0].n, 2);
  assert.deepEqual(total(h), { q: 2, o: 17 });
  assert.equal(readdirSync(h.at("data", "archive", "roots")).length, 2);
  // The copy with most lines stands for the session, and `show` reads that one.
  assert.match(h.run("show", `${sid(1).slice(0, 8)}:3`).stdout, /m-only-b/);
  writeTranscript(a, "alpha", sid(1), [assistant("2026-11-01T01:00:11Z", "m-a2", { output_tokens: 1 }, { rec: { uuid: "a2" } })], { append: true });
  await h.scan();
  assert.deepEqual(total(h), { q: 3, o: 18 });
});

test("a session also copied into the first root is counted once, before or after the root is added, and gets its title and label", async () => {
  for (const order of ["copy first", "together"]) {
    const h = makeRoots();
    const slot = h.at("slot");
    agySession(slot, "conv-x", 50);
    agySession(slot, "conv-child", 5);
    agySummaries(slot, [["conv-x", "Slot task", "/work/slot"], ["conv-child", "Helper", "/work/slot", "conv-x", "research"]]).close();
    cpSync(join(slot, "brain"), join(h.first.agy, "brain"), { recursive: true });
    if (order === "copy first") {
      await h.scan();
      assert.equal(query(h, "SELECT project FROM sessions WHERE id = 'conv-x'")[0].project, null);
    }
    h.set({ agy: [{ path: slot, label: "slot-1" }] });
    await h.scan();
    assert.deepEqual(total(h), { q: 2, o: 55 }, order);
    const one = [{ id: "conv-x", title: "Slot task", project: "slot" }];
    assert.deepEqual(query(h, "SELECT id, title, project FROM sessions"), one, order);
    const u = await usage(h, { by: "machine" });
    assert.deepEqual(u.groups[0].rows.map((r) => [r.key, r.q, r.o]), [["slot-1", 2, 55]], order);
    rmSync(h.at("data", "usage.db"));
    await h.scan();
    assert.deepEqual(total(h), { q: 2, o: 55 }, order);
    assert.deepEqual(query(h, "SELECT id, title, project FROM sessions"), one, order);
  }
});

test("a label filters usage and the dashboard to the same totals; without one, or once removed, sessions are local", async () => {
  const h = makeRoots();
  const [work, plain] = [h.at("work"), h.at("plain")];
  claudeSession(h.first.claude, 1, 10);
  claudeSession(work, 2, 20);
  claudeSession(plain, 3, 40);
  const set = (label) => h.set({ claude: [{ path: work, label }, { path: plain }] });
  set("work");
  await h.scan();
  const page = () => {
    const d = buildUsageRows(h.config(), new Date("2026-11-20T00:00:00Z"));
    const out = {};
    for (const f of d.facts) { const name = d.machineNames[d.sessions[f[0]].mc]; out[name] = (out[name] ?? 0) + f[8]; }
    return out;
  };
  assert.deepEqual(page(), { local: 50, work: 20 });
  assert.equal((await usage(h, { machine: "work" })).total.o, 20);
  assert.equal((await usage(h, { machine: "local" })).total.o, 50);
  await assert.rejects(usage(h, { machine: "plain" }), /known: local, work/);
  // A label is read with the figures, so renaming it needs no scan.
  set("client");
  assert.deepEqual(page(), { local: 50, client: 20 });
  h.set();
  await h.scan();
  assert.deepEqual(page(), { local: 70 });
});

test("a missing or unreadable root is reported and the rest is scanned; the root is read again once it is back", async (t) => {
  const h = makeRoots();
  const [work, gone, file] = [h.at("work"), h.at("gone"), h.at("file")];
  claudeSession(h.first.claude, 1, 10);
  claudeSession(work, 2, 20);
  writeFileSync(file, "not a folder");
  h.set({ claude: [{ path: gone, label: "gone" }, { path: file }, { path: work }] });
  const first = await h.scan();
  assert.deepEqual(first.rootErrors.map((e) => [e.provider, e.path]), [["claude", gone], ["claude", file]]);
  assert.deepEqual(total(h), { q: 2, o: 30 });
  const { errors } = scanReport(first);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /providers\.claude\.roots: cannot read .*gone: ENOENT/);
  const r = h.run("scan");
  assert.equal(r.code, 0);
  assert.match(r.stderr, /cannot read .*gone/);
  const listed = h.run("sessions", "--json");
  assert.match(listed.stderr, /cannot read .*gone/);
  assert.equal(JSON.parse(listed.stdout).length ?? JSON.parse(listed.stdout).sessions.length, 2);

  // The dashboard's scan answers it too.
  const api = createApi(h.config());
  const answer = await new Promise((resolve) => api({ url: "/api/scan", method: "POST", headers: { host: "localhost", "x-llmtop": "1" } }, {
    setHeader() {}, writeHead() { return this; }, end(body) { resolve(JSON.parse(body)); },
  }));
  assert.equal(answer.errors.length, 2);

  claudeSession(gone, 3, 40);
  assert.deepEqual((await h.scan()).rootErrors.map((e) => e.path), [file]);
  assert.deepEqual(total(h), { q: 3, o: 70 });

  if (process.getuid?.() === 0) return t.diagnostic("permissions are not checked as root");
  // One unreadable transcript, then the whole folder: what was archived stays, and reading resumes after.
  writeTranscript(work, "alpha", sid(2), [assistant("2026-11-02T01:00:09Z", "m-2b", { output_tokens: 1 })], { append: true });
  claudeSession(work, 4, 100);
  const locked = join(work, "alpha", `${sid(2)}.jsonl`);
  const unread = join(work, "alpha", `${sid(4)}.jsonl`);
  for (const p of [locked, unread]) chmodSync(p, 0o000);
  assert.deepEqual((await h.scan()).rootErrors.map((e) => e.path), [file, work]);
  assert.deepEqual(total(h), { q: 3, o: 70 });
  for (const p of [locked, unread]) chmodSync(p, 0o600);
  chmodSync(work, 0o000);
  try {
    assert.deepEqual((await h.scan()).rootErrors.map((e) => e.path), [file, work]);
    assert.deepEqual(total(h), { q: 3, o: 70 });
  } finally {
    chmodSync(work, 0o700);
  }
  await h.scan();
  assert.deepEqual(total(h), { q: 5, o: 171 });
});

test("a machine's mirror brings the sessions of its extra roots, counted for that machine", async () => {
  const remote = makeRoots();
  claudeSession(remote.first.claude, 1, 10);
  claudeSession(remote.at("extra"), 2, 20);
  agySession(remote.at("slot"), "conv-x", 50);
  agySummaries(remote.at("slot"), [["conv-x", "Slot task", "/srv/slot"]]).close();
  remote.set({ claude: [{ path: "extra", label: "work" }], agy: [{ path: "slot" }] });
  await remote.scan();
  const h = makeRoots();
  claudeSession(h.first.claude, 3, 5);
  cpSync(remote.at("data", "archive"), h.at("data", "remotes", "box", "archive"), { recursive: true });
  h.set({}, { machines: { box: { host: "box" } } });
  assert.deepEqual((await h.scan()).machineErrors, []);
  assert.deepEqual(query(h, "SELECT id, source, title FROM sessions ORDER BY id"), [
    { id: sid(1), source: "box", title: "task 1" }, { id: sid(2), source: "box", title: "task 2" },
    { id: sid(3), source: "local", title: "task 3" }, { id: "conv-x", source: "box", title: "Slot task" },
  ]);
  assert.deepEqual((await usage(h, { by: "machine" })).groups[0].rows.map((r) => [r.key, r.o]).sort(), [["box", 80], ["local", 5]]);
  assert.match(h.run("show", `${sid(2).slice(0, 8)}:1`).stdout, /task 2/);
});

test("an archive of format 2 keeps its data when extra roots are added", async () => {
  const h = makeRoots();
  claudeSession(h.first.claude, 1, 10);
  await h.scan();
  writeFileSync(h.at("data", "archive", "VERSION"), "2\n");
  rmSync(join(h.first.claude, "alpha"), { recursive: true });
  rmSync(h.at("data", "usage.db"));
  claudeSession(h.at("extra"), 2, 20);
  h.set({ claude: [{ path: "extra" }] });
  await h.scan();
  assert.equal(readFileSync(h.at("data", "archive", "VERSION"), "utf8"), "3\n");
  assert.deepEqual(total(h), { q: 2, o: 30 });
});

test("uninstall never purges a folder that holds an extra root", () => {
  const h = makeRoots();
  h.set({ claude: [{ path: "data/inside" }] });
  mkdirSync(h.at("data", "inside"), { recursive: true });
  assert.equal(collectDataTargets(h.config(), { env: {}, home: h.dir }).includes(h.at("data")), false);
});

test("a database no one has open is read without leaving SQLite's side files in the root", async () => {
  const h = makeRoots();
  const slot = h.at("slot");
  agySession(slot, "conv-x", 50);
  agySummaries(slot, [["conv-x", "Slot task", "/work/slot"]], { wal: true }).close();
  h.set({ agy: [{ path: slot }] });
  const before = tree(slot);
  await h.scan();
  assert.deepEqual(tree(slot), before);
  assert.equal(query(h, "SELECT title FROM sessions")[0].title, "Slot task");
});

test("an extra root's file that fails while it is read is reported, and the rest is scanned", { skip: process.platform !== "linux" }, async () => {
  const h = makeRoots();
  const slot = h.at("slot");
  agySession(h.first.agy, "conv-ok", 10);
  agySession(slot, "conv-fine", 20);
  mkdirSync(dirname(agyFile(slot, "conv-bad")), { recursive: true });
  symlinkSync("/proc/self/mem", agyFile(slot, "conv-bad")); // opens, then fails every read with EIO
  h.set({ agy: [{ path: slot }] });
  const t = await h.scan();
  assert.deepEqual(t.rootErrors.map((e) => e.path), [slot]);
  assert.match(t.rootErrors[0].error, /EIO/);
  assert.deepEqual(total(h), { q: 2, o: 30 });
});

test("an archive that cannot be written or read stops the scan for an extra root too, and so does the first root's own failure", { skip: process.getuid?.() === 0 }, async () => {
  const h = makeRoots();
  const work = h.at("work");
  claudeSession(work, 2, 20);
  writeTranscript(work, "alpha", sid(2), [assistant("2026-11-02T01:00:07Z", "m-sub", { output_tokens: 3 }, { rec: { isSidechain: true } })], { agent: "s1" });
  h.set({ claude: [{ path: work }] });
  await h.scan();
  const [key] = readdirSync(h.at("data", "archive", "roots"));
  const archived = h.at("data", "archive", "roots", key, "claude", "alpha", sid(2));
  writeFileSync(join(work, "alpha", sid(2), "subagents", "agent-s1.meta.json"), "{}");
  chmodSync(join(archived, "subagents"), 0o500);
  await assert.rejects(h.scan(), /EACCES/);
  chmodSync(join(archived, "subagents"), 0o700);
  await h.scan();

  rmSync(h.at("data", "usage.db"));
  appendFileSync(`${archived}.jsonl.zst`, "junk");
  await assert.rejects(h.scan(), /zstd|frame|Unknown/i);

  const g = makeRoots();
  claudeSession(g.first.claude, 1, 10);
  chmodSync(join(g.first.claude, "alpha", `${sid(1)}.jsonl`), 0o000);
  await assert.rejects(g.scan(), /EACCES/);
});

test("copies of one session report what the whole copy alone reports, in every figure", async () => {
  const ts = (s) => `2026-11-05T02:00:${String(s).padStart(2, "0")}Z`;
  const steps = [];
  for (let i = 0; i < 3; i++) {
    steps.push(
      { step_index: i * 3, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: ts(i * 10), content: `go ${i}` },
      { step_index: i * 3 + 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: ts(i * 10 + 4), model: "gemini-4-neon-high", input_tokens: 10, cache_read_tokens: 0, output_tokens: 7, tool_calls: [{ name: "run_command", args: {} }] },
      { step_index: i * 3 + 2, source: "SYSTEM", type: "GENERIC", status: "ERROR", created_at: ts(i * 10 + 6), content: "", error: "failed" },
    );
  }
  const put = (root, n) => { mkdirSync(dirname(agyFile(root, "conv-x")), { recursive: true }); writeFileSync(agyFile(root, "conv-x"), jsonl(steps.slice(0, n))); };
  const figures = (h) => {
    const { scanned, machines, machineNames, ...rest } = buildUsageRows(h.config(), new Date("2026-11-20T00:00:00Z"));
    return { rest, db: query(h, "SELECT api_ms, tool_ms, lines_added, lines_removed FROM sessions") };
  };
  const one = makeRoots();
  put(one.at("b"), 9);
  one.set({ agy: [{ path: "b" }] });
  await one.scan();
  assert.ok(figures(one).db[0].api_ms > 0);

  // The first copies end with the owner's message: the request that answers it is first seen in another file.
  const h = makeRoots();
  h.set({ agy: [{ path: "a" }, { path: "b" }] });
  put(h.first.agy, 4);
  await h.scan();
  put(h.at("a"), 7);
  await h.scan();
  put(h.at("b"), 9);
  await h.scan();
  assert.deepEqual(figures(h), figures(one));
});

test("a subagent keeps its type when another copy lacks the file that names it", async () => {
  const h = makeRoots();
  const work = h.at("work");
  claudeSession(work, 2, 20);
  writeTranscript(work, "alpha", sid(2), [assistant("2026-11-02T01:00:07Z", "m-sub", { output_tokens: 3 }, { rec: { isSidechain: true, uuid: "sub-1" } })], { agent: "s1" });
  cpSync(work, h.at("bare"), { recursive: true });
  writeFileSync(join(work, "alpha", sid(2), "subagents", "agent-s1.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "t1" }));
  for (const order of [["work", "bare"], ["bare", "work"]]) {
    rmSync(h.at("data"), { recursive: true, force: true });
    h.set({ claude: order.map((path) => ({ path })) });
    await h.scan();
    assert.deepEqual(query(h, "SELECT agent_id, type FROM subagents"), [{ agent_id: "s1", type: "Explore" }], order.join());
  }
  writeTranscript(h.at("bare"), "alpha", sid(2), [assistant("2026-11-02T01:00:09Z", "m-sub2", { output_tokens: 3 }, { rec: { isSidechain: true, uuid: "sub-2" } })], { agent: "s1", append: true });
  await h.scan();
  assert.deepEqual(query(h, "SELECT agent_id, type FROM subagents"), [{ agent_id: "s1", type: "Explore" }]);
});

test("a labelled folder that moved keeps its label, and names come from the folders still configured", async () => {
  // Which archive folder sorts first depends on a hash of the path, so try several.
  for (const name of ["m1", "m2", "m3", "m4", "m5", "m6"]) {
    const h = makeRoots();
    agySession(h.at("old"), "conv-x", 50);
    agySummaries(h.at("old"), [["conv-x", "Old title", "/work/slot"]]).close();
    h.set({ agy: [{ path: "old", label: "slot" }] });
    await h.scan();
    renameSync(h.at("old"), h.at(name));
    const db = new DatabaseSync(h.at(name, "conversation_summaries.db"));
    db.exec("UPDATE conversation_summaries SET title = 'New title'");
    db.close();
    h.set({ agy: [{ path: name, label: "slot" }] });
    await h.scan();
    assert.deepEqual((await usage(h, { by: "machine" })).groups[0].rows.map((r) => [r.key, r.o]), [["slot", 50]], name);
    assert.equal(query(h, "SELECT title FROM sessions")[0].title, "New title", name);
    assert.equal(existsSync(h.at("old")), false);
  }
});

test("a session in a labelled and an unlabelled folder takes the label, whichever its archive sorts first", async () => {
  for (const name of ["p1", "p2", "p3", "p4", "p5", "p6"]) {
    const h = makeRoots();
    agySession(h.at("labelled"), "conv-x", 50);
    agySession(h.at(name), "conv-x", 50);
    h.set({ agy: [{ path: "labelled", label: "slot" }, { path: name }] });
    await h.scan();
    assert.deepEqual((await usage(h, { by: "machine" })).groups[0].rows.map((r) => [r.key, r.o]), [["slot", 50]], name);
  }
});
