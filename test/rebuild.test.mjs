import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { readDb, SCHEMA_VERSION } from "../src/db.mjs";
import { assistant, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

const REBUILD = /^llmtop: database schema changed, rebuilding from the archive…$/m;

// One scanned session, then the database is marked as built by an older schema.
function olderSchemaHome() {
  const home = makeHome();
  const s = sid(90);
  writeTranscript(home.transcripts, "demo", s, [user("2026-11-01T01:00:00Z", "hello"), assistant("2026-11-01T01:00:05Z", "m1", { output_tokens: 42, input_tokens: 3 })]);
  assert.equal(home.run("scan").code, 0);
  const markOld = () => {
    const db = new DatabaseSync(join(home.data, "usage.db"));
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema'").run(String(SCHEMA_VERSION - 1));
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION - 1}`);
    db.close();
  };
  markOld();
  const schema = () => {
    const db = new DatabaseSync(join(home.data, "usage.db"), { readOnly: true });
    const v = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get().value;
    db.close();
    return v;
  };
  return { home, s, markOld, schema };
}

test("usage rebuilds an older-schema database from the archive, says so once on stderr, then answers", () => {
  const { home, schema } = olderSchemaHome();
  const r = home.run("usage", "--since", "2026-11-01", "--until", "2026-11-01", "--json");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr.match(new RegExp(REBUILD.source, "gm")).length, 1);
  assert.equal(JSON.parse(r.stdout).total.o, 42);
  assert.equal(schema(), String(SCHEMA_VERSION));

  const again = home.run("usage", "--since", "2026-11-01", "--until", "2026-11-01", "--json");
  assert.equal(again.code, 0);
  assert.doesNotMatch(again.stderr, REBUILD);
});

test("show and prices rebuild an older-schema database too", () => {
  const { home, s, markOld, schema } = olderSchemaHome();
  const shown = home.run("show", `${s.slice(0, 8)}:2`);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stderr, REBUILD);
  assert.equal(JSON.parse(shown.stdout).message.id, "m1");
  assert.equal(schema(), String(SCHEMA_VERSION));

  markOld();
  const prices = home.run("prices", "--json");
  assert.match(prices.stderr, REBUILD);
  assert.ok(Array.isArray(JSON.parse(prices.stdout).report));
  assert.equal(schema(), String(SCHEMA_VERSION));
});

test("usage refuses a database from a newer llmtop without rebuilding it", () => {
  const { home, schema } = olderSchemaHome();
  const db = new DatabaseSync(join(home.data, "usage.db"));
  db.prepare("UPDATE meta SET value = ? WHERE key = 'schema'").run(String(SCHEMA_VERSION + 1));
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  db.close();
  const r = home.run("usage");
  assert.equal(r.code, 1);
  assert.match(r.stderr, new RegExp(`the database was built by a newer llmtop \\(schema ${SCHEMA_VERSION + 1}\\); update llmtop`));
  assert.doesNotMatch(r.stderr, REBUILD);
  assert.equal(schema(), String(SCHEMA_VERSION + 1));
});

test("a read command without any database still asks for a first scan", () => {
  const home = makeHome();
  const r = home.run("usage");
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no database yet/);
  assert.doesNotMatch(r.stderr, REBUILD);
  assert.throws(() => readDb(join(home.data, "usage.db")), { code: "LLMTOP_DB_MISSING", message: /no database yet/ });
});
