import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { archiveLines } from "../src/archive.mjs";
import { loadConfig } from "../src/config.mjs";
import { withLock } from "../src/lock.mjs";
import { scan } from "../src/scan.mjs";
import { assistant, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/llmtop.mjs", import.meta.url));
const runningScan = (home) => exec(process.execPath, [cli, "scan"], {
  timeout: 15_000,
  env: { ...process.env, LLMTOP_CONFIG: home.config, LLMTOP_NO_SYNC: "1" },
});

test("a scan waits for the shared data lock before listing transcripts", async (t) => {
  const home = makeHome();
  t.after(() => rmSync(home.dir, { recursive: true, force: true }));
  writeTranscript(home.transcripts, "demo", sid(189), [user("2026-11-01T01:00:00Z", "Start")]);
  const config = loadConfig(home.config);
  let started = false;
  let pending;
  await withLock(join(home.data, "write.lock"), async () => {
    pending = scan(config, { onProgress: () => { started = true; } });
    await nextTurn();
    assert.equal(started, false);
  });
  assert.equal((await pending).records, 1);
  assert.equal(started, true);
});

test("parallel CLI scans add each archive line once and agree with a fresh index", async (t) => {
  const home = makeHome();
  t.after(() => rmSync(home.dir, { recursive: true, force: true }));
  const id = sid(190);
  const original = user("2026-11-01T01:00:00Z", "Start");
  const source = writeTranscript(home.transcripts, "demo", id, [original]);
  assert.equal(home.run("scan").code, 0);
  const appended = Array.from({ length: 64 }, (_, i) => assistant(
    `2026-11-01T01:01:${String(i % 60).padStart(2, "0")}Z`, `m${i}`, { output_tokens: i + 1 },
  ));
  appendFileSync(source, appended.map((row) => JSON.stringify(row) + "\n").join(""));
  await Promise.all([runningScan(home), runningScan(home)]);

  const archived = [];
  for await (const { text } of archiveLines(join(home.data, "archive", "claude", "demo", `${id}.jsonl.zst`))) {
    archived.push(JSON.parse(text).uuid);
  }
  assert.deepEqual(archived, [original, ...appended].map((row) => row.uuid));
  const usage = () => {
    const result = home.run("usage", "--since", "2026-11-01", "--until", "2026-11-01", "--json");
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const indexed = usage();
  assert.equal(indexed.total.q, 64);
  assert.equal(indexed.total.o, 2080);
  rmSync(source);
  rmSync(join(home.data, "usage.db"));
  assert.equal(home.run("scan").code, 0);
  assert.deepEqual(usage(), indexed);
});

const interruptedScan = `
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  const [target, partial, cli] = process.argv.slice(1);
  const append = fs.appendFileSync;
  const { dev, ino } = fs.statSync(target);
  fs.appendFileSync = (path, bytes, ...options) => {
    const stat = typeof path === "number" ? fs.fstatSync(path) : null;
    const matches = path === target || (stat?.dev === dev && stat?.ino === ino);
    if (!matches) return append(path, bytes, ...options);
    append(path, partial === "true" ? bytes.subarray(0, Math.floor(bytes.length / 2)) : bytes, ...options);
    process.kill(process.pid, "SIGKILL");
  };
  syncBuiltinESMExports();
  process.argv = [process.execPath, cli, "scan"];
  await import(cli);
`;

for (const partial of [true, false]) {
  test(`a killed scan recovers a ${partial ? "partial" : "complete unindexed"} archive frame`, async (t) => {
    const home = makeHome();
    t.after(() => rmSync(home.dir, { recursive: true, force: true }));
    const id = sid(191);
    const original = user("2026-11-01T01:00:00Z", "Start");
    const next = assistant("2026-11-01T01:01:00Z", "response", { output_tokens: 27 });
    const source = writeTranscript(home.transcripts, "demo", id, [original]);
    assert.equal(home.run("scan").code, 0);
    const archive = join(home.data, "archive", "claude", "demo", `${id}.jsonl.zst`);
    const committed = readFileSync(archive);
    appendFileSync(source, JSON.stringify(next) + "\n");

    await assert.rejects(exec(process.execPath, ["--input-type=module", "-e", interruptedScan, archive, String(partial), cli], {
      timeout: 15_000,
      env: { ...process.env, LLMTOP_CONFIG: home.config, LLMTOP_NO_SYNC: "1" },
    }), { signal: "SIGKILL" });

    const recovered = home.run("scan");
    assert.equal(recovered.code, 0, recovered.stderr);
    assert.deepEqual(readFileSync(archive).subarray(0, committed.length), committed);
    const actual = [];
    for await (const { text } of archiveLines(archive)) actual.push(JSON.parse(text).uuid);
    assert.deepEqual(actual, [original.uuid, next.uuid]);
    const usage = home.run("usage", "--since", "2026-11-01", "--until", "2026-11-01", "--json");
    assert.equal(usage.code, 0, usage.stderr);
    const { total } = JSON.parse(usage.stdout);
    assert.equal(total.q, 1);
    assert.equal(total.o, 27);
  });
}
