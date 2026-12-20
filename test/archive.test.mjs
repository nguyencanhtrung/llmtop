import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";
import { appendChunk, appendIntentPath, archiveLines, copyOther, readLine, recoverPendingAppend } from "../src/archive.mjs";
import { assistant, jsonl, sid, user, writeTranscript } from "./fixtures/build.mjs";
import { makeHome } from "./fixtures/home.mjs";

// An archive file decoded frame by frame, as standard zstd.
function archived(home, rel) {
  let buf = readFileSync(join(home.data, "archive", "claude", `${rel}.zst`)), out = "";
  while (buf.length) {
    const { buffer, engine } = zstdDecompressSync(buf, { info: true });
    out += buffer.toString("utf8");
    buf = buf.subarray(engine.bytesWritten);
  }
  return out;
}

test("an archive file of many large frames reads back every line in order", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "llmtop-arc-")), "t.jsonl.zst");
  const lines = Array.from({ length: 30 }, (_, i) => `{"n":${i},"pad":"${String(i).repeat(40000)}"}`);
  for (let i = 0; i < lines.length; i += 10) appendChunk(path, Buffer.from(lines.slice(i, i + 10).join("\n") + "\n"));
  const read = [];
  for await (const l of archiveLines(path)) read.push(l);
  assert.deepEqual(read.map((l) => l.text), lines);
  assert.deepEqual(read.map((l) => l.line), lines.map((_, i) => i + 1));
  assert.equal(await readLine(path, 25), lines[24]);
  assert.equal(await readLine(path, 31), null);
});

test("an interrupted append drops only its incomplete bytes and the same line can be appended again", async (t) => {
  const fixture = pendingFixture(t);
  const { config, path, options, first } = fixture;
  const original = fs.appendFileSync;
  interruptAppend(t, (fd, bytes) => original(fd, bytes.subarray(0, -1)));
  assert.throws(() => appendChunk(path, Buffer.from('{"n":2}\n'), options), /interrupted append/);
  restoreAppend(t);
  assert.ok(readFileSync(path).length > first.length);
  assert.ok(existsSync(options.intentPath));

  await recoverPendingAppend(config);
  assert.deepEqual(readFileSync(path), first);
  assert.ok(!existsSync(options.intentPath));
  appendChunk(path, Buffer.from('{"n":2}\n'), options);
  assert.equal(await readLine(path, 1), '{"n":1}');
  assert.equal(await readLine(path, 2), '{"n":2}');
  assert.equal(await readLine(path, 3), null);
});

test("a complete append survives an interruption before cleanup for replay", async (t) => {
  const { config, path, options } = pendingFixture(t);
  interruptAppend(t, fs.appendFileSync);
  assert.throws(() => appendChunk(path, Buffer.from('{"n":2}\n'), options), /interrupted append/);
  restoreAppend(t);
  const saved = readFileSync(path);
  await recoverPendingAppend(config);
  assert.deepEqual(readFileSync(path), saved);
  assert.ok(!existsSync(options.intentPath));
  assert.equal(await readLine(path, 2), '{"n":2}');
});

test("a pending append with a mismatched checksum preserves the archive and fails closed", async (t) => {
  const { config, path, options } = pendingFixture(t);
  const original = fs.appendFileSync;
  interruptAppend(t, (fd, bytes) => {
    bytes[bytes.length - 1] ^= 1;
    original(fd, bytes);
  });
  assert.throws(() => appendChunk(path, Buffer.from('{"n":2}\n'), options), /interrupted append/);
  restoreAppend(t);
  const saved = readFileSync(path);
  await assert.rejects(recoverPendingAppend(config), /failed its pending append checksum/);
  assert.deepEqual(readFileSync(path), saved);
  assert.ok(existsSync(options.intentPath));
});

function pendingFixture(t) {
  const data = mkdtempSync(join(tmpdir(), "llmtop-append-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const config = { data, archive: join(data, "archive") };
  const path = join(config.archive, "claude", "example", "thread.jsonl.zst");
  const options = { archiveRoot: config.archive, intentPath: appendIntentPath(config) };
  appendChunk(path, Buffer.from('{"n":1}\n'), options);
  return { config, path, options, first: readFileSync(path) };
}

// Stop the real archive writer at the append call, after it published its intent.
function interruptAppend(t, write) {
  t.mock.method(fs, "appendFileSync", (fd, bytes) => {
    write(fd, bytes);
    throw new Error("interrupted append");
  });
  syncBuiltinESMExports();
  t.after(() => restoreAppend(t));
}

function restoreAppend(t) {
  t.mock.restoreAll();
  syncBuiltinESMExports();
}

test("archive appends only complete new lines and keeps line numbers", () => {
  const home = makeHome();
  const s = sid(1);
  const first = [user("2026-11-01T01:00:00Z", "hello"), assistant("2026-11-01T01:00:01Z", "m1", {})];
  const path = writeTranscript(home.transcripts, "slug", s, first);
  assert.equal(home.run("scan").code, 0);
  assert.equal(archived(home, `slug/${s}.jsonl`), jsonl(first));

  // Growth ending in an unfinished line: only the complete line is taken.
  const next = user("2026-11-01T01:05:00Z", "more");
  const tail = JSON.stringify(user("2026-11-01T01:06:00Z", "tail"));
  writeTranscript(home.transcripts, "slug", s, null, { append: true, raw: `${JSON.stringify(next)}\n${tail.slice(0, 20)}` });
  home.run("scan");
  assert.equal(archived(home, `slug/${s}.jsonl`), jsonl([...first, next]));

  // The line completes on a later scan; earlier line numbers are unchanged.
  writeTranscript(home.transcripts, "slug", s, null, { append: true, raw: `${tail.slice(20)}\n` });
  home.run("scan");
  const lines = archived(home, `slug/${s}.jsonl`).split("\n");
  assert.equal(lines.length, 5);
  assert.equal(lines[2], JSON.stringify(next));
  assert.equal(lines[3], tail);
  assert.equal(readFileSync(path, "utf8"), lines.join("\n"));
  assert.equal(JSON.parse(home.run("show", `${s.slice(0, 8)}:4`).stdout).message.content, "tail");

  // Unchanged file: nothing new.
  assert.equal(home.run("scan").stdout, "nothing new\n");
});

test("a rewritten head keeps the old copy as a generation and ingests again without double counting", () => {
  const home = makeHome();
  const s = sid(2);
  const old = [user("2026-11-01T01:00:00Z", "first"), assistant("2026-11-01T01:00:01Z", "m-old", { output_tokens: 7 })];
  writeTranscript(home.transcripts, "slug", s, old);
  home.run("scan");
  const fresh = [user("2026-11-02T01:00:00Z", "rewritten"), assistant("2026-11-02T01:00:01Z", "m-new", { output_tokens: 9 }), user("2026-11-02T01:00:02Z", "x")];
  writeTranscript(home.transcripts, "slug", s, fresh);
  const r = home.run("scan");
  assert.match(r.stdout, /1 rewritten files kept as generations/);
  assert.equal(archived(home, `slug/${s}.g1.jsonl`), jsonl(old));
  assert.equal(archived(home, `slug/${s}.jsonl`), jsonl(fresh));
  const db = new DatabaseSync(join(home.data, "usage.db"));
  assert.deepEqual(db.prepare("SELECT message_id, output FROM requests").all().map((x) => ({ ...x })), [{ message_id: "m-new", output: 9 }]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM records").get().n, 3);
});

test("a shorter file is a rewrite too", () => {
  const home = makeHome();
  const s = sid(3);
  writeTranscript(home.transcripts, "slug", s, [user("2026-11-01T01:00:00Z", "a"), user("2026-11-01T01:00:01Z", "b")]);
  home.run("scan");
  const short = [user("2026-11-01T02:00:00Z", "c")];
  writeTranscript(home.transcripts, "slug", s, short);
  home.run("scan");
  assert.ok(existsSync(join(home.data, "archive", "claude", "slug", `${s}.g1.jsonl.zst`)));
  assert.equal(archived(home, `slug/${s}.jsonl`), jsonl(short));
});

test("other session-folder files are copied when they change", () => {
  const home = makeHome();
  const s = sid(4);
  writeTranscript(home.transcripts, "slug", s, [user("2026-11-01T01:00:00Z", "a")]);
  writeTranscript(home.transcripts, "slug", s, null, { agent: "abc", raw: jsonl([assistant("2026-11-01T01:00:02Z", "m-sub", {}, { rec: { isSidechain: true } })]) });
  writeFileSync(join(home.transcripts, "slug", s, "subagents", "agent-abc.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "toolu_1" }));
  assert.match(home.run("scan").stdout, /copied 1 other files/);
  assert.ok(existsSync(join(home.data, "archive", "claude", "slug", s, "subagents", "agent-abc.meta.json")));
  assert.equal(home.run("scan").stdout, "nothing new\n");
});

test("a side file is copied whole with its mode and time, and copied again only when it changed", () => {
  const dir = mkdtempSync(join(tmpdir(), "llmtop-copy-"));
  const [src, dest] = [join(dir, "src.txt"), join(dir, "sub", "dest.txt")];
  const bytes = Buffer.alloc(2.5 * 1024 * 1024, "0123456789abcdef-");
  writeFileSync(src, bytes);
  chmodSync(src, 0o600);
  assert.equal(copyOther(src, dest), true);
  assert.ok(readFileSync(dest).equals(bytes));
  assert.equal(statSync(dest).mode & 0o777, 0o600);
  assert.equal(copyOther(src, dest), false);
  // Shorter, then empty: nothing of the earlier copy is left.
  for (const text of ["short", ""]) {
    writeFileSync(src, text);
    assert.equal(copyOther(src, dest), true);
    assert.equal(readFileSync(dest, "utf8"), text);
  }
  // A source that opens but fails to read (a folder) leaves the earlier copy as it was, and nothing beside it.
  writeFileSync(src, "kept");
  copyOther(src, dest);
  assert.throws(() => copyOther(dir, dest), (err) => err.code === "EISDIR" && err.hostRead === true);
  assert.equal(readFileSync(dest, "utf8"), "kept");
  assert.deepEqual(readdirSync(join(dir, "sub")), ["dest.txt"]);
  // Copying a file never touches another archived one, whatever its name, and a name of the longest length copies too.
  writeFileSync(`${dest}.tmp`, "archived");
  writeFileSync(src, "changed");
  copyOther(src, dest);
  assert.equal(readFileSync(`${dest}.tmp`, "utf8"), "archived");
  const long = join(dir, "sub", "n".repeat(255));
  assert.equal(copyOther(src, long), true);
  assert.equal(readFileSync(long, "utf8"), "changed");
  // Only a failed read of the source is marked as the host's.
  assert.throws(() => copyOther(join(dir, "none"), dest), (err) => err.hostRead === true);
  writeFileSync(src, "again");
  assert.throws(() => copyOther(src, join(dest, "under-a-file")), (err) => err.hostRead === undefined);
});

test("archive line numbers and byte lengths use LF across decoded chunks and frames", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "llmtop-arc-")), "t.jsonl.zst");
  const first = "x".repeat(16383) + "\u2028\u2029\r";
  const last = "last\u2028line";
  appendChunk(path, Buffer.from(first + "\n"));
  appendChunk(path, Buffer.from("next\n" + last));
  const read = [];
  for await (const line of archiveLines(path)) read.push(line);
  assert.deepEqual(read, [
    { line: 1, text: first, bytes: Buffer.byteLength(first) + 1 },
    { line: 2, text: "next", bytes: 5 },
    { line: 3, text: last, bytes: Buffer.byteLength(last) },
  ]);
  assert.equal(await readLine(path, 2), "next");
});
