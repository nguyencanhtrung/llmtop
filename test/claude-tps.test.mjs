import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assistant, cost, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

const apiReq = (ts, id, sessionId) => ({
  type: "api-request",
  id,
  sessionId,
  timestamp: ts,
});

function readApiMs(home, sessionId) {
  const db = new DatabaseSync(join(home.data, "usage.db"), { open: true, readOnly: true });
  try {
    const sess = db.prepare("SELECT api_ms FROM sessions WHERE id = ?").get(sessionId);
    const meta = db.prepare("SELECT SUM(m.api_ms) AS api_ms FROM file_meta m JOIN files f ON f.id = m.file_id WHERE f.session_id = ?").get(sessionId);
    const main = db.prepare("SELECT generation FROM files WHERE session_id = ? AND kind = 'main'").get(sessionId);
    return {
      sessionApiMs: sess?.api_ms ?? null,
      fileMetaApiMs: meta?.api_ms ?? null,
      generation: main?.generation ?? null,
    };
  } finally {
    db.close();
  }
}

test("claude running sessions without cost-state compute api_ms from api-request to assistant spans", () => {
  const home = makeHome();
  const repo = join(home.dir, "work", "app");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const s = sid(210);
  const rec = { cwd: repo, requestRef: "req-1" };

  writeTranscript(home.transcripts, "app", s, [
    user("2026-12-10T01:00:00.000Z", "run task", { cwd: repo }),
    apiReq("2026-12-10T01:00:00.100Z", "req-1", s),
    // Multi-block assistant message sharing one message.id and requestRef: 1.5s + 2.5s = 4.0s
    assistant("2026-12-10T01:00:01.600Z", "m1", { output_tokens: 100 }, { rec }),
    assistant("2026-12-10T01:00:04.100Z", "m1", { output_tokens: 400 }, { rec }),
    // Second request: 2.0s
    apiReq("2026-12-10T01:00:05.000Z", "req-2", s),
    assistant("2026-12-10T01:00:07.000Z", "m2", { output_tokens: 200 }, { rec: { cwd: repo, requestRef: "req-2" } }),
  ]);
  // Subagent request: 1.0s
  writeTranscript(home.transcripts, "app", s, [
    apiReq("2026-12-10T01:00:05.500Z", "req-sub", s),
    assistant("2026-12-10T01:00:06.500Z", "m-sub", { output_tokens: 100 }, { rec: { isSidechain: true, cwd: repo, requestRef: "req-sub" } }),
  ], { agent: "a1" });

  assert.equal(home.run("scan").code, 0);
  assert.deepEqual(readApiMs(home, s), { sessionApiMs: 7000, fileMetaApiMs: 7000, generation: 0 });

  const usage = JSON.parse(home.run("usage", "--since", "2026-12-10", "--until", "2026-12-10", "--json").stdout);
  assert.equal(usage.total.o, 700);
  assert.equal(usage.total.tps, 700 / 7);

  // When cost-state arrives later via append, cost_states.api_ms takes precedence over file_meta.api_ms.
  writeTranscript(home.transcripts, "app", s, [
    cost(1.5, { modelUsage: { "claude-opus-5-5": { costUSD: 1.5 } } }),
  ], { append: true });
  assert.equal(home.run("scan").code, 0);
  assert.deepEqual(readApiMs(home, s), { sessionApiMs: 60000, fileMetaApiMs: 7000, generation: 0 });
});

test("claude incremental scan across api-request and multi-block assistant matches full scan", () => {
  const home = makeHome();
  const repo = join(home.dir, "work", "inc");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const s = sid(211);

  // Scan 1: stops right after api-request
  writeTranscript(home.transcripts, "inc", s, [
    user("2026-12-10T02:00:00.000Z", "task", { cwd: repo }),
    apiReq("2026-12-10T02:00:00.000Z", "req-a", s),
  ]);
  assert.equal(home.run("scan").code, 0);
  assert.deepEqual(readApiMs(home, s), { sessionApiMs: null, fileMetaApiMs: null, generation: 0 });

  // Scan 2: appends first assistant block (2.0s), hydrating apiStarts from parser_state
  writeTranscript(home.transcripts, "inc", s, [
    assistant("2026-12-10T02:00:02.000Z", "ma", { output_tokens: 100 }, { rec: { cwd: repo, requestRef: "req-a" } }),
  ], { append: true });
  assert.equal(home.run("scan").code, 0);
  assert.deepEqual(readApiMs(home, s), { sessionApiMs: 2000, fileMetaApiMs: 2000, generation: 0 });

  // Scan 3: appends second block of same assistant message (+3.0s = 5.0s), hydrating lastApiSpan from parser_state
  writeTranscript(home.transcripts, "inc", s, [
    assistant("2026-12-10T02:00:05.000Z", "ma", { output_tokens: 300 }, { rec: { cwd: repo, requestRef: "req-a" } }),
  ], { append: true });
  assert.equal(home.run("scan").code, 0);
  const incResult = readApiMs(home, s);
  assert.deepEqual(incResult, { sessionApiMs: 5000, fileMetaApiMs: 5000, generation: 0 });

  // Compare against a fresh full scan of the identical final transcript
  const fullHome = makeHome();
  const fullRepo = join(fullHome.dir, "work", "inc");
  mkdirSync(join(fullRepo, ".git"), { recursive: true });
  writeTranscript(fullHome.transcripts, "inc", s, [
    user("2026-12-10T02:00:00.000Z", "task", { cwd: fullRepo }),
    apiReq("2026-12-10T02:00:00.000Z", "req-a", s),
    assistant("2026-12-10T02:00:02.000Z", "ma", { output_tokens: 100 }, { rec: { cwd: fullRepo, requestRef: "req-a" } }),
    assistant("2026-12-10T02:00:05.000Z", "ma", { output_tokens: 300 }, { rec: { cwd: fullRepo, requestRef: "req-a" } }),
  ]);
  assert.equal(fullHome.run("scan").code, 0);
  assert.deepEqual(incResult, readApiMs(fullHome, s));
});

test("claude api_ms guardrails clamp >=600s spans and ignore negative, synthetic, and foreign api-request", () => {
  const home = makeHome();
  const repo = join(home.dir, "work", "guard");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const orig = sid(212);
  const s = sid(213);

  // Originating session exists so foreign api-request records in `s` are ignored.
  writeTranscript(home.transcripts, "guard", orig, [
    user("2026-12-10T03:00:00.000Z", "orig", { cwd: repo }),
    apiReq("2026-12-10T03:00:00.000Z", "req-orig", orig),
    assistant("2026-12-10T03:00:01.000Z", "m-orig", { output_tokens: 50 }, { rec: { cwd: repo, requestRef: "req-orig" } }),
  ]);

  writeTranscript(home.transcripts, "guard", s, [
    user("2026-12-10T03:01:00.000Z", "guard", { cwd: repo }),
    // Foreign api-request (sessionId: orig) referenced by a LOCAL assistant record -> 0ms
    apiReq("2026-12-10T03:01:00.000Z", "req-foreign", orig),
    assistant("2026-12-10T03:01:02.000Z", "m-foreign", { output_tokens: 10 }, { rec: { cwd: repo, requestRef: "req-foreign" } }),
    // Negative delta -> 0ms
    apiReq("2026-12-10T03:02:05.000Z", "req-neg", s),
    assistant("2026-12-10T03:02:01.000Z", "m-neg", { output_tokens: 10 }, { rec: { cwd: repo, requestRef: "req-neg" } }),
    // >= 600_000 ms span clamps to 600_000 ms; a subsequent block beyond 600s adds 0 extra
    apiReq("2026-12-10T03:03:00.000Z", "req-huge", s),
    assistant("2026-12-10T03:13:00.000Z", "m-huge", { output_tokens: 10 }, { rec: { cwd: repo, requestRef: "req-huge" } }),
    assistant("2026-12-10T03:15:00.000Z", "m-huge", { output_tokens: 20 }, { rec: { cwd: repo, requestRef: "req-huge" } }),
    // <synthetic> model -> 0ms
    apiReq("2026-12-10T03:20:00.000Z", "req-syn", s),
    assistant("2026-12-10T03:20:03.000Z", "m-syn", { output_tokens: 10 }, { model: "<synthetic>", rec: { cwd: repo, requestRef: "req-syn" } }),
    // One valid 1.5s span -> total = 600_000 + 1500 = 601_500 ms
    apiReq("2026-12-10T03:25:00.000Z", "req-ok", s),
    assistant("2026-12-10T03:25:01.500Z", "m-ok", { output_tokens: 150 }, { rec: { cwd: repo, requestRef: "req-ok" } }),
  ]);

  assert.equal(home.run("scan").code, 0);
  assert.deepEqual(readApiMs(home, s), { sessionApiMs: 601_500, fileMetaApiMs: 601_500, generation: 0 });
});
