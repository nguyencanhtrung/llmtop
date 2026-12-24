import assert from "node:assert/strict";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadConfig } from "../src/config.mjs";
import { scan } from "../src/scan.mjs";
import { assistant, cost, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";
import { assertCopyOrderParity, assertRebuildParity, compareSnapshots, replaceDir, snapshotDb, snapshotUsage } from "./fixtures/parity.mjs";

function makeScannedHome() {
  const h = makeHome();
  writeTranscript(h.transcripts, "alpha", sid(1), [
    user("2026-11-10T01:00:00Z", "first task", { cwd: "/work/alpha" }),
    assistant("2026-11-10T01:00:05Z", "p-m1", { input_tokens: 100, output_tokens: 50 }, { rec: { cwd: "/work/alpha" } }),
    assistant("2026-11-10T01:00:10Z", "p-m2", { input_tokens: 20, output_tokens: 10 }, { rec: { cwd: "/work/alpha" } }),
  ]);
  return h;
}

test("assertRebuildParity passes on a clean scan with non-empty usage and picks up extra tables from sqlite_master", async () => {
  const h = makeScannedHome();
  try {
    const cfg = loadConfig(h.config);
    await scan(cfg);
    const { inc } = await assertRebuildParity(cfg);
    assert.ok(inc.usage.day.groups[0].rows.length > 0, "default window must cover all data");
    assert.equal(inc.usage.day.total.q, 2);

    // Add a table not listed anywhere in parity.mjs; snapshotDb reads it from sqlite_master.
    const db = new DatabaseSync(cfg.database);
    db.exec("CREATE TABLE extra_check(k TEXT PRIMARY KEY, v TEXT); INSERT INTO extra_check VALUES ('a', '1');");
    db.close();
    const snap = snapshotDb(cfg.database);
    assert.deepEqual(snap.extra_check, [{ k: "a", v: "1" }]);
    await assert.rejects(() => assertRebuildParity(cfg), /extra_check|database tables differ/);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("snapshotUsage fails when a database has requests but the requested window returns no rows", async () => {
  const h = makeScannedHome();
  try {
    const cfg = loadConfig(h.config);
    await scan(cfg);
    await assert.rejects(
      () => snapshotUsage(cfg, { since: "2020-01-01", until: "2020-01-02" }),
      /returned no rows/,
    );
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("compareSnapshots fails when only usage --json differs", async () => {
  const h = makeScannedHome();
  try {
    const cfg = loadConfig(h.config);
    await scan(cfg);
    const db = snapshotDb(cfg.database);
    const usageA = await snapshotUsage(cfg);
    const usageB = structuredClone(usageA);
    usageB.day.total.o += 1;

    assert.throws(
      () => compareSnapshots({ db, usage: usageA }, { db, usage: usageB }, "usage only"),
      /usage only: usage --json differs/,
    );
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("assertRebuildParity fails on a changed value in a copy of real scan output", async () => {
  const h = makeScannedHome();
  try {
    const cfg = loadConfig(h.config);
    await scan(cfg);
    const copyDir = join(h.dir, "copy");
    cpSync(h.data, copyDir, { recursive: true, preserveTimestamps: true });
    const copyCfg = { ...cfg, data: copyDir, archive: join(copyDir, "archive"), remotes: join(copyDir, "remotes"), database: join(copyDir, "usage.db") };
    const db = new DatabaseSync(copyCfg.database);
    db.prepare("UPDATE requests SET output = output + 1 WHERE message_id = ?").run("p-m1");
    db.close();

    await assert.rejects(() => assertRebuildParity(copyCfg), assert.AssertionError);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

function makeScannedSubagentHome() {
  const h = makeHome();
  const s = sid(1);
  writeTranscript(h.transcripts, "alpha", s, [
    user("2026-11-10T01:00:00Z", "first task", { cwd: "/work/alpha" }),
    assistant("2026-11-10T01:00:05Z", "p-m1", { input_tokens: 100, output_tokens: 50 }, { rec: { cwd: "/work/alpha" } }),
  ]);
  writeTranscript(h.transcripts, "alpha", s, [
    assistant("2026-11-10T01:00:07Z", "p-sub", { input_tokens: 10, output_tokens: 5 }, { rec: { isSidechain: true, cwd: "/work/alpha" } }),
  ], { agent: "s1" });
  const metaDir = join(h.transcripts, "alpha", s, "subagents");
  mkdirSync(metaDir, { recursive: true });
  writeFileSync(join(metaDir, "agent-s1.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "t1" }));
  return h;
}

test("assertRebuildParity fails on a changed subagents.type when not opted into subagent-meta-rebuild", async () => {
  const h = makeScannedSubagentHome();
  try {
    const cfg = loadConfig(h.config);
    await scan(cfg);
    const copyDir = join(h.dir, "copy");
    cpSync(h.data, copyDir, { recursive: true, preserveTimestamps: true });
    const copyCfg = { ...cfg, data: copyDir, archive: join(copyDir, "archive"), remotes: join(copyDir, "remotes"), database: join(copyDir, "usage.db") };
    const db = new DatabaseSync(copyCfg.database);
    const res = db.prepare("UPDATE subagents SET type = 'Plan' WHERE agent_id = 's1'").run();
    assert.equal(res.changes, 1);
    db.close();

    await assert.rejects(() => assertRebuildParity(copyCfg), /database tables differ/);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("assertRebuildParity fails on a changed subagents.tool_use_id when not opted into subagent-meta-rebuild", async () => {
  const h = makeScannedSubagentHome();
  try {
    const cfg = loadConfig(h.config);
    await scan(cfg);
    const copyDir = join(h.dir, "copy");
    cpSync(h.data, copyDir, { recursive: true, preserveTimestamps: true });
    const copyCfg = { ...cfg, data: copyDir, archive: join(copyDir, "archive"), remotes: join(copyDir, "remotes"), database: join(copyDir, "usage.db") };
    const db = new DatabaseSync(copyCfg.database);
    const res = db.prepare("UPDATE subagents SET tool_use_id = 't2' WHERE agent_id = 's1'").run();
    assert.equal(res.changes, 1);
    db.close();

    await assert.rejects(() => assertRebuildParity(copyCfg), /database tables differ/);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("assertRebuildParity fails on a missing row in a copy of real scan output", async () => {
  const h = makeScannedHome();
  try {
    const cfg = loadConfig(h.config);
    await scan(cfg);
    const copyDir = join(h.dir, "copy");
    cpSync(h.data, copyDir, { recursive: true, preserveTimestamps: true });
    const copyCfg = { ...cfg, data: copyDir, archive: join(copyDir, "archive"), remotes: join(copyDir, "remotes"), database: join(copyDir, "usage.db") };
    const db = new DatabaseSync(copyCfg.database);
    db.prepare("DELETE FROM requests WHERE message_id = ?").run("p-m2");
    db.close();

    await assert.rejects(() => assertRebuildParity(copyCfg), assert.AssertionError);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("assertRebuildParity fails when the owner_text FTS5 index is emptied", async () => {
  const h = makeScannedHome();
  try {
    const cfg = loadConfig(h.config);
    await scan(cfg);
    const copyDir = join(h.dir, "copy");
    cpSync(h.data, copyDir, { recursive: true, preserveTimestamps: true });
    const copyCfg = { ...cfg, data: copyDir, archive: join(copyDir, "archive"), remotes: join(copyDir, "remotes"), database: join(copyDir, "usage.db") };
    const db = new DatabaseSync(copyCfg.database);
    db.exec("INSERT INTO owner_text(owner_text) VALUES('delete-all')");
    db.close();

    await assert.rejects(() => assertRebuildParity(copyCfg), /database tables differ/);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("assertRebuildParity rebuilds from the archive only, ignoring host files changed after scan", async () => {
  const h = makeScannedHome();
  try {
    const cfg = loadConfig(h.config);
    await scan(cfg);
    writeTranscript(h.transcripts, "alpha", sid(1), [
      assistant("2026-11-10T01:00:20Z", "p-m3", { input_tokens: 5, output_tokens: 5 }, { rec: { cwd: "/work/alpha" } }),
    ], { append: true });

    await assertRebuildParity(cfg);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("copy-order snapshot leaves out owner_text terms split from home paths while comparing normalized owner_messages", async () => {
  const at = { cwd: "/work/alpha" };
  const h1 = makeHome();
  const h2 = makeHome();
  try {
    for (const h of [h1, h2]) {
      writeTranscript(h.transcripts, "alpha", sid(10), [
        user("2026-11-10T01:00:00Z", `inspect ${h.dir}/file.txt`, { ...at, uuid: "path-u1" }),
        assistant("2026-11-10T01:00:05Z", "path-m1", { input_tokens: 10, output_tokens: 5 }, { rec: { ...at, uuid: "path-a1" } }),
      ]);
      await scan(loadConfig(h.config));
    }
    const cfg1 = loadConfig(h1.config);
    const cfg2 = loadConfig(h2.config);
    // Rebuild comparison still includes owner_text for each home.
    await assertRebuildParity(cfg1);
    await assertRebuildParity(cfg2);
    // Without copyOrder, FTS5 terms hold the unnormalized temp folder suffix and differ.
    const full1 = snapshotDb(cfg1.database, { normalize: replaceDir(h1.dir), copyOrder: false });
    const full2 = snapshotDb(cfg2.database, { normalize: replaceDir(h2.dir), copyOrder: false });
    assert.ok(full1.owner_text.length > 0);
    assert.notDeepEqual(full1.owner_text, full2.owner_text);
    // With copyOrder, owner_text is omitted while normalized owner_messages still match.
    const ord1 = snapshotDb(cfg1.database, { normalize: replaceDir(h1.dir), copyOrder: true });
    const ord2 = snapshotDb(cfg2.database, { normalize: replaceDir(h2.dir), copyOrder: true });
    assert.equal(ord1.owner_text, undefined);
    assert.equal(ord2.owner_text, undefined);
    assert.deepEqual(ord1.owner_messages, ord2.owner_messages);
  } finally {
    rmSync(h1.dir, { recursive: true, force: true });
    rmSync(h2.dir, { recursive: true, force: true });
  }
});

test("assertCopyOrderParity accepts default configOf string path from makeHome", async () => {
  await assertCopyOrderParity({
    makeHome,
    steps: [
      ["a", (h) => writeTranscript(h.transcripts, "alpha", sid(1), [
        user("2026-11-10T01:00:00Z", "one", { uuid: "u1" }),
        assistant("2026-11-10T01:00:05Z", "m1", {}, { rec: { uuid: "a1" } }),
      ])],
    ],
    scan: (h) => h.run("scan"),
  });
});

test("assertCopyOrderParity fails when the same two copies produce different rows depending on read order", async () => {
  const remote = makeHome();
  const s = sid(9);
  const at = { cwd: "/srv/elsewhere/zeta" };
  const records = [
    user("2026-11-02T01:00:00Z", "task", at),
    assistant("2026-11-02T01:00:05Z", "ord-r1", { output_tokens: 250, input_tokens: 7 }, { rec: at }),
    user("2026-11-02T01:00:07Z", "and then", at),
    assistant("2026-11-02T01:00:09Z", "ord-r2", { output_tokens: 30, input_tokens: 1 }, { rec: at }),
    cost(3),
  ];
  try {
    writeTranscript(remote.transcripts, "zeta", s, records);
    await scan(loadConfig(remote.config));
    const cfgOf = (home) => ({ ...loadConfig(home.config), machines: { box: {} } });

    await assert.rejects(
      () => assertCopyOrderParity({
        makeHome,
        steps: [
          ["mirror", (client) => cpSync(join(remote.data, "archive"), join(client.data, "remotes", "box", "archive"), { recursive: true })],
          ["shorter", (client) => writeTranscript(client.transcripts, "zeta", s, records.slice(0, 3))],
        ],
        scan: (client) => scan(cfgOf(client)),
        configOf: cfgOf,
        label: "order test",
      }),
      /order test \(mirror -> shorter vs shorter -> mirror\): database tables differ/,
    );
  } finally {
    rmSync(remote.dir, { recursive: true, force: true });
  }
});
