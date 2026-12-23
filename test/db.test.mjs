import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadConfig } from "../src/config.mjs";
import { buildUsageRows } from "../src/dashboard.mjs";
import { openDb, SCHEMA_VERSION, transaction } from "../src/db.mjs";
import { warmCache } from "../src/derive.mjs";
import { scan } from "../src/scan.mjs";
import { assistant, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

const NEWER = /the database was built by a newer llmtop \(schema \d+\); update llmtop/;
const PREDATES = /the database predates this version of the tool/;
const WINDOW = ["--since", "2026-11-01", "--until", "2026-11-02"];
const REBUILD = /^llmtop: database schema changed, rebuilding from the archive…$/m;
const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/llmtop.mjs", import.meta.url));
const runWhileScanning = (home, args) => exec(process.execPath, [cli, ...args], {
  env: { ...process.env, LLMTOP_CONFIG: home.config, LLMTOP_NO_SYNC: "1" },
  timeout: 15_000,
});

// A read command on a database that predates this version rebuilds it once, then answers with the same totals.
function rebuildsOnRead(home, config, before) {
  const r = home.run("usage", ...WINDOW);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr.match(new RegExp(REBUILD.source, "gm"))?.length, 1);
  assert.equal(r.stdout, before);
  assert.equal(schemaOf(config.database), SCHEMA_VERSION);
  assert.equal(userVersion(config.database), SCHEMA_VERSION);
  assert.doesNotMatch(home.run("usage", ...WINDOW).stderr, REBUILD);
}

// A scanned home with two sessions; config.database is its usage.db.
function scanned() {
  const home = makeHome();
  for (const k of [90, 91]) writeTranscript(home.transcripts, "slug", sid(k), [user("2026-11-01T01:00:00Z", "go"), assistant("2026-11-01T01:00:01Z", `m${k}`, { output_tokens: 10 })]);
  assert.equal(home.run("scan").code, 0);
  return { home, config: loadConfig(home.config) };
}

// Marks the database as built with schema `value`, in both places a version is kept.
const setSchema = (path, value) => {
  const db = new DatabaseSync(path);
  db.prepare("UPDATE meta SET value = ? WHERE key = 'schema'").run(String(value));
  db.exec(`PRAGMA user_version = ${value}`);
  db.close();
};
// A database made before user_version was set: its version is only in the meta table.
const clearUserVersion = (path) => {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA user_version = 0");
  db.close();
};
const userVersion = (path) => {
  const db = new DatabaseSync(path, { readOnly: true });
  const v = db.prepare("PRAGMA user_version").get().user_version;
  db.close();
  return v;
};
const schemaOf = (path) => {
  const db = new DatabaseSync(path, { readOnly: true });
  const v = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get().value;
  db.close();
  return Number(v);
};
// The database's files in the data folder, besides its own -wal and -shm, which readers may leave: after a scan,
// only the database and the (released) lock file.
const dbFiles = (config) => readdirSync(dirname(config.database)).filter((f) => f.startsWith("usage.db") && !/^usage\.db-(wal|shm)$/.test(f)).sort();
const CLEAN = ["usage.db", "usage.db.lock"];

test("a database from a newer llmtop is refused by scan, usage, show, prices and /api/data and left untouched", () => {
  const { home, config } = scanned();
  setSchema(config.database, SCHEMA_VERSION + 1);
  const bytes = readFileSync(config.database);
  const mtime = statSync(config.database).mtimeMs;
  for (const args of [["scan"], ["usage"], ["show", `${sid(90).slice(0, 8)}:1`], ["prices"]]) {
    const r = home.run(...args);
    assert.notEqual(r.code, 0, args[0]);
    assert.match(r.stderr, new RegExp(`schema ${SCHEMA_VERSION + 1}\\); update llmtop`), args[0]);
  }
  assert.throws(() => buildUsageRows(config), { code: "LLMTOP_DB_NEWER", message: NEWER });
  assert.deepEqual(readFileSync(config.database), bytes);
  assert.equal(statSync(config.database).mtimeMs, mtime);
  assert.deepEqual(dbFiles(config), CLEAN);
});

test("a newer database whose schema does not parse here is refused by its user_version, never rebuilt", async () => {
  const { home, config } = scanned();
  // A newer llmtop may use SQL this SQLite cannot parse; the version in the file header still reads.
  const db = new DatabaseSync(config.database);
  db.enableDefensive?.(false);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}; PRAGMA writable_schema = ON`);
  db.prepare("UPDATE sqlite_schema SET sql = 'CREATE TABLE subagents(x) WITH FUTURE SYNTAX' WHERE name = 'subagents'").run();
  db.exec("PRAGMA writable_schema = OFF");
  db.close();
  const probe = new DatabaseSync(config.database, { readOnly: true });
  assert.throws(() => probe.prepare("SELECT value FROM meta").get(), /malformed database schema/);
  probe.close();
  const bytes = readFileSync(config.database);
  for (const args of [["scan"], ["usage"]]) {
    const r = home.run(...args);
    assert.notEqual(r.code, 0, args[0]);
    assert.match(r.stderr, new RegExp(`schema ${SCHEMA_VERSION + 1}\\); update llmtop`), args[0]);
    assert.doesNotMatch(r.stderr, REBUILD, args[0]);
  }
  assert.throws(() => buildUsageRows(config), { code: "LLMTOP_DB_NEWER" });
  await assert.rejects(scan(config), { code: "LLMTOP_DB_NEWER", message: NEWER });
  assert.deepEqual(readFileSync(config.database), bytes);
  assert.deepEqual(dbFiles(config), CLEAN);
});

test("a scanned database stores its schema in user_version; a current one made before that gets it on scan", async () => {
  const { config } = scanned();
  assert.equal(userVersion(config.database), SCHEMA_VERSION);
  clearUserVersion(config.database);
  assert.equal(buildUsageRows(config).sessions.length, 2);
  await scan(config);
  assert.equal(userVersion(config.database), SCHEMA_VERSION);
  assert.equal(buildUsageRows(config).sessions.length, 2);
  assert.deepEqual(dbFiles(config), CLEAN);
});

test("an older database made before user_version, with its version only in meta, is rebuilt", () => {
  const { home, config } = scanned();
  const before = home.run("usage", ...WINDOW).stdout;
  setSchema(config.database, SCHEMA_VERSION - 1);
  clearUserVersion(config.database);
  assert.throws(() => buildUsageRows(config), { code: "LLMTOP_DB_OLDER", message: PREDATES });
  rebuildsOnRead(home, config, before);
  assert.deepEqual(dbFiles(config), CLEAN);
});

test("a newer database locked by its own llmtop is waited for, then refused, never rebuilt", async () => {
  const { home, config } = scanned();
  setSchema(config.database, SCHEMA_VERSION + 1);
  const holder = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite");
    const d = new DatabaseSync(${JSON.stringify(config.database)});
    d.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE meta SET value = value WHERE key = 'schema'");
    console.log("held");
    setTimeout(() => { d.exec("COMMIT"); d.close(); }, 1000);`]);
  await new Promise((resolve) => holder.stdout.once("data", resolve));
  const scanning = home.run("scan");
  await new Promise((resolve) => holder.on("close", resolve));
  assert.notEqual(scanning.code, 0);
  assert.match(scanning.stderr, NEWER);
  assert.equal(schemaOf(config.database), SCHEMA_VERSION + 1);
  assert.deepEqual(dbFiles(config), CLEAN);
});

test("an older database, or one whose version cannot be read, is rebuilt with the same totals", () => {
  const { home, config } = scanned();
  const before = home.run("usage", ...WINDOW).stdout;
  assert.equal(buildUsageRows(config).sessions.length, 2);
  setSchema(config.database, SCHEMA_VERSION - 1);
  assert.throws(() => buildUsageRows(config), { code: "LLMTOP_DB_OLDER", message: PREDATES });
  rebuildsOnRead(home, config, before);
  // No meta table, then a file that is not a database at all.
  const db = new DatabaseSync(config.database);
  db.exec("DROP TABLE meta");
  db.close();
  rebuildsOnRead(home, config, before);
  writeFileSync(config.database, "not a database");
  assert.throws(() => buildUsageRows(config), { code: "LLMTOP_DB_OLDER" });
  assert.equal(home.run("scan").code, 0);
  assert.equal(home.run("usage", ...WINDOW).stdout, before);
  assert.equal(buildUsageRows(config).sessions.length, 2);
  assert.deepEqual(dbFiles(config), CLEAN);
});

test("a rebuild writes a temp database and swaps it in only when the scan finished", async () => {
  const { config } = scanned();
  setSchema(config.database, 0);
  let checked = false;
  await scan(config, {
    onProgress: (p) => {
      if (p.step !== "read" || checked) return;
      checked = true;
      assert.equal(schemaOf(config.database), 0);
      assert.ok(dbFiles(config).includes("usage.db.tmp"));
    },
  });
  assert.ok(checked);
  assert.equal(schemaOf(config.database), SCHEMA_VERSION);
  assert.equal(userVersion(config.database), SCHEMA_VERSION);
  assert.deepEqual(dbFiles(config), CLEAN);
  assert.equal(buildUsageRows(config).sessions.length, 2);
});

test("a failed rebuild keeps the previous database and cleans up after itself", async () => {
  const { config } = scanned();
  setSchema(config.database, 0);
  await assert.rejects(scan(config, { onProgress: (p) => { if (p.step === "read") throw new Error("stop"); } }), /stop/);
  assert.equal(schemaOf(config.database), 0);
  assert.throws(() => buildUsageRows(config), { code: "LLMTOP_DB_OLDER", message: PREDATES });
  assert.deepEqual(dbFiles(config), CLEAN);
});

test("a swap that fails releases the lock and the temp, so the same process can scan again", async () => {
  const { config } = scanned();
  setSchema(config.database, 0);
  // A non-empty folder in the database's place makes the rename fail.
  const block = () => {
    rmSync(config.database);
    mkdirSync(config.database);
    writeFileSync(`${config.database}/x`, "");
  };
  await assert.rejects(scan(config, { onProgress: (p) => { if (p.step === "finish") block(); } }));
  assert.deepEqual(dbFiles(config), CLEAN);
  rmSync(config.database, { recursive: true });
  await scan(config);
  assert.equal(schemaOf(config.database), SCHEMA_VERSION);
  assert.equal(buildUsageRows(config).sessions.length, 2);
});

test("a killed rebuild keeps the previous database; the next scan gets the lock and removes its temp", async () => {
  const { config } = scanned();
  setSchema(config.database, 0);
  const script = `import { scan } from ${JSON.stringify(new URL("../src/scan.mjs", import.meta.url).href)};
    await scan(JSON.parse(process.argv[1]), { onProgress: (p) => { if (p.step === "read") process.kill(process.pid, "SIGKILL"); } });`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(config)]);
  assert.equal(child.signal, "SIGKILL");
  assert.equal(schemaOf(config.database), 0);
  assert.throws(() => buildUsageRows(config), { code: "LLMTOP_DB_OLDER", message: PREDATES });
  assert.ok(dbFiles(config).includes("usage.db.tmp"));
  await scan(config);
  assert.equal(schemaOf(config.database), SCHEMA_VERSION);
  assert.deepEqual(dbFiles(config), CLEAN);
  assert.equal(buildUsageRows(config).sessions.length, 2);
});

test("scan callers queued behind a rebuild check the finished database again", async () => {
  const { home, config } = scanned();
  setSchema(config.database, 0);
  let second, other;
  await scan(config, {
    onProgress: (p) => {
      if (p.step !== "read" || second) return;
      second = scan(config);
      other = runWhileScanning(home, ["scan"]);
    },
  });
  assert.equal((await second).records, 0);
  assert.equal((await other).stdout, "nothing new\n");
  assert.equal(schemaOf(config.database), SCHEMA_VERSION);
  assert.deepEqual(dbFiles(config), CLEAN);
});

test("a read command can complete while another process rebuilds the database", async () => {
  const { home, config } = scanned();
  const before = home.run("usage", ...WINDOW).stdout;
  setSchema(config.database, 0);
  let reading;
  await scan(config, {
    onProgress: (p) => {
      if (p.step === "read" && !reading) reading = runWhileScanning(home, ["usage", ...WINDOW]);
    },
  });
  const result = await reading;
  assert.equal(result.stdout, before);
  assert.ok((result.stderr.match(new RegExp(REBUILD.source, "gm"))?.length ?? 0) <= 1);
  assert.equal(schemaOf(config.database), SCHEMA_VERSION);
  assert.deepEqual(dbFiles(config), CLEAN);
});

test("a lock file that is not a database, such as a pid file, does not block a rebuild", async () => {
  const { config } = scanned();
  setSchema(config.database, 0);
  writeFileSync(`${config.database}.lock`, "1");
  await scan(config);
  assert.equal(schemaOf(config.database), SCHEMA_VERSION);
  assert.deepEqual(dbFiles(config), CLEAN);
});

test("a database whose meta page is corrupt reads as predating this version and is rebuilt", async () => {
  const { home, config } = scanned();
  const before = home.run("usage", ...WINDOW).stdout;
  assert.equal(userVersion(config.database), SCHEMA_VERSION);
  const db = new DatabaseSync(config.database);
  const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'meta'").get();
  const { page_size: size } = db.prepare("PRAGMA page_size").get();
  db.close();
  const fd = openSync(config.database, "r+");
  writeSync(fd, Buffer.alloc(size, 0xab), 0, size, (rootpage - 1) * size);
  closeSync(fd);
  rebuildsOnRead(home, config, before);
  assert.deepEqual(dbFiles(config), CLEAN);
});

test("a new database is one transaction whose steps still roll back alone, and is left in WAL mode", () => {
  const home = makeHome();
  const { database } = loadConfig(home.config);
  const store = openDb(database);
  const put = (key) => store.db.prepare("INSERT INTO meta(key, value) VALUES (?, 'x')").run(key);
  transaction(store.db, () => put("kept"));
  assert.throws(() => transaction(store.db, () => { put("dropped"); throw new Error("step failed"); }), /step failed/);
  put("after");
  store.finish();
  const db = new DatabaseSync(database, { readOnly: true });
  assert.deepEqual(db.prepare("SELECT key FROM meta WHERE value = 'x' ORDER BY key").all().map((r) => r.key), ["after", "kept"]);
  assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  db.close();
});

test("reading the database into the cache keeps the locks SQLite holds on it", { skip: process.platform !== "linux" && "reads /proc/locks" }, () => {
  const { config } = scanned();
  const db = new DatabaseSync(config.database);
  db.prepare("SELECT COUNT(*) FROM files").get();
  const { ino } = statSync(config.database);
  const held = () => readFileSync("/proc/locks", "utf8").split("\n").filter((l) => l.includes(` ${process.pid} `) && l.includes(`:${ino} `)).length;
  assert.ok(held() > 0, "an open WAL database is locked");
  warmCache(config.database);
  assert.ok(held() > 0, "and still is after the read");
  db.close();
});
