import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApi } from "../src/api.mjs";
import { loadConfig } from "../src/config.mjs";
import { buildUsageRows } from "../src/dashboard.mjs";
import { scan } from "../src/scan.mjs";
import { assistant, cost, jsonl, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

function setTimeZone(home, timeZone) {
  const raw = JSON.parse(readFileSync(home.config, "utf8"));
  raw.timeZone = timeZone;
  writeFileSync(home.config, JSON.stringify(raw));
}

function query(home, sql, ...args) {
  const db = new DatabaseSync(join(home.data, "usage.db"), { readOnly: true });
  try {
    return db.prepare(sql).all(...args).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}

function hashTree(dir) {
  const entries = [];
  for (const rel of readdirSync(dir, { recursive: true }).sort()) {
    const full = join(dir, rel);
    if (!statSync(full).isFile()) continue;
    const sha = createHash("sha256").update(readFileSync(full)).digest("hex");
    entries.push([rel, sha]);
  }
  return entries;
}

function usageJson(home, ...args) {
  const r = home.run("usage", "--since", "2026-10-31", "--until", "2026-11-05", "--json", ...args);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("AC1: unchanged request rebuckets from hour 8 to hour 1 when changing from Etc/GMT-7 to UTC", async () => {
  const home = makeHome({ timeZone: "Etc/GMT-7" });
  const s = sid(1);
  writeTranscript(home.transcripts, "proj", s, [
    user("2026-11-01T01:00:00Z", "hello"),
    assistant("2026-11-01T01:00:01Z", "m1", { output_tokens: 100, input_tokens: 10 }),
  ]);

  await scan(loadConfig(home.config));
  assert.deepEqual(query(home, "SELECT day, hour FROM requests"), [{ day: "2026-11-01", hour: 8 }]);

  setTimeZone(home, "UTC");
  await scan(loadConfig(home.config));
  assert.deepEqual(query(home, "SELECT day, hour FROM requests"), [{ day: "2026-11-01", hour: 1 }]);
});

test("AC2: cross-midnight fixture updates day and hour and keeps dashboard and CLI in agreement", async () => {
  const home = makeHome({ timeZone: "Etc/GMT-7" });
  const docs = join(home.dir, "work", "alpha");
  mkdirSync(join(docs, ".git"), { recursive: true });
  const at = { cwd: docs };
  const s1 = sid(2);
  const s2 = sid(3);

  // 2026-11-01T18:30:00Z is 2026-11-02 01:30 in UTC+7, and 2026-11-01 18:30 in UTC.
  // 2026-11-02T01:00:00Z is 2026-11-02 08:00 in UTC+7, and 2026-11-02 01:00 in UTC.
  writeTranscript(home.transcripts, "alpha", s1, [
    user("2026-11-01T18:29:00Z", "late", at),
    assistant("2026-11-01T18:30:00Z", "r1", { output_tokens: 200, input_tokens: 20 }, { rec: at }),
    cost(3, { modelUsage: { "claude-opus-5-5": { costUSD: 3 } } }),
  ]);
  writeTranscript(home.transcripts, "alpha", s2, [
    user("2026-11-02T00:59:00Z", "morning", at),
    assistant("2026-11-02T01:00:00Z", "r2", { output_tokens: 50, input_tokens: 5 }, { rec: at }),
  ]);

  await scan(loadConfig(home.config));
  const byDayBefore = Object.fromEntries(usageJson(home, "--by", "day").groups[0].rows.map((r) => [r.key, r.o]));
  assert.deepEqual(byDayBefore, { "2026-11-02": 250 });

  setTimeZone(home, "UTC");
  await scan(loadConfig(home.config));

  const cliDay = usageJson(home, "--by", "day");
  const cliHour = usageJson(home, "--by", "hour");
  assert.deepEqual(
    Object.fromEntries(cliDay.groups[0].rows.map((r) => [r.key, r.o])),
    { "2026-11-01": 200, "2026-11-02": 50 },
  );
  assert.deepEqual(
    Object.fromEntries(cliHour.groups[0].rows.map((r) => [r.key, r.o])),
    { 1: 50, 18: 200 },
  );

  const dash = buildUsageRows(loadConfig(home.config), new Date("2026-11-03T12:00:00Z"));
  const dashDay = {};
  const dashHour = {};
  let dashO = 0;
  let dashQ = 0;
  let dashC = 0;
  for (const f of dash.facts) {
    const [, d, h, , , , q, , o, , , , c] = f;
    dashDay[d] = (dashDay[d] ?? 0) + o;
    dashHour[h] = (dashHour[h] ?? 0) + o;
    dashO += o;
    dashQ += q;
    dashC += c;
  }
  assert.deepEqual(dashDay, { "2026-11-01": 200, "2026-11-02": 50 });
  assert.deepEqual(dashHour, { 1: 50, 18: 200 });
  assert.equal(dashO, cliDay.total.o);
  assert.equal(dashQ, cliDay.total.q);
  assert.ok(Math.abs(dashC - cliDay.total.c) < 1e-6);
});

test("AC3: appended request after timezone change matches fresh index of the same archive", async () => {
  const home = makeHome({ timeZone: "Etc/GMT-7" });
  const s = sid(4);
  writeTranscript(home.transcripts, "proj", s, [
    user("2026-11-01T18:30:00Z", "one"),
    assistant("2026-11-01T18:30:05Z", "a1", { output_tokens: 120, input_tokens: 15 }),
  ]);
  await scan(loadConfig(home.config));

  setTimeZone(home, "UTC");
  appendFileSync(
    join(home.transcripts, "proj", `${s}.jsonl`),
    jsonl([
      user("2026-11-02T20:00:00Z", "two"),
      assistant("2026-11-02T20:00:05Z", "a2", { output_tokens: 80, input_tokens: 10 }),
    ]),
  );
  await scan(loadConfig(home.config));

  const fresh = makeHome({ timeZone: "UTC" });
  cpSync(join(home.data, "archive"), join(fresh.data, "archive"), { recursive: true });
  await scan(loadConfig(fresh.config));

  for (const by of ["day", "hour", "session"]) {
    const inc = usageJson(home, "--by", by);
    const fr = usageJson(fresh, "--by", by);
    assert.deepEqual(inc.total, fr.total, `${by} total`);
    assert.deepEqual(inc.groups, fr.groups, `${by} groups`);
  }
});

test("AC4 & AC5: rejected mirror rows are still rebucketed, totals unchanged, archive and mirror bytes preserved", async () => {
  const remote = makeHome({ timeZone: "Etc/GMT-7" });
  const rs = sid(5);
  writeTranscript(remote.transcripts, "zeta", rs, [
    user("2026-11-01T18:30:00Z", "remote task"),
    assistant("2026-11-01T18:30:05Z", "r1", { output_tokens: 250, input_tokens: 7 }),
  ]);
  await scan(loadConfig(remote.config));

  const client = makeHome({ timeZone: "Etc/GMT-7", machines: { box: { host: "box" } } });
  const ls = sid(6);
  writeTranscript(client.transcripts, "local", ls, [
    user("2026-11-01T01:00:00Z", "local task"),
    assistant("2026-11-01T01:00:05Z", "l1", { output_tokens: 100, input_tokens: 3 }),
  ]);
  const mirrorDir = join(client.data, "remotes", "box", "archive");
  cpSync(join(remote.data, "archive"), mirrorDir, { recursive: true });

  await scan(loadConfig(client.config));
  assert.deepEqual(
    query(client, "SELECT message_id, day, hour FROM requests ORDER BY message_id"),
    [
      { message_id: "l1", day: "2026-11-01", hour: 8 },
      { message_id: "r1", day: "2026-11-02", hour: 1 },
    ],
  );

  // Reject the mirror with an unsupported archive version.
  writeFileSync(join(mirrorDir, "VERSION"), "999\n");

  const totalsBefore = query(client, "SELECT COUNT(*) q, SUM(input) i, SUM(output) o, SUM(cache_read) cr, SUM(cache_write) cw, SUM(thinking) th FROM requests")[0];
  const costBefore = query(client, "SELECT SUM(cost) c FROM sessions")[0];
  const archiveHashesBefore = hashTree(join(client.data, "archive"));
  const mirrorHashesBefore = hashTree(mirrorDir);

  setTimeZone(client, "UTC");
  const res = await scan(loadConfig(client.config));
  assert.equal(res.machineErrors.length, 1);
  assert.equal(res.machineErrors[0].machine, "box");

  assert.deepEqual(
    query(client, "SELECT message_id, day, hour FROM requests ORDER BY message_id"),
    [
      { message_id: "l1", day: "2026-11-01", hour: 1 },
      { message_id: "r1", day: "2026-11-01", hour: 18 },
    ],
  );

  const totalsAfter = query(client, "SELECT COUNT(*) q, SUM(input) i, SUM(output) o, SUM(cache_read) cr, SUM(cache_write) cw, SUM(thinking) th FROM requests")[0];
  const costAfter = query(client, "SELECT SUM(cost) c FROM sessions")[0];
  assert.deepEqual(totalsAfter, totalsBefore);
  assert.deepEqual(costAfter, costBefore);
  assert.deepEqual(hashTree(join(client.data, "archive")), archiveHashesBefore);
  assert.deepEqual(hashTree(mirrorDir), mirrorHashesBefore);
});

test("existing DB without bucket_tz meta row rebuckets once on scan", async () => {
  const home = makeHome({ timeZone: "Etc/GMT-7" });
  const s = sid(7);
  writeTranscript(home.transcripts, "proj", s, [
    user("2026-11-01T01:00:00Z", "hello"),
    assistant("2026-11-01T01:00:01Z", "m1", { output_tokens: 10, input_tokens: 1 }),
  ]);
  await scan(loadConfig(home.config));

  // Simulate an older DB that has no bucket_tz row in meta.
  const db = new DatabaseSync(join(home.data, "usage.db"));
  db.prepare("DELETE FROM meta WHERE key = 'bucket_tz'").run();
  db.close();

  setTimeZone(home, "UTC");
  await scan(loadConfig(home.config));
  assert.deepEqual(query(home, "SELECT day, hour FROM requests"), [{ day: "2026-11-01", hour: 1 }]);
  assert.deepEqual(query(home, "SELECT value FROM meta WHERE key = 'bucket_tz'"), [{ value: "UTC" }]);
});

async function apiCall(api, method, path) {
  let code = 0;
  let body = "";
  const headers = method === "POST"
    ? { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310", "x-llmtop": "1" }
    : { host: "127.0.0.1:4310" };
  const res = {
    writeHead(c) { code = c; return res; },
    end(b = "") { body = b; },
  };
  await api({ method, url: path, headers }, res);
  return { code, json: JSON.parse(body) };
}

test("R1: zoner keys cache by absolute minute for mixed-offset timestamps across providers", async () => {
  const home = makeHome({ timeZone: "UTC" });
  const codexSessions = join(home.dir, "codex-sessions");
  mkdirSync(join(codexSessions, "2026", "11", "01"), { recursive: true });
  const rawCfg = JSON.parse(readFileSync(home.config, "utf8"));
  rawCfg.providers.codex = { transcripts: codexSessions };
  writeFileSync(home.config, JSON.stringify(rawCfg));

  const cs = sid(10);
  writeTranscript(home.transcripts, "proj", cs, [
    user("2026-11-01T01:00:00Z", "utc user"),
    assistant("2026-11-01T01:00:01Z", "c-utc", { output_tokens: 40, input_tokens: 4 }),
  ]);

  const xs = "01a2172a-ef3f-7fa1-b51b-ca3045f16710";
  const codexPath = join(codexSessions, "2026", "11", "01", `rollout-2026-11-01T01-00-00-${xs}.jsonl`);
  writeFileSync(codexPath, jsonl([
    { timestamp: "2026-11-01T01:00:00+07:00", type: "session_meta", payload: { id: xs, cwd: "/work/demo", timestamp: "2026-11-01T01:00:00+07:00" } },
    { timestamp: "2026-11-01T01:00:00+07:00", type: "turn_context", payload: { model: "gpt-6.2-sol", cwd: "/work/demo" } },
    { timestamp: "2026-11-01T01:00:01+07:00", type: "token_usage_record", payload: { response_id: "x-off", usage: { input_tokens: 10, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 60, reasoning_output_tokens: 0, total_tokens: 70 } } },
  ]));

  await scan(loadConfig(home.config));
  assert.deepEqual(
    query(home, "SELECT message_id, day, hour FROM requests ORDER BY message_id"),
    [
      { message_id: "c-utc", day: "2026-11-01", hour: 1 },
      { message_id: "codex:x-off", day: "2026-10-31", hour: 18 },
    ],
  );

  // Append mixed-offset timestamps sharing the same YYYY-MM-DDTHH:MM prefix and verify incremental equals fresh.
  appendFileSync(
    join(home.transcripts, "proj", `${cs}.jsonl`),
    jsonl([
      assistant("2026-11-01T02:00:01Z", "c-utc-2", { output_tokens: 15, input_tokens: 2 }),
      assistant("2026-11-01T02:00:01+07:00", "c-off-2", { output_tokens: 25, input_tokens: 3 }),
    ]),
  );
  await scan(loadConfig(home.config));

  const fresh = makeHome({ timeZone: "UTC" });
  const freshRaw = JSON.parse(readFileSync(fresh.config, "utf8"));
  freshRaw.providers.codex = { transcripts: join(fresh.dir, "codex-sessions") };
  writeFileSync(fresh.config, JSON.stringify(freshRaw));
  cpSync(join(home.data, "archive"), join(fresh.data, "archive"), { recursive: true });
  await scan(loadConfig(fresh.config));

  for (const by of ["day", "hour"]) {
    const inc = usageJson(home, "--by", by);
    const fr = usageJson(fresh, "--by", by);
    assert.deepEqual(inc.total, fr.total, `${by} total`);
    assert.deepEqual(inc.groups, fr.groups, `${by} groups`);
  }
});

test("R2: warm createApi reloads timeZone on POST /api/scan and GET /api/data without undoing CLI rebucket", async () => {
  const home = makeHome({ timeZone: "Etc/GMT-7" });
  const s = sid(11);
  writeTranscript(home.transcripts, "proj", s, [
    user("2026-11-01T01:00:00Z", "hello"),
    assistant("2026-11-01T01:00:01Z", "m1", { output_tokens: 100, input_tokens: 10 }),
  ]);
  await scan(loadConfig(home.config));

  const api = createApi(loadConfig(home.config));
  const before = await apiCall(api, "GET", "/api/data");
  assert.equal(before.code, 200);
  assert.equal(before.json.facts[0][2], 8);

  setTimeZone(home, "UTC");
  const cliScan = home.run("scan");
  assert.equal(cliScan.code, 0, cliScan.stderr);
  assert.deepEqual(query(home, "SELECT hour FROM requests"), [{ hour: 1 }]);

  const apiScan = await apiCall(api, "POST", "/api/scan");
  assert.equal(apiScan.code, 200);
  assert.deepEqual(query(home, "SELECT hour FROM requests"), [{ hour: 1 }]);

  const after = await apiCall(api, "GET", "/api/data");
  assert.equal(after.code, 200);
  assert.equal(after.json.facts[0][2], 1);
});

test("R3a: nonzero host-reported cost, request count, and token totals are unchanged by rebucket", async () => {
  const home = makeHome({ timeZone: "Etc/GMT-7" });
  const s = sid(12);
  writeTranscript(home.transcripts, "proj", s, [
    user("2026-11-01T18:29:00Z", "host cost"),
    assistant("2026-11-01T18:30:00Z", "hc1", { output_tokens: 200, input_tokens: 20 }),
    cost(4.25, { modelUsage: { "claude-opus-5-5": { costUSD: 3.25 }, "claude-haiku-5-5": { costUSD: 1.0 } } }),
  ]);
  await scan(loadConfig(home.config));
  const before = usageJson(home, "--by", "day");

  setTimeZone(home, "UTC");
  await scan(loadConfig(home.config));
  const after = usageJson(home, "--by", "day");

  assert.equal(after.total.q, before.total.q);
  assert.equal(after.total.i, before.total.i);
  assert.equal(after.total.o, before.total.o);
  assert.equal(after.total.cr, before.total.cr);
  assert.equal(after.total.cw, before.total.cw);
  assert.equal(after.total.th, before.total.th);
  assert.equal(after.total.c, 4.25);
  assert.equal(after.total.c, before.total.c);
  assert.deepEqual(after.groups[0].rows.map((r) => r.key), ["2026-11-01"]);
});

test("R3b: price-boundary fixture reprices estimated cost by local day and matches fresh index", async () => {
  const home = makeHome({ timeZone: "Etc/GMT-7" });
  const pricesPath = join(home.dir, "prices.md");
  writeFileSync(pricesPath, `| model | from | input | output | cache read | cache write 5m | cache write 1h |
| --- | --- | --- | --- | --- | --- | --- |
| claude-opus-5-5 | 2026-10-01 | 1 | 10 | 0 | 0 | 0 |
| claude-opus-5-5 | 2026-11-01 | 4 | 40 | 0 | 0 | 0 |
`);
  const s = sid(13);
  // 2026-10-31T18:00:00Z is 2026-11-01 01:00 in UTC+7, and 2026-10-31 18:00 in UTC.
  writeTranscript(home.transcripts, "proj", s, [
    user("2026-10-31T17:59:00Z", "boundary"),
    assistant("2026-10-31T18:00:00Z", "pb1", { input_tokens: 0, output_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens_details: { thinking_tokens: 0 } }),
  ]);
  await scan(loadConfig(home.config));
  const before = usageJson(home, "--by", "day");
  assert.equal(before.total.c, 40);

  setTimeZone(home, "UTC");
  await scan(loadConfig(home.config));
  const after = usageJson(home, "--by", "day");
  assert.equal(after.total.c, 10);

  const fresh = makeHome({ timeZone: "UTC" });
  writeFileSync(join(fresh.dir, "prices.md"), readFileSync(pricesPath, "utf8"));
  cpSync(join(home.data, "archive"), join(fresh.data, "archive"), { recursive: true });
  await scan(loadConfig(fresh.config));

  for (const by of ["day", "session"]) {
    assert.deepEqual(usageJson(home, "--by", by), usageJson(fresh, "--by", by), by);
  }
});
