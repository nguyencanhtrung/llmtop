import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assistant, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";
import { loadConfig } from "../src/config.mjs";
import { scan } from "../src/scan.mjs";
import { ARCHIVE_VERSION } from "../src/archive.mjs";

const counts = (home) => {
  const db = new DatabaseSync(join(home.data, "usage.db"));
  return Object.fromEntries(["files", "records", "requests", "owner_messages", "tool_calls", "sessions"].map((t) => [t, db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n]));
};

test("scan creates the archive and database, and a second scan adds nothing", () => {
  const home = makeHome();
  writeTranscript(home.transcripts, "slug", sid(50), [user("2026-11-01T01:00:00Z", "hi"), assistant("2026-11-01T01:00:01Z", "m50", {})]);
  writeTranscript(home.transcripts, "slug", sid(51), [user("2026-11-01T02:00:00Z", "ho")]);
  const first = home.run("scan");
  assert.equal(first.code, 0);
  assert.match(first.stdout, /^added 2 transcript files, \d+ bytes, 2 sessions, 3 records/);
  const before = counts(home);
  assert.equal(home.run("scan").stdout, "nothing new\n");
  assert.deepEqual(counts(home), before);
});

test("a deleted transcript still resolves with show and keeps its session", () => {
  const home = makeHome();
  const s = sid(52);
  writeTranscript(home.transcripts, "slug", s, [user("2026-11-01T01:00:00Z", "keep me"), assistant("2026-11-01T01:00:01Z", "m52", {})]);
  home.run("scan");
  rmSync(join(home.transcripts, "slug"), { recursive: true });
  assert.equal(home.run("scan").code, 0);
  assert.equal(JSON.parse(home.run("show", `${s.slice(0, 8)}:1`).stdout).message.content, "keep me");
  assert.equal(counts(home).sessions, 1);
  // A rebuilt database recovers the deleted session from the archive alone.
  rmSync(join(home.data, "usage.db"));
  home.run("scan");
  assert.equal(counts(home).sessions, 1);
  assert.equal(counts(home).requests, 1);
});

test("scan reads the host folder without writing to it", () => {
  const home = makeHome();
  writeTranscript(home.transcripts, "slug", sid(53), [user("2026-11-01T01:00:00Z", "ro")]);
  const tree = (dir) => readdirSync(dir, { recursive: true }).map((p) => `${p}:${statSync(join(dir, p)).mtimeMs}`).sort();
  const host = join(home.dir, "home");
  const before = tree(host);
  const walk = (dir, mode) => {
    for (const p of readdirSync(dir, { recursive: true })) chmodSync(join(dir, p), statSync(join(dir, p)).isDirectory() ? mode | 0o111 : mode);
    chmodSync(dir, mode | 0o111);
  };
  walk(host, 0o444);
  try {
    const r = home.run("scan");
    assert.equal(r.code, 0, r.stderr);
  } finally {
    walk(host, 0o644);
  }
  assert.deepEqual(tree(host), before);
});

test("show reports a bad reference", () => {
  const home = makeHome();
  writeTranscript(home.transcripts, "slug", sid(54), [user("2026-11-01T01:00:00Z", "x")]);
  home.run("scan");
  assert.match(home.run("show", "00000054:9").stderr, /has no line 9/);
  assert.match(home.run("show", "ffff:1").stderr, /no archived transcript/);
  assert.notEqual(home.run("show", "nonsense").code, 0);
});

test("the archive sits under archive/<provider>/ and sessions and files carry the provider", () => {
  const home = makeHome();
  const s = sid(55);
  writeTranscript(home.transcripts, "slug", s, [user("2026-11-01T01:00:00Z", "p"), assistant("2026-11-01T01:00:01Z", "m55", {})]);
  assert.equal(home.run("scan").code, 0);
  assert.deepEqual(readdirSync(join(home.data, "archive")).sort(), ["VERSION", "claude"]);
  assert.ok(statSync(join(home.data, "archive", "claude", "slug", `${s}.jsonl.zst`)).isFile());
  const db = new DatabaseSync(join(home.data, "usage.db"));
  assert.deepEqual(db.prepare("SELECT DISTINCT provider FROM files").all().map((r) => r.provider), ["claude"]);
  assert.deepEqual(db.prepare("SELECT DISTINCT provider FROM sessions").all().map((r) => r.provider), ["claude"]);
  db.close();
  assert.equal(JSON.parse(home.run("show", `${s.slice(0, 8)}:1`).stdout).message.content, "p");
});

test("the first scan writes archive/VERSION, and an archive without one gets it", () => {
  const home = makeHome();
  writeTranscript(home.transcripts, "slug", sid(56), [user("2026-11-01T01:00:00Z", "p")]);
  assert.equal(home.run("scan").code, 0);
  const version = join(home.data, "archive", "VERSION");
  assert.equal(readFileSync(version, "utf8"), "3\n");
  assert.equal(ARCHIVE_VERSION, 3);
  // Missing, empty (a crash mid-write) and older versions are all marked as the current format.
  for (const before of [null, "", " \n", "0\n", "1\n", "2\n"]) {
    if (before === null) rmSync(version);
    else writeFileSync(version, before);
    assert.equal(home.run("scan").code, 0);
    assert.equal(readFileSync(version, "utf8"), "3\n");
    assert.deepEqual(readdirSync(join(home.data, "archive")).sort(), ["VERSION", "claude"]);
  }
  assert.equal(counts(home).sessions, 1);
});

test("an archive from a newer llmtop or with an unreadable VERSION fails scan and is left untouched", () => {
  const home = makeHome();
  const s = sid(57);
  writeTranscript(home.transcripts, "slug", s, [user("2026-11-01T01:00:00Z", "p")]);
  assert.equal(home.run("scan").code, 0);
  writeTranscript(home.transcripts, "slug", s, [user("2026-11-01T01:00:00Z", "p"), assistant("2026-11-01T01:00:01Z", "m57", {})]);
  const archived = join(home.data, "archive", "claude", "slug", `${s}.jsonl.zst`);
  const size = statSync(archived).size;
  const dbBefore = statSync(join(home.data, "usage.db")).mtimeMs;
  for (const [text, pattern] of [["4\n", /VERSION: the archive was written by a newer llmtop \(format 4.*update llmtop/], ["two\n", /does not hold an archive format version/]]) {
    writeFileSync(join(home.data, "archive", "VERSION"), text);
    const r = home.run("scan");
    assert.equal(r.code, 1);
    assert.match(r.stderr, pattern);
    assert.equal(readFileSync(join(home.data, "archive", "VERSION"), "utf8"), text);
    assert.equal(statSync(archived).size, size);
    assert.equal(statSync(join(home.data, "usage.db")).mtimeMs, dbBefore);
  }
});

test("a fresh data folder with a newer archive creates no usage database", () => {
  const home = makeHome();
  mkdirSync(join(home.data, "archive"), { recursive: true });
  writeFileSync(join(home.data, "archive", "VERSION"), "9\n");
  writeTranscript(home.transcripts, "slug", sid(58), [user("2026-11-01T01:00:00Z", "p")]);
  assert.equal(home.run("scan").code, 1);
  assert.equal(existsSync(join(home.data, "usage.db")), false);
  assert.deepEqual(readdirSync(join(home.data, "archive")), ["VERSION"]);
});

// A session's project is named by its first cwd, read again on every scan.
function projectsOf(home) {
  const db = new DatabaseSync(join(home.data, "usage.db"));
  const rows = Object.fromEntries(db.prepare("SELECT id, project FROM sessions").all().map((r) => [r.id, r.project]));
  db.close();
  return rows;
}

test("the project is the nearest .git at or above the cwd, else the cwd's own name, and survives the folder's deletion", () => {
  const home = makeHome();
  const work = join(home.dir, "work");
  mkdirSync(join(work, "outer", ".git"), { recursive: true });
  mkdirSync(join(work, "outer", "inner", ".git"), { recursive: true });
  mkdirSync(join(work, "outer", "inner", "src"), { recursive: true });
  mkdirSync(join(work, "outer", "docs"), { recursive: true });
  mkdirSync(join(work, "loose", "sub"), { recursive: true });
  mkdirSync(join(work, "temp"), { recursive: true });
  const at = (k, cwd) => writeTranscript(home.transcripts, "slug", sid(k), [user("2026-11-01T01:00:00Z", "go", { cwd })]);
  at(1, join(work, "outer", "inner", "src"));
  at(2, join(work, "outer", "docs"));
  at(3, join(work, "outer"));
  at(4, join(work, "loose", "sub"));
  at(5, join(work, "temp"));
  home.run("scan");
  assert.deepEqual(projectsOf(home), { [sid(1)]: "inner", [sid(2)]: "outer", [sid(3)]: "outer", [sid(4)]: "sub", [sid(5)]: "temp" });
  rmSync(join(work, "temp"), { recursive: true });
  rmSync(join(work, "outer", "inner"), { recursive: true });
  home.run("scan");
  assert.equal(projectsOf(home)[sid(5)], "temp");
  assert.equal(projectsOf(home)[sid(1)], "inner");
});

test("a database rebuilt after the transcripts and the repo are gone keeps each session's project", () => {
  const home = makeHome();
  const work = join(home.dir, "work");
  mkdirSync(join(work, "billing", ".git"), { recursive: true });
  mkdirSync(join(work, "billing", "lib"), { recursive: true });
  writeTranscript(home.transcripts, "slug", sid(80), [user("2026-11-01T01:00:00Z", "go", { cwd: join(work, "billing", "lib") })]);
  home.run("scan");
  assert.equal(projectsOf(home)[sid(80)], "billing");
  rmSync(home.transcripts, { recursive: true });
  mkdirSync(home.transcripts);
  rmSync(join(work, "billing"), { recursive: true });
  for (const f of ["usage.db", "usage.db-wal", "usage.db-shm"]) rmSync(join(home.data, f), { force: true });
  home.run("scan");
  assert.equal(projectsOf(home)[sid(80)], "billing");
});

test("a scan reports its progress over the transcripts and why it runs", async () => {
  const home = makeHome();
  for (const k of [70, 71]) writeTranscript(home.transcripts, "slug", sid(k), [user("2026-11-01T01:00:00Z", "start"), assistant("2026-11-01T01:00:01Z", `m${k}`, {})]);
  const config = loadConfig(home.config);
  const run = async () => {
    const seen = [];
    await scan(config, { onProgress: (p) => seen.push(p) });
    return seen;
  };
  const first = await run();
  assert.deepEqual(first.map((p) => [p.reason, p.step, p.done, p.total]), [
    ["first", "find", 0, 2], ["first", "read", 0, 2], ["first", "read", 0, 2], ["first", "read", 1, 2], ["first", "read", 1, 2], ["first", "finish", 2, 2],
  ]);
  // The bytes read only grow, and end at the size of the transcripts.
  const read = first.filter((p) => p.step !== "find");
  const size = readdirSync(join(home.transcripts, "slug")).reduce((n, f) => n + statSync(join(home.transcripts, "slug", f)).size, 0);
  assert.ok(read.every((p, k) => p.totalBytes === size && (k === 0 || p.bytes >= read[k - 1].bytes)));
  assert.equal(read.at(-1).bytes, size);
  // Nothing new to read weighs nothing.
  const again = await run();
  assert.deepEqual([again[0].reason, again.at(-1).totalBytes], ["update", 0]);
  // A database left by an older schema is emptied and read again from the archive.
  const db = new DatabaseSync(config.database);
  db.exec("UPDATE meta SET value = '0' WHERE key = 'schema'; PRAGMA user_version = 0");
  db.close();
  const rebuilt = (await run()).at(-1);
  assert.deepEqual([rebuilt.reason, rebuilt.step, rebuilt.done, rebuilt.total], ["rebuild", "finish", 2, 2]);
  assert.ok(rebuilt.totalBytes > 0);
});

test("a session started in a steering repo resolves to the child repo it edits, while edits in steering stay steering", () => {
  const home = makeHome();
  const steering = join(home.dir, "steering");
  const subapp = join(steering, "subapp");
  mkdirSync(join(steering, ".git"), { recursive: true });
  mkdirSync(join(subapp, ".git"), { recursive: true });
  mkdirSync(join(subapp, "src"), { recursive: true });

  const editCall = (id, filePath) => ({
    type: "assistant",
    uuid: id,
    sessionId: null,
    timestamp: "2026-11-01T01:00:05Z",
    message: {
      id,
      model: "claude-sonnet-5-5",
      usage: { input_tokens: 10, output_tokens: 5 },
      content: [{ type: "tool_use", id: `tu-${id}`, name: "Edit", input: { file_path: filePath } }],
    },
  });

  const s1 = sid(80);
  const s2 = sid(81);
  writeTranscript(home.transcripts, "slug", s1, [
    user("2026-11-01T01:00:00Z", "edit subapp", { cwd: steering }),
    { ...editCall("e1", join(subapp, "src", "main.ts")), sessionId: s1 },
  ]);
  writeTranscript(home.transcripts, "slug", s2, [
    user("2026-11-01T01:00:00Z", "edit steering notes", { cwd: steering }),
    { ...editCall("e2", join(steering, "README.md")), sessionId: s2 },
  ]);

  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s1], "subapp");
  assert.equal(projectsOf(home)[s2], "steering");
});

test("auto-discovered repo names recover deleted/moved child targets and review-note sessions without climbing ancestors", () => {
  const home = makeHome();
  const root = join(home.dir, "umbrella");
  const steering = join(root, "steering");
  const targetRepo = join(home.dir, "live", "targetapp");
  const deletedWorktree = join(root, "targetapp.feat-branch");
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(steering, ".git"), { recursive: true });
  mkdirSync(join(steering, "docs"), { recursive: true });
  mkdirSync(join(targetRepo, ".git"), { recursive: true });

  const bash = (id, command) => ({
    type: "assistant",
    uuid: id,
    sessionId: null,
    timestamp: "2026-11-01T01:00:05Z",
    message: {
      id,
      model: "claude-sonnet-5-5",
      usage: { input_tokens: 10, output_tokens: 5 },
      content: [{ type: "tool_use", id: `tu-${id}`, name: "Bash", input: { command } }],
    },
  });
  const edit = (id, filePath) => ({
    type: "assistant",
    uuid: id,
    sessionId: null,
    timestamp: "2026-11-01T01:00:04Z",
    message: {
      id,
      model: "claude-sonnet-5-5",
      usage: { input_tokens: 10, output_tokens: 5 },
      content: [{ type: "tool_use", id: `tu-${id}`, name: "Edit", input: { file_path: filePath } }],
    },
  });

  const sLive = sid(85);
  const sGone = sid(86);
  const sWt = sid(87);
  // Seed targetapp as a known real repo in the DB.
  writeTranscript(home.transcripts, "slug", sLive, [user("2026-11-01T01:00:00Z", "work", { cwd: targetRepo })]);
  // Review session launched in steering: edits 1 review note in steering/docs, runs 6 bash commands in deleted steering/code/targetapp.
  const cmds = Array.from({ length: 6 }, (_, i) => ({ ...bash(`b${i}`, `cd ${join(steering, "code", "targetapp")} && git status`), sessionId: sGone }));
  writeTranscript(home.transcripts, "slug", sGone, [
    user("2026-11-01T01:00:00Z", "review targetapp", { cwd: steering }),
    { ...edit("n1", join(steering, "docs", "review.md")), sessionId: sGone },
    ...cmds,
  ]);
  // Deleted worktree cwd named <repo>.<branch>.
  writeTranscript(home.transcripts, "slug", sWt, [user("2026-11-01T01:00:00Z", "wt", { cwd: deletedWorktree })]);

  assert.equal(home.run("scan").code, 0);
  const p = projectsOf(home);
  assert.equal(p[sLive], "targetapp");
  assert.equal(p[sGone], "targetapp");
  assert.equal(p[sWt], "targetapp");
});


for (const removeHub of [false, true]) test(`saved hub target survives deletion and full derive but continued valid target work can reassign (missing hub: ${removeHub})`, () => {
  const home = makeHome();
  const hub = join(home.dir, "hubapp");
  const target = join(hub, "targetapp");
  const next = join(home.dir, "nextapp");
  for (const dir of [hub, target, next]) mkdirSync(join(dir, ".git"), { recursive: true });
  const s = sid(96);
  const edit = (id, path) => assistant("2026-11-01T01:00:05Z", id, { input_tokens: 10, output_tokens: 5 }, {
    content: [{ type: "tool_use", id: `tu-${id}`, name: "Edit", input: { file_path: path } }],
  });
  const records = [user("2026-11-01T01:00:00Z", "work", { cwd: hub }), edit("target-edit", join(target, "main.ts"))];
  writeTranscript(home.transcripts, "slug", s, records);
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s], "targetapp");
  const original = counts(home);
  rmSync(target, { recursive: true });
  // Another discovered repository forces all sessions through project resolution.
  writeTranscript(home.transcripts, "slug", sid(97), [user("2026-11-01T02:00:00Z", "other", { cwd: next })]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s], "targetapp");
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s], "targetapp");
  if (removeHub) rmSync(hub, { recursive: true });
  // A tie with unavailable historical work is insufficient; sustained work wins.
  writeTranscript(home.transcripts, "slug", s, [edit("next-edit", join(next, "main.ts"))], { append: true });
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s], "targetapp");
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s], "targetapp");
  writeTranscript(home.transcripts, "slug", s, [edit("next-edit-2", join(next, "main.ts"))], { append: true });
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s], "nextapp");
  assert.equal(counts(home).requests, original.requests + 2);
  const incremental = projectsOf(home);
  const totals = counts(home);
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.deepEqual(projectsOf(home), incremental);
  assert.deepEqual(counts(home), totals);
});

test("deleting launch checkout cannot promote two pre-existing sibling reads", () => {
  const home = makeHome();
  const hub = join(home.dir, "hubapp"), other = join(home.dir, "otherapp"), discovered = join(home.dir, "discoveredapp");
  for (const dir of [hub, other, discovered]) mkdirSync(join(dir, ".git"), { recursive: true });
  const session = sid(122);
  const read = (id) => assistant("2026-11-01T01:00:05Z", id, {}, {
    rec: { cwd: hub }, content: [{ type: "tool_use", id: `tu-${id}`, name: "Read", input: { file_path: join(other, "main.ts") } }],
  });
  writeTranscript(home.transcripts, "slug", session, [user("2026-11-01T01:00:00Z", "work", { cwd: hub }), read("first"), read("second")]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "hubapp");
  rmSync(hub, { recursive: true });
  writeTranscript(home.transcripts, "slug", sid(123), [user("2026-11-01T02:00:00Z", "discover", { cwd: discovered })]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "hubapp");
  const before = counts(home);
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "hubapp");
  assert.deepEqual(counts(home), before);
  writeTranscript(home.transcripts, "slug", session, [read("third")], { append: true });
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "otherapp", "fresh activity reaches the original three-read threshold");
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "otherapp");
});

// Deleting evidence alone must not turn a selected target into surviving activity.
for (const [targetEdits, targetReads, hubEdits, hubReads, otherReads] of [
  [0, 20, 1, 0, 0], [3, 20, 4, 0, 0], [1, 0, 0, 0, 100],
  [2, 8, 1, 3, 0], [0, 8, 0, 3, 0], [4, 2, 2, 5, 7],
]) test(`deletion preserves mixed activity target (${[targetEdits, targetReads, hubEdits, hubReads, otherReads]})`, () => {
  const home = makeHome();
  const hub = join(home.dir, "hubapp"), target = join(home.dir, "targetapp");
  const other = join(home.dir, "otherapp"), discovered = join(home.dir, "discoveredapp");
  for (const dir of [hub, target, other, discovered]) mkdirSync(join(dir, ".git"), { recursive: true });
  const session = sid(120);
  let serial = 0;
  const activity = (dir, edits, reads) => Array.from({ length: edits + reads }, (_, i) => {
    const id = `mixed-${serial++}`;
    return assistant("2026-11-01T01:00:05Z", id, { input_tokens: 10, output_tokens: 5 }, {
      rec: { cwd: hub }, content: [{ type: "tool_use", id: `tu-${id}`, name: i < edits ? "Edit" : "Read", input: { file_path: join(dir, "main.ts") } }],
    });
  });
  writeTranscript(home.transcripts, "slug", session, [user("2026-11-01T01:00:00Z", "work", { cwd: hub }),
    ...activity(target, targetEdits, targetReads), ...activity(hub, hubEdits, hubReads), ...activity(other, 0, otherReads)]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "targetapp", "complete evidence selects the target first");
  rmSync(target, { recursive: true });
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "targetapp");
  writeTranscript(home.transcripts, "slug", sid(121), [user("2026-11-01T02:00:00Z", "discover", { cwd: discovered })]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "targetapp", "another session forces full derive without new target-session work");
  const before = counts(home);
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "targetapp");
  assert.deepEqual(counts(home), before);
  writeTranscript(home.transcripts, "slug", session, activity(hub, 40, 0), { append: true });
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "hubapp", "sufficient real new work can still replace the saved target");
  const continued = counts(home);
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "hubapp");
  assert.deepEqual(counts(home), continued);
});

for (const historical of ["none", "hub writes", "hub reads", "other writes", "continued reads"]) test(`saved target requires sufficient cumulative activity after deletion (${historical})`, () => {
  const home = makeHome();
  const hub = join(home.dir, "hubapp"), target = join(hub, "targetapp"), other = join(home.dir, "otherapp");
  for (const dir of [hub, target, other]) mkdirSync(join(dir, ".git"), { recursive: true });
  const s = sid(98);
  const tool = (id, path, name = "Edit") => assistant("2026-11-01T01:00:05Z", id, { input_tokens: 10, output_tokens: 5 }, {
    content: [{ type: "tool_use", id: `tu-${id}`, name, input: { file_path: path } }],
  });
  const old = ["none", "continued reads"].includes(historical) ? [] : [tool("old", join(historical === "other writes" ? other : hub, "main.ts"), historical === "hub reads" ? "Read" : "Edit")];
  writeTranscript(home.transcripts, "slug", s, [user("2026-11-01T01:00:00Z", "work", { cwd: hub }), ...old,
    ...Array.from({ length: 3 }, (_, i) => tool(`target-${i}`, join(target, "main.ts")))]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s], "targetapp");
  rmSync(target, { recursive: true });
  writeTranscript(home.transcripts, "slug", sid(99), [user("2026-11-01T02:00:00Z", "discover", { cwd: other })]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s], "targetapp", "old surviving activity cannot replace the missing target");
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s], "targetapp", "historical target activity still outweighs surviving activity");
  if (historical === "continued reads") {
    for (let i = 0; i < 3; i++) {
      writeTranscript(home.transcripts, "slug", s, [tool(`read-${i}`, join(hub, "main.ts"), "Read")], { append: true });
      assert.equal(home.run("scan").code, 0);
      assert.equal(projectsOf(home)[s], "targetapp");
    }
  }
  writeTranscript(home.transcripts, "slug", s, Array.from({ length: 10 }, (_, i) => tool(`hub-${i}`, join(hub, "main.ts"))), { append: true });
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s], "hubapp", "fresh work can select the live launch repository");
  const totals = counts(home);
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s], "hubapp");
  assert.deepEqual(counts(home), totals);
});


for (const scenario of ["generic cwd", "temp known-name", "weighted tie"]) test(`complete evidence is independent of mid-session scans (${scenario})`, () => {
  const run = (midSession) => {
    const home = makeHome();
    const cwd = join(home.dir, scenario === "weighted tie" ? "hubapp" : "repo");
    const real = join(home.dir, "realapp"), other = join(home.dir, "otherapp");
    for (const dir of [cwd, real, other]) mkdirSync(join(dir, ".git"), { recursive: true });
    const clone = join(home.dir, "temp", "realapp-review");
    mkdirSync(clone, { recursive: true });
    const tool = (id, dir, name = "Edit") => assistant("2026-11-01T01:00:05Z", id, { input_tokens: 10, output_tokens: 5 }, {
      rec: { cwd },
      content: [{ type: "tool_use", id: `tu-${id}`, name, input: { file_path: join(dir, "main.ts") } }],
    });
    // Both schedules use equivalent synthetic evidence and independently expected names.
    const first = [user("2026-11-01T01:00:00Z", "work", { cwd }),
      ...(scenario === "weighted tie" ? Array.from({ length: 3 }, (_, i) => tool(`target-${i}`, real)) : [])];
    const later = scenario === "weighted tie"
      ? [...Array.from({ length: 3 }, (_, i) => tool(`hub-${i}`, cwd)), ...Array.from({ length: 2 }, (_, i) => tool(`other-${i}`, other))]
      : [tool("read", scenario === "temp known-name" ? clone : real, "Read")];
    const expected = scenario === "weighted tie" ? "hubapp" : "realapp";
    const session = sid(110);
    writeTranscript(home.transcripts, "slug", sid(112), [user("2026-11-01T00:00:00Z", "seed", { cwd: real })]);
    writeTranscript(home.transcripts, "slug", session, midSession ? first : [...first, ...later]);
    assert.equal(home.run("scan").code, 0);
    assert.equal(projectsOf(home)[session], midSession ? (scenario === "weighted tie" ? "realapp" : "repo") : expected);
    if (midSession) {
      writeTranscript(home.transcripts, "slug", session, later, { append: true });
      assert.equal(home.run("scan").code, 0);
    }
    const project = projectsOf(home)[session];
    assert.equal(project, expected);
    const totals = counts(home);
    rmSync(join(home.data, "usage.db"));
    assert.equal(home.run("scan").code, 0);
    assert.equal(projectsOf(home)[session], expected);
    assert.deepEqual(counts(home), totals);
    return project;
  };
  assert.equal(run(true), run(false));
});

// Missing launch metadata cannot outrank completed work in an observable repository.
for (const withUrl of [true, false]) for (const activity of ["FileChange", "Read-1", "Read-2", "Read-3", "none"]) test(`missing launch URL uses the same activity policy across scan schedules (${activity}, URL: ${withUrl})`, () => {
  for (const schedule of ["one-shot", "before activity", "each item"]) {
    const home = makeHome();
    const transcripts = join(home.dir, "codex"), target = join(home.dir, "activityapp");
    const cwd = join(home.dir, "missing-launch", "repo");
    mkdirSync(transcripts);
    mkdirSync(join(target, ".git"), { recursive: true });
    writeFileSync(home.config, JSON.stringify({ providers: { codex: { transcripts } }, data: "data", prices: "prices.md" }));
    const session = sid(130), file = join(transcripts, `rollout-${session}.jsonl`);
    const row = (type, payload) => ({ timestamp: "2026-11-10T01:10:00Z", type, payload });
    const rows = [row("session_meta", { id: session, cwd, git: withUrl ? { repository_url: "git@github.com:synthetic/urltarget.git" } : {} }),
      row("turn_context", { model: "gpt-6.2-sol", cwd }),
      row("token_usage_record", { response_id: "r1", usage: { input_tokens: 100, output_tokens: 10 } })];
    const save = () => writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    save();
    if (schedule !== "one-shot") {
      assert.equal(home.run("scan").code, 0);
      assert.equal(projectsOf(home)[session], withUrl ? "urltarget" : "repo");
    }
    const n = activity === "FileChange" ? 1 : Number(activity.split("-")[1] ?? 0);
    for (let i = 0; i < n; i++) {
      if (activity === "FileChange") rows.push(row("event_msg", { type: "item_completed", item: {
        type: "FileChange", status: "completed", changes: { [join(target, "main.js")]: { type: "add", content: "x\n" } },
      } }));
      else rows.push(row("response_item", { type: "function_call", call_id: `read-${i}`, name: "exec_command",
        arguments: { cmd: `git -C ${target} status --short` },
      }));
      save();
      if (schedule === "each item") assert.equal(home.run("scan").code, 0);
    }
    assert.equal(home.run("scan").code, 0);
    const expected = activity === "FileChange" || activity === "Read-3" ? "activityapp" : withUrl ? "urltarget" : "repo";
    assert.equal(projectsOf(home)[session], expected, `${schedule} ${home.dir}`);
    const totals = counts(home);
    rmSync(join(home.data, "usage.db"));
    assert.equal(home.run("scan").code, 0);
    assert.equal(projectsOf(home)[session], expected, `${schedule} rebuild`);
    assert.deepEqual(counts(home), totals);
  }
});

// URL fallback and unresolved history must have the same weight before any saved scan.
for (const context of ["null", "omitted"]) for (const unknownReads of [1, 3])
for (const activity of ["FileChange", "Read-1", "Read-2", "Read-3"]) test(`unavailable launch URL cadence (${context}, unknown reads: ${unknownReads}, ${activity})`, () => {
  for (const schedule of ["one-shot", "before activity", "each item"]) {
    const home = makeHome();
    const transcripts = join(home.dir, "codex"), target = join(home.dir, "activityapp");
    mkdirSync(transcripts);
    mkdirSync(join(target, ".git"), { recursive: true });
    writeFileSync(home.config, JSON.stringify({ providers: { codex: { transcripts } }, data: "data", prices: "prices.md" }));
    const session = sid(132), file = join(transcripts, `rollout-${session}.jsonl`);
    const row = (type, payload) => ({ timestamp: "2026-11-10T01:10:00Z", type, payload });
    const launch = context === "null" ? { cwd: null } : {};
    const rows = [row("session_meta", { id: session, ...launch, git: { repository_url: "git@github.com:synthetic/urltarget.git" } }),
      row("turn_context", { model: "gpt-6.2-sol", ...launch }),
      row("token_usage_record", { response_id: "r1", usage: { input_tokens: 100, output_tokens: 10 } })];
    for (let i = 0; i < unknownReads; i++) rows.push(row("response_item", { type: "function_call", name: "exec_command",
      arguments: { cmd: `git -C ${join(home.dir, "missingother")} status --short` } }));
    const scan = () => {
      writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      const result = home.run("scan");
      assert.equal(result.code, 0, result.stderr);
    };
    if (schedule !== "one-shot") { scan(); assert.equal(projectsOf(home)[session], "urltarget"); }
    const n = activity === "FileChange" ? 1 : Number(activity.split("-")[1]);
    for (let i = 0; i < n; i++) {
      rows.push(activity === "FileChange" ? row("event_msg", { type: "item_completed", item: {
        type: "FileChange", status: "completed", changes: { [join(target, "main.js")]: { type: "add", content: "x\n" } },
      } }) : row("response_item", { type: "function_call", name: "exec_command",
        arguments: { cmd: `git -C ${target} status --short` } }));
      if (schedule === "each item") scan();
    }
    scan();
    const expected = activity === "FileChange" || (unknownReads === 1 && n >= 2) ? "activityapp" : "urltarget";
    assert.equal(projectsOf(home)[session], expected, schedule);
    const totals = counts(home);
    assert.equal(totals.requests, 1);
    rmSync(join(home.data, "usage.db"));
    scan();
    assert.equal(projectsOf(home)[session], expected, `${schedule} rebuild`);
    assert.deepEqual(counts(home), totals);
  }
});

test("saved weighted target outranks a different launch URL after cwd deletion", () => {
  const home = makeHome();
  const transcripts = join(home.dir, "codex"), cwd = join(home.dir, "hubapp"), target = join(home.dir, "activityapp");
  for (const dir of [transcripts, join(cwd, ".git"), join(target, ".git")]) mkdirSync(dir, { recursive: true });
  writeFileSync(home.config, JSON.stringify({ providers: { codex: { transcripts } }, data: "data", prices: "prices.md" }));
  const session = sid(131);
  const rows = [{ type: "session_meta", payload: { id: session, cwd, git: { repository_url: "git@github.com:synthetic/urltarget.git" } } },
    { type: "turn_context", payload: { model: "gpt-6.2-sol", cwd } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "FileChange", status: "completed",
      changes: { [join(target, "main.js")]: { type: "add", content: "x\n" } } } } }];
  writeFileSync(join(transcripts, `rollout-${session}.jsonl`), rows.map((r) => JSON.stringify({ timestamp: "2026-11-10T01:10:00Z", ...r })).join("\n") + "\n");
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "activityapp");
  rmSync(cwd, { recursive: true });
  // Rebuild forces selection from the same archived records and saved name.
  const totals = counts(home);
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "activityapp");
  assert.deepEqual(counts(home), totals);
});

test("missing launch directory allows cumulative reads to reach the read threshold", () => {
  const home = makeHome();
  const cwd = join(home.dir, "hubapp"), target = join(home.dir, "realapp");
  for (const dir of [cwd, target]) mkdirSync(join(dir, ".git"), { recursive: true });
  const session = sid(113);
  writeTranscript(home.transcripts, "slug", session, [user("2026-11-01T01:00:00Z", "work", { cwd })]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "hubapp");
  rmSync(cwd, { recursive: true });
  for (let i = 0; i < 3; i++) {
    writeTranscript(home.transcripts, "slug", session, [assistant("2026-11-01T01:00:05Z", `read-${i}`, {}, {
      rec: { cwd }, content: [{ type: "tool_use", id: `tu-${i}`, name: "Read", input: { file_path: join(target, "main.ts") } }],
    })], { append: true });
    assert.equal(home.run("scan").code, 0);
    assert.equal(projectsOf(home)[session], i < 2 ? "hubapp" : "realapp");
  }
});

for (const savedAtCwd of [true, false]) test(`unrelated deleted scratch preserves cumulative live attribution (saved at cwd: ${savedAtCwd})`, () => {
  const run = (interim) => {
    const home = makeHome();
    const cwd = join(home.dir, "hubapp"), target = savedAtCwd ? cwd : join(home.dir, "targetapp");
    const other = join(home.dir, "otherapp"), scratch = join(home.dir, "scratch");
    for (const dir of [cwd, target, other]) mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(scratch);
    const session = sid(120);
    const edit = (id, dir) => assistant("2026-11-01T01:00:05Z", id, {}, {
      rec: { cwd }, content: [{ type: "tool_use", id: `tu-${id}`, name: "Edit", input: { file_path: join(dir, "main.ts") } }],
    });
    writeTranscript(home.transcripts, "slug", session, [user("2026-11-01T01:00:00Z", "work", { cwd }),
      edit("scratch", scratch), ...Array.from({ length: 5 }, (_, i) => edit(`target-${i}`, target))]);
    assert.equal(home.run("scan").code, 0);
    const expected = savedAtCwd ? "hubapp" : "targetapp";
    assert.equal(projectsOf(home)[session], expected);
    writeTranscript(home.transcripts, "slug", session, Array.from({ length: 2 }, (_, i) => edit(`other-${i}`, other)), { append: true });
    if (interim) {
      assert.equal(home.run("scan").code, 0);
      assert.equal(projectsOf(home)[session], expected);
    }
    rmSync(scratch, { recursive: true });
    assert.equal(home.run("scan").code, 0);
    assert.equal(projectsOf(home)[session], expected);
    const totals = counts(home);
    rmSync(join(home.data, "usage.db"));
    assert.equal(home.run("scan").code, 0);
    assert.equal(projectsOf(home)[session], expected);
    assert.deepEqual(counts(home), totals);
    return projectsOf(home)[session];
  };
  assert.equal(run(false), run(true));
});

for (const interim of [false, true]) test(`unresolved new target edits cannot become a live hub majority (interim: ${interim})`, () => {
  const home = makeHome();
  const cwd = join(home.dir, "hubapp"), target = join(home.dir, "targetapp");
  for (const dir of [cwd, target]) mkdirSync(join(dir, ".git"), { recursive: true });
  const session = sid(121);
  const edit = (id, dir) => assistant("2026-11-01T01:00:05Z", id, {}, {
    rec: { cwd }, content: [{ type: "tool_use", id: `tu-${id}`, name: "Edit", input: { file_path: join(dir, "main.ts") } }],
  });
  writeTranscript(home.transcripts, "slug", session, [user("2026-11-01T01:00:00Z", "work", { cwd }),
    ...Array.from({ length: 3 }, (_, i) => edit(`initial-${i}`, target))]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "targetapp");
  writeTranscript(home.transcripts, "slug", session, [...Array.from({ length: 10 }, (_, i) => edit(`tail-${i}`, target)), edit("hub", cwd)], { append: true });
  if (interim) assert.equal(home.run("scan").code, 0);
  rmSync(target, { recursive: true });
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "targetapp");
  const totals = counts(home);
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[session], "targetapp");
  assert.deepEqual(counts(home), totals);
});

for (const schedule of ["interim", "delete", "rebuild"]) test(`one hub edit cannot replace ten target edits (${schedule})`, () => {
  const home = makeHome();
  const hub = join(home.dir, "hubapp"), target = join(home.dir, "targetapp");
  for (const dir of [hub, target]) mkdirSync(join(dir, ".git"), { recursive: true });
  const s = sid(126);
  const edit = (id, dir) => assistant("2026-11-01T01:00:05Z", id, { input_tokens: 10, output_tokens: 5 }, {
    rec: { cwd: hub }, content: [{ type: "tool_use", id: `tu-${id}`, name: "Edit", input: { file_path: join(dir, "main.ts") } }],
  });
  writeTranscript(home.transcripts, "slug", s, [user("2026-11-01T01:00:00Z", "work", { cwd: hub }),
    ...Array.from({ length: 10 }, (_, i) => edit(`target-${i}`, target))]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s], "targetapp");
  writeTranscript(home.transcripts, "slug", s, [edit("hub", hub)], { append: true });
  if (schedule === "interim") assert.equal(home.run("scan").code, 0);
  rmSync(target, { recursive: true });
  if (schedule === "rebuild") rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s], "targetapp");
  const totals = counts(home);
  assert.equal(totals.requests, 11);
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(projectsOf(home)[s], "targetapp");
  assert.deepEqual(counts(home), totals);
});

// Live non-repository output is observed activity, not missing target history.
for (const activity of ["Edit", "Read"]) test(`live non-Git noise cannot freeze continued ${activity} attribution`, () => {
  const run = (noise, schedule) => {
    const home = makeHome();
    const cwd = join(home.dir, "hubapp"), target = join(home.dir, "targetapp"), next = join(home.dir, "nextapp");
    // A matching basename must not manufacture a repository identity either.
    const scratch = join(home.dir, "notes", "targetapp");
    for (const dir of [cwd, target, next]) mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(scratch, { recursive: true });
    const session = sid(140);
    const tool = (id, dir, name = activity) => assistant("2026-11-01T01:00:05Z", id, {}, {
      rec: { cwd }, content: [{ type: "tool_use", id: `tu-${id}`, name, input: { file_path: join(dir, "main.ts") } }],
    });
    const scanNow = () => assert.equal(home.run("scan").code, 0);
    writeTranscript(home.transcripts, "slug", session, [user("2026-11-01T01:00:00Z", "work", { cwd }),
      ...Array.from({ length: 3 }, (_, i) => tool(`target-${i}`, target))]);
    scanNow();
    assert.equal(projectsOf(home)[session], "targetapp");
    rmSync(target, { recursive: true });
    if (schedule === "rounds") { scanNow(); assert.equal(projectsOf(home)[session], "targetapp"); }
    const sequence = [];
    for (let i = 0; i < 20; i++) {
      writeTranscript(home.transcripts, "slug", session, [tool(`next-${i}`, next),
        ...(noise ? [tool(`noise-${i}`, scratch)] : []),
        ...(noise === "mixed" ? [tool(`other-noise-${i}`, scratch, activity === "Read" ? "Edit" : "Read")] : [])], { append: true });
      if (schedule === "rounds") { scanNow(); sequence.push(projectsOf(home)[session]); }
    }
    scanNow();
    assert.equal(projectsOf(home)[session], "nextapp");
    const totals = counts(home);
    rmSync(join(home.data, "usage.db"));
    scanNow();
    assert.equal(projectsOf(home)[session], "nextapp");
    assert.deepEqual(counts(home), totals);
    return sequence;
  };
  const baseline = run(null, "rounds");
  assert.equal(baseline.indexOf("nextapp") + 1, 4, "new work must outweigh three missing historical votes");
  for (const noise of ["same", "mixed"]) {
    assert.deepEqual(run(noise, "rounds"), baseline, "live non-Git noise cannot delay reassignment");
    run(noise, "batch");
  }
});
