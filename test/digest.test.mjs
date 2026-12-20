import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { loadConfig } from "../src/config.mjs";
import { digestCommand } from "../src/digest-command.mjs";
import { withLock } from "../src/lock.mjs";
import { compaction, sid, touch, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

function fixture(t) {
  const home = makeHome({ machines: { mirror: { host: "unused.invalid", command: "false" } } });
  t.after(() => rmSync(home.dir, { recursive: true, force: true }));
  const cwd = join(home.dir, "work");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeFileSync(join(cwd, ".git", "config"), '[remote "origin"]\n url = https://example.invalid/fixture/work.git\n');
  const link = join(home.dir, "link");
  symlinkSync(cwd, link);
  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  const ts = (hour) => `${today}T${hour}:00:00+07:00`;
  const run = (...args) => {
    const r = home.run("digest", ...args, "--json");
    assert.equal(r.code, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  return { home, cwd, link, today, ts, run };
}

test("digest returns pre-compaction owner turns, archive lines and thread-aware counts", (t) => {
  const { home, cwd, link, today, ts, run } = fixture(t);
  const id = sid(1);
  const first = user(ts("00"), "Keep the original value", { cwd });
  const main = writeTranscript(home.transcripts, "work", id, [
    first,
    ...compaction(ts("00"), { cwd }),
    user(ts("01"), "Use the existing rule", { cwd }),
    user(ts("01"), [{ type: "tool_result", tool_use_id: "t1", content: "tool output" }], { cwd }),
    ...compaction(ts("02"), { cwd, trigger: "manual" }),
    user(ts("03"), "Later turn", { cwd }),
  ]);
  const copy = writeTranscript(home.transcripts, "copy", id, [{ type: "metadata" }, first]);
  touch(copy, 1000);
  touch(main, 2000);
  writeTranscript(home.transcripts, "work", id, [
    first, ...compaction(ts("04"), { cwd, sidechain: true }),
  ], { agent: "fixture" });

  const { sessions } = run("--cwd", `${link}/`, "--since", today);
  assert.equal(sessions.length, 1);
  const [s] = sessions;
  assert.equal(s.id, id);
  assert.equal(s.cwd, realpathSync(cwd));
  assert.equal(s.compactions, 3);
  assert.deepEqual(s.compaction_events.map((c) => c.trigger), ["auto", "manual", "auto"]);
  assert.deepEqual(s.owner_messages.map(({ text, line, compactions_after }) => [text, line, compactions_after]), [
    ["Keep the original value", 1, 2], ["Use the existing rule", 4, 1], ["Later turn", 8, 0],
  ]);
  for (const m of s.owner_messages) {
    const r = home.run("show", `${id}:${m.line}`);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).message.content, m.text);
  }
  assert.deepEqual(run("--no-scan", "--days", "1", "--project", "git:example.invalid/fixture/work").sessions, sessions);
  assert.deepEqual(run("--no-scan", "--cwd", join(cwd, "other")).sessions, []);
  assert.equal(existsSync(join(home.data, "remotes", "mirror", "status.json")), false);
});

test("digest filters compaction dates in the configured timezone and scans only when requested", (t) => {
  const { home, cwd, today, ts, run } = fixture(t);
  const id = sid(2);
  const earlier = new Date(Date.parse(ts("00")) - 1000).toISOString();
  writeTranscript(home.transcripts, "work", id, [
    user(earlier, "Earlier turn", { cwd }),
    ...compaction(earlier, { cwd }),
  ]);
  assert.deepEqual(run("--days", "1").sessions, []);
  writeTranscript(home.transcripts, "work", id, compaction(ts("00"), { cwd }), { append: true });
  assert.deepEqual(run("--no-scan", "--since", today).sessions, []);
  const [s] = run("--since", today).sessions;
  assert.equal(s.compactions, 2);
  assert.equal(s.owner_messages[0].text, "Earlier turn");
});

test("digest FTS treats operators as words and preserves quoted phrases", (t) => {
  const { home, cwd, ts, run } = fixture(t);
  writeTranscript(home.transcripts, "work", sid(3), [
    user(ts("01"), "use the OR rule near the start", { cwd }),
    user(ts("02"), "the OR rule is the one to use", { cwd }),
    user(ts("03"), "use the rule", { cwd }),
  ]);
  const [s] = run("--search", '"OR rule" use* (near):').sessions;
  assert.equal(s.compactions, 0);
  assert.deepEqual(s.owner_messages.map((m) => [m.line, m.compactions_after]), [[1, 0]]);
  assert.deepEqual(run("--no-scan", "--search", "*():").sessions, []);
});

test("digest reports cuts and protects Markdown from transcript text", (t) => {
  const { home, cwd, ts, run } = fixture(t);
  const text = `# heading\n\n</pre> [link](example) \x1b[31m ${"x".repeat(2100)}`;
  writeTranscript(home.transcripts, "work", sid(4), [
    ...Array.from({ length: 25 }, (_, i) => user(ts("01"), `turn ${i}`, { cwd })),
    user(ts("02"), text, { cwd }),
    ...compaction(ts("03"), { cwd }),
  ]);
  writeTranscript(home.transcripts, "work", sid(5), [
    user(ts("00"), "Other session", { cwd }),
    ...compaction(ts("00"), { cwd }),
  ]);
  const data = run("--limit", "1");
  assert.equal(data.sessions_total, 2);
  assert.equal(data.truncated, true);
  const [s] = data.sessions;
  assert.equal(s.owner_messages_total, 26);
  assert.equal(s.owner_messages.length, 20);
  assert.equal(s.owner_messages[0].text, "turn 6");
  assert.equal(s.owner_messages.at(-1).truncated, true);
  assert.doesNotMatch(s.owner_messages.at(-1).text, /\x1b/);
  const r = home.run("digest", "--no-scan", "--limit", "1");
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /\x1b|^# heading|^<\/pre>/m);
  assert.match(r.stdout, /^    <\/pre> \[link\]/m);
  assert.match(r.stdout, /truncated/);
});

test("digest waits for the archive writer lock even with --no-scan", async (t) => {
  const { home, cwd, ts, run } = fixture(t);
  writeTranscript(home.transcripts, "work", sid(6), [
    user(ts("01"), "Saved turn", { cwd }),
    ...compaction(ts("02"), { cwd }),
  ]);
  run();
  let stdout = "";
  let reading;
  await withLock(join(home.data, "write.lock"), async () => {
    reading = digestCommand({
      config: loadConfig(home.config),
      options: { "no-scan": true, json: true },
      positional: [],
      out: { write: (text) => { stdout += text; } },
    });
    await setImmediate();
    assert.equal(stdout, "");
  });
  assert.equal(await reading, 0);
  assert.equal(JSON.parse(stdout).sessions[0].owner_messages[0].text, "Saved turn");
});

test("digest preserves Unicode joiners and removes unsafe controls", (t) => {
  const { home, cwd, ts, run } = fixture(t);
  const text = "👩\u200d💻 می\u200cروم";
  writeTranscript(home.transcripts, "work", sid(7), [
    user(ts("01"), `${text}\u202e\u2066\u200f\u061c\x1b\x9b`, { cwd }),
    ...compaction(ts("02"), { cwd }),
  ]);
  const [session] = run().sessions;
  assert.equal(session.owner_messages[0].text, text);
  const r = home.run("digest", "--no-scan");
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes(text));
  assert.doesNotMatch(r.stdout, /[\u202e\u2066\u200f\u061c\x1b\x9b]/u);
});

test("digest rejects invalid option values", (t) => {
  const { home } = fixture(t);
  for (const [args, error] of [
    [["--limit", "0"], /--limit needs a positive whole number/],
    [["--days", "-1"], /--days needs a positive whole number/],
    [["--since", "2026-02-30"], /--since needs a valid YYYY-MM-DD/],
    [["--search", " "], /--search needs text/],
  ]) {
    const r = home.run("digest", ...args);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, error);
  }
});
