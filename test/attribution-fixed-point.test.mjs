import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { derive } from "../src/derive.mjs";
import { loadConfig } from "../src/config.mjs";
import { assistant, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

const project = (home, id) => {
  const db = new DatabaseSync(join(home.data, "usage.db"));
  try { return db.prepare("SELECT project FROM sessions WHERE id = ?").get(id).project; }
  finally { db.close(); }
};
const stable = (home, id, expected) => {
  assert.equal(project(home, id), expected, "first result");
  const db = new DatabaseSync(join(home.data, "usage.db"));
  const totals = (connection = db) => ({
    ...connection.prepare("SELECT count(*) n, sum(input) input, sum(output) output FROM requests").get(),
    cost: connection.prepare("SELECT sum(cost) cost FROM sessions").get().cost,
  });
  const before = totals();
  try {
    for (let i = 0; i < 3; i++) {
      derive(db, loadConfig(home.config), { full: true });
      assert.equal(db.prepare("SELECT project FROM sessions WHERE id = ?").get(id).project, expected, `forced derive ${i + 1}`);
      assert.deepEqual(totals(), before);
    }
  } finally { db.close(); }
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.equal(project(home, id), expected, "rebuild");
  const rebuilt = new DatabaseSync(join(home.data, "usage.db"));
  try { assert.deepEqual(totals(rebuilt), before); }
  finally { rebuilt.close(); }
};

for (const kind of ["Edit", "FileChange"]) test(`null launch and URL preserve deleted ${kind} target`, () => {
  const home = makeHome(), target = join(home.dir, "targetapp"), id = sid(188);
  mkdirSync(join(target, ".git"), { recursive: true });
  if (kind === "Edit") {
    writeTranscript(home.transcripts, "slug", id, [user("2026-11-01T01:00:00Z", "work", { cwd: null }),
      assistant("2026-11-01T01:01:00Z", "edit", { input_tokens: 10, output_tokens: 5 }, {
        rec: { cwd: null }, content: [{ type: "tool_use", id: "edit", name: kind, input: { file_path: join(target, "main.ts") } }],
      })]);
  } else {
    const transcripts = join(home.dir, "codex");
    mkdirSync(transcripts);
    writeFileSync(home.config, JSON.stringify({ providers: { codex: { transcripts } }, data: "data", prices: "prices.md" }));
    const row = (type, payload) => ({ timestamp: "2026-11-01T01:00:00Z", type, payload });
    writeFileSync(join(transcripts, `rollout-${id}.jsonl`), [row("session_meta", { id, cwd: null }),
      row("turn_context", { cwd: null, model: "gpt-6.2-sol" }),
      row("event_msg", { type: "item_completed", item: { type: kind, status: "completed", changes: { [join(target, "main.ts")]: { type: "add", content: "x\n" } } } }),
    ].map(JSON.stringify).join("\n") + "\n");
  }
  assert.equal(home.run("scan").code, 0);
  assert.equal(project(home, id), "targetapp");
  const db = new DatabaseSync(join(home.data, "usage.db"));
  try {
    assert.equal(db.prepare("SELECT cwd FROM sessions WHERE id = ?").get(id).cwd, null);
    assert.equal(db.prepare("SELECT count(*) n FROM file_meta WHERE repo_url IS NOT NULL").get().n, 0);
  }
  finally { db.close(); }
  rmSync(target, { recursive: true });
  stable(home, id, "targetapp");
});

test("null launch and URL without target evidence stay unattributed", () => {
  const home = makeHome(), id = sid(189);
  writeTranscript(home.transcripts, "slug", id, [user("2026-11-01T01:00:00Z", "work", { cwd: null }),
    assistant("2026-11-01T01:01:00Z", "reply", { input_tokens: 10, output_tokens: 5 }, { rec: { cwd: null } })]);
  assert.equal(home.run("scan").code, 0);
  stable(home, id, null);
});

// Each row keeps filesystem, transcript and known-repository evidence unchanged
// between derives. The missing scratch read must not change the recovery route.
for (const context of ["actual", "temp-name", "generic-name", "generic-missing-name", "generic-URL", "fallback"]) {
  for (const missing of [false, true]) test(`attribution fixed point (${context}, missing scratch: ${missing})`, () => {
    const home = makeHome();
    const cwd = join(home.dir, context.startsWith("generic") ? "repo" : "hubapp");
    const real = join(home.dir, "targetapp");
    const target = context === "temp-name" || context === "generic-missing-name" ? join(home.dir, "work", "targetapp-wip") : real;
    for (const dir of [cwd, real]) mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(target, { recursive: true });
    if (context === "generic-missing-name") rmSync(target, { recursive: true });
    const id = sid(180);
    if (context === "generic-URL") {
      const transcripts = join(home.dir, "codex");
      mkdirSync(transcripts);
      writeFileSync(home.config, JSON.stringify({ providers: { codex: { transcripts } }, data: "data", prices: "prices.md" }));
      const row = (type, payload) => ({ timestamp: "2026-11-01T01:00:00Z", type, payload });
      const rows = [row("session_meta", { id, cwd, git: { repository_url: "git@github.com:synthetic/targetapp.git" } }),
        row("turn_context", { cwd, model: "gpt-6.2-sol" }),
        ...[1, 2].map((n) => row("event_msg", { type: "item_completed", item: { type: "FileChange", status: "completed", changes: { [join(cwd, `f${n}.js`)]: { type: "add", content: "x\n" } } } })),
        ...(missing ? [row("response_item", { type: "function_call", call_id: "read", name: "exec_command", arguments: { cmd: `git -C ${join(home.dir, "gone-scratch")} status --short` } })] : [])];
      writeFileSync(join(transcripts, `rollout-${id}.jsonl`), rows.map(JSON.stringify).join("\n") + "\n");
    } else {
      const tool = (n, dir, name = "Edit") => assistant("2026-11-01T01:00:05Z", `m${n}`, { input_tokens: 10, output_tokens: 5 }, {
        rec: { cwd }, content: [{ type: "tool_use", id: `tu${n}`, name, input: { file_path: join(dir, "main.ts") } }],
      });
      writeTranscript(home.transcripts, "slug", sid(181), [user("2026-11-01T00:00:00Z", "seed", { cwd: real })]);
      const activity = context === "generic-name" || context === "generic-missing-name" ? [tool(0, target, "Read")]
        : context === "fallback" ? [] : [...Array.from({ length: 10 }, (_, n) => tool(n, target)), tool(10, cwd)];
      writeTranscript(home.transcripts, "slug", id, [user("2026-11-01T01:00:00Z", "work", { cwd }), ...activity,
        ...(missing ? [tool(11, join(home.dir, "gone-scratch"), "Read")] : [])]);
    }
    assert.equal(home.run("scan").code, 0);
    const expected = context === "fallback" ? "hubapp" : "targetapp";
    stable(home, id, expected);
    // A real full-scan trigger exercises the scanner as well as direct derive.
    if (context === "temp-name" && missing) {
      const added = join(home.dir, "addedapp");
      mkdirSync(join(added, ".git"), { recursive: true });
      writeTranscript(home.transcripts, "slug", sid(182), [user("2026-11-01T00:00:00Z", "seed", { cwd: added })]);
      assert.equal(home.run("scan").code, 0);
      stable(home, id, expected);
    }
  });
}

for (const winner of ["heuristic", "actual"]) test(`deleted saved target transitions to stable ${winner} activity`, () => {
  const home = makeHome();
  const cwd = join(home.dir, "hubapp"), old = join(home.dir, "oldapp"), real = join(home.dir, "realapp");
  const known = join(home.dir, "nextapp"), temp = join(home.dir, "work", "nextapp-review");
  for (const dir of [cwd, old, real, known]) mkdirSync(join(dir, ".git"), { recursive: true });
  mkdirSync(temp, { recursive: true });
  const id = sid(183);
  const edits = (prefix, dir, n) => Array.from({ length: n }, (_, i) => assistant("2026-11-01T01:00:05Z", `${prefix}${i}`, {}, {
    rec: { cwd }, content: [{ type: "tool_use", id: `tu${prefix}${i}`, name: "Edit", input: { file_path: join(dir, "main.ts") } }],
  }));
  writeTranscript(home.transcripts, "slug", sid(184), [user("2026-11-01T00:00:00Z", "seed", { cwd: known })]);
  writeTranscript(home.transcripts, "slug", id, [user("2026-11-01T01:00:00Z", "work", { cwd }), ...edits("old", old, 3)]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(project(home, id), "oldapp");
  rmSync(old, { recursive: true });
  writeTranscript(home.transcripts, "slug", id, [...edits("temp", temp, 7), ...edits("real", real, 5)], { append: true });
  assert.equal(home.run("scan").code, 0);
  stable(home, id, "oldapp");
  writeTranscript(home.transcripts, "slug", id, winner === "heuristic" ? edits("next", temp, 3) : edits("next", real, 6), { append: true });
  assert.equal(home.run("scan").code, 0);
  stable(home, id, winner === "heuristic" ? "nextapp" : "realapp");
});

test("read override cannot turn a rejected uncertain rival into a transient launch replacement", () => {
  const home = makeHome();
  const cwd = join(home.dir, "hubapp"), old = join(home.dir, "oldapp"), next = join(home.dir, "nextapp");
  for (const dir of [cwd, old, next]) mkdirSync(join(dir, ".git"), { recursive: true });
  const id = sid(185);
  const tools = (prefix, dir, n, name = "Read") => Array.from({ length: n }, (_, i) => assistant("2026-11-01T01:00:05Z", `${prefix}${i}`, {}, {
    rec: { cwd }, content: [{ type: "tool_use", id: `tu${prefix}${i}`, name, input: { file_path: join(dir, "main.ts") } }],
  }));
  writeTranscript(home.transcripts, "slug", id, [user("2026-11-01T01:00:00Z", "work", { cwd }), ...tools("old", old, 4)]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(project(home, id), "oldapp");
  rmSync(old, { recursive: true });
  writeTranscript(home.transcripts, "slug", id, [...tools("hub", cwd, 1, "Edit"), ...tools("next", next, 7)], { append: true });
  assert.equal(home.run("scan").code, 0);
  stable(home, id, "oldapp");
  writeTranscript(home.transcripts, "slug", id, tools("more", next, 1), { append: true });
  assert.equal(home.run("scan").code, 0);
  stable(home, id, "nextapp");
});

test("missing name hints cannot make an uncertainty winner lose on the next derive", () => {
  const home = makeHome();
  const cwd = join(home.dir, "hubapp"), old = join(home.dir, "history", "realapp");
  const real = join(home.dir, "live", "realapp"), next = join(home.dir, "nextapp");
  for (const dir of [cwd, old, real, next]) mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(old, ".git", "config"), '[remote "origin"]\nurl = git@github.com:synthetic/oldapp.git\n');
  const id = sid(186);
  const tools = (prefix, dir, n, name = "Edit") => Array.from({ length: n }, (_, i) => assistant("2026-11-01T01:00:05Z", `${prefix}${i}`, {}, {
    rec: { cwd }, content: [{ type: "tool_use", id: `tu${prefix}${i}`, name, input: { file_path: join(dir, "main.ts") } }],
  }));
  writeTranscript(home.transcripts, "slug", sid(187), [user("2026-11-01T00:00:00Z", "seed", { cwd: real })]);
  writeTranscript(home.transcripts, "slug", id, [user("2026-11-01T01:00:00Z", "work", { cwd }), ...tools("old", old, 2)]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(project(home, id), "oldapp");
  rmSync(old, { recursive: true });
  // Simulate unknown provenance without a path-ledger entry.
  rmSync(join(home.data, "repo-ledger.json"), { force: true });
  writeTranscript(home.transcripts, "slug", id, [...tools("next", next, 3), ...tools("read", next, 100, "Read"), ...tools("real", real, 2)], { append: true });
  assert.equal(home.run("scan").code, 0);
  stable(home, id, "oldapp");
  writeTranscript(home.transcripts, "slug", id, tools("more", next, 3), { append: true });
  assert.equal(home.run("scan").code, 0);
  stable(home, id, "nextapp");
});

test("deleted repo with ledger entry has known provenance and allows live target to overtake it", () => {
  const home = makeHome();
  const cwd = join(home.dir, "hubapp"), old = join(home.dir, "history", "realapp");
  const real = join(home.dir, "target", "realapp"), next = join(home.dir, "nextapp");
  for (const dir of [cwd, old, real, next]) mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(old, ".git", "config"), '[remote "origin"]\nurl = git@github.com:synthetic/oldapp.git\n');
  const id = sid(188);
  const tools = (prefix, dir, n, name = "Edit") => Array.from({ length: n }, (_, i) => assistant("2026-11-01T01:00:05Z", `${prefix}${i}`, {}, {
    rec: { cwd }, content: [{ type: "tool_use", id: `tu${prefix}${i}`, name, input: { file_path: join(dir, "main.ts") } }],
  }));
  writeTranscript(home.transcripts, "slug", sid(189), [user("2026-11-01T00:00:00Z", "seed", { cwd: real })]);
  writeTranscript(home.transcripts, "slug", id, [user("2026-11-01T01:00:00Z", "work", { cwd }), ...tools("old", old, 2)]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(project(home, id), "oldapp");
  rmSync(old, { recursive: true });
  writeTranscript(home.transcripts, "slug", id, [...tools("next", next, 3), ...tools("read", next, 100, "Read"), ...tools("real", real, 2)], { append: true });
  assert.equal(home.run("scan").code, 0);
  stable(home, id, "nextapp");
  writeTranscript(home.transcripts, "slug", id, tools("more", next, 3), { append: true });
  assert.equal(home.run("scan").code, 0);
  stable(home, id, "nextapp");
});

for (const liveRead of [false, true]) test(`deleted unrelated worktree preserves target (live main read: ${liveRead})`, () => {
  const home = makeHome(), id = sid(190);
  const cwd = join(home.dir, "hubapp"), main = join(home.dir, "code", "targetapp");
  const worktree = join(home.dir, "wt", "feat"), next = join(home.dir, "nextapp");
  for (const dir of [cwd, main, next]) mkdirSync(join(dir, ".git"), { recursive: true });
  mkdirSync(join(main, ".git", "worktrees", "feat"), { recursive: true });
  mkdirSync(join(worktree, "src"), { recursive: true });
  writeFileSync(join(worktree, ".git"), `gitdir: ${join(main, ".git", "worktrees", "feat")}\n`);
  const tools = (prefix, dir, n, name = "Edit") => Array.from({ length: n }, (_, i) => assistant("2026-11-01T01:00:05Z", `${prefix}${i}`, { input_tokens: 10, output_tokens: 5 }, {
    rec: { cwd }, content: [{ type: "tool_use", id: `tu${prefix}${i}`, name, input: { file_path: join(dir, `f${i}.ts`) } }],
  }));
  writeTranscript(home.transcripts, "slug", id, [user("2026-11-01T01:00:00Z", "work", { cwd }),
    ...tools("old", join(worktree, "src"), 10), ...(liveRead ? tools("read", main, 1, "Read") : []), ...tools("hub", cwd, 2)]);
  assert.equal(home.run("scan").code, 0);
  assert.equal(project(home, id), "targetapp", "live worktree resolves to main repository");
  rmSync(worktree, { recursive: true });
  stable(home, id, "targetapp");
  writeTranscript(home.transcripts, "slug", id, tools("next", next, 10), { append: true });
  assert.equal(home.run("scan").code, 0);
  stable(home, id, "targetapp");
  writeTranscript(home.transcripts, "slug", id, tools("more", next, 3), { append: true });
  assert.equal(home.run("scan").code, 0);
  stable(home, id, "nextapp");
});

for (const schedule of ["all", "staged", "saved-target"]) test(`missing known-name recovery respects launch boundary (${schedule})`, () => {
  const home = makeHome(), id = sid(191);
  const cwd = join(home.dir, "hubapp"), known = join(home.dir, "nextapp"), main = join(home.dir, "oldapp");
  const worktree = join(home.dir, "wt", "feat");
  for (const dir of [cwd, known, main]) mkdirSync(join(dir, ".git"), { recursive: true });
  mkdirSync(join(main, ".git", "worktrees", "feat"), { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, ".git"), `gitdir: ${join(main, ".git", "worktrees", "feat")}\n`);
  const tools = (prefix, dir, n, name = "Read") => Array.from({ length: n }, (_, i) => assistant("2026-11-01T01:00:05Z", `${prefix}${i}`, { input_tokens: 10, output_tokens: 5 }, {
    rec: { cwd }, content: [{ type: "tool_use", id: `tu${prefix}${i}`, name, input: { file_path: join(dir, `f${i}.ts`) } }],
  }));
  writeTranscript(home.transcripts, "slug", sid(192), [user("2026-11-01T00:00:00Z", "seed", { cwd: known })]);
  const initial = [user("2026-11-01T01:00:00Z", "work", { cwd }), ...tools("hub", cwd, 1, "Edit"),
    ...(schedule === "saved-target" ? tools("old", worktree, 10, "Edit") : [])];
  const reads = tools("missing", join(cwd, "code", "nextapp"), 6);
  if (schedule !== "all") {
    writeTranscript(home.transcripts, "slug", id, initial);
    assert.equal(home.run("scan").code, 0);
    assert.equal(project(home, id), schedule === "saved-target" ? "oldapp" : "hubapp");
    rmSync(worktree, { recursive: true });
  }
  writeTranscript(home.transcripts, "slug", id, schedule === "all" ? [...initial, ...reads] : reads, { append: schedule !== "all" });
  assert.equal(home.run("scan").code, 0);
  stable(home, id, schedule === "saved-target" ? "oldapp" : "nextapp");
});
