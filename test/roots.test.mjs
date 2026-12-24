// Extra folders of a provider on this machine: `providers.<name>.roots`, each read like `transcripts`.
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createApi } from "../src/api.mjs";
import { appendChunk } from "../src/archive.mjs";
import { loadConfig } from "../src/config.mjs";
import { buildUsageRows } from "../src/dashboard.mjs";
import { scan, scanReport } from "../src/scan.mjs";
import { collectDataTargets } from "../src/uninstall.mjs";
import { usageCommand } from "../src/usage-command.mjs";
import { assistant, jsonl, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { runLlmtop } from "./fixtures/home.mjs";
import { assertCopyOrderParity, assertRebuildParity } from "./fixtures/parity.mjs";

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
    if (order === "together") {
      // Give the archived copies distinct mtimes in scan order so the rebuild reads them in the same order on coarse-timestamp filesystems.
      const db = new DatabaseSync(h.at("data", "usage.db"), { readOnly: true });
      const owned = db.prepare("SELECT root, path FROM files WHERE source = 'local' AND provider = 'agy' ORDER BY id").all();
      db.close();
      let sec = 1_700_000_000;
      for (const f of owned) {
        const arcDir = f.root ? h.at("data", "archive", "roots", f.root, "agy") : h.at("data", "archive", "agy");
        for (const ext of ["", ".zst"]) {
          const p = join(arcDir, f.path + ext);
          if (existsSync(p)) utimesSync(p, sec, sec);
        }
        sec += 10;
      }
    }
    await assertRebuildParity(h.config(), { label: `copied root (${order})` });
    rmSync(h.at("data", "usage.db"));
    await h.scan();
    assert.deepEqual(total(h), { q: 2, o: 55 }, order);
    assert.deepEqual(query(h, "SELECT id, title, project FROM sessions"), one, order);
  }
});

test("an SDK title does not depend on which copy of a session was read first", async () => {
  const h = makeRoots();
  const slot = h.at("slot");
  const sdk = (m, text) => user(`2026-11-01T01:0${m}:00Z`, text, { turnOrigin: "sdk", uuid: `u-sdk-${m}` });
  const reply = (m) => assistant(`2026-11-01T01:0${m}:30Z`, `m-sdk-${m}`, {}, { rec: { uuid: `a-sdk-${m}` } });
  writeTranscript(h.first.claude, "alpha", sid(1), [sdk(1, "First prompt"), reply(1)]);
  await h.scan();
  // The longer copy now stands for the session; its first prompt was already read from the shorter one.
  writeTranscript(slot, "alpha", sid(1), [sdk(1, "First prompt"), reply(1), sdk(2, "Later prompt"), reply(2)]);
  h.set({ claude: [{ path: slot }] });
  await h.scan();
  const titles = () => query(h, "SELECT id, title, sdk_title FROM sessions ORDER BY id");
  const one = { id: sid(1), title: "First prompt", sdk_title: 1 };
  assert.deepEqual(titles(), [one]);
  // A longer copy without the first prompt stands for session 2, which still takes the prompt the shorter copy holds.
  const later = (m) => [user(`2026-11-02T01:0${m}:00Z`, `Prompt ${m}`, { turnOrigin: "sdk", uuid: `u-two-${m}` }), assistant(`2026-11-02T01:0${m}:30Z`, `m-two-${m}`, {}, { rec: { uuid: `a-two-${m}` } })];
  writeTranscript(h.first.claude, "alpha", sid(2), later(1));
  writeTranscript(slot, "alpha", sid(2), [...later(2), ...later(3)]);
  await h.scan();
  // For session 3 the longer copy is read first, with an earlier record both copies hold.
  const early = { type: "system", subtype: "note", uuid: "u-three-0", timestamp: "2026-11-03T00:59:00Z" };
  const three = (m) => later(m).map((r) => ({ ...r, uuid: `${r.uuid}-3`, timestamp: r.timestamp.replace(/T01:0(\d):00Z/, (_, n) => `T01:01:00${n === "1" ? "" : `.${n}00`}Z`).replace("11-02", "11-03"), message: { ...r.message, ...(r.message.id ? { id: `${r.message.id}-3` } : {}) } }));
  writeTranscript(slot, "alpha", sid(3), [{ ...early }, ...three(2), ...three(3)]);
  await h.scan();
  writeTranscript(h.first.claude, "alpha", sid(3), [{ ...early }, ...three(1)]);
  await h.scan();
  // Session 4's name is only in its shorter copy.
  const four = (m) => later(m).map((r) => ({ ...r, uuid: `${r.uuid}-4`, message: { ...r.message, ...(r.message.id ? { id: `${r.message.id}-4` } : {}) } }));
  writeTranscript(h.first.claude, "alpha", sid(4), [...four(1), { type: "custom-title", customTitle: "Named" }]);
  writeTranscript(slot, "alpha", sid(4), [...four(1), ...four(2)]);
  await h.scan();
  // Session 5 has a name in its shorter copy but no SDK prompt: it is read as before, from its standing copy alone.
  const five = (m) => assistant(`2026-11-05T01:0${m}:30Z`, `m-five-${m}`, {}, { rec: { uuid: `a-five-${m}` } });
  writeTranscript(h.first.claude, "alpha", sid(5), [five(1), { type: "custom-title", customTitle: "Other copy" }]);
  writeTranscript(slot, "alpha", sid(5), [five(1), five(2), five(3)]);
  await h.scan();
  const both = [one, { id: sid(2), title: "Prompt 1", sdk_title: 1 }, { id: sid(3), title: "Prompt 1", sdk_title: 1 }, { id: sid(4), title: "Named", sdk_title: 0 }, { id: sid(5), title: null, sdk_title: 0 }];
  assert.deepEqual(titles(), both);
  // The dashboard's rows carry the mark for a session titled from its prompt only.
  const marks = Object.fromEntries(buildUsageRows(h.config()).sessions.map((s) => [s.id, s.sdk]));
  assert.deepEqual(marks, Object.fromEntries([1, 2, 3, 4, 5].map((n) => [sid(n).slice(0, 8), n < 4])));
  await assertRebuildParity(h.config(), { label: "SDK title parity" });
  rmSync(h.at("data", "usage.db"));
  await h.scan();
  assert.deepEqual(titles(), both);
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

test("a conversation titled differently in two extra roots matches its archive rebuild", async () => {
  const h = makeRoots();
  for (const [name, title] of [["one", "Title one"], ["two", "Title two"]]) {
    agySession(h.at(name), "conv-x", 50);
    agySummaries(h.at(name), [["conv-x", title, "/work/slot"]]).close();
  }
  // The folder configured first names the conversation, so check both orders.
  for (const order of [["one", "two"], ["two", "one"]]) {
    rmSync(h.at("data"), { recursive: true, force: true });
    h.set({ agy: order.map((path) => ({ path })) });
    // The scan reads the copies in the configured order, as the rebuild does when their archives have the same time.
    order.forEach((name, i) => utimesSync(agyFile(h.at(name), "conv-x"), i + 1, i + 1));
    await h.scan();
    assert.equal(query(h, "SELECT title FROM sessions")[0].title, `Title ${order[0]}`, order.join());
    await assertRebuildParity(h.config(), { label: `two titles (${order})` });
  }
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
  await assertRebuildParity(h.config(), { label: "copies of one session" });
});

test("a rewritten session held in two copies matches its archive rebuild despite replay generation", async () => {
  const h = makeRoots();
  const extra = h.at("extra");
  const id = sid(50);
  const rows = [
    assistant("2026-11-05T02:00:00Z", "a", { output_tokens: 20 }),
    assistant("2026-11-05T02:00:01Z", "b", { output_tokens: 30 }),
  ];
  h.set({ claude: [{ path: extra }] });
  writeTranscript(h.first.claude, "one", id, rows);
  writeTranscript(extra, "one", id, rows);
  await h.scan();
  writeTranscript(h.first.claude, "one", id, rows.slice(0, 1));
  await h.scan();
  await assertRebuildParity(h.config(), { label: "rewritten multi-copy replay parity" });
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
  await assertCopyOrderParity({
    makeHome: makeRoots,
    steps: [
      ["work", (g) => {
        claudeSession(g.at("work"), 2, 20);
        writeTranscript(g.at("work"), "alpha", sid(2), [assistant("2026-11-02T01:00:07Z", "m-sub", { output_tokens: 3 }, { rec: { isSidechain: true, uuid: "sub-1" } })], { agent: "s1" });
        writeFileSync(join(g.at("work"), "alpha", sid(2), "subagents", "agent-s1.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "t1" }));
        g.set({ claude: [...(g.config().providers.claude.roots ?? []), { path: "work" }] });
      }],
      ["bare", (g) => {
        claudeSession(g.at("bare"), 2, 20);
        writeTranscript(g.at("bare"), "alpha", sid(2), [assistant("2026-11-02T01:00:07Z", "m-sub", { output_tokens: 3 }, { rec: { isSidechain: true, uuid: "sub-1" } })], { agent: "s1" });
        g.set({ claude: [...(g.config().providers.claude.roots ?? []), { path: "bare" }] });
      }],
    ],
    scan: (g) => g.scan(),
    configOf: (g) => g.config(),
    normalize: (s, g) => {
      if (typeof s !== "string" || !g) return s;
      let out = s;
      for (const r of g.config().providers.claude.roots ?? []) {
        out = out.replaceAll(r.key, `<ROOT:${r.path.split("/").at(-1)}>`);
      }
      return out;
    },
    known: ["copy-order-ownership", "copy-order-root-tie"],
    label: "subagent type copy order",
  });
  writeTranscript(h.at("bare"), "alpha", sid(2), [assistant("2026-11-02T01:00:09Z", "m-sub2", { output_tokens: 3 }, { rec: { isSidechain: true, uuid: "sub-2" } })], { agent: "s1", append: true });
  await h.scan();
  assert.deepEqual(query(h, "SELECT agent_id, type FROM subagents"), [{ agent_id: "s1", type: "Explore" }]);
});

const subTranscript = (root, k, agent) => writeTranscript(root, "alpha", sid(k), [assistant(`2026-11-0${k}T01:00:07Z`, `m-sub-${k}-${agent}`, { output_tokens: 3 }, { rec: { isSidechain: true, uuid: `sub-${k}-${agent}` } })], { agent });
const subMeta = (root, agent, meta) => writeFileSync(join(root, "alpha", sid(2), "subagents", `agent-${agent}.meta.json`), JSON.stringify(meta));

test("the next scan gives a subagent back the type an older rebuild lost, and leaves one no copy describes alone", async () => {
  const h = makeRoots();
  for (const name of ["bare", "work"]) {
    claudeSession(h.at(name), 2, 20);
    subTranscript(h.at(name), 2, "s1");
    subTranscript(h.at(name), 2, "s2");
  }
  // Another session holds the subagent nobody describes: a scan must not move it there and back.
  claudeSession(h.at("work"), 3, 30);
  subTranscript(h.at("work"), 3, "s2");
  subMeta(h.at("work"), "s1", { agentType: "Explore", toolUseId: "t1" });
  h.set({ claude: [{ path: "bare" }, { path: "work" }] });
  await h.scan();
  const subs = () => query(h, "SELECT agent_id, session_id, type, tool_use_id FROM subagents ORDER BY agent_id");
  const whole = [
    { agent_id: "s1", session_id: sid(2), type: "Explore", tool_use_id: "t1" },
    { agent_id: "s2", session_id: sid(2), type: null, tool_use_id: null },
  ];
  assert.deepEqual(subs(), whole);
  for (const lost of ["type = NULL, tool_use_id = NULL", "type = '', tool_use_id = ''", "tool_use_id = NULL"]) {
    const db = new DatabaseSync(h.at("data", "usage.db"));
    db.exec(`UPDATE subagents SET ${lost} WHERE agent_id = 's1'`);
    db.close();
    await h.scan();
    assert.deepEqual(subs(), whole, lost);
  }
  assert.deepEqual((await usage(h, { by: "subagent" })).groups[0].rows.map((r) => r.key).sort(), ["Explore", "unknown"]);
});

test("a subagent's type and tool use are kept when they come from different copies", async () => {
  for (const [bare, work] of [
    [{ agentType: "Explore" }, { agentType: "Explore", toolUseId: "t1" }],
    [{ agentType: "Explore" }, { toolUseId: "t1" }],
    [{ toolUseId: "t1" }, { agentType: "Explore" }],
    [{ agentType: "" }, { agentType: "Explore", toolUseId: "t1" }],
    [{ agentType: "Explore", toolUseId: "t1" }, { agentType: "" }],
  ]) {
    const h = makeRoots();
    for (const [name, meta] of [["bare", bare], ["work", work]]) {
      claudeSession(h.at(name), 2, 20);
      subTranscript(h.at(name), 2, "s1");
      subMeta(h.at(name), "s1", meta);
      h.set({ claude: name === "bare" ? [{ path: "bare" }] : [{ path: "bare" }, { path: "work" }] });
      await h.scan();
    }
    const label = JSON.stringify([bare, work]);
    assert.deepEqual(query(h, "SELECT type, tool_use_id FROM subagents"), [{ type: "Explore", tool_use_id: "t1" }], label);
    await assertRebuildParity(h.config(), { label });
  }
});

test("copies that describe a subagent differently: the one read last counts, then the one changed last", async () => {
  const h = makeRoots();
  const type = () => query(h, "SELECT type FROM subagents")[0].type;
  for (const [name, agentType] of [["bare", "Explore"], ["work", "Plan"]]) {
    claudeSession(h.at(name), 2, 20);
    subTranscript(h.at(name), 2, "s1");
    subMeta(h.at(name), "s1", { agentType });
  }
  h.set({ claude: [{ path: "bare" }, { path: "work" }] });
  await h.scan();
  assert.equal(type(), "Plan");
  await assertRebuildParity(h.config());
  // A meta file that changed replaces the value, and a scan with nothing new keeps it.
  subMeta(h.at("bare"), "s1", { agentType: "Review" });
  for (const step of ["changed", "nothing new"]) {
    await h.scan();
    assert.equal(type(), "Review", step);
  }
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

for (const first of ["primary", "extra"]) {
  test(`rewriting the ${first} root and a second copy preserves figures from the third archive`, async () => {
    const h = makeRoots();
    const id = "conv-x";
    const steps = Array.from({ length: 4 }, (_, i) => [
      { step_index: i * 2, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: `2026-11-05T02:00:0${i * 2}Z`, content: `go ${i}` },
      { step_index: i * 2 + 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: `2026-11-05T02:00:0${i * 2 + 1}Z`, input_tokens: 10, output_tokens: 7, tool_calls: [{ name: "run_command", args: {} }] },
    ]).flat();
    const put = (root, n) => {
      const path = agyFile(root, id);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, jsonl(steps.slice(0, n)));
    };
    const extra = h.at("extra"), third = h.at("third");
    h.set({ agy: [{ path: extra }, { path: third }] });
    put(first === "primary" ? h.first.agy : extra, 8);
    await h.scan();
    put(first === "primary" ? extra : h.first.agy, 8);
    put(third, 8);
    await h.scan();

    put(h.first.agy, 2);
    put(extra, 4);
    rmSync(third, { recursive: true });
    if (first === "extra") h.set({ agy: [{ path: extra }] });
    const update = await h.scan();
    assert.equal(update.generations, 2);
    assert.equal(update.files, 2);
    assert.deepEqual(update.rootErrors.map((e) => e.path), first === "extra" ? [] : [third]);
    const figures = () => ({
      requests: query(h, "SELECT count(*) q, sum(input) i, sum(output) o FROM requests"),
      sessions: query(h, "SELECT cost, api_ms, tool_ms FROM sessions"),
      tools: query(h, "SELECT count(*) n FROM tool_calls"),
      owners: query(h, "SELECT count(*) n FROM owner_messages"),
      files: query(h, `SELECT root, lines, first_ts, cwd, own_first, own_last, api_ms, tool_ms
        FROM files LEFT JOIN file_meta ON files.id = file_meta.file_id ORDER BY root`),
    });
    const incremental = figures();
    rmSync(h.at("data", "usage.db"));
    rmSync(h.first.agy, { recursive: true });
    rmSync(extra, { recursive: true });
    await h.scan();
    const fresh = figures();
    assert.deepEqual(fresh.requests, [{ q: 4, i: 40, o: 28 }]);
    assert.deepEqual(incremental, fresh);
  });
}

for (const mode of ["archive only", "live host", "provider removed and restored"]) {
  test(`an interrupted agy rewrite recovers with ${mode}`, async () => {
    const h = makeRoots();
    const remote = makeRoots();
    const id = "conv-child";
    agySession(h.first.agy, "conv-parent", 10);
    agySession(h.first.agy, id, 20);
    const child = agyFile(h.first.agy, id);
    appendFileSync(child, jsonl([
      { step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-05T02:00:02Z", content: "again" },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-05T02:00:04Z", input_tokens: 10, output_tokens: 30 },
    ]));
    mkdirSync(dirname(agyFile(remote.first.agy, id)), { recursive: true });
    cpSync(child, agyFile(remote.first.agy, id));
    agySummaries(h.first.agy, [[id, "Child", h.dir, "conv-parent", "helper"]]).close();
    await h.scan();
    await remote.scan();
    cpSync(remote.at("data", "archive"), h.at("data", "remotes", "box", "archive"), { recursive: true });
    h.set({}, { machines: { box: { host: "box" } } });
    await h.scan();
    const classification = () => query(h, "SELECT source, kind FROM files WHERE session_id = ? OR agent_id = ? ORDER BY source", id, id);
    assert.deepEqual(classification(), [{ source: "box", kind: "main" }, { source: "local", kind: "sub" }]);
    assert.deepEqual(total(h), { q: 3, o: 60 });

    const shorter = readFileSync(child, "utf8").trimEnd().split("\n").slice(0, 2).map((line) => JSON.parse(line));
    if (mode !== "archive only") shorter[1].output_tokens = 99;
    writeFileSync(child, jsonl(shorter));
    const rotated = h.at("data", "archive", "agy", "brain", id, ".system_generated", "logs", "transcript.g1.jsonl.zst");
    await assert.rejects(scan(h.config(), { onProgress: ({ step }) => {
      if (step === "read" && existsSync(rotated)) throw new Error("scan interrupted after rewrite");
    } }), /scan interrupted after rewrite/);

    if (mode === "provider removed and restored") {
      const config = h.config();
      delete config.providers.agy;
      assert.deepEqual((await scan(config)).machineErrors, []);
    }
    if (mode === "archive only") rmSync(h.first.agy, { recursive: true });
    const recovered = await h.scan();
    assert.equal(recovered.generations + recovered.files, 0);
    assert.deepEqual(recovered.machineErrors, []);
    assert.deepEqual(classification(), [{ source: "box", kind: "main" }, { source: "local", kind: "sub" }]);
    const figures = () => ({
      requests: query(h, "SELECT session_id, agent_id, is_sub, input, output FROM requests ORDER BY message_id"),
      owners: query(h, "SELECT session_id, kind, text FROM owner_messages ORDER BY uuid"),
      sessions: query(h, "SELECT id, cost, api_ms, tool_ms FROM sessions ORDER BY id"),
    });
    const incremental = figures();
    rmSync(h.at("data", "usage.db"));
    await h.scan();
    assert.deepEqual(total(h), { q: 3, o: 60 });
    assert.deepEqual(incremental, figures());
  });
}

for (const growing of ["rewritten copy", "other copy"]) {
  test(`growth of the ${growing} after a rewrite matches a fresh index`, async () => {
    const h = makeRoots();
    const remote = makeRoots();
    const id = "conv-x";
    agySession(h.first.agy, id, 20);
    const live = agyFile(h.first.agy, id);
    const tail = (step_index, output_tokens) => jsonl([
      { step_index, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-05T02:00:04Z", input_tokens: 10, output_tokens },
    ]);
    const short = readFileSync(live, "utf8");
    appendFileSync(live, tail(3, 30));
    await h.scan();
    const other = agyFile(remote.first.agy, id);
    mkdirSync(dirname(other), { recursive: true });
    cpSync(live, other);
    await remote.scan();
    const mirror = h.at("data", "remotes", "box", "archive");
    cpSync(remote.at("data", "archive"), mirror, { recursive: true });
    h.set({}, { machines: { box: { host: "box" } } });
    await h.scan();

    const rewrite = short.trimEnd().split("\n").map((line) => JSON.parse(line));
    if (growing === "other copy") rewrite[1].output_tokens = 99;
    writeFileSync(live, jsonl(rewrite));
    await h.scan();
    assert.deepEqual(total(h), { q: 2, o: 50 });
    if (growing === "rewritten copy") {
      appendFileSync(live, tail(3, 77));
    } else {
      // The mirror has the newer own record. Changing its mtime does
      // not affect which records it owns.
      rmSync(h.first.agy, { recursive: true });
      appendFileSync(other, tail(4, 9));
      await remote.scan();
      cpSync(remote.at("data", "archive"), mirror, { recursive: true });
      const archived = agyFile(join(mirror, "agy"), id) + ".zst";
      const older = new Date("2026-11-01T00:00:00Z");
      utimesSync(archived, older, older);
    }
    await h.scan();
    const incremental = total(h);
    rmSync(h.at("data", "usage.db"));
    await h.scan();
    const fresh = total(h);
    assert.deepEqual(fresh, growing === "rewritten copy" ? { q: 2, o: 97 } : { q: 3, o: 59 });
    assert.deepEqual(incremental, fresh);
  });
}

test("an unreadable replay archive leaves its repair pending and other sessions advance", async () => {
  const h = makeRoots();
  const extra = h.at("extra");
  const id = sid(98);
  const rows = [
    assistant("2026-11-05T02:00:00Z", "a", { output_tokens: 20 }),
    assistant("2026-11-05T02:00:01Z", "b", { output_tokens: 30 }),
  ];
  h.set({ claude: [{ path: extra }] });
  writeTranscript(h.first.claude, "one", id, rows);
  await h.scan();
  writeTranscript(extra, "two", id, rows);
  await h.scan();

  const [key] = readdirSync(h.at("data", "archive", "roots"));
  const archived = h.at("data", "archive", "roots", key, "claude", "two", `${id}.jsonl.zst`);
  const saved = readFileSync(archived);
  // Leave the cursor size intact so only replay needs to decode this archive.
  writeFileSync(archived, Buffer.alloc(saved.length));
  rmSync(extra, { recursive: true });
  h.set();
  writeTranscript(h.first.claude, "one", id, rows.slice(0, 1));
  const blocked = await h.scan();
  assert.equal(blocked.rootErrors.length, 1);
  assert.match(blocked.rootErrors[0].error, /zstd|frame|Unknown/i);

  writeTranscript(h.first.claude, "one", sid(99), [
    assistant("2026-11-05T02:00:02Z", "c", { output_tokens: 7 }),
  ]);
  assert.equal((await h.scan()).rootErrors.length, 1);
  assert.deepEqual(total(h), { q: 2, o: 27 });

  writeFileSync(archived, saved);
  assert.deepEqual((await h.scan()).rootErrors, []);
  assert.deepEqual(total(h), { q: 3, o: 57 });
});

const growthCases = [
  ["agy", "legacy mirror", "before", "primary", true, 1],
  ["agy", "legacy mirror", "after", "primary", false, 1],
  ["agy", "published mirror", "after", "peer", true, 2],
  ["codex", "extra root", "after", "primary", false, 2],
  ["claude", "extra root", "after", "peer", true, 1],
  ["codex", "published mirror", "before", "peer", true, 1],
  ["claude", "extra root", "before", "primary", true, 1],
];

for (const [provider, location, arrival, growing, rebuild, rewrites, archiveOnly] of growthCases.flatMap((row) => [[...row, false], [...row, true]])) {
  test(`${provider} growth of ${growing} after ${rewrites} rewrite(s), ${location} added ${arrival}${rebuild ? ", with rebuilds" : ""}${archiveOnly ? ", archive only" : ""}`, async () => {
    const h = makeRoots(), remote = makeRoots();
    const id = sid(96);
    const at = "2026-11-05T02:00:00Z";
    const relative = {
      agy: agyFile("", id),
      codex: `rollout-${id}.jsonl`,
      claude: join("one", `${id}.jsonl`),
    }[provider];
    const head = {
      agy: [{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at, content: "task" }],
      codex: [{ type: "session_meta", timestamp: at, payload: { id } }],
      claude: [user(at, "task", { sessionId: id })],
    }[provider];
    const request = (n, output, ts = at) => ({
      agy: { step_index: n, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: ts, input_tokens: 10, output_tokens: output },
      codex: { type: "token_usage_record", timestamp: ts, payload: { response_id: `record-${n}`, usage: { input_tokens: 10, output_tokens: output } } },
      claude: assistant(ts, `record-${n}`, { input_tokens: 10, output_tokens: output }, { rec: { sessionId: id, uuid: `record-${n}` } }),
    })[provider];
    const old = [...head, request(1, 20), request(2, 30)];
    const short = old.slice(0, -1);
    const mirror = location !== "extra root";
    const peerRoot = mirror ? remote.first[provider] : h.at("extra");
    const primary = join(h.first[provider], relative), peer = join(peerRoot, relative);
    const put = (path, rows) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, jsonl(rows));
    };
    const figures = (home) => query(home, `SELECT files.source, files.root, requests.line, input, output
      FROM requests JOIN files ON files.id = requests.file_id ORDER BY message_id`);
    const verify = async (config = h.config()) => {
      const current = figures(h);
      for (const archive of [false, true]) {
        const fresh = h.config();
        fresh.database = h.at("data", "fresh.db");
        if (archive) {
          fresh.providers[provider].transcripts = h.at("absent");
          for (const root of fresh.providers[provider].roots ?? []) root.path = null;
        }
        await scan(fresh);
        const snapshot = figures({ at: () => fresh.database });
        if (rewritten) assert.deepEqual(current, snapshot);
        else assert.deepEqual(current.map((r) => r.output), snapshot.map((r) => r.output));
        rmSync(fresh.database);
      }
      if (rebuild) {
        rmSync(config.database);
        await scan(config);
      }
    };
    let rewritten = false;
    const advance = async () => {
      await h.scan();
      await verify();
    };
    // For peer growth, the primary holds the old tail and the peer is the one
    // that rewrites. A machine's own rotate() supplies the mirror generation.
    const writer = growing === "primary" ? primary : peer;
    const other = writer === primary ? peer : primary;
    const parent = h.at("data", "remotes", "box");
    const name = location === "published mirror" ? "mirror-123456" : "archive";
    const publish = async () => {
      if (!mirror) return;
      await remote.scan();
      cpSync(remote.at("data", "archive"), join(parent, name), { recursive: true });
      if (location === "published mirror") writeFileSync(join(parent, "archive.current"), name + "\n");
    };
    const configurePeer = async () => {
      if (mirror) {
        await publish();
        h.set({}, { machines: { box: { host: "box" } } });
      } else {
        h.set({ [provider]: [{ path: peerRoot }] });
      }
      await advance();
    };
    put(writer, old);
    if (arrival === "before") put(other, old);
    if (writer === peer || arrival === "before") await configurePeer();
    else await advance();
    if (rewrites === 2) {
      put(writer, [...short, request(2, 31), request(3, 5)]);
      if (writer === peer) await publish();
      rewritten = true;
      await advance();
    }
    put(writer, short);
    if (writer === peer) await publish();
    rewritten = true;
    await advance();
    if (arrival === "after") {
      put(other, old);
      await configurePeer();
    }

    const config = h.config();
    const root = config.providers[provider].roots?.[0];
    const peerArchive = mirror ? join(parent, name) : h.at("data", "archive", "roots", root.key);
    const writerArchive = join(writer === peer ? peerArchive : config.archive, provider, relative + ".zst");
    // This timestamp sorts earlier as text and is later as an instant.
    const newer = provider === "codex" && !mirror;
    const growth = jsonl([request(2, 77, newer ? "2026-11-05T01:02:00-01:00" : at)]);
    appendFileSync(writer, growth);
    if (archiveOnly) {
      config.providers[provider].transcripts = h.at("absent");
      if (root) root.path = null;
      appendChunk(writerArchive, Buffer.from(growth));
    } else if (writer === peer) await publish();
    // Set the mtime tiebreaker when both copies are live or both are archived.
    const older = new Date("2026-11-01T00:00:00Z");
    if (archiveOnly) utimesSync(writerArchive, older, older);
    if (!mirror && !archiveOnly) utimesSync(writer, older, older);
    await scan(config);
    const winner = newer || (mirror ? writer === primary : writer === peer);
    assert.deepEqual(figures(h).map((r) => r.output), [20, winner ? 77 : 30]);
    await verify(config);
  });
}

for (const scenario of ["host disappears", "mirror is temporarily unreadable", "mirror gains only a kept generation"]) {
  test(`rewritten agy ownership stays consistent when the ${scenario}`, async () => {
    const h = makeRoots(), remote = makeRoots();
    const id = "conv-x";
    const live = agyFile(h.first.agy, id), other = agyFile(remote.first.agy, id);
    const row = (step_index, output_tokens, second = step_index) => jsonl([
      { step_index, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: `2026-11-05T02:00:0${second}Z`, input_tokens: 10, output_tokens },
    ]);
    agySession(h.first.agy, id, 20);
    const head = readFileSync(live, "utf8");
    appendFileSync(live, row(2, 30));
    mkdirSync(dirname(other), { recursive: true });
    if (scenario === "mirror gains only a kept generation") writeFileSync(other, head + row(2, 77, 3));
    else cpSync(live, other);
    await remote.scan();
    const mirror = h.at("data", "remotes", "box", "archive");
    const publish = () => cpSync(remote.at("data", "archive"), mirror, { recursive: true });
    publish();
    h.set({}, { machines: { box: { host: "box" } } });
    await h.scan();

    if (scenario === "host disappears") {
      writeFileSync(live, head);
      await h.scan();
      appendFileSync(live, row(2, 77));
      await h.scan();
      const grown = readFileSync(live);
      const state = () => query(h, "SELECT live FROM files WHERE source = 'local'")[0].live;
      const check = async (expectedLive) => {
        assert.equal((await h.scan()).records, 0);
        assert.equal(state(), expectedLive);
        assert.deepEqual(total(h), { q: 2, o: 97 });
      };
      rmSync(live);
      await check(0);
      writeFileSync(live, grown);
      await check(1);
      const time = new Date(0);
      utimesSync(live, time, time);
      await check(1);
      utimesSync(join(mirror, "agy", agyFile("", id)) + ".zst", time, time);
      await check(1);
    } else if (scenario === "mirror gains only a kept generation") {
      assert.deepEqual(total(h), { q: 2, o: 50 });
      const archived = agyFile(join(mirror, "agy"), id) + ".zst";
      const unchanged = statSync(archived);
      writeFileSync(other, "");
      assert.equal((await remote.scan()).generations, 1);
      publish();
      assert.equal(statSync(archived).ino, unchanged.ino);
      assert.equal(statSync(archived).mtimeMs, unchanged.mtimeMs);
      assert.ok(existsSync(archived.replace(/\.jsonl\.zst$/, ".g1.jsonl.zst")));
      assert.equal((await h.scan()).records, 0);
    } else {
      writeFileSync(other, head + row(2, 77) + row(3, 5));
      await remote.scan();
      publish();
      await h.scan();
      const version = join(mirror, "VERSION");
      writeFileSync(version, "99\n");
      appendFileSync(live, row(3, 40));
      assert.equal((await h.scan()).machineErrors.length, 1);
      publish();
      assert.deepEqual((await h.scan()).machineErrors, []);
    }
    const incremental = total(h);
    rmSync(h.at("data", "usage.db"));
    await h.scan();
    assert.deepEqual(incremental, total(h));
    rmSync(h.at("data", "usage.db"));
    const archiveOnly = h.config();
    archiveOnly.providers.agy.transcripts = h.at("absent");
    await scan(archiveOnly);
    assert.deepEqual(incremental, total(h));
    assert.deepEqual(incremental, scenario === "mirror is temporarily unreadable" ? { q: 3, o: 90 } : { q: 2, o: 97 });

    if (scenario !== "host disappears") return;
    writeFileSync(live, "");
    await h.scan();
    assert.deepEqual(total(h), { q: 2, o: 50 });
    rmSync(h.at("data", "usage.db"));
    await h.scan();
    assert.deepEqual(total(h), { q: 2, o: 50 });
  });
}

for (const [name, mirror, remainder, unavailable] of [
  ["an empty first root", false, "", false],
  ["an unfinished line in the first root", false, "{", false],
  ["an empty host copy beside a mirror", true, "", false],
  ["an empty host copy while its mirror is unreadable", true, "", true],
]) {
  test(`a first rewrite to ${name} recovers the other copy's requests`, async () => {
    const h = makeRoots();
    const id = sid(100);
    const rows = [
      assistant("2026-11-05T02:00:00Z", "first", { output_tokens: 20 }),
      assistant("2026-11-05T02:00:01Z", "second", { output_tokens: 30 }),
    ];
    const local = writeTranscript(h.first.claude, "one", id, rows);
    await h.scan();
    const version = h.at("data", "remotes", "box", "archive", "VERSION");
    if (mirror) {
      const remote = makeRoots();
      writeTranscript(remote.first.claude, "two", id, rows);
      await remote.scan();
      cpSync(remote.at("data", "archive"), dirname(version), { recursive: true });
      h.set({}, { machines: { box: { host: "box" } } });
    } else {
      writeTranscript(h.at("extra"), "two", id, rows);
      h.set({ claude: [{ path: "extra" }] });
    }
    await h.scan();
    assert.deepEqual(total(h), { q: 2, o: 50 });
    assert.deepEqual(query(h, "SELECT DISTINCT path FROM requests JOIN files ON files.id = file_id"),
      [{ path: join("one", `${id}.jsonl`) }]);

    const savedVersion = unavailable ? readFileSync(version) : null;
    if (unavailable) writeFileSync(version, "99\n");
    writeFileSync(local, remainder);
    const rewrite = await h.scan();
    assert.equal(rewrite.generations, 1);
    assert.equal(rewrite.files, 0);
    if (unavailable) {
      assert.deepEqual(rewrite.machineErrors.map((e) => e.machine), ["box"]);
      rmSync(local);
      writeFileSync(version, savedVersion);
    } else assert.deepEqual(total(h), { q: 2, o: 50 });
    const recovered = await h.scan();
    assert.deepEqual(recovered.machineErrors, []);
    assert.equal(recovered.records + recovered.generations + recovered.files, 0);
    const incremental = total(h);
    rmSync(h.at("data", "usage.db"));
    await h.scan();
    const fresh = total(h);
    assert.deepEqual(fresh, { q: 2, o: 50 });
    assert.deepEqual(incremental, fresh);
  });
}
